import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the redis module to avoid real Redis connections
vi.mock('redis', () => ({
  createClient: vi.fn().mockReturnValue({
    on: vi.fn().mockReturnThis(),
    connect: vi.fn().mockResolvedValue(undefined),
    duplicate: vi.fn().mockReturnValue({
      on: vi.fn().mockReturnThis(),
      connect: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockResolvedValue(undefined),
    }),
    sAdd: vi.fn().mockResolvedValue(1),
    sRem: vi.fn().mockResolvedValue(1),
    sIsMember: vi.fn().mockResolvedValue(1), // Redis 5 returns number, not boolean
    sMembers: vi.fn().mockResolvedValue([]),
    sCard: vi.fn().mockResolvedValue(0),
    hSet: vi.fn().mockResolvedValue(1),
    hGet: vi.fn().mockResolvedValue(null),
    hDel: vi.fn().mockResolvedValue(1),
    hGetAll: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    get: vi.fn().mockResolvedValue(null),
    exists: vi.fn().mockResolvedValue(0),
    ping: vi.fn().mockResolvedValue('PONG'),
    // setUserOffline is one Lua step; setUserOnline one MULTI
    eval: vi.fn().mockResolvedValue(null),
    multi: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      for (const m of ['sAdd', 'hSet', 'sRem', 'hDel', 'del', 'set', 'get', 'hGetAll']) chain[m] = vi.fn(() => chain);
      chain.exec = vi.fn().mockResolvedValue([]);
      return chain;
    }),
    // eslint-disable-next-line require-yield
    scanIterator: vi.fn().mockImplementation(async function* () { /* default: no keys */ }),
  }),
}));

describe('utils/redis — lazy initialization', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('importing does NOT read REDIS_URL or create a client', async () => {
    const saved = process.env.REDIS_URL;
    delete process.env.REDIS_URL;

    const { createClient } = await import('redis');
    vi.mocked(createClient).mockClear();

    const mod = await import('../../utils/redis');
    expect(mod).toBeDefined();
    expect(createClient).not.toHaveBeenCalled();

    if (saved !== undefined) process.env.REDIS_URL = saved;
  });

  it('NODE_ID() returns a string', async () => {
    const mod = await import('../../utils/redis');
    const nodeId = mod.NODE_ID();
    expect(typeof nodeId).toBe('string');
    expect(nodeId.length).toBeGreaterThan(0);
  });

  it('NODE_ID() returns the same value on repeated calls (cached)', async () => {
    const mod = await import('../../utils/redis');
    const id1 = mod.NODE_ID();
    const id2 = mod.NODE_ID();
    expect(id1).toBe(id2);
  });

  it('NODE_ID() uses process.env.NODE_ID when set', async () => {
    process.env.NODE_ID = 'custom-node-42';
    const mod = await import('../../utils/redis');
    expect(mod.NODE_ID()).toBe('custom-node-42');
    delete process.env.NODE_ID;
  });

  it('getRedis() throws before initRedis() is called', async () => {
    const mod = await import('../../utils/redis');
    expect(() => mod.getRedis()).toThrow('Redis not initialized. Call initRedis() first.');
  });

  it('getRedisPubSub() throws before initRedis() is called', async () => {
    const mod = await import('../../utils/redis');
    expect(() => mod.getRedisPubSub()).toThrow('Redis not initialized. Call initRedis() first.');
  });

  it('getRedisConfigSub() throws before initRedis() is called', async () => {
    const mod = await import('../../utils/redis');
    expect(() => mod.getRedisConfigSub()).toThrow('Redis not initialized. Call initRedis() first.');
  });

  it('getRedis() works after initRedis() is called', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    expect(() => mod.getRedis()).not.toThrow();
    const redis = mod.getRedis();
    expect(redis).toBeDefined();
  });

  it('initRedis() creates the Redis client with REDIS_URL from env', async () => {
    process.env.REDIS_URL = 'redis://test-host:6380';
    const { createClient } = await import('redis');
    vi.mocked(createClient).mockClear();

    const mod = await import('../../utils/redis');
    await mod.initRedis();

    expect(createClient).toHaveBeenCalledWith({
      url: 'redis://test-host:6380',
      socket: {
        reconnectStrategy: expect.any(Function),
        keepAlive: true,
        keepAliveInitialDelay: 5000,
        connectTimeout: 10000,
      },
      commandOptions: { timeout: undefined },
      maintNotifications: 'disabled',
    });
    delete process.env.REDIS_URL;
  });

  it('reconnectStrategy uses exponential backoff capped at 2000ms', async () => {
    const { createClient } = await import('redis');
    vi.mocked(createClient).mockClear();

    const mod = await import('../../utils/redis');
    await mod.initRedis();

    // Extract the reconnectStrategy from the createClient call
    const callArgs = vi.mocked(createClient).mock.calls[0][0] as { socket: { reconnectStrategy: (retries: number) => number } };
    const strategy = callArgs.socket.reconnectStrategy;

    // Exponential: retries * 50, capped at 2000
    expect(strategy(1)).toBe(50);
    expect(strategy(10)).toBe(500);
    expect(strategy(40)).toBe(2000);
    expect(strategy(100)).toBe(2000); // capped
  });
});

