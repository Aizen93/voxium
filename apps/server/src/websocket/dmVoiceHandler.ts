import type { Server as SocketServer, Socket } from 'socket.io';
import { DM_SIGNAL_MAX, E2E_DEVICE_ID_RE, DM_NOTICE_CALL_STARTED, DM_NOTICE_CALL_ENDED, CONVERSATION_READ_ONLY_MESSAGE } from '@voxium/shared';
import type { ServerToClientEvents, ClientToServerEvents, Message, DMSystemNotice } from '@voxium/shared';
import { prisma } from '../utils/prisma';
import { leaveCurrentVoiceChannel } from './voiceHandler';
import { socketRateLimit } from '../middleware/rateLimiter';
import { applyLatestState, SPEAKING_INDICATOR_EVENTS_PER_MINUTE } from './latestStateLimit';
import { isFeatureEnabled } from '../utils/featureFlags';
import { getRedis, liveNodeCounts, socketExistsInCluster, liveClusterSocketIds, type ClusterSocketLookup, type SweepOptions } from '../utils/redis';
import { shapeConversationMessageAuthor } from '../utils/messageAuthor';
import { writeConversationMessage } from '../utils/conversationLifecycle';
import { viewersRoom } from '../utils/conversationAudience';
import { isReadOnlyConversation } from '../utils/conversationVisibility';
import { ForbiddenError, NotFoundError } from '../utils/errors';
import { describeCaughtError, describeCaughtErrorWithStack, errorLabel } from '../utils/loggableError';

const authorSelect = {
  select: { id: true, username: true, displayName: true, avatarUrl: true },
} as const;

/**
 * A call notice ("Voice call started" / "Call ended") is a message like any
 * other: written through writeConversationMessage (utils/conversationLifecycle.ts),
 * so it takes the conversation row lock, carries a time after every floor and
 * brings the conversation back for a side that had removed it. It is sent
 * right after the commit, to the audience read then, through the same helper
 * as every DM message event (utils/conversationAudience.ts): a side whose
 * floor a removal raised past it meanwhile is not told. A conversation
 * deleted meanwhile refuses it, and so does one whose other side's account
 * is gone (#131: read-only, the writer refuses every message there under the
 * row lock) and one the notice's author is no longer a side of (their account
 * was deleted meanwhile): each a warning and no notice. Anything else the
 * writer throws is a failure and is logged as an error.
 */
async function createSystemMessage(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  conversationId: string,
  authorId: string,
  // Only a listed notice: clients accept no other plaintext in a DM
  content: DMSystemNotice
) {
  try {
    await writeConversationMessage(conversationId, authorId, (tx, ctx) => tx.message.create({
      data: {
        content,
        type: 'system',
        conversationId,
        authorId,
        createdAt: ctx.createdAt,
      },
      include: { author: { select: authorSelect.select } },
    }), (message, audience) => {
      const payload: Message = {
        id: message.id,
        content: message.content,
        type: message.type,
        channelId: message.channelId,
        conversationId: message.conversationId,
        // always the participant here; shaped for the nullable column's type
        author: shapeConversationMessageAuthor(message, conversationId),
        createdAt: message.createdAt.toISOString(),
        editedAt: message.editedAt?.toISOString() ?? null,
        reactions: [],
      };
      viewersRoom(io, conversationId, audience, message.createdAt).emit('dm:message:new', payload);
    });
  } catch (err) {
    if (err instanceof ForbiddenError && err.message === CONVERSATION_READ_ONLY_MESSAGE) {
      console.warn(`[DMVoice] No call notice in conversation ${conversationId}: it is read-only`);
      return;
    }
    // The writer's other refusals are answers too, not failures: the
    // conversation was deleted while the notice waited for its row (404), or
    // the notice's author is no longer one of its sides (403: their account
    // was deleted meanwhile). The sentence is the writer's own, never a value.
    if (err instanceof NotFoundError || err instanceof ForbiddenError) {
      console.warn(`[DMVoice] No call notice in conversation ${conversationId}: ${describeCaughtError(err)}`);
      return;
    }
    console.error('[DMVoice] Failed to create system message:', describeCaughtErrorWithStack(err));
  }
}

// ─── Redis keys ───────────────────────────────────────────────────────────────
// dm:voice:users:{conversationId}  — Hash: userId → JSON({ socketId, selfMute, selfDeaf })
// dm:voice:call:{userId}           — String: conversationId
// dm:voice:active                  — Set of conversationIds with active calls

// Timeout map stays node-local (Node.js timeouts can't be serialized)
const DM_CALL_TIMEOUT_MS = 30_000;
const dmCallTimeouts = new Map<string, NodeJS.Timeout>();

function clearCallTimeout(conversationId: string) {
  const timeout = dmCallTimeouts.get(conversationId);
  if (timeout) {
    clearTimeout(timeout);
    dmCallTimeouts.delete(conversationId);
  }
}

// ─── Redis helpers ────────────────────────────────────────────────────────────

