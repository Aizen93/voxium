import type { Server as SocketServer } from 'socket.io';
import { E2E_CALL_EPOCH_RE, isVoiceOccupancyVersion, type ClientToServerEvents, type ServerToClientEvents } from '@voxium/shared';
import { getRedis, heartbeatProvablyFresh, NODE_ID } from './redis';
import { annotationKey, annotationSeed, ANNOTATION_STATE_TTL_SECONDS } from './annotationState';
import { describeCaughtError } from './loggableError';

// ─── The owner fence ────────────────────────────────────────────────────────
// A voice channel's Router lives on ONE node, the one its owner key
// (`voice:channel:node:{id}`) names, and only that node writes the channel's
// mirror. Every write that changes the mirror is one Lua script (below) that
// reads the owner key and writes only while it names the writer, in the same
// step: a node that lost the channel (a peer reaped it, or took it over,
// while this node's heartbeat had lapsed) changes nothing of what is now
// another node's, and the refusal tells it it lost the channel. A join may
// claim an absent key only when its node has issued no join for the channel
// since its local state of the channel was made (voiceHandler.ts tells the
// two absences apart).
//
// ─── Occupancy version ──────────────────────────────────────────────────────
// Every join, every leave and every reap of a channel's mirror gives the
// channel its next occupancy version in the script that writes it (a space's
// deletion clears its channels' mirrors with no version, and sends no event),
// and every snapshot reads the version inside the MULTI that reads the
// occupants: a list read from Redis at version S holds the changes up to S,
// and the list a joiner gets (labelled with the join's version minus one)
// holds at least those. One thing a list read at S can hold beyond them: a
// leave or a reap whose version's write was refused (a Redis over its memory
// limit lets the script's deletes through and refuses that write; the script
// answers 0, read as no version), which stands without moving the version;
// its own events go out without one and apply as they always did. The events
// and the lists carry it (`occupancyVersion`), and a client judges each
// against the version its list reflects, so a snapshot read before a join or
// a leave never undoes it.
//
// The value is Redis's own clock in microseconds (TIME), forced above the last
// value stored for the channel. It never goes back for a channel: one clock
// serves every node (a restart or an owner takeover changes nothing), the key
// outlives the channel's state (an empty channel filling again goes on from
// it), and after a Redis restart that lost the key the clock has moved on past
// every value given before. What it does not survive: the Redis host's clock
// set back by more than the time the stored value covers (the key expired or
// was lost with it). About 1.8e15, so a JavaScript number holds it exactly.

/** The key holding a voice channel's occupancy version. No delete names it:
 *  it expires OCCUPANCY_VERSION_TTL_S after the channel's last change. */
export function occupancyVersionKey(channelId: string): string {
  return `voice:channel:version:${channelId}`;
}

/** A week: production Redis runs `noeviction`, so a key of a channel that is
 *  never used again must go by itself. */
export const OCCUPANCY_VERSION_TTL_S = 7 * 24 * 60 * 60;

/** A version read back from Redis, or nothing when the reply is not one. */
export function occupancyVersionOf(reply: unknown): number | undefined {
  return isVoiceOccupancyVersion(reply) ? reply : undefined;
}

/** How long an event waits for the version of its write, from the moment the
 *  write was issued, before it may go out without one. A command issued while
 *  Redis is away waits for the reconnect. */
export const OCCUPANCY_VERSION_WAIT_MS = 2_000;

/** What an occupancy event learnt of its owner write: written (with the
 *  version it was given, when it has one), refused by the fence (with the
 *  owner the script found), failed (the command rejected, its outcome
 *  unknown: the event may go out without a version), failed and then not
 *  owned (the owner key read after the failure names another node, or none,
 *  with that owner), failed and unconfirmed (that read failed too), or not
 *  answered within OCCUPANCY_VERSION_WAIT_MS (the event may go out without a
 *  version). */
export type OccupancyWrite =
  | { kind: 'written'; version?: number }
  | { kind: 'refused'; owner: string | null }
  | { kind: 'failed' }
  | { kind: 'notOwned'; owner: string | null }
  | { kind: 'unconfirmed' }
  | { kind: 'unanswered' };

