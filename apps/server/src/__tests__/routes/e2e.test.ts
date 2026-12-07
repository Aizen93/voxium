import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';
import {
  e2eDeviceCanonical,
  e2eDeviceCrossCanonical,
  e2eKeyCanonical,
  e2eMasterCanonical,
  E2E_LIMITS,
  buildE2EEnvelope,
  buildMegolmEnvelope,
} from '@voxium/shared';

// ─── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('../../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user-1', username: 'alice', role: 'user', tokenVersion: 0, emailVerified: true };
    next();
  },
  requireVerifiedEmail: (_req: any, _res: any, next: any) => next(),
  requireConsent: (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../../middleware/rateLimiter', () => {
  const passthrough = (_req: any, _res: any, next: any) => next();
  return {
    // spied on: the registration and the revoke must not share a budget
    rateLimitE2EDevice: vi.fn(passthrough),
    rateLimitE2EDeviceAttempt: vi.fn(passthrough),
    // spied on: the revoke's own bucket is charged in the handler, after the password
    chargeDeviceRevoke: vi.fn(async () => true),
    // spied on: the revoke asks the account password behind the step-up bucket
    rateLimitPasswordStepUp: vi.fn(passthrough),
    DEVICE_REGISTRATION_NOT_COUNTED_LOCAL: 'deviceRegistrationNotCounted',
    STEP_UP_REFUSED_LOCAL: 'stepUpRefused',
    rateLimitE2EKeys: passthrough,
    rateLimitE2EBundle: passthrough,
    rateLimitE2EStatus: passthrough,
    // spied on: the key-share acknowledgement must not spend the share budget
    rateLimitE2EShares: vi.fn(passthrough),
    rateLimitE2EShareAck: vi.fn(passthrough),
    rateLimitE2EScopeStates: passthrough,
    // spied on: a request refused for its password gets its point back
    rateLimitE2EApprove: vi.fn(passthrough),
    E2E_APPROVE_NOT_COUNTED_LOCAL: 'e2eApproveNotCounted',
  };
});

// The proof a device change, or a change of the account's key or backups,
// needs (services/stepUp.ts): this file tests what the routes do with each
// answer, so the password check and the session read answer what a test sets
// (proof given, by default). What they read and how the buckets count them is
// in e2eProofBudget.test.ts, on the real module.
const stepUp = vi.hoisted(() => ({
  signedInRecently: vi.fn(),
  requireAccountPassword: vi.fn(),
  checkStepUpPasswordInHandler: vi.fn(),
  assertCredentialProofHolds: vi.fn(),
}));
vi.mock('../../services/stepUp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/stepUp')>()),
  ...stepUp,
}));
/** What every revoke of this file sends: the account password. */
const REVOKE_BODY = { password: 'correct horse battery staple' };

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
    e2EOneTimeKey: {
      count: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    e2EDeviceRegistry: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    e2EMasterKey: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    e2EMasterTransfer: {
      count: vi.fn(),
      findMany: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    e2EKeyShare: {
      count: vi.fn(),
      findMany: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    e2EKeyBackup: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    e2EMessageKeyBackup: {
      count: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      updateMany: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
    },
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
import {
  DEVICE_REGISTRATION_NOT_COUNTED_LOCAL,
  E2E_APPROVE_NOT_COUNTED_LOCAL,
  rateLimitE2EApprove,
  rateLimitE2EDevice,
  rateLimitE2EDeviceAttempt,
  chargeDeviceRevoke,
  rateLimitE2EShareAck,
  rateLimitE2EShares,
  rateLimitPasswordStepUp,
} from '../../middleware/rateLimiter';
import {
  DevicePasswordRequiredError, KeyChangePasswordRequiredError, PasswordStepUpError, TooManyRequestsError,
} from '../../utils/errors';
import { DEVICE_PASSWORD_REQUIRED_MESSAGE, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE } from '@voxium/shared';
import { LOCK_WAIT_TRANSACTION_OPTIONS, TRANSACTION_CONFLICT_RETRIES } from '../../utils/transactionRetry';
import { lazyStatement } from '../helpers/lazyStatement';

// ─── Real Ed25519 signing (exercises the actual verification path) ──────────

function unpadded(b64: string): string {
  return b64.replace(/=+$/, '');
}

/** A device with a real signing key — payloads pass verifyEd25519Signature. */
function makeTestDevice(userId: string, deviceId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // raw 32-byte key = last 32 bytes of the SPKI DER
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
    // v2 canonical binds the deviceId — a signature for one device slot can
    // never be replayed into another.
    deviceSignature: signRaw(e2eDeviceCanonical(userId, deviceId, curve25519Key, ed25519Key)),
    signRaw,
    oneTimeKey,
  };
}

/**
 * An account master key with a real signing key (spec §14). Signs the D1 self
 * canonical and the D2 device-cross canonical — the routes verify both with the
 * production node:crypto path, so nothing here can be faked with a stub.
 */
function makeTestMasterKey(userId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const masterKey = unpadded(spki.subarray(spki.length - 32).toString('base64'));
  const signRaw = (message: string) =>
    unpadded(cryptoSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64'));
  return {
    masterKey,
    signRaw,
    masterSignature: signRaw(e2eMasterCanonical(userId, masterKey)),
    /** Cross-signature over a device identity — what makes a device trusted. */
    crossSign: (deviceId: string, curve25519Key: string, ed25519Key: string) =>
      signRaw(e2eDeviceCrossCanonical(userId, deviceId, curve25519Key, ed25519Key)),
  };
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/e2e', e2eRouter);
  app.use(errorHandler);
  return app;
}

const mockConversation = { id: 'conv-1' };
const DEVICE_A = 'device-aaaa1111';
const DEVICE_B = 'device-bbbb2222';

function validRegistration(device: ReturnType<typeof makeTestDevice>) {
  return {
    deviceId: device.deviceId,
    curve25519Key: device.curve25519Key,
    ed25519Key: device.ed25519Key,
    deviceSignature: device.deviceSignature,
    oneTimeKeys: [device.oneTimeKey('AAAAAQ'), device.oneTimeKey('AAAAAg')],
    fallbackKey: device.oneTimeKey('AAAAAw'),
  };
}

/** Raw rows as GET /devices returns them (Date objects, prisma-shaped). */
function deviceRow(deviceId: string, over: Record<string, unknown> = {}) {
  return {
    id: `row-${deviceId}`,
    deviceId,
    curve25519Key: `curve-${deviceId}`,
    ed25519Key: `ed-${deviceId}`,
    deviceSignature: `sig-${deviceId}`,
    createdAt: new Date('2026-07-20T00:00:00Z'),
    updatedAt: new Date('2026-07-21T00:00:00Z'),
    fallbackKeyId: 'fbid',
    ...over,
  };
}

/** The SQL of a raw statement as the tagged template built it, parameters as `?`. */
function rawSql(call: unknown[]): string {
  return (call[0] as string[]).join('?').replace(/\s+/g, ' ').trim();
}

const ACCOUNT_LOCK_SQL = 'SELECT id FROM users WHERE id = ? FOR NO KEY UPDATE';
const DEVICE_ROW_LOCK_SQL = 'SELECT id, curve25519_key, ed25519_key FROM e2e_devices WHERE user_id = ? AND device_id = ? FOR UPDATE';
const SHARE_WAIT_SQL = 'SELECT id FROM e2e_key_shares WHERE recipient_user_id = ? AND recipient_device_id = ? FOR UPDATE';
const TRANSFER_WAIT_SQL = 'SELECT id FROM e2e_master_transfers WHERE user_id = ? AND recipient_device_id = ? FOR UPDATE';
const SIGN_LOCK_SQL = 'SELECT id, device_id, curve25519_key, ed25519_key FROM e2e_devices WHERE user_id = ? AND device_id = ANY(?::text[]) ORDER BY id FOR UPDATE';

type SignableDevice = { id: string; deviceId: string; curve25519Key: string; ed25519Key: string };
/** The caller's devices the master-key publication's locked read finds (filtered to the ids it asks for). */
let lockedSignDevices: SignableDevice[] = [];
function signableDevices(rows: SignableDevice[]): void {
  lockedSignDevices = rows;
}

type StoredDevice = { id: string; curve25519Key?: string; ed25519Key?: string } | null;
/** The device row the registration's locked read finds (none unless a test says so). */
let lockedDevice: StoredDevice = null;

/**
 * The stored device a registration meets: the row its locked read finds, and
 * what an unlocked read of the same row on the shared client returns.
 */
function storedDevice(row: StoredDevice): void {
  lockedDevice = row;
  vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(row as any);
}

/**
 * The raw statements outside the device registration answer what an unset
 * mock answers (each test that needs one sets it); the registration's lock on
 * the caller's account row finds the row, as for any account that exists, and
 * its locked read of the device row finds `lockedDevice`.
 */
function defaultQueryRaw(...call: unknown[]): unknown {
  const sql = rawSql(call);
  if (sql === ACCOUNT_LOCK_SQL) return Promise.resolve([{ id: call[1] }]);
  if (sql === DEVICE_ROW_LOCK_SQL) {
    return Promise.resolve(lockedDevice
      ? [{ id: lockedDevice.id, curve25519_key: lockedDevice.curve25519Key, ed25519_key: lockedDevice.ed25519Key }]
      : []);
  }
  if (sql === SIGN_LOCK_SQL) {
    const asked = new Set(call[2] as string[]);
    return Promise.resolve(lockedSignDevices
      .filter((d) => asked.has(d.deviceId))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((d) => ({ id: d.id, device_id: d.deviceId, curve25519_key: d.curve25519Key, ed25519_key: d.ed25519Key })));
  }
  return undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  lockedDevice = null;
  lockedSignDevices = [];
  vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => fn(prisma));
  vi.mocked(prisma.$queryRaw).mockImplementation(defaultQueryRaw as any);
  vi.mocked(prisma.e2EDeviceRegistry.upsert).mockResolvedValue({ userId: 'user-1', version: 3 } as any);
  vi.mocked(prisma.e2EDeviceRegistry.findUnique).mockResolvedValue({ version: 7 } as any);
  stepUp.signedInRecently.mockResolvedValue(true);
  stepUp.requireAccountPassword.mockResolvedValue(undefined);
  stepUp.checkStepUpPasswordInHandler.mockResolvedValue(undefined);
  stepUp.assertCredentialProofHolds.mockResolvedValue(undefined);
  vi.mocked(chargeDeviceRevoke).mockResolvedValue(true);
});

// ─── PUT /devices ────────────────────────────────────────────────────────────

describe('E2E routes — PUT /devices', () => {
  // No stored device unless a test says so (clearAllMocks keeps the
  // implementations an earlier test gave the shared read)
  beforeEach(() => {
    storedDevice(null);
  });

  it('registers a device and bumps the device-list version', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-11') } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(res.body.data.registered).toBe(true);
    expect(res.body.data.deviceId).toBe(DEVICE_A);
    expect(res.body.data.oneTimeKeyCount).toBe(2);
    expect(res.body.data.listVersion).toBe(3);
    // upsert is keyed by the composite, never by userId alone
    expect(prisma.e2EDevice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_deviceId: { userId: 'user-1', deviceId: DEVICE_A } } })
    );
    // replacing a device wipes the previous account's one-time keys
    expect(prisma.e2EOneTimeKey.deleteMany).toHaveBeenCalledWith({ where: { deviceId: 'dev-1' } });
    expect(prisma.e2EOneTimeKey.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.arrayContaining([expect.objectContaining({ deviceId: 'dev-1' })]) })
    );
    // the bump runs inside the same transaction as the write
    expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' }, update: { version: { increment: 1 } } })
    );
  });

  it('registers a SECOND device alongside the first', async () => {
    const second = makeTestDevice('user-1', DEVICE_B);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(1);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-2', updatedAt: new Date('2026-07-12') } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(second));

    expect(res.status).toBe(201);
    expect(res.body.data.deviceId).toBe(DEVICE_B);
    // only this device's key pool is cleared
    expect(prisma.e2EOneTimeKey.deleteMany).toHaveBeenCalledWith({ where: { deviceId: 'dev-2' } });
  });

  it('rejects a NEW device once the per-user device limit is reached', async () => {
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/device limit/i);
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });

  it('re-registering an EXISTING device is allowed at the limit', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    // The stored row must carry the SAME identity keys, or this stops covering
    // the benign re-register it is named for (see the purge tests below)
    storedDevice({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    });
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EDevice.count).not.toHaveBeenCalled();
  });

  // ── #140: the device cap is counted under the account row's lock ─────────

  it('locks the caller\'s account row FIRST, before the device is read and counted (recorded when each statement runs)', async () => {
    // Concurrent registrations of new ids then run one after the other, and
    // each count sees the devices committed before it: the cap is a hard bound
    const ran: string[] = [];
    const device = makeTestDevice('user-1', DEVICE_B);
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) => {
      const sql = rawSql(call);
      if (sql === ACCOUNT_LOCK_SQL) return lazyStatement(ran, `lock ${String(call[1])}`, [{ id: 'user-1' }]);
      if (sql === DEVICE_ROW_LOCK_SQL) return lazyStatement(ran, `lock device ${String(call[2])}`, []);
      return lazyStatement(ran, sql, []);
    }) as any);
    vi.mocked(prisma.e2EDevice.count).mockImplementationOnce((() => lazyStatement(ran, 'count', E2E_LIMITS.MAX_DEVICES - 1)) as any);
    vi.mocked(prisma.e2EDevice.upsert).mockImplementationOnce((() =>
      lazyStatement(ran, 'upsert', { id: 'dev-2', updatedAt: new Date('2026-07-12') })) as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(ran.slice(0, 4)).toEqual(['lock user-1', `lock device ${DEVICE_B}`, 'count', 'upsert']);
    // the route's two raw statements and their strengths: the account row
    // (lockAccountRows' 'update'), then the device row FOR UPDATE
    expect(vi.mocked(prisma.$queryRaw)).toHaveBeenCalledTimes(2);
    expect(rawSql(vi.mocked(prisma.$queryRaw).mock.calls[0])).toBe(ACCOUNT_LOCK_SQL);
    expect(vi.mocked(prisma.$queryRaw).mock.calls[0].slice(1)).toEqual(['user-1']);
    expect(rawSql(vi.mocked(prisma.$queryRaw).mock.calls[1])).toBe(DEVICE_ROW_LOCK_SQL);
    expect(vi.mocked(prisma.$queryRaw).mock.calls[1].slice(1)).toEqual(['user-1', DEVICE_B]);
  });

  it('at the cap, a NEW device id is refused after the lock, and an existing id still re-registers', async () => {
    const fresh = makeTestDevice('user-1', DEVICE_B);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);

    const refused = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(fresh));

    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/device limit/i);
    expect(vi.mocked(prisma.$queryRaw).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(prisma.e2EDevice.count).mock.invocationCallOrder[0]);
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const known = makeTestDevice('user-1', DEVICE_A);
    storedDevice({
      id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key',
    });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const reRegistered = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(known));

    expect(reRegistered.status).toBe(201);
    // new identity keys: the rows the purge takes are waited for first, then the locks
    expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql)).toEqual([
      SHARE_WAIT_SQL, TRANSFER_WAIT_SQL, ACCOUNT_LOCK_SQL, DEVICE_ROW_LOCK_SQL,
    ]);
    expect(prisma.e2EDevice.count).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.upsert).toHaveBeenCalledTimes(1);
  });

  // ── waiting first, holding nothing, for the rows a re-keying purges ──────

  describe('a re-registration with NEW identity keys waits first, holding nothing, for the rows its purge deletes', () => {
    // The transaction holds the account row from its first statement, and
    // every UPDATE of that row (the presence write at connect, a ban) waits
    // for it; the key shares and transfers it deletes can be held for long by
    // another transaction, so they are waited for before it opens.
    it('reads the stored keys, waits for the shares and the transfers, then opens the transaction (recorded when each statement runs)', async () => {
      const ran: string[] = [];
      const device = makeTestDevice('user-1', DEVICE_A);
      storedDevice({ id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key' });
      vi.mocked(prisma.e2EDevice.findUnique).mockImplementationOnce((() => lazyStatement(ran, 'read stored keys', {
        curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key',
      })) as any);
      vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) => {
        const sql = rawSql(call);
        const name = sql === SHARE_WAIT_SQL ? 'wait shares'
          : sql === TRANSFER_WAIT_SQL ? 'wait transfers'
            : sql === ACCOUNT_LOCK_SQL ? 'lock account'
              : sql === DEVICE_ROW_LOCK_SQL ? 'lock device' : sql;
        const answer = sql === ACCOUNT_LOCK_SQL ? [{ id: 'user-1' }]
          : sql === DEVICE_ROW_LOCK_SQL ? [{ id: 'dev-1', curve25519_key: 'an-older-curve-key', ed25519_key: 'an-older-ed-key' }]
            : [];
        return lazyStatement(ran, name, answer);
      }) as any);
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => { ran.push('transaction'); return fn(prisma); });
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      expect(ran.slice(0, 6)).toEqual(['read stored keys', 'wait shares', 'wait transfers', 'transaction', 'lock account', 'lock device']);
      const calls = vi.mocked(prisma.$queryRaw).mock.calls;
      expect(calls[0].slice(1)).toEqual(['user-1', DEVICE_A]);
      expect(calls[1].slice(1)).toEqual(['user-1', DEVICE_A]);
      // the read is on the shared client, of the stored keys only
      expect(prisma.e2EDevice.findUnique).toHaveBeenCalledWith({
        where: { userId_deviceId: { userId: 'user-1', deviceId: DEVICE_A } },
        select: { curve25519Key: true, ed25519Key: true },
      });
      // and the purge itself still runs inside the transaction
      expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalled();
    });

    it.each([
      ['the same identity keys', (d: ReturnType<typeof makeTestDevice>) => ({ id: 'dev-1', curve25519Key: d.curve25519Key, ed25519Key: d.ed25519Key })],
      ['a new device id', () => null],
    ])('%s: nothing to purge, nothing waited for', async (_label, row) => {
      const device = makeTestDevice('user-1', DEVICE_A);
      storedDevice(row(device));
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql)).toEqual([ACCOUNT_LOCK_SQL, DEVICE_ROW_LOCK_SQL]);
    });

    it('the wait decides nothing: a row back to the request\'s keys by the locked read takes the same-key path', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      // the unlocked read saw other keys, the locked read sees the request's
      vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key' } as any);
      lockedDevice = { id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key };
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql).slice(0, 2)).toEqual([SHARE_WAIT_SQL, TRANSFER_WAIT_SQL]);
      expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
    });

    it('waits again before each attempt, and a wait statement aborted by a deadlock is retried', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const device = makeTestDevice('user-1', DEVICE_A);
        storedDevice({ id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key' });
        vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);
        let shareWaits = 0;
        vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) => {
          if (rawSql(call) === SHARE_WAIT_SQL && shareWaits++ === 0) {
            return Promise.reject(Object.assign(
              new Error('Raw query failed. Code: `40P01`. Message: `deadlock detected`'),
              { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'postgres', originalCode: '40P01' } } } },
            ));
          }
          return defaultQueryRaw(...call);
        }) as any);
        vi.mocked(prisma.e2EDeviceRegistry.upsert)
          .mockRejectedValueOnce(Object.assign(new Error('write conflict'), { code: 'P2034' }))
          .mockResolvedValueOnce({ userId: 'user-1', version: 4 } as any);

        const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

        expect(res.status).toBe(201);
        // attempt 1: its wait aborted; attempt 2: its transaction aborted; attempt 3 commits
        expect(prisma.e2EDevice.findUnique).toHaveBeenCalledTimes(3);
        expect(shareWaits).toBe(3);
        expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('answers 404 User when the account row is gone by the lock (deleted meanwhile), and reads or writes nothing else', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('User not found');
    expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql)).toEqual([ACCOUNT_LOCK_SQL]);
    expect(prisma.e2EDevice.count).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    expect(prisma.e2EOneTimeKey.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });

  it('runs the transaction with the lock-wait budget, not Prisma\'s 5 s default', async () => {
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-2', updatedAt: new Date() } as any);

    await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.$transaction).mock.calls[0][1]).toEqual(LOCK_WAIT_TRANSACTION_OPTIONS);
  });

  describe('a deadlock or serialization failure', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { warn.mockRestore(); });

    it('is retried from the account lock, and the registration then succeeds', async () => {
      // An account deletion takes the E2E rows before the account row, this
      // transaction the account row before the E2E rows: PostgreSQL may abort it
      const device = makeTestDevice('user-1', DEVICE_B);
      storedDevice(null);
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(1);
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-2', updatedAt: new Date('2026-07-12') } as any);
      vi.mocked(prisma.e2EDeviceRegistry.upsert)
        .mockRejectedValueOnce(Object.assign(
          new Error('Raw query failed. Code: `40P01`. Message: `deadlock detected`'),
          { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'postgres', originalCode: '40P01' } } } },
        ))
        .mockResolvedValueOnce({ userId: 'user-1', version: 4 } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      expect(res.body.data.listVersion).toBe(4);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      for (const call of vi.mocked(prisma.$transaction).mock.calls) expect(call[1]).toEqual(LOCK_WAIT_TRANSACTION_OPTIONS);
      // each attempt opens with the locks, and counts again under them
      const raw = vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql);
      expect(raw).toEqual([ACCOUNT_LOCK_SQL, DEVICE_ROW_LOCK_SQL, ACCOUNT_LOCK_SQL, DEVICE_ROW_LOCK_SQL]);
      expect(prisma.e2EDevice.count).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('was aborted by a deadlock or a serialization failure'));
    });

    it('a write conflict (P2034) on every attempt surfaces after the retry limit', async () => {
      const device = makeTestDevice('user-1', DEVICE_B);
      storedDevice(null);
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(1);
      vi.mocked(prisma.e2EDevice.upsert).mockRejectedValue(Object.assign(new Error('write conflict'), { code: 'P2034' }));

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(500);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1 + TRANSACTION_CONFLICT_RETRIES);
    });

    it('anything else is the answer and is not retried', async () => {
      const device = makeTestDevice('user-1', DEVICE_B);
      storedDevice(null);
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(1);
      vi.mocked(prisma.e2EDevice.upsert).mockRejectedValue(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }));

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(500);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('retrying'));
    });
  });

  // ── F4: an identity-changing re-register must clear the dead inbox ───────

  it('purges undecryptable keyshares and master transfers when the identity keys CHANGE', async () => {
    // Same semantics as revoking the device: every queued share is ciphertext
    // under an Olm session that no longer exists, and the rows keep counting
    // against the per-pair and per-sender caps until they age out at 30 days,
    // evicting shares that ARE deliverable.
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice({
      id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key',
    });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalledWith({
      where: { recipientUserId: 'user-1', recipientDeviceId: DEVICE_A },
    });
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', recipientDeviceId: DEVICE_A },
    });
  });

  it('purges NOTHING when the same identity re-registers idempotently', async () => {
    // A client that re-registers on startup with unchanged keys still holds
    // the Olm sessions those shares were sealed to — purging would destroy
    // perfectly decryptable material and break live sessions.
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
  });

  // ── #136: the same identity again keeps the cross-signature and the version ──

  describe('a re-registration with the SAME identity keys', () => {
    function sameKeyRow(device: ReturnType<typeof makeTestDevice>) {
      return { id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key };
    }

    it('keeps the cross-signature and the device signature, replaces the published keys, and does not bump the list version', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      const body = validRegistration(device);
      storedDevice(sameKeyRow(device));
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-13T08:00:00Z') } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);

      expect(res.status).toBe(201);
      // the update writes the fallback key and nothing a peer's list carries
      const { update } = vi.mocked(prisma.e2EDevice.upsert).mock.calls[0][0] as { update: Record<string, unknown> };
      expect(update).toEqual({
        fallbackKeyId: body.fallbackKey.keyId,
        fallbackKey: body.fallbackKey.key,
        fallbackKeySignature: body.fallbackKey.signature,
      });
      expect(update).not.toHaveProperty('masterSignature');
      expect(update).not.toHaveProperty('deviceSignature');
      // the one-time keys are replaced by the request's, as for any registration
      expect(prisma.e2EOneTimeKey.deleteMany).toHaveBeenCalledWith({ where: { deviceId: 'dev-1' } });
      expect(prisma.e2EOneTimeKey.createMany).toHaveBeenCalledWith({
        data: body.oneTimeKeys.map((k) => ({ deviceId: 'dev-1', keyId: k.keyId, publicKey: k.key, signature: k.signature })),
      });
      // the inbox is kept
      expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
      expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
      // no bump: the answer carries the CURRENT version, read inside the transaction
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
      expect(prisma.e2EDeviceRegistry.findUnique).toHaveBeenCalledWith({ where: { userId: 'user-1' }, select: { version: true } });
      // the same answer shape as any registration
      expect(res.body).toEqual({
        success: true,
        data: {
          registered: true,
          deviceId: DEVICE_A,
          oneTimeKeyCount: 2,
          listVersion: 7,
          updatedAt: '2026-07-13T08:00:00.000Z',
        },
      });
    });

    it('answers version 0 when the account has no registry row yet', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      storedDevice(sameKeyRow(device));
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);
      vi.mocked(prisma.e2EDeviceRegistry.findUnique).mockResolvedValue(null);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      expect(res.body.data.listVersion).toBe(0);
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
    });

    it('a request with one changed key (ed25519 only) is a NEW identity: cleared, purged, bumped', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      storedDevice({
        id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: 'an-older-ed-key',
      });
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      const { update } = vi.mocked(prisma.e2EDevice.upsert).mock.calls[0][0] as { update: Record<string, unknown> };
      expect(update.masterSignature).toBeNull();
      expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalled();
      expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalled();
      expect(res.body.data.listVersion).toBe(3);
    });
  });

  it('a request with only the curve25519 key changed is a NEW identity too: cleared, purged, bumped', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice({ id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: device.ed25519Key });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    const { update } = vi.mocked(prisma.e2EDevice.upsert).mock.calls[0][0] as { update: Record<string, unknown> };
    expect(update.masterSignature).toBeNull();
    expect(update.curve25519Key).toBe(device.curve25519Key);
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalled();
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalled();
  });

  describe('a revoke racing a same-key re-registration (the decision rests on the LOCKED read)', () => {
    it('the revoke first: the locked read finds no row, so the request is a new device (counted, bumped)', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      // an earlier, unlocked read still saw the device; the locked one does not
      vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
        id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
      } as any);
      lockedDevice = null;
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(1);
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-9', updatedAt: new Date() } as any);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(201);
      expect(prisma.e2EDevice.count).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
      expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalled();
      expect(res.body.data.listVersion).toBe(3);
    });

    it('the revoke first, at the cap: the returning device is counted like any new one, and refused', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      lockedDevice = null;
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);

      const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(res.status).toBe(409);
      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    });

    it('the registration first: the locked read finds the row (no bump), and the revoke that waited then deletes it and bumps', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      storedDevice({ id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key });
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

      const registered = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

      expect(registered.status).toBe(201);
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();

      const revoked = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

      expect(revoked.status).toBe(200);
      expect(prisma.e2EDevice.delete).toHaveBeenCalledWith({ where: { id: 'dev-1' } });
      expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalledTimes(1);
    });
  });

  it('new identity keys: the cross-signature is cleared, every identity field rewritten, the inbox purged and the version bumped', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    storedDevice({
      id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key',
    });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);

    expect(res.status).toBe(201);
    const { update } = vi.mocked(prisma.e2EDevice.upsert).mock.calls[0][0] as { update: Record<string, unknown> };
    expect(update).toEqual({
      curve25519Key: device.curve25519Key,
      ed25519Key: device.ed25519Key,
      deviceSignature: device.deviceSignature,
      masterSignature: null,
      fallbackKeyId: body.fallbackKey.keyId,
      fallbackKey: body.fallbackKey.key,
      fallbackKeySignature: body.fallbackKey.signature,
    });
    expect(prisma.e2EOneTimeKey.deleteMany).toHaveBeenCalledWith({ where: { deviceId: 'dev-1' } });
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalledWith({ where: { recipientUserId: 'user-1', recipientDeviceId: DEVICE_A } });
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1', recipientDeviceId: DEVICE_A } });
    expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' }, update: { version: { increment: 1 } } })
    );
    expect(res.body.data.listVersion).toBe(3);
  });

  it('a new device id is created and bumps the version', async () => {
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(1);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-2', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.e2EDeviceRegistry.findUnique).not.toHaveBeenCalled();
    expect(res.body.data.listVersion).toBe(3);
  });

  it('purges NOTHING for a first-time registration', async () => {
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-2', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects a missing or malformed deviceId', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const app = createApp();

    const noId = { ...validRegistration(device) } as any;
    delete noId.deviceId;
    expect((await request(app).put('/api/v1/e2e/devices').send(noId)).status).toBe(400);

    for (const bad of ['short', 'has spaces here', 'x'.repeat(33), 'bad/chars+here']) {
      const res = await request(app).put('/api/v1/e2e/devices').send({ ...validRegistration(device), deviceId: bad });
      expect(res.status).toBe(400);
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a device signature that does not verify', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    body.deviceSignature = device.signRaw('some other payload');

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/signature/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a v1-style signature that omits the deviceId (no downgrade)', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    // the old (v1) canonical: domain|device|userId|curve|ed
    body.deviceSignature = device.signRaw(
      `voxium-e2e-v1|device|user-1|${device.curve25519Key}|${device.ed25519Key}`
    );

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);
    expect(res.status).toBe(400);
  });

  it('rejects a signature bound to a DIFFERENT device slot (replay across devices)', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    // valid signature — but over device B's canonical, uploaded as device A
    body.deviceSignature = device.signRaw(
      e2eDeviceCanonical('user-1', DEVICE_B, device.curve25519Key, device.ed25519Key)
    );

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);
    expect(res.status).toBe(400);
  });

  it('rejects a signature made by a different identity (key splicing)', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const impostor = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    body.deviceSignature = impostor.signRaw(
      e2eDeviceCanonical('user-1', DEVICE_A, device.curve25519Key, device.ed25519Key)
    );

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);
    expect(res.status).toBe(400);
  });

  it('rejects a one-time key whose binding signature fails', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    body.oneTimeKeys[0] = { ...body.oneTimeKeys[0], key: unpadded(randomBytes(32).toString('base64')) };

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/oneTimeKey/);
  });

  it('rejects malformed keys, missing fallback, oversized batches and duplicate key ids', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const app = createApp();

    const badKey = await request(app).put('/api/v1/e2e/devices').send({ ...validRegistration(device), curve25519Key: 'not-base64!!' });
    expect(badKey.status).toBe(400);

    const noFallback = { ...validRegistration(device) } as any;
    delete noFallback.fallbackKey;
    expect((await request(app).put('/api/v1/e2e/devices').send(noFallback)).status).toBe(400);

    const tooMany = {
      ...validRegistration(device),
      oneTimeKeys: Array.from({ length: E2E_LIMITS.OTK_UPLOAD_MAX + 1 }, (_, i) => device.oneTimeKey(`K${i}`)),
    };
    expect((await request(app).put('/api/v1/e2e/devices').send(tooMany)).status).toBe(400);

    const dup = device.oneTimeKey('DUP');
    const duplicated = { ...validRegistration(device), oneTimeKeys: [dup, dup] };
    expect((await request(app).put('/api/v1/e2e/devices').send(duplicated)).status).toBe(400);
  });
});

