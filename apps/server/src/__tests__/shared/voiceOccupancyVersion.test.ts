import { describe, it, expect } from 'vitest';
import { isVoiceOccupancyVersion } from '@voxium/shared';

// The one check of a voice occupancy version (#195), on both ends: the server
// sends a version only when Redis answered one, a client reads anything else
// as none
describe('shared — isVoiceOccupancyVersion', () => {
  it('accepts a whole number above zero that a JavaScript number holds exactly', () => {
    expect(isVoiceOccupancyVersion(1)).toBe(true);
    // Redis TIME in microseconds, now and at the edge of the safe integers
    expect(isVoiceOccupancyVersion(1_790_000_000_123_456)).toBe(true);
    expect(isVoiceOccupancyVersion(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it.each([
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['beyond the safe integers', 2 ** 53],
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
    ['a numeric string', '1790000000123456'],
    ['a bigint', BigInt(1)],
    ['null', null],
    ['undefined', undefined],
    ['an object', { occupancyVersion: 1 }],
  ])('refuses %s', (_what, value) => {
    expect(isVoiceOccupancyVersion(value)).toBe(false);
  });
});
