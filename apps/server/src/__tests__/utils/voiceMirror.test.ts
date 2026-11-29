import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted mocks ──────────────────────────────────────────────────────────

const { mockRedis, mockFresh } = vi.hoisted(() => ({
  mockRedis: {
    hGetAll: vi.fn(),
    eval: vi.fn(),
    get: vi.fn(),
    multi: vi.fn(),
  },
  mockFresh: vi.fn(),
}));

vi.mock('../../utils/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockRedis),
  heartbeatProvablyFresh: mockFresh,
  NODE_ID: () => 'node-A',
}));

import {
  OCCUPANCY_VERSION_TTL_S, OCCUPANCY_VERSION_WAIT_MS,
  occupancyVersionKey, occupancyVersionOf, occupancyVersionWithin,
  reapChannelMirror, reapDeadOwnerChannelMirror, announceReapedDepartures,
  NEXT_VERSION_LUA, REAP_SCRIPT, reapScriptArgs, OWNER_CLAIM_TTL_S, ownerKey,
  JOIN_SCRIPT, LEAVE_SCRIPT, STATE_SCRIPT, SCREEN_SCRIPT,
  joinScriptArgs, leaveScriptArgs, stateScriptArgs, screenScriptArgs,
  writeJoinMirror, writeLeaveMirror, writeStateMirror, writeScreenMirror,
  type OwnerWriteOutcome,
} from '../../utils/voiceMirror';

const VERSION = 1_790_000_000_123_456;

function createMockIO() {
  const emitFn = vi.fn();
  return { to: vi.fn().mockReturnValue({ emit: emitFn }), _emit: emitFn };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFresh.mockReturnValue(true);
});

// ─── The version ────────────────────────────────────────────────────────────

describe('voiceMirror — the occupancy version', () => {
  it('lives on the channel\'s own key, with a week of expiry', () => {
    expect(occupancyVersionKey('ch-1')).toBe('voice:channel:version:ch-1');
    expect(OCCUPANCY_VERSION_TTL_S).toBe(604_800);
  });

  it('a clock-sized value is held exactly by a JavaScript number', () => {
    // Redis TIME in microseconds stays below 2^53 until the year 2255
    expect(Number.isSafeInteger(Date.UTC(2255, 0, 1) * 1000)).toBe(true);
    expect(occupancyVersionOf(VERSION)).toBe(VERSION);
  });

  it.each([
    ['a numeric string', String(VERSION)],
    ['zero', 0],
    ['a negative number', -5],
    ['a fraction', 1.5],
    ['beyond the safe integers', 2 ** 53],
    ['null', null],
    ['an error reply', new Error('ERR')],
  ])('reads %s back as no version', (_what, reply) => {
    expect(occupancyVersionOf(reply)).toBeUndefined();
  });
});

// ─── Waiting for a write ────────────────────────────────────────────────────

const LEAVE_GATE = { channelId: 'ch-1', readOwnerOnFailure: true };
const JOIN_GATE = { channelId: 'ch-1', readOwnerOnFailure: false };

describe('voiceMirror — occupancyVersionWithin', () => {
  afterEach(() => vi.useRealTimers());

  it('a written write answers its version, or none when it has none', async () => {
    await expect(occupancyVersionWithin(Promise.resolve({ written: true, version: VERSION }), LEAVE_GATE)).resolves.toEqual({ kind: 'written', version: VERSION });
    await expect(occupancyVersionWithin(Promise.resolve({ written: true }), LEAVE_GATE)).resolves.toEqual({ kind: 'written' });
  });

  it('a refused write answers the owner the script found', async () => {
    await expect(occupancyVersionWithin(Promise.resolve({ written: false, owner: 'node-B' }), LEAVE_GATE)).resolves.toEqual({ kind: 'refused', owner: 'node-B' });
    await expect(occupancyVersionWithin(Promise.resolve({ written: false, owner: null }), LEAVE_GATE)).resolves.toEqual({ kind: 'refused', owner: null });
  });

  it('a failed write answers failed; it never rejects', async () => {
    await expect(occupancyVersionWithin(Promise.reject(new Error('connection lost')), LEAVE_GATE)).resolves.toEqual({ kind: 'failed' });
    expect(mockRedis.get).not.toHaveBeenCalled(); // a fresh heartbeat needs no read
  });

  it('answers unanswered once the bound has passed since the call while the heartbeat is fresh, and a late answer changes nothing', async () => {
    vi.useFakeTimers();
    let answer!: (outcome: OwnerWriteOutcome) => void;
    const write = new Promise<OwnerWriteOutcome>((resolve) => { answer = resolve; });
    let settled: unknown = 'pending';
    void occupancyVersionWithin(write, LEAVE_GATE).then((v) => { settled = v; });

    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS - 1);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ kind: 'unanswered' });

    answer({ written: true, version: VERSION });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual({ kind: 'unanswered' });
  });
});

