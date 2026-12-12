import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const revocation = vi.hoisted(() => ({ endSessionOnServer: vi.fn() }));
vi.mock('../../services/sessionRevocation', () => revocation);

import {
  getAccessToken, getRefreshToken, setTokens, flushTokenStorage, hydrateTokens, clearSessionTokens, createKeychainSessionStore,
  holdsStoredSessionOf, setAsideStoredSession, keepRenewalOfSetAsideSession, followSharedSession, isRemembered, accountScopeOf, reloadAfterSessionChange,
  _resetTokenStorageForTests, _setPageReloadForTests, _setSessionChannelForTests,
} from '../../services/tokenStorage';

// holdsStoredSessionOf: is a session of this account still held, as of now?
// Asked before a page makes the account's encrypted vault (spec §7.4). What
// this tab shows does not answer it: another tab that signs out, or deletes
// the account, empties the storage the tabs share before this one hears of
// it. Nothing here sends a `storage` event, on purpose.

const ACCESS = 'voxium_access_token';
const REFRESH = 'voxium_refresh_token';
const ORIGIN = 'voxium_session_origin';

function jwt(claims: Record<string, unknown>): string {
  const payload = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}
function pairOf(userId: string, sid: string) {
  return { accessToken: jwt({ userId, sid }), refreshToken: jwt({ userId, sid, gen: 1 }) };
}
/** Another tab of this browser stores a remembered pair; this tab has not heard of it. */
function otherTabStores(p: { accessToken: string; refreshToken: string }): void {
  localStorage.setItem(ACCESS, p.accessToken);
  localStorage.setItem(REFRESH, p.refreshToken);
}
/** Another tab of this browser ends the remembered session; this tab has not heard of it. */
function otherTabSignsOut(): void {
  for (const key of [ACCESS, REFRESH, ORIGIN]) localStorage.removeItem(key);
}
async function signedIn(userId: string, sid: string, remember: boolean) {
  const p = pairOf(userId, sid);
  setTokens(p.accessToken, p.refreshToken, remember);
  await flushTokenStorage();
  return p;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  _resetTokenStorageForTests();
  _setPageReloadForTests(vi.fn());
  _setSessionChannelForTests(null);
  revocation.endSessionOnServer.mockReset();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  _resetTokenStorageForTests();
  _setPageReloadForTests(() => {});
  _setSessionChannelForTests(undefined);
  vi.restoreAllMocks();
});

describe('holdsStoredSessionOf — a remembered session', () => {
  it('is held while the storage the tabs share holds it, and gone as soon as another tab ended it', async () => {
    const p = await signedIn('user-x', 's-1', true);
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    expect(holdsStoredSessionOf('user-y')).toBe(false);

    otherTabSignsOut();
    expect(holdsStoredSessionOf('user-x')).toBe(false);
    // asking changes nothing: the memory follows when the event comes
    expect(getAccessToken()).toBe(p.accessToken);
    expect(getRefreshToken()).toBe(p.refreshToken);
  });

  it('follows what another tab stored since: the account it names', async () => {
    await signedIn('user-x', 's-1', true);
    otherTabStores(pairOf('user-x', 's-2'));
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    otherTabStores(pairOf('user-y', 's-3'));
    expect(holdsStoredSessionOf('user-x')).toBe(false);
    expect(holdsStoredSessionOf('user-y')).toBe(true);
  });

  it('a pair just stored is held before its write has landed', async () => {
    const p = pairOf('user-x', 's-1');
    setTokens(p.accessToken, p.refreshToken, true);
    expect(localStorage.getItem(ACCESS)).toBeNull(); // the write is queued
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    await flushTokenStorage();
    expect(holdsStoredSessionOf('user-x')).toBe(true);
  });

  it('a pair another server issued is none of this page', async () => {
    await signedIn('user-x', 's-1', true);
    localStorage.setItem(ORIGIN, 'https://another.example');
    expect(holdsStoredSessionOf('user-x')).toBe(false);
  });

  it('one token is enough, as at load, and a token that names nobody counts as the user’s', async () => {
    const { accessToken } = pairOf('user-x', 's-1');
    localStorage.setItem(ACCESS, accessToken);
    await hydrateTokens();
    expect(getRefreshToken()).toBeNull();
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    expect(holdsStoredSessionOf('user-y')).toBe(false);

    otherTabStores({ accessToken: 'opaque-a', refreshToken: 'opaque-r' });
    expect(holdsStoredSessionOf('user-x')).toBe(true);
  });
});

