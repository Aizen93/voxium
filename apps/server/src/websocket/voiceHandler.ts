import type { Server as SocketServer, Socket } from 'socket.io';
import { type ServerToClientEvents, type ClientToServerEvents, type VoiceUser } from '@voxium/shared';
import type { WebRtcTransport, Producer, Consumer, DtlsParameters, RtpParameters, RtpCapabilities } from 'mediasoup/types';
import { prisma } from '../utils/prisma';
import { leaveCurrentDMVoiceChannel } from './dmVoiceHandler';
import { socketRateLimit } from '../middleware/rateLimiter';
import { applyLatestState, SPEAKING_EVENTS_PER_MINUTE, SPEAKING_INDICATOR_EVENTS_PER_MINUTE } from './latestStateLimit';
import { isFeatureEnabled } from '../utils/featureFlags';
import { getOrCreateRouter, createWebRtcTransport, releaseRouter, releaseServerRouters, getRouter } from '../mediasoup/mediasoupManager';
import { RECV_TRANSPORT_MAX_BITRATE, SCREEN_SHARE_RECV_MAX_BITRATE } from '../mediasoup/mediasoupConfig';
import { getEffectiveLimits } from '../utils/serverLimits';
import { getRedis, NODE_ID, isNodeAlive, socketExistsInCluster, liveNodeCounts, liveClusterSocketIds } from '../utils/redis';
import {
  reapDeadOwnerChannelMirror, announceReapedDepartures,
  occupancyVersionKey, occupancyVersionOf, occupancyVersionWithin,
  writeJoinMirror, writeLeaveMirror, writeStateMirror, writeScreenMirror, ownerKey,
  type OwnerWriteOutcome,
} from '../utils/voiceMirror';
import { describeCaughtError, describeCaughtErrorWithStack } from '../utils/loggableError';
import { deleteAnnotationState, getAnnotationState } from '../utils/annotationState';
import type { JobRun } from '../utils/jobs';
import {
  getRemoteSession, setRemoteSession, clearRemoteSession,
  relayVoiceEvent, resolveOrClaimChannelOwner, dropShim,
} from './voiceRelay';
import { hasChannelPermission, hasServerPermission, getHighestRolePosition } from '../utils/permissionCalculator';
import { Permissions, E2E_DEVICE_ID_RE, E2E_CALL_EPOCH_RE, VOICE_KEY_ENVELOPE_MAX, VOICE_SPEAK_REFUSED_MESSAGE } from '@voxium/shared';

/**
 * What a socket hears when a newer connection of the SAME user took over its
 * voice session (a second device joining voice or a DM call). The desktop
 * maps the exact sentence to a translation (utils/serverErrors.ts).
 */
export const VOICE_SESSION_TAKEN_OVER = 'Your voice session moved to another device.';

/** Runtime type guard — returns false if value is not a non-empty string */
function isString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/** Run a mediasoup producer pause/resume, logging a refusal (a producer closed
 *  under the call) instead of leaving an unhandled rejection. */
function runProducerOp(op: () => Promise<void> | void, what: string): void {
  try {
    Promise.resolve(op()).catch((err) => console.warn(`[Voice] Mic producer ${what} failed:`, describeCaughtError(err)));
  } catch (err) {
    console.warn(`[Voice] Mic producer ${what} failed:`, describeCaughtError(err));
  }
}

// ─── In-memory voice state ──────────────────────────────────────────────────
// mediasoup objects (Routers, Transports, Producers, Consumers) are C++ handles
// that MUST stay node-local. The Maps below are authoritative for mediasoup ops.
// Redis mirrors metadata (who's in which channel, mute/deaf, screen share) so
// other nodes can see voice state for stats and initial-state-on-connect.

interface UserMediaState {
  socketId: string;
  selfMute: boolean;
  selfDeaf: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
  sendTransport: WebRtcTransport | null;
  recvTransport: WebRtcTransport | null;
  producers: Map<string, Producer>;   // producerId → Producer
  consumers: Map<string, Consumer>;   // consumerId → Consumer
  rtpCapabilities: RtpCapabilities | null;
  /** E2E device announced on join — SECURE voice channels only (spec §21).
   *  Shape-validated routing metadata: peers seal media keys to it, and the
   *  cryptographic binding happens client-side. */
  e2eDeviceId?: string;
  /** E2E media-session epoch announced on join — peers echo it inside sealed
   *  keys so a dead session's key cannot be installed later. Opaque here. */
  e2eEpoch?: string;
  /** The latest speaking state this session's client sent. "Speaking" is
   *  broadcast only while the session holds a microphone producer, so one sent
   *  before the producer was stored is broadcast when it is (voice:produce). */
  speakingRequested?: boolean;
}

/** Whether a producer is a MICROPHONE: audio whose appData.type, set by the
 *  server, is 'audio' (screen audio is not a microphone). */
function isMicProducer(producer: Producer): boolean {
  return producer.kind === 'audio' && (producer.appData as Record<string, unknown>)?.type === 'audio';
}

/** Whether the session holds an OPEN microphone producer. A paused one counts:
 *  the silence gate pauses it, and mediasoup clears `paused` only after a
 *  resume request returns, so a state applied meanwhile still reads paused. */
function holdsMicProducer(media: UserMediaState): boolean {
  for (const producer of media.producers.values()) {
    if (!producer.closed && isMicProducer(producer)) return true;
  }
  return false;
}

/** The E2E announcement fields mirrored/broadcast alongside voice state. */
type E2EAnnouncement = Pick<UserMediaState, 'e2eDeviceId' | 'e2eEpoch'>;

/**
 * What `voice:channel:users:{channelId}` carries per occupant, as read back by
 * peers. The E2E fields are part of the contract, not an extra: every replay
 * that reconstructs an occupant list has to forward them, or a reconnecting
 * client silently excludes everyone already in a secure call.
 */
export type MirroredVoiceState = {
  selfMute: boolean;
  selfDeaf: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
} & E2EAnnouncement;

function e2eMirrorFields(e2e?: E2EAnnouncement): Record<string, string> {
  return {
    ...(e2e?.e2eDeviceId && { e2eDeviceId: e2e.e2eDeviceId }),
    ...(e2e?.e2eEpoch && { e2eEpoch: e2e.e2eEpoch }),
  };
}

// channelId → Map<userId, UserMediaState>
const voiceChannelUsers = new Map<string, Map<string, UserMediaState>>();
// channelId → serverId
const channelServerMap = new Map<string, string>();
// Channels this node knows to be secure voice channels (E2E media). Drives
// producer/screen-share/force-move/diagnostics branching without re-querying.
const secureVoiceChannels = new Set<string>();
// channelId → userId (one screen sharer per channel)
const screenSharers = new Map<string, string>();

/** Locate the voice channel a user currently occupies in the in-memory state. */
function findUserVoiceChannel(userId: string): string | undefined {
  for (const [channelId, users] of voiceChannelUsers) {
    if (users.has(userId)) return channelId;
  }
  return undefined;
}

// ─── Redis metadata mirror ──────────────────────────────────────────────────
// Redis keys:
// voice:channel:users:{channelId}  — Hash: userId → JSON({ selfMute, selfDeaf, nodeId })
// voice:channel:server:{channelId} — String: serverId
// voice:channel:node:{channelId}   — String: nodeId (which node owns the Router)
// voice:user:{userId}              — String: channelId (reverse lookup)
// voice:screen:{channelId}         — String: userId (screen sharer)
// voice:active                     — Set of channelIds with active voice users
// voice:channel:version:{channelId} — String: occupancy version (utils/voiceMirror.ts;
//                                     outlives the channel's state, never deleted here)
//
// Every write of a channel's mirror is an owner script (utils/voiceMirror.ts)
// that writes only while the owner key names this node. A refusal tells this
// node it lost the channel (abandonLostChannel), with one rule for an absent
// key, read through `mirroredChannels`: this node's scripts run in the order
// they are issued, its only deletes of the key are the leave that empties
// the channel and a space's deletion (cleanupServerVoice), and each removes
// the channel from the set before it is issued. So for a write issued while
// the channel is in the set, an absent
// key was deleted by a peer's reap of this node's channel, or is this node's
// own claim that expired: a channel's first join whose script failed without
// landing ends only that session, the set keeps the channel while its other
// sessions stay, and when the claim's expiry (OWNER_CLAIM_TTL_S) passes
// before another join lands (a Redis outage longer than that), the next
// refusal or ownership check ends those sessions here and asks them to join
// again (accepted). After a failed write of the leave that emptied the
// channel, an absent key is that leave's own delete or a peer's reap: nobody
// is in the channel in Redis either way, and nothing is left here to end
// (that leave's departure follows the one rule, departAfterWrite, whatever
// the read says).

/** Channels this node has issued a join script for since their local map
 *  (voiceChannelUsers) was made. Removed wherever that map is deleted. */
const mirroredChannels = new Set<string>();

/** What this node holds of a channel when it issues an owner write: the
 *  channel's local map (an answer is never applied to a map made after the
 *  write was issued) and whether the channel was mirrored. Read synchronously
 *  right before the write is issued. */
interface WriteIssue {
  map: Map<string, UserMediaState> | undefined;
  mirrored: boolean;
}

function writeIssue(channelId: string): WriteIssue {
  return { map: voiceChannelUsers.get(channelId), mirrored: mirroredChannels.has(channelId) };
}

function mirrorFailed(err: unknown): void {
  console.warn('[Redis] Voice mirror failed:', describeCaughtError(err));
}

/** The occupant's row in `voice:channel:users:{id}`. The E2E announcement
 *  travels with every write of it: each write replaces the whole JSON, and
 *  erasing it would strip the hints peers use to seal media keys (the
 *  DM-call rebind bug class). */
function mirrorRow(media: UserMediaState): string {
  return JSON.stringify({
    selfMute: media.selfMute,
    selfDeaf: media.selfDeaf,
    serverMuted: media.serverMuted,
    serverDeafened: media.serverDeafened,
    nodeId: NODE_ID(),
    ...e2eMirrorFields(media),
  });
}

/**
 * A refused owner write. The channel is lost when the owner key names
 * another node, or names none while the channel was mirrored when the write
 * was issued (a peer reaped it); its sessions here are then ended
 * (abandonLostChannel). An absent key for a channel that was not mirrored is
 * no loss: nothing of it was written, and the join still to run writes it.
 */
function onWriteRefused(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  issue: WriteIssue,
  owner: string | null,
): void {
  const lost = owner !== null ? owner !== NODE_ID() : issue.mirrored;
  if (lost) abandonLostChannel(io, channelId, { owner, map: issue.map });
}

/** Handle an owner write's answer: `onRefused` for a refusal, `onFailed`
 *  for a rejection, `onWritten` (when given) for a write. A handler that
 *  throws is logged, never left unhandled. */
function onOwnerWriteAnswer(
  write: Promise<OwnerWriteOutcome>,
  onRefused: (owner: string | null) => void,
  onFailed: (err: unknown) => void = mirrorFailed,
  onWritten?: () => void,
): void {
  write
    .then((outcome) => {
      if (!outcome.written) onRefused(outcome.owner);
      else onWritten?.();
    }, onFailed)
    .catch((err: unknown) => console.warn('[Voice] Handling a voice mirror answer failed:', describeCaughtError(err)));
}

/** Issue a join's owner script, and mark the channel mirrored. A join may
 *  claim an absent owner key only when the channel was not mirrored yet. */
function mirrorVoiceJoin(channelId: string, serverId: string, userId: string, media: UserMediaState, issue: WriteIssue): Promise<OwnerWriteOutcome> {
  mirroredChannels.add(channelId);
  return writeJoinMirror({ nodeId: NODE_ID(), channelId, serverId, userId, row: mirrorRow(media), mayClaim: !issue.mirrored });
}

/** Issue a leave's owner script. An empty channel's state goes with it, its
 *  version key stays. */
function mirrorVoiceLeave(channelId: string, userId: string, channelEmpty: boolean): Promise<OwnerWriteOutcome> {
  return writeLeaveMirror({ nodeId: NODE_ID(), channelId, userId, channelEmpty });
}

/** Mirror a state update (fire-and-forget: its event goes out at once). A
 *  refusal ends the channel here when it proves the loss; a failure is
 *  logged. */
function mirrorVoiceStateUpdate(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  userId: string,
  media: UserMediaState,
): void {
  const issue = writeIssue(channelId);
  onOwnerWriteAnswer(
    writeStateMirror({ nodeId: NODE_ID(), channelId, userId, row: mirrorRow(media) }),
    (owner) => onWriteRefused(io, channelId, issue, owner),
  );
}

// ─── Persistent server-mute/deafen (survives reconnect) ─────────────────────

