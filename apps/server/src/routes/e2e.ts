import { Router, type Request, type Response, type NextFunction } from 'express';
import { authenticate, requireVerifiedEmail, requireConsent } from '../middleware/auth';
import {
  DEVICE_REGISTRATION_NOT_COUNTED_LOCAL,
  rateLimitE2EDevice,
  rateLimitE2EDeviceAttempt,
  chargeDeviceRevoke,
  rateLimitPasswordStepUp,
  rateLimitE2EKeys,
  rateLimitE2EBundle,
  rateLimitE2EStatus,
  rateLimitE2EShares,
  rateLimitE2EShareAck,
  rateLimitE2EScopeStates,
  rateLimitE2EApprove,
  E2E_APPROVE_NOT_COUNTED_LOCAL,
} from '../middleware/rateLimiter';
import { prisma } from '../utils/prisma';
import { lockAccountRows } from '../utils/accountRowLocks';
import { LOCK_WAIT_TRANSACTION_OPTIONS, retryOnTransactionConflict } from '../utils/transactionRetry';
import { acknowledgeKeyShares, claimAndDeleteKeyShares, leaseKeyShares } from '../utils/keyShareInbox';
import {
  BadRequestError, ConflictError, DeviceLimitError, DevicePasswordRequiredError, ForbiddenError,
  KeyChangePasswordRequiredError, NotFoundError, PasswordStepUpError, TooManyRequestsError,
} from '../utils/errors';
import {
  assertCredentialProofHolds, checkStepUpPasswordInHandler, noteStepUp, optionalStepUpPassword,
  requireAccountPassword, signedInRecently, stepUpPassword,
} from '../services/stepUp';
import {
  E2E_KEY_B64_RE,
  E2E_KEY_ID_B64_RE,
  E2E_SIGNATURE_B64_RE,
  E2E_DEVICE_ID_RE,
  E2E_SESSION_ID_B64_RE,
  E2E_ROW_ID_RE,
  E2E_ENGINE_OLM1,
  E2E_LIMITS,
  E2E_CHANNEL_SCOPE_PREFIX,
  E2E_SCOPE_STATES_MAX,
  isE2EScopeStatesScope,
  e2eDeviceCanonical,
  e2eDeviceCrossCanonical,
  e2eKeyCanonical,
  e2eMasterCanonical,
  parseE2EEnvelope,
  parseE2EScope,
  type E2EPreKey,
  type E2EScopeStateEntry,
  type E2EScopeStatesRequest,
} from '@voxium/shared';
import { verifyEd25519Signature } from '../utils/e2eVerify';

// Key distribution for E2E DMs (docs/e2e-dm-spec.md §4–§5, §12). The server is
// an untrusted directory: it stores public keys, hands out one-shot bundles and
// relays opaque group-session key shares. Signatures are verified here as
// upload hygiene, but clients re-verify everything before establishing a
// session — server compromise must never be able to silently swap keys without
// the peer's safety number changing.
//
// Multi-device: a user has up to E2E_LIMITS.MAX_DEVICES devices, each with its
// own identity, own one-time-key pool and own inbox of pending key shares.
// Every add/revoke bumps E2EDeviceRegistry.version so peers notice membership
// changes and rotate their outbound group session.
//
// Cross-signing (spec §14): each account also publishes ONE Ed25519 master key
// (self-signed, proving possession) which signs each of its devices. Peers then
// verify one account-level safety number instead of one per device. The server
// verifies every signature it stores — hygiene only, exactly like §4.2 — and
// relays opaque master-secret handoffs between a user's OWN devices.

export const e2eRouter = Router();

e2eRouter.use(authenticate, requireVerifiedEmail, requireConsent);

interface RawPreKey {
  keyId?: unknown;
  key?: unknown;
  signature?: unknown;
}

/** Minimal transaction surface used by the handlers below (also satisfied by the mock in tests). */
type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Structural validation of an uploaded pre-key (shape + encodings only). */
function validatePreKeyShape(k: RawPreKey | null | undefined, label: string): asserts k is E2EPreKey {
  if (!k || typeof k !== 'object') throw new BadRequestError(`${label} is required`);
  if (typeof k.keyId !== 'string' || !E2E_KEY_ID_B64_RE.test(k.keyId)) {
    throw new BadRequestError(`${label}: invalid keyId`);
  }
  if (typeof k.key !== 'string' || !E2E_KEY_B64_RE.test(k.key)) {
    throw new BadRequestError(`${label}: invalid key`);
  }
  if (typeof k.signature !== 'string' || !E2E_SIGNATURE_B64_RE.test(k.signature)) {
    throw new BadRequestError(`${label}: invalid signature`);
  }
}

/** Client-generated device id — validated on every path that accepts one. */
function validateDeviceId(value: unknown, label = 'deviceId'): string {
  if (typeof value !== 'string' || !E2E_DEVICE_ID_RE.test(value)) {
    throw new BadRequestError(`Invalid ${label}`);
  }
  return value;
}

/** Verify a pre-key's binding signature against the device identity. */
function verifyPreKeySignature(
  k: E2EPreKey,
  userId: string,
  deviceId: string,
  curve25519Key: string,
  ed25519Key: string,
  label: string
): void {
  if (
    !verifyEd25519Signature(
      ed25519Key,
      e2eKeyCanonical(userId, deviceId, curve25519Key, k.keyId, k.key),
      k.signature
    )
  ) {
    throw new BadRequestError(`${label}: signature verification failed`);
  }
}

/**
 * Key material may only be fetched for users the requester shares an E2E
 * context with: a DM conversation, or membership of the same secure channel.
 * (Without the channel arm, two secure-channel members who never opened a DM
 * could not claim each other's prekey bundles to deliver session keys.) A
 * secure channel counts only while BOTH are members of its space: a
 * ChannelMember row no space membership backs grants nothing.
 */
async function assertSharesE2EContext(requesterId: string, targetUserId: string): Promise<void> {
  const [user1Id, user2Id] = requesterId < targetUserId ? [requesterId, targetUserId] : [targetUserId, requesterId];
  const conversation = await prisma.conversation.findUnique({
    where: { user1Id_user2Id: { user1Id, user2Id } },
    select: { id: true },
  });
  if (conversation) return;

  const sharedChannel = await prisma.channelMember.findFirst({
    where: {
      userId: requesterId,
      channel: {
        secure: true,
        members: { some: { userId: targetUserId } },
        server: {
          AND: [
            { members: { some: { userId: requesterId } } },
            { members: { some: { userId: targetUserId } } },
          ],
        },
      },
    },
    select: { channelId: true },
  });
  if (!sharedChannel) {
    throw new ForbiddenError('No conversation with this user');
  }
}

/**
 * Bump the user's device-list version. MUST run inside the same transaction as
 * the add/revoke that caused it — peers key their rotation decision off this
 * number, so a bump that lands without the device change (or vice versa) would
 * either leak messages to a revoked device or silently skip a new one.
 */
async function bumpDeviceListVersion(tx: TxClient, userId: string): Promise<number> {
  const registry = await tx.e2EDeviceRegistry.upsert({
    where: { userId },
    create: { userId, version: 1 },
    update: { version: { increment: 1 } },
  });
  return registry.version;
}

async function getDeviceListVersion(userId: string): Promise<number> {
  return readDeviceListVersion(prisma, userId);
}

/**
 * Before each attempt of a registration's transaction, holding nothing: when
 * the device is stored with other identity keys than the request's, the
 * transaction will delete the key shares and master transfers addressed to
 * it, so those rows are waited for here, one statement per kind of row on
 * the shared client and outside any transaction, in the mode the deletes take
 * them (FOR UPDATE). The transaction then does not wait for them while it
 * holds the caller's account row. The read is unlocked and decides nothing:
 * the transaction reads the device row again under its lock and decides
 * there; a row locked again in between is simply waited for there.
 */
async function waitForReRegistrationRows(
  userId: string,
  deviceId: string,
  curve25519Key: string,
  ed25519Key: string,
): Promise<void> {
  const stored = await prisma.e2EDevice.findUnique({
    where: { userId_deviceId: { userId, deviceId } },
    select: { curve25519Key: true, ed25519Key: true },
  });
  if (!stored || (stored.curve25519Key === curve25519Key && stored.ed25519Key === ed25519Key)) return;
  await prisma.$queryRaw`
    SELECT id FROM e2e_key_shares WHERE recipient_user_id = ${userId} AND recipient_device_id = ${deviceId} FOR UPDATE`;
  await prisma.$queryRaw`
    SELECT id FROM e2e_master_transfers WHERE user_id = ${userId} AND recipient_device_id = ${deviceId} FOR UPDATE`;
}

/** The caller's device row, locked FOR UPDATE on the transaction given; null when there is none. */
async function lockDeviceRow(
  tx: Pick<TxClient, '$queryRaw'>,
  userId: string,
  deviceId: string,
): Promise<{ id: string; curve25519Key: string; ed25519Key: string } | null> {
  const rows = await tx.$queryRaw<Array<{ id: string; curve25519_key: string; ed25519_key: string }>>`
    SELECT id, curve25519_key, ed25519_key FROM e2e_devices WHERE user_id = ${userId} AND device_id = ${deviceId} FOR UPDATE`;
  const row = rows[0];
  return row ? { id: row.id, curve25519Key: row.curve25519_key, ed25519Key: row.ed25519_key } : null;
}

/** The caller's devices among `deviceIds`, locked FOR UPDATE in id order on the transaction given. */
async function lockDeviceRows(
  tx: Pick<TxClient, '$queryRaw'>,
  userId: string,
  deviceIds: string[],
): Promise<Array<{ id: string; deviceId: string; curve25519Key: string; ed25519Key: string }>> {
  const rows = await tx.$queryRaw<Array<{ id: string; device_id: string; curve25519_key: string; ed25519_key: string }>>`
    SELECT id, device_id, curve25519_key, ed25519_key FROM e2e_devices
    WHERE user_id = ${userId} AND device_id = ANY(${deviceIds}::text[])
    ORDER BY id
    FOR UPDATE`;
  return rows.map((r) => ({ id: r.id, deviceId: r.device_id, curve25519Key: r.curve25519_key, ed25519Key: r.ed25519_key }));
}

/** The current device-list version, on the client given (a transaction reads through its own). */
async function readDeviceListVersion(client: Pick<TxClient, 'e2EDeviceRegistry'>, userId: string): Promise<number> {
  const registry = await client.e2EDeviceRegistry.findUnique({
    where: { userId },
    select: { version: true },
  });
  return registry?.version ?? 0;
}

interface DeviceRow {
  deviceId: string;
  curve25519Key: string;
  ed25519Key: string;
  deviceSignature: string;
  /** Cross-signature by the account master key; null for un-approved devices. */
  masterSignature?: string | null;
  createdAt: Date;
}

function serializeDevice(d: DeviceRow) {
  return {
    deviceId: d.deviceId,
    curve25519Key: d.curve25519Key,
    ed25519Key: d.ed25519Key,
    deviceSignature: d.deviceSignature,
    // Devices registered before cross-signing carry no signature at all — they
    // must serialize as an explicit null, not vanish from the payload.
    masterSignature: d.masterSignature ?? null,
    createdAt: d.createdAt.toISOString(),
  };
}

/** Device columns every list endpoint returns (cross-signature included). */
const DEVICE_LIST_SELECT = {
  deviceId: true,
  curve25519Key: true,
  ed25519Key: true,
  deviceSignature: true,
  masterSignature: true,
  createdAt: true,
} as const;

/**
 * Tells the client this node understands cross-signing (spec §14.6).
 *
 * A node that predates it omits the master-key fields entirely, which a client
 * cannot tell apart from "this account has no master key" — and acting on that
 * reading mints a replacement key, resetting account trust for every peer. So
 * the absence of this flag, not the absence of a key, is what clients key off
 * during a rolling deploy.
 */
const CROSS_SIGNING_CAPABILITY = { crossSigning: true } as const;

