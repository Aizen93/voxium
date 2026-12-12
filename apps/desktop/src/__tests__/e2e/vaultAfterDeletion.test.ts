import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { forgetLocalE2EState } from '../../services/e2e/e2eService';
import { E2EVault, E2EVaultFencedError, stampVaultOwner, vaultDbName, VAULT_OWNER_KEY, type PickleKeyProvider } from '../../services/e2e/vault';
import {
  acquireVaultOwnership,
  getVaultOwnershipState,
  HIDDEN_START_DELAY_MS,
  releaseVaultOwnershipNotInUse,
  takeOverVault,
  VAULT_LOCK_PREFIX,
  vaultOwnershipFor,
  _resetVaultOwnershipForTests,
  _setVaultOwnershipEnvironmentForTests,
  _vaultKeyForTests,
} from '../../services/e2e/vaultOwnership';
import { holdsE2ESessionOf, isE2ESessionEnded, registerE2ESessionUser } from '../../services/e2e/session';
import { Bus, FakeChannel, FakeLocks } from '../helpers/fakeVaultOwnership';

// The vault of an account is made by one write only, the owner token a page
// claims it with, and that write is made only while the page holds a session
// of the account (vaultOwnership.ts, becomeOwner; docs/e2e-dm-spec.md §7.4).
// Nothing else brings back a vault that was deleted: not a start that waited
// meanwhile, not the next access of a page it was deleted under.
//
// THIS test page is one tab. The tab that deletes the account is played by
// the test: it ends the stored session, then deletes the vault, as
// authStore.deleteAccount does. What this tab's own screen shows as its user
// (`session.user`) changes only once it hears of it.

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
let n = 0;
let userId: string;
let name: string;
let session: { user: string | null; stored: boolean };

function keys(stored: string | null = KEY) {
  const provider = {
    stored,
    saves: 0,
    load: async () => provider.stored,
    save: async (_userId: string, value: string) => {
      provider.saves++;
      provider.stored = value;
    },
    remove: async () => {
      provider.stored = null;
    },
  };
  return provider satisfies PickleKeyProvider;
}

const vaultExists = async () => (await indexedDB.databases()).some((db) => db.name === name);

