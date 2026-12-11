import { create } from 'zustand';
import axios from 'axios';
import {
  getE2EService,
  E2EIdentityChangedError,
  E2EKeyBackupUnconfirmedError,
  type E2EKeyBackupReplaceOutcome,
  type E2EKeyBackupState,
  type E2EKeyBackupWriteCheck,
  type E2EOwnDevices,
} from '../services/e2e/e2eService';
import { watchKeyArrivals } from '../services/e2e/redecryptOnKeyArrival';
import { isE2ESessionEnded } from '../services/e2e/session';
import { isVaultNewerThanBuild } from '../services/e2e/vault';
import { tellDevicePasswordRequired } from '../services/devicePasswordNotice';
import { tellVaultNewer } from '../services/vaultNewerNotice';
import { DEVICE_PASSWORD_REQUIRED_MESSAGE, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE } from '@voxium/shared';

// UI-facing E2E state. The crypto itself lives in services/e2e — this store
// only tracks readiness and per-peer identity warnings so components can
// render badges/warnings without touching the vault.

/** Live device-list subscription; re-created per login, cleared on reset. */
let unsubscribeDeviceListChanges: (() => void) | null = null;
/**
 * Undecrypted rows tried again as their sessions arrive: started at the first
 * initialize of a login and kept through a failed start (the service stays
 * active and its decrypts keep storing sessions), stopped only at logout.
 */
let stopKeyArrivalWatch: (() => void) | null = null;

/** The longest server sentence a failed start keeps (a real one is far shorter). */
const SERVER_SENTENCE_MAX = 300;

/**
 * The sentence the server answered to a refused request, or null: an error
 * with no response (offline, timeout) or one the client threw itself has none,
 * and the HTTP client's own English text is never a sentence to show.
 */
function serverSentenceOf(err: unknown): string | null {
  if (!axios.isAxiosError(err)) return null;
  const sentence: unknown = err.response?.data?.error;
  if (typeof sentence !== 'string') return null;
  const trimmed = sentence.trim();
  return trimmed.length > 0 && trimmed.length <= SERVER_SENTENCE_MAX ? trimmed : null;
}

/**
 * Whether a refusal is the server asking the account password to replace the
 * account's key or to replace or delete its backup (spec §15.5): a request
 * sent without one, by a session not opened minutes ago, that found a backup
 * stored meanwhile. Decided on the server's sentence, never on the status.
 */
export function isKeyChangePasswordRequired(err: unknown): boolean {
  return serverSentenceOf(err) === KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE;
}

/**
 * Advanced when a session's E2E watch ends (logout). Work an earlier session
 * started — an initialize() still waiting on the server, a status read in
 * flight — compares its generation and applies nothing to the next session's
 * store.
 */
let sessionGeneration = 0;

function unsubscribeDeviceList(): void {
  if (unsubscribeDeviceListChanges) {
    unsubscribeDeviceListChanges();
    unsubscribeDeviceListChanges = null;
  }
}

/**
 * Taken when an action starts; answers whether the session that started it is
 * still the current one. Every action checks it after each await before it
 * writes to the store (or starts another action that would): one resuming
 * after a logout would otherwise write into the next session's state.
 */
function sessionCheck(): () => boolean {
  const generation = sessionGeneration;
  return () => generation === sessionGeneration;
}

/**
 * The order of what was asked about the key backup (spec §15.7). A panel load
 * and a "Check again" take a number when they are asked, and what one of them
 * read is applied to the store only while no later number was taken: an
 * answer that arrives after a later one was asked describes an earlier
 * moment, and applying it could remove the notice the later one showed and
 * let the panel say recovery is set up over it. A write that got no usable
 * answer takes its number when its own read answers: that read is later than
 * anything a load asked before then has read, so its notice applies and those
 * loads no longer do. A dismiss and turning recovery off do the same when
 * they are answered: a load asked before them read what they changed.
 */
let keyBackupAsk = 0;

/** Takes the next number; answers whether it is still the latest taken. */
function keyBackupAsked(): () => boolean {
  const ask = ++keyBackupAsk;
  return () => ask === keyBackupAsk;
}

/**
 * The own-account slice of a device-list status, in one place: every caller
 * that recomputes it has to agree on which device is "this" one, or the badge
 * ends up warning about the device the user is sitting in front of (or worse,
 * staying silent about the one they are not).
 */