/**
 * Bound the shape of a row id before it reaches a query — share and transfer
 * ids on the ack routes, pagination cursors on the message-key download.
 * Prisma parameterizes anyway: E2E_ROW_ID_RE is a length/charset guard, not
 * the defence, and never an authorization boundary (the userId scope on the
 * query is). Shared with the client, which sends back only ids it accepts.
 */
const ROW_ID_RE = E2E_ROW_ID_RE;

async function getMasterKeyInfo(userId: string): Promise<{ masterKey: string | null; masterSignature: string | null }> {
  const row = await prisma.e2EMasterKey.findUnique({
    where: { userId },
    select: { publicKey: true, signature: true },
  });
  return { masterKey: row?.publicKey ?? null, masterSignature: row?.signature ?? null };
}

// ─── Register / replace one of your devices ──────────────────────────────────
//
// A session alone does not change which devices an account has. A request
// that would ADD a device row, or give an existing one new identity keys,
// needs proof: the account password in the body, or a session opened by a
// sign-in with the account's credentials at most
// FRESH_SIGN_IN_PROOF_SECONDS ago (signedInRecently: a new install
// signed in a moment ago is never asked twice). The same device id with the
// same identity keys needs none: it is what a retry, a second start and the
// key refresh of a device already there send. The proof is read BEFORE the
// transaction (no hash work and no other read while the account row is
// held); the transaction decides, on the device row it locked, whether the
// request needed it.
//
// Two buckets, the wide one first: every request counts against
// e2eDeviceAttempt, and against e2eDevice unless it is refused at the device
// limit, for want of the proof, or for a wrong password (the catch below
// marks those refusals, which wrote nothing, and the bucket gives the point
// back). A client sends this request at every start that finds no device of
// its own, so a device such a refusal answers sends it each time it is
// opened: those requests must not spend the budget of the registration that
// follows the removal of a device or the password. A password, when the
// body carries one, is also charged to the step-up bucket, inside the handler
// (checkStepUpPasswordInHandler); a request without one never touches it.

e2eRouter.put('/devices', rateLimitE2EDeviceAttempt, rateLimitE2EDevice, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { deviceId, curve25519Key, ed25519Key, deviceSignature, oneTimeKeys, fallbackKey } = req.body ?? {};

    validateDeviceId(deviceId);
    if (typeof curve25519Key !== 'string' || !E2E_KEY_B64_RE.test(curve25519Key)) {
      throw new BadRequestError('Invalid curve25519Key');
    }
    if (typeof ed25519Key !== 'string' || !E2E_KEY_B64_RE.test(ed25519Key)) {
      throw new BadRequestError('Invalid ed25519Key');
    }
    if (typeof deviceSignature !== 'string' || !E2E_SIGNATURE_B64_RE.test(deviceSignature)) {
      throw new BadRequestError('Invalid deviceSignature');
    }
    if (
      !verifyEd25519Signature(
        ed25519Key,
        e2eDeviceCanonical(userId, deviceId, curve25519Key, ed25519Key),
        deviceSignature
      )
    ) {
      throw new BadRequestError('Device signature verification failed');
    }

    if (!Array.isArray(oneTimeKeys) || oneTimeKeys.length === 0 || oneTimeKeys.length > E2E_LIMITS.OTK_UPLOAD_MAX) {
      throw new BadRequestError(`oneTimeKeys must contain 1–${E2E_LIMITS.OTK_UPLOAD_MAX} keys`);
    }
    for (const k of oneTimeKeys) {
      validatePreKeyShape(k, 'oneTimeKey');
      verifyPreKeySignature(k, userId, deviceId, curve25519Key, ed25519Key, 'oneTimeKey');
    }
    const keyIds = new Set(oneTimeKeys.map((k: E2EPreKey) => k.keyId));
    if (keyIds.size !== oneTimeKeys.length) throw new BadRequestError('Duplicate oneTimeKey keyIds');

    validatePreKeyShape(fallbackKey, 'fallbackKey');
    verifyPreKeySignature(fallbackKey, userId, deviceId, curve25519Key, ed25519Key, 'fallbackKey');

    // The proof, before the transaction. A password, when there is one, is
    // checked whatever the device state (a wrong one is a 400 that reaches
    // no transaction); without one, the caller's session is read. Either a
    // failing check or a failing read throws: never taken as proof, never as
    // its absence.
    const password = optionalStepUpPassword(req, res);
    if (password === null) return;
    let proven: boolean;
    if (password !== undefined) {
      await checkStepUpPasswordInHandler(req, password);
      proven = true;
    } else {
      proven = await signedInRecently(userId, req.user!.sid);
    }

    // Re-registering a deviceId with new identity keys replaces its identity,
    // which invalidates every previously published one-time key (they belong
    // to the old Olm account) and is a device-list change as far as peers are
    // concerned. With the same identity keys only the published keys are
    // replaced (see sameIdentity below).
    //
    // The device cap (E2E_LIMITS.MAX_DEVICES) is a count followed by an
    // insert, so the transaction first locks the caller's ACCOUNT row, before
    // it reads anything (FOR NO KEY UPDATE, lockAccountRows): an account's
    // registrations then run one after the other, and each one's count sees
    // the devices the ones before it committed (READ COMMITTED: a statement
    // reads what was committed before it started). The account row and not
    // the registry row, because an account's first device has no registry row
    // yet. This route is the only writer that adds a device row, so this one
    // lock keeps the cap a hard bound: a revoke and an account deletion only
    // remove device rows, the cross-signing writes and the key upload only
    // update them.
    //
    // Where this stands in an account deletion's lock order (deleteAccountRows,
    // utils/accountDeletion.ts): the deletion takes the account's E2E material
    // (its step 3: key shares, master transfers, master key, registry, then
    // the devices with their one-time keys) and only then the account row (its
    // step 4). This transaction takes the account row first and then device,
    // inbox, one-time-key and registry rows: the opposite order, so the two
    // CAN deadlock, when the deletion is between its steps 3 and 4 holding a
    // row this transaction waits for (the device row, the registry row, a key
    // share) while it waits for the account row held here. PostgreSQL then
    // aborts one of them and both run under retryOnTransactionConflict: a
    // retried deletion runs again from its first step; a retried registration
    // waits for the deletion to commit, and its lock then finds no row (404
    // User). A deletion that already holds the account row is simply waited
    // for. Rows this transaction INSERTS are invisible to the deletion's
    // step-3 deletes until this commits: a new device and its one-time keys
    // still go with the account (e2e_devices cascades from the user delete),
    // and an account's FIRST registry row, which has no key to the account,
    // is deleted a second time once the deletion holds the account row (its
    // step 4), which a registration committing between steps 3 and 4
    // precedes.
    //
    // The account row lock conflicts with every UPDATE of that account's row
    // (the presence write at socket connect, the presence reaper, a ban) for
    // as long as the transaction runs. On the identity-changed path it
    // deletes the key shares and master transfers addressed to the device,
    // rows another transaction can hold for long (an account deletion of a
    // sender, a secure-channel removal): waited for first, holding nothing
    // (waitForReRegistrationRows), before each attempt's transaction; not for
    // a request without proof, whose identity change the transaction refuses.
    const result = await retryOnTransactionConflict(async () => {
      if (proven) await waitForReRegistrationRows(userId, deviceId, curve25519Key, ed25519Key);
      return prisma.$transaction(async (tx) => {
        const locked = await lockAccountRows(tx, [{ id: userId, mode: 'update' }]);
        // Deleted since the request was authenticated
        if (!locked.has(userId)) throw new NotFoundError('User');

        // The device row, locked FOR UPDATE right after the account row (account
        // row, then device row). The identity keys it holds are load-bearing,
        // not decoration: they decide whether the cross-signature, the inbox and
        // the list version change (see below), so they are read under the lock.
        // A revoke takes no account row: it either deletes the row before this
        // read (the request is then a new device, counted against the cap and
        // bumping the version) or waits for this commit. A revoke and this
        // transaction take the device, key-share, transfer and registry rows in
        // the same order, so the two cannot deadlock.
        const existing = await lockDeviceRow(tx, userId, deviceId);
        if (!existing) {
          const deviceCount = await tx.e2EDevice.count({ where: { userId } });
          if (deviceCount >= E2E_LIMITS.MAX_DEVICES) {
            throw new DeviceLimitError(`Device limit reached (${E2E_LIMITS.MAX_DEVICES}) — revoke a device first`);
          }
        }
        const identityChanged = !!existing &&
          (existing.curve25519Key !== curve25519Key || existing.ed25519Key !== ed25519Key);
        // After the device-limit refusal (the clients key on its sentence):
        // a new device or new identity keys, from a session that proved
        // nothing, write nothing.
        if ((!existing || identityChanged) && !proven) throw new DevicePasswordRequiredError();
        // The proof was read before this transaction (nothing slow is done
        // while the account row is held), so it is asserted again on this
        // attempt, now that the row is locked: a password proves the account
        // as the token was admitted, and a recent sign-in is read again on
        // this transaction's client.
        if (!existing || identityChanged) {
          await assertCredentialProofHolds(tx, {
            userId, sid: req.user!.sid, admittedVersion: req.user!.tokenVersion, byPassword: password !== undefined,
          }, () => new DevicePasswordRequiredError());
        }
        // The same device id with the SAME identity keys (a retry whose first
        // answer was lost, a second instance over the same vault, another
        // client): nothing a peer reads as this account's device list changes.
        // The cross-signature covers the user, the device id and both public
        // keys (e2eDeviceCrossCanonical), so it is still valid and is kept; the
        // stored device signature covers the same canonical, so it is kept too
        // (a peer's list carries it). The published one-time keys and the
        // fallback key ARE replaced, as for any registration: the client that
        // sends them marks them published, and a second instance over one vault
        // must find its own keys on the server (spec section 14.2).
        const sameIdentity = !!existing && !identityChanged;

        const upserted = await tx.e2EDevice.upsert({
          where: { userId_deviceId: { userId, deviceId } },
          create: {
            userId,
            deviceId,
            curve25519Key,
            ed25519Key,
            deviceSignature,
            fallbackKeyId: fallbackKey.keyId,
            fallbackKey: fallbackKey.key,
            fallbackKeySignature: fallbackKey.signature,
          },
          update: sameIdentity
            ? {
              fallbackKeyId: fallbackKey.keyId,
              fallbackKey: fallbackKey.key,
              fallbackKeySignature: fallbackKey.signature,
            }
            : {
              curve25519Key,
              ed25519Key,
              deviceSignature,
              // Re-registering with new identity keys: any existing master
              // signature covers keys that no longer exist. Clients already
              // reject it (the canonical binds both public keys); drop it
              // server-side too rather than keep serving material we know is
              // dead.
              masterSignature: null,
              fallbackKeyId: fallbackKey.keyId,
              fallbackKey: fallbackKey.key,
              fallbackKeySignature: fallbackKey.signature,
            },
        });
        // A re-registration that MINTS A NEW IDENTITY leaves the same dead inbox
        // the revoke path already clears: every queued share is ciphertext under
        // an Olm session that no longer exists. The client polls, fails to
        // decrypt, and the rows keep counting against KEYSHARE_STORE_CAP_PER_SENDER
        // and KEYSHARE_SENDER_TOTAL_CAP — evicting senders' genuinely needed new
        // shares — until they age out 30 days later.
        //
        // ONLY when the keys actually changed. A client that re-registers
        // idempotently with the SAME identity still holds the Olm sessions those
        // shares were sealed to, so an unconditional purge would destroy
        // perfectly decryptable material. Recipient side only, mirroring the
        // revoke path: shares this device SENT are still decryptable by their
        // recipients, who hold sessions with the old identity.
        if (identityChanged) {
          await tx.e2EKeyShare.deleteMany({ where: { recipientUserId: userId, recipientDeviceId: deviceId } });
          await tx.e2EMasterTransfer.deleteMany({ where: { userId, recipientDeviceId: deviceId } });
        }

        await tx.e2EOneTimeKey.deleteMany({ where: { deviceId: upserted.id } });
        await tx.e2EOneTimeKey.createMany({
          data: (oneTimeKeys as E2EPreKey[]).map((k) => ({
            deviceId: upserted.id,
            keyId: k.keyId,
            publicKey: k.key,
            signature: k.signature,
          })),
        });
        // A device added or re-keyed is a device-list change; the same identity
        // again is not (the list a peer reads, GET /devices/:userId and the
        // channel batch, carries the device id, both public keys, the device
        // signature, the cross-signature and createdAt, none of which moved, and
        // never the one-time or fallback keys). So the version stays and the
        // answer carries the current one.
        const listVersion = sameIdentity
          ? await readDeviceListVersion(tx, userId)
          : await bumpDeviceListVersion(tx, userId);
        return { updatedAt: upserted.updatedAt, listVersion };
      }, LOCK_WAIT_TRANSACTION_OPTIONS);
    }, `[E2E] The device registration of ${deviceId} for ${userId}`);

    res.status(201).json({
      success: true,
      data: {
        registered: true,
        deviceId,
        oneTimeKeyCount: oneTimeKeys.length,
        listVersion: result.listVersion,
        updatedAt: result.updatedAt.toISOString(),
      },
    });
  } catch (err) {
    // The outcomes the hourly registration bucket does not keep charged: they
    // wrote nothing, a client sends the first two again at every start, and
    // the last two are the password's own refusals (a wrong one; the step-up
    // bucket's 429, the only TooManyRequestsError this handler throws), which
    // the step-up bucket bounds: counted here too, a person who mistyped the
    // password would find the registration closed for the rest of the hour
    // once the password is right.
    if (
      err instanceof DeviceLimitError || err instanceof DevicePasswordRequiredError
      || err instanceof PasswordStepUpError || err instanceof TooManyRequestsError
    ) {
      res.locals[DEVICE_REGISTRATION_NOT_COUNTED_LOCAL] = true;
    }
    next(err);
  }
});

