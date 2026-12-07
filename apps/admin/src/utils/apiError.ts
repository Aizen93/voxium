import axios from 'axios';
import { isRequestTimeout } from '../services/apiTimeouts';

/**
 * What the administrator reads when a request got no answer within its bound.
 * The server may have finished the work (a ban, a delete) before the line
 * dropped, so the sentence says to check before repeating it.
 */
export const REQUEST_TIMED_OUT_MESSAGE = 'The request took too long and may or may not have been applied. Check before repeating it.';

/**
 * The sentence for a failed action whose own wording is fixed: the timeout
 * sentence when the request got no answer in time, else the action's own.
 */
export function failureMessage(err: unknown, fallback: string): string {
  return isRequestTimeout(err) ? REQUEST_TIMED_OUT_MESSAGE : fallback;
}

/** The timeout sentence, else the server's own error message when the response carried one, else the fallback. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  if (isRequestTimeout(err)) return REQUEST_TIMED_OUT_MESSAGE;
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { error?: unknown; message?: unknown } | undefined;
    if (typeof data?.error === 'string' && data.error) return data.error;
    if (typeof data?.message === 'string' && data.message) return data.message;
  }
  return fallback;
}

/**
 * The only form of a failed request that may reach the console: the server's
 * error sentence, else the error's own message, else the value as text. Never
 * the error object itself: an axios error carries its request config, the
 * admin's `Authorization: Bearer` header included, and the console prints all
 * of it.
 */
export function logMessage(err: unknown): string {
  return apiErrorMessage(err, err instanceof Error ? err.message : String(err));
}

/** True when the request answered 404 (the target is gone, or hidden on purpose). */
export function isNotFound(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 404;
}
