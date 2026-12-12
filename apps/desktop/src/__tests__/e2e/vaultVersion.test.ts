import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import {
  E2EVault,
  VAULT_DB_VERSION,
  VAULT_OWNER_KEY,
  isVaultNewerThanBuild,
  stampVaultOwner,
  vaultDbName,
  type PickleKeyProvider,
} from '../../services/e2e/vault';
import { isE2ESessionEnded } from '../../services/e2e/session';

// The vault's IndexedDB version (vault.ts, VAULT_DB_VERSION) is what keeps
// this build away from a vault a newer build wrote: every open names it, and
// an open at a lower version than the database holds is refused by the
// browser with nothing read, written, upgraded or deleted. These tests make
// the database at a higher version, the way a newer build would, and check
// each way this build opens it.

let n = 0;
const NEWER = VAULT_DB_VERSION + 1;

function names() {
  n++;
  const userId = `version-user-${n}`;
  const namespace = `version-${n}`;
  return { userId, namespace, name: vaultDbName(userId, namespace) };
}

function keyProvider(): PickleKeyProvider & { loads: number; saves: number } {
  const provider = {
    loads: 0,
    saves: 0,
    load: async () => {
      provider.loads++;
      return null;
    },
    save: async () => {
      provider.saves++;
    },
    remove: async () => {},
  };
  return provider;
}

/** Open `name` at `version`, making the key-value store if there is none. */
function openAt(name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

/** What a newer build leaves: the database at a higher version, with records of its own. */
async function writtenByNewerBuild(name: string, records: Record<string, unknown>): Promise<void> {
  const db = await openAt(name, NEWER);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    for (const [key, value] of Object.entries(records)) tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

/** The database as it is now: its version and every record, read at its own version. */
async function snapshot(name: string): Promise<{ version: number; records: Record<string, unknown> }> {
  const db = await openAt(name, NEWER);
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

const NEWER_RECORDS = { device_id: 'newer-device', account_pickle: 'pickled-by-a-newer-build', [VAULT_OWNER_KEY]: 'newer-page' };

describe('isVaultNewerThanBuild', () => {
  it('is the browser’s VersionError, and nothing else', () => {
    expect(isVaultNewerThanBuild(new DOMException('lower version', 'VersionError'))).toBe(true);
    expect(isVaultNewerThanBuild(new DOMException('the disk is busy', 'UnknownError'))).toBe(false);
    expect(isVaultNewerThanBuild(new DOMException('closing', 'InvalidStateError'))).toBe(false);
    expect(isVaultNewerThanBuild(new Error('VersionError'))).toBe(false);
    expect(isVaultNewerThanBuild('VersionError')).toBe(false);
    expect(isVaultNewerThanBuild(null)).toBe(false);
    expect(isVaultNewerThanBuild(undefined)).toBe(false);
  });

  it('is not the end of a session: a start that meets it is a failure the person is told about', () => {
    expect(isE2ESessionEnded(new DOMException('lower version', 'VersionError'))).toBe(false);
  });
});

describe('a vault a newer build wrote', () => {
  it('refuses the owner claim of an acquisition, and writes no token', async () => {
    const { name } = names();
    await writtenByNewerBuild(name, NEWER_RECORDS);
    await expect(stampVaultOwner(name, 'this-page', 'claim')).rejects.toSatisfy(isVaultNewerThanBuild);
    expect(await snapshot(name)).toEqual({ version: NEWER, records: NEWER_RECORDS });
  });

  it('refuses the owner check of a start (never answered as a vault that is missing)', async () => {
    const { name } = names();
    await writtenByNewerBuild(name, NEWER_RECORDS);
    await expect(stampVaultOwner(name, 'newer-page', 'keep')).rejects.toSatisfy(isVaultNewerThanBuild);
    expect(await snapshot(name)).toEqual({ version: NEWER, records: NEWER_RECORDS });
  });

  it('refuses the open itself before the pickle key is read or made', async () => {
    const { userId, namespace, name } = names();
    await writtenByNewerBuild(name, NEWER_RECORDS);
    const provider = keyProvider();
    const vault = new E2EVault(userId, provider, namespace);
    await expect(vault.open()).rejects.toSatisfy(isVaultNewerThanBuild);
    expect(provider.loads).toBe(0);
    expect(provider.saves).toBe(0);
    // every later access is refused the same way: nothing is ever read or written
    await expect(vault.getDeviceId()).rejects.toSatisfy(isVaultNewerThanBuild);
    await expect(vault.putDeviceId('this-build-device')).rejects.toSatisfy(isVaultNewerThanBuild);
    expect(provider.loads).toBe(0);
    expect(await snapshot(name)).toEqual({ version: NEWER, records: NEWER_RECORDS });
    vault.close();
  });

  it('a vault open when a newer build raises it lets go, and its next access is refused with nothing written', async () => {
    const { userId, namespace, name } = names();
    const provider: PickleKeyProvider = {
      load: async () => btoa(String.fromCharCode(...new Uint8Array(32).fill(3))),
      save: async () => {},
      remove: async () => {},
    };
    const vault = new E2EVault(userId, provider, namespace);
    await vault.open();
    await vault.putDeviceId('this-build-device');

    // a newer build of the same browser raises the database meanwhile: the
    // open connection is closed for it, or the raise would wait forever
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await writtenByNewerBuild(name, { account_pickle: 'pickled-by-a-newer-build' });
      await expect(vault.putDeviceId('written-after-the-raise')).rejects.toSatisfy(isVaultNewerThanBuild);
      await expect(vault.getDeviceId()).rejects.toSatisfy(isVaultNewerThanBuild);
    } finally {
      warn.mockRestore();
    }
    expect(await snapshot(name)).toEqual({
      version: NEWER,
      records: { device_id: 'this-build-device', account_pickle: 'pickled-by-a-newer-build' },
    });
    vault.close();
  });
});