/**
 * What an occupancy event learns of its owner write. Never rejects (the
 * caller handles a rejection on the write itself).
 *
 * An event goes out without a version only while this node's liveness key
 * provably lives (heartbeatProvablyFresh, which counts only refreshes
 * answered promptly, so a node back from an outage reads fresh again only
 * at its first prompt refresh): an event without a version applies whatever
 * a client holds, and one sent after this node's channel was reaped or taken
 * over would undo what another node holds. Whether an event goes out after
 * a refusal or a failure is the caller's rule (for a departure,
 * departAfterWrite in voiceHandler.ts); this says what the write did. So:
 * - written within OCCUPANCY_VERSION_WAIT_MS: its version; refused: `refused`;
 * - not answered by then: `unanswered` (out without a version) while the
 *   heartbeat is fresh, as before; otherwise the event waits for its write,
 *   which answers one round trip after the connection is back (a command
 *   issued while Redis is away waits for the reconnect) or rejects when the
 *   client gives it up. No timer drops it: until then nothing reaches the
 *   other nodes anyway, the adapter publishing through Redis too;
 * - failed: `failed` (out without a version) while the heartbeat is fresh,
 *   or when `readOwnerOnFailure` is false (a join, whose failure ends its
 *   session whatever the key says); otherwise one read of the owner key
 *   decides, waiting the same way: `failed` when it names this node,
 *   `notOwned` when it does not, `unconfirmed` when the read fails too.
 */
export function occupancyVersionWithin(
  write: Promise<OwnerWriteOutcome>,
  gate: { channelId: string; readOwnerOnFailure: boolean },
): Promise<OccupancyWrite> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (answer: OccupancyWrite): void => {
      if (timer) clearTimeout(timer);
      resolve(answer);
    };
    timer = setTimeout(() => {
      timer = undefined;
      if (heartbeatProvablyFresh()) resolve({ kind: 'unanswered' });
    }, OCCUPANCY_VERSION_WAIT_MS);
    timer.unref?.();
    write.then(
      (outcome) => settle(outcome.written
        ? { kind: 'written', ...(outcome.version !== undefined && { version: outcome.version }) }
        : { kind: 'refused', owner: outcome.owner }),
      () => {
        if (!gate.readOwnerOnFailure || heartbeatProvablyFresh()) {
          settle({ kind: 'failed' });
          return;
        }
        getRedis().get(ownerKey(gate.channelId)).then(
          (owner) => settle(owner === NODE_ID() ? { kind: 'failed' } : { kind: 'notOwned', owner }),
          (err: unknown) => {
            console.warn(`[Voice] Owner of channel ${gate.channelId} unreadable after a failed write:`, describeCaughtError(err));
            settle({ kind: 'unconfirmed' });
          },
        );
      },
    );
  });
}

/** One occupant a reap removed, with the E2E epoch their session announced
 *  (secure voice only) and the occupancy version of the reap that removed
 *  them (one reap, one version, for all of its occupants). */
export interface ReapedVoiceOccupant {
  userId: string;
  epoch?: string;
  version?: number;
}

/**
 * The epoch a mirrored occupant's session announced, when its entry holds a
 * well-formed one. Anything else (malformed JSON, another shape, an older
 * entry without it) gives none, and the departure then applies as before.
 */
function mirroredEpoch(json: string): string | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const epoch = (value as { e2eEpoch?: unknown }).e2eEpoch;
    return typeof epoch === 'string' && E2E_CALL_EPOCH_RE.test(epoch) ? epoch : undefined;
  } catch {
    // Not JSON: the entry carries no epoch to report (the reap still removes it)
    return undefined;
  }
}

// ─── Owner scripts ──────────────────────────────────────────────────────────
// A channel's mirror is written by the node its owner key
// (`voice:channel:node:{id}`) names, and every write that changes it goes
// through one Lua script that checks that key first, in the same step as the
// write. Every key a script touches is declared in KEYS. A script with no
// shebang is used on purpose: on a Redis over its memory limit (noeviction)
// Redis refuses a script's first write that needs memory, and lets every
// write after the script's first one through, so the order of the writes in
// each script decides what a full Redis does with it.

/** The owner key of a voice channel: the node that holds its Router. */
export function ownerKey(channelId: string): string {
  return `voice:channel:node:${channelId}`;
}

/** How long a claim of an unowned channel, or a takeover, holds the owner key
 *  before the claimer's first join makes it permanent. */
export const OWNER_CLAIM_TTL_S = 90;