function ownStatusPatch(
  service: { deviceId: string; hasMasterSecret(): boolean; canApproveDevices(): boolean; hasMasterKeyConflict(): boolean },
  status: { changed: boolean; newDeviceIds: string[]; unsignedDeviceIds: string[] }
) {
  return {
    ownDeviceWarnings: status.changed ? status.newDeviceIds.filter((id) => id !== service.deviceId) : [],
    ownUnsignedDevices: status.unsignedDeviceIds.filter((id) => id !== service.deviceId),
    thisDeviceUnsigned: status.unsignedDeviceIds.includes(service.deviceId),
    masterReady: service.hasMasterSecret(),
    canApprove: service.canApproveDevices(),
    masterKeyConflict: service.hasMasterKeyConflict(),
  };
}

/**
 * The store's view of a check of a key backup write not confirmed: its
 * notice (none once settled or when nothing is pending), the backup state
 * the check read when it read one, and whether it judged (every answer but
 * 'unknown', whose read failed).
 */
function keyBackupCheckPatch(check: E2EKeyBackupWriteCheck | null): Partial<E2EState> {
  if (!check) return { keyBackupAttempt: null, keyBackupJudged: true };
  const keyBackupAttempt =
    check.outcome === 'settled' ? null : { outcome: check.outcome, firstSetup: check.firstSetup };
  const patch = { keyBackupAttempt, keyBackupJudged: check.outcome !== 'unknown' };
  return check.stored ? { ...patch, keyBackup: check.stored } : patch;
}

/**
 * A linking code that names no device of this account (spec §17, docs/e2e-always-on-plan.md §4.3).
 *
 * Typed rather than a message so the UI never string-matches: "nothing is
 * showing that code" is the answer to a typo or to a code read off someone
 * else's screen, and it has to be told apart from "the lookup itself failed"
 * (offline, 429). Rendering the second as the first would send a user hunting
 * for a code that was correct all along.
 */
export class E2ELinkingCodeUnknownError extends Error {
  constructor(public readonly code: string) {
    super('No unapproved device of this account is showing that code');
    this.name = 'E2ELinkingCodeUnknownError';
  }
}

/** Called by resetAccountStores on logout — the service itself is disposed there. */
export function stopE2EDeviceListWatch(): void {
  sessionGeneration++;
  unsubscribeDeviceList();
  if (stopKeyArrivalWatch) {
    stopKeyArrivalWatch();
    stopKeyArrivalWatch = null;
  }
}

/** The device a linking code named: everything the user gets to check before approving. */
export interface E2ELinkableDevice {
  deviceId: string;
  createdAt: string;
  /**
   * The code this device's PUBLISHED KEYS produce — carried so approval can
   * check it again against a fresh device list. Without it the confirmation
   * binds only a device id, and the server is free to answer the second
   * lookup with different keys under the same id.
   */
  linkingCode: string;
}