// ─── The device-row writers that meet an account deletion ──────────────────

describe('E2E routes — a revoke, a master-key publication and a device approval run again after a deadlock', () => {
  // Each takes a device row and then the registry row; an account deletion
  // takes the registry row (its second delete) before the device rows its user
  // delete reaches through the cascade. PostgreSQL may abort either side.
  const deadlock = () => Object.assign(
    new Error('Raw query failed. Code: `40P01`. Message: `deadlock detected`'),
    { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'postgres', originalCode: '40P01' } } } },
  );
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    // what these cases set must not reach the suites after them (clearAllMocks keeps implementations)
    for (const fn of [
      prisma.e2EMasterKey.findUnique, prisma.e2EMasterKey.upsert, prisma.e2EDevice.findMany, prisma.e2EDevice.findUnique,
      prisma.e2EDevice.delete, prisma.e2EDevice.update, prisma.e2EDeviceRegistry.upsert,
    ]) {
      vi.mocked(fn).mockReset();
    }
  });

  function approvalSetup() {
    const device = makeTestDevice('user-1', DEVICE_B);
    const master = makeTestMasterKey('user-1');
    storedDevice({ id: 'row-b', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key });
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);
    return { device, master, signature: master.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key) };
  }

  const cases = [
    {
      name: 'the revoke',
      arrange: () => {
        storedDevice({ id: 'row-a' });
      },
      send: () => request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY),
      // the locked device read inside the transaction: the check made again on each attempt
      reads: () => vi.mocked(prisma.$queryRaw).mock.calls.filter((c) => rawSql(c) === DEVICE_ROW_LOCK_SQL).length,
      label: `[E2E] The revoke of device ${DEVICE_A} for user-1`,
    },
    {
      name: 'the master-key publication with a device signature',
      arrange: () => {
        const device = makeTestDevice('user-1', DEVICE_A);
        const master = makeTestMasterKey('user-1');
        vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);
        vi.mocked(prisma.e2EMasterKey.upsert).mockResolvedValue({ updatedAt: new Date('2026-07-31') } as any);
        signableDevices([
          { id: 'row-a', deviceId: DEVICE_A, curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key },
        ]);
        return {
          masterKey: master.masterKey,
          masterSignature: master.masterSignature,
          deviceSignatures: [{ deviceId: DEVICE_A, signature: master.crossSign(DEVICE_A, device.curve25519Key, device.ed25519Key) }],
        };
      },
      send: (body: unknown) => request(createApp()).put('/api/v1/e2e/master-key').send(body as object),
      reads: () => vi.mocked(prisma.$queryRaw).mock.calls.filter((c) => rawSql(c) === SIGN_LOCK_SQL).length,
      label: '[E2E] The master-key publication for user-1',
    },
    {
      name: 'the device approval',
      arrange: () => ({ signature: approvalSetup().signature }),
      send: (body: unknown) => request(createApp()).post(`/api/v1/e2e/devices/${DEVICE_B}/signature`).send(body as object),
      reads: () => vi.mocked(prisma.$queryRaw).mock.calls.filter((c) => rawSql(c) === DEVICE_ROW_LOCK_SQL).length,
      label: `[E2E] The approval of device ${DEVICE_B} for user-1`,
    },
  ];

  it.each(cases)('$name: a deadlock on the registry bump is retried whole, with the lock-wait budget, and then succeeds', async ({ arrange, send, reads, label }) => {
    const body = arrange();
    vi.mocked(prisma.e2EDeviceRegistry.upsert)
      .mockRejectedValueOnce(deadlock())
      .mockResolvedValueOnce({ userId: 'user-1', version: 9 } as any);

    const res = await send(body);

    expect(res.status).toBe(200);
    expect(res.body.data.listVersion).toBe(9);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(prisma.$transaction).mock.calls) expect(call[1]).toEqual(LOCK_WAIT_TRANSACTION_OPTIONS);
    // the devices are read again inside the second attempt
    expect(reads()).toBe(2);
    expect(warn).toHaveBeenCalledWith(`${label} was aborted by a deadlock or a serialization failure; retrying (1 of 2)`);
  });

  it.each(cases)('$name: a conflict on every attempt surfaces after the retry limit; anything else is not retried', async ({ arrange, send }) => {
    const body = arrange();
    for (let i = 0; i <= TRANSACTION_CONFLICT_RETRIES; i++) vi.mocked(prisma.e2EDeviceRegistry.upsert).mockRejectedValueOnce(deadlock());

    expect((await send(body)).status).toBe(500);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1 + TRANSACTION_CONFLICT_RETRIES);

    vi.mocked(prisma.$transaction).mockClear();
    vi.mocked(prisma.e2EDeviceRegistry.upsert).mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }));
    expect((await send(body)).status).toBe(500);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('a revoke retried after the device went with its account answers 404 through its locked read, and bumps nothing', async () => {
    let reads = 0;
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) => {
      if (rawSql(call) !== DEVICE_ROW_LOCK_SQL) return defaultQueryRaw(...call);
      // attempt 1 holds the row; by attempt 2 the deletion has committed
      return Promise.resolve(reads++ === 0 ? [{ id: 'row-a', curve25519_key: 'c', ed25519_key: 'e' }] : []);
    }) as any);
    vi.mocked(prisma.e2EDevice.delete).mockRejectedValueOnce(deadlock());

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('E2E device not found');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(reads).toBe(2);
    expect(prisma.e2EDevice.delete).toHaveBeenCalledTimes(1);
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });
});

describe('E2E routes — a device an account deletion removes while a revoke, an approval or a master-key publication waits for it', () => {
  // The deletion holds the device row through its purge or its cascade. An
  // unlocked read still saw the row, and the delete or update after it found
  // nothing to change (P2025, a 500). Each route now reads the device under its
  // lock, as its first statement on that row: the read waits for the deletion
  // and then finds no row, which is what these tests model.
  it('the revoke answers 404 and writes nothing; the lock runs before any write (recorded when each statement runs)', async () => {
    const ran: string[] = [];
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) =>
      lazyStatement(ran, rawSql(call) === DEVICE_ROW_LOCK_SQL ? 'lock device' : rawSql(call), [])) as any);
    vi.mocked(prisma.e2EDevice.delete).mockImplementation((() => lazyStatement(ran, 'delete device', {})) as any);

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('E2E device not found');
    expect(ran).toEqual(['lock device']);
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();

    // and with the row there, the lock comes before the delete
    ran.length = 0;
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) =>
      lazyStatement(ran, 'lock device', [{ id: 'row-a', curve25519_key: 'c', ed25519_key: 'e' }])) as any);
    vi.mocked(prisma.e2EDeviceRegistry.upsert).mockImplementation((() => lazyStatement(ran, 'bump', { version: 4 })) as any);
    expect((await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY)).status).toBe(200);
    expect(ran).toEqual(['lock device', 'delete device', 'bump']);
  });

  it('the approval answers 404 and writes nothing; the lock runs before the master-key read and any write', async () => {
    const ran: string[] = [];
    const master = makeTestMasterKey('user-1');
    const device = makeTestDevice('user-1', DEVICE_B);
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) =>
      lazyStatement(ran, rawSql(call) === DEVICE_ROW_LOCK_SQL ? 'lock device' : rawSql(call), [])) as any);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockImplementation((() => lazyStatement(ran, 'read master', { publicKey: master.masterKey })) as any);
    const signature = master.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key);

    const gone = await request(createApp()).post(`/api/v1/e2e/devices/${DEVICE_B}/signature`).send({ signature });

    expect(gone.status).toBe(404);
    expect(gone.body.error).toBe('E2E device not found');
    expect(ran).toEqual(['lock device']);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();

    ran.length = 0;
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) =>
      lazyStatement(ran, 'lock device', [{ id: 'row-b', curve25519_key: device.curve25519Key, ed25519_key: device.ed25519Key }])) as any);
    vi.mocked(prisma.e2EDevice.update).mockImplementation((() => lazyStatement(ran, 'sign device', {})) as any);
    vi.mocked(prisma.e2EDeviceRegistry.upsert).mockImplementation((() => lazyStatement(ran, 'bump', { version: 4 })) as any);
    expect((await request(createApp()).post(`/api/v1/e2e/devices/${DEVICE_B}/signature`).send({ signature })).status).toBe(200);
    expect(ran).toEqual(['lock device', 'read master', 'sign device', 'bump']);

    for (const fn of [prisma.e2EMasterKey.findUnique, prisma.e2EDevice.update, prisma.e2EDeviceRegistry.upsert]) vi.mocked(fn).mockReset();
  });

  it('the master-key publication answers 400 for the vanished device and writes nothing; the devices are locked in one statement before any device write', async () => {
    const ran: string[] = [];
    const master = makeTestMasterKey('user-1');
    const a = makeTestDevice('user-1', DEVICE_A);
    const b = makeTestDevice('user-1', DEVICE_B);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.e2EMasterKey.upsert).mockImplementation((() => lazyStatement(ran, 'publish master key', { updatedAt: new Date() })) as any);
    // DEVICE_B was deleted with the account while the lock waited; the
    // account row itself is still there
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) => {
      if (rawSql(call) === ACCOUNT_LOCK_SQL) return lazyStatement(ran, 'lock account', [{ id: 'user-1' }]);
      return lazyStatement(ran, rawSql(call) === SIGN_LOCK_SQL ? 'lock devices' : rawSql(call), [
        { id: 'row-a', device_id: DEVICE_A, curve25519_key: a.curve25519Key, ed25519_key: a.ed25519Key },
      ]);
    }) as any);
    vi.mocked(prisma.e2EDevice.update).mockImplementation((() => lazyStatement(ran, 'sign device', {})) as any);
    const body = {
      masterKey: master.masterKey,
      masterSignature: master.masterSignature,
      deviceSignatures: [
        { deviceId: DEVICE_B, signature: master.crossSign(DEVICE_B, b.curve25519Key, b.ed25519Key) },
        { deviceId: DEVICE_A, signature: master.crossSign(DEVICE_A, a.curve25519Key, a.ed25519Key) },
      ],
    };

    const res = await request(createApp()).put('/api/v1/e2e/master-key').send(body);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(`Unknown device in deviceSignatures: ${DEVICE_B}`);
    // the caller's account row first, then one locked read for every device
    // to sign, before any device write
    expect(ran).toEqual(['lock account', 'publish master key', 'lock devices']);
    const lock = vi.mocked(prisma.$queryRaw).mock.calls.find((c) => rawSql(c) === SIGN_LOCK_SQL)!;
    expect(lock.slice(1)).toEqual(['user-1', [DEVICE_B, DEVICE_A]]);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();

    for (const fn of [prisma.e2EMasterKey.findUnique, prisma.e2EMasterKey.upsert, prisma.e2EDevice.update]) vi.mocked(fn).mockReset();
  });
});

// ─── GET /devices/me & /devices/:userId ─────────────────────────────────────

describe('E2E routes — device lists', () => {
  it('lists own devices with the current list version', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A), deviceRow(DEVICE_B)] as any);

    const res = await request(createApp()).get('/api/v1/e2e/devices/me');

    expect(res.status).toBe(200);
    expect(res.body.data.registered).toBe(true);
    expect(res.body.data.listVersion).toBe(7);
    expect(res.body.data.devices).toEqual([
      {
        deviceId: DEVICE_A,
        curve25519Key: `curve-${DEVICE_A}`,
        ed25519Key: `ed-${DEVICE_A}`,
        deviceSignature: `sig-${DEVICE_A}`,
        // pre-cross-signing rows carry no signature — explicit null, not absent
        masterSignature: null,
        createdAt: '2026-07-20T00:00:00.000Z',
      },
      expect.objectContaining({ deviceId: DEVICE_B }),
    ]);
    // list responses never leak private key material or fallback secrets
    expect(JSON.stringify(res.body.data.devices)).not.toContain('fbid');
  });

  it('reports unregistered state for a user with no devices', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([] as any);
    const res = await request(createApp()).get('/api/v1/e2e/devices/me');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      registered: false,
      devices: [],
      listVersion: 7,
      masterKey: null,
      masterSignature: null,
      crossSigning: true,
    });
  });

  it('reports this device key stock when ?deviceId is given', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(17);

    const res = await request(createApp()).get(`/api/v1/e2e/devices/me?deviceId=${DEVICE_A}`);

    expect(res.body.data.registered).toBe(true);
    expect(res.body.data.deviceId).toBe(DEVICE_A);
    expect(res.body.data.oneTimeKeyCount).toBe(17);
    expect(res.body.data.hasFallbackKey).toBe(true);
    expect(prisma.e2EOneTimeKey.count).toHaveBeenCalledWith({ where: { deviceId: `row-${DEVICE_A}` } });
  });

  it('reports registered=false when ?deviceId is not one of the account devices', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    const res = await request(createApp()).get(`/api/v1/e2e/devices/me?deviceId=${DEVICE_B}`);
    expect(res.body.data.registered).toBe(false);
    expect(res.body.data.devices).toHaveLength(1);
    expect(prisma.e2EOneTimeKey.count).not.toHaveBeenCalled();
  });

  it('rejects a malformed ?deviceId', async () => {
    const res = await request(createApp()).get('/api/v1/e2e/devices/me?deviceId=nope');
    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.findMany).not.toHaveBeenCalled();
  });

  it("denies another user's device list without a shared conversation", async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);
    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');
    expect(res.status).toBe(403);
    expect(prisma.e2EDevice.findMany).not.toHaveBeenCalled();
  });

  it("returns a peer's device list when a conversation exists", async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    vi.mocked(prisma.e2EDeviceRegistry.findUnique).mockResolvedValue({ version: 4 } as any);

    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');

    expect(res.status).toBe(200);
    expect(res.body.data.listVersion).toBe(4);
    expect(res.body.data.devices).toHaveLength(1);
    expect(res.body.data.devices[0].deviceSignature).toBe(`sig-${DEVICE_A}`);
    // conversation lookup used the sorted composite key
    expect(prisma.conversation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user1Id_user2Id: { user1Id: 'user-1', user2Id: 'user-2' } } })
    );
  });

  it('returns an empty list (version 0) for peers without devices', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.e2EDeviceRegistry.findUnique).mockResolvedValue(null as any);

    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      devices: [],
      listVersion: 0,
      masterKey: null,
      masterSignature: null,
      crossSigning: true,
    });
  });

  it('allows fetching your own list through the public route without a conversation', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    const res = await request(createApp()).get('/api/v1/e2e/devices/user-1');
    expect(res.status).toBe(200);
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });
});

// ─── The device budgets: which bucket each route is behind ──────────────────
// (what the buckets then do is in e2eProofBudget.test.ts, on the real limiter)

describe('E2E routes — the device budgets', () => {
  beforeEach(() => {
    storedDevice(null);
  });

  it('a registration is behind the attempts bucket and then the hourly one, never the revoke\'s', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-11') } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(rateLimitE2EDeviceAttempt).toHaveBeenCalledTimes(1);
    expect(rateLimitE2EDevice).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rateLimitE2EDeviceAttempt).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(rateLimitE2EDevice).mock.invocationCallOrder[0]);
    expect(chargeDeviceRevoke).not.toHaveBeenCalled();
  });

  it('a revoke is behind the step-up bucket; its own bucket is charged after the password check, and no registration bucket', async () => {
    storedDevice({ id: 'row-a' });

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(200);
    expect(rateLimitPasswordStepUp).toHaveBeenCalledTimes(1);
    expect(chargeDeviceRevoke).toHaveBeenCalledTimes(1);
    const order = (fn: unknown) => vi.mocked(fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(order(rateLimitPasswordStepUp)).toBeLessThan(order(stepUp.requireAccountPassword));
    expect(order(stepUp.requireAccountPassword)).toBeLessThan(order(chargeDeviceRevoke));
    expect(rateLimitE2EDevice).not.toHaveBeenCalled();
    expect(rateLimitE2EDeviceAttempt).not.toHaveBeenCalled();
  });

  it('a revoke refused for its password never charges the revoke\'s own bucket', async () => {
    storedDevice({ id: 'row-a' });

    const missing = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`);
    expect(missing.status).toBe(400);
    stepUp.requireAccountPassword.mockRejectedValueOnce(new PasswordStepUpError());
    const wrong = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);
    expect(wrong.status).toBe(400);

    expect(chargeDeviceRevoke).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
  });

  it('a spent revoke bucket answers the limiters\' 429 before the device is read, and nothing is deleted', async () => {
    storedDevice({ id: 'row-a' });
    vi.mocked(chargeDeviceRevoke).mockRejectedValueOnce(new TooManyRequestsError(120));

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('120');
    expect(res.body).toEqual({ success: false, error: 'Too many requests. Please try again later.' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
  });

  it('the proof is asserted again inside the transaction, only for a write that needs it, with what the request proved', async () => {
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-11') } as any);

    // a new device, proven by a recent sign-in
    const fresh = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(makeTestDevice('user-1', DEVICE_A)));
    expect(fresh.status).toBe(201);
    expect(stepUp.assertCredentialProofHolds).toHaveBeenCalledTimes(1);
    expect(stepUp.assertCredentialProofHolds.mock.calls[0][1]).toEqual({ userId: 'user-1', sid: undefined, admittedVersion: 0, byPassword: false });

    // a new device, proven by the password
    stepUp.assertCredentialProofHolds.mockClear();
    const withPassword = await request(createApp()).put('/api/v1/e2e/devices')
      .send({ ...validRegistration(makeTestDevice('user-1', DEVICE_A)), password: 'the account password' });
    expect(withPassword.status).toBe(201);
    expect(stepUp.assertCredentialProofHolds.mock.calls[0][1]).toMatchObject({ byPassword: true, admittedVersion: 0 });

    // a refusal there writes nothing
    stepUp.assertCredentialProofHolds.mockClear();
    vi.mocked(prisma.e2EDevice.upsert).mockClear();
    stepUp.assertCredentialProofHolds.mockRejectedValueOnce(new DevicePasswordRequiredError());
    const refused = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(makeTestDevice('user-1', DEVICE_A)));
    expect(refused.status).toBe(403);
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
  });

  it('the same device id with the same identity keys is not asked for the proof again', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const body = validRegistration(device);
    storedDevice({ id: 'row-a', curve25519Key: body.curve25519Key, ed25519Key: body.ed25519Key });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'row-a', updatedAt: new Date('2026-07-11') } as any);
    stepUp.signedInRecently.mockResolvedValue(false);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(body);

    expect(res.status).toBe(201);
    expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
  });

  it('a registration never runs the step-up middleware (a password is charged inside the handler, when sent)', async () => {
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-11') } as any);

    await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(makeTestDevice('user-1', DEVICE_A)));
    await request(createApp()).put('/api/v1/e2e/devices')
      .send({ ...validRegistration(makeTestDevice('user-1', DEVICE_B)), password: 'pw' });

    expect(rateLimitPasswordStepUp).not.toHaveBeenCalled();
    expect(stepUp.checkStepUpPasswordInHandler).toHaveBeenCalledTimes(1);
  });

  it('marks the response for the hourly bucket only for the refusals that wrote nothing: the device limit, the missing proof, a wrong password', async () => {
    const outcomes: unknown[] = [];
    /** Records, as the response finishes, what the hourly bucket would read. */
    const watch = (label: string) => vi.mocked(rateLimitE2EDevice).mockImplementationOnce(((_req: any, res: any, next: any) => {
      res.on('finish', () => outcomes.push([label, res.statusCode, res.locals[DEVICE_REGISTRATION_NOT_COUNTED_LOCAL]]));
      next();
    }) as any);
    const send = (body: object) => request(createApp()).put('/api/v1/e2e/devices').send(body);

    watch('at the limit');
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);
    const refused = await send(validRegistration(makeTestDevice('user-1', DEVICE_B)));
    // the status and the sentence the clients match, unchanged
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      success: false,
      error: `Device limit reached (${E2E_LIMITS.MAX_DEVICES}) — revoke a device first`,
    });

    watch('registered');
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-11') } as any);
    await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));

    watch('malformed');
    await send({ deviceId: 'x' });

    watch('account gone');
    vi.mocked(prisma.$queryRaw).mockImplementation((() => Promise.resolve([])) as any);
    await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));

    watch('database failure');
    vi.mocked(prisma.$queryRaw).mockImplementation(defaultQueryRaw as any);
    vi.mocked(prisma.e2EDevice.count).mockRejectedValueOnce(new Error('connection lost'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(validRegistration(makeTestDevice('user-1', DEVICE_B)));

    watch('no proof');
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    stepUp.signedInRecently.mockResolvedValueOnce(false);
    await send(validRegistration(makeTestDevice('user-1', DEVICE_B)));

    watch('wrong password');
    stepUp.checkStepUpPasswordInHandler.mockRejectedValueOnce(new PasswordStepUpError());
    await send({ ...validRegistration(makeTestDevice('user-1', DEVICE_B)), password: 'not it' });

    watch('password bucket spent');
    stepUp.checkStepUpPasswordInHandler.mockRejectedValueOnce(new TooManyRequestsError(900));
    const spent = await send({ ...validRegistration(makeTestDevice('user-1', DEVICE_B)), password: 'pw' });
    expect(spent.headers['retry-after']).toBe('900');

    watch('session read failed');
    stepUp.signedInRecently.mockRejectedValueOnce(new Error('connection lost'));
    await send(validRegistration(makeTestDevice('user-1', DEVICE_B)));
    error.mockRestore();

    expect(outcomes).toEqual([
      ['at the limit', 409, true],
      ['registered', 201, undefined],
      ['malformed', 400, undefined],
      ['account gone', 404, undefined],
      ['database failure', 500, undefined],
      ['no proof', 403, true],
      ['wrong password', 400, true],
      ['password bucket spent', 429, true],
      ['session read failed', 500, undefined],
    ]);
  });
});

// ─── The proof a registration that changes the device list needs ────────────

describe('E2E routes — PUT /devices needs the password or a recent sign-in to add a device or change its keys', () => {
  beforeEach(() => {
    storedDevice(null);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-07-11') } as any);
  });
  const send = (body: object) => request(createApp()).put('/api/v1/e2e/devices').send(body);

  it('a NEW device from a session that proves nothing is 403 with the sentence the clients match, and writes nothing', async () => {
    stepUp.signedInRecently.mockResolvedValue(false);

    const res = await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: DEVICE_PASSWORD_REQUIRED_MESSAGE });
    expect(DEVICE_PASSWORD_REQUIRED_MESSAGE).toBe('Your password is required to set up encryption on this device');
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
    // the session was read before the transaction opened, never under its locks
    expect(stepUp.signedInRecently).toHaveBeenCalledWith('user-1', undefined);
    expect(vi.mocked(stepUp.signedInRecently).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(prisma.$transaction).mock.invocationCallOrder[0]);
  });

  it('NEW identity keys for a known device id from a session that proves nothing are 403, purge nothing and wait for nothing', async () => {
    stepUp.signedInRecently.mockResolvedValue(false);
    storedDevice({ id: 'dev-1', curve25519Key: 'an-older-curve-key', ed25519Key: 'an-older-ed-key' });

    const res = await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));

    expect(res.status).toBe(403);
    expect(res.body.error).toBe(DEVICE_PASSWORD_REQUIRED_MESSAGE);
    // the rows a re-keying purges are not waited for: it is refused anyway
    expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql)).toEqual([ACCOUNT_LOCK_SQL, DEVICE_ROW_LOCK_SQL]);
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });

  it('the SAME device id with the SAME identity keys needs no proof (a retry, a second start, a key refresh)', async () => {
    stepUp.signedInRecently.mockResolvedValue(false);
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice({ id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key });

    const res = await send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EDevice.upsert).toHaveBeenCalledTimes(1);
    expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();
  });

  it('at the device limit the limit\'s 409 comes first, whatever the proof', async () => {
    stepUp.signedInRecently.mockResolvedValue(false);
    vi.mocked(prisma.e2EDevice.count).mockResolvedValue(E2E_LIMITS.MAX_DEVICES);

    const res = await send(validRegistration(makeTestDevice('user-1', DEVICE_B)));

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(`Device limit reached (${E2E_LIMITS.MAX_DEVICES}) — revoke a device first`);
  });

  it('a recent sign-in is proof: a new device registers without a password', async () => {
    const res = await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));

    expect(res.status).toBe(201);
    expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();
  });

  it('a password is proof once checked, and then the session is not read', async () => {
    stepUp.signedInRecently.mockResolvedValue(false);

    const res = await send({ ...validRegistration(makeTestDevice('user-1', DEVICE_A)), password: 'correct' });

    expect(res.status).toBe(201);
    expect(stepUp.checkStepUpPasswordInHandler).toHaveBeenCalledWith(expect.anything(), 'correct');
    expect(stepUp.signedInRecently).not.toHaveBeenCalled();
    expect(vi.mocked(stepUp.checkStepUpPasswordInHandler).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(prisma.$transaction).mock.invocationCallOrder[0]);
  });

  it('a wrong password is its 400 before any transaction, even for a device that needs no proof', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice({ id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key });
    stepUp.checkStepUpPasswordInHandler.mockRejectedValue(new PasswordStepUpError());

    const res = await send({ ...validRegistration(device), password: 'not it' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: 'Password is incorrect' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a password that is not a non-empty string is 400 "Password is required"; null reads as no password', async () => {
    for (const password of ['', 42, ['pw'], { pw: 1 }, true]) {
      const res = await send({ ...validRegistration(makeTestDevice('user-1', DEVICE_A)), password });
      expect(res.status, JSON.stringify(password)).toBe(400);
      expect(res.body.error).toBe('Password is required');
    }
    expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const res = await send({ ...validRegistration(makeTestDevice('user-1', DEVICE_A)), password: null });
    expect(res.status).toBe(201);
    expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();
  });

  it('a session read that fails is a 500, never taken as proof nor as its absence', async () => {
    stepUp.signedInRecently.mockRejectedValue(new Error('connection lost'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));
    error.mockRestore();

    expect(res.status).toBe(500);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a sign-in found no longer recent under the locks is refused with the device sentence, not the key one', async () => {
    stepUp.assertCredentialProofHolds.mockImplementation((async (_tx: unknown, _proof: unknown, refuse: () => Error) => {
      throw refuse();
    }) as any);

    const res = await send(validRegistration(makeTestDevice('user-1', DEVICE_A)));

    expect(res.status).toBe(403);
    expect(res.body.error).toBe(DEVICE_PASSWORD_REQUIRED_MESSAGE);
    expect(stepUp.assertCredentialProofHolds).toHaveBeenCalledWith(
      expect.anything(),
      { userId: 'user-1', sid: undefined, admittedVersion: 0, byPassword: false },
      expect.any(Function),
    );
    expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
  });
});

// ─── DELETE /devices/me/:deviceId ───────────────────────────────────────────

describe('E2E routes — device revocation', () => {
  it('revokes a device, drops its pending shares and bumps the list version', async () => {
    storedDevice({ id: 'row-a' });
    vi.mocked(prisma.e2EDeviceRegistry.upsert).mockResolvedValue({ version: 9 } as any);

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ revoked: true, deviceId: DEVICE_A, listVersion: 9 });
    // the device is read under its lock, scoped to the caller's own slot
    expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql)).toEqual([DEVICE_ROW_LOCK_SQL]);
    expect(vi.mocked(prisma.$queryRaw).mock.calls[0].slice(1)).toEqual(['user-1', DEVICE_A]);
    // one-time keys cascade with the row; undeliverable shares are cleaned up
    expect(prisma.e2EDevice.delete).toHaveBeenCalledWith({ where: { id: 'row-a' } });
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalledWith({
      where: { recipientUserId: 'user-1', recipientDeviceId: DEVICE_A },
    });
    // a pending master-secret handoff is undecryptable once the device is gone
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', recipientDeviceId: DEVICE_A },
    });
    expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalled();
  });

  it('404s for a device the caller does not own, touching nothing', async () => {
    storedDevice(null);
    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_B}`).send(REVOKE_BODY);
    expect(res.status).toBe(404);
    expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });

  it('rejects a malformed deviceId (after the password)', async () => {
    const res = await request(createApp()).delete('/api/v1/e2e/devices/me/nope').send(REVOKE_BODY);
    expect(res.status).toBe(400);
    expect(stepUp.requireAccountPassword).toHaveBeenCalledWith('user-1', REVOKE_BODY.password);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a body without a password, or with one that is not a non-empty string, is 400 "Password is required", before anything else', async () => {
    storedDevice({ id: 'row-a' });
    for (const body of [undefined, {}, { password: '' }, { password: 7 }, { password: null }, { password: ['pw'] }]) {
      const req = request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`);
      const res = await (body === undefined ? req : req.send(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Password is required' });
    }
    // the same for a malformed id: nothing about the device is judged first
    const malformed = await request(createApp()).delete('/api/v1/e2e/devices/me/nope');
    expect(malformed.body.error).toBe('Password is required');
    expect(stepUp.requireAccountPassword).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a wrong password is 400 "Password is incorrect" for a device that exists, one that does not and a malformed id alike, reading nothing of the device', async () => {
    stepUp.requireAccountPassword.mockRejectedValue(new PasswordStepUpError());
    const answers: unknown[] = [];
    for (const [id, row] of [[DEVICE_A, { id: 'row-a' }], [DEVICE_B, null], ['nope', null]] as const) {
      storedDevice(row);
      const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${id}`).send({ password: 'not it' });
      answers.push([res.status, res.body]);
    }
    expect(answers).toEqual(Array(3).fill([400, { success: false, error: 'Password is incorrect' }]));
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.delete).not.toHaveBeenCalled();
  });

  it('marks a wrong password for the step-up bucket, and nothing else', async () => {
    const marks: unknown[] = [];
    const watch = () => vi.mocked(rateLimitPasswordStepUp).mockImplementationOnce(((_req: any, res: any, next: any) => {
      res.on('finish', () => marks.push([res.statusCode, res.locals.stepUpRefused]));
      next();
    }) as any);
    const revoke = (body: object) => request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(body);

    storedDevice({ id: 'row-a' });
    watch();
    await revoke(REVOKE_BODY);
    watch();
    await revoke({});
    watch();
    stepUp.requireAccountPassword.mockRejectedValueOnce(new PasswordStepUpError());
    await revoke({ password: 'not it' });
    watch();
    storedDevice(null);
    await revoke(REVOKE_BODY);

    expect(marks).toEqual([[200, undefined], [400, undefined], [400, true], [404, undefined]]);
  });

  it('checks the password before the device row is locked', async () => {
    storedDevice({ id: 'row-a' });
    await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);
    expect(vi.mocked(stepUp.requireAccountPassword).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(prisma.$transaction).mock.invocationCallOrder[0]);
  });
});

