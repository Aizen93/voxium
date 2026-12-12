import { create } from 'zustand';
import { api } from '../services/api';
import { API_LONG_WORK_TIMEOUT_MS } from '../services/apiTimeouts';
import { connectSocket, disconnectSocket, reconnectSocketAfterCredentialChange, beginCredentialChange } from '../services/socket';
import {
  getAccessToken, getRefreshToken, setTokens, setAsideStoredSession, clearSessionTokens, reloadAfterSessionChange,
  isRemembered, hydrateTokens, isReloadPending, letGoOfSession, takeUpStoredSession,
  getTrustedDeviceToken, setTrustedDeviceToken, clearTrustedDeviceToken, flushTokenStorage, announceSessionEnded, holdsStoredSessionOf,
} from '../services/tokenStorage';
import { endSessionOnServer, holdReplacedSession, endReplacedSession } from '../services/sessionRevocation';
import type { AxiosRequestConfig } from 'axios';
import {
  endSessionRenewals, runCredentialChange, refreshAccessToken, currentSessionEpoch, SessionLostError, CREDENTIAL_CHANGE_TIMEOUT_MS,
  forgetIgnoredSessionEnd,
} from '../services/session';
import { isAuthRefusal } from '../services/authRefusal';
import { accountDeletionInFlight, accountDeletionSettled, beginAccountDeletion } from '../services/accountDeletion';
import { useServerStore } from './serverStore';
import { useChatStore } from './chatStore';
import { useVoiceStore } from './voiceStore';
import { resetAccountStores } from './resetStores';
import { processImage, ASSET_UPLOAD_CONTENT_TYPE } from '../utils/imageProcessing';
import i18n from '../i18n';
import { getTranslatedError } from '../utils/serverErrors';
import type {
  User, RegistrationConsent, LoginRequest, TotpVerifyRequest, RegisterCompleteRequest, ChangePasswordRequest,
  RevokeOtherSessionsRequest, RevokeOtherSessionsResponse,
} from '@voxium/shared';
import { sessionClientHint } from '../services/sessionClient';
import { userIdOf } from '../services/tokenClaims';
import { PowExpiredError, PowAbortedError, SIGNUP, USERNAME_TAKEN_MESSAGE } from '@voxium/shared';
import { solveRegistrationPowOffThread } from '../services/powSolver';
import { forgetLocalE2EState } from '../services/e2e/e2eService';
import { registerE2ESessionUser } from '../services/e2e/session';
import { activateSecurePins, deactivateSecurePins, forgetSecurePins } from '../utils/securePins';

/** A registration the server accepted (202) and mailed a code for. No
 *  account exists yet: `/auth/register/complete` creates it from the code. */
export interface PendingRegistration {
  pendingId: string;
  /** The address as typed, only to name it on the code step */
  email: string;
  /** Seconds after `issuedAt` before the one resend is allowed */
  resendAfterSeconds: number;
  /** Local time (ms) the code was asked for: the resend countdown's anchor */
  issuedAt: number;
  /** The one resend is spent: the code step hides its button */
  resendUsed: boolean;
  /** The completion answered "username taken": the code step asks for
   *  another one and retries with the same code */
  usernameTaken: boolean;
}

export interface LogoutOptions {
  /**
   * Tell the server to end the session too (POST /auth/logout, not awaited,
   * retried in memory for a while: services/sessionRevocation.ts). Default
   * yes: a sign-out the user made. False where the session is over already
   * or the server ended it: its `force:logout`, an account deletion, a
   * session the vault gate found refused.
   */
  tellServer?: boolean;
  /**
   * A token (access or refresh) of the session that ended, when the caller
   * knows which one did: the socket the server signed out, the session an
   * account deletion was sent from. The pair is cleared only while it is
   * still of that session. Default: the refresh token held when logout runs.
   */
  endingSession?: string | null;
  /**
   * The server ended every session of the account (a ban, an account
   * deletion): any stored pair of the account `endingSession` names is then
   * of the ended session, whichever session it is (tokenClaims.isSameSession).
   */
  accountEnded?: boolean;
}

/** What a logout found: the session cleared, or another session stored meanwhile (kept; the page reloads onto it). */
export type LogoutOutcome = 'cleared' | 'replaced';

/** What "sign out of all other sessions" did. */
export interface RevokeOtherSessionsResult {
  /** The other sessions that were live and are now ended (rows: a token issued before sessions and never used since is not counted). */
  revoked: number;
}

/**
 * The request of a credential change: it renews nothing itself (renewals are
 * held until its answer is stored, services/session.ts), and its deadline
 * bounds that hold.
 */
function credentialChangeRequest(): AxiosRequestConfig & { _noRenewal: true } {
  return { _noRenewal: true, timeout: CREDENTIAL_CHANGE_TIMEOUT_MS };
}

/**
 * Store the pair a credential change answered, when it carried one and its
 * answer is still this tab's to store (`current`: the change's
 * stillCurrent(), asked once before anything of the answer is stored — the
 * session it was made in has not ended here, and the shared storage still
 * holds that session: another tab's sign-in or sign-out meanwhile stands).
 * The server re-keyed this device's session to the new version. The server
 * then disconnects every socket opened with the old tokens, this one
 * included: it reopens with the new access token (never force:logout — the
 * session is valid).
 */
function storeCredentialChangePair(answer: { accessToken?: unknown; refreshToken?: unknown } | undefined, current: boolean): void {
  const accessToken = answer?.accessToken;
  const refreshToken = answer?.refreshToken;
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || !accessToken || !refreshToken) return;
  if (!current) {
    console.warn('[Auth] The credential change answered after the session it was made in ended or was replaced — its answer is not stored');
    return;
  }
  setTokens(accessToken, refreshToken);
  reconnectSocketAfterCredentialChange(accessToken);
}