async function setServerMutePersist(serverId: string, userId: string, muted: boolean): Promise<void> {
  const redis = getRedis();
  if (muted) {
    await redis.set(`voice:server_muted:${serverId}:${userId}`, '1').catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
  } else {
    await redis.del(`voice:server_muted:${serverId}:${userId}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
  }
}

async function setServerDeafenPersist(serverId: string, userId: string, deafened: boolean): Promise<void> {
  const redis = getRedis();
  if (deafened) {
    await redis.set(`voice:server_deafened:${serverId}:${userId}`, '1').catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
  } else {
    await redis.del(`voice:server_deafened:${serverId}:${userId}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
  }
}

async function getPersistedServerMuteDeaf(serverId: string, userId: string): Promise<{ serverMuted: boolean; serverDeafened: boolean }> {
  const redis = getRedis();
  const [muted, deafened] = await Promise.all([
    redis.get(`voice:server_muted:${serverId}:${userId}`),
    redis.get(`voice:server_deafened:${serverId}:${userId}`),
  ]);
  return { serverMuted: muted === '1', serverDeafened: deafened === '1' };
}

/**
 * Mirror the channel's screen sharer, and its annotation scene, in one owner
 * script (fire-and-forget, like the state update). Fresh sharer ⇒ fresh
 * EMPTY scene at rev 0 (a seed, not a bare delete: the share's first ops
 * batch must find ITS OWN scene, or it takes the restart path and the resync
 * re-sends every pre-flight draft byte — double the 2MB/min budget for
 * image-heavy drafts). Cleared sharer ⇒ dead scene. This single choke point
 * covers the start/stop handlers and sharer-leave — the annotation scene must
 * never outlive (or predate) the share it belongs to. `keepScene` is the one
 * exception: an idempotent SAME-USER re-claim (retry after a failed produce)
 * continues the same share, and wiping there would restart the rev counter
 * under viewers.
 */
function mirrorScreenShare(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  userId: string | null,
  keepScene = false,
): void {
  const issue = writeIssue(channelId);
  onOwnerWriteAnswer(
    writeScreenMirror({ nodeId: NODE_ID(), channelId, sharerUserId: userId, keepScene }),
    (owner) => onWriteRefused(io, channelId, issue, owner),
  );
}


/**
 * Clear stale server-voice Redis mirror state on startup. mediasoup objects are
 * node-local, so after a crash/redeploy THIS node's mirrored channels are ghosts.
 *
 * Multi-node aware (when several instances run): only channels owned by
 * this NODE_ID, or by a node with no live heartbeat, are reaped — a live peer's
 * mirror is NEVER touched (the old wipe-all erased the peer's live voice state
 * on every deploy). Persistent moderation keys (voice:server_muted:*,
 * voice:server_deafened:*) always survive.
 *
 * Pass `io` to broadcast voice:user_left for reaped ghosts so clients connected
 * to peer nodes clear them immediately instead of at their next reconnect.
 */
export async function clearVoiceState(
  io?: Pick<SocketServer<ClientToServerEvents, ServerToClientEvents>, 'to'>,
): Promise<void> {
  const redis = getRedis();
  let reapedChannels = 0;
  let reapedUsers = 0;

  // 1. Reap active channels owned by this node or by dead nodes.
  const active = await redis.sMembers('voice:active');
  for (const channelId of active) {
    const owner = await redis.get(`voice:channel:node:${channelId}`);
    const ownedByUs = owner === NODE_ID();
    if (!ownedByUs && owner && await isNodeAlive(owner)) continue; // live peer's channel — hands off
    // Every reap compares the owner key with what was read: this node's own
    // id, a dead node's, or none. A peer that claimed or took the channel
    // over since keeps it.
    const occupants = await reapDeadOwnerChannelMirror(channelId, owner);
    if (occupants === null) continue; // ownership changed under us — hands off
    reapedChannels++;
    reapedUsers += occupants.length;
    if (io) announceReapedDepartures(io, channelId, occupants);
  }

  // 2. Reap orphaned per-channel keys not reachable from the (updated) active set.
  const activeSet = new Set(await redis.sMembers('voice:active'));
  for await (const batch of redis.scanIterator({ MATCH: 'voice:channel:node:*', COUNT: 200 })) {
    for (const key of batch) {
      const channelId = key.slice('voice:channel:node:'.length);
      if (activeSet.has(channelId)) continue;
      const owner = await redis.get(key);
      if (owner && owner !== NODE_ID() && await isNodeAlive(owner)) continue;
      await reapDeadOwnerChannelMirror(channelId, owner);
    }
  }

  // 3. Reap orphaned reverse-lookup keys pointing at channels that no longer
  // exist. Peer nodes keep serving joins throughout our boot, so a key that
  // references a channel missing from our activeSet snapshot may belong to a
  // LIVE peer channel created moments ago — re-check the channel's owner
  // liveness before deleting.
  for await (const batch of redis.scanIterator({ MATCH: 'voice:user:*', COUNT: 200 })) {
    for (const key of batch) {
      const channelId = await redis.get(key);
      if (channelId && !activeSet.has(channelId)) {
        const owner = await redis.get(`voice:channel:node:${channelId}`);
        if (owner && owner !== NODE_ID() && await isNodeAlive(owner)) continue; // live peer's fresh channel
      }
      if (!channelId || !activeSet.has(channelId)) {
        await redis.del(key);
      }
    }
  }

  if (reapedChannels > 0) {
    console.log(`[Voice] Reaped ${reapedChannels} stale voice channel mirror(s) (${reapedUsers} ghost user(s))`);
  }
}

// ─── Handler creation ────────────────────────────────────────────────────────

/**
 * The socket surface voice handlers touch — satisfied by a real Socket AND by
 * the owner-side shim that represents a remote participant (see voiceRelay).
 * Handlers must not use any Socket API beyond this.
 */
export type VoiceSocket = {
  id: string;
  data: { userId?: string; voiceChannelId?: string; dmCallConversationId?: string };
  emit: Socket<ClientToServerEvents, ServerToClientEvents>['emit'];
  join: (room: string | string[]) => void | Promise<void>;
  leave: (room: string) => void | Promise<void>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type VoiceEventHandler = (...args: any[]) => void | Promise<void>;
export type VoiceHandlerTable = Record<string, VoiceEventHandler>;

/**
 * Build the voice event handler table for one participant. The same table
 * serves BOTH locally-connected sockets (registered by handleVoiceEvents) and
 * remote participants dispatched from the relay against a shim on the
 * Router-owning node (HIGH-15 channel affinity).
 */
export function createVoiceHandlers(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  socket: VoiceSocket,
): VoiceHandlerTable {
  const userId = socket.data.userId as string;
  const handlers: VoiceHandlerTable = {};
  const on = (event: string, handler: VoiceEventHandler): void => {
    handlers[event] = handler;
  };

  /** Whether `media` is still this user's session in `channelId` (a leave, or
   *  a rejoin that made a new UserMediaState, ends it). */
  const isCurrentSession = (channelId: string, media: UserMediaState | undefined): boolean =>
    socket.data.voiceChannelId === channelId && voiceChannelUsers.get(channelId)?.get(userId) === media;

  /** THE gate of a "speaking" broadcast, for the state applied at event time
   *  and for the replays at voice:produce and at an un-mute: the session is
   *  current, neither self-muted (the mute flag, or push-to-talk with its key
   *  up) nor server-muted, and holds an open microphone producer. */
  const mayShowSpeaking = (channelId: string, media: UserMediaState): boolean =>
    isCurrentSession(channelId, media) && !media.selfMute && !media.serverMuted && holdsMicProducer(media);

  /** The ring follows a change of the session's self-mute at once. Switched
   *  on, the session is shown not speaking, whatever its latest state: that
   *  state is the latest SENT, not the latest broadcast, and a "not speaking"
   *  the indicator's budget is holding leaves the ring lit until its window
   *  ends (a "not speaking" more is harmless). Switched off, a recorded
   *  "speaking" is shown once, through the gate: the un-mute and the
   *  detector's "speaking" that follows a push-to-talk press can arrive in
   *  either order (a press made while the join was answered, a relay from
   *  another node), and the ring must not be lost to the order. */
  function showSelfMuteChange(channelId: string, media: UserMediaState, wasMuted: boolean) {
    if (media.selfMute === wasMuted) return;
    if (media.selfMute) {
      io.to(`channel:${channelId}`).emit('voice:speaking', { channelId, userId, speaking: false });
    } else if (media.speakingRequested === true && mayShowSpeaking(channelId, media)) {
      io.to(`channel:${channelId}`).emit('voice:speaking', { channelId, userId, speaking: true });
    }
  }

  // ── voice:join ────────────────────────────────────────────────────────
  on('voice:join', async (channelId: string, state?: { selfMute: boolean; selfDeaf: boolean; deviceId?: string; epoch?: string }) => {
    if (!socketRateLimit(socket, 'voice:join', 10)) return;
    if (!isString(channelId)) return;
    if (!isFeatureEnabled('voice')) {
      socket.emit('voice:error', { message: 'Voice channels are currently disabled' });
      return;
    }
    console.log(`[Voice] User ${userId} requesting to join channel ${channelId}`);

    const channel = await prisma.channel.findUnique({
      where: { id: channelId },
      select: { serverId: true, type: true, secure: true },
    });

    if (!channel || channel.type !== 'voice') {
      console.log(`[Voice] Channel ${channelId} not found or not voice type`);
      socket.emit('voice:error', { message: 'Voice channel not found.' });
      return;
    }

    // E2E media-key routing hint (spec §21): honored only for SECURE voice
    // channels, shape-validated and stripped if malformed — the binding is
    // cryptographic client-side.
    const e2eDeviceId =
      channel.secure && typeof state?.deviceId === 'string' && E2E_DEVICE_ID_RE.test(state.deviceId)
        ? state.deviceId
        : undefined;
    const e2eEpoch =
      channel.secure && typeof state?.epoch === 'string' && E2E_CALL_EPOCH_RE.test(state.epoch)
        ? state.epoch
        : undefined;

    // §19 opacity: for a SECURE channel every non-member answer must be
    // byte-identical to a nonexistent id. Both branches below otherwise
    // confirm "a channel exists at this id" to anyone holding one — from a
    // leaked link, a report, an old client cache, a reorder probe — which is
    // precisely the oracle the rule forbids. Non-secure voice channels keep
    // their informative messages.
    const notFound = { message: 'Voice channel not found.' };

    const membership = await prisma.serverMember.findUnique({
      where: { userId_serverId: { userId, serverId: channel.serverId } },
    });
    if (!membership) {
      console.log(`[Voice] User ${userId} not a member of server`);
      socket.emit('voice:error', channel.secure ? notFound : { message: 'You are not a member of this server.' });
      return;
    }

    // Check CONNECT permission for this voice channel. For a secure channel
    // this is membership: computeUserChannelPermissions returns 0n for a
    // non-ChannelMember ahead of the owner/ADMINISTRATOR fast paths.
    const canConnect = await hasChannelPermission(userId, channelId, channel.serverId, Permissions.CONNECT);
    if (!canConnect) {
      socket.emit('voice:error', channel.secure ? notFound : { message: 'You do not have permission to join this voice channel.' });
      return;
    }

    // A secure voice channel has no plaintext mode, so a join announcing no
    // usable E2E session cannot participate: peers would refuse to key it and
    // it would sit there deaf and unheard, holding a slot. Checked only AFTER
    // membership and CONNECT — answering this before them would tell a
    // non-member that the channel exists AND that it is secure (§19 opacity).
    if (channel.secure && (!e2eDeviceId || !e2eEpoch)) {
      socket.emit('voice:error', { message: 'This voice channel requires end-to-end encryption support.' });
      return;
    }

    // Enforce max voice users per channel (dynamic limits). The cap counts the
    // OTHER occupants: the joiner's own session in this channel is replaced by
    // this join (the force-leave below), so a re-join at the cap (a transport
    // restart, a second device of the same account) is not refused for the
    // seat it already holds. A limit of 0 still refuses everyone. Whether the
    // joiner holds a seat here is read now, before any await: the seat is
    // given up at the force-leave and taken again only at the insert below,
    // where a newcomer is checked a second time (heldSeat)
    const existingChannel = voiceChannelUsers.get(channelId);
    const heldSeat = existingChannel?.has(userId) === true;
    const limits = await getEffectiveLimits(channel.serverId);
    const otherOccupants = existingChannel
      ? existingChannel.size - (heldSeat ? 1 : 0)
      : 0;
    if (otherOccupants >= limits.maxVoiceUsersPerChannel) {
      socket.emit('voice:error', { message: 'Voice channel is full' });
      return;
    }

    // Leave any current DM voice call first (cross-cleanup). Force: this socket is
    // (re)joining voice, so evict any prior session for this user regardless of which
    // socket owns it — otherwise a reconnected socket would orphan the old transports.
    await leaveCurrentDMVoiceChannel(io, socket, userId, { force: true });
    // Leave any current voice channel first
    leaveCurrentVoiceChannel(io, socket, userId, { force: true });

    // Join the voice channel room and set voiceChannelId early so that
    // concurrent voice:leave / disconnecting can clean up properly.
    // Also join the channel's visibility room: voice presence events broadcast to
    // `channel:{id}` (VIEW_CHANNEL-scoped), and a participant must always receive
    // its own channel's events even if their VIEW permission is unusual.
    socket.join(`voice:${channelId}`);
    socket.join(`channel:${channelId}`);
    socket.data.voiceChannelId = channelId;
    channelServerMap.set(channelId, channel.serverId);
    if (channel.secure) secureVoiceChannels.add(channelId);

    if (!voiceChannelUsers.has(channelId)) {
      voiceChannelUsers.set(channelId, new Map());
    }

    const initialMute = state?.selfMute ?? false;
    const initialDeaf = state?.selfDeaf ?? false;

    // Create mediasoup transports
    let router;
    try {
      router = await getOrCreateRouter(channelId);
    } catch (err) {
      console.error(`[Voice] Failed to get Router for channel ${channelId}:`, describeCaughtErrorWithStack(err));
      socket.emit('voice:error', { message: 'Voice server unavailable. Please try again later.' });
      socket.leave(`voice:${channelId}`);
      socket.data.voiceChannelId = undefined;
      dropChannelRoomUnlessViewer(socket, userId, channelId, channel.serverId);
      return;
    }

    // Bail if user left during async router creation
    if (socket.data.voiceChannelId !== channelId) return;

    let sendTransport: WebRtcTransport;
    let recvTransport: WebRtcTransport;
    try {
      sendTransport = await createWebRtcTransport(router);
      recvTransport = await createWebRtcTransport(router);
      // Cap downstream bandwidth per consumer for fair distribution
      await recvTransport.setMaxOutgoingBitrate(RECV_TRANSPORT_MAX_BITRATE);
    } catch (err) {
      console.error(`[Voice] Failed to create transports for ${userId}:`, describeCaughtErrorWithStack(err));
      socket.emit('voice:error', { message: 'Failed to create voice connection.' });
      socket.leave(`voice:${channelId}`);
      socket.data.voiceChannelId = undefined;
      dropChannelRoomUnlessViewer(socket, userId, channelId, channel.serverId);
      return;
    }

    // Bail if user left during async transport creation
    if (socket.data.voiceChannelId !== channelId) {
      sendTransport.close();
      recvTransport.close();
      return;
    }

    const userMedia: UserMediaState = {
      socketId: socket.id,
      selfMute: initialMute,
      selfDeaf: initialDeaf,
      serverMuted: false,
      serverDeafened: false,
      sendTransport,
      recvTransport,
      producers: new Map(),
      consumers: new Map(),
      rtpCapabilities: null,
      ...(e2eDeviceId && { e2eDeviceId }),
      ...(e2eEpoch && { e2eEpoch }),
    };

    // The seat is taken here, and the cap was checked before the awaits above:
    // two newcomers can both have passed it for the last seat, and a member
    // re-joining at the cap gave their seat up at the force-leave, where a
    // newcomer could pass it too. A newcomer is checked again against the
    // live occupants, in the same step as the insert, and refused like the
    // first check (its transports closed, the voice room left; the channel
    // room stays only for a socket that may view the channel). What its join
    // set up stays for the channel, which still has occupants (at least the
    // limit, which the first check found above zero): the map, its server,
    // the secure mark, the router. A member who held a seat here is never
    // refused: when
    // a newcomer took the seat meanwhile, the channel is one over the cap
    // until someone leaves. The cap is never exceeded by a newcomer, and a
    // member is never thrown out of their own call by a race.
    if (!heldSeat) {
      const occupantsNow = voiceChannelUsers.get(channelId);
      const othersNow = occupantsNow
        ? occupantsNow.size - (occupantsNow.has(userId) ? 1 : 0)
        : 0;
      if (othersNow >= limits.maxVoiceUsersPerChannel) {
        sendTransport.close();
        recvTransport.close();
        socket.leave(`voice:${channelId}`);
        socket.data.voiceChannelId = undefined;
        dropChannelRoomUnlessViewer(socket, userId, channelId, channel.serverId);
        socket.emit('voice:error', { message: 'Voice channel is full' });
        return;
      }
    }

    // Defensive: the channel Map was created before the awaits above; re-ensure it exists
    // in case a concurrent leave/disconnect drained it mid-join, so this never throws or
    // silently drops the user (belt-and-suspenders alongside the force-evict socket clear).
    let channelUsersMap = voiceChannelUsers.get(channelId);
    if (!channelUsersMap) {
      channelUsersMap = new Map();
      voiceChannelUsers.set(channelId, channelUsersMap);
      channelServerMap.set(channelId, channel.serverId);
      // A drain deletes the secure flag too — restore it with the rest of the
      // channel state or this occupancy runs UNMARKED: diagnostics would stop
      // redacting it, and the secure produce/force-move guards would not fire.
      if (channel.secure) secureVoiceChannels.add(channelId);
    }
    channelUsersMap.set(userId, userMedia);

    // Re-apply persisted server-mute/deafen (survives disconnect+rejoin)
    const persisted = await getPersistedServerMuteDeaf(channel.serverId, userId);

    // Bail if the user disconnected/left during the await above. Without this,
    // the leave that already ran (removing the user + closing transports) gets
    // overridden by the rest of this join — mirroring a ghost occupant to Redis
    // and broadcasting voice:user_joined for a user who is gone (MED-6).
    if (socket.data.voiceChannelId !== channelId || voiceChannelUsers.get(channelId)?.get(userId) !== userMedia) {
      if (!sendTransport.closed) sendTransport.close();
      if (!recvTransport.closed) recvTransport.close();
      return;
    }

    if (persisted.serverMuted) {
      userMedia.serverMuted = true;
      userMedia.selfMute = true; // deafen-implies-mute
    }
    if (persisted.serverDeafened) {
      userMedia.serverDeafened = true;
      userMedia.serverMuted = true; // deafen-implies-mute
      userMedia.selfMute = true;
      userMedia.selfDeaf = true;
    }

    // Mirror to Redis for cross-node visibility; the write's occupancy version
    // is what this join's events carry. A join the owner script did not
    // answer "written" is not kept: refused, the channel is no longer this
    // node's and every session of it here ends (each is asked to join
    // again); failed (Redis refused the script, or the connection dropped it
    // with its outcome unknown), THIS session ends through the ordinary leave
    // (which removes a row that did land) and its socket is asked to join
    // again. Either can answer after the events below went out; before, the
    // arrival is never announced. A Redis that is merely away is neither:
    // the command waits for the reconnect.
    //
    // The joining socket is in the map the refusal ends (it was added above,
    // before the write was issued), so it is asked to join again with the
    // others, whether its handler stopped below before sending its transports
    // (a client still joining acts on that) or went on. A refusal is this
    // session's write refused under the one rule for departures
    // (departAfterWrite): it announces the session's departure when its
    // arrival went out before this write was confirmed (unconfirmedArrivals,
    // cleared when the write answers written), and then ends the channel here
    // (nothing more when an earlier check or refusal ended it already). A
    // failure undoes the session through the ordinary leave, whose answer
    // follows the same rule.
    const joinIssue = writeIssue(channelId);
    const joinWrite = mirrorVoiceJoin(channelId, channel.serverId, userId, userMedia, joinIssue);
    let joinConfirmed = false;
    onOwnerWriteAnswer(
      joinWrite,
      (owner) => {
        departAfterWrite(io, channelId, userId, userMedia, { refused: true });
        abandonLostChannel(io, channelId, { owner, map: joinIssue.map });
      },
      (err: unknown) => {
        mirrorFailed(err);
        if (!isCurrentSession(channelId, userMedia)) return;
        leaveCurrentVoiceChannel(io, socket, userId);
        socket.emit('voice:rejoin', { channelId, transportId: sendTransport.id });
      },
      () => {
        joinConfirmed = true;
        unconfirmedArrivals.delete(userMedia);
      },
    );
    const joinWritten = occupancyVersionWithin(joinWrite, { channelId, readOwnerOnFailure: false });

    // Fetch user info
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, displayName: true, avatarUrl: true },
    });
    const joined = await joinWritten;
    if (joined.kind !== 'written' && joined.kind !== 'unanswered') return;
    const occupancyVersion = joined.kind === 'written' ? joined.version : undefined;

    // Same ghost guard after the user-info await: if the user left during it,
    // the leave already mirrored the departure — don't broadcast a join.
    if (socket.data.voiceChannelId !== channelId || voiceChannelUsers.get(channelId)?.get(userId) !== userMedia) {
      return;
    }

    if (user) {
      // Send existing users in the channel to the joiner. Their ids are read
      // from this owner node's memory once the join's write answered, and
      // every change is made here before its own write is issued: the list
      // holds at least every change Redis ordered before this join, so it
      // carries the version just below the join's (the joiner's own
      // voice:user_joined, at the join's version, then still applies). Each
      // row is read again once the user rows are fetched: an occupant who
      // left meanwhile is left out (their departure has gone out, and a row
      // without their session would name nobody), one who left and came back
      // is listed as the session they hold now. A change the list holds that
      // came after the join carries a higher version and applies again,
      // harmlessly.
      const existingUsers = voiceChannelUsers.get(channelId)!;
      const existingUserIds = Array.from(existingUsers.keys()).filter((id) => id !== userId);

      if (existingUserIds.length > 0) {
        const existingUserInfos = await prisma.user.findMany({
          where: { id: { in: existingUserIds } },
          select: { id: true, username: true, displayName: true, avatarUrl: true },
        });

        // The ghost guard after this read too: a session that ended meanwhile
        // (a leave, an eviction, a re-join of the same socket, its space
        // deleted) is sent nothing more, the occupants' list first of all.
        if (!isCurrentSession(channelId, userMedia)) return;

        const occupantsNow = voiceChannelUsers.get(channelId);
        const voiceUsers = existingUserInfos.flatMap((u) => {
          const uState = occupantsNow?.get(u.id);
          if (!uState) return [];
          return [{
            ...u,
            selfMute: uState.selfMute,
            selfDeaf: uState.selfDeaf,
            serverMuted: uState.serverMuted,
            serverDeafened: uState.serverDeafened,
            speaking: false,
            ...(uState.e2eDeviceId && { deviceId: uState.e2eDeviceId }),
            ...(uState.e2eEpoch && { epoch: uState.e2eEpoch }),
          }];
        });

        socket.emit('voice:channel_users', {
          channelId,
          serverId: channel.serverId,
          users: voiceUsers,
          ...(occupancyVersion !== undefined && { occupancyVersion: occupancyVersion - 1 }),
        });
      }

      // Send current screen share state to the joiner
      const currentSharer = screenSharers.get(channelId);
      if (currentSharer) {
        socket.emit('voice:screen_share:state', { channelId, sharingUserId: currentSharer });
        // Late-joiner annotation hydration. Covers reconnects too (clients
        // re-emit voice:join). Only the VoiceSocket surface is used — shim-safe.
        try {
          const ann = await getAnnotationState(channelId);
          // The sharerUserId check guards the sharer-handoff race: the fire-and-
          // forget DEL of the previous sharer's scene may not have landed yet,
          // and a stale scene must never be attributed to the new sharer.
          // (and a session that ended during the read is not sent the scene)
          if (ann && ann.sharerUserId === currentSharer && isCurrentSession(channelId, userMedia)) {
            socket.emit('voice:annotation:state', { channelId, sharingUserId: currentSharer, rev: ann.rev, scene: ann.scene });
          }
        } catch (err) {
          console.warn('[Annotations] Late-join hydration failed:', describeCaughtError(err));
        }
      }

      // The ghost guard again, after the annotation hydration: a session that
      // ended meanwhile (a leave, an eviction, a re-join, its space deleted)
      // is not announced as arriving after its end, and nothing more is sent
      // for it.
      if (!isCurrentSession(channelId, userMedia)) return;

      // Broadcast to the channel's visibility room — every member whose socket
      // can VIEW this channel is subscribed to it (see socketServer connect +
      // syncChannelVisibilityRooms). Broadcasting server-wide leaked private
      // voice channel occupancy to members without VIEW_CHANNEL (HIGH-8).
      const voiceUser = { ...user, selfMute: userMedia.selfMute, selfDeaf: userMedia.selfDeaf, serverMuted: userMedia.serverMuted, serverDeafened: userMedia.serverDeafened, speaking: false, ...(userMedia.e2eDeviceId && { deviceId: userMedia.e2eDeviceId }), ...(userMedia.e2eEpoch && { epoch: userMedia.e2eEpoch }) };
      io.to(`channel:${channelId}`).emit('voice:user_joined', {
        channelId,
        serverId: channel.serverId,
        user: voiceUser,
        ...(occupancyVersion !== undefined && { occupancyVersion }),
      });
      // Out before its write was confirmed (without a version): no reap can
      // find its row until the write answers written
      if (!joinConfirmed) unconfirmedArrivals.add(userMedia);

      // If server-muted/deafened (persisted), notify the joining user so their UI updates
      if (userMedia.serverMuted || userMedia.serverDeafened) {
        socket.emit('voice:state_update', {
          channelId,
          userId,
          selfMute: userMedia.selfMute,
          selfDeaf: userMedia.selfDeaf,
          serverMuted: userMedia.serverMuted,
          serverDeafened: userMedia.serverDeafened,
        });
      }

      // Send transport parameters to the joining client
      socket.emit('voice:transport_created', {
        routerRtpCapabilities: router.rtpCapabilities,
        sendTransport: {
          id: sendTransport.id,
          iceParameters: sendTransport.iceParameters,
          iceCandidates: sendTransport.iceCandidates,
          dtlsParameters: sendTransport.dtlsParameters,
        },
        recvTransport: {
          id: recvTransport.id,
          iceParameters: recvTransport.iceParameters,
          iceCandidates: recvTransport.iceCandidates,
          dtlsParameters: recvTransport.dtlsParameters,
        },
      });
    }
  });

  // ── voice:leave ───────────────────────────────────────────────────────
  on('voice:leave', () => {
    if (!socketRateLimit(socket, 'voice:leave', 30)) return;
    console.log(`[Voice] User ${userId} leaving voice channel`);
    leaveCurrentVoiceChannel(io, socket, userId);
  });

  // ── voice:transport:connect ───────────────────────────────────────────
  on('voice:transport:connect', async (data: { transportId: string; dtlsParameters: unknown }, ackCallback) => {
    if (!socketRateLimit(socket, 'voice:transport:connect', 30)) {
      if (typeof ackCallback === 'function') ackCallback({ error: 'Rate limited' });
      return;
    }
    if (!data || typeof data !== 'object' || !isString(data.transportId) || !data.dtlsParameters || typeof data.dtlsParameters !== 'object') {
      if (typeof ackCallback === 'function') ackCallback({ error: 'Invalid parameters' });
      return;
    }
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) {
      if (typeof ackCallback === 'function') ackCallback({ error: 'Not in a voice channel' });
      return;
    }

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (!userMedia) {
      if (typeof ackCallback === 'function') ackCallback({ error: 'Voice state not found' });
      return;
    }

    const transport =
      userMedia.sendTransport?.id === data.transportId ? userMedia.sendTransport :
      userMedia.recvTransport?.id === data.transportId ? userMedia.recvTransport :
      null;

    if (!transport) {
      console.warn(`[Voice] Transport ${data.transportId} not found for user ${userId}`);
      if (typeof ackCallback === 'function') ackCallback({ error: 'Transport not found' });
      return;
    }

    try {
      await transport.connect({ dtlsParameters: data.dtlsParameters as DtlsParameters });
      if (typeof ackCallback === 'function') ackCallback({});
    } catch (err) {
      console.error(`[Voice] transport.connect failed for ${userId}:`, describeCaughtErrorWithStack(err));
      if (typeof ackCallback === 'function') ackCallback({ error: 'DTLS connect failed' });
    }
  });

  // ── voice:produce ─────────────────────────────────────────────────────
  on('voice:produce', async (
    data: { kind: 'audio' | 'video'; rtpParameters: unknown; appData?: Record<string, unknown> },
    callback,
  ) => {
    // Every exit path MUST ack — the client's produce() awaits this callback.
    // A silent return would hang the client's send transport forever.
    let acked = false;
    const ack = (response: { producerId?: string; error?: string }) => {
      if (acked) return;
      acked = true;
      if (typeof callback === 'function') callback(response);
    };

    if (!socketRateLimit(socket, 'voice:produce', 20)) { ack({ error: 'Rate limited' }); return; }
    if (!data || typeof data !== 'object' || (data.kind !== 'audio' && data.kind !== 'video') || !data.rtpParameters || typeof data.rtpParameters !== 'object') {
      ack({ error: 'Invalid parameters' });
      return;
    }
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) { ack({ error: 'Not in a voice channel' }); return; }

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (!userMedia?.sendTransport) { ack({ error: 'Voice session not found' }); return; }

    // Derive the producer type SERVER-SIDE. appData is client-controlled — trusting
    // its `type` would let a SPEAK-denied member transmit mic audio by labelling it
    // 'screen-audio' (which is exempt from both the SPEAK check and silence pausing).
    // Screen types are only granted to the channel's active screen sharer.
    const isSharer = screenSharers.get(channelId) === userId;
    let producerType: 'audio' | 'screen-audio' | 'screen-video';
    // Secure voice channels are audio-only in v1 (spec §21): the SFU can
    // forward encrypted Opus opaquely, but video forwarding needs readable
    // payload descriptors — no screen producers of either kind.
    if (secureVoiceChannels.has(channelId) && (data.kind === 'video' || data.appData?.type === 'screen-audio')) {
      ack({ error: 'Screen sharing is not available in secure voice channels' });
      return;
    }

    if (data.kind === 'video') {
      if (!isSharer) { ack({ error: 'Not the active screen sharer' }); return; }
      producerType = 'screen-video';
    } else {
      producerType = isSharer && data.appData?.type === 'screen-audio' ? 'screen-audio' : 'audio';
    }

    if (producerType === 'audio') {
      const serverId = channelServerMap.get(channelId);
      if (serverId) {
        const canSpeak = await hasChannelPermission(userId, channelId, serverId, Permissions.SPEAK);
        if (!canSpeak) { ack({ error: VOICE_SPEAK_REFUSED_MESSAGE }); return; }
      }
    }

    // One producer per type — a re-produce replaces the stale one (self-healing after
    // client-side restarts). This also caps producers at 3 per user (mic, screen
    // video, screen audio), replacing the old size>=4 cap that silently dropped the
    // second screen share of a session.
    for (const [existingId, existing] of userMedia.producers) {
      if ((existing.appData as Record<string, unknown>)?.type === producerType) {
        existing.close();
        userMedia.producers.delete(existingId);
      }
    }

    try {
      const producer = await userMedia.sendTransport.produce({
        kind: data.kind,
        rtpParameters: data.rtpParameters as RtpParameters,
        // Server-derived appData only — never persist client-controlled fields
        appData: { type: producerType, userId },
      });

      userMedia.producers.set(producer.id, producer);

      // If muted (self or server) at join, pause the MIC producer immediately.
      // Screen audio is intentionally exempt — mute means "mute my microphone",
      // system audio keeps flowing for muted/PTT sharers.
      if (producerType === 'audio' && (userMedia.selfMute || userMedia.serverMuted)) {
        producer.pause();
      }

      // A "speaking" the client sent before its microphone producer existed
      // was not broadcast (voice:speaking): broadcast it now that it does, for
      // the session that is still in the channel
      if (producerType === 'audio' && userMedia.speakingRequested === true && mayShowSpeaking(channelId, userMedia)) {
        io.to(`channel:${channelId}`).emit('voice:speaking', { channelId, userId, speaking: true });
      }

      producer.on('transportclose', () => {
        userMedia.producers.delete(producer.id);
      });

      // ACK the client with the server-side producerId
      ack({ producerId: producer.id });

      // Create Consumers for all other users in the channel (in parallel)
      const channelUsers = voiceChannelUsers.get(channelId);
      if (channelUsers) {
        const consumerPromises: Promise<void>[] = [];
        for (const [otherUserId, otherMedia] of channelUsers.entries()) {
          if (otherUserId === userId) continue;
          if (!otherMedia.recvTransport || !otherMedia.rtpCapabilities) continue;

          consumerPromises.push(createConsumerForUser(io, channelId, otherUserId, otherMedia, producer, userId));
        }
        const results = await Promise.allSettled(consumerPromises);

        // Retry once for transient failures (consumer creation can fail due to timing)
        const retryTargets = [...channelUsers.entries()].filter(([uid]) => uid !== userId);
        const retryPromises: Promise<void>[] = [];
        results.forEach((result, i) => {
          if (result.status === 'rejected' && retryTargets[i]) {
            const [otherUserId, otherMedia] = retryTargets[i];
            if (otherMedia.recvTransport && otherMedia.rtpCapabilities && !otherMedia.recvTransport.closed) {
              console.warn(`[Voice] Retrying consumer creation for ${otherUserId}`);
              retryPromises.push(createConsumerForUser(io, channelId, otherUserId, otherMedia, producer, userId));
            }
          }
        });
        if (retryPromises.length > 0) {
          await Promise.allSettled(retryPromises);
        }
      }
    } catch (err) {
      console.error(`[Voice] produce failed for ${userId}:`, describeCaughtErrorWithStack(err));
      ack({ error: 'Failed to create producer' });
    }
  });

  // ── voice:producer:close ──────────────────────────────────────────────
  // Client closes a specific producer (screen-share stop, error rollback).
  // Closing fires 'producerclose' on every remote Consumer, which notifies
  // each viewer via voice:producer_closed. Without this event, stopped-share
  // producers leaked server-side until the user left the channel.
  on('voice:producer:close', (data: { producerId: string }) => {
    if (!socketRateLimit(socket, 'voice:producer:close', 30)) return;
    if (!data || typeof data !== 'object' || !isString(data.producerId)) return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    // Ownership guard: only the socket that owns the live session may close producers
    if (!userMedia || userMedia.socketId !== socket.id) return;

    const producer = userMedia.producers.get(data.producerId);
    if (!producer) return;

    producer.close();
    userMedia.producers.delete(data.producerId);
  });

  // ── voice:rtp_capabilities ────────────────────────────────────────────
  on('voice:rtp_capabilities', async (data: { rtpCapabilities: unknown }) => {
    if (!socketRateLimit(socket, 'voice:rtp_capabilities', 10)) return;
    if (!data || typeof data !== 'object' || !data.rtpCapabilities || typeof data.rtpCapabilities !== 'object') return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (!userMedia) return;

    userMedia.rtpCapabilities = data.rtpCapabilities as RtpCapabilities;

    // Now that we know this user's capabilities, create Consumers for
    // all existing Producers in the channel (in parallel)
    const channelUsers = voiceChannelUsers.get(channelId);
    if (!channelUsers) return;

    const consumerPromises: Promise<void>[] = [];
    for (const [otherUserId, otherMedia] of channelUsers.entries()) {
      if (otherUserId === userId) continue;
      for (const producer of otherMedia.producers.values()) {
        consumerPromises.push(createConsumerForUser(io, channelId, userId, userMedia, producer, otherUserId));
      }
    }
    await Promise.allSettled(consumerPromises);
  });

  // ── voice:consumer:resume ─────────────────────────────────────────────
  on('voice:consumer:resume', async (data: { consumerId: string }) => {
    if (!socketRateLimit(socket, 'voice:consumer:resume', 60)) return;
    if (!data || typeof data !== 'object' || !isString(data.consumerId)) return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (!userMedia) return;

    const consumer = userMedia.consumers.get(data.consumerId);
    if (consumer) {
      // Server-deafen enforcement: a deafened user's audio consumers stay paused
      // server-side so a modified client cannot keep listening. Video (screen
      // share) is deliberately not blocked — deafen only silences audio.
      if (userMedia.serverDeafened && consumer.kind === 'audio') return;
      try {
        await consumer.resume();
      } catch (err) {
        console.error(`[Voice] consumer.resume failed for ${userId}:`, describeCaughtErrorWithStack(err));
      }
    }
  });

  /** Helper: emit full voice:state_update for a user.
   *  Broadcast to the channel's visibility room (VIEW_CHANNEL-scoped), not the
   *  whole server — private voice channels must not leak state to non-viewers. */
  function emitStateUpdate(channelId: string, uid: string, media: UserMediaState) {
    io.to(`channel:${channelId}`).emit('voice:state_update', {
      channelId,
      userId: uid,
      selfMute: media.selfMute,
      selfDeaf: media.selfDeaf,
      serverMuted: media.serverMuted,
      serverDeafened: media.serverDeafened,
    });
  }

  /** Helper: pause the MIC producer for a user.
   *  Filters by appData.type — mute means "mute my microphone"; screen-share
   *  system audio must keep flowing for muted/PTT sharers. */
  function pauseUserAudio(media: UserMediaState) {
    for (const producer of media.producers.values()) {
      if (isMicProducer(producer)) {
        producer.pause();
      }
    }
  }

  /** Helper: resume the MIC producer (only if neither selfMute nor serverMuted) */
  function resumeUserAudioIfAllowed(media: UserMediaState) {
    if (media.selfMute || media.serverMuted) return;
    for (const producer of media.producers.values()) {
      if (isMicProducer(producer)) {
        producer.resume();
      }
    }
  }

  // ── voice:mute ────────────────────────────────────────────────────────
  on('voice:mute', (muted: boolean) => {
    if (!socketRateLimit(socket, 'voice:mute', 120)) return;
    if (typeof muted !== 'boolean') return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (!userMedia) return;

    // If server-muted, user cannot unmute themselves
    if (!muted && userMedia.serverMuted) return;

    const wasMuted = userMedia.selfMute;
    userMedia.selfMute = muted;

    if (muted) {
      pauseUserAudio(userMedia);
    } else {
      resumeUserAudioIfAllowed(userMedia);
    }

    mirrorVoiceStateUpdate(io, channelId, userId, userMedia);
    emitStateUpdate(channelId, userId, userMedia);
    showSelfMuteChange(channelId, userMedia, wasMuted);
  });

  // ── voice:deaf ────────────────────────────────────────────────────────
  on('voice:deaf', (deafened: boolean) => {
    if (!socketRateLimit(socket, 'voice:deaf', 120)) return;
    if (typeof deafened !== 'boolean') return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (!userMedia) return;

    // If server-deafened, user cannot undeafen themselves
    if (!deafened && userMedia.serverDeafened) return;

    const wasMuted = userMedia.selfMute;
    userMedia.selfDeaf = deafened;

    // Deafen implies mute — if deafening, also mute
    if (deafened && !userMedia.selfMute) {
      userMedia.selfMute = true;
      pauseUserAudio(userMedia);
    }

    mirrorVoiceStateUpdate(io, channelId, userId, userMedia);
    emitStateUpdate(channelId, userId, userMedia);
    showSelfMuteChange(channelId, userMedia, wasMuted);
  });

  // ── voice:speaking ────────────────────────────────────────────────────
  // Two budgets, each latest-wins (applyLatestState) and counted apart: the
  // producer state may never be lost to the indicator's limit, and an event
  // over either budget is applied when its window ends instead of being
  // dropped. The producer's sits well above what an honest client sends; the
  // indicator's, which reaches every viewer of the channel, at that figure, so
  // a choppy speaker's ring still follows them live.
  on('voice:speaking', (speaking: boolean) => {
    if (typeof speaking !== 'boolean') return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (userMedia) userMedia.speakingRequested = speaking;
    // A held state belongs to the session it was sent in: a leave, or a
    // rejoin (a new UserMediaState), drops it
    const sameSession = () => isCurrentSession(channelId, userMedia);

    applyLatestState(socket, 'voice:speaking:producer', SPEAKING_EVENTS_PER_MINUTE, () => {
      // Only control producers if not self-muted AND not server-muted (read
      // when applied: a held state can run after a mute)
      if (!userMedia || !sameSession() || userMedia.selfMute || userMedia.serverMuted) return;
      for (const producer of userMedia.producers.values()) {
        if (isMicProducer(producer)) {
          if (speaking) runProducerOp(() => producer.resume(), 'resume');
          else runProducerOp(() => producer.pause(), 'pause');
        }
      }
    });

    applyLatestState(socket, 'voice:speaking', SPEAKING_INDICATOR_EVENTS_PER_MINUTE, () => {
      if (!userMedia || !sameSession()) return;
      // "Speaking" only for a session that can be heard: one holding a
      // microphone producer (a member without SPEAK holds none), neither
      // self-muted nor server-muted. Read when applied: a held state can run
      // after the producer closed or a mute. "Not speaking" always goes out,
      // or a ring shown earlier would stay on.
      if (speaking && !mayShowSpeaking(channelId, userMedia)) return;
      // Channel visibility room — private voice channels must not leak activity server-wide
      io.to(`channel:${channelId}`).emit('voice:speaking', { channelId, userId, speaking });
    });
  });

  // ── voice:server_mute (force-mute another user) ────────────────────────
  on('voice:server_mute', async (data: unknown) => {
    if (!socketRateLimit(socket, 'voice:server_mute', 20)) return;
    if (!data || typeof data !== 'object') return;
    const { userId: targetId, muted } = data as { userId: string; muted: boolean };
    if (typeof targetId !== 'string' || typeof muted !== 'boolean') return;

    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;
    const serverId = channelServerMap.get(channelId);
    if (!serverId) return;

    // Permission check: MUTE_MEMBERS
    const canMute = await hasChannelPermission(userId, channelId, serverId, Permissions.MUTE_MEMBERS);
    if (!canMute) {
      socket.emit('voice:error', { message: 'You do not have permission to mute members.' });
      return;
    }

    // Hierarchy check: can't mute users with equal/higher role
    const actorHighest = await getHighestRolePosition(userId, serverId);
    const targetHighest = await getHighestRolePosition(targetId, serverId);
    if (actorHighest !== Infinity && targetHighest >= actorHighest) {
      socket.emit('voice:error', { message: 'Cannot mute a member with an equal or higher role.' });
      return;
    }

    const targetMedia = voiceChannelUsers.get(channelId)?.get(targetId);
    if (!targetMedia) return;

    targetMedia.serverMuted = muted;
    setServerMutePersist(serverId, targetId, muted);

    if (muted) {
      pauseUserAudio(targetMedia);
      // The target's ring goes off now, whatever its latest state: that state
      // is the latest SENT, not the latest broadcast, and a "not speaking" the
      // indicator's budget is holding leaves the ring lit until its window
      // ends (a "not speaking" more is harmless). No notice on un-mute: the
      // gate lets its next "speaking" through.
      io.to(`channel:${channelId}`).emit('voice:speaking', { channelId, userId: targetId, speaking: false });
    } else {
      resumeUserAudioIfAllowed(targetMedia);
    }

    mirrorVoiceStateUpdate(io, channelId, targetId, targetMedia);
    emitStateUpdate(channelId, targetId, targetMedia);
  });

  // ── voice:server_deafen (force-deafen another user) ────────────────────
  on('voice:server_deafen', async (data: unknown) => {
    if (!socketRateLimit(socket, 'voice:server_deafen', 20)) return;
    if (!data || typeof data !== 'object') return;
    const { userId: targetId, deafened } = data as { userId: string; deafened: boolean };
    if (typeof targetId !== 'string' || typeof deafened !== 'boolean') return;

    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;
    const serverId = channelServerMap.get(channelId);
    if (!serverId) return;

    // Permission check: DEAFEN_MEMBERS
    const canDeafen = await hasChannelPermission(userId, channelId, serverId, Permissions.DEAFEN_MEMBERS);
    if (!canDeafen) {
      socket.emit('voice:error', { message: 'You do not have permission to deafen members.' });
      return;
    }

    const actorHighest = await getHighestRolePosition(userId, serverId);
    const targetHighest = await getHighestRolePosition(targetId, serverId);
    if (actorHighest !== Infinity && targetHighest >= actorHighest) {
      socket.emit('voice:error', { message: 'Cannot deafen a member with an equal or higher role.' });
      return;
    }

    const targetMedia = voiceChannelUsers.get(channelId)?.get(targetId);
    if (!targetMedia) return;

    targetMedia.serverDeafened = deafened;
    setServerDeafenPersist(serverId, targetId, deafened);

    // Enforce server-side: pause/resume the target's AUDIO consumers so a modified
    // client cannot keep listening while server-deafened. Video (screen share)
    // stays — deafen only silences audio. voice:consumer:resume is also guarded.
    for (const consumer of targetMedia.consumers.values()) {
      if (consumer.kind !== 'audio') continue;
      const op = deafened ? consumer.pause() : consumer.resume();
      op.catch((err) => console.warn(`[Voice] Failed to ${deafened ? 'pause' : 'resume'} consumer on server-deafen:`, describeCaughtError(err)));
    }

    // Deafen implies mute — if deafening, also server-mute
    if (deafened && !targetMedia.serverMuted) {
      targetMedia.serverMuted = true;
      setServerMutePersist(serverId, targetId, true);
      pauseUserAudio(targetMedia);
    }

    // Deafen implies mute: the target's ring goes off now, whatever its latest
    // state (as at a server mute, above). No notice on un-deafen: the gate
    // lets its next "speaking" through.
    if (deafened) {
      io.to(`channel:${channelId}`).emit('voice:speaking', { channelId, userId: targetId, speaking: false });
    }

    mirrorVoiceStateUpdate(io, channelId, targetId, targetMedia);
    emitStateUpdate(channelId, targetId, targetMedia);
  });

  // ── voice:force_move (move another user to a different voice channel) ──
  // Supports cross-channel: actor does NOT need to be in the same channel as target.
  on('voice:force_move', async (data: unknown) => {
    if (!socketRateLimit(socket, 'voice:force_move', 10)) return;
    if (!data || typeof data !== 'object') return;
    const { userId: targetId, targetChannelId } = data as { userId: string; targetChannelId: string };
    if (typeof targetId !== 'string' || typeof targetChannelId !== 'string') return;

    // Find which channel the target is in (search all voice channels)
    let sourceChannelId: string | null = null;
    let targetMedia: UserMediaState | undefined;
    for (const [chId, users] of voiceChannelUsers) {
      const media = users.get(targetId);
      if (media) {
        sourceChannelId = chId;
        targetMedia = media;
        break;
      }
    }
    if (!sourceChannelId || !targetMedia) {
      socket.emit('voice:error', { message: 'User is not in a voice channel.' });
      return;
    }

    // Secure voice channels are opaque to moderators (spec §21): moving a
    // member OUT would confirm their presence in one, and no one can be
    // moved INTO one without an invite. Same error as "not in voice" so the
    // response is opacity-indistinguishable.
    if (secureVoiceChannels.has(sourceChannelId)) {
      socket.emit('voice:error', { message: 'User is not in a voice channel.' });
      return;
    }

    const serverId = channelServerMap.get(sourceChannelId);
    if (!serverId) return;

    // Permission check: MOVE_MEMBERS (check against server-level permission)
    const canMove = await hasServerPermission(userId, serverId, Permissions.MOVE_MEMBERS);
    if (!canMove) {
      socket.emit('voice:error', { message: 'You do not have permission to move members.' });
      return;
    }

    const actorHighest = await getHighestRolePosition(userId, serverId);
    const targetHighest = await getHighestRolePosition(targetId, serverId);
    if (actorHighest !== Infinity && targetHighest >= actorHighest) {
      socket.emit('voice:error', { message: 'Cannot move a member with an equal or higher role.' });
      return;
    }

    // Validate target channel exists, is voice, is in the same server.
    // Secure targets are rejected with the same error as nonexistent ones —
    // force-moving someone INTO an invite-only E2E room is never allowed, and
    // the response must not reveal that the channel exists.
    const targetChannel = await prisma.channel.findUnique({
      where: { id: targetChannelId },
      select: { serverId: true, type: true, secure: true },
    });
    if (!targetChannel || targetChannel.type !== 'voice' || targetChannel.serverId !== serverId || targetChannel.secure) {
      socket.emit('voice:error', { message: 'Invalid target voice channel.' });
      return;
    }

    // Check that the target user has CONNECT permission on the destination channel.
    // Without this check, force_move could be abused to place users in channels they
    // are not allowed to join (effectively a voice-kick disguised as a move).
    const targetCanConnect = await hasChannelPermission(targetId, targetChannelId, serverId, Permissions.CONNECT);
    if (!targetCanConnect) {
      socket.emit('voice:error', { message: 'Target user does not have permission to join that channel.' });
      return;
    }

    // Check capacity of target channel
    const targetChanUsers = voiceChannelUsers.get(targetChannelId);
    const limits = await getEffectiveLimits(serverId);
    if (targetChanUsers && targetChanUsers.size >= limits.maxVoiceUsersPerChannel) {
      socket.emit('voice:error', { message: 'Target voice channel is full.' });
      return;
    }
    const targetSocketId = targetMedia.socketId;

    // Use io.to() instead of local socket lookup — works cross-node with Redis adapter
    io.to(targetSocketId).emit('voice:force_moved', { channelId: sourceChannelId, userId: targetId, targetChannelId });

    // The actual channel switch is handled client-side:
    // the target client receives voice:force_moved, calls leaveChannel() then joinChannel(targetChannelId)
  });

  // (The P2P `voice:signal` of voice channels went with the SFU and has no
  // handler: no client release sends it, Socket.IO drops an event nothing
  // listens for, and dispatchVoiceEvent drops one an older node relays.
  // DM calls signal over dm:voice:signal, in dmVoiceHandler.)

  // ── voice:e2e:key / voice:e2e:key_request (spec §21) ──────────────────
  // Sealed media sender keys for secure voice channels, relayed between two
  // participants of the SAME channel. The server verifies co-presence and
  // shape only — the envelope is NEVER parsed (olm1 opaque relay, the
  // dm:voice:signal precedent). Runs on the Router-owning node, where
  // voiceChannelUsers is authoritative for every participant.
  on('voice:e2e:key', (data: unknown) => {
    if (!socketRateLimit(socket, 'voice:e2e:key', 120)) return;
    const channelId = socket.data.voiceChannelId as string | undefined;
    if (!channelId || !secureVoiceChannels.has(channelId)) return;
    if (!data || typeof data !== 'object') return;
    const { to, envelope } = data as { to?: unknown; envelope?: unknown };
    if (typeof to !== 'string' || !to || to === userId) return;
    if (typeof envelope !== 'string' || envelope.length === 0 || envelope.length > VOICE_KEY_ENVELOPE_MAX) return;
    if (!envelope.startsWith('{"v":1,"e":"olm1"')) return;
    const channelUsers = voiceChannelUsers.get(channelId);
    const sender = channelUsers?.get(userId);
    const target = channelUsers?.get(to);
    if (!sender || !target) return;
    // io.to(socketId) works across nodes via the Redis adapter
    io.to(target.socketId).emit('voice:e2e:key', {
      channelId,
      from: userId,
      fromDeviceId: sender.e2eDeviceId ?? '',
      envelope,
    });
  });

  on('voice:e2e:key_request', (data: unknown) => {
    if (!socketRateLimit(socket, 'voice:e2e:key_request', 20)) return;
    const channelId = socket.data.voiceChannelId as string | undefined;
    if (!channelId || !secureVoiceChannels.has(channelId)) return;
    if (!data || typeof data !== 'object') return;
    const { to } = data as { to?: unknown };
    if (typeof to !== 'string' || !to || to === userId) return;
    const target = voiceChannelUsers.get(channelId)?.get(to);
    if (!target) return;
    io.to(target.socketId).emit('voice:e2e:key_request', { channelId, from: userId });
  });

  // ── Screen sharing ────────────────────────────────────────────────────
  // The client claims the sharer slot BEFORE producing (the server derives
  // screen producer authorization from the active sharer), so start must ACK —
  // the client needs to know whether it may proceed.
  on('voice:screen_share:start', (callback?: (response: { ok: boolean; error?: string; annotationsVersion?: number }) => void) => {
    const ack = (response: { ok: boolean; error?: string; annotationsVersion?: number }) => {
      if (typeof callback === 'function') callback(response);
    };
    if (!socketRateLimit(socket, 'voice:screen_share', 10)) { ack({ ok: false, error: 'Rate limited' }); return; }
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) { ack({ ok: false, error: 'Not in a voice channel' }); return; }
    // Audio-only v1 (spec §21) — the produce path also rejects screen kinds
    if (secureVoiceChannels.has(channelId)) {
      ack({ ok: false, error: 'Screen sharing is not available in secure voice channels' });
      return;
    }

    // Only one sharer per channel (re-claim by the same user is idempotent —
    // covers a retry after a failed produce that never reached stop)
    const currentSharer = screenSharers.get(channelId);
    if (currentSharer && currentSharer !== userId) {
      ack({ ok: false, error: 'Someone else is already sharing in this channel' });
      return;
    }

    screenSharers.set(channelId, userId);
    // Same-user re-claim must preserve the in-progress annotation scene
    mirrorScreenShare(io, channelId, userId, currentSharer === userId);
    io.to(`channel:${channelId}`).emit('voice:screen_share:start', { channelId, userId });
    // The annotation wire version THIS cluster validates — the sharer's client
    // hides the v2 tools when it is missing or 1 (old server, or the
    // annotations_v2 flag turned off), so nothing it draws gets rejected
    // after the local echo already painted it.
    // (Inline rather than imported from annotationHandler: several suites mock
    // that module down to handleAnnotationEvents.)
    ack({ ok: true, annotationsVersion: isFeatureEnabled('annotations_v2') ? 2 : 1 });
  });

  on('voice:screen_share:stop', () => {
    if (!socketRateLimit(socket, 'voice:screen_share', 10)) return;
    const channelId = socket.data.voiceChannelId as string;
    if (!channelId) return;

    // Only the current sharer can stop
    if (screenSharers.get(channelId) !== userId) return;

    screenSharers.delete(channelId);
    mirrorScreenShare(io, channelId, null);

    // Close this user's screen producers server-side (defense in depth — the
    // client also sends voice:producer:close per producer). Closing notifies
    // every viewer's Consumer via 'producerclose'. Without this, stopped-share
    // producers leaked until the user left voice, and the SECOND share of a
    // session hit the producer cap and hung the client (the core HIGH-1 bug).
    const userMedia = voiceChannelUsers.get(channelId)?.get(userId);
    if (userMedia) {
      for (const [producerId, producer] of userMedia.producers) {
        const producerType = (producer.appData as Record<string, unknown>)?.type;
        if (producerType === 'screen-video' || producerType === 'screen-audio') {
          producer.close();
          userMedia.producers.delete(producerId);
        }
      }
    }

    io.to(`channel:${channelId}`).emit('voice:screen_share:stop', { channelId, userId });
  });

  // ── Disconnect cleanup ────────────────────────────────────────────────
  on('disconnecting', () => {
    leaveCurrentVoiceChannel(io, socket, userId);
  });

  return handlers;
}

