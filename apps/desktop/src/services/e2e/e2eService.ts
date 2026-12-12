// E2E DM service (docs/e2e-dm-spec.md, multi-device in §12). Orchestrates the
// WASM engine, the local vault, and the server's key-distribution API.
//
// Message crypto is Megolm ("megolm1"): one outbound group session per
// conversation, whose session key is fanned out to EVERY device of both
// participants over pairwise Olm ("olm1") key shares. Olm therefore survives
// only as (a) the key-share transport and (b) the decoder for pre-multi-device
// history. A sender imports its own session key as an inbound session, so its
// own messages stay readable without a self-share (D7).
//
// All engine-state mutations run through a serial queue: account / session /
// group-session pickles must be persisted in the same order the ratchets
// advance, or a crash could roll state back.
import {
  E2E_LIMITS,
  E2E_ENGINE_OLM1,
  E2E_ENGINE_MEGOLM1,
  E2E_DEVICE_ID_RE,
  E2E_KEY_B64_RE,
  E2E_ROW_ID_RE,
  E2E_SIGNATURE_B64_RE,
  e2eDeviceCanonical,
  e2eDeviceCrossCanonical,
  e2eKeyCanonical,
  e2eMasterCanonical,
  parseE2EEnvelope,
  buildE2EEnvelope,
  buildMegolmEnvelope,
  parseE2EPlaintext,
  e2eChannelScope,
  parseE2EScope,
  isDeletedParticipantId,
  KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE,
} from '@voxium/shared';
import type {
  E2EDeviceEntry,
  E2EDeviceRegistration,
  E2EDeviceRevokeRequest,
  E2EKeyBackupWrite,
  E2EKeyBundle,
  E2EKeyChangeProof,
  E2EKeySharePayload,
  E2EMasterKeyPublication,
  E2EOlmEnvelope,
  E2EPreKey,
  E2EScopeStatesRequest,
} from '@voxium/shared';
import { api as defaultApi } from '../api';
import {
  generateRecoveryKey,
  linkingCode,
  isRecoveryKeyWellFormed,
  openMasterKeyBackup,
  initEngine,
  EngineAccount,
  EngineMasterKey,
  EngineSession,
  EngineGroupSession,
  EngineInboundGroupSession,
  verify_ed25519,
  prekey_message_session_id,
  safety_number,
  master_safety_number,
} from './engine';
import {
  E2EVault,
  E2EVaultClosedError,
  isVaultNewerThanBuild,
  type CacheSweepRecord,
  type DeviceListState,
  type HistoryPullMarker,
  type InboundGroupSessionRecord,
  type KeyBackupWrites,
  type MessagePosition,
  type OutboundGroupSessionRecord,
  type PendingKeyShare,
  type PickleKeyProvider,
  type PinnedIdentity,
  type PlaintextPurgeEntry,
  type PlaintextScopeEntry,
  vaultDbName,
} from './vault';
import { defaultPickleKeyProvider } from './pickleKeyProvider';
import {
  noteVaultTeardown,
  releaseVaultOwnershipNotInUse,
  vaultOwnershipFor,
  type VaultOwnershipHandle,
} from './vaultOwnership';
import { pinSecure, securePinGeneration } from '../../utils/securePins';
import { currentE2ESessionUser, isE2ESessionEnded } from './session';
import { isAtOrBelowClearedFloor } from './clearedFloors';
import { sha256Hex } from '../../utils/sha256';
import { isYoungerThan } from '../../utils/age';

interface OneTimeKeyPair {
  keyId: string;
  key: string;
}

export interface DecryptResult {
  text: string;
  failed?: boolean;
}

/** Where a message sits in its group session's ratchet. */
export type E2EMessagePosition = MessagePosition;

/**
 * Inbound group sessions this device stored for one scope (a DM conversation
 * id, or `ch:{channelId}`) in one task of the serial queue (onSessionsAvailable).
 */
export interface E2ESessionsAvailable {
  scope: string;
  sessionIds: string[];
}

/** One published device of a user, after signature verification + TOFU pinning. */
export interface E2EDeviceIdentity {
  deviceId: string;
  curve25519Key: string;
  ed25519Key: string;
  /**
   * Out-of-band verified. Cross-signed devices INHERIT the account-level
   * verification of the master key that signed them (spec §14, D9).
   */
  verified: boolean;
  /** Carries a valid signature from the account master key (§14, D2/D7). */
  crossSigned: boolean;
}

export interface E2EPinnedDeviceList {
  devices: E2EDeviceIdentity[];
  listVersion: number;
  /** The account master key this list was verified against (§14), if any. */
  masterKey: string | null;
  /**
   * How many device entries the server returned BEFORE signature verification.
   * The difference between this and `devices.length` is the difference between
   * "this person has never opened the app" and "every device they publish
   * failed verification" — the first is routine, the second means the
   * directory is serving something wrong and must not be described as the
   * person simply not being set up yet.
   */
  servedDeviceCount: number;
}

/** Wire shape of one user's device-list payload (per-user GET and channel batch). */
interface E2EDeviceListPayload {
  devices?: E2EDeviceEntry[];
  listVersion?: number;
  masterKey?: string | null;
  masterSignature?: string | null;
  crossSigning?: boolean;
}

/**
 * A secure channel's member set with every member's VERIFIED device list —
 * the authoritative input for channel-session rotation decisions.
 */
export interface E2EChannelDeviceLists {
  members: Array<{ userId: string; isCreator: boolean }>;
  lists: Map<string, E2EPinnedDeviceList>;
  /** Members whose published devices all failed verification (not "no devices"). */
  unverifiableUserIds: string[];
  /**
   * Members whose identity changed since it was accepted; they have no entry
   * in `lists`. Present only when the fetch was asked to collect them
   * (`collectIdentityChanges`): by default such a member fails the whole call.
   */
  identityChangedUserIds?: string[];
}

/** UI signal: this peer's device list changed since the user acknowledged it. */
export interface E2EDeviceListStatus {
  version: number;
  deviceIds: string[];
  /** devices present now that were not there at the last acknowledgement */
  newDeviceIds: string[];
  /**
   * Devices of an account that HAS a master key but which that key does not
   * vouch for (spec §14, D8). Rendered as "not signed by <name>'s account key";
   * acknowledgement cannot clear them — only cross-signing or revocation can.
   */
  unsignedDeviceIds: string[];
  changed: boolean;
}

export interface E2EDeviceSafetyNumber {
  deviceId: string;
  digits: string;
  verified: boolean;
  /** signed by the account master key (§14) — false when unknown offline */
  crossSigned: boolean;
}

/** One of our devices as the server knows it, plus its cross-signing state. */
export interface E2EOwnDeviceEntry extends E2EDeviceEntry {
  crossSigned: boolean;
}

/** A device of ours as the server knows it (device management UI). */
export interface E2EOwnDevices {
  currentDeviceId: string;
  devices: E2EOwnDeviceEntry[];
  listVersion: number;
  /** This account's published master key, or null before bootstrap (§14). */
  masterKey: string | null;
  /** True when THIS device holds the master secret and can approve others. */
  canApprove: boolean;
  /**
   * Did the node that answered actually understand cross-signing? A response
   * that did not cannot report signatures, so "every device is unsigned" is
   * absence of evidence — never grounds for a destructive recovery.
   */
  capabilityServed: boolean;
}

/** The account-level safety number of a peer (spec §14, D3). */
export interface E2EAccountSafetyNumber {
  digits: string;
  /** the master key was compared out of band (D9) */
  verified: boolean;
}

/** The peer registered a new identity for a known device — trust must be re-confirmed. */
export class E2EIdentityChangedError extends Error {
  constructor(public readonly peerUserId: string) {
    super('Peer identity key changed');
    this.name = 'E2EIdentityChangedError';
  }
}

/**
 * A master-secret transfer that can never succeed, however often it is retried
 * — malformed, or already spent on a ratchet that has moved on. Only these may
 * be dropped from the mailbox: anything else (a device we cannot look up yet, a
 * failed request) has to survive, because the device it was meant for is
 * already cross-signed and has no other way to ever receive the key (§14.4).
 */
class E2EUnusableTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'E2EUnusableTransferError';
  }
}

/**
 * A key share that cannot be imported NOW: its sender's device is not pinned
 * and their list cannot be read (signed out, offline, refused). The share is
 * kept in the vault and retried, never discarded and never acknowledged —
 * nothing about the share itself is wrong, and the server may already have
 * deleted it (a server from before leases) or will hand it out again.
 */
class E2EShareDeferredError extends Error {
  constructor(
    message: string,
    /**
     * The server refused the look-up outright (403/404): the only answer that
     * counts toward MAX_PENDING_SHARE_ATTEMPTS. Signed out, rate limited,
     * offline or disposed say nothing about the sender and are never counted.
     */
    readonly definitive = false
  ) {
    super(message);
    this.name = 'E2EShareDeferredError';
  }
}

/**
 * The browser's storage failed a write (a full disk, a storage error): says
 * nothing about the data being written. Not E2EVaultClosedError, which a
 * dispose causes and callers check for first.
 */
function isStorageFailure(err: unknown): boolean {
  return typeof DOMException !== 'undefined' && err instanceof DOMException;
}

/**
 * A request that failed with no answer from the server (a network error, its
 * deadline): the server may have acted on it all the same. A refusal is an
 * answer, and a dispose is not a failure of the request.
 */
function answerLost(err: unknown): boolean {
  return !isE2ESessionEnded(err) && (err as { response?: unknown } | null)?.response === undefined;
}

/** A 403 or 404 from the server: an answer about the request, not about the connection. */
function isDefinitiveRefusal(err: unknown): boolean {
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 403 || status === 404;
}

/**
 * The server's refusal of a key other than the one the account publishes, for
 * want of proof (spec §14.6): exactly the 403 with that sentence, nothing
 * written. Any other answer is not this one.
 */
function isKeyChangeRefusal(err: unknown): boolean {
  const response = (err as { response?: { status?: unknown; data?: { error?: unknown } } } | null)?.response;
  return response?.status === 403 && response.data?.error === KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE;
}

/**
 * The recipient has no device that can receive encrypted messages yet.
 *
 * Not an error in the usual sense — it is a normal state for an account that
 * exists but has never opened the app on a device. Under always-on encryption
 * (docs/e2e-always-on-plan.md) it is also the ONLY reason a DM cannot be sent,
 * so it has to reach the UI as something a person can act on rather than as a
 * failure they will read as the app being broken. Registering keys needs a
 * verified email, so this window cannot be closed from the sender's side.
 */
export class E2EPeerNotReadyError extends Error {
  constructor(public readonly peerUserId: string) {
    super('Recipient has no device set up for encrypted messages');
    this.name = 'E2EPeerNotReadyError';
  }
}

/**
 * The service was disposed (logout, account switch, account deletion) while
 * this work was waiting. Its engine handles are freed and its vault is closed,
 * so the work stops here rather than touching either.
 */
export class E2EServiceDisposedError extends Error {
  constructor() {
    super('E2E service disposed');
    this.name = 'E2EServiceDisposedError';
  }
}

/**
 * A peer named by the server's deleted-account placeholder
 * (`deleted:{conversationId}`, DELETED_PARTICIPANT_ID_PREFIX): a conversation
 * that outlived the other side's account. There is nobody behind that id: no
 * device list to fetch, no identity to pin or verify, nothing to encrypt to,
 * no session to set up, so the service refuses it at its boundary
 * (refuseDeletedParticipant) and asks the server nothing about it. Not a
 * session ending (isE2ESessionEnded does not match it) and not a peer that has
 * no device yet (E2EPeerNotReadyError): the conversation is read-only.
 */
export class E2EDeletedParticipantError extends Error {
  constructor() {
    super('The other side of this conversation is a deleted account');
    this.name = 'E2EDeletedParticipantError';
  }
}

/** Whether a peer id the service was handed is the deleted-account placeholder. */
function namesDeletedParticipant(userId: unknown): boolean {
  return isDeletedParticipantId(userId);
}

/** The boundary check of every public method that asks or tells the server about a peer: throws for the placeholder. */
function refuseDeletedParticipant(userId: unknown): void {
  if (namesDeletedParticipant(userId)) throw new E2EDeletedParticipantError();
}

/** Up to this many `pt:` entries are walked per queue task of a cache purge (purgeCachedPlaintexts). */
export const PLAINTEXT_PURGE_BATCH = 500;

/**
 * The purge mark of a conversation whose other side's account was deleted
 * (`ptpurge:read-only:{conversationId}`): written once a conversation list
 * confirmed the deletion and the walk ended. A marked scope is read-only from
 * the start of every later session (scopeMarkedPurged) until a list of that
 * session names the conversation; one serving it live clears the mark
 * (clearPurgeMarks), so that the next session starts right.
 */
export const READ_ONLY_PURGE_MARK = 'read-only';

/**
 * The purge mark of a conversation whose history this account cleared (it
 * removed the conversation after the confirmation, #47):
 * `ptpurge:cleared:{conversationId}` holds the FLOOR the walk that ended
 * purged up to (services/dmClearedHistory.ts). A later session walks nothing
 * for a floor at or below it, and walks again for a higher one. A levelled
 * mark (purgeCachedPlaintexts' `levels`), never read as a set like the
 * read-only one.
 */
export const CLEARED_HISTORY_PURGE_MARK = 'cleared';

/**
 * The purge mark of a scope the server answered `gone` to this device's
 * sweep of its cache (`ptpurge:gone:{scope}`, services/cacheSweep.ts): when
 * the purge of every `pt:` entry of that scope ended. A record only: the
 * sweep clears it before each purge, since it asks only about a scope its
 * cache holds entries of, and such a scope must be walked again (a secure
 * channel rejoined under the same id caches text again).
 */
export const GONE_SCOPE_PURGE_MARK = 'gone';

/** How long a request of the cache sweep (`POST /e2e/scopes/states`) waits for its answer. */
export const SCOPE_STATES_REQUEST_TIMEOUT_MS = 15_000;

/** After a read of the purge marks failed, questions answer "not marked" for this long before the marks are read again. */
export const PURGE_MARK_RETRY_MS = 30_000;

export interface E2EServiceOptions {
  api?: typeof defaultApi;
  keyProvider?: PickleKeyProvider;
  /** Test hook: raw wasm bytes for node environments. */
  wasmInput?: BufferSource;
  /** Test hook / multi-instance isolation: suffix for the IndexedDB name. */
  vaultNamespace?: string;
  /** How long a fetched device list may be reused before re-checking (ms). */
  deviceListCacheMs?: number;
  /** Test hook: how long dispose() waits for a key-share claim in flight (ms). */
  teardownDeadlineMs?: number;
  /** Test hook: the deadline of a key-backup read (ms; KEY_BACKUP_READ_TIMEOUT_MS by default). */
  keyBackupReadTimeoutMs?: number;
  /** Test hook: the page-level ownership of the vault; by default this page's (vaultOwnership.ts). */
  ownership?: VaultOwnershipHandle;
}

/** Re-poll the key-share inbox for a still-unknown session at most this often. */
const SHARE_CLAIM_RETRY_MS = 15_000;
/** Default freshness window for device lists (rotation-trigger input). */
const DEVICE_LIST_CACHE_MS = 10_000;
/** Undelivered key shares are retried on the SAME session at most this often. */
const SHARE_RETRY_BACKOFF_MS = 30_000;
/** Give up on a target after this many failed retry rounds (see spec §12.4). */
const MAX_SHARE_RETRIES = 10;
/**
 * Hard stop when draining the key-share inbox (guards a hostile server): the
 * pages one run reads that hold a share this device does not hold yet.
 */
const MAX_CLAIM_PAGES = 20;
/**
 * Hard stop on the claims of one run, whatever their pages hold. A page made
 * only of shares this device holds already (kept here until their sender can
 * be checked, or done with and their acknowledgement owed) does not count
 * toward MAX_CLAIM_PAGES: the server hands those out again, oldest first,
 * after each lease, and MAX_CLAIM_PAGES pages of them would keep a run from
 * ever reaching a share stored after them. Each claim leases its page, so the
 * next one gets the page after it. 25 of the 30 claims a minute the server
 * allows (e2eShares, which the claims share with the share uploads, the
 * master-secret transfers and the message-key backup writes), so a run leaves
 * those of that minute some room; more held shares than a run reaches wait
 * for a run within those leases (the next one starts past them) or for the
 * held ones to be settled.
 */
const MAX_CLAIM_REQUESTS = 25;
/**
 * Owed key-share acknowledgements (`pka:`) kept at most, the oldest dropped
 * beyond: the debts of two full claim runs (MAX_CLAIM_PAGES pages of
 * KEYSHARE_ACK_MAX), the run in progress and one before it whose
 * acknowledgements all failed. Dropping one costs a delivery, never a key:
 * its share, if the server still has it, is handed out again after its
 * lease, recognised by its session if it was imported (one discarded as
 * unusable has no session and is processed again), and acknowledged then.
 * The cap bounds the vault (an id and a time each) and what one pass of the
 * sender sends
 * (40 requests, inside the server's 60 a minute for acknowledgements).
 */
const MAX_OWED_SHARE_ACKS = 2 * MAX_CLAIM_PAGES * E2E_LIMITS.KEYSHARE_ACK_MAX;
/**
 * Hard stop for the message-key history pull (guards a hostile server's
 * endless cursor): as many pages as the server holds for one account, plus
 * two. The server checks its cap before it inserts, without a lock, so two
 * devices backing up at once can leave an account a little over it, and
 * those last rows would otherwise never be read.
 */
const MAX_RESTORE_PAGES = Math.ceil(E2E_LIMITS.MESSAGE_KEY_STORE_CAP / E2E_LIMITS.MESSAGE_KEY_PAGE_MAX) + 2;
/**
 * A kept key share whose sender's look-up the server has refused (403/404) in
 * this many starts is dropped: its sender rotates on a later send, and a share
 * that can never be checked must not be kept forever. A failure that says
 * nothing about the sender (signed out, rate limited, offline) is not counted,
 * and a start counts at most once however many claim runs it makes.
 */
const MAX_PENDING_SHARE_ATTEMPTS = 5;
/** How long a dispose waits for a key-share claim in flight before tearing down anyway. */
const TEARDOWN_DEADLINE_MS = 10_000;
/** The vault records it ran the one-time rotation of every outbound group session (rotateOutboundSessionsOnce). */
export const OUTBOUND_ROTATION_REPAIR = 'outbound-sessions-rotated';
/**
 * The vault records when this device last made a fallback key to be sent
 * (`repair:fallback-key-uploaded`, {at}): written BEFORE the request that may
 * send a new one (every registration, ensureRegistered, and the upload of a
 * rotated key, upkeepFallbackKey), so that a page closed after the server
 * took it still leaves the record, and written again once the server took it.
 */
export const FALLBACK_KEY_UPLOAD_RECORD = 'fallback-key-uploaded';
/** Why a rotation waits that is logged as a warning (once a start): a kept share can hold it back for several starts. */
const KEPT_SHARES_HOLD_ROTATION = 'key shares kept in the vault wait to be imported';
/**
 * A new fallback key at most this often per vault. The engine keeps the
 * private half of ONE key before the current one, so a share sealed to a key
 * two rotations old can no longer be opened (and is discarded as unusable).
 */
export const FALLBACK_ROTATION_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * Deadline of the key-share claim's GET and of the acknowledgement POST, the
 * one the session refresh has (REFRESH_TIMEOUT_MS): the api sets none, and a
 * request hung on a dead connection would hold the claim run, and the queue
 * behind it, or the acknowledgement sender, until the browser gave up. A
 * claim that times out is a claim whose answer was lost.
 */
const KEYSHARE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Deadline of the key-backup reads that judge a write (createKeyBackup,
 * resolveKeyBackupWrite): the api sets none. The reads around a write and the
 * judging of a record run on the serial queue and hold it; the judging of the
 * digests alone runs off it. The write itself keeps none, so that it is not
 * given up on while the server may still be storing it.
 */
const KEY_BACKUP_READ_TIMEOUT_MS = 15_000;
/**
 * A write of the key backup that got no usable answer can still land later
 * (spec §15.7). Its record is cleared on 'unchanged' only by a check made at
 * least this long after a check first found the server still holding the
 * baseline: until then every check says 'unchanged' and the panel keeps
 * advising to check again.
 */
export const KEY_BACKUP_WRITE_SETTLE_MS = 10 * 60 * 1000;
/**
 * A claim whose answer never came (a network error, its deadline) may have
 * leased its page on the server all the same, and no claim gets those shares
 * until the lease passes: the service claims again then, this long after
 * the lease length, which covers the time the request took to reach the
 * server (the lease starts there, the failure is seen later).
 */
const LOST_CLAIM_RETRY_MARGIN_MS = 5_000;
/**
 * Claims after a lost answer, in a row, at most: a device that stays offline
 * stops after this many, and the next decrypt miss or start claims as
 * before. Any claim the server answers starts the count again.
 */
const LOST_CLAIM_RETRY_MAX = 3;
/**
 * After a claim request leaves, how long the page it leases may stay away
 * from every other claim if its answer never comes back (the request's own
 * deadline, then the lease, then the margin): a page that closed or reloaded
 * during the request leaves its shares leased, unseen by the next start's
 * claim until then.
 */
const CLAIM_LEASE_SETTLE_MS = KEYSHARE_REQUEST_TIMEOUT_MS + E2E_LIMITS.KEYSHARE_LEASE_MS + LOST_CLAIM_RETRY_MARGIN_MS;
/**
 * Answers that refuse an acknowledgement for good: sent again it gets the
 * same answer, and kept it would go first in every later request, holding
 * back every acknowledgement after it for as long as the vault keeps one.
 * 400: the server takes these ids from this device never (the client sends
 * only ids of the shape it takes, a page at most); 403: the device is not
 * the caller's (revoked, its shares deleted with it); 404: no such route (a
 * server from before leases, which deleted what it handed out). Settled,
 * a share the server still has comes back after its lease, is recognised by
 * its session, and is acknowledged again. A 429, a 5xx or no answer at all
 * leaves the acknowledgement owed.
 */
const ACK_REFUSED_FOR_GOOD = new Set([400, 403, 404]);

const noop = (): void => {};

/**
 * Teardowns still to run, by vault database name: a disposed service whose
 * key-share claim holds its teardown back may still write that vault (what
 * the claim imports, the account pickle among it). A service for the same
 * account opens the vault only after that teardown, which the teardown
 * deadline bounds. Otherwise a sign-in back to the same account within that
 * window loads the account, the old service saves the one its claim
 * advanced, and the new one's next save brings back the one-time key the
 * claim used.
 */
const pendingTeardowns = new Map<string, Promise<void>>();

/**
 * Late raw pages written so far, by vault database name: a torn-down service
 * whose claim was answered after the teardown deadline writes that page beside
 * whatever newer service now uses the vault. A newer service's kept-share
 * index (keptShares) is unknown again once this moved past the count it was
 * filled at, so its next device-sealed decrypt lists the vault again.
 */
const lateShareWrites = new Map<string, number>();

/**
 * Vault key of a claimed key share: its creation time first, so a listing
 * returns shares oldest first (the order their Olm messages were sent in).
 */
function pendingShareKey(share: Record<string, unknown>): string {
  const createdAt = typeof share.createdAt === 'string' ? share.createdAt : '';
  const id = typeof share.id === 'string' ? share.id : generateDeviceId();
  return `pks:${createdAt}|${id}`;
}

/** What one run of the key-share claim did: the sessions it imported, and whether it emptied the inbox. */
interface ClaimRun {
  imported: number;
  drained: boolean;
}

/**
 * A claimed page as vault entries. Tolerant by necessity: a server from before
 * leases deleted the page when it answered, so one malformed element (logged
 * and skipped) must not cost the others, and an answer without a page is an
 * empty one. `served` is what the server sent, malformed elements included.
 * An answer that names its lease (`leaseMs`) came from a leasing claim: its
 * shares stay on the server until this device acknowledges them (spec §12.3).
 */
function claimedPageEntries(res: unknown): {
  served: number;
  entries: Array<{ key: string; record: PendingKeyShare }>;
} {
  const data = (res as { data?: { data?: { shares?: unknown; leaseMs?: unknown } } } | null)?.data?.data;
  const shares = data?.shares;
  const leased = typeof data?.leaseMs === 'number';
  const page: unknown[] = Array.isArray(shares) ? shares : [];
  const receivedAt = Date.now();
  const entries: Array<{ key: string; record: PendingKeyShare }> = [];
  for (const element of page) {
    if (element === null || typeof element !== 'object' || Array.isArray(element)) {
      console.warn('e2e: skipping a malformed key share in a claimed page');
      continue;
    }
    const share = element as Record<string, unknown>;
    const record: PendingKeyShare = leased ? { share, attempts: 0, receivedAt, leased } : { share, attempts: 0, receivedAt };
    entries.push({ key: pendingShareKey(share), record });
  }
  return { served: page.length, entries };
}

/**
 * The id a kept share is acknowledged by: only one a leasing claim handed out
 * (a server from before leases deleted the rest when it answered), and only an
 * id of the shape the server takes back, since one malformed id refuses the
 * whole acknowledgement.
 */
function shareAckId(record: PendingKeyShare): string | null {
  const id = record.share.id;
  return record.leased === true && typeof id === 'string' && E2E_ROW_ID_RE.test(id) ? id : null;
}

/** The sender device a kept share names, as `userId|deviceId` (fields as the inbox served them). */
function keptShareSender(record: PendingKeyShare): string {
  const { senderUserId, senderDeviceId } = record.share;
  return `${typeof senderUserId === 'string' ? senderUserId : ''}|${typeof senderDeviceId === 'string' ? senderDeviceId : ''}`;
}

/** Client-generated, stable per install (D2): 22 chars of base64url randomness. */
function generateDeviceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const b64 = btoa(String.fromCharCode(...bytes));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function shareKey(userId: string, deviceId: string): string {
  return `${userId}|${deviceId}`;
}

/** Order-independent device-set comparison (server list order is not trusted). */
function sameDeviceSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((id, i) => id === sortedB[i]);
}

/**
 * A stored device-list state that records no device (now, acknowledged, or
 * outstanding) and no account key. Earlier builds wrote one on the first look
 * at a user who had published nothing yet; it carries nothing to compare a
 * later list against.
 */
function holdsNoIdentity(state: DeviceListState): boolean {
  return (
    state.deviceIds.length === 0 &&
    state.acknowledgedDeviceIds.length === 0 &&
    (state.unacknowledgedDeviceIds ?? []).length === 0 &&
    !state.masterKey &&
    !state.acknowledgedMasterKey
  );
}

/**
 * Canonical fingerprint of a device list — the rotation trigger (see D9).
 * Includes each device's identity key, so re-registering new keys under an
 * existing deviceId also forces a re-key (otherwise the peer would keep
 * sending on a session our side has already torn down).
 */
function deviceSetFingerprint(devices: Array<{ deviceId: string; curve25519Key: string }>): string {
  return devices
    .map((d) => `${d.deviceId}:${d.curve25519Key}`)
    .sort()
    .join(',');
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The typed reason a restore never left the device: the key failed its own
 * checksum (§15.2). Distinguishing this from "the key did not open the blob"
 * is the entire point of putting a checksum on a recovery key — one is a typo
 * to correct, the other means this key is for a different account identity.
 * A class rather than a message so the UI never has to string-match.
 */
/**
 * A linking code matched more than one device. Impossible by accident — the
 * code is 80 bits — so it means someone registered a device engineered to
 * collide with the one the user is reading. Picking either would be picking
 * theirs half the time, so we pick neither.
 */
export class E2ELinkingKeysChangedError extends Error {
  constructor() {
    super('That device is no longer showing the code you confirmed');
    this.name = 'E2ELinkingKeysChangedError';
  }
}

export class E2ELinkingCodeAmbiguousError extends Error {
  constructor() {
    super('That code matches more than one device');
    this.name = 'E2ELinkingCodeAmbiguousError';
  }
}

export class E2ERecoveryKeyFormatError extends Error {
  constructor() {
    super('That does not look like a recovery key');
    this.name = 'E2ERecoveryKeyFormatError';
  }
}

/** Whether the account has a key backup on the server, and when it was last written. */
export interface E2EKeyBackupState {
  exists: boolean;
  updatedAt: string | null;
}

/** A read of the key backup: its blob (`null` for none) and its state. */
interface KeyBackupRead {
  blob: string | null;
  state: E2EKeyBackupState;
}

/**
 * What a check of the key backup found (spec §15.7). With a write not
 * confirmed pending, the backup is judged against the BASELINE: the backup
 * the person last held a recovery key for, as far as this device knows (what
 * the server held when the chain of unconfirmed writes began, none on a first
 * setup), kept by every retry and every check of that chain.
 * - 'unchanged': the server holds the baseline. The write had not landed when
 *   the read was answered; it can still land later.
 * - 'changed': no recovery key shown to the person opens what is stored: a
 *   blob this device sealed in a write never confirmed (recognised for good,
 *   with or without a record), or no backup any more where there was one.
 * - 'elsewhere': the stored backup is neither the baseline nor one of this
 *   device's recent writes. Another device of the account may have written it
 *   and shown its key; nothing here tells whether it did.
 * - 'unknown': the read failed, so any of them may be true.
 */
export type E2EKeyBackupReplaceOutcome = 'unchanged' | 'changed' | 'elsewhere' | 'unknown';

/**
 * A check of this device's key backup writes (resolveKeyBackupWrite). Its
 * outcome is 'settled' when the server still held the baseline a full
 * KEY_BACKUP_WRITE_SETTLE_MS after a check first found it so: the record is
 * gone and nothing is pending any more.
 */
export interface E2EKeyBackupWriteCheck {
  outcome: E2EKeyBackupReplaceOutcome | 'settled';
  /** The baseline is "none": the chain began on a first setup. */
  firstSetup: boolean;
  /** What the read found, `null` when it failed. */
  stored: E2EKeyBackupState | null;
}

/**
 * A write of the key backup got no usable answer (no response, a 5xx), and
 * the server does not hold the backup it sealed, or could not be asked. Its
 * recovery key is never shown: nothing proves it opens what is stored. The
 * vault keeps the record of the write and the digest of its blob, so every
 * later check judges the backup against the same baseline and recognises a
 * late landing. Carries the outcome, whether the baseline is "none" and what
 * the read found (`null` when it failed); never the key.
 */
export class E2EKeyBackupUnconfirmedError extends Error {
  constructor(
    readonly outcome: E2EKeyBackupReplaceOutcome,
    readonly firstSetup: boolean,
    readonly stored: E2EKeyBackupState | null
  ) {
    super(`The key backup write was not confirmed (${outcome})`);
    this.name = 'E2EKeyBackupUnconfirmedError';
  }
}

/**
 * This device cannot make a key backup at all: it does not hold the account
 * key, or the account publishes a different one. Typed so that the account
 * recovery panel says so instead of a generic failure.
 */
export class E2EKeyBackupUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'E2EKeyBackupUnavailableError';
  }
}

/** The identity of a backup blob as the vault keeps it: a SHA-256, `null` for none. */
function backupDigest(blob: string | null): string | null {
  return blob === null ? null : sha256Hex(blob);
}

/**
 * The digests of blobs this device sealed in writes never confirmed are kept
 * at most this many, oldest out first. Each is one write that got no usable
 * answer, and a person retries a handful of times in one chain: 32 keeps the
 * writes of several chains (a late landing of an older one is still
 * recognised) for about 2 KB of the vault.
 */
export const KEY_BACKUP_UNCONFIRMED_MAX = 32;

/** The baseline of a record this code never wrote: not a digest, so no backup matches it. */
const UNREADABLE_BASELINE = 'unreadable';