/**
 * A credential change, its rules kept in one place: one at a time, renewals
 * held around it (runCredentialChange), the socket's own disconnect by the
 * server not answered with the old token meanwhile (beginCredentialChange).
 * A 401 means the account moved under the request (a reset, a ban, another
 * change committed first) or this session ended: once the hold is lifted the
 * session is renewed, and a refused renewal signs out (services/session.ts);
 * the error is the caller's either way. An answer lost after the commit
 * leaves a pair of the old version: its next renewal is refused, a normal
 * session loss.
 */
async function credentialChange<T>(send: (stillCurrent: () => boolean) => Promise<T>): Promise<T> {
  // The session the change is made in: a 401 that answers after a sign-out
  // (or a new sign-in) is its caller's, and renews nothing of what is stored now
  const epoch = currentSessionEpoch();
  try {
    return await runCredentialChange(async (stillCurrent) => {
      const endCredentialChange = beginCredentialChange();
      try {
        return await send(stillCurrent);
      } finally {
        endCredentialChange();
      }
    });
  } catch (err) {
    if ((err as { response?: { status?: unknown } } | null)?.response?.status === 401 && epoch === currentSessionEpoch()) {
      try {
        await refreshAccessToken();
      } catch (renewalErr) {
        // A refusal has ended the session already; anything else is a
        // passing failure the next request tries again
        if (!(renewalErr instanceof SessionLostError)) {
          console.warn('[Auth] Could not renew the session after a refused credential change:', renewalErr instanceof Error ? renewalErr.message : String(renewalErr));
        }
      }
    }
    throw err;
  }
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isSubmitting: boolean;
  /** Registration only, deliberately NOT `isSubmitting`.
   *
   *  Before the proof-of-work moved into a worker the solve froze the main
   *  thread, so nobody could leave the register view mid-solve. Now they can —
   *  and a store-wide submitting flag then disables the SIGN IN button on the
   *  login page for the tens of seconds the abandoned solve keeps running,
   *  reading "Signing in…" with Enter inert and no explanation. */
  isRegistering: boolean;
  error: string | null;
  /** Anti-bot proof-of-work progress in [0, 1] while registering, else null.
   *  The solve can run for tens of seconds on a slow device under subnet
   *  pressure, which is far too long for an unexplained disabled button. */
  powProgress: number | null;

  // TOTP login flow
  totpRequired: boolean;
  totpToken: string | null;
  totpRememberMe: boolean;

  login: (email: string, password: string, rememberMe?: boolean) => Promise<void>;
  verifyTOTP: (code: string) => Promise<void>;
  cancelTOTP: () => void;
  /** The verify-first registration, step one: proof of work, then the
   *  request. Creates NO account and signs nobody in: on the server's 202 it
   *  leaves `pendingRegistration` set, and the code step takes over. */
  register: (username: string, email: string, password: string, consent: RegistrationConsent) => Promise<void>;
  /** The registration the server mailed a code for, or null. */
  pendingRegistration: PendingRegistration | null;
  /** Step two: the mailed code (and a new username after a "taken" answer)
   *  creates the account and signs the user in, exactly as a sign-in does. */
  completeRegistration: (code: string, username?: string) => Promise<void>;
  /** The one second code a pending registration may ask for. */
  resendRegistrationCode: () => Promise<void>;
  /** "Start over": abandon the registration for good — stop an in-flight
   *  step and drop the pending code step, so the form comes back. */
  cancelRegistration: () => void;
  /** The registration view was left: stop an in-flight solve (and quiet a
   *  request already sent), but KEEP a pending code step. The server already
   *  mailed its code and spent one of the address's few sign-up mails, and the
   *  code works only with this pending id: coming back to /register shows the
   *  code step again. Memory only — a reload starts over. */
  leaveRegistration: () => void;
  /**
   * Sign out on this device. The local end is synchronous and complete
   * whatever happens next. Resolves 'replaced' when another tab of this
   * browser stored a different session meanwhile: that session is kept and
   * the page reloads onto it (tokenStorage.clearSessionTokens).
   */
  logout: (options?: LogoutOptions) => LogoutOutcome;
  /** The session restore at launch: loads the stored session, verifies it
   *  with `/auth/me`, connects. Single-flight. A transport failure keeps the
   *  tokens and retries on a back-off (`SESSION_RESTORE_RETRY_DELAYS_MS`). */
  checkAuth: () => Promise<void>;
  /** `checkAuth` again, now, when a launch could not reach the server and
   *  kept its tokens (the network came back): a no-op while signed in or
   *  while the first restore is still running. Resets the retry back-off. */
  retrySessionRestore: () => Promise<void>;
  clearError: () => void;
  uploadAvatar: (file: File) => Promise<void>;
  updateProfile: (fields: { displayName?: string; bio?: string }) => Promise<void>;
  forgotPassword: (email: string) => Promise<string>;
  resetPassword: (token: string, password: string) => Promise<string>;
  /**
   * A credential change (services/session.ts runCredentialChange): renewals
   * are held until the answer is stored, the socket is reopened with the
   * new access token, a 401 renews (a refused renewal signs out).
   */
  changePassword: (currentPassword: string, newPassword: string) => Promise<string>;
  /**
   * "Sign out of all other sessions" (`POST /auth/sessions/revoke-others`),
   * behind the account password. The same rules as the password change; the
   * device's trusted-device token is sent, the one that comes back stored,
   * and one sent that does not come back is dropped (it died with the
   * version). Resolves how many other sessions were ended.
   */
  revokeOtherSessions: (password: string) => Promise<RevokeOtherSessionsResult>;
  resendVerification: () => Promise<void>;
  /** Accept the Terms of Service and the Privacy Policy from an existing
   *  account (one that predates consent-at-signup). Clears the gate the
   *  server holds on every functional route and the socket, then connects. */
  acceptConsent: (consent: RegistrationConsent) => Promise<void>;
  /** Self-service erasure. Re-authenticates with the password (and the TOTP
   *  code when 2FA is on); the server answers 409 with `ownedServers` while
   *  the account still owns any. On success the session is gone server-side
   *  already — this just cleans up locally. */
  deleteAccount: (password: string, totpCode?: string) => Promise<void>;
  setupTOTP: () => Promise<{ secret: string; qrCodeDataUrl: string }>;
  enableTOTP: (code: string) => Promise<string[]>;
  disableTOTP: (code: string) => Promise<void>;
}

