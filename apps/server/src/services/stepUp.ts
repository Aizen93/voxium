import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import type { Request, Response } from 'express';
import { FRESH_SIGN_IN_PROOF_SECONDS } from '@voxium/shared';
import type { E2EDeviceRevokeRequest, E2EKeyChangeProof, RevokeSessionRequest } from '@voxium/shared';
import { prisma } from '../utils/prisma';
import type { Prisma } from '../generated/prisma/client';
import { PasswordStepUpError, UnauthorizedError } from '../utils/errors';
import { isRecentCredentialSession } from '../utils/sessionStore';
import { STEP_UP_REFUSED_LOCAL, chargePasswordStepUp, refundPasswordStepUp } from '../middleware/rateLimiter';
import { describeCaughtErrorWithStack } from '../utils/loggableError';

/*
 * What a signed-in session must show before an action a session alone may
 * not take: the account password (the two session sign-outs, the password
 * change, the removal of a device), or, for the registration of a device and
 * for a change of the account's key or of its backups, a sign-in with the
 * account's credentials made minutes ago. One implementation for every route
 * that asks (routes/auth.ts, routes/e2e.ts).
 *
 * The password is checked before anything that depends on the request's
 * other parameters (a session id, a device id), with the hash work done on
 * every branch, so neither the answer nor its time says whether the thing
 * named exists. A wrong password is PasswordStepUpError, the one outcome the
 * step-up bucket (rateLimitPasswordStepUp, keyed by account AND session)
 * keeps charged.
 */

// Timing-equalization hash for an account that is gone (and, in
// authService, for a sign-in to an unknown e-mail): skipping bcrypt when the
// user doesn't exist makes the response measurably faster. Generated EAGERLY
// at module load with the same cost factor as real password hashes: lazy
// init would make the first such request pay hash+compare (2× a real
// check's cost), itself a one-request timing signal.
let timingEqualizerHash: string | null = null;
const timingEqualizerReady = bcrypt.hash(crypto.randomBytes(16).toString('hex'), 12)
  .then((hash) => { timingEqualizerHash = hash; })
  .catch((err) => console.warn('[Auth] Timing-equalizer hash init failed (will retry lazily):', describeCaughtErrorWithStack(err)));

export async function getTimingEqualizerHash(): Promise<string> {
  if (!timingEqualizerHash) {
    await timingEqualizerReady;
    if (!timingEqualizerHash) {
      timingEqualizerHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 12);
    }
  }
  return timingEqualizerHash;
}

/**
 * The account password, checked: the hash work is done on every branch (an
 * account gone since the caller was admitted is compared against the
 * equalizer hash, then 401 'User not found'). A wrong password is
 * PasswordStepUpError (400 'Password is incorrect').
 */
export async function requireAccountPassword(userId: string, password: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } });
  const valid = await bcrypt.compare(password, user ? user.password : await getTimingEqualizerHash());
  if (!user) throw new UnauthorizedError('User not found');
  if (!valid) throw new PasswordStepUpError();
}

/** The answer to a body whose password is missing, empty or not a string. */
function answerPasswordRequired(res: Response): void {
  res.status(400).json({ success: false, error: 'Password is required' });
}

/**
 * The bodies read here name the password alike (RevokeSessionRequest,
 * RevokeOtherSessionsRequest, E2EDeviceRevokeRequest, E2EDeviceRegistration,
 * E2EMasterKeyPublication, E2EKeyBackupWrite, E2EKeyChangeProof): the field's
 * name from the shared contract, its value unchecked.
 */
type PasswordBody = Partial<Record<
  keyof RevokeSessionRequest & keyof E2EDeviceRevokeRequest & keyof E2EKeyChangeProof, unknown
>>;

/** The `password` field of a body as it arrives, never trusted for its type. */
function passwordField(req: Request): unknown {
  return (req.body as PasswordBody | undefined)?.password;
}

/**
 * The step-up password of a body that must carry one (the two session
 * sign-outs, the device revoke), or null after the 400 was sent.
 */