/** The owner token on disk, read without making anything. */
async function storedToken(): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('kv', 'readonly').objectStore('kv').get(VAULT_OWNER_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** A stored session that reads as held `times` times, then as gone: another tab's clear reaches this one late. */
function clearedLate(times: number) {
  let asked = 0;
  registerE2ESessionUser(() => session.user, () => ++asked <= times);
}

/** The other tab, after the server's answer: the stored session goes, then the vault. */
async function deletedInAnotherTab(provider: PickleKeyProvider = keys()) {
  session.stored = false;
  await forgetLocalE2EState(userId, provider);
}

beforeEach(() => {
  n++;
  userId = `deleted-user-${n}`;
  name = vaultDbName(userId);
  session = { user: userId, stored: true };
  registerE2ESessionUser(() => session.user, (id) => id === userId && session.stored);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  _resetVaultOwnershipForTests();
  registerE2ESessionUser(null);
  vi.restoreAllMocks();
});

describe('a start makes the vault only for an account its page still holds a session of', () => {
  it.each([
    ['this tab has not heard of it: its user is still on screen', false],
    ['this tab was signed out by it', true],
  ])('with the lock, a tab that waited hidden while another tab deleted the account: %s', async (_name, heard) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const locks = new FakeLocks();
    _setVaultOwnershipEnvironmentForTests({ locks, openChannel: null, visibility: () => 'hidden', watchVisibility: () => () => {} });
    const deleting = locks.otherTab(`${VAULT_LOCK_PREFIX}${name}`);
    await deleting.granted;
    await stampVaultOwner(name, 'the-deleting-tab', 'claim');

    const started = acquireVaultOwnership(userId, { deferWhenHidden: true });
    const deleted = deletedInAnotherTab();
    if (heard) {
      session.user = null;
      releaseVaultOwnershipNotInUse();
    }
    await vi.advanceTimersByTimeAsync(50);
    await deleted;
    deleting.release(); // the deleting tab lets the vault go once it is done
    expect(await vaultExists()).toBe(false);

    await vi.advanceTimersByTimeAsync(HIDDEN_START_DELAY_MS + 50);
    await started;
    expect(await vaultExists()).toBe(false);

    // and once this tab is signed out, it holds nothing: not the record, not the lock
    if (!heard) {
      session.user = null;
      releaseVaultOwnershipNotInUse();
    }
    await vi.advanceTimersByTimeAsync(50);
    expect(getVaultOwnershipState(userId)).toBe('none');
    expect(locks.held.has(`${VAULT_LOCK_PREFIX}${name}`)).toBe(false);
  });

  it('without Web Locks, a start whose session ends while it asks the owner claims nothing and tells nobody', async () => {
    const bus = new Bus();
    const other = new FakeChannel(bus);
    other.onmessage = ({ data }) => {
      // the question which call runs reaches the other tab: it deletes the account meanwhile
      if ((data as { type: string }).type === 'query') session.stored = false;
    };
    _setVaultOwnershipEnvironmentForTests({ locks: null, openChannel: () => new FakeChannel(bus) });
    await acquireVaultOwnership(userId);
    expect(await vaultExists()).toBe(false);
    expect(other.received.map((m) => m.type)).toEqual(['query']);
  });

  describe('without Web Locks, beside the tab that owns the vault for real', () => {
    let other: FakeChannel;
    const settle = () => new Promise((r) => setTimeout(r, 20));
    /** Another tab asks which call runs, then asks for the vault: what this page answers. */
    async function asked(): Promise<unknown[]> {
      other.received.length = 0;
      other.postMessage({ v: 1, type: 'query', vault: _vaultKeyForTests(name), from: 'asker', nonce: 'q' });
      other.postMessage({ v: 1, type: 'release', vault: _vaultKeyForTests(name), from: 'asker', nonce: 'r' });
      await settle();
      return other.received.map((m) => m.type);
    }
    function environment(stamp: typeof stampVaultOwner = stampVaultOwner) {
      const bus = new Bus();
      other = new FakeChannel(bus);
      _setVaultOwnershipEnvironmentForTests({ locks: null, openChannel: () => new FakeChannel(bus), stamp });
    }

    it('a page refused its claim speaks for no vault, and tells the others once it has written it', async () => {
      environment();
      await stampVaultOwner(name, 'the-owner', 'claim');
      session.stored = false;
      await acquireVaultOwnership(userId);
      expect(await storedToken()).toBe('the-owner');
      expect(await asked()).toEqual([]);
      expect(getVaultOwnershipState(userId)).toBe('owned');

      // its session came back, and its start is tried again: this write takes the vault
      session.stored = true;
      other.received.length = 0;
      await vaultOwnershipFor(userId).ensure();
      await settle();
      expect(await storedToken()).toBe(vaultOwnershipFor(userId).token());
      expect(other.received.map((m) => m.type)).toEqual(['taken']);
      // an owner like any other from then on, and told of once
      other.received.length = 0;
      await vaultOwnershipFor(userId).ensure();
      expect(await asked()).toEqual(expect.arrayContaining(['status', 'releasing']));
      expect(other.received.map((m) => m.type)).not.toContain('taken');
    });

    it('a claim whose write failed at the start was told then, and is not told again when it goes through', async () => {
      let fail = true;
      environment(async (...args) => {
        if (fail) throw new Error('IndexedDB is not usable yet');
        return stampVaultOwner(...args);
      });
      await acquireVaultOwnership(userId);
      fail = false;
      await vaultOwnershipFor(userId).ensure();
      await settle();
      expect(await storedToken()).toBe(vaultOwnershipFor(userId).token());
      expect(other.received.map((m) => m.type)).toEqual(['query', 'taken']);
    });

    it.each([
      ['before its write', () => { session.stored = false; }],
      ['at the making of the vault', () => clearedLate(1)],
    ])('the same when it is refused at the first use only, %s', async (_name, leave) => {
      let fail = true;
      environment(async (...args) => {
        if (fail) throw new Error('IndexedDB is not usable yet');
        return stampVaultOwner(...args);
      });
      await acquireVaultOwnership(userId);
      await settle();
      // a write that failed is no refusal: told, and answered for
      expect(other.received.map((m) => m.type)).toEqual(['query', 'taken']);
      fail = false;
      leave();
      await expect(vaultOwnershipFor(userId).ensure()).rejects.toMatchObject({ name: 'E2ENoSessionForVaultError' });
      expect(await asked()).toEqual([]);
      expect(await vaultExists()).toBe(false);
    });
  });

  it('a takeover by a page whose session has ended claims nothing and tells nobody', async () => {
    const bus = new Bus();
    const other = new FakeChannel(bus);
    const locks = new FakeLocks();
    const owner = locks.otherTab(`${VAULT_LOCK_PREFIX}${name}`);
    await owner.granted;
    _setVaultOwnershipEnvironmentForTests({ locks, openChannel: () => new FakeChannel(bus), visibility: () => 'visible', watchVisibility: () => () => {} });
    await expect(acquireVaultOwnership(userId)).resolves.toBe('busy');
    session.stored = false;
    await takeOverVault(userId);
    expect(await vaultExists()).toBe(false);
    expect(other.received.map((m) => m.type)).not.toContain('taken');
  });

  it('a claim left to the first use is refused the same way, and made once a session is held again', async () => {
    const bus = new Bus();
    const other = new FakeChannel(bus);
    _setVaultOwnershipEnvironmentForTests({ locks: new FakeLocks(), openChannel: () => new FakeChannel(bus) });
    session.stored = false;
    await acquireVaultOwnership(userId);
    const ownership = vaultOwnershipFor(userId);
    const refused = await ownership.ensure().catch((err: unknown) => err);
    expect(refused).toMatchObject({ name: 'E2ENoSessionForVaultError' });
    // a start that failed, which can be tried again: not one stopped for good
    expect(isE2ESessionEnded(refused)).toBe(false);
    expect(ownership.token()).toBeNull();
    expect(getVaultOwnershipState(userId)).toBe('owned');
    expect(await vaultExists()).toBe(false);

    session.stored = true;
    await ownership.ensure();
    expect(ownership.token()).not.toBeNull();
    expect(await vaultExists()).toBe(true);
    // this page holds the lock: the vault was its own all along, and there is nothing to tell
    await new Promise((r) => setTimeout(r, 20));
    expect(other.received).toEqual([]);
  });

  it('asked again at the moment it would make the vault: a session read as held just before it, and gone by then, makes none', async () => {
    const bus = new Bus();
    const other = new FakeChannel(bus);
    _setVaultOwnershipEnvironmentForTests({ locks: null, openChannel: () => new FakeChannel(bus) });
    clearedLate(1);
    await acquireVaultOwnership(userId);
    expect(await vaultExists()).toBe(false);
    expect(other.received.map((m) => m.type)).toEqual(['query']);

    // the same at the first use
    clearedLate(1);
    const ownership = vaultOwnershipFor(userId);
    await expect(ownership.ensure()).rejects.toMatchObject({ name: 'E2ENoSessionForVaultError' });
    expect(ownership.token()).toBeNull();
    expect(getVaultOwnershipState(userId)).toBe('owned');
    expect(await vaultExists()).toBe(false);

    clearedLate(2);
    await ownership.ensure();
    expect(await storedToken()).toBe(ownership.token());
  });

  it('a vault that is there is claimed on the first answer alone: nothing is made', async () => {
    _setVaultOwnershipEnvironmentForTests({ locks: new FakeLocks(), openChannel: null });
    await stampVaultOwner(name, 'a-previous-page-load', 'claim');
    clearedLate(1);
    await acquireVaultOwnership(userId);
    expect(vaultOwnershipFor(userId).token()).not.toBeNull();
    expect(await storedToken()).toBe(vaultOwnershipFor(userId).token());
  });

  it.each([
    ['with the lock', true],
    ['without Web Locks', false],
  ])('%s, a first start on a device makes the vault as before', async (_name, withLocks) => {
    _setVaultOwnershipEnvironmentForTests({ locks: withLocks ? new FakeLocks() : null, openChannel: null });
    await expect(acquireVaultOwnership(userId)).resolves.toBe('owned');
    expect(await vaultExists()).toBe(true);
    expect(vaultOwnershipFor(userId).token()).not.toBeNull();
  });
});