// ─── POST /devices/me/keys ───────────────────────────────────────────────────

describe('E2E routes — key replenishment', () => {
  const DEVICE_LOCK_SQL = 'SELECT id, curve25519_key, ed25519_key FROM e2e_devices WHERE user_id = ? AND device_id = ? FOR UPDATE';

  /** The device lock finds the row the route's first read found (the device as it stands). */
  function lockFindsTheDeviceRead() {
    vi.mocked(prisma.$queryRaw).mockImplementation((async (...call: unknown[]) => {
      if (rawSql(call) !== DEVICE_LOCK_SQL) return defaultQueryRaw(...call);
      const read = await vi.mocked(prisma.e2EDevice.findUnique).mock.results.at(-1)?.value;
      return read ? [{ id: read.id, curve25519_key: read.curve25519Key, ed25519_key: read.ed25519Key }] : [];
    }) as any);
  }

  function knownDevice(device: ReturnType<typeof makeTestDevice>) {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    } as any);
  }

  beforeEach(() => {
    lockFindsTheDeviceRead();
  });

  it('requires a deviceId', async () => {
    const res = await request(createApp()).post('/api/v1/e2e/devices/me/keys').send({ oneTimeKeys: [] });
    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
  });

  it('requires a registered device', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [] });
    expect(res.status).toBe(403);
  });

  it('uploads new one-time keys after verifying their v2 signatures', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    } as any);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValueOnce(10).mockResolvedValueOnce(12);

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1'), device.oneTimeKey('N2')] });

    expect(res.status).toBe(200);
    expect(res.body.data.oneTimeKeyCount).toBe(12);
    expect(prisma.e2EOneTimeKey.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
  });

  it("rejects one-time keys signed for a different device slot", async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const otherSlot = makeTestDevice('user-1', DEVICE_B);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    } as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [otherSlot.oneTimeKey('N1')] });

    expect(res.status).toBe(400);
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
  });

  it('rejects uploads that would exceed the storage cap', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    } as any);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(E2E_LIMITS.MAX_STORED_OTKS);

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')] });
    expect(res.status).toBe(409);
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
  });

  it('rotates the fallback key', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    } as any);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(5);
    const fallback = device.oneTimeKey('FB2');

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, fallbackKey: fallback });
    expect(res.status).toBe(200);
    expect(prisma.e2EDevice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { fallbackKeyId: fallback.keyId, fallbackKey: fallback.key, fallbackKeySignature: fallback.signature },
      })
    );
  });

  it('rejects an empty upload', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      id: 'dev-1', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key,
    } as any);
    const res = await request(createApp()).post('/api/v1/e2e/devices/me/keys').send({ deviceId: DEVICE_A });
    expect(res.status).toBe(400);
  });

  // ── the stored-key cap is counted under the device row's lock ────────────

  it('locks the DEVICE row FIRST, then counts, inserts and counts again (recorded when each statement runs)', async () => {
    const ran: string[] = [];
    const device = makeTestDevice('user-1', DEVICE_A);
    knownDevice(device);
    vi.mocked(prisma.$queryRaw).mockImplementationOnce(((...call: unknown[]) =>
      lazyStatement(ran, rawSql(call) === DEVICE_LOCK_SQL ? 'lock device' : rawSql(call), [
        { id: 'dev-1', curve25519_key: device.curve25519Key, ed25519_key: device.ed25519Key },
      ])) as any);
    vi.mocked(prisma.e2EOneTimeKey.count)
      .mockImplementationOnce((() => lazyStatement(ran, 'count', 10)) as any)
      .mockImplementationOnce((() => lazyStatement(ran, 'count after', 12)) as any);
    vi.mocked(prisma.e2EOneTimeKey.createMany).mockImplementationOnce((() => lazyStatement(ran, 'insert', { count: 2 })) as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1'), device.oneTimeKey('N2')] });

    expect(res.status).toBe(200);
    expect(res.body.data.oneTimeKeyCount).toBe(12);
    expect(ran).toEqual(['lock device', 'count', 'insert', 'count after']);
    expect(vi.mocked(prisma.$queryRaw).mock.calls[0].slice(1)).toEqual(['user-1', DEVICE_A]);
    // the count and the insert are scoped to the row the lock returned
    expect(prisma.e2EOneTimeKey.count).toHaveBeenNthCalledWith(1, { where: { deviceId: 'dev-1' } });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.$transaction).mock.calls[0][1]).toEqual(LOCK_WAIT_TRANSACTION_OPTIONS);
  });

  it('holds the cap under the lock: an upload past MAX_STORED_OTKS is refused, one up to it goes through', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    knownDevice(device);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValueOnce(E2E_LIMITS.MAX_STORED_OTKS - 1);

    const over = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1'), device.oneTimeKey('N2')] });

    expect(over.status).toBe(409);
    expect(over.body.error).toBe(`Key storage full (${E2E_LIMITS.MAX_STORED_OTKS - 1}/${E2E_LIMITS.MAX_STORED_OTKS})`);
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();

    vi.mocked(prisma.e2EOneTimeKey.count)
      .mockResolvedValueOnce(E2E_LIMITS.MAX_STORED_OTKS - 2)
      .mockResolvedValueOnce(E2E_LIMITS.MAX_STORED_OTKS);
    const upTo = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N3'), device.oneTimeKey('N4')] });

    expect(upTo.status).toBe(200);
    expect(upTo.body.data.oneTimeKeyCount).toBe(E2E_LIMITS.MAX_STORED_OTKS);
    expect(prisma.e2EOneTimeKey.createMany).toHaveBeenCalledTimes(1);
  });

  it('a device gone by the lock (revoked, or its account deleted) answers as an unknown device and writes nothing', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    knownDevice(device);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')], fallbackKey: device.oneTimeKey('FB2') });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('No E2E device registered');
    expect(prisma.e2EOneTimeKey.count).not.toHaveBeenCalled();
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
  });

  it('a device re-registered with new identity keys since the read: the upload is checked again against them, and refused', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    const reRegistered = makeTestDevice('user-1', DEVICE_A);
    knownDevice(device);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { id: 'dev-1', curve25519_key: reRegistered.curve25519Key, ed25519_key: reRegistered.ed25519Key },
    ] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')] });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('oneTimeKey: signature verification failed');
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
  });

  it('an upload over the cap AND with a bad fallback key answers 400 (checked whole, before the count), no longer 409', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    knownDevice(device);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(E2E_LIMITS.MAX_STORED_OTKS);
    const badFallback = { ...device.oneTimeKey('FB2'), key: unpadded(randomBytes(32).toString('base64')) };

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')], fallbackKey: badFallback });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('fallbackKey: signature verification failed');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.e2EOneTimeKey.count).not.toHaveBeenCalled();
  });

  describe('a device re-keyed while its new keys are uploaded', () => {
    it('re-keyed before the first read: an upload signed by the new keys is checked against them and stored', async () => {
      const reKeyed = makeTestDevice('user-1', DEVICE_A);
      knownDevice(reKeyed);
      vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValueOnce(10).mockResolvedValueOnce(11);

      const res = await request(createApp())
        .post('/api/v1/e2e/devices/me/keys')
        .send({ deviceId: DEVICE_A, oneTimeKeys: [reKeyed.oneTimeKey('N1')] });

      expect(res.status).toBe(200);
      expect(prisma.e2EOneTimeKey.createMany).toHaveBeenCalledTimes(1);
    });

    it('re-keyed between the first read and the lock: an upload signed by the new keys fails the first check (400) and locks nothing', async () => {
      // The first read still returned the old keys, so the upload is refused
      // before the transaction; the check under the lock can only refuse an
      // upload that passed against the keys of the first read
      const old = makeTestDevice('user-1', DEVICE_A);
      const reKeyed = makeTestDevice('user-1', DEVICE_A);
      knownDevice(old);

      const res = await request(createApp())
        .post('/api/v1/e2e/devices/me/keys')
        .send({ deviceId: DEVICE_A, oneTimeKeys: [reKeyed.oneTimeKey('N1')] });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('oneTimeKey: signature verification failed');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  it('checks the whole upload before writing: a bad fallback key stores none of the one-time keys', async () => {
    const device = makeTestDevice('user-1', DEVICE_A);
    knownDevice(device);
    const badFallback = { ...device.oneTimeKey('FB2'), key: unpadded(randomBytes(32).toString('base64')) };

    const res = await request(createApp())
      .post('/api/v1/e2e/devices/me/keys')
      .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')], fallbackKey: badFallback });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('fallbackKey: signature verification failed');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
  });

  describe('a deadlock or serialization failure', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { warn.mockRestore(); });

    it('is retried from the device lock, and the upload then succeeds', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      knownDevice(device);
      vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(10);
      vi.mocked(prisma.e2EOneTimeKey.createMany)
        .mockRejectedValueOnce(Object.assign(new Error('write conflict'), { code: 'P2034' }))
        .mockResolvedValueOnce({ count: 1 } as any);

      const res = await request(createApp())
        .post('/api/v1/e2e/devices/me/keys')
        .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')] });

      expect(res.status).toBe(200);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(vi.mocked(prisma.$queryRaw).mock.calls.map(rawSql)).toEqual([DEVICE_LOCK_SQL, DEVICE_LOCK_SQL]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[E2E] The key upload of'));
    });

    it('a conflict on every attempt surfaces after the retry limit; anything else is not retried', async () => {
      const device = makeTestDevice('user-1', DEVICE_A);
      knownDevice(device);
      vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(10);
      for (let i = 0; i <= TRANSACTION_CONFLICT_RETRIES; i++) {
        vi.mocked(prisma.e2EOneTimeKey.createMany).mockRejectedValueOnce(Object.assign(new Error('write conflict'), { code: 'P2034' }));
      }

      const persistent = await request(createApp())
        .post('/api/v1/e2e/devices/me/keys')
        .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N1')] });

      expect(persistent.status).toBe(500);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1 + TRANSACTION_CONFLICT_RETRIES);

      vi.mocked(prisma.$transaction).mockClear();
      vi.mocked(prisma.e2EOneTimeKey.createMany).mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }));
      const other = await request(createApp())
        .post('/api/v1/e2e/devices/me/keys')
        .send({ deviceId: DEVICE_A, oneTimeKeys: [device.oneTimeKey('N2')] });

      expect(other.status).toBe(500);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });
  });
});

// ─── POST /bundles/:userId/:deviceId ────────────────────────────────────────

describe('E2E routes — per-device bundle claim', () => {
  const peerDevice = {
    id: 'dev-2',
    curve25519Key: 'curve-2',
    ed25519Key: 'ed-2',
    deviceSignature: 'devsig-2',
    fallbackKeyId: 'fbid',
    fallbackKey: 'fbkey',
    fallbackKeySignature: 'fbsig',
  };

  it('requires a shared conversation', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);
    const res = await request(createApp()).post(`/api/v1/e2e/bundles/user-2/${DEVICE_A}`);
    expect(res.status).toBe(403);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
  });

  it('rejects a malformed target deviceId', async () => {
    const res = await request(createApp()).post('/api/v1/e2e/bundles/user-2/nope');
    expect(res.status).toBe(400);
  });

  it('404s when the target device does not exist', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp()).post(`/api/v1/e2e/bundles/user-2/${DEVICE_A}`);
    expect(res.status).toBe(404);
  });

  it('pops a one-time key atomically from that device pool', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(peerDevice as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ key_id: 'K1', public_key: 'PK1', signature: 'S1' }]);

    const res = await request(createApp()).post(`/api/v1/e2e/bundles/user-2/${DEVICE_B}`);

    expect(res.status).toBe(200);
    expect(res.body.data.deviceId).toBe(DEVICE_B);
    expect(res.body.data.preKey).toEqual({ keyId: 'K1', key: 'PK1', signature: 'S1', type: 'otk' });
    expect(res.body.data.deviceSignature).toBe('devsig-2');
    expect(prisma.e2EDevice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_deviceId: { userId: 'user-2', deviceId: DEVICE_B } } })
    );
    const sql = (vi.mocked(prisma.$queryRaw).mock.calls[0][0] as unknown as string[]).join('?');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('falls back to the fallback key when one-time keys are exhausted', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(peerDevice as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

    const res = await request(createApp()).post(`/api/v1/e2e/bundles/user-2/${DEVICE_B}`);
    expect(res.status).toBe(200);
    expect(res.body.data.preKey).toEqual({ keyId: 'fbid', key: 'fbkey', signature: 'fbsig', type: 'fallback' });
  });

  it('409s when neither one-time nor fallback keys exist', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
      ...peerDevice, fallbackKeyId: null, fallbackKey: null, fallbackKeySignature: null,
    } as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

    const res = await request(createApp()).post(`/api/v1/e2e/bundles/user-2/${DEVICE_B}`);
    expect(res.status).toBe(409);
  });

  it('lets a device claim a bundle for ANOTHER device of the same account (self-fanout)', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(peerDevice as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ key_id: 'K1', public_key: 'PK1', signature: 'S1' }]);

    const res = await request(createApp()).post(
      `/api/v1/e2e/bundles/user-1/${DEVICE_B}?fromDeviceId=${DEVICE_A}`
    );

    expect(res.status).toBe(200);
    // self-claims skip the conversation gate entirely
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a self-claim for the calling device itself', async () => {
    const res = await request(createApp()).post(
      `/api/v1/e2e/bundles/user-1/${DEVICE_A}?fromDeviceId=${DEVICE_A}`
    );
    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
  });

  it('requires fromDeviceId on a self-claim', async () => {
    const res = await request(createApp()).post(`/api/v1/e2e/bundles/user-1/${DEVICE_B}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/fromDeviceId/i);
  });
});

// ─── POST /keyshares ────────────────────────────────────────────────────────

const shareBody = buildE2EEnvelope(0, 'c2Vzc2lvbktleUNpcGhlcnRleHQ');

function share(over: Record<string, unknown> = {}) {
  return {
    recipientUserId: 'user-2',
    recipientDeviceId: DEVICE_B,
    conversationId: 'conv-1',
    sessionId: 'c2Vzc2lvbklk',
    body: shareBody,
    ...over,
  };
}

describe('E2E routes — POST /keyshares', () => {
  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      { id: 'conv-1', user1Id: 'user-1', user2Id: 'user-2' },
    ] as any);
    // Recipient-device existence check: by default every requested pair exists
    vi.mocked(prisma.e2EDevice.findMany).mockImplementation(((args: any) =>
      Promise.resolve(
        (args?.where?.OR ?? []).map((o: any) => ({ userId: o.userId, deviceId: o.deviceId }))
      )) as any);
    vi.mocked(prisma.e2EKeyShare.count).mockResolvedValue(0);
  });

  it('stores a batch of shares with truthful sender attribution', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share(), share({ recipientDeviceId: 'device-cccc3333' })] });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ stored: 2, evicted: 0, skipped: [] });
    expect(prisma.e2EKeyShare.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          recipientUserId: 'user-2',
          recipientDeviceId: DEVICE_B,
          senderUserId: 'user-1',
          senderDeviceId: DEVICE_A,
          conversationId: 'conv-1',
          sessionId: 'c2Vzc2lvbklk',
          body: shareBody,
        }),
        expect.objectContaining({ recipientDeviceId: 'device-cccc3333' }),
      ],
    });
  });

  it('rejects an unknown sender device (no forged attribution)', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share()] });
    expect(res.status).toBe(403);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('rejects recipients the sender shares no conversation with', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([{ user1Id: 'user-1', user2Id: 'user-2' }] as any);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share(), share({ recipientUserId: 'user-9' })] });
    expect(res.status).toBe(403);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('allows shares addressed to your own other devices in a conversation you are in', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ recipientUserId: 'user-1' })] });
    expect(res.status).toBe(201);
  });

  it('a conversation whose other side was deleted (NULL side): no share to anyone but your own devices', async () => {
    // Nothing writes a NULL side yet; the row is constructed. `other` is then
    // null, and a recipient is a string: only the sender's own devices pass.
    for (const sides of [{ user1Id: 'user-1', user2Id: null }, { user1Id: null, user2Id: 'user-1' }]) {
      vi.mocked(prisma.conversation.findMany).mockResolvedValue([{ id: 'conv-1', ...sides }] as any);
      const toPeer = await request(createApp())
        .post('/api/v1/e2e/keyshares')
        .send({ deviceId: DEVICE_A, shares: [share()] });
      expect(toPeer.status, JSON.stringify(sides)).toBe(403);
      expect(toPeer.body.error).toBe('Recipient is not a participant of this conversation');

      const toSelf = await request(createApp())
        .post('/api/v1/e2e/keyshares')
        .send({ deviceId: DEVICE_A, shares: [share({ recipientUserId: 'user-1' })] });
      expect(toSelf.status, JSON.stringify(sides)).toBe(201);
    }
  });

  it('a conversation with both sides gone (NULL, NULL) admits no sender', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([{ id: 'conv-1', user1Id: null, user2Id: null }] as any);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ recipientUserId: 'user-1' })] });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Not a participant of this conversation');
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('rejects a share for a conversation the sender is not part of', async () => {
    // The gate is per-conversation: a DM peer must not be able to plant a
    // session record labelled with someone else's conversation.
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      { id: 'conv-other', user1Id: 'user-8', user2Id: 'user-9' },
    ] as any);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ conversationId: 'conv-other' })] });
    expect(res.status).toBe(403);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('rejects shares addressed to a device that does not exist (storage bomb)', async () => {
    // Fabricated device ids would never be claimable and never expire.
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([] as any);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ recipientDeviceId: 'device-ffff9999' })] });
    expect(res.status).toBe(400);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('enforces the batch cap and rejects empty batches', async () => {
    const app = createApp();
    expect((await request(app).post('/api/v1/e2e/keyshares').send({ deviceId: DEVICE_A, shares: [] })).status).toBe(400);
    expect((await request(app).post('/api/v1/e2e/keyshares').send({ deviceId: DEVICE_A })).status).toBe(400);

    const tooMany = Array.from({ length: E2E_LIMITS.KEYSHARE_BATCH_MAX + 1 }, () => share());
    const res = await request(app).post('/api/v1/e2e/keyshares').send({ deviceId: DEVICE_A, shares: tooMany });
    expect(res.status).toBe(400);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('validates every field of every share', async () => {
    const app = createApp();
    const bad = [
      share({ recipientDeviceId: 'nope' }),
      share({ recipientUserId: '' }),
      share({ conversationId: '' }),
      share({ sessionId: 'not a session id!' }),
      share({ body: 'not an envelope' }),
      // megolm bodies are not key shares — the transport is pairwise Olm
      share({ body: buildMegolmEnvelope('c2Vzc2lvbklk', 'QWJjZA') }),
      share({ body: 123 }),
    ];
    for (const s of bad) {
      const res = await request(app).post('/api/v1/e2e/keyshares').send({ deviceId: DEVICE_A, shares: [s] });
      expect(res.status).toBe(400);
    }
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('requires a valid sender deviceId', async () => {
    const res = await request(createApp()).post('/api/v1/e2e/keyshares').send({ deviceId: 'x', shares: [share()] });
    expect(res.status).toBe(400);
  });

  it('evicts the oldest pending shares when a recipient inbox is full', async () => {
    vi.mocked(prisma.e2EKeyShare.count).mockResolvedValue(E2E_LIMITS.KEYSHARE_STORE_CAP_PER_SENDER);
    vi.mocked(prisma.e2EKeyShare.findMany).mockResolvedValue([{ id: 'old-1' }, { id: 'old-2' }] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share(), share()] });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ stored: 2, evicted: 2, skipped: [] });
    expect(prisma.e2EKeyShare.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: 'asc' }, take: 2 })
    );
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['old-1', 'old-2'] } } });
    expect(prisma.e2EKeyShare.createMany).toHaveBeenCalled();
  });

  it('rejects an oversized key-share body', async () => {
    const huge = JSON.stringify({ v: 1, e: 'olm1', t: 0, b: 'Q'.repeat(E2E_LIMITS.KEYSHARE_BODY_MAX) });
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ body: huge })] });
    expect(res.status).toBe(400);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('enforces a global per-sender ceiling (conversations are attacker-chosen)', async () => {
    // The per-recipient cap alone is no bound: anyone can open a DM with anyone.
    vi.mocked(prisma.e2EKeyShare.count).mockResolvedValue(E2E_LIMITS.KEYSHARE_SENDER_TOTAL_CAP);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share()] });
    expect(res.status).toBe(409);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('scopes the inbox cap and eviction to the SENDER (no cross-sender flushing)', async () => {
    // Otherwise anyone sharing a DM with the victim could flood their inbox and
    // evict the session keys a legitimate peer had queued for them.
    vi.mocked(prisma.e2EKeyShare.count).mockResolvedValue(E2E_LIMITS.KEYSHARE_STORE_CAP_PER_SENDER);
    vi.mocked(prisma.e2EKeyShare.findMany).mockResolvedValue([{ id: 'own-old-1' }] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share()] });

    expect(res.status).toBe(201);
    const scope = { recipientUserId: 'user-2', recipientDeviceId: DEVICE_B, senderUserId: 'user-1' };
    expect(prisma.e2EKeyShare.count).toHaveBeenCalledWith({ where: scope });
    expect(prisma.e2EKeyShare.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: scope }));
  });

  it('does not evict while the inbox has room', async () => {
    vi.mocked(prisma.e2EKeyShare.count).mockResolvedValue(E2E_LIMITS.KEYSHARE_STORE_CAP_PER_SENDER - 5);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share()] });
    expect(res.status).toBe(201);
    expect(res.body.data.evicted).toBe(0);
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
  });
});

// ─── GET /keyshares ─────────────────────────────────────────────────────────

/** The statement a $queryRaw call ran, its parameters as `?`, and those parameters. */
function rawCall(n = 0): { sql: string; params: unknown[] } {
  const call = vi.mocked(prisma.$queryRaw).mock.calls[n];
  return { sql: (call[0] as unknown as string[]).join('?'), params: call.slice(1) };
}

/** A key-share row as the claim statements return it. */
function claimedRow(id: string, at = '2026-07-25T10:00:00Z') {
  return {
    id,
    sender_user_id: 'user-2',
    sender_device_id: DEVICE_B,
    conversation_id: 'conv-1',
    session_id: 'c2Vzc2lvbklk',
    body: shareBody,
    created_at: new Date(at),
  };
}

/** Either claim takes only shares no live lease holds, on the database's UTC clock. */
const LEASE_FREE = "(leased_until IS NULL OR leased_until <= (now() AT TIME ZONE 'UTC'))";
/** Either claim reads the inbox of the device it was asked for: the recipient's columns, bound in this order. */
const INBOX_OF = 'WHERE recipient_user_id = ? AND recipient_device_id = ?';

describe('E2E routes — GET /keyshares', () => {
  it('claims pending shares atomically and deletes them (the legacy claim, no lease=1)', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      {
        id: 'ks-1',
        sender_user_id: 'user-2',
        sender_device_id: DEVICE_B,
        conversation_id: 'conv-1',
        session_id: 'c2Vzc2lvbklk',
        body: shareBody,
        created_at: new Date('2026-07-25T10:00:00Z'),
      },
    ]);

    const res = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_A}`);

    expect(res.status).toBe(200);
    expect(res.body.data.shares).toEqual([
      {
        id: 'ks-1',
        senderUserId: 'user-2',
        senderDeviceId: DEVICE_B,
        conversationId: 'conv-1',
        sessionId: 'c2Vzc2lvbklk',
        body: shareBody,
        createdAt: '2026-07-25T10:00:00.000Z',
      },
    ]);

    const call = vi.mocked(prisma.$queryRaw).mock.calls[0];
    const sql = (call[0] as unknown as string[]).join('?');
    // claim-and-delete in ONE statement: no window where two pollers both read it
    expect(sql).toContain('DELETE FROM e2e_key_shares');
    expect(sql).toContain('RETURNING');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    // scoped to the caller's own inbox (the recipient columns, never the
    // sender's) and bounded
    expect(sql).toContain(INBOX_OF);
    expect(call.slice(1)).toEqual(['user-1', DEVICE_A, E2E_LIMITS.KEYSHARE_CLAIM_MAX]);
    // oldest first, as the leasing claim scans it: the page limit takes the oldest
    expect(sql).toContain('ORDER BY created_at, id');
    // a claim that deletes on read leaves nothing to acknowledge: no lease is announced
    expect(res.body.data).not.toHaveProperty('leaseMs');
  });

  it('skips, in the legacy claim, the shares a leasing claim holds', async () => {
    // Two clients of one device (a stale tab beside an updated one): the one
    // that deletes on read must not take what the other is importing.
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([]);
    await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_A}`);
    const { sql } = rawCall();
    expect(sql).toContain('DELETE FROM e2e_key_shares');
    expect(sql).toContain(LEASE_FREE);
  });

  it('returns an empty list when the inbox is empty', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([]);
    const res = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_A}`);
    expect(res.status).toBe(200);
    expect(res.body.data.shares).toEqual([]);
  });

  it('answers the page oldest first, whatever order the statement returned it in', async () => {
    // RETURNING guarantees no order, and the client imports a page in the
    // order it is given: a sender's later share must not come before the
    // earlier one whose Olm message sets up the session it rides.
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    const row = (id: string, at: string) => ({
      id,
      sender_user_id: 'user-2',
      sender_device_id: DEVICE_B,
      conversation_id: 'conv-1',
      session_id: 'c2Vzc2lvbklk',
      body: shareBody,
      created_at: new Date(at),
    });
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      row('ks-3', '2026-07-25T10:00:02Z'),
      row('ks-1b', '2026-07-25T10:00:00Z'),
      row('ks-2', '2026-07-25T10:00:01Z'),
      row('ks-1a', '2026-07-25T10:00:00Z'),
    ]);
    const res = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_A}`);
    expect(res.status).toBe(200);
    // ties on the creation time broken by id, as the inbox is scanned
    expect(res.body.data.shares.map((s: { id: string }) => s.id)).toEqual(['ks-1a', 'ks-1b', 'ks-2', 'ks-3']);
  });

  it('refuses to drain an inbox for a device the caller does not own', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_B}`);
    expect(res.status).toBe(403);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('rejects a malformed deviceId', async () => {
    const res = await request(createApp()).get('/api/v1/e2e/keyshares?deviceId=nope');
    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
  });
});

