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
// number of points. The proof a device change needs is the real one too
// (services/stepUp.ts): the account password is compared by a stand-in for
// bcrypt, and the session statement is answered from the sessions a test
// says were signed in to minutes ago.

// ─── Mocks ───────────────────────────────────────────────────────────────────

const h = vi.hoisted(() => ({
  /** The session ids whose sign-in the freshness statement finds recent. */
  freshSids: new Set<string>(),
  /** Of those, the ones an old refresh token was upgraded into (a redemption record names them). */
  upgradedSids: new Set<string>(),
  /** What ran, in order: the password check, the session read, the transaction. */
  ran: [] as string[],
}));
/** The session every request names unless it sets `x-test-sid` ('none': a token without one). */
const SID = 'sid-1';

vi.mock('../../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    const userId = typeof req.headers['x-test-user'] === 'string' ? req.headers['x-test-user'] : 'user-1';
    const header = req.headers['x-test-sid'];
    const sid = header === 'none' ? undefined : typeof header === 'string' ? header : 'sid-1';
    req.user = { userId, username: 'alice', role: 'user', tokenVersion: 0, emailVerified: true, ...(sid ? { sid } : {}) };
    next();
  },
  requireVerifiedEmail: (_req: any, _res: any, next: any) => next(),
  requireConsent: (_req: any, _res: any, next: any) => next(),
}));

// The account's hash is `hash-of:<password>`; the equalizer hash matches nothing
vi.mock('bcryptjs', () => {
  const api = {
    hash: vi.fn(async () => 'the-equalizer-hash'),
    compare: vi.fn(async (password: string, hash: string) => {
      h.ran.push('password check');
      return hash === `hash-of:${password}`;
    }),
  };
  return { default: api, ...api };
});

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
    user: { findUnique: vi.fn() },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));

import bcrypt from 'bcryptjs';
import { prisma } from '../../utils/prisma';
import { e2eRouter } from '../../routes/e2e';
import { errorHandler } from '../../middleware/errorHandler';
import { getAllRateLimits } from '../../middleware/rateLimiter';
import { DEVICE_CHANGE_FRESH_SIGN_IN_SECONDS, DEVICE_PASSWORD_REQUIRED_MESSAGE } from '@voxium/shared';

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

/** The account password (its hash is `hash-of:` it). */
const PASSWORD = 'correct horse battery staple';
/** The step-up bucket's key for `sid` of user-1 (`<userId>|<sid>`). */
const stepUpKey = (sid: string = SID, user = 'user-1') => `${user}|${sid}`;

interface Asking { sid?: string; password?: unknown }

const register = (app: express.Express, user = 'user-1', ask: Asking = {}, body?: object) => {
  const req = request(app).put('/api/v1/e2e/devices').set('x-test-user', user);
  if (ask.sid !== undefined) req.set('x-test-sid', ask.sid);
  const sent = body ?? registration(user, `device-new${serial++}`);
  return req.send('password' in ask ? { ...sent, password: ask.password } : sent);
};
/** A revoke of DEVICE (or `device`), with the account password unless `ask` says otherwise. */
const revoke = (app: express.Express, user = 'user-1', ask: Asking = { password: PASSWORD }, device = DEVICE) => {
  const req = request(app).delete(`/api/v1/e2e/devices/me/${device}`).set('x-test-user', user);
  if (ask.sid !== undefined) req.set('x-test-sid', ask.sid);
  return 'password' in ask ? req.send({ password: ask.password }) : req;
};
/** The identity keys the registration's locked read finds for one device id (none unless a test says so). */
let storedIdentity: { deviceId: string; curve25519Key: string; ed25519Key: string } | null;
/** The freshness statements read, with their parameters. */
let sessionReads: unknown[][];
/** Answers for the next freshness reads, in order (the sets decide once it is empty). */
let nextSessionAnswers: boolean[];
/** The token version the account row holds (the tokens of these tests were admitted at 0). */
let accountTokenVersion: number;

