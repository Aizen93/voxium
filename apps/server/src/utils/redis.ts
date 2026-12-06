import { createClient, type RedisClientType, type RedisFunctions, type RedisModules, type RedisScripts } from 'redis';
import type { RedisClientOptions } from 'redis';
import crypto from 'crypto';
import { describeCaughtError } from './loggableError';

/** Unique identifier for this server node (for multi-node coordination). */
let _nodeId: string | null = null;
export function NODE_ID(): string {
  if (!_nodeId) {
    _nodeId = process.env.NODE_ID || crypto.randomUUID().slice(0, 8);
  }
  return _nodeId;
}

let redisClient: RedisClientType;
let redisPub: RedisClientType;
let redisSub: RedisClientType;
let redisConfigSub: RedisClientType;

/** Shared socket options for all Redis clients — exponential backoff, keepalive, timeout. */
const REDIS_SOCKET_OPTIONS: NonNullable<RedisClientOptions<RedisModules, RedisFunctions, RedisScripts>['socket']> = {
  reconnectStrategy: (retries: number) => Math.min(retries * 50, 2000),
  keepAlive: true,
  keepAliveInitialDelay: 5000,
  connectTimeout: 10000,
};

/**
 * The options every Redis client of the server is made with (the pub/sub
 * duplicates inherit them). Three of them state what major 5 of the client
 * did by default and major 6 changed, so what the server does while Redis is
 * away is the same under both:
 *  - `commandOptions.timeout` undefined: a command issued while the
 *    connection is down waits for the reconnect. By default major 6 rejects
 *    it after 5 s, unsent. The few calls that must not wait bound themselves
 *    (the statistics cache, the visibility resync's publish); the rest wait,
 *    as they did.
 *  - `maintNotifications` 'disabled': a connection's hand-shake sends no
 *    maintenance-notification command. By default major 6 sends one, and
 *    resolves the host's address for it; the server uses neither.
 *  - `socket.keepAliveInitialDelay` 5000: the first keep-alive probe of an
 *    idle connection (a subscriber's above all) goes out after 5 s. Major 6
 *    waits 30 s by default.
 * The wire protocol is the client's own default (RESP3 since major 6).
 */
export function redisClientOptions(url: string): RedisClientOptions<RedisModules, RedisFunctions, RedisScripts> {
  return {
    url,
    socket: REDIS_SOCKET_OPTIONS,
    commandOptions: { timeout: undefined },
    maintNotifications: 'disabled',
  };
}

export async function initRedis(): Promise<RedisClientType> {
  const url = process.env.REDIS_URL || 'redis://localhost:6379';

  redisClient = createClient(redisClientOptions(url));
  redisClient.on('error', (err) => console.error('[Redis] Error:', describeCaughtError(err)));
  await redisClient.connect();

  // Dedicated pub/sub pair for Socket.IO Redis adapter
  redisPub = redisClient.duplicate();
  redisSub = redisClient.duplicate();
  // Separate subscriber for config propagation (feature flags, rate limits)
  redisConfigSub = redisClient.duplicate();
  redisPub.on('error', (err) => console.error('[Redis:pub] Error:', describeCaughtError(err)));
  redisSub.on('error', (err) => console.error('[Redis:sub] Error:', describeCaughtError(err)));
  redisConfigSub.on('error', (err) => console.error('[Redis:configSub] Error:', describeCaughtError(err)));
  await Promise.all([redisPub.connect(), redisSub.connect(), redisConfigSub.connect()]);

  return redisClient;
}

export function getRedis(): RedisClientType {
  if (!redisClient) {
    throw new Error('Redis not initialized. Call initRedis() first.');
  }
  return redisClient;
}

/** Returns the dedicated pub/sub client pair for Socket.IO Redis adapter. */
export function getRedisPubSub(): { pub: RedisClientType; sub: RedisClientType } {
  if (!redisPub || !redisSub) {
    throw new Error('Redis not initialized. Call initRedis() first.');
  }
  return { pub: redisPub, sub: redisSub };
}

/** Returns the config subscriber for cross-node config propagation. */
export function getRedisConfigSub(): RedisClientType {
  if (!redisConfigSub) {
    throw new Error('Redis not initialized. Call initRedis() first.');
  }
  return redisConfigSub;
}

// ─── Node liveness heartbeat (multi-node) ────────────────────────────────────
// Each node maintains `node:alive:{NODE_ID}` with a short TTL. Peers use it to
// decide whether another node's state (voice mirrors, etc.) is live or reapable.
// When several instances run (horizontal scaling), boot/periodic cleanup
// must NEVER assume it is the only node.