// ─── Registration & multi-node routing (HIGH-15) ────────────────────────────
// A voice channel's mediasoup Router lives on exactly ONE node; every voice
// event for that channel must execute there. The wrappers below decide per
// event: local session → run in place; session owned by another node → relay
// the event over Redis pub/sub (voiceRelay), where it is dispatched against a
// shim via dispatchVoiceEvent().

/** Events routed by the participant's current session (local vs remote-owned). */
const ROUTED_VOICE_EVENTS = [
  'voice:leave', 'voice:transport:connect', 'voice:produce', 'voice:producer:close',
  'voice:rtp_capabilities', 'voice:consumer:resume', 'voice:mute', 'voice:deaf',
  'voice:speaking', 'voice:server_mute', 'voice:server_deafen',
  'voice:screen_share:start', 'voice:screen_share:stop',
  'voice:e2e:key', 'voice:e2e:key_request',
] as const;

/** Events whose LAST argument is a client ACK callback (forwarded cross-node). */
const ACK_VOICE_EVENTS = new Set<string>(['voice:transport:connect', 'voice:produce', 'voice:screen_share:start']);

/** The annotation wire version THIS node validates, stamped onto a successful
 *  share-claim ack (see the relay dispatch below and the local handler). */
function withLocalAnnotationsVersion(response: unknown): unknown {
  if (!response || typeof response !== 'object' || (response as { ok?: unknown }).ok !== true) return response;
  return { ...(response as object), annotationsVersion: isFeatureEnabled('annotations_v2') ? 2 : 1 };
}