interface DMVoiceUserState {
  socketId: string;
  selfMute: boolean;
  selfDeaf: boolean;
  /**
   * The E2E device the participant is calling from. Routing metadata only —
   * the server validates the SHAPE and relays it so peers know which device
   * to seal call signals to; the cryptographic binding happens client-side
   * (a lied-about deviceId fails Olm decryption against the pinned identity).
   */
  deviceId?: string;
}

async function getDMVoiceUsers(conversationId: string): Promise<Map<string, DMVoiceUserState>> {
  const redis = getRedis();
  const data = await redis.hGetAll(`dm:voice:users:${conversationId}`);
  const map = new Map<string, DMVoiceUserState>();
  for (const [userId, json] of Object.entries(data)) {
    map.set(userId, JSON.parse(json));
  }
  return map;
}

async function addDMVoiceUser(
  conversationId: string,
  userId: string,
  state: DMVoiceUserState
): Promise<void> {
  // NOTE: These keys are intentionally created WITHOUT a TTL. A prior 10-minute TTL
  // safety net expired keys mid-call (signaling/mute/hangup silently broke past 10
  // minutes). Stale keys from a crash are instead reaped by clearDMVoiceState() on
  // boot — correct for single-node, since a restart drops every socket anyway.
  // Multi-node would additionally need a per-node heartbeat/TTL to reap a crashed peer.
  const redis = getRedis();
  await redis.multi()
    .hSet(`dm:voice:users:${conversationId}`, userId, JSON.stringify(state))
    .set(`dm:voice:call:${userId}`, conversationId)
    .sAdd('dm:voice:active', conversationId)
    .exec();
}

/** The mute and deafen a call state held before a rebind replaced it; null
 *  when that state could not be read, which counts as a change. */
type ReplacedCallState = { selfMute: boolean; selfDeaf: boolean } | null;

function readReplacedCallState(json: string): ReplacedCallState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    // By name only: a parse error's message quotes the stored text
    console.warn('[DMVoice] The call state a rebind replaced could not be read (the state written is announced):', errorLabel(err));
    return null;
  }
  const state = parsed as Partial<DMVoiceUserState> | null;
  if (typeof state === 'object' && state !== null && typeof state.selfMute === 'boolean' && typeof state.selfDeaf === 'boolean') {
    return { selfMute: state.selfMute, selfDeaf: state.selfDeaf };
  }
  console.warn('[DMVoice] The call state a rebind replaced held no mute or deafen (the state written is announced)');
  return null;
}

/**
 * Rebind a user's registered socket for an ongoing call WITHOUT ending it — used when
 * a reconnected socket rejoins the same call. Preserves the call and re-targets
 * signaling relay at the new socket. Returns null if the user is no longer in the
 * call, else the mute and deafen the replaced state held, read in the same script
 * as the write (a mute landing between a separate read and the write would be
 * compared with a state the rebind never replaced).
 */
async function updateDMVoiceUserSocket(
  conversationId: string,
  userId: string,
  socketId: string,
  selfMute: boolean,
  selfDeaf: boolean,
  deviceId?: string
): Promise<{ replaced: ReplacedCallState } | null> {
  const redis = getRedis();
  // A rebind that omits deviceId (transient E2E init failure on reconnect)
  // must not erase the stored routing hint: the peer's next replay would read
  // a deviceId-less state and abort the call as "peer must update". A rebind
  // WITH a deviceId still overwrites — that is a legitimate device change.
  let effectiveDeviceId = deviceId;
  if (!effectiveDeviceId) {
    try {
      const currentStr = await redis.hGet(`dm:voice:users:${conversationId}`, userId);
      if (currentStr) {
        const current = JSON.parse(currentStr) as DMVoiceUserState;
        if (current.deviceId) effectiveDeviceId = current.deviceId;
      }
    } catch (err) {
      console.warn(`[DMVoice] Could not read call state for deviceId merge (rebind proceeds without it):`, describeCaughtError(err));
    }
  }
  const state: DMVoiceUserState = { socketId, selfMute, selfDeaf, ...(effectiveDeviceId && { deviceId: effectiveDeviceId }) };
  const previous = await redis.eval(
    `local prev = redis.call('hget', KEYS[1], ARGV[1])
     if not prev then return 0 end
     redis.call('hset', KEYS[1], ARGV[1], ARGV[2])
     redis.call('set', KEYS[2], ARGV[3])
     return prev`,
    { keys: [`dm:voice:users:${conversationId}`, `dm:voice:call:${userId}`], arguments: [userId, JSON.stringify(state), conversationId] },
  ) as string | number | null;
  if (typeof previous !== 'string') return null;
  return { replaced: readReplacedCallState(previous) };
}

/**
 * Clear stale DM-voice Redis state on startup.
 *
 * Multi-node aware: DM-call state is fully Redis-based and calls keep working
 * across nodes, so when other nodes are alive a full wipe would destroy the
 * state of LIVE calls between users on peer nodes (mute/leave/signal handlers
 * validate against these keys). In that case only entries whose registered
 * socket no longer exists ANYWHERE in the cluster (crash ghosts) are reaped.
 * The full wipe runs only when this is the sole node — every socket is dead.
 */