describe('E2E routes — GET /keyshares?lease=1 (the leasing claim)', () => {
  const leaseUrl = (deviceId = DEVICE_A) => `/api/v1/e2e/keyshares?deviceId=${deviceId}&lease=1`;

  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
  });

  it('hands the page out under a lease instead of deleting it, and says so', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([claimedRow('ks-1')]);
    const res = await request(createApp()).get(leaseUrl());

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      shares: [
        {
          id: 'ks-1',
          senderUserId: 'user-2',
          senderDeviceId: DEVICE_B,
          conversationId: 'conv-1',
          sessionId: 'c2Vzc2lvbklk',
          body: shareBody,
          createdAt: '2026-07-25T10:00:00.000Z',
        },
      ],
      // the client acknowledges only what a leasing answer handed out
      leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS,
    });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const { sql, params } = rawCall();
    expect(sql).toContain('UPDATE e2e_key_shares');
    expect(sql).not.toContain('DELETE');
    // set and compared on the database clock, in UTC
    expect(sql).toContain("SET leased_until = (now() AT TIME ZONE 'UTC') + make_interval(secs => ?)");
    expect(sql).toContain(LEASE_FREE);
    expect(sql).toContain('ORDER BY created_at, id');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain('RETURNING');
    // the lease, then the caller's own inbox (the recipient columns, never the sender's), bounded
    expect(sql).toContain(INBOX_OF);
    expect(params).toEqual([E2E_LIMITS.KEYSHARE_LEASE_MS / 1000, 'user-1', DEVICE_A, E2E_LIMITS.KEYSHARE_CLAIM_MAX]);
  });

  it('answers the leased page oldest first too', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      claimedRow('ks-2', '2026-07-25T10:00:01Z'),
      claimedRow('ks-1', '2026-07-25T10:00:00Z'),
    ]);
    const res = await request(createApp()).get(leaseUrl());
    expect(rawCall().sql).toContain('UPDATE e2e_key_shares');
    expect(res.body.data.shares.map((s: { id: string }) => s.id)).toEqual(['ks-1', 'ks-2']);
  });

  it('spends the share budget like the legacy claim, never the acknowledgement one', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([]);
    await request(createApp()).get(leaseUrl());
    expect(rawCall().sql).toContain('UPDATE e2e_key_shares');
    expect(rateLimitE2EShares).toHaveBeenCalledTimes(1);
    expect(rateLimitE2EShareAck).not.toHaveBeenCalled();
  });

  it('refuses a device the caller does not own before any statement runs, after checking the request', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const leasing = await request(createApp()).get(leaseUrl(DEVICE_B));
    const legacy = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_B}`);
    expect(leasing.status).toBe(403);
    // one answer for a device of someone else's and for no device at all
    expect(leasing.body).toEqual(legacy.body);
    expect(prisma.e2EDevice.findUnique).toHaveBeenCalledWith({
      where: { userId_deviceId: { userId: 'user-1', deviceId: DEVICE_B } },
      select: { id: true },
    });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    // a malformed request is refused as such, before the device is looked up
    vi.mocked(prisma.e2EDevice.findUnique).mockClear();
    const malformed = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_B}&lease=on`);
    expect(malformed.status).toBe(400);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
  });

  it.each(['0', 'true', 'yes', ''])('rejects lease=%j: only lease=1 asks for a lease', async (value) => {
    const res = await request(createApp()).get(`/api/v1/e2e/keyshares?deviceId=${DEVICE_A}&lease=${value}`);
    expect(res.status).toBe(400);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('rejects a repeated lease parameter', async () => {
    const res = await request(createApp()).get(`${leaseUrl()}&lease=1`);
    expect(res.status).toBe(400);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('two claims in flight each run one statement of their own, never a read then a write', async () => {
    // The guarantee that two claims never hold one share rests on the
    // statement (FOR UPDATE SKIP LOCKED, the lease re-checked on a row a
    // concurrent claim committed): the route must not split it into a read
    // and a later write, which would hand both claims the same rows.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.mocked(prisma.$queryRaw).mockImplementation((async () => {
      const call = ++calls;
      if (call === 1) await held; // the first statement is still running…
      return call === 1 ? [claimedRow('ks-1')] : [];
    }) as any);
    const app = createApp();
    const first = request(app).get(leaseUrl()).then((r) => r);
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = await request(app).get(leaseUrl()); // …when the second one runs
    release();
    const firstRes = await first;

    expect(firstRes.body.data.shares.map((s: { id: string }) => s.id)).toEqual(['ks-1']);
    expect(second.body.data.shares).toEqual([]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    for (const n of [0, 1]) {
      const { sql } = rawCall(n);
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(sql).toContain(LEASE_FREE);
    }
    expect(prisma.e2EKeyShare.findMany).not.toHaveBeenCalled();
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
  });
});

// ─── POST /keyshares/ack ─────────────────────────────────────────────────────

describe('E2E routes — POST /keyshares/ack', () => {
  const ID_1 = 'cmkeyshare0000000001';
  const ID_2 = 'cmkeyshare0000000002';

  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.e2EKeyShare.deleteMany).mockResolvedValue({ count: 2 } as any);
  });

  it('deletes exactly the named shares of the calling device, and counts them', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares/ack')
      .send({ deviceId: DEVICE_A, ids: [ID_1, ID_2] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { cleared: 2 } });
    // one statement, scoped to this account AND this device; whatever the
    // lease says (an acknowledgement after it passed still deletes)
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.e2EKeyShare.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [ID_1, ID_2] }, recipientUserId: 'user-1', recipientDeviceId: DEVICE_A },
    });
    expect(prisma.e2EKeyShare.findMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('answers ids of another device or account exactly like ids that name nothing', async () => {
    vi.mocked(prisma.e2EKeyShare.deleteMany).mockResolvedValue({ count: 0 } as any);
    const foreign = await request(createApp())
      .post('/api/v1/e2e/keyshares/ack')
      .send({ deviceId: DEVICE_A, ids: [ID_1] }); // someone else's share
    const missing = await request(createApp())
      .post('/api/v1/e2e/keyshares/ack')
      .send({ deviceId: DEVICE_A, ids: [ID_2] }); // no share at all
    expect(foreign.status).toBe(200);
    expect(foreign.body).toEqual({ success: true, data: { cleared: 0 } });
    expect(missing.body).toEqual(foreign.body);
  });

  it('refuses a device the caller does not own, before deleting anything', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares/ack')
      .send({ deviceId: DEVICE_B, ids: [ID_1] });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Unknown device');
    expect(prisma.e2EDevice.findUnique).toHaveBeenCalledWith({
      where: { userId_deviceId: { userId: 'user-1', deviceId: DEVICE_B } },
      select: { id: true },
    });
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['no ids', { deviceId: DEVICE_A }],
    ['an empty list', { deviceId: DEVICE_A, ids: [] }],
    ['ids that are not a list', { deviceId: DEVICE_A, ids: ID_1 }],
    ['more ids than a page', { deviceId: DEVICE_A, ids: Array.from({ length: E2E_LIMITS.KEYSHARE_ACK_MAX + 1 }, (_, i) => `cmkeyshare${String(i).padStart(10, '0')}`) }],
    ['a non-string id', { deviceId: DEVICE_A, ids: [ID_1, 42] }],
    ['a malformed id', { deviceId: DEVICE_A, ids: [ID_1, 'short'] }],
    ['an id with a forbidden character', { deviceId: DEVICE_A, ids: ['cmkeyshare00000000/1'] }],
    ['no deviceId', { ids: [ID_1] }],
    ['a malformed deviceId', { deviceId: 'x', ids: [ID_1] }],
  ])('rejects %s before any lookup', async (_label, body) => {
    const res = await request(createApp()).post('/api/v1/e2e/keyshares/ack').send(body);
    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
    expect(prisma.e2EKeyShare.deleteMany).not.toHaveBeenCalled();
  });

  it('accepts a full page of ids', async () => {
    const ids = Array.from({ length: E2E_LIMITS.KEYSHARE_ACK_MAX }, (_, i) => `cmkeyshare${String(i).padStart(10, '0')}`);
    const res = await request(createApp()).post('/api/v1/e2e/keyshares/ack').send({ deviceId: DEVICE_A, ids });
    expect(res.status).toBe(200);
    expect(vi.mocked(prisma.e2EKeyShare.deleteMany).mock.calls[0][0]).toMatchObject({ where: { id: { in: ids } } });
  });

  it('has a budget of its own: a claim run’s acknowledgements never spend the share-upload budget', async () => {
    await request(createApp()).post('/api/v1/e2e/keyshares/ack').send({ deviceId: DEVICE_A, ids: [ID_1] });
    expect(rateLimitE2EShareAck).toHaveBeenCalledTimes(1);
    expect(rateLimitE2EShares).not.toHaveBeenCalled();
  });
});

// ─── PUT /master-key (cross-signing, spec §14) ───────────────────────────────

describe('E2E routes — PUT /master-key', () => {
  beforeEach(() => {
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.e2EMasterKey.upsert).mockResolvedValue({
      userId: 'user-1',
      publicKey: 'x',
      signature: 'y',
      updatedAt: new Date('2026-07-30T00:00:00Z'),
    } as any);
  });

  it('publishes a self-signed master key and bumps the list version', async () => {
    const master = makeTestMasterKey('user-1');

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    expect(res.body.data.masterKey).toBe(master.masterKey);
    expect(res.body.data.signedDevices).toBe(0);
    expect(res.body.data.listVersion).toBe(3);
    expect(prisma.e2EMasterKey.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1' },
        update: { publicKey: master.masterKey, signature: master.masterSignature },
      })
    );
    // peers key their re-fetch off the registry version
    expect(prisma.e2EDeviceRegistry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' }, update: { version: { increment: 1 } } })
    );
  });

  it('rejects a master key whose self-signature does not verify', async () => {
    const master = makeTestMasterKey('user-1');
    const other = makeTestMasterKey('user-1');

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: other.masterSignature });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/signature verification failed/i);
    expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });

  it('rejects a self-signature made for a DIFFERENT user (no canonical splicing)', async () => {
    // Same key, signature bound to another userId — the canonical includes the
    // user, so a stolen self-signature cannot be replayed into another account.
    const foreign = makeTestMasterKey('user-9');

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: foreign.masterKey, masterSignature: foreign.masterSignature });

    expect(res.status).toBe(400);
    expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
  });

  it('validates masterKey / masterSignature encodings', async () => {
    const app = createApp();
    const master = makeTestMasterKey('user-1');
    const bad = [
      {},
      { masterKey: 'short', masterSignature: master.masterSignature },
      { masterKey: master.masterKey },
      { masterKey: master.masterKey, masterSignature: 'nope' },
      { masterKey: 12, masterSignature: master.masterSignature },
    ];
    for (const body of bad) {
      expect((await request(app).put('/api/v1/e2e/master-key').send(body)).status).toBe(400);
    }
    expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
  });

  it('applies device cross-signatures in the same transaction', async () => {
    const master = makeTestMasterKey('user-1');
    const device = makeTestDevice('user-1', DEVICE_A);
    signableDevices([
      { id: 'row-a', deviceId: DEVICE_A, curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key },
    ]);

    const signature = master.crossSign(DEVICE_A, device.curve25519Key, device.ed25519Key);
    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({
        masterKey: master.masterKey,
        masterSignature: master.masterSignature,
        deviceSignatures: [{ deviceId: DEVICE_A, signature }],
      });

    expect(res.status).toBe(200);
    expect(res.body.data.signedDevices).toBe(1);
    expect(prisma.e2EDevice.update).toHaveBeenCalledWith({
      where: { id: 'row-a' },
      data: { masterSignature: signature },
    });
  });

  it('rejects the WHOLE request when one device signature is bad', async () => {
    const master = makeTestMasterKey('user-1');
    const impostor = makeTestMasterKey('user-1');
    const a = makeTestDevice('user-1', DEVICE_A);
    const b = makeTestDevice('user-1', DEVICE_B);
    signableDevices([
      { id: 'row-a', deviceId: DEVICE_A, curve25519Key: a.curve25519Key, ed25519Key: a.ed25519Key },
      { id: 'row-b', deviceId: DEVICE_B, curve25519Key: b.curve25519Key, ed25519Key: b.ed25519Key },
    ]);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({
        masterKey: master.masterKey,
        masterSignature: master.masterSignature,
        deviceSignatures: [
          { deviceId: DEVICE_A, signature: master.crossSign(DEVICE_A, a.curve25519Key, a.ed25519Key) },
          // signed by a key that is NOT the published master key
          { deviceId: DEVICE_B, signature: impostor.crossSign(DEVICE_B, b.curve25519Key, b.ed25519Key) },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/cross-signature verification failed/i);
  });

  it("rejects signatures for devices that are not the caller's", async () => {
    const master = makeTestMasterKey('user-1');
    const device = makeTestDevice('user-1', DEVICE_B);
    // scoped lookup returns nothing — the device belongs to somebody else
    signableDevices([]);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({
        masterKey: master.masterKey,
        masterSignature: master.masterSignature,
        deviceSignatures: [
          { deviceId: DEVICE_B, signature: master.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key) },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown device/i);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
    // the scoped, locked lookup never leaves the caller's own devices
    const lock = vi.mocked(prisma.$queryRaw).mock.calls.find((c) => rawSql(c) === SIGN_LOCK_SQL)!;
    expect(lock.slice(1)).toEqual(['user-1', [DEVICE_B]]);
  });

  it('validates the deviceSignatures batch shape', async () => {
    const app = createApp();
    const master = makeTestMasterKey('user-1');
    const base = { masterKey: master.masterKey, masterSignature: master.masterSignature };
    const bad = [
      { ...base, deviceSignatures: 'nope' },
      { ...base, deviceSignatures: [{ deviceId: 'x', signature: master.masterSignature }] },
      { ...base, deviceSignatures: [{ deviceId: DEVICE_A, signature: 'nope' }] },
      { ...base, deviceSignatures: [null] },
      // duplicate entries for the same device
      {
        ...base,
        deviceSignatures: [
          { deviceId: DEVICE_A, signature: master.masterSignature },
          { deviceId: DEVICE_A, signature: master.masterSignature },
        ],
      },
      {
        ...base,
        deviceSignatures: Array.from({ length: E2E_LIMITS.MAX_DEVICES + 1 }, (_, i) => ({
          deviceId: `device-zzzz${String(i).padStart(4, '0')}`,
          signature: master.masterSignature,
        })),
      },
    ];
    for (const body of bad) {
      expect((await request(app).put('/api/v1/e2e/master-key').send(body)).status).toBe(400);
    }
    expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
  });

  it('clears stale cross-signatures when the master key is REPLACED', async () => {
    // Every stored signature was made by the old key: it would fail on every
    // client, so serving it would only produce confusing "unsigned" states.
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: 'AAAAold' } as any);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    expect(prisma.e2EDevice.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      data: { masterSignature: null },
    });
  });

  it('drops the message-key backups the replacement just orphaned', async () => {
    // Those rows are sealed under a subkey derived from the OLD master seed, so
    // nothing can ever read them again. The client also asks for this, but as a
    // separate best-effort DELETE whose branch never runs again once the device
    // holds the new key — so one dropped connection left them forever, counting
    // against a per-account cap that REFUSES rather than evicts, until backup
    // stopped accepting anything at all. Atomic with the replacement is the
    // only place this is reliable.
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: 'AAAAold' } as any);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    expect(prisma.e2EMessageKeyBackup.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
    });
  });

  it('keeps message-key backups when the SAME master key is re-published', async () => {
    // Re-publishing is idempotent, not an identity change: the subkey is
    // unchanged, so those rows are still readable and dropping them would
    // destroy the account's history for every device that joins later.
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
  });

  it('does NOT clear signatures when re-publishing the same master key', async () => {
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    expect(prisma.e2EDevice.updateMany).not.toHaveBeenCalled();
  });
});

// ─── POST /devices/:deviceId/signature ──────────────────────────────────────

describe('E2E routes — device cross-signature', () => {
  it('stores a valid cross-signature and bumps the list version', async () => {
    const master = makeTestMasterKey('user-1');
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice({
      id: 'row-b',
      curve25519Key: device.curve25519Key,
      ed25519Key: device.ed25519Key,
    });
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);
    vi.mocked(prisma.e2EDeviceRegistry.upsert).mockResolvedValue({ version: 11 } as any);

    const signature = master.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key);
    const res = await request(createApp())
      .post(`/api/v1/e2e/devices/${DEVICE_B}/signature`)
      .send({ signature });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deviceId: DEVICE_B, signed: true, listVersion: 11 });
    expect(prisma.e2EDevice.update).toHaveBeenCalledWith({
      where: { id: 'row-b' },
      data: { masterSignature: signature },
    });
  });

  it('rejects a signature made by a key other than the published master key', async () => {
    const master = makeTestMasterKey('user-1');
    const impostor = makeTestMasterKey('user-1');
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice({
      id: 'row-b',
      curve25519Key: device.curve25519Key,
      ed25519Key: device.ed25519Key,
    });
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);

    const res = await request(createApp())
      .post(`/api/v1/e2e/devices/${DEVICE_B}/signature`)
      .send({ signature: impostor.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key) });

    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
    expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
  });

  it('rejects a signature over a DIFFERENT device identity', async () => {
    // The canonical binds the deviceId and both keys — a signature minted for
    // device A can never be moved onto device B's slot.
    const master = makeTestMasterKey('user-1');
    const a = makeTestDevice('user-1', DEVICE_A);
    const b = makeTestDevice('user-1', DEVICE_B);
    storedDevice({
      id: 'row-b',
      curve25519Key: b.curve25519Key,
      ed25519Key: b.ed25519Key,
    });
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);

    const res = await request(createApp())
      .post(`/api/v1/e2e/devices/${DEVICE_B}/signature`)
      .send({ signature: master.crossSign(DEVICE_A, a.curve25519Key, a.ed25519Key) });

    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
  });

  it('404s for a device the caller does not own', async () => {
    storedDevice(null);
    const master = makeTestMasterKey('user-1');

    const res = await request(createApp())
      .post(`/api/v1/e2e/devices/${DEVICE_B}/signature`)
      .send({ signature: master.masterSignature });

    expect(res.status).toBe(404);
    // the locked read, scoped to the caller's own slot
    expect(vi.mocked(prisma.$queryRaw).mock.calls[0].slice(1)).toEqual(['user-1', DEVICE_B]);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
  });

  it('409s when the account has no published master key', async () => {
    const device = makeTestDevice('user-1', DEVICE_B);
    const master = makeTestMasterKey('user-1');
    storedDevice({
      id: 'row-b',
      curve25519Key: device.curve25519Key,
      ed25519Key: device.ed25519Key,
    });
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);

    const res = await request(createApp())
      .post(`/api/v1/e2e/devices/${DEVICE_B}/signature`)
      .send({ signature: master.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key) });

    expect(res.status).toBe(409);
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
  });

  it('validates the deviceId and the signature encoding', async () => {
    const app = createApp();
    const master = makeTestMasterKey('user-1');
    expect(
      (await request(app).post('/api/v1/e2e/devices/nope/signature').send({ signature: master.masterSignature })).status
    ).toBe(400);
    expect((await request(app).post(`/api/v1/e2e/devices/${DEVICE_A}/signature`).send({})).status).toBe(400);
    expect((await request(app).post(`/api/v1/e2e/devices/${DEVICE_A}/signature`).send({ signature: 'short' })).status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// ─── Device lists carry the master key (spec §14) ───────────────────────────

describe('E2E routes — device lists with cross-signing', () => {
  it("returns a peer's master key and per-device cross-signature", async () => {
    const master = makeTestMasterKey('user-2');
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([
      deviceRow(DEVICE_A, { masterSignature: 'cross-a' }),
      deviceRow(DEVICE_B, { masterSignature: null }),
    ] as any);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({
      publicKey: master.masterKey,
      signature: master.masterSignature,
    } as any);

    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');

    expect(res.status).toBe(200);
    expect(res.body.data.masterKey).toBe(master.masterKey);
    expect(res.body.data.masterSignature).toBe(master.masterSignature);
    expect(res.body.data.devices[0].masterSignature).toBe('cross-a');
    // an unsigned device still appears — fanout is warn-not-block
    expect(res.body.data.devices[1].masterSignature).toBeNull();
    expect(prisma.e2EMasterKey.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-2' } })
    );
  });

  it('lists devices registered BEFORE cross-signing without crashing (D11)', async () => {
    // Legacy rows have no master_signature value at all.
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);

    const res = await request(createApp()).get('/api/v1/e2e/devices/me');

    expect(res.status).toBe(200);
    expect(res.body.data.devices[0].masterSignature).toBeNull();
    expect(res.body.data.masterKey).toBeNull();
    expect(res.body.data.masterSignature).toBeNull();
  });

  it('includes the master key in the ?deviceId form of /devices/me', async () => {
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([
      deviceRow(DEVICE_A, { masterSignature: 'cross-a' }),
    ] as any);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(5);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({
      publicKey: master.masterKey,
      signature: master.masterSignature,
    } as any);

    const res = await request(createApp()).get(`/api/v1/e2e/devices/me?deviceId=${DEVICE_A}`);

    expect(res.status).toBe(200);
    expect(res.body.data.masterKey).toBe(master.masterKey);
    expect(res.body.data.devices[0].masterSignature).toBe('cross-a');
  });

  // The capability flag is how a client tells "this node predates cross-signing"
  // apart from "this account has no master key yet". Reading the second from a
  // node that means the first mints a REPLACEMENT master key and resets account
  // trust for every peer, so its presence is load-bearing during a rolling
  // deploy — on both list endpoints, and on the keyless responses in particular.
  it('advertises the cross-signing capability on GET /devices/me', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);

    const res = await request(createApp()).get('/api/v1/e2e/devices/me');

    expect(res.status).toBe(200);
    expect(res.body.data.crossSigning).toBe(true);
    // ...precisely in the case a client could otherwise misread: no master key
    expect(res.body.data.masterKey).toBeNull();
  });

  it('advertises the cross-signing capability on the ?deviceId form of /devices/me', async () => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_A)] as any);
    vi.mocked(prisma.e2EOneTimeKey.count).mockResolvedValue(3);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);

    const res = await request(createApp()).get(`/api/v1/e2e/devices/me?deviceId=${DEVICE_A}`);

    expect(res.status).toBe(200);
    expect(res.body.data.registered).toBe(true);
    expect(res.body.data.crossSigning).toBe(true);
  });

  it("advertises the cross-signing capability on a peer's GET /devices/:userId", async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([deviceRow(DEVICE_B)] as any);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);

    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');

    expect(res.status).toBe(200);
    expect(res.body.data.crossSigning).toBe(true);
    expect(res.body.data.masterKey).toBeNull();
  });

  it('advertises the capability even when the device list is empty', async () => {
    // The emptiest possible response is still the one a bootstrapping client
    // reads before deciding whether to mint a master key.
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);

    const mine = await request(createApp()).get('/api/v1/e2e/devices/me');
    expect(mine.body.data.registered).toBe(false);
    expect(mine.body.data.crossSigning).toBe(true);

    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
    const peer = await request(createApp()).get('/api/v1/e2e/devices/user-2');
    expect(peer.body.data.devices).toEqual([]);
    expect(peer.body.data.crossSigning).toBe(true);
  });
});