describe('utils/redis — isUserOnline returns boolean', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('isUserOnline() returns a boolean, not a number', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();

    // sIsMember mock returns 1 (number) — isUserOnline must wrap in Boolean()
    const result = await mod.isUserOnline('user-123');
    expect(typeof result).toBe('boolean');
    expect(result).toBe(true);
  });

  it('isUserOnline() returns false when user is not online', async () => {
    // Override the mock to return 0 for this test
    const { createClient } = await import('redis');
    const mockClient = vi.mocked(createClient)();
    vi.mocked(mockClient.sIsMember).mockResolvedValueOnce(false);

    const mod = await import('../../utils/redis');
    await mod.initRedis();

    // Re-mock sIsMember to return 0 (falsy number)
    const redis = mod.getRedis();
    vi.mocked(redis.sIsMember).mockResolvedValueOnce(false);

    const result = await mod.isUserOnline('user-nonexistent');
    expect(typeof result).toBe('boolean');
    expect(result).toBe(false);
  });
});

// ─── Node heartbeat & cluster liveness (multi-node) ──────────────────────────

describe('utils/redis — node heartbeat & cluster liveness', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.NODE_ID = 'hb-node-1';
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.NODE_ID;
  });

  it('startNodeHeartbeat sets the liveness key with a TTL and refreshes it on an interval', async () => {
    vi.useFakeTimers();
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    vi.mocked(client.set).mockClear();

    await mod.startNodeHeartbeat();
    expect(client.set).toHaveBeenCalledWith('node:alive:hb-node-1', expect.any(String), { EX: 30 });

    vi.mocked(client.set).mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.set).toHaveBeenCalledWith('node:alive:hb-node-1', expect.any(String), { EX: 30 });

    await mod.stopNodeHeartbeat();
  });

  it('stopNodeHeartbeat deletes the liveness key so peers reap promptly on graceful shutdown', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();

    await mod.startNodeHeartbeat();
    vi.mocked(client.del).mockClear();
    await mod.stopNodeHeartbeat();

    expect(client.del).toHaveBeenCalledWith('node:alive:hb-node-1');
  });

  it('the heartbeat is provably fresh only until the TTL minus the margin after the ISSUE of the last refresh that counted (one answered within the bound)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    expect(mod.heartbeatProvablyFresh()).toBe(false); // no refresh yet
    expect(mod.HEARTBEAT_FRESH_MARGIN_MS).toBe(5_000);
    expect(mod.HEARTBEAT_PROMPT_REPLY_MS).toBeLessThanOrEqual(mod.HEARTBEAT_FRESH_MARGIN_MS);

    await mod.startNodeHeartbeat(); // issued and answered at t = 0
    expect(mod.heartbeatProvablyFresh()).toBe(true);

    // The refresh issued at t = 10 s is answered at the bound, at t = 11 s
    let answer!: (reply: string) => void;
    vi.mocked(client.set)
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as (reply: string) => void; }) as never)
      .mockImplementation(() => new Promise(() => { /* Redis away from here on */ }) as never);
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(mod.HEARTBEAT_PROMPT_REPLY_MS);
      answer('OK');
      await vi.advanceTimersByTimeAsync(0);
      // Counted from its issue (10 s), not its answer (11 s): fresh until 35 s
      await vi.advanceTimersByTimeAsync(35_000 - 11_000 - 1);
      expect(mod.heartbeatProvablyFresh()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(mod.heartbeatProvablyFresh()).toBe(false);
    } finally {
      // The mocked client is shared by every test of the file
      vi.mocked(client.set).mockReset().mockResolvedValue('OK' as never);
      await mod.stopNodeHeartbeat();
    }
  });

  it('refreshes that waited out an outage in the client\'s queue do not count: the node is not fresh until its next prompt refresh', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await mod.startNodeHeartbeat(); // t = 0, prompt

    // Redis away from t = 0 to t = 55 s: the refreshes of 10, 20, 30, 40 and
    // 50 s wait in the queue and all succeed at the reconnect
    const parked: Array<() => void> = [];
    vi.mocked(client.set).mockImplementation(() => new Promise((resolve) => { parked.push(() => resolve('OK' as never)); }) as never);
    try {
      await vi.advanceTimersByTimeAsync(25_000);
      expect(mod.heartbeatProvablyFresh()).toBe(false); // the refresh of t = 0 has run out
      await vi.advanceTimersByTimeAsync(30_000);
      expect(parked).toHaveLength(5);
      vi.mocked(client.set).mockResolvedValue('OK' as never); // connected again
      for (const reply of parked) reply();
      await vi.advanceTimersByTimeAsync(0);
      // The key was absent from 30 s to 55 s: the late replies prove nothing,
      // the newest of them issued 5 s ago included
      expect(mod.heartbeatProvablyFresh()).toBe(false);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(mod.heartbeatProvablyFresh()).toBe(false);
      // t = 60 s: the next refresh, answered at once, counts
      await vi.advanceTimersByTimeAsync(1);
      expect(mod.heartbeatProvablyFresh()).toBe(true);
    } finally {
      vi.mocked(client.set).mockReset().mockResolvedValue('OK' as never);
      await mod.stopNodeHeartbeat();
    }
  });

  it('a refresh answered one millisecond past the bound does not count', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    let answer!: (reply: string) => void;
    vi.mocked(client.set).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as (reply: string) => void; }) as never);
    try {
      const starting = mod.startNodeHeartbeat();
      await vi.advanceTimersByTimeAsync(mod.HEARTBEAT_PROMPT_REPLY_MS + 1);
      answer('OK');
      await starting;
      expect(mod.heartbeatProvablyFresh()).toBe(false);
    } finally {
      vi.mocked(client.set).mockReset().mockResolvedValue('OK' as never);
      await mod.stopNodeHeartbeat();
    }
  });

  it('a refresh that fails moves nothing, and the heartbeat stopped is never fresh', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await mod.startNodeHeartbeat();
    vi.mocked(client.set).mockRejectedValueOnce(new Error('connection lost')).mockRejectedValueOnce(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mod.heartbeatProvablyFresh()).toBe(true); // from t = 0, until 25 s
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mod.heartbeatProvablyFresh()).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000); // t = 30 s: a refresh succeeds again
    expect(mod.heartbeatProvablyFresh()).toBe(true);
    await mod.stopNodeHeartbeat();
    expect(mod.heartbeatProvablyFresh()).toBe(false);
    warn.mockRestore();
  });

  it('isNodeAlive reflects heartbeat key existence', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();

    vi.mocked(client.exists).mockResolvedValueOnce(1);
    expect(await mod.isNodeAlive('peer-a')).toBe(true);
    vi.mocked(client.exists).mockResolvedValueOnce(0);
    expect(await mod.isNodeAlive('peer-b')).toBe(false);
  });

  it('anyOtherNodeAlive ignores this node\'s own heartbeat key', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();

    vi.mocked(client.scanIterator).mockImplementation(async function* () {
      yield ['node:alive:hb-node-1']; // only ourselves
    });
    expect(await mod.anyOtherNodeAlive()).toBe(false);

    vi.mocked(client.scanIterator).mockImplementation(async function* () {
      yield ['node:alive:hb-node-1', 'node:alive:peer-x'];
    });
    expect(await mod.anyOtherNodeAlive()).toBe(true);

    // Restore the shared mock's default for subsequent tests
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
  });
});