interface E2EState {
  ready: boolean;
  initializing: boolean;
  error: string | null;
  /**
   * The last start FAILED (and nothing has started it again): what tells a
   * panel "could not be set up" from "has not started yet". `error` is for
   * the log (it can be the HTTP client's English text); a start that ended
   * with its session or with the vault's ownership records no failure.
   */
  startFailed: boolean;
  /**
   * The sentence the server answered to the refused request, when it did
   * (shown through the translator); null for a failure with no answer.
   */
  startFailureServerMessage: string | null;
  /**
   * What stopped the last failed start, when the panel has a sentence of its
   * own for it: `vault-newer`, this device's vault was written by a newer
   * version of Voxium (isVaultNewerThanBuild), which no start of this build
   * can open. Cleared at every start, like startFailureServerMessage.
   */
  startFailureKind: 'vault-newer' | null;
  /**
   * The last start was refused because the server asks the account password
   * to set this device up (`DEVICE_PASSWORD_REQUIRED_MESSAGE`), or was a start
   * made WITH a password while that was already so (a wrong password, a 429, a
   * lost answer): the panel then asks for the password. Decided only when a
   * start settles, so a start running keeps the last value.
   */
  startNeedsPassword: boolean;
  /** this device holds the account master key (spec §14) — it is cross-signed */
  masterReady: boolean;
  /** …and can therefore approve other devices of this account (D6) */
  canApprove: boolean;
  /** peers whose identity key changed since we pinned it (safety number changed) */
  identityWarnings: Record<string, boolean>;
  /** peers whose ACCOUNT safety number the user compared out of band (D9) */
  accountVerified: Record<string, boolean>;
  /** peers who added devices since the user last acknowledged their list (spec §12) */
  newDeviceWarnings: Record<string, string[]>;
  /**
   * Devices of a peer that their account key does NOT vouch for (§14, D8).
   * Rendered as "not signed by <name>'s account key"; unlike a new-device
   * notice this cannot be acknowledged away, only approved or revoked.
   */
  unsignedDeviceWarnings: Record<string, string[]>;
  /** the same, for OUR OWN account (excluding this device) */
  ownUnsignedDevices: string[];
  /**
   * THIS device is not vouched for by the account key: it was installed but
   * never approved from an existing device. It cannot approve others, and
   * every peer sees it flagged — so the user needs to be told here rather
   * than only hearing about it from the person they are messaging.
   */
  thisDeviceUnsigned: boolean;
  /**
   * The account publishes a master key this device can neither prove nor
   * replace (spec §14.2). Sending still works — the pinned key is kept — but
   * the account's cross-signing is stuck until the user resets the identity.
   */
  masterKeyConflict: boolean;
  /**
   * Device ids that appeared on OUR OWN account without the user adding them.
   * A hostile server can register a device under the victim's userId and it
   * would otherwise receive every future group-session key with no signal —
   * the mirror image of the peer-side injection warning (spec §12.5).
   */
  ownDeviceWarnings: string[];
  /** this account's own registered devices, as last loaded from the server */
  ownDevices: E2EOwnDevices | null;
  ownDevicesLoading: boolean;
  /**
   * The last device-list load failed (offline, 429, 5xx).
   *
   * Tracked separately because "the read failed" and "you have no other
   * devices" are opposite answers that rendered identically: an empty list. On
   * the one screen where a user would notice a device they did not add, a
   * failure that shows nothing is worse than useless — it is reassuring. Seen
   * live: three browser contexts sharing an IP exhausted the request budget,
   * the list 429'd, and the panel calmly reported no other devices.
   */
  ownDevicesError: boolean;
  /**
   * Whether the account has an encrypted key backup on the server, and when it
   * was last written (spec §15). `null` means "not read yet" — NOT "no backup":
   * both answers drive an action, and each is destructive in the wrong state
   * (creating over an existing blob invalidates a recovery key the user already
   * wrote down; offering a restore box for a blob that does not exist sends
   * them hunting for a key that was never created).
   *
   * The recovery key itself is never held here — see createKeyBackup.
   */
  keyBackup: E2EKeyBackupState | null;
  /**
   * A write of the key backup that was not confirmed (spec §15.7), as the last
   * check judged it, for the signed-in account: the account recovery panel
   * shows its notice until a key is shown for the stored backup, a later
   * check settles it, or recovery is turned off. The service keeps the record
   * that outlives this store (the vault's `key_backup_writes`); this is only
   * what the last check said. Never a recovery key.
   */
  keyBackupAttempt: { outcome: E2EKeyBackupReplaceOutcome; firstSetup: boolean } | null;
  /**
   * During the panel load under way, a judging of the key backup writes (the
   * load's own, a "Check again", or the read after a write) answered from a
   * successful read (spec §15.7), or a key was shown for what is stored.
   * False from the start of each load until its judging answers, and after a
   * judging that failed: the panel says recovery is set up only when it is
   * true.
   */
  keyBackupJudged: boolean;

