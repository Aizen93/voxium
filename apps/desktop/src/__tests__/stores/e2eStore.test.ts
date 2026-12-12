import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';

// The store between the crypto service and the badge. Everything here is state
// the user reads as a security signal, and most of it is computed at moments
// the service does NOT emit an event for — so the bugs are races and
// missing recomputations, not arithmetic.

const listeners = new Set<(userId: string) => void>();
/** Listeners of the service's "sessions stored" event (the key-arrival watch). */
const sessionListeners = new Set<(event: { scope: string; sessionIds: string[] }) => void>();

/** Shaped like the real thing (spec §15.2) so a leak is recognisable in a dump. */
const RECOVERY_KEY = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6723';

/** A stand-in for E2EService: every flag is settable, every call recorded. */
interface DeviceListStatus {
  version: number;
  deviceIds: string[];
  newDeviceIds: string[];
  unsignedDeviceIds: string[];
  changed: boolean;
}

function makeService(userId: string) {
  let status: DeviceListStatus = {
    version: 1,
    deviceIds: [],
    newDeviceIds: [],
    unsignedDeviceIds: [],
    changed: false,
  };
  return {
    deviceId: 'this-device',
    userId,
    _masterSecret: false,
    _canApprove: false,
    _conflict: false,
    setStatus(next: Partial<DeviceListStatus>) {
      status = { ...status, ...next };
    },
    hasMasterSecret() {
      return this._masterSecret;
    },
    canApproveDevices() {
      return this._canApprove;
    },
    hasMasterKeyConflict() {
      return this._conflict;
    },
    initialize: vi.fn(async () => {}),
    onDeviceListChanged(listener: (id: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onSessionsAvailable(listener: (event: { scope: string; sessionIds: string[] }) => void) {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    deviceListStatus: vi.fn(async () => status),
    claimMasterTransfers: vi.fn(async () => false),
    fetchDeviceList: vi.fn(async () => ({ devices: [], listVersion: 1, masterKey: null })),
    isAccountVerified: vi.fn(async () => false),
    acceptNewIdentity: vi.fn(async () => {}),
    acknowledgeDeviceList: vi.fn(async () => {}),
    markIdentityVerified: vi.fn(async () => {}),
    listOwnDevices: vi.fn(async () => ({
      currentDeviceId: 'this-device',
      devices: [],
      listVersion: 1,
      masterKey: null,
      canApprove: false,
      capabilityServed: true,
    })),
    revokeDevice: vi.fn(async () => {}),
    approveDevice: vi.fn(async () => {}),
    findLinkableDevice: vi.fn(
      async (_code: string) => null as { deviceId: string; createdAt: string } | null
    ),
    resetAccountIdentity: vi.fn(async () => {}),
    keyBackupInfo: vi.fn(async () => ({ exists: false, updatedAt: null as string | null })),
    createKeyBackup: vi.fn(async () => RECOVERY_KEY),
    // nothing pending unless a test says otherwise: no notice, and the backup read as usual
    resolveKeyBackupWrite: vi.fn(async (): Promise<E2EKeyBackupWriteCheck | null> => null),
    dismissKeyBackupWrite: vi.fn(async () => {}),
    deleteKeyBackup: vi.fn(async () => {}),
    restoreKeyBackup: vi.fn(async (_recoveryKey: string) => {}),
  };
}

let service: ReturnType<typeof makeService>;
/** Services of other accounts signed in on the same page; `service` answers for anyone else. */
const otherAccounts = new Map<string, ReturnType<typeof makeService>>();

vi.mock('../../services/e2e/e2eService', async () => {
  const actual = await vi.importActual<typeof import('../../services/e2e/e2eService')>(
    '../../services/e2e/e2eService'
  );
  return {
    ...actual,
    getE2EService: (userId: string) => otherAccounts.get(userId) ?? service,
    disposeE2EService: () => {},
  };
});

import {
  useE2EStore,
  stopE2EDeviceListWatch,
  E2ELinkingCodeUnknownError,
  isKeyChangePasswordRequired,
} from '../../stores/e2eStore';
import { useToastStore } from '../../stores/toastStore';
import { _resetDevicePasswordNoticeForTests } from '../../services/devicePasswordNotice';
import { _resetVaultNewerNoticeForTests } from '../../services/vaultNewerNotice';
import { isE2ESessionEnded } from '../../services/e2e/session';
import i18n from '../../i18n';
import { DEVICE_PASSWORD_REQUIRED_MESSAGE, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE } from '@voxium/shared';
import {
  E2EIdentityChangedError,
  E2EKeyBackupUnconfirmedError,
  type E2EKeyBackupWriteCheck,
} from '../../services/e2e/e2eService';

const USER = 'alice';
const PEER = 'bob';
/** The account password a confirmation hands to the actions that ask it. */
const CONFIRMED_PASSWORD = 'typed-in-the-confirmation';

/** Let the fire-and-forget promises inside initialize() settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const pristine = useE2EStore.getState();

beforeEach(() => {
  listeners.clear();
  sessionListeners.clear();
  otherAccounts.clear();
  service = makeService(USER);
  useE2EStore.setState(pristine, true);
});

afterEach(() => {
  stopE2EDeviceListWatch();
});

describe('e2eStore.initialize', () => {
  it('publishes the service flags once ready', async () => {
    service._masterSecret = true;
    service._canApprove = true;
    await useE2EStore.getState().initialize(USER);

    expect(useE2EStore.getState().ready).toBe(true);
    expect(useE2EStore.getState().initializing).toBe(false);
    expect(useE2EStore.getState().masterReady).toBe(true);
    expect(useE2EStore.getState().canApprove).toBe(true);
  });

  it('records a failure instead of claiming to be ready', async () => {
    service.initialize.mockRejectedValueOnce(new Error('vault locked'));
    await useE2EStore.getState().initialize(USER);

    const state = useE2EStore.getState();
    expect(state.ready).toBe(false);
    expect(state.initializing).toBe(false);
    expect(state.error).toBe('vault locked');
  });

  it('is idempotent — a second call while ready does not re-run initialize', async () => {
    await useE2EStore.getState().initialize(USER);
    await useE2EStore.getState().initialize(USER);
    expect(service.initialize).toHaveBeenCalledTimes(1);
  });

  it('picks up a master secret that arrived AFTER initialize resolved', async () => {
    // The service claims pending transfers fire-and-forget, so a device that
    // was just approved holds the key a tick later than the store first looks.
    // Reading the flags only when the claim reports an import would miss the
    // case where the service's own claim won the race — and the user would be
    // told "this device cannot approve others" for the rest of the session.
    service.claimMasterTransfers.mockImplementationOnce(async () => {
      service._masterSecret = true;
      service._canApprove = true;
      return false; // nothing left to import: the internal claim got there first
    });
    // Isolate the claim path: the own-status read would otherwise refresh the
    // same flags and hide a regression here.
    service.deviceListStatus.mockRejectedValue(new Error('offline'));

    await useE2EStore.getState().initialize(USER);
    await settle();

    expect(useE2EStore.getState().masterReady).toBe(true);
    expect(useE2EStore.getState().canApprove).toBe(true);
  });

  it('warns about an unapproved device on a fresh install, with no list change to trigger it', async () => {
    // Own-device warnings are otherwise only recomputed when the device list
    // CHANGES. On a device installed and never approved nothing ever changes,
    // so without the explicit post-init read the badge stays green for the
    // whole session on precisely the device the account key does not vouch for.
    service.setStatus({
      version: 1,
      deviceIds: ['this-device', 'other'],
      newDeviceIds: [],
      unsignedDeviceIds: ['this-device'],
      changed: false,
    });

    await useE2EStore.getState().initialize(USER);
    await settle();

    expect(useE2EStore.getState().thisDeviceUnsigned).toBe(true);
    // …and it is reported as THIS device, not as a device to go review
    expect(useE2EStore.getState().ownUnsignedDevices).toEqual([]);
  });

  it('surfaces an account-key conflict', async () => {
    service._conflict = true;
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().masterKeyConflict).toBe(true);
  });

  it('survives a post-init status read that fails', async () => {
    service.deviceListStatus.mockRejectedValue(new Error('offline'));
    await useE2EStore.getState().initialize(USER);
    await settle();
    expect(useE2EStore.getState().ready).toBe(true);
  });
});

describe('e2eStore device-list subscription', () => {
  it('routes our OWN list to the own-device fields', async () => {
    await useE2EStore.getState().initialize(USER);
    service.setStatus({
      version: 2,
      deviceIds: ['this-device', 'laptop'],
      newDeviceIds: ['laptop'],
      unsignedDeviceIds: ['laptop'],
      changed: true,
    });
    service._canApprove = true;

    for (const listener of listeners) listener(USER);
    await settle();

    const state = useE2EStore.getState();
    expect(state.ownDeviceWarnings).toEqual(['laptop']);
    expect(state.ownUnsignedDevices).toEqual(['laptop']);
    expect(state.thisDeviceUnsigned).toBe(false);
    expect(state.canApprove).toBe(true);
    // a peer bucket must not be touched by our own list
    expect(state.newDeviceWarnings).toEqual({});
  });

  it('routes a PEER list to that peer, and clears it when they settle', async () => {
    await useE2EStore.getState().initialize(USER);
    service.setStatus({
      version: 2,
      deviceIds: ['p1', 'p2'],
      newDeviceIds: ['p2'],
      unsignedDeviceIds: ['p2'],
      changed: true,
    });
    for (const listener of listeners) listener(PEER);
    await settle();

    expect(useE2EStore.getState().newDeviceWarnings[PEER]).toEqual(['p2']);
    expect(useE2EStore.getState().unsignedDeviceWarnings[PEER]).toEqual(['p2']);

    // the peer approves the device: both warnings must disappear on their own
    service.setStatus({
      version: 3,
      deviceIds: ['p1', 'p2'],
      newDeviceIds: [],
      unsignedDeviceIds: [],
      changed: false,
    });
    for (const listener of listeners) listener(PEER);
    await settle();

    expect(useE2EStore.getState().newDeviceWarnings[PEER]).toBeUndefined();
    expect(useE2EStore.getState().unsignedDeviceWarnings[PEER]).toBeUndefined();
  });

  it('does not leave a stale subscription behind after a re-login', async () => {
    await useE2EStore.getState().initialize(USER);
    expect(listeners.size).toBe(1);
    expect(sessionListeners.size).toBe(1);

    useE2EStore.setState({ ready: false, initializing: false });
    await useE2EStore.getState().initialize(USER);
    expect(listeners.size).toBe(1);
    expect(sessionListeners.size).toBe(1);
  });

  it('watches for stored sessions before the service starts, and stops at logout', async () => {
    // The start-up claim imports shares (kept ones from an earlier start
    // too): the watch that opens rows on screen with them must hear it
    let heardDuringStart = 0;
    service.initialize.mockImplementationOnce(async () => {
      heardDuringStart = sessionListeners.size;
    });
    await useE2EStore.getState().initialize(USER);
    expect(heardDuringStart).toBe(1);

    stopE2EDeviceListWatch();
    expect(sessionListeners.size).toBe(0);
  });

  it('keeps the key-arrival watch through a failed start, one subscription across the retry', async () => {
    // The service stays active after a failed start and its decrypts go on
    // storing sessions: each is announced once, so the watch must hear it
    service.initialize.mockRejectedValueOnce(new Error('registration failed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await useE2EStore.getState().initialize(USER);
    } finally {
      warn.mockRestore();
    }
    expect(useE2EStore.getState().error).toBe('registration failed');
    expect(sessionListeners.size).toBe(1);
    // the device-list subscription is the one a retry makes again
    expect(listeners.size).toBe(0);

    await useE2EStore.getState().initialize(USER);
    expect(sessionListeners.size).toBe(1);
    expect(listeners.size).toBe(1);
  });

  it('hears a device-list event the service emits while it is still initializing', async () => {
    // The service can record a list (and emit) before initialize() resolves;
    // a listener attached only afterwards would never learn about it.
    service.initialize.mockImplementationOnce(async () => {
      service.setStatus({
        version: 1,
        deviceIds: ['p1', 'p2'],
        newDeviceIds: [],
        unsignedDeviceIds: ['p2'],
        changed: false,
      });
      for (const listener of listeners) listener(PEER);
    });

    await useE2EStore.getState().initialize(USER);
    await settle();

    expect(useE2EStore.getState().unsignedDeviceWarnings[PEER]).toEqual(['p2']);
  });
});

describe('e2eStore across a logout', () => {
  /** What resetAccountStores does to this store on logout. */
  const logout = () => {
    stopE2EDeviceListWatch();
    useE2EStore.setState(pristine, true);
  };

  it('applies nothing from an initialization that a logout overtook', async () => {
    let finish!: () => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));

    const pending = useE2EStore.getState().initialize(USER);
    logout();
    finish();
    await pending;
    await settle();

    const state = useE2EStore.getState();
    expect(state.ready).toBe(false);
    expect(state.initializing).toBe(false);
    expect(state.error).toBeNull();
    expect(listeners.size).toBe(0);
    expect(service.claimMasterTransfers).not.toHaveBeenCalled();
  });

  it('records no error from it either', async () => {
    let fail!: (err: Error) => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (fail = reject)));

    const pending = useE2EStore.getState().initialize(USER);
    logout();
    fail(new Error('E2E service disposed'));
    await pending;

    expect(useE2EStore.getState().error).toBeNull();
    expect(useE2EStore.getState().initializing).toBe(false);
  });

  it('lets the next session initialize while the overtaken one is still pending', async () => {
    let finishFirst!: () => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)));
    const first = useE2EStore.getState().initialize(USER);
    logout();

    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().ready).toBe(true);

    // the old continuation lands last and must not undo the new session
    finishFirst();
    await first;
    await settle();
    expect(useE2EStore.getState().ready).toBe(true);
    expect(listeners.size).toBe(1);
  });

  it('lets ANOTHER account signed in on the same page initialize, and keeps its state, while the overtaken start is still pending', async () => {
    let finishFirst!: () => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)));
    const first = useE2EStore.getState().initialize(USER);
    logout();

    const carol = makeService('carol');
    carol._masterSecret = true;
    carol._canApprove = true;
    otherAccounts.set('carol', carol);
    await useE2EStore.getState().initialize('carol');
    expect(carol.initialize).toHaveBeenCalledTimes(1);
    expect(useE2EStore.getState().ready).toBe(true);

    // Alice's start resumes after Carol's: it must not report Alice's service
    // in Carol's session, nor start Alice's follow-up work
    finishFirst();
    await first;
    await settle();
    const state = useE2EStore.getState();
    expect(state.ready).toBe(true);
    expect(state.masterReady).toBe(true);
    expect(state.canApprove).toBe(true);
    expect(service.claimMasterTransfers).not.toHaveBeenCalled();
    expect(service.deviceListStatus).not.toHaveBeenCalled();
    expect(carol.claimMasterTransfers).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(1);
  });
});