export const NODE_HEARTBEAT_TTL_S = 30;
const NODE_HEARTBEAT_INTERVAL_MS = 10_000;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/** How far under the heartbeat's TTL this node still counts its last
 *  counted refresh as proof that its key lives (heartbeatProvablyFresh). */
export const HEARTBEAT_FRESH_MARGIN_MS = 5_000;
/**
 * The longest a refresh's reply may take, from its issue, for the refresh to
 * count. A command issued while Redis is away waits in the client's queue and
 * succeeds at the reconnect: such a refresh is answered late, and the key may
 * have expired during the outage (a peer may have seen this node dead and
 * reaped its channels then), so it does not count, however recent its issue.
 * Far above a healthy round trip (milliseconds), and short, because a refresh
 * issued less than this before a reconnect still counts (the limit of the
 * rule). A refresh that does not count costs nothing while the next one is
 * prompt: two refresh intervals fit in the fresh window. No longer than
 * HEARTBEAT_FRESH_MARGIN_MS.
 */
export const HEARTBEAT_PROMPT_REPLY_MS = 1_000;
/** When the last refresh that counted (answered within
 *  HEARTBEAT_PROMPT_REPLY_MS) was ISSUED, on a monotonic clock: the key it
 *  wrote lives at least the TTL from then. */
let lastHeartbeatIssuedAt: number | null = null;

function heartbeatKey(nodeId: string): string {
  return `node:alive:${nodeId}`;
}

/** Write this node's liveness key, recording the refresh once it succeeded,
 *  when its reply came back promptly. */
function writeHeartbeat(redis: RedisClientType, key: string): Promise<void> {
  const issuedAt = performance.now();
  return redis.set(key, String(Date.now()), { EX: NODE_HEARTBEAT_TTL_S }).then(() => {
    if (performance.now() - issuedAt > HEARTBEAT_PROMPT_REPLY_MS) return;
    if (lastHeartbeatIssuedAt === null || issuedAt > lastHeartbeatIssuedAt) lastHeartbeatIssuedAt = issuedAt;
  });
}

/**
 * Whether this node's liveness key provably lives, with the margin to spare:
 * the last refresh that counted (one answered within
 * HEARTBEAT_PROMPT_REPLY_MS of its issue) was issued less than the TTL, minus
 * HEARTBEAT_FRESH_MARGIN_MS, ago; while it reads true, a peer that looks sees
 * this node alive. It says nothing of the time before that refresh: after an
 * outage that let the key expire, it reads true again from the first prompt
 * refresh, although a peer may have seen this node dead and reaped its
 * channels meanwhile. Those are ended here by the ownership check
 * (voiceCluster.ts) or by a write the fence refuses. When the connection was
 * merely away, the check's read issued during the outage waits in the queue
 * and is answered at the reconnect ahead of any refresh issued after it.
 * When the connection was held open with nothing coming back until the
 * client gave it up, that read is rejected instead, and the next one can be
 * issued after the reconnect, after the first prompt refresh: the node then
 * reads fresh for up to one check interval (OWNERSHIP_CHECK_INTERVAL_MS)
 * before it learns of the loss. A refresh issued less than
 * HEARTBEAT_PROMPT_REPLY_MS before a reconnect still counts. False before
 * the first refresh counted and after the heartbeat stopped.
 */
export function heartbeatProvablyFresh(now: number = performance.now()): boolean {
  return lastHeartbeatIssuedAt !== null && now < lastHeartbeatIssuedAt + NODE_HEARTBEAT_TTL_S * 1000 - HEARTBEAT_FRESH_MARGIN_MS;
}

/** Start refreshing this node's liveness key. Call once, right after initRedis(). */
export async function startNodeHeartbeat(): Promise<void> {
  const redis = getRedis();
  const key = heartbeatKey(NODE_ID());
  await writeHeartbeat(redis, key);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    writeHeartbeat(redis, key)
      .catch((err) => console.warn('[Redis] Node heartbeat refresh failed:', describeCaughtError(err)));
  }, NODE_HEARTBEAT_INTERVAL_MS);
  // Don't keep the process alive just for the heartbeat
  heartbeatTimer.unref?.();
}

/** Stop the heartbeat and delete the liveness key (graceful shutdown) so peers
 *  reap this node's state promptly instead of waiting out the TTL. */
