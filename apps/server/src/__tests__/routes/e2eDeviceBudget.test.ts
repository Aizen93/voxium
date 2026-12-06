import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import { e2eDeviceCanonical, e2eKeyCanonical, E2E_LIMITS } from '@voxium/shared';

// The device registration and the revoke, through the REAL router and the REAL
// limiter middlewares (routes/e2e.test.ts replaces the limiters by
// pass-throughs and cannot see a budget). Only the limiter's store is replaced:
// consume and reward count in a map, per bucket and key, with each bucket's own
// number of points.

// ─── Mocks ───────────────────────────────────────────────────────────────────

vi.mock('../../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    const userId = typeof req.headers['x-test-user'] === 'string' ? req.headers['x-test-user'] : 'user-1';
    req.user = { userId, username: 'alice', role: 'user', tokenVersion: 0, emailVerified: true };
    next();
  },
  requireVerifiedEmail: (_req: any, _res: any, next: any) => next(),
  requireConsent: (_req: any, _res: any, next: any) => next(),
}));

// A client object is all a limiter needs to be built; every command it would
// send goes through the two prototype spies below
vi.mock('../../utils/redis', () => ({
  getRedis: () => ({}),
  getRedisPubSub: () => ({}),
  getRedisConfigSub: () => ({}),
}));