describe('voiceMirror — occupancyVersionWithin while no peer can be sure this node is alive', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockFresh.mockReturnValue(false);
  });
  afterEach(() => vi.useRealTimers());

  /** A write the test answers, and what the event learnt so far. */
  function heldWrite(gate = LEAVE_GATE) {
    let answer!: (outcome: OwnerWriteOutcome) => void;
    let fail!: (err: Error) => void;
    const write = new Promise<OwnerWriteOutcome>((resolve, reject) => { answer = resolve; fail = reject; });
    const learnt: { value: unknown } = { value: 'pending' };
    void occupancyVersionWithin(write, gate).then((v) => { learnt.value = v; });
    return { answer, fail, learnt };
  }

  it('the event waits past the bound for its write, with no timer of its own, and goes out with its version once written', async () => {
    const held = heldWrite();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS * 60);
    expect(held.learnt.value).toBe('pending');
    held.answer({ written: true, version: VERSION });
    await vi.advanceTimersByTimeAsync(0);
    expect(held.learnt.value).toEqual({ kind: 'written', version: VERSION });
  });

  it('a write the fence refused while it was held sends no event', async () => {
    const held = heldWrite();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    held.answer({ written: false, owner: 'node-B' });
    await vi.advanceTimersByTimeAsync(0);
    expect(held.learnt.value).toEqual({ kind: 'refused', owner: 'node-B' });
  });

  it.each([
    ['this node', 'node-A', { kind: 'failed' }],
    ['another node', 'node-B', { kind: 'notOwned', owner: 'node-B' }],
    ['no node', null, { kind: 'notOwned', owner: null }],
  ])('a failed write is followed by ONE read of the owner key: naming %s, it answers %o', async (_what, owner, expected) => {
    mockRedis.get.mockResolvedValueOnce(owner);
    const held = heldWrite();
    held.fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledWith('voice:channel:node:ch-1');
    expect(held.learnt.value).toEqual(expected);
  });

  it('a failed write whose owner key cannot be read either answers unconfirmed, with one warning by the error\'s message', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockRedis.get.mockRejectedValueOnce(new Error('connection lost'));
    const held = heldWrite();
    held.fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    expect(held.learnt.value).toEqual({ kind: 'unconfirmed' });
    expect(warn).toHaveBeenCalledWith('[Voice] Owner of channel ch-1 unreadable after a failed write:', 'connection lost');
    warn.mockRestore();
  });

  it('a join\'s failure reads nothing: it ends its session whatever the key says', async () => {
    const held = heldWrite(JOIN_GATE);
    held.fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    expect(held.learnt.value).toEqual({ kind: 'failed' });
    expect(mockRedis.get).not.toHaveBeenCalled();
  });
});

// ─── The owner's own writes ─────────────────────────────────────────────────
// Lua, run by Redis: these pin each script's text, its KEYS and ARGV, and the
// reading of its replies. What the scripts do on a real Redis (each late write
// of a node that lost the channel refused, the new owner's state untouched)
// is exercised by scripts/test-multi-node.ts.

/** The highest KEYS[n] or ARGV[n] index a script names. */
function highestIndex(script: string, name: 'KEYS' | 'ARGV'): number {
  return Math.max(0, ...[...script.matchAll(new RegExp(`${name}\\[(\\d+)\\]`, 'g'))].map((m) => Number(m[1])));
}

/** Where `needle` first appears in `script`; fails when it does not. */
function at(script: string, needle: string): number {
  const i = script.indexOf(needle);
  expect(i, needle).toBeGreaterThanOrEqual(0);
  return i;
}