export async function clearDMVoiceState(
  io?: ClusterSocketLookup & { to: (room: string) => { emit: (event: 'dm:voice:left', data: { conversationId: string; userId: string }) => void } },
  { allowFullWipe = true }: SweepOptions = {},
): Promise<{ skipped: boolean }> {
  const redis = getRedis();

  // `allowFullWipe: false` — the post-listen retry of a refused boot sweep —
  // forces the scoped path even with no peers alive: the full wipe below
  // assumes every socket is dead, which stopped being true at listen(). See
  // SweepOptions in utils/redis.ts.
  const { peers } = io ? await liveNodeCounts() : { peers: 0 };
  if (io && (peers > 0 || !allowFullWipe)) {
    // ORDER MATTERS: collect the candidates FIRST, snapshot liveness AFTER, so
    // the liveness view is strictly newer than everything it judges. Snapshot
    // first and a call that starts in between looks dead and gets hung up.
    const participants: Array<{ conversationId: string; userId: string; socketId?: string }> = [];
    const activeConvs = await redis.sMembers('dm:voice:active');
    for (const conversationId of activeConvs) {
      const users = await redis.hGetAll(`dm:voice:users:${conversationId}`);
      for (const [userId, json] of Object.entries(users)) {
        let socketId: string | undefined;
        try {
          socketId = (JSON.parse(json) as DMVoiceUserState).socketId;
        } catch {
          socketId = undefined; // malformed entry — treat as ghost
        }
        participants.push({ conversationId, userId, socketId });
      }
    }

    // One adapter snapshot for the whole sweep — see clearPresenceState. A
    // timed-out snapshot is partial, and acting on it would hang up LIVE calls
    // between users on a slow peer node, so the participant reap is skipped
    // entirely. The orphan reverse-key scan below is NOT skipped: it compares
    // Redis against Redis and never consults socket liveness.
    let live: Set<string> | null = null;
    let snapshotFailed = false;
    try {
      live = await liveClusterSocketIds(io, peers);
    } catch (err) {
      console.warn('[DMVoice] Cluster socket snapshot unusable — skipping the participant reap:', describeCaughtError(err));
      snapshotFailed = true;
    }

    let reaped = 0;
    if (!snapshotFailed) {
      for (const { conversationId, userId, socketId } of participants) {
        let stillConnected: boolean;
        if (live) {
          stillConnected = !!socketId && live.has(socketId);
        } else {
          // Adapter without allRooms (a hand-rolled io): legacy per-socket path
          try {
            stillConnected = !!socketId && await socketExistsInCluster(io, socketId);
          } catch (err) {
            console.warn('[DMVoice] Cluster socket lookup failed, skipping reap for', userId, describeCaughtError(err));
            continue;
          }
        }
        if (stillConnected) continue;
        await removeDMVoiceUser(conversationId, userId);
        io.to(`dm:voice:${conversationId}`).emit('dm:voice:left', { conversationId, userId });
        reaped++;
      }
    }
    // Orphaned reverse-lookup keys pointing at conversations with no user entry
    for await (const batch of redis.scanIterator({ MATCH: 'dm:voice:call:*', COUNT: 200 })) {
      for (const key of batch) {
        const userId = key.slice('dm:voice:call:'.length);
        const conversationId = await redis.get(key);
        if (!conversationId) continue;
        const stillInCall = await redis.hExists(`dm:voice:users:${conversationId}`, userId);
        if (!stillInCall) await redis.del(key);
      }
    }
    if (reaped > 0) {
      console.log(`[DMVoice] Reaped ${reaped} stale DM-call participant(s) (scoped, ${peers} peer(s) alive)`);
    }
    return { skipped: snapshotFailed };
  }

  // Sole node: every socket is gone, all DM-voice state is stale — full wipe.
  const keys: string[] = [];
  for await (const batch of redis.scanIterator({ MATCH: 'dm:voice:*', COUNT: 200 })) {
    for (const k of batch) keys.push(k);
  }
  if (keys.length > 0) {
    await redis.del(keys);
    console.log(`[DMVoice] Cleared ${keys.length} stale DM-voice key(s)`);
  }
  return { skipped: false };
}

async function removeDMVoiceUser(conversationId: string, userId: string): Promise<void> {
  // Atomic via Lua: the hLen check and the hash/active-set deletion must be indivisible.
  // A non-atomic version let a concurrent addDMVoiceUser for the same conversation slot
  // between them, which could delete a just-joined user's hash and orphan a
  // dm:voice:call:{userId} key (never reaped from the active set).
  await getRedis().eval(
    `redis.call('hdel', KEYS[1], ARGV[1])
     redis.call('del', KEYS[2])
     if redis.call('hlen', KEYS[1]) == 0 then
       redis.call('del', KEYS[1])
       redis.call('srem', KEYS[3], ARGV[2])
     end
     return 1`,
    {
      keys: [`dm:voice:users:${conversationId}`, `dm:voice:call:${userId}`, 'dm:voice:active'],
      arguments: [userId, conversationId],
    },
  );
}

async function getUserDMCall(userId: string): Promise<string | null> {
  return await getRedis().get(`dm:voice:call:${userId}`);
}