describe('e2eStore peer actions', () => {
  it('flags an identity change rather than throwing out of the refresh', async () => {
    service.fetchDeviceList.mockRejectedValueOnce(new E2EIdentityChangedError(PEER));
    await useE2EStore.getState().refreshDeviceList(USER, PEER);
    expect(useE2EStore.getState().identityWarnings[PEER]).toBe(true);
  });

  it('flagging a member already flagged leaves the state as it is and notifies nobody', () => {
    useE2EStore.getState().flagIdentityChanged(PEER);
    const flagged = useE2EStore.getState();
    const listener = vi.fn();
    const unsubscribe = useE2EStore.subscribe(listener);
    try {
      useE2EStore.getState().flagIdentityChanged(PEER);
      expect(useE2EStore.getState()).toBe(flagged);
      expect(listener).not.toHaveBeenCalled();
      // A member not flagged yet still is
      useE2EStore.getState().flagIdentityChanged('another-peer');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useE2EStore.getState().identityWarnings).toEqual({ [PEER]: true, 'another-peer': true });
    } finally {
      unsubscribe();
    }
  });

  it('swallows an ordinary refresh failure without flagging an identity change', async () => {
    // A network blip must not be rendered as "this contact's identity changed"
    // — that is the one prompt users have to take seriously.
    service.fetchDeviceList.mockRejectedValueOnce(new Error('offline'));
    await useE2EStore.getState().refreshDeviceList(USER, PEER);
    expect(useE2EStore.getState().identityWarnings[PEER]).toBeUndefined();
  });

  it('clears the identity, new-device AND verification state when a new identity is accepted', async () => {
    useE2EStore.setState({
      identityWarnings: { [PEER]: true },
      newDeviceWarnings: { [PEER]: ['x'] },
      accountVerified: { [PEER]: true },
    });

    await useE2EStore.getState().acceptNewIdentity(USER, PEER);

    const state = useE2EStore.getState();
    expect(state.identityWarnings[PEER]).toBeUndefined();
    expect(state.newDeviceWarnings[PEER]).toBeUndefined();
    // the comparison was against the OLD key, so it cannot carry over
    expect(state.accountVerified[PEER]).toBeUndefined();
  });

  it('records an account comparison only for the peer it was made against', async () => {
    await useE2EStore.getState().markAccountVerified(USER, PEER);
    expect(useE2EStore.getState().accountVerified[PEER]).toBe(true);
    expect(useE2EStore.getState().accountVerified['someone-else']).toBeUndefined();
    expect(service.markIdentityVerified).toHaveBeenCalledWith(PEER);
  });
});