describe('stampVaultOwner: a claim asks before it makes the database, and only then', () => {
  it('a no leaves nothing behind and answers missing; a yes makes it', async () => {
    const no = vi.fn(() => false);
    await expect(stampVaultOwner(name, 'token', 'claim', no)).resolves.toBe('missing');
    expect(no).toHaveBeenCalledTimes(1);
    expect(await vaultExists()).toBe(false);
    await expect(stampVaultOwner(name, 'token', 'claim', () => true)).resolves.toBe('stamped');
    expect(await storedToken()).toBe('token');
  });

  it('a database that is there is claimed without asking', async () => {
    await stampVaultOwner(name, 'token', 'claim');
    const no = vi.fn(() => false);
    await expect(stampVaultOwner(name, 'newer-token', 'claim', no)).resolves.toBe('stamped');
    expect(no).not.toHaveBeenCalled();
    expect(await storedToken()).toBe('newer-token');
  });

  it('asked after a delete requested before it has run', async () => {
    await stampVaultOwner(name, 'token', 'claim');
    const order: string[] = [];
    const gone = new Promise<void>((resolve) => {
      indexedDB.deleteDatabase(name).onsuccess = () => {
        order.push('deleted');
        resolve();
      };
    });
    await expect(
      stampVaultOwner(name, 'newer-token', 'claim', () => {
        order.push('asked');
        return false;
      })
    ).resolves.toBe('missing');
    await gone;
    expect(order).toEqual(['deleted', 'asked']);
    expect(await vaultExists()).toBe(false);
  });
});

