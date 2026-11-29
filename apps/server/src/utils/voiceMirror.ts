import type { Server as SocketServer } from 'socket.io';
import { MultiErrorReply } from 'redis';
import { E2E_CALL_EPOCH_RE, isVoiceOccupancyVersion, type ClientToServerEvents, type ServerToClientEvents } from '@voxium/shared';
import { getRedis } from './redis';
import { annotationKey } from './annotationState';
import { errorLabel } from './loggableError';

// ─── Occupancy version ──────────────────────────────────────────────────────
// Every join, every leave and every reap of a channel's mirror runs
// OCCUPANCY_VERSION_SCRIPT inside the MULTI that writes it (a space's deletion
// clears its channels' mirrors with no version, and sends no event), and every
// snapshot reads the version inside the MULTI that reads the occupants: a list
// read from Redis at version S holds the changes up to S, and the list a
// joiner gets (labelled with the join's version minus one) holds at least
// those. Two things a list read at S can hold beyond them: a write whose
// script alone failed, which stands without moving the version
// (occupancyWriteReplies; its own event goes out without a version and
// applies as one always did), and a joiner whose state update (an HSET with
// no version) was written before their join's own MULTI, whose arrival then
// goes out at a higher version and only refreshes the row. The events and the
// lists carry it
// (`occupancyVersion`), and a client judges each against the version its list
// reflects, so a snapshot read before a join or a leave never undoes it.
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

/**
 * Give the channel its next occupancy version and return it, as an integer
 * reply (a Lua number: `tostring` would print a clock-sized value in
 * exponent form, so the stored text is written with `%.0f`).
 */
export const OCCUPANCY_VERSION_SCRIPT = `local now = redis.call('TIME')
local version = tonumber(now[1]) * 1000000 + tonumber(now[2])
local last = tonumber(redis.call('GET', KEYS[1]))
if last and version <= last then version = last + 1 end
redis.call('SET', KEYS[1], string.format('%.0f', version), 'EX', ARGV[1])
return version`;

/** The arguments of OCCUPANCY_VERSION_SCRIPT for one channel. */
export function occupancyVersionScriptArgs(channelId: string): { keys: string[]; arguments: string[] } {
  return { keys: [occupancyVersionKey(channelId)], arguments: [String(OCCUPANCY_VERSION_TTL_S)] };
}

/** A version read back from Redis, or nothing when the reply is not one. */
export function occupancyVersionOf(reply: unknown): number | undefined {
  return isVoiceOccupancyVersion(reply) ? reply : undefined;
}

/** The version a write's MULTI was given: its LAST reply (the script runs last). */
function versionOfWrite(replies: unknown): number | undefined {
  return Array.isArray(replies) && replies.length > 0 ? occupancyVersionOf(replies[replies.length - 1]) : undefined;
}

/**
 * The replies of an occupancy write's MULTI, whose last command is the version
 * script. The client rejects `exec()` with a MultiErrorReply when ANY reply is
 * an error, after Redis has applied every other command of the transaction:
 * when the ONLY error is the last reply, the write stands, so its replies are
 * returned as they are, the error still last (read as no version: dropping
 * it would make the reply before it, a count of 1, read as one), with one
 * warning by the error's name and code. Any other failure rejects as before.
 * The one reading of that error, for the join, the leave and the reap. Where
 * it happens: on a Redis over its memory limit a leave's or a reap's deletes
 * go through and the script's write is refused, so the departure is still
 * announced, without a version; a join's own writes are refused there when
 * they are queued, and its MULTI is rejected whole.
 */
export async function occupancyWriteReplies(write: Promise<unknown>, channelId: string): Promise<unknown> {
  try {
    return await write;
  } catch (err) {
    const replies = repliesWhenOnlyTheScriptFailed(err);
    if (!replies) throw err;
    console.warn(`[Voice] Occupancy version script failed for channel ${channelId}; the write stands, without a version:`, errorLabel(replies[replies.length - 1]));
    return replies;
  }
}

/** The MULTI's replies when its last reply is its only error, else null. */
function repliesWhenOnlyTheScriptFailed(err: unknown): unknown[] | null {
  if (!(err instanceof MultiErrorReply)) return null;
  const last = err.replies.length - 1;
  return last >= 0 && err.errorIndexes.length === 1 && err.errorIndexes[0] === last ? err.replies : null;
}

/** How long an event waits for the version of its write, from the moment the
 *  write was issued. A command issued while Redis is away waits for the
 *  reconnect; the event then goes out without a version, as before. */
export const OCCUPANCY_VERSION_WAIT_MS = 2_000;

/**
 * The version a mirror write was given: the LAST reply of its MULTI (the
 * script runs last). Nothing when the write failed (`onError` is told), when
 * its reply is not a version, or when it has not answered within
 * OCCUPANCY_VERSION_WAIT_MS of this call. Never rejects.
 */
export function occupancyVersionWithin(
  write: Promise<unknown>,
  onError: (err: unknown) => void,
): Promise<number | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), OCCUPANCY_VERSION_WAIT_MS);
    timer.unref?.();
    write.then(
      (replies) => {
        clearTimeout(timer);
        resolve(versionOfWrite(replies));
      },
      (err: unknown) => {
        clearTimeout(timer);
        onError(err);
        resolve(undefined);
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
 *
 * Leaf module: used by voiceHandler (boot cleanup), voiceCluster (dead-node
 * reaper), and voiceRelay (dead-owner takeover) without import cycles. Each
 * of them announces what it reaped through announceReapedDepartures.
 */
export async function reapChannelMirror(
  channelId: string,
  expectedOwner: string | null,
  newOwner: string | null = null,
): Promise<ReapOutcome> {
  const redis = getRedis();
  const before = await redis.hGetAll(`voice:channel:users:${channelId}`);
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