/**
 * The occupancy version rule as a Lua function each owner script inlines:
 * Redis's clock in microseconds, forced above the last value stored for the
 * channel, stored as whole decimal text (`%.0f`: `tostring` would print a
 * clock-sized value in exponent form) with its expiry, and returned as a
 * number.
 */
export const NEXT_VERSION_LUA = `local function nextVersion(key, ttl)
  local now = redis.call('TIME')
  local version = tonumber(now[1]) * 1000000 + tonumber(now[2])
  local last = tonumber(redis.call('GET', key))
  if last and version <= last then version = last + 1 end
  redis.call('SET', key, string.format('%.0f', version), 'EX', ttl)
  return version
end`;

/**
 * Reap one channel's mirror, or take it over, in one step. KEYS: the owner
 * key, the users hash, the space key, the screen-share key, the annotation
 * scene, the active set, the version key, then the reverse keys
 * (`voice:user:{id}`) of the users the caller read before the call. ARGV: the
 * owner expected ('' for none), the new owner ('' deletes the key), the claim
 * expiry, the channel id, the version expiry. Refused with `{0, owner}` when
 * the owner key holds anything else; otherwise answers `{1, version, users}`,
 * the users hash as it was read INSIDE the script (field, value pairs). A
 * reverse key goes only while it still names this channel. The version is
 * given through pcall: 0 when its write was refused.
 */
export const REAP_SCRIPT = `${NEXT_VERSION_LUA}
local owner = redis.call('GET', KEYS[1])
if (owner or '') ~= ARGV[1] then return {0, owner or ''} end
local users = redis.call('HGETALL', KEYS[2])
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4], KEYS[5])
redis.call('SREM', KEYS[6], ARGV[4])
for i = 8, #KEYS do
  if redis.call('GET', KEYS[i]) == ARGV[4] then redis.call('DEL', KEYS[i]) end
end
if ARGV[2] ~= '' then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) else redis.call('DEL', KEYS[1]) end
local ok, version = pcall(nextVersion, KEYS[7], ARGV[5])
return {1, ok and version or 0, users}`;

/** The KEYS and ARGV of REAP_SCRIPT, in the script's order. */
export function reapScriptArgs(
  channelId: string,
  expectedOwner: string | null,
  newOwner: string | null,
  userIds: readonly string[],
): { keys: string[]; arguments: string[] } {
  return {
    keys: [
      ownerKey(channelId),
      `voice:channel:users:${channelId}`,
      `voice:channel:server:${channelId}`,
      `voice:screen:${channelId}`,
      annotationKey(channelId),
      'voice:active',
      occupancyVersionKey(channelId),
      ...userIds.map((userId) => `voice:user:${userId}`),
    ],
    arguments: [expectedOwner ?? '', newOwner ?? '', String(OWNER_CLAIM_TTL_S), channelId, String(OCCUPANCY_VERSION_TTL_S)],
  };
}

/** An owner script's refusal: `{0, owner}`, the owner key's holder as the
 *  script read it (null for none). Anything else is not a refusal. */
function refusalOwner(reply: unknown): { owner: string | null } | null {
  if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== 0 || typeof reply[1] !== 'string') return null;
  return { owner: reply[1] === '' ? null : reply[1] };
}

/** The version an owner script answered: a version, or none for its 0 (the
 *  version's write was refused: one warning) or anything else. */
function scriptVersion(reply: unknown, channelId: string): number | undefined {
  if (reply === 0) {
    console.warn(`[Voice] Occupancy version not written for channel ${channelId}; the write stands, without a version`);
    return undefined;
  }
  return occupancyVersionOf(reply);
}

// ─── The owner's own writes ─────────────────────────────────────────────────
// Each starts with the owner check and writes nothing when the key names
// anyone else (or no one, except for a join allowed to claim it). Their
// first write decides what a Redis over its memory limit does with them:
// a join's and a state update's first write is an HSET and a screen claim's
// a SET, refused there, so the script is refused whole (an error, nothing
// written); a leave's first write is a delete, so it goes through and still
// gets its version.

/**
 * A join. KEYS: the owner key, the users hash, the space key, the joiner's
 * reverse key, the active set, the version key. ARGV: this node, '1' when the
 * join may claim an absent owner key, the user, the user's row, the space,
 * the channel, the version expiry. Writes the row, makes the owner key this
 * node's with no expiry (a claim's expiry ends there), the space, the reverse
 * key and the active set, and answers `{1, version}`.
 */