export async function stopNodeHeartbeat(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  lastHeartbeatIssuedAt = null;
  await getRedis().del(heartbeatKey(NODE_ID()))
    .catch((err) => console.warn('[Redis] Node heartbeat delete failed:', describeCaughtError(err)));
}

/** True if the given node currently holds a live heartbeat. */
export async function isNodeAlive(nodeId: string): Promise<boolean> {
  return (await getRedis().exists(heartbeatKey(nodeId))) === 1;
}

/** How many nodes hold a live heartbeat, split by self vs peers. `total` may
 *  exclude this node at boot, before `startNodeHeartbeat` has written its key —
 *  which is why callers that need "is there anyone else" read `peers`. */
export async function liveNodeCounts(): Promise<{ total: number; peers: number }> {
  const redis = getRedis();
  const self = heartbeatKey(NODE_ID());
  let total = 0;
  let peers = 0;
  for await (const batch of redis.scanIterator({ MATCH: 'node:alive:*', COUNT: 100 })) {
    for (const key of batch) {
      total++;
      if (key !== self) peers++;
    }
  }
  return { total, peers };
}

/** True if any node OTHER than this one holds a live heartbeat. */
export async function anyOtherNodeAlive(): Promise<boolean> {
  return (await liveNodeCounts()).peers > 0;
}

// ─── Presence helpers (multi-node safe: 1 user → many sockets) ──────────────
//
// Three keys describe who is connected: `user:sockets:{userId}` (the user's
// live socket ids, on every node), `socket:users` (socket id → user id) and
// `online_users`. They are written and unwound ATOMICALLY: the old
// command-by-command versions could be interleaved by the same user's other
// socket, and a partial write left a socket the unregister could never find —
// a user who then read as online until the next boot sweep.

/** Register a socket for a user. One transaction: all three keys or none. */
export async function setUserOnline(userId: string, socketId: string): Promise<void> {
  const redis = getRedis();
  await redis.multi()
    .sAdd(`user:sockets:${userId}`, socketId)
    .hSet('socket:users', socketId, userId)
    .sAdd('online_users', userId)
    .exec();
}

// Unregister a socket and decide, in the SAME atomic step, whether its user
// has any socket left. Read-then-write in separate commands let a concurrent
// registration slip between the SCARD and the DEL: the newly registered socket
// was wiped with the set and its user read as offline while connected.
const SET_USER_OFFLINE_LUA = `
local userId = redis.call('hget', KEYS[1], ARGV[1])
if not userId then return nil end
redis.call('hdel', KEYS[1], ARGV[1])
local socketsKey = ARGV[2] .. userId
redis.call('srem', socketsKey, ARGV[1])
if redis.call('scard', socketsKey) == 0 then
  redis.call('srem', KEYS[2], userId)
  redis.call('del', socketsKey)
  return { userId, 1 }
end
return { userId, 0 }
`;

// Clear a user the column reconciliation found no live socket for — unless,
// in the SAME atomic step, a socket of theirs is mapped in socket:users. The
// reaper reads its candidates, then the hash, then takes the cluster snapshot:
// a registration that lands after the hash read is a connected user whose
// socket is in neither, and a DEL + SREM pipeline wiped it with the set and
// announced the user offline while they were connected. Answers 1 when the
// user was cleared, 0 when a registered socket of theirs was found (left to
// the ordinary disconnect path).
const CLEAR_GHOST_USER_LUA = `
local userId = ARGV[1]
local socketsKey = ARGV[2] .. userId
for _, sid in ipairs(redis.call('smembers', socketsKey)) do
  if redis.call('hget', KEYS[1], sid) == userId then return 0 end
end
redis.call('del', socketsKey)
redis.call('srem', KEYS[2], userId)
return 1
`;

export async function setUserOffline(socketId: string): Promise<{ userId: string; fullyOffline: boolean } | undefined> {
  const redis = getRedis();
  const result = await redis.eval(SET_USER_OFFLINE_LUA, {
    keys: ['socket:users', 'online_users'],
    arguments: [socketId, 'user:sockets:'],
  }) as [string, number] | null;
  if (!result || !Array.isArray(result) || typeof result[0] !== 'string') return undefined;
  return { userId: result[0], fullyOffline: Number(result[1]) === 1 };
}

export async function isUserOnline(userId: string): Promise<boolean> {
  const redis = getRedis();
  return Boolean(await redis.sIsMember('online_users', userId));
}

export async function getOnlineUsers(): Promise<string[]> {
  const redis = getRedis();
  return await redis.sMembers('online_users');
}