  /**
   * Start this device's encryption. `password`, when the person typed the
   * account password for this start, reaches that start's one registration
   * request and nothing else.
   */
  /** `password`: the account password, for this one start. `fromPanel`: asked from the settings panel, which shows a refusal itself. */
  initialize: (userId: string, opts?: { password?: string; fromPanel?: boolean }) => Promise<void>;
  flagIdentityChanged: (peerUserId: string) => void;
  acceptNewIdentity: (userId: string, peerUserId: string) => Promise<void>;
  refreshDeviceList: (userId: string, peerUserId: string) => Promise<void>;
  acknowledgeDeviceList: (userId: string, peerUserId: string, seenDeviceIds?: string[]) => Promise<void>;
  loadOwnDevices: (userId: string) => Promise<void>;
  /** Revoke one of the account's other devices; the server asks the account password. */
  revokeDevice: (userId: string, deviceId: string, password: string) => Promise<void>;
  approveDevice: (userId: string, deviceId: string, linkingCode?: string) => Promise<void>;
  linkDevice: (userId: string, code: string) => Promise<E2ELinkableDevice>;
  approveLinkedDevice: (userId: string, deviceId: string, linkingCode?: string) => Promise<void>;
  acknowledgeOwnDevices: (userId: string, seenDeviceIds: string[]) => Promise<void>;
  markAccountVerified: (userId: string, peerUserId: string) => Promise<void>;
  /** Start a new account identity; the server asks the account password to replace the key and drop the backup. */
  resetAccountIdentity: (userId: string, password: string) => Promise<void>;
  loadKeyBackup: (userId: string) => Promise<void>;
  /** Seal a new backup; the password only when one may be stored, which the server replaces only with it. */
  createKeyBackup: (userId: string, password?: string) => Promise<string>;
  checkKeyBackupWrite: (userId: string) => Promise<E2EKeyBackupWriteCheck['outcome'] | null>;
  dismissKeyBackupWrite: (userId: string) => Promise<void>;
  /** Turn recovery off; the server deletes a stored backup only with the account password. */
  deleteKeyBackup: (userId: string, password: string) => Promise<void>;
  restoreKeyBackup: (userId: string, recoveryKey: string) => Promise<void>;
}