describe('e2eStore own-device actions', () => {
  const withStatus = (unsigned: string[], newIds: string[], changed: boolean) => {
    service.setStatus({
      version: 9,
      deviceIds: ['this-device', 'laptop'],
      newDeviceIds: newIds,
      unsignedDeviceIds: unsigned,
      changed,
    });
  };

  it('says the device list FAILED to load instead of showing an empty one', async () => {
    // "The read failed" and "you have no other devices" are opposite answers
    // that used to render identically. This is the one screen where a user
    // would notice a device they did not add, so an empty list on failure is
    // not merely unhelpful — it is reassuring about exactly the wrong thing.
    // Observed live: three browser contexts sharing an IP exhausted the request
    // budget, GET /e2e/devices/me returned 429, and the panel reported no other
    // devices.
    service.listOwnDevices.mockRejectedValueOnce(new Error('429: too many requests'));

    await useE2EStore.getState().loadOwnDevices(USER);

    expect(useE2EStore.getState().ownDevicesError).toBe(true);
    expect(useE2EStore.getState().ownDevicesLoading).toBe(false);
  });

  it('keeps a previously loaded list rather than blanking it on a failed refresh', async () => {
    // A stale list is still true of some moment. An emptied one is a claim.
    await useE2EStore.getState().loadOwnDevices(USER);
    const loaded = useE2EStore.getState().ownDevices;
    expect(loaded).not.toBeNull();

    service.listOwnDevices.mockRejectedValueOnce(new Error('offline'));
    await useE2EStore.getState().loadOwnDevices(USER);

    expect(useE2EStore.getState().ownDevices).toEqual(loaded);
    expect(useE2EStore.getState().ownDevicesError).toBe(true);
  });

  it('clears the failure once a load succeeds', async () => {
    service.listOwnDevices.mockRejectedValueOnce(new Error('offline'));
    await useE2EStore.getState().loadOwnDevices(USER);
    expect(useE2EStore.getState().ownDevicesError).toBe(true);

    await useE2EStore.getState().loadOwnDevices(USER);

    expect(useE2EStore.getState().ownDevicesError).toBe(false);
  });

  it('recomputes own state after approving, so the warning clears itself', async () => {
    withStatus([], [], false);
    await useE2EStore.getState().approveDevice(USER, 'laptop');

    expect(service.approveDevice).toHaveBeenCalledWith('laptop', undefined);
    expect(useE2EStore.getState().ownUnsignedDevices).toEqual([]);
    expect(useE2EStore.getState().ownDeviceWarnings).toEqual([]);
  });

  it('recomputes own state after revoking', async () => {
    withStatus([], [], false);
    useE2EStore.setState({ ownUnsignedDevices: ['laptop'], ownDeviceWarnings: ['laptop'] });

    await useE2EStore.getState().revokeDevice(USER, 'laptop', 'the password');

    // the password typed in the confirmation goes to the service's one request
    expect(service.revokeDevice).toHaveBeenCalledWith('laptop', 'the password');
    expect(useE2EStore.getState().ownUnsignedDevices).toEqual([]);
  });

  it('keeps flagging an unsigned device after the user says they have seen it', async () => {
    // Acknowledgement clears "a device was added"; it must NOT clear "the
    // account key does not vouch for this device". Clicking a button cannot
    // manufacture a signature.
    withStatus(['laptop'], [], false);
    await useE2EStore.getState().acknowledgeOwnDevices(USER, ['this-device', 'laptop']);

    expect(useE2EStore.getState().ownDeviceWarnings).toEqual([]);
    expect(useE2EStore.getState().ownUnsignedDevices).toEqual(['laptop']);
  });

  it('refreshes state after an identity reset', async () => {
    withStatus([], [], false);
    service.resetAccountIdentity.mockImplementationOnce(async () => {
      service._masterSecret = true;
      service._canApprove = true;
    });

    await useE2EStore.getState().resetAccountIdentity(USER, CONFIRMED_PASSWORD);

    // the password typed in the confirmation reaches the service, and the
    // store keeps no copy of it
    expect(service.resetAccountIdentity).toHaveBeenCalledWith(CONFIRMED_PASSWORD);
    expect(JSON.stringify(useE2EStore.getState())).not.toContain(CONFIRMED_PASSWORD);
    expect(useE2EStore.getState().canApprove).toBe(true);
    expect(useE2EStore.getState().masterKeyConflict).toBe(false);
  });

  it('does not swallow a failed reset — the caller has to be able to report it', async () => {
    service.resetAccountIdentity.mockRejectedValueOnce(new Error('publish failed'));
    await expect(useE2EStore.getState().resetAccountIdentity(USER, CONFIRMED_PASSWORD)).rejects.toThrow('publish failed');
  });

  it('leaves the device list loaded flag false when loading fails', async () => {
    service.listOwnDevices.mockRejectedValueOnce(new Error('offline'));
    await useE2EStore.getState().loadOwnDevices(USER);
    expect(useE2EStore.getState().ownDevicesLoading).toBe(false);
  });
});

describe('e2eStore device linking', () => {
  const LINKED = {
    deviceId: 'laptop',
    createdAt: '2026-07-30T09:15:00.000Z',
    linkingCode: 'ABCD-2345-EFGH-6789',
  };

  it('resolves a code to a device and stops there', async () => {
    // The lookup and the approval are two actions on purpose. The code is not
    // a capability — knowing it grants nothing — so what is left to defend
    // against is a user typing an ATTACKER's code, and the only defence is
    // that they get shown what is about to be approved while they can still
    // say no. A lookup that approved on the way past would delete that moment.
    service.findLinkableDevice.mockResolvedValueOnce(LINKED);

    const match = await useE2EStore.getState().linkDevice(USER, 'ABCD-2345');

    expect(match).toEqual(LINKED);
    expect(service.findLinkableDevice).toHaveBeenCalledWith('ABCD-2345');
    expect(service.approveDevice, 'the lookup approved a device by itself').not.toHaveBeenCalled();
  });

  it('reports a code nobody is showing as its own kind of failure', async () => {
    service.findLinkableDevice.mockResolvedValueOnce(null);

    await expect(useE2EStore.getState().linkDevice(USER, 'ZZZZ-9999')).rejects.toBeInstanceOf(
      E2ELinkingCodeUnknownError
    );
    expect(service.approveDevice).not.toHaveBeenCalled();
  });

  it('lets a failed lookup through as itself rather than as an unknown code', async () => {
    // "No device is showing that code" and "we could not ask" send the user to
    // different places: retype it, versus try again. Collapsing them makes an
    // offline client accuse the user of a typo they did not make.
    service.findLinkableDevice.mockRejectedValueOnce(new Error('offline'));

    const failure = await useE2EStore
      .getState()
      .linkDevice(USER, 'ABCD-2345')
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(E2ELinkingCodeUnknownError);
    expect((failure as Error).message).toBe('offline');
  });

  it('approves exactly the device it was given, and recomputes own state', async () => {
    // Same end state as approving from the list: a device linked by code must
    // not be left half-trusted, still flagged on every peer's badge.
    service.setStatus({
      version: 9,
      deviceIds: ['this-device', 'laptop'],
      newDeviceIds: [],
      unsignedDeviceIds: [],
      changed: false,
    });
    useE2EStore.setState({ ownUnsignedDevices: ['laptop'], ownDeviceWarnings: ['laptop'] });

    await useE2EStore.getState().approveLinkedDevice(USER, LINKED.deviceId, LINKED.linkingCode);

    // The CODE goes through, not just the id. approveDevice re-derives it from
    // the device list it is about to seal the account key to, so dropping it
    // here would silently return the flow to "trust whatever the server serves
    // under this id".
    expect(service.approveDevice).toHaveBeenCalledWith('laptop', LINKED.linkingCode);
    expect(service.listOwnDevices).toHaveBeenCalled();
    expect(useE2EStore.getState().ownUnsignedDevices).toEqual([]);
    expect(useE2EStore.getState().ownDeviceWarnings).toEqual([]);
  });

  it('does not swallow a failed approval — nothing was linked', async () => {
    service.approveDevice.mockRejectedValueOnce(new Error('rate limited'));
    await expect(
      useE2EStore.getState().approveLinkedDevice(USER, LINKED.deviceId)
    ).rejects.toThrow('rate limited');
  });
});

