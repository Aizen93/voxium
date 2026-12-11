// @vitest-environment node
// Full-stack client crypto test: several E2EService instances (Alice's and
// Bob's devices) talk through a fake in-memory key server implementing the real
// /e2e API shapes, with fake-indexeddb standing in for the vault. This
// exercises the entire path: registration → device lists → bundle claim →
// signature verification → Olm key-share fanout → Megolm group session →
// pickle persistence → plaintext cache.
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { activateSecurePins, deactivateSecurePins, forgetSecurePins, isPinnedSecure } from '../../utils/securePins';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import {
  E2E_LIMITS,
  E2E_ROW_ID_RE,
  buildE2EEnvelope,
  buildMegolmEnvelope,
  parseE2EEnvelope,
  buildVoiceKeyPlaintext,
  parseVoiceKeyPlaintext,
  e2eDeviceCanonical,
  e2eDeviceCrossCanonical,
  e2eKeyCanonical,
  e2eMasterCanonical,
  KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE,
  type E2EDeviceRegistration,
} from '@voxium/shared';

// The real api module drags in axios/socket.io — the service takes an
// injected client, so stub the module out entirely.
vi.mock('../../services/api', () => ({ api: {} }));

// The display gate (dmCrypto) reaches the service through getE2EService and
// the signed-in user through authStore. The retry-on-key-arrival tests at the
// end hand it the service under test; everywhere else nothing is handed in,
// and getE2EService is the real one.
const display = vi.hoisted(() => ({ service: null as unknown, userId: null as string | null }));
vi.mock('../../services/e2e/e2eService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/e2e/e2eService')>();
  return {
    ...actual,
    getE2EService: (userId: string) =>
      (display.service as ReturnType<typeof actual.getE2EService> | null) ?? actual.getE2EService(userId),
  };
});
vi.mock('../../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ user: display.userId ? { id: display.userId } : null }) },
}));
// what the chat stores import beside the gate, none of it used by these tests
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('../../services/socket', () => ({ getSocket: () => null }));
vi.mock('../../stores/toastStore', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

import {
  E2EService,
  E2EIdentityChangedError,
  E2EKeyBackupUnconfirmedError,
  FALLBACK_KEY_UPLOAD_RECORD,
  KEY_BACKUP_UNCONFIRMED_MAX,
  KEY_BACKUP_WRITE_SETTLE_MS,
  FALLBACK_ROTATION_MIN_INTERVAL_MS,
  OUTBOUND_ROTATION_REPAIR,
  type E2EKeyBackupWriteCheck,
  type E2EServiceOptions,
} from '../../services/e2e/e2eService';
import { watchKeyArrivals, redecryptPassesSettled } from '../../services/e2e/redecryptOnKeyArrival';
import { RETRY_AFTER_VIEW_CHANGES } from '../../services/e2e/undecryptedRows';
import { decryptMessageForDisplay, decryptMessagesForDisplay, DECRYPT_FAILED_CONTENT } from '../../services/e2e/dmCrypto';
import { useChatStore, conversationView } from '../../stores/chatStore';
import { useDMStore } from '../../stores/dmStore';
import { useServerStore } from '../../stores/serverStore';
import { useE2EStore } from '../../stores/e2eStore';
import type { Message } from '@voxium/shared';
import { generateRecoveryKey } from '../../services/e2e/engine';
import { initEngine, EngineAccount, EngineMasterKey, EngineGroupSession } from '../../services/e2e/engine';
import {
  E2EVault,
  E2EVaultClosedError,
  VAULT_DB_VERSION,
  VAULT_OWNER_KEY,
  isVaultNewerThanBuild,
  stampVaultOwner,
  vaultDbName,
  type KeyBackupWriteRecord,
  type KeyBackupWrites,
  type PickleKeyProvider,
} from '../../services/e2e/vault';
import { sha256Hex } from '../../utils/sha256';
import {
  acquireVaultOwnership,
  getVaultOwnershipState,
  noteVaultTeardown,
  releaseVaultOwnershipNotInUse,
  vaultOwnershipFor,
  VAULT_LOCK_PREFIX,
  _resetVaultOwnershipForTests,
  _setVaultOwnershipEnvironmentForTests,
  _vaultKeyForTests,
} from '../../services/e2e/vaultOwnership';
import { isE2ESessionEnded, registerE2ESessionUser } from '../../services/e2e/session';
import { Bus, FakeChannel, FakeLocks } from '../helpers/fakeVaultOwnership';

const require = createRequire(import.meta.url);
const wasmBytes = readFileSync(require.resolve('@voxium/crypto-engine/wasm'));

/**
 * Ed25519 verification exactly as the real server does it (utils/e2eVerify.ts):
 * the fake server must reject signatures the real one would, or the client
 * could pass tests by publishing garbage.
 */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
function verifyEd25519(publicKeyB64: string, message: string, signatureB64: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyB64, 'base64')]),
      format: 'der',
      type: 'spki',
    });
    return cryptoVerify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signatureB64, 'base64'));
  } catch (err) {
    // malformed key/signature encoding — indistinguishable from a bad signature
    console.warn('test server: signature verification failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

// ─── Fake key-distribution server (mirrors routes/e2e.ts semantics) ──────────

interface PreKey {
  keyId: string;
  key: string;
  signature: string;
}

interface StoredDevice {
  deviceId: string;
  curve25519Key: string;
  ed25519Key: string;
  deviceSignature: string;
  /** cross-signature by the account master key (spec §14) — null = unsigned */
  masterSignature: string | null;
  fallbackKey: PreKey | null;
  oneTimeKeys: PreKey[];
  createdAt: string;
}

interface StoredTransfer {
  id: string;
  userId: string;
  recipientDeviceId: string;
  senderDeviceId: string;
  body: string;
  createdAt: string;
}

interface StoredShare {
  id: string;
  recipientUserId: string;
  recipientDeviceId: string;
  senderUserId: string;
  senderDeviceId: string;
  conversationId: string;
  sessionId: string;
  body: string;
  createdAt: string;
  /** Until when a leasing claim holds it (ms); null: never handed out under a lease. */
  leasedUntil: number | null;
}

// Request bodies, as the client sends them to each route. The fake trusts the
// shape (the real routes validate it); its own runtime checks stay as written.
interface MasterKeyBody {
  masterKey: string;
  masterSignature: string;
  deviceSignatures?: Array<{ deviceId: string; signature: string }>;
  password?: string;
}
interface BackupBody {
  blob: string;
  password?: string;
}
type FakePutBody = E2EDeviceRegistration | BackupBody | MasterKeyBody;

interface DeviceKeysBody {
  deviceId: string;
  oneTimeKeys?: PreKey[];
  fallbackKey?: PreKey;
}
interface KeyShareUploadBody {
  deviceId: string;
  shares: Array<{
    recipientUserId: string;
    recipientDeviceId: string;
    conversationId: string;
    sessionId: string;
    body: string;
  }>;
}
interface MessageKeysBody {
  keys: Array<{ conversationId: string; sessionId: string; blob: string; firstKnownIndex: number }>;
}
interface MasterTransfersBody {
  deviceId: string;
  transfers: Array<{ recipientDeviceId: string; body: string }>;
}
interface MasterTransferAckBody {
  deviceId: string;
  ids: string[];
}
interface KeyShareAckBody {
  deviceId: string;
  ids: string[];
}
interface DeviceSignatureBody {
  signature: string;
}
type FakePostBody =
  | DeviceKeysBody
  | KeyShareUploadBody
  | MessageKeysBody
  | MasterTransfersBody
  | MasterTransferAckBody
  | KeyShareAckBody
  | DeviceSignatureBody;

interface StoredUser {
  devices: Map<string, StoredDevice>;
  listVersion: number;
  /** account master key + its self-signature (spec §14), null before bootstrap */
  masterKey: string | null;
  masterSignature: string | null;
}

function createFakeServer() {
  const users = new Map<string, StoredUser>();
  const shares: StoredShare[] = [];
  const transfers: StoredTransfer[] = [];
  let shareSeq = 0;
  let transferSeq = 0;
  let failKeyshareUploads = false;
  let failSignaturePublish = false;
  let failDeviceListReads = false;
  let refuseDeviceListReads = false;
  /** false: a server from before leases, which ignores lease=1 and has no acknowledgement route. */
  let leasesSupported = true;
  /** Every acknowledgement the server took, in order (routes/e2e.ts POST /keyshares/ack). */
  const shareAcks: Array<{ userId: string; deviceId: string; ids: string[]; cleared: number }> = [];
  /** Shaped like the axios error the real client throws: the status on `response`. */
  // the shape axios gives a refusal: the status, and the server's sentence in the body
  const httpError = (status: number, message: string) =>
    Object.assign(new Error(`${status}: ${message}`), { response: { status, data: { success: false, error: message } } });
  const hiddenDevices = new Set<string>();
  const backups = new Map<string, { blob: string; updatedAt: string }>();
  interface StoredMessageKey {
    userId: string;
    conversationId: string;
    sessionId: string;
    blob: string;
    firstKnownIndex: number;
  }
  const messageKeys: StoredMessageKey[] = [];
  let failMasterKeyPublish = false;
  /**
   * routes/e2e.ts: the account's key is replaced, and a stored backup replaced
   * or deleted, only with the account password in the body or from a session
   * opened by a sign-in minutes ago. The devices here have just signed in;
   * false answers as for a session signed in longer ago than that.
   */
  let recentSignIn = true;
  /**
   * The proof a key or backup change carries, read as the route reads it
   * (routes/e2e.ts readKeyChangeProof, before anything stored is looked at):
   * a password that is present (null and undefined read as absent) must be a
   * non-empty string, else 400 "Password is required" whatever the request
   * turns out to need; one that is, proves. Without one, a sign-in made
   * minutes ago proves.
   */
  const proofOf = (body: unknown): boolean => {
    const password = (body as { password?: unknown } | undefined)?.password;
    if (password === undefined || password === null) return recentSignIn;
    if (typeof password !== 'string' || password.length === 0) throw httpError(400, 'Password is required');
    return true;
  };
  let crossSigningSupported = true;
  /** Keys the server LIES about for a device, to test what we sign (C1). */
  const forgedOwnKeys = new Map<string, { curve25519Key: string; ed25519Key: string }>();
  /** Secure-channel membership: channelId → member user ids (first = creator). */
  const channels = new Map<string, Set<string>>();
  /** Users whose client has signed out: every request of theirs answers 401. */
  const loggedOut = new Set<string>();

  const ok = (data: unknown) => ({ data: { success: true, data } });
  const userOf = (userId: string): StoredUser => {
    let user = users.get(userId);
    if (!user) {
      user = { devices: new Map(), listVersion: 0, masterKey: null, masterSignature: null };
      users.set(userId, user);
    }
    return user;
  };
  const serialize = (d: StoredDevice) => ({
    deviceId: d.deviceId,
    curve25519Key: d.curve25519Key,
    ed25519Key: d.ed25519Key,
    deviceSignature: d.deviceSignature,
    // devices registered before cross-signing serialize as an explicit null
    masterSignature: d.masterSignature,
    createdAt: d.createdAt,
  });
  const masterOf = (user: StoredUser) =>
    // An old node has none of these fields at all — not even as null.
    crossSigningSupported
      ? { masterKey: user.masterKey, masterSignature: user.masterSignature, crossSigning: true }
      : {};
  const split = (url: string): [string, URLSearchParams] => {
    const [path, query] = url.split('?');
    return [path, new URLSearchParams(query ?? '')];
  };

  /**
   * The real client loses its bearer at logout (authStore.logout clears the
   * tokens BEFORE resetAccountStores disposes the service), so from then on
   * every request it makes answers 401.
   */
  const assertSignedIn = (userId: string) => {
    if (loggedOut.has(userId)) throw httpError(401, 'unauthorized');
  };

  function apiFor(userId: string) {
    return {
      async get(url: string) {
        assertSignedIn(userId);
        const [path, query] = split(url);

        if (path === '/e2e/master-transfers') {
          const deviceId = query.get('deviceId')!;
          if (!userOf(userId).devices.has(deviceId)) throw new Error('403: unknown device');
          const mine = transfers.filter((t) => t.userId === userId && t.recipientDeviceId === deviceId);
          // read-only: rows survive until the claimant acks them
          const claimed = mine.slice(0, E2E_LIMITS.MASTER_TRANSFER_STORE_CAP);
          return ok({
            transfers: claimed.map(({ userId: _u, recipientDeviceId: _r, ...rest }) => rest),
          });
        }

        if (path === '/e2e/message-keys') {
          const mine = messageKeys.filter((k) => k.userId === userId);
          const from = Number(query.get('cursor') ?? '0');
          const page = mine.slice(from, from + 2); // tiny page: exercise paging
          const next = from + page.length < mine.length ? String(from + page.length) : null;
          return ok({
            keys: page.map(({ userId: _u, firstKnownIndex: _f, ...rest }) => rest),
            nextCursor: next,
          });
        }

        if (path === '/e2e/backup') {
          const row = backups.get(userId);
          return ok({
            exists: !!row,
            blob: row?.blob ?? null,
            createdAt: row?.updatedAt ?? null,
            updatedAt: row?.updatedAt ?? null,
          });
        }

        if (path === '/e2e/devices/me') {
          const user = userOf(userId);
          const all = [...user.devices.values()]
            .filter((d) => !hiddenDevices.has(`${userId}/${d.deviceId}`))
            .map((d) => {
            const forged = forgedOwnKeys.get(`${userId}/${d.deviceId}`);
            return forged ? { ...d, ...forged } : d;
          });
          const base = { devices: all.map(serialize), listVersion: user.listVersion, ...masterOf(user) };
          const deviceId = query.get('deviceId');
          const self = deviceId ? user.devices.get(deviceId) : undefined;
          if (!self) return ok({ registered: !deviceId && all.length > 0, ...base });
          return ok({
            registered: true,
            deviceId: self.deviceId,
            curve25519Key: self.curve25519Key,
            ed25519Key: self.ed25519Key,
            oneTimeKeyCount: self.oneTimeKeys.length,
            hasFallbackKey: self.fallbackKey !== null,
            ...base,
          });
        }

        if (path === '/e2e/keyshares') {
          const deviceId = query.get('deviceId')!;
          if (!userOf(userId).devices.has(deviceId)) throw new Error('403: unknown device');
          // Mirrors utils/keyShareInbox.ts: either claim takes only shares no
          // live lease holds, oldest first. lease=1 reserves them for
          // KEYSHARE_LEASE_MS and deletes nothing; without it (or on a server
          // from before leases) the claim deletes what it hands out.
          const leasing = leasesSupported && query.get('lease') === '1';
          const now = Date.now();
          const mine = shares.filter(
            (s) =>
              s.recipientUserId === userId &&
              s.recipientDeviceId === deviceId &&
              (s.leasedUntil === null || s.leasedUntil <= now)
          );
          const claimed = mine.slice(0, E2E_LIMITS.KEYSHARE_CLAIM_MAX);
          if (leasing) for (const s of claimed) s.leasedUntil = now + E2E_LIMITS.KEYSHARE_LEASE_MS;
          else for (const s of claimed) shares.splice(shares.indexOf(s), 1);
          const page = claimed.map(({ recipientUserId: _r, recipientDeviceId: _d, leasedUntil: _l, ...rest }) => rest);
          return ok(leasing ? { shares: page, leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS } : { shares: page });
        }

        const channelMatch = path.match(/^\/e2e\/channels\/([^/]+)\/devices$/);
        if (channelMatch) {
          // Mirrors routes/e2e.ts: caller must be a member; non-members (owner
          // and admin included) get the same 404 as for no channel at all.
          const memberSet = channels.get(channelMatch[1]);
          if (!memberSet || !memberSet.has(userId)) throw new Error('404: Channel not found');
          const memberIds = [...memberSet];
          return ok({
            members: memberIds.map((id, i) => ({ userId: id, isCreator: i === 0 })),
            deviceLists: memberIds.map((id) => {
              const user = userOf(id);
              return {
                userId: id,
                devices: [...user.devices.values()]
                  .filter((d) => !hiddenDevices.has(`${id}/${d.deviceId}`))
                  .map((d) => {
                    const forged = forgedOwnKeys.get(`${id}/${d.deviceId}`);
                    return forged ? { ...d, ...forged } : d;
                  })
                  .map(serialize),
                listVersion: user.listVersion,
                ...masterOf(user),
              };
            }),
          });
        }

        const deviceMatch = path.match(/^\/e2e\/devices\/(.+)$/);
        if (deviceMatch) {
          if (failDeviceListReads) throw httpError(429, 'too many requests');
          if (refuseDeviceListReads) throw httpError(403, 'no shared context');
          const user = userOf(deviceMatch[1]);
          return ok({
            devices: [...user.devices.values()]
              .filter((d) => !hiddenDevices.has(`${deviceMatch[1]}/${d.deviceId}`))
              .map((d) => {
                const forged = forgedOwnKeys.get(`${deviceMatch[1]}/${d.deviceId}`);
                return forged ? { ...d, ...forged } : d;
              })
              .map(serialize),
            listVersion: user.listVersion,
            ...masterOf(user),
          });
        }
        throw new Error(`unmocked GET ${url}`);
      },

      async put(url: string, payload: FakePutBody) {
        assertSignedIn(userId);
        if (url === '/e2e/devices') {
          const body = payload as E2EDeviceRegistration;
          // routes/e2e.ts: 1–OTK_UPLOAD_MAX keys per registration
          if (
            !Array.isArray(body.oneTimeKeys) ||
            body.oneTimeKeys.length === 0 ||
            body.oneTimeKeys.length > E2E_LIMITS.OTK_UPLOAD_MAX
          ) {
            throw new Error(`400: oneTimeKeys must contain 1–${E2E_LIMITS.OTK_UPLOAD_MAX} keys`);
          }
          const user = userOf(userId);
          const existing = user.devices.get(body.deviceId);
          if (!existing && user.devices.size >= E2E_LIMITS.MAX_DEVICES) {
            throw new Error('409: device limit reached');
          }
          if (!verifyEd25519(
            body.ed25519Key,
            e2eDeviceCanonical(userId, body.deviceId, body.curve25519Key, body.ed25519Key),
            body.deviceSignature
          )) {
            throw new Error('400: device signature verification failed');
          }
          // routes/e2e.ts: the same identity keys again keep the device and
          // cross-signatures and the list version, and replace only the
          // published keys; new identity keys clear the cross-signature, purge
          // the device's inbox and bump the version, as a new device does
          const sameIdentity = !!existing &&
            existing.curve25519Key === body.curve25519Key && existing.ed25519Key === body.ed25519Key;
          user.devices.set(body.deviceId, {
            deviceId: body.deviceId,
            curve25519Key: body.curve25519Key,
            ed25519Key: body.ed25519Key,
            deviceSignature: existing && sameIdentity ? existing.deviceSignature : body.deviceSignature,
            masterSignature: existing && sameIdentity ? existing.masterSignature : null,
            fallbackKey: body.fallbackKey,
            oneTimeKeys: [...body.oneTimeKeys],
            createdAt: existing?.createdAt ?? new Date(Date.now() + user.devices.size).toISOString(),
          });
          if (existing && !sameIdentity) {
            for (let i = shares.length - 1; i >= 0; i--) {
              if (shares[i].recipientUserId === userId && shares[i].recipientDeviceId === body.deviceId) shares.splice(i, 1);
            }
            for (let i = transfers.length - 1; i >= 0; i--) {
              if (transfers[i].userId === userId && transfers[i].recipientDeviceId === body.deviceId) transfers.splice(i, 1);
            }
          }
          if (!sameIdentity) user.listVersion += 1;
          return ok({
            registered: true,
            deviceId: body.deviceId,
            oneTimeKeyCount: body.oneTimeKeys.length,
            listVersion: user.listVersion,
          });
        }

        if (url === '/e2e/backup') {
          const body = payload as BackupBody;
          if (typeof body?.blob !== 'string' || body.blob.length === 0) throw new Error('400: bad blob');
          if (body.blob.length > E2E_LIMITS.KEY_BACKUP_MAX) throw new Error('400: blob too large');
          const proven = proofOf(body);
          const stored = backups.get(userId);
          if (stored && stored.blob !== body.blob && !proven) {
            throw httpError(403, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
          }
          const updatedAt = new Date().toISOString();
          backups.set(userId, { blob: body.blob, updatedAt });
          return ok({ createdAt: updatedAt, updatedAt });
        }

        if (url === '/e2e/master-key') {
          const body = payload as MasterKeyBody;
          if (failMasterKeyPublish) throw new Error('503: master key publish unavailable');
          const user = userOf(userId);
          if (!verifyEd25519(body.masterKey, e2eMasterCanonical(userId, body.masterKey), body.masterSignature)) {
            throw new Error('400: master key signature verification failed');
          }
          const entries: Array<{ deviceId: string; signature: string }> = body.deviceSignatures ?? [];
          if (entries.length > E2E_LIMITS.MAX_DEVICES) throw new Error('400: too many deviceSignatures');
          const proven = proofOf(body);
          // a replaced master key invalidates every signature the old one made,
          // and every message-key backup sealed under it goes in the same step;
          // replacing it needs the password or a recent sign-in
          if (user.masterKey && user.masterKey !== body.masterKey) {
            if (!proven) throw httpError(403, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
            for (const device of user.devices.values()) device.masterSignature = null;
            for (let i = messageKeys.length - 1; i >= 0; i--) {
              if (messageKeys[i].userId === userId) messageKeys.splice(i, 1);
            }
          }
          for (const entry of entries) {
            const device = user.devices.get(entry.deviceId);
            if (!device) throw new Error('400: unknown device in deviceSignatures');
            if (!verifyEd25519(
              body.masterKey,
              e2eDeviceCrossCanonical(userId, device.deviceId, device.curve25519Key, device.ed25519Key),
              entry.signature
            )) {
              throw new Error('400: device cross-signature verification failed');
            }
          }
          user.masterKey = body.masterKey;
          user.masterSignature = body.masterSignature;
          for (const entry of entries) user.devices.get(entry.deviceId)!.masterSignature = entry.signature;
          user.listVersion += 1;
          return ok({
            masterKey: user.masterKey,
            masterSignature: user.masterSignature,
            signedDevices: entries.length,
            listVersion: user.listVersion,
            updatedAt: new Date().toISOString(),
          });
        }
        throw new Error(`unmocked PUT ${url}`);
      },

      async post(url: string, payload?: FakePostBody) {
        assertSignedIn(userId);
        const [path, query] = split(url);

        if (path === '/e2e/devices/me/keys') {
          const body = payload as DeviceKeysBody;
          const device = userOf(userId).devices.get(body.deviceId);
          if (!device) throw new Error('403: no device');
          // routes/e2e.ts: 1–OTK_UPLOAD_MAX keys per upload, refused whole otherwise
          if (
            body.oneTimeKeys &&
            (body.oneTimeKeys.length === 0 || body.oneTimeKeys.length > E2E_LIMITS.OTK_UPLOAD_MAX)
          ) {
            throw new Error(`400: oneTimeKeys must contain 1–${E2E_LIMITS.OTK_UPLOAD_MAX} keys`);
          }
          if (body.oneTimeKeys) device.oneTimeKeys.push(...body.oneTimeKeys);
          if (body.fallbackKey) device.fallbackKey = body.fallbackKey;
          return ok({ oneTimeKeyCount: device.oneTimeKeys.length });
        }

        if (path === '/e2e/keyshares') {
          const body = payload as KeyShareUploadBody;
          if (failKeyshareUploads) throw new Error('503: key-share upload unavailable');
          if (!userOf(userId).devices.has(body.deviceId)) throw new Error('403: unknown sender device');
          if (!Array.isArray(body.shares) || body.shares.length > E2E_LIMITS.KEYSHARE_BATCH_MAX) {
            throw new Error('400: bad batch');
          }
          const skipped: Array<{ recipientUserId: string; recipientDeviceId: string; sessionId: string }> = [];
          for (const s of body.shares) {
            const envelope = parseE2EEnvelope(s.body);
            if (!envelope || envelope.e !== 'olm1') throw new Error('400: invalid body envelope');
            // Channel-scope gate, as the real route enforces in-tx: sender must
            // be a member (hard error); a stale RECIPIENT is skipped, never a
            // batch failure — removal is an expected race
            if (typeof s.conversationId === 'string' && s.conversationId.startsWith('ch:')) {
              const memberSet = channels.get(s.conversationId.slice(3));
              if (!memberSet || !memberSet.has(userId)) throw new Error('403: not a channel member');
              if (s.recipientUserId !== userId && !memberSet.has(s.recipientUserId)) {
                skipped.push({ recipientUserId: s.recipientUserId, recipientDeviceId: s.recipientDeviceId, sessionId: s.sessionId });
                continue;
              }
            }
            shares.push({
              // a row id of the real shape (a cuid): the client acknowledges only those
              id: `cmkeyshare${String(++shareSeq).padStart(12, '0')}`,
              recipientUserId: s.recipientUserId,
              recipientDeviceId: s.recipientDeviceId,
              senderUserId: userId,
              senderDeviceId: body.deviceId,
              conversationId: s.conversationId,
              sessionId: s.sessionId,
              body: s.body,
              createdAt: new Date().toISOString(),
              leasedUntil: null,
            });
          }
          return ok({ stored: body.shares.length - skipped.length, evicted: 0, skipped });
        }

        if (path === '/e2e/keyshares/ack') {
          // routes/e2e.ts: only this device's own shares, whatever their lease says
          if (!leasesSupported) throw httpError(404, 'not found');
          const body = payload as KeyShareAckBody;
          if (!userOf(userId).devices.has(body.deviceId)) throw httpError(403, 'Unknown device');
          if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > E2E_LIMITS.KEYSHARE_ACK_MAX) {
            throw httpError(400, 'bad ids');
          }
          if (!body.ids.every((id) => typeof id === 'string' && E2E_ROW_ID_RE.test(id))) {
            throw httpError(400, 'Invalid key share id');
          }
          let cleared = 0;
          for (let i = shares.length - 1; i >= 0; i--) {
            const row = shares[i];
            if (row.recipientUserId === userId && row.recipientDeviceId === body.deviceId && body.ids.includes(row.id)) {
              shares.splice(i, 1);
              cleared++;
            }
          }
          shareAcks.push({ userId, deviceId: body.deviceId, ids: [...body.ids], cleared });
          return ok({ cleared });
        }

        if (path === '/e2e/message-keys') {
          const body = payload as MessageKeysBody;
          if (!Array.isArray(body?.keys) || body.keys.length === 0) throw new Error('400: bad batch');
          if (body.keys.length > E2E_LIMITS.MESSAGE_KEY_BATCH_MAX) throw new Error('400: batch too large');
          for (const k of body.keys) {
            if (typeof k.firstKnownIndex !== 'number' || !Number.isInteger(k.firstKnownIndex) || k.firstKnownIndex < 0) {
              throw new Error('400: bad firstKnownIndex');
            }
            const existing = messageKeys.find((r) => r.userId === userId && r.sessionId === k.sessionId);
            if (!existing) {
              messageKeys.push({ userId, ...k });
            } else if (k.firstKnownIndex < existing.firstKnownIndex) {
              // only ever move a session EARLIER in the ratchet
              existing.blob = k.blob;
              existing.conversationId = k.conversationId;
              existing.firstKnownIndex = k.firstKnownIndex;
            }
          }
          return ok({ stored: body.keys.length });
        }

        if (path === '/e2e/master-transfers') {
          const body = payload as MasterTransfersBody;
          const user = userOf(userId);
          if (!user.devices.has(body.deviceId)) throw new Error('403: unknown sender device');
          if (!Array.isArray(body.transfers) || body.transfers.length === 0 ||
              body.transfers.length > E2E_LIMITS.MASTER_TRANSFER_BATCH_MAX) {
            throw new Error('400: bad transfer batch');
          }
          for (const t of body.transfers) {
            if (t.recipientDeviceId === body.deviceId) throw new Error('400: cannot transfer to the sender');
            // recipients are scoped to the caller's own devices — the mailbox
            // has no cross-user form at all
            if (!user.devices.has(t.recipientDeviceId)) throw new Error('400: unknown recipient device');
            const envelope = parseE2EEnvelope(t.body);
            if (!envelope || envelope.e !== 'olm1') throw new Error('400: invalid body envelope');
          }
          let evicted = 0;
          for (const t of body.transfers) {
            const existing = transfers.filter(
              (row) => row.userId === userId && row.recipientDeviceId === t.recipientDeviceId
            );
            if (existing.length >= E2E_LIMITS.MASTER_TRANSFER_STORE_CAP) {
              transfers.splice(transfers.indexOf(existing[0]), 1);
              evicted++;
            }
            transfers.push({
              id: `mt-${++transferSeq}`,
              userId,
              recipientDeviceId: t.recipientDeviceId,
              senderDeviceId: body.deviceId,
              body: t.body,
              createdAt: new Date().toISOString(),
            });
          }
          return ok({ stored: body.transfers.length, evicted });
        }

        if (path === '/e2e/master-transfers/ack') {
          const body = payload as MasterTransferAckBody;
          const user = userOf(userId);
          if (!user.devices.has(body.deviceId)) throw new Error('403: unknown device');
          if (!Array.isArray(body.ids) || body.ids.length === 0) throw new Error('400: bad ids');
          let cleared = 0;
          for (let i = transfers.length - 1; i >= 0; i--) {
            const row = transfers[i];
            if (row.userId === userId && row.recipientDeviceId === body.deviceId && body.ids.includes(row.id)) {
              transfers.splice(i, 1);
              cleared++;
            }
          }
          return ok({ cleared });
        }

        const signatureMatch = path.match(/^\/e2e\/devices\/([^/]+)\/signature$/);
        if (signatureMatch) {
          const body = payload as DeviceSignatureBody;
          if (failSignaturePublish) throw new Error('503: signature publish unavailable');
          const user = userOf(userId);
          const device = user.devices.get(signatureMatch[1]);
          if (!device) throw new Error('404: E2E device');
          if (!user.masterKey) throw new Error('409: No master key published');
          if (!verifyEd25519(
            user.masterKey,
            e2eDeviceCrossCanonical(userId, device.deviceId, device.curve25519Key, device.ed25519Key),
            body.signature
          )) {
            throw new Error('400: device cross-signature verification failed');
          }
          device.masterSignature = body.signature;
          user.listVersion += 1;
          return ok({ deviceId: device.deviceId, signed: true, listVersion: user.listVersion });
        }

        const bundleMatch = path.match(/^\/e2e\/bundles\/([^/]+)\/([^/]+)$/);
        if (bundleMatch) {
          const [, targetUserId, targetDeviceId] = bundleMatch;
          if (targetUserId === userId) {
            const from = query.get('fromDeviceId');
            if (!from) throw new Error('400: fromDeviceId required');
            if (from === targetDeviceId) throw new Error('400: cannot claim your own bundle');
          }
          const device = userOf(targetUserId).devices.get(targetDeviceId);
          if (!device) throw new Error('404: no device');
          const otk = device.oneTimeKeys.shift();
          const preKey = otk
            ? { ...otk, type: 'otk' }
            : device.fallbackKey
              ? { ...device.fallbackKey, type: 'fallback' }
              : null;
          if (!preKey) throw new Error('409: no keys');
          return ok({
            userId: targetUserId,
            deviceId: targetDeviceId,
            curve25519Key: device.curve25519Key,
            ed25519Key: device.ed25519Key,
            deviceSignature: device.deviceSignature,
            preKey,
          });
        }
        throw new Error(`unmocked POST ${url}`);
      },

      async delete(url: string, config?: { data?: unknown }) {
        assertSignedIn(userId);
        if (url === '/e2e/backup') {
          const proven = proofOf(config?.data);
          if (backups.has(userId) && !proven) throw httpError(403, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
          return ok({ deleted: backups.delete(userId) });
        }
        if (url === '/e2e/message-keys') {
          const proven = proofOf(config?.data);
          const stored = messageKeys.some((k) => k.userId === userId);
          if (stored && !proven) throw httpError(403, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
          for (let i = messageKeys.length - 1; i >= 0; i--) {
            if (messageKeys[i].userId === userId) messageKeys.splice(i, 1);
          }
          return ok({ deleted: true });
        }
        const revokeMatch = url.match(/^\/e2e\/devices\/me\/([^/]+)$/);
        if (revokeMatch) {
          // routes/e2e.ts: the account password in the body, read before the device id
          const password = (config?.data as { password?: unknown } | undefined)?.password;
          if (typeof password !== 'string' || password.length === 0) throw new Error('400: Password is required');
          const user = userOf(userId);
          const deviceId = revokeMatch[1];
          if (!user.devices.delete(deviceId)) throw new Error('404: no device');
          for (let i = shares.length - 1; i >= 0; i--) {
            if (shares[i].recipientUserId === userId && shares[i].recipientDeviceId === deviceId) {
              shares.splice(i, 1);
            }
          }
          for (let i = transfers.length - 1; i >= 0; i--) {
            if (transfers[i].userId === userId && transfers[i].recipientDeviceId === deviceId) {
              transfers.splice(i, 1);
            }
          }
          user.listVersion += 1;
          return ok({ revoked: true, deviceId, listVersion: user.listVersion });
        }
        throw new Error(`unmocked DELETE ${url}`);
      },
    };
  }

  return {
    users,
    shares,
    shareAcks,
    transfers,
    apiFor,
    /** Every lease the inbox holds runs out now. */
    expireLeases: () => {
      for (const s of shares) if (s.leasedUntil !== null) s.leasedUntil = Date.now() - 1;
    },
    /** false: answer as a server from before leases (claim-and-delete, no acknowledgement route). */
    setLeasesSupported: (supported: boolean) => { leasesSupported = supported; },
    deviceOf: (u: string, d: string) => userOf(u).devices.get(d)!,
    userOf,
    setKeyshareUploadFailure: (fail: boolean) => { failKeyshareUploads = fail; },
    backups,
    messageKeys,
    setSignaturePublishFailure: (fail: boolean) => { failSignaturePublish = fail; },
    setMasterKeyPublishFailure: (fail: boolean) => { failMasterKeyPublish = fail; },
    /** false: the session was opened longer ago than the window a sign-in proves for. */
    setRecentSignIn: (recent: boolean) => { recentSignIn = recent; },
    /** Rate limit / network blip on device-list reads. */
    setDeviceListReadFailure: (fail: boolean) => { failDeviceListReads = fail; },
    /** A definitive refusal of device-list reads (403), as for a user one no longer shares a context with. */
    setDeviceListReadRefusal: (refuse: boolean) => { refuseDeviceListReads = refuse; },
    /** Omit one device from every list response (a server can do this at will). */
    hideDevice: (u: string, d: string | null) => {
      if (d) hiddenDevices.add(`${u}/${d}`);
      else hiddenDevices.clear();
    },
    /** Simulate a node that predates cross-signing (mid-rollout). */
    setCrossSigningSupported: (supported: boolean) => { crossSigningSupported = supported; },
    /** Answer device-list reads with keys the server chose for someone's device. */
    forgeDeviceKeys: (u: string, d: string, keys: { curve25519Key: string; ed25519Key: string }) => {
      forgedOwnKeys.set(`${u}/${d}`, keys);
    },
    /** Sign a user's client out (its tokens are gone) or back in. */
    setLoggedOut: (u: string, out: boolean) => {
      if (out) loggedOut.add(u);
      else loggedOut.delete(u);
    },
    /** Set a secure channel's member list (first member = creator). */
    setChannelMembers: (channelId: string, userIds: string[]) => {
      channels.set(channelId, new Set(userIds));
    },
    /** Simulate an account registered before cross-signing shipped (D11). */
    clearCrossSigning: (u: string) => {
      const user = userOf(u);
      user.masterKey = null;
      user.masterSignature = null;
      for (const device of user.devices.values()) device.masterSignature = null;
    },
  };
}

function memoryKeyProvider(): PickleKeyProvider {
  const keys = new Map<string, string>();
  return {
    load: async (userId) => keys.get(userId) ?? null,
    save: async (userId, key) => void keys.set(userId, key),
    remove: async (userId) => void keys.delete(userId),
  };
}

type Server = ReturnType<typeof createFakeServer>;

let uniq = 0;
let vaultSeq = 0;
/** What a revoke sends as the account password (the fake asks for one, as the route does). */
const ACCOUNT_PASSWORD = 'account-password-for-the-revoke';
/** Every service `makeDevice` built in the running test: `flushQueue` waits for their queues. */
const liveServices = new Set<E2EService>();
beforeEach(() => liveServices.clear());

/** One installed device: its own vault, its own pickle key, its own account. */
function makeDevice(
  server: Server,
  userId: string,
  opts: { keyProvider?: PickleKeyProvider; vaultNamespace?: string; api?: unknown } = {}
) {
  const keyProvider = opts.keyProvider ?? memoryKeyProvider();
  const vaultNamespace = opts.vaultNamespace ?? `v${++vaultSeq}`;
  const service = new E2EService(userId, {
    // The fake implements the four verbs the service calls (get/put/post/
    // delete) with the `{ data: { success, data } }` envelope; axios's generic
    // method signatures cannot be met structurally, hence the cast.
    api: (opts.api ?? server.apiFor(userId)) as unknown as E2EServiceOptions['api'],
    keyProvider,
    wasmInput: wasmBytes,
    vaultNamespace,
    deviceListCacheMs: 0, // tests observe device-list changes immediately
  });
  liveServices.add(service);
  return { userId, service, keyProvider, vaultNamespace };
}

function makeParty(server: Server, name: string, keyProvider = memoryKeyProvider()) {
  return makeDevice(server, `${name}-${uniq}`, { keyProvider });
}

/** The serial queue of a service: private there, read here only to wait for it. */
const queueOf = (service: E2EService): Promise<unknown> => {
  const queue = (service as unknown as { queue?: unknown }).queue;
  // A renamed field must fail here, not turn the wait below into a no-op
  if (!(queue instanceof Promise)) throw new Error('e2eService.test: E2EService has no queue promise to wait for');
  return queue;
};

async function flushQueue() {
  // Replenishment, the initial share claim and the master-transfer claim run
  // fire-and-forget on each service's serial queue. A fixed sleep alone lost
  // that race on a slow machine (the claim had not run when the assertion
  // did). So: the 20 ms this helper always waited, which also covers work
  // that runs off the queue, then every queue at rest twice in a row (a
  // finished task may queue another, like the history pull after a claim).
  await new Promise((r) => setTimeout(r, 20));
  const services = [...liveServices];
  for (let calm = 0; calm < 2; ) {
    const before = services.map(queueOf);
    await Promise.all(before);
    await new Promise((r) => setTimeout(r, 0));
    calm = services.every((service, i) => queueOf(service) === before[i]) ? calm + 1 : 0;
  }
}

const sidOf = (envelope: string) => JSON.parse(envelope).sid as string;

/**
 * A device registered straight against the fake server, without an E2EService —
 * used to play a hostile/rogue device of an account (it can talk Olm, but it
 * holds no account master key).
 */
async function registerRawDevice(server: Server, userId: string, deviceId: string) {
  const account = new EngineAccount();
  const api = server.apiFor(userId);
  account.generateOneTimeKeys(2);
  const oneTimeKeys = account.oneTimeKeys() as Array<{ keyId: string; key: string }>;
  account.generateFallbackKey();
  const fallback = account.fallbackKey() as { keyId: string; key: string };
  const signPreKey = (k: { keyId: string; key: string }) => ({
    ...k,
    signature: account.sign(e2eKeyCanonical(userId, deviceId, account.curve25519Key(), k.keyId, k.key)),
  });
  await api.put('/e2e/devices', {
    deviceId,
    curve25519Key: account.curve25519Key(),
    ed25519Key: account.ed25519Key(),
    deviceSignature: account.sign(
      e2eDeviceCanonical(userId, deviceId, account.curve25519Key(), account.ed25519Key())
    ),
    oneTimeKeys: oneTimeKeys.map(signPreKey),
    fallbackKey: signPreKey(fallback),
  });
  account.markKeysAsPublished();

  /** Olm-encrypt an arbitrary payload to another device of the same account. */
  const sendMasterTransfer = async (recipientDeviceId: string, master: EngineMasterKey) => {
    const res = await api.post(
      `/e2e/bundles/${userId}/${recipientDeviceId}?fromDeviceId=${encodeURIComponent(deviceId)}`
    );
    const bundle = res.data.data as { curve25519Key: string; preKey: { key: string } };
    const session = account.createOutboundSession(bundle.curve25519Key, bundle.preKey.key);
    const { messageType, body } = session.encryptMasterSecret(master) as {
      messageType: 0 | 1;
      body: string;
    };
    await api.post('/e2e/master-transfers', {
      deviceId,
      transfers: [{ recipientDeviceId, body: buildE2EEnvelope(messageType, body) }],
    });
  };

  return { deviceId, account, api, sendMasterTransfer };
}

beforeAll(async () => {
  uniq = Date.now() % 100000;
  // the raw-engine helpers above run outside any E2EService
  await initEngine(wasmBytes);
});

describe('E2EService (client crypto core)', () => {
  it('reads the read-only purge marks once, at its start, so the display gate has them before any list', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    await alice.service.initialize();
    await alice.service.purgeCachedPlaintexts(['conv-ro'], () => false, { mark: 'read-only' });

    const list = vi.spyOn(E2EVault.prototype, 'listPurgedScopes');
    const restarted = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await restarted.service.initialize();
    expect(list).toHaveBeenCalledWith('read-only');
    // nobody asked yet: the start read them, and the answers are booleans once it ends
    await vi.waitFor(() => expect(restarted.service.scopePurged('read-only', 'conv-ro')).toBe(true));
    expect(restarted.service.scopePurged('read-only', 'conv-live')).toBe(false);
    expect(list).toHaveBeenCalledTimes(1);
    list.mockRestore();
  });

  it('registers a device with signed keys and a stable device id on first initialize', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    await alice.service.initialize();

    const deviceId = alice.service.deviceId;
    expect(deviceId).toMatch(/^[A-Za-z0-9_-]{8,32}$/);
    const stored = server.deviceOf(alice.userId, deviceId);
    expect(stored).toBeTruthy();
    expect(stored.oneTimeKeys.length).toBe(E2E_LIMITS.OTK_TARGET);
    expect(stored.fallbackKey).toBeTruthy();
    expect(stored.curve25519Key).toMatch(/^[A-Za-z0-9+/]{43}$/);
    expect(stored.deviceSignature).toMatch(/^[A-Za-z0-9+/]{86}$/);
    // registration + the master-key bootstrap that cross-signs it (spec §14)
    expect(server.users.get(alice.userId)!.listVersion).toBe(2);

    // the device id survives a restart of the same install
    const restarted = makeDevice(server, alice.userId, {
      keyProvider: alice.keyProvider,
      vaultNamespace: alice.vaultNamespace,
    });
    await restarted.service.initialize();
    expect(restarted.service.deviceId).toBe(deviceId);
    // neither the device nor the master key is re-published
    expect(server.users.get(alice.userId)!.listVersion).toBe(2);
  });

  it('encrypts and decrypts a full two-way conversation, consuming an OTK for the key share', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const bobDevice = server.deviceOf(bob.userId, bob.service.deviceId);
    const before = bobDevice.oneTimeKeys.length;
    const { envelope } = await alice.service.encryptMessage('c1', bob.userId, 'hello bob 🔐');
    expect(JSON.parse(envelope).e).toBe('megolm1');
    expect(bobDevice.oneTimeKeys.length).toBe(before - 1); // Olm session for the share

    const result = await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope,
    });
    expect(result).toEqual({ text: 'hello bob 🔐' });

    // reply flows back over Bob's own group session
    const { envelope: reply } = await bob.service.encryptMessage('c1', alice.userId, 'hey alice');
    const decrypted = await alice.service.decryptMessage({
      id: 'm2', conversationId: 'c1', authorId: bob.userId, content: reply,
    });
    expect(decrypted.text).toBe('hey alice');

    // several turns both ways, all on the same two group sessions
    const aliceSid = sidOf(envelope);
    for (let i = 0; i < 3; i++) {
      const { envelope: a } = await alice.service.encryptMessage('c1', bob.userId, `a${i}`);
      expect(sidOf(a)).toBe(aliceSid);
      expect((await bob.service.decryptMessage({ id: `ma${i}`, conversationId: 'c1', authorId: alice.userId, content: a })).text).toBe(`a${i}`);
      const { envelope: b } = await bob.service.encryptMessage('c1', alice.userId, `b${i}`);
      expect((await alice.service.decryptMessage({ id: `mb${i}`, conversationId: 'c1', authorId: bob.userId, content: b })).text).toBe(`b${i}`);
    }
    // no further bundle claims once the pairwise sessions exist
    expect(bobDevice.oneTimeKeys.length).toBe(before - 1);
  });

  it('lets the sender decrypt its own message (self-import) and fans out to its other devices', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const laptop = makeDevice(server, userId);
    const phone = makeDevice(server, userId);
    const bob = makeParty(server, 'bob');
    await laptop.service.initialize();
    await phone.service.initialize();
    await bob.service.initialize();

    const { envelope } = await laptop.service.encryptMessage('c1', bob.userId, 'sent from the laptop');

    // the sending device reads it back from the session it imported for itself
    expect((await laptop.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: userId, content: envelope,
    })).text).toBe('sent from the laptop');

    // the account's OTHER device got a key share and reads it too
    expect((await phone.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: userId, content: envelope,
    })).text).toBe('sent from the laptop');

    // …and so does the peer
    expect((await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: userId, content: envelope,
    })).text).toBe('sent from the laptop');
  });

  it('delivers one message to every device of the recipient', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    const bobTablet = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await bobTablet.service.initialize();

    const { envelope } = await alice.service.encryptMessage('c1', bobId, 'to all your devices');
    const message = { id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope };

    expect((await bobPhone.service.decryptMessage(message)).text).toBe('to all your devices');
    expect((await bobTablet.service.decryptMessage(message)).text).toBe('to all your devices');
    // each device drained only its own inbox
    expect(server.shares.length).toBe(0);
  });

  it('re-keys when the peer adds a device, and the new device cannot read older sessions', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    const { envelope: first } = await alice.service.encryptMessage('c1', bobId, 'before the new device');
    expect((await bobPhone.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: first,
    })).text).toBe('before the new device');

    // Bob installs a second device → his list version bumps
    const bobTablet = makeDevice(server, bobId);
    await bobTablet.service.initialize();

    const { envelope: second } = await alice.service.encryptMessage('c1', bobId, 'after the new device');
    expect(sidOf(second)).not.toBe(sidOf(first)); // rotation

    // the pre-existing device follows the new session
    expect((await bobPhone.service.decryptMessage({
      id: 'm2', conversationId: 'c1', authorId: alice.userId, content: second,
    })).text).toBe('after the new device');
    // the new device reads what was sent after it appeared…
    expect((await bobTablet.service.decryptMessage({
      id: 'm2', conversationId: 'c1', authorId: alice.userId, content: second,
    })).text).toBe('after the new device');
    // …but never the history it was not part of
    expect((await bobTablet.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: first,
    })).failed).toBe(true);
  });

  it('stops delivering to a revoked device', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    const bobOldTablet = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await bobOldTablet.service.initialize();

    const { envelope: before } = await alice.service.encryptMessage('c1', bobId, 'while both devices are active');
    expect((await bobOldTablet.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: before,
    })).text).toBe('while both devices are active');

    // Bob revokes the tablet from his phone
    const own = await bobPhone.service.listOwnDevices();
    expect(own.devices.map((d) => d.deviceId).sort()).toEqual(
      [bobPhone.service.deviceId, bobOldTablet.service.deviceId].sort()
    );
    expect(own.currentDeviceId).toBe(bobPhone.service.deviceId);
    await expect(bobPhone.service.revokeDevice(bobPhone.service.deviceId, ACCOUNT_PASSWORD)).rejects.toThrow(/device you are using/);
    await bobPhone.service.revokeDevice(bobOldTablet.service.deviceId, ACCOUNT_PASSWORD);
    expect(server.users.get(bobId)!.devices.has(bobOldTablet.service.deviceId)).toBe(false);

    const { envelope: after } = await alice.service.encryptMessage('c1', bobId, 'after the revocation');
    expect(sidOf(after)).not.toBe(sidOf(before));
    expect((await bobPhone.service.decryptMessage({
      id: 'm2', conversationId: 'c1', authorId: alice.userId, content: after,
    })).text).toBe('after the revocation');
    // the revoked device gets no share and stays locked out
    expect((await bobOldTablet.service.decryptMessage({
      id: 'm2', conversationId: 'c1', authorId: alice.userId, content: after,
    })).failed).toBe(true);
  });

  it('rotates the group session after the message cap', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const { envelope: first } = await alice.service.encryptMessage('c1', bob.userId, 'm0');
    const sid = sidOf(first);
    let last = first;
    for (let i = 1; i < E2E_LIMITS.GROUP_SESSION_MAX_MESSAGES; i++) {
      ({ envelope: last } = await alice.service.encryptMessage('c1', bob.userId, `m${i}`));
      expect(sidOf(last)).toBe(sid);
    }
    // the cap is reached → the next send re-keys and re-shares
    const { envelope: rotated } = await alice.service.encryptMessage('c1', bob.userId, 'over the cap');
    expect(sidOf(rotated)).not.toBe(sid);

    expect((await bob.service.decryptMessage({
      id: 'cap-old', conversationId: 'c1', authorId: alice.userId, content: last,
    })).text).toBe(`m${E2E_LIMITS.GROUP_SESSION_MAX_MESSAGES - 1}`);
    expect((await bob.service.decryptMessage({
      id: 'cap-new', conversationId: 'c1', authorId: alice.userId, content: rotated,
    })).text).toBe('over the cap');
  });

  it('rotates a group session past its maximum age, and one dated ahead of the clock (set back since) at the next send', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const MAX_AGE = E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS;
    const send = async (text: string) => sidOf((await alice.service.encryptMessage('c1', bob.userId, text)).envelope);

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      const first = await send('first');
      // forward: kept within the maximum age, rotated at it
      vi.setSystemTime(t0 + MAX_AGE - 1);
      expect(await send('within the age')).toBe(first);
      vi.setSystemTime(t0 + MAX_AGE);
      const aged = await send('at the age');
      expect(aged).not.toBe(first);

      // set back a day: the session is dated ahead of the clock and rotates now…
      vi.setSystemTime(t0 + MAX_AGE - 86_400_000);
      const setBack = await send('after the step back');
      expect(setBack).not.toBe(aged);
      // …once: the new session is dated by the clock now
      expect(await send('the next one')).toBe(setBack);

      // a session whose time is not a number rotates too
      const internals = alice.service as unknown as { outbound: Map<string, { record: { createdAt: number } }> };
      internals.outbound.get('c1')!.record.createdAt = Number.NaN;
      const unreadable = await send('after an unreadable time');
      expect(unreadable).not.toBe(setBack);
      expect(await send('and after that')).toBe(unreadable);
    } finally {
      vi.useRealTimers();
    }
  });

  it('claims each key share exactly once (imported shares are acknowledged, and so deleted server-side)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    const { envelope } = await alice.service.encryptMessage('c1', bob.userId, 'one shot');
    expect(server.shares.length).toBe(1);

    expect((await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope,
    })).text).toBe('one shot');
    expect(server.shares.length).toBe(0); // imported, then acknowledged

    // the next message on the same session needs no new share
    const { envelope: next } = await alice.service.encryptMessage('c1', bob.userId, 'and another');
    expect(server.shares.length).toBe(0);
    expect((await bob.service.decryptMessage({
      id: 'm2', conversationId: 'c1', authorId: alice.userId, content: next,
    })).text).toBe('and another');
    expect(server.shares.length).toBe(0);
  });

  it('re-decrypts Megolm history after a restart, from the pickled session', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const { envelope: m1 } = await alice.service.encryptMessage('c1', bob.userId, 'before restart');
    const { envelope: m1b } = await alice.service.encryptMessage('c1', bob.userId, 'unread before restart');
    await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: m1 });

    // "restart" both clients: fresh service instances over the same vaults
    alice.service.dispose();
    bob.service.dispose();
    const alice2 = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    const bob2 = makeDevice(server, bob.userId, { keyProvider: bob.keyProvider, vaultNamespace: bob.vaultNamespace });
    await alice2.service.initialize();
    await bob2.service.initialize();

    const otksBefore = server.deviceOf(bob.userId, bob2.service.deviceId).oneTimeKeys.length;

    const { envelope: m2 } = await alice2.service.encryptMessage('c1', bob.userId, 'after restart');
    expect(sidOf(m2)).toBe(sidOf(m1)); // pickled group session continues
    expect((await bob2.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: m2 })).text).toBe('after restart');
    // no rotation, no new share, no bundle claim
    expect(server.deviceOf(bob.userId, bob2.service.deviceId).oneTimeKeys.length).toBe(otksBefore);
    // history decrypts from the restored inbound pickle (a message never read ⇒ no cache hit)
    expect((await bob2.service.decryptMessage({ id: 'm1b', conversationId: 'c1', authorId: alice.userId, content: m1b })).text).toBe('unread before restart');
    // and the position bindings survived the restart too: m1 under a fresh id is a replay
    expect((await bob2.service.decryptMessage({ id: 'm1-fresh', conversationId: 'c1', authorId: alice.userId, content: m1 })).failed).toBe(true);
  });

  it('rejects a message whose author does not own the group session', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    const mallory = makeParty(server, 'mallory');
    await alice.service.initialize();
    await bob.service.initialize();
    await mallory.service.initialize();

    const { envelope } = await alice.service.encryptMessage('c1', bob.userId, 'from alice');
    await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope });

    // same ciphertext, attributed to someone else → refused (D6)
    expect((await bob.service.decryptMessage({
      id: 'm1-forged', conversationId: 'c1', authorId: mallory.userId, content: envelope,
    })).failed).toBe(true);

    // …and refused when replayed into another conversation
    expect((await bob.service.decryptMessage({
      id: 'm1-replayed', conversationId: 'c2', authorId: alice.userId, content: envelope,
    })).failed).toBe(true);
  });

  it('still decrypts legacy olm1 ciphertext (pre-multi-device history)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    // establishes the pairwise session both directions use for key shares
    const { envelope } = await alice.service.encryptMessage('c1', bob.userId, 'megolm era');
    await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope });

    // an olm1 envelope, as Phase B produced them
    const internals = alice.service as unknown as {
      ensureOlmSession(userId: string, deviceId: string): Promise<{ encrypt(text: string): { messageType: 0 | 1; body: string } }>;
      persistOlmSession(userId: string, deviceId: string, session: unknown): Promise<void>;
    };
    const olm = await internals.ensureOlmSession(bob.userId, bob.service.deviceId);
    const { messageType, body } = olm.encrypt('legacy hello');
    await internals.persistOlmSession(bob.userId, bob.service.deviceId, olm);
    const legacy = buildE2EEnvelope(messageType, body);

    expect((await bob.service.decryptMessage({
      id: 'legacy-1', conversationId: 'c1', authorId: alice.userId, content: legacy,
    })).text).toBe('legacy hello');
  });

  it('versions the plaintext cache by editedAt: edits decrypt fresh, stale entries never served', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    // original message
    const { envelope: original } = await alice.service.encryptMessage('c1', bob.userId, 'original text');
    const first = await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: original, editedAt: null,
    });
    expect(first.text).toBe('original text');

    // alice edits: fresh ciphertext, same id, new editedAt
    const { envelope: edited } = await alice.service.encryptMessage('c1', bob.userId, 'edited text');
    const second = await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: edited, editedAt: '2026-07-12T10:00:00.000Z',
    });
    expect(second.text).toBe('edited text');

    // repeat with the same version → cache hit on the edited entry
    const third = await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: edited, editedAt: '2026-07-12T10:00:00.000Z',
    });
    expect(third.text).toBe('edited text');

    // version-checked reads reject the stale version, unversioned reads serve latest
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'c1', editedAt: null })).toBeNull();
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'c1', editedAt: '2026-07-12T10:00:00.000Z' })).toBe('edited text');
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'c1' })).toBe('edited text');

    // the entry answers only for the scope and the author that wrote it: a
    // server relabelling the id into another container, or the author, gets
    // nothing from the cache
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'c2' })).toBeNull();
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'ch:c1' })).toBeNull();
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'c1', authorId: bob.userId })).toBeNull();
    expect(await bob.service.getCachedPlaintext('m1', { scope: 'c1', authorId: alice.userId })).toBe('edited text');
    // and the decrypt path's cache hit does not vouch for a relabelled author
    const relabelled = await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: bob.userId, content: edited, editedAt: '2026-07-12T10:00:00.000Z',
    });
    expect(relabelled.text).not.toBe('edited text');
    // and a row served without a scope is refused, never decrypted "unscoped"
    const unscoped = await bob.service.decryptMessage({
      id: 'm1', conversationId: '', authorId: alice.userId, content: edited, editedAt: '2026-07-12T10:00:00.000Z',
    });
    expect(unscoped.failed).toBe(true);

    // sender side: own edit cached under the new version
    await alice.service.cachePlaintext('m1', 'c1', 'edited text', '2026-07-12T10:00:00.000Z');
    const own = await alice.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: 'irrelevant', editedAt: '2026-07-12T10:00:00.000Z',
    });
    expect(own.text).toBe('edited text');
  });

  it('serves repeat decryptions from the plaintext cache', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const { envelope } = await alice.service.encryptMessage('c1', bob.userId, 'once only');
    const first = await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope });
    const second = await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope });
    expect(first.text).toBe('once only');
    expect(second.text).toBe('once only');
  });

  it('caches own sent plaintext by server message id', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    await alice.service.encryptMessage('c1', bob.userId, 'my own words');
    await alice.service.cachePlaintext('msg-42', 'c1', 'my own words');

    const own = await alice.service.decryptMessage({
      id: 'msg-42', conversationId: 'c1', authorId: alice.userId, content: 'irrelevant',
    });
    expect(own.text).toBe('my own words');

    // a non-envelope with no cache entry is honestly unrecoverable
    const missing = await alice.service.decryptMessage({
      id: 'msg-unknown', conversationId: 'c1', authorId: alice.userId, content: 'irrelevant',
    });
    expect(missing.failed).toBe(true);
  });

  it('detects a device identity change and recovers only after explicit acceptance', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const { envelope: m1 } = await alice.service.encryptMessage('c1', bob.userId, 'hi');
    await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: m1 });

    // Bob loses his pickle key: same install (same device id), brand-new identity
    const bobReborn = makeDevice(server, bob.userId, {
      keyProvider: memoryKeyProvider(),
      vaultNamespace: bob.vaultNamespace,
    });
    await bobReborn.service.initialize();
    expect(bobReborn.service.deviceId).toBe(bob.service.deviceId);

    // Alice's pinned identity for that device no longer matches → hard failure
    await expect(alice.service.encryptMessage('c1', bob.userId, 'are you there?')).rejects.toThrow(E2EIdentityChangedError);

    // After explicitly accepting the new identity, messaging resumes
    await alice.service.acceptNewIdentity(bob.userId);
    const { envelope: m2 } = await alice.service.encryptMessage('c1', bob.userId, 'welcome back');
    expect((await bobReborn.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: m2 })).text).toBe('welcome back');
  });

  it('tracks device-list changes until the peer cross-signs the new device', async () => {
    // Since §14 an unsigned device cannot be acknowledged away (D8): only the
    // account key vouching for it (or a revocation) clears the warning.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    await alice.service.fetchDeviceList(bobId);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({ changed: false, newDeviceIds: [] });

    const bobTablet = makeDevice(server, bobId);
    await bobTablet.service.initialize();

    await alice.service.fetchDeviceList(bobId);
    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toEqual([bobTablet.service.deviceId]);
    expect(status.unsignedDeviceIds).toEqual([bobTablet.service.deviceId]);

    await alice.service.acknowledgeDeviceList(bobId);
    const acknowledged = await alice.service.deviceListStatus(bobId);
    expect(acknowledged.changed).toBe(true);
    expect(acknowledged.newDeviceIds).toEqual([bobTablet.service.deviceId]);

    await bobPhone.service.approveDevice(bobTablet.service.deviceId);
    await alice.service.fetchDeviceList(bobId, true);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({
      changed: false,
      newDeviceIds: [],
      unsignedDeviceIds: [],
    });
  });

  it('a cached device list dated ahead of the clock is a miss: a forced read is never answered from the cache, a fresh entry is still reused', async () => {
    // The rotation decision forces both reads (§12.4). A clock set back after
    // a list was cached gives the entry a negative age, which must not let the
    // cache answer: a device added meanwhile would receive no session key.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    const base = server.apiFor(aliceId);
    let reads = 0;
    const counting = {
      ...base,
      async get(url: string) {
        if (url === `/e2e/devices/${bobId}`) reads++;
        return base.get(url);
      },
    };
    const alice = new E2EService(aliceId, {
      api: counting as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 60_000,
    });
    liveServices.add(alice);
    await alice.initialize();
    await bobPhone.service.initialize();
    await flushQueue();
    expect(reads).toBe(0);

    const t0 = Date.now();
    const HOUR = 3_600_000;
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      await alice.fetchDeviceList(bobId, true);
      expect(reads).toBe(1);
      // a fresh entry answers an unforced read and a max-age it is within
      vi.setSystemTime(t0 + 30_000);
      await alice.fetchDeviceList(bobId);
      await alice.fetchDeviceList(bobId, 60_000);
      expect(reads).toBe(1);

      // set back an hour, and Bob adds a device meanwhile
      vi.setSystemTime(t0 - HOUR);
      const tablet = await registerRawDevice(server, bobId, `tablet-${uniq}`);
      const forced = await alice.fetchDeviceList(bobId, true);
      expect(reads).toBe(2);
      expect(forced.devices.map((d) => d.deviceId).sort()).toEqual([bobPhone.service.deviceId, tablet.deviceId].sort());

      // an unforced read and a max-age read are misses too after a step back
      vi.setSystemTime(t0 - 2 * HOUR);
      await alice.fetchDeviceList(bobId);
      expect(reads).toBe(3);
      vi.setSystemTime(t0 - 3 * HOUR);
      await alice.fetchDeviceList(bobId, 60_000);
      expect(reads).toBe(4);
      // what is cached by the clock read now is reused as before
      await alice.fetchDeviceList(bobId);
      expect(reads).toBe(4);

      // a step forward past the window: a miss, as before
      vi.setSystemTime(t0 + HOUR);
      await alice.fetchDeviceList(bobId);
      expect(reads).toBe(5);
      // and a forced read at an age of zero still reaches the server
      await alice.fetchDeviceList(bobId, true);
      expect(reads).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps warning after an injected device is withdrawn again (flap-back)', async () => {
    // The device already holds the session key it was fanned; erasing the
    // warning because the list reverted would hide that entirely.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);

    const injected = makeDevice(server, bobId);
    await injected.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);
    expect((await alice.service.deviceListStatus(bobId)).changed).toBe(true);

    // server withdraws it and replays the acknowledged version
    server.users.get(bobId)!.devices.delete(injected.service.deviceId);
    server.users.get(bobId)!.listVersion = 1;
    await alice.service.fetchDeviceList(bobId, true);

    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toContain(injected.service.deviceId);
  });

  it('acknowledges only the devices the UI actually showed (account without cross-signing)', async () => {
    // Pre-§14 accounts publish no master key, so nothing can be cross-signed
    // and acknowledgement is the only control there is (D11).
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    server.clearCrossSigning(bobId);
    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);

    const first = makeDevice(server, bobId);
    await first.service.initialize();
    server.clearCrossSigning(bobId);
    await alice.service.fetchDeviceList(bobId, true);
    const shown = (await alice.service.deviceListStatus(bobId)).deviceIds;

    // a second device slips in between render and click
    const second = makeDevice(server, bobId);
    await second.service.initialize();
    server.clearCrossSigning(bobId);
    await alice.service.fetchDeviceList(bobId, true);

    await alice.service.acknowledgeDeviceList(bobId, shown);
    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toEqual([second.service.deviceId]);
    // no master key ⇒ "unsigned" carries no information and is not reported
    expect(status.unsignedDeviceIds).toEqual([]);
  });

  it('refuses to send when every device of the peer fails signature verification', async () => {
    // A tampered device entry is dropped, not trusted. Encrypting to an empty
    // device set would hand the user ciphertext their peer can never read.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const impostor = makeParty(server, 'impostor');
    await impostor.service.initialize();
    const evil = server.deviceOf(impostor.userId, impostor.service.deviceId);
    const target = server.deviceOf(bob.userId, bob.service.deviceId);
    target.curve25519Key = evil.curve25519Key;
    target.ed25519Key = evil.ed25519Key; // signature no longer covers these keys

    await expect(alice.service.encryptMessage('c1', bob.userId, 'nope')).rejects.toThrow(/no usable E2E device/);
  });

  it('detects a device injected WITHOUT a listVersion bump (hostile server)', async () => {
    // The device SET is authoritative: a server that adds a device it controls
    // and replays the old listVersion must still trigger the warning, or it
    // would silently receive every future group-session key.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);
    const hiddenVersion = server.users.get(bobId)!.listVersion;

    const injected = makeDevice(server, bobId);
    await injected.service.initialize();
    server.users.get(bobId)!.listVersion = hiddenVersion; // hide the change

    await alice.service.fetchDeviceList(bobId, true);
    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toContain(injected.service.deviceId);
  });

  it('treats a rolled-back device list as changed', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    const bobTablet = makeDevice(server, bobId);
    await bobTablet.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);

    // Server drops a device and rewinds the version to what Alice acknowledged
    server.users.get(bobId)!.devices.delete(bobTablet.service.deviceId);
    server.users.get(bobId)!.listVersion = 1;

    await alice.service.fetchDeviceList(bobId, true);
    expect((await alice.service.deviceListStatus(bobId)).changed).toBe(true);
  });

  it('notifies device-list listeners from the send path (no UI polling)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    await alice.service.encryptMessage('c1', bob.userId, 'hello');
    const seen: string[] = [];
    const unsubscribe = alice.service.onDeviceListChanged((userId) => seen.push(userId));

    const bobTablet = makeDevice(server, bob.userId);
    await bobTablet.service.initialize();
    await alice.service.encryptMessage('c1', bob.userId, 'hello again');

    expect(seen).toContain(bob.userId);
    unsubscribe();
  });

  it('retries an undelivered share on the SAME session instead of re-keying every message', async () => {
    // Rotating on every transient failure would burn peer one-time keys and
    // flood their inbox; the retry also carries the index-0 key, so a device
    // that recovers can still read the messages it missed.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const sessionIdOf = (envelope: string) => JSON.parse(envelope).sid as string;

    server.setKeyshareUploadFailure(true);
    const { envelope: first } = await alice.service.encryptMessage('c1', bob.userId, 'one');
    const { envelope: second } = await alice.service.encryptMessage('c1', bob.userId, 'two');
    server.setKeyshareUploadFailure(false);
    expect(sessionIdOf(second)).toBe(sessionIdOf(first)); // no rotation storm

    // Bob has no key yet
    expect((await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: first })).failed).toBe(true);

    // Past the retry backoff the share goes out on the SAME session
    const realNow = Date.now;
    Date.now = () => realNow() + 60_000;
    try {
      const { envelope: third } = await alice.service.encryptMessage('c1', bob.userId, 'three');
      expect(sessionIdOf(third)).toBe(sessionIdOf(first));
      expect((await bob.service.decryptMessage({ id: 'm3', conversationId: 'c1', authorId: alice.userId, content: third })).text).toBe('three');
      // …and the earlier messages are recoverable because the retry shared the
      // index-0 key, not the key at the current index
      expect((await bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: second })).text).toBe('two');
    } finally {
      Date.now = realNow;
    }
  });

  it('a share attempt dated ahead of the clock (set back since) holds no backoff: the next send retries it', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const sharesToBob = () => server.shares.filter((s) => s.recipientUserId === bob.userId).length;
    const send = (text: string) => alice.service.encryptMessage('c1', bob.userId, text);

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      server.setKeyshareUploadFailure(true);
      const { envelope: first } = await send('one');
      // past the backoff the retry runs, and fails again: the last attempt is now t0 + 60 s
      vi.setSystemTime(t0 + 60_000);
      const { envelope: second } = await send('two');
      expect(sidOf(second)).toBe(sidOf(first));
      server.setKeyshareUploadFailure(false);

      // forward, within the backoff of that attempt: no retry, as before
      vi.setSystemTime(t0 + 70_000);
      expect(sidOf((await send('three')).envelope)).toBe(sidOf(first));
      expect(sharesToBob()).toBe(0);

      // set back to t0 + 1 s: the session is not ahead of the clock, the last attempt is
      vi.setSystemTime(t0 + 1_000);
      expect(sidOf((await send('four')).envelope)).toBe(sidOf(first)); // the same session, retried
      expect(sharesToBob()).toBe(1);
      expect((await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: first })).text).toBe('one');
    } finally {
      vi.useRealTimers();
    }
  });

  // The usual case: a share that failed when its session was created has its
  // attempt dated with the session, so both are ahead of the clock together.
  it.each([
    ['an hour', 3_600_000],
    ['3 s', 3_000],
  ])('a share that failed at its session\'s creation, both set back %s ahead of the clock: the next send delivers it, then rotates', async (_label, step) => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const send = (text: string) => alice.service.encryptMessage('c1', bob.userId, text);
    const read = async (id: string, content: string) =>
      (await bob.service.decryptMessage({ id, conversationId: 'c1', authorId: alice.userId, content })).text;

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      server.setKeyshareUploadFailure(true);
      const { envelope: one } = await send('one');
      server.setKeyshareUploadFailure(false);

      vi.setSystemTime(t0 + 1_000 - step);
      const { envelope: two } = await send('two');
      expect(sidOf(two)).not.toBe(sidOf(one)); // rotated: its age cannot be known
      expect(await read('m1', one)).toBe('one'); // delivered before the rotation
      expect(await read('m2', two)).toBe('two');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session rotated by age first delivers the shares it still owes', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      server.setKeyshareUploadFailure(true);
      const { envelope: one } = await alice.service.encryptMessage('c1', bob.userId, 'one');
      server.setKeyshareUploadFailure(false);

      // nothing sent for a week: the next send rotates by age
      vi.setSystemTime(t0 + E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS);
      const { envelope: two } = await alice.service.encryptMessage('c1', bob.userId, 'a week later');
      expect(sidOf(two)).not.toBe(sidOf(one));
      expect((await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: one })).text).toBe('one');
      expect((await bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: two })).text).toBe('a week later');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session rotated by message count delivers the shares it still owes first, within the retry backoff too', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    // the clock only, and held still: every send below is within the backoff of the failed attempt
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now());
      server.setKeyshareUploadFailure(true);
      const { envelope: first } = await alice.service.encryptMessage('c1', bob.userId, 'm0');
      server.setKeyshareUploadFailure(false);
      for (let i = 1; i < E2E_LIMITS.GROUP_SESSION_MAX_MESSAGES; i++) {
        expect(sidOf((await alice.service.encryptMessage('c1', bob.userId, `m${i}`)).envelope)).toBe(sidOf(first));
      }
      expect(server.shares.filter((s) => s.sessionId === sidOf(first))).toHaveLength(0); // held by the backoff

      const { envelope: rotated } = await alice.service.encryptMessage('c1', bob.userId, 'over the cap');
      expect(sidOf(rotated)).not.toBe(sidOf(first));
      expect((await bob.service.decryptMessage({ id: 'm0', conversationId: 'c1', authorId: alice.userId, content: first })).text).toBe('m0');
      expect((await bob.service.decryptMessage({ id: 'mx', conversationId: 'c1', authorId: alice.userId, content: rotated })).text).toBe('over the cap');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session rotated because a device left sends its old key to nobody', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    const bobTablet = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await bobTablet.service.initialize();
    await flushQueue();

    server.setKeyshareUploadFailure(true);
    const { envelope: one } = await alice.service.encryptMessage('c1', bobId, 'one');
    server.setKeyshareUploadFailure(false);
    await bobPhone.service.revokeDevice(bobTablet.service.deviceId, ACCOUNT_PASSWORD);

    const { envelope: two } = await alice.service.encryptMessage('c1', bobId, 'two');
    expect(sidOf(two)).not.toBe(sidOf(one));
    // the old session's undelivered shares are not retried: not to the revoked
    // tablet, and so not to the phone either (the loss any device-set rotation has)
    expect(server.shares.filter((s) => s.sessionId === sidOf(one))).toHaveLength(0);
    expect(server.shares.filter((s) => s.sessionId === sidOf(two)).map((s) => s.recipientDeviceId)).toEqual([bobPhone.service.deviceId]);
    expect((await bobPhone.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: two })).text).toBe('two');
    expect((await bobPhone.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: one })).failed).toBe(true);
  });

  it('the retry before a rotation keeps the retry cap: a session whose retries are spent rotates without one', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      server.setKeyshareUploadFailure(true);
      const { envelope: one } = await alice.service.encryptMessage('c1', bob.userId, 'one');
      server.setKeyshareUploadFailure(false);
      // the rounds are spent (MAX_SHARE_RETRIES, 10 in spec §12.4)
      const internals = alice.service as unknown as { outbound: Map<string, { record: { shareRetryCount?: number } }> };
      internals.outbound.get('c1')!.record.shareRetryCount = 10;

      vi.setSystemTime(t0 + E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS);
      const { envelope: two } = await alice.service.encryptMessage('c1', bob.userId, 'a week later');
      expect(sidOf(two)).not.toBe(sidOf(one));
      expect(server.shares.filter((s) => s.sessionId === sidOf(one))).toHaveLength(0);
      expect((await bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: two })).text).toBe('a week later');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a retry before a rotation whose upload fails again does not stop the rotation: the new session still reaches every device', async () => {
    uniq++;
    const server = createFakeServer();
    const bob = makeParty(server, 'bob');
    const aliceId = `alice-${uniq}`;
    const base = server.apiFor(aliceId);
    let refusedSession: string | null = null;
    const refusing = {
      ...base,
      async post(url: string, body?: Parameters<typeof base.post>[1]) {
        const shares = (body as { shares?: Array<{ sessionId?: string }> } | undefined)?.shares;
        if (url === '/e2e/keyshares' && refusedSession && shares?.some((s) => s.sessionId === refusedSession)) {
          throw new Error('503: key-share upload unavailable');
        }
        return base.post(url, body);
      },
    };
    const alice = new E2EService(aliceId, {
      api: refusing as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    liveServices.add(alice);
    await alice.initialize();
    await bob.service.initialize();
    await flushQueue();

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      server.setKeyshareUploadFailure(true);
      const { envelope: one } = await alice.encryptMessage('c1', bob.userId, 'one');
      server.setKeyshareUploadFailure(false);
      refusedSession = sidOf(one); // every upload of the old session's key fails

      vi.setSystemTime(t0 + E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS);
      const { envelope: two } = await alice.encryptMessage('c1', bob.userId, 'a week later');
      expect(sidOf(two)).not.toBe(sidOf(one));
      expect((await bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: aliceId, content: two })).text).toBe('a week later');
      // what the last retry could not deliver is dropped with the old session
      expect((await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: aliceId, content: one })).failed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unknown session\'s inbox re-poll dated ahead of the clock (set back since) holds no wait', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const base = server.apiFor(bobId);
    let claims = 0;
    const counting = {
      ...base,
      async get(url: string) {
        if (url.startsWith('/e2e/keyshares?')) claims++;
        return base.get(url);
      },
    };
    const bob = new E2EService(bobId, {
      api: counting as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    liveServices.add(bob);
    await alice.service.initialize();
    await bob.initialize();
    await flushQueue();
    // a message whose key share never reached the server
    server.setKeyshareUploadFailure(true);
    const { envelope } = await alice.service.encryptMessage('c1', bobId, 'not shared yet');
    server.setKeyshareUploadFailure(false);
    let row = 0;
    const tryToRead = async () =>
      (await bob.decryptMessage({ id: `u${++row}`, conversationId: 'c1', authorId: alice.userId, content: envelope })).failed;
    const before = claims;

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      expect(await tryToRead()).toBe(true);
      expect(claims).toBe(before + 1);
      // forward, within the wait: no claim, as before
      vi.setSystemTime(t0 + 5_000);
      expect(await tryToRead()).toBe(true);
      expect(claims).toBe(before + 1);

      // set back an hour: the last attempt lies ahead of the clock, so the inbox is read again
      vi.setSystemTime(t0 - 3_600_000);
      expect(await tryToRead()).toBe(true);
      expect(claims).toBe(before + 2);
      // that attempt is dated by the clock now, and its wait holds
      expect(await tryToRead()).toBe(true);
      expect(claims).toBe(before + 2);
      // forward past the wait: read again, as before
      vi.setSystemTime(t0 - 3_600_000 + 15_000);
      expect(await tryToRead()).toBe(true);
      expect(claims).toBe(before + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('establishes key-share sessions via the fallback key when OTKs are exhausted', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    server.deviceOf(bob.userId, bob.service.deviceId).oneTimeKeys = []; // drain

    const { envelope } = await alice.service.encryptMessage('c1', bob.userId, 'via fallback');
    expect((await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope })).text).toBe('via fallback');
  });

  it('returns a failure marker (not a throw) for garbage envelopes', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const garbage = await bob.service.decryptMessage({
      id: 'g1', conversationId: 'c1', authorId: alice.userId, content: 'not an envelope',
    });
    expect(garbage.failed).toBe(true);

    const truncated = await bob.service.decryptMessage({
      id: 'g2', conversationId: 'c1', authorId: alice.userId,
      content: JSON.stringify({ v: 1, e: 'olm1', t: 0, b: 'QWJjZA' }),
    });
    expect(truncated.failed).toBe(true);

    const unknownSession = await bob.service.decryptMessage({
      id: 'g3', conversationId: 'c1', authorId: alice.userId,
      content: JSON.stringify({ v: 1, e: 'megolm1', sid: 'AAAA', b: 'QWJjZA' }),
    });
    expect(unknownSession.failed).toBe(true);
  });

  it('searches locally decrypted history per conversation, newest first', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();

    const send = async (id: string, conversationId: string, text: string, createdAt: string) => {
      const { envelope } = await alice.service.encryptMessage(conversationId, bob.userId, text);
      const result = await bob.service.decryptMessage({
        id, conversationId, authorId: alice.userId, content: envelope, createdAt,
      });
      expect(result.failed).toBeUndefined();
    };
    await send('m1', 'c1', 'the quick brown fox', '2026-07-11T10:00:00.000Z');
    await send('m2', 'c1', 'lazy dog sleeps', '2026-07-11T11:00:00.000Z');
    await send('m3', 'c1', 'another FOX appears', '2026-07-11T12:00:00.000Z');
    // a different conversation must not leak into results
    await send('x1', 'c2', 'fox in another room', '2026-07-11T13:00:00.000Z');

    const hits = await bob.service.searchDecrypted('c1', 'fox');
    expect(hits.map((h) => h.messageId)).toEqual(['m3', 'm1']); // newest first, case-insensitive
    expect(hits[0].authorId).toBe(alice.userId);
    expect(hits[0].createdAt).toBe('2026-07-11T12:00:00.000Z');

    expect(await bob.service.searchDecrypted('c1', 'zebra')).toEqual([]);
  });

  it('computes matching per-device safety numbers and tracks verification', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    const bobTablet = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await bobTablet.service.initialize();

    const fromAlice = await alice.service.perDeviceSafetyNumbers(bobId);
    expect(fromAlice.map((d) => d.deviceId).sort()).toEqual(
      [bobPhone.service.deviceId, bobTablet.service.deviceId].sort()
    );
    for (const entry of fromAlice) {
      expect(entry.digits).toMatch(/^\d{60}$/);
      expect(entry.verified).toBe(false);
    }
    // the phone computes the same number for Alice's single device
    const fromPhone = await bobPhone.service.perDeviceSafetyNumbers(alice.userId);
    expect(fromPhone).toHaveLength(1);
    expect(fromPhone[0].digits).toBe(
      fromAlice.find((d) => d.deviceId === bobPhone.service.deviceId)!.digits
    );
    // …and the two of Bob's devices have different numbers
    expect(fromAlice[0].digits).not.toBe(fromAlice[1].digits);

    await alice.service.markDeviceVerified(bobId, bobPhone.service.deviceId);
    const after = await alice.service.perDeviceSafetyNumbers(bobId);
    expect(after.find((d) => d.deviceId === bobPhone.service.deviceId)!.verified).toBe(true);
    expect(after.find((d) => d.deviceId === bobTablet.service.deviceId)!.verified).toBe(false);
    expect((await alice.service.safetyNumber(bobId))!.verified).toBe(false); // not every device

    // Comparing the ACCOUNT number vouches for the account key, and through it
    // for every device that key signs — but not for the tablet, which Bob
    // never approved. Blessing that one would put "Verified" on precisely the
    // device cross-signing exists to expose.
    await alice.service.markIdentityVerified(bobId);
    const afterAccount = await alice.service.perDeviceSafetyNumbers(bobId);
    expect(afterAccount.find((d) => d.deviceId === bobTablet.service.deviceId)!.verified).toBe(false);
    expect((await alice.service.safetyNumber(bobId))!.verified).toBe(false);

    // Once Bob approves the tablet, it is covered by the same comparison —
    // no second number to read out.
    await bobPhone.service.approveDevice(bobTablet.service.deviceId);
    const afterApproval = await alice.service.perDeviceSafetyNumbers(bobId);
    expect(afterApproval.every((d) => d.verified)).toBe(true);
    expect((await alice.service.safetyNumber(bobId))!.verified).toBe(true);
  });

  it('replenishes one-time keys when the server stock is low', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    await alice.service.initialize();
    await flushQueue();

    // Drain the server below the low-water mark and replenish
    const device = server.deviceOf(alice.userId, alice.service.deviceId);
    device.oneTimeKeys = device.oneTimeKeys.slice(0, E2E_LIMITS.OTK_LOW_WATER - 5);
    await alice.service.replenishOneTimeKeys();
    expect(server.deviceOf(alice.userId, alice.service.deviceId).oneTimeKeys.length).toBeGreaterThanOrEqual(E2E_LIMITS.OTK_LOW_WATER);
  });
});

// ─── Cross-signing (spec §14) ────────────────────────────────────────────────

describe('E2EService (cross-signing)', () => {
  /** Is this device carrying a signature the account master key really made? */
  const crossSignatureValid = (server: Server, userId: string, deviceId: string): boolean => {
    const user = server.userOf(userId);
    const device = user.devices.get(deviceId)!;
    if (!user.masterKey || !device.masterSignature) return false;
    return verifyEd25519(
      user.masterKey,
      e2eDeviceCrossCanonical(userId, deviceId, device.curve25519Key, device.ed25519Key),
      device.masterSignature
    );
  };

  it('bootstraps an account master key on the first device and cross-signs it (D1, D5)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    await alice.service.initialize();
    await flushQueue();

    const user = server.userOf(alice.userId);
    expect(user.masterKey).toMatch(/^[A-Za-z0-9+/]{43}$/);
    // D1: the published key proves possession of its own private half
    expect(verifyEd25519(user.masterKey!, e2eMasterCanonical(alice.userId, user.masterKey!), user.masterSignature!))
      .toBe(true);
    // D2: …and it vouches for the device that published it
    expect(crossSignatureValid(server, alice.userId, alice.service.deviceId)).toBe(true);

    expect(alice.service.hasMasterSecret()).toBe(true);
    expect(alice.service.canApproveDevices()).toBe(true);

    const own = await alice.service.listOwnDevices();
    expect(own.masterKey).toBe(user.masterKey);
    expect(own.canApprove).toBe(true);
    expect(own.devices.every((d) => d.crossSigned)).toBe(true);

    // a restart re-opens the SEALED secret from the vault, without republishing
    const restarted = makeDevice(server, alice.userId, {
      keyProvider: alice.keyProvider,
      vaultNamespace: alice.vaultNamespace,
    });
    await restarted.service.initialize();
    expect(restarted.service.hasMasterSecret()).toBe(true);
    expect(server.userOf(alice.userId).masterKey).toBe(user.masterKey); // never replaced
  });

  it('leaves a second device unsigned until an existing one approves it, then hands over the key (D6)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();

    // registering while a master key exists must NOT throw and must NOT replace it
    expect(server.userOf(aliceId).masterKey).toBeTruthy();
    expect(laptop.service.hasMasterSecret()).toBe(false);
    expect(laptop.service.canApproveDevices()).toBe(false);
    expect(server.deviceOf(aliceId, laptop.service.deviceId).masterSignature).toBeNull();
    await expect(laptop.service.approveDevice(phone.service.deviceId)).rejects.toThrow(
      /does not hold the account key/
    );

    await phone.service.approveDevice(laptop.service.deviceId);
    expect(crossSignatureValid(server, aliceId, laptop.service.deviceId)).toBe(true);
    expect(server.transfers).toHaveLength(1);

    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(laptop.service.hasMasterSecret()).toBe(true);
    expect(laptop.service.canApproveDevices()).toBe(true);
    expect(server.transfers).toHaveLength(0); // claim-and-delete

    // the approved device can now approve a third one on its own
    const desktop = makeDevice(server, aliceId);
    await desktop.service.initialize();
    // its start claims the mailbox too: done before the approval, so that the claim below is the one that imports
    await flushQueue();
    await laptop.service.approveDevice(desktop.service.deviceId);
    expect(crossSignatureValid(server, aliceId, desktop.service.deviceId)).toBe(true);
    expect(await desktop.service.claimMasterTransfers()).toBe(true);
    // …with the SAME account key — approvals never fork the account identity
    expect((await desktop.service.listOwnDevices()).masterKey).toBe(server.userOf(aliceId).masterKey);
  });

  it('picks up an approved master secret on the next start (initialize claims transfers)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();

    await phone.service.approveDevice(laptop.service.deviceId);

    const restarted = makeDevice(server, aliceId, {
      keyProvider: laptop.keyProvider,
      vaultNamespace: laptop.vaultNamespace,
    });
    await restarted.service.initialize();
    await flushQueue();
    expect(restarted.service.hasMasterSecret()).toBe(true);
    expect(server.transfers).toHaveLength(0);

    // and it now lives sealed in the vault: a further restart needs no transfer
    const again = makeDevice(server, aliceId, {
      keyProvider: laptop.keyProvider,
      vaultNamespace: laptop.vaultNamespace,
    });
    await again.service.initialize();
    expect(again.service.hasMasterSecret()).toBe(true);
  });

  it('raises no new-device warning for a cross-signed device — peer or own (D8)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.encryptMessage('c1', bobId, 'hello');

    // Bob adds a device and approves it BEFORE Alice looks again: trust is
    // transitive from an account key she already pinned, so there is nothing
    // to warn about.
    const bobTablet = makeDevice(server, bobId);
    await bobTablet.service.initialize();
    await bobPhone.service.approveDevice(bobTablet.service.deviceId);

    await alice.service.fetchDeviceList(bobId, true);
    const peer = await alice.service.deviceListStatus(bobId);
    expect(peer.deviceIds).toContain(bobTablet.service.deviceId);
    expect(peer.newDeviceIds).toEqual([]);
    expect(peer.unsignedDeviceIds).toEqual([]);
    expect(peer.changed).toBe(false);

    // Same on our OWN account: an approved device of ours is not "unrecognised"
    const aliceLaptop = makeDevice(server, alice.userId);
    await aliceLaptop.service.initialize();
    await alice.service.approveDevice(aliceLaptop.service.deviceId);
    const own = await alice.service.deviceListStatus(alice.userId);
    expect(own.newDeviceIds).toEqual([]);
    expect(own.unsignedDeviceIds).toEqual([]);
    expect(own.changed).toBe(false);
  });

  it('keeps flagging an unsigned device no acknowledgement can clear, until it is revoked (D8)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);

    const injected = makeDevice(server, bobId);
    await injected.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);

    for (let attempt = 0; attempt < 2; attempt++) {
      await alice.service.acknowledgeDeviceList(bobId);
      const status = await alice.service.deviceListStatus(bobId);
      expect(status.changed).toBe(true);
      expect(status.newDeviceIds).toEqual([injected.service.deviceId]);
      expect(status.unsignedDeviceIds).toEqual([injected.service.deviceId]);
    }

    // …but the session key still goes out (warn-not-block, spec §12.5)
    const { envelope } = await alice.service.encryptMessage('c1', bobId, 'delivered anyway');
    expect((await injected.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope,
    })).text).toBe('delivered anyway');

    await bobPhone.service.revokeDevice(injected.service.deviceId, ACCOUNT_PASSWORD);
    await alice.service.fetchDeviceList(bobId, true);
    const cleared = await alice.service.deviceListStatus(bobId);
    // gone from the list ⇒ nothing left to label as unsigned…
    expect(cleared.unsignedDeviceIds).toEqual([]);
    // …but the sticky notice survives, because Alice cannot tell a revocation
    // from a hostile withdrawal and that device already holds a session key
    // (§12.5 flap-back).
    expect(cleared.newDeviceIds).toEqual([injected.service.deviceId]);
  });

  it('a device stays cross-signed across a same-key re-register, and loses the signature when its keys change (#136)', async () => {
    // A same-key PUT /e2e/devices: a retry whose first answer was lost, a
    // second instance over the same vault, another client, or the same body
    // sent again. The route keeps the cross-signature (it covers the user, the
    // device id and both public keys) and the list version.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    let registration: unknown = null;
    const base = server.apiFor(aliceId);
    const recording = {
      ...base,
      async put(url: string, payload: FakePutBody) {
        if (url === '/e2e/devices') registration = payload;
        return base.put(url, payload);
      },
    };
    const phone = new E2EService(aliceId, {
      api: recording as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    await phone.initialize();
    await flushQueue();
    const deviceId = phone.deviceId;
    expect(registration).not.toBeNull();
    expect(crossSignatureValid(server, aliceId, deviceId)).toBe(true);

    const bob = makeParty(server, 'bob');
    await bob.service.initialize();
    await flushQueue();
    const seenByBob = await bob.service.fetchDeviceList(aliceId, true);
    expect(seenByBob.devices.find((d) => d.deviceId === deviceId)?.crossSigned).toBe(true);
    const statusBefore = await bob.service.deviceListStatus(aliceId);
    const versionBefore = server.userOf(aliceId).listVersion;
    const signatureBefore = server.deviceOf(aliceId, deviceId).masterSignature;

    // the same registration again
    await base.put('/e2e/devices', registration as FakePutBody);

    expect(server.deviceOf(aliceId, deviceId).masterSignature).toBe(signatureBefore);
    expect(crossSignatureValid(server, aliceId, deviceId)).toBe(true);
    expect(server.userOf(aliceId).listVersion).toBe(versionBefore);
    // what the client checks (hasValidCrossSignature), on both sides
    const own = await phone.listOwnDevices();
    expect(own.devices.find((d) => d.deviceId === deviceId)?.crossSigned).toBe(true);
    const again = await bob.service.fetchDeviceList(aliceId, true);
    expect(again.devices.find((d) => d.deviceId === deviceId)?.crossSigned).toBe(true);
    // nothing for Bob to act on: the same status as before the re-register
    const status = await bob.service.deviceListStatus(aliceId);
    expect(status).toEqual(statusBefore);
    expect(status.unsignedDeviceIds).toEqual([]);

    // new identity keys under the same device id: the signature goes, the version moves
    await registerRawDevice(server, aliceId, deviceId);
    expect(server.deviceOf(aliceId, deviceId).masterSignature).toBeNull();
    expect(server.userOf(aliceId).listVersion).toBe(versionBefore + 1);
    const ownAfter = await phone.listOwnDevices();
    expect(ownAfter.devices.find((d) => d.deviceId === deviceId)?.crossSigned).toBe(false);
  });

  it('computes one account safety number per peer, stable across cross-signed devices (D3, D9)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    const fromAlice = await alice.service.accountSafetyNumber(bobId);
    const fromBob = await bobPhone.service.accountSafetyNumber(alice.userId);
    expect(fromAlice!.digits).toMatch(/^\d{60}$/);
    expect(fromAlice!.digits).toBe(fromBob!.digits);
    expect(fromAlice!.verified).toBe(false);
    // …and it is NOT one of the per-device numbers
    const perDevice = await alice.service.perDeviceSafetyNumbers(bobId);
    expect(perDevice.map((d) => d.digits)).not.toContain(fromAlice!.digits);
    expect(perDevice.every((d) => d.crossSigned)).toBe(true);

    await alice.service.markIdentityVerified(bobId);
    expect((await alice.service.accountSafetyNumber(bobId))!.verified).toBe(true);
    expect(await alice.service.isAccountVerified(bobId)).toBe(true);

    // THE payoff: a new device of Bob changes nothing — same number, and it
    // inherits the account-level verification instead of demanding a new one.
    const bobTablet = makeDevice(server, bobId);
    await bobTablet.service.initialize();
    await bobPhone.service.approveDevice(bobTablet.service.deviceId);

    const after = await alice.service.accountSafetyNumber(bobId);
    expect(after!.digits).toBe(fromAlice!.digits);
    expect(after!.verified).toBe(true);
    const devices = (await alice.service.fetchDeviceList(bobId, true)).devices;
    expect(devices).toHaveLength(2);
    expect(devices.every((d) => d.crossSigned && d.verified)).toBe(true);
  });

  it('treats a changed master key as an account identity change (D7)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    const before = await alice.service.accountSafetyNumber(bobId);
    await alice.service.markIdentityVerified(bobId);

    // the server swaps in a master key of its own, correctly self-signed
    const forged = new EngineMasterKey();
    const user = server.userOf(bobId);
    user.masterKey = forged.publicKey();
    user.masterSignature = forged.sign(e2eMasterCanonical(bobId, forged.publicKey()));
    for (const device of user.devices.values()) device.masterSignature = null;
    user.listVersion += 1;

    await expect(alice.service.fetchDeviceList(bobId, true)).rejects.toThrow(E2EIdentityChangedError);
    await expect(alice.service.encryptMessage('c1', bobId, 'nope')).rejects.toThrow(E2EIdentityChangedError);

    await alice.service.acceptNewIdentity(bobId);
    const after = await alice.service.accountSafetyNumber(bobId);
    expect(after!.digits).not.toBe(before!.digits);
    expect(after!.verified).toBe(false); // the old comparison is void
  });

  it('ignores a master key whose self-signature does not verify (D7 step 1)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    // A key nobody can sign with: the account must read as having none, and its
    // devices must NOT inherit any trust from it.
    const user = server.userOf(bobId);
    user.masterKey = new EngineMasterKey().publicKey();
    await expect(alice.service.fetchDeviceList(bobId, true)).resolves.toBeTruthy();
    const list = await alice.service.fetchDeviceList(bobId, true);
    expect(list.masterKey).toBeNull();
    expect(list.devices.every((d) => !d.crossSigned)).toBe(true);
    expect(await alice.service.accountSafetyNumber(bobId)).toBeNull();
  });

  it('rejects a master-secret transfer that does not derive to the published key (D6)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();

    const published = server.userOf(aliceId).masterKey!;
    const rogue = await registerRawDevice(server, aliceId, 'rogue-device-1');
    const impostor = new EngineMasterKey();

    // A rogue device pushes ITS OWN master key: the receiver must refuse it,
    // because the key it derives is not the one the account publishes.
    await rogue.sendMasterTransfer(laptop.service.deviceId, impostor);
    expect(await laptop.service.claimMasterTransfers()).toBe(false);
    expect(laptop.service.hasMasterSecret()).toBe(false);
    expect(impostor.publicKey()).not.toBe(published);

    // The "announces the real key but ships a different secret" forgery is no
    // longer expressible: the engine derives the announced key from the secret
    // it is given, and JS has no way to build the payload by hand (§14).
    expect(server.deviceOf(aliceId, laptop.service.deviceId).masterSignature).toBeNull();

    // the genuine handover still works afterwards
    await phone.service.approveDevice(laptop.service.deviceId);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(laptop.service.hasMasterSecret()).toBe(true);
  });

  it('keeps its own master secret when the server serves a different account key (D5)', async () => {
    // A server that swaps the published master key must not be able to make us
    // delete the secret we hold (that would destroy approval capability and
    // break sending) nor adopt its key (that would hand it the account).
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const realMaster = server.userOf(aliceId).masterKey;

    const replacement = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = replacement.publicKey();
    user.masterSignature = replacement.sign(e2eMasterCanonical(aliceId, replacement.publicKey()));
    for (const device of user.devices.values()) device.masterSignature = null;

    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
    });
    await restarted.service.initialize();
    await flushQueue();

    // the local secret survives, and the imposter key is neither adopted nor
    // overwritten by a silent republish — the conflict is surfaced instead
    expect(restarted.service.hasMasterSecret()).toBe(true);
    expect(restarted.service.hasMasterKeyConflict()).toBe(true);
    expect(server.userOf(aliceId).masterKey).toBe(replacement.publicKey());
    expect(realMaster).not.toBe(replacement.publicKey());
  });

  it('does not mint a replacement master key when the server claims there is none', async () => {
    // "The account has no master key" is the server's word. A client that
    // believed it would publish a fresh key, wiping every device signature and
    // forcing an identity-change prompt on every peer — a remote trust reset.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const original = server.userOf(aliceId).masterKey;

    // second install of the same account: no secret, but it pinned the key
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();
    expect(laptop.service.hasMasterSecret()).toBe(false);

    // server now pretends the account never had a master key
    const user = server.userOf(aliceId);
    user.masterKey = null;
    user.masterSignature = null;

    const relaunched = makeDevice(server, aliceId, {
      keyProvider: laptop.keyProvider,
      vaultNamespace: laptop.vaultNamespace,
    });
    await relaunched.service.initialize();
    await flushQueue();

    // nothing was minted or published: the pin still rules
    expect(relaunched.service.hasMasterSecret()).toBe(false);
    expect(server.userOf(aliceId).masterKey).toBeNull();
    expect(original).toBeTruthy();
  });

  it('does not mark a server-supplied OWN master key as verified (H1)', async () => {
    // A fresh install cannot prove the account key it is handed. Pinning it
    // "verified" would let the server sign its own injected devices with it and
    // have them auto-trusted with no warning.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const evil = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = evil.publicKey();
    user.masterSignature = evil.sign(e2eMasterCanonical(aliceId, evil.publicKey()));

    const fresh = makeDevice(server, aliceId);
    await fresh.service.initialize();
    await flushQueue();

    // it holds no secret, so it must not claim the key as proven
    expect(fresh.service.hasMasterSecret()).toBe(false);
    const account = await fresh.service.accountSafetyNumber(aliceId).catch(() => null);
    if (account) expect(account.verified).toBe(false);
  });

  it('does not let a first-seen master key silently bless the devices it arrives with (H2)', async () => {
    // Alice knows Bob from before cross-signing. The server publishes a master
    // key for Bob AND a device signed by it in the same breath. Trust must not
    // be transitive from a key the user has never acknowledged.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await flushQueue();

    // Rewind Bob's account to its pre-cross-signing state BEFORE Alice ever
    // sees it, so she pins his devices with no master key in play.
    const bobUser = server.userOf(bobId);
    bobUser.masterKey = null;
    bobUser.masterSignature = null;
    for (const d of bobUser.devices.values()) d.masterSignature = null;

    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);
    expect((await alice.service.deviceListStatus(bobId)).changed).toBe(false);

    // server mints a master key for Bob and a device cross-signed by it
    const evil = new EngineMasterKey();
    bobUser.masterKey = evil.publicKey();
    bobUser.masterSignature = evil.sign(e2eMasterCanonical(bobId, evil.publicKey()));
    const injected = makeDevice(server, bobId);
    await injected.service.initialize();
    const injectedRow = server.deviceOf(bobId, injected.service.deviceId);
    injectedRow.masterSignature = evil.sign(
      e2eDeviceCrossCanonical(bobId, injectedRow.deviceId, injectedRow.curve25519Key, injectedRow.ed25519Key)
    );

    await alice.service.fetchDeviceList(bobId, true);
    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toContain(injected.service.deviceId);
  });

  it('works unchanged against devices registered before cross-signing (D11)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    const bobTablet = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await bobTablet.service.initialize();
    // both of Bob's devices predate §14: no master key, masterSignature null
    server.clearCrossSigning(bobId);

    const list = await alice.service.fetchDeviceList(bobId, true);
    expect(list.masterKey).toBeNull();
    expect(list.devices).toHaveLength(2);
    expect(list.devices.every((d) => !d.crossSigned)).toBe(true);

    const { envelope } = await alice.service.encryptMessage('c1', bobId, 'still encrypted');
    expect((await bobPhone.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope,
    })).text).toBe('still encrypted');
    expect((await bobTablet.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: alice.userId, content: envelope,
    })).text).toBe('still encrypted');

    // no master key ⇒ no account number and no unsigned-device noise
    expect(await alice.service.accountSafetyNumber(bobId)).toBeNull();
    expect((await alice.service.deviceListStatus(bobId)).unsignedDeviceIds).toEqual([]);
    // per-device verification is still the fallback control there
    await alice.service.markIdentityVerified(bobId);
    expect((await alice.service.perDeviceSafetyNumbers(bobId)).every((d) => d.verified)).toBe(true);
  });

  it('cross-signs the keys it holds, not the ones the server reports (C1)', async () => {
    // We own this device's private halves, so taking the server's word for the
    // public ones is pure downside: a server that answers with an Olm identity
    // IT generated would collect a valid account signature over a key it
    // controls, and every peer who compared the account safety number would
    // then trust that device silently — the exact attack cross-signing exists
    // to stop, with the warning switched off.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();

    const realKeys = server.deviceOf(aliceId, phone.service.deviceId);
    const imposter = new EngineAccount();
    server.forgeDeviceKeys(aliceId, phone.service.deviceId, {
      curve25519Key: imposter.curve25519Key(),
      ed25519Key: imposter.ed25519Key(),
    });
    // drop the existing signature so bootstrap re-signs on the next launch
    server.deviceOf(aliceId, phone.service.deviceId).masterSignature = null;

    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
    });
    await restarted.service.initialize();
    await flushQueue();

    const masterKey = server.userOf(aliceId).masterKey!;
    const published = server.deviceOf(aliceId, phone.service.deviceId).masterSignature;
    expect(published).toBeTruthy();
    // signs OUR keys…
    expect(
      verifyEd25519(
        masterKey,
        e2eDeviceCrossCanonical(aliceId, phone.service.deviceId, realKeys.curve25519Key, realKeys.ed25519Key),
        published!
      )
    ).toBe(true);
    // …and never the server's substitutes
    expect(
      verifyEd25519(
        masterKey,
        e2eDeviceCrossCanonical(
          aliceId,
          phone.service.deviceId,
          imposter.curve25519Key(),
          imposter.ed25519Key()
        ),
        published!
      )
    ).toBe(false);
  });

  it('does not treat a master key seen on a quiet response as acknowledged (C2)', async () => {
    // The H2 gate is "only a key the user acknowledged may vouch for devices".
    // Advancing it whenever nothing is outstanding hands the attack back in two
    // steps: publish the forged key alone (looks settled), then add a device
    // signed by it (now "transitively trusted"). Splitting one response into
    // two must not buy the server anything.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();

    // Alice knows Bob from before cross-signing: no master key in sight.
    server.clearCrossSigning(bobId);
    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);

    // Response 1: a forged account key, alone, nothing else changed.
    const forged = new EngineMasterKey();
    const bob = server.userOf(bobId);
    bob.masterKey = forged.publicKey();
    bob.masterSignature = forged.sign(e2eMasterCanonical(bobId, forged.publicKey()));
    bob.listVersion += 1;
    await alice.service.fetchDeviceList(bobId, true);

    // Response 2: a device the forged key vouches for.
    const injected = makeDevice(server, bobId);
    await injected.service.initialize();
    const victimDevice = server.deviceOf(bobId, injected.service.deviceId);
    victimDevice.masterSignature = forged.sign(
      e2eDeviceCrossCanonical(bobId, victimDevice.deviceId, victimDevice.curve25519Key, victimDevice.ed25519Key)
    );
    await alice.service.fetchDeviceList(bobId, true);

    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toContain(injected.service.deviceId);
  });

  it('keeps sending when our own account key conflicts, and offers a way out (C3/P9)', async () => {
    // fetchDeviceList refreshes OUR OWN list on every send. Raising the
    // peer-facing "identity changed" error there would not inform anyone — it
    // would make encrypted DMs permanently unsendable, with no UI able to
    // clear it because the warning is filed under our own id.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    await phone.service.encryptMessage('c1', bob.userId, 'before the swap');

    const replacement = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = replacement.publicKey();
    user.masterSignature = replacement.sign(e2eMasterCanonical(aliceId, replacement.publicKey()));
    for (const device of user.devices.values()) device.masterSignature = null;

    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
    });
    await restarted.service.initialize();
    await flushQueue();
    expect(restarted.service.hasMasterKeyConflict()).toBe(true);

    // still usable — the conflict is a warning, not a lockout
    const { envelope } = await restarted.service.encryptMessage('c1', bob.userId, 'still sending');
    expect(envelope).toBeTruthy();

    // and the user has an exit: a deliberate new account identity
    await restarted.service.resetAccountIdentity(ACCOUNT_PASSWORD);
    expect(restarted.service.hasMasterKeyConflict()).toBe(false);
    expect(server.userOf(aliceId).masterKey).not.toBe(replacement.publicKey());
    const own = server.deviceOf(aliceId, restarted.service.deviceId);
    expect(
      verifyEd25519(
        server.userOf(aliceId).masterKey!,
        e2eDeviceCrossCanonical(aliceId, own.deviceId, own.curve25519Key, own.ed25519Key),
        own.masterSignature!
      )
    ).toBe(true);
  });

  it('does not bootstrap an account key against a node that predates cross-signing (P10)', async () => {
    // An old node omits the master-key fields entirely, which reads exactly
    // like "this account has no key". Acting on that during a rolling deploy
    // would mint a replacement for an account that already has one, wiping
    // every signature and prompting every peer.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const established = server.userOf(aliceId).masterKey;
    expect(established).toBeTruthy();

    server.setCrossSigningSupported(false);
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();

    // nothing minted, nothing replaced, nothing pinned from a blank answer
    expect(server.userOf(aliceId).masterKey).toBe(established);
    expect(laptop.service.hasMasterSecret()).toBe(false);
    expect(laptop.service.hasMasterKeyConflict()).toBe(false);

    // and a device the old node cannot describe is not reported as unsigned
    const status = await laptop.service.deviceListStatus(aliceId);
    expect(status.unsignedDeviceIds).toEqual([]);
  });

  it('leaves a master transfer in place until it has actually been used (P1)', async () => {
    // The approving device publishes the cross-signature right after queueing
    // the secret, so a claim that consumed the row and then failed would leave
    // a device everyone trusts, that holds no key, and that is no longer
    // offered for approval — unrecoverable. Reads must not consume.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();
    await phone.service.approveDevice(laptop.service.deviceId);
    expect(server.transfers).toHaveLength(1);

    // a claim that fails partway — a rate limit on a laptop that just woke up —
    // must leave the row where it is
    server.setDeviceListReadFailure(true);
    await expect(laptop.service.claimMasterTransfers()).rejects.toThrow();
    expect(server.transfers).toHaveLength(1);
    expect(laptop.service.hasMasterSecret()).toBe(false);

    // the retry then works off the same row
    server.setDeviceListReadFailure(false);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(laptop.service.hasMasterSecret()).toBe(true);
    expect(server.transfers).toHaveLength(0); // acked only after it was used
  });

  it('keeps a master transfer whose failure is not the payload’s fault (S1)', async () => {
    // The whole point of read-then-ack is that a device already published as
    // cross-signed can still receive the key. Dropping a row because the SENDER
    // could not be looked up would put the dead end straight back, with the
    // client doing the deleting instead of the server.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();

    // the laptop's very first look at its own account is served without the
    // phone, so it never pins the device that is about to approve it
    const laptop = makeDevice(server, aliceId);
    server.hideDevice(aliceId, phone.service.deviceId);
    await laptop.service.initialize();
    await flushQueue();

    await phone.service.approveDevice(laptop.service.deviceId);
    expect(server.transfers).toHaveLength(1);

    expect(await laptop.service.claimMasterTransfers()).toBe(false);
    expect(laptop.service.hasMasterSecret()).toBe(false);
    expect(server.transfers).toHaveLength(1); // NOT discarded

    // and once the list is honest again the same row still delivers
    server.hideDevice(aliceId, null);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(laptop.service.hasMasterSecret()).toBe(true);
    expect(server.transfers).toHaveLength(0);
  });

  it('discards a transfer that can never work, so it cannot retry forever (S1b)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();
    await phone.service.approveDevice(laptop.service.deviceId);

    // corrupt the envelope: no retry can ever make this parse
    server.transfers[0].body = 'not-an-envelope';
    const fresh = makeDevice(server, aliceId, {
      keyProvider: laptop.keyProvider,
      vaultNamespace: laptop.vaultNamespace,
    });
    await fresh.service.initialize();
    await flushQueue();
    expect(server.transfers).toHaveLength(0);
    expect(fresh.service.hasMasterSecret()).toBe(false);
  });

  it('stops carrying cross-signatures forward once the server has proved it can send them (S2)', async () => {
    // The rollout grace exists for nodes that predate cross-signing. Letting it
    // apply forever would hand the server a mute button: drop one boolean and
    // "these devices are not signed by the account key" becomes silence.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await flushQueue();

    // healthy read from a capable node: Bob's device is signed and quiet
    await alice.service.fetchDeviceList(bobId, true);
    await alice.service.acknowledgeDeviceList(bobId);
    expect((await alice.service.deviceListStatus(bobId)).unsignedDeviceIds).toEqual([]);

    // now the server withholds the signatures AND the capability flag
    server.setCrossSigningSupported(false);
    for (const device of server.userOf(bobId).devices.values()) device.masterSignature = null;
    await alice.service.fetchDeviceList(bobId, true);

    const status = await alice.service.deviceListStatus(bobId);
    expect(status.unsignedDeviceIds).toContain(bobPhone.service.deviceId);
  });

  it('clears the master-key conflict when the account key matches again (S3)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const real = server.userOf(aliceId).masterKey!;
    const realSignature = server.userOf(aliceId).masterSignature!;

    const imposter = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = imposter.publicKey();
    user.masterSignature = imposter.sign(e2eMasterCanonical(aliceId, imposter.publicKey()));
    await phone.service.fetchDeviceList(aliceId, true);
    expect(phone.service.hasMasterKeyConflict()).toBe(true);

    // the server goes back to serving the real key: a latched warning would
    // keep a destructive "reset your identity" affordance on screen forever
    user.masterKey = real;
    user.masterSignature = realSignature;
    await phone.service.fetchDeviceList(aliceId, true);
    expect(phone.service.hasMasterKeyConflict()).toBe(false);
  });

  it('does not destroy the key it holds when a reset cannot be published (S4)', async () => {
    // A reset can be replacing a WORKING key. Sealing the new one first means a
    // failed publish leaves the device holding a key the account never heard
    // of, having thrown away the one that worked.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const original = server.userOf(aliceId).masterKey;

    server.setMasterKeyPublishFailure(true);
    await expect(phone.service.resetAccountIdentity(ACCOUNT_PASSWORD)).rejects.toThrow();
    server.setMasterKeyPublishFailure(false);

    // nothing changed: the account key is intact and this device still holds it
    expect(server.userOf(aliceId).masterKey).toBe(original);
    expect(phone.service.hasMasterSecret()).toBe(true);

    // and the damage would be in the VAULT, so it only shows on the next
    // launch: sealing the new key first leaves this device holding a key the
    // account never heard of, having thrown away the one that worked
    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
    });
    await restarted.service.initialize();
    await flushQueue();
    expect(restarted.service.hasMasterSecret()).toBe(true);
    expect(restarted.service.hasMasterKeyConflict()).toBe(false);

    // it can still approve, which is what holding the account key is for
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();
    await restarted.service.approveDevice(laptop.service.deviceId);
    expect(server.deviceOf(aliceId, laptop.service.deviceId).masterSignature).toBeTruthy();
  });

  it('rescues the other devices after a §14.4 reset, instead of stranding them (T1)', async () => {
    // The documented recovery, end to end. The device that resets is one that
    // never held the key (the holder is gone), so the account really does get
    // a new identity — and the devices that pinned the OLD one have to be
    // rescuable. Checking an incoming secret against the stale pin rather than
    // against what the account now publishes would reject the very approval
    // meant to rescue them, then delete the row as unusable.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId); // holds the original key, then is lost
    const laptop = makeDevice(server, aliceId);
    const tablet = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await tablet.service.initialize();
    await flushQueue();
    const originalKey = server.userOf(aliceId).masterKey;

    // both survivors pinned the ORIGINAL account key
    await laptop.service.fetchDeviceList(aliceId, true);
    await tablet.service.fetchDeviceList(aliceId, true);
    expect(laptop.service.hasMasterSecret()).toBe(false);

    // the phone is gone for good, so the laptop starts a new identity
    await laptop.service.resetAccountIdentity(ACCOUNT_PASSWORD);
    const newKey = server.userOf(aliceId).masterKey;
    expect(newKey).not.toBe(originalKey);
    expect(laptop.service.hasMasterSecret()).toBe(true);

    // approving the tablet — which still pins the old key — must actually work
    await laptop.service.approveDevice(tablet.service.deviceId);
    expect(await tablet.service.claimMasterTransfers()).toBe(true);
    expect(tablet.service.hasMasterSecret()).toBe(true);
    expect(server.transfers).toHaveLength(0);

    // and the rescued device agrees with the account rather than reporting a
    // conflict against the key it is itself holding
    expect(tablet.service.hasMasterKeyConflict()).toBe(false);
    const own = await tablet.service.listOwnDevices();
    expect(own.masterKey).toBe(newKey);
    expect(own.canApprove).toBe(true);
  });

  it('re-publishes the key it holds instead of burning the account identity (T2)', async () => {
    // A server that overwrites the published key must not cost every contact a
    // re-verification: this device can prove the original key by holding it,
    // so the fix is to publish it again — same safety number, nobody prompted.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const realKey = server.userOf(aliceId).masterKey;

    const imposter = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = imposter.publicKey();
    user.masterSignature = imposter.sign(e2eMasterCanonical(aliceId, imposter.publicKey()));
    for (const device of user.devices.values()) device.masterSignature = null;
    await phone.service.fetchDeviceList(aliceId, true);
    expect(phone.service.hasMasterKeyConflict()).toBe(true);

    await phone.service.resetAccountIdentity(ACCOUNT_PASSWORD);

    expect(server.userOf(aliceId).masterKey).toBe(realKey); // unchanged identity
    expect(phone.service.hasMasterKeyConflict()).toBe(false);
    expect(server.deviceOf(aliceId, phone.service.deviceId).masterSignature).toBeTruthy();
  });

  it('forgets the cross-signature of a revoked device id (T3)', async () => {
    // Under the rollout grace the stored cross-signed set stands IN PLACE OF
    // checking a signature. A stale id left there means a device that
    // re-registers under the same id is reported signed without any signature
    // ever being verified.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();
    await phone.service.approveDevice(laptop.service.deviceId);
    const laptopId = laptop.service.deviceId;
    await phone.service.revokeDevice(laptopId, ACCOUNT_PASSWORD);

    // the same device id comes back, unsigned
    const reborn = makeDevice(server, aliceId, {
      vaultNamespace: laptop.vaultNamespace,
      keyProvider: laptop.keyProvider,
    });
    await reborn.service.initialize();
    await flushQueue();
    expect(reborn.service.deviceId).toBe(laptopId);

    // …and the phone now only ever hears from nodes that cannot report
    // signatures, so it falls back on what it remembered
    server.setCrossSigningSupported(false);
    const restarted = makeDevice(server, aliceId, {
      vaultNamespace: phone.vaultNamespace,
      keyProvider: phone.keyProvider,
    });
    await restarted.service.initialize();
    await flushQueue();
    await restarted.service.fetchDeviceList(aliceId, true);

    const status = await restarted.service.deviceListStatus(aliceId);
    expect(status.unsignedDeviceIds).toContain(laptopId);
  });

  it('names the recipient who has not set up a device yet (A1)', async () => {
    // Under always-on this is the ONLY reason a DM cannot be sent, and it is a
    // normal state — an account that exists but has never opened the app. It
    // has to arrive as something the UI can explain, not as a generic failure
    // the user reads as the product being broken.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const strangerId = `stranger-${uniq}`;
    await alice.service.initialize();
    await flushQueue();

    // the account exists on the server but has registered no device
    server.userOf(strangerId);

    await expect(alice.service.encryptMessage('c1', strangerId, 'hello?')).rejects.toMatchObject({
      name: 'E2EPeerNotReadyError',
      peerUserId: strangerId,
    });
  });

  it('links a new device by the code it displays (L1)', async () => {
    // Replaces "find your new device in a list and press Approve" — the user
    // reads a code off the device in front of them, which is also what makes
    // it safe.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    const code = laptop.service.linkingCode();
    // 80 bits: 40 was grindable offline, because whoever registers a device
    // chooses its id and keys and can hunt for one that matches the code.
    expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);

    const found = await phone.service.findLinkableDevice(code);
    expect(found?.deviceId).toBe(laptop.service.deviceId);

    await phone.service.approveDevice(found!.deviceId);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(laptop.service.hasMasterSecret()).toBe(true);
  });

  it('accepts the code however the user retypes it (L2)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    const code = laptop.service.linkingCode();
    for (const typed of [code, code.replace('-', ''), code.toLowerCase(), ` ${code} `]) {
      expect((await phone.service.findLinkableDevice(typed))?.deviceId).toBe(laptop.service.deviceId);
    }
  });

  it('refuses to approve if the keys behind the id changed after the lookup (L6)', async () => {
    // The typed code authenticates KEYS; everything after travels by device id.
    // Those are two separate questions to the server, and it may answer the
    // second one differently: same id, attacker keys, valid self-signature.
    // Without re-checking, the account master secret gets sealed to the
    // attacker's curve25519 and cross-signed under the account key.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    const found = await phone.service.findLinkableDevice(laptop.service.linkingCode());
    expect(found).not.toBeNull();

    // Between the user confirming and pressing approve, the server swaps the
    // keys it serves under that id.
    //
    // Note what this attacker has to do, because a weaker forge is already
    // caught: fetchDeviceList verifies each entry's self-signature over
    // e2eDeviceCanonical(userId, deviceId, curve, ed), so simply pasting in
    // foreign keys makes the entry fail verification and vanish from the list.
    // But that signature is self-referential — it is checked with the very key
    // that claims it — so an attacker signs the canonical string for SOMEONE
    // ELSE'S device id with their own key and the entry verifies fine. That is
    // the gap the linking code has to close, and nothing else does.
    const evil = new EngineAccount();
    const record = server.deviceOf(aliceId, laptop.service.deviceId);
    record.curve25519Key = evil.curve25519Key();
    record.ed25519Key = evil.ed25519Key();
    record.deviceSignature = evil.sign(
      e2eDeviceCanonical(
        aliceId,
        laptop.service.deviceId,
        evil.curve25519Key(),
        evil.ed25519Key()
      )
    );
    // The swap really is invisible to every other check: the entry still
    // verifies and is still offered for approval.
    const relisted = await phone.service.listOwnDevices();
    expect(
      relisted.devices.find((d) => d.deviceId === laptop.service.deviceId)?.curve25519Key
    ).toBe(evil.curve25519Key());

    await expect(
      phone.service.approveDevice(found!.deviceId, found!.linkingCode)
    ).rejects.toThrow(/no longer showing the code/);

    // Nothing was handed over: no master transfer queued, no signature published.
    expect(
      server.transfers.filter(
        (tr) => tr.userId === aliceId && tr.recipientDeviceId === laptop.service.deviceId
      )
    ).toHaveLength(0);
    expect(server.deviceOf(aliceId, laptop.service.deviceId).masterSignature ?? null).toBeNull();
  });

  it('still approves when the keys are the ones the code named (L7)', async () => {
    // The guard must not break the flow it protects.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    const found = await phone.service.findLinkableDevice(laptop.service.linkingCode());
    await phone.service.approveDevice(found!.deviceId, found!.linkingCode);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
  });

  it('refuses a code that matches two devices rather than picking one (L5)', async () => {
    // The server chooses the order of the device list, so "first match" would
    // let it put a device of its own ahead of the real one. A collision at 80
    // bits does not happen by accident, so seeing two is itself the signal.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    // a second unsigned device that produces the SAME code as the laptop
    const twin = makeDevice(server, aliceId);
    await twin.service.initialize();
    await flushQueue();
    const real = server.deviceOf(aliceId, laptop.service.deviceId);
    const impostor = server.deviceOf(aliceId, twin.service.deviceId);
    impostor.curve25519Key = real.curve25519Key;
    impostor.ed25519Key = real.ed25519Key;
    server.forgeDeviceKeys(aliceId, twin.service.deviceId, {
      curve25519Key: real.curve25519Key,
      ed25519Key: real.ed25519Key,
    });
    // same keys AND same id component would be the same device, so line the
    // impostor up on the code itself: reuse the laptop's id in the digest by
    // giving the fake device that id in the served list
    impostor.deviceId = laptop.service.deviceId;

    await expect(phone.service.findLinkableDevice(laptop.service.linkingCode())).rejects.toThrow(
      /matches more than one device/
    );
  });

  it('cannot be used to approve a device the server injected (L3)', async () => {
    // THE security property. The approving device recomputes the code from the
    // keys the SERVER served, so a device with keys of the server's choosing
    // produces a different code — a user typing what their real new device
    // shows can never land on the injected one.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    const realCode = laptop.service.linkingCode();
    const impostor = new EngineAccount();
    server.forgeDeviceKeys(aliceId, laptop.service.deviceId, {
      curve25519Key: impostor.curve25519Key(),
      ed25519Key: impostor.ed25519Key(),
    });

    // the code the user is reading no longer matches what the server serves
    expect(await phone.service.findLinkableDevice(realCode)).toBeNull();
  });

  it('will not link a device that is already trusted, or a wrong code (L4)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    expect(await phone.service.findLinkableDevice('AAAA-BBBB')).toBeNull();
    // this device is not something to link to itself
    expect(await phone.service.findLinkableDevice(phone.service.linkingCode())).toBeNull();

    // once approved there is nothing left to link
    const code = laptop.service.linkingCode();
    await phone.service.approveDevice(laptop.service.deviceId);
    expect(await phone.service.findLinkableDevice(code)).toBeNull();
  });

  it('carries history to a device joined by LINKING, not just by recovery (M6)', async () => {
    // Linking is the primary way a device joins an account; recovery is the
    // rare one. History arriving only on the rare path meant the common path
    // produced a device that could send but showed empty conversations.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    const { envelope } = await bob.service.encryptMessage('c1', aliceId, 'said before the laptop existed');
    await phone.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope,
    });
    await phone.service.createKeyBackup();
    expect(await phone.service.backupMessageKeys()).toBeGreaterThan(0);

    // a NEW device joins by being approved — no recovery key involved
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();
    const found = await phone.service.findLinkableDevice(laptop.service.linkingCode());
    await phone.service.approveDevice(found!.deviceId);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);

    expect(
      await laptop.service.decryptMessage({
        id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope,
      })
    ).toEqual({ text: 'said before the laptop existed' });
  });

  it('carries history to a device that was never sent it (M1)', async () => {
    // The point of the phase: after the wipe there is no plaintext history to
    // fall back on, so a device that joins later either restores the session
    // keys or shows the user a blank window.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    // Bob writes history that only Alice's phone can read
    const { envelope } = await bob.service.encryptMessage('c1', aliceId, 'said before the laptop existed');
    await phone.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope,
    });
    const recoveryKey = await phone.service.createKeyBackup();
    expect(await phone.service.backupMessageKeys()).toBeGreaterThan(0);

    // the phone is lost; a fresh install recovers the account
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();
    await laptop.service.restoreKeyBackup(recoveryKey);

    // …and can read what it was never sent
    expect(
      await laptop.service.decryptMessage({
        id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope,
      })
    ).toEqual({ text: 'said before the laptop existed' });
  });

  it('does not let a device holding less of a session overwrite one holding more (M2)', async () => {
    // A device that joined a Megolm session late exports from a later ratchet
    // index. Overwriting an earlier device's key would destroy the messages in
    // between — silently, and exactly the history this feature exists to keep.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    await phone.service.createKeyBackup();

    const api = server.apiFor(aliceId);
    const stored = () => server.messageKeys.find((k) => k.sessionId === 'sess-1')!;
    server.messageKeys.push({
      userId: aliceId,
      conversationId: 'c1',
      sessionId: 'sess-1',
      blob: 'covers-from-10',
      firstKnownIndex: 10,
    });

    // a device holding LESS of the session must not replace it
    await api.post('/e2e/message-keys', {
      keys: [{ conversationId: 'c1', sessionId: 'sess-1', blob: 'covers-from-50', firstKnownIndex: 50 }],
    });
    expect(stored().blob).toBe('covers-from-10');

    // an equal index changes nothing either — there is nothing to gain
    await api.post('/e2e/message-keys', {
      keys: [{ conversationId: 'c1', sessionId: 'sess-1', blob: 'also-from-10', firstKnownIndex: 10 }],
    });
    expect(stored().blob).toBe('covers-from-10');

    // …but a device holding MORE of it replaces it
    await api.post('/e2e/message-keys', {
      keys: [{ conversationId: 'c1', sessionId: 'sess-1', blob: 'covers-from-0', firstKnownIndex: 0 }],
    });
    expect(stored().blob).toBe('covers-from-0');
  });

  it('will not seal history without the account key (M3)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    // the laptop is unapproved: it holds no account key, so it can neither
    // seal history nor read what is stored
    expect(laptop.service.hasMasterSecret()).toBe(false);
    expect(await laptop.service.backupMessageKeys()).toBe(0);
    await expect(laptop.service.restoreMessageKeys()).rejects.toThrow(/does not hold the account key/);
  });

  it('drops history keys a new identity can never read again (M4)', async () => {
    // The subkey is derived from the master key, so a reset leaves every row
    // undecryptable. Keeping them would bill storage for rows nothing can read.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();
    server.messageKeys.push({
      userId: aliceId, conversationId: 'c1', sessionId: 's1', blob: 'x', firstKnownIndex: 0,
    });

    // the laptop holds no key, so resetting really mints a new identity
    await laptop.service.resetAccountIdentity(ACCOUNT_PASSWORD);
    expect(server.messageKeys.filter((k) => k.userId === aliceId)).toHaveLength(0);
  });

  it('pages through every stored key rather than reading the first page (M5)', async () => {
    // An account accumulates thousands of sessions; stopping at page one would
    // restore a slice of someone's history and look like it worked.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    const envelopes: string[] = [];
    for (let i = 0; i < 5; i++) {
      // a fresh session per message: revoking forces the sender to rotate
      const { envelope } = await bob.service.encryptMessage(`conv-${i}`, aliceId, `history ${i}`);
      await phone.service.decryptMessage({
        id: `m${i}`, conversationId: `conv-${i}`, authorId: bob.userId, content: envelope,
      });
      envelopes.push(envelope);
    }
    await phone.service.createKeyBackup();
    await phone.service.backupMessageKeys();
    expect(server.messageKeys.length).toBeGreaterThan(2); // more than one page

    const restored = makeDevice(server, aliceId);
    await restored.service.initialize();
    await flushQueue();
    // give it the account key without going through the backup blob
    await restored.service.restoreKeyBackup(await phone.service.createKeyBackup());

    for (let i = 0; i < envelopes.length; i++) {
      expect(
        await restored.service.decryptMessage({
          id: `m${i}`, conversationId: `conv-${i}`, authorId: bob.userId, content: envelopes[i],
        })
      ).toEqual({ text: `history ${i}` });
    }
  });

  it('recovers the account key from backup instead of starting a new identity (B1)', async () => {
    // The point of the whole feature: losing every device used to mean every
    // contact seeing a changed safety number and having to verify again.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const accountKey = server.userOf(aliceId).masterKey;

    const recoveryKey = await phone.service.createKeyBackup();
    expect(recoveryKey).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{1,4})+$/);
    expect(server.backups.get(aliceId)).toBeTruthy();
    // the server holds the blob and nothing it can read
    expect(server.backups.get(aliceId)!.blob).not.toContain(accountKey!);

    // every device is gone; the user reinstalls
    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    expect(reinstall.service.hasMasterSecret()).toBe(false);

    await reinstall.service.restoreKeyBackup(recoveryKey);

    // same account identity — nobody has to re-verify anything
    expect(server.userOf(aliceId).masterKey).toBe(accountKey);
    expect(reinstall.service.hasMasterSecret()).toBe(true);
    expect(reinstall.service.hasMasterKeyConflict()).toBe(false);
    // …and the recovered device is signed by the account key, so peers see no
    // unsigned-device warning either
    const own = await reinstall.service.listOwnDevices();
    expect(own.devices.find((d) => d.deviceId === reinstall.service.deviceId)?.crossSigned).toBe(true);
    expect(own.canApprove).toBe(true);
  });

  it('refuses a blob the server swapped for one of its own (B2)', async () => {
    // The server hands back the blob. If restore trusted whatever decrypted,
    // a server could mint a key, back it up under a recovery key it knows, and
    // wait for the user to "recover" into an identity it controls.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    await phone.service.createKeyBackup();

    const impostor = new EngineMasterKey();
    const impostorRecovery = generateRecoveryKey();
    server.backups.set(aliceId, {
      blob: impostor.sealForBackup(impostorRecovery),
      updatedAt: new Date().toISOString(),
    });

    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    await expect(reinstall.service.restoreKeyBackup(impostorRecovery)).rejects.toThrow(
      /different account key/
    );
    expect(reinstall.service.hasMasterSecret()).toBe(false);
  });

  it('rejects a mistyped recovery key without asking the server for anything (B3)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    await phone.service.createKeyBackup();

    await expect(phone.service.restoreKeyBackup('NOPE-NOPE-NOPE')).rejects.toThrow(
      /does not look like a recovery key/
    );
  });

  it('will not back up a key this device does not hold (B4)', async () => {
    // Otherwise a device that was never approved could publish a backup blob
    // for a key it cannot produce — at best useless, at worst confusing the
    // real recovery path.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    expect(laptop.service.hasMasterSecret()).toBe(false);
    await expect(laptop.service.createKeyBackup()).rejects.toThrow(/does not hold the account key/);
    expect(server.backups.has(aliceId)).toBe(false);
  });

  it('will not back up a key the account does not publish (B8)', async () => {
    // Holding a key is not the same as the account publishing it. A bootstrap
    // that minted one and then failed to publish would otherwise have the user
    // write down a recovery key for an identity that never existed — and only
    // find out at the moment they needed it.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();

    // the server publishes someone else's key
    const impostor = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = impostor.publicKey();
    user.masterSignature = impostor.sign(e2eMasterCanonical(aliceId, impostor.publicKey()));

    await expect(phone.service.createKeyBackup()).rejects.toThrow(/publishes a different key/);
    expect(server.backups.has(aliceId)).toBe(false);
  });

  it('drops a backup that a new identity has made useless (B5)', async () => {
    // After a reset the old blob decrypts to a key the account no longer
    // publishes, so keeping it would leave the user holding a recovery key
    // that looks like a way back and is not.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();
    const stale = await phone.service.createKeyBackup();
    expect(server.backups.has(aliceId)).toBe(true);

    // the laptop holds no key, so resetting really does mint a new identity
    await laptop.service.resetAccountIdentity(ACCOUNT_PASSWORD);
    expect(server.backups.has(aliceId)).toBe(false);

    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    await expect(reinstall.service.restoreKeyBackup(stale)).rejects.toThrow(/no key backup/);
  });

  it('keeps a backup that is still valid when the held key is merely re-published (B6)', async () => {
    // Re-publishing does not change the account key, so the backup still opens
    // it. Deleting it there would destroy a working recovery for no reason.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const recoveryKey = await phone.service.createKeyBackup();

    const impostor = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = impostor.publicKey();
    user.masterSignature = impostor.sign(e2eMasterCanonical(aliceId, impostor.publicKey()));
    await phone.service.fetchDeviceList(aliceId, true);
    await phone.service.resetAccountIdentity(ACCOUNT_PASSWORD); // re-publishes the held key

    expect(server.backups.has(aliceId)).toBe(true);
    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    await reinstall.service.restoreKeyBackup(recoveryKey);
    expect(reinstall.service.hasMasterSecret()).toBe(true);
  });

  it('replaces the blob when a new recovery key is minted (B7)', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();

    const first = await phone.service.createKeyBackup();
    const second = await phone.service.createKeyBackup();
    expect(first).not.toBe(second);
    expect((await phone.service.keyBackupInfo()).exists).toBe(true);

    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    // the superseded key no longer opens what is stored
    await expect(reinstall.service.restoreKeyBackup(first)).rejects.toThrow(/does not open this backup/);
    await reinstall.service.restoreKeyBackup(second);
    expect(reinstall.service.hasMasterSecret()).toBe(true);
  });

  it('hands over the secret before publishing the signature (P11)', async () => {
    // Order is load-bearing: a device that is cross-signed but never received
    // the key looks fully trusted to every peer while being unable to approve
    // anything, and the approve button is gone because approval is only
    // offered for unsigned devices.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const laptop = makeDevice(server, aliceId);
    await phone.service.initialize();
    await laptop.service.initialize();
    await flushQueue();

    server.setSignaturePublishFailure(true);
    await expect(phone.service.approveDevice(laptop.service.deviceId)).rejects.toThrow();

    // the signature did not land…
    expect(server.deviceOf(aliceId, laptop.service.deviceId).masterSignature).toBeNull();
    // …but the secret is already waiting, so retrying is all it takes
    expect(server.transfers).toHaveLength(1);

    server.setSignaturePublishFailure(false);
    await phone.service.approveDevice(laptop.service.deviceId);
    expect(server.deviceOf(aliceId, laptop.service.deviceId).masterSignature).toBeTruthy();
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
  });
});

// ─── What proves a change of the account key or its backups ────────────────
//
// routes/e2e.ts replaces the account's key, and replaces or deletes a stored
// backup, only with the account password in the body or from a session opened
// by a sign-in minutes ago (spec §14.6, §15.5, §16.2). Every test here runs as
// a session signed in longer ago than that, so a request that needs the
// password and lacks it is refused, as the route refuses it.

describe('E2EService — the account password in a change of the account key or its backups', () => {
  interface Call {
    verb: 'get' | 'put' | 'post' | 'delete';
    url: string;
    body: unknown;
  }

  /** The fake's client, recording every request with what it carried. */
  function recordingApi(base: ReturnType<Server['apiFor']>, failDelete?: (url: string) => Error | null) {
    const calls: Call[] = [];
    const verb = (name: Call['verb']) =>
      async (url: string, body?: unknown) => {
        calls.push({ verb: name, url, body });
        const failure = name === 'delete' ? failDelete?.(url) : null;
        if (failure) throw failure;
        const call = base[name] as (url: string, body?: unknown) => Promise<unknown>;
        return call(url, body);
      };
    return { api: { get: verb('get'), put: verb('put'), post: verb('post'), delete: verb('delete') }, calls };
  }

  const bodiesOf = (calls: Call[], verb: Call['verb'], url: string) =>
    calls.filter((c) => c.verb === verb && c.url === url).map((c) => c.body as Record<string, unknown>);

  function signedInLongAgo() {
    uniq++;
    const server = createFakeServer();
    server.setRecentSignIn(false);
    return { server, aliceId: `alice-${uniq}` };
  }

  it('starts, publishes a first key, approves and backs up a first time with no password', async () => {
    // The paths a device runs by itself never ask the person anything
    const { server, aliceId } = signedInLongAgo();
    const phoneRec = recordingApi(server.apiFor(aliceId));
    const phone = makeDevice(server, aliceId, { api: phoneRec.api });
    await phone.service.initialize();
    await flushQueue();
    expect(server.userOf(aliceId).masterKey).toBeTruthy();
    expect(phone.service.hasMasterSecret()).toBe(true);
    await phone.service.createKeyBackup();
    expect(server.backups.has(aliceId)).toBe(true);

    const laptopRec = recordingApi(server.apiFor(aliceId));
    const laptop = makeDevice(server, aliceId, { api: laptopRec.api });
    await laptop.service.initialize();
    await flushQueue();
    await phone.service.approveDevice(laptop.service.deviceId);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(laptop.service.hasMasterSecret()).toBe(true);

    // a second start of the phone publishes the key it holds, the same one
    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
      api: phoneRec.api,
    });
    await restarted.service.initialize();
    await flushQueue();
    expect(restarted.service.hasMasterKeyConflict()).toBe(false);

    const calls = [...phoneRec.calls, ...laptopRec.calls];
    const sent = [...bodiesOf(calls, 'put', '/e2e/master-key'), ...bodiesOf(calls, 'put', '/e2e/backup')];
    expect(sent.length).toBeGreaterThan(0);
    for (const body of sent) expect(body).not.toHaveProperty('password');
    expect(calls.filter((c) => c.verb === 'delete')).toEqual([]);
  });

  it('sends the password of a reset in the key publication and the backup delete, and nothing to the message-key route', async () => {
    const { server, aliceId } = signedInLongAgo();
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    await phone.service.createKeyBackup();
    server.messageKeys.push({ userId: aliceId, conversationId: 'c1', sessionId: 's1', blob: 'x', firstKnownIndex: 0 });
    const original = server.userOf(aliceId).masterKey;

    // the laptop holds no key: the reset mints a new one
    const rec = recordingApi(server.apiFor(aliceId));
    const laptop = makeDevice(server, aliceId, { api: rec.api });
    await laptop.service.initialize();
    await flushQueue();
    rec.calls.length = 0;
    await laptop.service.resetAccountIdentity(ACCOUNT_PASSWORD);

    const publications = bodiesOf(rec.calls, 'put', '/e2e/master-key');
    expect(publications).toHaveLength(1);
    expect(publications[0].password).toBe(ACCOUNT_PASSWORD);
    expect(rec.calls.filter((c) => c.verb === 'delete')).toEqual([
      { verb: 'delete', url: '/e2e/backup', body: { data: { password: ACCOUNT_PASSWORD } } },
    ]);
    // the server dropped, with the old key, what was sealed under it
    expect(server.userOf(aliceId).masterKey).not.toBe(original);
    expect(laptop.service.hasMasterSecret()).toBe(true);
    expect(server.backups.has(aliceId)).toBe(false);
    expect(server.messageKeys.filter((k) => k.userId === aliceId)).toHaveLength(0);
  });

  it('re-publishes a held key over another published one with the password, and deletes no backup', async () => {
    const { server, aliceId } = signedInLongAgo();
    const rec = recordingApi(server.apiFor(aliceId));
    const phone = makeDevice(server, aliceId, { api: rec.api });
    await phone.service.initialize();
    await flushQueue();
    const realKey = server.userOf(aliceId).masterKey;
    await phone.service.createKeyBackup();

    const impostor = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = impostor.publicKey();
    user.masterSignature = impostor.sign(e2eMasterCanonical(aliceId, impostor.publicKey()));
    await phone.service.fetchDeviceList(aliceId, true);
    rec.calls.length = 0;
    await phone.service.resetAccountIdentity(ACCOUNT_PASSWORD);

    expect(bodiesOf(rec.calls, 'put', '/e2e/master-key').map((b) => b.password)).toEqual([ACCOUNT_PASSWORD]);
    expect(rec.calls.filter((c) => c.verb === 'delete')).toEqual([]);
    expect(server.userOf(aliceId).masterKey).toBe(realKey);
    expect(server.backups.has(aliceId)).toBe(true);
  });

  it('carries the password in a new backup over a stored one, and none in a first one', async () => {
    const { server, aliceId } = signedInLongAgo();
    const rec = recordingApi(server.apiFor(aliceId));
    const phone = makeDevice(server, aliceId, { api: rec.api });
    await phone.service.initialize();
    await flushQueue();

    await phone.service.createKeyBackup();
    const second = await phone.service.createKeyBackup(ACCOUNT_PASSWORD);

    const writes = bodiesOf(rec.calls, 'put', '/e2e/backup');
    expect(writes).toHaveLength(2);
    expect(writes[0]).not.toHaveProperty('password');
    expect(writes[1].password).toBe(ACCOUNT_PASSWORD);
    expect(server.backups.get(aliceId)!.blob).toBe(writes[1].blob);
    // nothing of the password is kept where the write is recorded
    expect(await phone.service.resolveKeyBackupWrite()).toBeNull();

    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    await reinstall.service.restoreKeyBackup(second);
    expect(reinstall.service.hasMasterSecret()).toBe(true);
  });

  it('leaves the stored backup and nothing pending when a replace without the password is refused', async () => {
    const { server, aliceId } = signedInLongAgo();
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    const first = await phone.service.createKeyBackup();
    const stored = server.backups.get(aliceId)!.blob;

    await expect(phone.service.createKeyBackup()).rejects.toThrow(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);

    expect(server.backups.get(aliceId)!.blob).toBe(stored);
    // a refusal is not a write nobody confirmed: the vault is as it was
    expect(await phone.service.resolveKeyBackupWrite()).toBeNull();
    // and the key shown before still opens what is stored
    const reinstall = makeDevice(server, aliceId);
    await reinstall.service.initialize();
    await flushQueue();
    await reinstall.service.restoreKeyBackup(first);
    expect(reinstall.service.hasMasterSecret()).toBe(true);
  });

  it('turns recovery off with the password in the delete, and keeps the backup when refused', async () => {
    const { server, aliceId } = signedInLongAgo();
    const rec = recordingApi(server.apiFor(aliceId));
    const phone = makeDevice(server, aliceId, { api: rec.api });
    await phone.service.initialize();
    await flushQueue();
    await phone.service.createKeyBackup();

    // an empty password is the route's 400, as for any request that carries one
    await expect(phone.service.deleteKeyBackup('')).rejects.toThrow('400: Password is required');
    expect(server.backups.has(aliceId)).toBe(true);

    await phone.service.deleteKeyBackup(ACCOUNT_PASSWORD);
    expect(rec.calls.filter((c) => c.verb === 'delete').map((c) => c.body)).toEqual([
      { data: { password: '' } },
      { data: { password: ACCOUNT_PASSWORD } },
    ]);
    expect(server.backups.has(aliceId)).toBe(false);
  });

  /**
   * A first start of a device whose key publication is held until
   * `meanwhile` has run (another first device starting, a key stored behind
   * its back), then sent; every refusal it gets is recorded. `putAnswer`
   * answers the publication instead of the server; with `failReadAfterRefusal`
   * the device-list read that follows a refusal gets no answer, once.
   */
  async function startHeldAcross(
    server: Server,
    userId: string,
    meanwhile: (device: ReturnType<typeof makeDevice>) => Promise<void>,
    opts: { putAnswer?: () => Promise<unknown>; failReadAfterRefusal?: boolean } = {},
  ) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const held = new Promise<void>((resolve) => (reached = resolve));
    const refusals: unknown[] = [];
    let readFails = false;
    const base = server.apiFor(userId);
    const put = base.put as (url: string, body?: unknown) => Promise<unknown>;
    const get = base.get as (url: string, config?: unknown) => Promise<unknown>;
    const api = {
      get: async (url: string, config?: unknown) => {
        if (readFails && url.startsWith('/e2e/devices/me')) {
          readFails = false;
          throw new Error('Network Error');
        }
        return get(url, config);
      },
      post: base.post.bind(base),
      delete: base.delete.bind(base),
      put: async (url: string, body?: unknown) => {
        if (url !== '/e2e/master-key') return put(url, body);
        reached();
        await released;
        try {
          return await (opts.putAnswer ? opts.putAnswer() : put(url, body));
        } catch (err) {
          refusals.push(err);
          readFails = opts.failReadAfterRefusal === true;
          throw err;
        }
      },
    };
    const device = makeDevice(server, userId, { api });
    const start = device.service.initialize();
    await held;
    await meanwhile(device);
    release();
    await start;
    await flushQueue();
    return { device, refusals };
  }

  it('a first device whose key another first device published a moment earlier lets its own key go and waits for an approval, which hands it the account key', async () => {
    // Neither device holds the account key and the account has none: each
    // makes one. The publication that arrives second is a key other than the
    // stored one, refused outside the window of a fresh sign-in, so the
    // account key stays the first and no device that pinned it sees a change.
    // The refused key was never published: the device lets it go, pins the
    // account key as any new device does and waits for an approval.
    const { server, aliceId } = signedInLongAgo();
    let laptop!: ReturnType<typeof makeDevice>;
    const { device: phone, refusals } = await startHeldAcross(server, aliceId, async () => {
      laptop = makeDevice(server, aliceId);
      await laptop.service.initialize();
      await flushQueue();
    });
    const accountKey = server.userOf(aliceId).masterKey;
    expect(accountKey).toBeTruthy();
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ response: { status: 403, data: { error: KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE } } });

    expect(server.userOf(aliceId).masterKey).toBe(accountKey);
    expect(phone.service.hasMasterSecret()).toBe(false);
    expect(phone.service.hasMasterKeyConflict()).toBe(false);
    expect(laptop.service.hasMasterKeyConflict()).toBe(false);
    const own = await phone.service.listOwnDevices();
    expect(own.masterKey).toBe(accountKey);
    expect(own.canApprove).toBe(false);

    // nothing of the key it made is left in its vault: a second start holds
    // no key, reports no conflict, and is an ordinary device waiting
    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
    });
    await restarted.service.initialize();
    await flushQueue();
    expect(restarted.service.hasMasterSecret()).toBe(false);
    expect(restarted.service.hasMasterKeyConflict()).toBe(false);
    expect(server.userOf(aliceId).masterKey).toBe(accountKey);

    // an approval from the device that published hands it the account key
    await laptop.service.approveDevice(restarted.service.deviceId);
    expect(await restarted.service.claimMasterTransfers()).toBe(true);
    expect(restarted.service.hasMasterSecret()).toBe(true);
    expect(restarted.service.hasMasterKeyConflict()).toBe(false);
    expect(server.userOf(aliceId).masterKey).toBe(accountKey);
    expect(server.userOf(aliceId).devices.get(restarted.service.deviceId)?.masterSignature).toBeTruthy();
  });

  it('deletes the sealed key only while it is the one this start made (the one exception to rule 1 stays that narrow)', async () => {
    // Nothing installs another key during a start today: the guard is forced
    // here by replacing the service's key while the publication is held
    const { server, aliceId } = signedInLongAgo();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { device: phone, refusals } = await startHeldAcross(server, aliceId, async (held) => {
        const laptop = makeDevice(server, aliceId);
        await laptop.service.initialize();
        await flushQueue();
        (held.service as unknown as { masterKey: unknown }).masterKey = null;
      });
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toMatchObject({ response: { status: 403, data: { error: KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE } } });

      // The sealed copy stays: a second start of the same device still holds a key
      const restarted = makeDevice(server, aliceId, {
        keyProvider: phone.keyProvider,
        vaultNamespace: phone.vaultNamespace,
      });
      await restarted.service.initialize();
      await flushQueue();
      expect(restarted.service.hasMasterSecret()).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the key it made, as before, when the key stored meanwhile does not verify', async () => {
    const { server, aliceId } = signedInLongAgo();
    const stored = new EngineMasterKey();
    const otherSigner = new EngineMasterKey();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { device: phone, refusals } = await startHeldAcross(server, aliceId, async () => {
        const user = server.userOf(aliceId);
        user.masterKey = stored.publicKey();
        user.masterSignature = otherSigner.sign(e2eMasterCanonical(aliceId, stored.publicKey()));
      });
      expect(refusals).toHaveLength(1);
      expect(server.userOf(aliceId).masterKey).toBe(stored.publicKey());
      expect(phone.service.hasMasterSecret()).toBe(true);
      expect(phone.service.hasMasterKeyConflict()).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets its key go when the published key cannot be read again, and its next start pins the account key', async () => {
    const { server, aliceId } = signedInLongAgo();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let laptop!: ReturnType<typeof makeDevice>;
      const { device: phone, refusals } = await startHeldAcross(server, aliceId, async () => {
        laptop = makeDevice(server, aliceId);
        await laptop.service.initialize();
        await flushQueue();
      }, { failReadAfterRefusal: true });
      expect(refusals).toHaveLength(1);
      expect(phone.service.hasMasterSecret()).toBe(false);
      expect(warn.mock.calls.some(([line]) => String(line).includes('could not be read again'))).toBe(true);

      const restarted = makeDevice(server, aliceId, {
        keyProvider: phone.keyProvider,
        vaultNamespace: phone.vaultNamespace,
      });
      await restarted.service.initialize();
      await flushQueue();
      expect(restarted.service.hasMasterSecret()).toBe(false);
      expect(restarted.service.hasMasterKeyConflict()).toBe(false);
      await laptop.service.approveDevice(restarted.service.deviceId);
      expect(await restarted.service.claimMasterTransfers()).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the key it made on any other refusal of its publication: only the refusal for want of proof lets it go', async () => {
    const { server, aliceId } = signedInLongAgo();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // a 403 with another sentence, while a key the device can verify is
      // published: the sentence, not the status, is what lets the key go
      const other = Object.assign(new Error('403: Forbidden'), {
        response: { status: 403, data: { success: false, error: 'Forbidden' } },
      });
      const { device: phone, refusals } = await startHeldAcross(server, aliceId, async () => {
        const laptop = makeDevice(server, aliceId);
        await laptop.service.initialize();
        await flushQueue();
      }, {
        putAnswer: () => Promise.reject(other),
      });
      const accountKey = server.userOf(aliceId).masterKey;
      expect(accountKey).toBeTruthy();
      expect(refusals).toEqual([other]);
      expect(phone.service.hasMasterSecret()).toBe(true);
      expect(server.userOf(aliceId).masterKey).toBe(accountKey);
    } finally {
      warn.mockRestore();
    }
  });

  it('publishes again at each start, the same key, while the stored key does not verify, and goes through after a fresh sign-in', async () => {
    // A stored key whose signature does not verify is read as no key, so the
    // device makes one; publishing it still replaces the stored key, which
    // outside the window of a fresh sign-in is refused: the device stays
    // unsigned, with no conflict to show, until a start inside the window
    const { server, aliceId } = signedInLongAgo();
    const stored = new EngineMasterKey();
    const otherSigner = new EngineMasterKey();
    const user = server.userOf(aliceId);
    user.masterKey = stored.publicKey();
    user.masterSignature = otherSigner.sign(e2eMasterCanonical(aliceId, stored.publicKey()));

    const rec = recordingApi(server.apiFor(aliceId));
    const phone = makeDevice(server, aliceId, { api: rec.api });
    await phone.service.initialize();
    await flushQueue();
    expect(phone.service.hasMasterSecret()).toBe(true);
    expect(phone.service.hasMasterKeyConflict()).toBe(false);
    expect(user.masterKey).toBe(stored.publicKey());
    expect(user.devices.get(phone.service.deviceId)?.masterSignature ?? null).toBeNull();

    const restarted = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
      api: rec.api,
    });
    await restarted.service.initialize();
    await flushQueue();
    const sent = bodiesOf(rec.calls, 'put', '/e2e/master-key');
    expect(sent).toHaveLength(2);
    expect(sent[1].masterKey).toBe(sent[0].masterKey);
    for (const body of sent) expect(body).not.toHaveProperty('password');
    expect(user.masterKey).toBe(stored.publicKey());
    expect(restarted.service.hasMasterKeyConflict()).toBe(false);

    server.setRecentSignIn(true);
    const signedIn = makeDevice(server, aliceId, {
      keyProvider: phone.keyProvider,
      vaultNamespace: phone.vaultNamespace,
      api: rec.api,
    });
    await signedIn.service.initialize();
    await flushQueue();
    expect(user.masterKey).toBe(sent[0].masterKey);
    expect(user.devices.get(signedIn.service.deviceId)?.masterSignature).toBeTruthy();
  });

  it('logs no password when the backup delete of a reset fails, and the reset stands', async () => {
    const { server, aliceId } = signedInLongAgo();
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();
    await phone.service.createKeyBackup();

    // a refusal as axios hands it over: the error holds the request, body included
    const rec = recordingApi(server.apiFor(aliceId), (url) =>
      url === '/e2e/backup'
        ? Object.assign(new Error('Request failed with status code 503'), {
            config: { data: JSON.stringify({ password: ACCOUNT_PASSWORD }) },
            response: { status: 503 },
          })
        : null
    );
    const laptop = makeDevice(server, aliceId, { api: rec.api });
    await laptop.service.initialize();
    await flushQueue();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      await laptop.service.resetAccountIdentity(ACCOUNT_PASSWORD);
      expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(ACCOUNT_PASSWORD);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(laptop.service.hasMasterSecret()).toBe(true);
    expect(server.backups.has(aliceId)).toBe(true);
  });
});

// ─── Secure-channel group sessions (scope `ch:{channelId}`) ──────────────────
//
// The channel variant of the Megolm machinery: one outbound session per
// channel scope, fanned out to EVERY member's devices, with rotation driven by
// the authoritative member list the batch endpoint returns. These tests pin
// the two product guarantees at the crypto level: a removed member stops
// reading at the rotation, and a late joiner cannot read backwards.

describe('E2EService — secure-channel group sessions', () => {
  const scope = (id: string) => `ch:${id}`;

  async function threeMemberChannel() {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'chan-alice');
    const bob = makeParty(server, 'chan-bob');
    const charlie = makeParty(server, 'chan-charlie');
    await alice.service.initialize();
    await bob.service.initialize();
    await charlie.service.initialize();
    await flushQueue();
    const channelId = `chan-${uniq}`;
    server.setChannelMembers(channelId, [alice.userId, bob.userId, charlie.userId]);
    return { server, alice, bob, charlie, channelId };
  }

  it('one envelope decrypts for every member, bound to the channel scope', async () => {
    const { alice, bob, charlie, channelId } = await threeMemberChannel();

    const { envelope, notReadyUserIds } = await alice.service.encryptChannelMessage(
      channelId,
      'covert hello'
    );
    expect(notReadyUserIds).toEqual([]);

    for (const member of [bob, charlie]) {
      const result = await member.service.decryptMessage({
        id: 'cm1',
        conversationId: scope(channelId),
        authorId: alice.userId,
        content: envelope,
      });
      expect(result).toEqual({ text: 'covert hello' });
    }
    // The sender's own copy decrypts too (decrypt-to-self import)
    const own = await alice.service.decryptMessage({
      id: 'cm1',
      conversationId: scope(channelId),
      authorId: alice.userId,
      content: envelope,
    });
    expect(own.text).toBe('covert hello');
  });

  it('rotates a channel session past its maximum age, and one dated ahead of the clock (set back since) at the next send', async () => {
    const { alice, bob, channelId } = await threeMemberChannel();
    const MAX_AGE = E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS;
    const send = async (text: string) => sidOf((await alice.service.encryptChannelMessage(channelId, text)).envelope);

    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      const first = await send('first');
      // forward: kept within the maximum age, rotated at it
      vi.setSystemTime(t0 + MAX_AGE - 1);
      expect(await send('within the age')).toBe(first);
      vi.setSystemTime(t0 + MAX_AGE);
      const aged = await send('at the age');
      expect(aged).not.toBe(first);

      // set back a day: the session is dated ahead of the clock and rotates now…
      vi.setSystemTime(t0 + MAX_AGE - 86_400_000);
      const { envelope } = await alice.service.encryptChannelMessage(channelId, 'after the step back');
      expect(sidOf(envelope)).not.toBe(aged);
      // …once: the new session is dated by the clock now, and every member has it
      expect(await send('the next one')).toBe(sidOf(envelope));
      expect((await bob.service.decryptMessage({
        id: 'age-1', conversationId: scope(channelId), authorId: alice.userId, content: envelope,
      })).text).toBe('after the step back');

      // a session whose time is not a number rotates too
      const internals = alice.service as unknown as { outbound: Map<string, { record: { createdAt: number } }> };
      internals.outbound.get(scope(channelId))!.record.createdAt = Number.NaN;
      const unreadable = await send('after an unreadable time');
      expect(unreadable).not.toBe(sidOf(envelope));
      expect(await send('and after that')).toBe(unreadable);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['an hour', 3_600_000],
    ['3 s', 3_000],
  ])('a channel share that failed at its session\'s creation, both set back %s ahead of the clock: the next send delivers it, then rotates', async (_label, step) => {
    const { server, alice, bob, charlie, channelId } = await threeMemberChannel();
    const t0 = Date.now();
    // the clock only: IndexedDB and flushQueue keep their own timers
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      server.setKeyshareUploadFailure(true);
      const { envelope: one } = await alice.service.encryptChannelMessage(channelId, 'one');
      server.setKeyshareUploadFailure(false);

      vi.setSystemTime(t0 + 1_000 - step);
      const { envelope: two } = await alice.service.encryptChannelMessage(channelId, 'two');
      expect(sidOf(two)).not.toBe(sidOf(one));
      for (const member of [bob, charlie]) {
        expect((await member.service.decryptMessage({
          id: 'cs-one', conversationId: scope(channelId), authorId: alice.userId, content: one,
        })).text).toBe('one');
        expect((await member.service.decryptMessage({
          id: 'cs-two', conversationId: scope(channelId), authorId: alice.userId, content: two,
        })).text).toBe('two');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a channel session rotated because a member left sends its old key to nobody', async () => {
    const { server, alice, bob, charlie, channelId } = await threeMemberChannel();
    server.setKeyshareUploadFailure(true);
    const { envelope: one } = await alice.service.encryptChannelMessage(channelId, 'one');
    server.setKeyshareUploadFailure(false);
    server.setChannelMembers(channelId, [alice.userId, bob.userId]); // charlie is removed

    const { envelope: two } = await alice.service.encryptChannelMessage(channelId, 'two');
    expect(sidOf(two)).not.toBe(sidOf(one));
    // nothing of the old session is retried, to the remaining member either
    expect(server.shares.filter((s) => s.sessionId === sidOf(one))).toHaveLength(0);
    expect(server.shares.filter((s) => s.sessionId === sidOf(two)).map((s) => s.recipientUserId)).toEqual([bob.userId]);
    expect((await bob.service.decryptMessage({
      id: 'cl-two', conversationId: scope(channelId), authorId: alice.userId, content: two,
    })).text).toBe('two');
    expect((await charlie.service.decryptMessage({
      id: 'cl-one', conversationId: scope(channelId), authorId: alice.userId, content: one,
    })).failed).toBe(true);
  });

  it('a session is bound to its channel: the same envelope refuses a different scope', async () => {
    const { alice, bob, channelId } = await threeMemberChannel();

    const { envelope } = await alice.service.encryptChannelMessage(channelId, 'stay in your lane');

    // Correct scope works
    const good = await bob.service.decryptMessage({
      id: 'cs1',
      conversationId: scope(channelId),
      authorId: alice.userId,
      content: envelope,
    });
    expect(good.text).toBe('stay in your lane');

    // The same ciphertext presented as another channel's (or a DM's) message
    // must fail: the inbound session is recorded under one scope.
    const wrongChannel = await bob.service.decryptMessage({
      id: 'cs2',
      conversationId: scope('some-other-channel'),
      authorId: alice.userId,
      content: envelope,
    });
    expect(wrongChannel.failed).toBe(true);
    const asDM = await bob.service.decryptMessage({
      id: 'cs3',
      conversationId: 'plain-conversation-id',
      authorId: alice.userId,
      content: envelope,
    });
    expect(asDM.failed).toBe(true);
  });

  it('an envelope claiming a different author than the session owner is refused', async () => {
    const { alice, bob, charlie, channelId } = await threeMemberChannel();

    const { envelope } = await alice.service.encryptChannelMessage(channelId, 'from alice');

    // Bob presents Alice's ciphertext as Charlie's message — the inbound
    // session belongs to Alice, so attribution must not transfer.
    const forged = await bob.service.decryptMessage({
      id: 'cf1',
      conversationId: scope(channelId),
      authorId: charlie.userId,
      content: envelope,
    });
    expect(forged.failed).toBe(true);
  });

  it('REMOVAL rotates: the removed member cannot read anything sent after', async () => {
    const { server, alice, bob, charlie, channelId } = await threeMemberChannel();

    const before = await alice.service.encryptChannelMessage(channelId, 'while charlie is here');
    expect(
      (await charlie.service.decryptMessage({
        id: 'r1', conversationId: scope(channelId), authorId: alice.userId, content: before.envelope,
      })).text
    ).toBe('while charlie is here');

    // Charlie is removed. The next send fetches the authoritative member list,
    // sees the set changed, and rotates — no socket event involved.
    server.setChannelMembers(channelId, [alice.userId, bob.userId]);
    const after = await alice.service.encryptChannelMessage(channelId, 'after the removal');
    expect(sidOf(after.envelope)).not.toBe(sidOf(before.envelope));

    // Bob keeps reading, Charlie does not: the new key was never shared with him.
    expect(
      (await bob.service.decryptMessage({
        id: 'r2', conversationId: scope(channelId), authorId: alice.userId, content: after.envelope,
      })).text
    ).toBe('after the removal');
    expect(
      (await charlie.service.decryptMessage({
        id: 'r3', conversationId: scope(channelId), authorId: alice.userId, content: after.envelope,
      })).failed
    ).toBe(true);
  });

  it('LATE JOIN rotates: the invitee reads forward only, never the backscroll', async () => {
    const { server, alice, bob, channelId } = await threeMemberChannel();

    const history = await alice.service.encryptChannelMessage(channelId, 'before dave existed');

    const dave = makeParty(server, 'chan-dave');
    await dave.service.initialize();
    await flushQueue();
    server.setChannelMembers(channelId, [alice.userId, bob.userId, dave.userId]);

    const fresh = await alice.service.encryptChannelMessage(channelId, 'welcome dave');
    expect(sidOf(fresh.envelope)).not.toBe(sidOf(history.envelope));

    // Dave reads the new message, but the pre-join history stays sealed: that
    // session key was fanned out before he was a member, and no rotation ever
    // re-shares an old session.
    expect(
      (await dave.service.decryptMessage({
        id: 'j1', conversationId: scope(channelId), authorId: alice.userId, content: fresh.envelope,
      })).text
    ).toBe('welcome dave');
    expect(
      (await dave.service.decryptMessage({
        id: 'j2', conversationId: scope(channelId), authorId: alice.userId, content: history.envelope,
      })).failed
    ).toBe(true);
  });

  it('a member with no published device does not block the room — they are reported instead', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'nr-alice');
    const bob = makeParty(server, 'nr-bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    // Mallory is a member who has never opened the app: no devices at all.
    const malloryId = `nr-mallory-${uniq}`;
    const channelId = `chan-nr-${uniq}`;
    server.setChannelMembers(channelId, [alice.userId, bob.userId, malloryId]);

    const { envelope, notReadyUserIds } = await alice.service.encryptChannelMessage(
      channelId,
      'room still works'
    );
    expect(notReadyUserIds).toEqual([malloryId]);
    expect(
      (await bob.service.decryptMessage({
        id: 'nr1', conversationId: scope(channelId), authorId: alice.userId, content: envelope,
      })).text
    ).toBe('room still works');
  });

  it('a non-member cannot even fetch the channel device lists (404, same as nonexistent)', async () => {
    const { server, channelId } = await threeMemberChannel();
    const outsider = makeParty(server, 'chan-outsider');
    await outsider.service.initialize();
    await flushQueue();

    await expect(outsider.service.fetchChannelDeviceLists(channelId)).rejects.toThrow('404');
    await expect(outsider.service.fetchChannelDeviceLists('ghost-channel')).rejects.toThrow('404');
    // Asked to collect identity changes, the same refusal still fails the call
    await expect(
      outsider.service.fetchChannelDeviceLists(channelId, { collectIdentityChanges: true })
    ).rejects.toThrow('404');
  });

  describe('a member whose identity changed since it was accepted', () => {
    async function withChangedMember() {
      const ctx = await threeMemberChannel();
      // Alice pins every member's devices
      await ctx.alice.service.fetchChannelDeviceLists(ctx.channelId);
      // Bob loses his pickle key: same install (same device id), a new identity
      const bobReborn = makeDevice(ctx.server, ctx.bob.userId, {
        keyProvider: memoryKeyProvider(),
        vaultNamespace: ctx.bob.vaultNamespace,
      });
      await bobReborn.service.initialize();
      await flushQueue();
      expect(bobReborn.service.deviceId).toBe(ctx.bob.service.deviceId);
      return ctx;
    }

    it('fails the channel device lists and the send by default, exactly as before', async () => {
      const { alice, bob, channelId } = await withChangedMember();

      const listed = alice.service.fetchChannelDeviceLists(channelId);
      await expect(listed).rejects.toThrow(E2EIdentityChangedError);
      await expect(listed).rejects.toMatchObject({ peerUserId: bob.userId });
      await expect(alice.service.encryptChannelMessage(channelId, 'not sent')).rejects.toThrow(E2EIdentityChangedError);
    });

    it('asked to collect, the call names that member and verifies the others as usual', async () => {
      const { alice, bob, charlie, channelId } = await withChangedMember();

      const collected = await alice.service.fetchChannelDeviceLists(channelId, { collectIdentityChanges: true });

      expect(collected.members.map((m) => m.userId).sort()).toEqual([alice.userId, bob.userId, charlie.userId].sort());
      expect(collected.identityChangedUserIds).toEqual([bob.userId]);
      expect(collected.lists.has(bob.userId)).toBe(false);
      expect(collected.lists.get(charlie.userId)?.devices.map((d) => d.deviceId)).toEqual([charlie.service.deviceId]);
      expect(collected.unverifiableUserIds).toEqual([]);
      // Collecting changes nothing for later calls: the default one still fails
      await expect(alice.service.fetchChannelDeviceLists(channelId)).rejects.toThrow(E2EIdentityChangedError);
    });

    it('once the change is accepted, both forms list the member again, and only the collecting one carries the field', async () => {
      const { alice, bob, channelId } = await withChangedMember();
      await alice.service.acceptNewIdentity(bob.userId);

      const plain = await alice.service.fetchChannelDeviceLists(channelId);
      expect(plain.lists.has(bob.userId)).toBe(true);
      expect(plain).not.toHaveProperty('identityChangedUserIds');
      const collected = await alice.service.fetchChannelDeviceLists(channelId, { collectIdentityChanges: true });
      expect(collected.lists.has(bob.userId)).toBe(true);
      expect(collected.identityChangedUserIds).toEqual([]);
    });
  });

  it('multi-device: a member reading from their SECOND device gets the session too', async () => {
    const { server, alice, bob, channelId } = await threeMemberChannel();

    // Bob adds a second device (same account key provider = approvable set)
    const bobLaptop = makeDevice(server, bob.userId, { keyProvider: bob.keyProvider });
    await bobLaptop.service.initialize();
    await flushQueue();

    const { envelope } = await alice.service.encryptChannelMessage(channelId, 'both screens');
    expect(
      (await bobLaptop.service.decryptMessage({
        id: 'md1', conversationId: scope(channelId), authorId: alice.userId, content: envelope,
      })).text
    ).toBe('both screens');
  });
});

// ─── Device-sealed payloads (call signaling, spec §20) ───────────────────────
//
// encryptToDevice/decryptFromDevice are the primitives under E2E-authenticated
// call signaling: one Olm message per WebRTC signal, bound to ONE peer device.
// These tests pin the binding properties with real crypto.

describe.each([
  { kind: 'DM' as const },
  { kind: 'secure channel' as const },
])('E2EService — ratchet positions are bound to one message ($kind)', ({ kind }) => {
  const V1 = '2026-10-17T10:00:00.000Z';
  const V2 = '2026-10-17T11:00:00.000Z';

  /**
   * Alice and Bob in one E2E scope. `send` is Alice's encrypt for that scope,
   * `rotate` forces her next send onto a new group session (a new device of
   * Bob's in a DM, a membership change in a channel — the real triggers).
   */
  async function harness() {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'pos-alice');
    const bob = makeParty(server, 'pos-bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    let scope = 'c1';
    let send = (text: string) => alice.service.encryptMessage('c1', bob.userId, text);
    let rotate = async () => {
      const tablet = makeDevice(server, bob.userId);
      await tablet.service.initialize();
    };
    if (kind === 'secure channel') {
      const channelId = `pos-chan-${uniq}`;
      const charlie = makeParty(server, 'pos-charlie');
      await charlie.service.initialize();
      await flushQueue();
      server.setChannelMembers(channelId, [alice.userId, bob.userId, charlie.userId]);
      scope = `ch:${channelId}`;
      send = (text: string) => alice.service.encryptChannelMessage(channelId, text);
      rotate = async () => server.setChannelMembers(channelId, [alice.userId, bob.userId]);
    }

    const read = (reader: typeof alice, id: string, content: string, editedAt: string | null = null) =>
      reader.service.decryptMessage({ id, conversationId: scope, authorId: alice.userId, content, editedAt });
    return { alice, bob, scope, send, rotate, read };
  }

  it.runIf(kind === 'secure channel')('a key share for a channel scope pins the channel as secure on the reader\'s device', async () => {
    const { bob, scope, send, read } = await harness();
    const channelId = scope.slice('ch:'.length);
    // node has no localStorage: the pin lives in memory here and the util warns about the missing store
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    activateSecurePins(bob.userId);
    try {
      expect(isPinnedSecure(channelId)).toBe(false);
      const { envelope } = await send('hello');
      // importing the share (and decrypting under it) is the first-contact pin source
      expect((await read(bob, 'm1', envelope)).text).toBe('hello');
      expect(isPinnedSecure(channelId)).toBe(true);
    } finally {
      forgetSecurePins(bob.userId);
      deactivateSecurePins();
      warn.mockRestore();
    }
  });

  it('a contact ciphertext re-served under a new id is refused; the original still reads', async () => {
    const { bob, scope, send, read } = await harness();
    const { envelope } = await send('yes');

    expect((await read(bob, 'm1', envelope)).text).toBe('yes');
    const replay = await read(bob, 'm-replay', envelope);
    expect(replay).toEqual({ text: '', failed: true });
    // a refusal caches nothing the id could later be served from
    expect(await bob.service.getCachedPlaintext('m-replay', { scope })).toBeNull();
    expect((await read(bob, 'm1', envelope)).text).toBe('yes');
  });

  it('the original ciphertext re-served as an edit of the same id is refused', async () => {
    const { bob, send, read } = await harness();
    const { envelope } = await send('never edited');

    expect((await read(bob, 'm1', envelope)).text).toBe('never edited');
    expect((await read(bob, 'm1', envelope, V1)).failed).toBe(true);
    // the unedited version is untouched by the refused one
    expect((await read(bob, 'm1', envelope, null)).text).toBe('never edited');
  });

  it('an edit at a higher index re-binds; older ciphertexts served as current are refused', async () => {
    const { bob, send, read } = await harness();
    const original = await send('draft');
    const unread = await send('something else entirely');
    expect(unread.position.messageIndex).toBe(original.position.messageIndex + 1);

    expect((await read(bob, 'm1', original.envelope)).text).toBe('draft');
    const edit = await send('final');
    expect((await read(bob, 'm1', edit.envelope, V1)).text).toBe('final');

    // the pre-edit ciphertext under a fresh editedAt (it was shown unedited)
    expect((await read(bob, 'm1', original.envelope, V2)).failed).toBe(true);
    // ...and as the unedited original again: the edit would silently revert
    expect((await read(bob, 'm1', original.envelope, null)).failed).toBe(true);
    // an older position of the session this device never showed, as a newer version
    expect((await read(bob, 'm1', unread.envelope, V2)).failed).toBe(true);
    // the edit still reads, and a later edit still goes through
    expect((await read(bob, 'm1', edit.envelope, V1)).text).toBe('final');
    const again = await send('final, really');
    expect((await read(bob, 'm1', again.envelope, V2)).text).toBe('final, really');
  });

  it('an edit under a new session (after a rotation) is accepted', async () => {
    const { bob, send, rotate, read } = await harness();
    const original = await send('before rotation');
    expect((await read(bob, 'm1', original.envelope)).text).toBe('before rotation');

    await rotate();
    const edit = await send('after rotation');
    expect(edit.position.sessionId).not.toBe(original.position.sessionId);
    expect((await read(bob, 'm1', edit.envelope, V1)).text).toBe('after rotation');
  });

  it('own sends bind at send time: our old message under a new id is refused', async () => {
    const { alice, bob, scope, send, read } = await harness();
    const sent = await send('my own words');
    expect(sent.position.sessionId).toBe(sidOf(sent.envelope));
    // the send path: POST answered with the id, the plaintext cached with its position
    await alice.service.cachePlaintext('m1', scope, 'my own words', null, {
      authorId: alice.userId,
      position: sent.position,
    });

    // our own copy is only ever read from the cache...
    expect((await read(alice, 'm1', sent.envelope)).text).toBe('my own words');
    // ...yet the position is bound: the same ciphertext under a new id is refused
    expect((await read(alice, 'm-replay', sent.envelope)).failed).toBe(true);
    // the receiver's position agrees with the sender's
    expect((await read(bob, 'm1', sent.envelope)).text).toBe('my own words');
    expect((await read(bob, 'm-replay', sent.envelope)).failed).toBe(true);

    // own edit, bound with the PATCH's editedAt: the original is no longer current
    const edit = await send('my edited words');
    await alice.service.cachePlaintext('m1', scope, 'my edited words', V1, {
      authorId: alice.userId,
      position: edit.position,
    });
    expect((await read(alice, 'm1', edit.envelope, V1)).text).toBe('my edited words');
    expect((await read(alice, 'm1', sent.envelope, V2)).failed).toBe(true);
    expect((await read(alice, 'm1', sent.envelope, null)).failed).toBe(true);
  });

  it('the echo decrypted before the POST answers leaves one consistent binding', async () => {
    const { alice, scope, send, read } = await harness();
    const warn = vi.spyOn(console, 'warn');
    try {
      const sent = await send('raced');
      // the socket echo lands first and binds the position
      expect((await read(alice, 'm1', sent.envelope)).text).toBe('raced');
      // then the POST answers: the same binding, left alone
      await alice.service.cachePlaintext('m1', scope, 'raced', null, {
        authorId: alice.userId,
        position: sent.position,
      });
      expect((await read(alice, 'm1', sent.envelope)).text).toBe('raced');
      expect(await alice.service.getCachedPlaintext('m1', { scope, editedAt: null })).toBe('raced');

      // same race for an edit
      const edit = await send('raced, edited');
      expect((await read(alice, 'm1', edit.envelope, V1)).text).toBe('raced, edited');
      await alice.service.cachePlaintext('m1', scope, 'raced, edited', V1, {
        authorId: alice.userId,
        position: edit.position,
      });
      expect((await read(alice, 'm1', edit.envelope, V1)).text).toBe('raced, edited');

      expect(warn.mock.calls.some((args) => String(args[0]).includes('rebinds'))).toBe(false);
      // and the binding still refuses a replay
      expect((await read(alice, 'm-replay', sent.envelope)).failed).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('a send-time binding that finds another id takes over, and says so', async () => {
    const { alice, scope, send, read } = await harness();
    const warn = vi.spyOn(console, 'warn');
    try {
      const sent = await send('shown twice');
      // the server echoed our fresh ciphertext under an id the POST does not name
      expect((await read(alice, 'm-echo', sent.envelope)).text).toBe('shown twice');
      await alice.service.cachePlaintext('m1', scope, 'shown twice', null, {
        authorId: alice.userId,
        position: sent.position,
      });
      expect(warn.mock.calls.some((args) => String(args[0]).includes('rebinds'))).toBe(true);
      expect((await read(alice, 'm1', sent.envelope)).text).toBe('shown twice');
      expect((await read(alice, 'm-third', sent.envelope)).failed).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('E2EService — device-sealed payloads', () => {
  async function pair() {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'seal-alice');
    const bob = makeParty(server, 'seal-bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    return { server, alice, bob };
  }

  it('round-trips both directions: prekey (t:0) first, ratchet (t:1) after', async () => {
    const { alice, bob } = await pair();

    const first = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'signal-one');
    expect(JSON.parse(first).t).toBe(0); // no session yet → prekey message
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, first)).toBe('signal-one');

    // Bob replies over the now-established session
    const reply = await bob.service.encryptToDevice(alice.userId, alice.service.deviceId, 'signal-two');
    expect(await alice.service.decryptFromDevice(bob.userId, bob.service.deviceId, reply)).toBe('signal-two');

    // Alice's next message continues the ratchet (t:1)
    const second = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'signal-three');
    expect(JSON.parse(second).t).toBe(1);
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, second)).toBe('signal-three');
  });

  it('survives session-establishment GLARE — both sides seal before either decrypts (every call does this)', async () => {
    const { alice, bob } = await pair();

    // Crossed prekey messages: each side creates its own outbound session
    // before seeing the other's. This is a DM call's offer glare, verbatim.
    const a1 = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'offer-a');
    const b1 = await bob.service.encryptToDevice(alice.userId, alice.service.deviceId, 'offer-b');
    expect(JSON.parse(a1).t).toBe(0);
    expect(JSON.parse(b1).t).toBe(0);
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, a1)).toBe('offer-a');
    expect(await alice.service.decryptFromDevice(bob.userId, bob.service.deviceId, b1)).toBe('offer-b');

    // Follow-ups in BOTH directions. The single-slot session store failed
    // every one of these with invalid MAC once both sides had swapped.
    for (let i = 0; i < 3; i++) {
      const a = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, `candidate-a${i}`);
      expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, a)).toBe(`candidate-a${i}`);
      const b = await bob.service.encryptToDevice(alice.userId, alice.service.deviceId, `candidate-b${i}`);
      expect(await alice.service.decryptFromDevice(bob.userId, bob.service.deviceId, b)).toBe(`candidate-b${i}`);
    }
  });

  it('glare survives a reload: displaced sessions come back from the vault', async () => {
    const { server, alice, bob } = await pair();

    const a1 = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'offer-a');
    const b1 = await bob.service.encryptToDevice(alice.userId, alice.service.deviceId, 'offer-b');
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, a1)).toBe('offer-a');
    expect(await alice.service.decryptFromDevice(bob.userId, bob.service.deviceId, b1)).toBe('offer-b');

    // Bob's app restarts mid-call: fresh service over the same vault (same
    // namespace + pickle key = same device, same persisted sessions)
    const bob2 = makeDevice(server, bob.userId, { keyProvider: bob.keyProvider, vaultNamespace: bob.vaultNamespace });
    await bob2.service.initialize();
    await flushQueue();
    expect(bob2.service.deviceId).toBe(bob.service.deviceId);

    const a2 = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'post-restart');
    expect(await bob2.service.decryptFromDevice(alice.userId, alice.service.deviceId, a2)).toBe('post-restart');
  });

  it('round-trips a secure-voice KEY message; ch:-scoped plaintext never parses as one (spec §21)', async () => {
    const { alice, bob } = await pair();
    const plaintext = buildVoiceKeyPlaintext({
      v: 1,
      scope: 'chv:chan-1',
      senderUserId: alice.userId,
      senderDeviceId: alice.service.deviceId,
      epoch: 'epochAAAA0001',
      recipientEpoch: 'epochBBBB0001',
      seq: 0,
      keyId: 0,
      keyB64: 'A'.repeat(43),
      reason: 'initial',
    });

    const env = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, plaintext);
    const raw = await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, env);
    expect(raw).toBe(plaintext);
    expect(parseVoiceKeyPlaintext(raw!)).toMatchObject({ scope: 'chv:chan-1', keyId: 0, reason: 'initial' });

    // The same fields under the MESSAGE scope are refused by the voice parser —
    // a keyshare can never smuggle itself in as a media key
    const confused = raw!.replace('"chv:chan-1"', '"ch:chan-1"');
    expect(parseVoiceKeyPlaintext(confused)).toBeNull();
  });

  it('an envelope bound to the WRONG device decrypts to null', async () => {
    const { server, alice, bob } = await pair();
    // Bob has a second device the envelope was NOT encrypted to
    const bobLaptop = makeDevice(server, bob.userId, { keyProvider: bob.keyProvider });
    await bobLaptop.service.initialize();
    await flushQueue();

    const envelope = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'for the desktop only');

    expect(await bobLaptop.service.decryptFromDevice(alice.userId, alice.service.deviceId, envelope)).toBeNull();
    // …and the intended device still reads it
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, envelope)).toBe('for the desktop only');
  });

  it('a receiver expecting a DIFFERENT sender device gets null (server cannot re-attribute)', async () => {
    const { alice, bob } = await pair();
    const envelope = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'from alice-desktop');

    // The server claims the envelope came from some other device id of alice
    expect(await bob.service.decryptFromDevice(alice.userId, 'device-imposter1', envelope)).toBeNull();
  });

  it('tampered ciphertext and non-envelope strings decrypt to null', async () => {
    const { alice, bob } = await pair();
    const envelope = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'pristine');
    const parsed = JSON.parse(envelope);
    const tampered = JSON.stringify({ ...parsed, b: `${(parsed.b as string).slice(0, -4)}AAAA` });

    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, tampered)).toBeNull();
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, '{"type":"offer","sdp":"x"}')).toBeNull();
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, 'not json at all')).toBeNull();
  });

  it('a REPLAYED envelope fails on the second decrypt (one-shot ratchet keys)', async () => {
    const { alice, bob } = await pair();
    // Establish the session, then test replay on a ratchet (t:1) message
    const first = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'establish');
    await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, first);
    const ratchet = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'once only');

    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, ratchet)).toBe('once only');
    expect(await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, ratchet)).toBeNull();
  });

  it('identity change during session establishment propagates E2EIdentityChangedError', async () => {
    const { server, alice, bob } = await pair();
    // Pin bob's identity first
    const est = await alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'pin it');
    await bob.service.decryptFromDevice(alice.userId, alice.service.deviceId, est);

    // Bob's device re-registers with brand-new keys under the SAME device id
    // (what a server-substituted identity looks like to alice)
    await registerRawDevice(server, bob.userId, bob.service.deviceId);
    // Force a fresh session build against the changed identity
    await alice.service.resetSession(bob.userId);

    await expect(
      alice.service.encryptToDevice(bob.userId, bob.service.deviceId, 'must not send')
    ).rejects.toBeInstanceOf(E2EIdentityChangedError);
  });
});

describe('E2EService — the first list that names a device or an account key is the baseline', () => {
  // A peer who has never started the app publishes nothing, and the server
  // answers their device list with an empty one. That answer names no identity,
  // so it cannot be the trust-on-first-use baseline (spec §4.4): the first look
  // that names a device or an account key is.

  it("trusts a peer's first device on first use when we looked before they had one", async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    await alice.service.initialize();

    // Alice opens the conversation before Bob ever started the app
    expect((await alice.service.fetchDeviceList(bobId, true)).devices).toHaveLength(0);

    const bobPhone = makeDevice(server, bobId);
    await bobPhone.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);

    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({
      deviceIds: [bobPhone.service.deviceId],
      newDeviceIds: [],
      unsignedDeviceIds: [],
      changed: false,
    });
  });

  it('makes that first non-empty look a full baseline: a later unsigned device still warns', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    await alice.service.initialize();
    await alice.service.fetchDeviceList(bobId, true); // nothing published yet

    const bobPhone = makeDevice(server, bobId);
    await bobPhone.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);

    // an approved tablet is vouched for by the account key Alice just pinned…
    const bobTablet = makeDevice(server, bobId);
    await bobTablet.service.initialize();
    await bobPhone.service.approveDevice(bobTablet.service.deviceId);
    await alice.service.fetchDeviceList(bobId, true);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({ newDeviceIds: [], changed: false });

    // …a device the account key does not vouch for is reported as new AND unsigned
    const rogue = makeDevice(server, bobId);
    await rogue.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);
    const status = await alice.service.deviceListStatus(bobId);
    expect(status.changed).toBe(true);
    expect(status.newDeviceIds).toEqual([rogue.service.deviceId]);
    expect(status.unsignedDeviceIds).toEqual([rogue.service.deviceId]);
  });

  it('…also when the device is published before its account key', async () => {
    // The real registration order: PUT /e2e/devices lands first, the master key
    // and its signature over the device a round trip later.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    await alice.service.initialize();
    await alice.service.fetchDeviceList(bobId, true); // empty

    const bobPhone = makeDevice(server, bobId);
    await bobPhone.service.initialize();
    await flushQueue();
    server.clearCrossSigning(bobId); // the device row is there, the account key not yet
    await alice.service.fetchDeviceList(bobId, true);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({ newDeviceIds: [], changed: false });

    // the account key lands: the same install restarts and publishes it again
    bobPhone.service.dispose();
    const bobAgain = makeDevice(server, bobId, {
      keyProvider: bobPhone.keyProvider,
      vaultNamespace: bobPhone.vaultNamespace,
    });
    await bobAgain.service.initialize();
    expect(server.userOf(bobId).masterKey).toBeTruthy();

    await alice.service.fetchDeviceList(bobId, true);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({
      newDeviceIds: [],
      unsignedDeviceIds: [],
      changed: false,
    });
  });

  it('treats a stored list that holds nothing as no baseline (what an earlier build wrote)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    await alice.service.initialize();

    // The exact record the first look at an empty list used to leave behind
    const vault = new E2EVault(alice.userId, alice.keyProvider, alice.vaultNamespace);
    await vault.open();
    await vault.putDeviceListState(bobId, {
      version: 0,
      deviceIds: [],
      acknowledgedVersion: 0,
      acknowledgedDeviceIds: [],
      masterKey: null,
      acknowledgedMasterKey: null,
      crossSignedDeviceIds: [],
    });
    vault.close();

    const bobPhone = makeDevice(server, bobId);
    await bobPhone.service.initialize();
    await alice.service.fetchDeviceList(bobId, true);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({
      deviceIds: [bobPhone.service.deviceId],
      newDeviceIds: [],
      changed: false,
    });
  });

  it('keeps a baseline when the list names an account key but no device', async () => {
    // An account key is an identity: pinning it is what lets a device it signs
    // later be trusted, and what makes an unsigned arrival stand out.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await flushQueue();

    server.hideDevice(bobId, bobPhone.service.deviceId);
    const first = await alice.service.fetchDeviceList(bobId, true);
    expect(first.devices).toHaveLength(0);
    expect(first.masterKey).toBeTruthy();

    // the phone comes back together with a device the account key never signed
    const rogue = makeDevice(server, bobId);
    await rogue.service.initialize();
    server.hideDevice(bobId, null);
    await alice.service.fetchDeviceList(bobId, true);

    const status = await alice.service.deviceListStatus(bobId);
    expect(status.newDeviceIds).toEqual([rogue.service.deviceId]);
    expect(status.unsignedDeviceIds).toEqual([rogue.service.deviceId]);
  });

  it('applies the same rule to a secure-channel member who has no device yet', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const channelId = `ch-${uniq}`;
    await alice.service.initialize();
    server.setChannelMembers(channelId, [alice.userId, bobId]);

    await alice.service.fetchChannelDeviceLists(channelId); // Bob: nothing published

    const bobPhone = makeDevice(server, bobId);
    await bobPhone.service.initialize();
    await alice.service.fetchChannelDeviceLists(channelId);
    expect(await alice.service.deviceListStatus(bobId)).toMatchObject({
      deviceIds: [bobPhone.service.deviceId],
      newDeviceIds: [],
      changed: false,
    });
  });
});

describe('E2EService — device-list events', () => {
  it('tells listeners about the first look at a list, not only about later changes', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const bobPhone = makeDevice(server, bobId);
    await alice.service.initialize();
    await bobPhone.service.initialize();
    await flushQueue();

    const seen: string[] = [];
    alice.service.onDeviceListChanged((userId) => seen.push(userId));

    await alice.service.fetchDeviceList(bobId, true);
    expect(seen.filter((id) => id === bobId)).toEqual([bobId]);

    // a look that changes nothing stays quiet
    await alice.service.fetchDeviceList(bobId, true);
    expect(seen.filter((id) => id === bobId)).toEqual([bobId]);
  });

  it('says nothing about a look that recorded nothing (an empty list)', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    await alice.service.initialize();
    await flushQueue();

    const seen: string[] = [];
    alice.service.onDeviceListChanged((userId) => seen.push(userId));
    await alice.service.fetchDeviceList(bobId, true);
    expect(seen).toEqual([]);
  });

  it('lets an unapproved second device learn it is unsigned from its own start-up', async () => {
    // Nothing about the account changes during this device's first session, so
    // the read its start-up makes is the only event there will be. It has to
    // reach the store, or the badge reads as fine on the one device the account
    // key does not vouch for.
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    await phone.service.initialize();
    await flushQueue();

    const laptop = makeDevice(server, aliceId);
    const seen: string[] = [];
    laptop.service.onDeviceListChanged((userId) => seen.push(userId));
    await laptop.service.initialize();
    // queued behind the start-up claim, so that claim (and its list read) is done
    await laptop.service.claimMasterTransfers();

    expect(seen).toContain(aliceId);
    expect((await laptop.service.deviceListStatus(aliceId)).unsignedDeviceIds).toContain(laptop.service.deviceId);
  });
});

describe('E2EService — lifecycle', () => {
  /**
   * The fake server's client, with the first call that matches `hold` parked
   * until `release()`: the moment a logout or account switch can land while
   * initialize() waits on the network. Every write that reaches the client is
   * recorded, held or not.
   */
  function holdingApi(
    base: ReturnType<Server['apiFor']>,
    hold: (verb: string, url: string) => boolean,
    /** 'response': the server has answered (and acted) before the hold, as for a reply still in flight */
    phase: 'request' | 'response' = 'request'
  ) {
    const writes: string[] = [];
    const reads: string[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const held = new Promise<void>((resolve) => (reached = resolve));
    let holding = true;
    const verb = (name: 'get' | 'put' | 'post' | 'delete') =>
      async (url: string, body?: unknown) => {
        (name === 'get' ? reads : writes).push(`${name.toUpperCase()} ${url.split('?')[0]}`);
        const call = base[name] as (url: string, body?: unknown) => Promise<unknown>;
        const parked = holding && hold(name, url);
        if (parked) holding = false;
        if (parked && phase === 'request') {
          reached();
          await released;
        }
        const answer = await call(url, body);
        if (parked && phase === 'response') {
          reached();
          await released;
        }
        return answer;
      };
    return {
      api: { get: verb('get'), put: verb('put'), post: verb('post'), delete: verb('delete') },
      writes,
      reads,
      held,
      release,
    };
  }

  /** A service over `api`; pass an earlier device's key provider and vault to restart it. */
  function serviceOver(
    userId: string,
    api: unknown,
    opts: { keyProvider?: PickleKeyProvider; vaultNamespace?: string } = {}
  ) {
    return new E2EService(userId, {
      api: api as E2EServiceOptions['api'],
      keyProvider: opts.keyProvider ?? memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: opts.vaultNamespace ?? `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
  }

  /** The fake's client with every call to `match` failing once, then working. */
  function failingOnce(base: ReturnType<Server['apiFor']>, match: (verb: string, url: string) => boolean) {
    let armed = false;
    const verb = (name: 'get' | 'put' | 'post' | 'delete') =>
      async (url: string, body?: unknown) => {
        if (armed && match(name, url)) {
          armed = false;
          throw new Error('503: service unavailable');
        }
        const call = base[name] as (url: string, body?: unknown) => Promise<unknown>;
        return call(url, body);
      };
    return {
      api: { get: verb('get'), put: verb('put'), post: verb('post'), delete: verb('delete') },
      arm: () => {
        armed = true;
      },
    };
  }

  const nthGetOfOwnStatus = (n: number) => {
    let seen = 0;
    return (verb: string, url: string) => verb === 'get' && url.startsWith('/e2e/devices/me?') && ++seen === n;
  };

  it.each([
    {
      label: 'the registration status read',
      hold: () => nthGetOfOwnStatus(1),
      writes: [] as string[],
    },
    {
      label: 'the device upload',
      hold: () => (verb: string, url: string) => verb === 'put' && url === '/e2e/devices',
      writes: ['PUT /e2e/devices'],
    },
    {
      label: 'the cross-signing status read',
      hold: () => nthGetOfOwnStatus(2),
      writes: ['PUT /e2e/devices'],
    },
  ])('a dispose while initialize waits on $label aborts it and publishes nothing more', async ({ hold, writes }) => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const gate = holdingApi(server.apiFor(userId), hold());
    const service = serviceOver(userId, gate.api);
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    try {
      const init = service.initialize();
      await gate.held;
      service.dispose();
      gate.release();

      await expect(init).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
      await flushQueue();
      expect(gate.writes).toEqual(writes);
      // a disposed service stays disposed
      await expect(service.initialize()).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
      // and nothing touched a freed engine handle on the way out
      const logged = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
      expect(logged).not.toMatch(/null pointer/);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('runs one initialization for concurrent callers: an empty vault yields one device', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = holdingApi(server.apiFor(userId), () => false);
    const service = serviceOver(userId, recorder.api);

    await Promise.all([service.initialize(), service.initialize()]);
    await flushQueue();

    // one device, registered once: a second run would mint a second identity
    // and re-register the slot with it
    expect([...server.userOf(userId).devices.keys()]).toEqual([service.deviceId]);
    expect(recorder.writes.filter((w) => w === 'PUT /e2e/devices')).toHaveLength(1);
    expect(recorder.writes.filter((w) => w === 'PUT /e2e/master-key')).toHaveLength(1);
  });

  it('logs what actually stopped a run a dispose overtook before reporting the dispose', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const flaky = failingOnce(server.apiFor(userId), (verb, url) => verb === 'get' && url.startsWith('/e2e/devices/me?'));
    const gate = holdingApi(flaky.api as unknown as ReturnType<Server['apiFor']>, nthGetOfOwnStatus(1));
    const service = serviceOver(userId, gate.api);
    flaky.arm(); // the held request then fails on its own as well
    const warn = vi.spyOn(console, 'warn');
    try {
      const init = service.initialize();
      await gate.held;
      void service.dispose();
      gate.release();
      await expect(init).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
      expect(warn.mock.calls.flat().map(String).join('\n')).toMatch(/503: service unavailable/);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn about the start-up tasks a dispose stopped', async () => {
    // A logout right after sign-in ends the claim, the replenishment and the
    // backup pass on purpose: that is not something to warn about.
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const warn = vi.spyOn(console, 'warn');
    try {
      await alice.service.initialize();
      await alice.service.dispose();
      await flushQueue();
      expect(warn.mock.calls.flat().map(String).join('\n')).not.toMatch(/E2E vault closed|E2E service disposed/);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets a caller try again after an initialization that failed', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const base = server.apiFor(userId);
    let failNext = true;
    const api = {
      ...base,
      async get(url: string) {
        if (failNext && url.startsWith('/e2e/devices/me?')) {
          failNext = false;
          throw new Error('503: service unavailable');
        }
        return base.get(url);
      },
    };
    const service = serviceOver(userId, api);

    await expect(service.initialize()).rejects.toThrow('503');
    await service.initialize();
    expect([...server.userOf(userId).devices.keys()]).toEqual([service.deviceId]);
  });

  it('refuses queued work on a disposed service instead of touching freed handles', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    await alice.service.initialize();
    await flushQueue();
    alice.service.dispose();

    await expect(alice.service.replenishOneTimeKeys()).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
  });

  describe('a dispose while background work waits on the server', () => {
    /**
     * Every access the vault makes from here on: they all go through
     * withStore(), except deleteWithPrefix's write half, which follows a read
     * through it.
     */
    const vaultAccessesFrom = (service: E2EService) => {
      const vault = (service as unknown as { vault: E2EVault }).vault;
      return vi.spyOn(vault as unknown as { withStore: (...args: unknown[]) => Promise<unknown> }, 'withStore');
    };
    const loggedNullPointer = (...spies: Array<{ mock: { calls: unknown[][] } }>) =>
      spies.flatMap((spy) => spy.mock.calls).flat().map(String).join('\n').match(/null pointer/);

    it.each([
      {
        label: 'its stock read',
        hold: (verb: string, url: string) => verb === 'get' && url.startsWith('/e2e/devices/me?'),
        uploads: 0,
      },
      {
        label: 'its upload',
        hold: (verb: string, url: string) => verb === 'post' && url === '/e2e/devices/me/keys',
        uploads: 1,
      },
    ])('stops replenishOneTimeKeys at $label, before it touches the freed account', async ({ hold, uploads }) => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      const keyProvider = memoryKeyProvider();
      const vaultNamespace = `v${++vaultSeq}`;
      let armed = false;
      const gate = holdingApi(server.apiFor(userId), (verb, url) => armed && hold(verb, url));
      const service = serviceOver(userId, gate.api, { keyProvider, vaultNamespace });
      await service.initialize();
      await flushQueue();
      // peers claimed keys until the stock is under the low-water mark: the
      // replenishment has work to do, so it reaches the account after the read
      server.deviceOf(userId, service.deviceId).oneTimeKeys.splice(0, E2E_LIMITS.OTK_TARGET - 10);
      const uploadsBefore = gate.writes.filter((w) => w === 'POST /e2e/devices/me/keys').length;

      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      try {
        armed = true;
        const replenish = service.replenishOneTimeKeys();
        await gate.held;
        void service.dispose(); // no claim in flight: the account is freed here
        const accesses = vaultAccessesFrom(service);
        gate.release();

        await expect(replenish).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
        expect(gate.writes.filter((w) => w === 'POST /e2e/devices/me/keys').length - uploadsBefore).toBe(uploads);
        expect(accesses).not.toHaveBeenCalled();
        expect(loggedNullPointer(warn, error)).toBeNull();
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }

      // What the server took is marked at the next start, never sent again
      const restarted = makeDevice(server, userId, { keyProvider, vaultNamespace });
      await restarted.service.initialize();
      await flushQueue();
      const account = (restarted.service as unknown as { account: EngineAccount }).account;
      expect(account.oneTimeKeys()).toHaveLength(0);
      const pool = server.deviceOf(userId, restarted.service.deviceId).oneTimeKeys;
      expect(new Set(pool.map((k) => k.keyId)).size).toBe(pool.length);
    });

    it('stops the backup pass at its upload, before it seals the next batch with the freed account key', async () => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      let armed = false;
      // the first upload of the pass is held: a second batch is still to seal
      const gate = holdingApi(
        server.apiFor(userId),
        (verb, url) => armed && verb === 'post' && url === '/e2e/message-keys'
      );
      const service = serviceOver(userId, gate.api);
      await service.initialize();
      await flushQueue();
      expect(service.hasMasterSecret()).toBe(true); // the first device minted the account key

      const internals = service as unknown as {
        importInboundGroupSession(
          key: string,
          meta: { sessionId: string; conversationId: string; senderUserId: string; senderDeviceId: string }
        ): Promise<boolean>;
      };
      const count = E2E_LIMITS.MESSAGE_KEY_BATCH_MAX + 1;
      for (let i = 0; i < count; i++) {
        const outbound = new EngineGroupSession();
        await internals.importInboundGroupSession(outbound.sessionKey(), {
          sessionId: outbound.sessionId(),
          conversationId: 'c1',
          senderUserId: 'peer',
          senderDeviceId: 'peer-device',
        });
        outbound.free();
      }

      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      try {
        armed = true;
        const backup = service.backupMessageKeys();
        await gate.held;
        void service.dispose(); // no claim in flight: the account key is freed here
        const accesses = vaultAccessesFrom(service);
        gate.release();

        await expect(backup).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
        // the held batch reached the server; the second was never sealed or sent
        expect(gate.writes.filter((w) => w === 'POST /e2e/message-keys')).toHaveLength(1);
        expect(server.messageKeys).toHaveLength(E2E_LIMITS.MESSAGE_KEY_BATCH_MAX);
        // and it stopped at the answer, not at the closed vault one step further
        expect(accesses).not.toHaveBeenCalled();
        expect(loggedNullPointer(warn, error)).toBeNull();
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });
  });

  describe('one-time keys after an interrupted upload', () => {
    const poolOf = (server: Server, userId: string, deviceId: string) => server.deviceOf(userId, deviceId).oneTimeKeys;

    it('marks the keys of a registration the server took before a dispose cut it short', async () => {
      // Otherwise the account keeps all of them as unpublished, the next
      // replenish sends them again on top of a fresh batch, past
      // OTK_UPLOAD_MAX, and the server refuses that upload every time: the
      // pool drains to the fallback key.
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      const keyProvider = memoryKeyProvider();
      const vaultNamespace = `v${++vaultSeq}`;
      const gate = holdingApi(server.apiFor(userId), (verb, url) => verb === 'put' && url === '/e2e/devices');
      const first = serviceOver(userId, gate.api, { keyProvider, vaultNamespace });
      const init = first.initialize();
      await gate.held;
      first.dispose();
      gate.release();
      await expect(init).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });

      // the server took the upload
      const [deviceId] = [...server.userOf(userId).devices.keys()];
      expect(poolOf(server, userId, deviceId)).toHaveLength(E2E_LIMITS.OTK_TARGET);

      const restarted = makeDevice(server, userId, { keyProvider, vaultNamespace });
      await restarted.service.initialize();
      expect(restarted.service.deviceId).toBe(deviceId);

      // peers claim keys until the pool is under the low-water mark
      poolOf(server, userId, deviceId).splice(0, E2E_LIMITS.OTK_TARGET - 10);
      await restarted.service.replenishOneTimeKeys();

      const pool = poolOf(server, userId, deviceId);
      expect(pool).toHaveLength(E2E_LIMITS.OTK_TARGET);
      expect(new Set(pool.map((k) => k.keyId)).size).toBe(pool.length);
    });

    it('sends at most OTK_UPLOAD_MAX keys per replenish, an earlier unsent batch included', async () => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      const flaky = failingOnce(server.apiFor(userId), (verb, url) => verb === 'post' && url === '/e2e/devices/me/keys');
      const service = serviceOver(userId, flaky.api);
      await service.initialize();
      await flushQueue();
      poolOf(server, userId, service.deviceId).splice(0, E2E_LIMITS.OTK_TARGET - 10);

      // this batch is generated and kept, but never reaches the server
      flaky.arm();
      await expect(service.replenishOneTimeKeys()).rejects.toThrow('503');

      await service.replenishOneTimeKeys();
      expect(poolOf(server, userId, service.deviceId)).toHaveLength(E2E_LIMITS.OTK_TARGET);
    });

    it('registers with at most OTK_UPLOAD_MAX keys when the account holds more unpublished ones', async () => {
      // The state an earlier build could leave behind; the server has since
      // lost the device, so the next start registers it again.
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      await alice.service.initialize();
      await flushQueue();
      const internals = alice.service as unknown as { account: EngineAccount; persistAccount(): Promise<void> };
      internals.account.generateOneTimeKeys(E2E_LIMITS.OTK_UPLOAD_MAX + 10);
      await internals.persistAccount();
      alice.service.dispose();
      server.userOf(alice.userId).devices.clear();

      const restarted = makeDevice(server, alice.userId, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      await restarted.service.initialize();
      const pool = poolOf(server, alice.userId, restarted.service.deviceId);
      expect(pool.length).toBeGreaterThan(0);
      expect(pool.length).toBeLessThanOrEqual(E2E_LIMITS.OTK_UPLOAD_MAX);
    });
  });

  describe('a retried initialization', () => {
    it('frees the account a failed run left behind before replacing it', async () => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      const flaky = failingOnce(server.apiFor(userId), (verb, url) => verb === 'get' && url.startsWith('/e2e/devices/me?'));
      const service = serviceOver(userId, flaky.api);

      flaky.arm();
      await expect(service.initialize()).rejects.toThrow('503');
      const left = (service as unknown as { account: { free(): void } | null }).account;
      expect(left).toBeTruthy();
      const free = vi.spyOn(left!, 'free');

      await service.initialize();
      expect(free).toHaveBeenCalledTimes(1);
    });
  });

  describe('key shares claimed around a logout', () => {
    // A claim answered after a logout holds session keys this device has not
    // stored yet (the server keeps them under a lease until they are
    // acknowledged; a server from before leases has deleted them). And logout
    // clears the tokens before it disposes the service: from then on every
    // request, including the look-up of a sender this device has never seen,
    // is a 401.
    type Party = { userId: string; keyProvider: PickleKeyProvider; vaultNamespace: string };
    const sharesFor = (server: Server, userId: string) => server.shares.filter((s) => s.recipientUserId === userId);
    /** Still in the inbox, held for the claim that handed it out. */
    const leasedFor = (server: Server, userId: string) =>
      sharesFor(server, userId).filter((s) => s.leasedUntil !== null && s.leasedUntil > Date.now());
    const restart = (server: Server, party: Party) =>
      makeDevice(server, party.userId, { keyProvider: party.keyProvider, vaultNamespace: party.vaultNamespace });
    /**
     * Until the acknowledgement senders a service started have settled: they
     * run beside the claims, and nothing in the service waits for them.
     */
    const acksSent = async (service: E2EService) => {
      const internals = service as unknown as { shareAckSending?: Promise<void> };
      for (;;) {
        const sending = internals.shareAckSending;
        await sending;
        if (internals.shareAckSending === sending) return;
      }
    };
    /** The key shares kept in a party's vault, read over a connection of its own. */
    const pendingIn = async (party: Party) => {
      const vault = new E2EVault(party.userId, party.keyProvider, party.vaultNamespace);
      await vault.open();
      try {
        return await vault.listPendingShares();
      } finally {
        vault.close();
      }
    };

    /** Alice was away while Bob wrote; her next start's claim is answered after she signed out. */
    async function claimAnsweredAfterLogout(opts: { aliceKnowsBob: boolean }) {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      if (opts.aliceKnowsBob) await alice.service.fetchDeviceList(bob.userId, true);
      await alice.service.dispose(); // the app is closed

      const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'sent while you were away');
      expect(sharesFor(server, alice.userId)).toHaveLength(1);

      const gate = holdingApi(
        server.apiFor(alice.userId),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const restarted = serviceOver(alice.userId, gate.api, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      await restarted.initialize();
      await gate.held;
      expect(leasedFor(server, alice.userId)).toHaveLength(1); // handed out under a lease, not deleted

      server.setLoggedOut(alice.userId, true); // logout: the tokens go first…
      const tornDown = restarted.dispose(); // …then the service
      gate.release();
      await tornDown;
      server.setLoggedOut(alice.userId, false); // she signs in again later

      const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
      return { server, alice, bob, message };
    }

    it("keeps a share whose sender it cannot look up at logout, and imports it at the next start", async () => {
      const { server, alice, message } = await claimAnsweredAfterLogout({ aliceKnowsBob: false });
      const kept = await pendingIn(alice);
      expect(kept).toHaveLength(1);
      // signed out is not a verdict on the sender: no attempt is counted
      expect(kept[0].record.attempts).toBe(0);

      const again = restart(server, alice);
      await again.service.initialize();
      expect((await again.service.decryptMessage(message)).text).toBe('sent while you were away');
      expect(await pendingIn(alice)).toHaveLength(0);
    });

    it('imports a share from a sender it already knows before the teardown, without the network', async () => {
      const { server, alice, message } = await claimAnsweredAfterLogout({ aliceKnowsBob: true });
      expect(await pendingIn(alice)).toHaveLength(0);

      const again = restart(server, alice);
      await again.service.initialize();
      expect((await again.service.decryptMessage(message)).text).toBe('sent while you were away');
    });

    /** Decrypts of messages under sessions this device lacks: each one starts a claim run. */
    const missOn = async (party: { service: E2EService }, bobId: string, sessionIds: string[]) => {
      for (const sid of sessionIds) {
        const miss = await party.service.decryptMessage({
          id: `miss-${sid}`, conversationId: 'c1', authorId: bobId, content: buildMegolmEnvelope(sid, 'Y2lwaGVy'),
        });
        expect(miss.failed).toBe(true);
      }
    };

    it('keeps a share through a burst of failed look-ups (429), however many claims they span', async () => {
      // A page with several undecryptable messages starts one claim per
      // missing session; one rate-limit answer must not spend the share.
      const { server, alice, bob, message } = await claimAnsweredAfterLogout({ aliceKnowsBob: false });
      server.setDeviceListReadFailure(true);
      const again = restart(server, alice);
      await again.service.initialize();
      await missOn(again, bob.userId, ['bWlzczE', 'bWlzczI', 'bWlzczM']);
      expect((await pendingIn(alice)).map((p) => p.record.attempts)).toEqual([0]);
      await again.service.dispose();

      server.setDeviceListReadFailure(false);
      const later = restart(server, alice);
      await later.service.initialize();
      expect((await later.service.decryptMessage(message)).text).toBe('sent while you were away');
    });

    it('drops a share whose sender is refused after the fifth start, counting one attempt per start', async () => {
      const { server, alice, bob, message } = await claimAnsweredAfterLogout({ aliceKnowsBob: false });
      server.setDeviceListReadRefusal(true); // a definitive answer: 403
      for (let start = 1; start <= 5; start++) {
        const again = restart(server, alice);
        await again.service.initialize();
        await missOn(again, bob.userId, [`c3RhcnQ${start}a`, `c3RhcnQ${start}b`]); // more claims, same start
        const kept = await pendingIn(alice);
        if (start < 5) expect(kept.map((p) => p.record.attempts)).toEqual([start]);
        else expect(kept).toHaveLength(0);
        await again.service.dispose();
      }

      server.setDeviceListReadRefusal(false);
      const last = restart(server, alice);
      await last.service.initialize();
      expect((await last.service.decryptMessage(message)).failed).toBe(true);
    });

    it('keeps a share re-decryptable when a run is cut between its Olm decrypt and its session import', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.dispose();
      const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'survives a cut');

      // the run stops right where the session would be written (a teardown,
      // the window closing): the Olm message is decrypted, nothing is imported
      const cut = restart(server, alice);
      const cutVault = (cut.service as unknown as { vault: E2EVault }).vault;
      vi.spyOn(cutVault, 'putInboundGroupSession').mockRejectedValueOnce(new E2EVaultClosedError());
      await cut.service.initialize();
      await cut.service.claimMasterTransfers(); // queued behind the start-up claim
      expect(await pendingIn(alice)).toHaveLength(1);
      await cut.service.dispose();

      const again = restart(server, alice);
      await again.service.initialize();
      const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
      expect((await again.service.decryptMessage(message)).text).toBe('survives a cut');
      expect(await pendingIn(alice)).toHaveLength(0);
    });

    /** The fake's client with the claimed pages rewritten on their way back. */
    const mangledClaims = (base: ReturnType<Server['apiFor']>, rewrite: (res: { data: { data?: { shares?: unknown[] } } }) => unknown) => ({
      ...base,
      async get(url: string) {
        const res = (await base.get(url)) as { data: { data?: { shares?: unknown[] } } };
        return url.startsWith('/e2e/keyshares') && (res.data.data?.shares?.length ?? 0) > 0 ? rewrite(res) : res;
      },
    }) as unknown as ReturnType<Server['apiFor']>;
    const withJunk = (res: { data: { data?: { shares?: unknown[] } } }) => {
      res.data.data!.shares = [null, 42, ...(res.data.data!.shares ?? [])];
      return res;
    };

    /** Alice was away while Bob wrote; returns what her next start needs. */
    async function bobWroteWhileAliceWasAway(text: string) {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.dispose();
      const { envelope } = await bob.service.encryptMessage('c1', alice.userId, text);
      const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
      return { server, alice, bob, message };
    }

    it('skips a malformed element of a claimed page and imports the rest of it', async () => {
      const { server, alice, message } = await bobWroteWhileAliceWasAway('next to junk');
      const warn = vi.spyOn(console, 'warn');
      try {
        const again = serviceOver(alice.userId, mangledClaims(server.apiFor(alice.userId), withJunk), {
          keyProvider: alice.keyProvider,
          vaultNamespace: alice.vaultNamespace,
        });
        await again.initialize();
        expect((await again.decryptMessage(message)).text).toBe('next to junk');
        expect(warn.mock.calls.flat().map(String).join('\n')).toMatch(/malformed key share/);
      } finally {
        warn.mockRestore();
      }
    });

    it('discards a share that names the deleted-account placeholder as its sender, without looking it up', async () => {
      const { server, alice, message } = await bobWroteWhileAliceWasAway('from an account now gone');
      const asPlaceholder = (res: { data: { data?: { shares?: unknown[] } } }) => {
        res.data.data!.shares = (res.data.data!.shares ?? []).map((s) => ({ ...(s as object), senderUserId: 'deleted:c1' }));
        return res;
      };
      const base = mangledClaims(server.apiFor(alice.userId), asPlaceholder);
      const asked: string[] = [];
      const recording = { ...base, async get(url: string) { asked.push(url); return base.get(url); } } as unknown as typeof base;
      const warn = vi.spyOn(console, 'warn');
      try {
        const again = serviceOver(alice.userId, recording, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
        await again.initialize();
        await flushQueue();
        // unusable for good: discarded (so it is acknowledged), never kept for a later run
        expect(warn.mock.calls.flat().map(String).join('\n')).toMatch(/discarding an unusable key share.*deleted account/s);
        expect(asked.some((url) => url.includes('deleted:'))).toBe(false);
        expect((await again.decryptMessage(message, { claimMissing: false })).failed).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ['a malformed element', withJunk, 1],
      ['no page at all', () => ({ data: {} }), 0],
    ])('writes a late answer with %s as far as it goes, and releases the kept connection', async (_what, rewrite, kept) => {
      const { server, alice, message } = await bobWroteWhileAliceWasAway('late and messy');
      const gate = holdingApi(
        mangledClaims(server.apiFor(alice.userId), rewrite),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const restarted = new E2EService(alice.userId, {
        api: gate.api as unknown as E2EServiceOptions['api'],
        keyProvider: alice.keyProvider,
        wasmInput: wasmBytes,
        vaultNamespace: alice.vaultNamespace,
        deviceListCacheMs: 0,
        teardownDeadlineMs: 50,
      });
      await restarted.initialize();
      await gate.held;
      await restarted.dispose();
      gate.release();

      const vault = (restarted as unknown as { vault: { lateDb: IDBDatabase | null } }).vault;
      await vi.waitFor(() => expect(vault.lateDb).toBeNull());
      expect(await pendingIn(alice)).toHaveLength(kept);
      if (kept) {
        const again = restart(server, alice);
        await again.service.initialize();
        expect((await again.service.decryptMessage(message)).text).toBe('late and messy');
      }
    });

    it('keeps a share whose session could not be stored (a full disk), and retries it at the next claim', async () => {
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('kept through a full disk');
      const tight = restart(server, alice);
      const tightVault = (tight.service as unknown as { vault: E2EVault }).vault;
      vi.spyOn(tightVault, 'putInboundGroupSession').mockRejectedValueOnce(
        new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      );
      await tight.service.initialize();
      await tight.service.claimMasterTransfers(); // queued behind the start-up claim
      expect((await pendingIn(alice)).map((p) => p.record.attempts)).toEqual([0]);
      // a later claim of the same start, the disk writable again, imports it
      await missOn(tight, bob.userId, ['cXVvdGE']);
      expect(await pendingIn(alice)).toHaveLength(0);
      expect((await tight.service.decryptMessage(message)).text).toBe('kept through a full disk');
      await tight.service.dispose();

      const again = restart(server, alice);
      await again.service.initialize();
      expect((await again.service.decryptMessage(message)).text).toBe('kept through a full disk');
    });

    it.each([
      ['a share from another sender, imported right after it (the account is written)', 'other-sender'],
      ['a reply to its sender (their pairwise session is written)', 'reply'],
    ])('a share whose session could not be stored still decrypts at the next start after %s', async (_label, later) => {
      // The disk refuses this one session for the whole start. The Olm decrypt
      // that read the share must not have moved the live state on, or the next
      // write of that state puts the message's one-time key (or message key)
      // out of reach, and the kept share is discarded as unusable later. Nor
      // may the later claim of this start take the session for imported from
      // a copy that only lived in memory, and drop the share.
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('kept through a whole start');
      const carol = makeParty(server, 'carol');
      await carol.service.initialize();
      await flushQueue();
      if (later === 'other-sender') await carol.service.encryptMessage('c-carol', alice.userId, 'read right after');

      const tight = restart(server, alice);
      const tightVault = (tight.service as unknown as { vault: E2EVault }).vault;
      const put = tightVault.putInboundGroupSession.bind(tightVault);
      const refused = sidOf(message.content);
      vi.spyOn(tightVault, 'putInboundGroupSession').mockImplementation((sessionId, record) =>
        sessionId === refused
          ? Promise.reject(new DOMException('The quota has been exceeded.', 'QuotaExceededError'))
          : put(sessionId, record)
      );
      await tight.service.initialize();
      await tight.service.claimMasterTransfers(); // queued behind the start-up claim
      if (later === 'reply') await tight.service.encryptMessage('c1', bob.userId, 'a reply');
      await missOn(tight, bob.userId, ['bGF0ZXI']); // one more claim of this start
      expect(await pendingIn(alice)).toHaveLength(1);
      await tight.service.dispose();

      const again = restart(server, alice);
      await again.service.initialize();
      expect((await again.service.decryptMessage(message)).text).toBe('kept through a whole start');
      expect(await pendingIn(alice)).toHaveLength(0);
    });

    /** Refuse to store one group session for the whole life of a service, as a full disk would. */
    const refuseToStore = (service: E2EService, sessionIds: string[]) => {
      const vault = (service as unknown as { vault: E2EVault }).vault;
      const put = vault.putInboundGroupSession.bind(vault);
      return vi.spyOn(vault, 'putInboundGroupSession').mockImplementation((sessionId, record) =>
        sessionIds.includes(sessionId)
          ? Promise.reject(new DOMException('The quota has been exceeded.', 'QuotaExceededError'))
          : put(sessionId, record)
      );
    };

    it('a share on an established pairwise session whose session could not be stored still decrypts after a reply', async () => {
      // Not a pre-key message: the session both devices already use. Its
      // message key must still be there when a reply writes that session.
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      const first = await bob.service.encryptMessage('c1', alice.userId, 'first');
      expect((await alice.service.decryptMessage({ id: 'm0', conversationId: 'c1', authorId: bob.userId, content: first.envelope })).text).toBe('first');
      const back = await alice.service.encryptMessage('c1', bob.userId, 'back');
      expect((await bob.service.decryptMessage({ id: 'm-back', conversationId: 'c1', authorId: alice.userId, content: back.envelope })).text).toBe('back');
      await alice.service.dispose();

      const { envelope } = await bob.service.encryptMessage('c2', alice.userId, 'on an established session');
      const share = server.shares.find((s) => s.recipientUserId === alice.userId && s.conversationId === 'c2');
      // a normal Olm message, not a pre-key one
      expect(parseE2EEnvelope(share!.body)).toMatchObject({ e: 'olm1', t: 1 });

      const tight = restart(server, alice);
      refuseToStore(tight.service, [sidOf(envelope)]);
      await tight.service.initialize();
      await tight.service.claimMasterTransfers(); // queued behind the start-up claim
      expect(await pendingIn(alice)).toHaveLength(1);
      await tight.service.encryptMessage('c-reply', bob.userId, 'a reply'); // writes that pairwise session
      await tight.service.dispose();

      const again = restart(server, alice);
      await again.service.initialize();
      const message = { id: 'm1', conversationId: 'c2', authorId: bob.userId, content: envelope };
      expect((await again.service.decryptMessage(message)).text).toBe('on an established session');
    });

    it('keeps the later shares of a sender behind one whose session could not be stored', async () => {
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('the earlier one');
      const later = await bob.service.encryptMessage('c2', alice.userId, 'the later one');

      const tight = restart(server, alice);
      refuseToStore(tight.service, [sidOf(message.content)]);
      await tight.service.initialize();
      await tight.service.claimMasterTransfers(); // queued behind the start-up claim
      // both kept, in order: the later one waits for the earlier one
      expect((await pendingIn(alice)).map((p) => p.record.share.conversationId)).toEqual(['c1', 'c2']);
      await tight.service.dispose();

      const again = restart(server, alice);
      await again.service.initialize();
      expect((await again.service.decryptMessage(message)).text).toBe('the earlier one');
      const laterMessage = { id: 'm2', conversationId: 'c2', authorId: bob.userId, content: later.envelope };
      expect((await again.service.decryptMessage(laterMessage)).text).toBe('the later one');
    });

    it('imports a kept share before a newer Olm message of its sender, so a call cannot ratchet past it', async () => {
      // Bob's share is kept: his devices could not be looked up at Alice's
      // start. Then they call. The signals ride the same pairwise session as
      // the share, and the socket brings them first: decrypted ahead of it,
      // they would leave the share's message only to vodozemac's skipped keys,
      // whose receiving chains (5) a few turns of signalling push out.
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('kept, then overtaken by a call');
      server.setDeviceListReadFailure(true);
      const again = restart(server, alice);
      await again.service.initialize();
      await again.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
      expect((await pendingIn(alice)).map((p) => p.record.attempts)).toEqual([0]);
      server.setDeviceListReadFailure(false);

      for (let turn = 0; turn < 6; turn++) {
        const signal = await bob.service.encryptToDevice(alice.userId, again.service.deviceId, `offer ${turn}`);
        expect(await again.service.decryptFromDevice(bob.userId, bob.service.deviceId, signal)).toBe(`offer ${turn}`);
        const answer = await again.service.encryptToDevice(bob.userId, bob.service.deviceId, `answer ${turn}`);
        expect(await bob.service.decryptFromDevice(alice.userId, again.service.deviceId, answer)).toBe(`answer ${turn}`);
      }

      expect((await again.service.decryptMessage(message)).text).toBe('kept, then overtaken by a call');
      expect(await pendingIn(alice)).toHaveLength(0);
    });

    it('costs a call signal no vault read when its sender device has no kept share', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      const vault = (alice.service as unknown as { vault: E2EVault }).vault;
      const scans = vi.spyOn(vault, 'listPendingShares');
      const offer = await bob.service.encryptToDevice(alice.userId, alice.service.deviceId, 'an offer');
      expect(await alice.service.decryptFromDevice(bob.userId, bob.service.deviceId, offer)).toBe('an offer');
      expect(scans).not.toHaveBeenCalled();
    });

    it('never takes a sender device for one without kept shares while one is kept, across writes and deletes', async () => {
      // Two shares of Bob's device are kept at Alice's start (his devices could
      // not be looked up), and the disk refuses the second one's session.
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('the first share');
      const second = await bob.service.encryptMessage('c2', alice.userId, 'the second share');
      server.setDeviceListReadFailure(true);
      const again = restart(server, alice);
      const refused = refuseToStore(again.service, [sidOf(second.envelope)]);
      await again.service.initialize();
      await again.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
      expect(await pendingIn(alice)).toHaveLength(2);
      server.setDeviceListReadFailure(false);

      const vault = (again.service as unknown as { vault: E2EVault }).vault;
      const scans = vi.spyOn(vault, 'listPendingShares');
      const signal = async (n: number) => {
        const sealed = await bob.service.encryptToDevice(alice.userId, again.service.deviceId, `signal ${n}`);
        expect(await again.service.decryptFromDevice(bob.userId, bob.service.deviceId, sealed)).toBe(`signal ${n}`);
        return scans.mock.calls.length;
      };
      // written by the start-up claim: the first signal looks, imports the first share, keeps the second
      expect(await signal(1)).toBe(1);
      expect(await pendingIn(alice)).toHaveLength(1);
      // one of the device's two shares deleted: the other still counts
      expect(await signal(2)).toBe(2);
      refused.mockRestore();
      expect(await signal(3)).toBe(3); // imports the second
      expect(await pendingIn(alice)).toHaveLength(0);
      // nothing kept any more: no read
      expect(await signal(4)).toBe(3);

      expect((await again.service.decryptMessage(message)).text).toBe('the first share');
      const secondMessage = { id: 'm2', conversationId: 'c2', authorId: bob.userId, content: second.envelope };
      expect((await again.service.decryptMessage(secondMessage)).text).toBe('the second share');
    });

    /** Bob seals a signal to Alice's restarted device; returns how often its kept shares were read so far. */
    const signalCounting = (
      bob: { userId: string; service: E2EService },
      alice: { userId: string },
      service: E2EService,
      scans: { mock: { calls: unknown[] } }
    ) => async (n: number) => {
      const sealed = await bob.service.encryptToDevice(alice.userId, service.deviceId, `signal ${n}`);
      expect(await service.decryptFromDevice(bob.userId, bob.service.deviceId, sealed)).toBe(`signal ${n}`);
      return scans.mock.calls.length;
    };

    it('keeps naming a kept share whose delete failed, so the next signal still looks for it', async () => {
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('imported, then not deleted');
      server.setDeviceListReadFailure(true);
      const again = restart(server, alice);
      await again.service.initialize();
      await again.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
      expect(await pendingIn(alice)).toHaveLength(1);
      server.setDeviceListReadFailure(false);

      const vault = (again.service as unknown as { vault: E2EVault }).vault;
      vi.spyOn(vault, 'deletePendingShare').mockRejectedValueOnce(
        new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      );
      const scans = vi.spyOn(vault, 'listPendingShares');
      const signal = signalCounting(bob, alice, again.service, scans);
      expect(await signal(1)).toBe(1); // imports the share; deleting the kept copy fails
      expect(await pendingIn(alice)).toHaveLength(1);
      expect(await signal(2)).toBe(2); // still named: looked for, and dropped now
      expect(await pendingIn(alice)).toHaveLength(0);
      expect((await again.service.decryptMessage(message)).text).toBe('imported, then not deleted');
    });

    it('corrects at its next listing an index that names a share the vault never kept', async () => {
      // A claimed page is noted before it is written, so a page whose write
      // failed is named all the same; the next listing takes it back.
      const { server, alice, bob } = await bobWroteWhileAliceWasAway('a page that never landed');
      const again = restart(server, alice);
      const vault = (again.service as unknown as { vault: E2EVault }).vault;
      vi.spyOn(vault, 'putPendingShares').mockRejectedValueOnce(
        new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      );
      await again.service.initialize();
      await again.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
      expect(await pendingIn(alice)).toHaveLength(0);

      const scans = vi.spyOn(vault, 'listPendingShares');
      const signal = signalCounting(bob, alice, again.service, scans);
      expect(await signal(1)).toBe(1); // named: looked for, nothing there
      expect(await signal(2)).toBe(1); // and no longer named
    });

    it('looks for a page an earlier service on the vault wrote late before the next signal of its sender', async () => {
      // Alice's claim is answered after the teardown deadline, while she has
      // already signed in again: the page is written raw by the old service,
      // after the new one listed what was kept.
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('written late by the old service');
      const gate = holdingApi(
        server.apiFor(alice.userId),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const old = new E2EService(alice.userId, {
        api: gate.api as unknown as E2EServiceOptions['api'],
        keyProvider: alice.keyProvider,
        wasmInput: wasmBytes,
        vaultNamespace: alice.vaultNamespace,
        deviceListCacheMs: 0,
        teardownDeadlineMs: 50,
      });
      await old.initialize();
      await gate.held;
      await old.dispose(); // the deadline passes with the answer still on its way

      const again = restart(server, alice);
      await again.service.initialize();
      await again.service.claimMasterTransfers(); // its start-up claim has listed (nothing kept)
      gate.release();
      await vi.waitFor(async () => expect(await pendingIn(alice)).toHaveLength(1));

      const sealed = await bob.service.encryptToDevice(alice.userId, again.service.deviceId, 'an offer');
      expect(await again.service.decryptFromDevice(bob.userId, bob.service.deviceId, sealed)).toBe('an offer');
      // imported ahead of the signal, not left for the signals to overtake
      expect(await pendingIn(alice)).toHaveLength(0);
      expect((await again.service.decryptMessage(message)).text).toBe('written late by the old service');
    });

    it('still decrypts a call signal when importing its sender’s kept shares first fails', async () => {
      const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('kept across a failed import');
      server.setDeviceListReadFailure(true);
      const again = restart(server, alice);
      await again.service.initialize();
      await again.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
      expect(await pendingIn(alice)).toHaveLength(1);
      server.setDeviceListReadFailure(false);

      const vault = (again.service as unknown as { vault: E2EVault }).vault;
      vi.spyOn(vault, 'listPendingShares').mockRejectedValueOnce(new Error('transient read failure'));
      const warn = vi.spyOn(console, 'warn');
      try {
        const offer = await bob.service.encryptToDevice(alice.userId, again.service.deviceId, 'an offer');
        expect(await again.service.decryptFromDevice(bob.userId, bob.service.deviceId, offer)).toBe('an offer');
        expect(warn.mock.calls.flat().map(String).join('\n')).toMatch(
          /could not import the kept key shares[\s\S]*transient read failure/
        );
      } finally {
        warn.mockRestore();
      }
      // the share stayed kept, and the next signal imports it
      expect(await pendingIn(alice)).toHaveLength(1);
      const next = await bob.service.encryptToDevice(alice.userId, again.service.deviceId, 'another');
      expect(await again.service.decryptFromDevice(bob.userId, bob.service.deviceId, next)).toBe('another');
      expect((await again.service.decryptMessage(message)).text).toBe('kept across a failed import');
    });

    it('drops a kept share once its session reached this device another way', async () => {
      const { server, alice, message } = await claimAnsweredAfterLogout({ aliceKnowsBob: false });
      const [kept] = await pendingIn(alice);
      const again = restart(server, alice);
      await again.service.initialize();
      expect((await again.service.decryptMessage(message)).text).toBe('sent while you were away');
      await again.service.dispose();

      // the same share turns up kept again (a copy left by a run that was cut short)
      const vault = new E2EVault(alice.userId, alice.keyProvider, alice.vaultNamespace);
      await vault.open();
      await vault.putPendingShare(kept.key, kept.record);
      vault.close();

      const warn = vi.spyOn(console, 'warn');
      try {
        const third = restart(server, alice);
        await third.service.initialize();
        await third.service.claimMasterTransfers();
        expect(await pendingIn(alice)).toHaveLength(0);
        // dropped for its session, not retried (its one-time key was spent)
        expect(warn.mock.calls.flat().map(String).join('\n')).not.toMatch(/discarding an unusable key share/);
      } finally {
        warn.mockRestore();
      }
    });

    it('tears down at the deadline when a claim hangs, and keeps what it had not imported', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.dispose();
      const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'sent before the hang');

      // the claim is answered, the look-up of Bob's devices never is
      const gate = holdingApi(server.apiFor(alice.userId), (verb, url) => verb === 'get' && url === `/e2e/devices/${bob.userId}`);
      const restarted = new E2EService(alice.userId, {
        api: gate.api as unknown as E2EServiceOptions['api'],
        keyProvider: alice.keyProvider,
        wasmInput: wasmBytes,
        vaultNamespace: alice.vaultNamespace,
        deviceListCacheMs: 0,
        teardownDeadlineMs: 50,
      });
      await restarted.initialize();
      await gate.held;

      await restarted.dispose(); // resolves at the deadline, the look-up still hanging
      expect((restarted as unknown as { tornDown: boolean }).tornDown).toBe(true);
      gate.release();

      const again = restart(server, alice);
      await again.service.initialize();
      const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
      expect((await again.service.decryptMessage(message)).text).toBe('sent before the hang');
    });

    it('writes a claim answer that arrives after the deadline, raw, for the next start', async () => {
      // The server leased the page when it answered; the teardown has run.
      // Written raw, the next start imports it at once instead of waiting for
      // the lease to pass, and acknowledges it then.
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.dispose();
      const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'answered after the deadline');

      const gate = holdingApi(
        server.apiFor(alice.userId),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const restarted = new E2EService(alice.userId, {
        api: gate.api as unknown as E2EServiceOptions['api'],
        keyProvider: alice.keyProvider,
        wasmInput: wasmBytes,
        vaultNamespace: alice.vaultNamespace,
        deviceListCacheMs: 0,
        teardownDeadlineMs: 50,
      });
      await restarted.initialize();
      await gate.held;
      expect(leasedFor(server, alice.userId)).toHaveLength(1); // leased, not deleted
      await restarted.dispose(); // the deadline passes with the answer still on its way
      expect((restarted as unknown as { tornDown: boolean }).tornDown).toBe(true);
      gate.release();
      await vi.waitFor(async () => expect(await pendingIn(alice)).toHaveLength(1));
      // the torn-down service asked the server nothing more
      expect(server.shareAcks).toHaveLength(0);

      const again = restart(server, alice);
      await again.service.initialize();
      const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
      expect((await again.service.decryptMessage(message)).text).toBe('answered after the deadline');
      expect(sharesFor(server, alice.userId)).toHaveLength(0); // acknowledged by the next start
    });

    it('refuses initialize() once disposed, while a claim still holds the teardown back', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.dispose();
      await bob.service.encryptMessage('c1', alice.userId, 'in the inbox');

      const gate = holdingApi(server.apiFor(alice.userId), (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'));
      const restarted = serviceOver(alice.userId, gate.api, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      await restarted.initialize();
      await gate.held;
      const tornDown = restarted.dispose();
      await expect(restarted.initialize()).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
      gate.release();
      await tornDown;
    });

    it('logs a teardown that fails after a claim, instead of leaving a rejection behind', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.dispose();
      await bob.service.encryptMessage('c1', alice.userId, 'in the inbox');

      const gate = holdingApi(server.apiFor(alice.userId), (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'));
      const restarted = serviceOver(alice.userId, gate.api, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      await restarted.initialize();
      await gate.held;
      const vault = (restarted as unknown as { vault: E2EVault }).vault;
      vi.spyOn(vault, 'close').mockImplementation(() => {
        throw new Error('close failed');
      });
      const error = vi.spyOn(console, 'error');
      try {
        const tornDown = restarted.dispose();
        gate.release();
        await expect(tornDown).resolves.toBeUndefined();
        expect(error.mock.calls.flat().map(String).join('\n')).toMatch(/teardown failed[\s\S]*close failed/);
      } finally {
        error.mockRestore();
      }
    });

    it('a service for the same account opens the vault only after the disposed one has torn down', async () => {
      // Signing back in within the teardown window: the disposed service may
      // still write what its claim imports, the account pickle among it. A
      // second service that loaded the account before that write and saved
      // its own after would bring back the one-time key the claim used.
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.fetchDeviceList(bob.userId, true); // Bob is known: his share imports without the network
      await alice.service.dispose();
      await bob.service.encryptMessage('c1', alice.userId, 'claimed at logout');
      const [share] = sharesFor(server, alice.userId);
      const prekey = parseE2EEnvelope(share.body) as { t: number; b: string };
      expect(prekey.t).toBe(0); // opens a session with one of Alice's one-time keys

      const gate = holdingApi(
        server.apiFor(alice.userId),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const first = serviceOver(alice.userId, gate.api, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      await first.initialize();
      await gate.held;
      const order: string[] = [];
      const tornDown = first.dispose().then(() => order.push('teardown'));

      // the same account signs in again on this page
      const second = restart(server, alice);
      const secondVault = (second.service as unknown as { vault: E2EVault }).vault;
      const load = secondVault.getAccountPickle.bind(secondVault);
      vi.spyOn(secondVault, 'getAccountPickle').mockImplementation(() => {
        order.push('account read');
        return load();
      });
      const starting = second.service.initialize();
      await new Promise((resolve) => setTimeout(resolve, 30));
      gate.release();
      await tornDown;
      await starting;
      await flushQueue();
      // the second read is the key upkeep's, checking the vault still holds the account this service read
      expect(order).toEqual(['teardown', 'account read', 'account read']);
      // the second service saves its account: the key the claim used stays spent
      await (second.service as unknown as { persistAccount(): Promise<void> }).persistAccount();
      await second.service.dispose();

      const third = restart(server, alice);
      await third.service.initialize();
      const account = (third.service as unknown as { account: EngineAccount }).account;
      const bobIdentity = server.deviceOf(bob.userId, bob.service.deviceId).curve25519Key;
      expect(() => account.createInboundSession(bobIdentity, prekey.b)).toThrow(/one-time key/);
    });

    it('pins a secure channel that a late claim imports for the account that claimed it, not the one signed in since', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      const carolId = `carol-${uniq}`;
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.fetchDeviceList(bob.userId, true);
      const channelId = `chan-late-${uniq}`;
      server.setChannelMembers(channelId, [bob.userId, alice.userId]);
      await alice.service.dispose();
      await bob.service.encryptChannelMessage(channelId, 'in a secure channel');

      const gate = holdingApi(
        server.apiFor(alice.userId),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const restarted = serviceOver(alice.userId, gate.api, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      activateSecurePins(alice.userId);
      try {
        await restarted.initialize();
        await gate.held;
        const tornDown = restarted.dispose();
        deactivateSecurePins(); // logout…
        activateSecurePins(carolId); // …and Carol signs in on the same page
        gate.release();
        await tornDown;
        expect(await pendingIn(alice)).toHaveLength(0); // the claim imported the channel's session
        expect(isPinnedSecure(channelId)).toBe(false);
        activateSecurePins(alice.userId);
        expect(isPinnedSecure(channelId)).toBe(true);
      } finally {
        deactivateSecurePins();
        forgetSecurePins(alice.userId);
        forgetSecurePins(carolId);
      }
    });

    it('recreates no pins of an account deleted while its late claim was still importing', async () => {
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      const bob = makeParty(server, 'bob');
      await alice.service.initialize();
      await bob.service.initialize();
      await flushQueue();
      await alice.service.fetchDeviceList(bob.userId, true);
      const channelId = `chan-deleted-${uniq}`;
      server.setChannelMembers(channelId, [bob.userId, alice.userId]);
      await alice.service.dispose();
      await bob.service.encryptChannelMessage(channelId, 'in a secure channel');

      const gate = holdingApi(
        server.apiFor(alice.userId),
        (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
        'response'
      );
      const restarted = serviceOver(alice.userId, gate.api, {
        keyProvider: alice.keyProvider,
        vaultNamespace: alice.vaultNamespace,
      });
      activateSecurePins(alice.userId);
      try {
        await restarted.initialize();
        await gate.held;
        const tornDown = restarted.dispose();
        deactivateSecurePins();
        forgetSecurePins(alice.userId); // the account is deleted, its claim still importing
        gate.release();
        await tornDown;
        // a later account under the same id starts with no pin of the old one
        activateSecurePins(alice.userId);
        expect(isPinnedSecure(channelId)).toBe(false);
      } finally {
        deactivateSecurePins();
        forgetSecurePins(alice.userId);
      }
    });

    describe('while that claim holds the teardown back, nothing else touches the vault or the network', () => {
      /** Every vault access from now on (see the backup test above for why withStore covers them). */
      const spyOnVaultAccesses = (service: E2EService) =>
        vi.spyOn(
          (service as unknown as { vault: E2EVault }).vault as unknown as {
            withStore: (...args: unknown[]) => Promise<unknown>;
          },
          'withStore'
        );

      /**
       * Alice knows Bob (pinned devices, a recorded list, a cached plaintext),
       * holds the account key, and was disposed while her start-up claim's
       * request was on its way: the vault is still open for that claim.
       */
      async function disposedWhileClaiming() {
        uniq++;
        const server = createFakeServer();
        const alice = makeParty(server, 'alice');
        const bob = makeParty(server, 'bob');
        await alice.service.initialize();
        await bob.service.initialize();
        await flushQueue();
        const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'hello');
        const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
        expect((await alice.service.decryptMessage(message)).text).toBe('hello');
        const signal = await bob.service.encryptToDevice(alice.userId, alice.service.deviceId, 'a call signal');
        await alice.service.dispose();

        const gate = holdingApi(server.apiFor(alice.userId), (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'));
        const restarted = serviceOver(alice.userId, gate.api, {
          keyProvider: alice.keyProvider,
          vaultNamespace: alice.vaultNamespace,
        });
        await restarted.initialize();
        await gate.held;
        const tornDown = restarted.dispose();
        expect((restarted as unknown as { tornDown: boolean }).tornDown).toBe(false);
        const accesses = spyOnVaultAccesses(restarted);
        const requests = gate.reads.length + gate.writes.length;
        return { restarted, bob, message, signal, gate, tornDown, accesses, requests };
      }

      type Window = Awaited<ReturnType<typeof disposedWhileClaiming>>;
      it.each<[string, (service: E2EService, w: Window) => Promise<unknown>]>([
        ['fetchDeviceList', (s, w) => s.fetchDeviceList(w.bob.userId, true)],
        ['fetchChannelDeviceLists', (s) => s.fetchChannelDeviceLists('ch-window')],
        ['deviceListStatus', (s, w) => s.deviceListStatus(w.bob.userId)],
        ['markDeviceVerified', (s, w) => s.markDeviceVerified(w.bob.userId, w.bob.service.deviceId)],
        ['markIdentityVerified', (s, w) => s.markIdentityVerified(w.bob.userId)],
        ['isAccountVerified', (s, w) => s.isAccountVerified(w.bob.userId)],
        ['listOwnDevices', (s) => s.listOwnDevices()],
        ['findLinkableDevice', (s) => s.findLinkableDevice('ABCD-EFGH')],
        ['perDeviceSafetyNumbers', (s, w) => s.perDeviceSafetyNumbers(w.bob.userId)],
        ['safetyNumber', (s, w) => s.safetyNumber(w.bob.userId)],
        ['accountSafetyNumber', (s, w) => s.accountSafetyNumber(w.bob.userId)],
        ['getCachedPlaintext', (s, w) => s.getCachedPlaintext(w.message.id, { scope: 'c1' })],
        ['searchDecrypted', (s) => s.searchDecrypted('c1', 'hello')],
        ['decryptMessage (its cache read)', (s, w) => s.decryptMessage(w.message)],
        ['decryptFromDevice (its sender check)', (s, w) => s.decryptFromDevice(w.bob.userId, w.bob.service.deviceId, w.signal)],
        ['backupMessageKeys (its check)', (s) => s.backupMessageKeys()],
        ['keyBackupInfo', (s) => s.keyBackupInfo()],
      ])('%s is refused before it reads or writes anything', async (_name, call) => {
        const w = await disposedWhileClaiming();
        const outcome = call(w.restarted, w);
        outcome.catch(() => undefined); // settled below
        // whatever the call would do, it has done by now (or is waiting on the queue)
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(w.accesses).not.toHaveBeenCalled();
        expect(w.gate.reads.length + w.gate.writes.length).toBe(w.requests);

        w.gate.release();
        await w.tornDown;
        await expect(outcome).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
      });

      it('stops a decrypt that waited on the claim: the claim imports, the decrypt writes nothing', async () => {
        uniq++;
        const server = createFakeServer();
        const aliceId = `alice-${uniq}`;
        const keyProvider = memoryKeyProvider();
        const vaultNamespace = `v${++vaultSeq}`;
        let armed = false;
        const gate = holdingApi(
          server.apiFor(aliceId),
          (verb, url) => armed && verb === 'get' && url.startsWith('/e2e/keyshares'),
          'response'
        );
        const alice = serviceOver(aliceId, gate.api, { keyProvider, vaultNamespace });
        const bob = makeParty(server, 'bob');
        await alice.initialize();
        await bob.service.initialize();
        await flushQueue();
        await alice.fetchDeviceList(bob.userId, true); // Bob is known: his share imports without the network
        const { envelope } = await bob.service.encryptMessage('c1', aliceId, 'imported by the claim');
        const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };

        armed = true;
        const decrypt = alice.decryptMessage(message); // misses, and claims
        decrypt.catch(() => undefined); // settled below
        await gate.held; // the server has answered, and deleted the share
        const tornDown = alice.dispose();
        const vault = (alice as unknown as { vault: E2EVault }).vault;
        const sessionWrites = vi.spyOn(vault, 'putInboundGroupSession');
        const plaintextWrites = vi.spyOn(vault, 'putPlaintext');
        const positionReads = vi.spyOn(vault, 'getMessagePosition');
        const positionWrites = vi.spyOn(vault, 'putMessagePosition');
        gate.release();

        await expect(decrypt).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
        await tornDown;
        // the claim stored the session it was handed (once), the decrypt nothing
        expect(sessionWrites).toHaveBeenCalledTimes(1);
        expect(plaintextWrites).not.toHaveBeenCalled();
        expect(positionReads).not.toHaveBeenCalled();
        expect(positionWrites).not.toHaveBeenCalled();

        // and the next start reads the message from what the claim stored
        const again = makeDevice(server, aliceId, { keyProvider, vaultNamespace });
        await again.service.initialize();
        expect((await again.service.decryptMessage(message)).text).toBe('imported by the claim');
      });

      it('does not look up an unknown sender for the claim after the dispose: the share waits for the next start', async () => {
        // Logout drops the tokens first, so this request would be a 401; after
        // a sign-in on the same page it would carry the next account's bearer.
        uniq++;
        const server = createFakeServer();
        const alice = makeParty(server, 'alice');
        const bob = makeParty(server, 'bob');
        await alice.service.initialize();
        await bob.service.initialize();
        await flushQueue();
        await alice.service.dispose();
        const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'from someone new');

        const gate = holdingApi(
          server.apiFor(alice.userId),
          (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
          'response'
        );
        const restarted = serviceOver(alice.userId, gate.api, {
          keyProvider: alice.keyProvider,
          vaultNamespace: alice.vaultNamespace,
        });
        await restarted.initialize();
        await gate.held;
        const tornDown = restarted.dispose(); // signed in still: the look-up would succeed
        const readsBefore = gate.reads.length;
        gate.release();
        await tornDown;

        expect(gate.reads.slice(readsBefore)).not.toContain(`GET /e2e/devices/${bob.userId}`);
        const kept = await pendingIn(alice);
        expect(kept.map((p) => p.record.attempts)).toEqual([0]);

        const again = restart(server, alice);
        await again.service.initialize();
        const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
        expect((await again.service.decryptMessage(message)).text).toBe('from someone new');
      });
    });

    describe('under a lease: a share is acknowledged only once this device is done with it (spec §12.3)', () => {
      /** The fake's client, every call recorded in order, query string included. */
      const recording = (base: ReturnType<Server['apiFor']>) => {
        const calls: string[] = [];
        const verb = (name: 'get' | 'put' | 'post' | 'delete') => async (url: string, body?: unknown) => {
          calls.push(`${name.toUpperCase()} ${url}`);
          return (base[name] as (url: string, body?: unknown) => Promise<unknown>)(url, body);
        };
        return { api: { get: verb('get'), put: verb('put'), post: verb('post'), delete: verb('delete') }, calls };
      };
      /** The claims and acknowledgements among recorded calls, in order. */
      const inboxCalls = (calls: string[]) =>
        calls.flatMap((c) =>
          c.startsWith('GET /e2e/keyshares?') ? ['claim'] : c === 'POST /e2e/keyshares/ack' ? ['ack'] : []
        );
      const over = (party: Party, api: unknown) =>
        serviceOver(party.userId, api, { keyProvider: party.keyProvider, vaultNamespace: party.vaultNamespace });
      const warned = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.flat().map(String).join('\n');

      it('asks for a lease, and acknowledges a share once its session is stored', async () => {
        const { server, alice, message } = await bobWroteWhileAliceWasAway('leased, imported, acknowledged');
        const [row] = sharesFor(server, alice.userId);
        const rec = recording(server.apiFor(alice.userId));
        const again = over(alice, rec.api);
        await again.initialize();
        await again.claimMasterTransfers(); // queued behind the start-up claim

        expect(rec.calls.find((c) => c.startsWith('GET /e2e/keyshares?'))).toMatch(/[?&]lease=1(&|$)/);
        expect(inboxCalls(rec.calls)).toEqual(['claim', 'ack']);
        expect(server.shareAcks).toEqual([{ userId: alice.userId, deviceId: again.deviceId, ids: [row.id], cleared: 1 }]);
        expect(sharesFor(server, alice.userId)).toHaveLength(0);
        expect((await again.decryptMessage(message)).text).toBe('leased, imported, acknowledged');
      });

      it('claims a share again once its lease has passed when the answer that held it was lost', async () => {
        const { server, alice, message } = await bobWroteWhileAliceWasAway('claimed again after its lease');
        const base = server.apiFor(alice.userId);
        let lose = true;
        const api = {
          ...base,
          async get(url: string) {
            const res = await base.get(url); // the server answered, and took the page…
            if (lose && url.startsWith('/e2e/keyshares?')) {
              lose = false;
              throw new Error('network error: the answer never arrived'); // …which never came back
            }
            return res;
          },
        };
        const again = over(alice, api);
        await again.initialize();
        await again.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
        expect(await pendingIn(alice)).toHaveLength(0); // nothing reached this device
        expect(leasedFor(server, alice.userId)).toHaveLength(1); // and the server still holds it

        server.expireLeases();
        expect((await again.decryptMessage(message)).text).toBe('claimed again after its lease');
        expect(sharesFor(server, alice.userId)).toHaveLength(0);
      });

      it.each([
        ['its sender cannot be looked up (rate limited)', 'look-up'],
        ['its session cannot be stored (a full disk)', 'storage'],
      ])('leaves a share in the inbox while %s, and acknowledges it once imported', async (_label, failure) => {
        const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('kept through a passing failure');
        const again = restart(server, alice);
        if (failure === 'look-up') server.setDeviceListReadFailure(true);
        else
          vi.spyOn((again.service as unknown as { vault: E2EVault }).vault, 'putInboundGroupSession').mockRejectedValueOnce(
            new DOMException('The quota has been exceeded.', 'QuotaExceededError')
          );
        await again.service.initialize();
        await again.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim

        expect((await pendingIn(alice)).map((p) => p.record.attempts)).toEqual([0]); // kept here…
        expect(sharesFor(server, alice.userId)).toHaveLength(1); // …and not acknowledged
        expect(server.shareAcks).toHaveLength(0);

        server.setDeviceListReadFailure(false);
        await missOn(again, bob.userId, ['cGFzc2luZw']); // the next claim imports it
        expect(await pendingIn(alice)).toHaveLength(0);
        expect(sharesFor(server, alice.userId)).toHaveLength(0);
        expect((await again.service.decryptMessage(message)).text).toBe('kept through a passing failure');
      });

      it('acknowledges a share handed out again after its session was imported, without counting it unusable', async () => {
        // What a lost acknowledgement leads to once the lease passes: the same
        // share, whose Olm message this device has already consumed.
        const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('imported once, handed out again');
        const [row] = sharesFor(server, alice.userId);
        const base = server.apiFor(alice.userId);
        let page: unknown = null;
        let replay = false;
        const api = {
          ...base,
          async get(url: string) {
            const res = await base.get(url);
            if (!url.startsWith('/e2e/keyshares?')) return res;
            const shares = (res as { data: { data: { shares: unknown[] } } }).data.data.shares;
            if (page === null && shares.length > 0) page = structuredClone(res);
            else if (replay && page !== null) {
              replay = false;
              return structuredClone(page);
            }
            return res;
          },
        };
        const again = over(alice, api);
        await again.initialize();
        await again.claimMasterTransfers(); // queued behind the start-up claim
        expect((await again.decryptMessage(message)).text).toBe('imported once, handed out again');

        const warn = vi.spyOn(console, 'warn');
        try {
          replay = true;
          await missOn({ service: again }, bob.userId, ['YWdhaW4']);
          expect(warned(warn)).not.toMatch(/discarding an unusable key share/);
        } finally {
          warn.mockRestore();
        }
        expect(server.shareAcks.map((a) => a.ids)).toEqual([[row.id], [row.id]]); // acknowledged again
        expect(await pendingIn(alice)).toHaveLength(0);
        // the session it carried is untouched
        expect((await again.decryptMessage(message)).text).toBe('imported once, handed out again');
        await again.dispose();
        const later = restart(server, alice);
        await later.service.initialize();
        expect((await later.service.decryptMessage(message)).text).toBe('imported once, handed out again');
      });

      it('sends an acknowledgement that never reached the server at the next start, before it claims', async () => {
        const { server, alice, message } = await bobWroteWhileAliceWasAway('acknowledged at the next start');
        const [row] = sharesFor(server, alice.userId);
        const flaky = failingOnce(server.apiFor(alice.userId), (verb, url) => verb === 'post' && url === '/e2e/keyshares/ack');
        flaky.arm();
        const first = over(alice, flaky.api);
        const warn = vi.spyOn(console, 'warn');
        try {
          await first.initialize();
          await first.claimMasterTransfers(); // queued behind the start-up claim
          await acksSent(first);
          expect(warned(warn)).toMatch(/could not acknowledge[\s\S]*503/);
        } finally {
          warn.mockRestore();
        }
        expect((await first.decryptMessage(message)).text).toBe('acknowledged at the next start');
        expect(server.shareAcks).toHaveLength(0);
        expect(leasedFor(server, alice.userId)).toHaveLength(1);
        await first.dispose();

        server.expireLeases(); // the next start comes after the lease passed
        const rec = recording(server.apiFor(alice.userId));
        const second = over(alice, rec.api);
        await second.initialize();
        await second.claimMasterTransfers(); // queued behind the start-up claim
        // issued first (the order the requests leave in; which one the server
        // handles first is not pinned: a share handed out again is recognised by its owed id)
        expect(inboxCalls(rec.calls)).toEqual(['ack', 'claim']);
        expect(server.shareAcks.map((a) => a.ids)).toEqual([[row.id]]);
        expect(sharesFor(server, alice.userId)).toHaveLength(0);
      });

      it('sends again, at the next claim of the same start, an acknowledgement whose answer was lost', async () => {
        const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('acknowledged, answer lost');
        const [row] = sharesFor(server, alice.userId);
        const base = server.apiFor(alice.userId);
        let lose = true;
        const rec = recording({
          ...base,
          async post(url: string, body?: Parameters<typeof base.post>[1]) {
            const res = await base.post(url, body); // the server took it…
            if (lose && url === '/e2e/keyshares/ack') {
              lose = false;
              throw new Error('network error: the answer never arrived'); // …and the answer was lost
            }
            return res;
          },
        });
        const again = over(alice, rec.api);
        await again.initialize();
        await again.claimMasterTransfers(); // queued behind the start-up claim
        expect((await again.decryptMessage(message)).text).toBe('acknowledged, answer lost');
        await acksSent(again); // the request whose answer was lost has settled

        rec.calls.length = 0;
        await missOn({ service: again }, bob.userId, ['YW5zd2Vy']);
        expect(inboxCalls(rec.calls)).toEqual(['ack', 'claim']);
        expect(server.shareAcks.map((a) => [a.ids, a.cleared])).toEqual([
          [[row.id], 1],
          [[row.id], 0], // the server had it already: counted nothing, and that settles it
        ]);
        // settled: the claim after that sends nothing more
        rec.calls.length = 0;
        await missOn({ service: again }, bob.userId, ['c2V0dGxlZA']);
        expect(inboxCalls(rec.calls)).toEqual(['claim']);
      });

      it('acknowledges nothing from a claim a logout overtook, and the next start sends its acknowledgement first', async () => {
        uniq++;
        const server = createFakeServer();
        const alice = makeParty(server, 'alice');
        const bob = makeParty(server, 'bob');
        await alice.service.initialize();
        await bob.service.initialize();
        await flushQueue();
        await alice.service.fetchDeviceList(bob.userId, true); // Bob is known: his share imports without the network
        await alice.service.dispose();
        const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'claimed at logout');
        const [row] = sharesFor(server, alice.userId);

        const gate = holdingApi(
          server.apiFor(alice.userId),
          (verb, url) => verb === 'get' && url.startsWith('/e2e/keyshares'),
          'response'
        );
        const restarted = over(alice, gate.api);
        await restarted.initialize();
        await gate.held;
        server.setLoggedOut(alice.userId, true); // logout: the tokens go first…
        const tornDown = restarted.dispose(); // …then the service
        const writesBefore = gate.writes.length;
        gate.release();
        await tornDown;
        server.setLoggedOut(alice.userId, false);

        // the claim imported the share and asked the server nothing more
        expect(gate.writes.slice(writesBefore)).toEqual([]);
        expect(await pendingIn(alice)).toHaveLength(0);
        expect(leasedFor(server, alice.userId)).toHaveLength(1);

        const rec = recording(server.apiFor(alice.userId));
        const again = over(alice, rec.api);
        await again.initialize();
        await again.claimMasterTransfers(); // queued behind the start-up claim
        // the acknowledgement is ISSUED first; the server may handle either request first
        expect(inboxCalls(rec.calls)).toEqual(['ack', 'claim']);
        expect(server.shareAcks.map((a) => a.ids)).toEqual([[row.id]]);
        expect(sharesFor(server, alice.userId)).toHaveLength(0);
        const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
        expect((await again.decryptMessage(message)).text).toBe('claimed at logout');
      });

      it('keeps a kept share’s refused look-ups counted when the server hands it out again, and acknowledges it when dropped', async () => {
        // Kept because its sender could not be checked, the share stays in the
        // inbox unacknowledged, and comes back at every claim after its lease:
        // that must neither reset its count nor import it a second time.
        const { server, alice, bob } = await claimAnsweredAfterLogout({ aliceKnowsBob: false });
        server.setDeviceListReadRefusal(true); // a definitive answer: 403
        for (let start = 1; start <= 5; start++) {
          server.expireLeases(); // each start comes after the lease passed
          const again = restart(server, alice);
          await again.service.initialize();
          await missOn(again, bob.userId, [`cmVkZWxpdmVyZWQ${start}`]); // another claim of the same start
          const kept = await pendingIn(alice);
          if (start < 5) {
            expect(kept.map((p) => p.record.attempts)).toEqual([start]);
            expect(sharesFor(server, alice.userId)).toHaveLength(1); // still there, unacknowledged
          } else {
            expect(kept).toHaveLength(0);
            expect(sharesFor(server, alice.userId)).toHaveLength(0); // dropped for good, so acknowledged
          }
          await again.service.dispose();
        }
        expect(server.shareAcks).toHaveLength(1);
      });

      it('drops unsent an acknowledgement owed for longer than the server keeps a share', async () => {
        const { server, alice } = await bobWroteWhileAliceWasAway('beside an old debt');
        const [row] = sharesFor(server, alice.userId);
        const swept = 'cmkeyshare-swept-long-ago';
        const vault = new E2EVault(alice.userId, alice.keyProvider, alice.vaultNamespace);
        await vault.open();
        vi.spyOn(Date, 'now').mockReturnValueOnce(Date.now() - E2E_LIMITS.KEYSHARE_MAX_AGE_MS - 60_000);
        await vault.putShareAck(swept);
        vault.close();

        const again = restart(server, alice);
        await again.service.initialize();
        await again.service.claimMasterTransfers(); // queued behind the start-up claim
        await acksSent(again.service);
        expect(server.shareAcks.map((a) => a.ids)).toEqual([[row.id]]);
        const reader = new E2EVault(alice.userId, alice.keyProvider, alice.vaultNamespace);
        await reader.open();
        try {
          expect(await reader.listShareAcks()).toEqual([]);
        } finally {
          reader.close();
        }
      });

      it('never acknowledges what a server without leases handed out (it deleted it on read)', async () => {
        const { server, alice, bob, message } = await bobWroteWhileAliceWasAway('from a server without leases');
        server.setLeasesSupported(false);
        server.setDeviceListReadFailure(true); // kept at first, imported by a later claim
        const rec = recording(server.apiFor(alice.userId));
        const again = over(alice, rec.api);
        await again.initialize();
        await again.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
        expect(await pendingIn(alice)).toHaveLength(1);
        server.setDeviceListReadFailure(false);
        await missOn({ service: again }, bob.userId, ['bm9sZWFzZQ']);

        expect((await again.decryptMessage(message)).text).toBe('from a server without leases');
        expect(rec.calls.find((c) => c.startsWith('GET /e2e/keyshares?'))).toMatch(/[?&]lease=1(&|$)/);
        expect(inboxCalls(rec.calls).filter((c) => c === 'ack')).toEqual([]);
      });

      it('gives the claim and the acknowledgement a deadline of their own', async () => {
        // The api sets none: a request hung on a dead connection would hold
        // the claim run, and the queue behind it, until the browser gave up.
        const { server, alice } = await bobWroteWhileAliceWasAway('on a deadline');
        const base = server.apiFor(alice.userId);
        const configs: Array<[string, unknown]> = [];
        const api = {
          ...base,
          async get(url: string, config?: unknown) {
            if (url.startsWith('/e2e/keyshares?')) configs.push(['claim', config]);
            return base.get(url);
          },
          async post(url: string, body?: Parameters<typeof base.post>[1], config?: unknown) {
            if (url === '/e2e/keyshares/ack') configs.push(['ack', config]);
            return base.post(url, body);
          },
        };
        const again = over(alice, api);
        await again.initialize();
        await again.claimMasterTransfers(); // queued behind the start-up claim
        await acksSent(again);
        // 15 s, the session refresh's deadline (services/session.ts REFRESH_TIMEOUT_MS)
        expect(configs).toEqual([
          ['claim', { timeout: 15_000 }],
          ['ack', { timeout: 15_000 }],
        ]);
      });

      it('notes the acknowledgement before it lets go of the kept copy: a run cut in between leaves the kept copy', async () => {
        // The other order, cut in between, leaves neither: nothing on this
        // device says the share is owed, and its server copy waits for its lease.
        const { server, alice, message } = await bobWroteWhileAliceWasAway('cut between the two');
        const cut = restart(server, alice);
        const cutVault = (cut.service as unknown as { vault: E2EVault }).vault;
        vi.spyOn(cutVault, 'putShareAck').mockRejectedValueOnce(new E2EVaultClosedError()); // the run stops right there
        await cut.service.initialize();
        await cut.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
        expect(await pendingIn(alice)).toHaveLength(1);
        await cut.service.dispose();

        // the next start settles the kept copy and acknowledges it, the lease still running
        const again = restart(server, alice);
        await again.service.initialize();
        await again.service.claimMasterTransfers(); // queued behind the start-up claim
        await acksSent(again.service);
        expect(leasedFor(server, alice.userId)).toHaveLength(0);
        expect(sharesFor(server, alice.userId)).toHaveLength(0);
        expect(await pendingIn(alice)).toHaveLength(0);
        expect((await again.service.decryptMessage(message)).text).toBe('cut between the two');
      });

      it('does not process again a share handed out again while its acknowledgement is owed', async () => {
        // Discarded as unusable, its acknowledgement refused for now (503):
        // after its lease the server hands it out again, and it must not be
        // kept, decrypted and discarded a second time.
        const { server, alice, bob } = await bobWroteWhileAliceWasAway('unusable');
        const [row] = sharesFor(server, alice.userId);
        const corrupted = mangledClaims(server.apiFor(alice.userId), (res) => {
          for (const share of res.data.data!.shares as Array<{ body: string }>) share.body = 'not an envelope';
          return res;
        });
        const api = {
          ...corrupted,
          async post(url: string, body?: Parameters<typeof corrupted.post>[1]) {
            if (url === '/e2e/keyshares/ack') {
              throw Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } });
            }
            return corrupted.post(url, body);
          },
        };
        const again = over(alice, api);
        const warn = vi.spyOn(console, 'warn');
        try {
          await again.initialize();
          await again.claimMasterTransfers(); // queued behind the start-up claim
          await acksSent(again);
          server.expireLeases();
          await missOn({ service: again }, bob.userId, ['b3dlZA']); // the next claim gets it again
          await acksSent(again);
          const discarded = warned(warn).match(/discarding an unusable key share/g) ?? [];
          expect(discarded).toHaveLength(1);
        } finally {
          warn.mockRestore();
        }
        expect(leasedFor(server, alice.userId).map((s) => s.id)).toEqual([row.id]); // handed out again, and leased
        expect(await pendingIn(alice)).toHaveLength(0);
      });

      describe('shares this device already holds do not starve newer ones', () => {
        // A share kept here unacknowledged (its sender cannot be looked up
        // yet) is handed out again, oldest first, after every lease: with
        // MAX_CLAIM_PAGES (20) pages of them ahead, a run never reached a
        // share stored after them.
        const GHOST = 'ghost-sender';
        const GHOST_DEVICE = 'ghostdeviceAAAAAAAAAA';

        /**
         * `n` shares from a sender whose device list cannot be read now, older
         * than anything else in Alice's inbox: kept in her vault as a claim
         * left them, and still on the server, unacknowledged.
         */
        async function heldShares(server: Server, party: Party, n: number) {
          const base = Date.parse('2026-01-01T00:00:00.000Z');
          const rows: StoredShare[] = Array.from({ length: n }, (_, i) => ({
            id: `cmheldshare${String(i).padStart(10, '0')}`,
            recipientUserId: party.userId,
            recipientDeviceId: [...server.users.get(party.userId)!.devices.keys()][0],
            senderUserId: GHOST,
            senderDeviceId: GHOST_DEVICE,
            conversationId: 'c-ghost',
            sessionId: 'Z2hvc3RzZXNzaW9u',
            body: buildE2EEnvelope(0, 'AAAA'),
            createdAt: new Date(base + i).toISOString(),
            leasedUntil: null,
          }));
          server.shares.unshift(...rows); // the oldest: served first
          const vault = new E2EVault(party.userId, party.keyProvider, party.vaultNamespace);
          await vault.open();
          try {
            await vault.putPendingShares(
              rows.map(({ recipientUserId: _u, recipientDeviceId: _d, leasedUntil: _l, ...share }) => ({
                key: `pks:${share.createdAt}|${share.id}`,
                record: { share, attempts: 0, receivedAt: Date.now(), leased: true },
              }))
            );
          } finally {
            vault.close();
          }
          return rows;
        }

        /** The fake's client, its claims counted. */
        const countingClaims = (base: ReturnType<Server['apiFor']>, rewrite?: (res: unknown) => unknown) => {
          let claims = 0;
          const api = {
            ...base,
            async get(url: string) {
              const res = await base.get(url);
              if (!url.startsWith('/e2e/keyshares?')) return res;
              claims++;
              return rewrite ? rewrite(res) : res;
            },
          };
          return { api, claims: () => claims };
        };

        it('reaches a share stored behind 2000 held ones in the same run', async () => {
          uniq++;
          const server = createFakeServer();
          const alice = makeParty(server, 'alice');
          const bob = makeParty(server, 'bob');
          await alice.service.initialize();
          await bob.service.initialize();
          await flushQueue();
          await alice.service.fetchDeviceList(bob.userId, true); // Bob is pinned: his share needs no look-up
          await alice.service.dispose();
          await heldShares(server, alice, 2000);
          const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'behind the held ones');
          server.setDeviceListReadFailure(true); // the held ones' sender stays out of reach

          const counted = countingClaims(server.apiFor(alice.userId));
          const again = over(alice, counted.api);
          await again.initialize();
          await again.claimMasterTransfers(); // queued behind the start-up claim
          expect(counted.claims()).toBe(21); // 20 pages of held shares, then Bob's

          // stored by that run: the decrypt claims nothing, even once the leases have passed
          server.expireLeases();
          const message = { id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope };
          expect((await again.decryptMessage(message)).text).toBe('behind the held ones');
          expect(counted.claims()).toBe(21);
          expect(await pendingIn(alice)).toHaveLength(2000); // still held, still unacknowledged
        });

        it('still stops a run: at 25 requests when every page is held already, at 20 pages of anything else', async () => {
          uniq++;
          const server = createFakeServer();
          const alice = makeParty(server, 'alice');
          await alice.service.initialize();
          await flushQueue();
          await alice.service.dispose();
          await heldShares(server, alice, 100);
          server.setDeviceListReadFailure(true);
          // a server that serves the same full page at every claim, whatever the lease says
          let page: unknown = null;
          const replaying = countingClaims(server.apiFor(alice.userId), (res) => {
            if (page === null) page = structuredClone(res);
            return structuredClone(page);
          });
          const again = over(alice, replaying.api);
          await again.initialize();
          await again.claimMasterTransfers(); // queued behind the start-up claim
          expect(replaying.claims()).toBe(25);
          await again.dispose();

          // a full page of what this device does not hold (here, junk) counts toward the 20
          const junk = countingClaims(server.apiFor(alice.userId), () => ({
            data: { success: true, data: { shares: Array.from({ length: 100 }, () => null), leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS } },
          }));
          const later = over(alice, junk.api);
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
          try {
            await later.initialize();
            await later.claimMasterTransfers(); // queued behind the start-up claim
          } finally {
            warn.mockRestore();
          }
          expect(junk.claims()).toBe(20);
        });
      });

      describe('owed acknowledgements in requests of a page each, a refusal for good settled', () => {
        /** Share ids of the shape the server takes back, in the order they are noted. */
        const owedIds = (n: number) => Array.from({ length: n }, (_, i) => `cmowedshare${String(i).padStart(10, '0')}`);
        /** Note `ids` as owed in a party's vault, one millisecond apart, oldest first. */
        const oweIn = async (party: Party, ids: string[]) => {
          const vault = new E2EVault(party.userId, party.keyProvider, party.vaultNamespace);
          await vault.open();
          const start = Date.now() - ids.length;
          const now = vi.spyOn(Date, 'now');
          try {
            for (const [i, id] of ids.entries()) {
              now.mockReturnValue(start + i);
              await vault.putShareAck(id);
            }
          } finally {
            now.mockRestore();
            vault.close();
          }
        };
        const owedIn = async (party: Party) => {
          const vault = new E2EVault(party.userId, party.keyProvider, party.vaultNamespace);
          await vault.open();
          try {
            return (await vault.listShareAcks()).map((a) => a.id).sort();
          } finally {
            vault.close();
          }
        };
        /** An axios-shaped failure: an answer with `status`, or none at all. */
        const failure = (status: number | null) =>
          status === null
            ? Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })
            : Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

        /**
         * Alice, registered and away, owes `owed` acknowledgements; she restarts
         * over a client whose acknowledgement requests are recorded, and whose
         * first one fails as `first` says (null: it is not failed).
         */
        async function aliceOwing(owed: string[], first: number | null | undefined) {
          uniq++;
          const server = createFakeServer();
          const alice = makeParty(server, 'alice');
          await alice.service.initialize();
          await flushQueue();
          await alice.service.dispose();
          await oweIn(alice, owed);
          const base = server.apiFor(alice.userId);
          const sent: string[][] = [];
          let failNext = first !== undefined;
          const api = {
            ...base,
            async post(url: string, body?: Parameters<typeof base.post>[1]) {
              if (url !== '/e2e/keyshares/ack') return base.post(url, body);
              sent.push([...(body as KeyShareAckBody).ids]);
              if (failNext) {
                failNext = false;
                throw failure(first ?? null);
              }
              return base.post(url, body);
            },
          };
          const again = over(alice, api);
          await again.initialize();
          await again.claimMasterTransfers(); // queued behind the start-up claim
          await acksSent(again);
          return { server, alice, again, sent };
        }

        it('sends them oldest first, a page of KEYSHARE_ACK_MAX (100) ids per request', async () => {
          const owed = owedIds(250);
          const { alice, sent } = await aliceOwing(owed, undefined);
          expect(sent.map((ids) => ids.length)).toEqual([100, 100, 50]);
          expect(sent.flat()).toEqual(owed);
          expect(await owedIn(alice)).toEqual([]);
        });

        it.each([400, 403, 404])('drops a request refused with %i for good, warns once without ids, and sends the rest', async (status) => {
          const owed = owedIds(150);
          const warn = vi.spyOn(console, 'warn');
          try {
            const { alice, again, sent } = await aliceOwing(owed, status);
            expect(sent).toEqual([owed.slice(0, 100), owed.slice(100)]); // the refusal holds nothing back
            expect(await owedIn(alice)).toEqual([]);
            const refusals = warn.mock.calls.map((c) => c.map(String).join(' ')).filter((w) => w.includes('for good'));
            expect(refusals).toHaveLength(1);
            expect(refusals[0]).toContain(String(status));
            expect(owed.some((id) => refusals[0].includes(id))).toBe(false);

            // settled: the next run sends nothing more for them
            sent.length = 0;
            await missOn({ service: again }, 'bob-nobody', ['cmVmdXNlZA']);
            await acksSent(again);
            expect(sent).toEqual([]);
          } finally {
            warn.mockRestore();
          }
        });

        describe('at most 4000 owed, the oldest dropped beyond', () => {
          // Two full claim runs' worth (2 x 20 pages of 100): the run in
          // progress and one before it whose acknowledgements all failed.
          const CAP = 4000;
          /** The fake's client with every acknowledgement refused for now (503): nothing is settled. */
          const acksDown = (base: ReturnType<Server['apiFor']>) => ({
            ...base,
            async post(url: string, body?: Parameters<typeof base.post>[1]) {
              if (url === '/e2e/keyshares/ack') throw failure(503);
              return base.post(url, body);
            },
          });

          it('drops the oldest of what the vault holds beyond the cap when a run reads it', async () => {
            const { server, alice } = await bobWroteWhileAliceWasAway('beside a long debt');
            const owed = owedIds(CAP + 5);
            await oweIn(alice, owed);
            const warn = vi.spyOn(console, 'warn');
            try {
              const again = over(alice, acksDown(server.apiFor(alice.userId)));
              await again.initialize();
              await again.claimMasterTransfers(); // queued behind the start-up claim
              await acksSent(again);
              expect(warned(warn)).toMatch(/dropping the 5 oldest owed key-share acknowledgement/);
            } finally {
              warn.mockRestore();
            }
            const [row] = sharesFor(server, alice.userId); // imported by that run, its acknowledgement owed too
            expect(await owedIn(alice)).toEqual([...owed.slice(6), row.id].sort());
          });

                    it('drops the ones noted first, whatever order their ids sort in', async () => {
            const { server, alice } = await bobWroteWhileAliceWasAway('ids against the age order');
            // noted in descending id order: the vault lists them by id, so the
            // oldest are the LAST it lists, and only the age sort finds them
            const owed = owedIds(CAP + 5).reverse();
            await oweIn(alice, owed);
            const again = over(alice, acksDown(server.apiFor(alice.userId)));
            await again.initialize();
            await again.claimMasterTransfers(); // queued behind the start-up claim
            await acksSent(again);
            const [row] = sharesFor(server, alice.userId);
            // 5 beyond the cap, plus the imported share's own: the 6 noted first are gone
            expect(await owedIn(alice)).toEqual([...owed.slice(6), row.id].sort());
          });

          it('drops the oldest when a run settles one more share at the cap', async () => {
            const { server, alice } = await bobWroteWhileAliceWasAway('one more at the cap');
            const owed = owedIds(CAP);
            await oweIn(alice, owed);
            const [row] = sharesFor(server, alice.userId);
            const again = over(alice, acksDown(server.apiFor(alice.userId)));
            await again.initialize();
            await again.claimMasterTransfers(); // queued behind the start-up claim
            await acksSent(again);
            // the newest is kept, the oldest made room for it
            expect(await owedIn(alice)).toEqual([...owed.slice(1), row.id].sort());
          });
        });

        it.each([429, 500, 503, null])('keeps every id owed when a request fails with %s, and sends them all again later', async (status) => {
          const owed = owedIds(150);
          const { alice, again, sent } = await aliceOwing(owed, status);
          expect(sent).toEqual([owed.slice(0, 100)]); // stopped there: the next run sends them
          expect(await owedIn(alice)).toEqual(owed);

          sent.length = 0;
          await missOn({ service: again }, 'bob-nobody', ['YWdhaW4']);
          await acksSent(again);
          expect(sent).toEqual([owed.slice(0, 100), owed.slice(100)]);
          expect(await owedIn(alice)).toEqual([]);
        });
      });

      describe('a claim whose answer was lost claims again once its lease has passed', () => {
        // The server may have leased the page of a claim whose answer never
        // came back: no claim gets those shares until the lease passes, and
        // nothing else would claim again before the next decrypt miss or start.
        const AFTER_LEASE = E2E_LIMITS.KEYSHARE_LEASE_MS + 5_000;
        /** What axios throws when no answer arrives: no `response`. */
        const networkError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });
        const timedOut = () => Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
        /** An answer, if a refusal: what axios throws for an HTTP error status. */
        const refused = () => Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } });
        const queueFree = (service: E2EService) =>
          (service as unknown as { enqueue<T>(fn: () => Promise<T>): Promise<T> }).enqueue(async () => undefined);

        /**
         * Alice was away while Bob wrote. She restarts over a client whose
         * claims the server answers (and leases) but which fail with `failure`
         * while `failing` says so; every claim sent is counted.
         */
        async function claimsFailing(text: string, failure: () => Error, failing: (n: number) => boolean) {
          const { server, alice, bob, message } = await bobWroteWhileAliceWasAway(text);
          const base = server.apiFor(alice.userId);
          const claims: number[] = [];
          const api = {
            ...base,
            async get(url: string) {
              const res = await base.get(url);
              if (!url.startsWith('/e2e/keyshares?')) return res;
              claims.push(claims.length + 1);
              if (failing(claims.length)) throw failure();
              return res;
            },
          };
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
          const again = over(alice, api);
          await again.initialize();
          await queueFree(again); // the start-up claim has run
          return { server, alice, bob, message, again, claims };
        }

        /** Move the clock on, then let whatever that queued run. */
        const after = async (service: E2EService, ms: number) => {
          vi.advanceTimersByTime(ms);
          await queueFree(service);
        };

        afterEach(() => {
          vi.useRealTimers();
        });

        it.each([
          ['no answer at all (a network error)', networkError],
          ['no answer within its deadline', timedOut],
        ])('claims once more after %s, once the lease has passed, and imports the share', async (_label, failure) => {
          const { server, alice, message, again, claims } = await claimsFailing('claimed after the lease', failure, (n) => n === 1);
          expect(claims).toHaveLength(1);
          expect(leasedFor(server, alice.userId)).toHaveLength(1); // the server leased what never arrived

          await after(again, AFTER_LEASE - 1);
          expect(claims).toHaveLength(1); // not within the lease, which would hand out nothing
          await after(again, 1);
          expect(claims).toHaveLength(2);
          expect((await again.decryptMessage(message)).text).toBe('claimed after the lease');
          await acksSent(again);
          expect(sharesFor(server, alice.userId)).toHaveLength(0);

          await after(again, 10 * AFTER_LEASE);
          expect(claims).toHaveLength(2); // once
          expect(vi.getTimerCount()).toBe(0);
        });

        it('does not claim again after an answer, even a refusal', async () => {
          const { again, claims } = await claimsFailing('refused, not lost', refused, (n) => n === 1);
          expect(claims).toHaveLength(1);
          expect(vi.getTimerCount()).toBe(0);
          await after(again, 10 * AFTER_LEASE);
          expect(claims).toHaveLength(1);
        });

        it('is cleared by a dispose', async () => {
          const { again, claims } = await claimsFailing('disposed meanwhile', networkError, (n) => n === 1);
          expect(vi.getTimerCount()).toBe(1);
          await again.dispose();
          expect(vi.getTimerCount()).toBe(0);
          await after(again, 10 * AFTER_LEASE).catch(() => undefined); // the queue refuses work now
          expect(claims).toHaveLength(1);
        });

        it('stops after three in a row while no answer comes, and starts again after an answered claim', async () => {
          let offline = true;
          const { bob, again, claims } = await claimsFailing('offline for a while', networkError, () => offline);
          for (let i = 0; i < 10; i++) await after(again, AFTER_LEASE);
          expect(claims).toHaveLength(1 + 3); // the start-up claim, then three timed ones
          expect(vi.getTimerCount()).toBe(0);

          // back online: a decrypt miss is answered, and a later lost answer is retried again
          offline = false;
          const miss = { id: 'mx', conversationId: 'c1', authorId: bob.userId, content: buildMegolmEnvelope('b25saW5l', 'Y2lwaGVy') };
          expect((await again.decryptMessage(miss)).failed).toBe(true);
          expect(claims).toHaveLength(5);
          offline = true;
          await after(again, 20_000); // past the decrypt-miss throttle of that session
          expect((await again.decryptMessage(miss)).failed).toBe(true);
          expect(claims).toHaveLength(6);
                    await after(again, AFTER_LEASE);
          expect(claims).toHaveLength(7);
        });

        /**
         * Alice restarts over a client whose claims the test scripts: in 'pair'
         * mode the first claim of a run is answered with a full page (so the
         * run goes on) and the second loses its answer; in 'answered' mode
         * every claim is answered with an empty page.
         */
        async function scriptedClaims() {
          const { server, alice, bob } = await bobWroteWhileAliceWasAway('scripted claims');
          const base = server.apiFor(alice.userId);
          const state = { mode: 'pair' as 'pair' | 'answered', claims: 0, inRun: 0 };
          const fullPage = { data: { data: { shares: Array.from({ length: E2E_LIMITS.KEYSHARE_CLAIM_MAX }, () => null), leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS } } };
          const emptyPage = { data: { data: { shares: [], leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS } } };
          const api = {
            ...base,
            async get(url: string) {
              if (!url.startsWith('/e2e/keyshares?')) return base.get(url);
              state.claims++;
              if (state.mode === 'answered') return emptyPage;
              state.inRun++;
              if (state.inRun === 1) return fullPage;
              state.inRun = 0;
              throw networkError();
            },
          };
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
          const again = over(alice, api);
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); // the page's malformed elements
          await again.initialize();
          await queueFree(again); // the start-up claim has run: its second claim lost its answer
          return { alice, bob, again, state, warn };
        }

        it('counts runs, not claims: a run whose first claim is answered and second is lost leaves the count', async () => {
          const { again, state, warn } = await scriptedClaims();
          try {
            expect(state.claims).toBe(2);
            expect(vi.getTimerCount()).toBe(1); // run 1
            await after(again, AFTER_LEASE);
            expect(state.claims).toBe(4);
            expect(vi.getTimerCount()).toBe(1); // run 2
            await after(again, AFTER_LEASE);
            expect(state.claims).toBe(6);
            expect(vi.getTimerCount()).toBe(1); // run 3: the last timer
            await after(again, AFTER_LEASE);
            expect(state.claims).toBe(8);
            expect(vi.getTimerCount()).toBe(0); // run 4: three in a row, none armed
            await after(again, 10 * AFTER_LEASE);
            expect(state.claims).toBe(8);
          } finally {
            warn.mockRestore();
          }
        });

        it('starts the count again after a run that ends with no lost claim', async () => {
          const { alice, bob, again, state, warn } = await scriptedClaims();
          try {
            for (let i = 0; i < 4; i++) await after(again, AFTER_LEASE);
            expect(vi.getTimerCount()).toBe(0); // the limit is reached
            state.mode = 'answered';
            const miss = { id: 'mr', conversationId: 'c1', authorId: bob.userId, content: buildMegolmEnvelope('cmVzZXQ', 'Y2lwaGVy') };
            expect((await again.decryptMessage(miss)).failed).toBe(true); // a run with no lost claim
            expect(vi.getTimerCount()).toBe(0);
            state.mode = 'pair';
            state.inRun = 0;
            await after(again, 20_000); // past the decrypt-miss throttle
            expect((await again.decryptMessage(miss)).failed).toBe(true);
            expect(vi.getTimerCount()).toBe(1); // armed again: the count began at zero
          } finally {
            warn.mockRestore();
          }
          void alice;
        });

        it('arms nothing and counts nothing for an answer lost while the device is offline', async () => {
          const nav = { onLine: false };
          vi.stubGlobal('navigator', nav);
          const { bob, again, state, warn } = await scriptedClaims();
          const retries = () => (again as unknown as { lostClaimRetries: number }).lostClaimRetries;
          try {
            expect(state.claims).toBe(2); // the start-up run lost its second answer
            expect(vi.getTimerCount()).toBe(0);
            expect(retries()).toBe(0);

            // online again: a lost answer arms the timer and counts
            nav.onLine = true;
            state.inRun = 0;
            const miss = { id: 'mo', conversationId: 'c1', authorId: bob.userId, content: buildMegolmEnvelope('b2ZmbGluZQ', 'Y2lwaGVy') };
            expect((await again.decryptMessage(miss)).failed).toBe(true);
            expect(vi.getTimerCount()).toBe(1);
            expect(retries()).toBe(1);
          } finally {
            warn.mockRestore();
            vi.unstubAllGlobals();
          }
        });

      });


      describe('acknowledgements are sent beside the claims, never waited for', () => {
        const ACK = 'POST /e2e/keyshares/ack';
        /** `promise`'s value, or 'still pending' when it has not settled within a short wait. */
        const settledSoon = <T,>(promise: Promise<T>, ms = 1_000) =>
          Promise.race([promise, new Promise<'still pending'>((resolve) => setTimeout(() => resolve('still pending'), ms))]);
        /** The serial queue, free once every task queued before this one has run. */
        const queueFree = (service: E2EService) =>
          (service as unknown as { enqueue<T>(fn: () => Promise<T>): Promise<T> }).enqueue(async () => 'free');
        /** The acknowledgements owed in a party's vault, read over a connection of its own. */
        const owedIn = async (party: Party) => {
          const vault = new E2EVault(party.userId, party.keyProvider, party.vaultNamespace);
          await vault.open();
          try {
            return (await vault.listShareAcks()).map((a) => a.id).sort();
          } finally {
            vault.close();
          }
        };

        it('lets the claim run and a decrypt of a session it stored finish while the acknowledgement is held open', async () => {
          const { server, alice, message } = await bobWroteWhileAliceWasAway('not behind an acknowledgement');
          const gate = holdingApi(server.apiFor(alice.userId), (verb, url) => verb === 'post' && url === '/e2e/keyshares/ack');
          const again = over(alice, gate.api);
          await again.initialize();
          await gate.held; // the start-up claim stored the session; its acknowledgement does not come back

          // the run that sent it is over: the queue is free…
          expect(await settledSoon(queueFree(again))).toBe('free');
          // …and a message under the session it stored decrypts
          expect(await settledSoon(again.decryptMessage(message))).toEqual({ text: 'not behind an acknowledgement' });
          gate.release();
          await acksSent(again);
          expect(server.shareAcks).toHaveLength(1);
          expect(await owedIn(alice)).toEqual([]);
        });

        it('starts no second request while one is held, and sends what a later run settled once it is answered', async () => {
          const { server, alice, bob } = await bobWroteWhileAliceWasAway('first');
          const [first] = sharesFor(server, alice.userId);
          const gate = holdingApi(server.apiFor(alice.userId), (verb, url) => verb === 'post' && url === '/e2e/keyshares/ack');
          const again = over(alice, gate.api);
          await again.initialize();
          await gate.held;

          // a second run, while the first acknowledgement is held, settles another share
          const { envelope } = await bob.service.encryptMessage('c2', alice.userId, 'second');
          const second = sharesFor(server, alice.userId).find((s) => s.id !== first.id)!;
          const decrypt = again.decryptMessage({ id: 'm2', conversationId: 'c2', authorId: bob.userId, content: envelope });
          expect(await settledSoon(decrypt)).toEqual({ text: 'second' });
          expect(gate.writes.filter((w) => w === ACK)).toHaveLength(1); // the held one only

          gate.release();
          await acksSent(again);
          // one after the other: the second only once the first was answered
          expect(server.shareAcks.map((a) => a.ids)).toEqual([[first.id], [second.id]]);
          expect(gate.writes.filter((w) => w === ACK)).toHaveLength(2);
          expect(await owedIn(alice)).toEqual([]);
        });

        it('a dispose while an acknowledgement is held leaves every owed one in the vault and sends nothing more', async () => {
          const { server, alice, bob } = await bobWroteWhileAliceWasAway('first');
          const [first] = sharesFor(server, alice.userId);
          // the server takes the request, and its answer is still on its way at the dispose
          const gate = holdingApi(
            server.apiFor(alice.userId),
            (verb, url) => verb === 'post' && url === '/e2e/keyshares/ack',
            'response'
          );
          const again = over(alice, gate.api);
          await again.initialize();
          await gate.held;
          const { envelope } = await bob.service.encryptMessage('c2', alice.userId, 'second');
          const second = sharesFor(server, alice.userId).find((s) => s.id !== first.id)!;
          expect(await settledSoon(again.decryptMessage({ id: 'm2', conversationId: 'c2', authorId: bob.userId, content: envelope })))
            .toEqual({ text: 'second' });

          await again.dispose();
          const writesAtDispose = gate.writes.length;
          gate.release();
          await acksSent(again);

          expect(gate.writes.slice(writesAtDispose)).toEqual([]); // nothing more went out
          // the answer that came back after the dispose confirmed nothing on this device
          expect(await owedIn(alice)).toEqual([first.id, second.id].sort());

          // the next start sends both; the server had the first one already
          const later = restart(server, alice);
          await later.service.initialize();
          await later.service.claimMasterTransfers(); // queued behind the start-up claim
          await acksSent(later.service);
          expect(server.shareAcks.map((a) => [a.ids, a.cleared])).toEqual([
            [[first.id], 1],
            [[first.id, second.id].sort(), 1],
          ]);
          expect(await owedIn(alice)).toEqual([]);
        });
      });
    });
  });

  describe('the message-key backup pass', () => {
    type Internals = {
      vault: E2EVault;
      enqueue<T>(fn: () => Promise<T>): Promise<T>;
      importInboundGroupSession(
        key: string,
        meta: { sessionId: string; conversationId: string; senderUserId: string; senderDeviceId: string }
      ): Promise<boolean>;
    };
    const internalsOf = (service: E2EService) => service as unknown as Internals;

    it('reads the sessions in one transaction, and does not wait on the queue when nothing is pending', async () => {
      // It runs at every start; a wait behind the queue holds up the first
      // send or decrypt, and one transaction per session made that wait long.
      uniq++;
      const server = createFakeServer();
      const alice = makeParty(server, 'alice');
      await alice.service.initialize();
      await flushQueue();

      // a few hundred sessions, every one of them already backed up
      const vault = new E2EVault(alice.userId, alice.keyProvider, alice.vaultNamespace);
      await vault.open();
      const ids = Array.from({ length: 300 }, (_, i) => `session-${i}`);
      for (const sessionId of ids) {
        await vault.putInboundGroupSession(sessionId, {
          pickle: 'not read when nothing is pending',
          sessionId,
          conversationId: 'c1',
          senderUserId: 'peer',
          senderDeviceId: 'peer-device',
        });
      }
      await vault.addBackedUpSessionIds(ids);
      vault.close();

      const internals = internalsOf(alice.service);
      let unblock: (() => void) | undefined;
      const blocker = internals.enqueue(() => new Promise<void>((resolve) => (unblock = resolve)));
      // the blocker is running (its start read the owner token): only the pass is counted below
      await vi.waitFor(() => expect(unblock).toBeDefined());
      const db = (internals.vault as unknown as { db: IDBDatabase }).db;
      const transaction = vi.spyOn(db, 'transaction');
      try {
        let stored: number | undefined;
        void alice.service.backupMessageKeys().then((n) => (stored = n));
        await vi.waitFor(() => expect(stored).toBe(0));
        expect(transaction.mock.calls.length).toBeLessThanOrEqual(2);
      } finally {
        transaction.mockRestore();
        unblock?.();
        await blocker;
      }
    });

    it('a master-key replacement during a backup pass waits for it instead of freeing the key it seals with', async () => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      // the first upload of the pass is held: a second batch is still to seal
      const gate = holdingApi(server.apiFor(userId), (verb, url) => verb === 'post' && url === '/e2e/message-keys');
      const service = serviceOver(userId, gate.api);
      await service.initialize();
      await flushQueue();
      const recoveryKey = await service.createKeyBackup();

      const internals = internalsOf(service);
      const count = E2E_LIMITS.MESSAGE_KEY_BATCH_MAX + 1;
      for (let i = 0; i < count; i++) {
        const outbound = new EngineGroupSession();
        await internals.importInboundGroupSession(outbound.sessionKey(), {
          sessionId: outbound.sessionId(),
          conversationId: 'c1',
          senderUserId: 'peer',
          senderDeviceId: 'peer-device',
        });
        outbound.free();
      }

      // creating the backup read it once already; only the restore's reads count
      const backupReads = () => gate.reads.filter((r) => r === 'GET /e2e/backup').length;
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      try {
        const backup = service.backupMessageKeys();
        await gate.held;
        const readsBefore = backupReads();
        // restoring the account key replaces (and frees) the one the pass holds
        const restore = service.restoreKeyBackup(recoveryKey);
        // a restore free to start would have sent its first request by now
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(backupReads()).toBe(readsBefore);
        gate.release();

        await expect(backup).resolves.toBe(count);
        await expect(restore).resolves.toBeUndefined();
        expect(server.messageKeys).toHaveLength(count);
        const logged = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
        expect(logged).not.toMatch(/null pointer/);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });

    /** A first device holding the account key, `count` sessions backed up, and the recovery key. */
    async function backedUpAccount(count: number) {
      uniq++;
      const server = createFakeServer();
      const phone = makeParty(server, 'alice');
      await phone.service.initialize();
      await flushQueue();
      const recoveryKey = await phone.service.createKeyBackup();
      const internals = internalsOf(phone.service);
      for (let i = 0; i < count; i++) {
        const outbound = new EngineGroupSession();
        await internals.importInboundGroupSession(outbound.sessionKey(), {
          sessionId: outbound.sessionId(),
          conversationId: 'c1',
          senderUserId: 'peer',
          senderDeviceId: 'peer-device',
        });
        outbound.free();
      }
      expect(await phone.service.backupMessageKeys()).toBe(count);
      return { server, phone, recoveryKey };
    }

    /** The fake's client, recording every history page it is asked for (full URL). */
    const recordingPages = (base: ReturnType<Server['apiFor']>, urls: string[]) => ({
      ...base,
      async get(url: string) {
        if (url.startsWith('/e2e/message-keys')) urls.push(url);
        return base.get(url);
      },
    });
    /** Read a device's vault over a connection of its own. */
    const readVault = async <T>(party: { userId: string; keyProvider: PickleKeyProvider; vaultNamespace: string }, read: (vault: E2EVault) => Promise<T>) => {
      const vault = new E2EVault(party.userId, party.keyProvider, party.vaultNamespace);
      await vault.open();
      try {
        return await read(vault);
      } finally {
        vault.close();
      }
    };

    it('resumes a history pull an earlier start left unfinished where it stopped, and forgets it once done', async () => {
      const { server, phone, recoveryKey } = await backedUpAccount(5); // three pages of the fake's two
      const laptop = { userId: phone.userId, keyProvider: memoryKeyProvider(), vaultNamespace: `v${++vaultSeq}` };
      let armed = false;
      let pages = 0;
      const gate = holdingApi(
        server.apiFor(laptop.userId),
        (verb, url) => armed && verb === 'get' && url.startsWith('/e2e/message-keys') && ++pages === 2
      );
      const first = serviceOver(laptop.userId, gate.api, laptop);
      await first.initialize();
      await flushQueue();
      armed = true;
      const restoring = first.restoreKeyBackup(recoveryKey);
      await gate.held; // the second page is on its way…
      await first.dispose(); // …when the app is closed
      gate.release();
      await restoring;
      const sessions = () => readVault(laptop, async (vault) => (await vault.listInboundGroupSessions()).length);
      expect(await sessions()).toBe(2); // the first page only

      const urls: string[] = [];
      const again = serviceOver(laptop.userId, recordingPages(server.apiFor(laptop.userId), urls), laptop);
      await again.initialize();
      await vi.waitFor(async () => expect(await sessions()).toBe(5));
      expect(urls[0]).toMatch(/\?cursor=/); // from the second page, not from the start
      expect(urls).toHaveLength(2);
      await vi.waitFor(async () => expect(await readVault(laptop, (vault) => vault.getHistoryPull())).toBeUndefined());
      await again.dispose();

      urls.length = 0;
      const third = serviceOver(laptop.userId, recordingPages(server.apiFor(laptop.userId), urls), laptop);
      await third.initialize();
      await flushQueue();
      expect(urls).toHaveLength(0); // done: nothing left to resume
    });

    it('pulls at the next start the history of a key a restore installed just before the app closed', async () => {
      const { server, phone, recoveryKey } = await backedUpAccount(3);
      const laptop = { userId: phone.userId, keyProvider: memoryKeyProvider(), vaultNamespace: `v${++vaultSeq}` };
      let armed = false;
      // the key is installed; the device is being signed with it when the app closes
      const gate = holdingApi(
        server.apiFor(laptop.userId),
        (verb, url) => armed && verb === 'post' && url.endsWith('/signature'),
        'response'
      );
      const first = serviceOver(laptop.userId, gate.api, laptop);
      await first.initialize();
      await flushQueue();
      armed = true;
      const restoring = first.restoreKeyBackup(recoveryKey);
      restoring.catch(() => undefined); // settled below
      await gate.held;
      await first.dispose();
      gate.release();
      await expect(restoring).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });

      const sessions = () => readVault(laptop, async (vault) => (await vault.listInboundGroupSessions()).length);
      expect(await sessions()).toBe(0);
      const again = serviceOver(laptop.userId, server.apiFor(laptop.userId), laptop);
      await again.initialize();
      expect(again.hasMasterSecret()).toBe(true);
      await vi.waitFor(async () => expect(await sessions()).toBe(3));
    });

    it('pulls at the next start the history of a key a device approval installed just before the app closed', async () => {
      const { server, phone } = await backedUpAccount(3);
      const laptop = { userId: phone.userId, keyProvider: memoryKeyProvider(), vaultNamespace: `v${++vaultSeq}` };
      let armed = false;
      // the transfer is imported; its mailbox row is being cleared when the app closes
      const gate = holdingApi(
        server.apiFor(laptop.userId),
        (verb, url) => armed && verb === 'post' && url === '/e2e/master-transfers/ack',
        'response'
      );
      const first = serviceOver(laptop.userId, gate.api, laptop);
      await first.initialize();
      await flushQueue();
      const found = await phone.service.findLinkableDevice(first.linkingCode());
      await phone.service.approveDevice(found!.deviceId);
      armed = true;
      const claiming = first.claimMasterTransfers();
      await gate.held;
      await first.dispose();
      gate.release();
      await claiming;

      const sessions = () => readVault(laptop, async (vault) => (await vault.listInboundGroupSessions()).length);
      expect(await sessions()).toBe(0);
      const again = serviceOver(laptop.userId, server.apiFor(laptop.userId), laptop);
      await again.initialize();
      expect(again.hasMasterSecret()).toBe(true);
      await vi.waitFor(async () => expect(await sessions()).toBe(3));
    });

    it('resumes a history pull cut short during its very first page', async () => {
      const { server, phone } = await backedUpAccount(3);
      await phone.service.dispose();
      let armed = false;
      const gate = holdingApi(
        server.apiFor(phone.userId),
        (verb, url) => armed && verb === 'get' && url.startsWith('/e2e/message-keys')
      );
      const first = serviceOver(phone.userId, gate.api, phone);
      await first.initialize();
      await flushQueue();
      armed = true;
      const pulling = first.restoreMessageKeys();
      pulling.catch(() => undefined); // settled below
      await gate.held; // the first page is on its way…
      await first.dispose(); // …when the app is closed
      gate.release();
      await expect(pulling).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });

      const urls: string[] = [];
      const again = serviceOver(phone.userId, recordingPages(server.apiFor(phone.userId), urls), phone);
      await again.initialize();
      await vi.waitFor(() => expect(urls).toEqual(['/e2e/message-keys', '/e2e/message-keys?cursor=2']));
    });

    it('stops an older history pull at its next page once a newer one has started', async () => {
      const { server, phone } = await backedUpAccount(5); // three pages of the fake's two
      await phone.service.dispose();
      let armed = false;
      const gate = holdingApi(
        server.apiFor(phone.userId),
        (verb, url) => armed && verb === 'get' && url.startsWith('/e2e/message-keys')
      );
      const service = serviceOver(phone.userId, gate.api, phone);
      await service.initialize();
      await flushQueue();
      armed = true;
      const older = service.restoreMessageKeys();
      await gate.held; // its first page is on its way
      const newer = service.restoreMessageKeys();
      gate.release();
      await Promise.all([older, newer]);
      // the older one read one page; the newer one all three
      expect(gate.reads.filter((r) => r === 'GET /e2e/message-keys')).toHaveLength(4);
    });

    it('leaves a pull started right after the start to read from the beginning, instead of resuming over it', async () => {
      const { server, phone } = await backedUpAccount(5); // three pages of the fake's two
      const masterKey = (phone.service as unknown as { masterKey: EngineMasterKey }).masterKey.publicKey();
      await phone.service.dispose();
      await readVault(phone, (vault) => vault.putHistoryPull({ masterKey, cursor: '2', pages: 1 }));

      const urls: string[] = [];
      const again = serviceOver(phone.userId, recordingPages(server.apiFor(phone.userId), urls), phone);
      await again.initialize();
      await again.restoreMessageKeys(); // before the resume has read the record
      await flushQueue();
      expect(urls).toEqual(['/e2e/message-keys', '/e2e/message-keys?cursor=2', '/e2e/message-keys?cursor=4']);
    });

    it('drops an unfinished history pull of another account key instead of resuming it', async () => {
      const { server, phone } = await backedUpAccount(1);
      await phone.service.dispose();
      await readVault(phone, (vault) => vault.putHistoryPull({ masterKey: 'a key this device does not hold', cursor: '0', pages: 1 }));

      const urls: string[] = [];
      const again = serviceOver(phone.userId, recordingPages(server.apiFor(phone.userId), urls), phone);
      await again.initialize();
      await vi.waitFor(async () => expect(await readVault(phone, (vault) => vault.getHistoryPull())).toBeUndefined());
      expect(urls).toHaveLength(0);
    });

    it('stops a history pull the session ended under, instead of opening the next row with the freed key', async () => {
      const { server, phone, recoveryKey } = await backedUpAccount(3);
      const laptop = makeDevice(server, phone.userId);
      await laptop.service.initialize();
      await flushQueue();
      const vault = (laptop.service as unknown as { vault: E2EVault }).vault;
      const put = vault.putInboundGroupSession.bind(vault);
      vi.spyOn(vault, 'putInboundGroupSession').mockImplementationOnce((sessionId, record) => {
        void laptop.service.dispose(); // a logout while the pull writes its first row
        return put(sessionId, record);
      });
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      try {
        await laptop.service.restoreKeyBackup(recoveryKey);
        const logged = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
        expect(logged).not.toMatch(/null pointer|skipping an unusable backed-up session key/);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });

    it('lets queued work run between the pages of a history pull', async () => {
      // A long history must not hold a send, a decrypt or a call signal up for
      // the whole pull: the pull takes the queue one page at a time.
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      let armed = false;
      const gate = holdingApi(
        server.apiFor(userId),
        (verb, url) => armed && verb === 'get' && url.startsWith('/e2e/message-keys')
      );
      const service = serviceOver(userId, gate.api);
      await service.initialize();
      await flushQueue();
      const internals = internalsOf(service);
      for (let i = 0; i < 5; i++) {
        const outbound = new EngineGroupSession();
        await internals.importInboundGroupSession(outbound.sessionKey(), {
          sessionId: outbound.sessionId(),
          conversationId: 'c1',
          senderUserId: 'peer',
          senderDeviceId: 'peer-device',
        });
        outbound.free();
      }
      expect(await service.backupMessageKeys()).toBe(5); // three pages of the fake's two

      armed = true;
      const settled: string[] = [];
      const pull = service.restoreMessageKeys().then(() => settled.push('pull'));
      await gate.held; // the first page is on its way
      const queued = service
        .cachePlaintext('m-queued', 'c1', 'queued during the pull')
        .then(() => settled.push('queued'));
      gate.release();
      await Promise.all([pull, queued]);
      expect(settled).toEqual(['queued', 'pull']);
      expect(gate.reads.filter((r) => r === 'GET /e2e/message-keys')).toHaveLength(3);
    });

    it.each([
      ['always names another page', false],
      ['answers the last page the cap allows with an error', true],
    ])('stops for good, across starts, a history pull whose server %s', async (_label, failAtCap) => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      const device = { keyProvider: memoryKeyProvider(), vaultNamespace: `v${++vaultSeq}` };
      const base = server.apiFor(userId);
      let pages = 0;
      // the server holds at most this many pages, and an account can end up slightly over it (two pages of slack)
      const pageCap = Math.ceil(E2E_LIMITS.MESSAGE_KEY_STORE_CAP / E2E_LIMITS.MESSAGE_KEY_PAGE_MAX) + 2;
      const api = {
        ...base,
        async get(url: string) {
          if (!url.startsWith('/e2e/message-keys')) return base.get(url);
          await new Promise((resolve) => setTimeout(resolve, 0));
          // fail rather than hang a client that never stops
          if (++pages > 2 * pageCap + 5) throw new Error('the pull did not stop');
          if (failAtCap && pages >= pageCap) throw new Error('503: service unavailable');
          return { data: { success: true, data: { keys: [], nextCursor: `page-${pages}` } } };
        },
      };
      const service = serviceOver(userId, api, device);
      await service.initialize();
      await flushQueue();
      const warn = vi.spyOn(console, 'warn');
      try {
        if (failAtCap) await expect(service.restoreMessageKeys()).rejects.toThrow('503');
        else await expect(service.restoreMessageKeys()).resolves.toBe(0);
        expect(pages).toBe(pageCap);
        await service.dispose();

        // the next start asks for nothing more: the cap counts every request, whatever start it came from
        const again = serviceOver(userId, api, device);
        await again.initialize();
        await flushQueue();
        await again.claimMasterTransfers(); // queued behind what the start-up queued
        await flushQueue();
        expect(pages).toBe(pageCap);
        expect(warn.mock.calls.flat().map(String).join('\n')).toMatch(/asked for \d+ pages without reaching the end/);
      } finally {
        warn.mockRestore();
      }
    });

    it('a master-key replacement during the history pull of a restore waits for the page in flight, and the pull stops instead of opening the next with a freed key', async () => {
      uniq++;
      const server = createFakeServer();
      const userId = `alice-${uniq}`;
      let armed = false;
      // the pull's first page is held, with the history still to open under the account key
      const gate = holdingApi(
        server.apiFor(userId),
        (verb, url) => armed && verb === 'get' && url.startsWith('/e2e/message-keys')
      );
      const service = serviceOver(userId, gate.api);
      await service.initialize();
      await flushQueue();
      const recoveryKey = await service.createKeyBackup();
      const internals = internalsOf(service);
      for (let i = 0; i < 3; i++) {
        const outbound = new EngineGroupSession();
        await internals.importInboundGroupSession(outbound.sessionKey(), {
          sessionId: outbound.sessionId(),
          conversationId: 'c1',
          senderUserId: 'peer',
          senderDeviceId: 'peer-device',
        });
        outbound.free();
      }
      expect(await service.backupMessageKeys()).toBe(3);

      const backupReads = () => gate.reads.filter((r) => r === 'GET /e2e/backup').length;
      const warn = vi.spyOn(console, 'warn');
      const error = vi.spyOn(console, 'error');
      try {
        armed = true;
        const first = service.restoreKeyBackup(recoveryKey);
        await gate.held;
        const readsBefore = backupReads();
        // a second restore replaces (and frees) the account key the pull opens the history with
        const second = service.restoreKeyBackup(recoveryKey);
        // a restore free to start would have sent its first request by now
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(backupReads()).toBe(readsBefore);
        gate.release();

        await expect(first).resolves.toBeUndefined();
        await expect(second).resolves.toBeUndefined();
        const logged = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
        expect(logged).not.toMatch(/null pointer|unusable backed-up session key/);
        // stopped for the replaced key, not at the page cap
        expect(logged).not.toMatch(/without reaching the end/);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });
  });
});

describe('E2EService — inbound sessions announced (onSessionsAvailable)', () => {
  const restartOf = (server: Server, party: { userId: string; keyProvider: PickleKeyProvider; vaultNamespace: string }) =>
    makeDevice(server, party.userId, { keyProvider: party.keyProvider, vaultNamespace: party.vaultNamespace });

  /** Every event a service announces, in order, each one's ids sorted. */
  const listen = (service: E2EService) => {
    const events: Array<{ scope: string; sessionIds: string[] }> = [];
    service.onSessionsAvailable((event) => events.push({ scope: event.scope, sessionIds: [...event.sessionIds].sort() }));
    return events;
  };
  const byScope = (events: Array<{ scope: string; sessionIds: string[] }>) =>
    [...events].sort((a, b) => a.scope.localeCompare(b.scope));

  it('announces what one claim stores once per scope, every session of the scope in one event', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const laptop = makeDevice(server, aliceId);
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await laptop.service.initialize();
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    await bob.service.claimMasterTransfers(); // queued behind Bob's start-up claim

    // three sessions waiting in Bob's inbox: two in c1 (one per device of Alice), one in c2
    const fromLaptop = await laptop.service.encryptMessage('c1', bob.userId, 'from the laptop');
    const fromPhone = await phone.service.encryptMessage('c1', bob.userId, 'from the phone');
    const elsewhere = await laptop.service.encryptMessage('c2', bob.userId, 'in another conversation');

    const events = listen(bob.service);
    // the miss on the first message claims the whole page
    const read = await bob.service.decryptMessage({
      id: 'm1', conversationId: 'c1', authorId: aliceId, content: fromLaptop.envelope,
    });
    expect(read.text).toBe('from the laptop');

    // announced by the time the decrypt that claimed them answers
    expect(byScope(events)).toEqual([
      { scope: 'c1', sessionIds: [sidOf(fromLaptop.envelope), sidOf(fromPhone.envelope)].sort() },
      { scope: 'c2', sessionIds: [sidOf(elsewhere.envelope)] },
    ]);

    // a session the device holds already is not announced again
    await bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: aliceId, content: fromPhone.envelope });
    expect(events).toHaveLength(2);
  });

  it('announces a share kept from an earlier start when the next start imports it', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    await alice.service.dispose(); // the app is closed

    const { envelope } = await bob.service.encryptMessage('c1', alice.userId, 'sent while you were away');

    // a start that cannot look Bob up keeps the share and stores nothing
    server.setDeviceListReadFailure(true);
    const first = restartOf(server, alice);
    const firstEvents = listen(first.service);
    await first.service.initialize();
    await first.service.claimMasterTransfers().catch(() => undefined); // queued behind the start-up claim
    expect(firstEvents).toEqual([]);
    await first.service.dispose();

    // the next start imports the kept share and says so before anything is decrypted
    server.setDeviceListReadFailure(false);
    const second = restartOf(server, alice);
    const events = listen(second.service);
    await second.service.initialize();
    await second.service.claimMasterTransfers(); // queued behind the start-up claim
    expect(events).toEqual([{ scope: 'c1', sessionIds: [sidOf(envelope)] }]);
    expect(
      (await second.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: bob.userId, content: envelope })).text
    ).toBe('sent while you were away');
  });

  /** Alice's phone holds Bob's sessions in c1 and c2, backed up under the account key. */
  async function historyOnPhone() {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const phone = makeDevice(server, aliceId);
    const bob = makeParty(server, 'bob');
    await phone.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const inC1 = await bob.service.encryptMessage('c1', aliceId, 'history in c1');
    const inC2 = await bob.service.encryptMessage('c2', aliceId, 'history in c2');
    await phone.service.decryptMessage({ id: 'h1', conversationId: 'c1', authorId: bob.userId, content: inC1.envelope });
    await phone.service.decryptMessage({ id: 'h2', conversationId: 'c2', authorId: bob.userId, content: inC2.envelope });
    const recoveryKey = await phone.service.createKeyBackup();
    expect(await phone.service.backupMessageKeys()).toBe(2);
    return {
      server,
      aliceId,
      phone,
      recoveryKey,
      expected: [
        { scope: 'c1', sessionIds: [sidOf(inC1.envelope)] },
        { scope: 'c2', sessionIds: [sidOf(inC2.envelope)] },
      ],
    };
  }

  it('announces the sessions a recovery-key restore pulls from the history', async () => {
    const { server, aliceId, recoveryKey, expected } = await historyOnPhone();
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();

    const events = listen(laptop.service);
    await laptop.service.restoreKeyBackup(recoveryKey);
    expect(byScope(events)).toEqual(expected);
  });

  it('announces the sessions the history pull of an incoming device approval stores', async () => {
    const { server, aliceId, phone, expected } = await historyOnPhone();
    const laptop = makeDevice(server, aliceId);
    await laptop.service.initialize();
    await flushQueue();
    await phone.service.approveDevice(laptop.service.deviceId);

    const events = listen(laptop.service);
    expect(await laptop.service.claimMasterTransfers()).toBe(true);
    expect(byScope(events)).toEqual(expected);
  });

  it('announces nothing for the session this device creates for its own sends', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();

    const events = listen(alice.service);
    await alice.service.encryptMessage('c1', bob.userId, 'a new session for this one');
    const channelId = `chan-${uniq}`;
    server.setChannelMembers(channelId, [alice.userId, bob.userId]);
    await alice.service.encryptChannelMessage(channelId, 'and one for this channel');
    expect(events).toEqual([]);
  });

  it('keeps announcing to the other listeners when one throws, and stops for an unsubscribed one', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    await bob.service.claimMasterTransfers(); // queued behind Bob's start-up claim

    const first = await alice.service.encryptMessage('c1', bob.userId, 'one');
    await alice.service.encryptMessage('c2', bob.userId, 'two');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      bob.service.onSessionsAvailable(() => {
        throw new Error('listener failure');
      });
      const seen: string[] = [];
      const unsubscribe = bob.service.onSessionsAvailable((event) => seen.push(event.scope));
      await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: first.envelope });
      expect(seen.sort()).toEqual(['c1', 'c2']);
      expect(warn.mock.calls.flat().map(String).join('\n')).toMatch(/sessions-available listener threw/);

      unsubscribe();
      const third = await alice.service.encryptMessage('c3', bob.userId, 'three');
      await bob.service.decryptMessage({ id: 'm3', conversationId: 'c3', authorId: alice.userId, content: third.envelope });
      expect(seen.sort()).toEqual(['c1', 'c2']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('E2EService — a row on screen that could not be decrypted opens when its key arrives', () => {
  it('opens in place through the display gate, asking the server nothing for it, and leaves a row under a missing session alone', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    // Bob's client: every request is recorded, and the key-share claims can be refused
    const calls: string[] = [];
    let refuseClaims = false;
    const base = server.apiFor(bobId);
    const bobApi = {
      ...base,
      async get(url: string) {
        calls.push(`GET ${url}`);
        if (refuseClaims && url.startsWith('/e2e/keyshares')) {
          throw Object.assign(new Error('503: unavailable'), { response: { status: 503 } });
        }
        return base.get(url);
      },
      async post(url: string, body?: unknown) {
        calls.push(`POST ${url}`);
        return base.post(url, body as never);
      },
      async put(url: string, body?: unknown) {
        calls.push(`PUT ${url}`);
        return base.put(url, body as never);
      },
      async delete(url: string) {
        calls.push(`DELETE ${url}`);
        return base.delete(url);
      },
    };
    const bob = new E2EService(bobId, {
      api: bobApi as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    liveServices.add(bob);
    await alice.service.initialize();
    await bob.initialize();
    await flushQueue();
    await bob.claimMasterTransfers(); // queued behind Bob's start-up claim

    display.service = bob;
    display.userId = bobId;
    useServerStore.setState({ activeServerId: null, activeChannelId: null });
    useDMStore.setState({ activeConversationId: 'c1' });
    // the chat store's view of it, as its fetch records it
    useChatStore.setState({ viewScope: conversationView('c1') });
    const stop = watchKeyArrivals(bobId, bob);
    const realNow = Date.now.bind(Date);
    let later: { mockRestore(): void } | undefined;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const author = { id: alice.userId, username: 'alice', displayName: 'Alice' };
      const rowOf = (id: string, conversationId: string, content: string) =>
        ({
          id, type: 'user', content, channelId: null, conversationId, encrypted: true, author,
          createdAt: '2026-11-01T10:00:00.000Z', editedAt: null, reactions: [], attachments: [],
        }) as unknown as Message;

      // Alice writes while Bob's claims are refused: the row stays closed, and
      // so does one under a session that never reaches Bob
      refuseClaims = true;
      const sent = await alice.service.encryptMessage('c1', bobId, 'opened when the key arrived');
      const missing = rowOf('m0', 'c1', buildMegolmEnvelope('bm90IGhlcmU', 'Y2lwaGVy'));
      const waiting = rowOf('m1', 'c1', sent.envelope);
      useChatStore.setState({ messages: await decryptMessagesForDisplay([missing, waiting]) });
      expect(useChatStore.getState().messages.map((m) => m.content)).toEqual([DECRYPT_FAILED_CONTENT, DECRYPT_FAILED_CONTENT]);
      refuseClaims = false;

      // past the window in which a miss claims again: a decrypt of the row
      // under the missing session would claim, so a GET would show it
      later = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
      const decrypts = vi.spyOn(bob, 'decryptMessage');

      // a message in another conversation misses, and its claim brings both shares
      const elsewhere = await alice.service.encryptMessage('c2', bobId, 'in another conversation');
      const shown = await decryptMessageForDisplay(rowOf('m2', 'c2', elsewhere.envelope));
      expect(shown?.content).toBe('in another conversation');
      const before = calls.length;
      await redecryptPassesSettled();

      const [stillClosed, opened] = useChatStore.getState().messages;
      expect(opened).toMatchObject({ id: 'm1', content: 'opened when the key arrived', encrypted: true });
      expect(stillClosed).toMatchObject({ id: 'm0', content: DECRYPT_FAILED_CONTENT });
      // the row was opened from the device alone; at most the claim's own
      // acknowledgement went out beside it
      expect(calls.slice(before).filter((c) => c !== 'POST /e2e/keyshares/ack')).toEqual([]);
      expect(decrypts.mock.calls.map(([m]) => m.id)).toEqual(['m2', 'm1']);
      // the try of the held row never claims
      expect(decrypts.mock.calls[1][1]).toEqual({ claimMissing: false, storageFailureRejects: true });
    } finally {
      stop();
      await redecryptPassesSettled();
      later?.mockRestore();
      warn.mockRestore();
      display.service = null;
      display.userId = null;
      useChatStore.setState({ messages: [], viewScope: null });
      useDMStore.setState({ activeConversationId: null });
    }
  });

  it('keeps the row held when the vault fails during its try, and opens it after a few changes of the view', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    let refuseClaims = false;
    const base = server.apiFor(bobId);
    const bob = new E2EService(bobId, {
      api: {
        ...base,
        async get(url: string) {
          if (refuseClaims && url.startsWith('/e2e/keyshares')) {
            throw Object.assign(new Error('503: unavailable'), { response: { status: 503 } });
          }
          return base.get(url);
        },
      } as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    liveServices.add(bob);
    await alice.service.initialize();
    await bob.initialize();
    await flushQueue();
    await bob.claimMasterTransfers(); // queued behind Bob's start-up claim

    display.service = bob;
    display.userId = bobId;
    useServerStore.setState({ activeServerId: null, activeChannelId: null });
    useDMStore.setState({ activeConversationId: 'c1' });
    // the chat store's view of it, as its fetch records it
    useChatStore.setState({ viewScope: conversationView('c1') });
    const stop = watchKeyArrivals(bobId, bob);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const author = { id: alice.userId, username: 'alice', displayName: 'Alice' };
      const rowOf = (id: string, conversationId: string, content: string, encrypted = true) =>
        ({
          id, type: 'user', content, channelId: null, conversationId, encrypted, author,
          createdAt: '2026-11-01T10:00:00.000Z', editedAt: null, reactions: [], attachments: [],
        }) as unknown as Message;

      refuseClaims = true;
      const sent = await alice.service.encryptMessage('c1', bobId, 'opened at the second try');
      useChatStore.setState({ messages: await decryptMessagesForDisplay([rowOf('m1', 'c1', sent.envelope)]) });
      expect(useChatStore.getState().messages[0].content).toBe(DECRYPT_FAILED_CONTENT);
      refuseClaims = false;

      // the session is stored by the claim; the try's write of its state fails once
      const sid = sidOf(sent.envelope);
      const vault = (bob as unknown as { vault: E2EVault }).vault;
      const realPut = vault.putInboundGroupSession.bind(vault);
      let writes = 0;
      vi.spyOn(vault, 'putInboundGroupSession').mockImplementation(async (sessionId, record) => {
        if (sessionId === sid && ++writes === 2) throw new DOMException('the disk is full', 'QuotaExceededError');
        return realPut(sessionId, record);
      });

      const elsewhere = await alice.service.encryptMessage('c2', bobId, 'in another conversation');
      await decryptMessageForDisplay(rowOf('m2', 'c2', elsewhere.envelope));
      await redecryptPassesSettled();
      expect(writes).toBe(2);
      expect(useChatStore.getState().messages[0].content).toBe(DECRYPT_FAILED_CONTENT);

      // tried again after a few changes of the view, not at each
      for (let change = 1; change <= RETRY_AFTER_VIEW_CHANGES; change++) {
        useChatStore.getState().addMessage(rowOf(`n${change}`, 'c1', 'a notice of some kind', false), conversationView('c1'));
        await redecryptPassesSettled();
        if (change < RETRY_AFTER_VIEW_CHANGES) expect(writes).toBe(2);
      }
      expect(useChatStore.getState().messages[0]).toMatchObject({ id: 'm1', content: 'opened at the second try' });
    } finally {
      stop();
      await redecryptPassesSettled();
      warn.mockRestore();
      display.service = null;
      display.userId = null;
      useChatStore.setState({ messages: [], viewScope: null });
      useDMStore.setState({ activeConversationId: null });
    }
  });

  it('a decrypt that must not claim answers a session the device lacks as a failure, asking the server nothing', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bobId = `bob-${uniq}`;
    const claims: string[] = [];
    const base = server.apiFor(bobId);
    const bob = new E2EService(bobId, {
      api: {
        ...base,
        async get(url: string) {
          if (url.startsWith('/e2e/keyshares')) claims.push(url);
          return base.get(url);
        },
      } as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    liveServices.add(bob);
    await alice.service.initialize();
    await bob.initialize();
    await flushQueue();
    await bob.claimMasterTransfers(); // queued behind Bob's start-up claim
    const sent = await alice.service.encryptMessage('c1', bobId, 'its share waits in the inbox');
    const message = { id: 'm1', conversationId: 'c1', authorId: alice.userId, content: sent.envelope };
    const before = claims.length;

    expect(await bob.decryptMessage(message, { claimMissing: false })).toEqual({ text: '', failed: true });
    expect(claims.length).toBe(before);
    // the ordinary decrypt claims the share and opens
    expect(await bob.decryptMessage(message)).toEqual({ text: 'its share waits in the inbox' });
    expect(claims.length).toBeGreaterThan(before);
  });

  it('a decrypt told to reject on a vault failure rejects with it; by default it answers failed', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    // the share is claimed and its session stored by a first message
    const first = await alice.service.encryptMessage('c1', bob.userId, 'the first');
    expect(
      (await bob.service.decryptMessage({ id: 'm0', conversationId: 'c1', authorId: alice.userId, content: first.envelope })).text
    ).toBe('the first');
    const sent = await alice.service.encryptMessage('c1', bob.userId, 'stored once the disk has room');
    const message = { id: 'm1', conversationId: 'c1', authorId: alice.userId, content: sent.envelope };

    const vault = (bob.service as unknown as { vault: E2EVault }).vault;
    const full = () => new DOMException('the disk is full', 'QuotaExceededError');
    const put = vi.spyOn(vault, 'putInboundGroupSession').mockRejectedValueOnce(full()).mockRejectedValueOnce(full());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await bob.service.decryptMessage(message)).toEqual({ text: '', failed: true });
      await expect(bob.service.decryptMessage(message, { storageFailureRejects: true })).rejects.toThrow('the disk is full');
    } finally {
      warn.mockRestore();
      put.mockRestore();
    }
    // nothing about the message changed: it opens once the vault takes the write
    expect(await bob.service.decryptMessage(message, { storageFailureRejects: true })).toEqual({ text: 'stored once the disk has room' });
  });
});

// ─── One page owns the vault (services/e2e/vaultOwnership.ts) ────────────────
//
// Each test models TWO PAGES of one account inside ONE test process: this
// module is one page, and "another page" is played by writing its owner token
// into the vault (what that page's acquisition does) or by a fake lock manager
// in which another tab holds the vault's lock. Two services of this file share
// module state (the ownership records, pendingTeardowns, the secure pins), so a
// test with two services on one vault models two services of ONE page, never
// two tabs.
describe('E2EService — one page owns the vault', () => {
  afterEach(() => {
    _resetVaultOwnershipForTests();
    registerE2ESessionUser(null);
  });

  const vaultNameOf = (device: { userId: string; vaultNamespace: string }) => vaultDbName(device.userId, device.vaultNamespace);
  const vaultOf = (service: E2EService) => (service as unknown as { vault: E2EVault }).vault;

  /** Every key the vault holds, read raw. */
  function rawKeys(name: string): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const all = db.transaction('kv', 'readonly').objectStore('kv').getAllKeys();
        all.onsuccess = () => {
          db.close();
          resolve(all.result.map(String));
        };
        all.onerror = () => {
          db.close();
          reject(all.error);
        };
      };
    });
  }

  /** What the vault holds under `key`, read raw (no fence). */
  function rawRead(name: string, key: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const get = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        get.onsuccess = () => {
          db.close();
          resolve(get.result);
        };
        get.onerror = () => {
          db.close();
          reject(get.error);
        };
      };
    });
  }

  it('refuses to start while another tab owns the vault, opens nothing of it, and starts once that tab let go', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const locks = new FakeLocks();
    const otherTab = locks.otherTab(`${VAULT_LOCK_PREFIX}${vaultNameOf(alice)}`);
    await otherTab.granted;
    _setVaultOwnershipEnvironmentForTests({ locks, openChannel: null });
    const open = vi.spyOn(indexedDB, 'open');
    try {
      await expect(alice.service.initialize()).rejects.toMatchObject({ name: 'E2EVaultNotOwnedError' });
      expect(open.mock.calls.filter(([name]) => name === vaultNameOf(alice))).toEqual([]);
    } finally {
      open.mockRestore();
    }
    expect(server.users.get(alice.userId)?.devices.size ?? 0).toBe(0);

    // the other tab closes: this page waited in the queue, and starts now
    otherTab.release();
    await vi.waitFor(() => expect(getVaultOwnershipState(alice.userId, vaultNameOf(alice))).toBe('owned'));
    await alice.service.initialize();
    expect(server.deviceOf(alice.userId, alice.service.deviceId)).toBeTruthy();
  });

  it('a write that finds another page’s token ends the service like a dispose, and hands out no ciphertext', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await alice.service.encryptMessage('c1', bob.userId, 'before');

    // another page takes the vault over between this encrypt's ratchet step and its write
    const vault = vaultOf(alice.service);
    const write = vault.putOutboundGroupSession.bind(vault);
    vi.spyOn(vault, 'putOutboundGroupSession').mockImplementation(async (scope, record) => {
      await stampVaultOwner(vaultNameOf(alice), 'another-page', 'claim');
      return write(scope, record);
    });
    const sharesBefore = server.shares.length;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(alice.service.encryptMessage('c1', bob.userId, 'after')).rejects.toSatisfy(isE2ESessionEnded);
      expect(getVaultOwnershipState(alice.userId, vaultNameOf(alice))).toBe('lost');
      // ended like a disposed service: refused from now on, quietly
      await expect(alice.service.initialize()).rejects.toMatchObject({ name: 'E2EServiceDisposedError' });
      await expect(alice.service.encryptMessage('c1', bob.userId, 'later')).rejects.toSatisfy(isE2ESessionEnded);
      await expect(alice.service.decryptMessage({ id: 'x', conversationId: 'c1', authorId: bob.userId, content: buildMegolmEnvelope('c2lk', 'Ym9keQ') }))
        .rejects.toSatisfy(isE2ESessionEnded);
    } finally {
      warn.mockRestore();
    }
    expect(server.shares.length).toBe(sharesBefore);
    expect(await rawRead(vaultNameOf(alice), VAULT_OWNER_KEY)).toBe('another-page');
  });

  it('a decrypt in flight when another page takes over rejects as an ending: no marker, no cache entry', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    const first = await alice.service.encryptMessage('c1', bob.userId, 'one');
    expect((await bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: first.envelope })).text).toBe('one');
    const second = await alice.service.encryptMessage('c1', bob.userId, 'two');

    // the decrypt has stepped the inbound session; its write finds another page's token
    const vault = vaultOf(bob.service);
    const write = vault.putInboundGroupSession.bind(vault);
    vi.spyOn(vault, 'putInboundGroupSession').mockImplementation(async (sessionId, record) => {
      await stampVaultOwner(vaultNameOf(bob), 'another-page', 'claim');
      return write(sessionId, record);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: second.envelope }))
        .rejects.toSatisfy(isE2ESessionEnded);
    } finally {
      warn.mockRestore();
    }
    expect(await rawRead(vaultNameOf(bob), 'pt:m2')).toBeUndefined();

    // through the display gate: nothing to show, never the failed marker
    display.service = bob.service;
    display.userId = bob.userId;
    try {
      const shown = await decryptMessageForDisplay({
        id: 'm3', type: 'user', content: second.envelope, channelId: null, conversationId: 'c1', encrypted: true,
        author: { id: alice.userId, username: 'alice', displayName: 'Alice' },
        createdAt: '2026-11-20T10:00:00.000Z', editedAt: null, reactions: [], attachments: [],
      } as unknown as Message);
      expect(shown).toBeNull();
    } finally {
      display.service = null;
      display.userId = null;
    }
    expect(await rawRead(vaultNameOf(bob), 'pt:m3')).toBeUndefined();
  });

  it('a task that starts after another page took over asks the server nothing: no claim, no acknowledgement', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const sent = await alice.service.encryptMessage('c1', bob.userId, 'waiting in the inbox');
    const pending = server.shares.filter((s) => s.recipientUserId === bob.userId);
    expect(pending.length).toBeGreaterThan(0);

    await stampVaultOwner(vaultNameOf(bob), 'another-page', 'claim');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // a decrypt miss would claim the inbox: the task's start finds the other token first
      await expect(bob.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: alice.userId, content: sent.envelope }))
        .rejects.toSatisfy(isE2ESessionEnded);
    } finally {
      warn.mockRestore();
    }
    // nothing leased, nothing acknowledged: the shares wait for the page that owns the vault
    expect(server.shares.filter((s) => s.recipientUserId === bob.userId).map((s) => s.leasedUntil)).toEqual(pending.map(() => null));
    expect(server.shareAcks.filter((a) => a.userId === bob.userId)).toEqual([]);
    expect(getVaultOwnershipState(bob.userId, vaultNameOf(bob))).toBe('lost');
  });

  it('the same page signing out and back in to the account keeps the vault, and never reads as another tab', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    let signedIn: string | null = alice.userId;
    registerE2ESessionUser(() => signedIn);
    await alice.service.initialize();
    const token = await rawRead(vaultNameOf(alice), VAULT_OWNER_KEY);

    // a sign-out: the service is disposed and the page lets the vault go once
    // that teardown ends, unless it is signed in to the account again by then
    signedIn = null;
    noteVaultTeardown(vaultNameOf(alice), alice.service.disposeAndSettle());
    releaseVaultOwnershipNotInUse();
    signedIn = alice.userId; // signed in again before the teardown ended
    const again = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await again.service.initialize();
    await flushQueue();
    expect(getVaultOwnershipState(alice.userId, vaultNameOf(alice))).toBe('owned');
    expect(await rawRead(vaultNameOf(alice), VAULT_OWNER_KEY)).toBe(token);

    // signed out for good this time: let go, and a later sign-in acquires it again
    signedIn = null;
    noteVaultTeardown(vaultNameOf(alice), again.service.disposeAndSettle());
    releaseVaultOwnershipNotInUse();
    await vi.waitFor(() => expect(getVaultOwnershipState(alice.userId, vaultNameOf(alice))).toBe('none'));
    signedIn = alice.userId;
    const third = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await third.service.initialize();
    expect(third.service.deviceId).toBe(alice.service.deviceId);
  });

  it('a token write that fails at the acquisition is made at the service start, over the token of this tab’s previous page load', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const vaultName = vaultNameOf(alice);
    await stampVaultOwner(vaultName, 'previous-page-load', 'claim');
    let failNext = true;
    const stamps: string[] = [];
    _setVaultOwnershipEnvironmentForTests({
      locks: new FakeLocks(),
      openChannel: null,
      stamp: async (name, token, mode) => {
        stamps.push(mode);
        if (failNext) {
          failNext = false;
          throw new DOMException('the disk is busy', 'UnknownError');
        }
        return stampVaultOwner(name, token, mode);
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // what the gate does before the app mounts, then the app's start
      await expect(acquireVaultOwnership(alice.userId, { vaultName })).resolves.toBe('owned');
      await alice.service.initialize();
    } finally {
      warn.mockRestore();
    }
    expect(getVaultOwnershipState(alice.userId, vaultName)).toBe('owned');
    expect(stamps).toEqual(['claim', 'claim']);
    expect(await rawRead(vaultName, VAULT_OWNER_KEY)).toBe(vaultOwnershipFor(alice.userId, vaultName).token());
    expect(server.deviceOf(alice.userId, alice.service.deviceId)).toBeTruthy();
  });

  it('a key-share claim in flight when the page hands the vault over is written; nothing new starts once the release was accepted', async () => {
    uniq++;
    const server = createFakeServer();
    const aliceId = `alice-${uniq}`;
    const bob = makeParty(server, 'bob');
    const locks = new FakeLocks();
    const bus = new Bus();
    const otherTab = new FakeChannel(bus);
    _setVaultOwnershipEnvironmentForTests({ locks, openChannel: () => new FakeChannel(bus) });

    // Alice's client: the next claim of her inbox is held until the test lets it answer
    const base = server.apiFor(aliceId);
    let holdClaim = false;
    let claimOut!: () => void;
    const claimReached = new Promise<void>((resolve) => (claimOut = resolve));
    let answerClaim!: () => void;
    const claimAnswered = new Promise<void>((resolve) => (answerClaim = resolve));
    const api = {
      ...base,
      async get(url: string) {
        if (holdClaim && url.startsWith('/e2e/keyshares')) {
          holdClaim = false;
          claimOut();
          await claimAnswered;
        }
        return base.get(url);
      },
    };
    const vaultNamespace = `v${++vaultSeq}`;
    const alice = new E2EService(aliceId, {
      api: api as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace,
      deviceListCacheMs: 0,
    });
    liveServices.add(alice);
    const vaultName = vaultDbName(aliceId, vaultNamespace);
    await alice.initialize();
    await bob.service.initialize();
    await flushQueue();
    // Bob is known: his share imports without asking the server anything
    await alice.fetchDeviceList(bob.userId, true);
    const sent = await bob.service.encryptMessage('c1', aliceId, 'in flight at the hand-over');

    // a decrypt miss claims the inbox; the answer is on its way
    holdClaim = true;
    const decrypt = alice
      .decryptMessage({ id: 'm1', conversationId: 'c1', authorId: bob.userId, content: sent.envelope })
      .catch((err: unknown) => err);
    await claimReached;

    // another tab of the account asks for the vault: this page agrees at once
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      otherTab.postMessage({ v: 1, type: 'release', vault: _vaultKeyForTests(vaultName), from: 'asker', nonce: 'n1' });
      await vi.waitFor(() => expect(otherTab.received.map((m) => m.type)).toContain('releasing'));
      expect(getVaultOwnershipState(aliceId, vaultName)).toBe('lost');
      // nothing new starts here from now on: no service start, and a task
      // queued behind the claim is refused when its turn comes
      await expect(vaultOwnershipFor(aliceId, vaultName).ensure()).rejects.toMatchObject({ name: 'E2EVaultNotOwnedError' });
      const sharesBefore = server.shares.length;
      const newWork = alice.encryptMessage('c2', bob.userId, 'new work').then(
        () => 'sent',
        (err: unknown) => err
      );
      expect(otherTab.received.map((m) => m.type)).not.toContain('released');

      // the claim's answer arrives: what it was handed reaches the vault
      answerClaim();
      await vi.waitFor(() => expect(otherTab.received.map((m) => m.type)).toContain('released'));
      await decrypt;
      expect(isE2ESessionEnded(await newWork)).toBe(true);
      expect(server.shares.length).toBe(sharesBefore);
    } finally {
      warn.mockRestore();
    }
    const sid = sidOf(sent.envelope);
    const imported = await rawRead(vaultName, `igs:${sid}`);
    const kept = (await rawKeys(vaultName)).filter((key) => key.startsWith('pks:'));
    expect(imported !== undefined || kept.length > 0).toBe(true);
    // and once `released` is out, the vault refuses this page
    expect(vaultOwnershipFor(aliceId, vaultName).token()).toBeNull();
  });

  // ─── A vault a newer version of Voxium wrote (vault.ts, VAULT_DB_VERSION) ──
  //
  // A newer build raises the database's version. This build's opens name a
  // lower one, which the browser refuses with nothing read, written or deleted.

  /** The database as a newer build leaves it: one version up, with records of its own. */
  async function raiseVault(name: string, records: Record<string, unknown>): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, VAULT_DB_VERSION + 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      for (const [key, value] of Object.entries(records)) tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  /** Every record of the raised database, read at its own version. */
  async function raisedRecords(name: string): Promise<{ version: number; records: Record<string, unknown> }> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, VAULT_DB_VERSION + 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const records = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const store = db.transaction('kv', 'readonly').objectStore('kv');
      const keys = store.getAllKeys();
      const values = store.getAll();
      values.onsuccess = () => resolve(Object.fromEntries(keys.result.map((key, i) => [String(key), values.result[i]])));
      values.onerror = () => reject(values.error);
    });
    const version = db.version;
    db.close();
    return { version, records };
  }

  /** The fake server's client for `userId`, with every request it sends written down. */
  function countingApi(server: Server, userId: string) {
    const base = server.apiFor(userId);
    const requests: string[] = [];
    const api = {
      get: (url: string) => (requests.push(`GET ${url}`), base.get(url)),
      put: (url: string, payload: Parameters<typeof base.put>[1]) => (requests.push(`PUT ${url}`), base.put(url, payload)),
      post: (url: string, payload?: Parameters<typeof base.post>[1]) => (requests.push(`POST ${url}`), base.post(url, payload)),
      delete: (url: string, config?: Parameters<typeof base.delete>[1]) => (requests.push(`DELETE ${url}`), base.delete(url, config)),
    };
    return { api, requests };
  }

  /** A key provider that counts every use: a start on a newer vault must not reach it. */
  function countingKeyProvider() {
    const inner = memoryKeyProvider();
    const uses = { count: 0 };
    const provider: PickleKeyProvider = {
      load: (userId) => (uses.count++, inner.load(userId)),
      save: (userId, key) => (uses.count++, inner.save(userId, key)),
      remove: (userId) => (uses.count++, inner.remove(userId)),
    };
    return { provider, uses };
  }

  it('a start on a vault a newer version raised stops at the owner stamp: no request, no pickle key, the database as it was', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const vaultNamespace = `v${++vaultSeq}`;
    const vaultName = vaultDbName(userId, vaultNamespace);
    const newer = { device_id: 'newer-device', account_pickle: 'pickled-by-a-newer-build', [VAULT_OWNER_KEY]: 'newer-page' };
    await raiseVault(vaultName, newer);

    const { api, requests } = countingApi(server, userId);
    const { provider, uses } = countingKeyProvider();
    const service = new E2EService(userId, {
      api: api as unknown as E2EServiceOptions['api'],
      keyProvider: provider,
      wasmInput: wasmBytes,
      vaultNamespace,
      deviceListCacheMs: 0,
    });
    liveServices.add(service);
    _setVaultOwnershipEnvironmentForTests({ locks: new FakeLocks(), openChannel: null });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // what the gate does before the app mounts: its token write is refused,
      // and the page owns the vault with the write left to the start
      await expect(acquireVaultOwnership(userId, { vaultName })).resolves.toBe('owned');
      const started = service.initialize();
      await expect(started).rejects.toSatisfy(isVaultNewerThanBuild);
      await expect(started).rejects.not.toSatisfy(isE2ESessionEnded);
      // a later start (a voice join, a reload of the panel) stops the same way
      await expect(service.initialize()).rejects.toSatisfy(isVaultNewerThanBuild);
    } finally {
      warn.mockRestore();
    }
    expect(requests).toEqual([]);
    expect(uses.count).toBe(0);
    expect(server.users.get(userId)?.devices.size ?? 0).toBe(0);
    // not a vault lost to another page: no screen of a lost vault
    expect(getVaultOwnershipState(userId, vaultName)).toBe('owned');
    expect(await raisedRecords(vaultName)).toEqual({ version: VAULT_DB_VERSION + 1, records: newer });
  });

  it('a vault raised after this page claimed it: the start’s owner check refuses it the same way', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const vaultNamespace = `v${++vaultSeq}`;
    const vaultName = vaultDbName(userId, vaultNamespace);
    const { api, requests } = countingApi(server, userId);
    const { provider, uses } = countingKeyProvider();
    const service = new E2EService(userId, {
      api: api as unknown as E2EServiceOptions['api'],
      keyProvider: provider,
      wasmInput: wasmBytes,
      vaultNamespace,
      deviceListCacheMs: 0,
    });
    liveServices.add(service);
    _setVaultOwnershipEnvironmentForTests({ locks: new FakeLocks(), openChannel: null });
    await expect(acquireVaultOwnership(userId, { vaultName })).resolves.toBe('owned');
    const token = vaultOwnershipFor(userId, vaultName).token();
    expect(token).not.toBeNull();

    await raiseVault(vaultName, { account_pickle: 'pickled-by-a-newer-build' });
    await expect(service.initialize()).rejects.toSatisfy(isVaultNewerThanBuild);
    expect(requests).toEqual([]);
    expect(uses.count).toBe(0);
    expect(getVaultOwnershipState(userId, vaultName)).toBe('owned');
    expect(await raisedRecords(vaultName)).toEqual({
      version: VAULT_DB_VERSION + 1,
      records: { [VAULT_OWNER_KEY]: token, account_pickle: 'pickled-by-a-newer-build' },
    });
  });

  it('a running service whose vault a newer version raises claims nothing more: the share waits on the server, nothing is deleted', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const { api, requests } = countingApi(server, userId);
    const alice = makeDevice(server, userId, { api });
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    await bob.service.encryptMessage('c1', alice.userId, 'sent before the raise');
    const waiting = () => server.shares.filter((s) => s.recipientUserId === alice.userId);
    expect(waiting().length).toBeGreaterThan(0);

    const vaultName = vaultNameOf(alice);
    const before = await rawKeys(vaultName);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await raiseVault(vaultName, { account_pickle: 'pickled-by-a-newer-build' });
      const sentBefore = requests.length;
      const claim = (alice.service as unknown as { claimKeyShares(): Promise<number> }).claimKeyShares();
      await expect(claim).rejects.toSatisfy(isVaultNewerThanBuild);
      // stopped at its first read of the vault: no claim went out, nothing was acknowledged
      expect(requests.slice(sentBefore)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(waiting().every((s) => s.leasedUntil === null)).toBe(true);
    const after = await raisedRecords(vaultName);
    expect(after.version).toBe(VAULT_DB_VERSION + 1);
    // every record this build had written is still there, under the newer build's own
    expect(Object.keys(after.records)).toEqual(expect.arrayContaining(before));
    expect(after.records.account_pickle).toBe('pickled-by-a-newer-build');
  });

  /** Every record of the vault at this build's version, read raw (no fence). */
  async function currentRecords(name: string): Promise<Record<string, unknown>> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, VAULT_DB_VERSION);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const records = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const store = db.transaction('kv', 'readonly').objectStore('kv');
      const keys = store.getAllKeys();
      const values = store.getAll();
      values.onsuccess = () => resolve(Object.fromEntries(keys.result.map((key, i) => [String(key), values.result[i]])));
      values.onerror = () => reject(values.error);
    });
    db.close();
    return records;
  }

  const claimOf = (service: E2EService) => (service as unknown as { claimKeyShares(): Promise<number> }).claimKeyShares();

  it('a vault raised between a claim’s owner check and its record: the claim is not sent, so no page is leased for this device', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const { api, requests } = countingApi(server, userId);
    const alice = makeDevice(server, userId, { api });
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    await bob.service.encryptMessage('c1', alice.userId, 'sent before the raise');
    const waiting = () => server.shares.filter((s) => s.recipientUserId === alice.userId);
    expect(waiting().length).toBeGreaterThan(0);

    const vaultName = vaultNameOf(alice);
    const vault = vaultOf(alice.service);
    const recordClaim = vault.putClaimSent.bind(vault);
    vi.spyOn(vault, 'putClaimSent').mockImplementation(async () => {
      // the owner check passed; a newer version raises the database before the claim's record
      await raiseVault(vaultName, {});
      return recordClaim();
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sentBefore = requests.length;
      await expect(claimOf(alice.service)).rejects.toSatisfy(isVaultNewerThanBuild);
      expect(requests.slice(sentBefore).filter((r) => r.includes('/e2e/keyshares'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(waiting().length).toBeGreaterThan(0);
    expect(waiting().every((s) => s.leasedUntil === null)).toBe(true);
  });

  it('a vault raised while a claimed share is imported: the share stays kept, no Olm step is committed, nothing is acknowledged', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const { api, requests } = countingApi(server, userId);
    const alice = makeDevice(server, userId, { api });
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    // Bob is known: his share imports without asking the server anything
    await alice.service.fetchDeviceList(bob.userId, true);
    await bob.service.encryptMessage('c1', alice.userId, 'in flight at the raise');

    const vaultName = vaultNameOf(alice);
    const before = await currentRecords(vaultName);
    const vault = vaultOf(alice.service);
    const store = vault.putInboundGroupSession.bind(vault);
    const storing = vi.spyOn(vault, 'putInboundGroupSession').mockImplementation(async (sessionId, record) => {
      // the share is claimed and kept; a newer version raises the database as its session is stored
      await raiseVault(vaultName, {});
      return store(sessionId, record);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sentBefore = requests.length;
    try {
      // A failure of the storage: the share is kept, and the run ends with the
      // page (or at its next access to the vault, refused the same way)
      const imported = await claimOf(alice.service).catch((err: unknown) => {
        if (!isVaultNewerThanBuild(err)) throw err;
        return 0;
      });
      expect(imported).toBe(0);
      expect(storing).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    const after = (await raisedRecords(vaultName)).records;
    const keysOf = (records: Record<string, unknown>, prefix: string) => Object.keys(records).filter((k) => k.startsWith(prefix)).sort();
    // the share claimed before the raise is still kept, for the build that raised the vault
    expect(keysOf(after, 'pks:')).toHaveLength(1);
    expect(keysOf(before, 'pks:')).toHaveLength(0);
    // no Olm step committed: the account and the pairwise sessions are as they were before the claim
    expect(after.account).toEqual(before.account);
    expect(keysOf(after, 'session:')).toEqual(keysOf(before, 'session:'));
    for (const key of keysOf(before, 'session:')) expect(after[key]).toEqual(before[key]);
    // nothing stored of the share's session, nothing acknowledged
    expect(keysOf(after, 'igs:')).toEqual(keysOf(before, 'igs:'));
    expect(keysOf(after, 'pka:')).toEqual([]);
    expect(requests.slice(sentBefore).filter((r) => r.startsWith('POST /e2e/keyshares/ack'))).toEqual([]);
  });

  it('a decrypt on a vault a newer version raised fails as the storage does: it rejects, is no end of the session, and caches nothing', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const sent = await bob.service.encryptMessage('c1', alice.userId, 'sent before the raise');
    const message = { id: `m-${uniq}`, conversationId: 'c1', authorId: bob.userId, content: sent.envelope };

    const vaultName = vaultNameOf(alice);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await raiseVault(vaultName, {});
      const refused = alice.service.decryptMessage(message, { storageFailureRejects: true });
      await expect(refused).rejects.toSatisfy(isVaultNewerThanBuild);
      await expect(refused).rejects.not.toSatisfy(isE2ESessionEnded);
    } finally {
      warn.mockRestore();
    }
    const after = (await raisedRecords(vaultName)).records;
    expect(Object.keys(after).filter((k) => k.startsWith('pt:') || k.startsWith('mi:'))).toEqual([]);
  });
});

// ─── The repairs that ship with one owner per vault ──────────────────────────
//
// Both run only in a service the page owns the vault for (initialize asks the
// ownership first). Each restart below is a later start of the SAME device in
// the same page (same vault, same key provider): what a reload does.
describe('E2EService — the repairs that ship with one owner per vault', () => {
  const vaultNameOf = (device: { userId: string; vaultNamespace: string }) => vaultDbName(device.userId, device.vaultNamespace);
  const accountOf = (service: E2EService) =>
    (service as unknown as { account: { fallbackKey(): { keyId: string; key: string } | null | undefined; oneTimeKeys(): unknown[] } }).account;

  function rawDelete(name: string, key: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').delete(key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  }

  function rawRead(name: string, key: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const get = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        get.onsuccess = () => {
          db.close();
          resolve(get.result);
        };
      };
    });
  }

  /**
   * The device's client, recording every POST, whose key uploads can be
   * refused (429) on demand, and whose GETs a test may answer itself
   * (`answerGets`: a hook answering undefined leaves the GET to the server).
   */
  function keyUploadRecorder(server: Server, userId: string) {
    const base = server.apiFor(userId);
    const posts: Array<{ url: string; body: { oneTimeKeys?: unknown[]; fallbackKey?: { key: string } } }> = [];
    const puts: Array<{ url: string; body: { fallbackKey?: { key: string } } }> = [];
    let refuseKeys = false;
    let getHook: ((url: string) => Promise<unknown> | undefined) | null = null;
    const api = {
      ...base,
      async get(url: string) {
        const own = getHook?.(url);
        return own ?? base.get(url);
      },
      async post(url: string, body?: unknown) {
        posts.push({ url, body: (body ?? {}) as (typeof posts)[number]['body'] });
        if (refuseKeys && url === '/e2e/devices/me/keys') {
          throw Object.assign(new Error('429: Too many requests'), { response: { status: 429 } });
        }
        return base.post(url, body as never);
      },
      async put(url: string, body?: unknown) {
        puts.push({ url, body: (body ?? {}) as (typeof puts)[number]['body'] });
        return base.put(url, body as never);
      },
    };
    const keyUploads = () => posts.filter((p) => p.url === '/e2e/devices/me/keys');
    return {
      api,
      posts,
      puts,
      keyUploads,
      refuse: (on: boolean) => {
        refuseKeys = on;
      },
      answerGets: (hook: ((url: string) => Promise<unknown> | undefined) | null) => {
        getHook = hook;
      },
    };
  }

  function deviceOver(userId: string, api: unknown, opts: { keyProvider?: PickleKeyProvider; vaultNamespace?: string } = {}) {
    const keyProvider = opts.keyProvider ?? memoryKeyProvider();
    const vaultNamespace = opts.vaultNamespace ?? `v${++vaultSeq}`;
    const service = new E2EService(userId, {
      api: api as E2EServiceOptions['api'],
      keyProvider,
      wasmInput: wasmBytes,
      vaultNamespace,
      deviceListCacheMs: 0,
    });
    liveServices.add(service);
    return { userId, service, keyProvider, vaultNamespace };
  }

  it('drops every outbound group session once, at the first start that carries the repair, and never again', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    const first = await alice.service.encryptMessage('c1', bob.userId, 'one');
    expect(await rawRead(vaultNameOf(alice), `repair:${OUTBOUND_ROTATION_REPAIR}`)).toMatchObject({ at: expect.any(Number) });

    // a vault from before the repair: its record is not there
    await alice.service.dispose();
    await rawDelete(vaultNameOf(alice), `repair:${OUTBOUND_ROTATION_REPAIR}`);
    const restarted = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await restarted.service.initialize();
    const second = await restarted.service.encryptMessage('c1', bob.userId, 'two');
    expect(sidOf(second.envelope)).not.toBe(sidOf(first.envelope));
    expect((await bob.service.decryptMessage({ id: 'm2', conversationId: 'c1', authorId: alice.userId, content: second.envelope })).text).toBe('two');
    expect(await rawRead(vaultNameOf(alice), `repair:${OUTBOUND_ROTATION_REPAIR}`)).toMatchObject({ at: expect.any(Number) });

    // recorded: a later start keeps the session
    await restarted.service.dispose();
    const again = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await again.service.initialize();
    const third = await again.service.encryptMessage('c1', bob.userId, 'three');
    expect(sidOf(third.envelope)).toBe(sidOf(second.envelope));
  });

  it('a failed outbound repair never fails the start, records nothing, and runs at the next start', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    const first = await alice.service.encryptMessage('c1', bob.userId, 'one');
    await alice.service.dispose();
    await rawDelete(vaultNameOf(alice), `repair:${OUTBOUND_ROTATION_REPAIR}`);

    const drop = vi.spyOn(E2EVault.prototype, 'deleteAllOutboundGroupSessions')
      .mockRejectedValueOnce(new DOMException('the disk is full', 'QuotaExceededError'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const restarted = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    try {
      await expect(restarted.service.initialize()).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
      drop.mockRestore();
    }
    expect(await rawRead(vaultNameOf(alice), `repair:${OUTBOUND_ROTATION_REPAIR}`)).toBeUndefined();
    const still = await restarted.service.encryptMessage('c1', bob.userId, 'still the old session');
    expect(sidOf(still.envelope)).toBe(sidOf(first.envelope));

    await restarted.service.dispose();
    const again = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await again.service.initialize();
    const rotated = await again.service.encryptMessage('c1', bob.userId, 'a new one');
    expect(sidOf(rotated.envelope)).not.toBe(sidOf(first.envelope));
  });

  const DAY = FALLBACK_ROTATION_MIN_INTERVAL_MS;
  const UPLOAD_RECORD = `repair:${FALLBACK_KEY_UPLOAD_RECORD}`;

  function rawPut(name: string, key: string, value: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  }

  /**
   * As if the device had been away: its last fallback key upload a day ago
   * and more (or none: `upload: null`, a vault from before this build), its
   * last claim of the inbox long enough ago that no page of it is leased.
   */
  async function awayFor(vaultName: string, opts: { upload?: null } = {}) {
    if (opts.upload === null) await rawDelete(vaultName, UPLOAD_RECORD);
    else await rawPut(vaultName, UPLOAD_RECORD, { at: Date.now() - DAY - 60_000 });
    await rawPut(vaultName, 'claim_sent', { at: Date.now() - 5 * 60_000 });
  }

  /** A later start of `device` in the same page (same vault, same key provider), over `api`. */
  const restartOver = (device: { userId: string; keyProvider: PickleKeyProvider; vaultNamespace: string }, api: unknown) =>
    deviceOver(device.userId, api, { keyProvider: device.keyProvider, vaultNamespace: device.vaultNamespace });

  it('rotates the fallback key at the first start that may, once a day at most, and a message built on the key it replaced still opens', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    // the registration recorded its upload
    expect(await rawRead(vaultNameOf(alice), UPLOAD_RECORD)).toMatchObject({ at: expect.any(Number) });
    await alice.service.dispose();
    // a vault from before this build: no record, the server's key possibly without its private half
    await awayFor(vaultNameOf(alice), { upload: null });
    const atRegistration = server.deviceOf(alice.userId, deviceId).fallbackKey!.key;

    // the pool is empty: Bob's first message to the device rides the fallback key
    server.deviceOf(alice.userId, deviceId).oneTimeKeys.length = 0;
    const envelope = await bob.service.encryptToDevice(alice.userId, deviceId, 'over the fallback key');

    const before = Date.now();
    const restarted = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await restarted.service.initialize();
    await flushQueue();
    const rotated = server.deviceOf(alice.userId, deviceId).fallbackKey!.key;
    expect(rotated).not.toBe(atRegistration);
    expect(accountOf(restarted.service).fallbackKey()).toBeFalsy(); // published, and marked so
    expect(((await rawRead(vaultNameOf(alice), UPLOAD_RECORD)) as { at: number }).at).toBeGreaterThanOrEqual(before);
    // the message built on the key it replaced still opens: the engine keeps the key before
    expect(await restarted.service.decryptFromDevice(bob.userId, bob.service.deviceId, envelope)).toBe('over the fallback key');

    // the next start, within the day: the same key
    await restarted.service.dispose();
    await rawPut(vaultNameOf(alice), 'claim_sent', { at: Date.now() - 5 * 60_000 });
    const again = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await again.service.initialize();
    await flushQueue();
    expect(server.deviceOf(alice.userId, deviceId).fallbackKey!.key).toBe(rotated);

    // a day later: a new one
    await again.service.dispose();
    await awayFor(vaultNameOf(alice));
    const later = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await later.service.initialize();
    await flushQueue();
    expect(server.deviceOf(alice.userId, deviceId).fallbackKey!.key).not.toBe(rotated);
  });

  it('the engine keeps ONE key before the current one: a message built on a key two rotations old no longer opens', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    await alice.service.dispose();
    server.deviceOf(alice.userId, deviceId).oneTimeKeys.length = 0;
    const envelope = await bob.service.encryptToDevice(alice.userId, deviceId, 'two keys ago');

    // two rotations, a day apart (the record aged by hand, the clock left alone)
    let current = alice;
    for (let i = 0; i < 2; i++) {
      await awayFor(vaultNameOf(alice));
      const before = server.deviceOf(alice.userId, deviceId).fallbackKey!.key;
      const next = makeDevice(server, alice.userId, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
      await next.service.initialize();
      await flushQueue();
      expect(server.deviceOf(alice.userId, deviceId).fallbackKey!.key).not.toBe(before);
      if (i === 0) await next.service.dispose();
      current = next;
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const opened = await current.service.decryptFromDevice(bob.userId, bob.service.deviceId, envelope).catch(() => null);
      expect(opened).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  /**
   * A device whose last fallback key upload is a day old and more, restarted
   * over a client a case arranges; answers what the restart uploaded.
   * `approved: false`: a second device of the account, without the account
   * key (it claims master-secret transfers at its start).
   */
  async function restartAfterADay(
    arrange: (ctx: {
      vaultName: string;
      answerGets: (hook: ((url: string) => Promise<unknown> | undefined) | null) => void;
    }) => Promise<void> | void,
    opts: { approved?: boolean } = {}
  ) {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    if (opts.approved === false) {
      const phone = makeDevice(server, userId);
      await phone.service.initialize();
      await flushQueue();
    }
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    const held = server.deviceOf(userId, deviceId).fallbackKey!.key;
    await alice.service.dispose();
    const vaultName = vaultDbName(userId, alice.vaultNamespace);
    // on its own, this start would rotate
    await awayFor(vaultName);
    await arrange({ vaultName, answerGets: recorder.answerGets });
    const uploadsBefore = recorder.keyUploads().length;
    const next = restartOver(alice, recorder.api);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug');
    let notRotated: string[];
    let warned: string[];
    try {
      await expect(next.service.initialize()).resolves.toBeUndefined();
      await flushQueue();
      const lines = (spy: typeof warn) =>
        spy.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.startsWith('e2e: the fallback key is not rotated'));
      warned = lines(warn);
      notRotated = [...lines(debug), ...warned];
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
    recorder.answerGets(null);
    return {
      notRotated,
      warned,
      held,
      now: server.deviceOf(userId, deviceId).fallbackKey!.key,
      fallbackUploads: recorder.keyUploads().slice(uploadsBefore).filter((u) => u.body.fallbackKey),
      unpublished: accountOf(next.service).fallbackKey(),
      record: (await rawRead(vaultName, UPLOAD_RECORD)) as { at: number } | undefined,
    };
  }

  it.each([true, false])('rotates a day after the last upload when nothing holds it back (approved: %s; the control of the cases below)', async (approved) => {
    const after = await restartAfterADay(() => {}, { approved });
    expect(after.now).not.toBe(after.held);
    expect(after.fallbackUploads).toHaveLength(1);
    expect(after.notRotated).toEqual([]);
  });

  const failOnce = (match: (url: string) => boolean) => {
    let armed = true;
    return (url: string) => {
      if (!armed || !match(url)) return undefined;
      armed = false;
      return Promise.reject(Object.assign(new Error('503: service unavailable'), { response: { status: 503 } }));
    };
  };

  type Arrange = Parameters<typeof restartAfterADay>[0];
  it.each<{ label: string; arrange: Arrange; reason: string; approved?: boolean; warns?: boolean }>([
    {
      label: 'the key-share claim of the start failed',
      reason: 'did not empty the inbox',
      arrange: ({ answerGets }) =>
        answerGets(failOnce((url) => url.startsWith('/e2e/keyshares'))),
    },
    {
      label: 'the key-share claim stopped at its cap (the inbox not emptied)',
      reason: 'did not empty the inbox',
      arrange: ({ answerGets }) =>
        // full pages of elements the claim cannot use: every one counts as a page
        answerGets((url) =>
          url.startsWith('/e2e/keyshares')
            ? Promise.resolve({ data: { success: true, data: { shares: new Array(E2E_LIMITS.KEYSHARE_CLAIM_MAX).fill(null), leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS } } })
            : undefined
        ),
    },
    {
      label: 'a kept share waits in the vault for a later start',
      reason: 'key shares kept in the vault',
      // it can hold the rotation back for several starts: a warning, once
      warns: true,
      arrange: async ({ vaultName, answerGets }) => {
        const share = {
          id: 'kept-share-1',
          createdAt: '2026-11-20T00:00:00.000Z',
          senderUserId: 'carol-unreachable',
          senderDeviceId: 'carolDevice01',
          conversationId: 'c1',
          sessionId: 'kept-session',
          body: buildE2EEnvelope(0, 'QUJD'),
        };
        await rawPut(vaultName, `pks:${share.createdAt}|${share.id}`, { share, attempts: 0, receivedAt: Date.now(), leased: true });
        // its sender cannot be looked up now: kept for a later start
        answerGets((url) =>
          url.startsWith('/e2e/devices/carol-unreachable')
            ? Promise.reject(Object.assign(new Error('503: service unavailable'), { response: { status: 503 } }))
            : undefined
        );
      },
    },
    {
      label: 'the master-secret transfers of the start could not be read',
      reason: 'master-secret transfers of this start were not read',
      arrange: ({ answerGets }) => answerGets(failOnce((url) => url.startsWith('/e2e/master-transfers'))),
      approved: false,
    },
    {
      label: 'a claim made moments before this start may still hold a page leased',
      reason: 'may still hold a page',
      arrange: ({ vaultName }) =>
        rawPut(vaultName, 'claim_sent', { at: Date.now() - 10_000 }),
    },
    {
      label: 'the last upload is less than a day old',
      reason: 'less than a day old',
      arrange: ({ vaultName }) =>
        rawPut(vaultName, UPLOAD_RECORD, { at: Date.now() - 60_000 }),
    },
  ])('does not rotate when $label', async ({ arrange, reason, approved, warns }) => {
    const after = await restartAfterADay(arrange, { approved });
    expect(after.notRotated).toHaveLength(1);
    expect(after.notRotated[0]).toContain(reason);
    expect(after.warned).toHaveLength(warns ? 1 : 0);
    // no id and no key material in the line
    for (const material of ['kept-share-1', 'kept-session', 'carol', 'QUJD']) expect(after.notRotated[0]).not.toContain(material);
    expect(after.now).toBe(after.held);
    expect(after.fallbackUploads).toEqual([]);
    expect(after.unpublished).toBeFalsy(); // no key made to be sent later either
  });

  it('a clock set back behind the last upload neither rotates now nor never: the record moves to the time read now', async () => {
    let dated = 0;
    const after = await restartAfterADay(async ({ vaultName }) => {
      dated = Date.now() + 10 * DAY;
      await rawPut(vaultName, UPLOAD_RECORD, { at: dated });
    });
    expect(after.now).toBe(after.held);
    expect(after.fallbackUploads).toEqual([]);
    expect(after.record!.at).toBeLessThanOrEqual(Date.now());
    expect(after.record!.at).toBeLessThan(dated);
    expect(after.notRotated[0]).toContain('the clock reads earlier than the last upload');
  });

  it('an account in the vault that is not the one the service read (another writer) uploads no key, and says so in one line', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    const held = server.deviceOf(userId, deviceId).fallbackKey!.key;
    await alice.service.dispose();
    const vaultName = vaultDbName(userId, alice.vaultNamespace);
    await awayFor(vaultName);
    server.deviceOf(userId, deviceId).oneTimeKeys.length = 0; // the pool is low too

    // while the start's claim is out, a tab of an older build saves its own copy of the account
    let reached!: () => void;
    const claimOut = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    recorder.answerGets((url) => {
      if (!url.startsWith('/e2e/keyshares')) return undefined;
      recorder.answerGets(null);
      reached();
      return released.then(() => server.apiFor(userId).get(url));
    });
    const uploadsBefore = recorder.keyUploads().length;
    const next = restartOver(alice, recorder.api);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await next.service.initialize();
      await claimOut;
      const stored = (await rawRead(vaultName, 'account')) as string;
      await rawPut(vaultName, 'account', `${stored}-saved-by-another-writer`);
      release();
      await flushQueue();
      expect(recorder.keyUploads().slice(uploadsBefore)).toEqual([]);
      expect(server.deviceOf(userId, deviceId).fallbackKey!.key).toBe(held);
      const lines = warn.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('not the one this tab saved last'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain(stored.slice(0, 16));
    } finally {
      warn.mockRestore();
    }
  });

  it('does not rotate at the start that registered the device: that registration uploaded one', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    expect(recorder.puts.filter((p) => p.url === '/e2e/devices')).toHaveLength(1);
    expect(recorder.keyUploads().filter((p) => p.body.fallbackKey)).toEqual([]);
    expect(await rawRead(vaultDbName(userId, alice.vaultNamespace), UPLOAD_RECORD)).toMatchObject({ at: expect.any(Number) });
  });

  it('a refused fallback upload never fails the start, is never marked published, holds the pool back, and goes again unchanged', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    const held = server.deviceOf(userId, deviceId).fallbackKey!.key;
    const vaultName = vaultDbName(userId, alice.vaultNamespace);

    // the next start may rotate (a vault from before this build), but the
    // server refuses key uploads (429), and the pool is low
    server.deviceOf(userId, deviceId).oneTimeKeys.length = 0;
    recorder.refuse(true);
    await alice.service.dispose();
    await awayFor(vaultName, { upload: null });
    const refused = deviceOver(userId, recorder.api, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const uploadsBefore = recorder.keyUploads().length;
    const startedAt = Date.now();
    try {
      await expect(refused.service.initialize()).resolves.toBeUndefined();
      await flushQueue();
    } finally {
      warn.mockRestore();
    }
    const attempts = recorder.keyUploads().slice(uploadsBefore);
    expect(attempts).toHaveLength(1); // the fallback key alone: no one-time key was made beside it
    expect(attempts[0].body.oneTimeKeys).toBeUndefined();
    const attempted = attempts[0].body.fallbackKey!.key;
    expect(attempted).not.toBe(held);
    expect(server.deviceOf(userId, deviceId).fallbackKey!.key).toBe(held);
    expect(accountOf(refused.service).fallbackKey()?.key).toBe(attempted); // not marked published
    expect(accountOf(refused.service).oneTimeKeys()).toEqual([]);
    // the record of a key made to be sent, written before the upload: it stays
    expect(((await rawRead(vaultName, UPLOAD_RECORD)) as { at: number }).at).toBeGreaterThanOrEqual(startedAt);

    // the start after: that same key goes again (none made in its place), then the pool
    recorder.refuse(false);
    await refused.service.dispose();
    const next = deviceOver(userId, recorder.api, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    const uploadsAtNext = recorder.keyUploads().length;
    const sentAt = Date.now();
    await next.service.initialize();
    await flushQueue();
    const uploads = recorder.keyUploads().slice(uploadsAtNext);
    expect(uploads.map((u) => (u.body.fallbackKey ? 'fallback' : 'one-time'))).toEqual(['fallback', 'one-time']);
    expect(uploads[0].body.fallbackKey!.key).toBe(attempted);
    expect(server.deviceOf(userId, deviceId).fallbackKey!.key).toBe(attempted);
    expect(accountOf(next.service).fallbackKey()).toBeFalsy();
    expect(((await rawRead(vaultName, UPLOAD_RECORD)) as { at: number }).at).toBeGreaterThanOrEqual(sentAt);
  });

  it('a re-registration carries the fallback key a refused upload left unpublished, and makes no other', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    recorder.refuse(true);
    await alice.service.dispose();
    await awayFor(vaultDbName(userId, alice.vaultNamespace), { upload: null });
    const refused = deviceOver(userId, recorder.api, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await refused.service.initialize();
      await flushQueue();
    } finally {
      warn.mockRestore();
    }
    const pending = accountOf(refused.service).fallbackKey()!.key;

    // the server lost the device: the next start registers it again
    server.userOf(userId).devices.delete(refused.service.deviceId);
    recorder.refuse(false);
    await refused.service.dispose();
    const next = deviceOver(userId, recorder.api, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    await next.service.initialize();
    await flushQueue();
    expect(recorder.puts.filter((p) => p.url === '/e2e/devices').at(-1)!.body.fallbackKey!.key).toBe(pending);
    expect(server.deviceOf(userId, next.service.deviceId).fallbackKey!.key).toBe(pending);
  });

  it('replenishOneTimeKeys sends a fallback key left unpublished first, alone, and makes no one-time key while it is refused', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    server.deviceOf(userId, alice.service.deviceId).oneTimeKeys.length = 0;
    recorder.refuse(true);
    await alice.service.dispose();
    await awayFor(vaultDbName(userId, alice.vaultNamespace), { upload: null });
    const refused = deviceOver(userId, recorder.api, { keyProvider: alice.keyProvider, vaultNamespace: alice.vaultNamespace });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await refused.service.initialize();
      await flushQueue();
      const before = recorder.keyUploads().length;
      await refused.service.replenishOneTimeKeys();
      expect(recorder.keyUploads().slice(before).map((u) => Object.keys(u.body).sort())).toEqual([['deviceId', 'fallbackKey']]);
      expect(accountOf(refused.service).oneTimeKeys()).toEqual([]);
    } finally {
      warn.mockRestore();
    }

    recorder.refuse(false);
    const before = recorder.keyUploads().length;
    await refused.service.replenishOneTimeKeys();
    expect(recorder.keyUploads().slice(before).map((u) => (u.body.fallbackKey ? 'fallback' : 'one-time'))).toEqual(['fallback', 'one-time']);
    expect(accountOf(refused.service).fallbackKey()).toBeFalsy();
    expect(server.deviceOf(userId, refused.service.deviceId).oneTimeKeys.length).toBeGreaterThan(0);
  });

  it('makes no fallback key and sends nothing when the record cannot be written first, and the start succeeds', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    const held = server.deviceOf(userId, deviceId).fallbackKey!.key;
    await alice.service.dispose();
    const vaultName = vaultDbName(userId, alice.vaultNamespace);
    // on its own this start would rotate, and top the low pool up
    await awayFor(vaultName, { upload: null });
    server.deviceOf(userId, deviceId).oneTimeKeys.length = 0;

    const putRepair = E2EVault.prototype.putRepair;
    const put = vi.spyOn(E2EVault.prototype, 'putRepair').mockImplementation(function (this: E2EVault, name: string) {
      if (name === FALLBACK_KEY_UPLOAD_RECORD) return Promise.reject(new DOMException('the disk is full', 'QuotaExceededError'));
      return putRepair.call(this, name);
    });
    const uploadsBefore = recorder.keyUploads().length;
    const next = restartOver(alice, recorder.api);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let lines: string[];
    try {
      await expect(next.service.initialize()).resolves.toBeUndefined();
      await flushQueue();
      lines = warn.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('its record could not be written'));
    } finally {
      warn.mockRestore();
      put.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(recorder.keyUploads().slice(uploadsBefore)).toEqual([]); // no fallback key, no one-time keys
    expect(accountOf(next.service).fallbackKey()).toBeFalsy(); // none made to be sent later
    expect(server.deviceOf(userId, deviceId).fallbackKey!.key).toBe(held);
    expect(await rawRead(vaultName, UPLOAD_RECORD)).toBeUndefined();
  });

  it('the registration writes the record before it sends anything, and sends nothing when it cannot', async () => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const order: string[] = [];
    const putRepair = E2EVault.prototype.putRepair;
    let failRecord = true;
    const put = vi.spyOn(E2EVault.prototype, 'putRepair').mockImplementation(function (this: E2EVault, name: string) {
      if (name === FALLBACK_KEY_UPLOAD_RECORD) {
        order.push('record');
        if (failRecord) return Promise.reject(new DOMException('the disk is full', 'QuotaExceededError'));
      }
      return putRepair.call(this, name);
    });
    const api = {
      ...recorder.api,
      put: (url: string, body?: unknown) => {
        order.push(`PUT ${url}`);
        return recorder.api.put(url, body);
      },
    };
    try {
      const first = deviceOver(userId, api);
      await expect(first.service.initialize()).rejects.toMatchObject({ name: 'QuotaExceededError' });
      expect(order).toEqual(['record']); // nothing was sent
      expect(server.users.get(userId)?.devices.size ?? 0).toBe(0);
      await first.service.dispose();

      failRecord = false;
      order.length = 0;
      const second = deviceOver(userId, api, { keyProvider: first.keyProvider, vaultNamespace: first.vaultNamespace });
      await second.service.initialize();
      await flushQueue();
      expect(order.slice(0, 2)).toEqual(['record', 'PUT /e2e/devices']);
      expect(order).toContain('record'); // and again once the server took it
      expect(order.filter((o) => o === 'record')).toHaveLength(2);
    } finally {
      put.mockRestore();
    }
  });

  it.each<{ when: string; closeAt: 'answer' | 'record' }>([
    { when: 'before anything else is saved', closeAt: 'answer' },
    { when: 'after the account was saved, before the record that follows', closeAt: 'record' },
  ])('a page closed after the server took a rotated key ($when) leaves the record: the next start does not rotate again', async ({ closeAt }) => {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const recorder = keyUploadRecorder(server, userId);
    const alice = deviceOver(userId, recorder.api);
    await alice.service.initialize();
    await flushQueue();
    const deviceId = alice.service.deviceId;
    const held = server.deviceOf(userId, deviceId).fallbackKey!.key;
    await alice.service.dispose();
    const vaultName = vaultDbName(userId, alice.vaultNamespace);
    await awayFor(vaultName, { upload: null }); // this start rotates

    // the closing page: the server takes its upload, then the page goes
    let answered = false;
    let closing: E2EService | null = null;
    const api = {
      ...recorder.api,
      post: async (url: string, body?: unknown) => {
        const res = await recorder.api.post(url, body);
        if (url === '/e2e/devices/me/keys' && (body as { fallbackKey?: unknown }).fallbackKey) {
          answered = true;
          if (closeAt === 'answer') void closing!.dispose();
        }
        return res;
      },
    };
    const closed = restartOver(alice, api);
    closing = closed.service;
    const vault = (closed.service as unknown as { vault: E2EVault }).vault;
    const putRepair = vault.putRepair.bind(vault);
    vi.spyOn(vault, 'putRepair').mockImplementation((name: string) => {
      if (closeAt === 'record' && answered && name === FALLBACK_KEY_UPLOAD_RECORD) {
        void closed.service.dispose();
        return Promise.reject(new E2EVaultClosedError());
      }
      return putRepair(name);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await closed.service.initialize();
      await flushQueue();
    } finally {
      warn.mockRestore();
    }
    expect(answered).toBe(true);
    const rotated = server.deviceOf(userId, deviceId).fallbackKey!.key;
    expect(rotated).not.toBe(held);
    expect(await rawRead(vaultName, UPLOAD_RECORD)).toMatchObject({ at: expect.any(Number) });
    await closed.service.dispose();

    // the next start, moments later: no claim of an earlier page can hold anything leased
    await rawPut(vaultName, 'claim_sent', { at: Date.now() - 5 * 60_000 });
    const uploadsBefore = recorder.keyUploads().length;
    const next = restartOver(alice, recorder.api);
    await next.service.initialize();
    await flushQueue();
    const sent = recorder.keyUploads().slice(uploadsBefore).filter((u) => u.body.fallbackKey);
    // at most the same key again (it was not marked published), never a new one
    expect(sent.every((u) => u.body.fallbackKey!.key === rotated)).toBe(true);
    expect(sent).toHaveLength(closeAt === 'answer' ? 1 : 0);
    expect(server.deviceOf(userId, deviceId).fallbackKey!.key).toBe(rotated);
    expect(accountOf(next.service).fallbackKey()).toBeFalsy();
  });

  it('a claim whose time cannot be recorded still claims: the record is advisory', async () => {
    uniq++;
    const server = createFakeServer();
    const alice = makeParty(server, 'alice');
    const bob = makeParty(server, 'bob');
    await alice.service.initialize();
    await bob.service.initialize();
    await flushQueue();
    const sent = await bob.service.encryptMessage('c1', alice.userId, 'claimed all the same');
    const vault = (alice.service as unknown as { vault: E2EVault }).vault;
    const put = vi.spyOn(vault, 'putClaimSent').mockRejectedValue(new DOMException('the disk is full', 'QuotaExceededError'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const shown = await alice.service.decryptMessage({ id: 'm1', conversationId: 'c1', authorId: bob.userId, content: sent.envelope });
      expect(shown.text).toBe('claimed all the same');
      expect(put).toHaveBeenCalled();
    } finally {
      put.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('E2EService — a key backup write that gets no usable answer (spec §15.7)', () => {
  /** Shaped like axios's error for a request no answer came back to. */
  const networkError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });
  /** Shaped like axios's error for an answer with this status. */
  const statusError = (status: number) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

  // the service logs each lost answer; kept out of the test output
  let warn: { mockRestore(): void } | undefined;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn?.mockRestore();
    _resetVaultOwnershipForTests();
  });

  const vaultOf = (service: E2EService) => (service as unknown as { vault: E2EVault }).vault;

  /**
   * A device holding the account key, over the fake's client with a hand on
   * the backup route: the next write can fail after the fake stored it (its
   * answer lost on the way back) or before, a step of the test can run while
   * it is in flight, the next backup read can fail or answer without its blob,
   * and the first backup read after a failed write can be preceded by a step.
   */
  async function backupDevice(opts: { readTimeoutMs?: number } = {}) {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-${uniq}`;
    const keyProvider = memoryKeyProvider();
    const vaultNamespace = `v${++vaultSeq}`;
    const base = server.apiFor(userId);
    let nextWrite: { stored: boolean; error: Error } | null = null;
    let duringWrite: (() => void) | null = null;
    let failNextRead: Error | null = null;
    let failNextJudgingRead: Error | null = null;
    let blobless = false;
    let writeFailed = false;
    let beforeReread: (() => void) | null = null;
    let hangNextRead = false;
    /** The blobs of the writes that failed, in order: a test can land one later. */
    const failedBlobs: string[] = [];
    let writes = 0;
    let reads = 0;
    let rereads = 0;
    /** The request options of every backup read, in order. */
    const readOptions: unknown[] = [];
    const api = {
      ...base,
      async get(url: string, options?: unknown) {
        if (url === '/e2e/backup') {
          reads++;
          readOptions.push(options);
          if (hangNextRead) {
            // no answer until the request's own deadline aborts it
            hangNextRead = false;
            const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
            return new Promise((_, reject) => {
              signal?.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })));
            });
          }
          if (failNextRead) {
            const error = failNextRead;
            failNextRead = null;
            throw error;
          }
          // the reads that judge a write carry their own deadline; keyBackupInfo's does not
          if (failNextJudgingRead && (options as { signal?: AbortSignal } | undefined)?.signal) {
            const error = failNextJudgingRead;
            failNextJudgingRead = null;
            throw error;
          }
          if (blobless) {
            blobless = false;
            return { data: { success: true, data: { exists: true, updatedAt: new Date().toISOString() } } };
          }
          if (writeFailed) {
            rereads++;
            const step = beforeReread;
            beforeReread = null;
            step?.();
          }
        }
        return base.get(url);
      },
      async put(url: string, body: FakePutBody) {
        if (url === '/e2e/backup') {
          writes++;
          const step = duringWrite;
          duringWrite = null;
          if (nextWrite) {
            const { stored, error } = nextWrite;
            nextWrite = null;
            failedBlobs.push((body as BackupBody).blob);
            if (stored) await base.put(url, body);
            step?.();
            writeFailed = true;
            throw error;
          }
          const answer = await base.put(url, body);
          step?.();
          return answer;
        }
        return base.put(url, body);
      },
    };
    const start = async () => {
      const started = new E2EService(userId, {
        api: api as unknown as E2EServiceOptions['api'],
        keyProvider,
        wasmInput: wasmBytes,
        vaultNamespace,
        deviceListCacheMs: 0,
        keyBackupReadTimeoutMs: opts.readTimeoutMs,
      });
      liveServices.add(started);
      await started.initialize();
      await flushQueue();
      return started;
    };
    const device = {
      server,
      userId,
      service: await start(),
      /** The app closed and opened again on the same vault. */
      restart: async () => {
        await device.service.dispose();
        device.service = await start();
      },
      failNextWrite: (stored: boolean, error: Error) => (nextWrite = { stored, error }),
      duringNextWrite: (step: () => void) => (duringWrite = step),
      failNextRead: (error: Error) => (failNextRead = error),
      /** The next read that judges a write fails; a keyBackupInfo read before it is answered. */
      failNextJudgingRead: (error: Error) => (failNextJudgingRead = error),
      answerNextReadWithoutBlob: () => (blobless = true),
      hangNextRead: () => (hangNextRead = true),
      /** A failed write the server takes after all, late (the last one by default). */
      landFailedWrite: (index = failedBlobs.length - 1) =>
        server.backups.set(userId, { blob: failedBlobs[index], updatedAt: new Date().toISOString() }),
      failedBlobs: () => failedBlobs,
      beforeReread: (step: () => void) => (beforeReread = step),
      writes: () => writes,
      reads: () => reads,
      rereads: () => rereads,
      readOptions: () => readOptions,
      storedBlob: () => server.backups.get(userId)?.blob ?? null,
      /** The vault's key backup writes, read past the service (no fence). */
      vaultWrites: async () => {
        const vault = new E2EVault(userId, keyProvider, vaultNamespace);
        await vault.open();
        try {
          return (await vault.getKeyBackupWrites()) as KeyBackupWrites | undefined;
        } finally {
          vault.close();
        }
      },
      /** The record of a write not confirmed, if any. */
      record: async () => ((await device.vaultWrites())?.pending),
      /** Write the record as a test needs it, through the service's own vault. */
      setPending: async (pending: KeyBackupWriteRecord) => {
        const vault = vaultOf(device.service);
        const current = ((await vault.getKeyBackupWrites()) as KeyBackupWrites | undefined) ?? { unconfirmed: [] };
        await vault.putKeyBackupWrites({ ...current, pending });
      },
      vaultName: () => vaultDbName(userId, vaultNamespace),
    };
    return device;
  }

  /** Whether `recoveryKey` opens the backup the server holds, as a fresh install of the account finds out. */
  async function opens(server: Server, userId: string, recoveryKey: string): Promise<boolean> {
    const reinstall = makeDevice(server, userId);
    await reinstall.service.initialize();
    await flushQueue();
    try {
      await reinstall.service.restoreKeyBackup(recoveryKey);
      return true;
    } catch (err) {
      if (err instanceof Error && /does not open this backup|no key backup/.test(err.message)) return false;
      throw err;
    }
  }

  const unconfirmed = async (attempt: Promise<string>): Promise<E2EKeyBackupUnconfirmedError> => {
    const err = await attempt.then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(E2EKeyBackupUnconfirmedError);
    const typed = err as E2EKeyBackupUnconfirmedError;
    // the recovery key of the attempt goes nowhere: these are all the error holds
    expect(Object.keys(typed).sort()).toEqual(['firstSetup', 'name', 'outcome', 'stored']);
    expect(typed.message).not.toMatch(/[A-Z2-7]{4}-[A-Z2-7]{4}/);
    return typed;
  };

  /** A backup sealed under a key this device never saw: another write that landed meanwhile. */
  const otherBlob = () => {
    const other = new EngineMasterKey();
    const blob = other.sealForBackup(generateRecoveryKey());
    other.free();
    return blob;
  };

  /** Hold the service's queue with a task of the test's own; resolves once the task runs. */
  async function holdQueue(service: E2EService) {
    let release!: () => void;
    let running!: () => void;
    const started = new Promise<void>((resolve) => (running = resolve));
    const held = (service as unknown as { enqueue<T>(fn: () => Promise<T>): Promise<T> }).enqueue(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          running();
        })
    );
    await started;
    return async () => {
      release();
      await held;
    };
  }

  /** Counts the tasks queued on the service from now on: a test waits until a check has queued its own. */
  function countQueued(service: E2EService) {
    const target = service as unknown as { enqueue<T>(fn: () => Promise<T>): Promise<T> };
    const spy = vi.spyOn(target, 'enqueue');
    return {
      until: (count: number) => vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(count), { timeout: 10_000 }),
      restore: () => spy.mockRestore(),
    };
  }

  describe('one write', () => {
    it('returns the recovery key when the write is answered, with no read after it and no record left', async () => {
      const d = await backupDevice();
      const recoveryKey = await d.service.createKeyBackup();
      expect(d.rereads()).toBe(0);
      expect(await d.record()).toBeUndefined();
      expect(await opens(d.server, d.userId, recoveryKey)).toBe(true);
    });

    it('gives the reads before and after the write a deadline of their own: they hold the serial queue', async () => {
      const d = await backupDevice();
      d.failNextWrite(true, networkError());

      await d.service.createKeyBackup();

      // a signal of the request's own, which no GET in flight can be joined to
      expect(d.readOptions()).toHaveLength(2);
      for (const options of d.readOptions()) {
        expect((options as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal);
      }
    });

    it.each([
      ['no answer', networkError],
      ['a 500', () => statusError(500)],
      ['a 502', () => statusError(502)],
      ['a 504', () => statusError(504)],
    ])('returns the recovery key after %s once the read finds the blob sealed for it', async (_, error) => {
      const d = await backupDevice();
      const earlier = await d.service.createKeyBackup();
      d.failNextWrite(true, error());

      const recoveryKey = await d.service.createKeyBackup();

      expect(d.rereads()).toBe(1);
      expect(await d.record()).toBeUndefined();
      expect(recoveryKey).not.toBe(earlier);
      expect(await opens(d.server, d.userId, recoveryKey)).toBe(true);
      expect(await opens(d.server, d.userId, earlier)).toBe(false);
    });

    it("reports 'unchanged' when the read finds the backup held before, and keeps the record", async () => {
      const d = await backupDevice();
      const earlier = await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());

      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('unchanged');
      expect(err.firstSetup).toBe(false);
      expect(err.stored).toEqual({ exists: true, updatedAt: d.server.backups.get(d.userId)!.updatedAt });
      // the baseline, and the time this check found it: the settle window starts here
      expect(await d.record()).toEqual({ baseline: sha256Hex(held), checkedAt: expect.any(Number) });
      expect(d.storedBlob()).toBe(held);
      expect(await opens(d.server, d.userId, earlier)).toBe(true);
    });

    it("reports 'unchanged' on a first setup when nothing is stored, and keeps the record", async () => {
      const d = await backupDevice();
      d.failNextWrite(false, statusError(503));

      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('unchanged');
      expect(err.firstSetup).toBe(true);
      expect(err.stored).toEqual({ exists: false, updatedAt: null });
      expect(await d.record()).toEqual({ baseline: null, checkedAt: expect.any(Number) });
    });

    it("reports 'elsewhere' when the read finds another device's backup: the earlier key no longer opens it", async () => {
      const d = await backupDevice();
      const earlier = await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());
      const other = otherBlob();
      d.beforeReread(() => d.server.backups.set(d.userId, { blob: other, updatedAt: new Date().toISOString() }));

      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('elsewhere');
      expect(err.firstSetup).toBe(false);
      expect(err.stored?.exists).toBe(true);
      expect(await d.record()).toEqual({ baseline: sha256Hex(held) });
      expect(await opens(d.server, d.userId, earlier)).toBe(false);
    });

    it("reports 'changed' when the backup held before is gone", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      d.beforeReread(() => d.server.backups.delete(d.userId));

      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('changed');
      expect(err.stored).toEqual({ exists: false, updatedAt: null });
    });

    it("reports 'unknown' when the read after the write fails, and keeps the record", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(true, networkError());
      d.beforeReread(() => {
        throw networkError();
      });

      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('unknown');
      expect(err.firstSetup).toBe(false);
      expect(err.stored).toBeNull();
      expect(await d.record()).toEqual({ baseline: sha256Hex(held) });
    });

    it.each([400, 429])('lets a %i refusal propagate as itself, with no read after it and no record', async (status) => {
      const d = await backupDevice();
      const earlier = await d.service.createKeyBackup();
      const refusal = statusError(status);
      d.failNextWrite(false, refusal);

      await expect(d.service.createKeyBackup()).rejects.toBe(refusal);

      expect(d.rereads()).toBe(0);
      expect(await d.record()).toBeUndefined();
      expect(await opens(d.server, d.userId, earlier)).toBe(true);
    });

    it('sends nothing when the read before the write fails', async () => {
      const d = await backupDevice();
      const failure = networkError();
      d.failNextRead(failure);

      await expect(d.service.createKeyBackup()).rejects.toBe(failure);

      expect(d.writes()).toBe(0);
      expect(await d.record()).toBeUndefined();
      expect(d.server.backups.has(d.userId)).toBe(false);
    });

    it('sends nothing when the read before the write answers a backup without its blob', async () => {
      const d = await backupDevice();
      d.answerNextReadWithoutBlob();

      await expect(d.service.createKeyBackup()).rejects.toThrow(/without its blob/);

      expect(d.writes()).toBe(0);
      expect(await d.record()).toBeUndefined();
    });

    it('sends nothing when the record of the write cannot be stored', async () => {
      const d = await backupDevice();
      const vault = vaultOf(d.service);
      const put = vi.spyOn(vault, 'putKeyBackupWrites').mockRejectedValueOnce(new DOMException('the disk is full', 'QuotaExceededError'));
      try {
        await expect(d.service.createKeyBackup()).rejects.toMatchObject({ name: 'QuotaExceededError' });
      } finally {
        put.mockRestore();
      }
      expect(d.writes()).toBe(0);
      expect(d.server.backups.has(d.userId)).toBe(false);
    });

    it('sends nothing once another page holds the vault: the record is fenced like every write', async () => {
      const d = await backupDevice();
      const vault = vaultOf(d.service);
      const write = vault.putKeyBackupWrites.bind(vault);
      const put = vi.spyOn(vault, 'putKeyBackupWrites').mockImplementation(async (record) => {
        await stampVaultOwner(d.vaultName(), 'another-page', 'claim');
        return write(record);
      });
      try {
        await expect(d.service.createKeyBackup()).rejects.toSatisfy(isE2ESessionEnded);
      } finally {
        put.mockRestore();
      }
      expect(d.writes()).toBe(0);
    });

    it('ends with the session when it ends during the read after the write: no key, no outcome', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(true, networkError());
      d.beforeReread(() => void d.service.dispose());

      const err = await d.service.createKeyBackup().then(
        () => null,
        (e: unknown) => e
      );

      expect(isE2ESessionEnded(err)).toBe(true);
      expect(err).not.toBeInstanceOf(E2EKeyBackupUnconfirmedError);
      expect(d.rereads()).toBe(1);
      expect(d.writes()).toBe(2);
    });
  });

  describe('a chain of writes keeps the baseline: the backup the person last held a key for', () => {
    it("judges a retry after 'unknown' against the first baseline, not the backup the first write left", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      // the first write lands, its answer and the read after it are lost
      d.failNextWrite(true, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      expect((await unconfirmed(d.service.createKeyBackup())).outcome).toBe('unknown');
      const landed = d.storedBlob();
      expect(landed).not.toBe(held);

      // the retry does not land
      d.failNextWrite(false, networkError());
      const err = await unconfirmed(d.service.createKeyBackup());

      // the server holds a backup whose key was never shown: not "unchanged"
      expect(err.outcome).toBe('changed');
      expect(err.firstSetup).toBe(false);
      expect(await d.record()).toEqual({ baseline: sha256Hex(held) });
    });

    it("judges a retry after 'elsewhere' against the first baseline", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());
      const other = otherBlob();
      d.beforeReread(() => d.server.backups.set(d.userId, { blob: other, updatedAt: new Date().toISOString() }));
      expect((await unconfirmed(d.service.createKeyBackup())).outcome).toBe('elsewhere');

      d.failNextWrite(false, networkError());
      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('elsewhere');
      expect(await d.record()).toEqual({ baseline: sha256Hex(held) });
    });

    it("judges a retry of a first setup after 'unknown' against \"none\"", async () => {
      const d = await backupDevice();
      d.failNextWrite(true, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      const first = await unconfirmed(d.service.createKeyBackup());
      expect(first.outcome).toBe('unknown');
      expect(first.firstSetup).toBe(true);

      d.failNextWrite(false, networkError());
      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('changed');
      expect(err.firstSetup).toBe(true);
      expect(await d.record()).toEqual({ baseline: null });
    });

    it("checks again against the first baseline after 'unknown', a retry and 'unknown' again", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(true, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      await unconfirmed(d.service.createKeyBackup());
      d.failNextWrite(false, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      expect((await unconfirmed(d.service.createKeyBackup())).outcome).toBe('unknown');

      const check = await d.service.resolveKeyBackupWrite();

      expect(check).toEqual({ outcome: 'changed', firstSetup: false, stored: expect.objectContaining({ exists: true }) });
      expect(await d.record()).toEqual({ baseline: sha256Hex(held) });
    });

    it('starts the settle window again at a retry: its write may land later too', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      expect((await d.record())?.checkedAt).toEqual(expect.any(Number));

      // the retry is not answered and its read fails: nothing checks it after it leaves
      d.failNextWrite(false, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      await unconfirmed(d.service.createKeyBackup());

      expect(await d.record()).toEqual({ baseline: expect.any(String) });
    });

    it('ends the chain with a write that is answered: the key is shown and the record is gone', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(true, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      await unconfirmed(d.service.createKeyBackup());

      const recoveryKey = await d.service.createKeyBackup();

      expect(await d.record()).toBeUndefined();
      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
      expect(await opens(d.server, d.userId, recoveryKey)).toBe(true);
    });

    it('puts the record back as it was when a retry is refused', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(true, networkError());
      d.beforeReread(() => {
        throw networkError();
      });
      await unconfirmed(d.service.createKeyBackup());
      const before = await d.record();

      d.failNextWrite(false, statusError(400));
      await expect(d.service.createKeyBackup()).rejects.toMatchObject({ response: { status: 400 } });

      expect(await d.record()).toEqual(before);
      expect(before).toEqual({ baseline: sha256Hex(held) });
    });
  });

  describe('the record outlives the attempt', () => {
    it('is kept across a session that ends during the write, and judged after the app opens again', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      // the write lands, and the app closes before its answer is read
      d.duringNextWrite(() => void d.service.dispose());

      await expect(d.service.createKeyBackup()).rejects.toSatisfy(isE2ESessionEnded);
      expect(d.storedBlob()).not.toBe(held);
      expect(await d.record()).toEqual({ baseline: sha256Hex(held) });
      expect((await d.vaultWrites())?.unconfirmed).toContain(sha256Hex(d.storedBlob()!));

      await d.restart();
      const check = await d.service.resolveKeyBackupWrite();

      expect(check).toEqual({ outcome: 'changed', firstSetup: false, stored: expect.objectContaining({ exists: true }) });
    });

    it('answers null with no request when nothing is pending', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const reads = d.reads();

      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
      expect(d.reads()).toBe(reads);
    });

    it('ends with the session when it ends during a check: no outcome', async () => {
      // a page that gave its vault up has no logout to stop the store asking
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      d.beforeReread(() => void d.service.dispose());

      await expect(d.service.resolveKeyBackupWrite()).rejects.toSatisfy(isE2ESessionEnded);
    });

    it("answers 'unknown' when the read fails, and keeps the record", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      const before = await d.record();
      d.failNextRead(networkError());

      expect(await d.service.resolveKeyBackupWrite()).toEqual({ outcome: 'unknown', firstSetup: false, stored: null });
      expect(await d.record()).toEqual(before);
    });

    describe('with no record pending, a read that fails is no answer: the check fails', () => {
      /** No record left (recovery turned off), a blob of this device's own unconfirmed writes stored. */
      async function ownLandingWithoutRecord(d: Awaited<ReturnType<typeof backupDevice>>) {
        d.failNextWrite(false, networkError());
        await unconfirmed(d.service.createKeyBackup());
        await d.service.deleteKeyBackup(ACCOUNT_PASSWORD);
        d.landFailedWrite();
        expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
      }
      /** No record left, only digests: the stored backup is the one whose key was shown. */
      async function digestsOnly(d: Awaited<ReturnType<typeof backupDevice>>) {
        d.failNextWrite(false, networkError());
        await unconfirmed(d.service.createKeyBackup());
        await d.service.createKeyBackup();
        expect(await d.service.resolveKeyBackupWrite()).toBeNull();
        expect((await d.vaultWrites())?.unconfirmed).toHaveLength(1);
      }

      it.each([
        ['a landing of its own is stored', ownLandingWithoutRecord],
        ['only digests are left', digestsOnly],
      ])('rejects when the read fails and %s, instead of answering nothing to say', async (_, arrange) => {
        const d = await backupDevice();
        await arrange(d);
        d.failNextRead(networkError());

        await expect(d.service.resolveKeyBackupWrite()).rejects.toThrow('Network Error');
      });

      it('rejects when the read gets no answer before its deadline', async () => {
        const d = await backupDevice({ readTimeoutMs: 20 });
        await ownLandingWithoutRecord(d);
        d.hangNextRead();

        await expect(d.service.resolveKeyBackupWrite()).rejects.toThrow('canceled');
      });

      it('rejects when the record went while the check waited on the queue and the read fails', async () => {
        const d = await backupDevice();
        d.failNextWrite(false, networkError());
        await unconfirmed(d.service.createKeyBackup());
        const release = await holdQueue(d.service);
        const queued = countQueued(d.service);
        let check!: Promise<unknown>;
        try {
          check = d.service.resolveKeyBackupWrite();
          // it saw the record and queued its judging
          await queued.until(1);
          const vault = vaultOf(d.service);
          const writes = (await vault.getKeyBackupWrites()) as KeyBackupWrites;
          await vault.putKeyBackupWrites({ unconfirmed: writes.unconfirmed });
          d.failNextRead(networkError());
        } finally {
          queued.restore();
          await release();
        }

        await expect(check).rejects.toThrow('Network Error');
      });
    });

    it("keeps answering 'unchanged' inside the settle window, and settles a full window after the first such check", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      const first = await d.record();

      // checked again inside the window: same answer, same start of the window
      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('unchanged');
      expect(await d.record()).toEqual(first);

      // the first check that found the baseline lies a full window back
      await d.setPending({ baseline: sha256Hex(held), checkedAt: Date.now() - KEY_BACKUP_WRITE_SETTLE_MS });
      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('settled');
      expect(await d.record()).toBeUndefined();
      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
    });

    it('starts the window again from a check time ahead of the clock', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      const ahead = Date.now() + 60 * 60 * 1000;
      await d.setPending({ baseline: sha256Hex(held), checkedAt: ahead });

      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('unchanged');

      const record = await d.record();
      expect(record?.checkedAt).toBeLessThan(ahead);
      expect(record?.checkedAt).toBeLessThanOrEqual(Date.now());
    });

    it("answers 'changed' for a record this code never writes", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      await vaultOf(d.service).putKeyBackupWrites(null as unknown as KeyBackupWrites);

      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
    });

    it('is cleared when recovery is turned off, and kept when turning it off fails', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());

      const api = (d.service as unknown as { client: { delete: (url: string) => Promise<unknown> } }).client;
      const refused = vi.spyOn(api, 'delete').mockRejectedValueOnce(networkError());
      try {
        await expect(d.service.deleteKeyBackup(ACCOUNT_PASSWORD)).rejects.toThrow('Network Error');
      } finally {
        refused.mockRestore();
      }
      expect(await d.record()).toBeDefined();

      await d.service.deleteKeyBackup(ACCOUNT_PASSWORD);
      expect(await d.record()).toBeUndefined();
      expect(d.server.backups.has(d.userId)).toBe(false);
    });
  });

  describe('the window and the deadline', () => {
    it('counts the settle window from the FIRST check that found the baseline', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      // the first such check lies five minutes back
      const first = Date.now() - 5 * 60 * 1000;
      await d.setPending({ baseline: sha256Hex(held), checkedAt: first });

      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('unchanged');

      // a check inside the window moves nothing: the window still ends at first + 10 minutes
      expect((await d.record())?.checkedAt).toBe(first);
    });

    it("lets a read that gets no answer end at its own deadline, as 'unknown'", async () => {
      const d = await backupDevice({ readTimeoutMs: 20 });
      // a record pending already, so the next attempt reads only after its write
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      d.failNextWrite(false, networkError());
      // the read after the write hangs until its deadline aborts it
      d.hangNextRead();

      const err = await unconfirmed(d.service.createKeyBackup());

      expect(err.outcome).toBe('unknown');
      const last = d.readOptions().at(-1) as { signal: AbortSignal };
      expect(last.signal.aborted).toBe(true);
    });
  });

  describe("this device's own writes that were never confirmed", () => {
    it('recognises one that lands after its record settled, with no record left', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      await d.setPending({ baseline: sha256Hex(held), checkedAt: Date.now() - KEY_BACKUP_WRITE_SETTLE_MS });
      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('settled');
      expect(await d.record()).toBeUndefined();

      d.landFailedWrite();

      expect(await d.service.resolveKeyBackupWrite()).toEqual({
        outcome: 'changed',
        firstSetup: false,
        stored: expect.objectContaining({ exists: true }),
      });
    });

    it('recognises one that lands after recovery was turned off', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      await d.service.deleteKeyBackup(ACCOUNT_PASSWORD);
      expect(await d.record()).toBeUndefined();
      expect(await d.service.resolveKeyBackupWrite()).toBeNull();

      d.landFailedWrite();

      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
    });

    it('recognises one that lands after a later write was answered', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      const later = await d.service.createKeyBackup();
      expect(await d.service.resolveKeyBackupWrite()).toBeNull();

      // the earlier write overtakes the later one
      d.landFailedWrite();

      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
      expect(await opens(d.server, d.userId, later)).toBe(false);
    });

    it('recognises one whose record a check settled while this check waited on the queue', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const held = d.storedBlob()!;
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      await d.setPending({ baseline: sha256Hex(held), checkedAt: Date.now() - KEY_BACKUP_WRITE_SETTLE_MS });
      // the first check reads the baseline and settles the record; the write
      // lands before the second check reads
      d.beforeReread(() => d.beforeReread(() => d.landFailedWrite()));
      const release = await holdQueue(d.service);
      const queued = countQueued(d.service);
      let first!: Promise<E2EKeyBackupWriteCheck | null>;
      let second!: Promise<E2EKeyBackupWriteCheck | null>;
      try {
        // both see the record off the queue and queue their judging
        first = d.service.resolveKeyBackupWrite();
        await queued.until(1);
        second = d.service.resolveKeyBackupWrite();
        await queued.until(2);
      } finally {
        queued.restore();
        await release();
      }

      expect((await first)?.outcome).toBe('settled');
      expect(await d.record()).toBeUndefined();
      expect(await second).toEqual({ outcome: 'changed', firstSetup: false, stored: expect.objectContaining({ exists: true }) });
    });

    it('recognises one whose record a dismiss dropped while this check waited on the queue', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      d.landFailedWrite();
      const release = await holdQueue(d.service);
      const queued = countQueued(d.service);
      let dismissed!: Promise<void>;
      let check!: Promise<E2EKeyBackupWriteCheck | null>;
      try {
        dismissed = d.service.dismissKeyBackupWrite();
        await queued.until(1);
        // sees the record off the queue, and judges after the dismiss
        check = d.service.resolveKeyBackupWrite();
        await queued.until(2);
      } finally {
        queued.restore();
        await release();
      }

      await dismissed;
      expect(await d.record()).toBeUndefined();
      expect((await check)?.outcome).toBe('changed');
    });

    it('drops a blob from the list once its key was shown, and keeps the confirmed one', async () => {
      const d = await backupDevice();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      const lost = sha256Hex(d.failedBlobs()[0]);
      // this one lands and is proven by the read after it
      d.failNextWrite(true, networkError());
      await d.service.createKeyBackup();
      const proven = sha256Hex(d.storedBlob()!);

      const writes = await d.vaultWrites();
      expect(writes?.unconfirmed).toEqual([lost]);
      expect(writes?.confirmed).toBe(proven);
      expect(writes?.pending).toBeUndefined();
    });

    it(`keeps at most ${KEY_BACKUP_UNCONFIRMED_MAX} of them, the oldest out first`, async () => {
      const d = await backupDevice();
      for (let i = 0; i <= KEY_BACKUP_UNCONFIRMED_MAX; i++) {
        d.failNextWrite(false, networkError());
        await unconfirmed(d.service.createKeyBackup());
      }

      const kept = (await d.vaultWrites())?.unconfirmed ?? [];
      expect(kept).toHaveLength(KEY_BACKUP_UNCONFIRMED_MAX);
      expect(kept).not.toContain(sha256Hex(d.failedBlobs()[0]));
      expect(kept.at(-1)).toBe(sha256Hex(d.failedBlobs().at(-1)!));
    });

    it('raises no alarm for a key shown whose confirmation the vault could not store', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const vault = vaultOf(d.service);
      const write = vault.putKeyBackupWrites.bind(vault);
      let puts = 0;
      // the second write of the attempt is its confirmation
      const put = vi.spyOn(vault, 'putKeyBackupWrites').mockImplementation(async (writes) => {
        puts++;
        if (puts === 2) throw new DOMException('the disk is full', 'QuotaExceededError');
        return write(writes);
      });
      try {
        await d.service.createKeyBackup();
      } finally {
        put.mockRestore();
      }
      // the vault still holds the record and the blob among the unconfirmed
      expect(await d.record()).toBeDefined();
      const shown = sha256Hex(d.storedBlob()!);
      expect((await d.vaultWrites())?.unconfirmed).toContain(shown);

      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
      // the check stored the confirmation the vault had missed
      const writes = await d.vaultWrites();
      expect(writes?.pending).toBeUndefined();
      expect(writes?.unconfirmed).not.toContain(shown);
      expect(writes?.confirmed).toBe(shown);
      // so no landing is read after a restart either
      await d.restart();
      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
    });

    it("judges nothing for another account: each account's vault is its own", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      d.landFailedWrite();
      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');

      const other = makeParty(d.server, 'bob');
      await other.service.initialize();
      await flushQueue();

      expect(await other.service.resolveKeyBackupWrite()).toBeNull();
    });
  });

  describe('another device of the account', () => {
    it("reports its backup as 'elsewhere' while a record is pending, and a dismiss ends the record", async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      // another device replaces the backup
      d.server.backups.set(d.userId, { blob: otherBlob(), updatedAt: new Date().toISOString() });

      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('elsewhere');

      await d.service.dismissKeyBackupWrite();

      expect(await d.record()).toBeUndefined();
      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
    });

    it('raises nothing for it when no record is pending', async () => {
      const d = await backupDevice();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      await d.service.dismissKeyBackupWrite();
      d.server.backups.set(d.userId, { blob: otherBlob(), updatedAt: new Date().toISOString() });

      expect(await d.service.resolveKeyBackupWrite()).toBeNull();
    });

    it("drops only the record on a dismiss: a landing of this device's own still counts, and nothing is read", async () => {
      const d = await backupDevice();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      const sealed = (await d.vaultWrites())?.unconfirmed;
      d.landFailedWrite();
      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
      const reads = d.reads();

      await d.service.dismissKeyBackupWrite();

      expect(d.reads()).toBe(reads);
      expect(await d.record()).toBeUndefined();
      expect((await d.vaultWrites())?.unconfirmed).toEqual(sealed);
      expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
    });
  });

  describe("the account recovery panel's load, through the store, over this service", () => {
    afterEach(() => {
      display.service = null;
      useE2EStore.setState({ keyBackup: null, keyBackupAttempt: null, keyBackupJudged: false });
    });

    it("keeps the 'changed' notice of a landing of its own when the panel loads again and the judging's read fails", async () => {
      const d = await backupDevice();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      // no record left, and this device's own write lands
      await d.service.deleteKeyBackup(ACCOUNT_PASSWORD);
      d.landFailedWrite();
      display.service = d.service;
      await useE2EStore.getState().loadKeyBackup(d.userId);
      expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });

      // the panel opens again: the backup state is read, the judging's read fails
      d.failNextJudgingRead(networkError());
      await useE2EStore.getState().loadKeyBackup(d.userId);

      const state = useE2EStore.getState();
      expect(state.keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
      expect(state.keyBackup).toEqual(expect.objectContaining({ exists: true }));
      expect(state.keyBackupJudged).toBe(false);
    });
  });

  describe('the panel never waits on the serial queue for nothing', () => {
    it('answers at once when nothing is pending and nothing was sealed', async () => {
      const d = await backupDevice();
      await d.service.createKeyBackup();
      const release = await holdQueue(d.service);
      try {
        expect(await d.service.resolveKeyBackupWrite()).toBeNull();
      } finally {
        await release();
      }
    });

    it('looks for a landing of its own off the queue when only the digests are left', async () => {
      const d = await backupDevice();
      d.failNextWrite(false, networkError());
      await unconfirmed(d.service.createKeyBackup());
      await d.service.deleteKeyBackup(ACCOUNT_PASSWORD);
      d.landFailedWrite();
      const release = await holdQueue(d.service);
      try {
        expect((await d.service.resolveKeyBackupWrite())?.outcome).toBe('changed');
      } finally {
        await release();
      }
    });
  });
});

describe('E2EService — the account password typed for a start', () => {
  // The server asks the account password when a registration would add this
  // device, or give it new identity keys, and the session was not signed in
  // minutes ago. The password the person typed for ONE start goes into that
  // start's registration request and nowhere else.
  const PASSWORD = 'typed-account-password-7f3a';

  function recordingDevice(refuseFirstRegistration: boolean) {
    uniq++;
    const server = createFakeServer();
    const userId = `alice-pw-${uniq}`;
    const base = server.apiFor(userId);
    const calls: Array<{ verb: string; url: string; args: unknown[] }> = [];
    let refuse = refuseFirstRegistration;
    const verb = (name: 'get' | 'put' | 'post' | 'delete') =>
      async (...args: unknown[]) => {
        const url = args[0] as string;
        calls.push({ verb: name, url, args: args.slice(1) });
        if (name === 'put' && url === '/e2e/devices' && refuse) {
          refuse = false;
          // as the HTTP client hands a refusal over: the error holds the
          // request it answers, body included
          throw Object.assign(new Error('400: Password is incorrect'), {
            isAxiosError: true,
            config: { data: JSON.stringify(args[1]) },
            response: { status: 400, data: { success: false, error: 'Password is incorrect' } },
          });
        }
        return (base[name] as (...callArgs: unknown[]) => Promise<unknown>)(...args);
      };
    const service = new E2EService(userId, {
      api: { get: verb('get'), put: verb('put'), post: verb('post'), delete: verb('delete') } as unknown as E2EServiceOptions['api'],
      keyProvider: memoryKeyProvider(),
      wasmInput: wasmBytes,
      vaultNamespace: `v${++vaultSeq}`,
      deviceListCacheMs: 0,
    });
    liveServices.add(service);
    const registrations = () =>
      calls.filter((c) => c.verb === 'put' && c.url === '/e2e/devices').map((c) => c.args[0] as Record<string, unknown>);
    return { service, calls, registrations };
  }

  /** Everything a value can show of itself as text, typed arrays decoded too. */
  function asText(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) => {
      if (v instanceof Uint8Array) return Buffer.from(v).toString('utf8');
      if (v instanceof ArrayBuffer) return Buffer.from(new Uint8Array(v)).toString('utf8');
      return v;
    }) ?? String(value);
  }

  it('goes into that start’s registration body alone: no other request, no vault write, no console line, not the next start', async () => {
    const store = (globalThis as unknown as { IDBObjectStore: { prototype: { put: (...a: unknown[]) => unknown; add: (...a: unknown[]) => unknown } } })
      .IDBObjectStore.prototype;
    const vaultPuts = vi.spyOn(store, 'put');
    const vaultAdds = vi.spyOn(store, 'add');
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      const d = recordingDevice(true);
      // the first registration is refused as a wrong password would be
      await expect(d.service.initialize({ password: PASSWORD })).rejects.toThrow(/Password is incorrect/);
      expect(d.registrations()).toHaveLength(1);
      expect(d.registrations()[0].password).toBe(PASSWORD);
      // the one request that carried it
      expect(d.calls.filter((c) => asText(c.args).includes(PASSWORD))).toHaveLength(1);

      // the next start, without a password, sends none
      await d.service.initialize();
      await flushQueue();
      expect(d.registrations()).toHaveLength(2);
      expect('password' in d.registrations()[1]).toBe(false);
      expect(d.calls.filter((c) => asText(c.args).includes(PASSWORD))).toHaveLength(1);

      const written = [...vaultPuts.mock.calls, ...vaultAdds.mock.calls];
      expect(written.length).toBeGreaterThan(0);
      expect(written.some((args) => asText(args).includes(PASSWORD))).toBe(false);
      for (const spy of consoleSpies) {
        expect(spy.mock.calls.some((args) => asText(args).includes(PASSWORD))).toBe(false);
      }
    } finally {
      vaultPuts.mockRestore();
      vaultAdds.mockRestore();
      for (const spy of consoleSpies) spy.mockRestore();
    }
  });

  it('a call that joins a start already running hands its password nowhere', async () => {
    const d = recordingDevice(false);
    const first = d.service.initialize();
    const second = d.service.initialize({ password: PASSWORD });
    await Promise.all([first, second]);
    await flushQueue();
    expect(d.registrations()).toHaveLength(1);
    expect('password' in d.registrations()[0]).toBe(false);
    expect(d.calls.some((c) => asText(c.args).includes(PASSWORD))).toBe(false);
  });

  it('a revoke sends the password in that request’s body alone', async () => {
    const d = recordingDevice(false);
    await d.service.initialize();
    await flushQueue();
    await expect(d.service.revokeDevice('AAAAAAAAAAAAAAAA', PASSWORD)).rejects.toThrow(/404/);
    const revokes = d.calls.filter((c) => c.verb === 'delete');
    expect(revokes).toHaveLength(1);
    expect(revokes[0].url).toBe('/e2e/devices/me/AAAAAAAAAAAAAAAA');
    expect(revokes[0].args[0]).toEqual({ data: { password: PASSWORD } });
    expect(d.calls.filter((c) => asText(c.args).includes(PASSWORD))).toHaveLength(1);
  });
});