export const useE2EStore = create<E2EState>((set, get) => ({
  ready: false,
  initializing: false,
  error: null,
  startFailed: false,
  startFailureServerMessage: null,
  startFailureKind: null,
  startNeedsPassword: false,
  masterReady: false,
  canApprove: false,
  identityWarnings: {},
  accountVerified: {},
  newDeviceWarnings: {},
  unsignedDeviceWarnings: {},
  ownUnsignedDevices: [],
  thisDeviceUnsigned: false,
  masterKeyConflict: false,
  ownDeviceWarnings: [],
  ownDevices: null,
  ownDevicesLoading: false,
  ownDevicesError: false,
  keyBackup: null,
  keyBackupAttempt: null,
  keyBackupJudged: false,

  initialize: async (userId: string, opts: { password?: string; fromPanel?: boolean } = {}) => {
    if (get().ready || get().initializing) return;
    // Only the one start this call makes carries the password: it is passed as
    // an argument, never kept in the store, and a later start sends none.
    const withPassword = opts.password !== undefined;
    set({ initializing: true, error: null, startFailed: false, startFailureServerMessage: null, startFailureKind: null });
    // A logout while this runs ends the session that asked for it: from then on
    // the store belongs to the next one, and nothing below may write to it.
    const current = sessionCheck();
    try {
      const service = getE2EService(userId);
      // The send path refreshes device lists too (rotation decisions). Without
      // this subscription a device appearing mid-conversation would silently
      // receive session keys while the UI badge stayed green until remount.
      //
      // Subscribed BEFORE initialize(): the service can read and record a list
      // while it is still starting up, and an event nobody was listening for
      // is a warning the badge never shows.
      unsubscribeDeviceList();
      unsubscribeDeviceListChanges = service.onDeviceListChanged((changedUserId) => {
        void service
          .deviceListStatus(changedUserId)
          .then((status) => {
            if (!current()) return;
            set((state) => {
              // Our own list: a device we did not add is as dangerous as an
              // injected peer device — it receives every session key we fan out.
              if (changedUserId === userId) {
                return ownStatusPatch(service, status);
              }
              const newDeviceWarnings = { ...state.newDeviceWarnings };
              if (status.changed) newDeviceWarnings[changedUserId] = status.newDeviceIds;
              else delete newDeviceWarnings[changedUserId];
              const unsignedDeviceWarnings = { ...state.unsignedDeviceWarnings };
              if (status.unsignedDeviceIds.length > 0) {
                unsignedDeviceWarnings[changedUserId] = status.unsignedDeviceIds;
              } else {
                delete unsignedDeviceWarnings[changedUserId];
              }
              return { newDeviceWarnings, unsignedDeviceWarnings };
            });
          })
          .catch((err) => {
            console.warn('e2e: device-list status check failed:', err instanceof Error ? err.message : err);
          });
      });
      // Before initialize() too: what its start-up claim imports (the shares
      // kept from an earlier start included) can open rows already on screen.
      // A retry after a failed start keeps the same watch (watchKeyArrivals).
      stopKeyArrivalWatch = watchKeyArrivals(userId, service);
      await (withPassword ? service.initialize({ password: opts.password }) : service.initialize());
      if (!current()) return;
      set({
        ready: true,
        initializing: false,
        startNeedsPassword: false,
        masterReady: service.hasMasterSecret(),
        canApprove: service.canApproveDevices(),
        masterKeyConflict: service.hasMasterKeyConflict(),
      });
      // The master secret may still be in flight (initialize claims pending
      // transfers fire-and-forget): re-read once it settles so an approved
      // device flips to "can approve" without a restart.
      //
      // Re-read unconditionally. When the claim that runs inside initialize()
      // wins the race, this one returns false because there is nothing left to
      // import — which is exactly the case where the flags need updating.
      void service
        .claimMasterTransfers()
        .then(() => {
          if (!current()) return;
          set({ masterReady: service.hasMasterSecret(), canApprove: service.canApproveDevices() });
        })
        .catch((err) => {
          console.warn('e2e: master-secret claim failed:', err instanceof Error ? err.message : err);
        });
      // Warnings about our OWN devices are otherwise only computed when the
      // list CHANGES. On a device that was installed and never approved,
      // nothing changes for the whole session, so the badge would sit green
      // while the account key does not vouch for it.
      void service
        .deviceListStatus(userId)
        .then((status) => {
          if (!current()) return;
          set(ownStatusPatch(service, status));
        })
        .catch((err) => {
          console.warn('e2e: own device status check failed:', err instanceof Error ? err.message : err);
        });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'E2E initialization failed';
      if (!current()) {
        // Usually E2EServiceDisposedError: the logout disposed the service this
        // run was starting. Not the next session's failure to record.
        console.warn('e2e: initialization ended with the session that started it:', message);
        return;
      }
      if (isE2ESessionEnded(err)) {
        // This tab gave the vault up to another one (or never owned it): the
        // screen says so instead of the app, and a reload starts again here
        console.warn('e2e: initialization ended: this tab does not own the vault:', message);
        unsubscribeDeviceList();
        set({ ready: false, initializing: false, startNeedsPassword: false });
        return;
      }
      // A service that never started has no device list to report; the retry
      // subscribes again. The key-arrival watch stays: the service stays
      // active, and a session its decrypts store meanwhile is announced once.
      unsubscribeDeviceList();
      if (isVaultNewerThanBuild(err)) {
        // A newer version of Voxium wrote this device's vault: no start of this
        // build opens it, and none wrote, made or sent anything (vault.ts,
        // VAULT_DB_VERSION). Only an update helps, so the password is not asked.
        console.warn('e2e: initialization stopped: the vault on this device was written by a newer version of Voxium:', message);
        set({
          ready: false,
          initializing: false,
          error: message,
          startFailed: true,
          startFailureServerMessage: null,
          startFailureKind: 'vault-newer',
          startNeedsPassword: false,
        });
        tellVaultNewer(userId, opts.fromPanel ? 'panel' : 'elsewhere');
        return;
      }
      console.warn('e2e: initialization failed:', message);
      const sentence = serverSentenceOf(err);
      const passwordRequired = sentence === DEVICE_PASSWORD_REQUIRED_MESSAGE;
      set({
        ready: false,
        initializing: false,
        error: message,
        startFailed: true,
        startFailureServerMessage: sentence,
        // A start made with the password that failed for another reason (a
        // wrong password, a 429, no answer) keeps asking for it
        startNeedsPassword: passwordRequired || (withPassword && get().startNeedsPassword),
      });
      if (passwordRequired) tellDevicePasswordRequired(userId, opts.fromPanel ? 'panel' : 'elsewhere');
    }
  },

  flagIdentityChanged: (peerUserId: string) => {
    // A member already flagged leaves the state as it is: the secure voice
    // check flags every unaccepted change on each of its passes.
    set((state) =>
      state.identityWarnings[peerUserId]
        ? state
        : { identityWarnings: { ...state.identityWarnings, [peerUserId]: true } });
  },

  acceptNewIdentity: async (userId: string, peerUserId: string) => {
    const live = sessionCheck();
    await getE2EService(userId).acceptNewIdentity(peerUserId);
    if (!live()) return;
    set((state) => {
      const identityWarnings = { ...state.identityWarnings };
      delete identityWarnings[peerUserId];
      const newDeviceWarnings = { ...state.newDeviceWarnings };
      delete newDeviceWarnings[peerUserId];
      // The account key was re-pinned unverified — the old comparison is void.
      const accountVerified = { ...state.accountVerified };
      delete accountVerified[peerUserId];
      return { identityWarnings, newDeviceWarnings, accountVerified };
    });
  },

  /** Re-read a peer's device list and surface a warning if it grew/shrank. */
  refreshDeviceList: async (userId: string, peerUserId: string) => {
    const live = sessionCheck();
    const service = getE2EService(userId);
    try {
      await service.fetchDeviceList(peerUserId);
    } catch (err) {
      if (err instanceof E2EIdentityChangedError) {
        if (live()) get().flagIdentityChanged(peerUserId);
        return;
      }
      console.warn('e2e: device list refresh failed:', err instanceof Error ? err.message : err);
      return;
    }
    if (!live()) return;
    const status = await service.deviceListStatus(peerUserId);
    if (!live()) return;
    const verified = await service.isAccountVerified(peerUserId);
    if (!live()) return;
    set((state) => {
      const newDeviceWarnings = { ...state.newDeviceWarnings };
      if (status.changed) newDeviceWarnings[peerUserId] = status.newDeviceIds;
      else delete newDeviceWarnings[peerUserId];
      const unsignedDeviceWarnings = { ...state.unsignedDeviceWarnings };
      if (status.unsignedDeviceIds.length > 0) unsignedDeviceWarnings[peerUserId] = status.unsignedDeviceIds;
      else delete unsignedDeviceWarnings[peerUserId];
      return {
        newDeviceWarnings,
        unsignedDeviceWarnings,
        accountVerified: { ...state.accountVerified, [peerUserId]: verified },
      };
    });
  },

  acknowledgeDeviceList: async (userId: string, peerUserId: string, seenDeviceIds?: string[]) => {
    const live = sessionCheck();
    await getE2EService(userId).acknowledgeDeviceList(peerUserId, seenDeviceIds);
    if (!live()) return;
    set((state) => {
      const newDeviceWarnings = { ...state.newDeviceWarnings };
      delete newDeviceWarnings[peerUserId];
      return { newDeviceWarnings };
    });
  },

  /**
   * The user has reviewed their own device list. This clears the "new device"
   * notice only — a device the account key does not vouch for stays flagged
   * until it is approved or revoked (spec §14, D8).
   */
  acknowledgeOwnDevices: async (userId: string, seenDeviceIds: string[]) => {
    const live = sessionCheck();
    const service = getE2EService(userId);
    await service.acknowledgeDeviceList(userId, seenDeviceIds);
    if (!live()) return;
    const status = await service.deviceListStatus(userId);
    if (!live()) return;
    set(ownStatusPatch(service, status));
  },

  /** The user compared the peer's ACCOUNT safety number out of band (D9). */
  markAccountVerified: async (userId: string, peerUserId: string) => {
    const live = sessionCheck();
    await getE2EService(userId).markIdentityVerified(peerUserId);
    if (!live()) return;
    set((state) => ({ accountVerified: { ...state.accountVerified, [peerUserId]: true } }));
  },

  /** Device-manager UI: (re)load this account's registered devices. */
  loadOwnDevices: async (userId: string) => {
    const live = sessionCheck();
    set({ ownDevicesLoading: true, ownDevicesError: false });
    try {
      const ownDevices = await getE2EService(userId).listOwnDevices();
      if (!live()) return;
      set({ ownDevices, ownDevicesLoading: false, ownDevicesError: false });
    } catch (err) {
      console.warn('e2e: loading own devices failed:', err instanceof Error ? err.message : err);
      if (!live()) return;
      // Leave any previously loaded list in place rather than blanking it — a
      // stale list is still true of some moment; an empty one is a claim.
      set({ ownDevicesLoading: false, ownDevicesError: true });
    }
  },

  revokeDevice: async (userId: string, deviceId: string, password: string) => {
    const live = sessionCheck();
    const service = getE2EService(userId);
    await service.revokeDevice(deviceId, password);
    if (!live()) return;
    await get().loadOwnDevices(userId);
    if (!live()) return;
    // the revoked device must stop being reported as unrecognised / unsigned
    const status = await service.deviceListStatus(userId);
    if (!live()) return;
    set(ownStatusPatch(service, status));
  },

  /**
   * Approve one of our own devices (spec §14, D6): cross-sign it with the
   * account key and hand that key over, so it becomes trusted everywhere and
   * can approve the next device itself.
   */
  approveDevice: async (userId: string, deviceId: string, linkingCode?: string) => {
    const live = sessionCheck();
    const service = getE2EService(userId);
    await service.approveDevice(deviceId, linkingCode);
    if (!live()) return;
    await get().loadOwnDevices(userId);
    if (!live()) return;
    const status = await service.deviceListStatus(userId);
    if (!live()) return;
    set(ownStatusPatch(service, status));
  },

  /**
   * Resolve a linking code to the device that is showing it (docs/e2e-always-on-plan.md §4.3) —
   * and STOP there. Nothing is approved, nothing is signed, no key moves.
   *
   * The split is the whole security story of this flow. The code itself is not
   * a capability: it is derived from keys the server already publishes, so
   * knowing it grants nothing — approving still requires THIS device to hold
   * the account key and its user to act. What is left is phishing, someone
   * talked into typing a code that is not theirs, and the only defence against
   * that is showing the user what they are about to approve while they can
   * still say no. An action that looked up and approved in one step would
   * delete that moment, so the lookup deliberately returns the match instead.
   */
  linkDevice: async (userId: string, code: string) => {
    const match = await getE2EService(userId).findLinkableDevice(code);
    // Typed, so the UI can say "no device is showing that code" for this and
    // "try again" for a lookup that never got an answer. A `null` return is a
    // definite answer from the server; anything else propagates as itself.
    if (!match) throw new E2ELinkingCodeUnknownError(code);
    return match;
  },

  /**
   * Second half of the linking flow: the user confirmed the device named by
   * `linkDevice`, so approve exactly that one.
   *
   * Delegates to approveDevice rather than repeating it: a device approved by
   * code and a device approved from the list must end in the same state, and
   * two copies of "cross-sign, reload, recompute own status" would drift.
   */
  approveLinkedDevice: async (userId: string, deviceId: string, linkingCode?: string) => {
    await get().approveDevice(userId, deviceId, linkingCode);
  },

  /**
   * Start a new account identity (spec §14.4). The way out when no device
   * holds the account key any more — a reinstall that lost the vault, or a
   * published key this device cannot prove. Peers see the account safety
   * number change, which is the honest signal that trust has to be re-earned.
   */
  resetAccountIdentity: async (userId: string, password: string) => {
    const live = sessionCheck();
    const service = getE2EService(userId);
    await service.resetAccountIdentity(password);
    if (!live()) return;
    await get().loadOwnDevices(userId);
    if (!live()) return;
    const status = await service.deviceListStatus(userId);
    if (!live()) return;
    set(ownStatusPatch(service, status));
    // A reset that MINTED a new key drops the backup server-side (spec §15.5) —
    // the blob decrypts to a key this account no longer publishes. Re-read it
    // rather than leave the panel promising a recovery key that is now noise.
    await get().loadKeyBackup(userId);
  },

  /**
   * Device-manager UI: does this account have a key backup, and how old is it?
   *
   * Swallows its errors like loadOwnDevices, and for the same reason: it is
   * fired from a mount effect with nobody to report to. A failed read leaves
   * the previous answer (or `null`) in place instead of inventing "no backup" —
   * which the UI would render as an offer to create one, replacing the blob and
   * silently invalidating the recovery key the user already saved.
   */
  loadKeyBackup: async (userId: string) => {
    const live = sessionCheck();
    const latest = keyBackupAsked();
    const service = getE2EService(userId);
    // This device's key backup writes are judged beside the read (spec §15.7):
    // with nothing pending the service answers at once, with a record it waits
    // for the serial queue, and the panel must not wait with it. The backup
    // state shows when it is read and the notice joins when the judging
    // answers. Until then the load is not judged, and a check that fails
    // leaves it so and keeps the notice there was.
    set({ keyBackupJudged: false });
    const judging = service.resolveKeyBackupWrite().then(
      (check) => ({ check }),
      (err: unknown) => {
        console.warn('e2e: judging a key backup write not confirmed failed:', err instanceof Error ? err.message : err);
        return null;
      }
    );
    try {
      const keyBackup = await service.keyBackupInfo();
      if (live() && latest()) set({ keyBackup });
    } catch (err) {
      console.warn('e2e: reading key backup state failed:', err instanceof Error ? err.message : err);
    }
    const judged = await judging;
    if (!judged || !live() || !latest()) return;
    set(keyBackupCheckPatch(judged.check));
  },

  /**
   * Seal the account key under a fresh recovery key (spec §15.2) and hand that
   * key back to the CALLER — once.
   *
   * It is deliberately not stored: store state outlives the dialog that shows
   * it, survives in devtools and in any state dump, and this string is the
   * whole security of the backup. It lives in the dialog's own state and dies
   * with it. Errors propagate — a dialog that showed no key must not close as
   * if it had.
   */
  createKeyBackup: async (userId: string, password?: string) => {
    const live = sessionCheck();
    let recoveryKey: string;
    try {
      recoveryKey = await getE2EService(userId).createKeyBackup(password);
    } catch (err) {
      // A write nobody confirmed (spec §15.7): the panel shows its notice and
      // the backup the read after it found, never the one the write may or may
      // not have left.
      if (err instanceof E2EKeyBackupUnconfirmedError && live()) {
        // this write's own read is later than anything a load asked before
        // now has read: its notice applies, and those loads no longer do
        keyBackupAsk += 1;
        set(keyBackupCheckPatch(err));
      }
      throw err;
    }
    // The key still goes back to the caller that asked for it; only the store
    // belongs to the next session now.
    if (!live()) return recoveryKey;
    // Optimistic before the re-read: the blob IS on the server now, so a failed
    // refresh must not leave the panel saying "no recovery set up" in the same
    // breath as we show the user their recovery key. A key shown for the stored
    // backup ends whatever write was pending before it, and counts as judged
    // even when the judging of the re-read fails.
    set({ keyBackup: { exists: true, updatedAt: new Date().toISOString() }, keyBackupAttempt: null });
    const reloading = get().loadKeyBackup(userId);
    // the reload took its number before its first await: a load asked after
    // it judges for itself, and the key shown no longer speaks for the panel
    const reload = keyBackupAsk;
    await reloading;
    if (live() && reload === keyBackupAsk) set({ keyBackupJudged: true });
    return recoveryKey;
  },

  /**
   * Judge a key backup write not confirmed again (spec §15.7), on "Check
   * again". Records the notice and the backup state the check read, and
   * answers its outcome ('settled': nothing pending any more; `null`:
   * nothing was). Errors propagate, and the store keeps what it showed.
   */
  checkKeyBackupWrite: async (userId: string) => {
    const live = sessionCheck();
    const latest = keyBackupAsked();
    const check = await getE2EService(userId).resolveKeyBackupWrite();
    if (live() && latest()) set(keyBackupCheckPatch(check));
    return check?.outcome ?? null;
  },

  /**
   * The person dismissed the notice of a key backup write not confirmed
   * (spec §15.7): the service drops its record, and the notice goes. Errors
   * propagate: the notice stays.
   */
  dismissKeyBackupWrite: async (userId: string) => {
    const live = sessionCheck();
    await getE2EService(userId).dismissKeyBackupWrite();
    if (!live()) return;
    // a load asked before now read the record this dropped
    keyBackupAsk += 1;
    set({ keyBackupAttempt: null });
  },

  /** Forget the backup. The recovery key that opened it is useless from here. */
  deleteKeyBackup: async (userId: string, password: string) => {
    const live = sessionCheck();
    await getE2EService(userId).deleteKeyBackup(password);
    if (!live()) return;
    // the service dropped the record of a write not confirmed with it, and a
    // load asked before now read the backup that is gone
    keyBackupAsk += 1;
    set({ keyBackup: { exists: false, updatedAt: null }, keyBackupAttempt: null });
  },

  /**
   * Recover the account key from backup (spec §15.4) — the other exit from
   * "no device holds the account key", and the one to try FIRST: it restores
   * the same identity, so no peer sees a safety-number change and nobody has to
   * re-verify. Errors propagate: a key that did not open the blob has to be
   * reported as such, never absorbed into a UI that then looks restored.
   */
  restoreKeyBackup: async (userId: string, recoveryKey: string) => {
    const live = sessionCheck();
    const service = getE2EService(userId);
    await service.restoreKeyBackup(recoveryKey);
    if (!live()) return;
    await get().loadOwnDevices(userId);
    if (!live()) return;
    const status = await service.deviceListStatus(userId);
    if (!live()) return;
    set(ownStatusPatch(service, status));
  },
}));

export { E2EIdentityChangedError };