/**
 * Arm (or re-arm) the 30s auto-cancel timer for an unanswered call — fires only while the
 * call still has a single participant (i.e. is still ringing). Used both when a call first
 * starts ringing and when the caller's socket reconnects mid-ring (so the timer survives
 * the reconnect instead of being cancelled and never re-armed).
 */
function armCallTimeout(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  conversationId: string,
  ringingUserId: string,
) {
  clearCallTimeout(conversationId);
  dmCallTimeouts.set(conversationId, setTimeout(async () => {
    dmCallTimeouts.delete(conversationId);
    // Check Redis — call may have been answered on another node
    try {
      const currentUsers = await getDMVoiceUsers(conversationId);
      // Exactly 1 => still ringing (auto-cancel). 0 => already ended (do nothing).
      if (currentUsers.size === 1) {
        console.log(`[DMVoice] Call timeout for conversation ${conversationId}`);
        // Clean up all remaining users. socketsLeave is fire-and-forget across
        // the cluster — fetchSockets here used to WAIT for every node's reply,
        // so one dead/unresponsive peer node made this throw after 5s and the
        // ended/left emits below never ran (clients stuck "in a call").
        for (const [uid] of currentUsers) {
          await removeDMVoiceUser(conversationId, uid);
          io.in(`user:${uid}`).socketsLeave(`dm:voice:${conversationId}`);
        }
        io.to(`dm:${conversationId}`).emit('dm:voice:left', { conversationId, userId: ringingUserId });
        io.to(`dm:${conversationId}`).emit('dm:voice:ended', { conversationId });
        createSystemMessage(io, conversationId, ringingUserId, DM_NOTICE_CALL_ENDED);
      }
    } catch (err) {
      console.error(`[DMVoice] Redis error during call timeout cleanup:`, describeCaughtErrorWithStack(err));
    }
  }, DM_CALL_TIMEOUT_MS));
}

// ─── Leave / cleanup ──────────────────────────────────────────────────────────

export async function leaveCurrentDMVoiceChannel(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  // Structural subset so voiceHandler can pass either a real Socket or a
  // relay shim (multi-node) — only id / leave / data are touched here.
  socket: Pick<Socket<ClientToServerEvents, ServerToClientEvents>, 'id' | 'leave'> & { data: { dmCallConversationId?: string } },
  userId: string,
  opts?: { force?: boolean }
) {
  const conversationId = await getUserDMCall(userId);
  if (!conversationId) return;

  const force = opts?.force ?? false;

  // Socket-ownership guard (skip on force): only the socket currently registered in
  // the call may end it. A stale socket — whose session a reconnect has since taken
  // over — must NOT tear down the live 1-on-1 call, otherwise the call would end
  // ~10-35s after any network blip when the old socket finally times out.
  if (!force) {
    const selfStr = await getRedis().hGet(`dm:voice:users:${conversationId}`, userId);
    if (selfStr) {
      let selfSocketId: string | undefined;
      try { selfSocketId = (JSON.parse(selfStr) as DMVoiceUserState).socketId; } catch { selfSocketId = undefined; }
      if (selfSocketId && selfSocketId !== socket.id) {
        socket.leave(`dm:voice:${conversationId}`);
        if (socket.data.dmCallConversationId === conversationId) socket.data.dmCallConversationId = undefined;
        return;
      }
    }
  }

  console.log(`[DMVoice] Removing user ${userId} from DM call ${conversationId}`);

  // Collect remaining users BEFORE removing the leaving user
  const callUsers = await getDMVoiceUsers(conversationId);
  const remainingUsers: Array<{ id: string }> = [];
  for (const [uid] of callUsers.entries()) {
    if (uid !== userId) remainingUsers.push({ id: uid });
  }

  // Remove the leaving user from Redis
  await removeDMVoiceUser(conversationId, userId);
  socket.leave(`dm:voice:${conversationId}`);
  socket.data.dmCallConversationId = undefined;

  // DM calls are 1-on-1: always end the call when someone leaves.
  // Clean up remaining users' state, then make EVERY socket of the call leave
  // its room, as endDMCall does: the remaining participant's, and the leaving
  // user's own registered socket when another of its sockets forced the end
  // (`socket` above is then the forcing one, and the registered socket would
  // stay in the room, still relaying speaking events). socketsLeave is
  // adapter-wide and fire-and-forget: fetchSockets here used to WAIT for
  // every node's reply, so one dead/unresponsive peer node made this throw
  // after 5s and the left/ended emits below never ran: the remaining
  // participant's client stayed "in a call" forever.
  for (const remaining of remainingUsers) {
    await removeDMVoiceUser(conversationId, remaining.id);
  }
  io.in(`dm:voice:${conversationId}`).socketsLeave(`dm:voice:${conversationId}`);

  clearCallTimeout(conversationId);

  // Emit left then ended — all clients should tear down
  io.to(`dm:${conversationId}`).emit('dm:voice:left', { conversationId, userId });
  io.to(`dm:${conversationId}`).emit('dm:voice:ended', { conversationId });

  // Persist "call ended" system message
  createSystemMessage(io, conversationId, userId, DM_NOTICE_CALL_ENDED);
}