// ─── Own devices (registered BEFORE /devices/:userId — route order) ──────────

e2eRouter.get('/devices/me', rateLimitE2EStatus, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const rawDeviceId = req.query.deviceId;
    const deviceId = rawDeviceId === undefined ? null : validateDeviceId(rawDeviceId);

    const devices = await prisma.e2EDevice.findMany({
      where: { userId },
      select: {
        ...DEVICE_LIST_SELECT,
        id: true,
        fallbackKeyId: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    const listVersion = await getDeviceListVersion(userId);
    const master = await getMasterKeyInfo(userId);

    const base = {
      devices: devices.map(serializeDevice),
      listVersion,
      ...master,
      ...CROSS_SIGNING_CAPABILITY,
    };

    if (!deviceId) {
      res.json({ success: true, data: { registered: devices.length > 0, ...base } });
      return;
    }

    const self = devices.find((d) => d.deviceId === deviceId);
    if (!self) {
      res.json({ success: true, data: { registered: false, ...base } });
      return;
    }
    const oneTimeKeyCount = await prisma.e2EOneTimeKey.count({ where: { deviceId: self.id } });
    res.json({
      success: true,
      data: {
        registered: true,
        deviceId: self.deviceId,
        curve25519Key: self.curve25519Key,
        ed25519Key: self.ed25519Key,
        oneTimeKeyCount,
        hasFallbackKey: self.fallbackKeyId !== null,
        updatedAt: self.updatedAt.toISOString(),
        ...base,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Revoke one of your own devices ──────────────────────────────────────────
//
// The account password first (E2EDeviceRevokeRequest), as the session
// sign-outs ask it: the step-up bucket shared with them
// (rateLimitPasswordStepUp) keeps the charge of a wrong password only, and
// the password is checked BEFORE anything that reads the device id, so the
// answer and its time never tell whether a device exists. Then a bucket of
// the revoke's own (e2eDeviceRevoke, chargeDeviceRevoke): removing a device
// is the way out of the device limit, so no registration request spends it,
// and neither does a revoke refused for its password (it is charged only
// once the password was found right).

e2eRouter.delete(
  '/devices/me/:deviceId',
  rateLimitPasswordStepUp,
  async (req: Request<{ deviceId: string }>, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.userId;
      const password = stepUpPassword(req, res);
      if (password === null) return;
      await requireAccountPassword(userId, password);
      await chargeDeviceRevoke(req);
      const deviceId = validateDeviceId(req.params.deviceId);

      // Takes the device row first, then the registry row
      // (bumpDeviceListVersion), while an account deletion takes the registry
      // row (its second delete, under the account row) before the device rows
      // its user delete reaches through the cascade (deleteAccountRows,
      // utils/accountDeletion.ts): PostgreSQL may abort this one, which then
      // runs again whole, every check made again on the attempt's own reads.
      // The deletion holds those rows through its cascade, hence the
      // lock-wait budget. The device is READ under its lock (still the first
      // row this takes, so no new cycle): a deletion that holds it is waited
      // for and the row is then gone (404), where an unlocked read saw it and
      // the delete after it found nothing to delete (P2025, a 500).
      const listVersion = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
        const device = await lockDeviceRow(tx, userId, deviceId);
        if (!device) throw new NotFoundError('E2E device');

        // Cascades the device's one-time keys; pending key shares addressed to
        // it can never be decrypted again, so they are dropped here rather than
        // left to rot in the recipient inbox.
        await tx.e2EDevice.delete({ where: { id: device.id } });
        await tx.e2EKeyShare.deleteMany({ where: { recipientUserId: userId, recipientDeviceId: deviceId } });
        // Same reasoning for a pending master-secret handoff addressed to it:
        // the Olm session it was encrypted to is gone with the device.
        await tx.e2EMasterTransfer.deleteMany({ where: { userId, recipientDeviceId: deviceId } });
        return bumpDeviceListVersion(tx, userId);
      }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The revoke of device ${deviceId} for ${userId}`);

      res.json({ success: true, data: { revoked: true, deviceId, listVersion } });
    } catch (err) {
      noteStepUp(res, err);
      next(err);
    }
  }
);

// ─── Public device list (identity pinning / rotation triggers) ───────────────

e2eRouter.get('/devices/:userId', rateLimitE2EStatus, async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const requesterId = req.user!.userId;
    const targetUserId = req.params.userId;
    if (targetUserId !== requesterId) {
      await assertSharesE2EContext(requesterId, targetUserId);
    }

    const devices = await prisma.e2EDevice.findMany({
      where: { userId: targetUserId },
      select: DEVICE_LIST_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    const listVersion = await getDeviceListVersion(targetUserId);
    // The account master key travels with the list: the client verifies its
    // self-signature, pins it (TOFU), then checks each device's cross-signature
    // against it — one account-level trust decision instead of one per device.
    const master = await getMasterKeyInfo(targetUserId);

    res.json({
      success: true,
      data: { devices: devices.map(serializeDevice), listVersion, ...master, ...CROSS_SIGNING_CAPABILITY },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Batch device lists for a secure channel ─────────────────────────────────
// One request instead of N: a channel send needs every member's device list to
// decide rotation and fan out key shares, and N sequential GETs would put an
// O(members) round-trip tax on the message-send path. The response is also the
// AUTHORITATIVE member list for rotation — clients must never trust socket
// events for that decision (a missed event must fail closed, not leak).

e2eRouter.get('/channels/:channelId/devices', rateLimitE2EStatus, async (req: Request<{ channelId: string }>, res: Response, next: NextFunction) => {
  try {
    const requesterId = req.user!.userId;
    const { channelId } = req.params;

    // Membership gate with the standard opacity rule: a non-member (owner and
    // ADMINISTRATOR included) sees exactly what they would for no channel.
    const [channel, callerMembership] = await Promise.all([
      prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true, secure: true, serverId: true },
      }),
      prisma.channelMember.findUnique({
        where: { channelId_userId: { channelId, userId: requesterId } },
        select: { userId: true },
      }),
    ]);
    if (!channel || !channel.secure || !callerMembership) throw new NotFoundError('Channel');

    const rawMembers = await prisma.channelMember.findMany({
      where: { channelId },
      orderBy: { addedAt: 'asc' },
      select: { userId: true, isCreator: true },
    });
    // Cross-check against ServerMember: a ChannelMember row counts only with
    // the space membership behind it (a departure removes both in one
    // transaction and a join starts with no row, so they agree; this read
    // keeps the rule here on its own). A row without one must neither receive
    // session keys nor READ this list — the response is what senders fan
    // keys out to. This also covers the caller themselves.
    const serverMemberships = await prisma.serverMember.findMany({
      where: { serverId: channel.serverId, userId: { in: rawMembers.map((m) => m.userId) } },
      select: { userId: true },
    });
    const serverMemberSet = new Set(serverMemberships.map((m) => m.userId));
    if (!serverMemberSet.has(requesterId)) throw new NotFoundError('Channel');
    const members = rawMembers.filter((m) => serverMemberSet.has(m.userId));
    const memberIds = members.map((m) => m.userId);

    const [devices, registries, masterKeys] = await Promise.all([
      prisma.e2EDevice.findMany({
        where: { userId: { in: memberIds } },
        select: { userId: true, ...DEVICE_LIST_SELECT },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.e2EDeviceRegistry.findMany({
        where: { userId: { in: memberIds } },
        select: { userId: true, version: true },
      }),
      prisma.e2EMasterKey.findMany({
        where: { userId: { in: memberIds } },
        select: { userId: true, publicKey: true, signature: true },
      }),
    ]);

    const devicesByUser = new Map<string, typeof devices>();
    for (const d of devices) {
      const list = devicesByUser.get(d.userId) || [];
      list.push(d);
      devicesByUser.set(d.userId, list);
    }
    const versionByUser = new Map(registries.map((r) => [r.userId, r.version]));
    const masterByUser = new Map(masterKeys.map((m) => [m.userId, m]));

    res.json({
      success: true,
      data: {
        members: members.map((m) => ({ userId: m.userId, isCreator: m.isCreator })),
        deviceLists: members.map((m) => {
          const master = masterByUser.get(m.userId);
          return {
            userId: m.userId,
            devices: (devicesByUser.get(m.userId) || []).map(serializeDevice),
            listVersion: versionByUser.get(m.userId) ?? 0,
            masterKey: master?.publicKey ?? null,
            masterSignature: master?.signature ?? null,
            ...CROSS_SIGNING_CAPABILITY,
          };
        }),
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── The account's key and its backups change only with proof ───────────────
//
// A session alone does not replace an account's key, nor replace or delete
// its backups. PUT /master-key with a key other than the one published, PUT
// /backup with a blob other than the one stored, DELETE /backup while a blob
// is stored and DELETE /message-keys while rows are stored need the proof a
// device change needs: the account password in the body, or a session opened
// by a sign-in with the account's credentials at most
// FRESH_SIGN_IN_PROOF_SECONDS ago. What destroys nothing needs none and is
// answered as before, for every client: the first key, the key already
// published (with or without device signatures), the first backup, the blob
// already stored, a delete that finds nothing to delete; except that every
// request of these routes reads the session before its transaction (a read
// that fails is a 500) and takes the account row (an account deleted
// meanwhile is 404 User), whatever it turns out to need. Without proof the
// answer is 403 KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE and nothing is written.
// That refusal tells the session nothing it cannot read already: GET
// /devices/me serves the published key, GET /backup the stored blob, GET
// /message-keys the stored rows.
//
// The proof is read BEFORE the transaction (the password's hash work and the
// session read hold no row); the transaction decides whether the request
// needs it, on what it reads under the lock below, and asserts it again there
// on each attempt.
//
// Each of these transactions takes the caller's ACCOUNT row first (FOR NO KEY
// UPDATE, lockAccountRows), as the device registration does: an account's
// writes of its key and of its backups then run one after the other, each one
// deciding on what the ones before it committed, a first write included,
// which has no row of its own to lock; and an account deleted since the
// request was authenticated is answered 404 User. Where that stands in an
// account deletion's lock order (deleteAccountRows, utils/accountDeletion.ts):
// the deletion takes the account row at its step 4 and reaches both backup
// tables only through the cascade of its user delete, its last step, so for
// the backup routes this is the deletion's own order and the later of the two
// waits for the other. The master key is deleted at its step 3, before it
// takes the account row, so the publication takes the two in the opposite
// order, as the registration takes the device rows: the two CAN deadlock,
// PostgreSQL then aborts one of them, and both run under
// retryOnTransactionConflict; a retried publication waits for the deletion to
// commit and then finds no account (404 User). The lock alone does not keep a
// key row from outliving the account (e2e_master_keys has no key to it): a
// publication that commits between the deletion's step 3 and its step 4
// writes one, which the deletion then deletes a second time under the account
// row, beside the device-registry row.

/** The proof a request carries, read before its transaction. */
interface KeyChangeProof {
  /** The body carried the account password, found right. */
  byPassword: boolean;
  /** The password was right, or the session was opened by a recent sign-in. */
  proven: boolean;
}

/**
 * The proof of a request that may replace the account's key or change its
 * backups, read before its transaction. A password in the body is checked
 * here, whatever the request turns out to need (charged to the step-up bucket
 * inside the handler and given back unless it is wrong; a wrong one is
 * PasswordStepUpError before anything else is read), and goes no further than
 * this check. Without one, the session is read: opened by a sign-in minutes
 * ago or not (a token naming no session reads nothing and proves nothing).
 * Null once the 400 of a password that is empty or not a string was sent.
 */
async function readKeyChangeProof(req: Request, res: Response): Promise<KeyChangeProof | null> {
  const password = optionalStepUpPassword(req, res);
  if (password === null) return null;
  if (password !== undefined) {
    await checkStepUpPasswordInHandler(req, password);
    return { byPassword: true, proven: true };
  }
  return { byPassword: false, proven: await signedInRecently(req.user!.userId, req.user!.sid) };
}

/**
 * Inside the transaction, for a request found to replace or delete: refused
 * without proof (403, nothing written), else the proof asserted again on this
 * attempt, now that the account row is held (assertCredentialProofHolds).
 */
async function requireKeyChangeProof(tx: TxClient, req: Request, proof: KeyChangeProof): Promise<void> {
  if (!proof.proven) throw new KeyChangePasswordRequiredError();
  await assertCredentialProofHolds(tx, {
    userId: req.user!.userId,
    sid: req.user!.sid,
    admittedVersion: req.user!.tokenVersion,
    byPassword: proof.byPassword,
  }, () => new KeyChangePasswordRequiredError());
}

/** The caller's account row, the first lock of these transactions; gone, 404 User. */
async function lockOwnAccountRow(tx: TxClient, userId: string): Promise<void> {
  const locked = await lockAccountRows(tx, [{ id: userId, mode: 'update' }]);
  if (!locked.has(userId)) throw new NotFoundError('User');
}

/**
 * A request refused for its password (a wrong one, or the step-up bucket's
 * 429, the only TooManyRequestsError these handlers throw) gets its point of
 * the approval bucket back (rateLimitE2EApprove).
 */
function notePasswordRefusal(res: Response, err: unknown): void {
  if (err instanceof PasswordStepUpError || err instanceof TooManyRequestsError) {
    res.locals[E2E_APPROVE_NOT_COUNTED_LOCAL] = true;
  }
}

// ─── Cross-signing: publish the account master key (spec §14) ────────────────
// Upsert of the caller's own master key plus, optionally, cross-signatures for
// devices the caller just approved — one transaction, one registry bump, so a
// peer can never observe a master key without the signatures minted under it.
// A key other than the one published replaces it: only with proof (above).

interface RawDeviceSignature {
  deviceId?: unknown;
  signature?: unknown;
}

function validateSignatureB64(value: unknown, label: string): string {
  if (typeof value !== 'string' || !E2E_SIGNATURE_B64_RE.test(value)) {
    throw new BadRequestError(`Invalid ${label}`);
  }
  return value;
}

e2eRouter.put('/master-key', rateLimitE2EApprove, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { masterKey, masterSignature, deviceSignatures } = req.body ?? {};

    if (typeof masterKey !== 'string' || !E2E_KEY_B64_RE.test(masterKey)) {
      throw new BadRequestError('Invalid masterKey');
    }
    validateSignatureB64(masterSignature, 'masterSignature');
    // Self-signature: proves the publisher holds the private half, so the
    // server never stores a master key nobody can sign with.
    if (!verifyEd25519Signature(masterKey, e2eMasterCanonical(userId, masterKey), masterSignature)) {
      throw new BadRequestError('Master key signature verification failed');
    }

    let pending: Array<{ deviceId: string; signature: string }> = [];
    if (deviceSignatures !== undefined) {
      if (!Array.isArray(deviceSignatures) || deviceSignatures.length > E2E_LIMITS.MAX_DEVICES) {
        throw new BadRequestError(`deviceSignatures must contain at most ${E2E_LIMITS.MAX_DEVICES} entries`);
      }
      pending = (deviceSignatures as RawDeviceSignature[]).map((entry, i) => {
        if (!entry || typeof entry !== 'object') throw new BadRequestError(`deviceSignatures[${i}]: invalid entry`);
        return {
          deviceId: validateDeviceId(entry.deviceId, `deviceSignatures[${i}].deviceId`),
          signature: validateSignatureB64(entry.signature, `deviceSignatures[${i}].signature`),
        };
      });
      const unique = new Set(pending.map((p) => p.deviceId));
      if (unique.size !== pending.length) throw new BadRequestError('Duplicate deviceSignatures entries');
    }

    const proof = await readKeyChangeProof(req, res);
    if (proof === null) return;

    // The caller's account row first (see the proof section above), then the
    // master-key row. With device signatures (or a replaced key) this takes
    // device rows and then the registry row (bumpDeviceListVersion), while an
    // account deletion takes the registry row (its second delete, under the
    // account row) before the device rows its user delete reaches through the
    // cascade (deleteAccountRows, utils/accountDeletion.ts): PostgreSQL may
    // abort this one, which then runs again whole, every check made again on
    // the attempt's own reads (the account, the existing key and the proof it
    // calls for, the devices to sign). The deletion holds those rows through
    // its cascade, hence the lock-wait budget.
    const result = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
      await lockOwnAccountRow(tx, userId);
      const existing = await tx.e2EMasterKey.findUnique({
        where: { userId },
        select: { publicKey: true, signature: true },
      });
      const replacing = existing !== null && existing !== undefined && existing.publicKey !== masterKey;
      // Read under the account row, which every other publication of this
      // account waits for: a key other than the published one replaces it,
      // and only with proof (refused, nothing is written).
      if (replacing) await requireKeyChangeProof(tx, req, proof);
      // The published key sent again keeps its stored self-signature unless
      // that one does not verify (stored before keys and signatures had to be
      // canonical), which the one sent, verified above, then repairs. Ed25519
      // signs deterministically and both strings are canonical, so a stored
      // signature that verifies is the one sent anyway: keeping it only makes
      // sure the same-key path, which needs no proof, never rewrites it.
      const keepSignature =
        existing !== null && existing !== undefined && !replacing &&
        verifyEd25519Signature(existing.publicKey, e2eMasterCanonical(userId, existing.publicKey), existing.signature);

      const saved = await tx.e2EMasterKey.upsert({
        where: { userId },
        create: { userId, publicKey: masterKey, signature: masterSignature },
        update: keepSignature ? { publicKey: masterKey } : { publicKey: masterKey, signature: masterSignature },
      });

      // Replacing the master key is an account identity change: every stored
      // cross-signature was made by the OLD key and would fail verification on
      // every client anyway. Clear them rather than serve known-dead data.
      if (replacing) {
        await tx.e2EDevice.updateMany({ where: { userId }, data: { masterSignature: null } });

        // Same reasoning, one table over. Message-key backups are sealed under
        // a subkey derived from the master seed, so every row this account has
        // just became undecryptable — by anyone, forever.
        //
        // Clients once dropped them with a separate best-effort request
        // (DELETE /message-keys) after the reset, with no retry, in a branch
        // that never runs again: once a device holds the new key, `held` is
        // true on every later launch. So a single 500 or dropped connection
        // left the rows behind permanently, counting against the per-account
        // cap — which REFUSES rather than evicts — until backup stopped
        // accepting anything at all. Doing it here makes it atomic with the
        // replacement that orphaned them, which is the only place it can be
        // (and the proof this replacement needed covers it).
        await tx.e2EMessageKeyBackup.deleteMany({ where: { userId } });
      }

      let signed = 0;
      if (pending.length > 0) {
        // Read the identities INSIDE the transaction and under a lock
        // (lockDeviceRows, in id order): a device re-registered concurrently
        // must not end up with a signature over its old keys, and one an
        // account deletion is removing is waited for and then missing (the
        // 400 below), where an unlocked read saw it and the update after it
        // found nothing to update (P2025, a 500). The lock takes the rows the
        // updates below took, at the same point (after the master-key row, and
        // after every device row when the key is replaced), only earlier and
        // in id order, so no new cycle arises.
        const devices = await lockDeviceRows(tx, userId, pending.map((p) => p.deviceId));
        const byDeviceId = new Map(devices.map((d) => [d.deviceId, d]));
        for (const entry of pending) {
          const device = byDeviceId.get(entry.deviceId);
          if (!device) throw new BadRequestError(`Unknown device in deviceSignatures: ${entry.deviceId}`);
          if (
            !verifyEd25519Signature(
              masterKey,
              e2eDeviceCrossCanonical(userId, device.deviceId, device.curve25519Key, device.ed25519Key),
              entry.signature
            )
          ) {
            // One bad signature rejects the whole request — a partially applied
            // batch would publish a device as "approved" without proof.
            throw new BadRequestError(`Device cross-signature verification failed: ${entry.deviceId}`);
          }
          await tx.e2EDevice.update({ where: { id: device.id }, data: { masterSignature: entry.signature } });
          signed++;
        }
      }

      const listVersion = await bumpDeviceListVersion(tx, userId);
      return { listVersion, signed, updatedAt: saved.updatedAt };
    }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The master-key publication for ${userId}`);

    res.json({
      success: true,
      data: {
        masterKey,
        masterSignature,
        signedDevices: result.signed,
        listVersion: result.listVersion,
        updatedAt: result.updatedAt.toISOString(),
      },
    });
  } catch (err) {
    notePasswordRefusal(res, err);
    next(err);
  }
});

// ─── Cross-signing: approve one of your own devices ──────────────────────────

e2eRouter.post(
  '/devices/:deviceId/signature',
  rateLimitE2EApprove,
  async (req: Request<{ deviceId: string }>, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.userId;
      const deviceId = validateDeviceId(req.params.deviceId);
      const signature = validateSignatureB64((req.body ?? {}).signature, 'signature');

      // Takes the device row first, then the registry row
      // (bumpDeviceListVersion), while an account deletion takes the registry
      // row (its second delete, under the account row) before the device rows
      // its user delete reaches through the cascade (deleteAccountRows,
      // utils/accountDeletion.ts): PostgreSQL may abort this one, which then
      // runs again whole, every check made again on the attempt's own reads.
      // The deletion holds those rows through its cascade, hence the
      // lock-wait budget. The device is READ under its lock (still the first
      // row this takes, so no new cycle): a deletion that holds it is waited
      // for and the row is then gone (404), where an unlocked read saw it and
      // the update after it found nothing to update (P2025, a 500).
      const listVersion = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
        // Composite lookup: you can only sign your OWN devices.
        const device = await lockDeviceRow(tx, userId, deviceId);
        if (!device) throw new NotFoundError('E2E device');

        const master = await tx.e2EMasterKey.findUnique({ where: { userId }, select: { publicKey: true } });
        if (!master) throw new ConflictError('No master key published');

        if (
          !verifyEd25519Signature(
            master.publicKey,
            e2eDeviceCrossCanonical(userId, deviceId, device.curve25519Key, device.ed25519Key),
            signature
          )
        ) {
          throw new BadRequestError('Device cross-signature verification failed');
        }

        await tx.e2EDevice.update({ where: { id: device.id }, data: { masterSignature: signature } });
        // Peers must re-fetch: a device that just became trusted changes the
        // warning state of the list even though membership did not change.
        return bumpDeviceListVersion(tx, userId);
      }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The approval of device ${deviceId} for ${userId}`);

      res.json({ success: true, data: { deviceId, signed: true, listVersion } });
    } catch (err) {
      next(err);
    }
  }
);

// ─── Replenish one-time keys / rotate fallback key (per device) ──────────────

e2eRouter.post('/devices/me/keys', rateLimitE2EKeys, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { deviceId, oneTimeKeys, fallbackKey } = req.body ?? {};
    validateDeviceId(deviceId);

    const device = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
      select: { id: true, curve25519Key: true, ed25519Key: true },
    });
    if (!device) throw new ForbiddenError('No E2E device registered');

    if (oneTimeKeys === undefined && fallbackKey === undefined) {
      throw new BadRequestError('Nothing to upload');
    }

    // The whole upload is checked before anything is written: an invalid
    // fallback key no longer leaves the one-time keys of the same request
    // stored behind a 400.
    const checkUpload = (identity: { curve25519Key: string; ed25519Key: string }) => {
      if (oneTimeKeys !== undefined) {
        if (!Array.isArray(oneTimeKeys) || oneTimeKeys.length === 0 || oneTimeKeys.length > E2E_LIMITS.OTK_UPLOAD_MAX) {
          throw new BadRequestError(`oneTimeKeys must contain 1–${E2E_LIMITS.OTK_UPLOAD_MAX} keys`);
        }
        for (const k of oneTimeKeys) {
          validatePreKeyShape(k, 'oneTimeKey');
          verifyPreKeySignature(k, userId, deviceId, identity.curve25519Key, identity.ed25519Key, 'oneTimeKey');
        }
      }
      if (fallbackKey !== undefined) {
        validatePreKeyShape(fallbackKey, 'fallbackKey');
        verifyPreKeySignature(fallbackKey, userId, deviceId, identity.curve25519Key, identity.ed25519Key, 'fallbackKey');
      }
    };
    checkUpload(device);

    // The stored one-time-key cap (E2E_LIMITS.MAX_STORED_OTKS) is per device
    // row and is a count followed by an insert, so the transaction first
    // locks that DEVICE row (FOR UPDATE), before it counts: two uploads for
    // one device then run one after the other, and each count sees the keys
    // the one before it committed. The lock also re-asserts what the checks
    // above rest on: a device revoked since the read answers as an unknown
    // one (403), and one re-registered with new identity keys meanwhile has
    // the upload's signatures checked again against the keys it now holds.
    //
    // What it can wait on, and why it cannot close a cycle: an account
    // deletion deletes the device rows in its E2E step and holds them through
    // its cascade until it commits, a revoke deletes the row first thing, a
    // re-registration updates it right after the account row, a cross-signing
    // write updates it; each holds the device row before anything else this
    // transaction takes, and this transaction takes nothing after the device
    // row but that device's one-time keys (whose inserts reference the row it
    // already holds) and the row itself. So it waits, possibly for as long as
    // an account deletion runs (LOCK_WAIT_TRANSACTION_OPTIONS), and a device
    // deleted meanwhile is then gone (403). retryOnTransactionConflict stays
    // the net for an order nobody foresaw.
    const oneTimeKeyCount = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
      const row = await lockDeviceRow(tx, userId, deviceId);
      if (!row) throw new ForbiddenError('No E2E device registered');
      // Re-keyed since the first read: the upload passed the check above
      // against the keys that read returned, so it is refused here unless it
      // also verifies against the keys the device holds now
      if (row.curve25519Key !== device.curve25519Key || row.ed25519Key !== device.ed25519Key) {
        checkUpload(row);
      }

      if (oneTimeKeys !== undefined) {
        const stored = await tx.e2EOneTimeKey.count({ where: { deviceId: row.id } });
        if (stored + oneTimeKeys.length > E2E_LIMITS.MAX_STORED_OTKS) {
          throw new ConflictError(`Key storage full (${stored}/${E2E_LIMITS.MAX_STORED_OTKS})`);
        }
        await tx.e2EOneTimeKey.createMany({
          data: (oneTimeKeys as E2EPreKey[]).map((k) => ({
            deviceId: row.id,
            keyId: k.keyId,
            publicKey: k.key,
            signature: k.signature,
          })),
          skipDuplicates: true,
        });
      }

      if (fallbackKey !== undefined) {
        await tx.e2EDevice.update({
          where: { id: row.id },
          data: {
            fallbackKeyId: fallbackKey.keyId,
            fallbackKey: fallbackKey.key,
            fallbackKeySignature: fallbackKey.signature,
          },
        });
      }

      return tx.e2EOneTimeKey.count({ where: { deviceId: row.id } });
    }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The key upload of ${deviceId} for ${userId}`);

    res.json({ success: true, data: { oneTimeKeyCount } });
  } catch (err) {
    next(err);
  }
});

// ─── Claim a key bundle for ONE device (consumes an OTK — hence POST) ────────

e2eRouter.post(
  '/bundles/:userId/:deviceId',
  rateLimitE2EBundle,
  async (req: Request<{ userId: string; deviceId: string }>, res: Response, next: NextFunction) => {
    try {
      const requesterId = req.user!.userId;
      const targetUserId = req.params.userId;
      const targetDeviceId = validateDeviceId(req.params.deviceId);

      if (targetUserId === requesterId) {
        // Self-fanout: a device needs Olm sessions with the account's OTHER
        // devices to share group-session keys with them. Claiming a bundle for
        // the calling device itself is always a mistake (it would burn an OTK
        // and yield a session with yourself), so the caller identifies itself.
        const fromDeviceId = validateDeviceId(req.query.fromDeviceId, 'fromDeviceId');
        if (fromDeviceId === targetDeviceId) {
          throw new BadRequestError('Cannot claim a bundle for your own current device');
        }
      } else {
        await assertSharesE2EContext(requesterId, targetUserId);
      }

      const device = await prisma.e2EDevice.findUnique({
        where: { userId_deviceId: { userId: targetUserId, deviceId: targetDeviceId } },
        select: {
          id: true,
          curve25519Key: true,
          ed25519Key: true,
          deviceSignature: true,
          fallbackKeyId: true,
          fallbackKey: true,
          fallbackKeySignature: true,
        },
      });
      if (!device) throw new NotFoundError('E2E device');

      // Atomically pop the oldest one-time key. SKIP LOCKED keeps concurrent
      // claims from ever receiving the same key (one-time means one-time).
      const popped = await prisma.$queryRaw<Array<{ key_id: string; public_key: string; signature: string }>>`
        DELETE FROM e2e_one_time_keys
        WHERE id = (
          SELECT id FROM e2e_one_time_keys
          WHERE device_id = ${device.id}
          ORDER BY created_at, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING key_id, public_key, signature
      `;

      let preKey: { keyId: string; key: string; signature: string; type: 'otk' | 'fallback' };
      if (popped.length > 0) {
        preKey = { keyId: popped[0].key_id, key: popped[0].public_key, signature: popped[0].signature, type: 'otk' };
      } else if (device.fallbackKeyId && device.fallbackKey && device.fallbackKeySignature) {
        // OTKs exhausted — hand out the (reusable) fallback key rather than
        // making the conversation unestablishable.
        preKey = { keyId: device.fallbackKeyId, key: device.fallbackKey, signature: device.fallbackKeySignature, type: 'fallback' };
      } else {
        throw new ConflictError('No keys available for this device');
      }

      res.json({
        success: true,
        data: {
          userId: targetUserId,
          deviceId: targetDeviceId,
          curve25519Key: device.curve25519Key,
          ed25519Key: device.ed25519Key,
          deviceSignature: device.deviceSignature,
          preKey,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// ─── Group-session key shares (spec §12) ─────────────────────────────────────
// Opaque pairwise-Olm ciphertexts routed to a specific recipient device. The
// server can drop or duplicate them (clients recover by re-requesting a
// rotation) but can never read them.

interface RawShare {
  recipientUserId?: unknown;
  recipientDeviceId?: unknown;
  conversationId?: unknown;
  sessionId?: unknown;
  body?: unknown;
}

interface ValidShare {
  recipientUserId: string;
  recipientDeviceId: string;
  conversationId: string;
  sessionId: string;
  body: string;
}

const ID_MAX = 64;

function validateShare(raw: RawShare, index: number): ValidShare {
  const at = `shares[${index}]`;
  if (!raw || typeof raw !== 'object') throw new BadRequestError(`${at}: invalid share`);
  if (typeof raw.recipientUserId !== 'string' || raw.recipientUserId.length === 0 || raw.recipientUserId.length > ID_MAX) {
    throw new BadRequestError(`${at}: invalid recipientUserId`);
  }
  const recipientDeviceId = validateDeviceId(raw.recipientDeviceId, `${at}.recipientDeviceId`);
  if (typeof raw.conversationId !== 'string' || raw.conversationId.length === 0 || raw.conversationId.length > ID_MAX) {
    throw new BadRequestError(`${at}: invalid conversationId`);
  }
  if (typeof raw.sessionId !== 'string' || !E2E_SESSION_ID_B64_RE.test(raw.sessionId)) {
    throw new BadRequestError(`${at}: invalid sessionId`);
  }
  // The body must be a well-formed pairwise-Olm envelope: never sanitized,
  // never inspected beyond its structure. It is also size-capped well below
  // ENVELOPE_MAX — a real Olm key share is ~600 bytes, and this mailbox is
  // writable by anyone who shares a conversation with the recipient.
  if (typeof raw.body !== 'string' || raw.body.length > E2E_LIMITS.KEYSHARE_BODY_MAX) {
    throw new BadRequestError(`${at}: key share body too large`);
  }
  const envelope = parseE2EEnvelope(raw.body);
  if (!envelope || envelope.e !== E2E_ENGINE_OLM1) {
    throw new BadRequestError(`${at}: invalid body envelope`);
  }
  return {
    recipientUserId: raw.recipientUserId,
    recipientDeviceId,
    conversationId: raw.conversationId,
    sessionId: raw.sessionId,
    body: raw.body as string,
  };
}

e2eRouter.post('/keyshares', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const senderUserId = req.user!.userId;
    const { deviceId, shares } = req.body ?? {};
    const senderDeviceId = validateDeviceId(deviceId);

    if (!Array.isArray(shares) || shares.length === 0 || shares.length > E2E_LIMITS.KEYSHARE_BATCH_MAX) {
      throw new BadRequestError(`shares must contain 1–${E2E_LIMITS.KEYSHARE_BATCH_MAX} entries`);
    }
    const valid = (shares as RawShare[]).map(validateShare);

    // Attribution must be truthful: the sender device has to be one of ours.
    const senderDevice = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId: senderUserId, deviceId: senderDeviceId } },
      select: { id: true },
    });
    if (!senderDevice) throw new ForbiddenError('Unknown sender device');

    // Gate every share on the E2E scope it claims to belong to. The field is
    // named conversationId for wire compatibility, but it is a SCOPE: a bare
    // cuid is a DM conversation, `ch:{channelId}` a secure channel
    // (parseE2EScope). This stops anyone from planting inbound-session records
    // labelled with a scope they are not in.
    //
    // DM scopes are checked here, pre-transaction (participant sets are
    // immutable, so there is nothing to race). CHANNEL scopes are checked
    // INSIDE the write transaction below: channel membership is mutable, and a
    // member removed concurrently must not be handed a share that commits
    // after their membership row is gone.
    // Only DM and secure-channel scopes may be stored here. Voice media keys
    // (`chv:` — kind 'voice-channel') travel the opaque voice:e2e:key socket
    // relay and never this endpoint, so a chv: share is always illegitimate;
    // without this guard it would match NEITHER gate below and be persisted
    // unchecked (no membership check, no recipient-device check).
    const unsupported = valid.find((s) => {
      const kind = parseE2EScope(s.conversationId).kind;
      return kind !== 'dm' && kind !== 'channel';
    });
    if (unsupported) throw new BadRequestError('Unsupported key share scope');

    const dmShares = valid.filter((s) => parseE2EScope(s.conversationId).kind === 'dm');
    const channelShares = valid.filter((s) => parseE2EScope(s.conversationId).kind === 'channel');

    const conversationIds = [...new Set(dmShares.map((s) => s.conversationId))];
    const conversations = await prisma.conversation.findMany({
      where: { id: { in: conversationIds } },
      select: { id: true, user1Id: true, user2Id: true },
    });
    const convById = new Map(conversations.map((c) => [c.id, c]));
    for (const share of dmShares) {
      const conv = convById.get(share.conversationId);
      if (!conv || (conv.user1Id !== senderUserId && conv.user2Id !== senderUserId)) {
        throw new ForbiddenError('Not a participant of this conversation');
      }
      const other = conv.user1Id === senderUserId ? conv.user2Id : conv.user1Id;
      if (share.recipientUserId !== senderUserId && share.recipientUserId !== other) {
        throw new ForbiddenError('Recipient is not a participant of this conversation');
      }
    }

    // Recipient devices must actually exist. Without this, anyone could fill
    // the table with rows addressed to fabricated device ids: never claimable,
    // never expiring, and (under a per-recipient cap) able to evict a victim's
    // real session keys.
    const recipientKey = (userId: string, deviceId: string) => `${userId}\u0000${deviceId}`;
    const targets = new Map<string, { recipientUserId: string; recipientDeviceId: string; incoming: number }>();
    for (const s of valid) {
      const key = recipientKey(s.recipientUserId, s.recipientDeviceId);
      const entry = targets.get(key);
      if (entry) entry.incoming++;
      else targets.set(key, { recipientUserId: s.recipientUserId, recipientDeviceId: s.recipientDeviceId, incoming: 1 });
    }

    // The inbox cap is scoped per (sender, recipient device) and evicts only
    // the SENDER'S own oldest rows: one sender must never be able to push
    // another sender's still-needed session keys out of a victim's inbox.
    // With the recipient-device existence check above, total storage is
    // bounded by (conversations x recipient devices x cap).
    const { evicted, skipped } = await prisma.$transaction(async (tx) => {
      // Inside the transaction: a device revoked concurrently must not leave
      // orphaned rows behind (revocation deletes that device's shares).
      const knownDevices = await tx.e2EDevice.findMany({
        where: {
          OR: [...targets.values()].map((t) => ({ userId: t.recipientUserId, deviceId: t.recipientDeviceId })),
        },
        select: { userId: true, deviceId: true },
      });
      const knownSet = new Set(knownDevices.map((d) => recipientKey(d.userId, d.deviceId)));

      // CHANNEL scopes get skip-not-reject semantics for per-recipient
      // problems: channel membership (and device sets) are legitimately
      // mutable, so a recipient removed between the sender's member fetch and
      // this transaction is an EXPECTED race — and rejecting the whole batch
      // for one stale recipient would starve every innocent device in the
      // chunk (the client's retry budget would burn out re-sending a batch
      // that can never succeed). Dropping the share is also the CORRECT
      // outcome: the removed member must not get the key, and if they are
      // re-added the member-set rotation hands them the next session.
      // DM scopes keep the hard errors — participant sets are immutable, so a
      // bad recipient there is a broken or hostile client, not a race.
      const skippedShares = new Set<(typeof valid)[number]>();

      for (const share of dmShares) {
        if (!knownSet.has(recipientKey(share.recipientUserId, share.recipientDeviceId))) {
          throw new BadRequestError('Unknown recipient device');
        }
      }
      for (const share of channelShares) {
        if (!knownSet.has(recipientKey(share.recipientUserId, share.recipientDeviceId))) {
          skippedShares.add(share);
        }
      }

      // Channel-scope gate (see the DM gate above for why this one is in-tx):
      // the channel must exist and be secure, the SENDER must be a member of
      // both the channel and its server (hard error — a non-member sender is
      // never a race), and every recipient must be a current channel+server
      // member or the sender's own other device (skip otherwise).
      if (channelShares.length > 0) {
        const channelIds = [...new Set(
          channelShares.map((s) => (parseE2EScope(s.conversationId) as { channelId: string }).channelId),
        )];
        const involvedUserIds = [...new Set([
          senderUserId,
          ...channelShares.map((s) => s.recipientUserId),
        ])];
        const [membershipRows, channelRows] = await Promise.all([
          tx.channelMember.findMany({
            where: {
              channelId: { in: channelIds },
              userId: { in: involvedUserIds },
              channel: { secure: true },
            },
            select: { channelId: true, userId: true },
          }),
          tx.channel.findMany({
            where: { id: { in: channelIds }, secure: true },
            select: { id: true, serverId: true },
          }),
        ]);
        const membershipSet = new Set(membershipRows.map((m) => `${m.channelId} ${m.userId}`));
        // Stale-ChannelMember defense: membership only counts while the user
        // is still a member of the channel's SERVER
        const serverIdByChannel = new Map(channelRows.map((c) => [c.id, c.serverId]));
        const serverMemberRows = await tx.serverMember.findMany({
          where: {
            OR: [...new Set(channelRows.map((c) => c.serverId))].map((serverId) => ({
              serverId,
              userId: { in: involvedUserIds },
            })),
          },
          select: { serverId: true, userId: true },
        });
        const serverMemberSet = new Set(serverMemberRows.map((m) => `${m.serverId} ${m.userId}`));
        const isMember = (channelId: string, userId: string) => {
          const serverId = serverIdByChannel.get(channelId);
          return (
            !!serverId &&
            serverMemberSet.has(`${serverId} ${userId}`) &&
            membershipSet.has(`${channelId} ${userId}`)
          );
        };
        for (const share of channelShares) {
          const { channelId } = parseE2EScope(share.conversationId) as { channelId: string };
          if (!isMember(channelId, senderUserId)) {
            throw new ForbiddenError('Not a member of this channel');
          }
          if (share.recipientUserId !== senderUserId && !isMember(channelId, share.recipientUserId)) {
            skippedShares.add(share);
          }
        }
      }

      const stored = valid.filter((s) => !skippedShares.has(s));

      // Global per-sender ceiling. The per-recipient cap alone is not a bound:
      // any account can open a DM with any user (no friendship required), so
      // "conversations" is attacker-chosen.
      const senderTotal = await tx.e2EKeyShare.count({ where: { senderUserId } });
      if (senderTotal + stored.length > E2E_LIMITS.KEYSHARE_SENDER_TOTAL_CAP) {
        throw new ConflictError('Too many undelivered key shares — retry once recipients come online');
      }

      // Recompute per-recipient pressure from the shares actually stored
      const storedTargets = new Map<string, { recipientUserId: string; recipientDeviceId: string; incoming: number }>();
      for (const s of stored) {
        const key = recipientKey(s.recipientUserId, s.recipientDeviceId);
        const entry = storedTargets.get(key);
        if (entry) entry.incoming++;
        else storedTargets.set(key, { recipientUserId: s.recipientUserId, recipientDeviceId: s.recipientDeviceId, incoming: 1 });
      }

      let evictedCount = 0;
      for (const { recipientUserId, recipientDeviceId, incoming } of storedTargets.values()) {
        const scope = { recipientUserId, recipientDeviceId, senderUserId };
        const existing = await tx.e2EKeyShare.count({ where: scope });
        const overflow = existing + incoming - E2E_LIMITS.KEYSHARE_STORE_CAP_PER_SENDER;
        if (overflow > 0) {
          const stale = await tx.e2EKeyShare.findMany({
            where: scope,
            select: { id: true },
            orderBy: { createdAt: 'asc' },
            take: overflow,
          });
          if (stale.length > 0) {
            await tx.e2EKeyShare.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
            evictedCount += stale.length;
          }
        }
      }
      if (stored.length > 0) {
        await tx.e2EKeyShare.createMany({
          data: stored.map((s) => ({
            recipientUserId: s.recipientUserId,
            recipientDeviceId: s.recipientDeviceId,
            senderUserId,
            senderDeviceId,
            conversationId: s.conversationId,
            sessionId: s.sessionId,
            body: s.body,
          })),
        });
      }
      return {
        evicted: evictedCount,
        skipped: [...skippedShares].map((s) => ({
          recipientUserId: s.recipientUserId,
          recipientDeviceId: s.recipientDeviceId,
          sessionId: s.sessionId,
        })),
      };
    });

    res.status(201).json({
      success: true,
      data: { stored: valid.length - skipped.length, evicted, skipped },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Which claim a request asked for: `lease=1` (the leasing claim, §12.3 of
 * docs/e2e-dm-spec.md) or nothing (the legacy claim of desktop 2.1.x, which deletes
 * on read). Asked for explicitly, never guessed from the client: anything else
 * is refused rather than read as either.
 */
function readLeaseFlag(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === '1') return true;
  throw new BadRequestError('Invalid lease');
}

/** Claim a page of this device's inbox (spec §12.3; the statements: utils/keyShareInbox.ts). */
e2eRouter.get('/keyshares', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const deviceId = validateDeviceId(req.query.deviceId);
    const lease = readLeaseFlag(req.query.lease);

    // A device inbox may only be drained by the account that owns the device.
    const device = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
      select: { id: true },
    });
    if (!device) throw new ForbiddenError('Unknown device');

    // One statement either way, so no two claims hold one share at once (Olm
    // pre-key bodies are one-shot). The leasing claim deletes nothing: the
    // device acknowledges what it is done with (POST /keyshares/ack), and a
    // share left unacknowledged is handed out again once its lease passes.
    const rows = lease
      ? await leaseKeyShares(prisma, userId, deviceId)
      : await claimAndDeleteKeyShares(prisma, userId, deviceId);

    res.json({
      success: true,
      data: {
        shares: rows.map((r) => ({
          id: r.id,
          senderUserId: r.sender_user_id,
          senderDeviceId: r.sender_device_id,
          conversationId: r.conversation_id,
          sessionId: r.session_id,
          body: r.body,
          createdAt: new Date(r.created_at).toISOString(),
        })),
        // what tells the client its answer was leased, and is to be acknowledged
        ...(lease ? { leaseMs: E2E_LIMITS.KEYSHARE_LEASE_MS } : {}),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Delete the claimed shares this device is done with: imported, found
 * imported already, or unusable for good (spec §12.3). Scoped to the caller's
 * account and its own device, so it can only ever delete rows addressed to
 * that device, and ids naming anything else are not counted, exactly like ids
 * naming nothing. A share's lease does not matter: an acknowledgement after it
 * passed still deletes. Its own budget (rateLimitE2EShareAck), never the share
 * uploads' one.
 */
e2eRouter.post('/keyshares/ack', rateLimitE2EShareAck, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { deviceId: rawDeviceId, ids } = (req.body ?? {}) as { deviceId?: unknown; ids?: unknown };
    const deviceId = validateDeviceId(rawDeviceId);

    if (!Array.isArray(ids) || ids.length === 0 || ids.length > E2E_LIMITS.KEYSHARE_ACK_MAX) {
      throw new BadRequestError(`ids must contain 1–${E2E_LIMITS.KEYSHARE_ACK_MAX} entries`);
    }
    if (!ids.every((id) => typeof id === 'string' && ROW_ID_RE.test(id))) {
      throw new BadRequestError('Invalid key share id');
    }

    const device = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
      select: { id: true },
    });
    if (!device) throw new ForbiddenError('Unknown device');

    const cleared = await acknowledgeKeyShares(prisma, userId, deviceId, ids as string[]);
    res.json({ success: true, data: { cleared } });
  } catch (err) {
    next(err);
  }
});

// ─── Master-secret transfers (device approval, spec §14) ─────────────────────
// SELF ONLY: the recipient user is always the caller, so there is no
// recipientUserId in the payload and no cross-user form of this route at all.
// A dedicated mailbox rather than the key-share one — those rows are
// conversation/session scoped and their eviction policy is sender-scoped.

interface RawTransfer {
  recipientDeviceId?: unknown;
  body?: unknown;
}

function validateTransfer(raw: RawTransfer, index: number): { recipientDeviceId: string; body: string } {
  const at = `transfers[${index}]`;
  if (!raw || typeof raw !== 'object') throw new BadRequestError(`${at}: invalid transfer`);
  const recipientDeviceId = validateDeviceId(raw.recipientDeviceId, `${at}.recipientDeviceId`);
  if (typeof raw.body !== 'string' || raw.body.length > E2E_LIMITS.KEYSHARE_BODY_MAX) {
    throw new BadRequestError(`${at}: transfer body too large`);
  }
  // Opaque pairwise-Olm ciphertext: never sanitized, only structurally checked.
  const envelope = parseE2EEnvelope(raw.body);
  if (!envelope || envelope.e !== E2E_ENGINE_OLM1) {
    throw new BadRequestError(`${at}: invalid body envelope`);
  }
  return { recipientDeviceId, body: raw.body };
}

e2eRouter.post('/master-transfers', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { deviceId, transfers } = req.body ?? {};
    const senderDeviceId = validateDeviceId(deviceId);

    if (!Array.isArray(transfers) || transfers.length === 0 || transfers.length > E2E_LIMITS.MASTER_TRANSFER_BATCH_MAX) {
      throw new BadRequestError(`transfers must contain 1–${E2E_LIMITS.MASTER_TRANSFER_BATCH_MAX} entries`);
    }
    const valid = (transfers as RawTransfer[]).map(validateTransfer);

    // Attribution must be truthful: the sending device has to be one of ours.
    const senderDevice = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId, deviceId: senderDeviceId } },
      select: { id: true },
    });
    if (!senderDevice) throw new ForbiddenError('Unknown sender device');

    const targets = new Map<string, number>();
    for (const t of valid) {
      if (t.recipientDeviceId === senderDeviceId) {
        throw new BadRequestError('Cannot transfer the master secret to the sending device');
      }
      targets.set(t.recipientDeviceId, (targets.get(t.recipientDeviceId) ?? 0) + 1);
    }

    const evicted = await prisma.$transaction(async (tx) => {
      // Recipient devices must exist AND belong to the caller — this is the
      // only ownership boundary the mailbox has, so it runs inside the
      // transaction (a device revoked concurrently leaves no orphan rows).
      const known = await tx.e2EDevice.findMany({
        where: { userId, deviceId: { in: [...targets.keys()] } },
        select: { deviceId: true },
      });
      const knownSet = new Set(known.map((d) => d.deviceId));
      for (const recipientDeviceId of targets.keys()) {
        if (!knownSet.has(recipientDeviceId)) throw new BadRequestError('Unknown recipient device');
      }

      let evictedCount = 0;
      for (const [recipientDeviceId, incoming] of targets) {
        const scope = { userId, recipientDeviceId };
        const existing = await tx.e2EMasterTransfer.count({ where: scope });
        const overflow = existing + incoming - E2E_LIMITS.MASTER_TRANSFER_STORE_CAP;
        if (overflow > 0) {
          const stale = await tx.e2EMasterTransfer.findMany({
            where: scope,
            select: { id: true },
            orderBy: { createdAt: 'asc' },
            take: overflow,
          });
          if (stale.length > 0) {
            await tx.e2EMasterTransfer.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
            evictedCount += stale.length;
          }
        }
      }

      await tx.e2EMasterTransfer.createMany({
        data: valid.map((t) => ({
          userId,
          recipientDeviceId: t.recipientDeviceId,
          senderDeviceId,
          body: t.body,
        })),
      });
      return evictedCount;
    });

    res.status(201).json({ success: true, data: { stored: valid.length, evicted } });
  } catch (err) {
    next(err);
  }
});

