// The end of an account's E2E session, as the rest of the app sees it.
//
// A module of its own, with no imports: callers that only need to recognise
// "the session ended under me" (the display layer, the voice key chain) must
// not pull in the service, and tests that mock the service keep this one real.

/**
 * Did this work stop because the session it belonged to ended? A dispose
 * (logout, account switch, account deletion) fails what was still running
 * with E2EServiceDisposedError, or E2EVaultClosedError from the vault. That
 * is an ending, not a fault: callers settle quietly instead of reporting it.
 * So is a page giving its vault up to another tab (vaultOwnership.ts): the
 * vault refuses it with E2EVaultFencedError, or E2EVaultNotOwnedError for a
 * page that does not own it, and its service ends as if it had been disposed.
 * Matched by name, so a copy of any of these classes from another module
 * instance still counts.
 */
const SESSION_ENDINGS = new Set([
  'E2EServiceDisposedError',
  'E2EVaultClosedError',
  'E2EVaultFencedError',
  'E2EVaultNotOwnedError',
]);

export function isE2ESessionEnded(err: unknown): boolean {
  return err instanceof Error && SESSION_ENDINGS.has(err.name);
}

let sessionUser: (() => string | null) | null = null;
let sessionStored: ((userId: string) => boolean) | null = null;

/**
 * Who is signed in, as getE2EService asks it. authStore registers its user
 * here (it imports the E2E service, so the service cannot import it back),
 * and whether a session of that user is still stored (holdsE2ESessionOf);
 * `null` unregisters both.
 */
export function registerE2ESessionUser(source: (() => string | null) | null, stored: ((userId: string) => boolean) | null = null): void {
  sessionUser = source;
  sessionStored = source ? stored : null;
}

/** The signed-in user's id, null when signed out, undefined when nothing registered a source. */
export function currentE2ESessionUser(): string | null | undefined {
  return sessionUser ? sessionUser() : undefined;
}

/**
 * Does this page still hold a session of `userId`? Asked before the page
 * writes into that account's vault for the first time, which makes the vault
 * when there is none. The signed-in user alone does not answer it: when
 * another tab ends the session (a sign-out, an account deletion), this page
 * goes on showing its user until a request of its own is refused, while the
 * stored session is gone at once. True when nothing registered a source (a
 * page outside the app), and when the stored session cannot be read: the
 * signed-in user then answers alone, and nobody is kept out of their vault
 * by a check that could not be made.
 */
export function holdsE2ESessionOf(userId: string): boolean {
  const signedIn = currentE2ESessionUser();
  if (signedIn === undefined) return true;
  if (signedIn !== userId) return false;
  if (!sessionStored) return true;
  try {
    return sessionStored(userId);
  } catch (err) {
    console.warn('e2e: the stored session could not be read before claiming the vault:', err instanceof Error ? err.message : err);
    return true;
  }
}