describe('holdsStoredSessionOf — a session that is not remembered', () => {
  it('is this tab’s alone: the memory answers, until this tab lets go of it', async () => {
    const p = await signedIn('user-x', 's-1', false);
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    expect(holdsStoredSessionOf('user-y')).toBe(false);
    // a browser that refused to store it: the tab is signed in all the same
    sessionStorage.clear();
    expect(holdsStoredSessionOf('user-x')).toBe(true);

    clearSessionTokens(p.refreshToken);
    expect(holdsStoredSessionOf('user-x')).toBe(false);
  });

  it('a remembered session another tab stored takes over, as it does for every tab', async () => {
    await signedIn('user-x', 's-1', false);
    otherTabStores(pairOf('user-y', 's-2'));
    expect(holdsStoredSessionOf('user-x')).toBe(false);
    expect(holdsStoredSessionOf('user-y')).toBe(true);
  });
});

describe('a session the browser cannot remember: its storage is full', () => {
  const setItem = Storage.prototype.setItem;
  /** Writes fail as when the quota of that storage is spent. */
  function full(...areas: Storage[]) {
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (areas.includes(this)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
  }
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));

  it('is kept for this tab only, as one that is not remembered: the person is signed in, and stays so', async () => {
    full(localStorage);
    const p = await signedIn('user-x', 's-1', true);
    expect(isRemembered()).toBe(false);
    expect(localStorage.getItem(ACCESS)).toBeNull();
    expect(sessionStorage.getItem(REFRESH)).toBe(p.refreshToken);
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    expect(holdsStoredSessionOf('user-y')).toBe(false);
    // what a renewal does first: a remembered session would be over here, with nothing stored
    expect(followSharedSession()).toBe('followed');
    expect(getRefreshToken()).toBe(p.refreshToken);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not remember the session'), expect.stringContaining('quota'));
  });

  it('... with both storages full it is in this tab’s memory alone, which answers', async () => {
    full(localStorage, sessionStorage);
    const p = await signedIn('user-x', 's-1', true);
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    expect(followSharedSession()).toBe('followed');
    expect(getRefreshToken()).toBe(p.refreshToken);
  });

  it('... and hears of the account’s deletion as every tab that is not remembered does', async () => {
    let heard: ((event: { data: unknown }) => void) | null = null;
    _setSessionChannelForTests(() => ({
      postMessage: () => {}, close: () => {},
      set onmessage(listener: ((event: { data: unknown }) => void) | null) { heard = listener; },
      get onmessage() { return heard; },
    }));
    full(localStorage);
    await signedIn('user-x', 's-1', true);
    expect(heard).not.toBeNull();
    heard!({ data: { type: 'ended', sid: 's-of-another-tab', account: accountScopeOf('user-x') } });
    expect(getRefreshToken()).toBeNull();
    expect(holdsStoredSessionOf('user-x')).toBe(false);
  });

  it('a pair replaced before its refused write was handled changes nothing of the newer one', async () => {
    const refused = full(localStorage);
    const first = pairOf('user-x', 's-1');
    setTokens(first.accessToken, first.refreshToken, true);
    refused.mockRestore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const second = pairOf('user-x', 's-2');
    setTokens(second.accessToken, second.refreshToken, true);
    await flushTokenStorage();
    expect(isRemembered()).toBe(true);
    expect(localStorage.getItem(REFRESH)).toBe(second.refreshToken);
    expect(sessionStorage.getItem(REFRESH)).toBeNull();
  });

  it('in the desktop app a refused write changes nothing: the next one may find the credential store open', async () => {
    let locked = true;
    const entries = new Map<string, string>();
    const invoke = async <T,>(cmd: string, args?: Record<string, unknown>) => {
      if (locked) throw new Error('the keychain is locked');
      if (cmd === 'session_secret_set') entries.set(args?.name as string, args?.value as string);
      return null as T;
    };
    _resetTokenStorageForTests(createKeychainSessionStore(invoke));
    await signedIn('user-x', 's-1', true);
    expect(isRemembered()).toBe(true);
    locked = false;
    const next = pairOf('user-x', 's-1');
    setTokens(next.accessToken, next.refreshToken);
    await flushTokenStorage();
    expect(entries.get('tokens')).toContain(next.refreshToken);
  });
});