/** Get all socket IDs for a user across all nodes. */
export async function getUserSockets(userId: string): Promise<string[]> {
  const redis = getRedis();
  return await redis.sMembers(`user:sockets:${userId}`);
}

/** Minimal structural view of Socket.IO used for cluster-wide socket existence checks. */
export interface ClusterSocketLookup {
  in: (room: string) => { fetchSockets: () => Promise<unknown[]> };
  /** Adapter access for the batched liveness snapshot. Deliberately untyped
   *  beyond "an object": `allRooms` lives on the Redis adapter subclass, not
   *  on socket.io's base `Adapter`, so naming it here would make the real
   *  `Server` fail to satisfy this interface. Narrowed at the call site. */
  of?: (nsp: string) => { adapter: object };
}

/** True if the socket still exists ANYWHERE in the cluster (adapter-wide lookup).
 *  ONE socket per call — use `liveClusterSocketIds` for a sweep. */
export async function socketExistsInCluster(io: ClusterSocketLookup, socketId: string): Promise<boolean> {
  const sockets = await io.in(socketId).fetchSockets();
  return sockets.length > 0;
}

/**
 * Every live socket id in the cluster, in ONE adapter round trip.
 *
 * Every socket auto-joins a room named after its own id, so the adapter's
 * room list IS the liveness set (it also contains the named rooms — all of
 * which are prefixed `user:` / `server:` / `channel:` / `dm:` / `voice:`, so
 * they cannot be mistaken for a socket id).
 *
 * Returns null when the adapter cannot answer at all, so the caller can fall
 * back to the per-socket path. THROWS when the adapter is present but its
 * answer would be PARTIAL — a partial answer looks like "those sockets are
 * dead" and marks live users on a peer offline, so callers must skip the reap
 * rather than act on it. There are two ways to get a partial answer and only
 * one of them announces itself:
 *
 *  - the cluster request TIMES OUT — the adapter rejects, and that propagates;
 *  - the adapter decides there is no cluster to ask. `@socket.io/redis-adapter`
 *    resolves `allRooms()` with THIS NODE'S OWN rooms, silently and with no
 *    error, whenever `PUBSUB NUMSUB` on its request channel reports <= 1
 *    subscriber. That is indistinguishable from a complete answer, and at boot
 *    — before `server.listen()` — this node's room set is EMPTY, so it reads as
 *    "every socket in the cluster is dead". The callers would then mark every
 *    connected user offline and hang up every live DM call in the cluster.
 *
 * `peerCount` is what the heartbeats say. The adapter must see at least this
 * node PLUS every node that holds a heartbeat, or the two oracles disagree —
 * the heartbeat lives on the data connection, `serverCount()` on the
 * subscriber one, and a Redis failover or a reconnecting subscriber drops the
 * latter while the former is still fresh. The comparison is against the peer
 * count, not against "more than just me": `allRooms()` resolves as soon as
 * `numSub - 1` replies arrive and never learns WHICH nodes answered, so on a
 * 3-node cluster with one peer's subscriber down it returns the other peer's
 * rooms plus our own and calls that complete — every socket on the silent peer
 * reads as dead. Refusing costs one deferred boot sweep (a hard-killed peer's
 * heartbeat lingers up to its TTL, which the caller's retry waits out);
 * trusting it costs the cluster.
 */
export async function liveClusterSocketIds(
  io: ClusterSocketLookup,
  peerCount = 0,
): Promise<Set<string> | null> {
  const adapter = io.of?.('/')?.adapter as {
    allRooms?: () => Promise<Set<string>>;
    serverCount?: () => Promise<number>;
  } | undefined;
  if (typeof adapter?.allRooms !== 'function') return null;

  if (peerCount > 0 && typeof adapter.serverCount === 'function') {
    const seen = await adapter.serverCount();
    if (seen < peerCount + 1) {
      throw new Error(
        `adapter sees ${seen} server(s) but ${peerCount} peer heartbeat(s) are live — `
        + 'the snapshot would be missing at least one live node\'s rooms',
      );
    }
  }
  return await adapter.allRooms();
}

/**
 * Options shared by the boot/shutdown sweeps.
 *
 * `allowFullWipe` (default true) is what makes the sole-node branch safe to
 * run: it assumes EVERY socket is dead, which is true exactly once — before
 * `server.listen()`, or after shutdown has disconnected everything. A sweep
 * that runs while this node is serving clients — the deferred retry of a
 * refused boot sweep — must pass `false` and take the scoped path regardless
 * of the peer count. With no peers alive the scoped path is still complete:
 * `allRooms()` on a sole node returns this node's own rooms, and by then that
 * IS the cluster's liveness set. The retry used to re-derive its mode from
 * the heartbeats, and a sole node whose predecessor's corpse heartbeat had
 * expired — the very case the retry exists for — wiped the presence and
 * DM-call state of every client that had connected since listen().
 */