/**
 * Before a sign-in or a registration: the tokens of a session this launch
 * could not verify (kept for a retry, see checkAuth) and the socket of a
 * session being replaced must not ride along. The stale token would be sent
 * — and renewed, or refused — on the sign-in request itself, and a socket
 * still open for the old account would be handed to the new one.
 *
 * Set aside, not forgotten: what is stored stays until the new pair takes its
 * place, so an attempt that fails ends nothing, here or in another tab
 * (tokenStorage.setAsideStoredSession). Once the new sign-in has SUCCEEDED the
 * session it replaced is abandoned on this device, and the server is told to
 * end it (endReplacedSession, at each step that stores the new pair), never on
 * a failed one: until then its refresh token is held in memory
 * (services/sessionRevocation.ts).
 */
function setAsideHeldSession(): void {
  holdReplacedSession(setAsideStoredSession());
  // An end of a session this tab ignored before says nothing about the new one
  forgetIgnoredSessionEnd();
  endSessionRestore();
  // A renewal of the OLD session still in flight must bring nothing back to
  // this page when it lands (its answer only goes to what is stored, for the
  // tabs that go on with that session) — and, refused, must not end the NEW
  // session (the stale session is usually why the user is signing in again)
  endSessionRenewals();
  disconnectSocket();
}

/**
 * The sign-in succeeded: its pair takes the place of the session stored now,
 * and the server is told to end that one. Looked up again here: another tab
 * may have renewed it, or stored another one, since the attempt began (a
 * second factor takes a while), and what is replaced on this device must not
 * stay live on the server.
 */
function storeSignedInSession(accessToken: string, refreshToken: string, rememberMe: boolean): void {
  holdReplacedSession(setAsideStoredSession());
  setTokens(accessToken, refreshToken, rememberMe);
  endReplacedSession(refreshToken);
}

/** The restore's own deadline, over the WHOLE attempt — reading the stored
 *  session (a keychain prompt nobody answers), the pre-send renewal and the
 *  `/auth/me` itself: a launch on a half-dead network must reach "could not
 *  restore, retrying" instead of a loading screen forever. */
export const SESSION_RESTORE_TIMEOUT_MS = 15_000;

/** After a restore that did not get an answer (no network, a 5xx, a timeout,
 *  a credential store still starting): the next attempt is this far away,
 *  the last value repeating. A remembered user used to stay on the login
 *  page until the network changed or the next launch. A credential store
 *  that keeps not answering is given the schedule ONCE (a keychain prompt
 *  the user declined must not come back every half minute). */
export const SESSION_RESTORE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];

/** The longest a 429's `Retry-After` is honoured for by the restore's retry. */
export const SESSION_RESTORE_RETRY_AFTER_MAX_MS = 300_000;

/** What one restore attempt found; applied only if the session it started for still exists. */
type RestoreOutcome =
  | { kind: 'signed-in'; user: User }
  | { kind: 'no-session'; storeAnswered: boolean }
  | { kind: 'refused'; /** The refresh token of the session that was refused. */ sessionToken: string | null }
  | { kind: 'failed'; message: string; /** A 429's `Retry-After`, when the server named one. */ retryAfterMs?: number };

/** The `Retry-After` of a 429 in milliseconds, bounded; undefined for anything else. */
function retryAfterOf(err: unknown): number | undefined {
  const failed = err as { response?: { status?: unknown; headers?: Record<string, unknown> } } | null;
  if (failed?.response?.status !== 429) return undefined;
  const seconds = Number.parseInt(String(failed.response.headers?.['retry-after'] ?? ''), 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(seconds * 1000, SESSION_RESTORE_RETRY_AFTER_MAX_MS);
}

// Module scope, like the registration abort: live handles, never rendered,
// not part of the reset snapshot
let restoreInFlight: Promise<void> | null = null;
let restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
let restoreRetryAttempt = 0;
// Bumped by a sign-in, a registration and a logout: a restore started before
// the bump belongs to a session that no longer exists and applies nothing
// (it used to set the OLD user over the new one and hand the old token to
// the socket, or sign a logged-out user back in)
let restoreEpoch = 0;

function cancelRestoreRetry(): void {
  if (restoreRetryTimer !== null) clearTimeout(restoreRetryTimer);
  restoreRetryTimer = null;
  restoreRetryAttempt = 0;
}

/** The session a restore may be running for is gone: its result is void, its retry cancelled. */
function endSessionRestore(): void {
  restoreEpoch++;
  restoreInFlight = null;
  cancelRestoreRetry();
}

/** One pending retry at a time; the delay grows with each failure in a row,
 *  and never undercuts what a 429 asked for (`atLeastMs`): retrying into a
 *  limiter's block only spends the shared budget again. */
function scheduleRestoreRetry(reason: 'server' | 'store', run: () => void, atLeastMs = 0): void {
  if (restoreRetryTimer !== null) return;
  if (reason === 'store' && restoreRetryAttempt >= SESSION_RESTORE_RETRY_DELAYS_MS.length) {
    console.warn('[Auth] The credential store has not answered — the session restore waits for the network to change or the next launch');
    return;
  }
  const delay = Math.max(atLeastMs, SESSION_RESTORE_RETRY_DELAYS_MS[Math.min(restoreRetryAttempt, SESSION_RESTORE_RETRY_DELAYS_MS.length - 1)]);
  restoreRetryAttempt++;
  restoreRetryTimer = setTimeout(() => {
    restoreRetryTimer = null;
    run();
  }, delay);
}

/** `work`, or `onTimeout()` when it has not settled within `ms`. A rejection counts as settled. */
function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => T, onError: (err: unknown) => T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); resolve(onError(err)); },
    );
  });
}