// ─── Master-secret transfers (device approval, spec §14) ────────────────────

const transferBody = buildE2EEnvelope(0, 'bWFzdGVyU2VjcmV0Q2lwaGVydGV4dA');

function transfer(over: Record<string, unknown> = {}) {
  return { recipientDeviceId: DEVICE_B, body: transferBody, ...over };
}

describe('E2E routes — POST /master-transfers', () => {
  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    // Ownership check: by default every requested recipient is one of ours
    vi.mocked(prisma.e2EDevice.findMany).mockImplementation(((args: any) =>
      Promise.resolve(((args?.where?.deviceId?.in ?? []) as string[]).map((deviceId) => ({ deviceId })))) as any);
    vi.mocked(prisma.e2EMasterTransfer.count).mockResolvedValue(0);
  });

  it('queues a transfer for another device of the SAME account', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers')
      .send({ deviceId: DEVICE_A, transfers: [transfer()] });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ stored: 1, evicted: 0 });
    expect(prisma.e2EMasterTransfer.createMany).toHaveBeenCalledWith({
      data: [{ userId: 'user-1', recipientDeviceId: DEVICE_B, senderDeviceId: DEVICE_A, body: transferBody }],
    });
    // there is no recipientUserId anywhere: the mailbox is structurally self-only
    expect(prisma.e2EDevice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1', deviceId: { in: [DEVICE_B] } } })
    );
  });

  it('rejects a recipient device belonging to another user (cross-user attempt)', async () => {
    // The scoped lookup simply never finds it — no cross-user path exists.
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers')
      .send({ deviceId: DEVICE_A, transfers: [transfer({ recipientDeviceId: 'device-ffff9999' })] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown recipient device/i);
    expect(prisma.e2EMasterTransfer.createMany).not.toHaveBeenCalled();
  });

  it('rejects an unknown sender device (no forged attribution)', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers')
      .send({ deviceId: DEVICE_A, transfers: [transfer()] });
    expect(res.status).toBe(403);
    expect(prisma.e2EMasterTransfer.createMany).not.toHaveBeenCalled();
  });

  it('refuses a transfer addressed to the sending device itself', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers')
      .send({ deviceId: DEVICE_A, transfers: [transfer({ recipientDeviceId: DEVICE_A })] });
    expect(res.status).toBe(400);
    expect(prisma.e2EMasterTransfer.createMany).not.toHaveBeenCalled();
  });

  it('enforces the batch cap and rejects empty batches', async () => {
    const app = createApp();
    expect(
      (await request(app).post('/api/v1/e2e/master-transfers').send({ deviceId: DEVICE_A, transfers: [] })).status
    ).toBe(400);
    expect((await request(app).post('/api/v1/e2e/master-transfers').send({ deviceId: DEVICE_A })).status).toBe(400);

    const tooMany = Array.from({ length: E2E_LIMITS.MASTER_TRANSFER_BATCH_MAX + 1 }, () => transfer());
    expect(
      (await request(app).post('/api/v1/e2e/master-transfers').send({ deviceId: DEVICE_A, transfers: tooMany })).status
    ).toBe(400);
    expect(prisma.e2EMasterTransfer.createMany).not.toHaveBeenCalled();
  });

  it('validates every field of every transfer', async () => {
    const app = createApp();
    const bad = [
      transfer({ recipientDeviceId: 'nope' }),
      transfer({ body: 'not an envelope' }),
      // megolm bodies are not pairwise transfers
      transfer({ body: buildMegolmEnvelope('c2Vzc2lvbklk', 'QWJjZA') }),
      transfer({ body: 123 }),
      transfer({ body: JSON.stringify({ v: 1, e: 'olm1', t: 0, b: 'Q'.repeat(E2E_LIMITS.KEYSHARE_BODY_MAX) }) }),
      null,
    ];
    for (const t of bad) {
      const res = await request(app).post('/api/v1/e2e/master-transfers').send({ deviceId: DEVICE_A, transfers: [t] });
      expect(res.status).toBe(400);
    }
    expect(
      (await request(app).post('/api/v1/e2e/master-transfers').send({ deviceId: 'x', transfers: [transfer()] })).status
    ).toBe(400);
    expect(prisma.e2EMasterTransfer.createMany).not.toHaveBeenCalled();
  });

  it('evicts the oldest pending transfers when the per-device cap is reached', async () => {
    vi.mocked(prisma.e2EMasterTransfer.count).mockResolvedValue(E2E_LIMITS.MASTER_TRANSFER_STORE_CAP);
    vi.mocked(prisma.e2EMasterTransfer.findMany).mockResolvedValue([{ id: 'old-1' }] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers')
      .send({ deviceId: DEVICE_A, transfers: [transfer()] });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ stored: 1, evicted: 1 });
    expect(prisma.e2EMasterTransfer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1', recipientDeviceId: DEVICE_B },
        orderBy: { createdAt: 'asc' },
        take: 1,
      })
    );
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['old-1'] } } });
  });

  it('does not evict while the mailbox has room', async () => {
    vi.mocked(prisma.e2EMasterTransfer.count).mockResolvedValue(1);
    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers')
      .send({ deviceId: DEVICE_A, transfers: [transfer()] });
    expect(res.status).toBe(201);
    expect(res.body.data.evicted).toBe(0);
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
  });
});

/** A pending transfer row as prisma returns it (cuid id, Date createdAt). */
function transferRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    senderDeviceId: DEVICE_B,
    body: transferBody,
    createdAt: new Date('2026-07-30T10:00:00Z'),
    ...over,
  };
}

/** Valid cuid-shaped transfer ids (the route bounds them with /^[a-z0-9]{20,40}$/). */
function transferId(n: number): string {
  return `cm${String(n).padStart(22, '0')}`;
}