e2eRouter.get('/master-transfers', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const deviceId = validateDeviceId(req.query.deviceId);

    // A device inbox may only be drained by the account that owns the device.
    const device = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
      select: { id: true },
    });
    if (!device) throw new ForbiddenError('Unknown device');

    // Read without deleting; the client acks what it actually used (spec
    // §14.6). Deleting here would make the read itself the point of no return:
    // the approving device publishes the cross-signature straight after
    // queueing, so a claimant that reads the row and then fails — rate limit,
    // dropped connection, a key it cannot yet check — would be permanently
    // cross-signed, permanently keyless, and no longer offered for approval.
    // Rows are capped per recipient device and swept, so unacked ones are
    // bounded.
    const rows = await prisma.e2EMasterTransfer.findMany({
      where: { userId, recipientDeviceId: deviceId },
      select: { id: true, senderDeviceId: true, body: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: E2E_LIMITS.MASTER_TRANSFER_STORE_CAP,
    });

    res.json({
      success: true,
      data: {
        transfers: rows.map((r) => ({
          id: r.id,
          senderDeviceId: r.senderDeviceId,
          body: r.body,
          createdAt: r.createdAt.toISOString(),
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Drop transfers this device has finished with — imported, or rejected as
 * unusable. Scoped to the caller's own account and its own device, so it can
 * only ever delete rows addressed to itself.
 */
e2eRouter.post('/master-transfers/ack', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { deviceId: rawDeviceId, ids } = (req.body ?? {}) as { deviceId?: unknown; ids?: unknown };
    const deviceId = validateDeviceId(rawDeviceId);

    if (!Array.isArray(ids) || ids.length === 0 || ids.length > E2E_LIMITS.MASTER_TRANSFER_STORE_CAP) {
      throw new BadRequestError('ids must be a non-empty array within the transfer cap');
    }
    if (!ids.every((id) => typeof id === 'string' && ROW_ID_RE.test(id))) {
      throw new BadRequestError('Invalid transfer id');
    }

    const device = await prisma.e2EDevice.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
      select: { id: true },
    });
    if (!device) throw new ForbiddenError('Unknown device');

    const { count } = await prisma.e2EMasterTransfer.deleteMany({
      where: { id: { in: ids as string[] }, userId, recipientDeviceId: deviceId },
    });

    res.json({ success: true, data: { cleared: count } });
  } catch (err) {
    next(err);
  }
});

// ─── Encrypted key backup (spec §15) ─────────────────────────────────────────
// SELF ONLY, and opaque end to end: `blob` is a ciphertext sealed client-side
// under a 32-byte recovery key that never reaches us. It exists so an account
// that loses every device can restore its cross-signing master secret instead
// of minting a new identity (which would reset trust for every peer).
//
// This is NOT key escrow. There is no passphrase, no hint, no reset flow and no
// server-side recovery: without the recovery key the row is noise, to us and to
// anyone who takes the database. Nothing here may ever grow a code path that
// makes the blob more usable to the server than the raw bytes.
//
// Deliberately NOT wired into the device lifecycle. Revoking a device — even
// the last one — must leave the backup untouched: "all devices are gone" is
// precisely the case it was written for.

/**
 * The blob is checked for size and nothing else: it is ciphertext, so it is
 * never sanitized (sanitizing would corrupt it) and never parsed. The cap is
 * the only thing standing between one row per account and a free text store.
 */
function validateBackupBlob(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BadRequestError('blob is required');
  }
  if (value.length > E2E_LIMITS.KEY_BACKUP_MAX) {
    throw new BadRequestError(`blob must be at most ${E2E_LIMITS.KEY_BACKUP_MAX} characters`);
  }
  return value;
}

e2eRouter.put('/backup', rateLimitE2EApprove, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const blob = validateBackupBlob((req.body ?? {}).blob);
    const proof = await readKeyChangeProof(req, res);
    if (proof === null) return;

    // Replacing is the expected case, not a conflict: minting a new recovery
    // key invalidates the old blob, and there is exactly one backup per
    // account. A 409 here would leave a client holding a fresh recovery key it
    // could not store. But replacing the blob ends the recovery key that opened
    // it, so a blob other than the stored one needs proof (the section above),
    // decided under the caller's account row on the row this write overwrites;
    // the first blob, and the stored one again, need none.
    const saved = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
      await lockOwnAccountRow(tx, userId);
      const stored = await tx.e2EKeyBackup.findUnique({ where: { userId }, select: { blob: true } });
      if (stored && stored.blob !== blob) await requireKeyChangeProof(tx, req, proof);
      return tx.e2EKeyBackup.upsert({
        where: { userId },
        create: { userId, blob },
        update: { blob },
        select: { createdAt: true, updatedAt: true },
      });
    }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The key backup write for ${userId}`);

    res.json({
      success: true,
      data: { createdAt: saved.createdAt.toISOString(), updatedAt: saved.updatedAt.toISOString() },
    });
  } catch (err) {
    notePasswordRefusal(res, err);
    next(err);
  }
});

e2eRouter.get('/backup', rateLimitE2EStatus, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;

    const row = await prisma.e2EKeyBackup.findUnique({
      where: { userId },
      select: { blob: true, createdAt: true, updatedAt: true },
    });

    // "No backup" is a state, not an error. A restoring client reads this to
    // choose between asking for a recovery key and starting a fresh identity —
    // and a 404 is indistinguishable from a routing or deploy failure, which
    // would push it into resetting account trust for the wrong reason.
    res.json({
      success: true,
      data: {
        exists: row !== null,
        blob: row?.blob ?? null,
        createdAt: row?.createdAt.toISOString() ?? null,
        updatedAt: row?.updatedAt.toISOString() ?? null,
      },
    });
  } catch (err) {
    next(err);
  }
});

e2eRouter.delete('/backup', rateLimitE2EApprove, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const proof = await readKeyChangeProof(req, res);
    if (proof === null) return;

    // A stored blob is deleted only with proof (the section above), decided
    // under the caller's account row. With none stored nothing is deleted and
    // none is needed: `deleted: false`, as before. deleteMany, not delete: a
    // row gone meanwhile is `deleted: false`, never a P2025, and the userId
    // comes from the session so the clause can only reach the caller's row.
    const deleted = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
      await lockOwnAccountRow(tx, userId);
      const stored = await tx.e2EKeyBackup.findUnique({ where: { userId }, select: { id: true } });
      if (!stored) return false;
      await requireKeyChangeProof(tx, req, proof);
      const { count } = await tx.e2EKeyBackup.deleteMany({ where: { userId } });
      return count > 0;
    }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The key backup delete for ${userId}`);

    res.json({ success: true, data: { deleted } });
  } catch (err) {
    notePasswordRefusal(res, err);
    next(err);
  }
});