export function handleVoiceEvents(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  socket: Socket<ClientToServerEvents, ServerToClientEvents>
) {
  const userId = socket.data.userId as string;
  const handlers = createVoiceHandlers(io, socket);

  // ── voice:join — channel ownership decides WHERE the join executes ─────
  socket.on('voice:join', async (channelId: string, state?: { selfMute: boolean; selfDeaf: boolean }) => {
    // Routing guard only (separate bucket) — the join handler itself keeps its
    // own 'voice:join' limit, so local joins are not double-charged.
    if (!socketRateLimit(socket, 'voice:join:route', 30)) return;
    if (!isString(channelId)) return;

    // AUTHORIZE BEFORE ROUTING. Everything below this point is observable to
    // the caller: claiming ownership writes `voice:channel:node:{id}`, and a
    // remote-owned channel force-leaves whatever call the caller was already
    // in. For a secure channel that difference IS the §19 oracle the inner
    // handler's unified error message exists to remove — a prober's own DM
    // call dying tells them a channel exists at that id and is live on another
    // node — and it is a self-inflicted DoS any user can trigger with a
    // guessed id. A joinable channel routes exactly as before and is
    // authorized again by the handler, which has to do it anyway: relayed
    // joins arrive there without passing through here.
    const routed = await prisma.channel.findUnique({
      where: { id: channelId },
      select: { serverId: true, type: true, secure: true },
    });
    // Nonexistent, not a voice channel, or a SECURE one this user is not a
    // member of — all three answer identically, pay the same tolls, and touch
    // no cluster state. Opacity is not only about the message: a prober reads
    // the difference just as well from a side effect, or from which ids are
    // still being answered once a bucket is spent.
    const joinable = routed?.type === 'voice'
      && (!routed.secure
        || await hasChannelPermission(userId, channelId, routed.serverId, Permissions.CONNECT));
    if (!joinable) {
      // The tolls the inner handler charges before it would have answered.
      // Skipping them let a prober spend the inner bucket on random ids and
      // then tell a real secure channel apart by the fact that it still
      // replies — the same oracle, rebuilt out of rate limiting.
      if (!socketRateLimit(socket, 'voice:join', 10)) return;
      if (!isFeatureEnabled('voice')) {
        socket.emit('voice:error', { message: 'Voice channels are currently disabled' });
        return;
      }
      socket.emit('voice:error', { message: 'Voice channel not found.' });
      return;
    }

    let ownerNodeId: string;
    try {
      // A takeover from a dead owner announces the departures it reaped,
      // except for a user already holding a session in the channel here. A
      // claim this node wins while it holds mirrored sessions of the channel
      // proves those were reaped (everyone was told they left): they end here
      // first, and the joining socket is not asked to join again.
      ownerNodeId = await resolveOrClaimChannelOwner(
        io,
        channelId,
        (uid) => voiceChannelUsers.get(channelId)?.has(uid) === true,
        () => {
          if (!mirroredChannels.has(channelId)) return undefined;
          const map = voiceChannelUsers.get(channelId);
          return () => abandonLostChannel(io, channelId, { owner: null, map, joining: { userId, socketId: socket.id } });
        },
      );
    } catch (err) {
      console.error(`[Voice] Channel ownership resolution failed for ${channelId}:`, describeCaughtErrorWithStack(err));
      socket.emit('voice:error', { message: 'Voice server unavailable. Please try again later.' });
      return;
    }

    // Moving away from a previous REMOTE session (different channel or owner)
    const prev = getRemoteSession(socket.id);
    if (prev && (prev.channelId !== channelId || prev.ownerNodeId !== ownerNodeId)) {
      void relayVoiceEvent(prev.ownerNodeId, 'voice:leave', socket, []);
      clearRemoteSession(socket.id);
    }

    if (ownerNodeId === NODE_ID()) {
      await handlers['voice:join'](channelId, state);
      return;
    }

    // Remote-owned channel: end any LOCALLY-owned session first (mutual
    // exclusion), then hand the join to the owner. The client's transports
    // will connect straight to the owner's mediasoup via its announced IP —
    // only the signaling is relayed.
    leaveCurrentVoiceChannel(io, socket, userId, { force: true });
    await leaveCurrentDMVoiceChannel(io, socket, userId, { force: true });
    setRemoteSession(socket.id, { userId, channelId, ownerNodeId });
    // Internal relay ACK (dispatch auto-acks non-client-ACK events): if the
    // owner dies mid-join or errors, the client gets voice:error instead of a
    // silent forever-hang, and the stale session record is cleared.
    void relayVoiceEvent(ownerNodeId, 'voice:join', socket, [channelId, state ?? null], (response) => {
      const r = response as { ok?: boolean; error?: string } | undefined;
      if (r?.ok) return;
      if (getRemoteSession(socket.id)?.channelId === channelId) clearRemoteSession(socket.id);
      socket.emit('voice:error', { message: 'Voice server unavailable. Please try again later.' });
    });
  });

  // ── Session-routed events ───────────────────────────────────────────────
  for (const event of ROUTED_VOICE_EVENTS) {
    const handler = handlers[event];
    socket.on(event as 'voice:leave', (...args: unknown[]) => {
      // Local session → run in place, returning the handler's promise so
      // awaiting callers (and tests) observe completion
      if (socket.data.voiceChannelId) return handler(...args);

      const session = getRemoteSession(socket.id);
      if (session) {
        if (event === 'voice:speaking') {
          // Its own latest-wins budget instead of the shared one below: a
          // speaking state dropped here never reaches the owner, which then
          // keeps the mic producer paused (#90), and a choppy speaker must not
          // spend the budget the other voice events share
          applyLatestState(socket, 'voice:relay:speaking', SPEAKING_EVENTS_PER_MINUTE, () => {
            if (getRemoteSession(socket.id) !== session) return; // that session ended
            void relayVoiceEvent(session.ownerNodeId, event, socket, args);
          });
          return;
        }
        if (!socketRateLimit(socket, 'voice:relay', 600)) return;
        let ack: ((response: unknown) => void) | undefined;
        if (ACK_VOICE_EVENTS.has(event) && typeof args[args.length - 1] === 'function') {
          const clientAck = args.pop() as (response: unknown) => void;
          // The OWNER answers the share claim, but annotation ops are validated
          // on the sharer's HOME node (annotationHandler runs on this socket's
          // node, relay-free). During a rolling deploy the two can run
          // different code, so the wire version this client may use is THIS
          // node's — stamp it over whatever the owner said.
          ack = event === 'voice:screen_share:start'
            ? (response) => clientAck(withLocalAnnotationsVersion(response))
            : clientAck;
        }
        void relayVoiceEvent(session.ownerNodeId, event, socket, args, ack);
        if (event === 'voice:leave') clearRemoteSession(socket.id);
        return;
      }

      // No session anywhere — handlers no-op / ack an error safely
      return handler(...args);
    });
  }

  // ── voice:force_move — routed by the TARGET's channel owner ────────────
  // (the actor may not be in any voice channel; cross-channel moves are supported)
  socket.on('voice:force_move', async (data: unknown) => {
    let ownerNodeId: string | null = null;
    const targetId = (data as { userId?: unknown } | null)?.userId;
    if (typeof targetId === 'string') {
      try {
        const redis = getRedis();
        const targetChannelId = await redis.get(`voice:user:${targetId}`);
        if (targetChannelId) ownerNodeId = await redis.get(`voice:channel:node:${targetChannelId}`);
      } catch (err) {
        console.warn('[Voice] force_move target owner lookup failed:', describeCaughtError(err));
      }
    }
    if (ownerNodeId && ownerNodeId !== NODE_ID()) {
      if (!socketRateLimit(socket, 'voice:relay', 600)) return;
      void relayVoiceEvent(ownerNodeId, 'voice:force_move', socket, [data]);
      return;
    }
    await handlers['voice:force_move'](data);
  });

  // ── Disconnect — relay to the owner if the session lives elsewhere ─────
  socket.on('disconnecting', () => {
    const session = getRemoteSession(socket.id);
    if (session) {
      void relayVoiceEvent(session.ownerNodeId, 'disconnecting', socket, []);
      clearRemoteSession(socket.id);
      return;
    }
    handlers['disconnecting']();
  });
}