describe('setAsideStoredSession — a sign-in begins', () => {
  it.each([
    ['remembered', true],
    ['not remembered', false],
  ])('the memory lets go of a session that is %s, and what is stored stays until the new pair replaces it', async (_name, remember) => {
    const old = await signedIn('user-x', 's-1', remember);
    const area = remember ? localStorage : sessionStorage;

    expect(setAsideStoredSession()).toBe(old.refreshToken); // the session this sign-in would replace
    await flushTokenStorage();
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(area.getItem(ACCESS)).toBe(old.accessToken);
    expect(area.getItem(REFRESH)).toBe(old.refreshToken);

    // the sign-in succeeds, kept the other way: nothing of the old session is left
    const next = await signedIn('user-y', 's-2', !remember);
    expect(area.getItem(ACCESS)).toBeNull();
    expect(area.getItem(REFRESH)).toBeNull();
    expect((remember ? sessionStorage : localStorage).getItem(REFRESH)).toBe(next.refreshToken);
  });

  it('nothing another tab stores comes into the memory while the sign-in goes on, and the next attempt names what is stored then', async () => {
    await signedIn('user-x', 's-1', true);
    setAsideStoredSession();

    // the other tab renews the session while this page waits for a second factor
    const renewed = pairOf('user-x', 's-1-renewed');
    otherTabStores(renewed);
    window.dispatchEvent(new StorageEvent('storage', { key: REFRESH, newValue: renewed.refreshToken, storageArea: localStorage }));
    expect(getAccessToken()).toBeNull();
    expect(followSharedSession()).toBe('followed');
    expect(getRefreshToken()).toBeNull();
    expect(setAsideStoredSession()).toBe(renewed.refreshToken);

    // the sign-in succeeds: this page follows the other tabs again
    await signedIn('user-x', 's-2', true);
    const later = pairOf('user-x', 's-3');
    otherTabStores(later);
    window.dispatchEvent(new StorageEvent('storage', { key: REFRESH, newValue: later.refreshToken, storageArea: localStorage }));
    expect(getRefreshToken()).toBe(later.refreshToken);
  });

  it('a sign-in that failed ended nothing: the next launch restores what was stored', async () => {
    const old = await signedIn('user-x', 's-1', true);
    setAsideStoredSession();
    _resetTokenStorageForTests(); // the page is loaded again
    await hydrateTokens();
    expect(getRefreshToken()).toBe(old.refreshToken);
  });

  it('a load still on its way does not bring the session back, nor clear what is stored', async () => {
    const old = pairOf('user-x', 's-1');
    otherTabStores(old);
    const loading = hydrateTokens();
    expect(setAsideStoredSession()).toBe(old.refreshToken); // read where it is stored
    await loading;
    await flushTokenStorage();
    expect(getAccessToken()).toBeNull();
    expect(localStorage.getItem(REFRESH)).toBe(old.refreshToken);
  });

  it('in the desktop app the OS credential store keeps its entry until the new pair replaces it', async () => {
    const entries = new Map<string, string>();
    const invoke = async <T,>(cmd: string, args?: Record<string, unknown>) => {
      const name = args?.name as string;
      if (cmd === 'session_secret_get') return (entries.get(name) ?? null) as T;
      if (cmd === 'session_secret_set') entries.set(name, args?.value as string);
      if (cmd === 'session_secret_delete') entries.delete(name);
      return undefined as T;
    };
    _resetTokenStorageForTests(createKeychainSessionStore(invoke));
    const old = await signedIn('user-x', 's-1', true);
    const stored = entries.get('tokens');
    expect(stored).toBeTruthy();

    expect(setAsideStoredSession()).toBe(old.refreshToken); // its memory is the store
    await flushTokenStorage();
    expect(getAccessToken()).toBeNull();
    expect(entries.get('tokens')).toBe(stored);

    await signedIn('user-y', 's-2', false);
    expect(entries.has('tokens')).toBe(false); // not remembered: nothing of either comes back at the next launch
  });
});