// ─── Message-key backup (docs/e2e-always-on-plan.md §4.4) ──────────────────────────────────────────
// SELF ONLY, and opaque end to end. Each device seals every INBOUND Megolm
// session key under an account-level message-backup key — which travels with
// the master secret in the approval payload and is sealed into the §15 backup
// blob, so there is no second secret for the user to keep — and uploads it
// here. A device that joins the account later downloads these and can read
// history it was never sent, which is what makes always-on encryption
// survivable: under it there is no plaintext fallback for a new device.
//
// The server's view is one row per session: a userId it already authenticated,
// a conversationId it already knows the owner is in, a session id that is
// already on every message envelope, and ciphertext. It learns nothing it did
// not already have, and `blob` is sealed with AAD binding conversationId ||
// sessionId, so it cannot even move a row between conversations undetected.
//
// Like §15's backup, these rows are MEANT to outlive every device, so no age
// sweep can reclaim them — hence the FK cascade to User in the schema, which is
// also why purgeE2EMaterial() does not (and must not need to) mention them.

interface RawMessageKey {
  conversationId?: unknown;
  sessionId?: unknown;
  blob?: unknown;
  firstKnownIndex?: unknown;
}

interface ValidMessageKey {
  conversationId: string;
  sessionId: string;
  blob: string;
  firstKnownIndex: number;
}