/** The vault's `key_backup_writes` value, read into its shape; anything this code never writes reads as a record no backup matches. */
function keyBackupWritesFrom(value: unknown): KeyBackupWrites {
  if (value === undefined) return { unconfirmed: [] };
  const raw = (value ?? {}) as { pending?: unknown; unconfirmed?: unknown; confirmed?: unknown };
  if (typeof value !== 'object' || value === null) return { pending: { baseline: UNREADABLE_BASELINE }, unconfirmed: [] };
  const unconfirmed = Array.isArray(raw.unconfirmed)
    ? raw.unconfirmed.filter((d): d is string => typeof d === 'string').slice(-KEY_BACKUP_UNCONFIRMED_MAX)
    : [];
  const writes: KeyBackupWrites = { unconfirmed };
  if (typeof raw.confirmed === 'string') writes.confirmed = raw.confirmed;
  if (raw.pending !== undefined) {
    const pending = (raw.pending ?? {}) as { baseline?: unknown; checkedAt?: unknown };
    const baseline = pending.baseline === null || typeof pending.baseline === 'string' ? pending.baseline : UNREADABLE_BASELINE;
    writes.pending = typeof pending.checkedAt === 'number' ? { baseline, checkedAt: pending.checkedAt } : { baseline };
  }
  return writes;
}

/** The same writes with this blob among the ones sealed and not confirmed, last, the oldest dropped past the bound. */
function withUnconfirmed(writes: KeyBackupWrites, digest: string): string[] {
  return [...writes.unconfirmed.filter((d) => d !== digest), digest].slice(-KEY_BACKUP_UNCONFIRMED_MAX);
}

/** The writes with no record pending: the digests stay. */
function withoutPending(writes: KeyBackupWrites): KeyBackupWrites {
  return writes.confirmed === undefined
    ? { unconfirmed: writes.unconfirmed }
    : { unconfirmed: writes.unconfirmed, confirmed: writes.confirmed };
}

/**
 * A write whose effect on the server is unknown: no answer reached this device
 * (a network error, a deadline), or the server answered with a 5xx, which a
 * gateway in front of it sends while the request may still run there. A 4xx,
 * 429 included, refused the write before anything was stored.
 */
function writeOutcomeUnknown(err: unknown): boolean {
  if (answerLost(err)) return true;
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === 'number' && status >= 500;
}

export class E2EService {
  private readonly api: typeof defaultApi;
  /** The unguarded client: only for the key-share claim's GET (see claimKeyShares). */
  private readonly client: typeof defaultApi;
  /**
   * The vault itself: for the serial queue, start-up, and the key-share claim.
   * Work off the queue goes through liveVault instead.
   */
  private readonly vault: E2EVault;
  /** The vault as work off the queue reaches it: refused once dispose() ran (see guardedVault). */
  private readonly liveVault: E2EVault;
  /** The account's secure-pin generation when this service began (securePinGeneration). */
  private readonly pinGeneration: number;
  /** The vault's database name: the key of pendingTeardowns. */
  readonly vaultName: string;
  /**
   * The page's ownership of the vault (vaultOwnership.ts): only the page that
   * owns it starts a service on it, every write of the vault is checked
   * against it (the fence), and when the page gives it up this service ends
   * as if disposed.
   */
  private readonly ownership: VaultOwnershipHandle;
  private readonly stopOwnershipWatch: () => void;
  /** This service's deferred teardown, while a claim holds it back (see dispose()). */
  private teardownDone: Promise<void> | null = null;
  private readonly wasmInput?: BufferSource;
  private readonly deviceListCacheMs: number;
  private readonly teardownDeadlineMs: number;
  private readonly keyBackupReadTimeoutMs: number;
  /**
   * The digest of the backup blob whose recovery key this service showed last
   * (spec §15.7). The vault keeps it too; this copy covers a confirmation the
   * vault could not store, for the rest of the session.
   */
  private keyBackupConfirmedThisSession: string | null = null;

  private account: EngineAccount | null = null;
  /** This account's cross-signing master key — only if THIS device holds it. */
  private masterKey: EngineMasterKey | null = null;
  /** Set when the server serves a master key we can neither prove nor match. */
  private masterKeyConflict = false;
  /**
   * Has any response from this server advertised cross-signing? Once true, an
   * answer that omits the flag can no longer be excused as a pre-cross-signing
   * node, so it stops earning the rollout grace above.
   */
  private crossSigningSeen = false;
  /**
   * The account key our own list last SERVED, self-signature verified — as
   * opposed to the one we pinned. An approval hands over the key the account
   * publishes now, which after a §14.4 reset on a sibling is deliberately not
   * the one this device pinned.
   */
  private servedOwnMasterKey: string | null = null;
  private myDeviceId: string | null = null;
  /** pairwise Olm sessions, keyed `${userId}|${deviceId}` */
  private olmSessions = new Map<string, EngineSession>();
  /**
   * Sessions displaced by establishment glare, same keying. When both sides
   * create outbound sessions simultaneously (a DM call's offer glare does this
   * every time), each side's prekey message replaces the other's active
   * session — WITHOUT this slot both directions go deaf on every follow-up
   * message (invalid MAC). Each side keeps sending on its own session and
   * decrypts the peer's chain through the fallback.
   */
  private olmFallbackSessions = new Map<string, EngineSession>();
  /** outbound group sessions, keyed by conversationId */
  private outbound = new Map<string, { session: EngineGroupSession; record: OutboundGroupSessionRecord }>();
  /** inbound group sessions, keyed by megolm session id */
  private inbound = new Map<string, { session: EngineInboundGroupSession; record: InboundGroupSessionRecord }>();
  private deviceListCache = new Map<string, { at: number; list: E2EPinnedDeviceList }>();
  private deviceListInFlight = new Map<string, Promise<E2EPinnedDeviceList>>();

  private queue: Promise<unknown> = Promise.resolve();
  private initialized = false;
  /** The run of initialize() in progress: concurrent callers share it. */
  private initInFlight: Promise<void> | null = null;
  /** Set by dispose(), never cleared: a disposed service is not restarted. */
  private disposed = false;
  /**
   * Set once the engine objects are freed and the vault is closed. Usually at
   * dispose(); later when a key-share claim is in flight (see dispose()).
   */
  private tornDown = false;
  private claimInFlight: Promise<ClaimRun> | null = null;
  /**
   * The account pickle this service last read from the vault or wrote to it.
   * The vault holding another one means another writer exists (a tab of a
   * build from before one page owned the vault): no key is uploaded then
   * (upkeepFallbackKey), since that writer can save over the private halves.
   */
  private accountPickleKnown: string | null = null;
  /**
   * When a claim of the key-share inbox last left this vault before this
   * service started (`claim_sent`; undefined: none recorded): its page may
   * still be leased, unseen by this start's claim (CLAIM_LEASE_SETTLE_MS).
   */
  private claimSentBeforeStart: number | undefined;
  /**
   * The last claim of the master-secret transfers failed before it went
   * through the mailbox (or none ran yet): a transfer there is sealed to this
   * device's keys, so the fallback key waits (claimMasterTransfersUnqueued).
   */
  private masterTransfersPending = true;
  /** A claim's GET is on its way: a teardown keeps one vault connection for its answer. */
  private claimPageInFlight = false;
  /** Claims again once the lease of a lost claim answer has passed (claimAgainAfterLease); cleared by dispose(). */
  private lostClaimTimer: ReturnType<typeof setTimeout> | undefined;
  /** Claims armed after lost answers since the server last answered one (LOST_CLAIM_RETRY_MAX). */
  private lostClaimRetries = 0;
  /** session id → last time we drained the inbox looking for it */
  private missingSessions = new Map<string, number>();
  /** Kept shares whose refused look-up was already counted in this start (see processPendingShares). */
  private deferralsCounted = new Set<string>();
  /**
   * The key shares the vault keeps (`pks:`), in memory: each one's vault key
   * and its sender device (`userId|deviceId`), so a device-sealed decrypt
   * from a device with none costs no vault read (importKeptSharesFrom). Null
   * until a listing of the vault fills it, refilled by every listing, and kept
   * in step by every write and delete of a kept share, all on the queue. It
   * may still name a share that is gone, never miss one that is kept: a page
   * an earlier service on this vault writes late, raw, after this one listed
   * (dispose()), makes the index unknown again (lateShareWrites).
   */
  private keptShares: Map<string, string> | null = null;
  /**
   * Ids of the key shares this device is done with whose acknowledgement the
   * server has not confirmed (spec §12.3): the vault's `pka:` entries, read
   * back at the start of every claim run. An id stays here until the server
   * confirms it, also while a request carrying it is on its way: a share
   * handed out again meanwhile is recognised by it (notHeldYet). Each id maps
   * to when it was noted, oldest first: the order they are sent in, and
   * dropped in beyond MAX_OWED_SHARE_ACKS.
   */
  private shareAcksOwed = new Map<string, number>();
  /** The acknowledgement sender is running (sendShareAcks): one at a time, off the queue. */
  private shareAckSenderRunning = false;
  /** The acknowledgement sender started last, settled or not: nothing in the service awaits it. */
  private shareAckSending: Promise<void> = Promise.resolve();
  /** The latest history pull started (pullHistory): an older one stops at its next page. */
  private historyPull = 0;
  /** lateShareWrites of this vault when keptShares was last filled. */
  private keptSharesLateWrites = 0;
  private deviceListListeners = new Set<(userId: string) => void>();
  private sessionsAvailableListeners = new Set<(event: E2ESessionsAvailable) => void>();
  /**
   * Inbound group sessions stored by the task of the queue that is running,
   * scope → session ids: announced once that task is done (enqueue).
   */
  private sessionsStored = new Map<string, Set<string>>();
  /** Purge marks read from the vault, per mark (scopePurged); absent until the read ended. */
  private purgeMarks = new Map<string, Set<string>>();
  /** Marks this service wrote before their read ended: merged into it. */
  private purgeMarksWritten = new Map<string, Set<string>>();
  /** The read of a mark's scopes in flight (one range read, shared). */
  private purgeMarkLoads = new Map<string, Promise<Set<string>>>();
  /**
   * How many times each `{mark}:{scope}` was voided (a failed removal, a list serving it live):
   * a walk that began before one records no mark for that scope.
   */
  private purgeMarkVoids = new Map<string, number>();
  /** When the last read of a mark's scopes failed: no new read before PURGE_MARK_RETRY_MS. */
  private purgeMarkLoadFailedAt = new Map<string, number>();

  constructor(
    private readonly userId: string,
    opts: E2EServiceOptions = {}
  ) {
    this.client = opts.api ?? defaultApi;
    this.api = this.guardedApi(this.client);
    this.vaultName = vaultDbName(userId, opts.vaultNamespace);
    // an account deleted later: what this service still imports pins nothing for it
    this.pinGeneration = securePinGeneration(userId);
    this.ownership = opts.ownership ?? vaultOwnershipFor(userId, this.vaultName);
    const ownership = this.ownership;
    this.vault = new E2EVault(
      userId,
      opts.keyProvider,
      opts.vaultNamespace,
      () => {
        // an earlier service's teardown on this vault, never this one's own
        const pending = pendingTeardowns.get(this.vaultName);
        return pending && pending !== this.teardownDone ? pending : undefined;
      },
      {
        ensure: () => ownership.ensure(),
        token: () => ownership.token(),
        fenced: () => ownership.fenced(),
        serializeKeyCreation: (create) => ownership.serializeKeyCreation(create),
      }
    );
    // Another tab took the vault over (or this page gave it up): this service
    // ends like a disposed one, and the page lets the lock go once it is done
    this.stopOwnershipWatch = ownership.onLost(() => {
      if (!this.disposed) console.warn('e2e: this tab gave the vault up — its E2E service stops');
      return this.disposeAndSettle();
    });
    this.liveVault = this.guardedVault(this.vault);
    this.wasmInput = opts.wasmInput;
    this.deviceListCacheMs = opts.deviceListCacheMs ?? DEVICE_LIST_CACHE_MS;
    this.teardownDeadlineMs = opts.teardownDeadlineMs ?? TEARDOWN_DEADLINE_MS;
    this.keyBackupReadTimeoutMs = opts.keyBackupReadTimeoutMs ?? KEY_BACKUP_READ_TIMEOUT_MS;
  }

  /**
   * Every request this service makes, checked against dispose() on both sides
   * of its await: none goes out once dispose() ran, and an answer that comes
   * back after it is dropped. Together with the vault (which fails any access
   * after it was closed) and liveVault, this is the liveness check after each
   * await of every task: work that was waiting on the network when the service
   * was disposed stops there, before it touches a freed engine object or
   * writes anything.
   *
   * The one request that may still be answered after a dispose is a key-share
   * claim's GET, already on its way (its answer holds session keys this
   * device has not stored yet): it uses the unguarded client (claimKeyShares).
   * Everything else the claim would ask the server afterwards, such as the
   * look-up of a sender it does not know or the acknowledgement of what it
   * imported, is refused here: logout has dropped the tokens by then, and the
   * client attaches whatever bearer is current, which after a new sign-in is
   * the next account's. The share it was for is kept, and the acknowledgement
   * owed, for the next start.
   *
   * Nor does a request leave a page that no longer owns the vault: the owner
   * token is read before each one (assertOwner), since what a task asks the
   * server before its first write is not covered by the fence on the vault.
   */
  private guardedApi(client: typeof defaultApi): typeof defaultApi {
    const guard = async <R>(call: () => Promise<R>): Promise<R> => {
      this.assertLive();
      await this.vault.assertOwner();
      this.assertLive();
      const res = await call();
      this.assertLive();
      return res;
    };
    const guarded = {
      get: (...args: Parameters<typeof client.get>) => guard(() => client.get(...args)),
      put: (...args: Parameters<typeof client.put>) => guard(() => client.put(...args)),
      post: (...args: Parameters<typeof client.post>) => guard(() => client.post(...args)),
      delete: (...args: Parameters<typeof client.delete>) => guard(() => client.delete(...args)),
    };
    // Only these four verbs are used here; the cast keeps the client's type.
    return guarded as unknown as typeof defaultApi;
  }

