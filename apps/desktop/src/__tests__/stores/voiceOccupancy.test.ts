// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import type { VoiceUser } from '@voxium/shared';
import {
  admitOccupancyEvent, mergeOccupancySnapshot, forgetOccupancyVersions, occupancyVersionOrNone,
  MAX_TRACKED_USERS_PER_CHANNEL, _occupancyStateForTests,
} from '../../stores/voiceOccupancy';

function vu(id: string, overrides: Partial<VoiceUser> = {}): VoiceUser {
  return {
    id, username: id, displayName: id, avatarUrl: null,
    selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false,
    ...overrides,
  };
}

const ids = (users: readonly VoiceUser[] | null) => users?.map((u) => u.id) ?? null;

beforeEach(() => {
  forgetOccupancyVersions();
});

describe('voiceOccupancy — events', () => {
  it('an event about a user is admitted when nothing is known about the channel, and recorded', () => {
    expect(admitOccupancyEvent('vc', 'b', 11)).toBe(true);
    expect(_occupancyStateForTests('vc')).toEqual({ latest: { b: 11 } });
  });

  it('an event at or below the snapshot the list reflects is refused', () => {
    mergeOccupancySnapshot('vc', [], [vu('a')], 10);
    expect(admitOccupancyEvent('vc', 'b', 9)).toBe(false);
    expect(admitOccupancyEvent('vc', 'a', 10)).toBe(false);
    expect(admitOccupancyEvent('vc', 'b', 11)).toBe(true);
  });

  it('an event older than the latest about the SAME user is refused; another user is judged on their own', () => {
    expect(admitOccupancyEvent('vc', 'b', 13)).toBe(true);
    expect(admitOccupancyEvent('vc', 'b', 12)).toBe(false);
    expect(admitOccupancyEvent('vc', 'b', 13)).toBe(false);
    // One reap gives every departure the same version
    expect(admitOccupancyEvent('vc', 'c', 13)).toBe(true);
    expect(admitOccupancyEvent('vc', 'd', 12)).toBe(true);
  });

  it('channels are judged apart', () => {
    mergeOccupancySnapshot('vc-1', [], [vu('a')], 100);
    expect(admitOccupancyEvent('vc-2', 'a', 50)).toBe(true);
  });

  it(`remembers at most ${MAX_TRACKED_USERS_PER_CHANNEL} users per channel, dropping the oldest`, () => {
    for (let i = 0; i <= MAX_TRACKED_USERS_PER_CHANNEL; i++) admitOccupancyEvent('vc', `u-${i}`, 1000 + i);
    const latest = _occupancyStateForTests('vc')!.latest;
    expect(Object.keys(latest)).toHaveLength(MAX_TRACKED_USERS_PER_CHANNEL);
    expect(latest).not.toHaveProperty('u-0');
    // The dropped user is judged against the snapshot alone (none here): admitted again
    expect(admitOccupancyEvent('vc', 'u-0', 999)).toBe(true);
  });
});

describe('voiceOccupancy — snapshots', () => {
  it('the first snapshot is the list, and is recorded', () => {
    expect(ids(mergeOccupancySnapshot('vc', [], [vu('a'), vu('b')], 10))).toEqual(['a', 'b']);
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: {} });
  });

  it('a join newer than the snapshot stays: the list is the snapshot PLUS that join', () => {
    admitOccupancyEvent('vc', 'b', 11);
    expect(ids(mergeOccupancySnapshot('vc', [vu('b')], [vu('a')], 10))).toEqual(['a', 'b']);
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: { b: 11 } });
  });

  it('a leave newer than the snapshot stays: the user the snapshot names stays out', () => {
    admitOccupancyEvent('vc', 'b', 11);
    expect(ids(mergeOccupancySnapshot('vc', [vu('a')], [vu('a'), vu('b')], 10))).toEqual(['a']);
  });

  it('a user whose latest event is newer keeps their CURRENT row (flags changed since), in the snapshot\'s order', () => {
    admitOccupancyEvent('vc', 'b', 11);
    const current = [vu('b', { selfMute: true })];
    const merged = mergeOccupancySnapshot('vc', current, [vu('a'), vu('b'), vu('c')], 10);
    expect(ids(merged)).toEqual(['a', 'b', 'c']);
    expect(merged![1]).toBe(current[0]);
  });

  it('a snapshot newer than the events decides everyone, and forgets the events it covers', () => {
    admitOccupancyEvent('vc', 'b', 5);
    admitOccupancyEvent('vc', 'c', 6);
    expect(ids(mergeOccupancySnapshot('vc', [vu('b')], [vu('a'), vu('c')], 10))).toEqual(['a', 'c']);
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: {} });
  });

  it('a snapshot OLDER than the last one applied changes nothing (null) and records nothing', () => {
    mergeOccupancySnapshot('vc', [], [vu('a')], 20);
    expect(mergeOccupancySnapshot('vc', [vu('a')], [vu('a'), vu('b')], 10)).toBeNull();
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 20, latest: {} });
  });

  it('a snapshot at the SAME version is applied (identical in a world where every writer versions; fresh where one does not)', () => {
    mergeOccupancySnapshot('vc', [], [vu('a')], 20);
    expect(ids(mergeOccupancySnapshot('vc', [vu('a')], [vu('a'), vu('b')], 20))).toEqual(['a', 'b']);
  });

  it('the last occupant leaving during the replay: the channel has no list, and the snapshot naming them does not bring them back', () => {
    admitOccupancyEvent('vc', 'a', 11);
    expect(ids(mergeOccupancySnapshot('vc', [], [vu('a')], 10))).toEqual([]);
  });
});

describe('voiceOccupancy — the wire value and forgetting', () => {
  it.each([
    [1_790_000_000_000_001, 1_790_000_000_000_001],
    ['1790000000000001', undefined],
    [0, undefined],
    [-1, undefined],
    [1.5, undefined],
    [2 ** 53, undefined],
    [Number.NaN, undefined],
    [null, undefined],
    [undefined, undefined],
  ])('reads %s as %s', (value, expected) => {
    expect(occupancyVersionOrNone(value)).toBe(expected);
  });

  it('forgets one channel, or every channel', () => {
    mergeOccupancySnapshot('vc-1', [], [vu('a')], 10);
    mergeOccupancySnapshot('vc-2', [], [vu('a')], 10);
    forgetOccupancyVersions(['vc-1']);
    expect(_occupancyStateForTests('vc-1')).toBeUndefined();
    expect(_occupancyStateForTests('vc-2')).toBeDefined();
    forgetOccupancyVersions();
    expect(_occupancyStateForTests('vc-2')).toBeUndefined();
  });
});