/** One restore attempt, side-effect free: what it found is applied by the caller, if still wanted. */
async function attemptRestore(): Promise<RestoreOutcome> {
  // The stored session is read from the OS credential store in the desktop
  // app (asynchronous IPC): nothing is known before this answers
  const storeAnswered = await hydrateTokens();
  if (!getAccessToken()) return { kind: 'no-session', storeAnswered };
  const sessionToken = getRefreshToken();
  try {
    const { data } = await api.get('/auth/me', { timeout: SESSION_RESTORE_TIMEOUT_MS });
    return { kind: 'signed-in', user: data.data as User };
  } catch (err) {
    if (isAuthRefusal(err)) return { kind: 'refused', sessionToken };
    return { kind: 'failed', message: err instanceof Error ? err.message : String(err), retryAfterMs: retryAfterOf(err) };
  }
}

/**
 * A restore was refused, and the clear found a different session stored in
 * its place (another tab signed in meanwhile, as anyone): the memory let go
 * of both (tokenStorage.clearSessionTokens). Once the clear of the refused
 * session's copies has landed, this tab takes up the stored session and the
 * restore runs again on it; where it cannot (the desktop app, another
 * account than the one on screen, a reload already pending) the page reloads
 * onto it. Never the sign-in page over a stored session: signing in there
 * would replace it. Nothing happens once the restore's session is over (a
 * sign-in or a sign-out since: `epoch`). The restore runs again on a timer,
 * once the refused one has finished (checkAuth is single-flight).
 *
 * The loading state the refusal found stays as it is meanwhile, so the
 * sign-in or landing page never flashes between the refusal and the restore
 * of the stored session: `restore` (the restore run again) settles it, a
 * reload leaves it up (the page goes), and `release` takes it down when
 * nothing is restored after all (a sign-in or a sign-out since) or when the
 * take-up failed; a failure is logged by its message.
 */
function restoreStoredSessionInstead(epoch: number, restore: () => Promise<void>, release: () => void): void {
  flushTokenStorage()
    .then(async () => {
      if (epoch !== restoreEpoch) {
        release();
        return;
      }
      if (!takeUpStoredSession()) {
        reloadAfterSessionChange();
        return;
      }
      // once the refused restore has finished (checkAuth is single-flight)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await restore();
    })
    .catch((err: unknown) => {
      console.error('[Auth] The session stored in place of a refused one could not be restored:', err instanceof Error ? err.message : String(err));
      release();
    });
}

/** @internal tests */
export function _resetSessionRestoreForTests(): void {
  endSessionRestore();
}

/**
 * Fetch a proof-of-work challenge and solve it, retrying ONCE with a fresh
 * challenge if the first one expires mid-solve. Solve time is geometric, so a
 * small tail of honest attempts overruns the window on a slow device even at
 * the difficulty ceiling; one retry turns that dead end into a slower success.
 * Exactly one retry — an unbounded loop on a device too slow for the issued
 * difficulty would grind forever instead of surfacing the failure.
 */
async function solveWithRetry(onProgress: (fraction: number) => void, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new PowAbortedError();
    const { data: challengeRes } = await api.get('/auth/register-challenge');
    try {
      return await solveRegistrationPowOffThread(challengeRes.data, onProgress, signal);
    } catch (err) {
      if (attempt >= 1 || !(err instanceof PowExpiredError)) throw err;
      console.warn('[PoW] Challenge expired mid-solve — retrying with a fresh one');
      onProgress(0);
    }
  }
}

/** Can this account hold a live session? The socket auth refuses BOTH an
 *  unverified email and an account that has not accepted the legal
 *  documents; connecting anyway only produces a reconnect loop. */
function canConnect(user: { emailVerified: boolean; consentRequired?: boolean }): boolean {
  return user.emailVerified && !user.consentRequired;
}

/** The in-flight registration's abort handle. Module scope, not store state:
 *  it is a live object, never rendered, and must not be part of the reset
 *  snapshot `resetAccountStores` captures. */
let registrationAbort: AbortController | null = null;

/** A 2xx registration answer without the pending id the code step needs:
 *  shown as the generic failure, never as its own (English) message. */