/**
 * End the call in one conversation for everyone in it, from anywhere: no
 * participant's socket is needed, so a REST route can call it as well as a
 * socket handler. Driven by the call's own hash (`dm:voice:users:{id}`),
 * never by the conversation's two participants: a participant who is in a
 * call in ANOTHER conversation keeps it (removeDMVoiceUser drops the
 * participant's `dm:voice:call:{userId}` key unconditionally).
 *
 * Each participant's Redis state goes, every socket in `dm:voice:{id}`
 * leaves it (one adapter-wide room operation, every node, never a
 * `fetchSockets()` round trip), this node's ring timer is cleared (a peer's
 * fires later, finds no participant and does nothing), and `dm:voice:left` +
 * `dm:voice:ended` go to `dm:{id}`, which every client already handles as
 * the end of the call (and of an incoming ring). The "call ended" notice is
 * written only with `notice: true`: a deleted conversation cannot hold it,
 * and a conversation removed for one side must not get a message newer than
 * the removal, which would bring it back for that side (routes/dm.ts).
 * Without a participant there is no call and nothing is touched (a late
 * decline must not reach a call that starts in the same conversation).
 *
 * `leftUserId` is the user `dm:voice:left` names (by default the call's
 * first participant): an account deletion names the conversation's
 * placeholder instead, never the deleted account (the client drops the user
 * it names from the call, which a placeholder is not in, and `dm:voice:ended`
 * ends the call either way).
 *
 * Resolves the ids of the participants it removed (none: no call).
 */
export async function endDMCall(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  conversationId: string,
  opts: { notice: boolean; leftUserId?: string },
): Promise<string[]> {
  const callUsers = await getDMVoiceUsers(conversationId);
  const participants = Array.from(callUsers.keys());
  if (participants.length === 0) return participants;
  const room = `dm:voice:${conversationId}`;

  for (const uid of participants) {
    await removeDMVoiceUser(conversationId, uid);
  }
  // Addressed to the room, not to each participant's user room: one publish,
  // and a socket of the call whose state a sweep already dropped leaves too
  io.in(room).socketsLeave(room);
  clearCallTimeout(conversationId);

  const [first] = participants;
  io.to(`dm:${conversationId}`).emit('dm:voice:left', { conversationId, userId: opts.leftUserId ?? first });
  io.to(`dm:${conversationId}`).emit('dm:voice:ended', { conversationId });
  if (opts.notice) createSystemMessage(io, conversationId, first, DM_NOTICE_CALL_ENDED);
  return participants;
}

/**
 * endDMCall() only when `userId` is one of the call's participants (in the
 * call, or ringing from it), whichever of their sockets registered it: the
 * call hash is keyed by user. A ring that someone else started and `userId`
 * has not answered is not theirs to end (a removal for one side tells the
 * other person nothing, routes/dm.ts). Resolves the ids it removed (none:
 * no call of theirs).
 */
export async function endDMCallIfParticipant(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  conversationId: string,
  userId: string,
  opts: { notice: boolean },
): Promise<string[]> {
  const callUsers = await getDMVoiceUsers(conversationId);
  if (!callUsers.has(userId)) return [];
  return endDMCall(io, conversationId, opts);
}

/** Returns count of active DM calls (cross-node via Redis) */
export async function getActiveDMCallCount(): Promise<number> {
  return await getRedis().sCard('dm:voice:active');
}

/** Returns total number of users in all DM calls (cross-node via Redis) */
export async function getTotalDMVoiceUsers(): Promise<number> {
  const redis = getRedis();
  const activeConvs = await redis.sMembers('dm:voice:active');
  if (activeConvs.length === 0) return 0;
  const pipeline = redis.multi();
  for (const convId of activeConvs) {
    pipeline.hLen(`dm:voice:users:${convId}`);
  }
  const results = await pipeline.exec();
  let count = 0;
  for (const val of results) {
    if (typeof val === 'number') count += val;
  }
  return count;
}

