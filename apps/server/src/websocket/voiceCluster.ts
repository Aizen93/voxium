import type { Server as SocketServer } from 'socket.io';
import type { ServerToClientEvents, ClientToServerEvents } from '@voxium/shared';
import { getRedis, getRedisPubSub, getRedisConfigSub, NODE_ID, isNodeAlive } from '../utils/redis';
import { reapDeadOwnerChannelMirror, announceReapedDepartures } from '../utils/voiceMirror';
import { cleanupServerVoice, cleanupChannelVoice, evictUserFromChannelVoice, reapOrphanedRemoteParticipants, checkChannelOwnership } from './voiceHandler';
import { runJob, type JobRun } from '../utils/jobs';
import { describeCaughtError } from '../utils/loggableError';

type IO = SocketServer<ClientToServerEvents, ServerToClientEvents>;

// Cross-node voice coordination channel. mediasoup objects (Routers, Transports,
// Producers, Consumers) are node-local C++ handles — operations that must touch
// every node's local voice state (e.g. server deletion) are fanned out here.
const CLUSTER_CHANNEL = 'voice:cluster';

export const REAPER_INTERVAL_MS = 60_000;
let reaperTimer: ReturnType<typeof setInterval> | null = null;

/** How often a node checks that it still owns the voice channels it serves
 *  (checkChannelOwnership: one MGET, none while it serves no channel). A
 *  node learns it lost a channel at most this long, plus one round trip,
 *  after the later of two moments: its Redis connection working again, and
 *  the reap (a peer can reap just after the reconnect); a refused write
 *  tells it sooner. */
export const OWNERSHIP_CHECK_INTERVAL_MS = 5_000;
let ownershipTimer: ReturnType<typeof setInterval> | null = null;

type ClusterMessage =
  | { type: 'server_cleanup'; serverId: string; fromNode: string }
  | { type: 'channel_cleanup'; channelId: string; fromNode: string }
  | { type: 'voice_evict_user'; channelId: string; userId: string; fromNode: string };

/**
 * Subscribe to cross-node voice coordination and start the dead-node reaper.
 * Call once at startup after Socket.IO is initialized.
 */
export async function initVoiceCluster(io: IO): Promise<void> {
  const configSub = getRedisConfigSub();
  await configSub.subscribe(CLUSTER_CHANNEL, (message) => {
    try {
      const msg = JSON.parse(message) as ClusterMessage;
      if (msg.fromNode === NODE_ID()) return; // originator already ran locally
      if (msg.type === 'server_cleanup' && typeof msg.serverId === 'string') {
        cleanupServerVoice(io, msg.serverId);
      } else if (msg.type === 'channel_cleanup' && typeof msg.channelId === 'string') {
        cleanupChannelVoice(io, msg.channelId);
      } else if (msg.type === 'voice_evict_user' && typeof msg.channelId === 'string' && typeof msg.userId === 'string') {
        evictUserFromChannelVoice(io, msg.channelId, msg.userId);
      }
    } catch (err) {
      console.warn('[VoiceCluster] Malformed cluster message:', describeCaughtError(err));
    }
  });

  // Each tick goes through the job registry's wrapper (not switchable: it
  // never reads a mode), which records it once both sweeps have settled; each
  // sweep's failure is logged here as before and told to the run
  reaperTimer = setInterval(() => {
    void runJob('voice-reaper', async (run) => {
      await Promise.all([
        reapDeadNodeVoiceState(io, run).catch((err) => {
          run.fail(err);
          console.warn('[VoiceCluster] Dead-node voice reap failed:', describeCaughtError(err));
        }),
        // Owner-side sweep: relayed participants whose HOME node crashed never send
        // a disconnect — tear down their sessions once their socket is gone
        reapOrphanedRemoteParticipants(io, run).catch((err) => {
          run.fail(err);
          console.warn('[VoiceCluster] Orphaned-participant reap failed:', describeCaughtError(err));
        }),
      ]);
    });
  }, REAPER_INTERVAL_MS);
  reaperTimer.unref?.();

  // Per node, like the heartbeat: each node checks only its own channels
  ownershipTimer = setInterval(() => {
    checkChannelOwnership(io).catch((err) => console.warn('[VoiceCluster] Channel ownership check failed:', describeCaughtError(err)));
  }, OWNERSHIP_CHECK_INTERVAL_MS);
  ownershipTimer.unref?.();
}