describe('E2E routes — GET /master-transfers', () => {
  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
  });

  it('reads pending transfers WITHOUT consuming them', async () => {
    // Draining on read would make the read itself the point of no return: the
    // approving device cross-signs right after queueing, so a claimant that
    // reads and then fails would be permanently signed and permanently keyless.
    vi.mocked(prisma.e2EMasterTransfer.findMany).mockResolvedValue([transferRow(transferId(1))] as any);

    const res = await request(createApp()).get(`/api/v1/e2e/master-transfers?deviceId=${DEVICE_A}`);

    expect(res.status).toBe(200);
    expect(res.body.data.transfers).toEqual([
      { id: transferId(1), senderDeviceId: DEVICE_B, body: transferBody, createdAt: '2026-07-30T10:00:00.000Z' },
    ]);
    // Scoped to the caller's own mailbox, deterministically ordered, bounded.
    expect(prisma.e2EMasterTransfer.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', recipientDeviceId: DEVICE_A },
      select: { id: true, senderDeviceId: true, body: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: E2E_LIMITS.MASTER_TRANSFER_STORE_CAP,
    });
    // Nothing is removed — not through the ORM and not through raw SQL.
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns the SAME rows on a second read (a failed import can retry)', async () => {
    // Backed by a store that only the ack route may mutate: if the read deleted,
    // the second call would come back empty.
    const store = [transferRow(transferId(1)), transferRow(transferId(2), { senderDeviceId: 'device-cccc3333' })];
    vi.mocked(prisma.e2EMasterTransfer.findMany).mockImplementation((async () => store) as any);

    const app = createApp();
    const first = await request(app).get(`/api/v1/e2e/master-transfers?deviceId=${DEVICE_A}`);
    const second = await request(app).get(`/api/v1/e2e/master-transfers?deviceId=${DEVICE_A}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.data.transfers.map((t: { id: string }) => t.id)).toEqual([transferId(1), transferId(2)]);
    expect(second.body.data.transfers).toEqual(first.body.data.transfers);
    expect(store).toHaveLength(2);
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
  });

  it('returns an empty list when nothing is pending', async () => {
    vi.mocked(prisma.e2EMasterTransfer.findMany).mockResolvedValue([] as any);
    const res = await request(createApp()).get(`/api/v1/e2e/master-transfers?deviceId=${DEVICE_A}`);
    expect(res.status).toBe(200);
    expect(res.body.data.transfers).toEqual([]);
  });

  it('refuses to read a mailbox for a device the caller does not own', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);
    const res = await request(createApp()).get(`/api/v1/e2e/master-transfers?deviceId=${DEVICE_B}`);
    expect(res.status).toBe(403);
    expect(prisma.e2EMasterTransfer.findMany).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_deviceId: { userId: 'user-1', deviceId: DEVICE_B } } })
    );
  });

  it('rejects a malformed deviceId', async () => {
    const res = await request(createApp()).get('/api/v1/e2e/master-transfers?deviceId=nope');
    expect(res.status).toBe(400);
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
    expect(prisma.e2EMasterTransfer.findMany).not.toHaveBeenCalled();
  });
});

// ─── POST /master-transfers/ack ─────────────────────────────────────────────
// The delete half of the read/ack split above: the claimant drops rows it has
// finished with (imported, or rejected as unusable). The where clause is the
// whole security boundary — it must pin the caller's OWN account and the device
// it just proved it owns, never anything taken from the request body.

describe('E2E routes — POST /master-transfers/ack', () => {
  /**
   * Stands in for the table so the where clause is actually exercised: rows the
   * clause does not select survive, exactly as postgres would leave them.
   */
  function seedStore(rows: Array<{ id: string; userId: string; recipientDeviceId: string }>) {
    vi.mocked(prisma.e2EMasterTransfer.deleteMany).mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const ids: string[] = where.id?.in ?? [];
      // An absent scope key means "no filter", exactly as postgres would read
      // it — so dropping one from the route widens the blast radius here too.
      const matched = rows.filter(
        (r) =>
          ids.includes(r.id) &&
          (where.userId === undefined || r.userId === where.userId) &&
          (where.recipientDeviceId === undefined || r.recipientDeviceId === where.recipientDeviceId)
      );
      for (const m of matched) rows.splice(rows.indexOf(m), 1);
      return { count: matched.length };
    }) as any);
    return rows;
  }

  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.e2EMasterTransfer.deleteMany).mockResolvedValue({ count: 0 } as any);
  });

  it('clears the acked rows and reports how many went', async () => {
    const store = seedStore([
      { id: transferId(1), userId: 'user-1', recipientDeviceId: DEVICE_A },
      { id: transferId(2), userId: 'user-1', recipientDeviceId: DEVICE_A },
      { id: transferId(3), userId: 'user-1', recipientDeviceId: DEVICE_A },
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: [transferId(1), transferId(2)] });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ cleared: 2 });
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [transferId(1), transferId(2)] }, userId: 'user-1', recipientDeviceId: DEVICE_A },
    });
    // The unacked row is untouched — acking is per-row, not a mailbox flush.
    expect(store.map((r) => r.id)).toEqual([transferId(3)]);
  });

  it('reports cleared:0 for ids that matched nothing (idempotent re-ack)', async () => {
    seedStore([]);
    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: [transferId(1)] });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ cleared: 0 });
  });

  it("cannot clear another account's rows, even with the right row ids", async () => {
    // The userId in the where clause comes from the session, never the payload:
    // a leaked/guessed cuid must not let user-1 flush user-9's mailbox.
    const store = seedStore([
      { id: transferId(1), userId: 'user-9', recipientDeviceId: DEVICE_A },
      { id: transferId(2), userId: 'user-9', recipientDeviceId: DEVICE_A },
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: [transferId(1), transferId(2)], userId: 'user-9' });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ cleared: 0 });
    // the spoofed userId is ignored — the clause pins the authenticated caller
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [transferId(1), transferId(2)] }, userId: 'user-1', recipientDeviceId: DEVICE_A },
    });
    expect(store).toHaveLength(2);
  });

  it("cannot clear another DEVICE's rows of the same account", async () => {
    // Sibling devices share a userId, so the device scope is what keeps one
    // device from flushing the approval a sibling has not imported yet.
    const store = seedStore([
      { id: transferId(1), userId: 'user-1', recipientDeviceId: DEVICE_B },
      { id: transferId(2), userId: 'user-1', recipientDeviceId: DEVICE_A },
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: [transferId(1), transferId(2)], recipientDeviceId: DEVICE_B });

    expect(res.status).toBe(200);
    // only its OWN row went; the sibling's survives
    expect(res.body.data).toEqual({ cleared: 1 });
    expect(store.map((r) => r.id)).toEqual([transferId(1)]);
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [transferId(1), transferId(2)] }, userId: 'user-1', recipientDeviceId: DEVICE_A },
    });
  });

  it('403s for a device the caller does not own, deleting nothing', async () => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue(null);

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_B, ids: [transferId(1)] });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/unknown device/i);
    // ownership is proved by the composite lookup, not by the body
    expect(prisma.e2EDevice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_deviceId: { userId: 'user-1', deviceId: DEVICE_B } } })
    );
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects a missing or empty ids array', async () => {
    const app = createApp();
    for (const ids of [undefined, [], 'nope', {}, null]) {
      const res = await request(app).post('/api/v1/e2e/master-transfers/ack').send({ deviceId: DEVICE_A, ids });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/ids/i);
    }
    // validation runs before the device lookup and before any delete
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects more ids than a mailbox can ever hold', async () => {
    const tooMany = Array.from({ length: E2E_LIMITS.MASTER_TRANSFER_STORE_CAP + 1 }, (_, i) => transferId(i));

    const res = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: tooMany });

    expect(res.status).toBe(400);
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();

    // exactly at the cap is fine
    const atCap = tooMany.slice(0, E2E_LIMITS.MASTER_TRANSFER_STORE_CAP);
    const ok = await request(createApp())
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: atCap });
    expect(ok.status).toBe(200);
    expect(prisma.e2EMasterTransfer.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: atCap } }) })
    );
  });

  it('rejects ids that are not id-shaped (nothing unbounded reaches the query)', async () => {
    const app = createApp();
    // The guard is on length and charset, not on today's id generator: pinning
    // it to cuid would turn a later move to cuid2/uuid into a silent 400 on
    // every ack. So a uuid passes and only genuinely malformed input fails.
    const bad: unknown[] = [
      'short',
      'a'.repeat(15),
      'a'.repeat(65),
      'cm000000000000000.01',
      "cm0000000000000000001' OR 1=1 --",
      'cm00000000 000000001',
      123,
      null,
      { id: transferId(1) },
    ];
    for (const id of bad) {
      const res = await request(app).post('/api/v1/e2e/master-transfers/ack').send({ deviceId: DEVICE_A, ids: [id] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/transfer id/i);
    }
    // one bad entry rejects the whole batch, not just itself
    const mixed = await request(app)
      .post('/api/v1/e2e/master-transfers/ack')
      .send({ deviceId: DEVICE_A, ids: [transferId(1), 'nope'] });
    expect(mixed.status).toBe(400);
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();

    // shapes a future id generator could produce must NOT be rejected
    for (const id of ['3f8b1c2e-4d5a-6b7c-8d9e-0f1a2b3c4d5e', 'A'.repeat(24), 'k1_2-3aBc9XyZ0000000']) {
      const res = await request(app).post('/api/v1/e2e/master-transfers/ack').send({ deviceId: DEVICE_A, ids: [id] });
      expect(res.status).toBe(200);
    }
  });

  it('rejects a missing or malformed deviceId before anything else', async () => {
    const app = createApp();
    for (const deviceId of [undefined, 'x', 'has spaces here', 'x'.repeat(33), 'bad/chars+here']) {
      const res = await request(app)
        .post('/api/v1/e2e/master-transfers/ack')
        .send({ deviceId, ids: [transferId(1)] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/deviceId/i);
    }
    expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
    expect(prisma.e2EMasterTransfer.deleteMany).not.toHaveBeenCalled();
  });
});

// ─── Encrypted key backup (spec §15) ────────────────────────────────────────
// One opaque blob per account, sealed under a recovery key the server never
// sees. Every route is scoped to the authenticated caller and takes no userId
// anywhere, so the tests below back the mock with a real two-account table:
// a route that dropped or widened its scope reads, replaces or deletes the
// OTHER account's row here — a visible leak, not merely a different argument.

/** Opaque ciphertext as far as the server is concerned — never parsed. */
const BACKUP_BLOB = 'v1.YmFja3VwLWNpcGhlcnRleHQtZm9yLXVzZXItMQ';
const OTHER_BLOB = 'v1.YmFja3VwLWNpcGhlcnRleHQtZm9yLXVzZXItOQ';

interface BackupRow {
  userId: string;
  blob: string;
  createdAt: Date;
  updatedAt: Date;
}

const CREATED_AT = new Date('2026-07-25T09:00:00Z');
const UPDATED_AT = new Date('2026-07-31T12:00:00Z');

function backupRow(userId: string, blob: string): BackupRow {
  return { userId, blob, createdAt: CREATED_AT, updatedAt: CREATED_AT };
}

/**
 * Stands in for `e2e_key_backups`: every mock resolves `where` against the real
 * rows, and an absent scope key reads as "no filter" exactly as postgres would
 * treat a missing WHERE clause. So a handler that stopped pinning the session's
 * userId does not just assert differently here — it reaches another account.
 */
function seedBackups(rows: BackupRow[]) {
  const match = (r: BackupRow, where: { userId?: string } = {}) =>
    where.userId === undefined || r.userId === where.userId;

  vi.mocked(prisma.e2EKeyBackup.findUnique).mockImplementation((async (args: any) =>
    rows.find((r) => match(r, args?.where ?? {})) ?? null) as any);

  vi.mocked(prisma.e2EKeyBackup.upsert).mockImplementation((async (args: any) => {
    const existing = rows.find((r) => match(r, args?.where ?? {}));
    if (existing) {
      existing.blob = args.update.blob;
      existing.updatedAt = UPDATED_AT;
      return existing;
    }
    const created: BackupRow = {
      userId: args.create.userId,
      blob: args.create.blob,
      createdAt: UPDATED_AT,
      updatedAt: UPDATED_AT,
    };
    rows.push(created);
    return created;
  }) as any);

  vi.mocked(prisma.e2EKeyBackup.deleteMany).mockImplementation((async (args: any) => {
    const matched = rows.filter((r) => match(r, args?.where ?? {}));
    for (const m of matched) rows.splice(rows.indexOf(m), 1);
    return { count: matched.length };
  }) as any);

  return rows;
}

describe('E2E routes — PUT /backup', () => {
  it('stores a blob for the caller', async () => {
    const store = seedBackups([]);

    const res = await request(createApp()).put('/api/v1/e2e/backup').send({ blob: BACKUP_BLOB });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      createdAt: UPDATED_AT.toISOString(),
      updatedAt: UPDATED_AT.toISOString(),
    });
    // the row is keyed by the session's userId, which is also all that is stored
    expect(prisma.e2EKeyBackup.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      create: { userId: 'user-1', blob: BACKUP_BLOB },
      update: { blob: BACKUP_BLOB },
      select: { createdAt: true, updatedAt: true },
    });
    expect(store).toEqual([expect.objectContaining({ userId: 'user-1', blob: BACKUP_BLOB })]);
  });

  it('replaces an existing blob instead of conflicting', async () => {
    // A new recovery key invalidates the old blob, so replacing is the normal
    // case: a 409 would leave the client holding a key it cannot store against.
    const store = seedBackups([backupRow('user-1', 'v1.b2xkLWNpcGhlcnRleHQ')]);

    const res = await request(createApp()).put('/api/v1/e2e/backup').send({ blob: BACKUP_BLOB });

    expect(res.status).toBe(200);
    expect(store).toHaveLength(1);
    expect(store[0].blob).toBe(BACKUP_BLOB);
    // createdAt is the row's, updatedAt moved — the client can show backup age
    expect(res.body.data).toEqual({
      createdAt: CREATED_AT.toISOString(),
      updatedAt: UPDATED_AT.toISOString(),
    });
  });

  it("cannot overwrite another account's backup", async () => {
    const store = seedBackups([backupRow('user-9', OTHER_BLOB)]);

    const res = await request(createApp()).put('/api/v1/e2e/backup').send({ blob: BACKUP_BLOB });

    expect(res.status).toBe(200);
    // user-9's row survives untouched; the caller got a row of their own
    expect(store).toHaveLength(2);
    expect(store.find((r) => r.userId === 'user-9')!.blob).toBe(OTHER_BLOB);
    expect(store.find((r) => r.userId === 'user-1')!.blob).toBe(BACKUP_BLOB);
  });

  it('ignores a userId smuggled into the payload', async () => {
    const store = seedBackups([backupRow('user-9', OTHER_BLOB)]);

    const res = await request(createApp())
      .put('/api/v1/e2e/backup')
      .send({ blob: BACKUP_BLOB, userId: 'user-9', id: 'row-9' });

    expect(res.status).toBe(200);
    expect(prisma.e2EKeyBackup.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' }, create: { userId: 'user-1', blob: BACKUP_BLOB } })
    );
    expect(store.find((r) => r.userId === 'user-9')!.blob).toBe(OTHER_BLOB);
  });

  it('accepts a blob exactly at the cap and rejects one character more', async () => {
    seedBackups([]);
    const app = createApp();

    const atCap = 'A'.repeat(E2E_LIMITS.KEY_BACKUP_MAX);
    const ok = await request(app).put('/api/v1/e2e/backup').send({ blob: atCap });
    expect(ok.status).toBe(200);

    vi.mocked(prisma.e2EKeyBackup.upsert).mockClear();
    const tooBig = await request(app)
      .put('/api/v1/e2e/backup')
      .send({ blob: 'A'.repeat(E2E_LIMITS.KEY_BACKUP_MAX + 1) });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toMatch(/blob/i);
    expect(prisma.e2EKeyBackup.upsert).not.toHaveBeenCalled();
  });

  it('rejects a missing, empty or non-string blob', async () => {
    seedBackups([]);
    const app = createApp();

    for (const blob of [undefined, '', 123, null, true, {}, [], { blob: BACKUP_BLOB }]) {
      const res = await request(app).put('/api/v1/e2e/backup').send({ blob });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/blob/i);
    }
    // an empty body is the same failure, not a crash
    expect((await request(app).put('/api/v1/e2e/backup').send()).status).toBe(400);
    expect(prisma.e2EKeyBackup.upsert).not.toHaveBeenCalled();
  });
});

describe('E2E routes — GET /backup', () => {
  it("returns the caller's blob with its timestamps", async () => {
    seedBackups([backupRow('user-1', BACKUP_BLOB)]);

    const res = await request(createApp()).get('/api/v1/e2e/backup');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      exists: true,
      blob: BACKUP_BLOB,
      createdAt: CREATED_AT.toISOString(),
      updatedAt: CREATED_AT.toISOString(),
    });
    expect(prisma.e2EKeyBackup.findUnique).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      select: { blob: true, createdAt: true, updatedAt: true },
    });
  });

  it('reports absence as a state, not a 404', async () => {
    // A restoring client reads this to choose between "ask for the recovery
    // key" and "start a fresh identity"; a 404 is indistinguishable from a
    // deploy/routing failure and would push it into resetting account trust.
    seedBackups([]);

    const res = await request(createApp()).get('/api/v1/e2e/backup');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ exists: false, blob: null, createdAt: null, updatedAt: null });
  });

  it("never returns another account's blob", async () => {
    seedBackups([backupRow('user-9', OTHER_BLOB)]);

    const res = await request(createApp()).get('/api/v1/e2e/backup');

    expect(res.status).toBe(200);
    expect(res.body.data.exists).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(OTHER_BLOB);
  });

  it('ignores a userId supplied in the query string', async () => {
    seedBackups([backupRow('user-9', OTHER_BLOB), backupRow('user-1', BACKUP_BLOB)]);

    const res = await request(createApp()).get('/api/v1/e2e/backup?userId=user-9');

    expect(res.status).toBe(200);
    expect(res.body.data.blob).toBe(BACKUP_BLOB);
    expect(prisma.e2EKeyBackup.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } })
    );
  });
});

describe('E2E routes — DELETE /backup', () => {
  it("deletes the caller's backup", async () => {
    const store = seedBackups([backupRow('user-1', BACKUP_BLOB)]);

    const res = await request(createApp()).delete('/api/v1/e2e/backup');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: true });
    expect(prisma.e2EKeyBackup.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(store).toEqual([]);
  });

  it('is idempotent when there is nothing to delete', async () => {
    seedBackups([]);
    const app = createApp();

    const first = await request(app).delete('/api/v1/e2e/backup');
    const second = await request(app).delete('/api/v1/e2e/backup');

    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ deleted: false });
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual({ deleted: false });
  });

  it("cannot delete another account's backup", async () => {
    const store = seedBackups([backupRow('user-9', OTHER_BLOB)]);

    const res = await request(createApp()).delete('/api/v1/e2e/backup?userId=user-9');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: false });
    // the scope pins the session, so the other account's row is out of reach
    expect(store).toEqual([expect.objectContaining({ userId: 'user-9', blob: OTHER_BLOB })]);
  });

  it("deletes only the caller's row when both accounts have one", async () => {
    const store = seedBackups([backupRow('user-9', OTHER_BLOB), backupRow('user-1', BACKUP_BLOB)]);

    const res = await request(createApp()).delete('/api/v1/e2e/backup');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: true });
    expect(store).toEqual([expect.objectContaining({ userId: 'user-9', blob: OTHER_BLOB })]);
  });
});

describe('E2E routes — key backup is outside the device lifecycle', () => {
  it('survives revoking a device', async () => {
    // The backup exists FOR the "every device is gone" case: any code path that
    // dropped it on revocation would destroy the only recovery route at exactly
    // the moment it is needed.
    const store = seedBackups([backupRow('user-1', BACKUP_BLOB)]);
    storedDevice({ id: 'row-a' });

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(200);
    expect(prisma.e2EKeyBackup.deleteMany).not.toHaveBeenCalled();
    expect(prisma.e2EKeyBackup.upsert).not.toHaveBeenCalled();
    expect(store).toHaveLength(1);
  });

  it('survives re-registering a device', async () => {
    const store = seedBackups([backupRow('user-1', BACKUP_BLOB)]);
    const device = makeTestDevice('user-1', DEVICE_A);
    storedDevice({ id: 'dev-1' });
    vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date() } as any);

    const res = await request(createApp()).put('/api/v1/e2e/devices').send(validRegistration(device));

    expect(res.status).toBe(201);
    expect(prisma.e2EKeyBackup.deleteMany).not.toHaveBeenCalled();
    expect(store).toHaveLength(1);
  });

  it('survives replacing the account master key', async () => {
    // Rotating the master key does strand the stored blob (it seals the OLD
    // secret), but only the client can tell — it may have uploaded the new blob
    // first. So the server keeps its hands off and the client re-uploads; an
    // unconditional server-side delete here could destroy a fresh backup.
    const store = seedBackups([backupRow('user-1', BACKUP_BLOB)]);
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: 'an-older-master-key' } as any);
    vi.mocked(prisma.e2EMasterKey.upsert).mockResolvedValue({ updatedAt: new Date('2026-07-31') } as any);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    // device cross-signatures ARE cleared (they were made by the old key)…
    expect(prisma.e2EDevice.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      data: { masterSignature: null },
    });
    // …but the blob is the user's to replace, never the server's to destroy
    expect(prisma.e2EKeyBackup.deleteMany).not.toHaveBeenCalled();
    expect(store).toEqual([expect.objectContaining({ blob: BACKUP_BLOB })]);
  });
});

// ─── Message-key backup (docs/e2e-always-on-plan.md §4.4) ─────────────────────────────────────────
// One opaque row per backed-up Megolm session, sealed under an account-level
// key the server never sees. Every route is scoped to the authenticated caller
// and takes no userId anywhere, so — as with §15 — the mock is backed by a real
// two-account table whose `where` matching treats an absent scope key as "no
// filter", exactly as postgres treats a missing WHERE clause. A handler that
// dropped or widened its scope therefore reads, overwrites or deletes user-9's
// rows here: a leak visible in the response body and the store, not merely a
// differently-shaped assertion.

interface MessageKeyRow {
  id: string;
  userId: string;
  conversationId: string;
  sessionId: string;
  blob: string;
  /** Megolm ratchet index the stored key starts at — LOWER covers more. */
  firstKnownIndex: number;
  createdAt: Date;
}

const MK_CREATED_AT = new Date('2026-08-01T08:00:00Z');

/**
 * Ids are `mkrow-<seq>-<userId>`: long enough to satisfy the route's cursor
 * guard, and lexically ordered by the global sequence so the two accounts'
 * rows INTERLEAVE. Scope failures then surface inside a page rather than being
 * hidden at the far end of the table.
 */
function mkRow(seq: number, userId: string, over: Partial<MessageKeyRow> = {}): MessageKeyRow {
  const n = String(seq).padStart(4, '0');
  return {
    id: `mkrow-${n}-${userId}`,
    userId,
    conversationId: 'conv-1',
    sessionId: `sess${n}`,
    // carries the owner, so any cross-account row is greppable in the response
    blob: `mk.${userId}.${n}`,
    firstKnownIndex: 0,
    createdAt: MK_CREATED_AT,
    ...over,
  };
}

let mkCreatedSeq = 0;

/**
 * An in-memory stand-in for `e2e_message_key_backups`.
 *
 * The write path is no longer a single upsert: it is count → findMany →
 * per-entry updateMany (gated on the ratchet index) → one createMany with
 * `skipDuplicates`. Only a real table can show what that combination actually
 * does, because the interesting outcomes — a key REFUSED because it would move
 * the session forwards, a re-upload that costs nothing against the cap — are
 * both "a statement ran and changed nothing", indistinguishable from each other
 * and from success if you only assert call arguments.
 *
 * `where` matching treats an absent key as "no filter", exactly as postgres
 * treats a missing WHERE clause, so a handler that dropped or widened its scope
 * reaches user-9's rows here instead of merely asserting differently. The
 * unique constraint is enforced too: a `createMany` that lost `skipDuplicates`
 * throws, as the database would.
 */
function seedMessageKeys(rows: MessageKeyRow[]) {
  const match = (r: MessageKeyRow, where: Record<string, any> = {}) => {
    if (where.userId !== undefined && r.userId !== where.userId) return false;
    if (where.id !== undefined) {
      const f = where.id;
      // the listing's position: string order, as the mock sorts (the database
      // compares and sorts under one collation too)
      if (f && typeof f.gt === 'string' && Object.keys(f).length === 1) {
        if (!(r.id > f.gt)) return false;
      } else {
        throw new Error(`unmodelled id filter: ${JSON.stringify(f)}`);
      }
    }
    if (where.sessionId !== undefined) {
      const s = where.sessionId;
      if (typeof s === 'string') {
        if (r.sessionId !== s) return false;
      } else if (s && Array.isArray(s.in)) {
        if (!s.in.includes(r.sessionId)) return false;
      } else {
        throw new Error(`unmodelled sessionId filter: ${JSON.stringify(s)}`);
      }
    }
    if (where.firstKnownIndex !== undefined) {
      const f = where.firstKnownIndex;
      // `gt` is the whole ratchet guard: it matches only rows whose stored key
      // starts LATER than the incoming one, i.e. the ones worth replacing.
      if (typeof f === 'number') {
        if (r.firstKnownIndex !== f) return false;
      } else if (f && typeof f.gt === 'number') {
        if (!(r.firstKnownIndex > f.gt)) return false;
      } else if (f && typeof f.lt === 'number') {
        if (!(r.firstKnownIndex < f.lt)) return false;
      } else {
        throw new Error(`unmodelled firstKnownIndex filter: ${JSON.stringify(f)}`);
      }
    }
    return true;
  };

  vi.mocked(prisma.e2EMessageKeyBackup.count).mockImplementation((async (args: any) =>
    rows.filter((r) => match(r, args?.where ?? {})).length) as any);

  vi.mocked(prisma.e2EMessageKeyBackup.findMany).mockImplementation((async (args: any) => {
    let list = rows
      .filter((r) => match(r, args?.where ?? {}))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // Prisma's cursor is INCLUSIVE and positions within the filtered, ordered
    // set; `skip` then steps past it. Modelling both separately means a handler
    // that forgot `skip: 1` re-serves the cursor row on the next page — which
    // the pagination walk below sees as a duplicate. A cursor whose row does
    // not exist answers NO row at all, as Prisma does on PostgreSQL (its
    // position is read from that row): the route no longer uses it, and a
    // handler that went back to it fails the tests of a cursor row that is gone.
    const cursorId = args?.cursor?.id;
    if (cursorId !== undefined) {
      list = rows.some((r) => r.id === cursorId) ? list.filter((r) => r.id >= cursorId) : [];
    }
    if (typeof args?.skip === 'number') list = list.slice(args.skip);
    if (typeof args?.take === 'number') list = list.slice(0, args.take);
    return list.map((r) => ({ ...r }));
  }) as any);

  vi.mocked(prisma.e2EMessageKeyBackup.findFirst).mockImplementation((async (args: any) => {
    const found = rows.find((r) => match(r, args?.where ?? {}));
    return found ? { ...found } : null;
  }) as any);

  vi.mocked(prisma.e2EMessageKeyBackup.updateMany).mockImplementation((async (args: any) => {
    const matched = rows.filter((r) => match(r, args?.where ?? {}));
    for (const r of matched) Object.assign(r, args.data);
    return { count: matched.length };
  }) as any);

  vi.mocked(prisma.e2EMessageKeyBackup.createMany).mockImplementation((async (args: any) => {
    const data: Array<Partial<MessageKeyRow>> = args?.data ?? [];
    let count = 0;
    for (const d of data) {
      const clash = rows.some((r) => r.userId === d.userId && r.sessionId === d.sessionId);
      if (clash) {
        // The real unique index is [userId, sessionId]. Without skipDuplicates
        // postgres raises P2002 and the whole transaction dies — a re-upload of
        // an already-backed-up session is the STEADY STATE here, so losing the
        // flag would break every catch-up pass, not an edge case.
        if (!args?.skipDuplicates) throw new Error('Unique constraint failed on [userId, sessionId]');
        continue;
      }
      rows.push({
        id: `mkrow-created-${String(++mkCreatedSeq).padStart(4, '0')}`,
        firstKnownIndex: 0,
        createdAt: MK_CREATED_AT,
        ...(d as MessageKeyRow),
      });
      count++;
    }
    return { count };
  }) as any);

  vi.mocked(prisma.e2EMessageKeyBackup.deleteMany).mockImplementation((async (args: any) => {
    const matched = rows.filter((r) => match(r, args?.where ?? {}));
    for (const m of matched) rows.splice(rows.indexOf(m), 1);
    return { count: matched.length };
  }) as any);

  return rows;
}

/** Every statement that could change the table — nothing may have run. */
function expectNothingWritten() {
  expect(prisma.e2EMessageKeyBackup.createMany).not.toHaveBeenCalled();
  expect(prisma.e2EMessageKeyBackup.updateMany).not.toHaveBeenCalled();
  expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
}

/**
 * One upload entry: a conversation id, a session id, opaque ciphertext and the
 * ratchet index the key starts at. Index 0 = "from the beginning of the
 * session", the most complete key there is, so it is the default here.
 */
function messageKey(over: Record<string, unknown> = {}) {
  return {
    conversationId: 'conv-1',
    sessionId: 'c2Vzc2lvbklk',
    blob: 'bWstY2lwaGVydGV4dA',
    firstKnownIndex: 0,
    ...over,
  };
}

describe('E2E routes — POST /message-keys', () => {
  it('stores a batch of sealed session keys for the caller', async () => {
    const store = seedMessageKeys([]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({
        keys: [
          messageKey(),
          messageKey({ conversationId: 'conv-2', sessionId: 'b3RoZXJTZXNzaW9u', blob: 'c2Vjb25kLWJsb2I' }),
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ stored: 2 });
    // New sessions arrive through the single createMany, tagged with the userId
    // from the SESSION — never one from the body — and with the ratchet index.
    expect(prisma.e2EMessageKeyBackup.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: 'user-1',
          conversationId: 'conv-1',
          sessionId: 'c2Vzc2lvbklk',
          blob: 'bWstY2lwaGVydGV4dA',
          firstKnownIndex: 0,
        },
        expect.objectContaining({ userId: 'user-1', sessionId: 'b3RoZXJTZXNzaW9u', conversationId: 'conv-2' }),
      ],
      // a re-upload of an already-stored session is the steady state, so the
      // insert must tolerate the collision rather than abort the transaction
      skipDuplicates: true,
    });
    expect(store).toEqual([
      expect.objectContaining({ userId: 'user-1', sessionId: 'c2Vzc2lvbklk', blob: 'bWstY2lwaGVydGV4dA' }),
      expect.objectContaining({ userId: 'user-1', sessionId: 'b3RoZXJTZXNzaW9u', conversationId: 'conv-2' }),
    ]);
  });

  it('is idempotent: re-uploading the same session neither errors nor duplicates', async () => {
    // Every catch-up pass re-seals what the device already holds, so a repeat
    // upload is the NORMAL case. A 409 or a duplicate row would make the steady
    // state an error. At an equal ratchet index the stored key already covers
    // everything the incoming one does, so the row is left exactly as it was.
    const store = seedMessageKeys([]);
    const app = createApp();

    const first = await request(app).post('/api/v1/e2e/message-keys').send({ keys: [messageKey()] });
    const again = await request(app)
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ blob: 'cmVzZWFsZWQtYmxvYg' })] });

    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.data).toEqual({ stored: 1 });
    expect(store).toHaveLength(1);
    expect(store[0].blob).toBe('bWstY2lwaGVydGV4dA');
    expect(store[0].firstKnownIndex).toBe(0);
  });

  it('accepts a batch exactly at the cap and rejects one entry more', async () => {
    seedMessageKeys([]);
    const app = createApp();
    const batch = (n: number) =>
      Array.from({ length: n }, (_, i) => messageKey({ sessionId: `c2Vzc2lvbg${i}` }));

    const ok = await request(app)
      .post('/api/v1/e2e/message-keys')
      .send({ keys: batch(E2E_LIMITS.MESSAGE_KEY_BATCH_MAX) });
    expect(ok.status).toBe(201);
    expect(ok.body.data).toEqual({ stored: E2E_LIMITS.MESSAGE_KEY_BATCH_MAX });

    vi.clearAllMocks();
    seedMessageKeys([]);
    const tooMany = await request(app)
      .post('/api/v1/e2e/message-keys')
      .send({ keys: batch(E2E_LIMITS.MESSAGE_KEY_BATCH_MAX + 1) });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error).toMatch(/keys/i);
    expectNothingWritten();
  });

  it('accepts a blob exactly at the cap and rejects one character more', async () => {
    seedMessageKeys([]);
    const app = createApp();

    const ok = await request(app)
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ blob: 'A'.repeat(E2E_LIMITS.KEYSHARE_BODY_MAX) })] });
    expect(ok.status).toBe(201);

    vi.clearAllMocks();
    seedMessageKeys([]);
    const tooBig = await request(app)
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ blob: 'A'.repeat(E2E_LIMITS.KEYSHARE_BODY_MAX + 1) })] });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toMatch(/blob/i);
    expectNothingWritten();
  });

  it('rejects a missing, empty or non-string blob', async () => {
    seedMessageKeys([]);
    const app = createApp();

    for (const blob of [undefined, '', 123, null, true, {}, []]) {
      const res = await request(app).post('/api/v1/e2e/message-keys').send({ keys: [messageKey({ blob })] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/blob/i);
    }
    expectNothingWritten();
  });

  it('rejects a missing, negative, fractional or non-numeric firstKnownIndex', async () => {
    // The index is what the ratchet guard compares, so a malformed one is not a
    // cosmetic failure: absent or coerced, it would read as 0 ("covers the whole
    // session") and let any upload displace a key that really does.
    seedMessageKeys([]);
    const app = createApp();

    for (const firstKnownIndex of [undefined, -1, -0.5, 1.5, '0', '', null, true, {}, [], Number.NaN, Infinity]) {
      const res = await request(app)
        .post('/api/v1/e2e/message-keys')
        .send({ keys: [messageKey({ firstKnownIndex })] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/firstKnownIndex/i);
    }
    expectNothingWritten();
  });

  it('accepts index 0 and any positive integer index', async () => {
    const store = seedMessageKeys([]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({
        keys: [
          messageKey({ sessionId: 'YXQtemVybw', firstKnownIndex: 0 }),
          messageKey({ sessionId: 'bGF0ZS1qb2lu', firstKnownIndex: 4_242 }),
        ],
      });

    expect(res.status).toBe(201);
    expect(store.map((r) => r.firstKnownIndex)).toEqual([0, 4_242]);
  });

  it('rejects a malformed sessionId', async () => {
    seedMessageKeys([]);
    const app = createApp();

    for (const sessionId of [
      undefined,
      '',
      'not base64!',      // '!' and ' ' are outside the alphabet
      'has-dash',         // '-' is url-safe base64, not the standard alphabet
      'padded==',
      'A'.repeat(65),     // past the 64-char ceiling
      123,
      null,
      { sid: 'x' },
      ['c2Vzc2lvbklk'],
    ]) {
      const res = await request(app).post('/api/v1/e2e/message-keys').send({ keys: [messageKey({ sessionId })] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/sessionId/i);
    }
    expectNothingWritten();
  });

  it('rejects a missing, empty or oversized conversationId', async () => {
    seedMessageKeys([]);
    const app = createApp();

    for (const conversationId of [undefined, '', 'c'.repeat(65), 42, null, {}]) {
      const res = await request(app)
        .post('/api/v1/e2e/message-keys')
        .send({ keys: [messageKey({ conversationId })] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/conversationId/i);
    }
    expectNothingWritten();
  });

  it('rejects a missing, empty or non-array keys field', async () => {
    seedMessageKeys([]);
    const app = createApp();

    for (const keys of [undefined, [], null, 'nope', 7, { 0: messageKey() }]) {
      const res = await request(app).post('/api/v1/e2e/message-keys').send({ keys });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/keys/i);
    }
    // an empty body is the same failure, not a crash
    expect((await request(app).post('/api/v1/e2e/message-keys').send()).status).toBe(400);
    expectNothingWritten();
  });

  it('rejects entries that are not objects', async () => {
    seedMessageKeys([]);
    const app = createApp();

    for (const entry of [null, 'blob', 42, true]) {
      const res = await request(app).post('/api/v1/e2e/message-keys').send({ keys: [entry] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/keys\[0\]/);
    }
    expectNothingWritten();
  });

  it('rejects duplicate sessionIds inside one batch', async () => {
    // Two ciphertexts for one row: the server would silently pick a winner and
    // report `stored: 2` for the one row it wrote.
    seedMessageKeys([]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey(), messageKey({ conversationId: 'conv-2', blob: 'ZGlmZmVyZW50' })] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/duplicate/i);
    expectNothingWritten();
  });

  it('stores the blob byte-for-byte — ciphertext is never sanitized', async () => {
    // Sanitizing would corrupt it. The route must treat the field as bytes.
    const store = seedMessageKeys([]);
    const raw = '<script>&"\'</script>+/=';

    const res = await request(createApp()).post('/api/v1/e2e/message-keys').send({ keys: [messageKey({ blob: raw })] });

    expect(res.status).toBe(201);
    expect(store[0].blob).toBe(raw);
  });

  it("cannot overwrite another account's row for the same sessionId", async () => {
    // Sessions are global ids: a peer knows the session id from every envelope
    // it received. If the write were keyed by the sessionId alone, uploading it
    // would replace the victim's sealed key with the attacker's ciphertext —
    // permanently destroying that slice of their history. The victim's row is
    // given a LATER index on purpose, so it is exactly the row the ratchet
    // guard would agree to replace if the scope were the only thing stopping it.
    const store = seedMessageKeys([
      mkRow(1, 'user-9', { sessionId: 'c2Vzc2lvbklk', firstKnownIndex: 500 }),
    ]);

    const res = await request(createApp()).post('/api/v1/e2e/message-keys').send({ keys: [messageKey()] });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(2);
    expect(store.find((r) => r.userId === 'user-9')!.blob).toBe('mk.user-9.0001');
    expect(store.find((r) => r.userId === 'user-9')!.firstKnownIndex).toBe(500);
    expect(store.find((r) => r.userId === 'user-1')!.blob).toBe('bWstY2lwaGVydGV4dA');
  });

  it('ignores a userId smuggled into the payload or an entry', async () => {
    const store = seedMessageKeys([
      mkRow(1, 'user-9', { sessionId: 'c2Vzc2lvbklk', firstKnownIndex: 500 }),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ userId: 'user-9', keys: [messageKey({ userId: 'user-9', id: 'mkrow-0001-user-9' })] });

    expect(res.status).toBe(201);
    // both statements pin the session's userId, and the row that lands carries
    // it too — a body field can neither redirect the write nor be stored
    expect(prisma.e2EMessageKeyBackup.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', sessionId: 'c2Vzc2lvbklk', firstKnownIndex: { gt: 0 } },
      data: { conversationId: 'conv-1', blob: 'bWstY2lwaGVydGV4dA', firstKnownIndex: 0 },
    });
    expect(prisma.e2EMessageKeyBackup.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ userId: 'user-1' })] })
    );
    expect(store.find((r) => r.userId === 'user-9')!.blob).toBe('mk.user-9.0001');
    expect(store).toHaveLength(2);
  });
});

// ─── The ratchet guard: a key may only ever move EARLIER ────────────────────
// A device that joined a Megolm session late exports its key from a later
// ratchet index — it can decrypt from there on, but nothing before. Letting it
// replace a key that starts earlier permanently destroys the messages in
// between, and nothing on the server can tell afterwards that it happened.
//
// These are behaviour-level on purpose: "refused" and "applied" are both a
// statement that ran, so only the surviving row distinguishes them.

/** The stored row for a session, whatever happened to it. */
function storedSession(store: MessageKeyRow[], sessionId: string) {
  return store.find((r) => r.userId === 'user-1' && r.sessionId === sessionId);
}

describe('E2E routes — POST /message-keys ratchet ordering', () => {
  const SESSION = 'c2Vzc2lvbklk';

  it('refuses a key that starts LATER in the session', async () => {
    const store = seedMessageKeys([
      mkRow(1, 'user-1', { sessionId: SESSION, blob: 'covers-from-2', firstKnownIndex: 2 }),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: SESSION, blob: 'covers-from-7', firstKnownIndex: 7 })] });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(1);
    // the earlier key survives — this is the data loss the guard exists for
    expect(storedSession(store, SESSION)).toMatchObject({ blob: 'covers-from-2', firstKnownIndex: 2 });
  });

  it('accepts a key that starts EARLIER and replaces the stored one', async () => {
    const store = seedMessageKeys([
      mkRow(1, 'user-1', { sessionId: SESSION, blob: 'covers-from-7', firstKnownIndex: 7 }),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({
        keys: [messageKey({ sessionId: SESSION, conversationId: 'conv-2', blob: 'covers-from-2', firstKnownIndex: 2 })],
      });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(1);
    // the whole row moves: a better key brings its own conversation binding
    expect(storedSession(store, SESSION)).toMatchObject({
      blob: 'covers-from-2',
      firstKnownIndex: 2,
      conversationId: 'conv-2',
    });
  });

  it('treats an equal index as a no-op rather than a rewrite', async () => {
    // Same index = the stored key already covers everything the incoming one
    // does. Rewriting would churn the row for nothing and, if the two devices
    // disagreed about the ciphertext, make the winner depend on arrival order.
    const store = seedMessageKeys([
      mkRow(1, 'user-1', { sessionId: SESSION, blob: 'first-writer', firstKnownIndex: 3 }),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: SESSION, blob: 'second-writer', firstKnownIndex: 3 })] });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(1);
    expect(storedSession(store, SESSION)).toMatchObject({ blob: 'first-writer', firstKnownIndex: 3 });
  });

  it('decides per entry, not per batch', async () => {
    // One request routinely carries a mix: sessions this device has more of,
    // sessions it has less of, and ones the account has never seen. A batch
    // that resolved as a unit would either lose history or reject good keys.
    const store = seedMessageKeys([
      mkRow(1, 'user-1', { sessionId: 'YWFh', blob: 'aaa-from-9', firstKnownIndex: 9 }),
      mkRow(2, 'user-1', { sessionId: 'YmJi', blob: 'bbb-from-1', firstKnownIndex: 1 }),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({
        keys: [
          messageKey({ sessionId: 'YWFh', blob: 'aaa-from-4', firstKnownIndex: 4 }), // earlier → wins
          messageKey({ sessionId: 'YmJi', blob: 'bbb-from-6', firstKnownIndex: 6 }), // later   → refused
          messageKey({ sessionId: 'Y2Nj', blob: 'ccc-from-0', firstKnownIndex: 0 }), // new     → inserted
        ],
      });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(3);
    expect(storedSession(store, 'YWFh')).toMatchObject({ blob: 'aaa-from-4', firstKnownIndex: 4 });
    expect(storedSession(store, 'YmJi')).toMatchObject({ blob: 'bbb-from-1', firstKnownIndex: 1 });
    expect(storedSession(store, 'Y2Nj')).toMatchObject({ blob: 'ccc-from-0', firstKnownIndex: 0 });
  });

  it('never inserts a second row for a session it refused to replace', async () => {
    // The guard and the insert are separate statements. If the insert did not
    // skip duplicates, a refused key would either abort the batch on the unique
    // index or — worse, without one — sit alongside the key it lost to.
    const store = seedMessageKeys([
      mkRow(1, 'user-1', { sessionId: SESSION, blob: 'covers-from-0', firstKnownIndex: 0 }),
    ]);

    await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: SESSION, blob: 'covers-from-99', firstKnownIndex: 99 })] });

    expect(store.filter((r) => r.sessionId === SESSION)).toHaveLength(1);
  });

  it('reports `stored` as entries accepted, not rows changed', async () => {
    // Documenting the contract rather than endorsing it: a client cannot tell
    // from the response whether its key won the comparison. That is tolerable
    // only because the outcome converges — the better key is already stored.
    const store = seedMessageKeys([
      mkRow(1, 'user-1', { sessionId: SESSION, blob: 'covers-from-0', firstKnownIndex: 0 }),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: SESSION, firstKnownIndex: 50 })] });

    expect(res.body.data).toEqual({ stored: 1 });
    expect(storedSession(store, SESSION)!.blob).toBe('covers-from-0');
  });
});

// ─── The per-account cap: refuse, never evict ───────────────────────────────
// Nothing sweeps this table — that is the point of the feature — so the cap is
// the only bound on an account's storage. Reaching it must REFUSE new uploads:
// evicting the oldest rows would silently destroy the oldest history, which is
// the exact loss the feature exists to prevent, and the client still holds the
// keys it was trying to upload.

/** A stored row that is cheap to make thousands of, with its own id space. */
function capRow(i: number): MessageKeyRow {
  const n = String(i).padStart(6, '0');
  return {
    id: `mkcap-${n}-user-1`,
    userId: 'user-1',
    conversationId: 'conv-1',
    sessionId: `cap${n}`,
    blob: `mk.user-1.${n}`,
    firstKnownIndex: 5,
    createdAt: MK_CREATED_AT,
  };
}

const capRows = (n: number) => Array.from({ length: n }, (_, i) => capRow(i + 1));
/** An upload entry for a session `capRows` already holds, at an earlier index. */
const knownKey = (i: number) =>
  messageKey({ sessionId: `cap${String(i).padStart(6, '0')}`, blob: `re-uploaded-${i}`, firstKnownIndex: 1 });

describe('E2E routes — POST /message-keys storage cap', () => {
  it('rejects a batch that would cross the cap, and writes nothing', async () => {
    const store = seedMessageKeys(capRows(E2E_LIMITS.MESSAGE_KEY_STORE_CAP));

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: 'b25lVG9vTWFueQ' })] });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/full/i);
    // the check runs before any write, so the refusal is all-or-nothing
    expect(store).toHaveLength(E2E_LIMITS.MESSAGE_KEY_STORE_CAP);
    expect(prisma.e2EMessageKeyBackup.createMany).not.toHaveBeenCalled();
    expect(prisma.e2EMessageKeyBackup.updateMany).not.toHaveBeenCalled();
  });

  it('refuses rather than evicting — the oldest rows survive intact', async () => {
    // The distinction that matters: a full backup that drops its oldest rows to
    // make room loses the oldest history, which is what the feature is FOR.
    const store = seedMessageKeys(capRows(E2E_LIMITS.MESSAGE_KEY_STORE_CAP));
    const oldest = { ...store[0] };

    await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: 'b25lVG9vTWFueQ' })] });

    expect(store[0]).toEqual(oldest);
    expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
  });

  it('accepts a batch that lands exactly ON the cap', async () => {
    const store = seedMessageKeys(capRows(E2E_LIMITS.MESSAGE_KEY_STORE_CAP - 2));

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: 'bGFzdE9uZQ' }), messageKey({ sessionId: 'bGFzdFR3bw' })] });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(E2E_LIMITS.MESSAGE_KEY_STORE_CAP);
  });

  it('rejects the batch that would land one past the cap', async () => {
    const store = seedMessageKeys(capRows(E2E_LIMITS.MESSAGE_KEY_STORE_CAP - 2));

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({
        keys: [
          messageKey({ sessionId: 'b25l' }),
          messageKey({ sessionId: 'dHdv' }),
          messageKey({ sessionId: 'dGhyZWU' }),
        ],
      });

    expect(res.status).toBe(409);
    expect(store).toHaveLength(E2E_LIMITS.MESSAGE_KEY_STORE_CAP - 2);
  });

  it('does not charge re-uploads of sessions it already holds', async () => {
    // The `held - alreadyKnown` term. Without it a FULL backup could never
    // accept another upload at all — including the routine re-upload of keys
    // already stored, which is the steady state — so an account that reached
    // the cap could also never improve a key it already has.
    const store = seedMessageKeys(capRows(E2E_LIMITS.MESSAGE_KEY_STORE_CAP));

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [knownKey(1), knownKey(2)] });

    expect(res.status).toBe(201);
    expect(store).toHaveLength(E2E_LIMITS.MESSAGE_KEY_STORE_CAP);
    // and the improvement actually landed: index 1 beats the stored 5
    expect(storedSession(store, 'cap000001')).toMatchObject({ blob: 're-uploaded-1', firstKnownIndex: 1 });
    expect(storedSession(store, 'cap000002')).toMatchObject({ blob: 're-uploaded-2', firstKnownIndex: 1 });
  });

  it('counts only the NEW sessions in a mixed batch at the boundary', async () => {
    // One known + one new against a full table: the known one is free, the new
    // one is not, so the batch crosses the cap by exactly one and is refused.
    const store = seedMessageKeys(capRows(E2E_LIMITS.MESSAGE_KEY_STORE_CAP));

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [knownKey(1), messageKey({ sessionId: 'YnJhbmROZXc' })] });

    expect(res.status).toBe(409);
    expect(store).toHaveLength(E2E_LIMITS.MESSAGE_KEY_STORE_CAP);
    // the free re-upload did not sneak through either — nothing was written
    expect(storedSession(store, 'cap000001')!.blob).toBe('mk.user-1.000001');
  });

  it("does not count another account's rows against the caller's cap", async () => {
    // `count` is scoped to the caller. Were it not, a busy neighbour could
    // exhaust everyone's backup — and the same missing scope would leak on read.
    const store = seedMessageKeys([
      ...capRows(3),
      ...Array.from({ length: E2E_LIMITS.MESSAGE_KEY_STORE_CAP }, (_, i) => ({
        ...capRow(i + 1),
        id: `mkcap-${String(i + 1).padStart(6, '0')}-user-9`,
        userId: 'user-9',
      })),
    ]);

    const res = await request(createApp())
      .post('/api/v1/e2e/message-keys')
      .send({ keys: [messageKey({ sessionId: 'bWluZQ' })] });

    expect(res.status).toBe(201);
    expect(store.filter((r) => r.userId === 'user-1')).toHaveLength(4);
  });
});

// ─── GET /message-keys ──────────────────────────────────────────────────────

/**
 * `mineCount` rows for the caller with one of user-9's interleaved every
 * `othersEvery` rows, ids ascending in creation order. Any page that leaked
 * scope would carry user-9 blobs in the middle of the caller's own.
 */
function interleavedMessageKeys(mineCount: number, othersEvery = 5): MessageKeyRow[] {
  const rows: MessageKeyRow[] = [];
  let seq = 0;
  for (let mine = 1; mine <= mineCount; mine++) {
    rows.push(mkRow(++seq, 'user-1'));
    if (mine % othersEvery === 0) rows.push(mkRow(++seq, 'user-9'));
  }
  return rows;
}

/** Walk every page the way a restoring device would, and record the requests. */
async function drainMessageKeys(app: ReturnType<typeof createApp>) {
  const keys: Array<{ id: string; sessionId: string; blob: string }> = [];
  let cursor: string | null = null;
  let requests = 0;

  for (;;) {
    const url: string = cursor ? `/api/v1/e2e/message-keys?cursor=${cursor}` : '/api/v1/e2e/message-keys';
    const res = await request(app).get(url);
    requests++;
    expect(res.status).toBe(200);
    keys.push(...res.body.data.keys);
    cursor = res.body.data.nextCursor;
    if (cursor === null) break;
    // A handler that always returned a cursor would spin forever; fail loudly.
    expect(requests).toBeLessThan(20);
  }
  return { keys, requests };
}

describe('E2E routes — GET /message-keys', () => {
  it("returns the caller's rows and terminates with a null cursor", async () => {
    seedMessageKeys([mkRow(1, 'user-1'), mkRow(2, 'user-1', { conversationId: 'conv-2' })]);

    const res = await request(createApp()).get('/api/v1/e2e/message-keys');

    expect(res.status).toBe(200);
    expect(res.body.data.nextCursor).toBeNull();
    expect(res.body.data.keys).toEqual([
      {
        id: 'mkrow-0001-user-1',
        conversationId: 'conv-1',
        sessionId: 'sess0001',
        blob: 'mk.user-1.0001',
        createdAt: MK_CREATED_AT.toISOString(),
      },
      expect.objectContaining({ id: 'mkrow-0002-user-1', conversationId: 'conv-2' }),
    ]);
  });

  it('reports an empty backup as a state, not a 404', async () => {
    seedMessageKeys([]);

    const res = await request(createApp()).get('/api/v1/e2e/message-keys');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ keys: [], nextCursor: null });
  });

  it('caps a page at the page limit and hands back a cursor', async () => {
    seedMessageKeys(interleavedMessageKeys(E2E_LIMITS.MESSAGE_KEY_PAGE_MAX + 1));

    const res = await request(createApp()).get('/api/v1/e2e/message-keys');

    expect(res.status).toBe(200);
    expect(res.body.data.keys).toHaveLength(E2E_LIMITS.MESSAGE_KEY_PAGE_MAX);
    // the cursor is the last row of the page the client actually received
    expect(res.body.data.nextCursor).toBe(res.body.data.keys[E2E_LIMITS.MESSAGE_KEY_PAGE_MAX - 1].id);
    // the lookahead row is never leaked into the page itself
    expect(res.body.data.keys.map((k: { id: string }) => k.id)).not.toContain(
      (await request(createApp()).get(`/api/v1/e2e/message-keys?cursor=${res.body.data.nextCursor}`)).body.data.keys[0].id
    );
  });

  it('pages through thousands of rows without repeating or dropping one', async () => {
    const mine = E2E_LIMITS.MESSAGE_KEY_PAGE_MAX * 2 + 5;
    seedMessageKeys(interleavedMessageKeys(mine));

    const { keys, requests } = await drainMessageKeys(createApp());

    expect(keys).toHaveLength(mine);
    expect(new Set(keys.map((k) => k.id)).size).toBe(mine);
    // 200 + 200 + 5 — the short final page ends the walk, no empty extra request
    expect(requests).toBe(3);
    // and the rows arrive in a stable total order, which is what makes the
    // cursor safe to resume from
    expect(keys.map((k) => k.id)).toEqual([...keys.map((k) => k.id)].sort());
  });

  it("never returns another account's rows, on any page", async () => {
    const mine = E2E_LIMITS.MESSAGE_KEY_PAGE_MAX + 3;
    seedMessageKeys(interleavedMessageKeys(mine));

    const { keys } = await drainMessageKeys(createApp());

    expect(keys).toHaveLength(mine);
    expect(keys.every((k) => k.blob.includes('user-1'))).toBe(true);
    expect(keys.some((k) => k.blob.includes('user-9'))).toBe(false);
  });

  it('returns nothing when only another account has rows', async () => {
    seedMessageKeys([mkRow(1, 'user-9'), mkRow(2, 'user-9')]);

    const res = await request(createApp()).get('/api/v1/e2e/message-keys');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ keys: [], nextCursor: null });
    expect(JSON.stringify(res.body)).not.toContain('user-9');
  });

  it("scopes by session even when the cursor names another account's row", async () => {
    // The cursor positions a page; it must never be what scopes it. Handing in
    // a foreign row id is the cheapest way to try to walk someone else's table,
    // and it has to come back with nothing of theirs: only the caller's own
    // rows after that position, every one of them.
    seedMessageKeys([mkRow(1, 'user-9'), mkRow(2, 'user-1'), mkRow(3, 'user-1'), mkRow(4, 'user-9')]);

    const res = await request(createApp()).get('/api/v1/e2e/message-keys?cursor=mkrow-0001-user-9');

    expect(res.status).toBe(200);
    expect(res.body.data.keys.map((k: { id: string }) => k.id)).toEqual(['mkrow-0002-user-1', 'mkrow-0003-user-1']);
    expect(res.body.data.nextCursor).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('user-9');
  });

  describe('the cursor is a position, whether or not its row still exists', () => {
    it('a cursor whose row is gone returns the rows after its place, not an empty last page', async () => {
      // the rows k_1 k_2 k_3 k_5 k_6 k_7 k_8, and k_3 deleted after the client
      // was handed it as its cursor (a backup of a scope that no longer exists)
      seedMessageKeys([1, 2, 5, 6, 7, 8].map((seq) => mkRow(seq, 'user-1')));

      const res = await request(createApp()).get('/api/v1/e2e/message-keys?cursor=mkrow-0003-user-1');

      expect(res.status).toBe(200);
      expect(res.body.data.keys.map((k: { id: string }) => k.id)).toEqual([
        'mkrow-0005-user-1', 'mkrow-0006-user-1', 'mkrow-0007-user-1', 'mkrow-0008-user-1',
      ]);
      expect(res.body.data.nextCursor).toBeNull();
    });

    it('a cursor that names no row at all, past every row, is an empty last page', async () => {
      seedMessageKeys([mkRow(1, 'user-1'), mkRow(2, 'user-1')]);

      const res = await request(createApp()).get('/api/v1/e2e/message-keys?cursor=mkrow-9999-user-1');

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ keys: [], nextCursor: null });
    });

    it('the last row of a full page deleted before the next request: the walk still reads every row left, once', async () => {
      const mine = E2E_LIMITS.MESSAGE_KEY_PAGE_MAX * 2 + 5;
      const store = seedMessageKeys(interleavedMessageKeys(mine));
      const app = createApp();

      const first = await request(app).get('/api/v1/e2e/message-keys');
      const cursor = first.body.data.nextCursor as string;
      // a full page: its cursor is its last row
      expect(first.body.data.keys).toHaveLength(E2E_LIMITS.MESSAGE_KEY_PAGE_MAX);
      expect(cursor).toBe(first.body.data.keys[E2E_LIMITS.MESSAGE_KEY_PAGE_MAX - 1].id);
      store.splice(store.findIndex((r) => r.id === cursor), 1);

      const keys = [...first.body.data.keys];
      let next: string | null = cursor;
      let requests = 1;
      while (next !== null) {
        const res = await request(app).get(`/api/v1/e2e/message-keys?cursor=${next}`);
        requests++;
        expect(res.status).toBe(200);
        keys.push(...res.body.data.keys);
        next = res.body.data.nextCursor;
        expect(requests).toBeLessThan(10);
      }

      expect(keys).toHaveLength(mine);
      expect(new Set(keys.map((k: { id: string }) => k.id)).size).toBe(mine);
      // 200 + 200 + 5: the deleted row was already on the first page
      expect(requests).toBe(3);
    });

    it('the first page asks for the caller\'s rows with no position', async () => {
      seedMessageKeys([mkRow(1, 'user-1'), mkRow(2, 'user-1')]);

      const res = await request(createApp()).get('/api/v1/e2e/message-keys');

      expect(res.body.data.keys.map((k: { id: string }) => k.id)).toEqual(['mkrow-0001-user-1', 'mkrow-0002-user-1']);
      const args = vi.mocked(prisma.e2EMessageKeyBackup.findMany).mock.calls[0][0] as Record<string, unknown>;
      expect(args.where).toEqual({ userId: 'user-1' });
      expect(Object.keys(args).sort()).toEqual(['orderBy', 'select', 'take', 'where']);
    });
  });

  it('rejects a malformed cursor', async () => {
    seedMessageKeys([mkRow(1, 'user-1')]);
    const app = createApp();

    for (const cursor of ['short', 'a'.repeat(65), 'has spaces here!!', "row'; DROP TABLE--", '']) {
      const res = await request(app).get(`/api/v1/e2e/message-keys?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/cursor/i);
    }
    // a repeated param arrives as an array — a type, not just a shape, failure
    const asArray = await request(app).get('/api/v1/e2e/message-keys?cursor=mkrow-0001-user-1&cursor=x');
    expect(asArray.status).toBe(400);
    expect(prisma.e2EMessageKeyBackup.findMany).not.toHaveBeenCalled();
  });

  it('bounds the query itself, not just the response', async () => {
    // Two properties the response cannot show:
    //
    // `take` — slicing the rows after the fact would return the same page while
    // the STATEMENT still read the account's entire table, which is the cost
    // pagination exists to avoid. It must be the page cap plus the one
    // lookahead row used to decide `nextCursor`.
    //
    // `orderBy` — the mock sorts by id itself, so a non-total order (createdAt
    // alone, say, which repeats across rows written in one batch) looks fine
    // here and silently skips or repeats rows against a real database.
    //
    // And the position: `id > cursor` in the WHERE, never Prisma's `cursor`
    // with `skip`, which answers nothing once the cursor's row is gone.
    seedMessageKeys([mkRow(1, 'user-1')]);

    await request(createApp()).get('/api/v1/e2e/message-keys?cursor=mkrow-0001-user-1');

    const args = vi.mocked(prisma.e2EMessageKeyBackup.findMany).mock.calls[0][0] as Record<string, unknown>;
    expect(args).toEqual({
      where: { userId: 'user-1', id: { gt: 'mkrow-0001-user-1' } },
      select: { id: true, conversationId: true, sessionId: true, blob: true, createdAt: true },
      orderBy: { id: 'asc' },
      take: E2E_LIMITS.MESSAGE_KEY_PAGE_MAX + 1,
    });
    expect(args).not.toHaveProperty('cursor');
    expect(args).not.toHaveProperty('skip');
  });
});

