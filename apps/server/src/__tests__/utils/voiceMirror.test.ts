import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted mocks ──────────────────────────────────────────────────────────

/** One MULTI as the reap builds it: every command recorded in order, exec
 *  answering with the replies a test gives it. */
function recordingMulti(replies: unknown[] | Error) {
  const commands: Array<[string, ...unknown[]]> = [];
  const chain: Record<string, unknown> = {};
  for (const name of ['del', 'sRem', 'eval']) {
    chain[name] = vi.fn((...args: unknown[]) => {
      commands.push([name, ...args]);
      return chain;
    });
  }
  chain.exec = vi.fn(() => (replies instanceof Error ? Promise.reject(replies) : Promise.resolve(replies)));
  return { chain, commands };
}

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
  reapVoiceChannelMirror, reapDeadOwnerChannelMirror, announceReapedDepartures,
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

// ─── Reaps ──────────────────────────────────────────────────────────────────

describe('voiceMirror — a reap gives the channel its next version', () => {
  it('runs the script LAST in the MULTI that deletes the state, and each occupant carries the version', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}', 'u-2': JSON.stringify({ e2eEpoch: 'epochAAAA0001' }) });
    const { chain, commands } = recordingMulti([1, 1, 1, 1, 1, 1, 1, 1, VERSION]);
    mockRedis.multi.mockReturnValueOnce(chain);

    const occupants = await reapVoiceChannelMirror('ch-1');

    expect(mockRedis.multi).toHaveBeenCalledTimes(1);
    expect(chain.exec).toHaveBeenCalledTimes(1);
    expect(commands[commands.length - 1]).toEqual(['eval', OCCUPANCY_VERSION_SCRIPT, occupancyVersionScriptArgs('ch-1')]);
    expect(commands.filter(([name]) => name === 'eval')).toHaveLength(1);
    expect(occupants).toEqual([
      { userId: 'u-1', version: VERSION },
      { userId: 'u-2', epoch: 'epochAAAA0001', version: VERSION },
    ]);
  });

  it('never deletes the version key, with or without the node key', async () => {
    for (const opts of [undefined, { preserveNodeKey: true }]) {
      mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
      const { chain, commands } = recordingMulti([VERSION]);
      mockRedis.multi.mockReturnValueOnce(chain);

      await reapVoiceChannelMirror('ch-1', opts);

      const deleted = commands.filter(([name]) => name === 'del').map(([, key]) => key);
      expect(deleted).toContain('voice:channel:users:ch-1');
      expect(deleted).not.toContain(occupancyVersionKey('ch-1'));
    }
  });

  it('occupants carry no version when the reply is not one', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    const { chain } = recordingMulti([1, 'not a version']);
    mockRedis.multi.mockReturnValueOnce(chain);

    expect(await reapVoiceChannelMirror('ch-1')).toEqual([{ userId: 'u-1' }]);
  });

  it('a failing reap still rejects, as before', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    const { chain } = recordingMulti(new Error('EXECABORT'));
    mockRedis.multi.mockReturnValueOnce(chain);

    await expect(reapVoiceChannelMirror('ch-1')).rejects.toThrow('EXECABORT');
  });

  it('a reap whose version script alone failed returns its occupants without a version, and each departure is announced once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}', 'u-2': JSON.stringify({ e2eEpoch: 'epochAAAA0001' }) });
    // Five deletes and an SREM of the channel, two user deletes: counts of 1 before the script
    const replies = [1, 1, 1, 1, 1, 1, 1, 1, new SimpleError('OOM command not allowed')];
    const { chain } = recordingMulti(multiError(replies, [replies.length - 1]));
    mockRedis.multi.mockReturnValueOnce(chain);

    const occupants = await reapVoiceChannelMirror('ch-1');

    expect(occupants).toEqual([{ userId: 'u-1' }, { userId: 'u-2', epoch: 'epochAAAA0001' }]);
    expect(warn.mock.calls).toEqual([[SCRIPT_REFUSED_LINE, 'Error']]);
    const io = createMockIO();
    announceReapedDepartures(io as never, 'ch-1', occupants);
    expect(io._emit.mock.calls).toEqual([
      ['voice:user_left', { channelId: 'ch-1', userId: 'u-1' }],
      ['voice:user_left', { channelId: 'ch-1', userId: 'u-2', epoch: 'epochAAAA0001' }],
    ]);
    warn.mockRestore();
  });

  it('a reap whose MULTI failed at another command still rejects, as before', async () => {
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    const failure = multiError([1, new SimpleError('WRONGTYPE'), 1, 1, 1, 1, 1, VERSION], [1]);
    const { chain } = recordingMulti(failure);
    mockRedis.multi.mockReturnValueOnce(chain);

    await expect(reapVoiceChannelMirror('ch-1')).rejects.toBe(failure);
  });

  it('the guarded reap of a dead owner bumps the version only when its CAS won', async () => {
    mockRedis.eval.mockResolvedValueOnce(0);
    expect(await reapDeadOwnerChannelMirror('ch-1', 'gone-node')).toBeNull();
    expect(mockRedis.multi).not.toHaveBeenCalled();

    mockRedis.eval.mockResolvedValueOnce(1);
    mockRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    const { chain, commands } = recordingMulti([VERSION]);
    mockRedis.multi.mockReturnValueOnce(chain);
    expect(await reapDeadOwnerChannelMirror('ch-1', 'gone-node')).toEqual([{ userId: 'u-1', version: VERSION }]);
    expect(commands[commands.length - 1][0]).toBe('eval');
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