function validateMessageKey(raw: RawMessageKey, index: number): ValidMessageKey {
  const at = `keys[${index}]`;
  if (!raw || typeof raw !== 'object') throw new BadRequestError(`${at}: invalid key`);
  if (typeof raw.conversationId !== 'string' || raw.conversationId.length === 0 || raw.conversationId.length > ID_MAX) {
    throw new BadRequestError(`${at}: invalid conversationId`);
  }
  if (typeof raw.sessionId !== 'string' || !E2E_SESSION_ID_B64_RE.test(raw.sessionId)) {
    throw new BadRequestError(`${at}: invalid sessionId`);
  }
  // Ciphertext: size-checked and nothing else — never sanitized (that would
  // corrupt it) and never parsed. A sealed session key is the same order of
  // size as a pairwise key share, so it reuses that cap rather than inventing
  // a second number for the same shape of payload.
  if (typeof raw.blob !== 'string' || raw.blob.length === 0) {
    throw new BadRequestError(`${at}: blob is required`);
  }
  if (raw.blob.length > E2E_LIMITS.KEYSHARE_BODY_MAX) {
    throw new BadRequestError(`${at}: blob must be at most ${E2E_LIMITS.KEYSHARE_BODY_MAX} characters`);
  }
  // Which ratchet index the stored key starts at. Plain metadata rather than
  // part of the ciphertext, because the SERVER is what has to compare it to
  // refuse a key that would move a session forwards and lose the messages in
  // between. It reveals only how far into a session a key begins.
  if (
    typeof raw.firstKnownIndex !== 'number' ||
    !Number.isInteger(raw.firstKnownIndex) ||
    raw.firstKnownIndex < 0
  ) {
    throw new BadRequestError(`${at}: firstKnownIndex must be a non-negative integer`);
  }
  return {
    conversationId: raw.conversationId,
    sessionId: raw.sessionId,
    blob: raw.blob,
    firstKnownIndex: raw.firstKnownIndex,
  };
}