// ─── clearPresenceState (multi-node aware) ───────────────────────────────────

describe('utils/redis — clearPresenceState (multi-node aware)', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.NODE_ID = 'hb-node-1';
  });

  afterEach(() => {
    delete process.env.NODE_ID;
  });

  function makeDb(columnOnline: string[] = []) {
    return {
      user: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue(columnOnline.map((id) => ({ id }))),
      },
    };
  }

  type Client = ReturnType<typeof import('../../utils/redis').getRedis>;

  /** setUserOffline's Lua step, answered from a socket → user map: a socket in
   *  it is that user's LAST socket (fully offline), one outside it is unknown. */
  function offlineByLua(client: Client, map: Record<string, string>) {
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockImplementation((async (_script: unknown, opts: { arguments: string[] }) => {
      const userId = map[opts.arguments[0]];
      return userId ? [userId, 1] : null;
    }) as never);
    // Nobody re-registered meanwhile (the post-write re-check reads online_users)
    vi.mocked(client.sIsMember).mockResolvedValue(0);
  }

  /** The two Lua steps the sweep runs: setUserOffline (per dead socket) and the
   *  column reconciliation's clear (per ghost user, the one that enumerates the
   *  user's socket set). */
  const isGhostClear = (script: unknown) => String(script).includes('smembers');

  /** The socket ids the sweep handed to setUserOffline, in order. */
  function reapedSockets(client: Client): string[] {
    return vi.mocked(client.eval).mock.calls
      .filter((c) => !isGhostClear(c[0]))
      .map((c) => (c[1] as { arguments: string[] }).arguments[0]);
  }

  /** The user ids the reconciliation asked its Lua step to clear, in order. */
  function ghostClears(client: Client): string[] {
    return vi.mocked(client.eval).mock.calls
      .filter((c) => isGhostClear(c[0]))
      .map((c) => (c[1] as { arguments: string[] }).arguments[0]);
  }

  /** The reconciliation's Lua step: a candidate in `stillRegistered` has a
   *  socket mapped in socket:users by the time the step runs (answered 0, left
   *  alone); any other candidate is cleared (1). Layered over the eval mock
   *  already installed for setUserOffline. */
  function ghostsByLua(client: Client, stillRegistered: string[] = []) {
    const offline = vi.mocked(client.eval).getMockImplementation();
    vi.mocked(client.eval).mockImplementation((async (script: unknown, opts: { arguments: string[] }) => {
      if (isGhostClear(script)) return stillRegistered.includes(opts.arguments[0]) ? 0 : 1;
      return offline ? offline(script as never, opts as never) : null;
    }) as never);
  }

  it('performs the full wipe when this is the sole node', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    vi.mocked(client.sMembers).mockResolvedValueOnce(['u-1']);
    vi.mocked(client.del).mockClear();

    const db = makeDb();
    await mod.clearPresenceState(db);

    expect(client.del).toHaveBeenCalledWith(['user:sockets:u-1']);
    expect(client.del).toHaveBeenCalledWith(['online_users', 'socket:users']);
    expect(db.user.updateMany).toHaveBeenCalledWith({ where: { status: 'online' }, data: { status: 'offline' } });
  });

  it('with live peers: reaps only cluster-dead sockets and never wipes global presence keys', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();

    // A peer node is alive
    vi.mocked(client.scanIterator).mockImplementation(async function* () {
      yield ['node:alive:hb-node-1', 'node:alive:peer-x'];
    });
    // Two registered sockets: one dead cluster-wide, one alive on the peer
    vi.mocked(client.hGetAll).mockResolvedValueOnce({ 's-dead': 'u-dead', 's-live': 'u-live' });
    offlineByLua(client, { 's-dead': 'u-dead', 's-live': 'u-live' });
    vi.mocked(client.del).mockClear();

    const io = {
      in: vi.fn((room: string) => ({
        fetchSockets: vi.fn().mockResolvedValue(room === 's-live' ? [{}] : []),
      })),
    };

    const db = makeDb();
    const result = await mod.clearPresenceState(db, io);

    // Dead socket reaped, its user marked offline in DB (scoped, not global)
    // and named in the result; the live peer socket untouched; NO global wipe
    expect(reapedSockets(client)).toEqual(['s-dead']);
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { status: 'online', id: { in: ['u-dead'] } },
      data: { status: 'offline' },
    });
    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-dead'] });
    expect(client.del).not.toHaveBeenCalledWith(['online_users', 'socket:users']);

    // Restore the shared mock's default for subsequent tests
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  // ── F9: ONE adapter round trip for the whole sweep ────────────────────────

  /** io whose adapter answers allRooms() with `rooms`, or rejects.
   *  `serverCount` mirrors the real adapter's PUBSUB NUMSUB probe; omit it to
   *  model an adapter that does not expose one. */
  function ioWithAdapter(rooms: string[] | Error, serverCount?: number) {
    const fetchSockets = vi.fn().mockResolvedValue([]);
    const allRooms = vi.fn(() =>
      rooms instanceof Error ? Promise.reject(rooms) : Promise.resolve(new Set(rooms)));
    const adapter: Record<string, unknown> = { allRooms };
    if (serverCount !== undefined) adapter.serverCount = vi.fn().mockResolvedValue(serverCount);
    return {
      in: vi.fn(() => ({ fetchSockets })),
      of: vi.fn(() => ({ adapter })),
      _allRooms: allRooms,
      _fetchSockets: fetchSockets,
    };
  }

  async function peersAliveWith(client: ReturnType<typeof import('../../utils/redis').getRedis>, sockets: Record<string, string>) {
    vi.mocked(client.scanIterator).mockImplementation(async function* () {
      yield ['node:alive:hb-node-1', 'node:alive:peer-x'];
    });
    // mockReset (not Once): a test that returns EARLY would otherwise leave a
    // queued value for the next one to consume
    vi.mocked(client.hGetAll).mockReset();
    vi.mocked(client.hGetAll).mockResolvedValue(sockets);
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
  }

  it('takes ONE adapter snapshot instead of a cluster round trip per socket', async () => {
    // socket:users is the GLOBAL hash, so the old loop probed every LIVE socket
    // on every peer too — tens of thousands of serial lookups before listen(),
    // each able to sit out the adapter's full 5s timeout.
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-dead': 'u-dead', 's-live': 'u-live', 's-live-2': 'u-live-2' });
    offlineByLua(client, { 's-dead': 'u-dead', 's-live': 'u-live', 's-live-2': 'u-live-2' });

    const io = ioWithAdapter(['s-live', 's-live-2', 'user:u-live', 'server:srv-1']);
    await mod.clearPresenceState(makeDb(), io);

    expect(io._allRooms).toHaveBeenCalledTimes(1);
    expect(io._fetchSockets).not.toHaveBeenCalled();
    expect(reapedSockets(client)).toEqual(['s-dead']);

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('reaps NOTHING when the snapshot times out — a partial answer marks live users offline', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-a': 'u-a', 's-b': 'u-b' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const db = makeDb();
    await mod.clearPresenceState(db, ioWithAdapter(new Error('timeout reached while waiting for allRooms response')));

    expect(client.eval).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();

    warn.mockRestore();
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  // The adapter's OTHER way of returning a partial answer, and the dangerous
  // one because it does not announce itself: @socket.io/redis-adapter resolves
  // allRooms() with this node's OWN rooms whenever PUBSUB NUMSUB reports <= 1
  // subscriber. At boot, before server.listen(), that set is EMPTY — so it
  // reads as "every socket in the cluster is dead".
  it('reaps NOTHING when the adapter sees no cluster but peers are alive', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-a': 'u-a', 's-b': 'u-b' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Exactly the short-circuit shape: one subscriber, and an empty room set
    const io = ioWithAdapter([], 1);
    const db = makeDb();
    const result = await mod.clearPresenceState(db, io);

    expect(client.eval).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    // Refused before it even asked — the answer could only have been local
    expect(io._allRooms).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    // REPORTED, not silent. Refusing leaves real stale state behind and nothing
    // else reaps presence, so the caller has to know in order to retry once the
    // ambiguous heartbeat has had time to expire. NODE_ID defaults to a fresh
    // random id per process, so a hard-killed node is a peer to its own
    // replacement and every SIGKILL restart of a sole node lands here.
    expect(result).toEqual({ skipped: true, offlineUserIds: [] });

    warn.mockRestore();
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('accepts the snapshot once the adapter can actually see the cluster', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-live': 'u-live', 's-dead': 'u-dead' });
    offlineByLua(client, { 's-live': 'u-live', 's-dead': 'u-dead' });

    const io = ioWithAdapter(['s-live', 'user:u-live'], 2);
    const db = makeDb();
    const result = await mod.clearPresenceState(db, io);

    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-dead'] });
    expect(io._allRooms).toHaveBeenCalledTimes(1);
    expect(reapedSockets(client)).toEqual(['s-dead']);

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  // The guard has to compare the two oracles, not test "more than just me":
  // allRooms() resolves after numSub-1 replies without learning WHICH nodes
  // answered, so on three nodes with one peer's subscriber mid-reconnect it
  // returns the other peer's rooms plus our own and calls that complete.
  it('refuses a snapshot that cannot include every live peer (3 nodes, adapter sees 2)', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-on-silent-peer': 'u-a' });
    vi.mocked(client.scanIterator).mockImplementation(async function* () {
      yield ['node:alive:hb-node-1', 'node:alive:peer-x', 'node:alive:peer-y'];
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const io = ioWithAdapter(['s-somewhere-else'], 2);
    const db = makeDb();
    const result = await mod.clearPresenceState(db, io);

    expect(result).toEqual({ skipped: true, offlineUserIds: [] });
    expect(io._allRooms).not.toHaveBeenCalled();
    expect(client.eval).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();

    warn.mockRestore();
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  // The deferred retry of a refused sweep fires after server.listen(), once
  // the corpse heartbeat it waited out has expired — so the node now reads as
  // sole, and re-deriving the mode from the heartbeats would select the full
  // wipe against every client that connected in the meantime.
  it('allowFullWipe:false takes the scoped path as the sole node and spares connected sockets', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-ghost': 'u-ghost', 's-live': 'u-live' });
    // No peers: only our own heartbeat
    vi.mocked(client.scanIterator).mockImplementation(async function* () {
      yield ['node:alive:hb-node-1'];
    });
    offlineByLua(client, { 's-ghost': 'u-ghost', 's-live': 'u-live' });
    vi.mocked(client.sMembers).mockClear();
    vi.mocked(client.del).mockClear();

    // Sole node after listen(): the adapter answers with its own rooms, which
    // IS the cluster's liveness set now. serverCount = 1 must not refuse it —
    // there is no peer whose rooms could be missing.
    const io = ioWithAdapter(['s-live', 'user:u-live'], 1);
    const db = makeDb();
    const result = await mod.clearPresenceState(db, io, { allowFullWipe: false });

    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-ghost'] });
    expect(io._allRooms).toHaveBeenCalledTimes(1);
    expect(reapedSockets(client)).toEqual(['s-ghost']);
    // No global wipe, and the DB reset is scoped to the reaped users
    expect(client.del).not.toHaveBeenCalledWith(['online_users', 'socket:users']);
    expect(client.sMembers).not.toHaveBeenCalledWith('online_users');
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { status: 'online', id: { in: ['u-ghost'] } },
      data: { status: 'offline' },
    });
    expect(db.user.updateMany).not.toHaveBeenCalledWith({ where: { status: 'online' }, data: { status: 'offline' } });

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('puts a user back ONLINE whose new socket registered between the reap decision and the column write', async () => {
    // Two steps: the Lua "last socket" decision, then the DB write. A page
    // reload that registers in between is online in Redis and would be offline
    // in the column (its own connect wrote while the row still read online, a
    // no-op) — and announced offline by the reaper.
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-old': 'u-reload', 's-dead': 'u-dead' });
    offlineByLua(client, { 's-old': 'u-reload', 's-dead': 'u-dead' });
    vi.mocked(client.sIsMember).mockImplementation(async (_key, member) => (member === 'u-reload' ? 1 : 0));

    const io = ioWithAdapter([], 2);
    const db = makeDb();
    const result = await mod.clearPresenceState(db, io);

    expect(db.user.updateMany).toHaveBeenNthCalledWith(1, {
      where: { status: 'online', id: { in: ['u-reload', 'u-dead'] } },
      data: { status: 'offline' },
    });
    expect(db.user.updateMany).toHaveBeenNthCalledWith(2, {
      where: { status: 'offline', id: { in: ['u-reload'] } },
      data: { status: 'online' },
    });
    // Not reported: nobody must be told they went offline
    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-dead'] });

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.sIsMember).mockReset();
    vi.mocked(client.sIsMember).mockResolvedValue(1);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('requireSnapshot: skips the scoped reap when the adapter cannot give one snapshot (never a per-socket walk)', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-dead': 'u-dead' });
    offlineByLua(client, { 's-dead': 'u-dead' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // An io without an adapter snapshot: the boot sweep walks it socket by
    // socket, the periodic reaper must not
    const io = { in: vi.fn(() => ({ fetchSockets: vi.fn().mockResolvedValue([]) })) };
    const db = makeDb();
    const result = await mod.clearPresenceState(db, io, { allowFullWipe: false, requireSnapshot: true });

    expect(result).toEqual({ skipped: true, offlineUserIds: [] });
    expect(io.in).not.toHaveBeenCalled();
    expect(client.eval).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();

    warn.mockRestore();
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  // ── reconcileColumn: ghosts the socket walk cannot see ────────────────────

  it('reconcileColumn: a user the DB column calls online with no live socket is taken offline and reported', async () => {
    // A disconnect handler that threw after its Lua step, or a boot sweep
    // whose broadcast never went out: Redis is clean, the column is not, and
    // socket:users has nothing for the walk to find
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-live': 'u-live' });
    offlineByLua(client, {});
    ghostsByLua(client);
    vi.mocked(client.sMembers).mockImplementation(async (key: string) => (key === 'online_users' ? ['u-live'] : []));

    const io = ioWithAdapter(['s-live'], 2);
    const db = makeDb(['u-live', 'u-column-ghost']);
    const result = await mod.clearPresenceState(db, io, { allowFullWipe: false, reconcileColumn: true });

    expect(db.user.findMany).toHaveBeenCalledWith({ where: { status: 'online' }, select: { id: true } });
    // One atomic Lua step per ghost (never a DEL + SREM pipeline), over the
    // same keys as the socket step
    expect(ghostClears(client)).toEqual(['u-column-ghost']);
    expect(client.eval).toHaveBeenCalledWith(expect.stringContaining('smembers'), {
      keys: ['socket:users', 'online_users'],
      arguments: ['u-column-ghost', 'user:sockets:'],
    });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { status: 'online', id: { in: ['u-column-ghost'] } },
      data: { status: 'offline' },
    });
    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-column-ghost'] });
    // The live user, found through their socket, is never asked about

    vi.mocked(client.sMembers).mockReset();
    vi.mocked(client.sMembers).mockResolvedValue([]);
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.sIsMember).mockReset();
    vi.mocked(client.sIsMember).mockResolvedValue(1);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('reconcileColumn: a user in online_users whose socket set holds ids socket:users never learnt of is a ghost too', async () => {
    // What the pre-atomic registration could leave: a socket in
    // user:sockets with no socket:users entry, so the user can never read as
    // fully offline through the walk
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, {});
    offlineByLua(client, {});
    ghostsByLua(client);
    vi.mocked(client.sMembers).mockImplementation(async (key: string) => (key === 'online_users' ? ['u-orphan'] : []));

    const result = await mod.clearPresenceState(makeDb(), ioWithAdapter([], 2), { allowFullWipe: false, reconcileColumn: true });

    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-orphan'] });
    expect(ghostClears(client)).toEqual(['u-orphan']);

    vi.mocked(client.sMembers).mockReset();
    vi.mocked(client.sMembers).mockResolvedValue([]);
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.sIsMember).mockReset();
    vi.mocked(client.sIsMember).mockResolvedValue(1);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('reconcileColumn: a candidate whose socket REGISTERS while the sweep runs is neither cleared nor reported — the Lua step sees the registration', async () => {
    // The column still says online (a lost offline write) and the user is
    // reconnecting: their registration lands after this sweep read the hash
    // (empty) and before it acts. The old DEL + SREM pipeline wiped the fresh
    // socket set and announced a connected user offline; the atomic step finds
    // their socket mapped in socket:users and refuses.
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, {});
    offlineByLua(client, {});
    ghostsByLua(client, ['u-racer']);

    const db = makeDb(['u-racer', 'u-ghost']);
    const result = await mod.clearPresenceState(db, ioWithAdapter([], 2), { allowFullWipe: false, reconcileColumn: true });

    // Both were candidates and both were asked; only the true ghost was cleared
    expect(ghostClears(client)).toEqual(['u-racer', 'u-ghost']);
    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-ghost'] });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { status: 'online', id: { in: ['u-ghost'] } },
      data: { status: 'offline' },
    });
    // Nothing outside the script touches a candidate's set
    for (const chain of vi.mocked(client.multi).mock.results.map((r) => r.value as Record<string, ReturnType<typeof vi.fn>>)) {
      expect(chain.del).not.toHaveBeenCalledWith('user:sockets:u-racer');
      expect(chain.sRem).not.toHaveBeenCalledWith('online_users', 'u-racer');
    }

    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.sIsMember).mockReset();
    vi.mocked(client.sIsMember).mockResolvedValue(1);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('reconcileColumn: each ghost\'s step is its own try/catch — one that throws is left for the next tick, the others are still cleared and reported', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, {});
    offlineByLua(client, {});
    ghostsByLua(client);
    const ghostImpl = vi.mocked(client.eval).getMockImplementation()!;
    vi.mocked(client.eval).mockImplementation((async (script: unknown, opts: { arguments: string[] }) => {
      if (isGhostClear(script) && opts.arguments[0] === 'u-broken') throw new Error('redis hiccup');
      return ghostImpl(script as never, opts as never);
    }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const db = makeDb(['u-broken', 'u-ghost']);
    const result = await mod.clearPresenceState(db, ioWithAdapter([], 2), { allowFullWipe: false, reconcileColumn: true });

    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-ghost'] });
    expect(warn).toHaveBeenCalledWith('[Presence] Could not clear ghost user', 'u-broken', '(next tick):', 'redis hiccup');

    warn.mockRestore();
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.sIsMember).mockReset();
    vi.mocked(client.sIsMember).mockResolvedValue(1);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('reconcileColumn: reads the user candidates BEFORE socket:users, so a user registering in between is never a ghost', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, {});
    const order: string[] = [];
    const db = makeDb();
    db.user.findMany.mockImplementation(async () => { order.push('column'); return []; });
    vi.mocked(client.sMembers).mockImplementation(async (key: string) => { if (key === 'online_users') order.push('online_users'); return []; });
    vi.mocked(client.hGetAll).mockImplementation(async () => { order.push('hash'); return {}; });

    await mod.clearPresenceState(db, ioWithAdapter([], 2), { allowFullWipe: false, reconcileColumn: true });

    expect(order.indexOf('column')).toBeLessThan(order.indexOf('hash'));
    expect(order.indexOf('online_users')).toBeLessThan(order.indexOf('hash'));

    vi.mocked(client.sMembers).mockReset();
    vi.mocked(client.sMembers).mockResolvedValue([]);
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.hGetAll).mockReset();
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('without reconcileColumn the column is never read (the boot and shutdown sweeps)', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, {});
    const db = makeDb(['u-column-ghost']);

    const result = await mod.clearPresenceState(db, ioWithAdapter([], 2));

    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: false, offlineUserIds: [] });

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('a dead socket whose Lua step throws does not cost the others their column write and report', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-bad': 'u-bad', 's-dead': 'u-dead' });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockImplementation((async (_script: unknown, opts: { arguments: string[] }) => {
      if (opts.arguments[0] === 's-bad') throw new Error('LOADING');
      return ['u-dead', 1];
    }) as never);
    vi.mocked(client.sIsMember).mockResolvedValue(0);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const db = makeDb();
    const result = await mod.clearPresenceState(db, ioWithAdapter([], 2));

    expect(result).toEqual({ skipped: false, offlineUserIds: ['u-dead'] });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { status: 'online', id: { in: ['u-dead'] } },
      data: { status: 'offline' },
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unregister'), 's-bad', expect.anything(), 'LOADING');

    warn.mockRestore();
    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.sIsMember).mockReset();
    vi.mocked(client.sIsMember).mockResolvedValue(1);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('reads socket:users BEFORE snapshotting liveness', async () => {
    // Snapshot first and a socket that connects between the two is absent from
    // the snapshot but present in the hash — reaped while its user is online.
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, {});

    const order: string[] = [];
    vi.mocked(client.hGetAll).mockImplementation(async () => { order.push('hash'); return {}; });
    const io = ioWithAdapter([]);
    io._allRooms.mockImplementation(async () => { order.push('snapshot'); return new Set<string>(); });

    await mod.clearPresenceState(makeDb(), io);

    expect(order).toEqual(['hash', 'snapshot']);

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.hGetAll).mockReset();
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });

  it('falls back to per-socket lookups when the adapter cannot answer at all', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    await peersAliveWith(client, { 's-dead': 'u-dead' });
    offlineByLua(client, { 's-dead': 'u-dead' });

    const io = { in: vi.fn(() => ({ fetchSockets: vi.fn().mockResolvedValue([]) })) };
    await mod.clearPresenceState(makeDb(), io);

    expect(io.in).toHaveBeenCalledWith('s-dead');
    expect(reapedSockets(client)).toEqual(['s-dead']);

    // eslint-disable-next-line require-yield
    vi.mocked(client.scanIterator).mockImplementation(async function* () { /* none */ });
    vi.mocked(client.eval).mockReset();
    vi.mocked(client.eval).mockResolvedValue(null);
    vi.mocked(client.hGetAll).mockResolvedValue({});
  });
});