describe('a session a tab keeps of its own, beside one another tab has signed in with since (remembered)', () => {
  /** This tab's own session is set aside by a sign-in that fails; another tab signs in meanwhile. */
  async function ownSessionPassedBy() {
    const own = await signedIn('user-x', 's-own', false);
    expect(setAsideStoredSession()).toBe(own.refreshToken);
    const theirs = pairOf('user-x', 's-theirs');
    otherTabStores(theirs);
    window.dispatchEvent(new StorageEvent('storage', { key: REFRESH, newValue: theirs.refreshToken, storageArea: localStorage }));
    expect(sessionStorage.getItem(REFRESH)).toBe(own.refreshToken); // not followed: the sign-in is this page's business
    expect(revocation.endSessionOnServer).not.toHaveBeenCalled();
    return { own, theirs };
  }

  it('goes at the next load of the tab, here and on the server: it does not come back once the other one is signed out', async () => {
    const { own, theirs } = await ownSessionPassedBy();
    _resetTokenStorageForTests();
    await hydrateTokens();
    expect(getRefreshToken()).toBe(theirs.refreshToken);
    expect(sessionStorage.getItem(REFRESH)).toBeNull();
    expect(revocation.endSessionOnServer.mock.calls).toEqual([[own.refreshToken]]);

    otherTabSignsOut();
    _resetTokenStorageForTests();
    await hydrateTokens();
    expect(getRefreshToken()).toBeNull();
  });

  it('... or at the next sign-in of the tab, which replaces the other tab’s', async () => {
    const { own, theirs } = await ownSessionPassedBy();
    expect(setAsideStoredSession()).toBe(theirs.refreshToken);
    expect(sessionStorage.getItem(REFRESH)).toBeNull();
    expect(revocation.endSessionOnServer.mock.calls).toEqual([[own.refreshToken]]);
  });

  it('a load or a sign-in that finds the own session alone, or a copy of the remembered one, ends nothing', async () => {
    const own = await signedIn('user-x', 's-own', false);
    _resetTokenStorageForTests();
    await hydrateTokens();
    expect(getRefreshToken()).toBe(own.refreshToken);
    expect(setAsideStoredSession()).toBe(own.refreshToken);

    _resetTokenStorageForTests();
    otherTabStores(own); // the same session, remembered
    await hydrateTokens();
    expect(setAsideStoredSession()).toBe(own.refreshToken);
    expect(sessionStorage.getItem(REFRESH)).toBe(own.refreshToken);
    expect(revocation.endSessionOnServer).not.toHaveBeenCalled();
  });

  it('only a whole remembered pair takes over: an access token left alone there ends nothing of the tab’s own', async () => {
    const own = await signedIn('user-x', 's-own', false);
    localStorage.setItem(ACCESS, pairOf('user-x', 's-theirs').accessToken);
    _resetTokenStorageForTests();
    await hydrateTokens();
    expect(sessionStorage.getItem(REFRESH)).toBe(own.refreshToken);
    expect(revocation.endSessionOnServer).not.toHaveBeenCalled();
  });

  it('nor does a remembered pair another server issued: the session a sign-in replaces is the tab’s own', async () => {
    const own = await signedIn('user-x', 's-own', false);
    otherTabStores(pairOf('user-x', 's-theirs'));
    localStorage.setItem(ORIGIN, 'https://another.example');
    expect(setAsideStoredSession()).toBe(own.refreshToken);
    expect(sessionStorage.getItem(REFRESH)).toBe(own.refreshToken);
    expect(revocation.endSessionOnServer).not.toHaveBeenCalled();
  });

  it('one another server issued is never sent to this one', async () => {
    await ownSessionPassedBy();
    sessionStorage.setItem(ORIGIN, 'https://another.example');
    setAsideStoredSession();
    expect(revocation.endSessionOnServer).not.toHaveBeenCalled();
  });
});