export interface SweepOptions {
  allowFullWipe?: boolean;
  /**
   * Skip the scoped reap when the adapter cannot give ONE cluster snapshot
   * (`liveClusterSocketIds` answers null: a hand-rolled io without
   * `allRooms`). The periodic reaper passes it: a sweep that runs every
   * minute must never walk `socket:users` with a `fetchSockets()` per entry.
   * The boot and shutdown sweeps keep the per-socket fallback.
   */
  requireSnapshot?: boolean;
  /**
   * Also reconcile the USERS, not only the sockets: a user the DB column or
   * `online_users` says is online while no live socket is registered for
   * them is taken offline too. That is the ghost the socket walk cannot see —
   * a disconnect handler that threw after its Lua step (column still online),
   * a `user:sockets` set holding socket ids `socket:users` never learnt of
   * (the pre-atomic code could leave one), a boot sweep whose broadcast never
   * went out. The periodic reaper passes it.
   */
  reconcileColumn?: boolean;
}

/** The slice of the Prisma client the presence sweeps read and write. */
export interface PresenceSweepDb {
  user: {
    updateMany: (args: { where: { status: string; id?: { in: string[] } }; data: { status: string } }) => Promise<unknown>;
    findMany: (args: { where: { status: string }; select: { id: true } }) => Promise<Array<{ id: string }>>;
  };
}

/**
 * What a presence sweep did. `offlineUserIds` names the users the scoped reap
 * took fully offline (their last stale socket went), so a caller that runs
 * while serving — the periodic reaper — can tell their contacts with
 * `presence:update`; the full wipe runs only when nobody is connected to hear
 * it and reports none.
 */
export interface PresenceSweepResult {
  skipped: boolean;
  offlineUserIds: string[];
}

/**
 * Clear stale presence state from Redis and reset affected DB user statuses.
 * Called on server startup (crash/redeploy leftovers), on shutdown, and every
 * minute while serving (utils/presenceReaper.ts).
 *
 * Multi-node aware: when several instances run, wiping ALL presence
 * would mark every user on the peer nodes offline. When another node is alive
 * (heartbeat present) and an `io` is provided, only sockets that no longer
 * exist anywhere in the cluster are reaped. The full wipe is used only when
 * this is the sole node (single-node semantics — every socket is dead anyway).
 */