export function handleDMVoiceEvents(
  io: SocketServer<ClientToServerEvents, ServerToClientEvents>,
  socket: Socket<ClientToServerEvents, ServerToClientEvents>
) {
  const userId = socket.data.userId as string;
  /** Counts this socket's entries into a DM call room (a fresh join or a
   *  rebind): a held speaking state carries the count it was sent under. The
   *  room check alone cannot tell a new call of the same conversation from the
   *  one that ended, and an ending decided on another node reaches this one
   *  only as that room leave. */
  let callEntries = 0;

  /** A re-join's answer when the caller no longer has a place in that call:
   *  it ended while their socket was away. To this socket alone, so its call
   *  ends there; nothing is started, left, rung or written. Marked `rejoin`:
   *  the client acts on it only while the call that sent the re-join is still
   *  its current one (a call placed again with the same person meanwhile is
   *  not the one this answer is about). */
  const answerRejoinEnded = (conversationId: string) => {
    console.log(`[DMVoice] User ${userId} re-joining DM call ${conversationId}, which has ended`);
    socket.emit('dm:voice:ended', { conversationId, rejoin: true });
  };

  socket.on('dm:voice:join', async (conversationId: string, state?: { selfMute: boolean; selfDeaf: boolean; deviceId?: string; rejoin?: boolean }) => {
    if (!socketRateLimit(socket, 'dm:voice:join', 10)) return;
    if (typeof conversationId !== 'string' || !conversationId) return;
    if (!isFeatureEnabled('dm_voice')) {
      socket.emit('voice:error', { message: 'Voice calls are currently disabled' });
      return;
    }
    console.log(`[DMVoice] User ${userId} requesting to join DM call ${conversationId}`);

    // Verify user is a participant of this conversation
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { user1Id: true, user2Id: true },
    });
    if (!conv || (conv.user1Id !== userId && conv.user2Id !== userId)) {
      console.log(`[DMVoice] User ${userId} not a participant of conversation ${conversationId}`);
      return;
    }
    // The other side's account is gone (#131): there is nobody to call.
    // Refused before anything is left, rung or written, a reconnect's re-join
    // of a call there included
    if (isReadOnlyConversation(conv)) {
      socket.emit('voice:error', { message: CONVERSATION_READ_ONLY_MESSAGE });
      return;
    }

    // A client re-joining its call after a socket reconnect says so (only the
    // literal `true`: any other value is read as an older client's join). A
    // re-join resumes the caller's own place in this conversation's call and
    // never starts a call: without one, the call ended while the socket was
    // away, and that is the answer. A re-join rings and writes nothing, and
    // leaves nothing (space voice on another device, a call in another
    // conversation) unless its rebind took effect.
    const rejoin = state?.rejoin === true;
    let rejoinedCall: string | null = null;
    if (rejoin) {
      try {
        rejoinedCall = await getUserDMCall(userId);
      } catch (err) {
        console.error('[DMVoice] Redis error reading the call of a re-join:', describeCaughtError(err));
        socket.emit('voice:error', { message: 'Voice service temporarily unavailable.' });
        return;
      }
      if (rejoinedCall !== conversationId) {
        answerRejoinEnded(conversationId);
        return;
      }
    }

    // Leave any current server voice channel first (mutual exclusivity; force-evict
    // any stale session so a reconnected socket doesn't orphan old voice transports).
    // A re-join does it only once its rebind took effect (below).
    if (!rejoin) leaveCurrentVoiceChannel(io, socket, userId, { force: true });

    const initialMute = state?.selfMute ?? false;
    const initialDeaf = state?.selfDeaf ?? false;
    // E2E call-signaling routing hint: shape-validated, stripped if malformed
    // (never trusted — clients bind it cryptographically via Olm)
    const deviceId =
      typeof state?.deviceId === 'string' && E2E_DEVICE_ID_RE.test(state.deviceId)
        ? state.deviceId
        : undefined;

    // Handle an existing DM call for this user (a re-join read it above).
    const existingCall = rejoin ? rejoinedCall : await getUserDMCall(userId);
    if (existingCall === conversationId) {
      // Reconnect into the SAME call: rebind our socket in place without ending the
      // call or re-ringing the peer, then rehydrate this socket's participant view.
      const rebound = await updateDMVoiceUserSocket(conversationId, userId, socket.id, initialMute, initialDeaf, deviceId);
      if (rebound) {
        // The re-join's leave of space voice, now that it holds its place
        // again. Holding one does not prove there is no space session: a
        // space join and a DM join each leave the other and then write their
        // own, with waits between, so the two can still cross
        if (rejoin) leaveCurrentVoiceChannel(io, socket, userId, { force: true });
        callEntries++;
        socket.join(`dm:voice:${conversationId}`);
        socket.data.dmCallConversationId = conversationId;
        // The other person was told the state the earlier socket held; the
        // rebind wrote the one this join stated. A change between the two (a
        // mute clicked while the socket was away, push-to-talk with its key
        // up) is announced as dm:voice:mute and dm:voice:deaf announce one,
        // and a replaced state that could not be read counts as changed.
        const replaced = rebound.replaced;
        if (!replaced || replaced.selfMute !== initialMute || replaced.selfDeaf !== initialDeaf) {
          io.to(`dm:${conversationId}`).emit('dm:voice:state_update', {
            conversationId,
            userId,
            selfMute: initialMute,
            selfDeaf: initialDeaf,
          });
        }
        const rejoinUsers = await getDMVoiceUsers(conversationId);
        // Re-arm (still ringing) or clear (already answered) the auto-cancel timer.
        // Without re-arming, a caller reconnecting mid-ring would cancel the 30s
        // unanswered-call timeout and never restore it, stranding the call ringing
        // forever with orphaned Redis keys (the safety-net TTL was removed for HIGH-2).
        if (rejoinUsers.size === 1) armCallTimeout(io, conversationId, userId);
        else clearCallTimeout(conversationId);
        const ids = Array.from(rejoinUsers.keys());
        const infos = ids.length > 0 ? await prisma.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, username: true, displayName: true, avatarUrl: true },
        }) : [];
        for (const u of infos) {
          const st = rejoinUsers.get(u.id);
          socket.emit('dm:voice:joined', { conversationId, user: { ...u, selfMute: st?.selfMute ?? false, selfDeaf: st?.selfDeaf ?? false, serverMuted: false, serverDeafened: false, speaking: false, ...(st?.deviceId && { deviceId: st.deviceId }) } });
        }
        console.log(`[DMVoice] User ${userId} rebound socket for existing call ${conversationId}`);
        return;
      }
      // Rebind failed (user left the call between checks): the call a re-join
      // was resuming has ended; a join falls through to a fresh join.
      if (rejoin) {
        answerRejoinEnded(conversationId);
        return;
      }
    } else if (existingCall) {
      // Joining a DIFFERENT call — leave the old one (force-evict; ends that 1-on-1 call).
      await leaveCurrentDMVoiceChannel(io, socket, userId, { force: true });
    }

    // DM calls are 1-on-1 — reject if call already has 2 participants
    let existingUsers: Map<string, DMVoiceUserState>;
    try {
      existingUsers = await getDMVoiceUsers(conversationId);
    } catch (err) {
      console.error(`[DMVoice] Redis error checking call capacity:`, describeCaughtErrorWithStack(err));
      socket.emit('voice:error', { message: 'Voice service temporarily unavailable.' });
      return;
    }
    if (existingUsers.size >= 2) {
      socket.emit('voice:error', { message: 'This call is already full.' });
      return;
    }

    // Join the DM voice room
    callEntries++;
    socket.join(`dm:voice:${conversationId}`);
    socket.data.dmCallConversationId = conversationId;

    try {
      await addDMVoiceUser(conversationId, userId, {
        socketId: socket.id,
        selfMute: initialMute,
        selfDeaf: initialDeaf,
        ...(deviceId && { deviceId }),
      });
    } catch (err) {
      console.error(`[DMVoice] Redis error adding user to call:`, describeCaughtErrorWithStack(err));
      socket.leave(`dm:voice:${conversationId}`);
      socket.data.dmCallConversationId = undefined;
      socket.emit('voice:error', { message: 'Voice service temporarily unavailable.' });
      return;
    }

    // Fetch user info
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, displayName: true, avatarUrl: true },
    });

    if (!user) return;

    const voiceUser = { ...user, selfMute: initialMute, selfDeaf: initialDeaf, serverMuted: false, serverDeafened: false, speaking: false, ...(deviceId && { deviceId }) };
    const callUsers = await getDMVoiceUsers(conversationId);

    if (callUsers.size === 1) {
      // First user in the call — send offer/ring to the DM room AND joined so caller appears in own dmCallUsers
      io.to(`dm:${conversationId}`).emit('dm:voice:offer', { conversationId, from: voiceUser });
      socket.emit('dm:voice:joined', { conversationId, user: voiceUser });

      // Persist "call started" system message
      createSystemMessage(io, conversationId, userId, DM_NOTICE_CALL_STARTED);

      // Start call timeout — auto-cancel if no one answers within 30s
      armCallTimeout(io, conversationId, userId);
    } else {
      // Second user joined — clear the call timeout
      clearCallTimeout(conversationId);
      // Notify the room
      io.to(`dm:${conversationId}`).emit('dm:voice:joined', { conversationId, user: voiceUser });

      // Send existing users to the joiner
      const existingUserIds = Array.from(callUsers.keys()).filter((id) => id !== userId);
      if (existingUserIds.length > 0) {
        const existingUserInfos = await prisma.user.findMany({
          where: { id: { in: existingUserIds } },
          select: { id: true, username: true, displayName: true, avatarUrl: true },
        });
        const existingVoiceUsers = existingUserInfos.map((u) => {
          const uState = callUsers.get(u.id);
          return { ...u, selfMute: uState?.selfMute ?? false, selfDeaf: uState?.selfDeaf ?? false, serverMuted: false, serverDeafened: false, speaking: false, ...(uState?.deviceId && { deviceId: uState.deviceId }) };
        });
        // Send as joined events to the new joiner so they know who's already there
        for (const vu of existingVoiceUsers) {
          socket.emit('dm:voice:joined', { conversationId, user: vu });
        }
      }
    }
  });

  socket.on('dm:voice:leave', async (conversationId: string) => {
    if (!socketRateLimit(socket, 'dm:voice:leave', 30)) return;
    console.log(`[DMVoice] User ${userId} leaving DM call ${conversationId}`);
    await leaveCurrentDMVoiceChannel(io, socket, userId);
  });

  socket.on('dm:voice:decline', async (conversationId: string) => {
    if (!socketRateLimit(socket, 'dm:voice:decline', 10)) return;
    if (typeof conversationId !== 'string' || !conversationId) return;

    // Authorization: verify the declining user is a participant of this conversation
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { user1Id: true, user2Id: true },
    });
    if (!conv || (conv.user1Id !== userId && conv.user2Id !== userId)) return;

    console.log(`[DMVoice] User ${userId} declined DM call ${conversationId}`);

    // End the call for all users in the conversation
    await endDMCall(io, conversationId, { notice: true });
  });

  socket.on('dm:voice:mute', async (muted: boolean) => {
    if (!socketRateLimit(socket, 'dm:voice:mute', 120)) return;
    if (typeof muted !== 'boolean') return;
    // Use socket.data for fast local lookup (source of truth is Redis)
    const conversationId = socket.data.dmCallConversationId as string;
    if (!conversationId) return;

    // Atomic read-modify-write via Lua to prevent race conditions
    const redis = getRedis();
    const updatedStr = await redis.eval(
      `local d = redis.call('hget', KEYS[1], ARGV[1])
       if not d then return nil end
       local t = cjson.decode(d)
       t.selfMute = ARGV[2] == '1'
       local s = cjson.encode(t)
       redis.call('hset', KEYS[1], ARGV[1], s)
       return s`,
      { keys: [`dm:voice:users:${conversationId}`], arguments: [userId, muted ? '1' : '0'] },
    ) as string | null;
    if (!updatedStr) return;

    const data: DMVoiceUserState = JSON.parse(updatedStr);
    io.to(`dm:${conversationId}`).emit('dm:voice:state_update', {
      conversationId,
      userId,
      selfMute: data.selfMute,
      selfDeaf: data.selfDeaf,
    });
  });

  socket.on('dm:voice:deaf', async (deafened: boolean) => {
    if (!socketRateLimit(socket, 'dm:voice:deaf', 120)) return;
    if (typeof deafened !== 'boolean') return;
    const conversationId = socket.data.dmCallConversationId as string;
    if (!conversationId) return;

    // Atomic read-modify-write via Lua to prevent race conditions
    const redis = getRedis();
    const updatedStr = await redis.eval(
      `local d = redis.call('hget', KEYS[1], ARGV[1])
       if not d then return nil end
       local t = cjson.decode(d)
       t.selfDeaf = ARGV[2] == '1'
       local s = cjson.encode(t)
       redis.call('hset', KEYS[1], ARGV[1], s)
       return s`,
      { keys: [`dm:voice:users:${conversationId}`], arguments: [userId, deafened ? '1' : '0'] },
    ) as string | null;
    if (!updatedStr) return;

    const data: DMVoiceUserState = JSON.parse(updatedStr);
    io.to(`dm:${conversationId}`).emit('dm:voice:state_update', {
      conversationId,
      userId,
      selfMute: data.selfMute,
      selfDeaf: data.selfDeaf,
    });
  });

  socket.on('dm:voice:speaking', (speaking: boolean) => {
    if (typeof speaking !== 'boolean') return;
    // Hot path — use socket.data for zero-latency local lookup
    const conversationId = socket.data.dmCallConversationId as string;
    if (!conversationId) return;
    const call = callEntries;
    // Latest-wins: over the budget the state is held and sent when the window
    // ends, so a choppy speaker's ring never freezes on a stale state
    applyLatestState(socket, 'dm:voice:speaking', SPEAKING_INDICATOR_EVENTS_PER_MINUTE, () => {
      // Read when sent: a held state can go out up to a minute later, and it
      // belongs to the call it was sent in. Any later entry of this socket
      // into a call drops it, a new call of the same conversation included
      if (callEntries !== call || socket.data.dmCallConversationId !== conversationId) return;
      // socket.data outlives a call ended from elsewhere (endDMCall: a decline,
      // a deleted conversation; the other side hanging up): it cannot reach a
      // socket on another node. The call ROOM can, every ending makes the
      // sockets leave it adapter-wide, and socket.rooms is this socket's own
      // node's view of that: still local, still free, and right on every node.
      if (!socket.rooms.has(`dm:voice:${conversationId}`)) {
        socket.data.dmCallConversationId = undefined;
        return;
      }

      io.to(`dm:${conversationId}`).emit('dm:voice:speaking', {
        conversationId,
        userId,
        speaking,
      });
    });
  });

  socket.on('dm:voice:signal', async (data: { to: string; signal: unknown }) => {
    if (!socketRateLimit(socket, 'dm:voice:signal', 300)) return;
    if (!data || typeof data !== 'object' || typeof data.to !== 'string' || !data.to) return;
    // Only strings (olm1 envelopes after the E2E cutover) and plain objects
    // (legacy signals during rollout) are relayable. This gate also fixes a
    // latent crash: JSON.stringify(undefined | function | symbol) returns
    // undefined, so `.length` on it threw inside this async handler — an
    // unhandled rejection any client could trigger with a malformed frame.
    const signalType = typeof data.signal;
    if (data.signal == null || (signalType !== 'string' && signalType !== 'object')) return;
    // Reject excessively large signal payloads (serialized, UTF-16 chars)
    if (JSON.stringify(data.signal).length > DM_SIGNAL_MAX) return;
    const conversationId = socket.data.dmCallConversationId as string;
    if (!conversationId) return;

    // Look up target user's socketId from Redis (works cross-node)
    const redis = getRedis();
    const targetDataStr = await redis.hGet(`dm:voice:users:${conversationId}`, data.to);
    if (targetDataStr) {
      const targetData: DMVoiceUserState = JSON.parse(targetDataStr);
      console.log(`[DMVoice] Relaying signal from ${userId} to ${data.to}`);
      // io.to(socketId) works across nodes via Redis adapter
      io.to(targetData.socketId).emit('dm:voice:signal', {
        from: userId,
        signal: data.signal,
      });
    }
  });

  // Clean up on disconnect
  socket.on('disconnecting', async () => {
    await leaveCurrentDMVoiceChannel(io, socket, userId);
  });
}