// Owner-side handler tables for remote participants, keyed by socketId. Must be
// stable across relayed events — socket.data written at join persists here.
const shimHandlerTables = new Map<string, VoiceHandlerTable>();

/**
 * Execute a relayed voice event on this (Router-owning) node against the
 * participant's shim. Wired into voiceRelay by index.ts.
 */
export async function dispatchVoiceEvent(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  shim: VoiceSocket,
  event: string,
  args: unknown[],
  ack?: (response: unknown) => void,
): Promise<void> {
  let table = shimHandlerTables.get(shim.id);
  if (!table) {
    table = createVoiceHandlers(io, shim);
    shimHandlerTables.set(shim.id, table);
  }
  const handler = table[event];
  if (!handler) return;
  try {
    if (ack && ACK_VOICE_EVENTS.has(event)) {
      // Client-facing ACK — the handler invokes it itself (produce, etc.)
      await handler(...args, ack);
    } else {
      // Internal relay ACK (e.g. voice:join): auto-ack success on completion;
      // a throw is acked with an error shape by handleRelayMessage's catch.
      await handler(...args);
      ack?.({ ok: true });
    }
  } finally {
    // A completed leave/disconnect ends this remote participant. Same for a
    // cross-node force_move by a moderator with NO session on this node —
    // nothing will ever relay a leave for them here, so the table would leak.
    if (
      event === 'voice:leave' || event === 'disconnecting'
      || (event === 'voice:force_move' && !shim.data.voiceChannelId)
    ) {
      shimHandlerTables.delete(shim.id);
    }
  }
}

