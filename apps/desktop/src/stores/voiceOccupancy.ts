import { isVoiceOccupancyVersion, type VoiceUser } from '@voxium/shared';

/**
 * What each voice channel's occupancy list reflects, in occupancy VERSIONS
 * (`VoiceOccupancyVersioned` in @voxium/shared: a number the server gives
 * each join, leave and reap of a channel, and the snapshot it reads with the
 * occupants). The voice store asks this module before it writes a list, so a
 * snapshot read before a join or a leave never undoes it, whatever order the
 * two arrive in (a connect snapshot is read from Redis by the node that sends
 * it; the joiner's list comes from the channel's owner node, an event from
 * the node that wrote the change).
 *
 * Per channel it keeps the version of the last snapshot applied and, per
 * user, the version of the latest event applied since. A user's presence in
 * the list is decided by the newest fact about them: an event at or below
 * what the list already reflects for that user changes nothing; a snapshot
 * older than the last one applied changes nothing; a newer snapshot replaces
 * the list except for the users whose latest event is newer than it, who stay
 * as the list shows them. Nothing here renders: the store's list is the only
 * thing on screen, and a versioned list or event writes it only when this
 * module says so.
 *
 * Kept apart from the list's lifetime: a channel whose last occupant left has
 * no list, and still remembers that departure (a late snapshot naming the
 * occupant must not bring them back). Forgotten where the lists are cleared:
 * the reconnect, a deleted space's channels, the logout.
 *
 * An event or a list without a version (a server older than the field, a
 * write whose version did not come back, the store's own rewrites of a list)
 * is applied as before and leaves this bookkeeping as it is.
 */

interface ChannelOccupancy {
  /** The version of the last snapshot applied, if any. */
  snapshot?: number;
  /** userId → the version of the latest event applied since that snapshot. */
  latest: Map<string, number>;
}

/**
 * At most this many users per channel are remembered by their latest event;
 * past it the oldest is dropped, and that user is then judged against the
 * snapshot alone, as a user with no event since the snapshot is. More users
 * than a channel holds at once (the most the administrator's write routes
 * accept for the per-channel cap is 100), counted since the channel's last
 * snapshot.
 */
export const MAX_TRACKED_USERS_PER_CHANNEL = 500;

const channels = new Map<string, ChannelOccupancy>();

/** A version off the wire, or nothing when it is not a well-formed one. */
export function occupancyVersionOrNone(value: unknown): number | undefined {
  return isVoiceOccupancyVersion(value) ? value : undefined;
}

/**
 * Whether an event about `userId` at `version` changes the channel's list:
 * true when it is newer than everything the list reflects for that user, and
 * then it is recorded. False when the list already reflects it (a snapshot
 * read at or after it, or a later event about the same user).
 */
export function admitOccupancyEvent(channelId: string, userId: string, version: number): boolean {
  let state = channels.get(channelId);
  const known = state?.latest.get(userId) ?? state?.snapshot;
  if (known !== undefined && version <= known) return false;
  if (!state) {
    state = { latest: new Map() };
    channels.set(channelId, state);
  }
  state.latest.set(userId, version);
  if (state.latest.size > MAX_TRACKED_USERS_PER_CHANNEL) dropOldest(state.latest);
  return true;
}

function dropOldest(latest: Map<string, number>): void {
  let oldest: string | undefined;
  let oldestVersion = Infinity;
  for (const [userId, version] of latest) {
    if (version < oldestVersion) {
      oldest = userId;
      oldestVersion = version;
    }
  }
  if (oldest !== undefined) latest.delete(oldest);
}

/**
 * The list to show once a snapshot read at `version` arrives, or null when
 * the current list already reflects more (a snapshot older than the last one
 * applied: nothing changes). The snapshot decides every user except those
 * whose latest event is newer than it: they stay as `current` shows them
 * (present with their current row, or absent). Records the snapshot.
 */
export function mergeOccupancySnapshot(
  channelId: string,
  current: readonly VoiceUser[],
  snapshot: readonly VoiceUser[],
  version: number,
): VoiceUser[] | null {
  const state = channels.get(channelId);
  if (state?.snapshot !== undefined && version < state.snapshot) return null;

  const newer = new Map<string, number>();
  for (const [userId, eventVersion] of state?.latest ?? []) {
    if (eventVersion > version) newer.set(userId, eventVersion);
  }
  const currentById = new Map(current.map((user) => [user.id, user]));
  const merged: VoiceUser[] = [];
  const named = new Set<string>();
  for (const user of snapshot) {
    named.add(user.id);
    if (!newer.has(user.id)) {
      merged.push(user);
    } else {
      const kept = currentById.get(user.id);
      if (kept) merged.push(kept);
    }
  }
  for (const user of current) {
    if (newer.has(user.id) && !named.has(user.id)) merged.push(user);
  }
  channels.set(channelId, { snapshot: version, latest: newer });
  return merged;
}

/** Forget what the lists of these channels reflect, or of every channel. */
export function forgetOccupancyVersions(channelIds?: Iterable<string>): void {
  if (channelIds === undefined) {
    channels.clear();
    return;
  }
  for (const channelId of channelIds) channels.delete(channelId);
}

/** Test-only: what a channel's list reflects (a copy). */
export function _occupancyStateForTests(channelId: string): { snapshot?: number; latest: Record<string, number> } | undefined {
  const state = channels.get(channelId);
  if (!state) return undefined;
  return { ...(state.snapshot !== undefined && { snapshot: state.snapshot }), latest: Object.fromEntries(state.latest) };
}