// ─── Presence registration: one atomic step each way ────────────────────────
// The old command-by-command versions could be interleaved by the same user's
// other socket and left partial state behind: a socket in `user:sockets` that
// `socket:users` never learnt of can never be unregistered, so its user reads
// as online until the next boot sweep.

describe('utils/redis — setUserOnline / setUserOffline are atomic', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('setUserOnline writes the three presence keys in ONE transaction', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    vi.mocked(client.multi).mockClear();

    await mod.setUserOnline('u-1', 's-1');

    expect(client.multi).toHaveBeenCalledTimes(1);
    const chain = vi.mocked(client.multi).mock.results[0].value as Record<string, ReturnType<typeof vi.fn>>;
    expect(chain.sAdd).toHaveBeenCalledWith('user:sockets:u-1', 's-1');
    expect(chain.hSet).toHaveBeenCalledWith('socket:users', 's-1', 'u-1');
    expect(chain.sAdd).toHaveBeenCalledWith('online_users', 'u-1');
    expect(chain.exec).toHaveBeenCalledTimes(1);
    // Nothing written outside the transaction
    expect(client.sAdd).not.toHaveBeenCalled();
    expect(client.hSet).not.toHaveBeenCalled();
  });

  it('setUserOffline is one Lua step keyed on the socket, answering the user and whether they are fully offline', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    vi.mocked(client.eval).mockResolvedValueOnce(['u-1', 1] as never);

    const result = await mod.setUserOffline('s-1');

    expect(result).toEqual({ userId: 'u-1', fullyOffline: true });
    expect(client.eval).toHaveBeenCalledTimes(1);
    const [script, opts] = vi.mocked(client.eval).mock.calls[0] as [string, { keys: string[]; arguments: string[] }];
    expect(opts).toEqual({ keys: ['socket:users', 'online_users'], arguments: ['s-1', 'user:sockets:'] });
    // The decision and the writes are in the script, never separate commands
    expect(script).toMatch(/hget/);
    expect(script).toMatch(/scard/);
    expect(client.hGet).not.toHaveBeenCalled();
    expect(client.sCard).not.toHaveBeenCalled();
    expect(client.hDel).not.toHaveBeenCalled();
  });

  it('setUserOffline reports a user with sockets left as NOT fully offline', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    vi.mocked(client.eval).mockResolvedValueOnce(['u-1', 0] as never);

    await expect(mod.setUserOffline('s-2')).resolves.toEqual({ userId: 'u-1', fullyOffline: false });
  });

  it('setUserOffline answers undefined for a socket that was never registered', async () => {
    const mod = await import('../../utils/redis');
    await mod.initRedis();
    const client = mod.getRedis();
    vi.mocked(client.eval).mockResolvedValueOnce(null as never);

    await expect(mod.setUserOffline('s-unknown')).resolves.toBeUndefined();
  });
});