/**
 * Tear down every session in the given channels after their mediasoup worker
 * died (MED-7). The C++ transports are already gone; this evicts the stranded
 * server-side state, broadcasts voice:user_left, and tells each participant's
 * client to rejoin — otherwise users sit in a silently dead channel until they
 * manually leave. Wired to mediasoupManager.onWorkerDeath by index.ts.
 */
export function handleWorkerDeath(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelIds: string[],
): void {
  for (const channelId of channelIds) {
    const users = voiceChannelUsers.get(channelId);
    if (!users) continue;
    console.warn(`[Voice] Worker died — evicting ${users.size} participant(s) from channel ${channelId}`);
    for (const [uid, media] of [...users.entries()]) {
      io.to(media.socketId).emit('voice:error', {
        message: 'Voice server restarted — please rejoin the voice channel.',
      });
      // Shim-based leave: works for local sockets AND relayed participants;
      // all close() calls are safe no-ops on the already-dead C++ handles
      const shim: VoiceSocket = {
        id: media.socketId,
        data: { userId: uid, voiceChannelId: channelId },
        emit: (() => true) as VoiceSocket['emit'],
        join: (room) => { io.in(media.socketId).socketsJoin(room); },
        leave: (room) => { io.in(media.socketId).socketsLeave(room); },
      };
      leaveCurrentVoiceChannel(io, shim, uid);
      shimHandlerTables.delete(media.socketId);
      dropShim(media.socketId);
    }
  }
}

/**
 * Tear down every live voice session in ONE channel (the channel was deleted).
 * Runs on whichever node receives the cluster broadcast; only the
 * Router-owning node holds sessions for the channel, others no-op. Same shim
 * pattern as worker death, but here the C++ handles are alive and
 * leaveCurrentVoiceChannel closes them properly.
 */
export function cleanupChannelVoice(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
): void {
  const users = voiceChannelUsers.get(channelId);
  if (!users || users.size === 0) return;
  console.log(`[Voice] Channel ${channelId} deleted — evicting ${users.size} participant(s)`);
  for (const [uid, media] of [...users.entries()]) {
    io.to(media.socketId).emit('voice:error', { message: 'This voice channel no longer exists.' });
    const shim: VoiceSocket = {
      id: media.socketId,
      data: { userId: uid, voiceChannelId: channelId },
      emit: (() => true) as VoiceSocket['emit'],
      join: (room) => { io.in(media.socketId).socketsJoin(room); },
      leave: (room) => { io.in(media.socketId).socketsLeave(room); },
    };
    leaveCurrentVoiceChannel(io, shim, uid);
    clearEvictedLocalSocket(io, media.socketId);
    shimHandlerTables.delete(media.socketId);
    dropShim(media.socketId);
  }
}

/**
 * Shim-based eviction clears voiceChannelId on the SHIM. When the evicted
 * participant is local to this (Router-owning) node, their real Socket keeps
 * the id — and the routed-event wrapper would go on running handlers for a
 * channel they were evicted from (a removed member could still inject
 * voice:speaking / key_request events into an E2E channel's room). Mirrors the
 * real-socket clear cleanupServerVoice already does.
 */
function clearEvictedLocalSocket(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  socketId: string,
): void {
  const real = io.sockets.sockets.get(socketId);
  if (real) real.data.voiceChannelId = undefined;
}

/**
 * End every session of a channel this node no longer owns: a peer reaped
 * the channel or took it over while this node's heartbeat had lapsed, and
 * announced each row it found (each departure with a version) to the nodes
 * subscribed then. Writes nothing to Redis and announces no departure: the
 * channel's state there is no longer this node's. A session no reap can
 * have announced (its arrival went out before its join was confirmed
 * written) is announced by its own write's answer under the one rule for
 * departures (departAfterWrite): its join's refusal, or its leave's. What
 * the reap could not reach is this node's own viewers
 * when its subscriber was down: once the sessions have ended, those sockets
 * (this node's of `channel:{id}`, and no other node's) get the channel's
 * occupancy as Redis holds it now, read once, as a snapshot
 * (replayLostChannelToLocalViewers; the space id is the one the channel's
 * local map held, read before it is deleted). For each session it closes
 * the consumers, producers and transports, takes the socket out of the
 * voice room, and asks it to join again (`voice:rejoin`), which goes through
 * the owner as it is now. A LOCAL socket is reached as the Socket itself
 * (`io.sockets.sockets`): its room leave, its channel field and the event
 * stay on this node. A relayed participant's socket lives on its home node:
 * it is reached through the adapter (`io.in(id).socketsLeave`, `io.to(id)`),
 * which publishes to every node and the home node applies, the way its shim
 * does; its shim and handler table here are dropped.
 *
 * `map`, when given, is the channel's local map the caller saw: a map made
 * since (an empty leave and a new join) is left alone. `joining` names the
 * socket whose own join proves the loss: that socket is joining already and
 * is asked nothing, and the same user's other sockets are told their session
 * moved, as a join of the user from another device tells them. Idempotent.
 */
export function abandonLostChannel(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  opts: { owner: string | null; map?: Map<string, UserMediaState>; joining?: { userId: string; socketId: string } },
): void {
  const users = voiceChannelUsers.get(channelId);
  if (!users || (opts.map && users !== opts.map)) return;
  console.warn(`[Voice] Channel ${channelId} is no longer this node's (owner: ${opts.owner ?? 'none'}): ending its ${users.size} session(s) here; each is asked to join again`);

  // For the replay to this node's viewers, read before the maps go
  const serverId = channelServerMap.get(channelId);
  voiceChannelUsers.delete(channelId);
  channelServerMap.delete(channelId);
  secureVoiceChannels.delete(channelId);
  screenSharers.delete(channelId);
  mirroredChannels.delete(channelId);

  // Each step on its own: one that throws is logged, and every other
  // session still ends and hears it
  const step = (what: string, run: () => void): void => {
    try {
      run();
    } catch (err) {
      console.warn(`[Voice] Ending lost channel ${channelId}: ${what} failed:`, describeCaughtError(err));
    }
  };
  // Consumers first: a producer closed with no consumer left notifies nobody
  for (const [uid, media] of users) {
    step(`closing the consumers of ${uid}`, () => {
      for (const consumer of media.consumers.values()) consumer.close();
    });
  }
  for (const [uid, media] of users) {
    step(`closing the media of ${uid}`, () => {
      for (const producer of media.producers.values()) producer.close();
      if (media.sendTransport && !media.sendTransport.closed) media.sendTransport.close();
      if (media.recvTransport && !media.recvTransport.closed) media.recvTransport.close();
    });
    step(`releasing the socket of ${uid}`, () => {
      const joiningHere = opts.joining?.socketId === media.socketId;
      const sameUserElsewhere = !joiningHere && opts.joining?.userId === uid;
      // Names the session that ended, by its send transport
      const rejoin = { channelId, ...(media.sendTransport && { transportId: media.sendTransport.id }) };
      const real = io.sockets.sockets.get(media.socketId);
      if (real) {
        real.leave(`voice:${channelId}`);
        if (real.data.voiceChannelId === channelId) real.data.voiceChannelId = undefined;
        if (sameUserElsewhere) real.emit('voice:error', { message: VOICE_SESSION_TAKEN_OVER, channelId });
        else if (!joiningHere) real.emit('voice:rejoin', rejoin);
      } else {
        shimHandlerTables.delete(media.socketId);
        dropShim(media.socketId);
        io.in(media.socketId).socketsLeave(`voice:${channelId}`);
        if (sameUserElsewhere) io.to(media.socketId).emit('voice:error', { message: VOICE_SESSION_TAKEN_OVER, channelId });
        else if (!joiningHere) io.to(media.socketId).emit('voice:rejoin', rejoin);
      }
    });
  }
  step('releasing the Router', () => releaseRouter(channelId));
  // Every channel map entry is made with its space (voice:join); one without
  // it cannot be replayed (the payload names the space)
  if (serverId) replayLostChannelToLocalViewers(io, channelId, serverId);
  else console.warn(`[Voice] Lost channel ${channelId} had no space recorded here; nothing replayed to this node's viewers`);
}

let ownershipCheckInFlight = false;

/**
 * Whether this node still owns each voice channel it serves: ONE `MGET` of
 * their owner keys, whatever their number, and none while it serves no
 * channel. A key naming another node, or naming none for a channel this node
 * had mirrored when the read was issued, means the channel was reaped or
 * taken over (this node's heartbeat lapsed): its sessions here end
 * (abandonLostChannel). A key naming this node changes nothing, so a node
 * whose heartbeat lapsed and whose channels nobody reaped keeps serving them.
 * Never runs twice at once; a failed read is logged and skipped (the next
 * call reads again). Run on an interval by voiceCluster.
 */
export async function checkChannelOwnership(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
): Promise<void> {
  if (ownershipCheckInFlight) return;
  // Only channels that hold a session (a join that failed at its Router or
  // its transports leaves an empty map behind)
  const channels = [...voiceChannelUsers]
    .filter(([, users]) => users.size > 0)
    .map(([channelId]) => ({ channelId, issue: writeIssue(channelId) }));
  if (channels.length === 0) return;
  ownershipCheckInFlight = true;
  let owners: Array<string | null>;
  try {
    owners = await getRedis().mGet(channels.map(({ channelId }) => ownerKey(channelId)));
  } catch (err) {
    console.warn('[Voice] Channel ownership check failed (skipped until the next one):', describeCaughtError(err));
    return;
  } finally {
    ownershipCheckInFlight = false;
  }
  channels.forEach(({ channelId, issue }, i) => {
    const owner = owners[i] ?? null;
    if (owner !== NODE_ID()) onWriteRefused(io, channelId, issue, owner);
  });
}

/**
 * Force ONE user out of ONE channel's live voice — secure-channel membership
 * removal must end their media access immediately, not at their next action
 * (spec §21). No-op on nodes where they hold no session.
 */
export function evictUserFromChannelVoice(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  userId: string,
): void {
  const media = voiceChannelUsers.get(channelId)?.get(userId);
  if (!media) return;
  console.log(`[Voice] Evicting ${userId} from voice channel ${channelId}`);
  io.to(media.socketId).emit('voice:error', { message: 'You have been disconnected from this voice channel.' });
  const shim: VoiceSocket = {
    id: media.socketId,
    data: { userId, voiceChannelId: channelId },
    emit: (() => true) as VoiceSocket['emit'],
    join: (room) => { io.in(media.socketId).socketsJoin(room); },
    leave: (room) => { io.in(media.socketId).socketsLeave(room); },
  };
  leaveCurrentVoiceChannel(io, shim, userId);
  clearEvictedLocalSocket(io, media.socketId);
  shimHandlerTables.delete(media.socketId);
  dropShim(media.socketId);
}

/**
 * Owner-side sweep: tear down voice sessions whose participant socket no longer
 * exists ANYWHERE in the cluster — its home node crashed, so no disconnect was
 * ever relayed here. Called from the voiceCluster reaper interval.
 */
export async function reapOrphanedRemoteParticipants(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  run?: JobRun,
): Promise<void> {
  // Candidates FIRST, liveness snapshot AFTER — the same ordering as the boot
  // sweeps, for the same reason: a participant who joins between the two is
  // absent from the candidate list rather than from the snapshot, which is
  // the direction that never reaps someone alive.
  const candidates: Array<{ channelId: string; uid: string; media: UserMediaState }> = [];
  for (const [channelId, users] of [...voiceChannelUsers]) {
    for (const [uid, media] of [...users.entries()]) {
      if (io.sockets.sockets.get(media.socketId)) continue; // local & alive
      candidates.push({ channelId, uid, media });
    }
  }
  if (candidates.length === 0) return;

  // ONE adapter snapshot for the whole sweep, and a REFUSED one when the
  // adapter cannot see every live peer. The per-socket fetchSockets this used
  // to do has the boot sweeps' trap: when a peer's Redis SUBSCRIBER connection
  // is mid-reconnect while its heartbeat (data connection) is fresh, the
  // adapter answers with local sockets only, silently — so every relayed
  // participant that peer hosts read as dead and was evicted from its call.
  // Skipping a tick costs nothing: a genuinely dead socket is still dead at
  // the next one.
  let live: Set<string> | null;
  try {
    const { peers } = await liveNodeCounts();
    live = await liveClusterSocketIds(io, peers);
  } catch (err) {
    console.warn('[Voice] Cluster socket snapshot unusable — skipping this orphan sweep:', describeCaughtError(err));
    return;
  }

  for (const { channelId, uid, media } of candidates) {
    let exists: boolean;
    if (live) {
      exists = live.has(media.socketId);
    } else {
      // Adapter without allRooms (a hand-rolled io): legacy per-socket path
      try {
        exists = await socketExistsInCluster(io, media.socketId);
      } catch (err) {
        console.warn('[Voice] Cluster socket lookup failed during orphan sweep:', describeCaughtError(err));
        continue;
      }
    }
    if (exists) continue;
    console.warn(`[Voice] Reaping orphaned participant ${uid} from ${channelId} (socket ${media.socketId} gone cluster-wide)`);
    const shim: VoiceSocket = {
      id: media.socketId,
      data: { userId: uid, voiceChannelId: channelId },
      emit: (() => true) as VoiceSocket['emit'],
      join: () => { /* dead socket */ },
      leave: () => { /* dead socket */ },
    };
    leaveCurrentVoiceChannel(io, shim, uid);
    shimHandlerTables.delete(media.socketId);
    dropShim(media.socketId);
    // The job registry's handle (utils/jobs.ts), from the voice reaper
    run?.count('orphanedParticipants', 1);
  }
}

// ─── Consumer creation helper ───────────────────────────────────────────────
// NOTE (multi-node): mediasoup Consumers/Transports are node-local C++ handles
// and are always operated on the Router-owning node. Client-facing emits use
// io.to(socketId) so they reach the participant's socket on ANY node.

/** Restore the default recv bitrate cap once no open video consumers remain. */
function restoreRecvBitrateIfNoVideo(media: UserMediaState): void {
  if (!media.recvTransport || media.recvTransport.closed) return;
  for (const c of media.consumers.values()) {
    if (c.kind === 'video' && !c.closed) return;
  }
  media.recvTransport.setMaxOutgoingBitrate(RECV_TRANSPORT_MAX_BITRATE)
    .catch((err) => console.warn('[Voice] Failed to restore recv bitrate cap:', describeCaughtError(err)));
}

