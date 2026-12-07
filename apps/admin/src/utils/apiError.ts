import axios from 'axios';
import { isRequestTimeout } from '../services/apiTimeouts';

/**
 * What the administrator reads when a request got no answer within its bound.
 * The server may have finished a WRITE (a ban, a delete) before the line
 * dropped, so that sentence says to check before repeating it.
 */
export const REQUEST_TIMED_OUT_MESSAGE = 'The request took too long and may or may not have been applied. Check before repeating it.';
/** A timed-out READ changed nothing: the person simply tries again. */
export const READ_TIMED_OUT_MESSAGE = 'The request took too long. Try again.';

/**
 * The timeout sentence that is true for the failed request, by its method as
 * the error's own config records it (case-insensitive; no method is a GET).
 * An error with no config counts as a write: the careful sentence.
 */
export function timeoutMessage(err: unknown): string {
  const config = (err as { config?: { method?: unknown } } | null)?.config;
  if (config === undefined || config === null) return REQUEST_TIMED_OUT_MESSAGE;
  const method = typeof config.method === 'string' ? config.method.toLowerCase() : 'get';
  return method === 'get' || method === 'head' ? READ_TIMED_OUT_MESSAGE : REQUEST_TIMED_OUT_MESSAGE;
}

/**
 * The sentence for a failed action whose own wording is fixed: the timeout
 * sentence when the request got no answer in time, else the action's own.
 */
export function failureMessage(err: unknown, fallback: string): string {
  return isRequestTimeout(err) ? timeoutMessage(err) : fallback;
}

/** The timeout sentence, else the server's own error message when the response carried one, else the fallback. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  if (isRequestTimeout(err)) return timeoutMessage(err);
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { error?: unknown; message?: unknown } | undefined;
    if (typeof data?.error === 'string' && data.error) return data.error;
    if (typeof data?.message === 'string' && data.message) return data.message;
  }
  return fallback;
}

/** How many leading path segments of a request a log line may name. */
const LOGGED_PATH_SEGMENTS = 3;

/**
 * The first segments of a request's path: no query string, no fragment, and
 * no scheme or host should a caller ever pass a whole address.
 */
function routeOf(url: string): string {
  const path = url.split(/[?#]/)[0].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const segments = path.split('/').filter((s) => s !== '');
  return `/${segments.slice(0, LOGGED_PATH_SEGMENTS).join('/')}`;
}

/**
 * The only form of a failed request that may reach the console: the server's
 * error sentence, else the error's own message, else the value as text. Never
 * the error object itself: an axios error carries its request config, the
 * admin's `Authorization: Bearer` header included, and the console prints all
 * of it.
 */
export function logMessage(err: unknown): string {
  // A timeout logs axios's own text ("timeout of N ms exceeded", the bound),
  // the method and which route it was: the user's sentence would lose all
  // three. Of the path only its first three segments (`/admin/storage/files`,
  // `/admin/users/<id>`): what follows can be a stored file's key, which
  // holds the name its uploader chose. Never the query string, the body or
  // the headers.
  if (isRequestTimeout(err)) {
    const e = err as { message?: unknown; config?: { method?: unknown; url?: unknown } };
    const text = typeof e.message === 'string' && e.message ? e.message : 'timeout';
    const method = typeof e.config?.method === 'string' ? e.config.method.toUpperCase() : null;
    const route = typeof e.config?.url === 'string' ? routeOf(e.config.url) : null;
    return method && route ? `${text} (${method} ${route})` : text;
  }
  return apiErrorMessage(err, err instanceof Error ? err.message : String(err));
}

/** True when the request answered 404 (the target is gone, or hidden on purpose). */
export function isNotFound(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 404;
}