class RegistrationAnswerError extends Error {}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,
  isSubmitting: false,
  isRegistering: false,
  error: null,
  powProgress: null,
  pendingRegistration: null,
  totpRequired: false,
  totpToken: null,
  totpRememberMe: true,

  login: async (email, password, rememberMe = true) => {
    set({ isSubmitting: true, error: null });
    setAsideHeldSession();
    try {
      // An account deletion of this client still in flight finishes first:
      // its cleanup signs out and clears the trusted-device token, which
      // must not land on this new session (services/accountDeletion.ts).
      // With none in flight nothing is awaited: the order is today's
      if (accountDeletionInFlight()) await accountDeletionSettled();
      const trustedDeviceToken = getTrustedDeviceToken() || undefined;
      const body: LoginRequest = { email, password, rememberMe, trustedDeviceToken, client: sessionClientHint() };
      const { data } = await api.post('/auth/login', body);

      // If TOTP is required, pause login flow
      if (data.data.totpRequired) {
        set({ totpRequired: true, totpToken: data.data.totpToken, totpRememberMe: rememberMe, isSubmitting: false });
        return;
      }

      const { user, accessToken, refreshToken } = data.data;
      storeSignedInSession(accessToken, refreshToken, rememberMe);
      if (canConnect(user)) {
        connectSocket(accessToken);
      }
      // A sign-in ends any sign-up left pending on this machine: its typed
      // address must not wait on the register page for the next person
      set({ user, isAuthenticated: true, isSubmitting: false, pendingRegistration: null });
    } catch (err) {
      set({
        error: getTranslatedError(err, i18n.t, 'auth.login.loginFailed'),
        isSubmitting: false,
      });
      throw err;
    }
  },

  verifyTOTP: async (code) => {
    const { totpToken, totpRememberMe } = get();
    if (!totpToken) return;
    set({ isSubmitting: true, error: null });
    try {
      // as in login
      if (accountDeletionInFlight()) await accountDeletionSettled();
      const body: TotpVerifyRequest = { totpToken, code, client: sessionClientHint() };
      const { data } = await api.post('/auth/totp/verify', body);
      const { user, accessToken, refreshToken, trustedDeviceToken } = data.data;
      storeSignedInSession(accessToken, refreshToken, totpRememberMe);
      if (trustedDeviceToken) {
        setTrustedDeviceToken(trustedDeviceToken);
      }
      if (canConnect(user)) {
        connectSocket(accessToken);
      }
      set({
        user, isAuthenticated: true, isSubmitting: false, totpRequired: false, totpToken: null, totpRememberMe: true,
        pendingRegistration: null,
      });
    } catch (err) {
      set({
        error: getTranslatedError(err, i18n.t, 'settings.security.invalidCode'),
        isSubmitting: false,
      });
      throw err;
    }
  },

  cancelTOTP: () => {
    set({ totpRequired: false, totpToken: null, totpRememberMe: true, error: null });
  },

  register: async (username, email, password, consent) => {
    registrationAbort?.abort();
    const controller = new AbortController();
    registrationAbort = controller;
    set({ isRegistering: true, error: null, powProgress: 0, pendingRegistration: null });
    setAsideHeldSession();
    try {
      // as in login
      if (accountDeletionInFlight()) await accountDeletionSettled();
      // Anti-bot proof-of-work: fetch a challenge and burn CPU solving it. No
      // captcha, no third-party service, nothing leaves our infrastructure.
      // Solved in a worker so the page stays interactive, with progress shown
      // — under subnet pressure this is tens of seconds, not a blink.
      const pow = await solveWithRetry((fraction) => set({ powProgress: fraction }), controller.signal);
      if (controller.signal.aborted) throw new PowAbortedError();

      const { data } = await api.post('/auth/register', { username, email, password, pow, ...consent });
      // Once sent, the start is kept even when the view was left meanwhile:
      // the server mailed a code that works only with this pending id, so
      // coming back to /register finds the code step. Unless someone signed
      // in since — their session never carries another person's sign-up — or
      // a newer attempt replaced this one.
      if (controller.signal.aborted && (get().isAuthenticated || registrationAbort !== null)) {
        throw new PowAbortedError();
      }
      const answer = (data?.data ?? {}) as { pendingId?: unknown; resendAfterSeconds?: unknown };
      if (typeof answer.pendingId !== 'string' || answer.pendingId.length === 0) {
        throw new RegistrationAnswerError('Registration answer carried no pending id');
      }
      const resendAfterSeconds = typeof answer.resendAfterSeconds === 'number' && Number.isFinite(answer.resendAfterSeconds) && answer.resendAfterSeconds >= 0
        ? answer.resendAfterSeconds
        : SIGNUP.RESEND_AFTER_SECONDS;

      set({
        pendingRegistration: {
          pendingId: answer.pendingId,
          email,
          resendAfterSeconds,
          issuedAt: Date.now(),
          resendUsed: false,
          usernameTaken: false,
        },
        isRegistering: false,
        powProgress: null,
      });
    } catch (err) {
      // An abandoned solve is not a failure to report — the view is gone and
      // `leaveRegistration` already cleared the flags. The same goes for a
      // POST that was already in flight when the view was left: the store's
      // `error` is shared with LoginPage, which would render a 409 from this
      // abandoned registration as a failed login the user never attempted.
      if (err instanceof PowAbortedError) throw err;
      if (controller.signal.aborted) throw new PowAbortedError();
      set({
        error: err instanceof RegistrationAnswerError
          ? i18n.t('auth.register.registrationFailed')
          : getTranslatedError(err, i18n.t, 'auth.register.registrationFailed'),
        isRegistering: false,
        powProgress: null,
      });
      throw err;
    } finally {
      if (registrationAbort === controller) registrationAbort = null;
    }
  },

  completeRegistration: async (code, username) => {
    const pending = get().pendingRegistration;
    if (!pending) return;
    registrationAbort?.abort();
    const controller = new AbortController();
    registrationAbort = controller;
    set({ isRegistering: true, error: null });
    // The answer is a sign-in: whatever this launch kept of an older session
    // must not ride along on it, nor be renewed over the new one
    setAsideHeldSession();
    try {
      // as in login
      if (accountDeletionInFlight()) await accountDeletionSettled();
      const body: RegisterCompleteRequest = { pendingId: pending.pendingId, code, client: sessionClientHint() };
      if (username !== undefined) body.username = username;
      const { data } = await api.post('/auth/register/complete', body);
      const { user, accessToken, refreshToken } = data.data;

      // The account now EXISTS, so there is nothing left to abandon: finish the
      // sign-in even if the view was left in the meantime, rather than stranding
      // someone with credentials they were never told about — UNLESS the user
      // already signed in as someone else while this POST was in flight. The
      // abandoned registration must not silently swap their session for the
      // account they walked away from; they can sign in to it deliberately.
      const current = get();
      if (controller.signal.aborted && current.isAuthenticated && current.user && current.user.id !== user.id) {
        // The server opened a session for the account with this answer: it
        // is abandoned here, so the server is told to end it (fire and
        // forget). Nothing of it is stored, and the session on screen stays
        endSessionOnServer(refreshToken);
        return;
      }
      storeSignedInSession(accessToken, refreshToken, true);

      // The code proved the mailbox and the consent travelled with step one,
      // but the socket still waits for whatever the server says is missing
      if (canConnect(user)) {
        connectSocket(accessToken);
      }

      set({ user, isAuthenticated: true, isRegistering: false, pendingRegistration: null });
    } catch (err) {
      // A view left mid-request: `error` is shared with LoginPage, which would
      // show this abandoned step's answer as a failed sign-in
      if (controller.signal.aborted) throw err;
      const serverMessage = (err as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error;
      const latest = get().pendingRegistration;
      set({
        error: getTranslatedError(err, i18n.t, 'auth.register.registrationFailed'),
        isRegistering: false,
        // A taken username costs no attempt: the same code goes again with
        // another name, so the code step asks for one
        ...(serverMessage === USERNAME_TAKEN_MESSAGE && latest && latest.pendingId === pending.pendingId
          ? { pendingRegistration: { ...latest, usernameTaken: true } }
          : {}),
      });
      throw err;
    } finally {
      if (registrationAbort === controller) registrationAbort = null;
    }
  },

  resendRegistrationCode: async () => {
    const pending = get().pendingRegistration;
    if (!pending || pending.resendUsed) return;
    registrationAbort?.abort();
    const controller = new AbortController();
    registrationAbort = controller;
    set({ error: null });
    try {
      await api.post('/auth/register/resend', { pendingId: pending.pendingId });
      const latest = get().pendingRegistration;
      if (latest && latest.pendingId === pending.pendingId) {
        set({ pendingRegistration: { ...latest, resendUsed: true } });
      }
    } catch (err) {
      // Only a limiter or the network refuses it (the route always answers
      // 202): the button stays, and the reason shows
      console.warn('[Auth] Sign-up code resend failed:', err instanceof Error ? err.message : err);
      // A view left meanwhile: `error` is shared with LoginPage
      if (!controller.signal.aborted && get().pendingRegistration?.pendingId === pending.pendingId) {
        set({ error: getTranslatedError(err, i18n.t, 'auth.register.code.resendFailed') });
      }
      throw err;
    } finally {
      if (registrationAbort === controller) registrationAbort = null;
    }
  },

  cancelRegistration: () => {
    registrationAbort?.abort();
    registrationAbort = null;
    // The code step's refusal must not follow the user anywhere
    set({ isRegistering: false, powProgress: null, pendingRegistration: null, error: null });
  },

  leaveRegistration: () => {
    registrationAbort?.abort();
    registrationAbort = null;
    // `error` is shared with LoginPage, where the code step's last refusal
    // ("Invalid or expired code") would read as a failed sign-in
    set({ isRegistering: false, powProgress: null, error: null });
  },

  logout: ({ tellServer = true, endingSession, accountEnded = false }: LogoutOptions = {}) => {
    // A reload of this page onto another session is pending: the page holds
    // no session of its own any more (what its memory holds, if anything, is
    // another tab's). Only its memory signs out: no storage, no server, no
    // other tab is touched
    const ownSession = !isReloadPending();
    // The session this sign-out ends, read before anything clears it: its
    // refresh token, or its access token when that is all this tab holds
    const refreshToken = ownSession ? getRefreshToken() : null;
    const sessionToken = !ownSession ? null : endingSession !== undefined ? endingSession : (refreshToken ?? getAccessToken());

    // Clean up voice state before disconnecting socket (stops mic, audio pipeline)
    const vs = useVoiceStore.getState();
    if (vs.activeChannelId) vs.leaveChannel();
    if (vs.dmCallConversationId) vs.leaveDMCall();

    // A token renewal still in flight must not store its answer after this:
    // it would be the logged-out user's session, with a socket opened for it
    endSessionRenewals();
    // ... and a session restore in flight (one the email-verification page
    // started, a retry) must not sign the logged-out user back in
    endSessionRestore();
    // Only while the stored pair is still of the session that ended: another
    // tab's sign-in meanwhile (as anyone) is not this tab's to wipe. No
    // session to end (none held, or the caller's own session check was made
    // with none): the memory signs out and nothing else is touched
    const outcome = sessionToken === null ? letGoOfSession() : clearSessionTokens(sessionToken, { accountWide: accountEnded });
    disconnectSocket();
    // Wipe every account-scoped store — on a shared machine the next login must
    // never see the previous account's servers, DMs, or support transcript
    resetAccountStores();
    set({ user: null, isAuthenticated: false, pendingRegistration: null });
    if (tellServer && ownSession) {
      // Signed out on this device whatever happens next: the server is told
      // in the background (never awaited, nothing stored from its answer)
      endSessionOnServer(refreshToken);
      // ... and the not-remembered tabs of the same session forget their copy
      announceSessionEnded(sessionToken);
    }
    // ... the screen then belongs to that other session
    if (outcome === 'replaced') reloadAfterSessionChange();
    return outcome;
  },

  retrySessionRestore: async () => {
    const { isAuthenticated, isLoading, checkAuth } = get();
    if (isAuthenticated || isLoading) return;
    // The network came back: now, not at the end of the current back-off
    cancelRestoreRetry();
    await checkAuth();
  },

  checkAuth: () => {
    // Single-flight: the launch, the network coming back and a retry timer
    // can ask within the same second, and two `/auth/me` would renew twice
    if (restoreInFlight) return restoreInFlight;
    const epoch = restoreEpoch;
    const retry = () => {
      if (!get().isAuthenticated) void get().checkAuth();
    };
    const run = (async () => {
      // A restore during an account deletion of this client would sign in
      // whatever session another tab stored meanwhile, which the deletion's
      // cleanup then ends: it waits (services/accountDeletion.ts)
      if (accountDeletionInFlight()) await accountDeletionSettled();
      const outcome = await withDeadline<RestoreOutcome>(
        attemptRestore(),
        SESSION_RESTORE_TIMEOUT_MS,
        () => ({ kind: 'failed', message: `no answer within ${SESSION_RESTORE_TIMEOUT_MS} ms` }),
        (err) => ({ kind: 'failed', message: err instanceof Error ? err.message : String(err) }),
      );
      // Signed in as someone else, or out, while this ran: the answer is
      // about a session that no longer exists
      if (epoch !== restoreEpoch) {
        set({ isLoading: false });
        return;
      }
      switch (outcome.kind) {
        case 'signed-in': {
          cancelRestoreRetry();
          // The CURRENT token, not one read before the call: `/auth/me` may
          // have renewed it (an app launched after its access token expired),
          // and a handshake with the old one is refused and waits a back-off
          const token = getAccessToken();
          // ... but only while it is still a session of the account the
          // answer is about: another tab may have signed out, or in as
          // someone else, while `/auth/me` was out. Then nothing of this
          // answer is applied, and the restore runs again on what is stored now
          const owner = userIdOf(token);
          if (!token || (owner !== null && owner !== outcome.user.id)) {
            set({ isLoading: false });
            setTimeout(retry, 0);
            break;
          }
          if (canConnect(outcome.user)) connectSocket(token);
          set({ user: outcome.user, isAuthenticated: true, isLoading: false });
          break;
        }
        case 'no-session':
          // Nothing to restore — unless the store did not answer (a keyring
          // daemon still starting at login): then it is asked again shortly
          if (!outcome.storeAnswered && !get().isAuthenticated) scheduleRestoreRetry('store', retry);
          set({ isLoading: false });
          break;
        case 'refused':
          // The one case that ends the session (a refused renewal has
          // cleared the tokens already) — the session that was refused: a
          // different one another tab stored meanwhile is restored instead
          cancelRestoreRetry();
          if (clearSessionTokens(outcome.sessionToken) === 'replaced') {
            // The loading state stays up until that session's restore has settled
            restoreStoredSessionInstead(
              epoch,
              async () => {
                if (get().isAuthenticated) set({ isLoading: false });
                else await get().checkAuth();
              },
              () => set({ isLoading: false }),
            );
            break;
          }
          set({ isLoading: false });
          break;
        case 'failed':
          // A launch with no network, a server mid-restart, a deadline: the
          // tokens stay and the restore runs again on a back-off — the user
          // signs back in without a password the moment the server answers
          console.warn('[Auth] Session restore could not reach the server (tokens kept, retrying):', outcome.message);
          if (!get().isAuthenticated) scheduleRestoreRetry('server', retry, outcome.retryAfterMs ?? 0);
          set({ isLoading: false });
          break;
      }
    })().finally(() => {
      if (restoreInFlight === run) restoreInFlight = null;
    });
    restoreInFlight = run;
    return run;
  },

  clearError: () => set({ error: null }),

  uploadAvatar: async (file: File) => {
    // 1. Client-side resize + WebP conversion, FIRST: the presigned URL is
    // signed for the exact size of the bytes we will PUT
    const blob = await processImage(file);

    // 2. Get a presigned PUT URL for that size
    const { data: presignData } = await api.post('/uploads/presign/avatar', { fileSize: blob.size });
    const { uploadUrl, key } = presignData.data;

    // 3. Direct upload to S3 (the browser sets Content-Length from the blob)
    const uploadRes = await fetch(uploadUrl, {
      method: 'PUT',
      body: blob,
      headers: { 'Content-Type': ASSET_UPLOAD_CONTENT_TYPE },
    });
    if (!uploadRes.ok) {
      throw new Error(`S3 upload failed: ${uploadRes.status}`);
    }

    // 4. Confirm in DB (triggers old avatar cleanup + socket broadcast). The
    // server stores a verified copy under its own key and deletes the uploaded
    // one, so the key to show is the one it answers with: never the uploaded
    // key, which no longer exists. An answer without one changes nothing here.
    const { data: profileRes } = await api.patch('/users/me/profile', { avatarUrl: key });
    const storedKey: unknown = profileRes?.data?.avatarUrl;
    if (typeof storedKey !== 'string' || storedKey.length === 0) {
      throw new Error('The profile update answered without the stored avatar key');
    }

    // 5. Local state update + cross-store propagation
    const userId = get().user?.id;
    set((state) => ({
      user: state.user ? { ...state.user, avatarUrl: storedKey } : null,
    }));
    if (userId) {
      useServerStore.getState().updateMemberAvatar(userId, storedKey);
      useChatStore.getState().updateAuthorAvatar(userId, storedKey);
    }
  },

  updateProfile: async (fields) => {
    const { data } = await api.patch('/users/me/profile', fields);
    set((state) => ({ user: state.user ? { ...state.user, ...data.data } : null }));
  },

  forgotPassword: async (email) => {
    const { data } = await api.post('/auth/forgot-password', { email });
    return data.message;
  },

  resetPassword: async (token, password) => {
    const { data } = await api.post('/auth/reset-password', { token, password });
    return data.message;
  },

  changePassword: async (currentPassword, newPassword) => {
    // It stores a renewed pair: never while an account deletion of this
    // client is in flight (services/accountDeletion.ts)
    if (accountDeletionInFlight()) await accountDeletionSettled();
    return credentialChange(async (stillCurrent) => {
      const body: ChangePasswordRequest = { currentPassword, newPassword, rememberMe: isRemembered(), client: sessionClientHint() };
      const { data } = await api.post('/auth/change-password', body, credentialChangeRequest());
      // Store fresh tokens so the current session survives the tokenVersion bump
      storeCredentialChangePair(data.data, stillCurrent());
      return data.message;
    });
  },

  revokeOtherSessions: async (password) => {
    // as in changePassword
    if (accountDeletionInFlight()) await accountDeletionSettled();
    return credentialChange(async (stillCurrent) => {
      // The trusted-device token is of the version this moves away from: the
      // server re-issues it under the new one when it is sent and valid
      const sentTrustedDeviceToken = getTrustedDeviceToken();
      const body: RevokeOtherSessionsRequest = {
        password,
        rememberMe: isRemembered(),
        client: sessionClientHint(),
        ...(sentTrustedDeviceToken ? { trustedDeviceToken: sentTrustedDeviceToken } : {}),
      };
      const { data } = await api.post<{ success: boolean; data: RevokeOtherSessionsResponse }>(
        '/auth/sessions/revoke-others', body, credentialChangeRequest(),
      );
      const answer: Partial<RevokeOtherSessionsResponse> = data?.data ?? {};
      // Asked once, before anything of the answer is stored: storing the
      // pair makes the stored session the answer's own
      const current = stillCurrent();
      // The pair may be absent (a later server may end the others without
      // moving this device to a new one): only what came back is stored
      storeCredentialChangePair(answer, current);
      if (current) {
        if (typeof answer.trustedDeviceToken === 'string' && answer.trustedDeviceToken.length > 0) {
          setTrustedDeviceToken(answer.trustedDeviceToken);
        } else if (sentTrustedDeviceToken && getTrustedDeviceToken() === sentTrustedDeviceToken) {
          // Sent and not given back: dead after the version bump (and only
          // that one: another tab may have stored a new one meanwhile)
          clearTrustedDeviceToken();
        }
      }
      const revoked = typeof answer.revoked === 'number' && Number.isInteger(answer.revoked) && answer.revoked >= 0 ? answer.revoked : 0;
      return { revoked };
    });
  },

  deleteAccount: async (password, totpCode) => {
    const userId = get().user?.id;
    // From before the request goes out until the local clean-up below has
    // finished (or the request failed): the server's force:logout, and the
    // refusal of any other request, change the page only after that
    // (services/accountDeletion.ts). Nothing below reads a store logout()
    // resets: the account is the id read here.
    const endDeletion = beginAccountDeletion();
    // The session the deletion is sent from: in the browser build another
    // tab may sign in (as anyone) while the deletion runs, and that session
    // is not this cleanup's to wipe
    const sessionToken = getRefreshToken() ?? getAccessToken();
    try {
      // The long bound: the server does the whole deletion before it
      // answers, and the clean-up below runs only on that answer
      await api.delete('/auth/account', {
        data: { password, ...(totpCode ? { totpCode } : {}) },
        timeout: API_LONG_WORK_TIMEOUT_MS,
      });
      // The not-remembered tabs of the account, whichever session of it they
      // hold, keep a pair of their own that nothing here can reach: told
      // first, before this tab lets the vault go, so that none of them starts
      // on an account that is gone (a remembered session goes from the
      // storage every tab reads)
      announceSessionEnded(sessionToken, { accountWide: true });
      // The server has purged the account and disconnected its sockets; what
      // is left is this device's copy of it. Same cleanup as logout, plus the
      // E2E vault and its key, which logout deliberately keeps — every key
      // the vault pairs with is gone.
      get().logout({ tellServer: false, endingSession: sessionToken, accountEnded: true });
      // Never rejects: a part it could not remove is logged, and the account
      // is deleted either way
      const localE2EStateForgotten = userId ? forgetLocalE2EState(userId) : Promise.resolve();
      // The secure-channel pins pair with the same vanished account.
      if (userId) forgetSecurePins(userId);
      clearTrustedDeviceToken();
      await localE2EStateForgotten;
      // The trusted-device clear is written to the OS credential store over
      // IPC: persisted before anything changes the page
      await flushTokenStorage();
    } finally {
      endDeletion();
    }
  },

  acceptConsent: async (consent) => {
    await api.post('/auth/consent', consent);
    const user = get().user;
    if (!user) return;
    const updated = { ...user, consentRequired: false };
    set({ user: updated });
    const token = getAccessToken();
    if (token && canConnect(updated)) connectSocket(token);
  },

  resendVerification: async () => {
    // The long bound: the route waits for the mail to be handed over, and a
    // second request would replace the link the first mail carries
    await api.post('/auth/resend-verification', undefined, { timeout: API_LONG_WORK_TIMEOUT_MS });
  },

  setupTOTP: async () => {
    const { data } = await api.post('/auth/totp/setup');
    return data.data;
  },

  enableTOTP: async (code) => {
    const { data } = await api.post('/auth/totp/enable', { code });
    // Update local user state
    set((state) => ({ user: state.user ? { ...state.user, totpEnabled: true } : null }));
    return data.data.backupCodes;
  },

  disableTOTP: async (code) => {
    await api.post('/auth/totp/disable', { code });
    clearTrustedDeviceToken();
    set((state) => ({ user: state.user ? { ...state.user, totpEnabled: false } : null }));
  },
}));

// Secure-channel pins (utils/securePins.ts) follow the signed-in account. One
// subscription instead of a call per login path (password, TOTP, register,
// session restore): every path ends in `set({ user })`, synchronously, before
// any socket event or channel fetch can land — so no channel list is ever
// normalised against the wrong account (or none). Logout only deactivates;
// the pins stay for the same account's next login.
useAuthStore.subscribe((state, prev) => {
  const id = state.user?.id ?? null;
  if (id === (prev.user?.id ?? null)) return;
  if (id) activateSecurePins(id);
  else deactivateSecurePins();
});

// getE2EService serves only the signed-in account: work that held a user id
// across a logout gets E2EServiceDisposedError instead of a new service that
// would reopen (after a deletion, recreate) that account's vault.
// The first write into a vault, which makes it, asks for more: a session of
// that user still stored (another tab that ends it leaves this page's user on
// screen until its next request is refused).
registerE2ESessionUser(
  () => useAuthStore.getState().user?.id ?? null,
  (userId) => holdsStoredSessionOf(userId),
);