export const JOIN_SCRIPT = `${NEXT_VERSION_LUA}
local owner = redis.call('GET', KEYS[1])
if owner ~= ARGV[1] and not (owner == false and ARGV[2] == '1') then return {0, owner or ''} end
redis.call('HSET', KEYS[2], ARGV[3], ARGV[4])
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SET', KEYS[3], ARGV[5])
redis.call('SET', KEYS[4], ARGV[6])
redis.call('SADD', KEYS[5], ARGV[6])
return {1, nextVersion(KEYS[6], ARGV[7])}`;

/**
 * A leave. KEYS: the owner key, the users hash, the leaver's reverse key, the
 * space key, the screen-share key, the annotation scene, the active set, the
 * version key. ARGV: this node, the user, '1' when the channel is empty, the
 * channel, the version expiry. Removes the row, and the reverse key only
 * while it names this channel; an empty channel's state and its owner key go
 * too (never its version key). Answers `{1, version}`, 0 for the version when
 * its write was refused.
 */
export const LEAVE_SCRIPT = `${NEXT_VERSION_LUA}
local owner = redis.call('GET', KEYS[1])
if owner ~= ARGV[1] then return {0, owner or ''} end
redis.call('HDEL', KEYS[2], ARGV[2])
if redis.call('GET', KEYS[3]) == ARGV[4] then redis.call('DEL', KEYS[3]) end
if ARGV[3] == '1' then
  redis.call('DEL', KEYS[2], KEYS[4], KEYS[1], KEYS[5], KEYS[6])
  redis.call('SREM', KEYS[7], ARGV[4])
end
local ok, version = pcall(nextVersion, KEYS[8], ARGV[5])
return {1, ok and version or 0}`;

/**
 * A state update (mute, deafen, a server mute or deafen). KEYS: the owner
 * key, the users hash. ARGV: this node, the user, the user's row. Writes only
 * a row that exists (`{2}` when there is none: the join that writes it is
 * still to run, and carries the state), and answers `{1}`.
 */
export const STATE_SCRIPT = `local owner = redis.call('GET', KEYS[1])
if owner ~= ARGV[1] then return {0, owner or ''} end
if redis.call('HEXISTS', KEYS[2], ARGV[2]) == 0 then return {2} end
redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])
return {1}`;

/**
 * A screen share's claim or its end, with the annotation scene that belongs
 * to it. KEYS: the owner key, the screen-share key, the annotation scene.
 * ARGV: this node, the sharer ('' ends the share), '1' to keep the scene (a
 * same-user re-claim continues the share), the seed of a fresh empty scene,
 * its expiry. Answers `{1}`.
 */
export const SCREEN_SCRIPT = `local owner = redis.call('GET', KEYS[1])
if owner ~= ARGV[1] then return {0, owner or ''} end
if ARGV[2] ~= '' then
  redis.call('SET', KEYS[2], ARGV[2])
  if ARGV[3] ~= '1' then redis.call('SET', KEYS[3], ARGV[4], 'EX', ARGV[5]) end
else
  redis.call('DEL', KEYS[2])
  if ARGV[3] ~= '1' then redis.call('DEL', KEYS[3]) end
end
return {1}`;

/** What an owner write did: written (a join's or a leave's version with it,
 *  when it has one; a state update that found no row counts as written), or
 *  refused by the fence, with the owner the script found (null for none). */
export type OwnerWriteOutcome =
  | { written: true; version?: number }
  | { written: false; owner: string | null };

/** The KEYS and ARGV of JOIN_SCRIPT, in the script's order. */
export function joinScriptArgs(write: {
  nodeId: string; channelId: string; serverId: string; userId: string; row: string; mayClaim: boolean;
}): { keys: string[]; arguments: string[] } {
  const { nodeId, channelId, serverId, userId, row, mayClaim } = write;
  return {
    keys: [ownerKey(channelId), `voice:channel:users:${channelId}`, `voice:channel:server:${channelId}`, `voice:user:${userId}`, 'voice:active', occupancyVersionKey(channelId)],
    arguments: [nodeId, mayClaim ? '1' : '0', userId, row, serverId, channelId, String(OCCUPANCY_VERSION_TTL_S)],
  };
}

