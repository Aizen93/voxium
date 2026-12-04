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

/**
 * Delete one channel's entire Redis voice mirror (users hash, server/node
 * mapping, screen-share flag, active-set membership, and the participants'
 * reverse-lookup keys). Returns the occupants that were mirrored, each with the
 * epoch its entry holds, so callers can emit voice:user_left for each ghost.
 * The same MULTI gives the channel its next occupancy version, which each
 * occupant carries; the version key itself is kept.
 *
 * `preserveNodeKey` keeps `voice:channel:node:{id}` intact — used by the
 * dead-owner takeover, which has already CAS'd that key to itself and must not
 * delete its own fresh claim.
 *
 * Leaf module: used by voiceHandler (boot cleanup), voiceCluster (dead-node
 * reaper), and voiceRelay (dead-owner takeover) without import cycles.
 * Each of them announces what it reaped through announceReapedDepartures.
 */
export async function reapVoiceChannelMirror(
  channelId: string,
  opts?: { preserveNodeKey?: boolean },
): Promise<ReapedVoiceOccupant[]> {
  const redis = getRedis();
  const users = await redis.hGetAll(`voice:channel:users:${channelId}`);
  const occupants = Object.entries(users ?? {}).map(([userId, json]): ReapedVoiceOccupant => {
    const epoch = mirroredEpoch(json);
    return epoch ? { userId, epoch } : { userId };
  });
  const userIds = occupants.map((occupant) => occupant.userId);
  const pipeline = redis.multi()
    .del(`voice:channel:users:${channelId}`)
    .del(`voice:channel:server:${channelId}`)
    .del(`voice:screen:${channelId}`)
    .del(annotationKey(channelId))
    .sRem('voice:active', channelId);
  if (!opts?.preserveNodeKey) {
    pipeline.del(`voice:channel:node:${channelId}`);
  }
  for (const uid of userIds) {
    pipeline.del(`voice:user:${uid}`);
  }
  // Last, so its reply is the MULTI's last
  pipeline.eval(OCCUPANCY_VERSION_SCRIPT, occupancyVersionScriptArgs(channelId));
  const version = versionOfWrite(await occupancyWriteReplies(pipeline.exec(), channelId));
  return version === undefined ? occupants : occupants.map((occupant) => ({ ...occupant, version }));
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
 * Guarded reap for a channel whose owner was OBSERVED to be dead. Atomically
 * deletes `voice:channel:node:{id}` ONLY IF it still records that same dead
 * owner (Lua CAS) — if a peer took the channel over between our liveness check
 * and this call, the fresh owner's mirror is left untouched and `null` is
 * returned. Prevents the reaper from wiping a concurrent takeover.
 *
 * Returns the reaped occupants, or null when ownership changed under us.
 */
export async function reapDeadOwnerChannelMirror(
  channelId: string,
  observedOwner: string | null,
): Promise<ReapedVoiceOccupant[] | null> {
  const redis = getRedis();
  if (observedOwner) {
    const won = await redis.eval(
      `if redis.call('get', KEYS[1]) == ARGV[1] then
         redis.call('del', KEYS[1])
         return 1
       end
       return 0`,
      { keys: [`voice:channel:node:${channelId}`], arguments: [observedOwner] },
    ) as number;
    if (won !== 1) return null; // a live node took over — hands off
  }
  return await reapVoiceChannelMirror(channelId);
}