async function createConsumerForUser(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  consumerUserId: string,
  consumerMedia: UserMediaState,
  producer: Producer,
  producerUserId: string,
) {
  if (!consumerMedia.recvTransport || !consumerMedia.rtpCapabilities) return;

  // Check if the Router can create a Consumer for this user's RTP capabilities
  const router = getRouter(channelId);
  if (!router) return;

  if (!router.canConsume({ producerId: producer.id, rtpCapabilities: consumerMedia.rtpCapabilities })) {
    console.warn(`[Voice] Cannot create Consumer for ${consumerUserId} (incompatible caps)`);
    return;
  }

  try {
    const consumer = await consumerMedia.recvTransport.consume({
      producerId: producer.id,
      rtpCapabilities: consumerMedia.rtpCapabilities,
      paused: true, // mediasoup convention: create paused, client resumes after setup
    });

    consumerMedia.consumers.set(consumer.id, consumer);

    // Screen-share video needs far more downstream bandwidth than the audio-era
    // 1.5 Mbps cap allows. Raise this viewer's recv cap while a video consumer
    // exists; restored when the last one closes.
    if (consumer.kind === 'video') {
      consumerMedia.recvTransport.setMaxOutgoingBitrate(SCREEN_SHARE_RECV_MAX_BITRATE)
        .catch((err) => console.warn(`[Voice] Failed to raise recv bitrate cap for ${consumerUserId}:`, describeCaughtError(err)));
    }

    consumer.on('transportclose', () => {
      consumerMedia.consumers.delete(consumer.id);
    });

    consumer.on('producerclose', () => {
      consumerMedia.consumers.delete(consumer.id);
      if (consumer.kind === 'video') {
        restoreRecvBitrateIfNoVideo(consumerMedia);
      }
      // Notify the consumer's client that this producer is gone. io.to() works
      // cross-node via the Redis adapter — the consumer's SOCKET may live on a
      // different node than this Router (multi-node signaling relay).
      io.to(consumerMedia.socketId).emit('voice:producer_closed', {
        consumerId: consumer.id,
        producerUserId,
      });
    });

    // Send Consumer info to the client — io.to() reaches the socket on any node
    io.to(consumerMedia.socketId).emit('voice:new_consumer', {
      id: consumer.id,
      producerId: producer.id,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
      producerUserId,
      appData: producer.appData as Record<string, unknown>,
    });
  } catch (err) {
    console.error(`[Voice] Failed to create Consumer for ${consumerUserId}:`, describeCaughtErrorWithStack(err));
  }
}

// ─── Leave / cleanup ────────────────────────────────────────────────────────

/**
 * voice:join force-joins the participant's socket to the channel's visibility
 * room (so it always receives its own channel's events, even with unusual
 * permissions). Members who can VIEW keep that subscription once they are out
 * of the voice channel — normal room semantics — but a CONNECT-without-VIEW
 * socket must not keep receiving the room's events. The ways out that ask
 * here: every leave (a disconnect, an eviction, a deleted channel and a
 * worker's death go through it), a join that ended before its session existed
 * (no Router, no transports, a seat lost at the cap), which has entered the
 * room already, a stale socket's own leave, and the local socket a newer
 * socket of the same user evicted. Two do NOT ask: a channel this node lost
 * to another owner (abandonLostChannel: its sessions are asked to join again
 * and need the room; a socket of it that does not join again keeps the room
 * until it disconnects), and an evicted socket that lives on another node
 * (only its home node holds it). A space's deletion empties every room.
 * Fire-and-forget: a failed check leaves the socket subscribed until it
 * disconnects. The room is left only while the socket is still out of that
 * voice channel when the check answers: a join made meanwhile entered the
 * room for its own session, and must keep it.
 */
function dropChannelRoomUnlessViewer(socket: VoiceSocket, userId: string, channelId: string, serverId: string): void {
  hasChannelPermission(userId, channelId, serverId, Permissions.VIEW_CHANNEL)
    .then((canView) => {
      if (!canView && socket.data.voiceChannelId !== channelId) socket.leave(`channel:${channelId}`);
    })
    .catch((err) => console.warn(`[Voice] VIEW re-check on leave failed for ${userId}:`, describeCaughtError(err)));
}

export function leaveCurrentVoiceChannel(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  socket: VoiceSocket,
  userId: string,
  opts?: { force?: boolean }
) {
  const force = opts?.force ?? false;

  // Resolve the channel this user occupies. Prefer this socket's own record;
  // when forcing (a fresh socket taking over the session after a reconnect),
  // fall back to a userId lookup since the new socket hasn't set voiceChannelId yet.
  let channelId = socket.data.voiceChannelId as string | undefined;
  if (!channelId && force) channelId = findUserVoiceChannel(userId);
  if (!channelId) return;

  const channelUsersForOwnership = voiceChannelUsers.get(channelId);
  const ownerMedia = channelUsersForOwnership?.get(userId);

  // Socket-ownership guard: a non-forced leave (disconnect / explicit leave) must
  // NOT tear down a session a newer socket has taken over. Without this, when the
  // old socket times out (~10-35s after a network blip) it would kill the freshly
  // re-joined session and leak its transports. A stale socket only clears its own
  // room membership and leaves the live session intact.
  if (!force && ownerMedia && ownerMedia.socketId !== socket.id) {
    socket.leave(`voice:${channelId}`);
    if (socket.data.voiceChannelId === channelId) socket.data.voiceChannelId = undefined;
    // This socket is out of the voice channel (the session lives on another
    // socket of the same user): it keeps the visibility room only as a viewer
    const staleServerId = channelServerMap.get(channelId);
    if (staleServerId) dropChannelRoomUnlessViewer(socket, userId, channelId, staleServerId);
    return;
  }

  // When force-evicting a session owned by a DIFFERENT socket (a reconnect where this
  // socket takes over), synchronously neutralise the OLD socket's voice state so its
  // delayed disconnect becomes a no-op. This eviction runs before any await in voice:join,
  // so clearing it now closes the window where the old socket's ping-timeout disconnect
  // could otherwise tear down the channel map out from under the in-progress rejoin
  // (crash on the map write + orphaned transports + duplicate voice:user_left). The old
  // socket is local on a single node, so io.sockets.sockets.get is intentional here.
  if (force && ownerMedia && ownerMedia.socketId !== socket.id) {
    const oldSocket = io.sockets.sockets.get(ownerMedia.socketId);
    if (oldSocket) {
      oldSocket.leave(`voice:${channelId}`);
      oldSocket.data.voiceChannelId = undefined;
      // The evicted socket is out of the voice channel too (another device of
      // the same user, or a connection about to end): the visibility room
      // stays only for a viewer
      const evictedServerId = channelServerMap.get(channelId);
      if (evictedServerId) dropChannelRoomUnlessViewer(oldSocket, userId, channelId, evictedServerId);
    }
    // If the evicted session belonged to a RELAYED participant, drop its
    // owner-side shim state so reconnect cycles don't accumulate stale shims.
    dropShim(ownerMedia.socketId);
    shimHandlerTables.delete(ownerMedia.socketId);
    // Tell the evicted connection. After a reconnect the old socket is dead
    // and nobody hears this; when it is the SAME user on another device, that
    // device's client still believes it is in the call: its transports have
    // just been closed under it, it shows a connected voice panel with nobody
    // in it, and ~30 s later its DTLS failure handler re-joins and evicts the
    // newer device in turn — the two trade the session forever. The client
    // treats voice:error as "leave now", which ends that cleanly. io.to()
    // reaches a relayed participant's socket on its home node too. Scoped to
    // the channel: a notice that arrives after that device moved on to
    // another channel (and evicted this one in turn) must not end its new call.
    io.to(ownerMedia.socketId).emit('voice:error', { message: VOICE_SESSION_TAKEN_OVER, channelId });
  }

  console.log(`[Voice] Removing user ${userId} from channel ${channelId}`);

  // Captured before the empty-channel cleanup deletes the mapping — needed for
  // the VIEW re-check below.
  const serverId = channelServerMap.get(channelId);
  // What this node held of the channel when the leave began: the leave's
  // owner script is judged against it
  const leaveIssue = writeIssue(channelId);

  // Clean up screen share if this user was sharing
  if (screenSharers.get(channelId) === userId) {
    screenSharers.delete(channelId);
    mirrorScreenShare(io, channelId, null);
    io.to(`channel:${channelId}`).emit('voice:screen_share:stop', { channelId, userId });
  }

  // Close mediasoup resources for this user
  const channelUsers = voiceChannelUsers.get(channelId);
  const userMedia = channelUsers?.get(userId);
  if (userMedia) {
    // Close all consumers
    for (const consumer of userMedia.consumers.values()) {
      consumer.close();
    }
    // Close all producers (triggers 'producerclose' on remote consumers)
    for (const producer of userMedia.producers.values()) {
      producer.close();
    }
    // Close transports
    if (userMedia.sendTransport && !userMedia.sendTransport.closed) {
      userMedia.sendTransport.close();
    }
    if (userMedia.recvTransport && !userMedia.recvTransport.closed) {
      userMedia.recvTransport.close();
    }
  }

  let channelEmpty = false;
  if (channelUsers) {
    channelUsers.delete(userId);
    if (channelUsers.size === 0) {
      channelEmpty = true;
      voiceChannelUsers.delete(channelId);
      channelServerMap.delete(channelId);
      secureVoiceChannels.delete(channelId);
      screenSharers.delete(channelId);
      // Before the leave that deletes the owner key is issued (see
      // mirroredChannels)
      mirroredChannels.delete(channelId);
      // Release the Router when the last user leaves
      releaseRouter(channelId);
    }
  }

  // Mirror leave to Redis; the departure below carries the write's version.
  // A refusal sends the departure only under the one rule (departAfterWrite:
  // for a session no reap can have seen), and ends the channel's other
  // sessions here when it proves the loss.
  const leaveWrite = mirrorVoiceLeave(channelId, userId, channelEmpty);
  onOwnerWriteAnswer(leaveWrite, (owner) => onWriteRefused(io, channelId, leaveIssue, owner));
  const leaveWritten = occupancyVersionWithin(leaveWrite, { channelId, readOwnerOnFailure: true });

  socket.leave(`voice:${channelId}`);
  socket.data.voiceChannelId = undefined;

  if (serverId) dropChannelRoomUnlessViewer(socket, userId, channelId, serverId);

  // Broadcast to the channel's visibility room (VIEW_CHANNEL-scoped), with the
  // E2E epoch of the session that left when it announced one (secure voice):
  // a client already holding a newer session of this participant ignores it.
  // It goes out once the write answered, with its occupancy version, or
  // without one at the latest OCCUPANCY_VERSION_WAIT_MS after the write was
  // issued while this node's heartbeat is provably fresh (otherwise it waits
  // for the write: occupancyVersionWithin). Only the channel's later
  // OCCUPANCY events wait behind it (their writes are issued after this one,
  // and each waits for its own); the channel's state, speaking and
  // screen-share events go out at once and can precede it (the screen-share
  // stop above does). Whether it goes out at all is the one rule
  // (departAfterWrite), and it goes out once (announceDeparture).
  void leaveWritten.then((left) => {
    // A failed leave whose owner key, read after it, names another node, or
    // none while the channel was mirrored, is the loss: the channel's other
    // sessions here end. The leave that emptied the channel ends nothing
    // there (its map is gone: an absent key is that leave's own delete or a
    // peer's reap, and nobody is in the channel in Redis either way).
    if (left.kind === 'notOwned') onWriteRefused(io, channelId, leaveIssue, left.owner);
    departAfterWrite(io, channelId, userId, userMedia, left.kind === 'refused'
      ? { refused: true }
      : { refused: false, ...(left.kind === 'written' && left.version !== undefined && { version: left.version }) });
  }).catch((err: unknown) => console.warn(`[Voice] Announcing the departure of ${userId} from ${channelId} failed:`, describeCaughtError(err)));
}

/** Sessions whose arrival this node announced before their join's write was
 *  confirmed (out without a version), and whose join has not been confirmed
 *  written since: no reap can have found their row. Set as the arrival goes
 *  out, cleared when the join's write answers written (voice:join). */
const unconfirmedArrivals = new WeakSet<UserMediaState>();

/**
 * THE RULE FOR A SESSION'S DEPARTURE: it goes out unless a reap certainly
 * announced it. A reap certainly announced it only when BOTH hold: the
 * session's write was REFUSED by the fence (the script ran and wrote
 * nothing: definite), AND the session's join had been confirmed written
 * (its row was in Redis for the reap to find). In every other outcome it
 * goes out, once, with the version its write gave, without one otherwise:
 * - written: with its version;
 * - unanswered at the bound, or failed, while the heartbeat is fresh; failed
 *   whatever the owner key read after it says, or with that read failed too:
 *   without a version (a failed write's outcome is unknown: when it landed
 *   and the channel then changed hands, no reap ever saw that row);
 * - refused, for a session in unconfirmedArrivals: without a version;
 * - refused, for a session whose join was confirmed written: none.
 * A refused join is its session's write refused (voice:join applies this
 * rule to it before the channel ends here); the end of a lost channel
 * itself announces nothing (abandonLostChannel). Not covered: a session in
 * unconfirmedArrivals whose channel an earlier check or refusal ended here,
 * and whose join then FAILS rather than being refused: its undo leave does
 * not run (the session ended already), so no answer of it reaches this rule.
 *
 * What it costs: a departure without a version applies whatever a client
 * holds, so it removes the row of that same user when they are already back
 * in the channel through another node (a plaintext channel only: a secure
 * one is protected by the epoch the departure carries); the other choice
 * leaves on every viewer a row nobody will ever remove. A duplicate of a
 * reap's departure is harmless for the same reason.
 */
function departAfterWrite(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  userId: string,
  media: UserMediaState | undefined,
  write: { refused: true } | { refused: false; version?: number },
): void {
  if (write.refused && !(media && unconfirmedArrivals.has(media))) return;
  announceDeparture(io, channelId, userId, media, write.refused ? undefined : write.version);
}

/** Sessions whose departure this node has announced: each goes out once,
 *  whichever comes first, its leave's answer or its join's refusal (both
 *  owe it for a session in unconfirmedArrivals). */
const departuresAnnounced = new WeakSet<UserMediaState>();

/**
 * Announce one session's departure to the channel's visibility room (every
 * node), with the E2E epoch it announced when it announced one and the
 * occupancy version when there is one; at most once per session (a leave
 * that names no session of this node announces as before).
 */
function announceDeparture(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  userId: string,
  media: UserMediaState | undefined,
  occupancyVersion?: number,
): void {
  if (media) {
    if (departuresAnnounced.has(media)) return;
    departuresAnnounced.add(media);
  }
  const epoch = media?.e2eEpoch;
  io.to(`channel:${channelId}`).emit('voice:user_left', {
    channelId,
    userId,
    ...(epoch && { epoch }),
    ...(occupancyVersion !== undefined && { occupancyVersion }),
  });
}

/**
 * Silently clean up all voice state for a server being deleted.
 *
 * NOTE (multi-node): This only cleans up voice channels whose mediasoup
 * Router lives on THIS node.  `io.sockets.sockets.get()` is intentionally
 * local-only here because mediasoup objects (Routers, Transports, Producers,
 * Consumers) are inherently node-local and cannot be proxied across nodes.
 * In a multi-node deployment, server deletion should ideally be broadcast
 * to every node so each can clean up its own voice state.
 */
