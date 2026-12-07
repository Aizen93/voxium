import {
  DEVICE_PASSWORD_REQUIRED_MESSAGE, KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE, SESSION_NOT_FOUND_MESSAGE,
  STEP_UP_PASSWORD_INCORRECT_MESSAGE,
} from '@voxium/shared';

export class AppError extends Error {
  public statusCode: number;
  public isOperational: boolean;

  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = true;
    // The prototype of the class being constructed, not AppError's: pinned
    // to AppError.prototype, every subclass instance WAS an AppError only,
    // and `err instanceof ForbiddenError` never matched anywhere (the two
    // catch blocks that asked fell through to their generic answer)
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string) {
    super(`${resource} not found`, 404);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized') {
    super(message, 401);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden') {
    super(message, 403);
  }
}

export class BadRequestError extends AppError {
  constructor(message: string) {
    super(message, 400);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 409);
  }
}

/**
 * 409 carrying the spaces an account must transfer or delete before it can
 * be deleted: the self-service DELETE /auth/account answers it with
 * `data.ownedServers`, which the client's owned-spaces dialog lists. Thrown
 * by the route's own check and by the account deletion itself when a
 * transfer to the account committed after that check.
 */
export class OwnedServersError extends ConflictError {
  constructor(public readonly servers: Array<{ id: string; name: string }>) {
    super('Transfer or delete the servers you own before deleting your account');
    this.name = 'OwnedServersError';
  }
}

/**
 * 409 of a device registration refused because the account already holds the
 * most devices it may (PUT /e2e/devices): told apart from every other 409 so
 * that the registration's hourly bucket gives its point back for this
 * outcome, which wrote nothing. The message is the sentence the route's
 * clients match, passed in by the route.
 */
export class DeviceLimitError extends ConflictError {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceLimitError';
  }
}

/**
 * 403 of a device registration that would add a device, or give one new
 * identity keys, from a session that proves neither the account password nor
 * a recent sign-in (PUT /e2e/devices): told apart from every other 403 so
 * that the registration's hourly bucket gives its point back for this
 * outcome, which wrote nothing (a client sends it again at every start).
 */
export class DevicePasswordRequiredError extends ForbiddenError {
  constructor() {
    super(DEVICE_PASSWORD_REQUIRED_MESSAGE);
    this.name = 'DevicePasswordRequiredError';
  }
}

/**
 * 403 of a request that would replace the account's published key, or
 * replace or delete its key backup or its message-key backups, from a
 * session that proves neither the account password nor a recent sign-in
 * (PUT /e2e/master-key, PUT and DELETE /e2e/backup, DELETE
 * /e2e/message-keys). Nothing is written.
 */
export class KeyChangePasswordRequiredError extends ForbiddenError {
  constructor() {
    super(KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE);
    this.name = 'KeyChangePasswordRequiredError';
  }
}

/**
 * 400 for a wrong account password typed from a signed-in session (the two
 * session sign-outs, the password change, the two device routes, and the
 * routes that replace the account's key or change its backups): told apart
 * from every other 400 so that their shared bucket keeps the charge for this
 * outcome alone. The message is the sentence the routes' clients map.
 */
export class PasswordStepUpError extends BadRequestError {
  constructor(message: string = STEP_UP_PASSWORD_INCORRECT_MESSAGE) {
    super(message);
    this.name = 'PasswordStepUpError';
  }
}

/**
 * 404 of a per-session sign-out (DELETE /auth/sessions/:sessionId): an
 * unknown session id, another account's and one no session can carry all
 * answer SESSION_NOT_FOUND_MESSAGE, the sentence clients map.
 */
export class SessionNotFoundError extends AppError {
  constructor() {
    super(SESSION_NOT_FOUND_MESSAGE, 404);
    this.name = 'SessionNotFoundError';
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(message: string) {
    super(message, 415);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(public readonly retryAfterSeconds: number | null = null, message = 'Too many requests. Please try again later.') {
    super(message, 429);
  }
}

/** The server cannot serve this request as configured (e.g. a missing encryption key). */
export class ServiceUnavailableError extends AppError {
  constructor(message: string) {
    super(message, 503);
  }
}

/** Prisma's error code (`P2025`, `P2003`, ...) when the error carries one. */
export function prismaErrorCode(err: unknown): string | undefined {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/**
 * A write on a space member that is gone by the time it runs: no member row
 * to update (P2025), or a new member_roles row's key to the membership
 * refused (P2003 on member_roles_user_id_server_id_fkey). Thrown as the 404
 * of the missing `entity` (the route's own answer for a missing membership,
 * 'Member' unless the route names another); anything else is thrown as it is.
 */
export function memberGoneAsNotFound(err: unknown, entity = 'Member'): never {
  if (prismaErrorCode(err) === 'P2025' || violatesForeignKey(err, 'member_roles_user_id_server_id_fkey')) {
    throw new NotFoundError(entity);
  }
  throw err;
}

/**
 * A foreign-key violation (P2003) on `constraint`, as the driver names it
 * (the adapter's constraint index, or the message that quotes it).
 */
export function violatesForeignKey(err: unknown, constraint: string): boolean {
  const e = err as {
    code?: unknown;
    message?: unknown;
    meta?: { constraint?: unknown; field_name?: unknown; driverAdapterError?: { cause?: { constraint?: { index?: unknown } } } };
  } | null;
  if (e?.code !== 'P2003') return false;
  const named = [e.message, e.meta?.constraint, e.meta?.field_name, e.meta?.driverAdapterError?.cause?.constraint?.index];
  return named.some((v) => typeof v === 'string' && v.includes(constraint));
}

/**
 * A unique violation (P2002) of the index `index` names (that name exactly,
 * or any name the predicate accepts), as the driver names the index: the pg
 * adapter's `meta.driverAdapterError.cause.constraint.index`, or `meta.target`
 * when it is a string. A violation of any other index is not one.
 */
export function violatesUniqueIndex(err: unknown, index: string | ((name: string) => boolean)): boolean {
  const e = err as {
    code?: unknown;
    meta?: { target?: unknown; driverAdapterError?: { cause?: { constraint?: { index?: unknown } } } };
  } | null;
  if (e?.code !== 'P2002') return false;
  const matches = typeof index === 'string' ? (name: string) => name === index : index;
  const named = [e.meta?.driverAdapterError?.cause?.constraint?.index, e.meta?.target];
  return named.some((v) => typeof v === 'string' && matches(v));
}

/** Parse a date string query parameter, throwing BadRequestError if invalid. */
export function parseDateParam(value: string, name = 'date'): Date {
  const date = new Date(value);
  if (isNaN(date.getTime())) throw new BadRequestError(`Invalid ${name} parameter`);
  return date;
}