/** The KEYS and ARGV of LEAVE_SCRIPT, in the script's order. */
export function leaveScriptArgs(write: {
  nodeId: string; channelId: string; userId: string; channelEmpty: boolean;
}): { keys: string[]; arguments: string[] } {
  const { nodeId, channelId, userId, channelEmpty } = write;
  return {
    keys: [
      ownerKey(channelId), `voice:channel:users:${channelId}`, `voice:user:${userId}`, `voice:channel:server:${channelId}`,
      `voice:screen:${channelId}`, annotationKey(channelId), 'voice:active', occupancyVersionKey(channelId),
    ],
    arguments: [nodeId, userId, channelEmpty ? '1' : '0', channelId, String(OCCUPANCY_VERSION_TTL_S)],
  };
}

/** The KEYS and ARGV of STATE_SCRIPT, in the script's order. */
export function stateScriptArgs(write: {
  nodeId: string; channelId: string; userId: string; row: string;
}): { keys: string[]; arguments: string[] } {
  const { nodeId, channelId, userId, row } = write;
  return { keys: [ownerKey(channelId), `voice:channel:users:${channelId}`], arguments: [nodeId, userId, row] };
}

/** The KEYS and ARGV of SCREEN_SCRIPT, in the script's order. The seed is
 *  annotationState's own (that module is the one author of a scene). */
export function screenScriptArgs(write: {
  nodeId: string; channelId: string; sharerUserId: string | null; keepScene: boolean;
}): { keys: string[]; arguments: string[] } {
  const { nodeId, channelId, sharerUserId, keepScene } = write;
  return {
    keys: [ownerKey(channelId), `voice:screen:${channelId}`, annotationKey(channelId)],
    arguments: [
      nodeId, sharerUserId ?? '', keepScene ? '1' : '0',
      sharerUserId ? annotationSeed(sharerUserId) : '', String(ANNOTATION_STATE_TTL_SECONDS),
    ],
  };
}

/** A join's or a leave's reply: `{1, version}` or a refusal. */
function versionedWriteOutcome(reply: unknown, channelId: string, what: string): OwnerWriteOutcome {
  const refused = refusalOwner(reply);
  if (refused) return { written: false, owner: refused.owner };
  if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== 1) {
    throw new Error(`unexpected ${what} reply for channel ${channelId}`);
  }
  const version = scriptVersion(reply[1], channelId);
  return version === undefined ? { written: true } : { written: true, version };
}

/** A state update's or a screen write's reply: `{1}` (`{2}` too for a state
 *  update) or a refusal. */
function plainWriteOutcome(reply: unknown, channelId: string, what: string, answers: readonly number[]): OwnerWriteOutcome {
  const refused = refusalOwner(reply);
  if (refused) return { written: false, owner: refused.owner };
  if (!Array.isArray(reply) || reply.length !== 1 || !answers.includes(reply[0] as number)) {
    throw new Error(`unexpected ${what} reply for channel ${channelId}`);
  }
  return { written: true };
}

// Each wrapper issues its script synchronously (before it returns), so what
// its caller read of its own state just before the call is what was true
// when the command was issued. Each rejects when the command failed: its
// outcome is then unknown.

/** Run JOIN_SCRIPT. */
export function writeJoinMirror(write: Parameters<typeof joinScriptArgs>[0]): Promise<OwnerWriteOutcome> {
  return getRedis().eval(JOIN_SCRIPT, joinScriptArgs(write))
    .then((reply: unknown) => versionedWriteOutcome(reply, write.channelId, 'join'));
}

/** Run LEAVE_SCRIPT. */
export function writeLeaveMirror(write: Parameters<typeof leaveScriptArgs>[0]): Promise<OwnerWriteOutcome> {
  return getRedis().eval(LEAVE_SCRIPT, leaveScriptArgs(write))
    .then((reply: unknown) => versionedWriteOutcome(reply, write.channelId, 'leave'));
}

/** Run STATE_SCRIPT. */
export function writeStateMirror(write: Parameters<typeof stateScriptArgs>[0]): Promise<OwnerWriteOutcome> {
  return getRedis().eval(STATE_SCRIPT, stateScriptArgs(write))
    .then((reply: unknown) => plainWriteOutcome(reply, write.channelId, 'state', [1, 2]));
}