describe('E2E routes — DELETE /message-keys', () => {
  it("drops every one of the caller's rows", async () => {
    // An identity reset re-derives the message-backup key, so every stored row
    // becomes permanently unopenable — including by its owner.
    const store = seedMessageKeys([mkRow(1, 'user-1'), mkRow(2, 'user-1'), mkRow(3, 'user-1')]);

    const res = await request(createApp()).delete('/api/v1/e2e/message-keys');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: 3 });
    expect(prisma.e2EMessageKeyBackup.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(store).toEqual([]);
  });

  it('is idempotent when there is nothing to delete', async () => {
    seedMessageKeys([]);
    const app = createApp();

    const first = await request(app).delete('/api/v1/e2e/message-keys');
    const second = await request(app).delete('/api/v1/e2e/message-keys');

    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ deleted: 0 });
    expect(second.body.data).toEqual({ deleted: 0 });
  });

  it("deletes only the caller's rows when both accounts have some", async () => {
    const store = seedMessageKeys([
      mkRow(1, 'user-9'),
      mkRow(2, 'user-1'),
      mkRow(3, 'user-9'),
      mkRow(4, 'user-1'),
    ]);

    const res = await request(createApp()).delete('/api/v1/e2e/message-keys');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: 2 });
    expect(store).toEqual([
      expect.objectContaining({ id: 'mkrow-0001-user-9' }),
      expect.objectContaining({ id: 'mkrow-0003-user-9' }),
    ]);
  });

  it("cannot delete another account's rows via the query string", async () => {
    const store = seedMessageKeys([mkRow(1, 'user-9'), mkRow(2, 'user-9')]);

    const res = await request(createApp()).delete('/api/v1/e2e/message-keys?userId=user-9');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: 0 });
    expect(store).toHaveLength(2);
  });
});

describe('E2E routes — message-key backup is outside the device lifecycle', () => {
  it('survives revoking a device', async () => {
    // History follows the ACCOUNT. Dropping the rows when a device goes away
    // would delete exactly the history the next linked device needs.
    const store = seedMessageKeys([mkRow(1, 'user-1')]);
    storedDevice({ id: 'row-a' });

    const res = await request(createApp()).delete(`/api/v1/e2e/devices/me/${DEVICE_A}`).send(REVOKE_BODY);

    expect(res.status).toBe(200);
    expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
    expect(store).toHaveLength(1);
  });

  it('does NOT survive replacing the account master key', async () => {
    // This used to assert the opposite, on the grounds that "only the client
    // can tell a genuine identity reset from a re-publish of a key it already
    // holds". That was wrong: the server computes exactly that distinction one
    // block earlier — `replacing` is `existing.publicKey !== masterKey` — and
    // already acts on it to clear cross-signatures, on the identical argument
    // that material made under the old key is dead. A re-publish of the same
    // key is not `replacing` and is left alone (the test below).
    //
    // Leaving the rows to a best-effort client DELETE meant one dropped
    // connection stranded them permanently against a cap that refuses rather
    // than evicts, silently ending message-key backup for that account.
    const store = seedMessageKeys([mkRow(1, 'user-1')]);
    const master = makeTestMasterKey('user-1');
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: 'an-older-master-key' } as any);
    vi.mocked(prisma.e2EMasterKey.upsert).mockResolvedValue({ updatedAt: new Date('2026-08-01') } as any);

    const res = await request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

    expect(res.status).toBe(200);
    expect(prisma.e2EMessageKeyBackup.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
    });
    expect(store).toHaveLength(0);
  });
});

// ─── Secure channels: keyshare scope gate + batch device endpoint ────────────
//
// The `conversationId` field of a share is a SCOPE: bare cuid = DM,
// `ch:{channelId}` = secure channel. The channel gate runs INSIDE the write
// transaction (membership is mutable — a concurrently removed member must not
// receive a share that commits after their row is gone), so these tests mock
// tx.channelMember.findMany.

describe('E2E routes — secure-channel keyshare gate', () => {
  const CHANNEL_SCOPE = 'ch:sec-1';

  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({ id: 'dev-1' } as any);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([
      { id: 'conv-1', user1Id: 'user-1', user2Id: 'user-2' },
    ] as any);
    vi.mocked(prisma.e2EDevice.findMany).mockImplementation(((args: any) =>
      Promise.resolve(
        (args?.where?.OR ?? []).map((o: any) => ({ userId: o.userId, deviceId: o.deviceId }))
      )) as any);
    vi.mocked(prisma.e2EKeyShare.count).mockResolvedValue(0);
    // Default channel membership: sender (user-1) and user-2 are members —
    // of the channel AND of its server (the gate cross-checks both)
    vi.mocked(prisma.channelMember.findMany).mockResolvedValue([
      { channelId: 'sec-1', userId: 'user-1' },
      { channelId: 'sec-1', userId: 'user-2' },
    ] as any);
    vi.mocked(prisma.channel.findMany).mockResolvedValue([
      { id: 'sec-1', serverId: 'srv-1' },
    ] as any);
    vi.mocked(prisma.serverMember.findMany).mockResolvedValue([
      { serverId: 'srv-1', userId: 'user-1' },
      { serverId: 'srv-1', userId: 'user-2' },
    ] as any);
  });

  it('stores channel-scoped shares for members (and own devices), checked in-tx', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({
        deviceId: DEVICE_A,
        shares: [
          share({ conversationId: CHANNEL_SCOPE }), // member-to-member
          share({ conversationId: CHANNEL_SCOPE, recipientUserId: 'user-1', recipientDeviceId: 'device-cccc3333' }), // own other device
        ],
      });

    expect(res.status).toBe(201);
    expect(prisma.channelMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          channelId: { in: ['sec-1'] },
          channel: { secure: true },
        }),
      }),
    );
    expect(prisma.e2EKeyShare.createMany).toHaveBeenCalled();
  });

  it('REJECTS voice-channel (chv:) scopes outright — they match neither gate', async () => {
    // Voice media keys travel the opaque voice:e2e:key socket relay, never
    // this endpoint. A chv: share is kind 'voice-channel', so it would fall
    // through both the DM participant check and the channel membership check
    // and still be persisted — an unauthenticated inbox write.
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({
        deviceId: DEVICE_A,
        shares: [share({ conversationId: 'chv:sec-1', recipientUserId: 'user-9', recipientDeviceId: 'device-dddd4444' })],
      });

    expect(res.status).toBe(400);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('rejects channel shares when the SENDER is not a member', async () => {
    vi.mocked(prisma.channelMember.findMany).mockResolvedValue([
      { channelId: 'sec-1', userId: 'user-2' }, // sender user-1 missing
    ] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ conversationId: CHANNEL_SCOPE })] });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain('member of this channel');
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('SKIPS (not rejects) channel shares addressed to a NON-member recipient — removal is an expected race', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({
        deviceId: DEVICE_A,
        shares: [share({ conversationId: CHANNEL_SCOPE, recipientUserId: 'user-9' })],
      });

    // One stale recipient must not void the batch (or, via the client's
    // bounded retries, permanently starve every innocent device chunked with
    // it). The share is dropped — the removed member gets nothing, and a
    // re-added member is covered by the member-set rotation.
    expect(res.status).toBe(201);
    expect(res.body.data.stored).toBe(0);
    expect(res.body.data.skipped).toEqual([
      { recipientUserId: 'user-9', recipientDeviceId: DEVICE_B, sessionId: 'c2Vzc2lvbklk' },
    ]);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('SKIPS channel shares whose recipient left the SERVER (stale ChannelMember row)', async () => {
    // user-2 still has a ChannelMember row but no ServerMember row
    vi.mocked(prisma.serverMember.findMany).mockResolvedValue([
      { serverId: 'srv-1', userId: 'user-1' },
    ] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ conversationId: CHANNEL_SCOPE })] });

    expect(res.status).toBe(201);
    expect(res.body.data.stored).toBe(0);
    expect(res.body.data.skipped).toHaveLength(1);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('rejects shares labelled with a channel that is not secure (or does not exist)', async () => {
    // The membership query filters on channel.secure, so a plaintext channel
    // yields no rows — same failure as a nonexistent one.
    vi.mocked(prisma.channelMember.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.channel.findMany).mockResolvedValue([] as any);

    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({ deviceId: DEVICE_A, shares: [share({ conversationId: 'ch:plain-1' })] });

    expect(res.status).toBe(403);
    expect(prisma.e2EKeyShare.createMany).not.toHaveBeenCalled();
  });

  it('a mixed batch applies each gate to its own scope', async () => {
    const res = await request(createApp())
      .post('/api/v1/e2e/keyshares')
      .send({
        deviceId: DEVICE_A,
        shares: [
          share(), // DM share, conv-1 gate
          share({ conversationId: CHANNEL_SCOPE }), // channel share, membership gate
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.stored).toBe(2);
    expect(res.body.data.skipped).toEqual([]);
  });
});

describe('E2E routes — GET /e2e/channels/:channelId/devices', () => {
  beforeEach(() => {
    vi.mocked(prisma.channel.findUnique).mockResolvedValue({ id: 'sec-1', secure: true, serverId: 'srv-1' } as any);
    vi.mocked(prisma.channelMember.findUnique).mockResolvedValue({ userId: 'user-1' } as any);
    vi.mocked(prisma.channelMember.findMany).mockResolvedValue([
      { userId: 'user-1', isCreator: true },
      { userId: 'user-2', isCreator: false },
    ] as any);
    // Members are cross-checked against ServerMember (stale-row defense)
    vi.mocked(prisma.serverMember.findMany).mockResolvedValue([
      { userId: 'user-1' },
      { userId: 'user-2' },
    ] as any);
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([
      {
        userId: 'user-1', deviceId: DEVICE_A, curve25519Key: 'c'.repeat(43), ed25519Key: 'e'.repeat(43),
        deviceSignature: 's'.repeat(86), masterSignature: null, createdAt: new Date(),
      },
      {
        userId: 'user-2', deviceId: DEVICE_B, curve25519Key: 'c'.repeat(43), ed25519Key: 'e'.repeat(43),
        deviceSignature: 's'.repeat(86), masterSignature: null, createdAt: new Date(),
      },
    ] as any);
    vi.mocked(prisma.e2EDeviceRegistry.findMany).mockResolvedValue([
      { userId: 'user-1', version: 3 },
    ] as any);
    vi.mocked(prisma.e2EMasterKey.findMany).mockResolvedValue([] as any);
  });

  it('returns every member\'s device list in one response for a member', async () => {
    const res = await request(createApp()).get('/api/v1/e2e/channels/sec-1/devices');

    expect(res.status).toBe(200);
    expect(res.body.data.members).toEqual([
      { userId: 'user-1', isCreator: true },
      { userId: 'user-2', isCreator: false },
    ]);
    const byUser = Object.fromEntries(
      res.body.data.deviceLists.map((l: any) => [l.userId, l]),
    );
    expect(byUser['user-1'].devices).toHaveLength(1);
    expect(byUser['user-1'].listVersion).toBe(3);
    expect(byUser['user-2'].listVersion).toBe(0); // no registry row yet
    expect(byUser['user-1'].crossSigning).toBe(true);
  });

  it('404 for a non-member — indistinguishable from a nonexistent channel', async () => {
    vi.mocked(prisma.channelMember.findUnique).mockResolvedValue(null);
    const nonMember = await request(createApp()).get('/api/v1/e2e/channels/sec-1/devices');

    vi.mocked(prisma.channel.findUnique).mockResolvedValue(null);
    const ghost = await request(createApp()).get('/api/v1/e2e/channels/ghost/devices');

    expect(nonMember.status).toBe(404);
    expect(ghost.status).toBe(404);
    expect(nonMember.body.error).toBe(ghost.body.error);
  });

  it('404 for a plaintext channel — the endpoint only exists for secure ones', async () => {
    vi.mocked(prisma.channel.findUnique).mockResolvedValue({ id: 'ch-1', secure: false } as any);

    const res = await request(createApp()).get('/api/v1/e2e/channels/ch-1/devices');

    expect(res.status).toBe(404);
  });
});