/** A script without the version function it inlines first. */
function body(script: string): string {
  return script.startsWith(NEXT_VERSION_LUA) ? script.slice(NEXT_VERSION_LUA.length) : script;
}

describe('voiceMirror — the owner scripts', () => {
  const OWNER_CHECK = "local owner = redis.call('GET', KEYS[1])";

  it('each checks the owner key first and refuses with {0, owner} before any write', () => {
    for (const script of [JOIN_SCRIPT, LEAVE_SCRIPT, STATE_SCRIPT, SCREEN_SCRIPT].map(body)) {
      const check = at(script, OWNER_CHECK);
      const refusal = at(script, "then return {0, owner or ''} end");
      for (const write of ["'HSET'", "'HDEL'", "'SET'", "'DEL'", "'SADD'", "'SREM'"]) {
        const i = script.indexOf(`redis.call(${write}`);
        if (i >= 0) expect(i).toBeGreaterThan(refusal);
      }
      expect(refusal).toBeGreaterThan(check);
    }
    expect(LEAVE_SCRIPT).toContain('if owner ~= ARGV[1] then return');
    expect(STATE_SCRIPT).toContain('if owner ~= ARGV[1] then return');
    expect(SCREEN_SCRIPT).toContain('if owner ~= ARGV[1] then return');
  });

  it('a join takes an absent owner key only when it may claim it, writes the row FIRST (a full Redis refuses it whole), then makes the key its own with no expiry, and gives a version', () => {
    expect(JOIN_SCRIPT).toContain("if owner ~= ARGV[1] and not (owner == false and ARGV[2] == '1') then return {0, owner or ''} end");
    const row = at(JOIN_SCRIPT, "redis.call('HSET', KEYS[2], ARGV[3], ARGV[4])");
    for (const write of ["redis.call('SET', KEYS[1], ARGV[1])", "redis.call('SET', KEYS[3], ARGV[5])", "redis.call('SET', KEYS[4], ARGV[6])", "redis.call('SADD', KEYS[5], ARGV[6])"]) {
      expect(at(JOIN_SCRIPT, write)).toBeGreaterThan(row);
    }
    expect(body(JOIN_SCRIPT)).not.toContain("'EX'"); // the owner key has no expiry once joined
    expect(JOIN_SCRIPT.startsWith(NEXT_VERSION_LUA)).toBe(true);
    expect(JOIN_SCRIPT.trim().endsWith('return {1, nextVersion(KEYS[6], ARGV[7])}')).toBe(true);
  });

  it('a leave deletes first (a full Redis lets it through), removes the reverse key only while it names the channel, an empty channel\'s state and owner key, never the version key, and gives the version through pcall', () => {
    const first = at(LEAVE_SCRIPT, "redis.call('HDEL', KEYS[2], ARGV[2])");
    expect(LEAVE_SCRIPT.indexOf("redis.call('SET'", NEXT_VERSION_LUA.length)).toBe(-1);
    expect(at(LEAVE_SCRIPT, "if redis.call('GET', KEYS[3]) == ARGV[4] then redis.call('DEL', KEYS[3]) end")).toBeGreaterThan(first);
    expect(LEAVE_SCRIPT).toContain("if ARGV[3] == '1' then\n  redis.call('DEL', KEYS[2], KEYS[4], KEYS[1], KEYS[5], KEYS[6])\n  redis.call('SREM', KEYS[7], ARGV[4])\nend");
    expect(LEAVE_SCRIPT).not.toMatch(/'DEL'[^\n]*KEYS\[8\]/);
    expect(LEAVE_SCRIPT.startsWith(NEXT_VERSION_LUA)).toBe(true);
    expect(LEAVE_SCRIPT.trim().endsWith('local ok, version = pcall(nextVersion, KEYS[8], ARGV[5])\nreturn {1, ok and version or 0}')).toBe(true);
  });

  it('a state update writes only a row that exists ({2} otherwise), and gives no version', () => {
    const exists = at(STATE_SCRIPT, "if redis.call('HEXISTS', KEYS[2], ARGV[2]) == 0 then return {2} end");
    expect(at(STATE_SCRIPT, "redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])")).toBeGreaterThan(exists);
    expect(STATE_SCRIPT).not.toContain('nextVersion');
  });

  it('a screen claim sets the sharer and seeds a fresh scene with its expiry; an end deletes both; a same-user re-claim keeps the scene', () => {
    expect(SCREEN_SCRIPT).toContain("if ARGV[2] ~= '' then\n  redis.call('SET', KEYS[2], ARGV[2])\n  if ARGV[3] ~= '1' then redis.call('SET', KEYS[3], ARGV[4], 'EX', ARGV[5]) end\nelse\n  redis.call('DEL', KEYS[2])\n  if ARGV[3] ~= '1' then redis.call('DEL', KEYS[3]) end\nend");
    expect(SCREEN_SCRIPT).not.toContain('nextVersion');
  });

  it('each wrapper declares every key its script touches, in the script\'s order, and passes every argument it reads', () => {
    const join = joinScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: true });
    expect(join).toEqual({
      keys: ['voice:channel:node:ch-1', 'voice:channel:users:ch-1', 'voice:channel:server:ch-1', 'voice:user:u-1', 'voice:active', 'voice:channel:version:ch-1'],
      arguments: ['node-A', '1', 'u-1', '{}', 's-1', 'ch-1', '604800'],
    });
    expect(joinScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: false }).arguments[1]).toBe('0');
    const leave = leaveScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', channelEmpty: true });
    expect(leave).toEqual({
      keys: [
        'voice:channel:node:ch-1', 'voice:channel:users:ch-1', 'voice:user:u-1', 'voice:channel:server:ch-1',
        'voice:screen:ch-1', 'voice:annotations:ch-1', 'voice:active', 'voice:channel:version:ch-1',
      ],
      arguments: ['node-A', 'u-1', '1', 'ch-1', '604800'],
    });
    const state = stateScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', row: '{"selfMute":true}' });
    expect(state).toEqual({ keys: ['voice:channel:node:ch-1', 'voice:channel:users:ch-1'], arguments: ['node-A', 'u-1', '{"selfMute":true}'] });
    const claim = screenScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', sharerUserId: 'u-1', keepScene: false });
    expect(claim).toEqual({
      keys: ['voice:channel:node:ch-1', 'voice:screen:ch-1', 'voice:annotations:ch-1'],
      // The seed is the literal every stored scene is, `rev` first
      arguments: ['node-A', 'u-1', '0', '{"rev":0,"sharerUserId":"u-1","scene":{"objects":[]}}', '14400'],
    });
    expect(screenScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', sharerUserId: null, keepScene: false }).arguments.slice(0, 4)).toEqual(['node-A', '', '0', '']);
    expect(screenScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', sharerUserId: 'u-1', keepScene: true }).arguments[2]).toBe('1');

    for (const [script, args] of [[JOIN_SCRIPT, join], [LEAVE_SCRIPT, leave], [STATE_SCRIPT, state], [SCREEN_SCRIPT, claim]] as const) {
      expect(highestIndex(script, 'KEYS')).toBe(args.keys.length);
      expect(highestIndex(script, 'ARGV')).toBe(args.arguments.length);
    }
  });
});