export function cleanupServerVoice(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  serverId: string
): void {
  const channelIds: string[] = [];
  for (const [channelId, sid] of channelServerMap.entries()) {
    if (sid === serverId) channelIds.push(channelId);
  }

  for (const channelId of channelIds) {
    const users = voiceChannelUsers.get(channelId);
    if (users) {
      for (const [uid, userMedia] of users.entries()) {
        // Close mediasoup resources
        for (const consumer of userMedia.consumers.values()) consumer.close();
        for (const producer of userMedia.producers.values()) producer.close();
        if (userMedia.sendTransport && !userMedia.sendTransport.closed) userMedia.sendTransport.close();
        if (userMedia.recvTransport && !userMedia.recvTransport.closed) userMedia.recvTransport.close();

        const socket = io.sockets.sockets.get(userMedia.socketId);
        if (socket) {
          socket.leave(`voice:${channelId}`);
          socket.data.voiceChannelId = undefined;
        } else {
          // Relayed participant — socket lives on another node; adapter-wide leave
          io.in(userMedia.socketId).socketsLeave(`voice:${channelId}`);
          dropShim(userMedia.socketId);
          shimHandlerTables.delete(userMedia.socketId);
        }

        // Clean up Redis mirror for this user
        getRedis().del(`voice:user:${uid}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
      }
      voiceChannelUsers.delete(channelId);
    }
    screenSharers.delete(channelId);
    channelServerMap.delete(channelId);
    secureVoiceChannels.delete(channelId);
    mirroredChannels.delete(channelId);
    // Clean up Redis mirror for the entire channel (not fenced: the space is
    // gone, and every node clears what it holds of it)
    const redis = getRedis();
    redis.del(`voice:channel:users:${channelId}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
    redis.del(`voice:channel:server:${channelId}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
    redis.del(`voice:channel:node:${channelId}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
    redis.sRem('voice:active', channelId).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
    redis.del(`voice:screen:${channelId}`).catch((err) => console.warn('[Redis] Voice mirror failed:', describeCaughtError(err)));
    deleteAnnotationState(channelId);
  }

  // Release mediasoup Routers for these channels
  releaseServerRouters(channelIds);
}

/** Get screen share state — reads from Redis for cross-node visibility */
export async function getScreenShareState(channelId: string): Promise<string | null> {
  return await getRedis().get(`voice:screen:${channelId}`) ?? null;
}

export function getVoiceChannelUsers(channelId: string): string[] {
  const users = voiceChannelUsers.get(channelId);
  return users ? Array.from(users.keys()) : [];
}

/** Returns count of active voice channels across all nodes (via Redis) */
export async function getActiveVoiceChannelCount(): Promise<number> {
  return await getRedis().sCard('voice:active');
}

/** Returns total number of users in all voice channels across all nodes (via Redis) */
export async function getTotalVoiceUsers(): Promise<number> {
  const redis = getRedis();
  const activeChannels = await redis.sMembers('voice:active');
  if (activeChannels.length === 0) return 0;
  const pipeline = redis.multi();
  for (const channelId of activeChannels) {
    pipeline.hLen(`voice:channel:users:${channelId}`);
  }
  const results = await pipeline.exec();
  let count = 0;
  for (const val of results) {
    if (typeof val === 'number') count += val;
  }
  return count;
}

/** Returns aggregate counts of mediasoup transports, producers, and consumers across all channels. */
export function getVoiceMediaCounts(): { transports: number; producers: number; consumers: number } {
  let transports = 0;
  let producers = 0;
  let consumers = 0;
  for (const users of voiceChannelUsers.values()) {
    for (const state of users.values()) {
      if (state.sendTransport) transports++;
      if (state.recvTransport) transports++;
      producers += state.producers.size;
      consumers += state.consumers.size;
    }
  }
  return { transports, producers, consumers };
}

/** Returns transport count per channelId (for per-worker aggregation). */
export function getTransportCountsByChannel(): Map<string, number> {
  const result = new Map<string, number>();
  for (const [channelId, users] of voiceChannelUsers) {
    let count = 0;
    for (const state of users.values()) {
      if (state.sendTransport) count++;
      if (state.recvTransport) count++;
    }
    if (count > 0) result.set(channelId, count);
  }
  return result;
}

/** Returns detailed diagnostic info for all active voice channels (for testing/admin). */
export function getVoiceDiagnostics(): {
  channelId: string;
  userCount: number;
  users: {
    userId: string;
    selfMute: boolean;
    selfDeaf: boolean;
    producers: { id: string; kind: string; paused: boolean; type: string }[];
    consumerCount: number;
  }[];
}[] {
  const result = [];
  for (const [channelId, users] of voiceChannelUsers) {
    // Secure voice channels are opaque to admins (spec §21): their id,
    // occupants, and producer topology never appear in diagnostics.
    if (secureVoiceChannels.has(channelId)) continue;
    const userStates = [];
    for (const [uid, state] of users) {
      const producers = [];
      for (const [producerId, producer] of state.producers) {
        producers.push({
          id: producerId,
          kind: producer.kind,
          paused: producer.paused,
          type: ((producer.appData as Record<string, unknown>)?.type as string) ?? 'unknown',
        });
      }
      userStates.push({
        userId: uid,
        selfMute: state.selfMute,
        selfDeaf: state.selfDeaf,
        producers,
        consumerCount: state.consumers.size,
      });
    }
    result.push({ channelId, userCount: users.size, users: userStates });
  }
  return result;
}

/** One channel's occupancy as a snapshot read it. `occupancyVersion` (absent
 *  when the key held none, or no well-formed one) was read with the occupants
 *  in one MULTI: the list holds exactly the changes up to it, plus any write
 *  whose version script alone failed (utils/voiceMirror.ts). */
export interface VoiceChannelSnapshot {
  channelId: string;
  serverId: string;
  userIds: string[];
  userStates: Map<string, MirroredVoiceState>;
  occupancyVersion?: number;
}

/**
 * Batched variant for the socket-connect hot path: active voice state for MANY
 * servers in 3 Redis round-trips total. The old per-membership loop called
 * getVoiceStateForServer once per server, and each call scanned EVERY globally
 * active channel — a user in 20 servers burned thousands of Redis ops per connect.
 * The third round trip is ONE MULTI reading the channels' occupants and their
 * occupancy versions together.
 */
export async function getVoiceStateForServers(serverIds: string[]): Promise<VoiceChannelSnapshot[]> {
  if (serverIds.length === 0) return [];
  const redis = getRedis();
  const activeChannels = await redis.sMembers('voice:active');
  if (activeChannels.length === 0) return [];

  const serverPipeline = redis.multi();
  for (const channelId of activeChannels) {
    serverPipeline.get(`voice:channel:server:${channelId}`);
  }
  const serverIdsRaw = await serverPipeline.exec();

  const wanted = new Set(serverIds);
  const matching: { channelId: string; serverId: string }[] = [];
  activeChannels.forEach((channelId, i) => {
    const sid = String(serverIdsRaw[i]);
    if (wanted.has(sid)) matching.push({ channelId, serverId: sid });
  });
  if (matching.length === 0) return [];

  return readVoiceChannelSnapshots(matching);
}

/**
 * Read the occupancy of the given channels: ONE MULTI with every channel's
 * occupants and then every channel's version, in one transaction (a list
 * holds what its version says: utils/voiceMirror.ts), and each channel's
 * rows built from it. A channel whose occupants do not read back as a hash is
 * left out; one with no occupant left (none stored, or none parsable) only
 * unless `keepEmpty`.
 */
async function readVoiceChannelSnapshots(
  matching: ReadonlyArray<{ channelId: string; serverId: string }>,
  opts: { keepEmpty?: boolean } = {},
): Promise<VoiceChannelSnapshot[]> {
  const usersPipeline = getRedis().multi();
  for (const { channelId } of matching) {
    usersPipeline.hGetAll(`voice:channel:users:${channelId}`);
  }
  for (const { channelId } of matching) {
    usersPipeline.get(occupancyVersionKey(channelId));
  }
  const usersResultsRaw = await usersPipeline.exec();

  const result: VoiceChannelSnapshot[] = [];
  for (let i = 0; i < matching.length; i++) {
    const usersData = usersResultsRaw[i] as unknown as Record<string, string>;
    if (!usersData || typeof usersData !== 'object') continue;
    // Stored as decimal text; anything that does not read back as a version is none
    const storedVersion: unknown = usersResultsRaw[matching.length + i];
    const occupancyVersion = typeof storedVersion === 'string' && /^[0-9]{1,16}$/.test(storedVersion)
      ? occupancyVersionOf(Number(storedVersion))
      : undefined;

    const userStates = new Map<string, MirroredVoiceState>();
    for (const [uid, json] of Object.entries(usersData)) {
      let parsed: Partial<MirroredVoiceState>;
      try {
        const value: unknown = JSON.parse(json);
        // Valid JSON is not necessarily an object: `null` parses cleanly and
        // then throws on the first property read — OUTSIDE any try — which is
        // the same outer-catch abort the parse guard exists to prevent.
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new Error(`expected an object, got ${value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value}`);
        }
        parsed = value as Partial<MirroredVoiceState>;
      } catch (err) {
        // One malformed or legacy hash value used to throw here, and the
        // connection handler's outer catch then abandoned everything after
        // this call — unread counts, the DM presence broadcast, the
        // status:'online' write — for EVERY user connecting to that server.
        console.warn(`[Voice] Skipping unparseable mirror entry for ${uid} in ${matching[i].channelId}:`, describeCaughtError(err));
        continue;
      }
      userStates.set(uid, {
        selfMute: parsed.selfMute ?? false,
        selfDeaf: parsed.selfDeaf ?? false,
        serverMuted: parsed.serverMuted ?? false,
        serverDeafened: parsed.serverDeafened ?? false,
        // Secure voice keying depends on these two surviving the round trip:
        // a replay without them makes every occupant trip the client's
        // "joined without an E2E device/epoch" branch, which drops their
        // buffered keys and never re-vets them (spec §21).
        e2eDeviceId: parsed.e2eDeviceId,
        e2eEpoch: parsed.e2eEpoch,
      });
    }
    // userIds must come from the states we could actually parse — a skipped
    // entry would otherwise be replayed with no state at all.
    const userIds = [...userStates.keys()];
    if (userIds.length === 0 && !opts.keepEmpty) continue;
    result.push({
      channelId: matching[i].channelId,
      serverId: matching[i].serverId,
      userIds,
      userStates,
      ...(occupancyVersion !== undefined && { occupancyVersion }),
    });
  }
  return result;
}

// (getVoiceStateForServer was removed: dead code with NO visibility filtering —
// wiring it up anywhere would have leaked secure voice channel occupancy. The
// batched getVoiceStateForServers above is the live path, and its callers
// intersect with filterVisibleChannelsMulti results.)

/** Where a voice occupancy replay goes: one socket, or a `user:{id}` room
 *  (a Socket and a BroadcastOperator both satisfy these two overloads). */
export interface VoiceReplayTarget {
  emit(event: 'voice:channel_users', data: Parameters<ServerToClientEvents['voice:channel_users']>[0]): unknown;
  emit(event: 'voice:screen_share:state', data: Parameters<ServerToClientEvents['voice:screen_share:state']>[0]): unknown;
}

/**
 * Replay the live voice occupancy of `serverIds` to one user: a
 * `voice:channel_users` per channel that has occupants (and the sharer, if
 * any), the same shape the join replay uses. Only channels in
 * `visibleChannelIds` are sent — `channel:{id}` is the VIEW_CHANNEL boundary,
 * and a replay must never show a private channel's occupants to someone who
 * cannot see it.
 *
 * Sent on socket connect for every server the user is in, and on joining a
 * server (the new member's sockets are in the rooms now, but every join/leave
 * event happened before they were, so their sidebar would show the server's
 * voice channels empty until someone moved). The client treats a connect as
 * "every voice list is stale" and this as the truth; a channel that emptied
 * while they were away is simply absent.
 *
 * `source: 'connect'` stamps every list as a SNAPSHOT (read from Redis, then
 * one DB round trip, then emitted): a client re-joining its own channel on
 * reconnect ignores the snapshot for that channel, because its join's own
 * replay is fresher and this one can land after it — with the client's old
 * session, and peers who left, back in the list.
 *
 * Each list carries the occupancy version its occupants were read at (one
 * MULTI): a voice:user_joined or voice:user_left the socket received during
 * that window carries a higher version, and the client keeps it over the list.
 */
export async function replayVoiceState(
  target: VoiceReplayTarget,
  serverIds: string[],
  visibleChannelIds: ReadonlySet<string>,
  opts: { source?: 'connect' } = {},
): Promise<void> {
  const voiceStates = (await getVoiceStateForServers(serverIds))
    .filter(({ channelId }) => visibleChannelIds.has(channelId));
  if (voiceStates.length === 0) return;

  // Single user-info query across all visible voice channels, and ONE Redis
  // round trip for every channel's sharer (this runs on the connect hot path)
  const sharePipeline = getRedis().multi();
  for (const { channelId } of voiceStates) sharePipeline.get(`voice:screen:${channelId}`);
  const [userLists, sharersRaw] = await Promise.all([
    voiceUserListsOf(voiceStates),
    sharePipeline.exec(),
  ]);

  for (const [i, snapshot] of voiceStates.entries()) {
    const { channelId } = snapshot;
    target.emit('voice:channel_users', channelUsersPayload(snapshot, userLists[i], opts.source));

    // Send screen share state if someone is sharing in this channel (the
    // pipeline's reply type is opaque; a sharer is a non-empty user id)
    const sharingUserId: unknown = sharersRaw[i];
    if (typeof sharingUserId === 'string' && sharingUserId.length > 0) {
      target.emit('voice:screen_share:state', { channelId, sharingUserId });
    }
  }
}

/**
 * The users of each snapshot as voice:channel_users carries them, from ONE
 * user-info query for all of them (none when no snapshot names anyone). A
 * user whose account row is gone is left out.
 */
async function voiceUserListsOf(voiceStates: readonly VoiceChannelSnapshot[]): Promise<VoiceUser[][]> {
  const allVoiceUserIds = [...new Set(voiceStates.flatMap((v) => v.userIds))];
  const userInfos = allVoiceUserIds.length === 0 ? [] : await prisma.user.findMany({
    where: { id: { in: allVoiceUserIds } },
    select: { id: true, username: true, displayName: true, avatarUrl: true },
  });
  const userInfoById = new Map(userInfos.map((u) => [u.id, u]));
  return voiceStates.map(({ userIds, userStates }) => userIds
    .map((uid) => userInfoById.get(uid))
    .filter((u): u is NonNullable<typeof u> => !!u)
    .map((u) => {
      const state = userStates.get(u.id);
      return {
        ...u,
        selfMute: state?.selfMute ?? false,
        selfDeaf: state?.selfDeaf ?? false,
        serverMuted: state?.serverMuted ?? false,
        serverDeafened: state?.serverDeafened ?? false,
        speaking: false,
        // Same conditional-spread shape the voice:join replay uses —
        // this list has to be indistinguishable from that one, because
        // a secure-voice client feeds BOTH to onParticipantJoined and
        // an entry missing these is excluded from keying for the rest
        // of the call (spec §21).
        ...(state?.e2eDeviceId && { deviceId: state.e2eDeviceId }),
        ...(state?.e2eEpoch && { epoch: state.e2eEpoch }),
      };
    }));
}

/** One snapshot as voice:channel_users: with the version its occupants were
 *  read at (a join or a leave this list predates carries a higher one, and
 *  the client keeps it over the list), and `source` when given. */
function channelUsersPayload(
  snapshot: VoiceChannelSnapshot,
  users: VoiceUser[],
  source?: 'connect',
): Parameters<ServerToClientEvents['voice:channel_users']>[0] {
  return {
    channelId: snapshot.channelId,
    serverId: snapshot.serverId,
    users,
    ...(source && { source }),
    ...(snapshot.occupancyVersion !== undefined && { occupancyVersion: snapshot.occupancyVersion }),
  };
}

/**
 * After this node ended its sessions of a lost channel (abandonLostChannel):
 * send the channel's occupancy as Redis holds it now to THIS node's sockets
 * of `channel:{id}` only (`io.local`), as a snapshot (`source: 'connect'`,
 * with the version read). The departures of the reap that took the channel
 * were published through Redis, and pub/sub keeps nothing for a subscriber
 * that is away: this node's own viewers may have missed them, and this node
 * announces no departure a reap could see. A client merges a versioned list
 * with the newer events it holds, and ignores a connect snapshot for the
 * channel it is in itself (the evicted members, joining again, do). A
 * channel with nobody left is sent as an empty list with its version.
 * Nothing is sent to other nodes' sockets: a viewer there missed the reap's
 * departures only if its own node was cut off from Redis too. A READ only
 * (one MULTI, then one user-info query): it writes nothing and announces no
 * departure. Best effort: a failure is logged and sends nothing.
 */
function replayLostChannelToLocalViewers(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  channelId: string,
  serverId: string,
): void {
  void (async () => {
    const [snapshot] = await readVoiceChannelSnapshots([{ channelId, serverId }], { keepEmpty: true });
    if (!snapshot) return;
    const [users] = await voiceUserListsOf([snapshot]);
    io.local.to(`channel:${channelId}`).emit('voice:channel_users', channelUsersPayload(snapshot, users, 'connect'));
  })().catch((err: unknown) => console.warn(`[Voice] Replaying lost channel ${channelId} to this node's viewers failed; nothing sent:`, describeCaughtError(err)));
}