export function stepUpPassword(req: Request, res: Response): string | null {
  const password = passwordField(req);
  if (typeof password !== 'string' || password.length === 0) {
    answerPasswordRequired(res);
    return null;
  }
  return password;
}

/**
 * The password of a body where it is optional (the device registration, the
 * publication of the account's key, the writes and deletes of its backups):
 * undefined when absent (missing or null), the string when it is a non-empty
 * one, null after the 400 was sent for anything else (an empty string asks
 * for a check of nothing).
 */
export function optionalStepUpPassword(req: Request, res: Response): string | undefined | null {
  const password = passwordField(req);
  if (password === undefined || password === null) return undefined;
  if (typeof password !== 'string' || password.length === 0) {
    answerPasswordRequired(res);
    return null;
  }
  return password;
}

/**
 * A wrong account password keeps its charge on the step-up bucket
 * (rateLimitPasswordStepUp, shared by the two sign-outs, the password change
 * and the device revoke); every other outcome is given back.
 */
export function noteStepUp(res: Response, err: unknown): void {
  if (err instanceof PasswordStepUpError) res.locals[STEP_UP_REFUSED_LOCAL] = true;
}

/**
 * The account password checked inside a handler, for a route where it is
 * optional (the device registration, the publication of the account's key,
 * the writes and deletes of its backups): one point of the step-up bucket
 * (the same bucket and key as
 * rateLimitPasswordStepUp) is taken before the check and given back unless
 * the password was wrong. Charged here rather than by a middleware because a
 * request without a password must never touch the bucket, and given back
 * here rather than when the response finishes because a request whose
 * client went away never finishes. A refusal of the bucket is its 429
 * (TooManyRequestsError), before any hash work.
 */
export async function checkStepUpPasswordInHandler(req: Request, password: string): Promise<void> {
  const charged = await chargePasswordStepUp(req);
  try {
    await requireAccountPassword(req.user!.userId, password);
  } catch (err) {
    if (charged && !(err instanceof PasswordStepUpError)) await refundPasswordStepUp(req);
    throw err;
  }
  if (charged) await refundPasswordStepUp(req);
}

/**
 * Whether the caller's session was opened by a sign-in with the account's
 * credentials at most FRESH_SIGN_IN_PROOF_SECONDS ago, on the database's
 * clock (isRecentCredentialSession holds each condition). A token that names
 * no session (issued before sessions) proves nothing, and nothing is read for
 * it. A statement that fails throws, and the request is a 500: never proven,
 * never not proven.
 */
export async function signedInRecently(userId: string, sid: string | undefined): Promise<boolean> {
  if (sid === undefined) return false;
  return isRecentCredentialSession(prisma, sid, userId, FRESH_SIGN_IN_PROOF_SECONDS);
}

/**
 * The proof of a change a session alone may not make (a device added or
 * given new keys, the account's key replaced, a backup replaced or deleted),
 * asserted again INSIDE its transaction once the account row is locked, on
 * each attempt: the proof read before the transaction is only the early
 * answer. A password proved the account as the caller's token was admitted:
 * a password change, a reset or a ban since then moved the account's token
 * version, and the request is then the one of a session that has ended (401
 * 'Session invalidated', what the next request of that session is answered).
 * A recent sign-in is read again on the transaction's client (the statement
 * holds the token version too): no longer true, the request is refused as
 * one without proof, with the route's own refusal (`refuse`).
 */
export async function assertCredentialProofHolds(
  tx: Prisma.TransactionClient,
  proof: { userId: string; sid: string | undefined; admittedVersion: number; byPassword: boolean },
  refuse: () => Error,
): Promise<void> {
  if (proof.byPassword) {
    const account = await tx.user.findUnique({ where: { id: proof.userId }, select: { tokenVersion: true } });
    if (!account) throw new UnauthorizedError('User not found');
    if (account.tokenVersion !== proof.admittedVersion) throw new UnauthorizedError('Session invalidated');
    return;
  }
  const recent = proof.sid !== undefined
    && await isRecentCredentialSession(tx, proof.sid, proof.userId, FRESH_SIGN_IN_PROOF_SECONDS);
  if (!recent) throw refuse();
}