describe('keepRenewalOfSetAsideSession — in the desktop app', () => {
  /** An OS credential store that can refuse to remove an entry. */
  function keychain() {
    const entries = new Map<string, string>();
    const state = { refusesRemoval: false };
    const invoke = async <T,>(cmd: string, args?: Record<string, unknown>) => {
      const name = args?.name as string;
      if (cmd === 'session_secret_get') return (entries.get(name) ?? null) as T;
      if (cmd === 'session_secret_set') entries.set(name, args?.value as string);
      if (cmd === 'session_secret_delete') {
        if (state.refusesRemoval) throw new Error('the keychain is locked');
        entries.delete(name);
      }
      return undefined as T;
    };
    _resetTokenStorageForTests(createKeychainSessionStore(invoke));
    return { entries, state };
  }

  it('brings the entry of a session set aside up to date', async () => {
    const { entries } = keychain();
    const old = await signedIn('user-x', 's-1', true);
    const next = pairOf('user-x', 's-1-renewed');
    setAsideStoredSession();
    keepRenewalOfSetAsideSession(old.refreshToken, next.accessToken, next.refreshToken);
    await flushTokenStorage();
    expect(entries.get('tokens')).toContain(next.refreshToken);
    expect(getRefreshToken()).toBeNull();
  });

  it('never after a sign-out, not even when the entry could not be removed', async () => {
    const { entries, state } = keychain();
    const old = await signedIn('user-x', 's-1', true);
    const next = pairOf('user-x', 's-1-renewed');
    state.refusesRemoval = true;
    clearSessionTokens(old.refreshToken);
    keepRenewalOfSetAsideSession(old.refreshToken, next.accessToken, next.refreshToken);
    await flushTokenStorage();
    expect(entries.get('tokens')).toContain(old.refreshToken);
    expect(entries.get('tokens')).not.toContain(next.refreshToken);
  });
});

describe('holdsStoredSessionOf — the rest', () => {
  it('nothing held: false, and false once the page is reloading onto another session', async () => {
    expect(holdsStoredSessionOf('user-x')).toBe(false);
    await signedIn('user-x', 's-1', true);
    reloadAfterSessionChange();
    expect(holdsStoredSessionOf('user-x')).toBe(false);
  });

  it('in the desktop app the memory answers: its store is not the page’s', async () => {
    _resetTokenStorageForTests(createKeychainSessionStore(async <T,>() => null as T));
    await signedIn('user-x', 's-1', true);
    expect(localStorage.getItem(ACCESS)).toBeNull();
    expect(holdsStoredSessionOf('user-x')).toBe(true);
    expect(holdsStoredSessionOf('user-y')).toBe(false);
    otherTabStores(pairOf('user-y', 's-2')); // what an older build left in the page's storage says nothing
    expect(holdsStoredSessionOf('user-x')).toBe(true);
  });
});
