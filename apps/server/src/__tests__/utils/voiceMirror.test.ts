import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted mocks ──────────────────────────────────────────────────────────

const { mockRedis } = vi.hoisted(() => ({
  mockRedis: {
    hGetAll: vi.fn(),
    eval: vi.fn(),
    multi: vi.fn(),
  },
}));

vi.mock('../../utils/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockRedis),
}));

import { MultiErrorReply, SimpleError } from 'redis';
import {
  OCCUPANCY_VERSION_SCRIPT, OCCUPANCY_VERSION_TTL_S, OCCUPANCY_VERSION_WAIT_MS,
  occupancyVersionKey, occupancyVersionScriptArgs, occupancyVersionOf, occupancyVersionWithin, occupancyWriteReplies,
  reapChannelMirror, reapDeadOwnerChannelMirror, announceReapedDepartures,
  NEXT_VERSION_LUA, REAP_SCRIPT, reapScriptArgs, OWNER_CLAIM_TTL_S, ownerKey,
} from '../../utils/voiceMirror';

const VERSION = 1_790_000_000_123_456;

function createMockIO() {
  const emitFn = vi.fn();
  return { to: vi.fn().mockReturnValue({ emit: emitFn }), _emit: emitFn };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── The version script ─────────────────────────────────────────────────────
// The script is Lua, run by Redis: no Redis runs under this suite, so these
// pin its text. What it computes is exercised by scripts/test-multi-node.ts
// against a real Redis.

describe('voiceMirror — the occupancy version script', () => {
  it('takes Redis\'s own clock in microseconds as the floor (one clock for every node, moving on after a restart)', () => {
    expect(OCCUPANCY_VERSION_SCRIPT).toContain("redis.call('TIME')");
    expect(OCCUPANCY_VERSION_SCRIPT).toContain('tonumber(now[1]) * 1000000 + tonumber(now[2])');
  });

  it('is forced above the last value stored for the channel, so it never repeats or goes back', () => {
    expect(OCCUPANCY_VERSION_SCRIPT).toContain("tonumber(redis.call('GET', KEYS[1]))");
    expect(OCCUPANCY_VERSION_SCRIPT).toContain('if last and version <= last then version = last + 1 end');
  });

  it('stores the value as whole decimal text with its expiry, and returns it as a number (never through tostring)', () => {
    expect(OCCUPANCY_VERSION_SCRIPT).toContain("redis.call('SET', KEYS[1], string.format('%.0f', version), 'EX', ARGV[1])");
    expect(OCCUPANCY_VERSION_SCRIPT.trim().endsWith('return version')).toBe(true);
    expect(OCCUPANCY_VERSION_SCRIPT).not.toContain('tostring');
    expect(OCCUPANCY_VERSION_SCRIPT).not.toContain('..');
  });

  it('runs on the channel\'s own key, with a week of expiry', () => {
    expect(occupancyVersionKey('ch-1')).toBe('voice:channel:version:ch-1');
    expect(OCCUPANCY_VERSION_TTL_S).toBe(604_800);
    expect(occupancyVersionScriptArgs('ch-1')).toEqual({ keys: ['voice:channel:version:ch-1'], arguments: ['604800'] });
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

// ─── Waiting for a write's version ──────────────────────────────────────────

describe('voiceMirror — occupancyVersionWithin', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves with the LAST reply of the write (the script runs last)', async () => {
    const onError = vi.fn();
    await expect(occupancyVersionWithin(Promise.resolve([1, 'OK', VERSION]), onError)).resolves.toBe(VERSION);
    expect(onError).not.toHaveBeenCalled();
  });

  it('resolves with nothing when the last reply is not a version, or there is none', async () => {
    const onError = vi.fn();
    await expect(occupancyVersionWithin(Promise.resolve([VERSION, 'OK']), onError)).resolves.toBeUndefined();
    await expect(occupancyVersionWithin(Promise.resolve([]), onError)).resolves.toBeUndefined();
    await expect(occupancyVersionWithin(Promise.resolve(undefined), onError)).resolves.toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('a failed write resolves with nothing and is told to onError; it never rejects', async () => {
    const onError = vi.fn();
    const failure = new Error('connection lost');
    await expect(occupancyVersionWithin(Promise.reject(failure), onError)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it('resolves with nothing once the bound has passed since the call, and a late answer changes nothing', async () => {
    vi.useFakeTimers();
    let answer!: (replies: unknown[]) => void;
    const write = new Promise<unknown[]>((resolve) => { answer = resolve; });
    let settled: number | undefined | 'pending' = 'pending';
    void occupancyVersionWithin(write, vi.fn()).then((v) => { settled = v; });

    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS - 1);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeUndefined();

    answer([VERSION]);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBeUndefined();
  });

  it('a late failure past the bound is still told to onError', async () => {
    vi.useFakeTimers();
    let fail!: (err: Error) => void;
    const write = new Promise<unknown[]>((_resolve, reject) => { fail = reject; });
    const onError = vi.fn();
    const result = occupancyVersionWithin(write, onError);
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    await expect(result).resolves.toBeUndefined();

    fail(new Error('reconnect gave up'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

// ─── A write whose version script alone failed ──────────────────────────────
// The client rejects exec() with a MultiErrorReply when any reply is an error
// (@redis/client multi-command.js transformReplies), after Redis applied the
// other commands of the transaction.

/** The rejection of a MULTI whose replies at `errorIndexes` are errors. */
function multiError(replies: unknown[], errorIndexes: number[]): MultiErrorReply {
  return new MultiErrorReply(replies, errorIndexes);
}

const SCRIPT_REFUSED_LINE = '[Voice] Occupancy version script failed for channel ch-1; the write stands, without a version:';

describe('voiceMirror — occupancyWriteReplies', () => {
  it('a clean MULTI\'s replies come back unchanged, and nothing is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(occupancyWriteReplies(Promise.resolve([1, 'OK', VERSION]), 'ch-1')).resolves.toEqual([1, 'OK', VERSION]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('the script\'s reply alone in error: the replies come back as they are, the error still last (read as no version), with one warning by name and code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refused = new SimpleError('OOM command not allowed when used memory > \'maxmemory\'.');
    const replies = [1, 1, refused];

    const answered = await occupancyWriteReplies(Promise.reject(multiError(replies, [2])), 'ch-1');

    expect(answered).toEqual(replies);
    expect((answered as unknown[]).at(-1)).toBe(refused);
    // Dropping the error would leave a count of 1 last, which reads as a version
    expect(occupancyVersionOf((answered as unknown[]).at(-1))).toBeUndefined();
    // A reply error carries no name or code of its own: the label is the bare class
    expect(warn.mock.calls).toEqual([[SCRIPT_REFUSED_LINE, 'Error']]);
    warn.mockRestore();
  });

  it.each([
    ['another command', [1]],
    ['another command and the script', [1, 2]],
  ])('an error at %s rejects as before', async (_what, errorIndexes) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = multiError([1, new SimpleError('WRONGTYPE'), new SimpleError('OOM')], errorIndexes);
    await expect(occupancyWriteReplies(Promise.reject(failure), 'ch-1')).rejects.toBe(failure);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('any other failure rejects as before (an aborted transaction, a lost connection)', async () => {
    const aborted = new SimpleError('EXECABORT Transaction discarded because of previous errors.');
    await expect(occupancyWriteReplies(Promise.reject(aborted), 'ch-1')).rejects.toBe(aborted);
    const lost = new Error('connection lost');
    await expect(occupancyWriteReplies(Promise.reject(lost), 'ch-1')).rejects.toBe(lost);
  });
});

// ─── Reaps and takeovers ────────────────────────────────────────────────────
// One script reaps a channel, or takes it over, in the same step as the check
// of its owner key. The mocked Redis cannot run Lua: the script's text is
// pinned here, what it does on a real Redis is exercised by
// scripts/test-multi-node.ts.

/** The highest KEYS[n] or ARGV[n] index a script names. */
function highestIndex(script: string, name: 'KEYS' | 'ARGV'): number {
  return Math.max(0, ...[...script.matchAll(new RegExp(`${name}\\[(\\d+)\\]`, 'g'))].map((m) => Number(m[1])));
}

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