e2eRouter.post('/message-keys', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { keys } = req.body ?? {};

    if (!Array.isArray(keys) || keys.length === 0 || keys.length > E2E_LIMITS.MESSAGE_KEY_BATCH_MAX) {
      throw new BadRequestError(`keys must contain 1–${E2E_LIMITS.MESSAGE_KEY_BATCH_MAX} entries`);
    }
    const valid = (keys as RawMessageKey[]).map(validateMessageKey);

    // Two entries for the same session in one batch would carry two different
    // ciphertexts for the same row and the server would silently pick one.
    // That is a client bug worth surfacing, and rejecting keeps `stored`
    // truthful (same reasoning as duplicate oneTimeKey keyIds on /devices).
    const sessionIds = new Set(valid.map((k) => k.sessionId));
    if (sessionIds.size !== valid.length) throw new BadRequestError('Duplicate sessionIds in batch');

    // Idempotent by construction: a device re-uploading a session it already
    // backed up must be a no-op, not a 409 and not a duplicate row. Uploads are
    // retried on every catch-up pass, so anything else would make the normal
    // case an error. One transaction so a partial batch cannot report `stored`
    // for rows that were rolled back.
    //
    // The unique key is [userId, sessionId] and the userId comes from the
    // session, so no `where` here can reach another account's row.
    await prisma.$transaction(async (tx) => {
      const held = await tx.e2EMessageKeyBackup.count({ where: { userId } });
      const incoming = new Set(valid.map((k) => k.sessionId));
      const known = await tx.e2EMessageKeyBackup.findMany({
        where: { userId, sessionId: { in: [...incoming] } },
        select: { sessionId: true },
      });
      if (held - known.length + incoming.size > E2E_LIMITS.MESSAGE_KEY_STORE_CAP) {
        // Refuse rather than evict: dropping the oldest rows would silently
        // destroy the oldest history, which is the loss this feature exists to
        // prevent. The client still holds these keys locally.
        throw new ConflictError('Key backup is full');
      }

      for (const k of valid) {
        // Only ever move the stored key EARLIER in the ratchet. A device that
        // joined the session late must not overwrite one that has more of it.
        await tx.e2EMessageKeyBackup.updateMany({
          where: { userId, sessionId: k.sessionId, firstKnownIndex: { gt: k.firstKnownIndex } },
          data: { conversationId: k.conversationId, blob: k.blob, firstKnownIndex: k.firstKnownIndex },
        });
      }
      await tx.e2EMessageKeyBackup.createMany({
        data: valid.map((k) => ({
          userId,
          conversationId: k.conversationId,
          sessionId: k.sessionId,
          blob: k.blob,
          firstKnownIndex: k.firstKnownIndex,
        })),
        skipDuplicates: true,
      });
    });

    res.status(201).json({ success: true, data: { stored: valid.length } });
  } catch (err) {
    next(err);
  }
});