/** Run SCREEN_SCRIPT. */
export function writeScreenMirror(write: Parameters<typeof screenScriptArgs>[0]): Promise<OwnerWriteOutcome> {
  return getRedis().eval(SCREEN_SCRIPT, screenScriptArgs(write))
    .then((reply: unknown) => plainWriteOutcome(reply, write.channelId, 'screen', [1]));
}

/** What a reap or a takeover did: the occupants it removed (each carrying
 *  the reap's version when it has one), or the owner it found instead. */
export type ReapOutcome =
  | { reaped: true; occupants: ReapedVoiceOccupant[] }
  | { reaped: false; owner: string | null };

/**
 * Reap one channel's mirror (users hash, space and screen-share keys, the
 * annotation scene, active-set membership, the participants' reverse keys)
 * when its owner key still holds `expectedOwner` (null: when it holds none),
 * and give the key to `newOwner` with the claim expiry (a takeover) or delete
 * it (a reap), all in one script that also gives the channel its next
 * occupancy version. The users hash is read once before, for the reverse keys
 * the script declares, and again inside the script: what the script read is
 * what the caller announces. A user who joined between the two reads keeps a
 * reverse key naming the channel until their next join or leave.
 * `beforeIssue` runs synchronously right before the script is issued.
 *
 * Leaf module: used by voiceHandler (boot cleanup), voiceCluster (dead-node
 * reaper), and voiceRelay (dead-owner takeover) without import cycles. Each
 * of them announces what it reaped through announceReapedDepartures.
 */
export async function reapChannelMirror(
  channelId: string,
  expectedOwner: string | null,
  newOwner: string | null = null,
  beforeIssue?: () => void,
): Promise<ReapOutcome> {
  const redis = getRedis();
  const before = await redis.hGetAll(`voice:channel:users:${channelId}`);
  beforeIssue?.();
  const reply: unknown = await redis.eval(REAP_SCRIPT, reapScriptArgs(channelId, expectedOwner, newOwner, Object.keys(before ?? {})));
  const refused = refusalOwner(reply);
  if (refused) return { reaped: false, owner: refused.owner };
  if (!Array.isArray(reply) || reply.length !== 3 || reply[0] !== 1 || !Array.isArray(reply[2])) {
    throw new Error(`unexpected reap reply for channel ${channelId}`);
  }
  const version = scriptVersion(reply[1], channelId);
  const pairs = reply[2] as unknown[];
  const occupants: ReapedVoiceOccupant[] = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const userId = pairs[i];
    const json = pairs[i + 1];
    if (typeof userId !== 'string' || typeof json !== 'string') continue;
    const epoch = mirroredEpoch(json);
    occupants.push({ userId, ...(epoch && { epoch }), ...(version !== undefined && { version }) });
  }
  return { reaped: true, occupants };
}

/**
 * Tell a channel's viewers that the occupants a reap removed have left: one
 * voice:user_left per occupant to `channel:{id}` (the VIEW_CHANNEL boundary,
 * never the space's room), with the epoch the occupant's session announced
 * when its mirror entry held a well-formed one, as a live leave carries it,
 * and the occupancy version of the reap when it has one.
 * The one place a reaped occupant's departure is sent from.
 */
export function announceReapedDepartures(
  io: Pick<SocketServer<ClientToServerEvents, ServerToClientEvents>, 'to'>,
  channelId: string,
  occupants: readonly ReapedVoiceOccupant[],
): void {
  for (const { userId, epoch, version } of occupants) {
    io.to(`channel:${channelId}`).emit('voice:user_left', {
      channelId,
      userId,
      ...(epoch && { epoch }),
      ...(version !== undefined && { occupancyVersion: version }),
    });
  }
}

/**
 * Guarded reap of a channel whose owner key was OBSERVED to hold
 * `observedOwner` (a dead node, this node at its boot, or null for no owner):
 * the mirror goes and the owner key is deleted ONLY IF the key still holds
 * that value (absent, for null), compared in the same script. A channel a
 * node claimed or took over between the observation and this call keeps its
 * mirror, and null is returned.
 *
 * Returns the reaped occupants, or null when ownership changed under us.
 */
export async function reapDeadOwnerChannelMirror(
  channelId: string,
  observedOwner: string | null,
): Promise<ReapedVoiceOccupant[] | null> {
  const outcome = await reapChannelMirror(channelId, observedOwner);
  return outcome.reaped ? outcome.occupants : null;
}