vi.mock('../../utils/prisma', () => ({
  prisma: {
    e2EDevice: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    e2EOneTimeKey: { count: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn() },
    e2EDeviceRegistry: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    e2EMasterKey: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    e2EMasterTransfer: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn() },
    e2EKeyShare: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn() },
    e2EKeyBackup: { findUnique: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    e2EMessageKeyBackup: { count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn() },
    conversation: { findUnique: vi.fn(), findMany: vi.fn() },
    channel: { findUnique: vi.fn(), findMany: vi.fn() },
    channelMember: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    serverMember: { findUnique: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));

import { prisma } from '../../utils/prisma';
import { e2eRouter } from '../../routes/e2e';
import { errorHandler } from '../../middleware/errorHandler';
import { getAllRateLimits } from '../../middleware/rateLimiter';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const unpadded = (b64: string) => b64.replace(/=+$/, '');

/** A registration body that passes the route's real signature checks. */
function registration(userId: string, deviceId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const ed25519Key = unpadded(spki.subarray(spki.length - 32).toString('base64'));
  const curve25519Key = unpadded(randomBytes(32).toString('base64'));
  const signRaw = (message: string) =>
    unpadded(cryptoSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64'));
  const oneTimeKey = (keyId: string) => {
    const key = unpadded(randomBytes(32).toString('base64'));
    return { keyId, key, signature: signRaw(e2eKeyCanonical(userId, deviceId, curve25519Key, keyId, key)) };
  };
  return {
    deviceId,
    curve25519Key,
    ed25519Key,
    deviceSignature: signRaw(e2eDeviceCanonical(userId, deviceId, curve25519Key, ed25519Key)),
    oneTimeKeys: [oneTimeKey('AAAAAQ')],
    fallbackKey: oneTimeKey('AAAAAw'),
  };
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/e2e', e2eRouter);
  app.use(errorHandler);
  return app;
}

const LIMIT_SENTENCE = `Device limit reached (${E2E_LIMITS.MAX_DEVICES}) — revoke a device first`;
const TOO_MANY = { success: false, error: 'Too many requests. Please try again later.' };
const DEVICE = 'device-aaaa1111';

/** What the limiter's store holds: `<key prefix> <key>` to points consumed. */
let store: Map<string, number>;
/** Every point given back, as `<key prefix> <key>`. */
let rewards: string[];
/** Whether the revoke's locked read finds the device row. */
let deviceRowExists: boolean;
let serial = 0;

const consumed = (prefix: string, user = 'user-1') => store.get(`${prefix} ${user}`) ?? 0;
const pointsOf = (name: string) => getAllRateLimits().find((l) => l.name === name)!.points;

/** The account holds as many devices as it may: a new device is refused. */
function accountAtTheLimit(): void {
  vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);
}
/** The account has room: a new device is registered. */
function accountWithRoom(): void {
  vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES - 1);
}

const register = (app: express.Express, user = 'user-1') =>
  request(app).put('/api/v1/e2e/devices').set('x-test-user', user).send(registration(user, `device-new${serial++}`));
const revoke = (app: express.Express, user = 'user-1') =>
  request(app).delete(`/api/v1/e2e/devices/me/${DEVICE}`).set('x-test-user', user);

beforeEach(() => {
  store = new Map();
  rewards = [];
  deviceRowExists = true;
  vi.spyOn(RateLimiterRedis.prototype, 'consume').mockImplementation(async function (this: RateLimiterRedis, key) {
    const slot = `${this.keyPrefix} ${String(key)}`;
    const now = (store.get(slot) ?? 0) + 1;
    store.set(slot, now);
    if (now > this.points) throw new RateLimiterRes(0, 1_234_000, now);
    return new RateLimiterRes(this.points - now, 1_234_000, now) as never;
  });
  vi.spyOn(RateLimiterRedis.prototype, 'reward').mockImplementation(async function (this: RateLimiterRedis, key) {
    const slot = `${this.keyPrefix} ${String(key)}`;
    rewards.push(slot);
    store.set(slot, (store.get(slot) ?? 0) - 1);
    return new RateLimiterRes(0, 0, 0) as never;
  });

  for (const model of Object.values(prisma as unknown as Record<string, unknown>)) {
    if (typeof model === 'function') continue;
    for (const fn of Object.values(model as Record<string, ReturnType<typeof vi.fn>>)) fn.mockReset();
  }
  vi.mocked(prisma.$transaction).mockReset();
  vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => fn(prisma));
  vi.mocked(prisma.$queryRaw).mockReset();
  vi.mocked(prisma.$queryRaw).mockImplementation(((strings: string[], ...values: unknown[]) => {
    const sql = strings.join('?').replace(/\s+/g, ' ').trim();
    // the registration's lock on the caller's account row: the account exists
    if (sql === 'SELECT id FROM users WHERE id = ? FOR NO KEY UPDATE') return Promise.resolve([{ id: values[0] }]);
    // the locked read of one device row: a registration here is always a NEW
    // device (no row), the revoke finds DEVICE unless a test removed it
    if (sql.startsWith('SELECT id, curve25519_key, ed25519_key FROM e2e_devices WHERE user_id = ? AND device_id = ? FOR UPDATE')) {
      return Promise.resolve(values[1] === DEVICE && deviceRowExists ? [{ id: 'row-a', curve25519_key: 'c', ed25519_key: 'e' }] : []);
    }
    return Promise.resolve([]);
  }) as any);
  vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null as any);
  vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-new', updatedAt: new Date('2026-12-06T00:00:00Z') } as any);
  vi.mocked(prisma.e2EDeviceRegistry.upsert).mockResolvedValue({ userId: 'user-1', version: 3 } as any);
  vi.mocked(prisma.e2EDeviceRegistry.findUnique).mockResolvedValue({ version: 7 } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('the device budgets, through the real limiter', () => {
  it('registers three buckets per account: registrations, every registration request, revokes', () => {
    const byName = (name: string) => getAllRateLimits().find((l) => l.name === name);
    expect(byName('e2eDevice')).toMatchObject({ keyPrefix: 'rl:e2edev', points: 5, duration: 3600, blockDuration: 0, keyType: 'userId' });
    expect(byName('e2eDeviceAttempt')).toMatchObject({ keyPrefix: 'rl:e2edevtry', points: 30, duration: 600, blockDuration: 0, keyType: 'userId' });
    expect(byName('e2eDeviceRevoke')).toMatchObject({ keyPrefix: 'rl:e2erevoke', points: 10, duration: 3600, blockDuration: 0, keyType: 'userId' });
    // the revoke's default: every device an account holds and the
    // registrations of one hourly window
    expect(byName('e2eDeviceRevoke')!.points).toBe(E2E_LIMITS.MAX_DEVICES + byName('e2eDevice')!.points);
    // no prefix is the start of another bucket's key (`<prefix>:<key>`)
    const prefixes = getAllRateLimits().map((l) => `${l.keyPrefix}:`);
    for (const p of ['rl:e2edev:', 'rl:e2edevtry:', 'rl:e2erevoke:']) {
      expect(prefixes.filter((other) => other !== p && (other.startsWith(p) || p.startsWith(other))), p).toEqual([]);
    }
  });

  it('a device refused at the limit, opened again and again, spends neither the revoke nor the registration that follows it', async () => {
    const app = createApp();
    accountAtTheLimit();

    // more refusals than the hourly registration bucket has points
    const refusals = pointsOf('e2eDevice') + 1;
    for (let i = 0; i < refusals; i++) {
      const refused = await register(app);
      expect(refused.status, `refusal ${i + 1}`).toBe(409);
      // the answer the clients match, unchanged
      expect(refused.body).toEqual({ success: false, error: LIMIT_SENTENCE });
      expect(refused.headers['retry-after']).toBeUndefined();
    }
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    // every refusal gave its hourly point back and kept its attempt
    expect(consumed('rl:e2edev')).toBe(0);
    expect(rewards).toEqual(Array.from({ length: refusals }, () => 'rl:e2edev user-1'));
    expect(consumed('rl:e2edevtry')).toBe(refusals);

    // the way out: a device is removed...
    const removed = await revoke(app);
    expect(removed.status).toBe(200);
    expect(removed.body.data).toMatchObject({ revoked: true, deviceId: DEVICE });
    expect(consumed('rl:e2erevoke')).toBe(1);

    // ...and the refused device registers
    accountWithRoom();
    const registered = await register(app);
    expect(registered.status).toBe(201);
    expect(registered.body.data.registered).toBe(true);
    expect(consumed('rl:e2edev')).toBe(1);
  });

  it('a registration that is not refused at the limit keeps its charge: the hour has five', async () => {
    const app = createApp();
    accountWithRoom();

    for (let i = 0; i < pointsOf('e2eDevice'); i++) {
      expect((await register(app)).status, `registration ${i + 1}`).toBe(201);
    }
    expect(rewards).toEqual([]);

    const sixth = await register(app);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toEqual(TOO_MANY);
    expect(sixth.headers['retry-after']).toBe('1234');
    expect(prisma.e2EDevice.upsert).toHaveBeenCalledTimes(pointsOf('e2eDevice'));
    // the refused request added nothing: the five registrations are what the
    // bucket holds
    expect(consumed('rl:e2edev')).toBe(pointsOf('e2eDevice'));

    // also when the account is at the limit by then: the hourly bucket answers
    // before the route, and the five stay counted
    accountAtTheLimit();
    expect((await register(app)).status).toBe(429);
    expect(consumed('rl:e2edev')).toBe(pointsOf('e2eDevice'));
    // the only points given back are the two refused consumes' own
    expect(rewards).toEqual(['rl:e2edev user-1', 'rl:e2edev user-1']);

    // the revoke is untouched by any of it
    expect((await revoke(app)).status).toBe(200);
  });

  it('refused registrations sent at the same moment leave the hour whole for the one that follows a removal', async () => {
    const app = createApp();
    accountAtTheLimit();

    // Twice the hourly bucket's points, all in flight together: each one that
    // reaches the route waits at its transaction until every request has been
    // counted by the hourly bucket, so half are answered by that bucket
    const total = 2 * pointsOf('e2eDevice');
    // ten requests each start a server: a loaded machine needs more than the default second
    const WAIT = { timeout: 5000 };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => { await held; return fn(prisma); });
    const sent = Array.from({ length: total }, () => register(app).then((res) => res.status));
    await vi.waitFor(() => expect(consumed('rl:e2edevtry')).toBe(total), WAIT);
    // five wait in the route, charged; the five the bucket refused are not
    await vi.waitFor(() => expect(consumed('rl:e2edev')).toBe(pointsOf('e2eDevice')), WAIT);
    release();
    const statuses = (await Promise.all(sent)).sort();
    expect(statuses).toEqual([
      ...Array.from({ length: pointsOf('e2eDevice') }, () => 409),
      ...Array.from({ length: total - pointsOf('e2eDevice') }, () => 429),
    ]);
    await vi.waitFor(() => expect(consumed('rl:e2edev')).toBe(0), WAIT);
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();

    // the way out still works, and the registration after it has its hour
    vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => fn(prisma));
    expect((await revoke(app)).status).toBe(200);
    accountWithRoom();
    expect((await register(app)).status).toBe(201);
    expect(consumed('rl:e2edev')).toBe(1);
  });

  it('a registration the route refuses for another reason keeps its charge', async () => {
    const app = createApp();
    const malformed = () => request(app).put('/api/v1/e2e/devices').send({ deviceId: 'x' });

    for (let i = 0; i < pointsOf('e2eDevice'); i++) {
      expect((await malformed()).status, `request ${i + 1}`).toBe(400);
    }
    expect(rewards).toEqual([]);
    expect((await malformed()).status).toBe(429);

    // an account deleted since the request was authenticated: 404, charged
    store.clear();
    rewards.length = 0;
    vi.mocked(prisma.$queryRaw).mockImplementation((() => Promise.resolve([])) as any);
    accountAtTheLimit();
    const gone = await register(app);
    expect(gone.status).toBe(404);
    expect(rewards).toEqual([]);
    expect(consumed('rl:e2edev')).toBe(1);
  });

  it('requests refused at the limit keep a bound of their own, which the revoke does not share', async () => {
    const app = createApp();
    accountAtTheLimit();

    for (let i = 0; i < pointsOf('e2eDeviceAttempt'); i++) {
      expect((await register(app)).status, `request ${i + 1}`).toBe(409);
    }
    const over = await register(app);
    expect(over.status).toBe(429);
    expect(over.body).toEqual(TOO_MANY);
    // answered by the attempts bucket, in front of the hourly one: nothing
    // more was consumed from that one, and nothing given back for it
    expect(consumed('rl:e2edev')).toBe(0);
    expect(rewards).toHaveLength(pointsOf('e2eDeviceAttempt'));

    expect((await revoke(app)).status).toBe(200);
  });

  it('the revoke has its own ten an hour, and spending them leaves the registration alone', async () => {
    const app = createApp();
    accountWithRoom();

    for (let i = 0; i < pointsOf('e2eDeviceRevoke'); i++) {
      expect((await revoke(app)).status, `revoke ${i + 1}`).toBe(200);
    }
    const over = await revoke(app);
    expect(over.status).toBe(429);
    expect(over.body).toEqual(TOO_MANY);
    expect(prisma.e2EDevice.delete).toHaveBeenCalledTimes(pointsOf('e2eDeviceRevoke'));
    expect(consumed('rl:e2edev')).toBe(0);
    expect(consumed('rl:e2edevtry')).toBe(0);

    expect((await register(app)).status).toBe(201);
  });

  it('a revoke of a device already gone is charged to the revoke bucket like any other', async () => {
    const app = createApp();
    deviceRowExists = false;

    const res = await revoke(app);
    expect(res.status).toBe(404);
    expect(consumed('rl:e2erevoke')).toBe(1);
    expect(rewards).toEqual([]);
  });

  it('each account has its own buckets', async () => {
    const app = createApp();
    accountAtTheLimit();
    for (let i = 0; i < pointsOf('e2eDeviceAttempt') + 1; i++) await register(app, 'user-2');
    for (let i = 0; i < pointsOf('e2eDeviceRevoke') + 1; i++) await revoke(app, 'user-2');
    expect((await register(app, 'user-2')).status).toBe(429);
    expect((await revoke(app, 'user-2')).status).toBe(429);

    expect((await register(app)).status).toBe(409);
    expect((await revoke(app)).status).toBe(200);
    accountWithRoom();
    expect((await register(app)).status).toBe(201);
  });
});