export async function clearPresenceState(
  db: PresenceSweepDb,
  io?: ClusterSocketLookup,
  { allowFullWipe = true, requireSnapshot = false, reconcileColumn = false }: SweepOptions = {},
): Promise<PresenceSweepResult> {
  const redis = getRedis();

  const { peers } = io ? await liveNodeCounts() : { peers: 0 };
  if (io && (peers > 0 || !allowFullWipe)) {
    // Scoped reap: drop only cluster-wide-dead sockets; peers' users stay online.
    //
    // ONE adapter snapshot, not one cluster round trip per entry. `socket:users`
    // is the GLOBAL hash, so the old loop probed every LIVE socket on every peer
    // too — just to `continue`. After a crash or redeploy that is tens of
    // thousands of serial 2-round-trip lookups before server.listen(), and an
    // unresponsive peer made each one sit out the adapter's full 5s timeout.
    // ORDER MATTERS: read the candidate list FIRST, take the snapshot AFTER.
    // The reverse leaves a window where a socket that connects between the two
    // is absent from the snapshot but present in the hash — and gets reaped
    // while its user is connected. Snapshotting last makes the liveness view
    // strictly newer than every candidate in it, which is the safe direction.
    //
    // The USER candidates of the column reconciliation come first of all, for
    // the same reason one level up: a user who registers between this read
    // and the hash read is in the hash (live) and absent from these (never a
    // ghost); one who registers after both is absent from both.
    let userCandidates: Set<string> | null = null;
    if (reconcileColumn) {
      const [columnOnline, redisOnline] = await Promise.all([
        db.user.findMany({ where: { status: 'online' }, select: { id: true } }),
        redis.sMembers('online_users'),
      ]);
      userCandidates = new Set([...columnOnline.map((u) => u.id), ...redisOnline]);
    }
    const socketUsers = await redis.hGetAll('socket:users');

    let live: Set<string> | null;
    try {
      live = await liveClusterSocketIds(io, peers);
    } catch (err) {
      // A partial snapshot — timed out, or an adapter that cannot see the
      // cluster it is being asked about. Acting on it would mark live users on
      // a peer offline, which is worse than leaving stale rows for the next
      // boot to clear.
      console.warn('[Presence] Cluster socket snapshot unusable — skipping the scoped reap:', describeCaughtError(err));
      return { skipped: true, offlineUserIds: [] };
    }
    if (live === null && requireSnapshot) {
      console.warn('[Presence] No cluster socket snapshot available — skipping the scoped reap');
      return { skipped: true, offlineUserIds: [] };
    }

    const fullyOffline: string[] = [];
    // Users with at least one socket the cluster still has
    const liveUsers = new Set<string>();
    for (const [socketId, userId] of Object.entries(socketUsers)) {
      let exists: boolean;
      if (live) {
        exists = live.has(socketId);
      } else {
        // Adapter without allRooms (a hand-rolled io): legacy per-socket path
        try {
          exists = await socketExistsInCluster(io, socketId);
        } catch (err) {
          console.warn('[Presence] Cluster socket lookup failed, skipping reap for', socketId, describeCaughtError(err));
          liveUsers.add(userId); // unknown: never reconciled as a ghost either
          continue;
        }
      }
      if (exists) {
        liveUsers.add(userId);
        continue;
      }
      // Each socket on its own: the Lua step removes the socket's Redis state
      // the moment it runs, so a throw further down the loop must never lose
      // the users already collected (their column write and broadcast would
      // be gone for good — no later tick can find a socket that is no longer
      // registered)
      try {
        const result = await setUserOffline(socketId);
        if (result?.fullyOffline) fullyOffline.push(result.userId);
      } catch (err) {
        console.warn('[Presence] Could not unregister dead socket', socketId, '(next tick):', describeCaughtError(err));
      }
    }

    // The column reconciliation: a candidate with no live socket left is a
    // ghost, whatever Redis or the column still say about them
    if (userCandidates) {
      const ghosts = [...userCandidates].filter((id) => !liveUsers.has(id) && !fullyOffline.includes(id));
      for (const userId of ghosts) {
        // One atomic step per ghost, like the socket walk's: the clear is
        // REFUSED when a socket of theirs is registered by now — a connection
        // that landed after this sweep read the hash is in neither the hash
        // nor the snapshot, yet its user is online. Each on its own, so a
        // throw never loses the ghosts already cleared.
        try {
          const cleared = await redis.eval(CLEAR_GHOST_USER_LUA, {
            keys: ['socket:users', 'online_users'],
            arguments: [userId, 'user:sockets:'],
          });
          if (Number(cleared) === 1) fullyOffline.push(userId);
        } catch (err) {
          console.warn('[Presence] Could not clear ghost user', userId, '(next tick):', describeCaughtError(err));
        }
      }
    }

    let offlineUserIds = fullyOffline;
    if (fullyOffline.length > 0) {
      await db.user.updateMany({ where: { status: 'online', id: { in: fullyOffline } }, data: { status: 'offline' } });
      // The Lua decision and that write are two steps: a user whose new socket
      // registered between them is online in Redis and now offline in the
      // column — and their own connect wrote the column while it still read
      // online, a no-op. Look once more and put the column back; they are not
      // reported as reaped (nobody must be told they went offline).
      const back = new Set<string>();
      for (const userId of fullyOffline) {
        if (await isUserOnline(userId)) back.add(userId);
      }
      if (back.size > 0) {
        await db.user.updateMany({ where: { status: 'offline', id: { in: [...back] } }, data: { status: 'online' } });
        offlineUserIds = fullyOffline.filter((id) => !back.has(id));
      }
      console.log(`[Presence] Reaped ${offlineUserIds.length} stale user(s) (scoped, ${peers} peer(s) alive)`);
    }
    return { skipped: false, offlineUserIds };
  }

  // Sole node, before listen() or after shutdown: legacy full wipe.
  const staleUsers = await redis.sMembers('online_users');
  if (staleUsers.length > 0) {
    await redis.del(staleUsers.map((id) => `user:sockets:${id}`));
  }
  await redis.del(['online_users', 'socket:users']);
  await db.user.updateMany({ where: { status: 'online' }, data: { status: 'offline' } });
  return { skipped: false, offlineUserIds: [] };
}