e2eRouter.get('/message-keys', rateLimitE2EStatus, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const rawCursor = req.query.cursor;

    let cursor: string | undefined;
    if (rawCursor !== undefined) {
      if (typeof rawCursor !== 'string' || !ROW_ID_RE.test(rawCursor)) {
        throw new BadRequestError('Invalid cursor');
      }
      cursor = rawCursor;
    }

    // An account accumulates a row per conversation per session rotation, so
    // "return everything" is not an option — a restoring device would ask for
    // thousands of rows in one statement. Page on the row id: it is a total
    // order, it is stable under concurrent inserts (new sessions sort after the
    // page a client already has), and it is opaque to the caller.
    //
    // The cursor is a POSITION: the page holds the caller's rows whose id is
    // greater than it, in id order, whether or not the row it names still
    // exists. A row can go between two pages (the nightly pass of
    // utils/unreachableRows.ts deletes the backups of a scope that no longer
    // exists), and Prisma's `cursor` answers NO row at all when its row is
    // gone: a device paging its history would read that empty page as the end
    // and stop importing. `id > cursor` and `ORDER BY id` compare under the
    // same collation (the column's), so the page starts right after the
    // cursor's place in the order. The cursor positions the page; it never
    // scopes it. `userId` does that, so a cursor naming another account's row,
    // or no row at all, still returns only our own rows after that position.
    const take = E2E_LIMITS.MESSAGE_KEY_PAGE_MAX;
    const rows = await prisma.e2EMessageKeyBackup.findMany({
      where: cursor ? { userId, id: { gt: cursor } } : { userId },
      select: { id: true, conversationId: true, sessionId: true, blob: true, createdAt: true },
      orderBy: { id: 'asc' },
      // One extra row is the cheapest way to know whether another page exists.
      // Without it a full last page is indistinguishable from a full middle
      // one, and the client has to spend a request discovering it is done.
      take: take + 1,
    });

    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;

    res.json({
      success: true,
      data: {
        keys: page.map((r) => ({
          id: r.id,
          conversationId: r.conversationId,
          sessionId: r.sessionId,
          blob: r.blob,
          createdAt: r.createdAt.toISOString(),
        })),
        nextCursor: hasMore ? page[page.length - 1].id : null,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Drop every backed-up message key for the caller's account.
 *
 * Clients sent it after an identity reset (§14.4): the message-backup key is
 * derived from the account master secret, so a new identity leaves every
 * stored row permanently unreadable. The replacement of the key (PUT
 * /master-key) now deletes them in its own transaction, so a client of this
 * version no longer sends it; a 2.1.x client still does, after a reset, and
 * finds nothing left to delete. Stored rows are the account's history for
 * every device that joins later, so deleting them needs proof (the section
 * above), decided under the caller's account row; with none stored nothing is
 * deleted and none is needed (`deleted: 0`, as before). Its own limiter, as
 * before (e2eShares, a per-minute bucket); a refusal costs one point of it.
 */
e2eRouter.delete('/message-keys', rateLimitE2EShares, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const proof = await readKeyChangeProof(req, res);
    if (proof === null) return;

    // deleteMany with the session's userId: the clause can only ever reach
    // the caller's own rows. A row stored after the check below is deleted
    // only by a request that holds the proof; one without deletes nothing.
    const deleted = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
      await lockOwnAccountRow(tx, userId);
      const stored = await tx.e2EMessageKeyBackup.findFirst({ where: { userId }, select: { id: true } });
      if (!stored) return 0;
      await requireKeyChangeProof(tx, req, proof);
      const { count } = await tx.e2EMessageKeyBackup.deleteMany({ where: { userId } });
      return count;
    }, LOCK_WAIT_TRANSACTION_OPTIONS), `[E2E] The message-key backup delete for ${userId}`);

    res.json({ success: true, data: { deleted } });
  } catch (err) {
    next(err);
  }
});

// ─── Which cached scopes still exist for the caller (spec §9.1) ──────────────
// A device names the scopes its plaintext cache holds (direct conversations,
// and secure channels as `ch:{channelId}`) and learns, per scope, what this
// account can still reach of it, so that it stops keeping the text of what it
// cannot (docs/e2e-dm-spec.md §9.1, "What a device asks about its cache").
//
// Opaque: a scope that is not the caller's answers exactly like one that never
// existed (`gone`), and costs exactly the same statements, since the caller's
// own rows are the filter of each statement, never a second look-up:
//  - the conversations among those asked of which the caller is a side, with
//    the caller's own read row (one statement: the relation load is a join);
//  - the secure channels among those asked of which the caller is a member,
//    in a space the caller is a member of (the readers' rule: a ChannelMember
//    row counts only with the space membership behind it).
// One statement per KIND of scope asked, whatever the number of scopes; a
// request naming no channel runs no channel statement. It writes nothing and
// locks nothing: the answer is the state at the time of the read.

type Unchecked<T> = { [K in keyof T]?: unknown };

/** The scopes asked, checked before any query: 1 to E2E_SCOPE_STATES_MAX, each a scope the route takes, each once. */
function readScopeStatesRequest(body: unknown): string[] {
  const scopes = (body as Unchecked<E2EScopeStatesRequest> | undefined)?.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > E2E_SCOPE_STATES_MAX) {
    throw new BadRequestError(`scopes must contain 1–${E2E_SCOPE_STATES_MAX} entries`);
  }
  scopes.forEach((scope: unknown, index) => {
    if (!isE2EScopeStatesScope(scope)) {
      throw new BadRequestError(`scopes[${index}]: a scope is a conversation id, or ch: followed by a channel id`);
    }
  });
  if (new Set(scopes).size !== scopes.length) throw new BadRequestError('Duplicate scopes in batch');
  return scopes as string[];
}

e2eRouter.post('/scopes/states', rateLimitE2EScopeStates, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const scopes = readScopeStatesRequest(req.body);

    const conversationIds = scopes.filter((scope) => !scope.startsWith(E2E_CHANNEL_SCOPE_PREFIX));
    const channelIds = scopes
      .filter((scope) => scope.startsWith(E2E_CHANNEL_SCOPE_PREFIX))
      .map((scope) => scope.slice(E2E_CHANNEL_SCOPE_PREFIX.length));

    const [conversations, channels] = await Promise.all([
      conversationIds.length === 0
        ? Promise.resolve([] as Array<{ id: string; reads: Array<{ hiddenAt: Date | null; clearedAt: Date | null }> }>)
        : prisma.conversation.findMany({
            // a side is the caller: a conversation of two other people, like
            // one that does not exist (deleted included), is simply not read
            where: { id: { in: conversationIds }, OR: [{ user1Id: userId }, { user2Id: userId }] },
            select: { id: true, reads: { where: { userId }, select: { hiddenAt: true, clearedAt: true } } },
          }),
      channelIds.length === 0
        ? Promise.resolve([] as Array<{ id: string }>)
        : prisma.channel.findMany({
            where: {
              id: { in: channelIds },
              secure: true,
              members: { some: { userId } },
              server: { members: { some: { userId } } },
            },
            select: { id: true },
          }),
    ]);

    const readOf = new Map(conversations.map((c) => [c.id, c.reads[0] ?? null]));
    const memberOf = new Set(channels.map((c) => c.id));
    const data: E2EScopeStateEntry[] = scopes.map((scope): E2EScopeStateEntry => {
      if (scope.startsWith(E2E_CHANNEL_SCOPE_PREFIX)) {
        return { scope, state: memberOf.has(scope.slice(E2E_CHANNEL_SCOPE_PREFIX.length)) ? 'open' : 'gone' };
      }
      if (!readOf.has(scope)) return { scope, state: 'gone' };
      // no read row yet: on the caller's list, nothing cleared
      const read = readOf.get(scope) ?? null;
      return {
        scope,
        state: read?.hiddenAt ? 'hidden' : 'open',
        // the floor, hidden or not, in the form GET /dm serves it
        ...(read?.clearedAt ? { clearedUntil: read.clearedAt.toISOString() } : {}),
      };
    });

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});