export function stopVoiceCluster(): void {
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  if (ownershipTimer) {
    clearInterval(ownershipTimer);
    ownershipTimer = null;
  }
}

/**
 * Clean up all voice state for a deleted server on EVERY node.
 * Runs the local cleanup immediately, then broadcasts so each peer node reaps
 * its own node-local mediasoup objects (cleanupServerVoice is inherently local).
 */
export async function broadcastServerVoiceCleanup(io: IO, serverId: string): Promise<void> {
  cleanupServerVoice(io, serverId);
  try {
    const { pub } = getRedisPubSub();
    await pub.publish(CLUSTER_CHANNEL, JSON.stringify({
      type: 'server_cleanup',
      serverId,
      fromNode: NODE_ID(),
    } satisfies ClusterMessage));
  } catch (err) {
    // Peers self-heal via the dead-channel paths; the local cleanup already ran.
    console.warn('[VoiceCluster] Failed to broadcast server voice cleanup:', describeCaughtError(err));
  }
}

/**
 * Tear down live voice in ONE deleted channel on every node. Local first, then
 * fan out — only the Router-owning node holds sessions, the rest no-op.
 */
export async function broadcastChannelVoiceCleanup(io: IO, channelId: string): Promise<void> {
  cleanupChannelVoice(io, channelId);
  try {
    const { pub } = getRedisPubSub();
    await pub.publish(CLUSTER_CHANNEL, JSON.stringify({
      type: 'channel_cleanup',
      channelId,
      fromNode: NODE_ID(),
    } satisfies ClusterMessage));
  } catch (err) {
    console.warn('[VoiceCluster] Failed to broadcast channel voice cleanup:', describeCaughtError(err));
  }
}

/**
 * Force one user out of one channel's live voice on every node — a secure
 * channel membership removal must end media access immediately (spec §21).
 */
export async function broadcastVoiceEvictUser(io: IO, channelId: string, userId: string): Promise<void> {
  evictUserFromChannelVoice(io, channelId, userId);
  try {
    const { pub } = getRedisPubSub();
    await pub.publish(CLUSTER_CHANNEL, JSON.stringify({
      type: 'voice_evict_user',
      channelId,
      userId,
      fromNode: NODE_ID(),
    } satisfies ClusterMessage));
  } catch (err) {
    console.warn('[VoiceCluster] Failed to broadcast voice eviction:', describeCaughtError(err));
  }
}

/**
 * Reap the Redis voice mirror of channels owned by nodes with no live heartbeat
 * (crashed or SIGKILLed peers). Runs on an interval on every node, so ghost
 * occupants disappear within ~heartbeat-TTL + one reaper tick even if the dead
 * node never comes back. Emits voice:user_left for each ghost so connected
 * clients clear them immediately. `run` (the job registry's handle,
 * utils/jobs.ts) is told each channel reaped and its ghosts.
 */
export async function reapDeadNodeVoiceState(io: IO, run?: JobRun): Promise<void> {
  const redis = getRedis();
  const active = await redis.sMembers('voice:active');
  for (const channelId of active) {
    const owner = await redis.get(`voice:channel:node:${channelId}`);
    if (owner === NODE_ID()) continue;               // our own live channel
    if (owner && await isNodeAlive(owner)) continue; // healthy peer's channel
    // Guarded reap, compared on the owner read (on its absence when none was
    // recorded): a peer that claimed or took the channel over between our
    // liveness check and now keeps its fresh mirror. The reaper only reaps:
    // the channel is taken over by the next join through a live node.
    const occupants = await reapDeadOwnerChannelMirror(channelId, owner);
    if (occupants === null) continue; // ownership changed under us — hands off
    announceReapedDepartures(io, channelId, occupants);
    console.warn(`[VoiceCluster] Reaped voice channel ${channelId} owned by dead node ${owner ?? '(none)'} — ${occupants.length} ghost user(s)`);
    run?.count('channelsReaped', 1);
    run?.count('ghostUsers', occupants.length);
  }
}
