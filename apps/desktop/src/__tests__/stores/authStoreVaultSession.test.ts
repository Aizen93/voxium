import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Before a page makes an account's encrypted vault it asks whether it still
// holds a session of that account (services/e2e/session.ts holdsE2ESessionOf,
// spec §7.4). The auth store answers it, from the user it shows and the REAL
// session storage. A no that is wrong would keep a person out of their own
// encryption, so: at the moment a user appears on screen, by any path, the
// answer is already yes.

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
vi.mock('../../services/sessionRevocation', () => ({ endSessionOnServer: vi.fn(), holdReplacedSession: vi.fn(), endReplacedSession: vi.fn(), forgetReplacedSession: vi.fn() }));
vi.mock('../../services/powSolver', () => ({ solveRegistrationPowOffThread: vi.fn() }));
vi.mock('../../i18n', () => ({ default: { t: (k: string) => k } }));

import { useAuthStore, _resetSessionRestoreForTests } from '../../stores/authStore';
import { holdsE2ESessionOf } from '../../services/e2e/session';
import { flushTokenStorage, setTokens, _resetTokenStorageForTests, _setPageReloadForTests, _setSessionChannelForTests } from '../../services/tokenStorage';

const me = { id: 'u-1', username: 'alice', emailVerified: true, consentRequired: false };

function jwt(claims: Record<string, unknown>): string {
  const payload = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}
const soon = () => Math.floor(Date.now() / 1000) + 900;
const pair = () => ({ accessToken: jwt({ userId: me.id, sid: 's-1', exp: soon() }), refreshToken: jwt({ userId: me.id, sid: 's-1', gen: 1 }) });

/** Runs `signIn` and returns what the vault would be told at the very moment the user appears. */
async function askedWhenTheUserAppears(signIn: () => Promise<unknown>): Promise<boolean[]> {
  const answers: boolean[] = [];
  const stop = useAuthStore.subscribe((state, prev) => {
    if (state.user && !prev.user) answers.push(holdsE2ESessionOf(state.user.id));
  });
  try {
    await signIn();
  } finally {
    stop();
  }
  return answers;
}

beforeEach(() => {
  for (const mock of [api.get, api.post, api.patch, api.delete]) mock.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  _resetTokenStorageForTests();
  _setPageReloadForTests(vi.fn());
  _setSessionChannelForTests(null);
  _resetSessionRestoreForTests();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, totpRequired: false, totpToken: null, pendingRegistration: null });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  useAuthStore.setState({ user: null, isAuthenticated: false });
  _resetSessionRestoreForTests();
  _resetTokenStorageForTests();
  _setPageReloadForTests(() => {});
  _setSessionChannelForTests(undefined);
  vi.restoreAllMocks();
});

describe('the vault may be made from the moment a user appears, by every path that signs one in', () => {
  it.each([
    ['remembered', true],
    ['not remembered', false],
  ])('a sign-in, %s', async (_name, remember) => {
    api.post.mockResolvedValueOnce({ data: { data: { user: me, ...pair() } } });
    await expect(askedWhenTheUserAppears(() => useAuthStore.getState().login('a@example.com', 'pw', remember))).resolves.toEqual([true]);
    await flushTokenStorage();
    expect(holdsE2ESessionOf(me.id)).toBe(true);
  });

  it('a sign-in with a second factor', async () => {
    useAuthStore.setState({ totpRequired: true, totpToken: 'challenge', totpRememberMe: true });
    api.post.mockResolvedValueOnce({ data: { data: { user: me, ...pair() } } });
    await expect(askedWhenTheUserAppears(() => useAuthStore.getState().verifyTOTP('123456'))).resolves.toEqual([true]);
  });

  it('a registration', async () => {
    useAuthStore.setState({
      pendingRegistration: { pendingId: 'p', email: 'a@example.com', resendAfterSeconds: 60, issuedAt: Date.now(), resendUsed: false, usernameTaken: false },
    });
    api.post.mockResolvedValueOnce({ data: { data: { user: me, ...pair() } } });
    await expect(askedWhenTheUserAppears(() => useAuthStore.getState().completeRegistration('123456'))).resolves.toEqual([true]);
  });

  it.each([
    ['remembered', () => localStorage],
    ['not remembered', () => sessionStorage],
  ])('a session restored at launch, %s', async (_name, area) => {
    const { accessToken, refreshToken } = pair();
    area().setItem('voxium_access_token', accessToken);
    area().setItem('voxium_refresh_token', refreshToken);
    api.get.mockResolvedValueOnce({ data: { data: me } });
    await expect(askedWhenTheUserAppears(() => useAuthStore.getState().checkAuth())).resolves.toEqual([true]);
  });
});

describe('and no longer once the session has ended', () => {
  it('in another tab, while this one still shows its user; and in this one', async () => {
    const { accessToken, refreshToken } = pair();
    setTokens(accessToken, refreshToken, true);
    await flushTokenStorage();
    useAuthStore.setState({ user: me as never, isAuthenticated: true });
    expect(holdsE2ESessionOf(me.id)).toBe(true);

    localStorage.clear(); // another tab signed out: no event has reached this one
    expect(useAuthStore.getState().user?.id).toBe(me.id);
    expect(holdsE2ESessionOf(me.id)).toBe(false);

    setTokens(accessToken, refreshToken, true);
    expect(holdsE2ESessionOf(me.id)).toBe(true);
    useAuthStore.getState().logout({ tellServer: false });
    expect(holdsE2ESessionOf(me.id)).toBe(false);
  });
});