describe('holdsE2ESessionOf', () => {
  it('needs the signed-in user and a stored session of that user, where both are registered', () => {
    expect(holdsE2ESessionOf(userId)).toBe(true);
    expect(holdsE2ESessionOf('someone-else')).toBe(false);
    session.stored = false;
    expect(holdsE2ESessionOf(userId)).toBe(false);
    session = { user: null, stored: true };
    expect(holdsE2ESessionOf(userId)).toBe(false);
  });

  it('asks the user alone where only that is registered, and nothing in a page outside the app', () => {
    registerE2ESessionUser(() => userId);
    expect(holdsE2ESessionOf(userId)).toBe(true);
    expect(holdsE2ESessionOf('someone-else')).toBe(false);
    registerE2ESessionUser(null);
    expect(holdsE2ESessionOf('anyone')).toBe(true);
  });

  it('a stored session that cannot be read keeps nobody out: the signed-in user answers alone, and it is logged', () => {
    registerE2ESessionUser(
      () => userId,
      () => {
        throw new Error('storage is blocked');
      }
    );
    expect(holdsE2ESessionOf(userId)).toBe(true);
    expect(holdsE2ESessionOf('someone-else')).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not be read'), 'storage is blocked');
  });
});

describe('a vault deleted under a page is not made again by it', () => {
  async function openVault(provider: PickleKeyProvider = keys()) {
    _setVaultOwnershipEnvironmentForTests({ locks: new FakeLocks(), openChannel: null });
    await acquireVaultOwnership(userId);
    return new E2EVault(userId, provider, undefined, undefined, vaultOwnershipFor(userId));
  }

  it('at its next access: refused as a vault this page does not own, and every one after it', async () => {
    const vault = await openVault();
    await vault.open();
    await vault.putDeviceId('this-device');
    await deletedInAnotherTab();
    expect(await vaultExists()).toBe(false);

    await expect(vault.getDeviceId()).rejects.toBeInstanceOf(E2EVaultFencedError);
    await expect(vault.putDeviceId('again')).rejects.toBeInstanceOf(E2EVaultFencedError);
    expect(await vaultExists()).toBe(false);
    expect(getVaultOwnershipState(userId)).toBe('lost');
  });

  it('before its first open', async () => {
    const vault = await openVault();
    await deletedInAnotherTab();
    await expect(vault.open()).rejects.toBeInstanceOf(E2EVaultFencedError);
    expect(await vaultExists()).toBe(false);
  });

  it('closed while that open was finding no vault, it ends as closed: the page has lost nothing to another one', async () => {
    const vault = await openVault();
    await deletedInAnotherTab();
    const opening = vault.open();
    vault.close();
    await expect(opening).rejects.toMatchObject({ name: 'E2EVaultClosedError' });
    expect(getVaultOwnershipState(userId)).toBe('owned');
    expect(await vaultExists()).toBe(false);
  });

  it('and no pickle key is made for it: a key found missing after the deletion stays missing', async () => {
    const provider = keys();
    const vault = await openVault(provider);
    const load = provider.load;
    provider.load = async () => {
      provider.load = load;
      await deletedInAnotherTab(provider); // the vault, then its key
      return provider.stored;
    };
    await expect(vault.open()).rejects.toBeInstanceOf(E2EVaultFencedError);
    expect(provider.saves).toBe(0);
    expect(provider.stored).toBeNull();
    expect(await vaultExists()).toBe(false);
  });

  it('a vault object with no owner to answer to still makes its database (a test of the vault alone)', async () => {
    const vault = new E2EVault(userId, keys());
    await vault.open();
    expect(await vaultExists()).toBe(true);
    vault.close();
  });
});