describe('e2eStore key backup (spec §15)', () => {
  it('starts out not knowing whether a backup exists', () => {
    // `null` is load-bearing: the UI must not offer to create (which replaces an
    // existing blob and voids its recovery key) or to restore (from a blob that
    // may not exist) on a guess.
    expect(useE2EStore.getState().keyBackup).toBeNull();
  });

  it('records what the server says', async () => {
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });
    await useE2EStore.getState().loadKeyBackup(USER);
    expect(useE2EStore.getState().keyBackup).toEqual({
      exists: true,
      updatedAt: '2026-07-01T00:00:00.000Z',
    });
  });

  it('keeps the last known answer when the read fails', async () => {
    // Overwriting with "no backup" would put a "Set up recovery" button in front
    // of a user who already has one — and taking it invalidates the recovery key
    // they wrote down.
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    service.keyBackupInfo.mockRejectedValueOnce(new Error('offline'));

    await useE2EStore.getState().loadKeyBackup(USER);

    expect(useE2EStore.getState().keyBackup).toEqual({
      exists: true,
      updatedAt: '2026-07-01T00:00:00.000Z',
    });
  });

  it('hands the recovery key to the caller and NEVER keeps a copy', async () => {
    // The key is the entire security of the backup: the server holds the blob.
    // Store state outlives the dialog, survives in devtools and rides along in
    // any state dump, so it has to leave here and go nowhere else.
    const key = await useE2EStore.getState().createKeyBackup(USER);

    expect(key).toBe(RECOVERY_KEY);
    expect(JSON.stringify(useE2EStore.getState())).not.toContain(RECOVERY_KEY);
    expect(JSON.stringify(useE2EStore.getState())).not.toContain('ABCD');
  });

  it('hands the password of a confirmation to the backup write, and a first backup none', async () => {
    await useE2EStore.getState().createKeyBackup(USER);
    await useE2EStore.getState().createKeyBackup(USER, CONFIRMED_PASSWORD);

    expect(service.createKeyBackup.mock.calls).toEqual([[undefined], [CONFIRMED_PASSWORD]]);
    expect(JSON.stringify(useE2EStore.getState())).not.toContain(CONFIRMED_PASSWORD);
  });

  it('shows the backup as existing even if the confirming read fails', async () => {
    // The blob IS on the server once create resolves. Reporting "no recovery
    // set up" in the same breath as showing a recovery key reads as failure and
    // invites a second create.
    service.keyBackupInfo.mockRejectedValueOnce(new Error('offline'));
    await useE2EStore.getState().createKeyBackup(USER);
    expect(useE2EStore.getState().keyBackup?.exists).toBe(true);
  });

  it('does not swallow a failed create — no key, no success', async () => {
    service.createKeyBackup.mockRejectedValueOnce(new Error('device does not hold the account key'));
    await expect(useE2EStore.getState().createKeyBackup(USER)).rejects.toThrow(
      'device does not hold the account key'
    );
    expect(useE2EStore.getState().keyBackup).toBeNull();
  });

  it('records the notice and the backup the read after an unconfirmed write found, and passes the error on', async () => {
    // The write may or may not have landed (spec §15.7): the panel shows what
    // the read after it saw, not the backup the write was meant to leave.
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    const unconfirmed = new E2EKeyBackupUnconfirmedError('changed', false, {
      exists: true,
      updatedAt: '2026-11-22T10:00:00.000Z',
    });
    service.createKeyBackup.mockRejectedValueOnce(unconfirmed);

    await expect(useE2EStore.getState().createKeyBackup(USER)).rejects.toBe(unconfirmed);

    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
    expect(service.keyBackupInfo).not.toHaveBeenCalled();
  });

  it('keeps the last known backup state when the read after the write failed too', async () => {
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' }, keyBackupJudged: true });
    service.createKeyBackup.mockRejectedValueOnce(new E2EKeyBackupUnconfirmedError('unknown', true, null));

    await expect(useE2EStore.getState().createKeyBackup(USER)).rejects.toBeInstanceOf(E2EKeyBackupUnconfirmedError);

    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'unknown', firstSetup: true });
    // the read after the write failed: nothing judged it
    expect(useE2EStore.getState().keyBackupJudged).toBe(false);
  });

  it('ends the notice of an earlier write once a key is shown, and a key shown counts as judged', async () => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'changed', firstSetup: false }, keyBackupJudged: false });
    // the read after it fails: the shown key alone ends the notice
    service.resolveKeyBackupWrite.mockRejectedValueOnce(new Error('the vault failed'));
    await useE2EStore.getState().createKeyBackup(USER);
    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
    expect(useE2EStore.getState().keyBackupJudged).toBe(true);
  });

  it('checks a write not confirmed again, and records the notice and the backup it read', async () => {
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    service.resolveKeyBackupWrite.mockResolvedValueOnce({
      outcome: 'changed',
      firstSetup: false,
      stored: { exists: false, updatedAt: null },
    });

    await expect(useE2EStore.getState().checkKeyBackupWrite(USER)).resolves.toBe('changed');

    expect(useE2EStore.getState().keyBackup).toEqual({ exists: false, updatedAt: null });
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
  });

  it.each([
    ['unchanged', { outcome: 'unchanged', firstSetup: false, stored: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } }, true],
    ['nothing to say', null, true],
    ['unknown', { outcome: 'unknown', firstSetup: false, stored: null }, false],
  ] as const)('counts a check that answers %s as judged only when its read succeeded', async (_, check, judged) => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'unknown', firstSetup: false }, keyBackupJudged: !judged });
    service.resolveKeyBackupWrite.mockResolvedValueOnce(check);

    await useE2EStore.getState().checkKeyBackupWrite(USER);

    expect(useE2EStore.getState().keyBackupJudged).toBe(judged);
  });

  it('drops the notice once a check settles the write', async () => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'unchanged', firstSetup: false } });
    service.resolveKeyBackupWrite.mockResolvedValueOnce({
      outcome: 'settled',
      firstSetup: false,
      stored: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' },
    });

    await expect(useE2EStore.getState().checkKeyBackupWrite(USER)).resolves.toBe('settled');

    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
  });

  it('does not swallow a failed check, and keeps the notice', async () => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'unknown', firstSetup: false } });
    service.resolveKeyBackupWrite.mockRejectedValueOnce(new Error('the vault failed'));

    await expect(useE2EStore.getState().checkKeyBackupWrite(USER)).rejects.toThrow('the vault failed');
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'unknown', firstSetup: false });
  });

  it('judges a write not confirmed when the panel loads, and records what the check read', async () => {
    service.resolveKeyBackupWrite.mockResolvedValueOnce({
      outcome: 'changed',
      firstSetup: false,
      stored: { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' },
    });

    await useE2EStore.getState().loadKeyBackup(USER);

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });
  });

  it('shows the backup state at panel load without waiting for a judging that waits on the queue', async () => {
    // a record is pending and the service's queue is busy: the backup is shown first
    let judge!: (check: E2EKeyBackupWriteCheck | null) => void;
    service.resolveKeyBackupWrite.mockImplementationOnce(() => new Promise((resolve) => (judge = resolve)));
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    // an earlier load was judged: this one is not until its own judging answers
    useE2EStore.setState({ keyBackupJudged: true });
    const loading = useE2EStore.getState().loadKeyBackup(USER);
    await settle();

    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });
    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
    expect(useE2EStore.getState().keyBackupJudged).toBe(false);

    judge({ outcome: 'unchanged', firstSetup: false, stored: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    await loading;
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'unchanged', firstSetup: false });
    expect(useE2EStore.getState().keyBackupJudged).toBe(true);
  });

  it('leaves the load not judged when its judging answers unknown', async () => {
    service.resolveKeyBackupWrite.mockResolvedValueOnce({ outcome: 'unknown', firstSetup: false, stored: null });
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    await useE2EStore.getState().loadKeyBackup(USER);

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'unknown', firstSetup: false });
    expect(useE2EStore.getState().keyBackupJudged).toBe(false);
  });

  it('judges a load with nothing pending at once', async () => {
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    await useE2EStore.getState().loadKeyBackup(USER);

    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
    expect(useE2EStore.getState().keyBackupJudged).toBe(true);
  });

  it('applies only the later of two panel loads when the earlier one answers last', async () => {
    // the earlier load read before one of this device's writes landed, the
    // later one after it; the earlier answer arrives last
    let judgeEarlier!: (check: E2EKeyBackupWriteCheck | null) => void;
    let infoEarlier!: (info: { exists: boolean; updatedAt: string | null }) => void;
    service.resolveKeyBackupWrite
      .mockImplementationOnce(() => new Promise((resolve) => (judgeEarlier = resolve)))
      .mockResolvedValueOnce({ outcome: 'changed', firstSetup: false, stored: { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' } });
    service.keyBackupInfo
      .mockImplementationOnce(() => new Promise((resolve) => (infoEarlier = resolve)))
      .mockResolvedValueOnce({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });

    const earlier = useE2EStore.getState().loadKeyBackup(USER);
    await useE2EStore.getState().loadKeyBackup(USER);
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });

    infoEarlier({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });
    judgeEarlier(null);
    await earlier;

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });
    expect(useE2EStore.getState().keyBackupJudged).toBe(true);
  });

  it('keeps what a "Check again" found when a load asked before it answers after it', async () => {
    let judgeLoad!: (check: E2EKeyBackupWriteCheck | null) => void;
    service.resolveKeyBackupWrite
      .mockImplementationOnce(() => new Promise((resolve) => (judgeLoad = resolve)))
      .mockResolvedValueOnce({ outcome: 'changed', firstSetup: false, stored: { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' } });
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    const loading = useE2EStore.getState().loadKeyBackup(USER);
    await settle();
    await expect(useE2EStore.getState().checkKeyBackupWrite(USER)).resolves.toBe('changed');

    judgeLoad(null);
    await loading;

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });
  });

  it('answers a "Check again" that a later load overtook, and leaves the store to that load', async () => {
    let judgeCheck!: (check: E2EKeyBackupWriteCheck | null) => void;
    service.resolveKeyBackupWrite
      .mockImplementationOnce(() => new Promise((resolve) => (judgeCheck = resolve)))
      .mockResolvedValueOnce({ outcome: 'changed', firstSetup: false, stored: { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' } });
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });

    const checking = useE2EStore.getState().checkKeyBackupWrite(USER);
    await useE2EStore.getState().loadKeyBackup(USER);
    judgeCheck(null);

    await expect(checking).resolves.toBeNull();
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
    expect(useE2EStore.getState().keyBackupJudged).toBe(true);
  });

  it('applies the notice of an unconfirmed write over a load asked while the write was out', async () => {
    // the load read before the write's own read: whatever it answers, and
    // whenever, the write's notice stands
    let failWrite!: (err: unknown) => void;
    let judgeLoad!: (check: E2EKeyBackupWriteCheck | null) => void;
    service.createKeyBackup.mockImplementationOnce(() => new Promise((_resolve, reject) => (failWrite = reject)));
    service.resolveKeyBackupWrite.mockImplementationOnce(() => new Promise((resolve) => (judgeLoad = resolve)));
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    const creating = useE2EStore.getState().createKeyBackup(USER);
    const loading = useE2EStore.getState().loadKeyBackup(USER);
    await settle();
    failWrite(new E2EKeyBackupUnconfirmedError('changed', false, { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' }));
    await expect(creating).rejects.toBeInstanceOf(E2EKeyBackupUnconfirmedError);
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });

    judgeLoad(null);
    await loading;

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'changed', firstSetup: false });
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-11-22T10:00:00.000Z' });
  });

  it('does not count a key shown as judged once a later load was asked', async () => {
    // the reload after the key hangs; a load asked after it could not read
    let judgeReload!: (check: E2EKeyBackupWriteCheck | null) => void;
    service.resolveKeyBackupWrite
      .mockImplementationOnce(() => new Promise((resolve) => (judgeReload = resolve)))
      .mockResolvedValueOnce({ outcome: 'unknown', firstSetup: false, stored: null });

    const creating = useE2EStore.getState().createKeyBackup(USER);
    await settle();
    await useE2EStore.getState().loadKeyBackup(USER);
    expect(useE2EStore.getState().keyBackupJudged).toBe(false);

    judgeReload(null);
    await expect(creating).resolves.toBe(RECOVERY_KEY);

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'unknown', firstSetup: false });
    expect(useE2EStore.getState().keyBackupJudged).toBe(false);
  });

  it('does not bring the backup back when a load asked before recovery was turned off answers after it', async () => {
    let judgeLoad!: (check: E2EKeyBackupWriteCheck | null) => void;
    let infoLoad!: (info: { exists: boolean; updatedAt: string | null }) => void;
    service.resolveKeyBackupWrite.mockImplementationOnce(() => new Promise((resolve) => (judgeLoad = resolve)));
    service.keyBackupInfo.mockImplementationOnce(() => new Promise((resolve) => (infoLoad = resolve)));

    const loading = useE2EStore.getState().loadKeyBackup(USER);
    await useE2EStore.getState().deleteKeyBackup(USER, CONFIRMED_PASSWORD);
    infoLoad({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });
    judgeLoad(null);
    await loading;

    expect(useE2EStore.getState().keyBackup).toEqual({ exists: false, updatedAt: null });
    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
  });

  it('does not bring a dismissed notice back when a load asked before the dismiss answers after it', async () => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'elsewhere', firstSetup: false } });
    let judgeLoad!: (check: E2EKeyBackupWriteCheck | null) => void;
    service.resolveKeyBackupWrite.mockImplementationOnce(() => new Promise((resolve) => (judgeLoad = resolve)));
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    const loading = useE2EStore.getState().loadKeyBackup(USER);
    await settle();
    await useE2EStore.getState().dismissKeyBackupWrite(USER);
    judgeLoad({ outcome: 'elsewhere', firstSetup: false, stored: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    await loading;

    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
  });

  it('shows an unknown outcome at panel load even when the backup cannot be read', async () => {
    service.resolveKeyBackupWrite.mockResolvedValueOnce({ outcome: 'unknown', firstSetup: false, stored: null });
    service.keyBackupInfo.mockRejectedValueOnce(new Error('offline'));

    await useE2EStore.getState().loadKeyBackup(USER);

    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'unknown', firstSetup: false });
    expect(useE2EStore.getState().keyBackup).toBeNull();
  });

  it.each([
    ['a notice', { outcome: 'changed', firstSetup: false }],
    ['no notice', null],
  ] as const)('keeps %s at panel load when the check itself fails, reads the backup, and leaves the load not judged', async (_, attempt) => {
    useE2EStore.setState({ keyBackupAttempt: attempt, keyBackupJudged: true });
    service.resolveKeyBackupWrite.mockRejectedValueOnce(new Error('Network Error'));
    service.keyBackupInfo.mockResolvedValueOnce({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });

    await useE2EStore.getState().loadKeyBackup(USER);

    expect(useE2EStore.getState().keyBackupAttempt).toEqual(attempt);
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: true, updatedAt: '2026-07-01T00:00:00.000Z' });
    expect(useE2EStore.getState().keyBackupJudged).toBe(false);
  });

  it('drops the notice once it is dismissed', async () => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'elsewhere', firstSetup: false } });

    await useE2EStore.getState().dismissKeyBackupWrite(USER);

    expect(service.dismissKeyBackupWrite).toHaveBeenCalled();
    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
  });

  it('keeps the notice when the dismiss fails', async () => {
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'elsewhere', firstSetup: false } });
    service.dismissKeyBackupWrite.mockRejectedValueOnce(new Error('the vault failed'));

    await expect(useE2EStore.getState().dismissKeyBackupWrite(USER)).rejects.toThrow('the vault failed');
    expect(useE2EStore.getState().keyBackupAttempt).toEqual({ outcome: 'elsewhere', firstSetup: false });
  });

  it('reads and judges nothing of the key backup in initialize: the panel does, when it opens', async () => {
    await useE2EStore.getState().initialize(USER);
    await settle();

    expect(useE2EStore.getState().ready).toBe(true);
    expect(service.resolveKeyBackupWrite).not.toHaveBeenCalled();
    expect(service.keyBackupInfo).not.toHaveBeenCalled();
  });

  it('clears the backup state when the backup is deleted', async () => {
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    useE2EStore.setState({ keyBackupAttempt: { outcome: 'changed', firstSetup: false } });
    await useE2EStore.getState().deleteKeyBackup(USER, CONFIRMED_PASSWORD);
    // the password typed in the confirmation reaches the service, and only it
    expect(service.deleteKeyBackup).toHaveBeenCalledWith(CONFIRMED_PASSWORD);
    expect(JSON.stringify(useE2EStore.getState())).not.toContain(CONFIRMED_PASSWORD);
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: false, updatedAt: null });
    // recovery is off: no write is pending against any backup
    expect(useE2EStore.getState().keyBackupAttempt).toBeNull();
  });

  it('does not swallow a failed delete — the blob may still be there', async () => {
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    service.deleteKeyBackup.mockRejectedValueOnce(new Error('offline'));

    await expect(useE2EStore.getState().deleteKeyBackup(USER, CONFIRMED_PASSWORD)).rejects.toThrow('offline');
    expect(useE2EStore.getState().keyBackup?.exists).toBe(true);
  });

  it('recomputes own-device state after a restore, so the device stops looking unapproved', async () => {
    service.setStatus({
      version: 9,
      deviceIds: ['this-device'],
      newDeviceIds: [],
      unsignedDeviceIds: [],
      changed: false,
    });
    useE2EStore.setState({ thisDeviceUnsigned: true });
    service.restoreKeyBackup.mockImplementationOnce(async () => {
      service._masterSecret = true;
      service._canApprove = true;
      service._conflict = false;
    });

    await useE2EStore.getState().restoreKeyBackup(USER, RECOVERY_KEY);

    expect(service.restoreKeyBackup).toHaveBeenCalledWith(RECOVERY_KEY);
    const state = useE2EStore.getState();
    expect(state.canApprove).toBe(true);
    expect(state.masterReady).toBe(true);
    expect(state.thisDeviceUnsigned).toBe(false);
  });

  it('does not swallow a wrong recovery key', async () => {
    // A restore that failed must reach the caller as a failure: the panel says
    // "restored — this device can approve others now", and saying that about a
    // device that recovered nothing is the worst outcome in this whole flow.
    service.restoreKeyBackup.mockRejectedValueOnce(new Error('does not open this backup'));

    await expect(useE2EStore.getState().restoreKeyBackup(USER, 'AAAA-BBBB')).rejects.toThrow(
      'does not open this backup'
    );
    expect(useE2EStore.getState().canApprove).toBe(false);
  });

  it('re-reads the backup after an identity reset that dropped it', async () => {
    // A reset that MINTS a new key deletes the blob server-side (§15.5) — it
    // could only ever fail to open now. Left stale, the panel would keep
    // promising a recovery key that is noise.
    useE2EStore.setState({ keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' } });
    service.keyBackupInfo.mockResolvedValueOnce({ exists: false, updatedAt: null });

    await useE2EStore.getState().resetAccountIdentity(USER, CONFIRMED_PASSWORD);

    expect(service.keyBackupInfo).toHaveBeenCalled();
    expect(useE2EStore.getState().keyBackup).toEqual({ exists: false, updatedAt: null });
  });
});

