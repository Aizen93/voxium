import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The browser build keeps one session per browser, and the sign-in page can
// stay open in one tab while another one is signed in. Until a sign-in has
// succeeded there is nothing to replace that session with: an attempt that
// fails, or waits for its second factor, leaves what is stored as it is, and
// the other tab goes on. Real auth store over the REAL session storage.

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('../../services/api', () => ({ api }));
vi.mock('../../services/socket', () => ({
  connectSocket: vi.fn(), disconnectSocket: vi.fn(), reconnectSocketAfterCredentialChange: vi.fn(),
  beginCredentialChange: vi.fn(), endCredentialChange: vi.fn(), getSocket: vi.fn(() => null), getSocketGeneration: vi.fn(() => 0),
  onSocketReady: vi.fn(() => () => {}), onSocketReconnect: vi.fn(() => () => {}), onConnectionStatusChange: vi.fn(() => () => {}),
  getConnectionStatus: vi.fn(() => 'connected'),
}));
vi.mock('../../stores/resetStores', () => ({ resetAccountStores: vi.fn() }));
vi.mock('../../stores/voiceStore', () => ({
  useVoiceStore: { getState: () => ({ activeChannelId: null, dmCallConversationId: null, leaveChannel: vi.fn(), leaveDMCall: vi.fn() }) },
}));
const revocation = vi.hoisted(() => ({ endSessionOnServer: vi.fn(), holdReplacedSession: vi.fn(), endReplacedSession: vi.fn(), forgetReplacedSession: vi.fn() }));
vi.mock('../../services/sessionRevocation', () => revocation);
vi.mock('../../services/powSolver', () => ({ solveRegistrationPowOffThread: vi.fn(async () => ({ nonce: 1 })) }));
vi.mock('../../i18n', () => ({ default: { t: (k: string) => k } }));

import { useAuthStore, _resetSessionRestoreForTests } from '../../stores/authStore';
import {
  flushTokenStorage, getAccessToken, hydrateTokens, _resetTokenStorageForTests, _setPageReloadForTests, _setSessionChannelForTests,
} from '../../services/tokenStorage';

const ACCESS = 'voxium_access_token';
const REFRESH = 'voxium_refresh_token';
const me = { id: 'u-1', username: 'alice', emailVerified: true, consentRequired: false };
const bob = { id: 'u-2', username: 'bob', emailVerified: true, consentRequired: false };

function jwt(claims: Record<string, unknown>): string {
  const payload = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}
const pairOf = (userId: string, sid: string) => ({ accessToken: jwt({ userId, sid }), refreshToken: jwt({ userId, sid, gen: 1 }) });
/** The session the other tab of this browser is signed in with. */
const theirs = pairOf(me.id, 's-1');
const stored = () => ({ accessToken: localStorage.getItem(ACCESS), refreshToken: localStorage.getItem(REFRESH) });

const refused = (status: number, error: string) => Object.assign(new Error(String(status)), { isAxiosError: true, response: { status, data: { error } } });
const pending = { pendingId: 'p', email: 'a@example.com', resendAfterSeconds: 60, issuedAt: 0, resendUsed: false, usernameTaken: false };

beforeEach(async () => {
  for (const mock of [api.get, api.post, api.patch, api.delete, revocation.holdReplacedSession, revocation.endReplacedSession]) mock.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  _resetTokenStorageForTests();
  _setPageReloadForTests(vi.fn());
  _setSessionChannelForTests(null);
  _resetSessionRestoreForTests();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, totpRequired: false, totpToken: null, pendingRegistration: null });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  localStorage.setItem(ACCESS, theirs.accessToken);
  localStorage.setItem(REFRESH, theirs.refreshToken);
  await hydrateTokens(); // this page, on its sign-in form, holds the stored pair too
  expect(getAccessToken()).toBe(theirs.accessToken);
});

afterEach(() => {
  useAuthStore.setState({ user: null, isAuthenticated: false });
  _resetSessionRestoreForTests();
  _resetTokenStorageForTests();
  _setPageReloadForTests(() => {});
  _setSessionChannelForTests(undefined);
  vi.restoreAllMocks();
});

