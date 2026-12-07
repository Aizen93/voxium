/**
 * How long a request of the admin API client waits for its answer. This
 * module imports nothing: the client, the stores and the tests read the same
 * figures. (The desktop app has a module of the same shape with figures of
 * its own; the two apps do not import each other.)
 *
 * Without a bound a request whose connection died silently (a network that
 * dropped, a server that stopped answering) never settles, and whatever waits
 * on it (a spinner, a confirm dialog held "in flight") waits for as long as
 * the page lives. Each bound is chosen well above the time the server needs
 * when it is going to answer:
 *
 * - A read (GET, HEAD) is asked again at no cost: one minute.
 * - Anything else: four minutes. A write can queue on the server behind a
 *   long transaction, which gets 60 seconds plus 10 for a connection and is
 *   tried again only after a deadlock; four minutes is above three of those.
 * - Work the server does whole before it answers and whose length is the
 *   data's, not a budget's: ten minutes. The dashboard's reads that count
 *   or aggregate messages (the statistics, the top spaces, the space list
 *   over the whole table; the messages per hour over up to a week's
 *   traffic), which had no bound before and can pass a minute on a large
 *   installation (a retry would time out again). Deleting an account or a
 *   space (the delete runs over every message it holds), deleting a webhook
 *   with its history, the four whole-table exports, the storage listings
 *   (they list the whole bucket), a manual run of the orphan clean-up or
 *   the registration hygiene sweep (batches over the whole table or
 *   bucket).
 *   Each call site names this bound itself and says why.
 *
 * A request that names its own `timeout` keeps it (the sign-in steps).
 */
export const API_READ_TIMEOUT_MS = 60_000;
export const API_WRITE_TIMEOUT_MS = 240_000;
export const API_LONG_WORK_TIMEOUT_MS = 600_000;

/** The bound of a request that names none, by its method. */
export function defaultTimeoutFor(method: string | undefined): number {
  const m = (method ?? 'get').toLowerCase();
  return m === 'get' || m === 'head' ? API_READ_TIMEOUT_MS : API_WRITE_TIMEOUT_MS;
}

/**
 * Whether an error is the API client's own timeout: no answer arrived within
 * the request's bound. The client asks axios for a code of its own for that
 * (`ETIMEDOUT`): the code a timeout shares by default is also the one of a
 * request the browser ended by itself. Read from the value's own fields, so
 * the module stays free of imports.
 */
export function isRequestTimeout(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { isAxiosError?: unknown; code?: unknown; response?: unknown };
  return e.isAxiosError === true && e.code === 'ETIMEDOUT' && e.response === undefined;
}