describe('e2eStore logout hygiene', () => {
  it('wipes every security signal on logout', async () => {
    // These fields are the UI's memory of who is trusted. Left behind on a
    // shared machine they would tell the NEXT person that a stranger's contact
    // was verified, or hide a warning that belongs to them.
    const { resetAccountStores } = await import('../../stores/resetStores');

    useE2EStore.setState({
      ready: true,
      masterReady: true,
      canApprove: true,
      thisDeviceUnsigned: true,
      masterKeyConflict: true,
      ownUnsignedDevices: ['laptop'],
      ownDeviceWarnings: ['laptop'],
      identityWarnings: { [PEER]: true },
      accountVerified: { [PEER]: true },
      newDeviceWarnings: { [PEER]: ['x'] },
      unsignedDeviceWarnings: { [PEER]: ['x'] },
      ownDevices: {
        currentDeviceId: 'this-device',
        devices: [],
        listVersion: 1,
        masterKey: 'M',
        canApprove: true,
        capabilityServed: true,
      },
      keyBackup: { exists: true, updatedAt: '2026-07-01T00:00:00.000Z' },
      keyBackupAttempt: { outcome: 'changed', firstSetup: false },
      keyBackupJudged: true,
    });

    resetAccountStores();

    const state = useE2EStore.getState();
    expect(state.ready).toBe(false);
    expect(state.masterReady).toBe(false);
    expect(state.canApprove).toBe(false);
    expect(state.thisDeviceUnsigned).toBe(false);
    expect(state.masterKeyConflict).toBe(false);
    expect(state.ownUnsignedDevices).toEqual([]);
    expect(state.ownDeviceWarnings).toEqual([]);
    expect(state.identityWarnings).toEqual({});
    expect(state.accountVerified).toEqual({});
    expect(state.newDeviceWarnings).toEqual({});
    expect(state.unsignedDeviceWarnings).toEqual({});
    expect(state.ownDevices).toBeNull();
    // Whether the PREVIOUS account had a recovery key is that account's
    // business, and offering the next user a "restore" box for it is worse.
    expect(state.keyBackup).toBeNull();
    // nor does the next account see a notice about the previous one's backup
    expect(state.keyBackupAttempt).toBeNull();
    expect(state.keyBackupJudged).toBe(false);
  });
});