beforeEach(() => {
  store = new Map();
  rewards = [];
  deviceRowExists = true;
  storedIdentity = null;
  sessionReads = [];
  nextSessionAnswers = [];
  accountTokenVersion = 0;
  h.ran.length = 0;
  h.freshSids.clear();
  h.freshSids.add(SID);
  h.upgradedSids.clear();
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
  vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => {
    h.ran.push('transaction');
    return fn(prisma);
  });
  vi.mocked(prisma.$queryRaw).mockReset();
  vi.mocked(prisma.$queryRaw).mockImplementation(((strings: string[], ...values: unknown[]) => {
    const sql = strings.join('?').replace(/\s+/g, ' ').trim();
    // the registration's lock on the caller's account row: the account exists
    if (sql === 'SELECT id FROM users WHERE id = ? FOR NO KEY UPDATE') return Promise.resolve([{ id: values[0] }]);
    // the locked read of one device row: a registration here is a NEW device
    // (no row) unless a test stored an identity for its id; the revoke finds
    // DEVICE unless a test removed it
    if (sql.startsWith('SELECT id, curve25519_key, ed25519_key FROM e2e_devices WHERE user_id = ? AND device_id = ? FOR UPDATE')) {
      h.ran.push('device lock');
      if (storedIdentity && values[1] === storedIdentity.deviceId) {
        return Promise.resolve([{ id: 'row-k', curve25519_key: storedIdentity.curve25519Key, ed25519_key: storedIdentity.ed25519Key }]);
      }
      return Promise.resolve(values[1] === DEVICE && deviceRowExists ? [{ id: 'row-a', curve25519_key: 'c', ed25519_key: 'e' }] : []);
    }
    // the proof's read of the caller's session (utils/sessionStore.ts): a
    // recent sign-in, unless the statement's own condition on the redemption
    // records leaves out a session an old refresh token was upgraded into
    if (sql.startsWith('SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id')) {
      h.ran.push('session read');
      sessionReads.push(values);
      const sid = values[0] as string;
      if (nextSessionAnswers.length > 0) return Promise.resolve(nextSessionAnswers.shift() ? [{ id: sid }] : []);
      const leftOutAsUpgraded = h.upgradedSids.has(sid)
        && sql.includes('AND NOT EXISTS (SELECT 1 FROM legacy_refresh_redemptions r WHERE r.session_id = s.id)');
      return Promise.resolve(h.freshSids.has(sid) && !leftOutAsUpgraded ? [{ id: sid }] : []);
    }
    return Promise.resolve([]);
  }) as any);
  // the password check reads the hash; the proof asserted again under the
  // account lock reads the token version
  vi.mocked(prisma.user.findUnique).mockImplementation((async (args: any) => {
    if (args?.select?.tokenVersion) { h.ran.push('version read'); return { tokenVersion: accountTokenVersion }; }
    return { password: `hash-of:${PASSWORD}` };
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
    expect(over.headers['retry-after']).toBe('1234');
    expect(prisma.e2EDevice.delete).toHaveBeenCalledTimes(pointsOf('e2eDeviceRevoke'));
    // the password of that eleventh request was right: its step-up point is given back
    expect(consumed('rl:sessrvk', stepUpKey())).toBe(0);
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
    // the only point given back is the password's: it was the right one
    expect(rewards).toEqual([`rl:sessrvk ${stepUpKey()}`]);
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

describe('a device is removed or added only with the account password, or a sign-in minutes old (the real limiters)', () => {
  const sessrvk = (sid: string = SID) => consumed('rl:sessrvk', stepUpKey(sid));
  const PASSWORD_REQUIRED = { success: false, error: 'Password is required' };
  const PASSWORD_INCORRECT = { success: false, error: 'Password is incorrect' };
  const NEEDS_PASSWORD = { success: false, error: DEVICE_PASSWORD_REQUIRED_MESSAGE };

  describe('the revoke', () => {
    it('without a password: 400 "Password is required", nothing of the account or the device read, the password\'s point given back', async () => {
      const app = createApp();
      for (const ask of [{}, { password: '' }, { password: 5 }, { password: null }] as Asking[]) {
        const res = await revoke(app, 'user-1', ask);
        expect(res.status, JSON.stringify(ask)).toBe(400);
        expect(res.body).toEqual(PASSWORD_REQUIRED);
      }
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(h.ran).toEqual([]);
      expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
      // neither the revoke's own bucket nor the step-up bucket kept anything
      expect(consumed('rl:e2erevoke')).toBe(0);
      expect(sessrvk()).toBe(0);
    });

    it('a wrong password: 400 "Password is incorrect", its point kept on the step-up bucket; the right one: 200, its point given back', async () => {
      const app = createApp();

      const wrong = await revoke(app, 'user-1', { password: 'not it' });
      expect(wrong.status).toBe(400);
      expect(wrong.body).toEqual(PASSWORD_INCORRECT);
      expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
      expect(sessrvk()).toBe(1);
      // a revoke refused for its password spends nothing of the revoke's own bucket
      expect(consumed('rl:e2erevoke')).toBe(0);

      const right = await revoke(app);
      expect(right.status).toBe(200);
      expect(right.body.data).toMatchObject({ revoked: true, deviceId: DEVICE });
      expect(sessrvk()).toBe(1);
      expect(consumed('rl:e2erevoke')).toBe(1);
      expect(rewards).toEqual([`rl:sessrvk ${stepUpKey()}`]);
      // the password was checked before the device row was locked
      expect(h.ran).toEqual(['password check', 'password check', 'transaction', 'device lock']);
    });

    it('a wrong password answers the same for a device that exists, one that does not and a malformed id, with the same work done', async () => {
      const app = createApp();
      const answers: unknown[] = [];
      for (const device of [DEVICE, 'device-zzzz9999', 'nope']) {
        const res = await revoke(app, 'user-1', { password: 'not it' }, device);
        answers.push({ status: res.status, body: res.body, retryAfter: res.headers['retry-after'] });
      }
      expect(answers).toEqual(Array(3).fill({ status: 400, body: PASSWORD_INCORRECT, retryAfter: undefined }));
      // one account read and one comparison each, and nothing else
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(3);
      expect(bcrypt.compare).toHaveBeenCalledTimes(3);
      expect(h.ran).toEqual(['password check', 'password check', 'password check']);
    });

    it('five wrong passwords close that session\'s step-up bucket (a revoke and a password-carrying registration answer 429), never another session of the account', async () => {
      const app = createApp();
      for (let i = 0; i < pointsOf('sessionRevoke'); i++) {
        expect((await revoke(app, 'user-1', { password: 'not it' })).status, `guess ${i + 1}`).toBe(400);
      }
      expect(sessrvk()).toBe(pointsOf('sessionRevoke'));

      // the right password now goes unchecked: the bucket answers first
      const shut = await revoke(app);
      expect(shut.status).toBe(429);
      expect(shut.body).toEqual(TOO_MANY);
      expect(shut.headers['retry-after']).toBe('1234');
      expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
      // the person's own wrong passwords, and the requests the closed bucket
      // then answers, spend nothing of the ACCOUNT's revoke budget: its other
      // sessions keep the way out of the device limit
      for (let i = 0; i < pointsOf('e2eDeviceRevoke'); i++) expect((await revoke(app)).status).toBe(429);
      expect(consumed('rl:e2erevoke')).toBe(0);
      const checks = vi.mocked(bcrypt.compare).mock.calls.length;

      // a registration that sends a password meets the same bucket, before any
      // hash work, and its hourly point is given back
      accountWithRoom();
      h.freshSids.clear();
      const blocked = await register(app, 'user-1', { password: PASSWORD });
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual(TOO_MANY);
      expect(blocked.headers['retry-after']).toBe('1234');
      expect(vi.mocked(bcrypt.compare).mock.calls.length).toBe(checks);
      expect(consumed('rl:e2edev')).toBe(0);

      // another session of the account has its own budget
      h.freshSids.add('sid-2');
      expect((await revoke(app, 'user-1', { sid: 'sid-2', password: PASSWORD })).status).toBe(200);
      expect(sessrvk('sid-2')).toBe(0);
      expect(consumed('rl:e2erevoke')).toBe(1);
      // and a registration that sends no password never touches the bucket
      expect((await register(app, 'user-1', { sid: 'sid-2' })).status).toBe(201);
    });
  });

  describe('the registration', () => {
    it('a new device from a session signed in minutes ago registers without a password, and the step-up bucket is never touched', async () => {
      const app = createApp();
      accountWithRoom();

      const res = await register(app);
      expect(res.status).toBe(201);
      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect([...store.keys()].filter((k) => k.startsWith('rl:sessrvk'))).toEqual([]);
      // the session was read before the transaction opened, and once more
      // inside it, after the two locks: the first read is the early answer
      const read = [SID, 'user-1', DEVICE_CHANGE_FRESH_SIGN_IN_SECONDS];
      expect(sessionReads).toEqual([read, read]);
      expect(h.ran).toEqual(['session read', 'transaction', 'device lock', 'session read']);
    });

    it('a sign-in that is no longer recent once the account row is held is refused there, and nothing is written', async () => {
      const app = createApp();
      accountWithRoom();
      // recent when the request arrived, not when the transaction asks again
      nextSessionAnswers = [true, false];

      const res = await register(app);
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NEEDS_PASSWORD);
      expect(sessionReads).toHaveLength(2);
      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
      // refused for want of proof: the hourly point is given back
      expect(consumed('rl:e2edev')).toBe(0);
    });

    it('a password proves the account as the token was admitted: a token version that moved since then answers 401, and nothing is written', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.clear();
      // a password change, a reset or a ban committed after the token was admitted (at version 0)
      accountTokenVersion = 1;

      const res = await register(app, 'user-1', { password: PASSWORD });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ success: false, error: 'Session invalidated' });
      expect(h.ran).toEqual(['password check', 'transaction', 'device lock', 'version read']);
      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
      // the password itself was right: its step-up point is given back
      expect(sessrvk()).toBe(0);
    });

    it('the proof is asserted again on EACH attempt: recent on the first, which is the deadlock victim, and no longer on the second, which is refused', async () => {
      const app = createApp();
      accountWithRoom();
      // the early read, the first attempt's read under the lock, the second attempt's
      nextSessionAnswers = [true, true, false];
      vi.mocked(prisma.e2EDevice.upsert).mockImplementationOnce((async () => {
        throw Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' });
      }) as any);

      const res = await register(app);
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NEEDS_PASSWORD);
      expect(h.ran.filter((step) => step === 'transaction')).toHaveLength(2);
      expect(sessionReads).toHaveLength(3);
      // the one write tried was the first attempt's, which did not commit
      expect(prisma.e2EDevice.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
    });

    it('the device row is read again on each attempt: a first attempt that needed no proof, then one that finds the device gone, is refused', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.clear();
      // attempt 1: the device is there with the same identity keys (no proof
      // needed), and its write is the deadlock victim; meanwhile the device is
      // removed, so attempt 2 would ADD a device: no proof, refused
      const same = registration('user-1', 'device-kept1');
      storedIdentity = { deviceId: 'device-kept1', curve25519Key: same.curve25519Key, ed25519Key: same.ed25519Key };
      vi.mocked(prisma.e2EDevice.upsert).mockImplementationOnce((async () => {
        storedIdentity = null;
        throw Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' });
      }) as any);

      const res = await register(app, 'user-1', {}, same);
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NEEDS_PASSWORD);
      expect(h.ran.filter((step) => step === 'transaction')).toHaveLength(2);
      // the one write tried was the first attempt's, which did not commit
      expect(prisma.e2EDevice.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
    });

    it('from an older session, or a token that names no session: 403 with the sentence the clients match, nothing written, the hourly point given back', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.clear();

      const old = await register(app);
      expect(old.status).toBe(403);
      expect(old.body).toEqual(NEEDS_PASSWORD);
      expect(sessionReads).toEqual([[SID, 'user-1', DEVICE_CHANGE_FRESH_SIGN_IN_SECONDS]]);

      const noSession = await register(app, 'user-1', { sid: 'none' });
      expect(noSession.status).toBe(403);
      expect(noSession.body).toEqual(NEEDS_PASSWORD);
      // a token without a session proves nothing, and nothing is read for it
      expect(sessionReads).toHaveLength(1);

      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
      expect(consumed('rl:e2edev')).toBe(0);
      expect(consumed('rl:e2edevtry')).toBe(2);
      expect([...store.keys()].filter((k) => k.startsWith('rl:sessrvk'))).toEqual([]);
    });

    it('a session signed in to minutes ago that an old refresh token was upgraded into proves nothing: 403', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.add('sid-upgraded');
      h.upgradedSids.add('sid-upgraded');

      const res = await register(app, 'user-1', { sid: 'sid-upgraded' });
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NEEDS_PASSWORD);
      expect(sessionReads).toEqual([['sid-upgraded', 'user-1', DEVICE_CHANGE_FRESH_SIGN_IN_SECONDS]]);
      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    });

    it('each session that proves nothing registers with the right password: an older one, an upgraded one, a token without a session', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.clear();
      h.freshSids.add('sid-upgraded');
      h.upgradedSids.add('sid-upgraded');

      for (const sid of [SID, 'sid-upgraded', 'none']) {
        const res = await register(app, 'user-1', { sid, password: PASSWORD });
        expect(res.status, sid).toBe(201);
      }
      expect(prisma.e2EDevice.upsert).toHaveBeenCalledTimes(3);
      // with a password, the session is never read
      expect(sessionReads).toEqual([]);
    });

    it('opened again and again without proof, it never runs the hourly bucket out: the registration with the password still has its hour', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.clear();

      for (let i = 0; i < pointsOf('e2eDevice') + 1; i++) {
        expect((await register(app)).status, `start ${i + 1}`).toBe(403);
      }
      expect(consumed('rl:e2edev')).toBe(0);

      const res = await register(app, 'user-1', { password: PASSWORD });
      expect(res.status).toBe(201);
      expect(consumed('rl:e2edev')).toBe(1);
    });

    it('with the right password from an older session: 201, the password checked before the transaction, its point given back, the session not read', async () => {
      const app = createApp();
      accountWithRoom();
      h.freshSids.clear();

      const res = await register(app, 'user-1', { password: PASSWORD });
      expect(res.status).toBe(201);
      expect(sessionReads).toEqual([]);
      // the password before the transaction; inside it, after the two locks,
      // the account's token version against the one the token was admitted at
      expect(h.ran).toEqual(['password check', 'transaction', 'device lock', 'version read']);
      expect(sessrvk()).toBe(0);
      expect(rewards).toContain(`rl:sessrvk ${stepUpKey()}`);
    });

    it('with a wrong password: 400, nothing written, the password\'s point kept, the hourly point given back', async () => {
      const app = createApp();
      accountWithRoom();

      const res = await register(app, 'user-1', { password: 'not it' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual(PASSWORD_INCORRECT);
      expect(h.ran).toEqual(['password check']);
      expect(sessrvk()).toBe(1);
      expect(consumed('rl:e2edev')).toBe(0);
      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    });

    it('the same device id with the same identity keys needs no proof; new identity keys for it do', async () => {
      const app = createApp();
      accountAtTheLimit();
      h.freshSids.clear();
      const same = registration('user-1', 'device-kept1');
      storedIdentity = { deviceId: 'device-kept1', curve25519Key: same.curve25519Key, ed25519Key: same.ed25519Key };

      expect((await register(app, 'user-1', {}, same)).status).toBe(201);
      // nothing is asserted again for a write that needs no proof: the one
      // read is the early one
      expect(sessionReads).toHaveLength(1);
      expect(h.ran).not.toContain('version read');

      const rekeyed = registration('user-1', 'device-kept1');
      const refused = await register(app, 'user-1', {}, rekeyed);
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual(NEEDS_PASSWORD);
      expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();

      expect((await register(app, 'user-1', { password: PASSWORD }, rekeyed)).status).toBe(201);
    });

    it('at the device limit the limit answers first: an older session without a password gets the 409 that points to the way out', async () => {
      const app = createApp();
      accountAtTheLimit();
      h.freshSids.clear();

      const res = await register(app);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ success: false, error: LIMIT_SENTENCE });
      expect(consumed('rl:e2edev')).toBe(0);
    });
  });
});