describe('a sign-in that has not succeeded leaves the session this browser has stored', () => {
  /** The request goes out with nothing of the stored session, which is where it was all the same. */
  function duringTheRequest() {
    expect(getAccessToken()).toBeNull();
    expect(stored()).toEqual(theirs);
  }

  it.each([
    ['a wrong password', refused(401, 'Invalid credentials')],
    ['no answer', Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK' })],
  ])('%s', async (_name, failure) => {
    api.post.mockImplementationOnce(async () => {
      duringTheRequest();
      throw failure;
    });
    await expect(useAuthStore.getState().login('a@example.com', 'mistyped')).rejects.toBe(failure);
    await flushTokenStorage();
    expect(stored()).toEqual(theirs);
    expect(revocation.endReplacedSession).not.toHaveBeenCalled();
  });

  it('a second factor still to come, refused, and given up', async () => {
    api.post.mockResolvedValueOnce({ data: { data: { totpRequired: true, totpToken: 'challenge' } } });
    await useAuthStore.getState().login('a@example.com', 'pw');
    await flushTokenStorage();
    duringTheRequest();

    api.post.mockRejectedValueOnce(refused(400, 'Invalid verification code'));
    await expect(useAuthStore.getState().verifyTOTP('000000')).rejects.toBeTruthy();
    useAuthStore.getState().cancelTOTP();
    await flushTokenStorage();
    expect(stored()).toEqual(theirs);
  });

  it('a restore that runs while a second factor is pending signs nobody in: the stored session is the other tab’s', async () => {
    api.post.mockResolvedValueOnce({ data: { data: { totpRequired: true, totpToken: 'challenge' } } });
    await useAuthStore.getState().login('a@example.com', 'pw');
    // the other tab renews its session, then the network comes back
    const renewed = pairOf(me.id, 's-1-renewed');
    localStorage.setItem(ACCESS, renewed.accessToken);
    localStorage.setItem(REFRESH, renewed.refreshToken);
    window.dispatchEvent(new StorageEvent('storage', { key: REFRESH, newValue: renewed.refreshToken, storageArea: localStorage }));
    api.get.mockResolvedValue({ data: { data: me } });
    await useAuthStore.getState().retrySessionRestore();

    expect(api.get).not.toHaveBeenCalled();
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false, totpRequired: true });

    // the code goes out with nothing of that session, and the one it replaces is the one stored now
    api.post.mockImplementationOnce(async () => {
      expect(getAccessToken()).toBeNull();
      return { data: { data: { user: bob, ...pairOf(bob.id, 's-2') } } };
    });
    await useAuthStore.getState().verifyTOTP('123456');
    expect(useAuthStore.getState().user?.id).toBe(bob.id);
  });

  it('a registration, from its first step to a wrong code', async () => {
    api.get.mockResolvedValueOnce({ data: { data: { challenge: 'c' } } });
    api.post.mockImplementationOnce(async () => {
      duringTheRequest();
      return { data: { data: { pendingId: 'p', resendAfterSeconds: 60 } } };
    });
    await useAuthStore.getState().register('newbie', 'n@example.com', 'password123', { acceptTerms: true, acceptPrivacy: true });
    useAuthStore.setState({ pendingRegistration: pending });
    api.post.mockRejectedValueOnce(refused(400, 'Invalid or expired code'));
    await expect(useAuthStore.getState().completeRegistration('000000')).rejects.toBeTruthy();
    await flushTokenStorage();
    expect(stored()).toEqual(theirs);
  });
});

describe('a sign-in that succeeds replaces what is stored by then', () => {
  it.each([
    ['another tab renewed the session meanwhile', () => pairOf(me.id, 's-1-renewed')],
    ['another tab signed in meanwhile', () => pairOf(me.id, 's-3')],
  ])('%s: that pair is the one the server is told to end', async (_name, since) => {
    const now = since();
    const mine = pairOf(bob.id, 's-2');
    api.post.mockResolvedValueOnce({ data: { data: { totpRequired: true, totpToken: 'challenge' } } });
    await useAuthStore.getState().login('b@example.com', 'pw', false);
    localStorage.setItem(ACCESS, now.accessToken);
    localStorage.setItem(REFRESH, now.refreshToken);
    api.post.mockResolvedValueOnce({ data: { data: { user: bob, ...mine } } });
    await useAuthStore.getState().verifyTOTP('123456');
    await flushTokenStorage();

    expect(revocation.holdReplacedSession.mock.calls).toEqual([[theirs.refreshToken], [now.refreshToken]]);
    expect(revocation.endReplacedSession).toHaveBeenCalledTimes(1);
    expect(revocation.endReplacedSession).toHaveBeenCalledWith(mine.refreshToken);
    expect(stored()).toEqual({ accessToken: null, refreshToken: null });
  });
});

describe('a sign-in that succeeds replaces it', () => {
  it.each([
    ['remembered: the new pair takes its place', true],
    ['not remembered: the stored one goes, the new pair is this tab’s alone', false],
  ])('%s, and the server is told to end the old one', async (_name, remember) => {
    const mine = pairOf(bob.id, 's-2');
    api.post.mockResolvedValueOnce({ data: { data: { user: bob, ...mine } } });
    await useAuthStore.getState().login('b@example.com', 'pw', remember);
    await flushTokenStorage();

    expect(stored()).toEqual(remember ? mine : { accessToken: null, refreshToken: null });
    expect(sessionStorage.getItem(REFRESH)).toBe(remember ? null : mine.refreshToken);
    expect(revocation.holdReplacedSession).toHaveBeenCalledWith(theirs.refreshToken);
    expect(revocation.endReplacedSession).toHaveBeenCalledWith(mine.refreshToken);
  });
});