  /**
   * The vault, checked against dispose() on both sides of every call, like the
   * guarded client: for every path that does not run on the serial queue (the
   * UI's reads and marks, the device-list fetch, the cache reads in front of a
   * decrypt).
   *
   * The vault refuses everything once it is closed, but a key-share claim in
   * flight holds that back until the claim is done (dispose()). Until then the
   * claim may still store and import the page it holds, through `vault`, and
   * nothing else may read or write: the queue starts nothing for a disposed
   * service and the claim is the only task still running on it, and every
   * other path reaches the vault through here.
   */
  private guardedVault(vault: E2EVault): E2EVault {
    return new Proxy(vault, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          this.assertLive();
          const result: unknown = (value as (...callArgs: unknown[]) => unknown).apply(target, args);
          if (!(result instanceof Promise)) return result;
          return result.then((resolved: unknown) => {
            this.assertLive();
            return resolved;
          });
        };
      },
    });
  }

  /** Serialize all crypto-state mutations (ratchet advance ⇒ pickle persist). */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue
      .then(async () => {
        // Queued before a dispose, started after it: refused, whether or not the
        // teardown has freed what it would touch yet (a claim can hold it back)
        this.assertLive();
        // Still this page's vault (vaultOwnership.ts): a page another tab took
        // the vault from has its service ended here, before the task asks
        // the server anything
        await this.vault.assertOwner();
        this.assertLive();
        return fn();
      })
      // The sessions the task stored are announced before the next task
      // starts, whether it ended in an answer or an error
      .finally(() => this.announceSessionsStored());
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Throw if dispose() ran. Called after every await on the start-up path and
   * at the start of every entry point that does not run on the queue: the
   * engine objects held across that await may have been freed meanwhile, and
   * the next step would publish keys for a session that has ended, or read
   * and write a vault that only the claim in flight may still use.
   */
  private assertLive(): void {
    if (this.disposed) throw new E2EServiceDisposedError();
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  /**
   * Single-flight: every caller gets the same run. Two runs over an empty
   * vault would each mint a device id and an account and register both, and
   * the second registration replaces the identity the first one published.
   * A failed run clears the slot, so the next call tries again.
   *
   * `password`, the account password the person typed for this start, goes
   * into the one registration request of the run this call starts, and
   * nowhere else (never the vault, a log line or a later request); a call
   * that joins a run already in flight hands it nowhere. The server asks for
   * it when the registration would add this device or give it new keys and
   * the session was not signed in to minutes ago.
   */
  initialize(opts: { password?: string } = {}): Promise<void> {
    // disposed first: until the teardown runs (a claim can hold it back) the
    // service still reads as initialized
    if (this.disposed) return Promise.reject(new E2EServiceDisposedError());
    if (this.initialized) return Promise.resolve();
    if (!this.initInFlight) {
      this.initInFlight = this.initializeOnce(opts.password)
        .catch((err: unknown) => {
          // Whatever stopped a run that a dispose overtook (a closed vault, a
          // refused request), the caller is told it was the dispose; what it
          // actually was is logged, since that is the only place it survives.
          if (this.disposed && !(err instanceof E2EServiceDisposedError)) {
            console.warn('e2e: initialization stopped after a dispose:', errText(err));
            throw new E2EServiceDisposedError();
          }
          throw err;
        })
        .finally(() => {
          this.initInFlight = null;
        });
    }
    return this.initInFlight;
  }

  private async initializeOnce(password?: string): Promise<void> {
    await initEngine(this.wasmInput);
    this.assertLive();
    // Only the page that owns the vault starts a service on it: refused
    // (E2EVaultNotOwnedError) while another tab of this account owns it, or
    // once this page gave it up; acquired here when nothing did (a start
    // outside the gate). Before anything of the vault is read.
    await this.ownership.ensure();
    this.assertLive();
    // A dispose during open() closes the vault, and open() then drops the
    // connection it was making and throws (E2EVaultClosedError).
    await this.vault.open();
    this.assertLive();
    // Before this service's own claims move it: when an earlier page load
    // (or an earlier service of this page) last claimed the inbox
    try {
      const sent = await this.vault.getClaimSent();
      this.claimSentBeforeStart = sent === undefined ? undefined : typeof sent.at === 'number' ? sent.at : Date.now();
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      // unknown: counted as a claim made just now, so the fallback key waits
      console.warn('e2e: the time of the last key-share claim could not be read:', errText(err));
      this.claimSentBeforeStart = Date.now();
    }
    this.assertLive();
    // the read-only marks, from the start: the display gate asks for them
    // before any list (scopePurged); a failed read is logged there
    void this.loadPurgeMarks(READ_ONLY_PURGE_MARK).catch((err: unknown) => {
      // logged by loadPurgeMarks; the next question reads them again
      console.debug('e2e: the read-only purge marks were not read at start:', errText(err));
    });

    let deviceId = await this.vault.getDeviceId();
    this.assertLive();
    if (!deviceId || !E2E_DEVICE_ID_RE.test(deviceId)) {
      deviceId = generateDeviceId();
      await this.vault.putDeviceId(deviceId);
      this.assertLive();
    }
    this.myDeviceId = deviceId;

    const pickle = await this.vault.getAccountPickle();
    this.assertLive();
    // A retry after a failed run: that run's account is replaced below, and a
    // replaced wrapper still holds its engine memory until it is freed.
    this.account?.free();
    this.account = null;
    if (pickle) {
      try {
        this.account = EngineAccount.fromPickle(pickle, this.vault.pickleKey());
        this.accountPickleKnown = pickle;
      } catch (err) {
        // Pickle key lost (e.g. localStorage cleared) — the old account is
        // unrecoverable. Start a fresh identity; peers will see a safety
        // number change, which is the honest signal for exactly this event.
        console.warn('e2e: account pickle unreadable — generating a new identity:', errText(err));
        this.account = new EngineAccount();
        await this.persistAccount();
      }
    } else {
      this.account = new EngineAccount();
      await this.persistAccount();
    }
    this.assertLive();

    await this.rotateOutboundSessionsOnce();
    this.assertLive();

    const registeredNow = await this.ensureRegistered(password);
    this.assertLive();
    // Cross-signing bootstrap (spec §14, D5). Never fatal: a device that cannot
    // publish or hold a master key still encrypts — it is only "unsigned".
    // A dispose is not a bootstrap failure, though: swallowing it here would
    // mark a disposed service initialized.
    try {
      await this.bootstrapMasterKey();
    } catch (err) {
      if (err instanceof E2EServiceDisposedError) throw err;
      console.warn('e2e: cross-signing bootstrap failed — this device stays unsigned:', errText(err));
    }
    this.assertLive();
    this.initialized = true;

    // None of these may block the UI: key shares are re-claimed lazily on a
    // decrypt miss, replenishment only matters for future peers, and the master
    // secret only arrives once another device approves this one.
    // The order of the queue is what the key upkeep reads: the claim of the
    // inbox and of the master transfers both run before it
    const startClaim = this.enqueue(() => this.claimKeyShareRun());
    startClaim.catch((err: unknown) => {
      this.logStartupTaskFailure('initial key-share claim', err);
    });
    this.claimMasterTransfers().catch((err) => {
      this.logStartupTaskFailure('initial master-transfer claim', err);
    });
    const startClaimDrained = startClaim.then(
      (run) => run.drained,
      () => false
    );
    this.refreshKeysAtStart(registeredNow, startClaimDrained).catch((err) => {
      this.logStartupTaskFailure('fallback key rotation and one-time key replenishment', err);
    });
    // Catch up on sessions that arrived while this device was offline. Best
    // effort by design: history backup falling behind must never stop the
    // client working, and the next launch tries again.
    this.backupMessageKeys().catch((err) => {
      this.logStartupTaskFailure('message-key backup pass', err);
    });
    // A history pull an earlier start left unfinished goes on where it stopped.
    this.resumeHistoryPull().catch((err) => {
      this.logStartupTaskFailure('history pull resume', err);
    });
  }

  /**
   * A repair, once per vault (recorded as `repair:{OUTBOUND_ROTATION_REPAIR}`):
   * every outbound group session is dropped, so the next send of each
   * conversation and secure channel starts a new one. Two tabs of one
   * account used to send from their own copies of a session, so a session
   * kept in the vault can sit behind positions another copy already used,
   * and a message sent there is refused by every recipient as a replay. On
   * the queue, before the start is done: no send uses an old session after
   * it. A failure never fails the start: logged, and tried at the next one.
   */
  private async rotateOutboundSessionsOnce(): Promise<void> {
    try {
      await this.enqueue(async () => {
        if (await this.vault.getRepair(OUTBOUND_ROTATION_REPAIR)) return;
        await this.clearOutboundGroupSessions();
        await this.vault.putRepair(OUTBOUND_ROTATION_REPAIR);
      });
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      console.warn('e2e: the one-time rotation of the outbound group sessions failed (tried again at the next start):', errText(err));
    }
  }

  /** A start-up task a dispose stopped ended on purpose: not a warning. */
  private logStartupTaskFailure(task: string, err: unknown): void {
    if (this.disposed && isE2ESessionEnded(err)) {
      console.debug(`e2e: ${task} stopped by a dispose`);
      return;
    }
    console.warn(`e2e: ${task} failed:`, errText(err));
  }

  /**
   * End this service: no new work starts, no request goes out, and the engine
   * objects are freed and the vault closed.
   *
   * Except while a key-share claim is in flight. A claim answered after this
   * point holds session keys this device has not stored: the server keeps
   * them under a lease until they are acknowledged, but hands them out again
   * only once it passes, and a server from before leases deleted them when it
   * answered. The teardown then waits for the claim to import them, or to
   * keep the ones it cannot (pks:, see claimKeyShares), where the next start
   * of this account finds them; the claim reads no further page and asks the
   * server nothing more, its acknowledgements included (they stay owed in the
   * vault, and the next start sends them; one already on its way is not
   * confirmed there, and goes out again).
   * Until the teardown, that claim is the only thing that touches the vault:
   * in this service the queue starts nothing, a decrypt that waited on the
   * claim stops there, and every path off the queue is refused by the guarded
   * client and liveVault from this call on; a new service for the same
   * account (a sign-in back) opens the vault only after the teardown
   * (pendingTeardowns). The one write that can still come later is a page
   * answered after the deadline, raw, of kept shares only.
   *
   * Resolves once the teardown has run.
   */
  dispose(): Promise<void> {
    // First, so work resuming after this point sees it before any freed handle
    this.disposed = true;
    clearTimeout(this.lostClaimTimer);
    this.lostClaimTimer = undefined;
    if (this.teardownDone) return this.teardownDone;
    const claim = this.claimInFlight;
    if (!claim) {
      this.teardownLogged();
      return Promise.resolve();
    }
    // the claim may use the open connection, never a new one
    this.vault.stopReopening();
    // Bounded: the claim's request has a longer deadline of its own
    // (KEYSHARE_REQUEST_TIMEOUT_MS), and a page takes time to import. At this
    // deadline the teardown runs anyway, and what the claim had not imported
    // stays kept in the vault for the next start.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.teardownDeadlineMs);
    });
    const done = Promise.race([claim.then(noop, noop), deadline]).then(() => {
      clearTimeout(timer);
      this.teardownLogged();
    });
    // A service for the same account opens this vault only after it (pendingTeardowns)
    this.teardownDone = done;
    pendingTeardowns.set(this.vaultName, done);
    void done.then(() => {
      if (pendingTeardowns.get(this.vaultName) === done) pendingTeardowns.delete(this.vaultName);
    });
    return done;
  }

  /**
   * dispose(), resolving only once nothing of this service can touch the
   * vault any more: its teardown has run, and a key-share claim it kept a
   * connection for (an answer that comes after the teardown deadline) has
   * settled, within that request's own deadline. What the page waits for
   * before it lets another tab have the vault (vaultOwnership.ts).
   */
  disposeAndSettle(): Promise<void> {
    const claim = this.claimInFlight;
    return this.dispose().then(() => claim?.then(noop, noop));
  }

  /**
   * teardown(), logging a failure: dispose() runs from logout and account
   * switches, which must not fail on it, and the deferred path has nobody
   * awaiting it to report one.
   */
  private teardownLogged(): void {
    try {
      this.teardown();
    } catch (err) {
      console.error('e2e: teardown failed after dispose:', errText(err));
    }
  }

  private teardown(): void {
    if (this.tornDown) return;
    this.tornDown = true;
    this.stopOwnershipWatch();
    this.account?.free();
    this.account = null;
    this.masterKey?.free();
    this.masterKey = null;
    for (const session of this.olmSessions.values()) session.free();
    this.olmSessions.clear();
    for (const session of this.olmFallbackSessions.values()) session.free();
    this.olmFallbackSessions.clear();
    for (const { session } of this.outbound.values()) session.free();
    this.outbound.clear();
    for (const { session } of this.inbound.values()) session.free();
    this.inbound.clear();
    this.deviceListCache.clear();
    // A claim's answer still on its way holds shares this device has not
    // stored: one connection stays open for writing that page, raw, and
    // nothing else (claimKeyShares). A version change closes it at once.
    if (this.claimPageInFlight) this.vault.closeKeepingConnectionForPendingShares();
    else this.vault.close();
    this.initialized = false;
  }

  /** This install's device id (spec §12, D2). */
  get deviceId(): string {
    if (!this.myDeviceId) throw new Error('e2e service not initialized');
    return this.myDeviceId;
  }

  private requireAccount(): EngineAccount {
    if (!this.account) throw new Error('e2e service not initialized');
    return this.account;
  }

  private async persistAccount(): Promise<void> {
    if (!this.account) throw new Error('e2e account not initialized');
    const pickle = this.account.pickle(this.vault.pickleKey());
    await this.vault.putAccountPickle(pickle);
    this.accountPickleKnown = pickle;
  }

  private async persistOlmSession(userId: string, deviceId: string, session: EngineSession): Promise<void> {
    await this.vault.putSessionPickle(userId, deviceId, session.pickle(this.vault.pickleKey()));
  }

  private async persistOlmFallbackSession(userId: string, deviceId: string, session: EngineSession): Promise<void> {
    await this.vault.putFallbackSessionPickle(userId, deviceId, session.pickle(this.vault.pickleKey()));
  }

  /** The glare-displaced session for a device, if any (see olmFallbackSessions). */
  private async loadOlmFallbackSession(userId: string, deviceId: string): Promise<EngineSession | null> {
    const key = shareKey(userId, deviceId);
    const cached = this.olmFallbackSessions.get(key);
    if (cached) return cached;
    const pickle = await this.vault.getFallbackSessionPickle(userId, deviceId);
    if (!pickle) return null;
    let session: EngineSession;
    try {
      session = EngineSession.fromPickle(pickle, this.vault.pickleKey());
    } catch (err) {
      console.warn(`e2e: fallback session pickle for ${key} unreadable — discarding:`, errText(err));
      await this.vault.deleteFallbackSession(userId, deviceId);
      return null;
    }
    this.olmFallbackSessions.set(key, session);
    return session;
  }

  // ─── Device registration & key upkeep ───────────────────────────────────────

  private signedPreKey(account: EngineAccount, k: OneTimeKeyPair): E2EPreKey {
    return {
      keyId: k.keyId,
      key: k.key,
      signature: account.sign(
        e2eKeyCanonical(this.userId, this.deviceId, account.curve25519Key(), k.keyId, k.key)
      ),
    };
  }

  /**
   * Publish THIS device if the server doesn't have it (or has different keys
   * for it). Other devices of the account are untouched — the server keys the
   * slot on (userId, deviceId). Answers whether it uploaded a registration
   * (whose fallback key is then the one the server holds). `password`, when
   * the person typed one for this start, rides in that upload alone.
   */
  private async ensureRegistered(password?: string): Promise<boolean> {
    // `account` is held across the awaits below; assertLive() after each one is
    // what keeps a dispose landing meanwhile from reaching a freed handle.
    const account = this.requireAccount();
    const res = await this.api.get(`/e2e/devices/me?deviceId=${encodeURIComponent(this.deviceId)}`);
    this.assertLive();
    const status = res.data.data as { registered: boolean; deviceId?: string; curve25519Key?: string };

    if (status.registered && status.deviceId === this.deviceId && status.curve25519Key === account.curve25519Key()) {
      // The slot holds this identity, so the upload that registered it landed.
      // Keys the account still lists as unpublished come from an upload cut
      // short after it was sent (this registration's, or a replenish batch).
      // The server reports how many keys it holds, not which, but marking them
      // is right either way: a key the server has is published, and one it
      // never received can simply never be claimed. Left unmarked, they would
      // ride along with the next replenish batch, past OTK_UPLOAD_MAX.
      // A fallback key left unpublished beside them came with them, in that
      // same registration: no other path leaves both unpublished, since a
      // fallback key is made only while no one-time key waits
      // (upkeepFallbackKey) and one-time keys only once the fallback key is
      // published (refreshKeysAtStart, replenishOneTimeKeys).
      if ((account.oneTimeKeys() as OneTimeKeyPair[]).length > 0) {
        account.markKeysAsPublished();
        await this.persistAccount();
        this.assertLive();
      }
      return false;
    }

    // The record of a fallback key made to be sent comes first, before any
    // key is made or sent (this registration's fallback key may be new): a
    // page closed once the server took the key still leaves it, and the next
    // start does not rotate at once. Not written, nothing is made or sent:
    // the start fails as a vault failure, and the next one registers.
    await this.vault.putRepair(FALLBACK_KEY_UPLOAD_RECORD);
    this.assertLive();

    // Reuse unpublished keys if a previous registration attempt failed mid-way,
    // never more than one upload may carry (the server refuses the whole batch)
    let otks = account.oneTimeKeys() as OneTimeKeyPair[];
    if (otks.length < E2E_LIMITS.OTK_TARGET) {
      account.generateOneTimeKeys(E2E_LIMITS.OTK_TARGET - otks.length);
      otks = account.oneTimeKeys() as OneTimeKeyPair[];
    }
    otks = otks.slice(0, E2E_LIMITS.OTK_UPLOAD_MAX);
    let fallback = account.fallbackKey() as OneTimeKeyPair | null;
    if (!fallback) {
      account.generateFallbackKey();
      fallback = account.fallbackKey() as OneTimeKeyPair | null;
      if (!fallback) throw new Error('failed to generate fallback key');
    }
    await this.persistAccount();
    this.assertLive();

    const registration: E2EDeviceRegistration = {
      deviceId: this.deviceId,
      curve25519Key: account.curve25519Key(),
      ed25519Key: account.ed25519Key(),
      deviceSignature: account.sign(
        e2eDeviceCanonical(this.userId, this.deviceId, account.curve25519Key(), account.ed25519Key())
      ),
      oneTimeKeys: otks.map((k) => this.signedPreKey(account, k)),
      fallbackKey: this.signedPreKey(account, fallback),
      ...(password !== undefined ? { password } : {}),
    };
    await this.api.put('/e2e/devices', registration);
    // Disposed during the upload: the keys are on the server, but the account
    // that would mark them published is freed, so the pickle saved above still
    // lists them as unpublished. The next start finds the slot registered with
    // this identity and marks them there (the early return above).
    this.assertLive();

    // Marks every unpublished key, the ones past the cap included: those were
    // never sent, so no peer can claim them, and replenishment tops the pool
    // up from the count the server reports.
    account.markKeysAsPublished();
    await this.persistAccount();
    // our own list version just changed — force a refetch on the next send
    this.deviceListCache.delete(this.userId);
    // the server took it: the record moves to now (upkeepFallbackKey)
    await this.noteFallbackKeyUploaded();
    return true;
  }

  async replenishOneTimeKeys(): Promise<void> {
    return this.enqueue(async () => {
      const account = this.requireAccount();
      const res = await this.api.get(`/e2e/devices/me?deviceId=${encodeURIComponent(this.deviceId)}`);
      const status = res.data.data as { registered: boolean; oneTimeKeyCount?: number };
      if (!status.registered) return;
      // A fallback key an earlier upload left unpublished goes first, alone:
      // marking keys published marks it too, so it must never be marked by an
      // upload that did not carry it. Not sent: no one-time key is made now.
      if (account.fallbackKey() && !(await this.publishFallbackKey(account))) return;
      await this.replenishUnqueued(account, status.oneTimeKeyCount ?? 0);
    });
  }

  /** Top the server's one-time-key pool up from `count`. Callers hold the queue, and no fallback key is unpublished. */
  private async replenishUnqueued(account: EngineAccount, count: number): Promise<void> {
    if (count >= E2E_LIMITS.OTK_LOW_WATER) return;

    // A batch whose upload failed is still in the account, unpublished, and
    // goes out with this one: generate only what it does not already cover,
    // and never send more than one upload may carry, or the server refuses
    // the batch on every attempt and the pool drains to the fallback key.
    const wanted = Math.min(E2E_LIMITS.OTK_TARGET - count, E2E_LIMITS.OTK_UPLOAD_MAX);
    const pending = (account.oneTimeKeys() as OneTimeKeyPair[]).length;
    if (pending < wanted) account.generateOneTimeKeys(wanted - pending);
    const fresh = (account.oneTimeKeys() as OneTimeKeyPair[]).slice(0, E2E_LIMITS.OTK_UPLOAD_MAX);
    if (fresh.length === 0) return;
    await this.persistAccount();
    await this.api.post('/e2e/devices/me/keys', {
      deviceId: this.deviceId,
      oneTimeKeys: fresh.map((k) => this.signedPreKey(account, k)),
    });
    account.markKeysAsPublished();
    await this.persistAccount();
  }

  /**
   * The key upkeep of a start, one task of the queue behind the start's
   * key-share claim and its master-transfer claim (what they import may need
   * the fallback key this replaces): the fallback key is looked after
   * (upkeepFallbackKey), then the one-time key pool topped up. Not the
   * fallback key in a start whose registration has just uploaded one.
   *
   * Within the key-upload budget (the server's e2eKeys bucket, 10 a minute
   * for an account): one POST /e2e/devices/me/keys a start at most for the
   * fallback key, one more when the pool is low. Never fails the start (its
   * caller logs).
   */
  private refreshKeysAtStart(registeredNow: boolean, startClaimDrained: Promise<boolean>): Promise<void> {
    return this.enqueue(async () => {
      const account = this.requireAccount();
      const res = await this.api.get(`/e2e/devices/me?deviceId=${encodeURIComponent(this.deviceId)}`);
      const status = res.data.data as { registered: boolean; oneTimeKeyCount?: number };
      if (!status.registered) return;
      if (!registeredNow && !(await this.upkeepFallbackKey(account, await startClaimDrained))) return;
      await this.replenishUnqueued(account, status.oneTimeKeyCount ?? 0);
    });
  }

  /**
   * The fallback key at a start, a repair: two tabs of one account used to
   * save the account over each other, and the server can hold a fallback key
   * whose private half no copy kept; every new contact claiming it then fails
   * until it is replaced. The account cannot send its current key again (it
   * answers only an unpublished one), so the repair is a new key, and the
   * engine keeps the private half of the key before it, for a peer that
   * claimed that one moments ago. It keeps ONE: a share sealed to a key two
   * rotations old can no longer be opened, and is discarded. So a new key is
   * made only when all of these hold (fallbackRotationBlocker):
   *
   * - no other writer: the account in the vault is the one this service last
   *   read or wrote (checked here, inside the task, right before anything);
   * - the start's key-share claim ran to its end without an error and emptied
   *   the inbox (no page or request cap reached, no answer lost), no claim
   *   made before this start may still hold a page leased, no kept share
   *   (`pks:`) waits in the vault, and the start's claim of the master-secret
   *   transfers went through their mailbox;
   * - the last fallback key made to be sent, by the vault's record
   *   (`repair:fallback-key-uploaded`), is at least
   *   FALLBACK_ROTATION_MIN_INTERVAL_MS old, or there is none (the first
   *   start of this build: the repair); a record dated after the clock's time
   *   now (the clock was set back) is moved to now and the key waits a full
   *   interval from there, never less, never for ever.
   *
   * The record is written BEFORE the key is made, and so before the upload
   * that sends it: a page closed after the server took the key (or a write
   * that fails then) still leaves it, and the next start does not rotate
   * again at once, which would drop the key the server held until then. Not
   * written, no key is made and nothing is sent at this start. Every path
   * that makes a fallback key to be sent writes it first (this one and the
   * registration, ensureRegistered), and it is written again once the server
   * took the key.
   *
   * A key made at an earlier start whose upload did not land is sent again,
   * the same key and no other (sending it makes nothing new: its private half
   * and the one before it are both kept), at the next start with no other
   * writer. A key is marked published only once the server took it; refused
   * (429, 4xx) or unanswered, it stays unpublished in the vault. The one-time
   * keys wait meanwhile: keys made beside an unpublished fallback key could
   * later be marked with it by an upload that did not carry it. Answers
   * whether the pool may be topped up now.
   */
  private async upkeepFallbackKey(account: EngineAccount, startClaimDrained: boolean): Promise<boolean> {
    const stored = await this.vault.getAccountPickle();
    if (stored !== this.accountPickleKnown) {
      // Another writer saves the account too (a tab of an older build): what
      // it saves last wins, so a key uploaded now could lose its private
      // half. Nothing is uploaded at this start, one-time keys included
      console.warn('e2e: the account in the vault is not the one this tab saved last: no key is uploaded at this start');
      return false;
    }
    if (account.fallbackKey()) return this.publishFallbackKey(account);
    const blocker = await this.fallbackRotationBlocker(startClaimDrained);
    if (blocker) {
      // A kept share can hold the rotation back for several starts: said
      // once a start, as a warning (the upkeep runs once a start)
      if (blocker === KEPT_SHARES_HOLD_ROTATION) console.warn(`e2e: the fallback key is not rotated at this start: ${blocker}`);
      else console.debug(`e2e: the fallback key is not rotated at this start: ${blocker}`);
      return true;
    }
    if ((account.oneTimeKeys() as OneTimeKeyPair[]).length > 0) {
      // They go out with the pool's next upload, which marks them; a key
      // made now would be marked by it too, without having been sent
      console.warn('e2e: one-time keys wait to be uploaded: the fallback key is not rotated at this start');
      return true;
    }
    try {
      await this.vault.putRepair(FALLBACK_KEY_UPLOAD_RECORD);
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      console.warn('e2e: the fallback key is not rotated at this start: its record could not be written:', errText(err));
      return false;
    }
    account.generateFallbackKey();
    // in the vault before the server can have it
    await this.persistAccount();
    return this.publishFallbackKey(account);
  }

  /** Why no new fallback key may be made at this start, or null when one may (see upkeepFallbackKey). */
  private async fallbackRotationBlocker(startClaimDrained: boolean): Promise<string | null> {
    if (!startClaimDrained) return 'the key-share claim of this start did not empty the inbox';
    if (this.lostClaimTimer !== undefined) return 'a key-share claim lost its answer';
    if (this.masterTransfersPending) return 'the master-secret transfers of this start were not read';
    const before = this.claimSentBeforeStart;
    if (before !== undefined && !(Date.now() - before >= CLAIM_LEASE_SETTLE_MS)) {
      return 'a claim made before this start may still hold a page of key shares';
    }
    if ((await this.vault.listPendingShares()).length > 0) return KEPT_SHARES_HOLD_ROTATION;
    const record = await this.vault.getRepair(FALLBACK_KEY_UPLOAD_RECORD);
    if (record === undefined) return null;
    const now = Date.now();
    if (typeof record?.at !== 'number' || !Number.isFinite(record.at) || record.at > now) {
      // The clock reads earlier than the last upload (set back since), or the
      // record is unreadable: the time read now stands in for it, so the next
      // rotation comes a full interval after this start by this clock
      try {
        await this.vault.putRepair(FALLBACK_KEY_UPLOAD_RECORD);
      } catch (err) {
        if (isE2ESessionEnded(err)) throw err;
        console.warn('e2e: the time of the last fallback key upload could not be corrected:', errText(err));
      }
      return 'the clock reads earlier than the last upload';
    }
    if (now - record.at < FALLBACK_ROTATION_MIN_INTERVAL_MS) return 'the key the server holds is less than a day old';
    return null;
  }

  /**
   * Upload the account's unpublished fallback key alone, and mark it
   * published once the server took it (the record of upkeepFallbackKey moves
   * to that time). False when the upload was refused or not answered (the
   * key stays unpublished, for the next attempt) or when one-time keys are
   * unpublished beside it (the mark would cover them).
   */
  private async publishFallbackKey(account: EngineAccount): Promise<boolean> {
    const fallback = account.fallbackKey() as OneTimeKeyPair | null;
    if (!fallback) return true;
    if ((account.oneTimeKeys() as OneTimeKeyPair[]).length > 0) {
      console.warn('e2e: a fallback key and one-time keys are both unpublished: the fallback key waits');
      return false;
    }
    try {
      await this.api.post('/e2e/devices/me/keys', {
        deviceId: this.deviceId,
        fallbackKey: this.signedPreKey(account, fallback),
      });
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      console.warn('e2e: the fallback key was not uploaded (sent again at a later start):', errText(err));
      return false;
    }
    account.markKeysAsPublished();
    await this.persistAccount();
    await this.noteFallbackKeyUploaded();
    return true;
  }

  /** Record that the server took a fallback key now; a failure is logged, and the record written before the key was made stands. */
  private async noteFallbackKeyUploaded(): Promise<void> {
    try {
      await this.vault.putRepair(FALLBACK_KEY_UPLOAD_RECORD);
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      console.warn('e2e: the time of the fallback key upload could not be recorded:', errText(err));
    }
  }

  // ─── Cross-signing: the account master key (spec §14) ───────────────────────

  /** True when THIS device holds the account master secret. */
  hasMasterSecret(): boolean {
    return this.masterKey !== null;
  }

  /** Only a device holding the master secret can approve another one (D6). */
  canApproveDevices(): boolean {
    return this.masterKey !== null;
  }

  /**
   * A published master key is only usable once its SELF-signature checks out
   * (D1) — otherwise the server could serve any key it likes and every device
   * "signed" by it would look account-approved. Returns null (= this account
   * has no master key) rather than throwing: cross-signing is warn-not-block.
   */
  private verifiedMasterKey(userId: string, masterKey: unknown, masterSignature: unknown): string | null {
    if (typeof masterKey !== 'string' || !E2E_KEY_B64_RE.test(masterKey)) return null;
    if (typeof masterSignature !== 'string' || !E2E_SIGNATURE_B64_RE.test(masterSignature)) return null;
    try {
      verify_ed25519(masterKey, e2eMasterCanonical(userId, masterKey), masterSignature);
      return masterKey;
    } catch (err) {
      console.warn(`e2e: master key of ${userId} has an invalid self-signature — ignored:`, errText(err));
      return null;
    }
  }

  /** Does `masterKey` vouch for this device (D2)? Never throws. */
  private hasValidCrossSignature(
    userId: string,
    entry: { deviceId: string; curve25519Key: string; ed25519Key: string; masterSignature?: string | null },
    masterKey: string | null
  ): boolean {
    if (!masterKey) return false;
    const signature = entry.masterSignature;
    if (typeof signature !== 'string' || !E2E_SIGNATURE_B64_RE.test(signature)) return false;
    try {
      verify_ed25519(
        masterKey,
        e2eDeviceCrossCanonical(userId, entry.deviceId, entry.curve25519Key, entry.ed25519Key),
        signature
      );
      return true;
    } catch (err) {
      console.warn(`e2e: device ${entry.deviceId} of ${userId} carries an invalid cross-signature:`, errText(err));
      return false;
    }
  }

  /**
   * Bootstrap this account's cross-signing state (D5), run once per initialize:
   *
   * - no master key published → generate one, seal it, publish it, and
   *   cross-sign THIS device (the first device is trusted from the start);
   * - published and we hold the secret → make sure this device is signed;
   * - published and we do NOT hold the secret → register normally and stay
   *   UNSIGNED until another device approves us (D6). Never a failure.
   *
   * A published master key is NEVER silently replaced: that is an account
   * identity change and every peer would see a new safety number.
   */
  /**
   * Establish this device's relationship to the account's cross-signing key
   * (spec §14). The ordering of these cases is the whole security model:
   *
   *   the secret we hold  >  the key we pinned earlier  >  what the server says
   *
   * The server is untrusted storage. It must never be able to make us adopt a
   * master key we cannot prove, discard one we hold, or mint a replacement for
   * one we already pinned — each of those would silently re-root account trust.
   */
  private async bootstrapMasterKey(): Promise<void> {
    // Runs inside initialize(): every await below is followed by assertLive()
    // before the next handle use or write, like the rest of start-up.
    const sealed = await this.vault.getMasterSecret();
    this.assertLive();
    if (sealed && !this.masterKey) {
      try {
        this.masterKey = EngineMasterKey.fromSealed(sealed, this.vault.pickleKey());
      } catch (err) {
        // Pickle key lost/rotated — the sealed copy is gone for good. The
        // account key itself survives on whichever device still holds it.
        console.warn('e2e: master secret unreadable — this device can no longer approve devices:', errText(err));
        await this.vault.deleteMasterSecret();
      }
    }

    const res = await this.api.get(`/e2e/devices/me?deviceId=${encodeURIComponent(this.deviceId)}`);
    this.assertLive();
    const data = res.data.data as {
      devices?: E2EDeviceEntry[];
      masterKey?: string | null;
      masterSignature?: string | null;
      crossSigning?: boolean;
    };
    // A node that predates cross-signing simply omits these fields, which is
    // indistinguishable from "this account has no master key" — and acting on
    // that reading would mint a replacement key, resetting trust for every
    // peer. During a rolling deploy some nodes are always old, so bootstrap
    // only ever runs against a node that says it supports cross-signing.
    if (data.crossSigning !== true) {
      console.warn('e2e: server does not advertise cross-signing — deferring account key setup');
      return;
    }
    this.crossSigningSeen = true;
    // Sign OUR OWN keys, never the server's copy of them. We hold this device's
    // private halves, so there is no reason to take the server's word for the
    // public ones — and doing so would let a server collect a valid account
    // signature over an Olm identity it generated, which every peer who
    // compared the account safety number would then trust silently.
    const account = this.requireAccount();
    const own = {
      deviceId: this.deviceId,
      curve25519Key: account.curve25519Key(),
      ed25519Key: account.ed25519Key(),
      // the published signature, to be checked AGAINST our real keys below
      masterSignature: (data.devices ?? []).find((d) => d?.deviceId === this.deviceId)?.masterSignature,
    };
    const published = this.verifiedMasterKey(this.userId, data.masterKey, data.masterSignature);
    const pinned = await this.vault.getMasterIdentity(this.userId);
    this.assertLive();

    // ── A. We hold the secret: it is the account key, full stop. ──
    if (this.masterKey) {
      const mine = this.masterKey.publicKey();
      if (pinned?.masterKey !== mine) {
        await this.vault.putMasterIdentity(this.userId, { masterKey: mine, verified: true });
        this.assertLive();
      }
      if (!published) {
        // Server has none yet (fresh account, or it lost the row): publish ours.
        await this.publishMasterKey(this.masterKey, [own]);
        this.deviceListCache.delete(this.userId);
      } else if (published !== mine) {
        // A key we did not create is published under our account. Do NOT delete
        // our secret and do NOT adopt theirs — either would hand the account to
        // whoever produced it. Surface it and stop.
        this.masterKeyConflict = true;
        console.error('e2e: the account has a published master key this device did not create — refusing to adopt it');
      } else if (!this.hasValidCrossSignature(this.userId, own, mine)) {
        // We hold the key but this device is not signed by it (approved
        // elsewhere, or registered before cross-signing existed).
        await this.crossSignOwnDevice(this.masterKey, own);
        this.deviceListCache.delete(this.userId);
      }
      return;
    }

    // ── B. No secret, but we already know our account key. ──
    if (pinned) {
      if (published && published !== pinned.masterKey) {
        // Someone replaced the account key without us. Never adopt it silently:
        // adopting is exactly the "trust reset" a hostile server wants.
        this.masterKeyConflict = true;
        console.error('e2e: the published account master key differs from the pinned one');
      }
      // Either way this device stays unsigned until an existing device approves
      // it. Minting a replacement here would reset trust for every peer.
      return;
    }

    // ── C. No secret, no pin, but the account already has a key. ──
    if (published) {
      // Trust on first use for our OWN account — we cannot prove this key is
      // ours, so it is pinned UNVERIFIED and this device stays unsigned until
      // another device approves it. (Marking it verified here would let a
      // server-supplied key silently bless server-injected devices.)
      await this.vault.putMasterIdentity(this.userId, { masterKey: published, verified: false });
      return;
    }

    // ── D. Genuinely the first device on this account: mint the key. ──
    const master = new EngineMasterKey();
    this.masterKey = master;
    // Sealed BEFORE publishing: a crash between the two would otherwise publish
    // a key nobody holds, and it can never be replaced silently.
    await this.vault.putMasterSecret(master.seal(this.vault.pickleKey()));
    this.assertLive();
    try {
      await this.publishMasterKey(master, [own]);
    } catch (err) {
      // Refused for want of proof: the account publishes a key by now
      // (another device of it published its first key while this one was
      // starting), and a start carries no proof to replace it (spec §14.6,
      // §14.7). Nothing was written. Every other answer is handled as before.
      if (!isKeyChangeRefusal(err)) throw err;
      if (await this.yieldToPublishedMasterKey(master)) return;
      throw err;
    }
    // Published, then disposed: the sealed copy above makes the next start
    // take path A with this same key, so nothing is lost by stopping here.
    this.assertLive();
    await this.vault.putMasterIdentity(this.userId, { masterKey: master.publicKey(), verified: true });
    this.deviceListCache.delete(this.userId);
  }

  /**
   * Path D's publication was refused for want of proof: the account publishes
   * a key this start did not read. The key this start made was never
   * published, so nothing but this device holds it: it is let go (the sealed
   * copy, the only thing of it in the vault, deleted) and the device goes on
   * as one that found a published key (C): the key read again now is pinned
   * UNVERIFIED and the device waits for an approval like any new one, which
   * then hands it the account key. True when it let go.
   *
   * When the key read again does not verify, nothing changes: this device
   * keeps the key it made, unpublished, and the refusal stands, as before
   * (§14.7). When the read gets no answer the key is let go all the same and
   * nothing is pinned: the next start reads the account key and takes C (or,
   * for a key that does not verify, D again).
   */
  private async yieldToPublishedMasterKey(made: EngineMasterKey): Promise<boolean> {
    let published: string | null | undefined;
    try {
      const res = await this.api.get(`/e2e/devices/me?deviceId=${encodeURIComponent(this.deviceId)}`);
      this.assertLive();
      const data = res.data.data as { masterKey?: string | null; masterSignature?: string | null };
      published = this.verifiedMasterKey(this.userId, data.masterKey, data.masterSignature);
    } catch (err) {
      this.assertLive();
      console.warn('e2e: the published account key could not be read again after this start\'s key was refused:', errText(err));
      published = undefined;
    }
    if (published === null || published === made.publicKey()) return false;
    // The vault holds one sealed account key: delete it only while it is the
    // one this start made (spec §14.2, rule 1's one exception). Nothing else
    // installs a key during a start, so this is a guard, not a branch.
    if (this.masterKey !== made) return false;
    await this.vault.deleteMasterSecret();
    this.assertLive();
    if (this.masterKey === made) this.masterKey = null;
    made.free();
    if (published !== undefined) {
      await this.vault.putMasterIdentity(this.userId, { masterKey: published, verified: false });
      this.assertLive();
    }
    this.deviceListCache.delete(this.userId);
    return true;
  }

  /**
   * Deliberately start a new account identity (spec §14.4 recovery).
   *
   * The only way out when no device holds the account key any more — a
   * single-device reinstall, a lost keychain, or a published key this device
   * cannot prove. Minting is safe HERE precisely because the user asked for
   * it: the danger the bootstrap guards against is a SERVER provoking a mint.
   * Peers see the account safety number change, which is the honest signal.
   *
   * The server replaces an account's key, and deletes its backup, only with
   * the account password or a sign-in made minutes ago (spec §14.6, §15.5):
   * `password`, typed in the reset's confirmation, goes into those two request
   * bodies and nowhere else (never onto this service, the vault or a log line).
   */
  async resetAccountIdentity(password: string): Promise<void> {
    return this.enqueue(async () => {
      const account = this.requireAccount();
      // Re-publish rather than replace when this device still holds the account
      // key: it restores the account with NO safety-number change, so nobody
      // has to re-verify. Minting here would throw away a working identity to
      // fix a server-side edit.
      const held = this.masterKey;
      const master = held ?? new EngineMasterKey();
      // Publish BEFORE overwriting what this device holds. The mint path seals
      // first (there is nothing to lose and an unpublished key self-heals on
      // the next launch); a reset can be replacing a WORKING key, so a failed
      // publish must leave the device exactly as it was rather than destroying
      // the key it still had. If the publish lands and the seal below fails,
      // the account is in the "published key we do not hold" state — which is
      // visible, and which this very action can clear.
      await this.publishMasterKey(master, [
        {
          deviceId: this.deviceId,
          curve25519Key: account.curve25519Key(),
          ed25519Key: account.ed25519Key(),
        },
      ], password);
      if (!held) {
        try {
          await this.vault.putMasterSecret(master.seal(this.vault.pickleKey()));
        } catch (err) {
          // Published but not sealed: the account now advertises a key this
          // device cannot use. Say so rather than carrying on with the old one.
          master.free();
          this.masterKeyConflict = true;
          throw err;
        }
        this.masterKey?.free();
        this.masterKey = master;
      }
      await this.vault.putMasterIdentity(this.userId, { masterKey: master.publicKey(), verified: true });
      this.masterKeyConflict = false;
      if (!held) {
        // The message-key backups were sealed under a subkey of the old key:
        // the server drops them in the transaction that replaced it, so no
        // request of its own is sent for them (DELETE /e2e/message-keys).
        // The old backup decrypts to a key this account no longer publishes,
        // so restoring from it could only ever fail. Leaving it would hand the
        // user a recovery key that looks like a way back and is not. Deleting
        // a stored backup asks the same password.
        const proof: E2EKeyChangeProof = { password };
        await this.api.delete('/e2e/backup', { data: proof }).catch((err) => {
          console.warn('e2e: could not drop the superseded key backup:', errText(err));
        });
      }
      this.deviceListCache.delete(this.userId);
      await this.fetchDeviceList(this.userId, true);
    });
  }

  /**
   * Publish (or re-publish) our master key, optionally signing devices with it.
   * `password` only from the reset's confirmation: the server replaces a key
   * other than the one it holds only with it (or a sign-in made minutes ago),
   * and the publications of the start send the body they always sent.
   */
  private async publishMasterKey(
    master: EngineMasterKey,
    devices: Array<{ deviceId: string; curve25519Key: string; ed25519Key: string }>,
    password?: string
  ): Promise<void> {
    const masterKey = master.publicKey();
    const deviceSignatures = devices.map((device) => ({
      deviceId: device.deviceId,
      signature: master.sign(
        e2eDeviceCrossCanonical(this.userId, device.deviceId, device.curve25519Key, device.ed25519Key)
      ),
    }));
    const body: E2EMasterKeyPublication = {
      masterKey,
      masterSignature: master.sign(e2eMasterCanonical(this.userId, masterKey)),
      ...(deviceSignatures.length > 0 && { deviceSignatures }),
      ...(password !== undefined && { password }),
    };
    await this.api.put('/e2e/master-key', body);
  }

  private async crossSignOwnDevice(
    master: EngineMasterKey,
    device: { deviceId: string; curve25519Key: string; ed25519Key: string }
  ): Promise<void> {
    await this.api.post(`/e2e/devices/${encodeURIComponent(device.deviceId)}/signature`, {
      signature: master.sign(
        e2eDeviceCrossCanonical(this.userId, device.deviceId, device.curve25519Key, device.ed25519Key)
      ),
    });
  }

  /**
   * Pin OUR OWN account master key. Holding the secret is proof the key is
   * ours, so that case always (re)pins; without the secret a differing key is
   * left unpinned, and fetchDeviceList then raises E2EIdentityChangedError —
   * the same honest signal peers get.
   */

  /**
   * Approve another device of THIS account (D6): cross-sign it, publish the
   * signature, then hand it the master secret over the pairwise Olm channel so
   * it can approve future devices in turn. The secret is encrypted end-to-end
   * between our two devices — the server only ever relays an olm1 envelope.
   */
  async approveDevice(deviceId: string, expectedLinkingCode?: string): Promise<void> {
    if (deviceId === this.deviceId) throw new Error('This device is already approved');
    if (!E2E_DEVICE_ID_RE.test(deviceId)) throw new Error('Invalid device id');
    return this.enqueue(async () => {
      const master = this.masterKey;
      if (!master) throw new Error('This device does not hold the account key and cannot approve devices');

      const list = await this.fetchDeviceList(this.userId, true);
      const target = list.devices.find((d) => d.deviceId === deviceId);
      if (!target) throw new Error(`Unknown device ${deviceId}`);

      // The typed code authenticated a device by its KEYS; everything after
      // travels by device id. Those are two different questions to the server,
      // and it may answer the second one differently: same id, attacker keys,
      // valid self-signature. Then the master secret below is sealed to the
      // attacker's curve25519 and cross-signed under the account key, and the
      // code the user carefully compared bound nothing at all.
      //
      // Recomputing here is what makes the code load-bearing rather than
      // decorative — it is checked against the very entry the secret is about
      // to be sealed to.
      if (expectedLinkingCode !== undefined) {
        let actual: string;
        try {
          actual = linkingCode(this.userId, deviceId, target.curve25519Key, target.ed25519Key);
        } catch {
          throw new E2ELinkingKeysChangedError();
        }
        if (actual.replace(/-/g, '') !== expectedLinkingCode.replace(/[\s-]/g, '').toUpperCase()) {
          throw new E2ELinkingKeysChangedError();
        }
      }

      // Order matters: queue the secret FIRST, publish the signature second.
      // The reverse leaves a device that everyone treats as fully trusted but
      // which never received the key — and the approve button disappears with
      // it, because approval is offered only for unsigned devices. Failing
      // before the signature just means the user retries.
      // The payload is assembled inside the engine: the private half never
      // becomes a JS string (spec §3, §14.4).
      const olm = await this.ensureOlmSession(this.userId, deviceId);
      const { messageType, body } = olm.encryptMasterSecret(master) as { messageType: 0 | 1; body: string };
      await this.persistOlmSession(this.userId, deviceId, olm);
      await this.api.post('/e2e/master-transfers', {
        deviceId: this.deviceId,
        transfers: [{ recipientDeviceId: deviceId, body: buildE2EEnvelope(messageType, body) }],
      });

      await this.crossSignOwnDevice(master, target);

      // The device is trusted from now on — re-read so the local warning state
      // drops it (a cross-signed device is acknowledged automatically, D8).
      this.deviceListCache.delete(this.userId);
      await this.fetchDeviceList(this.userId, true);
    });
  }

  /**
   * Claim this device's pending master-secret transfers (D6). Returns true when
   * one was accepted — after which this device can approve others.
   */
  async claimMasterTransfers(): Promise<boolean> {
    const imported = await this.enqueue(() => this.claimMasterTransfersUnqueued());
    if (imported) {
      // Linking is the PRIMARY way a device joins an account, so it has to pull
      // history the same way recovery does. Without this, message-key backup
      // only ever worked for someone who had lost every device — the rarer
      // path — and a freshly linked one showed empty conversations. After the
      // queued part: the pull takes the queue one page at a time.
      try {
        await this.restoreMessageKeys();
      } catch (err) {
        console.warn('e2e: linked device has the account key but not its history yet:', errText(err));
      }
    }
    return imported;
  }

  /**
   * Callers must already hold the serial queue (this advances Olm state).
   * Leaves masterTransfersPending set when it fails before it has gone
   * through the mailbox (the transfers there then wait, unread). A transfer
   * it read and could not import stays on the server for the next claim, as
   * it always did, and does not hold the fallback key back: one rotation
   * keeps the key before it, and the next comes a day later at the soonest.
   */
  private async claimMasterTransfersUnqueued(): Promise<boolean> {
    this.masterTransfersPending = true;
    const settled = <T>(value: T): T => {
      this.masterTransfersPending = false;
      return value;
    };
    if (this.masterKey) return settled(false); // already approved — nothing to import

    // Learn the expected key BEFORE reading the mailbox. Reading is harmless
    // now that it no longer deletes, but a failure here would still waste the
    // round trip — and the ordering keeps the "never import a secret we cannot
    // check against the published key" rule impossible to get wrong.
    // Check the payload against what the account PUBLISHES, not against what
    // this device pinned. They differ exactly when a sibling has just run the
    // §14.4 reset — the sanctioned recovery — and using the stale pin there
    // would reject the very approval meant to rescue this device, then delete
    // it as unusable. Holding the secret is what proves the key, and the
    // engine still checks the payload derives to this exact key.
    const list = await this.fetchDeviceList(this.userId, true);
    const published = this.servedOwnMasterKey ?? list.masterKey;
    if (!published) {
      console.warn('e2e: this account publishes no master key — leaving any transfer for later');
      return settled(false);
    }

    const res = await this.api.get(`/e2e/master-transfers?deviceId=${encodeURIComponent(this.deviceId)}`);
    const transfers = (res.data.data as { transfers?: unknown[] }).transfers;
    if (!Array.isArray(transfers) || transfers.length === 0) return settled(false);

    // Rows are deleted only once they have been dealt with. A read that
    // consumed them would make every transient failure permanent: the device
    // is already cross-signed by then, so it looks approved to everyone, the
    // approve button is gone, and nothing would ever hand it the key again.
    const done: string[] = [];
    let imported = false;
    for (const transfer of transfers) {
      const id = (transfer as { id?: unknown }).id;
      try {
        if (await this.importMasterTransfer(transfer as Record<string, unknown>, published)) {
          if (typeof id === 'string') done.push(id);
          imported = true;
          break;
        }
      } catch (err) {
        // Only drop a row we can be sure will never work. Dropping on ANY
        // failure would put the stranding back exactly where it was, with the
        // client doing the deleting instead of the server: the device is
        // already cross-signed by this point, so a row discarded over a lookup
        // or network hiccup leaves it trusted by every peer, holding no key,
        // and no longer offered for approval. A kept row costs nothing — the
        // mailbox is capped per device and swept.
        if (typeof id === 'string' && err instanceof E2EUnusableTransferError) done.push(id);
        console.warn('e2e: master-secret transfer not imported:', errText(err));
      }
    }
    if (done.length > 0) {
      await this.api
        .post('/e2e/master-transfers/ack', { deviceId: this.deviceId, ids: done })
        .catch((err) => {
          // Harmless: the rows stay until the next claim or the sweep, and
          // re-importing the same secret is idempotent.
          console.warn('e2e: could not clear claimed master transfers:', errText(err));
        });
    }
    this.masterTransfersPending = false;
    return imported;
  }

  private async importMasterTransfer(
    transfer: Record<string, unknown>,
    publishedMasterKey: string
  ): Promise<boolean> {
    const senderDeviceId = transfer.senderDeviceId;
    if (
      typeof senderDeviceId !== 'string' ||
      !E2E_DEVICE_ID_RE.test(senderDeviceId) ||
      typeof transfer.body !== 'string'
    ) {
      throw new E2EUnusableTransferError('malformed master-secret transfer');
    }
    if (senderDeviceId === this.deviceId) {
      throw new E2EUnusableTransferError('master-secret transfer attributed to this device');
    }
    const envelope = parseE2EEnvelope(transfer.body);
    if (!envelope || envelope.e !== E2E_ENGINE_OLM1) {
      throw new E2EUnusableTransferError('master-secret transfer body is not an olm1 envelope');
    }

    // Authenticated by the sending device's pinned identity, exactly like a key
    // share: only a device of this account can produce readable ciphertext.
    let identity = await this.vault.getIdentity(this.userId, senderDeviceId);
    if (!identity) {
      await this.fetchDeviceList(this.userId, true);
      identity = await this.vault.getIdentity(this.userId, senderDeviceId);
    }
    if (!identity) throw new Error(`unknown sender device ${senderDeviceId}`);

    // Decrypted inside the engine, which also enforces that the secret derives
    // to the published account key — JS never sees the private half and cannot
    // skip the check.
    //
    // Everything from here on is past the point of no return: decrypting
    // advances the Olm ratchet, so this row can never be read again whether we
    // succeed or not. That — not "an error happened" — is what makes it safe
    // to drop.
    let master: EngineMasterKey | null;
    try {
      master = await this.olmDecryptMasterSecret(senderDeviceId, envelope, publishedMasterKey);
    } catch (err) {
      throw new E2EUnusableTransferError(errText(err));
    }
    if (!master) throw new Error('no Olm session for this master-secret transfer');

    try {
      await this.vault.putMasterSecret(master.seal(this.vault.pickleKey()));
    } catch (err) {
      master.free();
      throw new E2EUnusableTransferError(errText(err));
    }
    this.masterKey?.free();
    this.masterKey = master;
    await this.notePullDue(master);
    // We hold the secret now, which is the strongest proof there is that this
    // is the account key — stronger than the pin it may be replacing. Without
    // this, a device rescued by the §14.4 reset would keep the superseded pin
    // and report a conflict against the key it is itself holding.
    const mine = master.publicKey();
    const pinned = await this.vault.getMasterIdentity(this.userId);
    if (pinned?.masterKey !== mine || !pinned.verified) {
      await this.vault.putMasterIdentity(this.userId, { masterKey: mine, verified: true });
    }
    this.masterKeyConflict = false;
    this.deviceListCache.delete(this.userId);
    return true;
  }

  // ─── Encrypted key backup (spec §15) ──────────────────────────────────────

  /** Does this account have a backup, and when was it last written? */
  async keyBackupInfo(): Promise<E2EKeyBackupState> {
    const res = await this.api.get('/e2e/backup');
    const data = res.data.data as { exists?: boolean; updatedAt?: string | null };
    return { exists: data.exists === true, updatedAt: data.updatedAt ?? null };
  }

  /**
   * The backup as the server holds it: its blob (`null` for none) and its
   * state. The blob is what tells two backups apart: each is sealed under a
   * fresh nonce, so no two writes store the same string. The deadline is a
   * signal of the request's own: a request with a signal is never joined to
   * another one in flight (services/api.ts), so nothing can widen it.
   */
  private async readKeyBackup(): Promise<KeyBackupRead> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.keyBackupReadTimeoutMs);
    try {
      const res = await this.api.get('/e2e/backup', { signal: deadline.signal });
      const data = res.data.data as { exists?: boolean; blob?: unknown; updatedAt?: string | null };
      const exists = data.exists === true;
      if (exists && typeof data.blob !== 'string') {
        throw new Error('The server answered the key backup read without its blob');
      }
      return {
        blob: exists ? (data.blob as string) : null,
        state: { exists, updatedAt: data.updatedAt ?? null },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** This device's key backup writes as the vault holds them (spec §15.7), read into their shape. */
  private async keyBackupWrites(vault: E2EVault = this.vault): Promise<KeyBackupWrites> {
    return keyBackupWritesFrom(await vault.getKeyBackupWrites());
  }

  /** Stores the writes as one fenced write; a failure is logged, and the next check judges again. */
  private async storeKeyBackupWrites(writes: KeyBackupWrites, what: string): Promise<void> {
    try {
      await this.vault.putKeyBackupWrites(writes);
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      console.warn(`e2e: ${what} could not be recorded:`, errText(err));
    }
  }

  /**
   * A blob this device sealed in a write that was never confirmed: that write
   * landed after this device stopped waiting, and its key was never shown. The
   * blob confirmed in this session is never one, even when its confirmation
   * could not be stored.
   */
  private isOwnUnconfirmedLanding(writes: KeyBackupWrites, digest: string | null): boolean {
    return digest !== null && digest !== this.keyBackupConfirmedThisSession && writes.unconfirmed.includes(digest);
  }

  /**
   * Judge what the server holds (spec §15.7). A blob of this device's own
   * unconfirmed writes is 'changed' whatever happened since. With a record:
   * the baseline is 'unchanged' (the first check to find it starts the settle
   * window, a time read from the record that is ahead of the clock starts it
   * again, and one made a full window later clears the record: 'settled'); the
   * blob whose key this device showed last ends a record left behind by a
   * confirmation that could not be stored (nothing to warn about); no backup
   * where there was one is 'changed'; anything else is 'elsewhere'. Without a
   * record there is nothing else to say.
   */
  private async judgeKeyBackupWrites(writes: KeyBackupWrites, found: KeyBackupRead): Promise<E2EKeyBackupWriteCheck | null> {
    const digest = backupDigest(found.blob);
    const pending = writes.pending;
    const firstSetup = pending?.baseline === null;
    if (this.isOwnUnconfirmedLanding(writes, digest)) return { outcome: 'changed', firstSetup, stored: found.state };
    if (!pending) return null;
    // a record this code never wrote: no backup can match it, so ask for a new key
    if (pending.baseline === UNREADABLE_BASELINE) return { outcome: 'changed', firstSetup, stored: found.state };
    if (digest === pending.baseline) {
      const now = Date.now();
      const at = pending.checkedAt;
      if (at === undefined || !Number.isFinite(at) || at > now) {
        await this.storeKeyBackupWrites(
          { ...writes, pending: { baseline: pending.baseline, checkedAt: now } },
          'the time of a key backup check'
        );
        return { outcome: 'unchanged', firstSetup, stored: found.state };
      }
      if (isYoungerThan(at, KEY_BACKUP_WRITE_SETTLE_MS)) return { outcome: 'unchanged', firstSetup, stored: found.state };
      await this.storeKeyBackupWrites(withoutPending(writes), 'the end of a settled key backup write');
      return { outcome: 'settled', firstSetup, stored: found.state };
    }
    const confirmed = this.keyBackupConfirmedThisSession ?? writes.confirmed;
    if (digest !== null && digest === confirmed) {
      // the confirmation the vault missed, stored now: the record goes, the blob
      // leaves the list and is the confirmed one, so no later check reads it as a landing
      await this.storeKeyBackupWrites(
        { unconfirmed: writes.unconfirmed.filter((d) => d !== digest), confirmed: digest },
        'the end of a confirmed key backup write'
      );
      return null;
    }
    return { outcome: digest === null ? 'changed' : 'elsewhere', firstSetup, stored: found.state };
  }

  /** Recovery is off: nothing is pending against the backup any more. */
  private async forgetPendingKeyBackupWrite(): Promise<void> {
    try {
      const writes = await this.keyBackupWrites();
      if (writes.pending) await this.vault.putKeyBackupWrites(withoutPending(writes));
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      // the next check judges the record again
      console.warn('e2e: the record of a key backup write could not be cleared:', errText(err));
    }
  }

  /**
   * Back the account key up under a fresh recovery key, and return that key —
   * ONCE. It is never stored, never sent, and cannot be re-derived: the whole
   * point is that the server holds a blob it has no way to open.
   *
   * Only a device that holds the account key can do this, which is what stops
   * an attacker with a session token from minting a backup of a key nobody has.
   *
   * A write that gets no usable answer (no response, a 5xx) may have replaced
   * the backup all the same (spec §15.7). Before it leaves, the vault records
   * it (the baseline it is judged against) and the digest of its blob; the
   * backup is read again after a lost answer, and the key is returned only
   * when the server holds exactly the blob sealed for it, which confirms that
   * blob and clears the record. Anything else throws
   * E2EKeyBackupUnconfirmedError and keeps both. A refusal (4xx) propagates as
   * itself, the vault as it was.
   *
   * The server replaces a stored backup with another only with the account
   * password or a sign-in made minutes ago (spec §15.5): `password`, typed in
   * the panel's confirmation, goes into the write's body and nowhere else
   * (never into the vault's record of the write, never into a log line). A
   * first backup needs none; one refused for want of it is the 403
   * KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE, a refusal like any other.
   */
  async createKeyBackup(password?: string): Promise<string> {
    return this.enqueue(async () => {
      const master = this.masterKey;
      if (!master) throw new E2EKeyBackupUnavailableError('This device does not hold the account key');
      // Mirror of the restore-side rule (§15.4): back up only a key the account
      // actually publishes. Holding one is not the same as it being live — a
      // bootstrap that minted a key and then failed to publish it would
      // otherwise have the user write down a recovery key for an identity that
      // never existed, and only find out when they came to use it.
      const list = await this.fetchDeviceList(this.userId, true);
      const published = this.servedOwnMasterKey ?? list.masterKey;
      if (published && published !== master.publicKey()) {
        throw new E2EKeyBackupUnavailableError('This account publishes a different key — resolve that before backing up');
      }
      // A write not confirmed before this one keeps its baseline: what the
      // server holds now may be a backup no key shown to the person opens.
      // Otherwise the baseline is what it holds now. A failed read sends nothing.
      const writes = await this.keyBackupWrites();
      const baseline = writes.pending ? writes.pending.baseline : backupDigest((await this.readKeyBackup()).blob);
      const firstSetup = baseline === null;
      const recoveryKey = generateRecoveryKey();
      // Sealed in the engine: the private half never becomes a JS string, and
      // neither does the recovery key beyond the one we hand back to be shown.
      const blob = master.sealForBackup(recoveryKey);
      const sealed = sha256Hex(blob);
      // Recorded BEFORE the write leaves, in one fenced write: the record, with
      // no check time since this write may land later, and the digest of this
      // blob among those sealed and never confirmed. A write taken after this
      // device stopped waiting (an answer lost, the session ended, the page
      // closed) is still judged, and recognised, at every later check. A record
      // that cannot be written sends nothing.
      const attempt: KeyBackupWrites = { ...writes, pending: { baseline }, unconfirmed: withUnconfirmed(writes, sealed) };
      await this.vault.putKeyBackupWrites(attempt);
      try {
        const body: E2EKeyBackupWrite = { blob, ...(password !== undefined && { password }) };
        await this.api.put('/e2e/backup', body);
      } catch (err) {
        if (isE2ESessionEnded(err)) throw err;
        if (!writeOutcomeUnknown(err)) {
          // Refused before anything was stored: this blob can never land
          await this.storeKeyBackupWrites(writes, 'the state before a refused key backup write');
          throw err;
        }
        console.warn('e2e: the key backup write got no answer, reading the backup again:', errText(err));
        let found: KeyBackupRead;
        try {
          found = await this.readKeyBackup();
        } catch (readErr) {
          if (isE2ESessionEnded(readErr)) throw readErr;
          console.warn('e2e: the key backup could not be read after its write:', errText(readErr));
          throw new E2EKeyBackupUnconfirmedError('unknown', firstSetup, null);
        }
        // The sealed string itself is the proof that the recovery key opens
        // what is stored: no other write holds it.
        if (found.blob !== blob) {
          const check = await this.judgeKeyBackupWrites(attempt, found);
          // the record has no check time yet, so this check cannot settle it
          const outcome = check === null || check.outcome === 'settled' ? 'unchanged' : check.outcome;
          throw new E2EKeyBackupUnconfirmedError(outcome, firstSetup, found.state);
        }
      }
      // A key is shown for the stored backup: this blob is confirmed and
      // nothing is pending. Kept in memory too, so that a confirmation the
      // vault could not store raises no alarm in this session.
      this.keyBackupConfirmedThisSession = sealed;
      await this.storeKeyBackupWrites(
        { unconfirmed: attempt.unconfirmed.filter((d) => d !== sealed), confirmed: sealed },
        'the confirmation of a key backup write'
      );
      return recoveryKey;
    });
  }

  /**
   * Judge this device's key backup writes (spec §15.7): when the account
   * recovery panel opens, and on "Check again". `null` when there is nothing
   * to say. Nothing pending and nothing sealed answers off the queue with one
   * vault read and no request, so a panel that opens never waits behind a
   * write, a backup pass or a claim run; only the blobs sealed and never
   * confirmed are a read and a comparison, off the queue too; a record is
   * judged on the queue. A read that fails is the 'unknown' outcome when a
   * record is pending; with none it rejects, since the check found nothing out.
   */
  async resolveKeyBackupWrite(): Promise<E2EKeyBackupWriteCheck | null> {
    const known = await this.keyBackupWrites(this.liveVault);
    if (!known.pending && known.unconfirmed.length === 0) return null;
    if (!known.pending) {
      const found = await this.readKeyBackup();
      return this.isOwnUnconfirmedLanding(known, backupDigest(found.blob))
        ? { outcome: 'changed', firstSetup: false, stored: found.state }
        : null;
    }
    return this.enqueue(async () => {
      const writes = await this.keyBackupWrites();
      let found: KeyBackupRead;
      try {
        found = await this.readKeyBackup();
      } catch (err) {
        // the record went while this waited: no record, no answer
        if (isE2ESessionEnded(err) || !writes.pending) throw err;
        console.warn('e2e: the key backup could not be read to judge a write not confirmed:', errText(err));
        return { outcome: 'unknown', firstSetup: writes.pending.baseline === null, stored: null };
      }
      return this.judgeKeyBackupWrites(writes, found);
    });
  }

  /**
   * The person dismissed the notice of a write not confirmed (spec §15.7):
   * the record goes and nothing else. The digests stay, so a blob of this
   * device's own is still recognised. Errors propagate: the notice stays.
   */
  async dismissKeyBackupWrite(): Promise<void> {
    await this.enqueue(async () => {
      const writes = await this.keyBackupWrites();
      if (writes.pending) await this.vault.putKeyBackupWrites(withoutPending(writes));
    });
  }

  /**
   * Forget the backup. The recovery key that opened it becomes useless, and
   * nothing is pending against it any more: the record of a write not
   * confirmed goes with it. The digests of blobs sealed and never confirmed
   * stay, so that one landing after this is still recognised.
   *
   * The server deletes a stored backup only with the account password or a
   * sign-in made minutes ago (spec §15.5): `password`, typed in the panel's
   * confirmation, goes into this one request's body and nowhere else.
   */
  async deleteKeyBackup(password: string): Promise<void> {
    await this.enqueue(async () => {
      const proof: E2EKeyChangeProof = { password };
      await this.api.delete('/e2e/backup', { data: proof });
      await this.forgetPendingKeyBackupWrite();
    });
  }

  /**
   * Recover the account key from backup instead of starting a new identity
   * (§14.4's other exit). On success this device holds the account key, is
   * cross-signed by it, and can approve the user's other devices — no peer
   * sees a safety-number change, because the identity never changed.
   */
  async restoreKeyBackup(recoveryKey: string): Promise<void> {
    // Checked before the request: a typo should say "that is not your recovery
    // key", not "decryption failed" after a round trip.
    if (!isRecoveryKeyWellFormed(recoveryKey)) throw new E2ERecoveryKeyFormatError();
    await this.enqueue(async () => {
      const account = this.requireAccount();
      const res = await this.api.get('/e2e/backup');
      const data = res.data.data as { exists?: boolean; blob?: string | null };
      if (data.exists !== true || typeof data.blob !== 'string') {
        throw new Error('This account has no key backup');
      }

      // Judge the blob against what the account PUBLISHES, exactly as an
      // incoming device approval is judged: a server that substituted a blob of
      // its own making must not be able to have us install the key inside it.
      const list = await this.fetchDeviceList(this.userId, true);
      const published = this.servedOwnMasterKey ?? list.masterKey;
      if (!published) throw new Error('This account publishes no master key to restore');

      const master = openMasterKeyBackup(data.blob, recoveryKey, published);
      await this.vault.putMasterSecret(master.seal(this.vault.pickleKey()));
      this.masterKey?.free();
      this.masterKey = master;
      await this.notePullDue(master);
      // Holding the secret proves the key, so the pin becomes verified.
      await this.vault.putMasterIdentity(this.userId, { masterKey: master.publicKey(), verified: true });
      this.masterKeyConflict = false;

      // This device is almost certainly unsigned — that is why it needed
      // recovering — so sign it now rather than leaving every peer warning.
      await this.crossSignOwnDevice(master, {
        deviceId: this.deviceId,
        curve25519Key: account.curve25519Key(),
        ed25519Key: account.ed25519Key(),
      });
      this.deviceListCache.delete(this.userId);
      await this.fetchDeviceList(this.userId, true);
    });

    // Recovering the identity without the history leaves the user staring at
    // empty conversations: the account is back and everything in it is still
    // unreadable. Not fatal if it fails — the identity IS recovered, and the
    // next start goes on from where the pull stopped (resumeHistoryPull).
    try {
      await this.restoreMessageKeys();
    } catch (err) {
      console.warn('e2e: recovered the account key but not its history yet:', errText(err));
    }
  }

  // ─── Device linking (spec §17) ────────────────────────────────────────────

  /**
   * The code THIS device shows so another one can approve it.
   *
   * Derived from this device's own published keys, so it is stable, carries no
   * secret, and is worth nothing to anyone who reads it over the user's
   * shoulder — approving still requires the other device to hold the account
   * key and its user to confirm.
   */
  linkingCode(): string {
    const account = this.requireAccount();
    return linkingCode(this.userId, this.deviceId, account.curve25519Key(), account.ed25519Key());
  }

  /**
   * Find the device a linking code names, so it can be approved.
   *
   * The code is recomputed from the keys the SERVER served for each device.
   * That is what makes this safer than picking from a list: a device the server
   * injected has keys of its own, so it produces a different code and cannot be
   * reached by a user typing what their new device is showing.
   */
  async findLinkableDevice(
    code: string
  ): Promise<{ deviceId: string; createdAt: string; linkingCode: string } | null> {
    const normalized = code.replace(/[\s-]/g, '').toUpperCase();
    const own = await this.listOwnDevices();
    const matches: Array<{ deviceId: string; createdAt: string; linkingCode: string }> = [];
    for (const device of own.devices) {
      // Already vouched for: there is nothing to link, and offering it would
      // invite a second approval of a device that is already trusted.
      if (device.crossSigned) continue;
      if (device.deviceId === this.deviceId) continue;
      let candidate: string;
      try {
        candidate = linkingCode(this.userId, device.deviceId, device.curve25519Key, device.ed25519Key);
      } catch {
        continue; // malformed keys cannot be linked to
      }
      if (candidate.replace(/-/g, '') === normalized) {
        // Carry the code forward, not just the id. The id is what the server
        // will be asked about again at approval time, and it is free to answer
        // with different keys — so the id alone binds nothing.
        matches.push({
          deviceId: device.deviceId,
          createdAt: device.createdAt,
          linkingCode: candidate,
        });
      }
    }
    // Never take the first of several: the server chooses the order, so
    // "first match" would let it put its own device ahead of the real one.
    if (matches.length > 1) throw new E2ELinkingCodeAmbiguousError();
    return matches[0] ?? null;
  }

  // ─── Message-key backup (spec §16) ────────────────────────────────────────
  //
  // Without this, a device that joins the account later reads nothing that was
  // sent before it existed — and once DMs are always encrypted there is no
  // plaintext history to fall back on. Session keys are sealed under a subkey
  // of the account master key, so exactly the devices that can read new
  // messages can read old ones, and the recovery key already restores both.

  /**
   * Back up the session keys this device holds that the account has not stored
   * yet. Safe to call often: what is already uploaded is remembered locally,
   * so a steady state costs nothing.
   */
  async backupMessageKeys(): Promise<number> {
    this.assertLive();
    // The check runs off the queue and costs two reads; this runs at every
    // start, and nothing pending is the common case, which must not hold up
    // the first send or decrypt behind it.
    if (!this.masterKey) return 0;
    if ((await this.sessionsPendingBackup()).length === 0) return 0;
    // The pass itself is on the queue: it holds the master key across vault
    // reads and uploads, and the queue is what keeps a dispose, or a
    // master-key replacement (restore, reset, transfer), from freeing that key
    // under it.
    return this.enqueue(() => this.backupMessageKeysUnqueued());
  }

  /** Session records not uploaded yet: two reads (one transaction each), through liveVault for the check off the queue. */
  private async sessionsPendingBackup(): Promise<InboundGroupSessionRecord[]> {
    const [records, uploaded] = await Promise.all([
      this.liveVault.listInboundGroupSessions(),
      this.liveVault.getBackedUpSessionIds(),
    ]);
    const done = new Set(uploaded);
    return records.filter((r) => !done.has(r.sessionId));
  }

  private async backupMessageKeysUnqueued(): Promise<number> {
    const master = this.masterKey;
    if (!master) return 0; // only a device holding the account key can seal

    // read again on the queue: what the check saw may have changed meanwhile
    const pending = await this.sessionsPendingBackup();
    if (pending.length === 0) return 0;

    let stored = 0;
    for (let i = 0; i < pending.length; i += E2E_LIMITS.MESSAGE_KEY_BATCH_MAX) {
      const batch = pending.slice(i, i + E2E_LIMITS.MESSAGE_KEY_BATCH_MAX);
      const keys: Array<{ conversationId: string; sessionId: string; blob: string; firstKnownIndex: number }> = [];
      for (const record of batch) {
        const loaded = await this.loadInbound(record.sessionId);
        if (!loaded) continue;
        // Exported at the FIRST known index: a restoring device must be able to
        // read the whole session, not just from wherever this device joined it.
        // WHO sent the session travels inside the ciphertext, not as a column:
        // the restoring device needs it to attribute the session correctly (a
        // session restored as our own cannot decrypt a peer's messages), and
        // the server has no business learning it.
        const payload = JSON.stringify({
          k: loaded.session.exportAtFirstKnownIndex(),
          u: record.senderUserId,
          d: record.senderDeviceId,
        });
        keys.push({
          conversationId: record.conversationId,
          sessionId: record.sessionId,
          blob: master.sealSessionKey(payload, `${record.conversationId}|${record.sessionId}`),
          // Sent in the clear so the SERVER can refuse a key that would move
          // the session forwards: a device that joined late holds less of it,
          // and overwriting an earlier device's key would destroy the messages
          // in between.
          firstKnownIndex: loaded.session.firstKnownIndex(),
        });
      }
      if (keys.length === 0) continue;
      await this.api.post('/e2e/message-keys', { keys });
      await this.vault.addBackedUpSessionIds(keys.map((k) => k.sessionId));
      stored += keys.length;
    }
    return stored;
  }

  /**
   * Pull every backed-up session key and import what this device is missing.
   * Run after linking or recovery — it is what turns a blank new device into
   * one that shows the account's history.
   *
   * One page per step of the serial queue. Each step holds the account key
   * across its request and its imports, and the queue keeps a master-key
   * replacement (only another restore: a reset keeps a key the device holds)
   * or a dispose from freeing that key under it; between two steps the queue
   * serves whatever else waits (a send, a decrypt, a call signal), so a long
   * history does not hold them up. A step that finds the key replaced since
   * the pull began stops the pull: the replacement brought its own
   * (restoreKeyBackup), and the old key opens nothing the account publishes
   * any more.
   *
   * A pull that does not reach its end (the app closed, a dispose, a failed
   * request) resumes at the next start where it stopped (resumeHistoryPull):
   * before each page request the vault records the account key it reads
   * under, that page's cursor and the number of page requests made so far,
   * this one included (`history_pull`); the record is dropped at the end. The
   * count carries across starts, so MAX_RESTORE_PAGES bounds every request
   * the pull makes, however many starts it spans and whatever fails: once it
   * is reached the record is dropped and the pull stops for good. A newer
   * pull supersedes a running one: it reads the history from its own start,
   * and owns that record from then on.
   */
  async restoreMessageKeys(): Promise<number> {
    return this.pullHistory(null);
  }

  /** restoreMessageKeys, from the start or (resume) from where an earlier pull stopped. */
  private async pullHistory(resume: HistoryPullMarker | null): Promise<number> {
    const pull = ++this.historyPull;
    let master: EngineMasterKey | null = null;
    let cursor: string | null = resume?.cursor ?? null;
    // page requests this pull has made, across starts: the cap bounds them all
    let requested = resume && Number.isInteger(resume.pages) && resume.pages > 0 ? resume.pages : 0;
    let imported = 0;
    for (let first = true; ; first = false) {
      const step = await this.enqueue(async () => {
        if (pull !== this.historyPull) return null; // a newer pull reads it all
        if (first) {
          master = this.masterKey;
          if (resume && master?.publicKey() !== resume.masterKey) {
            // left by a pull under another account key: nothing this one reads
            await this.vault.deleteHistoryPull();
            return null;
          }
        } else if (this.masterKey !== master) {
          console.debug('e2e: the account key was replaced during the history pull; the pull stops here');
          return null;
        }
        const key = master;
        if (!key) throw new Error('This device does not hold the account key');
        if (requested >= MAX_RESTORE_PAGES) {
          console.warn(`e2e: the history pull asked for ${MAX_RESTORE_PAGES} pages without reaching the end; it stops for good`);
          await this.vault.deleteHistoryPull();
          return null;
        }
        // Counted before it is sent: a page that fails, or a start that ends
        // here, leaves this page for the next start to ask for once more, and
        // no start or failure takes the pull past the cap.
        await this.vault.putHistoryPull({ masterKey: key.publicKey(), cursor, pages: requested + 1 });
        requested += 1;
        const result = await this.restoreMessageKeyPage(key, cursor);
        if (!result.next) await this.vault.deleteHistoryPull();
        return result;
      });
      if (!step) return imported; // superseded, the key replaced, or the cap reached
      imported += step.imported;
      cursor = step.next;
      if (!cursor) return imported;
    }
  }

  /**
   * Record a history pull from the start as due under a key just sealed on
   * this device (a restore, an incoming transfer), in the step that installs
   * it: the pull itself starts after that step, and an app closed in between
   * would otherwise leave that key's history unread for good. Best effort:
   * the pull writes the record again before its first page.
   */
  private async notePullDue(master: EngineMasterKey): Promise<void> {
    try {
      await this.vault.putHistoryPull({ masterKey: master.publicKey(), cursor: null, pages: 0 });
    } catch (err) {
      if (isE2ESessionEnded(err)) throw err;
      console.warn('e2e: could not note the history pull of a new account key:', errText(err));
    }
  }

  /**
   * Go on with a history pull an earlier start of this account left
   * unfinished, from its next page, if this device still holds the account
   * key it read under (pullHistory drops the record otherwise).
   */
  private async resumeHistoryPull(): Promise<void> {
    const before = this.historyPull;
    const marker = await this.enqueue(() => this.vault.getHistoryPull());
    // a pull started while the record was read reads from its own start: it is the newer one
    if (!marker || this.historyPull !== before) return;
    await this.pullHistory(marker);
  }

  /** One page of restoreMessageKeys. Callers must hold the serial queue. */
  private async restoreMessageKeyPage(
    master: EngineMasterKey,
    cursor: string | null
  ): Promise<{ imported: number; next: string | null }> {
    let imported = 0;
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const res = await this.api.get(`/e2e/message-keys${query}`);
    const data = res.data.data as {
      keys?: Array<{ conversationId?: unknown; sessionId?: unknown; blob?: unknown }>;
      nextCursor?: string | null;
    };
    for (const row of data.keys ?? []) {
      const { conversationId, sessionId, blob } = row;
      if (typeof conversationId !== 'string' || typeof sessionId !== 'string' || typeof blob !== 'string') {
        console.warn('e2e: dropping a malformed message-key backup row');
        continue;
      }
      try {
        const opened = master.openSessionKey(blob, `${conversationId}|${sessionId}`);
        const payload = JSON.parse(opened) as { k?: unknown; u?: unknown; d?: unknown };
        if (
          typeof payload.k !== 'string' ||
          typeof payload.u !== 'string' ||
          typeof payload.d !== 'string'
        ) {
          throw new Error('malformed backed-up session payload');
        }
        // Same import path as a key share, so the session-id check that
        // stops a mislabelled key applies here too.
        const added = await this.importInboundGroupSession(payload.k, {
          sessionId,
          conversationId,
          senderUserId: payload.u,
          senderDeviceId: payload.d,
          keyType: 'exported',
        });
        if (added) imported += 1;
      } catch (err) {
        // the session ended (a dispose closed the vault): not a bad row, and the rest would fail alike
        if (isE2ESessionEnded(err)) throw err;
        // One unreadable row must not abandon the rest of someone's history.
        console.warn(`e2e: skipping an unusable backed-up session key:`, errText(err));
      }
    }
    return { imported, next: typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null };
  }

  /** Our own account master key (held or pinned), for safety numbers. */
  private async ownMasterKey(): Promise<string | null> {
    if (this.masterKey) return this.masterKey.publicKey();
    const pinned = await this.liveVault.getMasterIdentity(this.userId);
    return pinned?.masterKey ?? null;
  }

  /** UI: the server published an account key we cannot prove or match (§14). */
  hasMasterKeyConflict(): boolean {
    return this.masterKeyConflict;
  }

  // ─── Device lists & identity pinning (spec §4, §12) ─────────────────────────

  /**
   * Pin-or-compare one device identity (TOFU per device, D10). Throws
   * E2EIdentityChangedError when a device we already trust published different
   * keys — the user must re-accept before any session is built with it.
   *
   * Through liveVault: the device-list fetch that calls it runs off the queue
   * (the bundle claim calls it on the queue, where that changes nothing).
   */
  private async pinDevice(
    userId: string,
    entry: { deviceId: string; curve25519Key: string; ed25519Key: string }
  ): Promise<PinnedIdentity> {
    const pinned = await this.liveVault.getIdentity(userId, entry.deviceId);
    if (pinned) {
      if (pinned.curve25519Key !== entry.curve25519Key || pinned.ed25519Key !== entry.ed25519Key) {
        throw new E2EIdentityChangedError(userId);
      }
      return pinned;
    }
    // Carry the verified flag over from the pre-multi-device pin when the keys
    // are literally the same account (the device just gained an id).
    const legacy = await this.liveVault.getLegacyIdentity(userId);
    const verified =
      !!legacy &&
      legacy.verified &&
      legacy.curve25519Key === entry.curve25519Key &&
      legacy.ed25519Key === entry.ed25519Key;
    const fresh: PinnedIdentity = {
      curve25519Key: entry.curve25519Key,
      ed25519Key: entry.ed25519Key,
      verified,
    };
    await this.liveVault.putIdentity(userId, entry.deviceId, fresh);
    return fresh;
  }

  /**
   * Fetch a user's published device list, verifying EVERY device's binding
   * signature (v2 canonical, D4) before it can be used. Devices with a broken
   * signature are dropped, never trusted — the server is untrusted storage.
   *
   * Refused once the service is disposed, cached answer included; so is the
   * whole path behind it (the request, the pinning, the recorded state). That
   * holds for a key-share claim still finishing after a dispose too: the
   * sender it cannot look up any more keeps its share for the next start.
   */
  async fetchDeviceList(
    userId: string,
    freshness: boolean | number = false
  ): Promise<E2EPinnedDeviceList> {
    this.assertLive();
    // No `GET /e2e/devices/deleted:…`, no pin, no recorded state, no
    // onDeviceListChanged: there is no account behind the placeholder. Every
    // path that reaches the server for a peer's list comes through here.
    refuseDeletedParticipant(userId);
    // `freshness`: false reads through the cache (deviceListCacheMs), true is
    // never answered from it (the rotation decision forces both of its reads,
    // ensureGroupSession), a number is a max-age in ms. A read the cache does
    // not answer joins a request already in flight for the same user. An
    // entry dated ahead of the clock (set back since) is a miss whatever the
    // max-age.
    const maxAge =
      freshness === true ? 0 : freshness === false ? this.deviceListCacheMs : freshness;
    const cached = this.deviceListCache.get(userId);
    if (cached && isYoungerThan(cached.at, maxAge)) return cached.list;

    // Coalesce concurrent fetches for the same user (parallel sends, or a send
    // racing the UI refresh) into a single request.
    const inFlight = this.deviceListInFlight.get(userId);
    if (inFlight) return inFlight;
    const run = this.fetchDeviceListUncached(userId).finally(() => {
      this.deviceListInFlight.delete(userId);
    });
    this.deviceListInFlight.set(userId, run);
    return run;
  }

  private async fetchDeviceListUncached(userId: string): Promise<E2EPinnedDeviceList> {
    const res = await this.api.get(`/e2e/devices/${userId}`);
    return this.processDeviceListPayload(userId, res.data.data as E2EDeviceListPayload);
  }

  /**
   * Verify, pin and cache ONE user's device-list payload. Single source of
   * truth for device trust: the per-user GET and the secure-channel batch
   * endpoint both feed their responses through here, so a channel member's
   * devices get exactly the verification a DM peer's would. Reads and writes
   * through liveVault: both are fetched off the queue.
   */
  private async processDeviceListPayload(
    userId: string,
    data: E2EDeviceListPayload
  ): Promise<E2EPinnedDeviceList> {
    const devices: E2EDeviceIdentity[] = [];

    // ── D7 step 1+2: authenticate and TOFU-pin the ACCOUNT master key ──
    // A master key whose self-signature does not verify is treated as absent.
    // A CHANGED master key is an account identity change, not a new device.
    //
    // An old node (mid-rollout) omits the cross-signing fields entirely. Read
    // literally that says "every device just lost its signature", so instead we
    // carry the last known state forward and change nothing until a node that
    // supports cross-signing answers.
    //
    // Carrying forward is only ever right while this client has NEVER been
    // answered by a capable node. Once one has answered, an omission is not an
    // old node any more — it is a server withholding signatures, and carrying
    // forward would turn the "these devices are not signed" warning into
    // silence at exactly the moment it matters. After that point the response
    // is read literally and the user is warned.
    const crossSigningServed = data.crossSigning === true;
    if (crossSigningServed) this.crossSigningSeen = true;
    const rolloutGrace = !crossSigningServed && !this.crossSigningSeen;
    const priorState = rolloutGrace ? await this.liveVault.getDeviceListState(userId) : null;
    const priorCrossSigned = new Set(priorState?.crossSignedDeviceIds ?? []);
    const served = crossSigningServed
      ? this.verifiedMasterKey(userId, data.masterKey, data.masterSignature)
      : null;
    const pinnedMaster = await this.liveVault.getMasterIdentity(userId);
    if (userId === this.userId) this.servedOwnMasterKey = served;
    if (pinnedMaster && served && pinnedMaster.masterKey !== served) {
      if (userId === this.userId) {
        // Our OWN account. Throwing here would be fatal rather than
        // informative: the send path re-reads our own list on every message,
        // so one bad answer would make encrypted DMs unsendable forever. Keep
        // the key we pinned, flag the conflict, and let the user resolve it.
        this.masterKeyConflict = true;
        console.error('e2e: the published account master key differs from the pinned one');
      } else {
        throw new E2EIdentityChangedError(userId);
      }
    } else if (userId === this.userId && served && pinnedMaster?.masterKey === served) {
      // Resolved: the account publishes the key we pinned after all. Latching
      // the flag would leave a warning badge — and the destructive reset
      // affordance behind it — on an account that is perfectly healthy.
      this.masterKeyConflict = false;
    }
    if (!pinnedMaster && served) {
      await this.liveVault.putMasterIdentity(userId, { masterKey: served, verified: false });
    }
    // Cross-signatures are checked against the PINNED key: a server that
    // withdraws the master key cannot strip trust from devices it already
    // signed, it can only fail to add new ones.
    const masterKey = pinnedMaster?.masterKey ?? served;
    const masterVerified = pinnedMaster?.verified ?? false;

    for (const entry of data.devices ?? []) {
      if (
        typeof entry?.deviceId !== 'string' ||
        !E2E_DEVICE_ID_RE.test(entry.deviceId) ||
        typeof entry.curve25519Key !== 'string' ||
        typeof entry.ed25519Key !== 'string' ||
        typeof entry.deviceSignature !== 'string'
      ) {
        console.warn(`e2e: dropping malformed device entry for ${userId}`);
        continue;
      }
      try {
        verify_ed25519(
          entry.ed25519Key,
          e2eDeviceCanonical(userId, entry.deviceId, entry.curve25519Key, entry.ed25519Key),
          entry.deviceSignature
        );
      } catch (err) {
        console.warn(`e2e: device ${entry.deviceId} of ${userId} has an invalid signature — ignored:`, errText(err));
        continue;
      }
      // D7 step 3: does the account's master key vouch for this device?
      const crossSigned = rolloutGrace
        ? priorCrossSigned.has(entry.deviceId)
        : this.hasValidCrossSignature(userId, entry, masterKey);

      // Our own current device needs no pin: we hold its private keys.
      if (userId === this.userId && entry.deviceId === this.myDeviceId) {
        devices.push({
          deviceId: entry.deviceId,
          curve25519Key: entry.curve25519Key,
          ed25519Key: entry.ed25519Key,
          verified: true,
          crossSigned,
        });
        continue;
      }
      const pinned = await this.pinDevice(userId, entry);
      devices.push({
        deviceId: entry.deviceId,
        curve25519Key: pinned.curve25519Key,
        ed25519Key: pinned.ed25519Key,
        // D9: a cross-signed device inherits the account-level verification —
        // one out-of-band comparison covers every device the master key signs.
        verified: pinned.verified || (crossSigned && masterVerified),
        crossSigned,
      });
    }

    const list: E2EPinnedDeviceList = {
      devices,
      servedDeviceCount: (data.devices ?? []).length,
      listVersion: data.listVersion ?? 0,
      // Without a cross-signing-capable node we do not know the account key is
      // absent, only that this answer cannot tell us — keep what we had.
      masterKey: (rolloutGrace ? (priorState?.masterKey ?? masterKey) : masterKey) ?? null,
    };
    await this.recordDeviceListState(userId, list);
    this.deviceListCache.set(userId, { at: Date.now(), list });
    return list;
  }

  /**
   * Fetch a secure channel's member set + every member's device list in ONE
   * request, then run each payload through the exact per-user verification
   * path (processDeviceListPayload). The response is the AUTHORITATIVE member
   * list for rotation — socket events are UI hints, never the trigger.
   *
   * An E2EIdentityChangedError for any member propagates and blocks the send,
   * exactly like the DM path: sending anyway would either leak to keys the
   * user has not accepted or silently exclude a member.
   *
   * `collectIdentityChanges` is for a caller that decides per member and goes
   * on with the others (the secure voice membership check): a member whose
   * identity changed is then named in `identityChangedUserIds`, with no entry
   * in `lists`, instead of failing the call. Every other error still
   * propagates, and without the option nothing changes.
   */
  async fetchChannelDeviceLists(
    channelId: string,
    opts?: { collectIdentityChanges?: boolean }
  ): Promise<E2EChannelDeviceLists> {
    const res = await this.api.get(`/e2e/channels/${encodeURIComponent(channelId)}/devices`);
    const data = res.data.data as {
      members?: Array<{ userId?: unknown; isCreator?: unknown }>;
      deviceLists?: Array<E2EDeviceListPayload & { userId?: unknown }>;
    };
    const members = (data.members ?? [])
      .filter((m): m is { userId: string; isCreator: boolean } => typeof m?.userId === 'string')
      .map((m) => ({ userId: m.userId, isCreator: m.isCreator === true }));

    const payloadByUser = new Map<string, E2EDeviceListPayload>();
    for (const entry of data.deviceLists ?? []) {
      if (typeof entry?.userId === 'string') payloadByUser.set(entry.userId, entry);
    }

    const lists = new Map<string, E2EPinnedDeviceList>();
    const unverifiableUserIds: string[] = [];
    const identityChangedUserIds: string[] = [];
    for (const member of members) {
      const payload = payloadByUser.get(member.userId) ?? { devices: [], listVersion: 0 };
      let list: E2EPinnedDeviceList;
      try {
        list = await this.processDeviceListPayload(member.userId, payload);
      } catch (err) {
        if (
          opts?.collectIdentityChanges &&
          err instanceof E2EIdentityChangedError &&
          err.peerUserId === member.userId
        ) {
          identityChangedUserIds.push(member.userId);
          continue;
        }
        throw err;
      }
      lists.set(member.userId, list);
      if (list.devices.length === 0 && list.servedDeviceCount > 0) {
        // Published devices exist but none survived verification — a directory
        // problem, not an un-onboarded member (see servedDeviceCount docs)
        unverifiableUserIds.push(member.userId);
      }
    }
    if (opts?.collectIdentityChanges) {
      return { members, lists, unverifiableUserIds, identityChangedUserIds };
    }
    return { members, lists, unverifiableUserIds };
  }

  private async recordDeviceListState(userId: string, list: E2EPinnedDeviceList): Promise<void> {
    const deviceIds = list.devices.map((d) => d.deviceId);
    const crossSigned = new Set(list.devices.filter((d) => d.crossSigned).map((d) => d.deviceId));
    const stored = await this.liveVault.getDeviceListState(userId);
    // A list that names no device and no account key names no identity: it is
    // what the server answers for someone who has not started the app yet.
    // Trust on first use pins the first identity SEEN (spec §4.4), so neither
    // such an answer nor a stored state built from one can be the baseline —
    // otherwise the peer's first device would read as one added since.
    const state = stored && !holdsNoIdentity(stored) ? stored : undefined;
    if (!state) {
      if (deviceIds.length === 0 && !list.masterKey) return;
      // First sight of this user's devices: nothing to warn about yet (TOFU).
      await this.liveVault.putDeviceListState(userId, {
        version: list.listVersion,
        deviceIds,
        acknowledgedVersion: list.listVersion,
        acknowledgedDeviceIds: deviceIds,
        masterKey: list.masterKey,
        acknowledgedMasterKey: list.masterKey,
        crossSignedDeviceIds: [...crossSigned],
      });
      // Nothing is NEW, but the status is not empty: a device the account key
      // does not vouch for is unsigned from the first look, and for our own
      // list that includes this very device before anyone approved it. The
      // first look is often the only event of a session, so it is announced.
      this.emitDeviceListChanged(userId);
      return;
    }

    // D8: a device the account's master key vouches for is trusted transitively
    // — acknowledged automatically (no "new device" warning, peer or own) and
    // never in the sticky set.
    //
    // BUT only under a master key the user has actually acknowledged (or
    // verified out of band). A key that first appears in the SAME response as
    // the devices it signs proves nothing: a hostile server can mint one and
    // sign its own device with it. Seeing a key twice is not acknowledgement
    // either, so this compares against acknowledgedMasterKey, not masterKey.
    const pinnedMaster = await this.liveVault.getMasterIdentity(userId);
    const masterTrusted =
      !!list.masterKey &&
      ((state.acknowledgedMasterKey ?? null) === list.masterKey || !!pinnedMaster?.verified);
    const autoTrusted = (id: string) => masterTrusted && crossSigned.has(id);

    const acknowledgedDeviceIds = [
      ...new Set([...state.acknowledgedDeviceIds, ...deviceIds.filter(autoTrusted)]),
    ];
    // Sticky: remember every unsigned id seen since the last acknowledgement. A
    // server that adds a device and then withdraws it must not be able to erase
    // the warning — the device keeps whatever session key it was already given.
    const unacknowledged = new Set(
      (state.unacknowledgedDeviceIds ?? []).filter((id) => !autoTrusted(id))
    );
    for (const id of deviceIds) {
      if (autoTrusted(id)) continue;
      if (!acknowledgedDeviceIds.includes(id)) unacknowledged.add(id);
    }

    const unchanged =
      state.version === list.listVersion &&
      sameDeviceSet(state.deviceIds, deviceIds) &&
      sameDeviceSet(acknowledgedDeviceIds, state.acknowledgedDeviceIds) &&
      sameDeviceSet([...unacknowledged], state.unacknowledgedDeviceIds ?? []) &&
      // A device LOSING its cross-signature is a change, and one that matters:
      // leaving it out here meant a server could withdraw a signature and have
      // the stored state keep calling the device signed, so the warning never
      // fired no matter how often the list was re-read.
      sameDeviceSet([...crossSigned], state.crossSignedDeviceIds ?? []) &&
      (state.masterKey ?? null) === list.masterKey;
    if (unchanged) return;

    // Claim the version only when nothing is outstanding, so the arrival of a
    // cross-signed device does not leave `changed` stuck on the version alone.
    const settled = unacknowledged.size === 0 && deviceIds.every((id) => acknowledgedDeviceIds.includes(id));
    await this.liveVault.putDeviceListState(userId, {
      ...state,
      version: list.listVersion,
      deviceIds,
      acknowledgedDeviceIds,
      acknowledgedVersion: settled ? list.listVersion : state.acknowledgedVersion,
      unacknowledgedDeviceIds: [...unacknowledged],
      masterKey: list.masterKey,
      // Advanced ONLY by acknowledgeDeviceList — never here. Advancing it on a
      // quiet response would hand a server the H2 attack back in two steps:
      // publish a forged account key alone (nothing outstanding, so it looks
      // settled), then add a device signed by it (now "transitively trusted").
      // The user has to have acknowledged the key for it to vouch for anything.
      acknowledgedMasterKey: state.acknowledgedMasterKey ?? null,
      crossSignedDeviceIds: [...crossSigned],
    });
    this.emitDeviceListChanged(userId);
  }

  /**
   * UI: did this user add/remove devices since the local user acknowledged?
   *
   * The device SET — not the server-supplied version — is authoritative. A
   * malicious server can inject a device while replaying the old listVersion
   * (or roll the version back); either way the set differs from what the user
   * acknowledged, so the warning still fires.
   */
  async deviceListStatus(userId: string): Promise<E2EDeviceListStatus> {
    const nothing: E2EDeviceListStatus = { version: 0, deviceIds: [], newDeviceIds: [], unsignedDeviceIds: [], changed: false };
    // the deleted-account placeholder has no list: nothing new, nothing to warn about
    if (namesDeletedParticipant(userId)) return nothing;
    const state = await this.liveVault.getDeviceListState(userId);
    if (!state) return nothing;
    const crossSigned = new Set(state.crossSignedDeviceIds ?? []);
    // Only meaningful once the account HAS a master key: before cross-signing
    // is bootstrapped every device is unsigned, which is not a signal (D11).
    const unsignedDeviceIds = state.masterKey ? state.deviceIds.filter((id) => !crossSigned.has(id)) : [];
    // Union of "here now" and "seen since the last acknowledgement": a device
    // that appeared and vanished again still has to be reported.
    const newDeviceIds = [
      ...new Set([
        ...state.deviceIds.filter((id) => !state.acknowledgedDeviceIds.includes(id)),
        ...(state.unacknowledgedDeviceIds ?? []).filter((id) => !state.acknowledgedDeviceIds.includes(id)),
      ]),
    ];
    const setChanged = !sameDeviceSet(state.deviceIds, state.acknowledgedDeviceIds);
    return {
      version: state.version,
      deviceIds: state.deviceIds,
      newDeviceIds,
      unsignedDeviceIds,
      changed: newDeviceIds.length > 0 || setChanged || state.acknowledgedVersion !== state.version,
    };
  }

  // ── Device-list change notifications (so the UI warns without polling) ──

  /** Subscribe to "this peer's device list changed" events. Returns an unsubscribe. */
  onDeviceListChanged(listener: (userId: string) => void): () => void {
    this.deviceListListeners.add(listener);
    return () => this.deviceListListeners.delete(listener);
  }

  private emitDeviceListChanged(userId: string): void {
    for (const listener of this.deviceListListeners) {
      try {
        listener(userId);
      } catch (err) {
        console.warn('e2e: device-list listener threw:', errText(err));
      }
    }
  }

  // ── Inbound group sessions stored (so rows that could not be decrypted are
  //    tried again without a reload) ──

  /**
   * Subscribe to "inbound group sessions of this scope were stored": once per
   * scope at the end of each task of the serial queue that stored any, with
   * the ids of the sessions it stored. The tasks that store them are a claim
   * run (the shares kept from an earlier run or start, then each claimed page),
   * the kept shares a device-sealed decrypt imports first, and each page of a
   * history pull, which a recovery-key restore and an incoming device approval
   * start. The session this device creates for its own sends is not announced:
   * no message is waiting for it. Nothing is announced once disposed. Returns
   * an unsubscribe.
   */
  onSessionsAvailable(listener: (event: E2ESessionsAvailable) => void): () => void {
    this.sessionsAvailableListeners.add(listener);
    return () => this.sessionsAvailableListeners.delete(listener);
  }

  /** Note an inbound group session the running task stored (announceSessionsStored). */
  private noteSessionStored(scope: string, sessionId: string): void {
    let ids = this.sessionsStored.get(scope);
    if (!ids) {
      ids = new Set();
      this.sessionsStored.set(scope, ids);
    }
    ids.add(sessionId);
  }

  /** At the end of each task of the queue: one event per scope for what it stored. */
  private announceSessionsStored(): void {
    if (this.sessionsStored.size === 0) return;
    const stored = this.sessionsStored;
    this.sessionsStored = new Map();
    // what a claim finishing after a dispose stores is the next start's
    if (this.disposed) return;
    for (const [scope, ids] of stored) {
      const event: E2ESessionsAvailable = { scope, sessionIds: [...ids] };
      for (const listener of this.sessionsAvailableListeners) {
        try {
          listener(event);
        } catch (err) {
          console.warn('e2e: a sessions-available listener threw:', errText(err));
        }
      }
    }
  }

  /**
   * UI: the user has seen these devices — stop warning about them.
   *
   * `seenDeviceIds` is what the UI actually rendered. Anything that appeared
   * after the render (the send path refreshes lists constantly) stays
   * unacknowledged, so one confirmation can never bless a change the user was
   * not shown.
   *
   * Since cross-signing (D8) acknowledgement is NOT enough for a device the
   * account's master key does not vouch for: those stay flagged until they are
   * approved or revoked. Clicking "I've seen it" cannot manufacture trust.
   */
  async acknowledgeDeviceList(userId: string, seenDeviceIds?: string[]): Promise<void> {
    // no list was ever recorded for the deleted-account placeholder: nothing to acknowledge
    if (namesDeletedParticipant(userId)) return;
    return this.enqueue(() => this.acknowledgeDeviceListUnqueued(userId, seenDeviceIds));
  }

  /** Queue-free variant for callers that already hold the serial queue. */
  private async acknowledgeDeviceListUnqueued(userId: string, seenDeviceIds?: string[]): Promise<void> {
    {
      const state = await this.vault.getDeviceListState(userId);
      if (!state) return;
      const crossSigned = new Set(state.crossSignedDeviceIds ?? []);
      // Accounts without a master key keep the pre-cross-signing behaviour
      // (D11) — there is nothing they could be signed by.
      const acknowledgeable = (id: string) => !state.masterKey || crossSigned.has(id);
      const acknowledged = seenDeviceIds
        ? state.acknowledgedDeviceIds.concat(seenDeviceIds.filter((id) => state.deviceIds.includes(id)))
        : [...state.deviceIds];
      const acknowledgedDeviceIds = [
        ...new Set(acknowledged.filter((id) => state.acknowledgedDeviceIds.includes(id) || acknowledgeable(id))),
      ];
      const stillUnacknowledged = (state.unacknowledgedDeviceIds ?? []).filter(
        (id) => !acknowledgedDeviceIds.includes(id)
      );
      const fullyAcknowledged = sameDeviceSet(acknowledgedDeviceIds, state.deviceIds);
      await this.vault.putDeviceListState(userId, {
        ...state,
        // only claim the version when the whole current set is acknowledged
        acknowledgedVersion: fullyAcknowledged ? state.version : state.acknowledgedVersion,
        // acknowledging these devices also acknowledges the account key that
        // vouches for them — that is what makes future cross-signed devices
        // trustworthy without another prompt (the D8 payoff)
        acknowledgedMasterKey: fullyAcknowledged
          ? (state.masterKey ?? null)
          : (state.acknowledgedMasterKey ?? null),
        acknowledgedDeviceIds,
        unacknowledgedDeviceIds: stillUnacknowledged,
      });
    }
  }

  /**
   * Accept a peer's changed device identity: re-pin every device, drop the dead
   * pairwise sessions and force a group-session re-key (their old session key
   * may have gone to a device we no longer trust).
   */
  async acceptNewIdentity(peerUserId: string): Promise<void> {
    // its own GET of the list, so its own check: no identity to accept for the placeholder
    refuseDeletedParticipant(peerUserId);
    return this.enqueue(async () => {
      const res = await this.api.get(`/e2e/devices/${peerUserId}`);
      const data = res.data.data as {
        devices?: E2EDeviceEntry[];
        listVersion?: number;
        masterKey?: string | null;
        masterSignature?: string | null;
        crossSigning?: boolean;
      };
      if (data.crossSigning === true) this.crossSigningSeen = true;
      const entries = data.devices ?? [];
      if (entries.length === 0) throw new Error('peer has no E2E device');

      // Re-pin the ACCOUNT master key too (spec §14): a changed master key is
      // exactly what this recovery path exists for, and leaving the old pin
      // would make every subsequent fetch throw again. Unverified — the account
      // safety number changed, so any earlier comparison is void.
      const master = this.verifiedMasterKey(peerUserId, data.masterKey, data.masterSignature);
      if (master) {
        await this.vault.putMasterIdentity(peerUserId, { masterKey: master, verified: false });
      }

      this.dropOlmSessionsInMemory(peerUserId);
      await this.vault.deleteSessionsForUser(peerUserId);

      for (const entry of entries) {
        if (typeof entry?.deviceId !== 'string' || !E2E_DEVICE_ID_RE.test(entry.deviceId)) continue;
        try {
          verify_ed25519(
            entry.ed25519Key,
            e2eDeviceCanonical(peerUserId, entry.deviceId, entry.curve25519Key, entry.ed25519Key),
            entry.deviceSignature
          );
        } catch (err) {
          console.warn(`e2e: refusing to pin device ${entry.deviceId} with an invalid signature:`, errText(err));
          continue;
        }
        // re-pinned as UNVERIFIED: the safety number changed, so any earlier
        // out-of-band verification is void
        await this.vault.putIdentity(peerUserId, entry.deviceId, {
          curve25519Key: entry.curve25519Key,
          ed25519Key: entry.ed25519Key,
          verified: false,
        });
      }

      // Inbound sessions imported from the OLD identity must go too: whoever
      // holds those keys could keep publishing into them and it would render
      // as an authentic peer message.
      const droppedSessions = await this.vault.deleteInboundGroupSessionsFrom(peerUserId);
      for (const sessionId of droppedSessions) {
        this.inbound.get(sessionId)?.session.free();
        this.inbound.delete(sessionId);
      }

      this.deviceListCache.delete(peerUserId);
      // Refresh before acknowledging: the stored cross-signing state is what
      // decides which devices an acknowledgement may clear (D8), and it was
      // recorded under the identity we just replaced.
      try {
        await this.fetchDeviceList(peerUserId, true);
      } catch (err) {
        // disposed meanwhile: go no further (the acknowledgement would write)
        if (isE2ESessionEnded(err)) throw err;
        console.warn(`e2e: could not re-read the device list of ${peerUserId} after acceptance:`, errText(err));
      }
      await this.acknowledgeDeviceListUnqueued(peerUserId);
      await this.clearOutboundGroupSessions();
    });
  }

  /** Drop every pairwise session with a user so the next share re-establishes. */
  async resetSession(peerUserId: string): Promise<void> {
    // no pairwise session was ever set up with the placeholder
    if (namesDeletedParticipant(peerUserId)) return;
    return this.enqueue(async () => {
      this.dropOlmSessionsInMemory(peerUserId);
      await this.vault.deleteSessionsForUser(peerUserId);
    });
  }

  /** Free + forget every in-memory pairwise session (active AND fallback) with a user. */
  private dropOlmSessionsInMemory(peerUserId: string): void {
    for (const map of [this.olmSessions, this.olmFallbackSessions]) {
      for (const [key, session] of map) {
        if (key.startsWith(`${peerUserId}|`)) {
          session.free();
          map.delete(key);
        }
      }
    }
  }

  // ─── Pairwise Olm sessions (key-share transport) ────────────────────────────

  private async loadOlmSession(userId: string, deviceId: string): Promise<EngineSession | null> {
    const key = shareKey(userId, deviceId);
    const cached = this.olmSessions.get(key);
    if (cached) return cached;
    const pickle = await this.vault.getSessionPickle(userId, deviceId);
    if (!pickle) return null;
    let session: EngineSession;
    try {
      session = EngineSession.fromPickle(pickle, this.vault.pickleKey());
    } catch (err) {
      // Unreadable pickle (rotated/lost pickle key) — drop it; the next share
      // establishes a fresh session from a new bundle.
      console.warn(`e2e: session pickle for ${key} unreadable — discarding:`, errText(err));
      await this.vault.deleteSession(userId, deviceId);
      return null;
    }
    this.olmSessions.set(key, session);
    return session;
  }

  /** Reuse or establish the pairwise session used to ship group-session keys. */
  private async ensureOlmSession(userId: string, deviceId: string): Promise<EngineSession> {
    const existing = await this.loadOlmSession(userId, deviceId);
    if (existing) return existing;

    const account = this.requireAccount();
    const path = `/e2e/bundles/${userId}/${deviceId}`;
    const url =
      userId === this.userId ? `${path}?fromDeviceId=${encodeURIComponent(this.deviceId)}` : path;
    const res = await this.api.post(url);
    const bundle = res.data.data as E2EKeyBundle;
    if (bundle.deviceId !== deviceId) throw new Error('bundle is for a different device');

    // 1. device binding: Ed25519 signature over (userId | deviceId | curve | ed)
    verify_ed25519(
      bundle.ed25519Key,
      e2eDeviceCanonical(userId, deviceId, bundle.curve25519Key, bundle.ed25519Key),
      bundle.deviceSignature
    );
    // 2. pin-or-compare against the trusted identity
    const identity = await this.pinDevice(userId, {
      deviceId,
      curve25519Key: bundle.curve25519Key,
      ed25519Key: bundle.ed25519Key,
    });
    // 3. pre-key binding: signed by that same device identity
    verify_ed25519(
      bundle.ed25519Key,
      e2eKeyCanonical(userId, deviceId, bundle.curve25519Key, bundle.preKey.keyId, bundle.preKey.key),
      bundle.preKey.signature
    );

    const session = account.createOutboundSession(identity.curve25519Key, bundle.preKey.key);
    this.olmSessions.set(shareKey(userId, deviceId), session);
    await this.persistOlmSession(userId, deviceId, session);
    return session;
  }

  /** Decrypt an olm1 body known to come from one specific device. */
  /**
   * Olm-decrypt a device-approval payload from one of OUR devices straight into
   * a master key. Mirrors olmDecryptFromDevice, but the plaintext (which holds
   * the account private key) never crosses into JS.
   */
  private async olmDecryptMasterSecret(
    senderDeviceId: string,
    envelope: E2EOlmEnvelope,
    expectedMasterKey: string
  ): Promise<EngineMasterKey | null> {
    const identity = await this.vault.getIdentity(this.userId, senderDeviceId);
    if (!identity) return null;
    const account = this.requireAccount();
    const session = await this.loadOlmSession(this.userId, senderDeviceId);

    if (envelope.t === 0) {
      if (session && prekey_message_session_id(envelope.b) === session.sessionId()) {
        const master = session.decryptMasterSecret(envelope.t, envelope.b, expectedMasterKey);
        await this.persistOlmSession(this.userId, senderDeviceId, session);
        return master;
      }
      const inbound = account.createInboundSessionForMasterSecret(
        identity.curve25519Key,
        envelope.b,
        expectedMasterKey
      );
      const fresh = inbound.takeSession();
      const master = inbound.takeMasterKey();
      session?.free();
      this.olmSessions.set(shareKey(this.userId, senderDeviceId), fresh);
      await this.persistOlmSession(this.userId, senderDeviceId, fresh);
      await this.persistAccount(); // the used one-time key was consumed
      return master;
    }

    if (!session) return null;
    const master = session.decryptMasterSecret(envelope.t, envelope.b, expectedMasterKey);
    await this.persistOlmSession(this.userId, senderDeviceId, session);
    return master;
  }

  private async olmDecryptFromDevice(
    userId: string,
    deviceId: string,
    envelope: E2EOlmEnvelope
  ): Promise<string | null> {
    const staged = await this.olmDecryptStaged(userId, deviceId, envelope);
    if (!staged) return null;
    await staged.commit()();
    return staged.text;
  }

  /**
   * The Olm decrypt, made on a COPY of the state it would advance (the
   * session, or the account for a new inbound session), so the live state
   * moves past the message only once the caller commits it. `commit()`
   * repeats the decrypt on the live objects (the same state gives the same
   * result) and hands back the writes of what it advanced.
   *
   * A key share is committed once its group session is stored (importKeyShare).
   * Until then the live Olm state still holds the message's key, so a share
   * kept because that store failed loses nothing to whatever else this session
   * writes meanwhile: the account (another sender's pre-key share, a
   * replenishment) or this pairwise session (a reply, a call signal). Its
   * writes come after the group session's, so a run cut in between leaves the
   * old Olm state on disk, under which the same message decrypts again.
   */
  private async olmDecryptStaged(
    userId: string,
    deviceId: string,
    envelope: E2EOlmEnvelope
  ): Promise<{ text: string; commit: () => () => Promise<void> } | null> {
    const identity = await this.vault.getIdentity(userId, deviceId);
    if (!identity) return null;
    const key = shareKey(userId, deviceId);
    const session = await this.loadOlmSession(userId, deviceId);
    const pickleKey = this.vault.pickleKey();
    const decryptOnCopy = (live: EngineSession): string => {
      const copy = EngineSession.fromPickle(live.pickle(pickleKey), pickleKey);
      try {
        return copy.decrypt(envelope.t, envelope.b);
      } finally {
        copy.free();
      }
    };
    const liveObjects = () => {
      // committed right after an await of the caller's: never on what a teardown freed
      if (this.tornDown) throw new E2EServiceDisposedError();
    };
    /** A message one existing session decrypts: committing advances that session. */
    const onSession = (live: EngineSession, persist: () => Promise<void>) => ({
      text: decryptOnCopy(live),
      commit: () => {
        liveObjects();
        live.decrypt(envelope.t, envelope.b);
        return persist;
      },
    });

    if (envelope.t === 0) {
      // Pre-key message: either continues a session we know (active or
      // fallback), or establishes a new inbound session (bound to the pinned
      // identity — vodozemac rejects a mismatch).
      const incomingSessionId = prekey_message_session_id(envelope.b);
      if (session && incomingSessionId === session.sessionId()) {
        return onSession(session, () => this.persistOlmSession(userId, deviceId, session));
      }
      const fallback = await this.loadOlmFallbackSession(userId, deviceId);
      if (fallback && incomingSessionId === fallback.sessionId()) {
        return onSession(fallback, () => this.persistOlmFallbackSession(userId, deviceId, fallback));
      }
      // A new inbound session consumes a one-time key of the account: tried on
      // a copy of the account, then made for real on commit.
      const scratch = EngineAccount.fromPickle(this.requireAccount().pickle(pickleKey), pickleKey);
      let text: string;
      try {
        const probe = scratch.createInboundSession(identity.curve25519Key, envelope.b);
        text = probe.plaintext;
        probe.takeSession().free();
        probe.free();
      } finally {
        scratch.free();
      }
      return {
        text,
        commit: () => {
          liveObjects();
          const inbound = this.requireAccount().createInboundSession(identity.curve25519Key, envelope.b);
          const fresh = inbound.takeSession();
          inbound.free();
          const writes: Array<() => Promise<void>> = [];
          if (session) {
            // GLARE: our own outbound session crossed the peer's prekey message
            // in flight (both sides of a call establish simultaneously). DEMOTE
            // it instead of discarding — the peer keeps decrypting our sends
            // through their copy of it, and we decrypt theirs through this new
            // inbound. Discarding deafened BOTH directions on every call.
            fallback?.free();
            this.olmFallbackSessions.set(key, session);
            writes.push(() => this.persistOlmFallbackSession(userId, deviceId, session));
          }
          this.olmSessions.set(key, fresh);
          writes.push(() => this.persistOlmSession(userId, deviceId, fresh));
          writes.push(() => this.persistAccount()); // the used one-time key was consumed
          return async () => {
            for (const write of writes) await write();
          };
        },
      };
    }

    // Normal message: try the active session, then the glare fallback —
    // after crossed establishment each side sends on its own session.
    if (session) {
      try {
        return onSession(session, () => this.persistOlmSession(userId, deviceId, session));
      } catch (primaryErr) {
        const fallback = await this.loadOlmFallbackSession(userId, deviceId);
        if (!fallback) throw primaryErr;
        // both failing throws to the caller
        return onSession(fallback, () => this.persistOlmFallbackSession(userId, deviceId, fallback));
      }
    }
    const fallback = await this.loadOlmFallbackSession(userId, deviceId);
    if (!fallback) return null;
    return onSession(fallback, () => this.persistOlmFallbackSession(userId, deviceId, fallback));
  }

  /**
   * Decrypt an olm1 message when the sending device isn't identified (legacy
   * history): try every pinned device of the author, then the pre-multi-device
   * session slot.
   */
  private async olmDecryptFromUser(userId: string, envelope: E2EOlmEnvelope): Promise<string | null> {
    let pinned = await this.vault.listIdentities(userId);
    if (pinned.length === 0) {
      try {
        await this.fetchDeviceList(userId);
        pinned = await this.vault.listIdentities(userId);
      } catch (err) {
        if (isE2ESessionEnded(err)) throw err;
        console.warn(`e2e: could not fetch devices of ${userId}:`, errText(err));
      }
    }
    for (const { deviceId } of pinned) {
      try {
        const text = await this.olmDecryptFromDevice(userId, deviceId, envelope);
        if (text !== null) return text;
      } catch (err) {
        // Expected while probing: a pre-key body only decrypts under the one
        // device session it was created for. Logged at debug volume so a real
        // fault (e.g. a corrupt pickle) is still visible.
        console.debug(`e2e: share probe against / failed:`, errText(err));
      }
    }
    return this.olmDecryptLegacy(userId, envelope);
  }

  /** Pre-multi-device slot (`session:{userId}` / `identity:{userId}`). */
  private async olmDecryptLegacy(userId: string, envelope: E2EOlmEnvelope): Promise<string | null> {
    const identity = await this.vault.getLegacyIdentity(userId);
    const pickle = await this.vault.getLegacySessionPickle(userId);
    if (!identity && !pickle) return null;
    const account = this.requireAccount();
    let session: EngineSession | null = null;
    if (pickle) {
      try {
        session = EngineSession.fromPickle(pickle, this.vault.pickleKey());
      } catch (err) {
        console.warn(`e2e: legacy session pickle for ${userId} unreadable:`, errText(err));
      }
    }
    try {
      if (envelope.t === 0) {
        if (session && prekey_message_session_id(envelope.b) === session.sessionId()) {
          const text = session.decrypt(envelope.t, envelope.b);
          await this.vault.putLegacySessionPickle(userId, session.pickle(this.vault.pickleKey()));
          return text;
        }
        if (!identity) return null;
        const inbound = account.createInboundSession(identity.curve25519Key, envelope.b);
        const text = inbound.plaintext;
        const fresh = inbound.takeSession();
        await this.vault.putLegacySessionPickle(userId, fresh.pickle(this.vault.pickleKey()));
        fresh.free();
        await this.persistAccount();
        return text;
      }
      if (!session) return null;
      const text = session.decrypt(envelope.t, envelope.b);
      await this.vault.putLegacySessionPickle(userId, session.pickle(this.vault.pickleKey()));
      return text;
    } finally {
      session?.free();
    }
  }

  // ─── Group sessions (Megolm, spec §12) ──────────────────────────────────────

  private async loadOutbound(
    conversationId: string
  ): Promise<{ session: EngineGroupSession; record: OutboundGroupSessionRecord } | null> {
    const cached = this.outbound.get(conversationId);
    if (cached) return cached;
    const record = await this.vault.getOutboundGroupSession(conversationId);
    if (!record) return null;
    try {
      const session = EngineGroupSession.fromPickle(record.pickle, this.vault.pickleKey());
      const entry = { session, record };
      this.outbound.set(conversationId, entry);
      return entry;
    } catch (err) {
      console.warn(`e2e: outbound group session for ${conversationId} unreadable — re-keying:`, errText(err));
      await this.vault.deleteOutboundGroupSession(conversationId);
      return null;
    }
  }

  private async loadInbound(
    sessionId: string
  ): Promise<{ session: EngineInboundGroupSession; record: InboundGroupSessionRecord } | null> {
    const cached = this.inbound.get(sessionId);
    if (cached) return cached;
    const record = await this.vault.getInboundGroupSession(sessionId);
    if (!record) return null;
    try {
      const session = EngineInboundGroupSession.fromPickle(record.pickle, this.vault.pickleKey());
      const entry = { session, record };
      this.inbound.set(sessionId, entry);
      return entry;
    } catch (err) {
      console.warn(`e2e: inbound group session ${sessionId} unreadable:`, errText(err));
      return null;
    }
  }

  private async importInboundGroupSession(
    sessionKey: string,
    meta: {
      sessionId: string;
      conversationId: string;
      senderUserId: string;
      senderDeviceId: string;
      keyType?: 'session' | 'exported';
      /** This device created the session for its own sends: nothing to announce. */
      createdHere?: true;
    }
  ): Promise<boolean> {
    const existing = await this.loadInbound(meta.sessionId);
    if (existing) return false; // already imported (shares may be re-delivered)
    // A re-shared key arrives as an EXPORTED key (the sender no longer holds
    // the original in the clear); both forms yield the same session id.
    const session =
      meta.keyType === 'exported'
        ? EngineInboundGroupSession.fromExportedSessionKey(sessionKey)
        : EngineInboundGroupSession.fromSessionKey(sessionKey);
    if (session.sessionId() !== meta.sessionId) {
      session.free();
      throw new Error('session key does not match the announced session id');
    }
    const record: InboundGroupSessionRecord = {
      pickle: session.pickle(this.vault.pickleKey()),
      sessionId: meta.sessionId,
      conversationId: meta.conversationId,
      senderUserId: meta.senderUserId,
      senderDeviceId: meta.senderDeviceId,
    };
    // Held in memory only once it is stored. A copy that lived only here
    // would read as "already imported" to the retry of the key share that
    // carried it, which would then drop the one copy the next start needs.
    try {
      await this.vault.putInboundGroupSession(meta.sessionId, record);
    } catch (err) {
      session.free();
      throw err;
    }
    this.inbound.set(meta.sessionId, { session, record });
    this.pinSecureScope(meta.conversationId);
    if (!meta.createdHere) this.noteSessionStored(meta.conversationId, meta.sessionId);
    return true;
  }

  /**
   * Whether a DM session was keyed for exactly these device sets: the
   * fingerprints recorded at its rotation equal the fresh lists'. Device SET,
   * not the server-supplied version: a server that adds a device while
   * replaying the old listVersion must still force a re-key. (Records written
   * before fingerprints existed have none → one extra rotation.)
   */
  private keyedForDeviceSets(
    record: OutboundGroupSessionRecord,
    peerUserId: string,
    peer: E2EPinnedDeviceList,
    own: E2EPinnedDeviceList
  ): boolean {
    const fingerprints = record.deviceListFingerprints ?? {};
    return (
      fingerprints[peerUserId] === deviceSetFingerprint(peer.devices) &&
      fingerprints[this.userId] === deviceSetFingerprint(own.devices)
    );
  }

  private needsRotation(
    record: OutboundGroupSessionRecord,
    peerUserId: string,
    peer: E2EPinnedDeviceList,
    own: E2EPinnedDeviceList
  ): boolean {
    if (!this.keyedForDeviceSets(record, peerUserId, peer, own)) return true;
    if (record.messageCount >= E2E_LIMITS.GROUP_SESSION_MAX_MESSAGES) return true;
    // a session dated ahead of the clock (set back since) rotates now
    if (!isYoungerThan(record.createdAt, E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS)) return true;
    // NOTE: pendingShareFailures deliberately does NOT rotate — a transient
    // upload failure would then re-key on every single message, burning peer
    // one-time keys and flooding their share inbox. Retries reuse this session
    // (retryPendingShares), which is also lossless for the recipient.
    return false;
  }

  /**
   * Olm-encrypt one session key to each target device and upload the batch.
   * Returns the targets that must be retried, plus whether EVERY failure this
   * round was a rate limit (429) — a large first fanout can legitimately
   * overrun per-minute budgets, and those attempts say nothing about the
   * payload, so they must not consume the bounded retry budget.
   */
  private async deliverShares(
    targets: Array<{ userId: string; deviceId: string }>,
    payload: E2EKeySharePayload
  ): Promise<{ pending: string[]; onlyRateLimited: boolean }> {
    const isRateLimited = (err: unknown): boolean =>
      !!err && typeof err === 'object' &&
      (err as { response?: { status?: number } }).response?.status === 429;

    const body = JSON.stringify(payload);
    const pending: string[] = [];
    let hardFailures = 0;
    const shares: Array<{
      recipientUserId: string;
      recipientDeviceId: string;
      conversationId: string;
      sessionId: string;
      body: string;
    }> = [];

    for (const target of targets) {
      try {
        const olm = await this.ensureOlmSession(target.userId, target.deviceId);
        const { messageType, body: ciphertext } = olm.encrypt(body) as { messageType: 0 | 1; body: string };
        await this.persistOlmSession(target.userId, target.deviceId, olm);
        shares.push({
          recipientUserId: target.userId,
          recipientDeviceId: target.deviceId,
          conversationId: payload.conversationId,
          sessionId: payload.sessionId,
          body: buildE2EEnvelope(messageType, ciphertext),
        });
      } catch (err) {
        console.warn(`e2e: could not build a key share for ${target.userId}/${target.deviceId}:`, errText(err));
        pending.push(shareKey(target.userId, target.deviceId));
        if (!isRateLimited(err)) hardFailures++;
      }
    }

    for (let i = 0; i < shares.length; i += E2E_LIMITS.KEYSHARE_BATCH_MAX) {
      const chunk = shares.slice(i, i + E2E_LIMITS.KEYSHARE_BATCH_MAX);
      try {
        await this.api.post('/e2e/keyshares', { deviceId: this.deviceId, shares: chunk });
        // Shares the server SKIPPED (a channel recipient removed between our
        // member fetch and the server's in-tx gate) are deliberately NOT
        // pending: the removal is authoritative, retrying can never succeed,
        // and a re-added member is covered by the member-set rotation.
      } catch (err) {
        console.warn('e2e: key-share upload failed — will retry on the next send:', errText(err));
        for (const s of chunk) pending.push(shareKey(s.recipientUserId, s.recipientDeviceId));
        if (!isRateLimited(err)) hardFailures++;
      }
    }
    return { pending, onlyRateLimited: pending.length > 0 && hardFailures === 0 };
  }

  /**
   * Re-attempt undelivered shares for the CURRENT session (rate-limited by
   * SHARE_RETRY_BACKOFF_MS). Uses the stored index-0 key, so a device that
   * recovers can still read the whole session — no rotation, no amplification.
   *
   * `beforeRotation`: the session is about to be replaced by age or message
   * count, and the rotation keeps only the new session's undelivered shares,
   * so this is the last attempt for the old one: the backoff does not hold it
   * (MAX_SHARE_RETRIES still does). Called once, right before that rotation.
   */
  private async retryPendingShares(
    conversationId: string,
    entry: { session: EngineGroupSession; record: OutboundGroupSessionRecord },
    beforeRotation = false
  ): Promise<void> {
    const { record } = entry;
    if (record.pendingShareFailures.length === 0) return;
    // an attempt dated ahead of the clock (set back since) holds no backoff
    if (!beforeRotation && isYoungerThan(record.lastShareAttemptAt, SHARE_RETRY_BACKOFF_MS)) return;
    if ((record.shareRetryCount ?? 0) >= MAX_SHARE_RETRIES) return;

    // Re-derive the index-0 key from our OWN inbound copy of this session,
    // which lives in the vault as an encrypted pickle. Keeping the raw key in
    // the record would leave Megolm key material readable in IndexedDB without
    // the OS-keychain pickle key (spec §7.3).
    const own = await this.loadInbound(record.sessionId);
    if (!own) {
      console.warn(`e2e: no local copy of session ${record.sessionId} — cannot retry key shares`);
      return;
    }
    const exportedKey = own.session.exportAtFirstKnownIndex();

    const targets = record.pendingShareFailures
      .map((key) => {
        const sep = key.lastIndexOf('|');
        return { userId: key.slice(0, sep), deviceId: key.slice(sep + 1) };
      })
      .filter((t) => t.userId && t.deviceId);

    const { pending: stillPending, onlyRateLimited } = await this.deliverShares(targets, {
      v: 2,
      conversationId,
      sessionId: record.sessionId,
      sessionKey: exportedKey,
      keyType: 'exported',
      senderUserId: this.userId,
      senderDeviceId: this.deviceId,
    });

    record.pendingShareFailures = stillPending;
    // Rate-limited rounds do not consume the bounded budget: a 429 says
    // nothing about the target, and a large first fanout can take several
    // backoff windows to drain within per-minute limits.
    record.shareRetryCount =
      stillPending.length === 0 ? 0
      : onlyRateLimited ? (record.shareRetryCount ?? 0)
      : (record.shareRetryCount ?? 0) + 1;
    record.lastShareAttemptAt = Date.now();
    await this.vault.putOutboundGroupSession(conversationId, record);
  }

  /**
   * Create a fresh outbound session and fan its key out to every device of both
   * participants (except this one, which imports the key directly — D7).
   * Undeliverable shares are remembered so the next send re-keys and retries.
   */
  private async rotateGroupSession(
    conversationId: string,
    peerUserId: string,
    peer: E2EPinnedDeviceList,
    own: E2EPinnedDeviceList,
    previous: { session: EngineGroupSession; record: OutboundGroupSessionRecord } | null
  ): Promise<{ session: EngineGroupSession; record: OutboundGroupSessionRecord }> {
    const session = new EngineGroupSession();
    const sessionId = session.sessionId();
    // MUST be exported before the first encrypt so importers start at index 0
    const sessionKey = session.sessionKey();

    // Decrypt-to-self: this device never receives its own share.
    await this.importInboundGroupSession(sessionKey, {
      sessionId,
      conversationId,
      senderUserId: this.userId,
      senderDeviceId: this.deviceId,
      createdHere: true,
    });

    const targets = [
      ...peer.devices.map((d) => ({ userId: peerUserId, deviceId: d.deviceId })),
      ...own.devices.filter((d) => d.deviceId !== this.deviceId).map((d) => ({ userId: this.userId, deviceId: d.deviceId })),
    ];

    const { pending } = await this.deliverShares(targets, {
      v: 2,
      conversationId,
      sessionId,
      sessionKey,
      senderUserId: this.userId,
      senderDeviceId: this.deviceId,
    });

    const record: OutboundGroupSessionRecord = {
      pickle: session.pickle(this.vault.pickleKey()),
      sessionId,
      createdAt: Date.now(),
      messageCount: 0,
      deviceListVersions: { [peerUserId]: peer.listVersion, [this.userId]: own.listVersion },
      deviceListFingerprints: {
        [peerUserId]: deviceSetFingerprint(peer.devices),
        [this.userId]: deviceSetFingerprint(own.devices),
      },
      pendingShareFailures: pending,
      shareRetryCount: 0,
      lastShareAttemptAt: Date.now(),
    };

    previous?.session.free();
    const entry = { session, record };
    this.outbound.set(conversationId, entry);
    await this.vault.putOutboundGroupSession(conversationId, record);
    return entry;
  }

  private async ensureGroupSession(
    conversationId: string,
    peerUserId: string
  ): Promise<{ session: EngineGroupSession; record: OutboundGroupSessionRecord }> {
    // BOTH lists are fetched fresh. Stale peer data would keep feeding session
    // keys to a revoked device; stale OWN data silently skips the fanout to a
    // device the user just added, leaving those messages permanently
    // unreadable there (caught by the live multi-device test). In-flight
    // coalescing collapses concurrent sends into one request, and e2eStatus is
    // budgeted (300/min) for two reads per message.
    const [peer, own] = await Promise.all([
      this.fetchDeviceList(peerUserId, true),
      this.fetchDeviceList(this.userId, true),
    ]);
    // Every device of the peer failed signature verification (or they revoked
    // them all): encrypting anyway would produce ciphertext nobody can read,
    // while the UI reported the message as sent.
    if (peer.devices.length === 0) {
      // Nothing published at all: a normal state for an account that has not
      // opened the app yet. If they DID publish devices and none survived
      // verification, that is a different and much less reassuring story, and
      // it keeps its own error rather than being reported as "not set up".
      if (peer.servedDeviceCount === 0) throw new E2EPeerNotReadyError(peerUserId);
      throw new Error(`no usable E2E device for ${peerUserId}`);
    }

    const current = await this.loadOutbound(conversationId);
    if (current && !this.needsRotation(current.record, peerUserId, peer, own)) {
      await this.retryPendingShares(conversationId, current);
      return current;
    }
    // A session rotated by age or message count (still keyed for both fresh
    // device sets) first retries its undelivered shares: the rotation keeps
    // only the new session's, and every target of this retry is a device both
    // fresh lists still name. A rotation caused by a changed device set
    // retries nothing: a target may be a device the fresh lists no longer
    // name (a revoked one), and the old key must not reach it.
    if (current && this.keyedForDeviceSets(current.record, peerUserId, peer, own)) {
      await this.retryPendingShares(conversationId, current, true);
    }
    return this.rotateGroupSession(conversationId, peerUserId, peer, own, current);
  }

  // ─── Secure-channel group sessions (scope `ch:{channelId}`) ────────────────
  //
  // Same Megolm machinery as DMs, generalized from one peer to a member set.
  // The one NEW rotation trigger is a member-set change, and it is what makes
  // the product guarantees structural:
  //  - member REMOVED → the next send creates a session the removed member
  //    never receives (they keep at most the old session = messages they were
  //    already entitled to read);
  //  - member ADDED → the next send creates a fresh session, and the invitee
  //    never receives any earlier session key → no history, by construction.

  /**
   * Whether a channel session was keyed for exactly these members and device
   * sets. The fingerprint map's keys ARE the member set the session was keyed
   * for (every member gets an entry at rotation, even device-less ones), so
   * an extra or missing key is a membership change.
   */
  private keyedForMembers(
    record: OutboundGroupSessionRecord,
    lists: Map<string, E2EPinnedDeviceList>
  ): boolean {
    const fingerprints = record.deviceListFingerprints ?? {};
    const recordedMembers = Object.keys(fingerprints).sort();
    const currentMembers = [...lists.keys()].sort();
    if (
      recordedMembers.length !== currentMembers.length ||
      recordedMembers.some((id, i) => id !== currentMembers[i])
    ) {
      return false;
    }
    for (const [userId, list] of lists) {
      if (fingerprints[userId] !== deviceSetFingerprint(list.devices)) return false;
    }
    return true;
  }

  private needsChannelRotation(
    record: OutboundGroupSessionRecord,
    lists: Map<string, E2EPinnedDeviceList>
  ): boolean {
    if (!this.keyedForMembers(record, lists)) return true;
    if (record.messageCount >= E2E_LIMITS.GROUP_SESSION_MAX_MESSAGES) return true;
    // a session dated ahead of the clock (set back since) rotates now
    if (!isYoungerThan(record.createdAt, E2E_LIMITS.GROUP_SESSION_MAX_AGE_MS)) return true;
    return false;
  }

  private async rotateChannelGroupSession(
    scope: string,
    lists: Map<string, E2EPinnedDeviceList>,
    previous: { session: EngineGroupSession; record: OutboundGroupSessionRecord } | null
  ): Promise<{ session: EngineGroupSession; record: OutboundGroupSessionRecord }> {
    const session = new EngineGroupSession();
    const sessionId = session.sessionId();
    // MUST be exported before the first encrypt so importers start at index 0
    const sessionKey = session.sessionKey();

    // Decrypt-to-self: this device never receives its own share.
    await this.importInboundGroupSession(sessionKey, {
      sessionId,
      conversationId: scope,
      senderUserId: this.userId,
      senderDeviceId: this.deviceId,
      createdHere: true,
    });

    const targets: Array<{ userId: string; deviceId: string }> = [];
    const deviceListVersions: Record<string, number> = {};
    const deviceListFingerprints: Record<string, string> = {};
    for (const [userId, list] of lists) {
      deviceListVersions[userId] = list.listVersion;
      deviceListFingerprints[userId] = deviceSetFingerprint(list.devices);
      for (const d of list.devices) {
        if (userId === this.userId && d.deviceId === this.deviceId) continue;
        targets.push({ userId, deviceId: d.deviceId });
      }
    }

    const { pending } = await this.deliverShares(targets, {
      v: 2,
      conversationId: scope,
      sessionId,
      sessionKey,
      senderUserId: this.userId,
      senderDeviceId: this.deviceId,
    });

    const record: OutboundGroupSessionRecord = {
      pickle: session.pickle(this.vault.pickleKey()),
      sessionId,
      createdAt: Date.now(),
      messageCount: 0,
      deviceListVersions,
      deviceListFingerprints,
      pendingShareFailures: pending,
      shareRetryCount: 0,
      lastShareAttemptAt: Date.now(),
    };

    previous?.session.free();
    const entry = { session, record };
    this.outbound.set(scope, entry);
    await this.vault.putOutboundGroupSession(scope, record);
    return entry;
  }

  private async ensureChannelGroupSession(
    channelId: string
  ): Promise<{
    session: EngineGroupSession;
    record: OutboundGroupSessionRecord;
    notReadyUserIds: string[];
  }> {
    const scope = e2eChannelScope(channelId);
    // Authoritative, per-send: rotation-on-removal must never depend on a
    // socket event having been delivered.
    const { members, lists, unverifiableUserIds } = await this.fetchChannelDeviceLists(channelId);
    if (members.length === 0) throw new Error(`not a member of channel ${channelId}`);
    if (members.length > E2E_LIMITS.SECURE_CHANNEL_MEMBER_CAP) {
      throw new Error('channel exceeds the secure member cap');
    }
    if (unverifiableUserIds.length > 0) {
      // Same stance as the DM path's "no usable E2E device": a directory that
      // serves only unverifiable devices for a member is not a member who
      // hasn't onboarded, and quietly excluding them would hide it.
      throw new Error(`no usable E2E device for ${unverifiableUserIds.join(', ')}`);
    }

    // Members with NO published devices (never opened the app since E2E): the
    // room keeps working — they simply cannot read until they onboard, and the
    // UI surfaces who. (Blocking the whole channel on one dormant account
    // would let any invitee accidentally freeze the room.)
    const notReadyUserIds = members
      .map((m) => m.userId)
      .filter((id) => id !== this.userId && (lists.get(id)?.devices.length ?? 0) === 0);

    const current = await this.loadOutbound(scope);
    if (current && !this.needsChannelRotation(current.record, lists)) {
      await this.retryPendingShares(scope, current);
      return { ...current, notReadyUserIds };
    }
    // As in ensureGroupSession: a rotation by age or message count (the same
    // members with the same device sets) first retries the old session's
    // undelivered shares; a changed member or device set retries nothing, so
    // a removed member or a revoked device never receives the old key.
    if (current && this.keyedForMembers(current.record, lists)) {
      await this.retryPendingShares(scope, current, true);
    }
    const rotated = await this.rotateChannelGroupSession(scope, lists, current);
    return { ...rotated, notReadyUserIds };
  }

  private async clearOutboundGroupSessions(): Promise<void> {
    for (const { session } of this.outbound.values()) session.free();
    this.outbound.clear();
    await this.vault.deleteAllOutboundGroupSessions();
  }

  // ─── Key-share inbox ────────────────────────────────────────────────────────

  /**
   * Claim this device's pending key shares under a lease and import the group
   * sessions they carry (spec §12.3). Olm pre-key bodies are one-shot, so the
   * server hands a share to one claim at a time; it deletes one only when this
   * device acknowledges it (POST /e2e/keyshares/ack), and hands out again,
   * once its lease has passed, one that never was. A server from before
   * leases ignores the request for one and deletes what it hands out: its
   * answer carries no lease, and nothing of it is acknowledged.
   *
   * Every claimed page is written to the vault (`pks:`) before anything is
   * done with it, and each share leaves it only once it is imported, found
   * imported already, or found unusable, which is also when its
   * acknowledgement is owed (`pka:`): a run cut short (a logout, the teardown
   * deadline, a closed window) leaves the rest there, and the next run starts
   * with them. So does a share whose sender cannot be looked up right now (see
   * E2EShareDeferredError), up to MAX_PENDING_SHARE_ATTEMPTS runs, and one
   * whose session could not be stored (its Olm decrypt is not committed, see
   * olmDecryptStaged); neither is acknowledged meanwhile, so the server hands
   * it out again after its lease, and the run that gets it leaves the kept
   * copy as it is (notHeldYet). The acknowledgements owed are sent beside the
   * run, started before its first claim and after each page and awaited by
   * nobody (sendShareAcksDetached), never after a dispose. A claim that gets
   * no answer may have leased its page anyway: it is claimed again once that
   * lease has passed (claimAgainAfterLease).
   *
   * A kept share is imported before any newer Olm message of its sender
   * device (importKeptSharesFrom), unless that import fails: the message is
   * then decrypted anyway. Known residual (docs/e2e-dm-spec.md §12.3): a share
   * still in the inbox has no such guard, and neither has one whose store or
   * import keeps failing. A call signal or a voice key of that device
   * decrypted ahead of it leaves its message only to vodozemac's skipped
   * message keys (40 per receiving chain, 5 chains per session), and past
   * those bounds it is discarded as unusable once claimed.
   *
   * Callers must already hold the serial queue (this mutates Olm state).
   */
  private async claimKeyShares(): Promise<number> {
    return (await this.claimKeyShareRun()).imported;
  }

  /**
   * claimKeyShares, with whether the run emptied the inbox (`drained`): it
   * reached a page shorter than a full one (or an empty answer) before any cap
   * on pages or requests and before a dispose. A run that fails rejects.
   */
  private claimKeyShareRun(): Promise<ClaimRun> {
    if (this.claimInFlight) return this.claimInFlight;
    // No disposal check of its own: every caller runs on the queue, which
    // starts nothing for a disposed service, and a closed vault fails first.
    const run = (async () => {
      // Senders whose shares wait in this run: a later share of theirs waits
      // behind, since it may ride the Olm session an earlier one sets up.
      const deferredSenders = new Set<string>();
      // What earlier runs and starts still owe the server, as the vault has it
      await this.loadShareAcks();
      // Kept shares first: they are older than anything still on the server.
      let imported = await this.processPendingShares(await this.listKeptShares(), deferredSenders);
      await this.capShareAcks();
      // Started before the first claim, never waited for: what the server
      // hands out again meanwhile is recognised by its owed id (notHeldYet)
      this.sendShareAcksDetached();
      // Drain every page: the inbox is oldest-first and capped per response, so
      // stopping at one page would let queued older shares delay a live one.
      // A page of shares all held here already does not count (MAX_CLAIM_REQUESTS).
      let pages = 0;
      // The count of lost answers (lostClaimRetries) starts again only for a run
      // in which a claim was answered and none lost its answer.
      let answeredInRun = false;
      let lostInRun = false;
      let drained = false;
      try {
        for (let request = 0; request < MAX_CLAIM_REQUESTS && pages < MAX_CLAIM_PAGES; request++) {
          // Disposed meanwhile: this page is imported (dispose() waits for it),
          // the next one stays on the server.
          if (this.disposed) break;
          // Still this page's vault: a claim leases its page on the server, and
          // a page another tab took the vault from could not keep it
          await this.vault.assertOwner();
          if (this.disposed) break;
          // When a claim last left this vault: an answer that never comes back
          // (this page closing included) leaves its page leased, unseen by the
          // next start's claim for a while (claimSentBeforeStart). Advisory:
          // a failed write costs no claim (a later start then may not see
          // that lease; the fallback key's other conditions still hold).
          // Except a vault a newer version raised meanwhile (vault.ts,
          // VAULT_DB_VERSION): nothing the claim hands out could be stored
          // here, so it is not sent. (A claim already sent when the raise
          // lands leases its page; the server hands it out again later.)
          try {
            await this.vault.putClaimSent();
          } catch (err) {
            if (isE2ESessionEnded(err) || isVaultNewerThanBuild(err)) throw err;
            console.warn('e2e: the time of this key-share claim could not be recorded:', errText(err));
          }
          if (this.disposed) break;
          // The unguarded client: an answer that comes back after the teardown
          // (the dispose deadline passed) still holds shares this device has not
          // stored, and must reach the vault rather than be thrown away.
          this.claimPageInFlight = true;
          const res = await this.client
            .get(`/e2e/keyshares?deviceId=${encodeURIComponent(this.deviceId)}&lease=1`, {
              timeout: KEYSHARE_REQUEST_TIMEOUT_MS,
            })
            .catch((err: unknown) => {
              // no answer to write: the connection kept for one is not needed
              if (this.tornDown) this.vault.releaseLateConnection();
              // the server may have leased this page all the same
              else if (answerLost(err)) {
                lostInRun = true;
                this.claimAgainAfterLease();
              }
              // a refusal is an answer: the next lost one counts from zero
              else this.lostClaimRetries = 0;
              throw err;
            })
            .finally(() => {
              this.claimPageInFlight = false;
            });
          answeredInRun = true;
          if (this.tornDown) {
            // Torn down while the answer was on its way: write it raw on the
            // connection the teardown kept for it, for the next start, and stop.
            // The release covers the parsing too: a malformed answer must not
            // keep that connection open.
            try {
              await this.vault.writePendingSharesLate(this.notHeldYet(claimedPageEntries(res).entries));
            } finally {
              this.vault.releaseLateConnection();
              // a newer service on this vault has not listed these (lateShareWrites)
              lateShareWrites.set(this.vaultName, (lateShareWrites.get(this.vaultName) ?? 0) + 1);
            }
            throw new E2EServiceDisposedError();
          }
          // Written before anything else is done
          const { served, entries } = claimedPageEntries(res);
          if (served === 0) {
            drained = true;
            break;
          }
          const fresh = this.notHeldYet(entries);
          // every element read, and every one held here already: not a page that counts
          if (fresh.length > 0 || entries.length < served) pages++;
          await this.keepShares(fresh);
          imported += await this.processPendingShares(fresh, deferredSenders);
          await this.capShareAcks();
          // Not once disposed: the next start sends what this page settled
          this.sendShareAcksDetached();
          // the server's count, malformed elements included, decides whether more pages wait
          if (served < E2E_LIMITS.KEYSHARE_CLAIM_MAX) {
            drained = true;
            break;
          }
        }
      } finally {
        if (answeredInRun && !lostInRun) this.lostClaimRetries = 0;
      }
      return { imported, drained };
    })().finally(() => {
      this.claimInFlight = null;
    });
    this.claimInFlight = run;
    return run;
  }

  /**
   * A claim got no answer (a network error, its deadline), and the server may
   * have leased its page all the same: those shares go to no claim until the
   * lease passes, and nothing else claims again before the next decrypt miss
   * or start. One timer queues a claim once the lease has passed; a later lost
   * answer re-arms it, dispose() clears it. LOST_CLAIM_RETRY_MAX in a row at
   * most (none while the device is offline: not armed, not counted), so a
   * device that stays offline stops; a run that ends with no lost claim (one
   * at least answered) starts the count again (claimKeyShares).
   */
  private claimAgainAfterLease(): void {
    if (this.disposed || this.lostClaimRetries >= LOST_CLAIM_RETRY_MAX) return;
    // Offline: nothing is armed and the attempt is not counted; the fetches of
    // the reconnect cause the next claim.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.lostClaimRetries++;
    clearTimeout(this.lostClaimTimer);
    this.lostClaimTimer = setTimeout(() => {
      this.lostClaimTimer = undefined;
      if (this.disposed) return;
      this.enqueue(() => this.claimKeyShares()).catch((err: unknown) => {
        this.logStartupTaskFailure('key-share claim after a lost answer', err);
      });
    }, E2E_LIMITS.KEYSHARE_LEASE_MS + LOST_CLAIM_RETRY_MARGIN_MS);
  }

  // Every read, write and delete of a kept share goes through these three, so
  // keptShares stays in step with the vault. All of them run on the queue.

  /** Every kept share, oldest first; refills keptShares from what the vault holds. */
  private async listKeptShares(): Promise<Array<{ key: string; record: PendingKeyShare }>> {
    // read before the listing: a late page landing during it moves the count again
    const lateWrites = lateShareWrites.get(this.vaultName) ?? 0;
    const kept = await this.vault.listPendingShares();
    this.keptShares = new Map(kept.map(({ key, record }) => [key, keptShareSender(record)]));
    this.keptSharesLateWrites = lateWrites;
    return kept;
  }

  /** Keep claimed shares (or rewrite kept ones); noted before the write, so a failed write only over-reports. */
  private async keepShares(entries: Array<{ key: string; record: PendingKeyShare }>): Promise<void> {
    for (const { key, record } of entries) this.keptShares?.set(key, keptShareSender(record));
    await this.vault.putPendingShares(entries);
  }

  /**
   * Drop one kept share this device is done with (imported, imported already,
   * unusable, or dropped at the attempt cap); forgotten only once the vault has
   * dropped it. One a leasing claim handed out is still on the server: its
   * acknowledgement is noted as owed first, so a run cut in between leaves
   * both and never neither (the next run settles the kept copy again).
   */
  private async forgetKeptShare(key: string, record: PendingKeyShare): Promise<void> {
    const ackId = shareAckId(record);
    if (ackId) {
      await this.vault.putShareAck(ackId);
      // the newest: noted again, it moves to the end
      this.shareAcksOwed.delete(ackId);
      this.shareAcksOwed.set(ackId, Date.now());
    }
    await this.vault.deletePendingShare(key);
    this.keptShares?.delete(key);
  }

  /**
   * The entries of a claimed page this device does not hold yet. A leasing
   * claim hands a share out again once its lease has passed, and two kinds of
   * share come back that way. One kept here unacknowledged (its sender could
   * not be checked yet, its session could not be stored) keeps the record it
   * has, its refused look-ups counted, and is left to the kept pass of a run,
   * which went through it at the start of this one: written again it would
   * start its count over, and the share would be kept forever. One this
   * device is done with but still owes the acknowledgement of is acknowledged
   * with the rest of the page, never processed again. Anything else that comes
   * back (an acknowledgement confirmed, a record lost) is processed, and
   * recognised there by its session if it was imported (processPendingShares).
   * A share whose kept copy a failed write left unwritten still has an entry
   * in keptShares until the next run lists the vault: it is skipped here,
   * unacknowledged, and comes back once more after its lease.
   */
  private notHeldYet(entries: Array<{ key: string; record: PendingKeyShare }>): Array<{ key: string; record: PendingKeyShare }> {
    return entries.filter(({ key, record }) => {
      if (this.keptShares?.has(key)) return false;
      const id = record.share.id;
      return !(typeof id === 'string' && this.shareAcksOwed.has(id));
    });
  }

  /**
   * Read back the acknowledgements owed (the vault is the record: what a run a
   * dispose cut short, or an earlier start, noted there is sent by this one).
   * One older than the server's retention is dropped unsent: the share it was
   * for has been swept. So are the oldest beyond MAX_OWED_SHARE_ACKS.
   */
  private async loadShareAcks(): Promise<void> {
    const cutoff = Date.now() - E2E_LIMITS.KEYSHARE_MAX_AGE_MS;
    const owed: Array<{ id: string; at: number }> = [];
    const stale: string[] = [];
    for (const entry of await this.vault.listShareAcks()) {
      if (typeof entry?.id !== 'string') continue;
      if (typeof entry.at === 'number' && entry.at >= cutoff) owed.push({ id: entry.id, at: entry.at });
      else stale.push(entry.id);
    }
    // oldest first (the vault lists them by id)
    owed.sort((a, b) => a.at - b.at);
    this.shareAcksOwed = new Map(owed.map(({ id, at }) => [id, at]));
    if (stale.length > 0) await this.vault.deleteShareAcks(stale);
    await this.capShareAcks();
  }

  /**
   * Keep at most MAX_OWED_SHARE_ACKS owed acknowledgements, the oldest
   * dropped (see there for why that costs no key). On the queue: when a run
   * reads them back, and after each part of a run that settles shares.
   */
  private async capShareAcks(): Promise<void> {
    const excess = this.shareAcksOwed.size - MAX_OWED_SHARE_ACKS;
    if (excess <= 0) return;
    const dropped = [...this.shareAcksOwed.keys()].slice(0, excess);
    for (const id of dropped) this.shareAcksOwed.delete(id);
    console.warn(
      `e2e: dropping the ${excess} oldest owed key-share acknowledgement(s) beyond ${MAX_OWED_SHARE_ACKS} (acknowledged when their shares are handed out again)`
    );
    await this.vault.deleteShareAcks(dropped);
  }

  /**
   * Start sending the acknowledgements owed (sendShareAcks), off the queue
   * and awaited by nobody: neither a claim run nor a decrypt waiting on one
   * waits for the server to confirm an acknowledgement, or for a request that
   * never answers. One sender at a time: one already running sends what is
   * owed now when it gets there. Whether an acknowledgement or the next claim
   * reaches the server first does not matter: a share handed out again before
   * its acknowledgement is confirmed is recognised by its owed id (notHeldYet).
   */
  private sendShareAcksDetached(): void {
    if (this.shareAckSenderRunning || this.disposed || this.shareAcksOwed.size === 0) return;
    this.shareAckSenderRunning = true;
    // runs up to its first request now, so the request leaves before anything the caller sends next
    this.shareAckSending = this.sendShareAcks().catch((err: unknown) => {
      // sendShareAcks handles what it expects; nothing else awaits this promise
      console.warn('e2e: the key-share acknowledgement sender stopped:', errText(err));
    });
  }

  /**
   * Acknowledge the key shares this device is done with (spec §12.3), a page
   * of ids per request, oldest first, so the server deletes them: until none
   * is owed, a request fails, or the service is disposed. Off the queue, so
   * the vault is reached through liveVault: once disposed, nothing is sent
   * and nothing forgotten, and the vault keeps what is owed for the next
   * start (an answer that comes back after the dispose is dropped by the
   * guarded client, and the server counts nothing for it when it comes
   * again). An acknowledgement the server did not confirm stays owed and goes
   * out again after the next page of a claim run, or with the next run. A
   * confirmed id is done with whatever the server counted for it (it may have
   * gone already: acknowledged before, swept, evicted).
   */
  private async sendShareAcks(): Promise<void> {
    try {
      while (this.shareAcksOwed.size > 0 && !this.disposed) {
        const ids = [...this.shareAcksOwed.keys()].slice(0, E2E_LIMITS.KEYSHARE_ACK_MAX);
        try {
          await this.api.post(
            '/e2e/keyshares/ack',
            { deviceId: this.deviceId, ids },
            { timeout: KEYSHARE_REQUEST_TIMEOUT_MS }
          );
        } catch (err) {
          const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
          if (this.disposed || typeof status !== 'number' || !ACK_REFUSED_FOR_GOOD.has(status)) {
            // a dispose that overtook it is not a failure to report
            if (!(this.disposed && isE2ESessionEnded(err))) {
              console.warn('e2e: could not acknowledge claimed key shares (sent again by the next claim):', errText(err));
            }
            return;
          }
          // Refused for good (ACK_REFUSED_FOR_GOOD): settled like a confirmed
          // one, so it holds back none of the requests after it. Neither the
          // ids nor the server's words are logged.
          console.warn(
            `e2e: the server refused an acknowledgement of ${ids.length} claimed key share(s) for good (HTTP ${status}); not sending it again`
          );
        }
        // settled: forgotten here, then in the vault (refused once disposed)
        for (const id of ids) this.shareAcksOwed.delete(id);
        try {
          await this.liveVault.deleteShareAcks(ids);
        } catch (err) {
          if (isE2ESessionEnded(err)) return;
          // read back and sent again by the next run, which the server counts as nothing
          console.warn('e2e: could not forget acknowledged key shares:', errText(err));
        }
      }
    } finally {
      // In the step that decides to stop: a kick after it starts a new
      // sender, one before it found this one still running.
      this.shareAckSenderRunning = false;
    }
  }

  /**
   * Import kept key shares in order, removing each one that is done with. One
   * whose session reached this device already is dropped without being
   * decrypted again: a share a leasing claim handed out again (its
   * acknowledgement was lost, so its Olm message is spent), a re-share, a
   * restored backup, or a kept copy a run cut short left behind.
   */
  private async processPendingShares(
    entries: Array<{ key: string; record: PendingKeyShare }>,
    deferredSenders: Set<string>
  ): Promise<number> {
    let imported = 0;
    for (const { key, record } of entries) {
      const { share } = record;
      const sender = typeof share.senderUserId === 'string' ? share.senderUserId : '';
      try {
        if (typeof share.sessionId === 'string' && (await this.loadInbound(share.sessionId))) {
          await this.forgetKeptShare(key, record);
          continue;
        }
        if (deferredSenders.has(sender)) {
          throw new E2EShareDeferredError(`an earlier share from ${sender} is still waiting`);
        }
        const outcome = await this.importKeyShare(share);
        if (outcome.imported) imported++;
        // The group session is stored and the decrypt committed: the kept
        // copy goes, and only then the Olm state its message advanced is
        // written. Cut before this point, the share is still kept and still
        // decrypts from the state on disk.
        await this.forgetKeptShare(key, record);
        try {
          await outcome.persistOlm();
        } catch (err) {
          if (this.tornDown || err instanceof E2EServiceDisposedError || err instanceof E2EVaultClosedError) throw err;
          console.warn('e2e: could not save the Olm state a key share advanced:', errText(err));
        }
      } catch (err) {
        if (err instanceof E2EShareDeferredError) {
          deferredSenders.add(sender);
          // Counted only for a refusal, and once per start of the service:
          // every decrypt miss starts a claim run, and a page of messages
          // under unknown sessions would otherwise spend all the attempts in
          // one burst of runs.
          if (!err.definitive || this.deferralsCounted.has(key)) continue; // kept as it is
          this.deferralsCounted.add(key);
          const attempts = record.attempts + 1;
          if (attempts >= MAX_PENDING_SHARE_ATTEMPTS) {
            console.warn(`e2e: dropping a key share after ${attempts} refused look-ups of its sender:`, errText(err));
            await this.forgetKeptShare(key, record);
          } else {
            await this.keepShares([{ key, record: { ...record, attempts } }]);
          }
          continue;
        }
        // The service went away under this run: what is left stays kept
        if (this.tornDown || err instanceof E2EServiceDisposedError || err instanceof E2EVaultClosedError) {
          throw err;
        }
        if (isStorageFailure(err)) {
          // Nothing wrong with the share, only with the disk. Its Olm decrypt
          // was not committed (importKeyShare), so it is kept as it is and
          // retried by the next claim, its sender's later shares behind it.
          deferredSenders.add(sender);
          console.warn('e2e: keeping a key share whose session could not be stored (retried by the next claim):', errText(err));
          continue;
        }
        console.warn('e2e: discarding an unusable key share:', errText(err));
        await this.forgetKeptShare(key, record);
      }
    }
    return imported;
  }

  private async importKeyShare(
    share: Record<string, unknown>
  ): Promise<{ imported: boolean; persistOlm: () => Promise<void> }> {
    const senderUserId = share.senderUserId;
    const senderDeviceId = share.senderDeviceId;
    const conversationId = share.conversationId;
    const sessionId = share.sessionId;
    if (
      typeof senderUserId !== 'string' ||
      typeof senderDeviceId !== 'string' ||
      !E2E_DEVICE_ID_RE.test(senderDeviceId) ||
      typeof conversationId !== 'string' ||
      typeof sessionId !== 'string' ||
      typeof share.body !== 'string'
    ) {
      throw new Error('malformed key share');
    }
    // A share naming the deleted-account placeholder as its sender can never
    // be imported: unusable for good (discarded and acknowledged), and its
    // sender is never looked up
    if (namesDeletedParticipant(senderUserId)) throw new Error('key share names a deleted account as its sender');
    const envelope = parseE2EEnvelope(share.body);
    if (!envelope || envelope.e !== E2E_ENGINE_OLM1) throw new Error('key share body is not an olm1 envelope');

    // The sender may be a device we have never seen — fetch and verify its
    // list before trusting anything it says.
    let identity = await this.vault.getIdentity(senderUserId, senderDeviceId);
    if (!identity) {
      try {
        await this.fetchDeviceList(senderUserId, true);
      } catch (err) {
        // A changed identity is a verdict on the sender; anything else (signed
        // out, offline, refused, disposed) only means "not now", and the share
        // is kept for a later run rather than lost.
        if (err instanceof E2EIdentityChangedError) throw err;
        throw new E2EShareDeferredError(
          `sender ${senderUserId} could not be looked up: ${errText(err)}`,
          isDefinitiveRefusal(err)
        );
      }
      identity = await this.vault.getIdentity(senderUserId, senderDeviceId);
    }
    if (!identity) throw new Error(`unknown sender device ${senderUserId}/${senderDeviceId}`);

    // Decrypted on a copy of the Olm state; the live state moves past the
    // message once the group session is stored, and is written by the caller
    // after the kept copy is removed (olmDecryptStaged)
    const staged = await this.olmDecryptStaged(senderUserId, senderDeviceId, envelope);
    if (staged === null) throw new Error('no Olm session for this key share');

    try {
      const payload = JSON.parse(staged.text) as E2EKeySharePayload;
      if (
        payload?.v !== 2 ||
        typeof payload.sessionKey !== 'string' ||
        payload.sessionId !== sessionId ||
        payload.conversationId !== conversationId ||
        // attribution is authenticated by the Olm session it arrived over
        payload.senderUserId !== senderUserId ||
        payload.senderDeviceId !== senderDeviceId
      ) {
        throw new Error('key share payload does not match its envelope');
      }

      const imported = await this.importInboundGroupSession(payload.sessionKey, {
        keyType: payload.keyType === 'exported' ? 'exported' : 'session',
        sessionId,
        conversationId,
        senderUserId,
        senderDeviceId,
      });
      // stored: only now does the live Olm state move past this message
      return { imported, persistOlm: staged.commit() };
    } catch (err) {
      // An unusable share is discarded, so its message is consumed and the
      // Olm state it advanced saved now. A run cut short (the service went
      // away) or a storage failure commits nothing: the share stays kept, and
      // its message still decrypts, in this session as from the state on disk.
      const keptForLater =
        this.tornDown || err instanceof E2EServiceDisposedError || err instanceof E2EVaultClosedError || isStorageFailure(err);
      if (!keptForLater) await staged.commit()();
      throw err;
    }
  }

  // ─── Encrypt / decrypt ──────────────────────────────────────────────────────

  /**
   * Encrypt one DM under the conversation's group session, re-keying (and
   * re-sharing) first whenever a rotation trigger fired (D9).
   */
  async encryptMessage(
    conversationId: string,
    peerUserId: string,
    plaintext: string
  ): Promise<{ envelope: string; position: E2EMessagePosition }> {
    // nothing is encrypted, and no key shared, to the deleted-account placeholder
    refuseDeletedParticipant(peerUserId);
    return this.enqueue(async () => {
      const { session, record } = await this.ensureGroupSession(conversationId, peerUserId);
      // Read BEFORE encrypt(), which advances the ratchet: this is the index a
      // receiver's decrypt reports. The send path binds it to the id the POST
      // returns (cachePlaintext) — our own sends are read from the cache, never
      // decrypted, so nothing else would stop a replay of our own old message.
      const messageIndex = session.messageIndex();
      const body = session.encrypt(plaintext);
      record.messageCount += 1;
      record.pickle = session.pickle(this.vault.pickleKey());
      await this.vault.putOutboundGroupSession(conversationId, record);
      return {
        envelope: buildMegolmEnvelope(record.sessionId, body),
        position: { sessionId: record.sessionId, messageIndex },
      };
    });
  }

  /**
   * Encrypt one secure-channel message. `notReadyUserIds` lists members with
   * no published E2E device (they cannot read until they onboard) so the UI
   * can say who, instead of the room failing or lying.
   */
  async encryptChannelMessage(
    channelId: string,
    plaintext: string
  ): Promise<{ envelope: string; position: E2EMessagePosition; notReadyUserIds: string[] }> {
    return this.enqueue(async () => {
      const scope = e2eChannelScope(channelId);
      const { session, record, notReadyUserIds } = await this.ensureChannelGroupSession(channelId);
      // before encrypt(): see encryptMessage
      const messageIndex = session.messageIndex();
      const body = session.encrypt(plaintext);
      record.messageCount += 1;
      record.pickle = session.pickle(this.vault.pickleKey());
      await this.vault.putOutboundGroupSession(scope, record);
      return {
        envelope: buildMegolmEnvelope(record.sessionId, body),
        position: { sessionId: record.sessionId, messageIndex },
        notReadyUserIds,
      };
    });
  }

  // ─── Device-sealed payloads (call signaling, spec §20) ─────────────────────

  /**
   * Olm-encrypt an arbitrary payload to ONE specific device and return the
   * olm1 envelope string. The session establishment path verifies the
   * device's binding signature and TOFU-pins its identity, so this throws
   * E2EIdentityChangedError on a pin mismatch and E2EPeerNotReadyError when
   * the peer has published nothing — callers abort, never degrade.
   */
  async encryptToDevice(userId: string, deviceId: string, plaintext: string): Promise<string> {
    // no device, no session, no call signal or voice key for the placeholder
    refuseDeletedParticipant(userId);
    return this.enqueue(async () => {
      const olm = await this.ensureOlmSession(userId, deviceId);
      const { messageType, body } = olm.encrypt(plaintext) as { messageType: 0 | 1; body: string };
      await this.persistOlmSession(userId, deviceId, olm);
      return buildE2EEnvelope(messageType, body);
    });
  }

  /**
   * Decrypt an olm1 envelope that MUST come from one specific device. Returns
   * null on any failure (bad envelope, wrong device, tampered ciphertext,
   * replay) — the sender-device binding is what makes a server-substituted
   * payload fail instead of silently succeeding.
   *
   * The one exception to null: an unknown sender device whose fetch reveals a
   * PIN MISMATCH throws E2EIdentityChangedError — that is "the person you are
   * talking to changed", which callers must surface, never swallow as a
   * dropped packet.
   */
  async decryptFromDevice(userId: string, deviceId: string, envelopeStr: string): Promise<string | null> {
    // its answer to anything that cannot be decrypted: no list fetched, no session set up
    if (namesDeletedParticipant(userId)) return null;
    const envelope = parseE2EEnvelope(envelopeStr);
    if (!envelope || envelope.e !== E2E_ENGINE_OLM1) return null;
    // First contact with this sender device: verify + TOFU-pin its identity
    // via the device list (importKeyShare pattern) — inbound pre-key sessions
    // bind to the PINNED curve25519 key, so an unpinned device cannot decrypt.
    // Off the queue, hence liveVault.
    if (!(await this.liveVault.getIdentity(userId, deviceId))) {
      await this.fetchDeviceList(userId, true);
    }
    return this.enqueue(async () => {
      try {
        // older messages of this device first (see importKeptSharesFrom)
        try {
          await this.importKeptSharesFrom(userId, deviceId);
        } catch (err) {
          if (isE2ESessionEnded(err)) throw err;
          // The shares stay kept for the next claim; the message given here
          // is decrypted anyway (a dropped call signal stalls the call).
          console.warn(
            `e2e: could not import the kept key shares of ${userId}/${deviceId} before its message:`,
            errText(err)
          );
        }
        return await this.olmDecryptFromDevice(userId, deviceId, envelope as E2EOlmEnvelope);
      } catch (err) {
        console.warn(`e2e: device-sealed decrypt from ${userId}/${deviceId} failed:`, errText(err));
        return null;
      }
    });
  }

  /**
   * Import the key shares of one sender device still kept from a claim (its
   * look-up failed then), oldest first, before a newer Olm message of that
   * device is decrypted. They ride the same pairwise session, and the socket
   * brings a call's signals or a voice key ahead of them: decrypted first,
   * those would leave a kept share's message only to vodozemac's skipped
   * message keys, whose receiving chains a few turns of a call push out
   * (spec §12.3). The device is pinned by now (decryptFromDevice), so this
   * asks the server nothing, not even the acknowledgement of what it imports:
   * that is owed, and the next claim run sends it, never a request on the way
   * to a call signal. Callers must hold the serial queue.
   */
  private async importKeptSharesFrom(userId: string, deviceId: string): Promise<void> {
    const sender = `${userId}|${deviceId}`;
    // nothing kept from this device: no vault read on the way to every call signal
    // (an index an earlier service's late page outdated counts as unknown)
    const index = this.keptShares;
    const current = this.keptSharesLateWrites === (lateShareWrites.get(this.vaultName) ?? 0);
    if (index && current && ![...index.values()].includes(sender)) return;
    const kept = (await this.listKeptShares()).filter(({ record }) => keptShareSender(record) === sender);
    if (kept.length > 0) await this.processPendingShares(kept, new Set());
  }

  /**
   * Cache plaintext under the server-assigned message id (spec §7.2). With a
   * `position` (an own send or edit, from encryptMessage/encryptChannelMessage)
   * the ratchet position is bound to this id + version as well: own messages
   * are read from this cache and never decrypted, so nothing else would bind
   * them, and the server could re-serve our own old ciphertext under a new id.
   */
  async cachePlaintext(
    messageId: string,
    conversationId: string,
    text: string,
    editedAt?: string | null,
    meta?: { authorId?: string; createdAt?: string; position?: E2EMessagePosition }
  ): Promise<void> {
    const version = editedAt ?? null;
    const position = meta?.position;
    // Serialised with the decrypt path: the socket echo of this very message
    // can be mid-decrypt, and its position check must see either none of this
    // write or all of it — half of it reads as an older version of itself.
    return this.enqueue(async () => {
      if (position) {
        const bound = await this.vault.getMessagePosition(position.sessionId, position.messageIndex);
        // The socket echo may have been decrypted (and bound) before the POST
        // answered: the same binding, left as it is.
        if (!bound || bound.messageId !== messageId || bound.editedAt !== version) {
          if (bound) {
            // A position produced moments ago already names another message: the
            // server showed our ciphertext under two ids. Our own POST/PATCH
            // answer is the send-time truth.
            console.warn(
              `e2e: own message ${messageId} rebinds a ratchet position the server showed as ${bound.messageId}`
            );
          }
          await this.vault.putMessagePosition(position.sessionId, position.messageIndex, {
            messageId,
            editedAt: version,
          });
        }
      }
      // A message at or below a floor this account cleared its history to
      // (clearedFloors.ts) is never cached again, judged here, inside the
      // queue task, so a send answered just before the removal and cached
      // after it writes nothing the purge's walk may already have passed.
      // The position stays bound: the replay firewall keeps every binding.
      if (this.clearedForThisAccount(conversationId, meta?.createdAt)) return;
      await this.vault.putPlaintext(messageId, {
        conversationId,
        text,
        editedAt: version,
        ...(meta?.authorId && { authorId: meta.authorId }),
        ...(meta?.createdAt && { createdAt: meta.createdAt }),
        ...(position && { sessionId: position.sessionId, messageIndex: position.messageIndex }),
      });
    });
  }

  /**
   * Whether a row or entry of `scope` written at `createdAt` lies at or below
   * the floor this service's account cleared that conversation's history to
   * (clearedFloors.ts). A secure channel's scope (`ch:{id}`) never has one:
   * a floor is taken only for an id that passes OPAQUE_ID_RE, which the colon
   * fails, in dmClearedHistory.applyClearedFloor and again in
   * raiseClearedFloor, so a server cannot name a channel's scope. Asked
   * synchronously at every `pt:` write and read: from the moment a floor is
   * known nothing at or below it is cached, answered or found.
   */
  private clearedForThisAccount(scope: string, createdAt: unknown): boolean {
    return isAtOrBelowClearedFloor(this.userId, scope, createdAt);
  }

  /**
   * Whether a plaintext-cache entry may answer for a message id the SERVER
   * named. The entry answers only for the scope (conversation id, or
   * `ch:{channelId}`) it was decrypted under and, when it recorded one, for
   * the author who wrote it — otherwise a server that relabels an authentic
   * message's author, or moves its id into another container, would have the
   * cache vouch for the forgery that the ratchet's own bindings
   * (decryptGroupMessage) refuse. `editedAt` given requires that exact version
   * (edits produce new ciphertext under the same id); omitted, any version
   * answers (e.g. reply previews).
   */
  private cacheEntryAnswers(
    cached: { conversationId: string; authorId?: string; editedAt?: string | null },
    expected: { scope: string; authorId?: string; editedAt?: string | null },
  ): boolean {
    if (cached.conversationId !== expected.scope) return false;
    if (expected.authorId !== undefined && cached.authorId !== undefined && cached.authorId !== expected.authorId) return false;
    if (expected.editedAt !== undefined && (cached.editedAt ?? null) !== (expected.editedAt ?? null)) return false;
    return true;
  }

  /**
   * Drop the cache entry of one message, when it is of `scope` and written by
   * `authorId`: a decrypt that was already running when its conversation
   * turned read-only wrote it after the conversation's purge may have walked
   * past it. On the serial queue, so after the decrypt that wrote it.
   */
  async forgetCachedPlaintext(
    messageId: string,
    expected: { scope: string; authorId: string },
    opts: { mark?: string } = {},
  ): Promise<void> {
    return this.enqueue(async () => {
      try {
        const cached = await this.vault.getPlaintext(messageId);
        if (!cached || cached.conversationId !== expected.scope || cached.authorId !== expected.authorId) return;
        await this.vault.deletePlaintext(messageId);
      } catch (err) {
        // The entry may still be there: a scope recorded as purged under
        // `mark` is not any more, so the next walk of it runs again
        if (opts.mark && !isE2ESessionEnded(err)) await this.voidPurgeRecord(opts.mark, expected.scope);
        throw err;
      }
    });
  }

  /**
   * Whether a purge under `mark` has ended for `scope` (its mark in the vault):
   * a boolean once the marks are read (one range read at the start of the
   * service, or at the first question), a promise only until then. A read that
   * fails answers false, logged once per attempt; for PURGE_MARK_RETRY_MS after
   * it, every question answers false at once, with no new read.
   */
  scopePurged(mark: string, scope: string): boolean | Promise<boolean> {
    const loaded = this.purgeMarks.get(mark);
    if (loaded) return loaded.has(scope);
    // a failure dated ahead of the clock (set back since) holds no wait
    if (isYoungerThan(this.purgeMarkLoadFailedAt.get(mark), PURGE_MARK_RETRY_MS)) return false;
    return this.loadPurgeMarks(mark).then(
      (scopes) => scopes.has(scope),
      () => false,
    );
  }

  private loadPurgeMarks(mark: string): Promise<Set<string>> {
    const inFlight = this.purgeMarkLoads.get(mark);
    if (inFlight) return inFlight;
    const load = this.liveVault.listPurgedScopes(mark).then(
      (scopes) => {
        const set = new Set(scopes);
        // marks written meanwhile (this service's own purges) are kept
        for (const scope of this.purgeMarksWritten.get(mark) ?? []) set.add(scope);
        this.purgeMarksWritten.delete(mark);
        this.purgeMarks.set(mark, set);
        this.purgeMarkLoadFailedAt.delete(mark);
        return set;
      },
      (err: unknown) => {
        this.purgeMarkLoads.delete(mark);
        this.purgeMarkLoadFailedAt.set(mark, Date.now());
        if (!isE2ESessionEnded(err)) console.warn(`e2e: the "${mark}" purge marks could not be read:`, errText(err));
        throw err;
      },
    );
    this.purgeMarkLoads.set(mark, load);
    return load;
  }

  /** A walk of this scope running now must not write the mark when it ends (purgeCachedPlaintexts). */
  private voidRunningWalks(mark: string, scope: string): void {
    const key = `${mark}:${scope}`;
    this.purgeMarkVoids.set(key, (this.purgeMarkVoids.get(key) ?? 0) + 1);
  }

  /**
   * A removal under `mark` failed (inside a queue task): the scope's record in
   * the vault goes, so its next walk runs again, and a walk running now writes
   * none. The in-memory mark stays: it feeds the display gate alone, and the
   * scope is still held read-only (the walk decision reads the vault).
   */
  private async voidPurgeRecord(mark: string, scope: string): Promise<void> {
    this.voidRunningWalks(mark, scope);
    try {
      await this.vault.deletePurgeMark(mark, scope);
    } catch (err) {
      console.warn(`e2e: the "${mark}" purge mark of a scope could not be cleared:`, errText(err));
    }
  }

  /**
   * Clear the mark of these scopes, in the vault and in memory, on the serial
   * queue: a conversation list served them live, so they are gated as live
   * again (what was purged stays purged). A walk running for one writes no
   * mark for it. A scope that holds no mark costs a delete of nothing; one
   * whose record could not be deleted is logged, and is held again by a later
   * session until its first list clears it.
   */
  async clearPurgeMarks(mark: string, scopes: readonly string[]): Promise<void> {
    this.assertLive();
    const wanted = [...new Set(scopes)].filter((scope) => typeof scope === 'string' && scope.length > 0);
    if (wanted.length === 0) return;
    // in memory at once: the gate asks before the queue gets here
    const forget = () => {
      for (const scope of wanted) {
        this.voidRunningWalks(mark, scope);
        this.purgeMarks.get(mark)?.delete(scope);
        this.purgeMarksWritten.get(mark)?.delete(scope);
      }
    };
    forget();
    await this.enqueue(async () => {
      // a read of the marks in flight lands first, so it cannot bring a cleared scope back
      await this.purgeMarkLoads.get(mark)?.catch((err: unknown) => {
        console.debug(`e2e: the "${mark}" purge marks were not read before a clear:`, errText(err));
      });
      forget();
      for (const scope of wanted) {
        try {
          await this.vault.deletePurgeMark(mark, scope);
        } catch (err) {
          if (isE2ESessionEnded(err)) throw err;
          console.warn(`e2e: the "${mark}" purge mark of a scope could not be cleared:`, errText(err));
        }
      }
    });
  }

  /** Read cached plaintext for a message id the SERVER named (see cacheEntryAnswers). */
  async getCachedPlaintext(
    messageId: string,
    expected: { scope: string; authorId?: string; editedAt?: string | null },
  ): Promise<string | null> {
    const cached = await this.liveVault.getPlaintext(messageId);
    if (!cached || cached.failed) return null;
    // an entry at or below a cleared floor answers nothing (a preview, a
    // quote, an own row), from the moment the floor is known until the
    // purge's walk has removed it
    if (this.clearedForThisAccount(cached.conversationId, cached.createdAt)) return null;
    return this.cacheEntryAnswers(cached, expected) ? cached.text : null;
  }

  /**
   * Decrypt an encrypted DM. The plaintext cache is consulted first: Megolm is
   * re-decryptable so this is only an optimization there, but it is the ONLY
   * way to read legacy olm1 history (one-shot ratchet keys). Failures return a
   * marker instead of throwing so one bad message can't break the timeline.
   * The end of the session is not a failure of the message: a dispose before
   * or during the decrypt rejects (E2EServiceDisposedError, or
   * E2EVaultClosedError from the vault), which the display gate settles as
   * nothing to show (decryptMessageForDisplay).
   *
   * With `claimMissing: false` a group session this device does not hold is a
   * failure at once: no key-share claim is started for it. With
   * `storageFailureRejects: true` a failure of the vault (reading the session,
   * writing its state, the position or the plaintext) rejects instead of
   * answering `failed`: it says nothing about the message.
   */
  async decryptMessage(
    message: {
      id: string;
      conversationId: string;
      authorId: string;
      content: string;
      editedAt?: string | null;
      createdAt?: string;
    },
    opts: { claimMissing?: boolean; storageFailureRejects?: boolean } = {},
  ): Promise<DecryptResult> {
    // A row under the deleted-account placeholder: no session speaks for that
    // id, so nothing is read, claimed or decrypted for it
    if (namesDeletedParticipant(message.authorId)) return { text: '', failed: true };
    // A row at or below a floor this account cleared the conversation's
    // history to: nothing is read, claimed, decrypted or cached for it (the
    // display gate shows nothing of it)
    if (this.clearedForThisAccount(message.conversationId, message.createdAt)) return { text: '', failed: true };
    const claimMissing = opts.claimMissing ?? true;
    const storageFailureRejects = opts.storageFailureRejects ?? false;
    const version = message.editedAt ?? null;
    // off the queue: liveVault
    const cached = await this.liveVault.getPlaintext(message.id);
    // Scope-checked: a cache entry only answers for the scope it was decrypted
    // under. Without this, a server that relabels a DM message id as a
    // secure-channel message (or vice versa) would have the cache serve the
    // plaintext into the wrong container — the ratchet's scope binding
    // (decryptGroupMessage) would refuse, but the cache must not bypass it.
    //
    // Author-checked too: the entry records who wrote it, and decryptGroupMessage
    // binds the session to its sender — a cache hit must not skip that binding
    // for a row whose author the server relabelled. Version-checked always: an
    // edit is a fresh ciphertext under the same id.
    if (
      cached &&
      // the entry's own time, whatever the row says: an entry at or below a
      // cleared floor answers nothing
      !this.clearedForThisAccount(cached.conversationId, cached.createdAt) &&
      this.cacheEntryAnswers(cached, { scope: message.conversationId, authorId: message.authorId, editedAt: version })
    ) {
      return { text: cached.text, failed: cached.failed };
    }
    // cache miss OR a stale pre-edit entry: the edit is a fresh ciphertext, so
    // it decrypts like any new message and replaces the entry

    const envelope = parseE2EEnvelope(message.content);
    if (!envelope) return { text: '', failed: true };
    if (envelope.e === E2E_ENGINE_OLM1 && message.authorId === this.userId) {
      // Own legacy message missing from the cache (cleared vault / other
      // install): Olm doesn't encrypt to self, so it is unrecoverable here.
      return { text: '', failed: true };
    }

    return this.enqueue(async () => {
      try {
        // olm1 (legacy pairwise) carries no ratchet position to bind
        const decrypted =
          envelope.e === E2E_ENGINE_MEGOLM1
            ? await this.decryptGroupMessage(message, envelope.sid, envelope.b, claimMissing)
            : { text: await this.olmDecryptFromUser(message.authorId, envelope), position: undefined };
        if (decrypted === null || decrypted.text === null) return { text: '', failed: true };
        const { text, position } = decrypted;

        // The floor again, inside the task and right before the write: one
        // learnt while this decrypt ran (the removal landed meanwhile) writes
        // nothing the purge's walk may already have passed, and the row is
        // not shown (its gate asks the floor again when it settles)
        if (this.clearedForThisAccount(message.conversationId, message.createdAt)) return { text: '', failed: true };
        await this.vault.putPlaintext(message.id, {
          conversationId: message.conversationId,
          text,
          editedAt: version,
          authorId: message.authorId,
          ...(message.createdAt && { createdAt: message.createdAt }),
          ...(position && { sessionId: position.sessionId, messageIndex: position.messageIndex }),
        });
        return { text };
      } catch (err) {
        // the session ended under this decrypt: said as such, never as a marker
        if (isE2ESessionEnded(err)) throw err;
        if (storageFailureRejects && isStorageFailure(err)) throw err;
        console.warn(`e2e: failed to decrypt message ${message.id}:`, errText(err));
        return { text: '', failed: true };
      }
    });
  }

  /**
   * A group session under a `ch:` scope is a member's device saying "this
   * channel is end-to-end encrypted" — the one signal about a secure channel
   * that does not come from the channel list. Pinned on this device
   * (utils/securePins.ts) so a later list that drops the flag cannot downgrade
   * the channel; for a new device this is the first-contact pin source.
   */
  private pinSecureScope(scope: string): void {
    const parsed = parseE2EScope(scope);
    // for this service's account: a claim finishing after a logout must not pin for the next one
    if (parsed.kind === 'channel') pinSecure(parsed.channelId, this.userId, this.pinGeneration);
  }

  /**
   * Decrypt one megolm1 body and bind its ratchet position. The session checks
   * say WHO wrote it and WHERE; the position binding says WHICH message it is.
   * Every refusal returns null, so the caller renders the same "unable to
   * decrypt" marker as for a failed decrypt.
   */
  private async decryptGroupMessage(
    message: { id: string; conversationId: string; authorId: string; editedAt?: string | null },
    sessionId: string,
    body: string,
    claimMissing = true
  ): Promise<{ text: string; position: E2EMessagePosition } | null> {
    let entry = await this.loadInbound(sessionId);
    if (!entry && claimMissing) {
      // The key share may still be sitting in this device's inbox. One drain
      // per unknown session (retried after SHARE_CLAIM_RETRY_MS) — a backlog of
      // undecryptable messages must not turn into a request storm. An attempt
      // dated ahead of the clock (set back since) holds no wait.
      if (!isYoungerThan(this.missingSessions.get(sessionId), SHARE_CLAIM_RETRY_MS)) {
        this.missingSessions.set(sessionId, Date.now());
        await this.claimKeyShares();
        // The claim may be the one a dispose was waiting for. What it stored
        // is the next start's; this decrypt goes no further, neither into the
        // vault (still open until the teardown, which runs as the claim
        // settles) nor into the engine objects that teardown frees.
        this.assertLive();
        entry = await this.loadInbound(sessionId);
      }
    }
    if (!entry) return null;
    this.missingSessions.delete(sessionId);

    // A session speaks for exactly one sender in exactly one conversation:
    // without these checks a relayed session could forge another user's
    // messages, or be replayed into a different DM (D6).
    if (entry.record.senderUserId !== message.authorId) {
      console.warn(`e2e: message ${message.id} claims an author the group session does not belong to`);
      return null;
    }
    // The scope is required, never "unscoped": a row served without one would
    // otherwise decrypt with any session its author ever shared, in whichever
    // conversation the server chose to show it.
    if (!message.conversationId || entry.record.conversationId !== message.conversationId) {
      console.warn(`e2e: message ${message.id} uses a session from another conversation`);
      return null;
    }

    const result = entry.session.decrypt(body);
    const text = result.plaintext;
    const messageIndex = result.messageIndex;
    result.free();
    entry.record.pickle = entry.session.pickle(this.vault.pickleKey());
    await this.vault.putInboundGroupSession(sessionId, entry.record);
    this.pinSecureScope(entry.record.conversationId);

    // A Megolm ciphertext decrypts forever, so the checks above cannot tell a
    // new message from an authentic old one the server re-served: each
    // position is shown as exactly one version of one message.
    const version = message.editedAt ?? null;
    const bound = await this.vault.getMessagePosition(sessionId, messageIndex);
    if (bound && (bound.messageId !== message.id || bound.editedAt !== version)) {
      // a replay under a new id, or the original ciphertext labelled as an edit
      console.warn(
        bound.messageId === message.id
          ? `e2e: message ${message.id} is served under a version its ciphertext was never shown as`
          : `e2e: message ${message.id} re-serves the ciphertext of message ${bound.messageId}`
      );
      return null;
    }
    // The id's cache entry holds the position of the newest version accepted.
    // An older position of the SAME session served as the current one reverts
    // an edit the author made — bound (the original re-served as unedited) or
    // not (an older ciphertext with a fresh editedAt). Across a session
    // rotation the index spaces are unrelated: a documented residual.
    const latest = await this.vault.getPlaintext(message.id);
    if (
      latest &&
      !latest.failed &&
      latest.sessionId === sessionId &&
      typeof latest.messageIndex === 'number' &&
      (bound ? latest.messageIndex > messageIndex : latest.messageIndex >= messageIndex)
    ) {
      console.warn(`e2e: message ${message.id} is served as an older version than this device has shown`);
      return null;
    }
    if (!bound) {
      await this.vault.putMessagePosition(sessionId, messageIndex, { messageId: message.id, editedAt: version });
    }
    return { text, position: { sessionId, messageIndex } };
  }

  /**
   * Client-side search over locally decrypted E2E history (spec §9 — server
   * search is structurally blind to ciphertext). Case-insensitive substring
   * match, newest first; entries cached before Phase C sort last (no
   * createdAt). Results are only as complete as this device's cache.
   */
  async searchDecrypted(
    conversationId: string,
    query: string,
    limit = 50
  ): Promise<Array<{ messageId: string; text: string; authorId?: string; createdAt?: string; editedAt?: string | null }>> {
    const needle = query.toLowerCase();
    const all = await this.liveVault.listPlaintexts(conversationId);
    return all
      // nothing at or below a floor this account cleared the history to is
      // found, whether or not the purge's walk has reached it yet
      .filter(({ entry }) => !this.clearedForThisAccount(entry.conversationId, entry.createdAt))
      .map(({ messageId, entry }) => {
        // entries hold raw plaintext — structured payloads carry text + metas
        const { text, attachments } = parseE2EPlaintext(entry.text);
        return { messageId, entry, text, attachments };
      })
      .filter(({ text, attachments }) =>
        text.toLowerCase().includes(needle) ||
        attachments.some((a) => a.fileName.toLowerCase().includes(needle))
      )
      .sort((a, b) => {
        if (!a.entry.createdAt) return 1;
        if (!b.entry.createdAt) return -1;
        return b.entry.createdAt.localeCompare(a.entry.createdAt);
      })
      .slice(0, limit)
      .map(({ messageId, entry, text }) => ({
        messageId,
        text,
        authorId: entry.authorId,
        createdAt: entry.createdAt,
        editedAt: entry.editedAt,
      }));
  }

  /**
   * Remove decrypted-text cache entries (`pt:`) of a SET of scopes (conversation
   * ids, or `ch:{channelId}`) for which `remove` answers true, in ONE walk of
   * the cache; answers how many went (`removed`) and, with a mark, which of
   * the scopes asked for hold it when the call ends (`marked`). `remove` sees each entry's scope, its
   * author (as the entry recorded it), message id and creation and edit times,
   * never the text, and runs synchronously: a conversation whose other side's
   * account was deleted drops every entry another author wrote; a time floor
   * can drop the entries up to it.
   *
   * With a `mark`, a purge that ends is recorded per scope in the vault
   * (`ptpurge:{mark}:{scope}`), and a scope already recorded under that mark is
   * left out: a later session walks nothing for it. `record`, asked once per
   * scope when the walk ends, narrows the scopes recorded (all, without it): a
   * read-only conversation is recorded only once a conversation list confirmed
   * it, never on an event alone. Only for a purge whose entries cannot come
   * back (a read-only conversation's other author writes nothing new, and the
   * display gate decrypts none of their rows).
   *
   * With `levels` as well (a LEVELLED mark: one level per scope asked, a
   * number, the cleared history's floor), the record holds the level its walk
   * purged up to, a scope is left out only when its record holds that level
   * or a higher one (so a higher floor is walked again), and a record never
   * moves back. `remove` must then remove at least what the level asks for:
   * the caller decides with the same levels. A levelled mark is never read
   * as a set (scopePurged answers for unlevelled marks only).
   *
   * Bounded: a cursor walks the cache PLAINTEXT_PURGE_BATCH entries at a time,
   * each batch its own task of the serial queue (so it is ordered with the
   * decrypts that write entries, refused once the service is disposed, and
   * holds the queue for one batch at most), resuming after the last key it
   * visited; nothing loads the whole store. Idempotent: a second run over a
   * purged scope deletes nothing. A batch that fails rejects with what failed,
   * records no mark, and leaves the entries after it for the next run; the
   * caller logs it.
   */
  async purgeCachedPlaintexts(
    scopes: readonly string[],
    remove: (entry: PlaintextPurgeEntry) => boolean,
    opts: { mark?: string; record?: (scope: string) => boolean; levels?: ReadonlyMap<string, number> } = {},
  ): Promise<{ removed: number; marked: string[] }> {
    this.assertLive();
    const wanted = [...new Set(scopes)];
    if (wanted.length === 0 || wanted.some((scope) => typeof scope !== 'string' || scope.length === 0)) {
      throw new Error('a cache purge needs a scope');
    }
    const mark = opts.mark;
    if (mark !== undefined && (typeof mark !== 'string' || !/^[a-z][a-z0-9-]*$/.test(mark))) {
      throw new Error('a cache purge mark is a lowercase word');
    }
    const levels = opts.levels;
    if (levels !== undefined && (!mark || wanted.some((scope) => !Number.isFinite(levels.get(scope))))) {
      throw new Error('a levelled cache purge needs a mark and a level for every scope');
    }
    // a removal that fails from here on voids the mark of its scope for this walk
    const voidsAtStart = new Map(wanted.map((scope) => [scope, this.purgeMarkVoids.get(`${mark}:${scope}`) ?? 0]));
    const pending = mark ? await this.enqueue(() => this.vault.scopesNotPurged(mark, wanted, levels)) : wanted;
    const alreadyMarked = mark ? wanted.filter((scope) => !pending.includes(scope)) : [];
    if (pending.length === 0) return { removed: 0, marked: alreadyMarked };
    const set = new Set(pending);
    let after: string | null = null;
    let removed = 0;
    do {
      const from: string | null = after;
      const batch: { removed: number; next: string | null } = await this.enqueue(() =>
        this.vault.purgePlaintextBatch(set, remove, from, PLAINTEXT_PURGE_BATCH)
      );
      removed += batch.removed;
      after = batch.next;
    } while (after !== null);
    // The mark only for the scopes `record` names when the walk ends (all,
    // without it) and no removal failed for since the walk began: decided and
    // written in ONE queue task, so a removal (also a queue task) that fails
    // is either seen here or clears the mark written here
    const recorded: string[] = !mark ? [] : await this.enqueue(async () => {
      const chosen = pending.filter((scope) =>
        (opts.record?.(scope) ?? true) && (this.purgeMarkVoids.get(`${mark}:${scope}`) ?? 0) === voidsAtStart.get(scope));
      if (chosen.length === 0) return chosen;
      await this.vault.putScopesPurged(mark, chosen, levels);
      // a levelled mark is the vault's alone: nothing in memory answers for it
      if (levels) return chosen;
      const known = this.purgeMarks.get(mark);
      if (known) {
        for (const scope of chosen) known.add(scope);
      } else {
        const written = this.purgeMarksWritten.get(mark) ?? new Set<string>();
        for (const scope of chosen) written.add(scope);
        this.purgeMarksWritten.set(mark, written);
      }
      return chosen;
    });
    return { removed, marked: [...alreadyMarked, ...recorded] };
  }

  // ─── The sweep of the plaintext cache (services/cacheSweep.ts) ──────────────
  // The rules live in cacheSweep.ts; the service only gives it what is
  // private here: the serial queue, the vault and the guarded client.

  /**
   * One batch of the sweep's read-only walk of the `pt:` cache: at most
   * `limit` entries after the key `after` (from the start when null), each
   * entry's key and scope, never its text, and the key to resume after (null
   * once the cache is walked). One task of the serial queue, so it is ordered
   * with the decrypts and the sends that write entries; refused once the
   * service is disposed or the page gave the vault up. Writes nothing.
   */
  listCachedScopes(after: string | null, limit: number): Promise<{ entries: PlaintextScopeEntry[]; next: string | null }> {
    this.assertLive();
    return this.enqueue(() => this.vault.listPlaintextScopes(after, limit));
  }

  /** The sweep's record (`cache_sweep`) as the vault holds it, unread: cacheSweep.ts checks the shape. On the queue. */
  readCacheSweepRecord(): Promise<unknown> {
    this.assertLive();
    return this.enqueue(() => this.vault.getCacheSweep());
  }

  /** Store the sweep's record (`cache_sweep`): a fenced write, on the queue. */
  writeCacheSweepRecord(record: CacheSweepRecord): Promise<void> {
    this.assertLive();
    return this.enqueue(() => this.vault.putCacheSweep(record));
  }

  /**
   * Ask the server what this account can still reach of these scopes
   * (`POST /e2e/scopes/states`), through the guarded client and OFF the
   * queue: a slow answer holds no decrypt. Nothing leaves once the service is
   * disposed or the page gave the vault up, and an answer landing after a
   * dispose is dropped (E2EServiceDisposedError). Bounded by
   * SCOPE_STATES_REQUEST_TIMEOUT_MS. Answers the body as it came: the sweep
   * checks every field before it uses one.
   */
  async fetchScopeStates(scopes: readonly string[]): Promise<unknown> {
    this.assertLive();
    const body: E2EScopeStatesRequest = { scopes: [...scopes] };
    const res = await this.api.post('/e2e/scopes/states', body, { timeout: SCOPE_STATES_REQUEST_TIMEOUT_MS });
    return res.data as unknown;
  }

  // ─── Device management for the UI ───────────────────────────────────────────

  /** This account's registered devices, as the server sees them. */
  async listOwnDevices(): Promise<E2EOwnDevices> {
    const res = await this.api.get(`/e2e/devices/me?deviceId=${encodeURIComponent(this.deviceId)}`);
    const data = res.data.data as {
      devices?: E2EDeviceEntry[];
      listVersion?: number;
      masterKey?: string | null;
      masterSignature?: string | null;
      crossSigning?: boolean;
    };
    if (data.crossSigning === true) this.crossSigningSeen = true;
    // Verified locally, never taken on the server's word: an "approved" badge
    // must mean a signature this client checked (§14).
    // Judge against the pinned account key, never one served in this response:
    // this list is exactly where the user decides whether to revoke a device.
    const served = this.verifiedMasterKey(this.userId, data.masterKey, data.masterSignature);
    const pinnedMaster = await this.liveVault.getMasterIdentity(this.userId);
    const masterKey = pinnedMaster?.masterKey ?? served;
    // Same rollout grace as fetchDeviceList, and for the same reason: if these
    // two disagreed about what "cross-signed" means, the device manager would
    // show every device as unsigned while the badge stayed green — and that
    // disagreement lands on the reset-identity affordance.
    const rolloutGrace = data.crossSigning !== true && !this.crossSigningSeen;
    const priorCrossSigned = new Set(
      rolloutGrace ? ((await this.liveVault.getDeviceListState(this.userId))?.crossSignedDeviceIds ?? []) : []
    );
    return {
      currentDeviceId: this.deviceId,
      devices: (data.devices ?? []).map((entry) => ({
        ...entry,
        crossSigned: rolloutGrace
          ? priorCrossSigned.has(entry.deviceId)
          : this.hasValidCrossSignature(this.userId, entry, masterKey),
      })),
      listVersion: data.listVersion ?? 0,
      masterKey,
      canApprove: this.canApproveDevices(),
      capabilityServed: data.crossSigning === true,
    };
  }

  /**
   * Revoke one of our other devices. Every outbound group session is dropped
   * afterwards so the next send re-keys — the revoked device must not be able
   * to read anything sent from now on. The server asks the account password
   * for it, sent in this one request's body and kept nowhere.
   */
  async revokeDevice(deviceId: string, password: string): Promise<void> {
    if (deviceId === this.deviceId) throw new Error('Cannot revoke the device you are using');
    return this.enqueue(async () => {
      const body: E2EDeviceRevokeRequest = { password };
      await this.api.delete(`/e2e/devices/me/${encodeURIComponent(deviceId)}`, { data: body });
      const key = shareKey(this.userId, deviceId);
      this.olmSessions.get(key)?.free();
      this.olmSessions.delete(key);
      this.olmFallbackSessions.get(key)?.free();
      this.olmFallbackSessions.delete(key);
      await this.vault.deleteSession(this.userId, deviceId);
      await this.vault.deleteIdentity(this.userId, deviceId);
      this.deviceListCache.delete(this.userId);
      await this.clearOutboundGroupSessions();

      // Revoking IS the user dealing with the device: drop it from the sticky
      // unacknowledged set, or the warning would keep firing for a device that
      // no longer exists.
      const state = await this.vault.getDeviceListState(this.userId);
      if (state) {
        await this.vault.putDeviceListState(this.userId, {
          ...state,
          deviceIds: state.deviceIds.filter((id) => id !== deviceId),
          // device ids are client-chosen and reusable: leaving a revoked id in
          // the acknowledged set would silently bless a re-registration of it
          acknowledgedDeviceIds: state.acknowledgedDeviceIds.filter((id) => id !== deviceId),
          // …and out of the cross-signed set, which the rollout grace uses IN
          // PLACE OF checking a signature. Left behind, a re-registered device
          // id would be reported signed without one ever being verified.
          crossSignedDeviceIds: (state.crossSignedDeviceIds ?? []).filter((id) => id !== deviceId),
          unacknowledgedDeviceIds: (state.unacknowledgedDeviceIds ?? []).filter((id) => id !== deviceId),
        });
      }
    });
  }

  // ─── Safety numbers (spec §8, per device in §12) ────────────────────────────

  /** One safety number per device of the peer (D10). */
  async perDeviceSafetyNumbers(peerUserId: string): Promise<E2EDeviceSafetyNumber[]> {
    this.assertLive();
    // no device, so no number (the "unavailable" answer), and no list fetched for it
    if (namesDeletedParticipant(peerUserId)) return [];
    let devices: E2EDeviceIdentity[];
    try {
      devices = (await this.fetchDeviceList(peerUserId)).devices;
    } catch (err) {
      // a changed identity is the answer; a session that ended has no pins to fall back on
      if (err instanceof E2EIdentityChangedError || isE2ESessionEnded(err)) throw err;
      console.warn(`e2e: falling back to pinned devices for ${peerUserId}:`, errText(err));
      devices = (await this.liveVault.listIdentities(peerUserId)).map(({ deviceId, identity }) => ({
        deviceId,
        ...identity,
        crossSigned: false, // unknown offline — the list is what carries proof
      }));
    }
    // Read after the awaits, never held across them: a dispose meanwhile frees
    // the account (a cached list answers without any request to stop at).
    this.assertLive();
    const account = this.requireAccount();
    return devices.map((device) => ({
      deviceId: device.deviceId,
      crossSigned: device.crossSigned,
      digits: safety_number(
        this.userId,
        account.ed25519Key(),
        account.curve25519Key(),
        peerUserId,
        device.ed25519Key,
        device.curve25519Key
      ),
      verified: device.verified,
    }));
  }

  /**
   * The ACCOUNT-level safety number (spec §14, D3) — the primary UX. One
   * 60-digit number per peer, derived from both master keys, stable across
   * every device either side adds as long as the account keys do not change.
   * Null when either account has not bootstrapped cross-signing.
   */
  async accountSafetyNumber(peerUserId: string): Promise<E2EAccountSafetyNumber | null> {
    this.assertLive();
    // no account key behind the placeholder: the "unavailable" answer, nothing fetched
    if (namesDeletedParticipant(peerUserId)) return null;
    const own = await this.ownMasterKey();
    if (!own) return null;
    try {
      await this.fetchDeviceList(peerUserId);
    } catch (err) {
      if (err instanceof E2EIdentityChangedError || isE2ESessionEnded(err)) throw err;
      // fall back to the pin: an offline client must still show the number
      console.warn(`e2e: falling back to the pinned master key of ${peerUserId}:`, errText(err));
    }
    const pinned = await this.liveVault.getMasterIdentity(peerUserId);
    if (!pinned) return null;
    return {
      digits: master_safety_number(this.userId, own, peerUserId, pinned.masterKey),
      verified: pinned.verified,
    };
  }

  /** Has the peer's ACCOUNT key been compared out of band (D9)? */
  async isAccountVerified(peerUserId: string): Promise<boolean> {
    if (namesDeletedParticipant(peerUserId)) return false;
    return (await this.liveVault.getMasterIdentity(peerUserId))?.verified ?? false;
  }

  /** Mark ONE device of a peer as verified out of band. */
  async markDeviceVerified(peerUserId: string, deviceId: string): Promise<void> {
    // nothing was ever pinned for the placeholder: "verified" would be a claim about nobody
    refuseDeletedParticipant(peerUserId);
    const identity = await this.liveVault.getIdentity(peerUserId, deviceId);
    if (!identity) return;
    await this.liveVault.putIdentity(peerUserId, deviceId, { ...identity, verified: true });
    this.deviceListCache.delete(peerUserId);
  }

  /**
   * Single-device view kept for the current UI: the peer's first device.
   * Returns null when they have no usable device.
   */
  async safetyNumber(peerUserId: string): Promise<{ digits: string; verified: boolean } | null> {
    const all = await this.perDeviceSafetyNumbers(peerUserId);
    if (all.length === 0) return null;
    return { digits: all[0].digits, verified: all.every((d) => d.verified) };
  }

  /**
   * The user compared a peer's number out of band (D9). This now marks the
   * ACCOUNT master key verified — every cross-signed device inherits it,
   * including ones the peer adds later. Devices pinned today are still marked
   * individually so accounts without a master key (D11) keep working.
   */
  async markIdentityVerified(peerUserId: string): Promise<void> {
    // no account key and no device behind the placeholder: "verified" would be a claim about nobody
    refuseDeletedParticipant(peerUserId);
    const master = await this.liveVault.getMasterIdentity(peerUserId);
    if (master && !master.verified) {
      await this.liveVault.putMasterIdentity(peerUserId, { ...master, verified: true });
    }
    // Comparing the account number says "this master key is really theirs" —
    // nothing more. Devices the key vouches for inherit that at read time
    // (fetchDeviceList ORs crossSigned && masterVerified), so the only devices
    // to stamp here are the ones an account key cannot speak for: peers who
    // have no master key at all (D11, the pre-cross-signing behaviour). Marking
    // the rest would put "Verified" on precisely the device the account key
    // refuses to sign — the one thing this feature exists to expose.
    const state = await this.liveVault.getDeviceListState(peerUserId);
    const accountHasMasterKey = !!(master?.masterKey ?? state?.masterKey);
    if (!accountHasMasterKey) {
      const pinned = await this.liveVault.listIdentities(peerUserId);
      for (const { deviceId, identity } of pinned) {
        if (identity.verified) continue;
        await this.liveVault.putIdentity(peerUserId, deviceId, { ...identity, verified: true });
      }
    }
    this.deviceListCache.delete(peerUserId);
  }
}

// ─── App-level singleton (one service per logged-in account) ─────────────────

let activeService: E2EService | null = null;
let activeUserId: string | null = null;

/**
 * The signed-in account's service, created on first use. Refused
 * (E2EServiceDisposedError) for anyone else: a caller that read its user id
 * before an await can come back after that user signed out, and a service made
 * for it would open, after an account deletion recreate, the vault of an
 * account nobody is signed in to.
 */
export function getE2EService(userId: string): E2EService {
  if (activeService && activeUserId === userId) return activeService;
  const signedIn = currentE2ESessionUser();
  if (signedIn !== undefined && signedIn !== userId) throw new E2EServiceDisposedError();
  if (activeService) letGo(activeService);
  activeService = new E2EService(userId);
  activeUserId = userId;
  return activeService;
}

/**
 * Dispose a service the page no longer uses, and let its vault go once its
 * teardown is done, unless the page is signed in to that account again by
 * then (vaultOwnership.ts).
 */
function letGo(service: E2EService): void {
  noteVaultTeardown(service.vaultName, service.disposeAndSettle());
  releaseVaultOwnershipNotInUse();
}

/**
 * Whether the signed-in account's service holds `scope` as purged under the
 * read-only mark: a conversation an earlier session confirmed as read-only,
 * read-only from the start of this one (the display gate asks before any
 * list). False when no service of that account exists yet; a boolean once
 * the marks are read, a promise only until then.
 */
export function scopeMarkedPurged(userId: string | null | undefined, scope: string): boolean | Promise<boolean> {
  if (!userId || !activeService || activeUserId !== userId) return false;
  return activeService.scopePurged(READ_ONLY_PURGE_MARK, scope);
}

/**
 * Logout, account switch, account deletion: the signed-in account's service
 * is disposed, and the page lets that account's vault go once the teardown is
 * done (a vault it acquired without ever starting a service too). A page that
 * gave its vault up to another tab keeps its disposed service instead
 * (onLost): getE2EService then answers that one, which refuses everything,
 * and never makes a new one in that page.
 */
export function disposeE2EService(): void {
  const service = activeService;
  activeService = null;
  activeUserId = null;
  if (service) letGo(service);
  else releaseVaultOwnershipNotInUse();
}

/**
 * The longest an account deletion waits for its vault's delete request to
 * answer before it removes the vault's key anyway. A request answers success,
 * error or blocked well before this; the bound is for one that never does.
 */
export const VAULT_DELETE_WAIT_MS = 5_000;

/**
 * Drop this device's local E2E state for an account that no longer exists.
 * Logout deliberately KEEPS the vault and its pickle key (device keys persist
 * like a trusted device), but after self-service deletion the server has
 * purged every key this vault pairs with, so what remains is pickled key
 * material, a plaintext cache with no owner, and the key that opens them (in
 * the OS credential store in the desktop app, in localStorage in a browser or
 * when the keychain could not be written). The vault goes first, then its key.
 * Best effort, and it never rejects: what could not be removed is logged. The
 * vault name is the one E2EVault.open() builds; the delete request is made
 * before this returns.
 */
export async function forgetLocalE2EState(
  userId: string,
  keys: PickleKeyProvider = defaultPickleKeyProvider()
): Promise<void> {
  if (activeUserId === userId) disposeE2EService();
  await deleteVaultDatabase(vaultDbName(userId));
  try {
    await keys.remove(userId);
  } catch (err) {
    console.warn('e2e: could not remove the vault key of the deleted account:', errText(err));
  }
}

/**
 * Ask IndexedDB to delete a vault; resolves once it is deleted, once the
 * request failed, or after VAULT_DELETE_WAIT_MS (a connection still open
 * blocks it: the vault's own close on versionchange, and the database goes
 * when the last one closes). Never rejects.
 */
function deleteVaultDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.deleteDatabase(name);
    } catch (err) {
      console.warn('e2e: could not drop the local vault of the deleted account:', errText(err));
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      console.warn('e2e: the local vault of the deleted account did not answer its delete request in time');
      resolve();
    }, VAULT_DELETE_WAIT_MS);
    const settle = () => {
      clearTimeout(timer);
      resolve();
    };
    request.onsuccess = settle;
    // Blocked is not done: the key waits for the vault, within the bound
    request.onerror = () => {
      console.warn('e2e: could not drop the local vault of the deleted account:', errText(request.error));
      settle();
    };
  });
}