describe('voiceMirror — the owner write wrappers', () => {
  it('issue their script before they return, and read a written reply', async () => {
    mockRedis.eval.mockResolvedValueOnce([1, VERSION]);
    const join = writeJoinMirror({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: false });
    expect(mockRedis.eval).toHaveBeenCalledWith(JOIN_SCRIPT, joinScriptArgs({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: false }));
    await expect(join).resolves.toEqual({ written: true, version: VERSION });

    mockRedis.eval.mockResolvedValueOnce([1, VERSION]);
    await expect(writeLeaveMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', channelEmpty: false })).resolves.toEqual({ written: true, version: VERSION });
    mockRedis.eval.mockResolvedValueOnce([1]).mockResolvedValueOnce([2]);
    await expect(writeStateMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', row: '{}' })).resolves.toEqual({ written: true });
    await expect(writeStateMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', row: '{}' })).resolves.toEqual({ written: true });
    mockRedis.eval.mockResolvedValueOnce([1]);
    await expect(writeScreenMirror({ nodeId: 'node-A', channelId: 'ch-1', sharerUserId: 'u-1', keepScene: false })).resolves.toEqual({ written: true });
    expect(mockRedis.eval.mock.calls.map((call: unknown[]) => call[0])).toEqual([JOIN_SCRIPT, LEAVE_SCRIPT, STATE_SCRIPT, STATE_SCRIPT, SCREEN_SCRIPT]);
  });

  it('read a refusal as the owner the script found, none for an absent key', async () => {
    mockRedis.eval.mockResolvedValue([0, 'node-B']);
    for (const write of [
      writeJoinMirror({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: true }),
      writeLeaveMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', channelEmpty: true }),
      writeStateMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', row: '{}' }),
      writeScreenMirror({ nodeId: 'node-A', channelId: 'ch-1', sharerUserId: null, keepScene: false }),
    ]) {
      await expect(write).resolves.toEqual({ written: false, owner: 'node-B' });
    }
    mockRedis.eval.mockResolvedValue([0, '']);
    await expect(writeStateMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', row: '{}' })).resolves.toEqual({ written: false, owner: null });
    mockRedis.eval.mockReset();
  });

  it('a version of 0 (its write refused) is no version, with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockRedis.eval.mockResolvedValueOnce([1, 0]);
    await expect(writeLeaveMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', channelEmpty: true })).resolves.toEqual({ written: true });
    expect(warn.mock.calls).toEqual([['[Voice] Occupancy version not written for channel ch-1; the write stands, without a version']]);
    warn.mockRestore();
  });

  it('reject a failing command, and a reply of another shape', async () => {
    mockRedis.eval.mockRejectedValueOnce(new Error('OOM command not allowed'));
    await expect(writeJoinMirror({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: true })).rejects.toThrow('OOM command not allowed');
    mockRedis.eval.mockResolvedValueOnce('OK').mockResolvedValueOnce([2]).mockResolvedValueOnce([1, VERSION, []]);
    await expect(writeLeaveMirror({ nodeId: 'node-A', channelId: 'ch-1', userId: 'u-1', channelEmpty: true })).rejects.toThrow('unexpected leave reply for channel ch-1');
    await expect(writeScreenMirror({ nodeId: 'node-A', channelId: 'ch-1', sharerUserId: null, keepScene: false })).rejects.toThrow('unexpected screen reply for channel ch-1');
    await expect(writeJoinMirror({ nodeId: 'node-A', channelId: 'ch-1', serverId: 's-1', userId: 'u-1', row: '{}', mayClaim: true })).rejects.toThrow('unexpected join reply for channel ch-1');
  });
});

// ─── Reaps and takeovers ────────────────────────────────────────────────────
// One script reaps a channel, or takes it over, in the same step as the check
// of its owner key. The mocked Redis cannot run Lua: the script's text is
// pinned here, what it does on a real Redis is exercised by
// scripts/test-multi-node.ts.

describe('voiceMirror — the version rule every owner script inlines', () => {
  it('takes Redis\'s own clock in microseconds, forced above the last value stored for the channel', () => {
    expect(NEXT_VERSION_LUA).toContain("redis.call('TIME')");
    expect(NEXT_VERSION_LUA).toContain('tonumber(now[1]) * 1000000 + tonumber(now[2])');
    expect(NEXT_VERSION_LUA).toContain("tonumber(redis.call('GET', key))");
    expect(NEXT_VERSION_LUA).toContain('if last and version <= last then version = last + 1 end');
  });

  it('stores whole decimal text with its expiry and returns a number (never through tostring)', () => {
    expect(NEXT_VERSION_LUA).toContain("redis.call('SET', key, string.format('%.0f', version), 'EX', ttl)");
    expect(NEXT_VERSION_LUA).toContain('return version');
    expect(NEXT_VERSION_LUA).not.toContain('tostring');
  });
});

describe('voiceMirror — the reap script', () => {
  it('checks the owner key before any write, an absent key reading as the empty string', () => {
    const check = "local owner = redis.call('GET', KEYS[1])\nif (owner or '') ~= ARGV[1] then return {0, owner or ''} end";
    expect(REAP_SCRIPT).toContain(check);
    const at = REAP_SCRIPT.indexOf(check);
    for (const write of ["redis.call('DEL'", "redis.call('SREM'", "redis.call('SET', KEYS[1]", 'pcall(nextVersion']) {
      expect(REAP_SCRIPT.indexOf(write)).toBeGreaterThan(at);
    }
  });

  it('reads the users hash inside the script and answers it with the version', () => {
    expect(REAP_SCRIPT).toContain("local users = redis.call('HGETALL', KEYS[2])");
    expect(REAP_SCRIPT.trim().endsWith('return {1, ok and version or 0, users}')).toBe(true);
  });

  it('deletes the channel\'s state, and a reverse key only while it still names the channel', () => {
    expect(REAP_SCRIPT).toContain("redis.call('DEL', KEYS[2], KEYS[3], KEYS[4], KEYS[5])");
    expect(REAP_SCRIPT).toContain("redis.call('SREM', KEYS[6], ARGV[4])");
    expect(REAP_SCRIPT).toContain("for i = 8, #KEYS do\n  if redis.call('GET', KEYS[i]) == ARGV[4] then redis.call('DEL', KEYS[i]) end\nend");
  });

  it('hands the owner key to the new owner with the claim expiry, or deletes it, and never the version key', () => {
    expect(REAP_SCRIPT).toContain("if ARGV[2] ~= '' then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) else redis.call('DEL', KEYS[1]) end");
    expect(REAP_SCRIPT).not.toMatch(/'DEL'[^\n]*KEYS\[7\]/);
  });

  it('gives the version through pcall, with the rule inlined (0 when its write is refused)', () => {
    expect(REAP_SCRIPT.startsWith(NEXT_VERSION_LUA)).toBe(true);
    expect(REAP_SCRIPT).toContain('local ok, version = pcall(nextVersion, KEYS[7], ARGV[5])');
  });

  it('the wrapper declares every key the script touches, in the script\'s order', () => {
    const args = reapScriptArgs('ch-1', 'node-x', 'node-y', ['u-1', 'u-2']);
    expect(args).toEqual({
      keys: [
        'voice:channel:node:ch-1', 'voice:channel:users:ch-1', 'voice:channel:server:ch-1', 'voice:screen:ch-1',
        'voice:annotations:ch-1', 'voice:active', 'voice:channel:version:ch-1', 'voice:user:u-1', 'voice:user:u-2',
      ],
      arguments: ['node-x', 'node-y', '90', 'ch-1', '604800'],
    });
    expect(highestIndex(REAP_SCRIPT, 'ARGV')).toBe(args.arguments.length);
    // KEYS[1..7] are named; the reverse keys from 8 on are read through #KEYS
    expect(highestIndex(REAP_SCRIPT, 'KEYS')).toBe(7);
    expect(reapScriptArgs('ch-1', null, null, []).arguments.slice(0, 2)).toEqual(['', '']);
    expect(OWNER_CLAIM_TTL_S).toBe(90);
    expect(ownerKey('ch-1')).toBe('voice:channel:node:ch-1');
  });
});

describe('voiceMirror — reapChannelMirror', () => {
  it('reads the users first for their reverse keys, runs ONE script, and each occupant the script read carries its version', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}', 'u-2': '{}' });
    mockRedis.eval.mockResolvedValueOnce([1, VERSION, ['u-1', '{}', 'u-2', JSON.stringify({ e2eEpoch: 'epochAAAA0001' })]]);

    const outcome = await reapChannelMirror('ch-1', 'gone-node');

    expect(mockRedis.hGetAll).toHaveBeenCalledWith('voice:channel:users:ch-1');
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
    expect(mockRedis.eval).toHaveBeenCalledWith(REAP_SCRIPT, reapScriptArgs('ch-1', 'gone-node', null, ['u-1', 'u-2']));
    expect(mockRedis.multi).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      reaped: true,
      occupants: [
        { userId: 'u-1', version: VERSION },
        { userId: 'u-2', epoch: 'epochAAAA0001', version: VERSION },
      ],
    });
  });

  it('what gets announced is what the script read, not the read before it', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    mockRedis.eval.mockResolvedValueOnce([1, VERSION, ['u-1', '{}', 'u-late', '{}']]);

    const outcome = await reapChannelMirror('ch-1', null);

    // u-late's reverse key was not read before the call, so not declared
    expect(mockRedis.eval.mock.calls[0][1].keys).not.toContain('voice:user:u-late');
    expect(outcome).toEqual({ reaped: true, occupants: [{ userId: 'u-1', version: VERSION }, { userId: 'u-late', version: VERSION }] });
  });

  it('runs `beforeIssue` once, after the users are read and right before the script is issued', async () => {
    const order: string[] = [];
    mockRedis.hGetAll.mockImplementationOnce(async () => { order.push('hGetAll'); return {}; });
    mockRedis.eval.mockImplementationOnce(async () => { order.push('eval'); return [1, VERSION, []]; });
    const beforeIssue = vi.fn(() => { order.push('beforeIssue'); });

    await reapChannelMirror('ch-1', 'gone-node', 'node-A', beforeIssue);

    expect(beforeIssue).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['hGetAll', 'beforeIssue', 'eval']);
  });

  it('a takeover names the new owner', async () => {
    mockRedis.hGetAll.mockResolvedValue({});
    mockRedis.eval.mockResolvedValueOnce([1, VERSION, []]);
    await reapChannelMirror('ch-1', 'gone-node', 'node-A');
    expect(mockRedis.eval.mock.calls[0][1].arguments.slice(0, 3)).toEqual(['gone-node', 'node-A', '90']);
  });

  it('a refusal answers the owner the script found, none for an absent key', async () => {
    mockRedis.hGetAll.mockResolvedValue({});
    mockRedis.eval.mockResolvedValueOnce([0, 'node-B']).mockResolvedValueOnce([0, '']);
    expect(await reapChannelMirror('ch-1', 'gone-node')).toEqual({ reaped: false, owner: 'node-B' });
    expect(await reapChannelMirror('ch-1', 'gone-node')).toEqual({ reaped: false, owner: null });
  });

  it('a version of 0 (its write refused) leaves the occupants without one, with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    mockRedis.eval.mockResolvedValueOnce([1, 0, ['u-1', JSON.stringify({ e2eEpoch: 'epochAAAA0001' })]]);

    const outcome = await reapChannelMirror('ch-1', 'gone-node');

    expect(outcome).toEqual({ reaped: true, occupants: [{ userId: 'u-1', epoch: 'epochAAAA0001' }] });
    expect(warn.mock.calls).toEqual([['[Voice] Occupancy version not written for channel ch-1; the write stands, without a version']]);
    warn.mockRestore();
  });

  it('a reply of another shape rejects, and so does a failing script', async () => {
    mockRedis.hGetAll.mockResolvedValue({});
    mockRedis.eval.mockResolvedValueOnce('OK');
    await expect(reapChannelMirror('ch-1', null)).rejects.toThrow('unexpected reap reply for channel ch-1');
    mockRedis.eval.mockRejectedValueOnce(new Error('connection lost'));
    await expect(reapChannelMirror('ch-1', null)).rejects.toThrow('connection lost');
  });

  it('the guarded reap compares on the owner observed, on its absence for none, and answers null when refused', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    mockRedis.eval.mockResolvedValueOnce([0, 'node-C']);
    expect(await reapDeadOwnerChannelMirror('ch-1', 'gone-node')).toBeNull();

    mockRedis.eval.mockResolvedValueOnce([1, VERSION, ['u-1', '{}']]);
    expect(await reapDeadOwnerChannelMirror('ch-1', null)).toEqual([{ userId: 'u-1', version: VERSION }]);
    // Absent expected, and the key deleted (no new owner)
    expect(mockRedis.eval.mock.calls[1][1].arguments.slice(0, 2)).toEqual(['', '']);
  });
});

describe('voiceMirror — announceReapedDepartures', () => {
  it('every departure of one reap carries the reap\'s version, beside the epoch its entry held', () => {
    const io = createMockIO();
    announceReapedDepartures(io as never, 'ch-1', [
      { userId: 'u-1', version: VERSION },
      { userId: 'u-2', epoch: 'epochAAAA0001', version: VERSION },
    ]);
    expect(io.to.mock.calls).toEqual([['channel:ch-1'], ['channel:ch-1']]);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-1', userId: 'u-1', occupancyVersion: VERSION });
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-1', userId: 'u-2', epoch: 'epochAAAA0001', occupancyVersion: VERSION });
  });

  it('a departure without a version keeps the fields it had', () => {
    const io = createMockIO();
    announceReapedDepartures(io as never, 'ch-1', [{ userId: 'u-1' }]);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-1', userId: 'u-1' });
  });
});