describe('E2E routes — shared secure channel as an E2E context', () => {
  beforeEach(() => {
    vi.mocked(prisma.e2EDevice.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.e2EDeviceRegistry.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);
  });

  it('channel co-members can read each other\'s device lists without a DM', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null); // no DM
    vi.mocked(prisma.channelMember.findFirst).mockResolvedValue({ channelId: 'sec-1' } as any);

    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');

    expect(res.status).toBe(200);
    expect(prisma.channelMember.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: 'user-1',
          channel: {
            secure: true,
            members: { some: { userId: 'user-2' } },
            // a shared channel counts only while BOTH are members of its space
            server: {
              AND: [
                { members: { some: { userId: 'user-1' } } },
                { members: { some: { userId: 'user-2' } } },
              ],
            },
          },
        },
        select: { channelId: true },
      }),
    );
  });

  it('a bundle claim checks the same shared-channel context, space membership of both included', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.channelMember.findFirst).mockResolvedValue(null);

    const res = await request(createApp()).post('/api/v1/e2e/bundles/user-2/DEVICE0001');

    expect(res.status).toBe(403);
    const where = vi.mocked(prisma.channelMember.findFirst).mock.calls[0][0]!.where as any;
    expect(where.channel.server.AND).toEqual([
      { members: { some: { userId: 'user-1' } } },
      { members: { some: { userId: 'user-2' } } },
    ]);
  });

  it('still 403 with neither a DM nor a shared secure channel', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.channelMember.findFirst).mockResolvedValue(null);

    const res = await request(createApp()).get('/api/v1/e2e/devices/user-2');

    expect(res.status).toBe(403);
  });
});

// ─── The account's key and its backups change only with proof ───────────────
// What the routes do with each answer of the proof (given by default in this
// file); the real password check, session read and buckets are exercised in
// e2eProofBudget.test.ts.

describe("E2E routes — the account's key and its backups are replaced or deleted only with proof", () => {
  /** The statements of a request in the order they RAN: the account lock, then what follows it. */
  let ran: string[];
  /** The approval bucket's mark on each response, read as the response finishes. */
  let marks: unknown[];

  /** `fn` records `label` in `ran` each time it is called, then answers as before. */
  function tracked(fn: (...args: any[]) => any, label: string): void {
    const answer = vi.mocked(fn).getMockImplementation();
    vi.mocked(fn).mockImplementation(((...args: unknown[]) => {
      ran.push(label);
      return answer ? answer(...args) : undefined;
    }) as any);
  }
  /** The account key stored for the caller (null: none published yet). */
  function storedKey(publicKey: string | null): void {
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(publicKey === null ? null : { publicKey } as any);
    tracked(prisma.e2EMasterKey.findUnique, 'key read');
  }
  /** The proof, asserted again under the account row: holds unless a test says otherwise. */
  function proofAsserted(): void {
    stepUp.assertCredentialProofHolds.mockImplementation((async () => { ran.push('proof asserted'); }) as any);
  }
  /** The proof found gone under the account row, with the route's own refusal. */
  function proofGoneUnderTheRow(): void {
    stepUp.assertCredentialProofHolds.mockImplementation((async (_tx: unknown, _p: unknown, refuse: () => Error) => {
      ran.push('proof asserted');
      throw refuse();
    }) as any);
  }

  beforeEach(() => {
    ran = [];
    marks = [];
    vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) => {
      if (rawSql(call) === ACCOUNT_LOCK_SQL) return lazyStatement(ran, 'lock account', [{ id: call[1] }]);
      return defaultQueryRaw(...call);
    }) as any);
    vi.mocked(rateLimitE2EApprove).mockImplementation(((_req: any, res: any, next: any) => {
      res.on('finish', () => marks.push(res.locals[E2E_APPROVE_NOT_COUNTED_LOCAL]));
      next();
    }) as any);
    vi.mocked(prisma.e2EMasterKey.upsert).mockImplementation((async () => {
      ran.push('key write');
      return { userId: 'user-1', publicKey: 'x', signature: 'y', updatedAt: UPDATED_AT };
    }) as any);
    proofAsserted();
  });
  afterEach(() => {
    vi.mocked(rateLimitE2EApprove).mockImplementation(((_req: any, _res: any, next: any) => next()) as any);
  });

  describe('PUT /master-key', () => {
    const master = makeTestMasterKey('user-1');
    const publish = (extra: object = {}) => request(createApp())
      .put('/api/v1/e2e/master-key')
      .send({ masterKey: master.masterKey, masterSignature: master.masterSignature, ...extra });

    it('the first key needs no proof: a session that proves nothing publishes it', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      storedKey(null);

      const res = await publish();

      expect(res.status).toBe(200);
      expect(ran).toEqual(['lock account', 'key read', 'key write']);
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
      expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
    });

    it('the key already published needs no proof, with device signatures too (a device approval)', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      storedKey(master.masterKey);
      const device = makeTestDevice('user-1', DEVICE_A);
      signableDevices([
        { id: 'row-a', deviceId: DEVICE_A, curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key },
      ]);

      const res = await publish({
        deviceSignatures: [{ deviceId: DEVICE_A, signature: master.crossSign(DEVICE_A, device.curve25519Key, device.ed25519Key) }],
      });

      expect(res.status).toBe(200);
      expect(res.body.data.signedDevices).toBe(1);
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.updateMany).not.toHaveBeenCalled();
      expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
    });

    it('another key from a session that proves nothing is 403 with the one sentence, and nothing is written', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      storedKey('AAAAold');
      const device = makeTestDevice('user-1', DEVICE_A);
      signableDevices([
        { id: 'row-a', deviceId: DEVICE_A, curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key },
      ]);

      const res = await publish({
        deviceSignatures: [{ deviceId: DEVICE_A, signature: master.crossSign(DEVICE_A, device.curve25519Key, device.ed25519Key) }],
      });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE });
      expect(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE)
        .toBe("Your password is required to change your account's encryption key or its backups");
      // decided on the key read under the account row; no device row is taken
      expect(ran).toEqual(['lock account', 'key read']);
      expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.updateMany).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
      expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
      expect(prisma.e2EDeviceRegistry.upsert).not.toHaveBeenCalled();
      // the session was read before the transaction opened, never under its lock
      expect(stepUp.signedInRecently).toHaveBeenCalledWith('user-1', undefined);
      expect(vi.mocked(stepUp.signedInRecently).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(prisma.$transaction).mock.invocationCallOrder[0]);
      // a want of proof keeps its point of the approval bucket
      expect(marks).toEqual([undefined]);
    });

    it('another key after a recent sign-in: the proof is asserted again under the account row, then the key is replaced', async () => {
      storedKey('AAAAold');

      const res = await publish();

      expect(res.status).toBe(200);
      expect(ran).toEqual(['lock account', 'key read', 'proof asserted', 'key write']);
      expect(stepUp.assertCredentialProofHolds).toHaveBeenCalledWith(
        expect.anything(),
        { userId: 'user-1', sid: undefined, admittedVersion: 0, byPassword: false },
        expect.any(Function),
      );
      const refusal = vi.mocked(stepUp.assertCredentialProofHolds).mock.calls[0][2]();
      expect(refusal).toBeInstanceOf(KeyChangePasswordRequiredError);
      expect(prisma.e2EDevice.updateMany).toHaveBeenCalledWith({ where: { userId: 'user-1' }, data: { masterSignature: null } });
      expect(prisma.e2EMessageKeyBackup.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    });

    it('another key with the password: checked before the transaction, asserted as a password proof, stored nowhere', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      storedKey('AAAAold');

      const res = await publish({ password: 'correct horse' });

      expect(res.status).toBe(200);
      expect(stepUp.checkStepUpPasswordInHandler).toHaveBeenCalledWith(expect.anything(), 'correct horse');
      expect(stepUp.signedInRecently).not.toHaveBeenCalled();
      expect(vi.mocked(stepUp.checkStepUpPasswordInHandler).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(prisma.$transaction).mock.invocationCallOrder[0]);
      expect(vi.mocked(stepUp.assertCredentialProofHolds).mock.calls[0][1]).toMatchObject({ byPassword: true });
      expect(prisma.e2EMasterKey.upsert).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        create: { userId: 'user-1', publicKey: master.masterKey, signature: master.masterSignature },
        update: { publicKey: master.masterKey, signature: master.masterSignature },
      });
      expect(JSON.stringify(res.body)).not.toContain('correct horse');
    });

    it('a proof found gone under the account row is the 403, and nothing is written', async () => {
      storedKey('AAAAold');
      proofGoneUnderTheRow();

      const res = await publish();

      expect(res.status).toBe(403);
      expect(res.body.error).toBe(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
      expect(ran).toEqual(['lock account', 'key read', 'proof asserted']);
      expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
    });

    it('a wrong password is its 400 before any transaction, even for the key already published, and gets its point back', async () => {
      storedKey(master.masterKey);
      stepUp.checkStepUpPasswordInHandler.mockRejectedValue(new PasswordStepUpError());

      const res = await publish({ password: 'not it' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, error: 'Password is incorrect' });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(marks).toEqual([true]);
    });

    it("the step-up bucket's 429 gets its point of the approval bucket back too", async () => {
      storedKey('AAAAold');
      stepUp.checkStepUpPasswordInHandler.mockRejectedValue(new TooManyRequestsError(60));

      const res = await publish({ password: 'one more guess' });

      expect(res.status).toBe(429);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(marks).toEqual([true]);
    });

    it('a password that is not a non-empty string is 400 "Password is required" before anything; null reads as none', async () => {
      storedKey(null);
      for (const password of ['', 42, ['pw'], { pw: 1 }, true]) {
        const res = await publish({ password });
        expect(res.status, JSON.stringify(password)).toBe(400);
        expect(res.body.error).toBe('Password is required');
      }
      expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();

      expect((await publish({ password: null })).status).toBe(200);
    });

    it('an account deleted since the request was admitted is 404 User, and nothing is read or written', async () => {
      storedKey(null);
      vi.mocked(prisma.$queryRaw).mockImplementation(((...call: unknown[]) =>
        lazyStatement(ran, 'lock account', [])) as any);

      const res = await publish();

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('User not found');
      expect(ran).toEqual(['lock account']);
      expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
    });
  });

  describe('PUT /backup', () => {
    const write = (body: object) => request(createApp()).put('/api/v1/e2e/backup').send(body);
    function backups(rows: BackupRow[]): BackupRow[] {
      const store = seedBackups(rows);
      tracked(prisma.e2EKeyBackup.findUnique, 'backup read');
      tracked(prisma.e2EKeyBackup.upsert, 'backup write');
      return store;
    }

    it('the first blob, and the blob already stored, need no proof', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      const store = backups([]);

      expect((await write({ blob: BACKUP_BLOB })).status).toBe(200);
      expect((await write({ blob: BACKUP_BLOB })).status).toBe(200);

      expect(ran).toEqual(['lock account', 'backup read', 'backup write', 'lock account', 'backup read', 'backup write']);
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
      expect(store).toEqual([expect.objectContaining({ userId: 'user-1', blob: BACKUP_BLOB })]);
    });

    it('another blob from a session that proves nothing is 403, and the stored blob stays', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      const store = backups([backupRow('user-1', OTHER_BLOB)]);

      const res = await write({ blob: BACKUP_BLOB });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE });
      expect(ran).toEqual(['lock account', 'backup read']);
      expect(store[0].blob).toBe(OTHER_BLOB);
      expect(marks).toEqual([undefined]);
    });

    it('another blob after a recent sign-in, or with the password, replaces it once the proof is asserted again', async () => {
      const store = backups([backupRow('user-1', OTHER_BLOB)]);

      expect((await write({ blob: BACKUP_BLOB })).status).toBe(200);
      expect(ran).toEqual(['lock account', 'backup read', 'proof asserted', 'backup write']);
      expect(store[0].blob).toBe(BACKUP_BLOB);

      stepUp.signedInRecently.mockResolvedValue(false);
      const res = await write({ blob: OTHER_BLOB, password: 'correct horse' });
      expect(res.status).toBe(200);
      expect(stepUp.checkStepUpPasswordInHandler).toHaveBeenCalledWith(expect.anything(), 'correct horse');
      expect(vi.mocked(stepUp.assertCredentialProofHolds).mock.calls[1][1]).toMatchObject({ byPassword: true });
      expect(store[0].blob).toBe(OTHER_BLOB);
      // the row holds the blob, and nothing else of the body
      expect(prisma.e2EKeyBackup.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
        create: { userId: 'user-1', blob: OTHER_BLOB }, update: { blob: OTHER_BLOB },
      }));
    });

    it('a proof found gone under the account row is the 403, and the stored blob stays', async () => {
      const store = backups([backupRow('user-1', OTHER_BLOB)]);
      proofGoneUnderTheRow();

      const res = await write({ blob: BACKUP_BLOB });

      expect(res.status).toBe(403);
      expect(store[0].blob).toBe(OTHER_BLOB);
    });

    it('a wrong password is its 400 before any transaction and gets its point back; a bad blob is 400 before the password', async () => {
      backups([]);
      stepUp.checkStepUpPasswordInHandler.mockRejectedValue(new PasswordStepUpError());

      expect((await write({ blob: '', password: 'not it' })).status).toBe(400);
      expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();

      const res = await write({ blob: BACKUP_BLOB, password: 'not it' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Password is incorrect');
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(marks).toEqual([undefined, true]);
    });

    it('an account deleted since the request was admitted is 404 User', async () => {
      backups([]);
      vi.mocked(prisma.$queryRaw).mockImplementation((() => lazyStatement(ran, 'lock account', [])) as any);

      const res = await write({ blob: BACKUP_BLOB });

      expect(res.status).toBe(404);
      expect(ran).toEqual(['lock account']);
    });
  });

  describe('DELETE /backup', () => {
    const remove = (body?: object) => request(createApp()).delete('/api/v1/e2e/backup').send(body ?? {});
    function backups(rows: BackupRow[]): BackupRow[] {
      const store = seedBackups(rows);
      tracked(prisma.e2EKeyBackup.findUnique, 'backup read');
      tracked(prisma.e2EKeyBackup.deleteMany, 'backup delete');
      return store;
    }

    it('with nothing stored, nothing is deleted and no proof is needed', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      backups([backupRow('user-9', OTHER_BLOB)]);

      const res = await remove();

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: false });
      expect(ran).toEqual(['lock account', 'backup read']);
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
    });

    it('a stored blob, from a session that proves nothing, is 403 and stays', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      const store = backups([backupRow('user-1', BACKUP_BLOB)]);

      const res = await remove();

      expect(res.status).toBe(403);
      expect(res.body.error).toBe(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
      expect(store).toHaveLength(1);
      expect(marks).toEqual([undefined]);
    });

    it('a stored blob is deleted with the password, once the proof is asserted again under the account row', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      const store = backups([backupRow('user-1', BACKUP_BLOB)]);

      const res = await remove({ password: 'correct horse' });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: true });
      expect(ran).toEqual(['lock account', 'backup read', 'proof asserted', 'backup delete']);
      expect(stepUp.checkStepUpPasswordInHandler).toHaveBeenCalledWith(expect.anything(), 'correct horse');
      expect(store).toEqual([]);
    });

    it('a proof found gone under the account row is the 403, and the blob stays', async () => {
      const store = backups([backupRow('user-1', BACKUP_BLOB)]);
      proofGoneUnderTheRow();

      expect((await remove()).status).toBe(403);
      expect(store).toHaveLength(1);
    });

    it('a wrong password is its 400 before any transaction, with nothing stored too, and gets its point back', async () => {
      backups([]);
      stepUp.checkStepUpPasswordInHandler.mockRejectedValue(new PasswordStepUpError());

      const res = await remove({ password: 'not it' });

      expect(res.status).toBe(400);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(marks).toEqual([true]);
    });
  });

  describe('DELETE /message-keys', () => {
    const remove = (body?: object) => request(createApp()).delete('/api/v1/e2e/message-keys').send(body ?? {});
    function messageKeys(rows: MessageKeyRow[]): MessageKeyRow[] {
      const store = seedMessageKeys(rows);
      tracked(prisma.e2EMessageKeyBackup.findFirst, 'history read');
      tracked(prisma.e2EMessageKeyBackup.deleteMany, 'history delete');
      return store;
    }

    it('with nothing stored, nothing is deleted and no proof is needed (what a 2.1.x client meets after its reset)', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      messageKeys([mkRow(1, 'user-9')]);

      const res = await remove();

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: 0 });
      expect(ran).toEqual(['lock account', 'history read']);
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
    });

    it('stored rows, from a session that proves nothing, are 403 and stay', async () => {
      stepUp.signedInRecently.mockResolvedValue(false);
      const store = messageKeys([mkRow(1, 'user-1'), mkRow(2, 'user-1')]);

      const res = await remove();

      expect(res.status).toBe(403);
      expect(res.body.error).toBe(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
      expect(store).toHaveLength(2);
      expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
    });

    it('stored rows are deleted after a recent sign-in, once the proof is asserted again under the account row', async () => {
      const store = messageKeys([mkRow(1, 'user-1'), mkRow(2, 'user-9'), mkRow(3, 'user-1')]);

      const res = await remove();

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: 2 });
      expect(ran).toEqual(['lock account', 'history read', 'proof asserted', 'history delete']);
      expect(store).toEqual([expect.objectContaining({ userId: 'user-9' })]);
    });

    it('keeps its own limiter: a wrong password is 400 and the approval bucket is not involved', async () => {
      messageKeys([mkRow(1, 'user-1')]);
      stepUp.checkStepUpPasswordInHandler.mockRejectedValue(new PasswordStepUpError());

      const res = await remove({ password: 'not it' });

      expect(res.status).toBe(400);
      expect(rateLimitE2EShares).toHaveBeenCalledTimes(1);
      expect(rateLimitE2EApprove).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });
});

// ─── Keys and signatures only in their canonical form ───────────────────────

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * The same bytes in a form no client takes: the last character's spare bits
 * set. Node's Buffer decodes it to exactly the bytes of the canonical string,
 * which is what let it through before.
 */
function nonCanonical(b64: string): string {
  const variant = b64.slice(0, -1) + B64_ALPHABET[B64_ALPHABET.indexOf(b64.slice(-1)) | 1];
  expect(variant).not.toBe(b64);
  expect(Buffer.from(variant, 'base64').equals(Buffer.from(b64, 'base64'))).toBe(true);
  return variant;
}

describe('E2E routes — keys and signatures are taken only in their canonical form', () => {
  type TestDevice = ReturnType<typeof makeTestDevice>;
  const randomKey = () => unpadded(randomBytes(32).toString('base64'));

  /** A registration whose every signature is made over the strings it carries, whatever their form. */
  function registrationOver(d: TestDevice, curve25519Key: string, ed25519Key: string, otkKey = randomKey()) {
    const preKey = (keyId: string, key: string) =>
      ({ keyId, key, signature: d.signRaw(e2eKeyCanonical('user-1', DEVICE_A, curve25519Key, keyId, key)) });
    return {
      deviceId: DEVICE_A,
      curve25519Key,
      ed25519Key,
      deviceSignature: d.signRaw(e2eDeviceCanonical('user-1', DEVICE_A, curve25519Key, ed25519Key)),
      oneTimeKeys: [preKey('AAAAAQ', otkKey), preKey('AAAAAg', randomKey())],
      fallbackKey: preKey('AAAAAw', randomKey()),
    };
  }

  describe('PUT /devices', () => {
    beforeEach(() => {
      storedDevice(null);
      vi.mocked(prisma.e2EDevice.count).mockResolvedValue(0);
      vi.mocked(prisma.e2EDevice.upsert).mockResolvedValue({ id: 'dev-1', updatedAt: new Date('2026-12-07') } as any);
    });

    it('registers what the cases below change, in its canonical form', async () => {
      const d = makeTestDevice('user-1', DEVICE_A);
      const res = await request(createApp()).put('/api/v1/e2e/devices').send(registrationOver(d, d.curve25519Key, d.ed25519Key));
      expect(res.status).toBe(201);
    });

    const cases: Array<[string, (d: TestDevice) => object, string]> = [
      ['the curve25519 key', (d) => registrationOver(d, nonCanonical(d.curve25519Key), d.ed25519Key), 'Invalid curve25519Key'],
      ['the ed25519 key', (d) => registrationOver(d, d.curve25519Key, nonCanonical(d.ed25519Key)), 'Invalid ed25519Key'],
      ['the device signature', (d) => {
        const body = registrationOver(d, d.curve25519Key, d.ed25519Key);
        return { ...body, deviceSignature: nonCanonical(body.deviceSignature) };
      }, 'Invalid deviceSignature'],
      ['a one-time key', (d) => registrationOver(d, d.curve25519Key, d.ed25519Key, nonCanonical(randomKey())), 'oneTimeKey: invalid key'],
      ['a one-time key\'s signature', (d) => {
        const body = registrationOver(d, d.curve25519Key, d.ed25519Key);
        const [first, ...rest] = body.oneTimeKeys;
        return { ...body, oneTimeKeys: [{ ...first, signature: nonCanonical(first.signature) }, ...rest] };
      }, 'oneTimeKey: invalid signature'],
      ['the fallback key', (d) => {
        const body = registrationOver(d, d.curve25519Key, d.ed25519Key);
        const key = nonCanonical(randomKey());
        return {
          ...body,
          fallbackKey: { keyId: 'AAAAAw', key, signature: d.signRaw(e2eKeyCanonical('user-1', DEVICE_A, d.curve25519Key, 'AAAAAw', key)) },
        };
      }, 'fallbackKey: invalid key'],
      ['the fallback key\'s signature', (d) => {
        const body = registrationOver(d, d.curve25519Key, d.ed25519Key);
        return { ...body, fallbackKey: { ...body.fallbackKey, signature: nonCanonical(body.fallbackKey.signature) } };
      }, 'fallbackKey: invalid signature'],
    ];

    it.each(cases)('refuses %s in another form: 400, nothing read or written', async (_, build, error) => {
      const d = makeTestDevice('user-1', DEVICE_A);
      const res = await request(createApp()).put('/api/v1/e2e/devices').send(build(d));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
      expect(stepUp.signedInRecently).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.findUnique).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.upsert).not.toHaveBeenCalled();
      expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
    });
  });

  describe('POST /devices/me/keys', () => {
    const preKey = (d: TestDevice, keyId: string, key: string) =>
      ({ keyId, key, signature: d.signRaw(e2eKeyCanonical('user-1', DEVICE_A, d.curve25519Key, keyId, key)) });

    const cases: Array<[string, (d: TestDevice) => object, string]> = [
      ['a one-time key', (d) => ({ oneTimeKeys: [preKey(d, 'N1', nonCanonical(randomKey()))] }), 'oneTimeKey: invalid key'],
      ['a one-time key\'s signature', (d) => {
        const k = preKey(d, 'N1', randomKey());
        return { oneTimeKeys: [{ ...k, signature: nonCanonical(k.signature) }] };
      }, 'oneTimeKey: invalid signature'],
      ['the fallback key', (d) => ({ fallbackKey: preKey(d, 'F1', nonCanonical(randomKey())) }), 'fallbackKey: invalid key'],
      ['the fallback key\'s signature', (d) => {
        const k = preKey(d, 'F1', randomKey());
        return { fallbackKey: { ...k, signature: nonCanonical(k.signature) } };
      }, 'fallbackKey: invalid signature'],
    ];

    it.each(cases)('refuses %s in another form: 400, nothing written', async (_, build, error) => {
      const d = makeTestDevice('user-1', DEVICE_A);
      vi.mocked(prisma.e2EDevice.findUnique).mockResolvedValue({
        id: 'dev-1', curve25519Key: d.curve25519Key, ed25519Key: d.ed25519Key,
      } as any);
      const res = await request(createApp()).post('/api/v1/e2e/devices/me/keys').send({ deviceId: DEVICE_A, ...build(d) });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.e2EOneTimeKey.createMany).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
    });
  });

  describe('PUT /master-key', () => {
    beforeEach(() => {
      vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.e2EMasterKey.upsert).mockResolvedValue({ updatedAt: new Date('2026-12-07T00:00:00Z') } as any);
    });

    const cases: Array<[string, () => object, string]> = [
      ['the key', () => {
        const master = makeTestMasterKey('user-1');
        const masterKey = nonCanonical(master.masterKey);
        return { masterKey, masterSignature: master.signRaw(e2eMasterCanonical('user-1', masterKey)) };
      }, 'Invalid masterKey'],
      ['its self-signature', () => {
        const master = makeTestMasterKey('user-1');
        return { masterKey: master.masterKey, masterSignature: nonCanonical(master.masterSignature) };
      }, 'Invalid masterSignature'],
      ['a device signature', () => {
        const master = makeTestMasterKey('user-1');
        const device = makeTestDevice('user-1', DEVICE_A);
        signableDevices([{ id: 'row-a', deviceId: DEVICE_A, curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key }]);
        const signature = nonCanonical(master.crossSign(DEVICE_A, device.curve25519Key, device.ed25519Key));
        return { masterKey: master.masterKey, masterSignature: master.masterSignature, deviceSignatures: [{ deviceId: DEVICE_A, signature }] };
      }, 'Invalid deviceSignatures[0].signature'],
    ];

    it.each(cases)('refuses %s in another form: 400, nothing read or written', async (_, build, error) => {
      const res = await request(createApp()).put('/api/v1/e2e/master-key').send(build());
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
      expect(stepUp.signedInRecently).not.toHaveBeenCalled();
      expect(stepUp.checkStepUpPasswordInHandler).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.e2EMasterKey.upsert).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
    });

    it('the published key sent again with its signature is answered as before, and its stored signature is not written again', async () => {
      const master = makeTestMasterKey('user-1');
      vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue(
        { publicKey: master.masterKey, signature: master.masterSignature } as any,
      );

      const res = await request(createApp())
        .put('/api/v1/e2e/master-key')
        .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ masterKey: master.masterKey, masterSignature: master.masterSignature, signedDevices: 0 });
      expect(stepUp.signedInRecently).toHaveBeenCalled();
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
      expect(prisma.e2EMasterKey.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { userId: 'user-1' },
        update: { publicKey: master.masterKey },
      }));
      expect(prisma.e2EDevice.updateMany).not.toHaveBeenCalled();
      expect(prisma.e2EMessageKeyBackup.deleteMany).not.toHaveBeenCalled();
    });

    it('a stored signature that does not verify (written before the canonical rule) is repaired by the one sent', async () => {
      const master = makeTestMasterKey('user-1');
      // the same bytes as the valid signature, stored in the form no client takes
      const stored = nonCanonical(master.masterSignature);
      vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey, signature: stored } as any);

      const res = await request(createApp())
        .put('/api/v1/e2e/master-key')
        .send({ masterKey: master.masterKey, masterSignature: master.masterSignature });

      expect(res.status).toBe(200);
      expect(prisma.e2EMasterKey.upsert).toHaveBeenCalledWith(expect.objectContaining({
        update: { publicKey: master.masterKey, signature: master.masterSignature },
      }));
      // still the same key: nothing is cleared and no proof is asked
      expect(stepUp.assertCredentialProofHolds).not.toHaveBeenCalled();
      expect(prisma.e2EDevice.updateMany).not.toHaveBeenCalled();
    });
  });

  it('POST /devices/:deviceId/signature refuses a cross-signature in another form: 400, nothing read or written', async () => {
    const master = makeTestMasterKey('user-1');
    const device = makeTestDevice('user-1', DEVICE_B);
    storedDevice({ id: 'row-b', curve25519Key: device.curve25519Key, ed25519Key: device.ed25519Key });
    vi.mocked(prisma.e2EMasterKey.findUnique).mockResolvedValue({ publicKey: master.masterKey } as any);

    const res = await request(createApp())
      .post(`/api/v1/e2e/devices/${DEVICE_B}/signature`)
      .send({ signature: nonCanonical(master.crossSign(DEVICE_B, device.curve25519Key, device.ed25519Key)) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid signature');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.e2EDevice.update).not.toHaveBeenCalled();
  });
});