describe('e2eStore actions across a logout', () => {
  // An action still waiting on the service when the user signs out belongs to
  // the session that started it. When it resumes, the store already belongs
  // to the next session, and it must leave that state as it finds it.
  type HeldMock = {
    getMockImplementation(): ((...args: unknown[]) => unknown) | undefined;
    mockImplementationOnce(fn: (...args: unknown[]) => unknown): unknown;
  };
  /**
   * Make the next call to `fn` wait for `gate`, then answer as it normally
   * would. Resolves once that call is made: the logout has to land while the
   * action waits THERE, or an earlier check is what stops it.
   */
  const holdOnce = (fn: unknown, gate: Promise<void>): Promise<void> => {
    const mock = fn as HeldMock;
    const answer = mock.getMockImplementation();
    let reached!: () => void;
    const isReached = new Promise<void>((resolve) => (reached = resolve));
    mock.mockImplementationOnce(async (...args: unknown[]) => {
      reached();
      await gate;
      return answer?.(...args);
    });
    return isReached;
  };
  const data = () =>
    Object.fromEntries(Object.entries(useE2EStore.getState()).filter(([, value]) => typeof value !== 'function'));

  const store = () => useE2EStore.getState();
  const cases: Array<{ action: string; held: () => unknown; run: () => Promise<unknown> }> = [
    { action: 'acceptNewIdentity', held: () => service.acceptNewIdentity, run: () => store().acceptNewIdentity(USER, PEER) },
    { action: 'refreshDeviceList', held: () => service.fetchDeviceList, run: () => store().refreshDeviceList(USER, PEER) },
    { action: 'acknowledgeDeviceList', held: () => service.acknowledgeDeviceList, run: () => store().acknowledgeDeviceList(USER, PEER) },
    { action: 'acknowledgeOwnDevices', held: () => service.acknowledgeDeviceList, run: () => store().acknowledgeOwnDevices(USER, ['laptop']) },
    { action: 'markAccountVerified', held: () => service.markIdentityVerified, run: () => store().markAccountVerified(USER, PEER) },
    { action: 'loadOwnDevices', held: () => service.listOwnDevices, run: () => store().loadOwnDevices(USER) },
    { action: 'revokeDevice', held: () => service.revokeDevice, run: () => store().revokeDevice(USER, 'laptop', 'the password') },
    { action: 'approveDevice', held: () => service.approveDevice, run: () => store().approveDevice(USER, 'laptop') },
    { action: 'approveLinkedDevice', held: () => service.approveDevice, run: () => store().approveLinkedDevice(USER, 'laptop') },
    { action: 'resetAccountIdentity', held: () => service.resetAccountIdentity, run: () => store().resetAccountIdentity(USER, CONFIRMED_PASSWORD) },
    { action: 'loadKeyBackup', held: () => service.keyBackupInfo, run: () => store().loadKeyBackup(USER) },
    { action: 'createKeyBackup', held: () => service.createKeyBackup, run: () => store().createKeyBackup(USER) },
    { action: 'deleteKeyBackup', held: () => service.deleteKeyBackup, run: () => store().deleteKeyBackup(USER, CONFIRMED_PASSWORD) },
    { action: 'restoreKeyBackup', held: () => service.restoreKeyBackup, run: () => store().restoreKeyBackup(USER, RECOVERY_KEY) },
    // the same actions overtaken at a LATER await, after their first one returned
    { action: 'refreshDeviceList, at its last read', held: () => service.isAccountVerified, run: () => store().refreshDeviceList(USER, PEER) },
    { action: 'acknowledgeOwnDevices, at the status read', held: () => service.deviceListStatus, run: () => store().acknowledgeOwnDevices(USER, ['laptop']) },
    { action: 'revokeDevice, at the status read', held: () => service.deviceListStatus, run: () => store().revokeDevice(USER, 'laptop', 'the password') },
    { action: 'approveDevice, at the device reload', held: () => service.listOwnDevices, run: () => store().approveDevice(USER, 'laptop') },
    { action: 'resetAccountIdentity, at the backup read', held: () => service.keyBackupInfo, run: () => store().resetAccountIdentity(USER, CONFIRMED_PASSWORD) },
    { action: 'restoreKeyBackup, at the status read', held: () => service.deviceListStatus, run: () => store().restoreKeyBackup(USER, RECOVERY_KEY) },
    { action: 'createKeyBackup, at the backup read', held: () => service.keyBackupInfo, run: () => store().createKeyBackup(USER) },
    {
      action: 'createKeyBackup, unconfirmed',
      held: () => {
        // the read after the write found a backup, which would show if written
        const stored = { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' };
        service.createKeyBackup.mockImplementation(async () => {
          throw new E2EKeyBackupUnconfirmedError('changed', false, stored);
        });
        return service.createKeyBackup;
      },
      run: () => store().createKeyBackup(USER),
    },
    {
      action: 'checkKeyBackupWrite',
      held: () => {
        // a check that would show a notice and a backup if written
        service.resolveKeyBackupWrite.mockImplementation(async () => ({
          outcome: 'changed',
          firstSetup: false,
          stored: { exists: true, updatedAt: '2026-11-22T10:00:00.000Z' },
        }));
        return service.resolveKeyBackupWrite;
      },
      run: () => store().checkKeyBackupWrite(USER),
    },
    {
      action: 'dismissKeyBackupWrite',
      held: () => service.dismissKeyBackupWrite,
      run: () => store().dismissKeyBackupWrite(USER),
    },
    {
      action: 'loadKeyBackup, at the write check',
      held: () => {
        service.resolveKeyBackupWrite.mockImplementation(async () => ({
          outcome: 'unknown',
          firstSetup: false,
          stored: null,
        }));
        return service.resolveKeyBackupWrite;
      },
      run: () => store().loadKeyBackup(USER),
    },
  ];

  it.each(cases)('$action applies nothing once a logout overtook it', async ({ held, run }) => {
    // Answers that would all show if written: an unsigned own device, a key
    // the device holds, a backup that exists.
    service._masterSecret = true;
    service._canApprove = true;
    service.setStatus({
      version: 2,
      deviceIds: ['this-device', 'laptop'],
      newDeviceIds: ['laptop'],
      unsignedDeviceIds: ['laptop'],
      changed: true,
    });
    service.keyBackupInfo.mockResolvedValue({ exists: true, updatedAt: '2026-11-09T00:00:00.000Z' });
    service.isAccountVerified.mockResolvedValue(true);

    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const reached = holdOnce(held(), gate);
    const pending = run();
    await reached;

    // logout, then the next session has state of its own
    stopE2EDeviceListWatch();
    useE2EStore.setState(pristine, true);
    useE2EStore.setState({
      identityWarnings: { [PEER]: true },
      newDeviceWarnings: { [PEER]: ['p9'] },
      accountVerified: { [PEER]: false },
      // the next account's own notice, which an action of the previous one must not clear
      keyBackupAttempt: { outcome: 'unknown', firstSetup: false },
    });
    const before = JSON.stringify(data());

    open();
    await pending.catch(() => undefined);
    await settle();

    expect(JSON.stringify(data())).toBe(before);
  });
});

describe('e2eStore start failure record', () => {
  const refused = (status: number, data: unknown) =>
    new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
      status,
      data,
    } as AxiosResponse);
  const LIMIT = 'Device limit reached (5) — revoke a device first';

  it('records the failure with the server’s sentence for a refused request', async () => {
    service.initialize.mockRejectedValueOnce(refused(409, { success: false, error: LIMIT }));
    await useE2EStore.getState().initialize(USER);

    const state = useE2EStore.getState();
    expect(state.startFailed).toBe(true);
    expect(state.startFailureServerMessage).toBe(LIMIT);
    // the log keeps the client's own text; the panel never reads it
    expect(state.error).toBe('Request failed with status code 409');
  });

  it('records a failure with no server sentence when there was no answer', async () => {
    service.initialize.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();

    useE2EStore.setState(pristine, true);
    service.initialize.mockRejectedValueOnce(new Error('vault locked'));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });

  it('keeps no sentence that is not text', async () => {
    service.initialize.mockRejectedValueOnce(refused(500, { error: { nested: true } }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });

  it('records no failure when the tab does not own the vault', async () => {
    const notOwned = new Error('another tab owns the vault');
    notOwned.name = 'E2EVaultNotOwnedError';
    service.initialize.mockRejectedValueOnce(notOwned);
    await useE2EStore.getState().initialize(USER);

    expect(useE2EStore.getState().startFailed).toBe(false);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
    expect(useE2EStore.getState().error).toBeNull();
  });

  it('records a failure, and starts again when asked, for a start refused because the page held no session', async () => {
    const { E2ENoSessionForVaultError } = await import('../../services/e2e/vault');
    service.initialize.mockRejectedValueOnce(new E2ENoSessionForVaultError());
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState()).toMatchObject({ ready: false, initializing: false, startFailed: true, startFailureKind: null, startNeedsPassword: false });

    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState()).toMatchObject({ ready: true, startFailed: false });
  });

  it('records no failure for a start that a logout overtook', async () => {
    let fail!: (err: unknown) => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    const pending = useE2EStore.getState().initialize(USER);
    stopE2EDeviceListWatch();
    useE2EStore.setState(pristine, true);
    fail(refused(409, { error: LIMIT }));
    await pending;

    expect(useE2EStore.getState().startFailed).toBe(false);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });

  it('clears the failure when a new start begins, and after it succeeds', async () => {
    service.initialize.mockRejectedValueOnce(refused(409, { error: LIMIT }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);

    let finish!: () => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const pending = useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(false);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
    finish();
    await pending;
    expect(useE2EStore.getState().ready).toBe(true);
    expect(useE2EStore.getState().startFailed).toBe(false);
  });

  it('keeps a sentence of 300 characters and drops one of 301', async () => {
    service.initialize.mockRejectedValueOnce(refused(400, { error: 'a'.repeat(300) }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailureServerMessage).toBe('a'.repeat(300));

    useE2EStore.setState(pristine, true);
    service.initialize.mockRejectedValueOnce(refused(400, { error: 'a'.repeat(301) }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });

  it('records no sentence for whitespace only, and trims a padded one', async () => {
    service.initialize.mockRejectedValueOnce(refused(400, { error: '   \n ' }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();

    useE2EStore.setState(pristine, true);
    service.initialize.mockRejectedValueOnce(refused(400, { error: '  Device limit reached  ' }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailureServerMessage).toBe('Device limit reached');
  });

  it('records no sentence from an error that is not the HTTP client\u2019s', async () => {
    const lookalike = Object.assign(new Error('boom'), { response: { data: { error: 'Sneaky sentence' } } });
    service.initialize.mockRejectedValueOnce(lookalike);
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });

  it.each([
    ['a string', 'Bad Gateway'],
    ['null', null],
  ])('records no sentence when the response data is %s', async (_name, data) => {
    service.initialize.mockRejectedValueOnce(refused(502, data));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });

  it('starts without a recorded failure, and the real logout reset clears it', async () => {
    expect(pristine.startFailed).toBe(false);
    expect(pristine.startFailureServerMessage).toBeNull();

    service.initialize.mockRejectedValueOnce(refused(409, { error: LIMIT }));
    await useE2EStore.getState().initialize(USER);
    expect(useE2EStore.getState().startFailed).toBe(true);

    const { resetAccountStores } = await import('../../stores/resetStores');
    resetAccountStores();
    expect(useE2EStore.getState().startFailed).toBe(false);
    expect(useE2EStore.getState().startFailureServerMessage).toBeNull();
  });
});

describe('e2eStore start that needs the account password', () => {
  // as axios hands a refusal over: the error holds the request it answers,
  // the registration's body with the password included
  const refused = (status: number, data: unknown) => {
    const config = { data: JSON.stringify({ deviceId: 'd', password: PASSWORD }) } as InternalAxiosRequestConfig;
    return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, undefined, {
      status,
      data,
      config,
    } as AxiosResponse);
  };
  const LIMIT = 'Device limit reached (5) — revoke a device first';
  const PASSWORD = 'typed-for-this-start-91c2';
  const state = () => useE2EStore.getState();
  const toasts = () => useToastStore.getState().toasts;
  const dataOf = () =>
    Object.fromEntries(Object.entries(useE2EStore.getState()).filter(([, value]) => typeof value !== 'function'));
  const notice = () =>
    i18n.t('e2e.devicePasswordNotice', {
      settings: i18n.t('settings.title'),
      security: i18n.t('settings.tabs.security'),
      devices: i18n.t('e2e.deviceManagerTitle'),
    });

  beforeEach(() => {
    _resetDevicePasswordNoticeForTests();
    useToastStore.setState({ toasts: [] });
  });

  it('a start without a password hands the service none', async () => {
    await state().initialize(USER);
    expect(service.initialize.mock.calls).toEqual([[]]);
  });

  it('a start with the password hands it to that start alone; the next start sends none and the store keeps none', async () => {
    service.initialize.mockRejectedValueOnce(refused(400, { error: 'Password is incorrect' }));
    await state().initialize(USER, { password: PASSWORD });
    await state().initialize(USER);
    expect(service.initialize.mock.calls).toEqual([[{ password: PASSWORD }], []]);
    expect(JSON.stringify(dataOf())).not.toContain(PASSWORD);
  });

  it('records a refusal for want of the password and asks for it', async () => {
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    expect(state().startFailed).toBe(true);
    expect(state().startFailureServerMessage).toBe(DEVICE_PASSWORD_REQUIRED_MESSAGE);
    expect(state().startNeedsPassword).toBe(true);
  });

  it('tells once per signed-in account and page load, naming where to go, and for no other failure', async () => {
    service.initialize.mockRejectedValueOnce(refused(409, { error: LIMIT }));
    await state().initialize(USER);
    expect(toasts()).toHaveLength(0);

    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ type: 'info', message: notice() });
    expect(notice()).not.toBe('e2e.devicePasswordNotice');

    // the same account again (a voice join, a later start): not again
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    expect(toasts()).toHaveLength(1);

    // another account signed in on the same page is told once too
    useE2EStore.setState(pristine, true);
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize('carol');
    expect(toasts()).toHaveLength(2);
  });

  it('a start asked from the settings panel shows no notice (the panel shows the state), and the account then counts as told', async () => {
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER, { fromPanel: true });
    expect(state().startNeedsPassword).toBe(true);
    expect(toasts()).toHaveLength(0);

    // a later start elsewhere (a voice join) says nothing either: the person was where the notice sends them
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    expect(toasts()).toHaveLength(0);
  });

  it.each([
    ['a wrong password', refused(400, { error: 'Password is incorrect' })],
    ['a 429', refused(429, { error: 'Too many requests. Please try again later.' })],
    ['no answer', new AxiosError('Network Error', 'ERR_NETWORK')],
  ])('a start WITH the password that ends in %s keeps asking for it', async (_name, err) => {
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    service.initialize.mockRejectedValueOnce(err);
    await state().initialize(USER, { password: PASSWORD });
    expect(state().startFailed).toBe(true);
    expect(state().startNeedsPassword).toBe(true);
  });

  it('a start WITHOUT a password that fails another way stops asking', async () => {
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    service.initialize.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
    await state().initialize(USER);
    expect(state().startNeedsPassword).toBe(false);
  });

  it('a start with a password that was not asked for does not start asking on another failure', async () => {
    service.initialize.mockRejectedValueOnce(refused(400, { error: 'Password is incorrect' }));
    await state().initialize(USER, { password: PASSWORD });
    expect(state().startNeedsPassword).toBe(false);
  });

  it('keeps asking while a start runs, and stops once a start succeeds', async () => {
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    let finish!: () => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const pending = state().initialize(USER, { password: PASSWORD });
    expect(state().initializing).toBe(true);
    expect(state().startNeedsPassword).toBe(true);
    finish();
    await pending;
    expect(state().ready).toBe(true);
    expect(state().startNeedsPassword).toBe(false);
  });

  it('stops asking when the tab does not own the vault, and at the logout reset', async () => {
    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    const notOwned = new Error('another tab owns the vault');
    notOwned.name = 'E2EVaultNotOwnedError';
    service.initialize.mockRejectedValueOnce(notOwned);
    await state().initialize(USER);
    expect(state().startNeedsPassword).toBe(false);

    service.initialize.mockRejectedValueOnce(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await state().initialize(USER);
    expect(state().startNeedsPassword).toBe(true);
    const { resetAccountStores } = await import('../../stores/resetStores');
    resetAccountStores();
    expect(state().startNeedsPassword).toBe(false);
  });

  it('records nothing, and tells nothing, for a start that a logout overtook', async () => {
    let fail!: (err: unknown) => void;
    service.initialize.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    const pending = state().initialize(USER);
    stopE2EDeviceListWatch();
    useE2EStore.setState(pristine, true);
    fail(refused(403, { error: DEVICE_PASSWORD_REQUIRED_MESSAGE }));
    await pending;
    expect(state().startNeedsPassword).toBe(false);
    expect(toasts()).toHaveLength(0);
  });

  it('never writes the password to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      service.initialize.mockRejectedValueOnce(refused(400, { error: 'Password is incorrect' }));
      await state().initialize(USER, { password: PASSWORD });
      expect(spies.some((spy) => spy.mock.calls.length > 0)).toBe(true);
      expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(PASSWORD);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('isKeyChangePasswordRequired', () => {
  const answered = (status: number, data: unknown) =>
    new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
      status,
      data,
    } as AxiosResponse);

  it("is true only for the server's own sentence, never for a status alone", () => {
    expect(isKeyChangePasswordRequired(answered(403, { success: false, error: KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE })))
      .toBe(true);
    expect(isKeyChangePasswordRequired(answered(403, { success: false, error: DEVICE_PASSWORD_REQUIRED_MESSAGE })))
      .toBe(false);
    expect(isKeyChangePasswordRequired(answered(403, { success: false }))).toBe(false);
    expect(isKeyChangePasswordRequired(answered(400, { success: false, error: 'Password is incorrect' }))).toBe(false);
    expect(isKeyChangePasswordRequired(new Error(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE))).toBe(false);
  });
});

describe('e2eStore start on a vault a newer version wrote', () => {
  // What the browser rejects an open with when the database holds a higher
  // version than this build names (vault.ts, VAULT_DB_VERSION)
  const newerVault = () => new DOMException('The requested version (1) is less than the existing version (2).', 'VersionError');
  const state = () => useE2EStore.getState();
  const toasts = () => useToastStore.getState().toasts;
  type TauriWindow = { __TAURI_INTERNALS__?: unknown };

  beforeEach(() => {
    _resetVaultNewerNoticeForTests();
    _resetDevicePasswordNoticeForTests();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    delete (window as TauriWindow).__TAURI_INTERNALS__;
  });

  it('records its own kind, never asks the password, and keeps no server sentence', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      service.initialize.mockRejectedValueOnce(newerVault());
      await state().initialize(USER);
    } finally {
      warn.mockRestore();
    }
    expect(state()).toMatchObject({
      ready: false,
      initializing: false,
      startFailed: true,
      startFailureKind: 'vault-newer',
      startFailureServerMessage: null,
      startNeedsPassword: false,
    });
  });

  it('clears the kind at the next start, and records none for any other failure', async () => {
    service.initialize.mockRejectedValueOnce(newerVault());
    await state().initialize(USER);
    expect(state().startFailureKind).toBe('vault-newer');

    service.initialize.mockRejectedValueOnce(new DOMException('the disk is busy', 'UnknownError'));
    await state().initialize(USER);
    expect(state().startFailed).toBe(true);
    expect(state().startFailureKind).toBeNull();

    service.initialize.mockRejectedValueOnce(newerVault());
    await state().initialize(USER);
    await state().initialize(USER);
    expect(state().ready).toBe(true);
    expect(state().startFailed).toBe(false);
    expect(state().startFailureKind).toBeNull();
  });

  it('a start WITH the password that finds the vault newer stops asking for it', async () => {
    service.initialize.mockRejectedValueOnce(
      new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST', undefined, undefined, {
        status: 403,
        data: { error: DEVICE_PASSWORD_REQUIRED_MESSAGE },
      } as AxiosResponse)
    );
    await state().initialize(USER);
    expect(state().startNeedsPassword).toBe(true);

    service.initialize.mockRejectedValueOnce(newerVault());
    await state().initialize(USER, { password: 'typed-for-this-start' });
    expect(state().startFailureKind).toBe('vault-newer');
    expect(state().startNeedsPassword).toBe(false);
  });

  it('tells once per signed-in account and page load, in the browser’s words in a browser', async () => {
    service.initialize.mockRejectedValue(newerVault());
    await state().initialize(USER);
    await state().initialize(USER);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ type: 'info', message: i18n.t('e2e.vaultNewerBrowser') });
    expect(i18n.t('e2e.vaultNewerBrowser')).not.toBe('e2e.vaultNewerBrowser');
    service.initialize.mockReset();
  });

  it('in the desktop app, tells in the desktop app’s words', async () => {
    (window as TauriWindow).__TAURI_INTERNALS__ = {};
    service.initialize.mockRejectedValueOnce(newerVault());
    await state().initialize(USER);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ type: 'info', message: i18n.t('e2e.vaultNewerDesktop') });
    expect(i18n.t('e2e.vaultNewerDesktop')).not.toBe('e2e.vaultNewerDesktop');
  });

  it('a start asked from the settings panel shows no notice, and the account then counts as told', async () => {
    service.initialize.mockRejectedValueOnce(newerVault());
    await state().initialize(USER, { fromPanel: true });
    expect(state().startFailureKind).toBe('vault-newer');
    expect(toasts()).toHaveLength(0);

    service.initialize.mockRejectedValueOnce(newerVault());
    await state().initialize(USER);
    expect(toasts()).toHaveLength(0);
  });

  it('is not read as the end of the session: the start is recorded as failed', async () => {
    const err = newerVault();
    expect(isE2ESessionEnded(err)).toBe(false);
    service.initialize.mockRejectedValueOnce(err);
    await state().initialize(USER);
    expect(state().startFailed).toBe(true);
  });
});
