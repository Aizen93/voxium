/**
 * How long a request of the API client waits for its answer. This module
 * imports nothing: the client, the stores and the tests read the same figures.
 *
 * Without a bound a request whose connection died silently (a laptop that
 * slept, a network that changed) never settles, and whatever waits on it (a
 * list that says loading, a button held while its action runs) waits for as
 * long as the page lives. The bounds are there to end such a request, and
 * each is chosen well above the time the server needs for the work when it is
 * going to answer:
 *
 * - A read (GET, HEAD) is asked again at no cost: one minute.
 * - Anything else: four minutes. A write can queue on the server behind a
 *   long transaction, which gets 60 seconds plus 10 for a connection and is
 *   tried again only after a deadlock; four minutes is above three of those.
 * - Work the server does whole before it answers, and whose length is the
 *   data's and not a budget's: ten minutes. Deleting an account (what this
 *   device removes afterwards, the encrypted vault and its key, is removed
 *   only on that answer), deleting a space or a channel (the delete runs over
 *   every message it holds), deleting a webhook (its history goes in batches
 *   first), and asking for the verification mail again (the route waits for
 *   the mail to be handed over to the relay: seconds as a rule, and a second
 *   request would replace the link the first mail carries).
 * - An attachment download has no bound: its time depends on the file and the
 *   link, and a large file on a slow link is not a dead request.
 *
 * A request that names its own `timeout` keeps it (the session restore, the
 * key-share calls, a credential change). The uploads to the object store do
 * not go through the API client and have none.
 */
export const API_READ_TIMEOUT_MS = 60_000;
export const API_WRITE_TIMEOUT_MS = 240_000;
export const API_LONG_WORK_TIMEOUT_MS = 600_000;
/** What axios reads as "no timeout": for a request whose length is the file's, not the server's. */
export const NO_REQUEST_TIMEOUT = 0;

/** The bound of a request that names none, by its method. */
export function defaultTimeoutFor(method: string | undefined): number {
  const m = (method ?? 'get').toLowerCase();
  return m === 'get' || m === 'head' ? API_READ_TIMEOUT_MS : API_WRITE_TIMEOUT_MS;
}

/**
 * Whether an error is the API client's own timeout: no answer arrived within
 * the request's bound. The client asks axios for a code of its own for that
 * (`ETIMEDOUT`): the code a timeout shares by default is also the one of a
 * request the browser ended by itself (an abort that is not the caller's
 * own). Read from the value's own fields, so the module stays free of
 * imports.
 */
export function isRequestTimeout(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { isAxiosError?: unknown; code?: unknown; response?: unknown };
  return e.isAxiosError === true && e.code === 'ETIMEDOUT' && e.response === undefined;
}
