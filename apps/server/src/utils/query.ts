import type { Request } from 'express';
import { BadRequestError } from './errors';

export type QueryContainer = Pick<Request, 'query'> | { query?: Record<string, unknown> };

export interface QueryIntOptions {
  defaultValue: number;
  min?: number;
  max?: number;
}

/**
 * Read an optional string query parameter from `req.query`.
 *
 * Returns `undefined` when absent, the string when a single string value is
 * present, and throws `BadRequestError` when the parameter is repeated
 * (array), nested/object-valued (including bracket notation under Express 5's
 * simple query parser), or otherwise non-string.
 */
export function queryString(req: QueryContainer, name: string): string | undefined {
  const query = req.query as Record<string, unknown> | undefined;
  if (!query || typeof query !== 'object') {
    return undefined;
  }

  // Express 5 defaults to the 'simple' query parser (node:querystring), which
  // leaves bracketed array/nested params like `?search[]=a` or `?search[k]=v`
  // as literal keys rather than arrays or objects.
  const bracketPrefix = `${name}[`;
  for (const key of Object.keys(query)) {
    if (key.startsWith(bracketPrefix) && key.includes(']')) {
      throw new BadRequestError(`Invalid ${name} parameter`);
    }
  }

  if (!Object.prototype.hasOwnProperty.call(query, name)) {
    return undefined;
  }

  const value = query[name];
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === 'string') {
    return value;
  }

  throw new BadRequestError(`Invalid ${name} parameter`);
}

/**
 * Read an optional integer query parameter from `req.query`.
 *
 * Rejects repeated, nested, or non-string query values with `BadRequestError`,
 * while preserving fallback and clamping behaviour for absent, non-numeric, or
 * out-of-range string values.
 */
export function queryInt(
  req: QueryContainer,
  name: string,
  { defaultValue, min, max }: QueryIntOptions,
): number {
  const raw = queryString(req, name);
  const parsed = raw !== undefined ? parseInt(raw, 10) : NaN;
  let value = parsed || defaultValue;
  if (min !== undefined) value = Math.max(min, value);
  if (max !== undefined) value = Math.min(max, value);
  return value;
}
