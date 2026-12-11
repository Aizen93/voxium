import net from 'node:net';
import { createHash, createHmac } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { OPAQUE_ID_RE } from '@voxium/shared';
import type { Request, Response, NextFunction } from 'express';
import { RateLimiterRedis, RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { getRedis, getRedisPubSub, getRedisConfigSub } from '../utils/redis';
import { hasAccessTokenShape } from '../utils/tokenShapes';
import { describeCaughtError, describeCaughtErrorWithStack } from '../utils/loggableError';
import { TooManyRequestsError } from '../utils/errors';

// ─── Rate limit configuration registry ──────────────────────────────────────

export interface RateLimitConfig {
  points: number;
  duration: number;
  blockDuration: number;
}

interface RateLimitDef extends RateLimitConfig {
  keyPrefix: string;
  /** What the bucket is keyed on: a client address, the /24 or /48 it sits
   *  in, a user, the account a sign-in is FOR (before anyone is
   *  authenticated), a mailbox (the canonical address mail is sent to), an
   *  e-mail domain, or (incoming webhooks) a webhook id that has already
   *  passed token validation. Shown as a badge in the admin table. */
  keyType: 'ip' | 'subnet' | 'userId' | 'account' | 'inbox' | 'domain' | 'webhook';
  label: string;
}

// Every `keyType: 'ip'` bucket is SHARED by everyone behind one address: an
// office or school NAT, a carrier-grade NAT, a campus VPN — and, behind a
// reverse proxy the process does not trust, the whole platform (app.ts warns
// when that happens). A per-IP budget is therefore sized for a GROUP of real
// users doing the thing, not for one; the per-user buckets below bound what
// one account can do, and the expensive unauthenticated paths (sign-in,
// registration, mail) carry their own tight buckets that count FAILURES.
const DEFAULTS: Record<string, RateLimitDef> = {
  // Sign-in: three buckets, all counting FAILED attempts only (a 2xx refunds
  // the point, `refundOnSuccess`; so does a 429 from a later bucket, which
  // never reached the password check). Per address: 20 failures a minute,
  // then a 5-minute block — a credential-stuffing source, not a NAT where
  // several people sign in within the same minute (5 of ANY attempt used to
  // lock a whole office out for five minutes, and the TOTP step shared the
  // bucket). Per network (`loginSubnet`): the same, per /24 or /48, so a
  // stuffing source rotating inside its range — every routed IPv6 /64 is
  // free — is bounded too. Per account (`loginAccount`): below.
  login:          { keyPrefix: 'rl:login',    points: 20,  duration: 60,  blockDuration: 300, keyType: 'ip',     label: 'Login (failures per IP)' },
  loginSubnet:    { keyPrefix: 'rl:loginnet', points: 60,  duration: 60,  blockDuration: 0,   keyType: 'subnet',     label: 'Login (failures per subnet)' },
  // The per-account bound on guessing. Two key shapes behind one row:
  //  - the PASSWORD step is keyed on the account AND the caller's network
  //    (`e:<hmac of the lowercased, trimmed e-mail>|<subnet>`): ten wrong
  //    passwords at one account from one /24 or /48 in a quarter hour, then
  //    that network waits. Not per account alone, on purpose: a bucket any
  //    address can fill is a lock anyone can hold on anyone's account for
  //    five requests a quarter hour, with nothing but the e-mail — a griefing
  //    tool against moderators. Guessing from MANY networks stays bounded by
  //    the per-address and per-subnet failure buckets and by bcrypt itself,
  //    as it was before this row existed.
  //  - the TOTP step is keyed on the account alone (`t:<userId>`), read from
  //    a challenge token whose SIGNATURE verifies (an unsigned read let a
  //    forged payload pick any victim's bucket): reaching it takes the
  //    password, and a 6-digit code must not be walkable from many addresses
  //    by whoever has it — ten guesses a quarter hour per account, whatever
  //    the address.
  // No block: the window is the wait, and it ends on its own.
  loginAccount:   { keyPrefix: 'rl:loginacct', points: 10, duration: 900, blockDuration: 0,   keyType: 'account', label: 'Login (failures per account)' },
  // Short-window registration burst per address. The 10-minute block it used
  // to carry locked a household or a small team signing up together out of
  // registration for the rest of their session; the daily budgets and the
  // proof of work are the real bound, this only flattens a burst.
  register:       { keyPrefix: 'rl:register', points: 5,   duration: 60,  blockDuration: 120, keyType: 'ip',     label: 'Register' },
  // Long-window registration counters: the short window above misses slow
  // drips entirely (one signup every 45 minutes is 32/day and never trips
  // 3/min). Per-IP catches a patient single address; per-/24 catches rotation
  // inside a range. Sized so no household hits them and a shared office NAT
  // barely can (5 signups from one machine in a DAY is not organic).
  //
  // Charged atomically by `chargeRegistrationBudgets` and REFUNDED unless the
  // request actually created an account — see that function for why a read-then-
  // consume-later split loses the bound entirely. As plain consuming middleware
  // they charged every 400: a user who hit taken-username → taken-email →
  // expired challenge burned 3 of 5 daily points, and 20 throwaway POSTs from
  // any address in a target org's /24 locked that whole range out for a day.
  // The cheap attempt buckets below are what bound garbage instead — one per
  // address, one per range, neither ever refunded.
  registerDaily:  { keyPrefix: 'rl:regday',   points: 5,   duration: 86400, blockDuration: 0, keyType: 'ip',     label: 'Register (daily per IP)' },
  registerSubnet: { keyPrefix: 'rl:regnet',   points: 20,  duration: 86400, blockDuration: 0, keyType: 'subnet',     label: 'Register (daily per subnet)' },
  // Attempts — successful or not — per IP per day. This is the bucket that
  // bounds username/email enumeration now that the two above only count
  // successes. Deliberately cheap and generous: a fumbling real user has
  // plenty of headroom, while a prober gets 30 probes a day per address.
  registerAttempt:{ keyPrefix: 'rl:regatt',   points: 30,  duration: 86400, blockDuration: 0, keyType: 'ip',     label: 'Register (daily attempts per IP)' },
  // The same bound, per RANGE — and the one that actually holds. Per-address is
  // no bound at all against an attacker who has a /24, or any routed IPv6 /64:
  // 254 x 30 is 7,620 confirmed probes a day, and v6 rotation is free. Since a
  // 409 on a random username means the EMAIL exists, registration is an
  // account-existence oracle, and before the daily budgets started refunding
  // failures it was capped at 20 probes per /24 per day.
  //
  // 300 rather than 20: this must never re-create the availability bug the
  // refund fixed. A NAT'd office shares one or two addresses, so `registerAttempt`
  // binds there long before this does, and 300 signup ATTEMPTS a day out of one
  // /24 or /48 is already far past organic. It is a `rl:` bucket like the rest,
  // so the admin rate-limit API can raise it for a genuinely large shared range
  // without a deploy.
  registerAttemptSubnet:
                  { keyPrefix: 'rl:regattnet', points: 300, duration: 86400, blockDuration: 0, keyType: 'subnet',    label: 'Register (daily attempts per subnet)' },
  // Verify-first registration: code submissions and resends per address. The
  // per-pending-registration attempt cap (SIGNUP.MAX_CODE_ATTEMPTS) lives in the
  // database; these bound one source across many pending ids.
  registerComplete: { keyPrefix: 'rl:regdone', points: 30, duration: 900, blockDuration: 0, keyType: 'ip',     label: 'Register: submit code (per IP)' },
  registerResend:   { keyPrefix: 'rl:regrsnd', points: 10, duration: 900, blockDuration: 0, keyType: 'ip',     label: 'Register: resend code (per IP)' },
  // Challenge minting is stateless (HMAC) so it is cheap to serve, but a
  // limit keeps a hostile client from turning the endpoint into a hash-mint
  // treadmill. Generous: a legit flow needs exactly one per registration.
  powChallenge:   { keyPrefix: 'rl:powchal',  points: 30,  duration: 60,  blockDuration: 0,   keyType: 'ip',     label: 'Registration Challenge' },
  // Novel-domain budget: keyed by EMAIL DOMAIN (major consumer providers are
  // exempt in the service). NOT used as route middleware — charged by the
  // completion of a sign-up whose code is right, right before the account is
  // created, and REFUNDED when no account comes of it (signupService), so
  // garbage attempts cannot burn a legitimate small-org domain's budget and
  // lock its employees out.
  registerDomain: { keyPrefix: 'rl:regdom',   points: 10,  duration: 86400, blockDuration: 0, keyType: 'domain',     label: 'Register (daily per email domain)' },
  // Per-INBOX daily mail caps, keyed on the CANONICAL address. The per-IP and
  // per-user limiters bound the burst rate; these bound how much mail one real
  // mailbox can be made to receive in a day no matter which account, address
  // spelling, IP or cadence asks — we must never become a drip harasser of
  // whoever really owns an address. blockDuration MUST stay 0: a block would
  // push the window past 24h. Consumed via `consumeMailCap`, not middleware —
  // the key is an email, not a request property.
  verifyMail:     { keyPrefix: 'rl:vfymail',  points: 5,   duration: 86400, blockDuration: 0, keyType: 'inbox',     label: 'Verification mail (daily per inbox)' },
  resetMail:      { keyPrefix: 'rl:rstmail',  points: 5,   duration: 86400, blockDuration: 0, keyType: 'inbox',     label: 'Password-reset mail (daily per inbox)' },
  forgotPassword: { keyPrefix: 'rl:forgot',   points: 3,   duration: 900, blockDuration: 0,   keyType: 'ip',     label: 'Forgot Password' },
  resetPassword:  { keyPrefix: 'rl:reset',    points: 5,   duration: 900, blockDuration: 0,   keyType: 'ip',     label: 'Reset Password' },
  // One refresh per client per access-token life (15 min), plus one at every
  // launch and every reconnect — and every client behind the NAT launches at
  // nine o'clock. 10 a minute per address answered the eleventh launch with a
  // 429 and, before the restore kept its tokens, signed that user out. The
  // handler is a signature check and one indexed query; a refresh JWT cannot
  // be guessed at any rate the limiter would matter for.
  refresh:        { keyPrefix: 'rl:refresh',  points: 60,  duration: 60,  blockDuration: 0,   keyType: 'ip',     label: 'Token Refresh' },
  // A sign-out that ends the session on the server (POST /auth/logout, the
  // refresh token in the body). Sized like `refresh`, for everyone behind one
  // address signing out at the end of the day, and no block: the handler is a
  // signature check and at most one indexed delete, and a refresh token
  // cannot be guessed at any rate the limiter would matter for.
  logout:         { keyPrefix: 'rl:logout',   points: 60,  duration: 60,  blockDuration: 0,   keyType: 'ip',     label: 'Sign-out' },
  changePassword: { keyPrefix: 'rl:chgpwd',   points: 5,   duration: 60,  blockDuration: 300, keyType: 'ip',     label: 'Change Password' },
  // The account's own sign-in sessions (GET /auth/sessions): a settings page
  // opened and refreshed. A bucket of its own, so reading never spends the
  // step-up's below. Per account AND session (byUserSession), no block.
  sessionsRead:   { keyPrefix: 'rl:sessread', points: 30,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Sign-in sessions: list (per session)' },
  // A wrong account password typed from a signed-in session: the two session
  // sign-outs (DELETE /auth/sessions/:sessionId, POST
  // /auth/sessions/revoke-others) and the password change (POST
  // /auth/change-password) share this one bucket (the name and the key
  // prefix are historical: an administrator may have tuned them). Per
  // account AND session (byUserSession): charged before the check and given
  // back unless the password was wrong, so it counts wrong passwords only.
  // 5 in 15 minutes, then the three routes answer 429 for 15 minutes to that
  // session (signing in is not affected). Never the account alone: a bucket
  // any one session can fill is a lock that session holds on every other
  // session of the account. The device routes and the routes that replace the
  // account's key or change its backups (routes/e2e.ts) charge it too, the
  // registration and those three inside the handler and only when the body
  // carries a password.
  sessionRevoke:  { keyPrefix: 'rl:sessrvk',  points: 5,   duration: 900, blockDuration: 900, keyType: 'userId', label: 'Wrong account passwords from a session: sign-outs, password change, device and account key changes (per session)' },
  consent:        { keyPrefix: 'rl:consent',  points: 10,  duration: 60,  blockDuration: 0,   keyType: 'userId',   label: 'Accept legal documents' },
  deleteAccount:  { keyPrefix: 'rl:delacct',  points: 5,   duration: 900, blockDuration: 900, keyType: 'userId', label: 'Delete own account' },
  totp:           { keyPrefix: 'rl:totp',     points: 10,  duration: 60,  blockDuration: 300, keyType: 'userId', label: 'TOTP Management' },
  messageSend:    { keyPrefix: 'rl:msg',       points: 30,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Message Send' },
  upload:         { keyPrefix: 'rl:upload',    points: 10,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Upload' },
  // Friend requests, accepts and removals share this bucket.
  friendRequest:  { keyPrefix: 'rl:friend',    points: 20,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Friend Request' },
  // The routes below had only the per-address general budget between them and
  // a hostile client; when that budget was sized for a room of users (below),
  // each got a bucket of its own, keyed on the user it serves.
  // A profile edit fans `user:updated` out to every server room the user is in.
  profileUpdate:  { keyPrefix: 'rl:profile',   points: 10,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Profile Update' },
  // Invite preview, join and creation: a code is a 48-bit bearer credential.
  inviteUse:      { keyPrefix: 'rl:invite',    points: 20,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Invite Use' },
  // Opening (or re-opening) a DM conversation.
  dmOpen:         { keyPrefix: 'rl:dmopen',    points: 30,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'DM Open' },
  // The public avatar / icon proxy (`GET /uploads/*`, no sign-in: an `<img>`
  // tag, a notification toast). Its ONLY budget: `rateLimitGeneral` lets it
  // through (every avatar on screen would otherwise spend the address's
  // anonymous budget — a few dozen users launching behind one egress, fifty
  // images each, 429'd that address's sign-ins). Per address, sized for a
  // room of people opening media-heavy channels: the handler is a 302 to a
  // signed link (cached for 50 minutes by the browser) or, with `?inline`,
  // a proxied image. It used to ride the general budget TWICE (api level and
  // route), an effective 50 a minute — a channel with sixty images 429'd.
  attachmentRead: { keyPrefix: 'rl:attread',   points: 2000, duration: 60, blockDuration: 0,   keyType: 'ip',     label: 'Attachment Read' },
  memberManage:   { keyPrefix: 'rl:member',    points: 20,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Member Manage' },
  // Reads of the moderation lists (join requests, bans): the client follows
  // pages and refetches on open, so they must not share the write budget.
  memberRead:     { keyPrefix: 'rl:memberrd',  points: 60,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Member Lists Read' },
  // Batched member lookups by id (GET /servers/:id/members/lookup): the
  // client coalesces unknown ids (message authors, voice participants, a
  // presence event for someone outside the loaded slice) into one request per
  // debounce window, so a busy big server can legitimately ask a few times a
  // second — its own budget, so chat scrolling never starves the panel reads.
  memberLookup:   { keyPrefix: 'rl:memberlk',  points: 120, duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Member Lookup' },
  categoryManage: { keyPrefix: 'rl:category',  points: 20,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Category Manage' },
  search:         { keyPrefix: 'rl:search',    points: 15,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Search' },
  stats:          { keyPrefix: 'rl:stats',     points: 30,  duration: 60,  blockDuration: 0,   keyType: 'ip',     label: 'Stats' },
  admin:          { keyPrefix: 'rl:admin',     points: 60,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Admin' },
  report:         { keyPrefix: 'rl:report',    points: 5,   duration: 300, blockDuration: 0,   keyType: 'userId', label: 'Report' },
  support:        { keyPrefix: 'rl:support',   points: 10,  duration: 30,  blockDuration: 0,   keyType: 'userId', label: 'Support' },
  // A verification link is a 256-bit token: nobody guesses one at any rate,
  // so this only bounds lookups — 5 per quarter hour and a 5-minute block
  // refused the sixth colleague verifying from one office.
  verifyEmail:        { keyPrefix: 'rl:vfyeml', points: 20, duration: 900, blockDuration: 0,  keyType: 'ip',     label: 'Verify Email' },
  // The mail-block page (`/auth/mail-block*`): unauthenticated, reached from a
  // link in an e-mail, three cheap calls per visit (status, block, allow). Per
  // address like `verifyEmail`, no block: the token is the credential, this
  // only keeps a scripted caller from hammering the lookup.
  mailBlock:          { keyPrefix: 'rl:mailblk', points: 20, duration: 900, blockDuration: 0,  keyType: 'ip',     label: 'Mail block link' },
  resendVerification: { keyPrefix: 'rl:verify', points: 3, duration: 300, blockDuration: 300, keyType: 'userId', label: 'Resend Verification' },
  markRead:       { keyPrefix: 'rl:markread',  points: 60,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Mark Read' },
  roleManage:     { keyPrefix: 'rl:role',      points: 20,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Role Manage' },
  // Secure-channel create/rename/delete. Deliberately tight: every create can
  // fan out key shares from all members' clients, so churn is expensive.
  secureChannelManage: { keyPrefix: 'rl:secchan', points: 10, duration: 300, blockDuration: 0, keyType: 'userId', label: 'Secure Channel Manage' },
  // Charged once per request on every /api/v1 route. Two buckets behind one
  // middleware (`rateLimitGeneral`): a request whose bearer VERIFIES is
  // charged on that USER (`generalUser`); every other request on its ADDRESS
  // (`general`). Measured (2026-10-24, one browser, dev build): a sign-in
  // plus the first screen is about 11 requests, a page reload about 13, and a
  // person moving through two servers and six channels about 35 within a
  // minute — on top of the socket's own traffic, which this never sees. At
  // 100 a minute per address, three people behind one NAT navigating at the
  // same time were refused ordinary reads (the e2e harness had already
  // measured one multi-context test at 104), and no per-address budget fits a
  // company of five hundred behind one egress: hence per user once signed in.
  // The address bucket then carries only the anonymous traffic (the sign-in,
  // registration and refresh calls, the public flags and stats) — a handful
  // per person — and bounds how fast one address can hit cheap endpoints.
  // The writes and the expensive reads carry per-user buckets of their own
  // (the handful that did not got theirs with this change: `profileUpdate`,
  // `inviteUse`, `dmOpen`; the public asset proxy `attachmentRead`).
  general:        { keyPrefix: 'rl:general',   points: 1000, duration: 60, blockDuration: 0,   keyType: 'ip',     label: 'General (anonymous, per IP)' },
  // Ten a second sustained for one account: a power user in fifty servers
  // whose network flaps five times a minute refetches about 275 (the connect
  // handler asks for every server's People slice), well inside; a hostile
  // client with a stolen session is held to cheap reads at that pace, every
  // write and expensive read having a tighter bucket of its own.
  generalUser:    { keyPrefix: 'rl:generaluser', points: 600, duration: 60, blockDuration: 0,  keyType: 'userId', label: 'General (signed in, per user)' },
  interact:       { keyPrefix: 'rl:interact',  points: 60,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Message Interact' },
  themeManage:    { keyPrefix: 'rl:theme',     points: 20,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Theme Manage' },
  themeBrowse:    { keyPrefix: 'rl:themebr',   points: 30,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'Theme Browse' },
  // Server discovery. Browse covers pages, cards and search (a scraper pays
  // per page and gets at most 1,200 results per distinct query — the depth
  // cap counts rows, whatever page size it picks); join covers direct joins,
  // join requests and cancels (request spam toward moderators).
  discoveryBrowse: { keyPrefix: 'rl:discbr',   points: 60,  duration: 60,   blockDuration: 0,  keyType: 'userId', label: 'Discovery Browse' },
  discoveryJoin:   { keyPrefix: 'rl:discjoin', points: 10,  duration: 3600, blockDuration: 0,  keyType: 'userId', label: 'Discovery Join' },
  // E2E key distribution: registration is rare (per install / key reset);
  // bundle claims consume the TARGET user's one-time keys, so they get a
  // tighter budget than plain reads to slow deliberate prekey draining.
  //
  // Three device buckets that must stay apart. e2eDevice counts the
  // registrations that were NOT refused at the device limit nor for want of
  // the account password (missing, wrong, or its own bucket spent): those
  // wrote nothing and get their point back (rateLimitE2EDevice), because a
  // client sends a registration at every start that finds no device of its
  // own, so a device the limit or the missing password refuses would
  // otherwise spend the hour's budget just by being opened. A request
  // e2eDevice itself answers 429 gives back the point its refused consume
  // added (refundRejected): several refused registrations in flight at once
  // would otherwise leave the counter full after each got its own point
  // back. e2eDeviceAttempt is
  // mounted in front of it and counts EVERY registration request, so the
  // refused ones keep a bound of their own (each takes the account row lock):
  // far above what a person does, over a short window; a wrong password is
  // bounded by the step-up bucket too (sessionRevoke, charged in the handler
  // only when a password is sent). e2eDeviceRevoke is the revoke's alone:
  // removing a device is the way out of the device limit, and no number of
  // registration requests may spend it. It is charged inside the handler,
  // once the account password was found right (chargeDeviceRevoke): a
  // request refused for its password (missing, wrong, or the step-up bucket
  // spent) removed nothing and spends none of it, so a person's own wrong
  // passwords never close the way out for the account's other sessions. Its
  // default is the devices an account can hold (E2E_LIMITS.MAX_DEVICES) plus
  // the registrations of one e2eDevice window: above what an hour of
  // ordinary use needs (a revoke of a device already gone spends a point
  // too).
  e2eDevice:        { keyPrefix: 'rl:e2edev',    points: 5,  duration: 3600, blockDuration: 0, keyType: 'userId', label: 'E2E Device Register' },
  e2eDeviceAttempt: { keyPrefix: 'rl:e2edevtry', points: 30, duration: 600,  blockDuration: 0, keyType: 'userId', label: 'E2E Device Register (every request)' },
  e2eDeviceRevoke:  { keyPrefix: 'rl:e2erevoke', points: 10, duration: 3600, blockDuration: 0, keyType: 'userId', label: 'E2E Device Revoke' },
  e2eKeys:        { keyPrefix: 'rl:e2ekeys',   points: 10,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'E2E Key Upload' },
  // Sized for the worst LEGITIMATE burst: a secure channel's first rotation
  // claims one bundle per member device it has no Olm session with —
  // SECURE_CHANNEL_MEMBER_CAP (25) x MAX_DEVICES (5) ≈ 125 — plus DM headroom.
  // The old 15/min starved first rotations at the advertised cap, permanently
  // (retry budget exhausted before the tail devices ever got a key). Bundle
  // claims remain gated by assertSharesE2EContext, and the fallback key means
  // OTK depletion is never a hard DoS (spec §4.3), so the anti-harvest role of
  // this limiter tolerates the larger budget.
  e2eBundle:      { keyPrefix: 'rl:e2ebundle', points: 150, duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'E2E Bundle Claim' },
  // Device-list reads sit on the message send path (every encrypted send
  // re-checks the peer's devices before rotating), so this budget has to cover
  // a fast typist, not just UI refreshes.
  e2eStatus:      { keyPrefix: 'rl:e2estat',   points: 300, duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'E2E Device Status' },
  // Group-session key fan-out: one batched POST per rotation plus periodic
  // claims, so a modest budget covers normal multi-device use.
  e2eShares:      { keyPrefix: 'rl:e2eshare',  points: 30,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'E2E Key Shares' },
  // Acknowledgements of claimed key shares (POST /e2e/keyshares/ack): one request
  // per 100 ids the device owes, at most 40 a pass (MAX_OWED_SHARE_ACKS, 4000).
  // A bucket of their own: sharing e2eShares would let a drain's
  // acknowledgements (up to 40 requests for the 4000 ids it may owe) starve the
  // share uploads of a rotation on the same budget, and a refused
  // acknowledgement only means the shares are handed out again. Each request
  // deletes at most a page of the caller's own rows.
  e2eShareAck:    { keyPrefix: 'rl:e2eack',    points: 60,  duration: 60,  blockDuration: 0,   keyType: 'userId', label: 'E2E Key Share Acknowledgements' },
  // Which cached scopes still exist for the caller (POST /e2e/scopes/states):
  // a device asks at most once a day, in at most 20 requests of 100 scopes
  // (CACHE_SWEEP_MAX_REQUESTS, apps/desktop/src/services/cacheSweep.ts), and a
  // run that failed is asked again at its next start. 200 an hour per account
  // is every device of an account (E2E_LIMITS.MAX_DEVICES, 5) running twice
  // in the same hour. Each request is two indexed reads of the caller's own
  // rows and writes nothing; a refused request only means the device asks at
  // its next start.
  e2eScopeStates: { keyPrefix: 'rl:e2escope',  points: 200, duration: 3600, blockDuration: 0, keyType: 'userId', label: 'E2E Cached Scope States' },
  // Cross-signing writes must NOT share the 5/hour device-registration
  // bucket: setting up several devices costs a publish plus one approval
  // each, and a 429 mid-approval leaves a device half-approved. The key
  // backup's write and delete count here too. A request of the master-key
  // publication or of the key backup refused for its password (a wrong one,
  // or the step-up bucket's 429) gets its point back (rateLimitE2EApprove):
  // the step-up bucket bounds those, and a person who mistyped the password
  // must not find an approval closed for the hour once it is right. A request
  // refused for want of any proof keeps its point: it took the account row
  // lock, and this bucket is what bounds how often a session can ask. So it
  // is keyed per account AND session (byUserSession), never per account: one
  // session spending it leaves the account's other sessions their own, the
  // reset, the backup changes and the approvals included.
  e2eApprove:     { keyPrefix: 'rl:e2eappr',   points: 30,  duration: 3600, blockDuration: 0,  keyType: 'userId', label: 'E2E Approval (per session)' },
  // Incoming webhooks. The execute endpoint is public and unauthenticated, so
  // it carries two buckets. Per WEBHOOK: 30/min, keyed on a webhook id that
  // has ALREADY passed token validation — an unvalidated id from the URL would
  // let anyone drain a real webhook's budget (or mint unbounded keys) without
  // knowing its token. Per IP: deliberately generous, because GitHub's
  // deliveries for the whole platform arrive from a handful of shared egress
  // addresses, so a tight per-IP cap would throttle every repository at once;
  // it only bounds a single hostile address spraying the endpoint.
  webhookExecute:   { keyPrefix: 'rl:whexec',   points: 30,   duration: 60,   blockDuration: 0, keyType: 'webhook', label: 'Webhook Execute (per webhook)' },
  webhookExecuteIp: { keyPrefix: 'rl:whexecip', points: 1200, duration: 60,   blockDuration: 0, keyType: 'ip',      label: 'Webhook Execute (per IP)' },
  // GitHub-type webhooks only (rateLimitWebhookSignature): unverified
  // deliveries, consumed BEFORE the body is read and given back once
  // X-Hub-Signature-256 matched, so each counts the deliveries in flight
  // plus those that never verified. Keyed on the sender's NETWORK
  // (subnetOf: /24 for IPv4, /48 for IPv6, like the registration subnet
  // buckets), never the webhook alone; the first per webhook and network,
  // the second per network across webhooks. Senders inside GitHub's
  // published hook ranges (GITHUB_HOOK_SOURCE_RANGES) are not counted here.
  // 10 in flight per webhook and network is ample for a self-hosted forge:
  // a verified delivery holds its point only while it is processed, and
  // webhookExecute (30/min) bounds the same webhook after verification.
  webhookSigFail:   { keyPrefix: 'rl:whsigfail', points: 10,  duration: 60,   blockDuration: 0, keyType: 'webhook', label: 'Webhook Unverified Deliveries (per webhook and network)' },
  webhookSigFailIp: { keyPrefix: 'rl:whsigfailip', points: 300, duration: 60, blockDuration: 0, keyType: 'subnet',  label: 'Webhook Unverified Deliveries (per network)' },
  // Management (create, edit, rotate, delete) and the moderators' list reads.
  webhookManage:    { keyPrefix: 'rl:whmanage', points: 30,   duration: 3600, blockDuration: 0, keyType: 'userId',  label: 'Webhook Manage' },
  webhookRead:      { keyPrefix: 'rl:whread',   points: 60,   duration: 60,   blockDuration: 0, keyType: 'userId',  label: 'Webhook Read' },
  // Reading one's own support ticket; apart from `support` so reads never spend the budget of messages.
  supportRead:      { keyPrefix: 'rl:supportread', points: 60, duration: 60,  blockDuration: 0, keyType: 'userId',  label: 'Support Read' },
};

// Overrides loaded from Redis on init, updated via admin API
const overrides: Record<string, Partial<RateLimitConfig>> = {};

// Cached limiter instances — nulled on config change to force recreation
const limiters: Record<string, RateLimiterRedis | null> = {};

function getConfig(name: string): RateLimitDef {
  const def = DEFAULTS[name];
  if (!def) throw new Error(`Unknown rate limiter: ${name}`);
  const ovr = overrides[name];
  if (!ovr) return def;
  return { ...def, ...ovr };
}

function getLimiter(name: string): RateLimiterRedis {
  if (!limiters[name]) {
    const cfg = getConfig(name);
    const insuranceLimiter = new RateLimiterMemory({
      points: cfg.points,
      duration: cfg.duration,
      blockDuration: cfg.blockDuration,
    });
    limiters[name] = new RateLimiterRedis({
      storeClient: getRedis(),
      useRedisPackage: true,
      keyPrefix: cfg.keyPrefix,
      points: cfg.points,
      duration: cfg.duration,
      blockDuration: cfg.blockDuration,
      insuranceLimiter,
    });
  }
  return limiters[name]!;
}

// ─── Admin API helpers ───────────────────────────────────────────────────────

const REDIS_CONFIG_KEY = 'rl:config';
const RL_CONFIG_CHANNEL = 'config:rate_limits';

/** Load overrides from Redis on server startup */
export async function loadRateLimitOverrides(): Promise<void> {
  try {
    const redis = getRedis();
    const data = await redis.hGetAll(REDIS_CONFIG_KEY);
    for (const [name, json] of Object.entries(data)) {
      if (DEFAULTS[name]) {
        overrides[name] = JSON.parse(json);
        limiters[name] = null; // force recreation
      }
    }
  } catch {
    console.error('[RateLimit] Failed to load overrides from Redis, using defaults');
  }

  // Subscribe to config changes from other nodes
  try {
    const configSub = getRedisConfigSub();
    await configSub.subscribe(RL_CONFIG_CHANNEL, (message) => {
      try {
        const { name, config, action } = JSON.parse(message);
        if (!DEFAULTS[name]) return;
        if (action === 'reset') {
          delete overrides[name];
        } else {
          overrides[name] = config;
        }
        limiters[name] = null; // force recreation
      } catch { /* ignore malformed messages */ }
    });
  } catch (err) {
    console.error('[RateLimit] Failed to subscribe to config channel:', describeCaughtErrorWithStack(err));
  }
}

/** Get all rate limit rules (defaults merged with overrides) */
export function getAllRateLimits(): Array<RateLimitDef & { name: string; isCustom: boolean }> {
  return Object.entries(DEFAULTS).map(([name, _def]) => ({
    name,
    ...getConfig(name),
    isCustom: !!overrides[name],
  }));
}

/** Update a specific rate limit rule and notify all nodes. */
export async function updateRateLimit(name: string, updates: Partial<RateLimitConfig>): Promise<void> {
  if (!DEFAULTS[name]) throw new Error(`Unknown rate limiter: ${name}`);
  const clean: Partial<RateLimitConfig> = {};
  if (updates.points !== undefined) clean.points = Math.max(1, Math.floor(updates.points));
  if (updates.duration !== undefined) clean.duration = Math.max(1, Math.floor(updates.duration));
  if (updates.blockDuration !== undefined) clean.blockDuration = Math.max(0, Math.floor(updates.blockDuration));
  overrides[name] = { ...overrides[name], ...clean };
  limiters[name] = null; // force recreation with new config
  await getRedis().hSet(REDIS_CONFIG_KEY, name, JSON.stringify(overrides[name]));
  const { pub } = getRedisPubSub();
  await pub.publish(RL_CONFIG_CHANNEL, JSON.stringify({ name, config: overrides[name], action: 'set' }));
}

/** Reset a rate limit rule to its default and notify all nodes. */
export async function resetRateLimit(name: string): Promise<void> {
  if (!DEFAULTS[name]) throw new Error(`Unknown rate limiter: ${name}`);
  delete overrides[name];
  limiters[name] = null;
  await getRedis().hDel(REDIS_CONFIG_KEY, name);
  const { pub } = getRedisPubSub();
  await pub.publish(RL_CONFIG_CHANNEL, JSON.stringify({ name, action: 'reset' }));
}

/**
 * The buckets keyed by byUserSession: a user id clears them by scan
 * (clearUserRateLimits).
 */
const SESSION_KEYED_BUCKETS = ['sessionsRead', 'sessionRevoke', 'e2eApprove'] as const;

/**
 * Delete all rate limit keys for a specific user id, address or e-mail (the
 * admin "clear rate limits" tool). A user id also clears the user's TOTP
 * account bucket (`t:<id>`); an e-mail clears the password account buckets
 * of that address on every network (`e:<digest>|*`, found by scan); a webhook
 * id clears its unverified-delivery buckets on every network (`<id>|*`, found
 * by scan); a user id clears the buckets of its sign-in sessions, every
 * session's (`<id>|*`, found by scan, SESSION_KEYED_BUCKETS). Only an id
 * `OPAQUE_ID_RE` accepts is scanned for, so no glob character from the
 * admin's input reaches a SCAN pattern.
 */
export async function clearUserRateLimits(key: string): Promise<number> {
  const redis = getRedis();
  const prefixes = Object.values(DEFAULTS).map((d) => d.keyPrefix);
  const exact = prefixes.map((prefix) => `${prefix}:${key}`);
  exact.push(`${DEFAULTS.loginAccount.keyPrefix}:t:${key}`);
  if (net.isIP(key)) {
    // An address also owns its network's buckets and its "names no account" sender bucket
    const ip = normalizeIp(key);
    const subnet = subnetOf(key);
    for (const row of Object.values(DEFAULTS)) {
      if (row.keyType === 'subnet') exact.push(`${row.keyPrefix}:${subnet}`);
    }
    exact.push(`${DEFAULTS.loginAccount.keyPrefix}:x:${ip}`);
    if (ip !== key) exact.push(...prefixes.map((prefix) => `${prefix}:${ip}`));
  }
  const digest = key.includes('@') ? loginEmailDigest(key) : null;
  const patterns: string[] = [];
  if (digest !== null) patterns.push(`${DEFAULTS.loginAccount.keyPrefix}:e:${digest}|*`);
  // An address also owns its network's per-webhook unverified-delivery buckets
  if (net.isIP(key)) patterns.push(`${DEFAULTS.webhookSigFail.keyPrefix}:*|${subnetOf(key)}`);
  if (OPAQUE_ID_RE.test(key)) {
    // A webhook id owns its per-network unverified-delivery buckets
    patterns.push(`${DEFAULTS.webhookSigFail.keyPrefix}:${key}|*`);
    // A user id owns the per-session buckets of its sign-in sessions
    for (const name of SESSION_KEYED_BUCKETS) patterns.push(`${DEFAULTS[name].keyPrefix}:${key}|*`);
  }
  for (const pattern of patterns) {
    for await (const batch of redis.scanIterator({ MATCH: pattern, COUNT: 100 })) {
      for (const found of batch as unknown as string[]) exact.push(found);
    }
  }
  let cleared = 0;
  for (const redisKey of exact) {
    cleared += await redis.del(redisKey);
  }
  return cleared;
}

// ─── Middleware factories ────────────────────────────────────────────────────

interface MiddlewareOptions {
  /** Count FAILURES only: the point is given back when the response is a
   *  2xx — or a 429, which a LATER bucket answered before the request
   *  reached the check it would have been a guess at. The house way
   *  (consume atomically, reward on the non-counting path — never a
   *  read-then-consume), for the buckets that exist to bound guessing: a
   *  right password is not a guess, and a team signing in from one address
   *  must not spend the budget meant for the wrong ones. */
  refundOnSuccess?: boolean;
  /** Count only the requests this says are counted: the point is given back
   *  when the response finishes unless it returns true (the step-up keeps a
   *  wrong password alone; the device registration keeps everything but the
   *  refusal at the device limit). An aborted request keeps its charge, as
   *  for refundOnSuccess. */
  refundUnless?: (res: Response) => boolean;
  /** Give back the point a REFUSED consume added. The store counts a consume
   *  even when it refuses it, so requests this bucket answers 429 would raise
   *  the counter past its limit and leave it full once the requests in flight
   *  beside them got their own points back. For a bucket whose every counted
   *  request may be given back (refundUnless) and that has no block: a 429
   *  from it ran nothing, so it counts nothing. A bucket in front of it is
   *  what bounds the number of requests. While the bucket has a block (one
   *  set at run time; a default with one is refused when the middleware is
   *  made) nothing refused is given back. */
  refundRejected?: boolean;
}

/** The one 429 every limiter answers: `Retry-After` in whole seconds and the
 *  same body, so a client cannot tell one bucket from another. */
function answerTooManyRequests(res: Response, msBeforeNext: number): void {
  res.set('Retry-After', String(Math.ceil(msBeforeNext / 1000)));
  res.status(429).json({ success: false, error: 'Too many requests. Please try again later.' });
}

/** Whether the point of a consume the bucket refused is given back
 *  (refundRejected). Only while the bucket has no block, and only when the
 *  refusal itself says the counter stands past the limit: that is the point
 *  this consume added on top. A store that refused without counting it has
 *  nothing to give back, and giving back anyway would lower the counter
 *  under what the charged requests hold. */
function refusedConsumeIsGivenBack(name: string, refusal: RateLimiterRes): boolean {
  const cfg = getConfig(name);
  return cfg.blockDuration === 0 && refusal.consumedPoints > cfg.points;
}

function createMiddleware(
  name: string,
  keyFn: (req: Request) => string,
  options: MiddlewareOptions = {},
) {
  // A bucket that blocks never gives a refused consume back. The store starts
  // a block at the FIRST consume past the limit only: a counter brought back
  // to the limit would start the block over at every refusal (it would end
  // only after a whole block with no request), and the block is written as
  // the count of the consume that started it, which drops the consumes
  // refused beside it, so their points given back would let requests through
  // while it lasts. The default is refused here; a block an administrator
  // sets at run time is read at each refusal (refusedConsumeIsGivenBack), and
  // the bucket then counts refusals as the store does.
  if (options.refundRejected && DEFAULTS[name]?.blockDuration !== 0) {
    throw new Error(`Rate limiter ${name}: refundRejected needs a bucket without a block`);
  }
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    let key = 'unknown';
    try {
      key = keyFn(req);
      await getLimiter(name).consume(key);
    } catch (err) {
      if (err instanceof RateLimiterRes) {
        if (options.refundRejected && refusedConsumeIsGivenBack(name, err)) void refundRateLimit(name, key);
        answerTooManyRequests(res, err.msBeforeNext);
        return;
      }
      // Redis error or unexpected — fail open but log for visibility
      console.warn(`[RateLimit] ${name} limiter error, allowing request:`, describeCaughtError(err));
      next();
      return;
    }
    const keepCharge = options.refundUnless;
    if (keepCharge) {
      res.on('finish', () => {
        if (!keepCharge(res)) void refundRateLimit(name, key);
      });
    }
    if (options.refundOnSuccess) {
      // 'finish' fires for every terminal outcome; an aborted request keeps
      // its charge, the safe direction for a guessing counter
      res.on('finish', () => {
        const status = res.statusCode;
        if ((status >= 200 && status < 300) || status === 429) void refundRateLimit(name, key);
      });
    }
    next();
  };
}

/**
 * ONE canonical form for an address, used by every key that must agree about
 * "the same caller": rate-limit buckets, subnet grouping, IpBan matching, the
 * PoW HMAC binding, and IpRecord attribution.
 *
 * Handles what the old inline `startsWith('::ffff:')` strip did not:
 *  - zone ids (`fe80::1%eth0`) — a per-interface suffix that would key a
 *    link-local address per NIC;
 *  - the IPv4-mapped form in UPPERCASE (`::FFFF:1.2.3.4`) and in hex
 *    (`::ffff:cb00:7107`), both of which slipped through as IPv6 and
 *    collapsed every such client into one shared bucket;
 *  - hex case, so `2001:DB8::1` and `2001:db8::1` are one caller;
 *  - spelling, so `2001:db8:0:0:0:0:0:1` and `2001:db8::1` are one caller.
 *    The output is the RFC 5952 text form — the same one the OS hands Node
 *    for a socket's remote address — re-serialised from the parsed hextets,
 *    so every writer (an operator typing a ban, a proxy header, a socket)
 *    lands on the exact string every reader queries.
 */
export function normalizeIp(rawIp: string): string {
  // Strip a zone id ONLY when what is left is a real address — otherwise a
  // stray '%' in garbage input would silently truncate the passthrough value.
  const zoneless = rawIp.split('%')[0];
  const ip = net.isIP(zoneless) ? zoneless : rawIp;
  if (net.isIPv4(ip)) return ip;
  const hextets = ipv6Hextets(ip);
  if (!hextets) return ip; // not an address at all — pass through untouched
  const mapped = mappedIPv4(hextets);
  return mapped ?? canonicalIPv6(hextets);
}

/** RFC 5952 text form: lowercase hex, no leading zeros, the LONGEST run of
 *  two or more zero hextets collapsed to `::` (the first such run on a tie). */
function canonicalIPv6(h: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (h[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && h[j] === 0) j++;
    if (j - i >= 2 && j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = (v: number) => v.toString(16);
  if (bestStart === -1) return h.map(hex).join(':');
  const head = h.slice(0, bestStart).map(hex).join(':');
  const tail = h.slice(bestStart + bestLen).map(hex).join(':');
  return `${head}::${tail}`;
}

const byIp = (req: Request) => normalizeIp(req.ip || req.socket.remoteAddress || 'unknown');
const byUserId = (req: Request) => req.user?.userId || req.ip || 'unknown';

/**
 * The session part of a per-session key for an access token that names no
 * session (one issued before sessions).
 */
const NO_SESSION_KEY_PART = 'nosid';

/**
 * The account AND the caller's session, `<userId>|<sid>`, for the buckets of
 * the account's own sign-in sessions: never the account alone, which one
 * session could fill for every other session of the account. A caller whose
 * access token names no session (one issued before sessions) is keyed
 * `<userId>|nosid`: every session id the server mints is 22 characters of
 * base64url, so no session is ever keyed that way. Neither part can hold
 * `|`: a user id and a session id are both opaque ids (OPAQUE_ID_RE), so the
 * two never run together. Mounted after `authenticate`; with no user it
 * falls back as byUserId does.
 */
export function byUserSession(req: Request): string {
  const user = req.user;
  if (!user?.userId) return byUserId(req);
  return `${user.userId}|${user.sid ?? NO_SESSION_KEY_PART}`;
}

/** The e-mail part of a login-account key: the address the way the service
 *  looks it up (lowercase, trimmed), under an HMAC keyed off `JWT_SECRET`
 *  (the proof-of-work's pattern) — a bucket key sits in Redis, where an
 *  address, or a hash anyone could test addresses against, does not belong.
 *  Null for a body without a usable e-mail (the route answers it 400). */
export function loginEmailDigest(email: unknown): string | null {
  if (typeof email !== 'string' || email.trim() === '') return null;
  // A domain-separated key derived from the secret, never the signing key
  // itself (the proof-of-work and the signed cursors derive theirs the same way)
  const key = createHash('sha256').update(`voxium-login-account:${process.env.JWT_SECRET ?? ''}`).digest();
  return createHmac('sha256', key).update(email.toLowerCase().trim()).digest('hex').slice(0, 32);
}

/** The password step's account bucket: the account AND the caller's network
 *  (see the `loginAccount` registry note for why not the account alone). */
export function loginAccountKey(email: unknown, subnet: string): string | null {
  const digest = loginEmailDigest(email);
  return digest === null ? null : `e:${digest}|${subnet}`;
}

/** Clock skew tolerated when a limiter key is read from a token's expiry. */
const TOKEN_KEY_CLOCK_TOLERANCE_S = 120;

/** The TOTP step's account bucket: the userId of a challenge token whose
 *  signature VERIFIES (`purpose: 'totp-verify'`, HS256, our own secret) and
 *  that is still valid. Null for anything else: a forged payload used to be
 *  able to pick any victim's bucket (a userId is public knowledge), and an
 *  EXPIRED token must not name one either — a challenge obtained once (it
 *  takes the password) would otherwise fill the victim's bucket forever, a
 *  password change notwithstanding. An expired challenge is refused by the
 *  route before any code is checked, so sending it to the address bucket
 *  opens no guessing. */
export function totpAccountKey(totpToken: unknown): string | null {
  if (typeof totpToken !== 'string' || totpToken.length === 0 || totpToken.length > 4096) return null;
  try {
    const payload = jwt.verify(totpToken, process.env.JWT_SECRET!, { algorithms: ['HS256'], clockTolerance: TOKEN_KEY_CLOCK_TOLERANCE_S }) as { userId?: unknown; purpose?: unknown };
    const userId = payload?.userId;
    return payload?.purpose === 'totp-verify' && typeof userId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(userId) ? `t:${userId}` : null;
  } catch {
    // Not our token (forged, garbage, wrong purpose): the route refuses it;
    // the sender is charged on their own address, never on anyone's account
    return null;
  }
}

/** Garbage that names no account is charged on the sender's own address. */
const bySenderAddress = (req: Request) => `x:${byIp(req)}`;

// The verified bearer, once per request: `rateLimitGeneral` runs BEFORE the
// routes' `authenticate`, so it checks the signature itself (an HMAC, a few
// microseconds; `authenticate` checks again and asks the database — this never
// does). A token that verifies AND is still valid names its user; an expired
// one names nobody (it is charged on the address, like a forged one): the
// 15-minute lifetime is what caps what a leaked token can do, and keying a
// bucket on an expired token let any old token of a user — a HAR file, a log,
// a shared machine — drain that user's budget forever from anywhere. The
// desktop renews before sending, so an expired bearer is a handful of
// requests per launch at most.
const verifiedBearers = new WeakMap<Request, string | null>();

/** The userId a request's bearer carries, if the signature verifies, the
 *  token is not expired and it is an ACCESS token (one with a `purpose` —
 *  TOTP challenge, trusted device — is not a session, nor is a refresh
 *  token: utils/tokenShapes.ts, the rule `authenticate` applies); null
 *  otherwise. The bearer is the Authorization header, the only place
 *  `authenticate` reads one: a token anywhere else in the request names
 *  nobody. Memoised per request. */
export function verifiedBearerUserId(req: Request): string | null {
  if (verifiedBearers.has(req)) return verifiedBearers.get(req) ?? null;
  let userId: string | null = null;
  const header = req.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ')
    ? header.slice('Bearer '.length)
    : null;
  if (token !== null && token.length > 0 && token.length <= 4096) {
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'], clockTolerance: TOKEN_KEY_CLOCK_TOLERANCE_S }) as { userId?: unknown };
      if (hasAccessTokenShape(payload) && typeof payload?.userId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(payload.userId)) {
        userId = payload.userId;
      }
    } catch {
      // Not our token, or no longer valid: anonymous for the limiter,
      // refused by authenticate later
    }
  }
  verifiedBearers.set(req, userId);
  return userId;
}
const byLoginAccount = (req: Request) => loginAccountKey((req.body as { email?: unknown } | undefined)?.email, bySubnet(req)) ?? bySenderAddress(req);
const byTotpAccount = (req: Request) => totpAccountKey((req.body as { totpToken?: unknown } | undefined)?.totpToken) ?? bySenderAddress(req);
// Only meaningful AFTER the execute route has validated the token for this id
const byWebhookId = (req: Request) => {
  const id = req.params.webhookId;
  return typeof id === 'string' ? id : 'unknown';
};

/**
 * Charge the daily registration budgets, then REFUND them unless the request
 * actually created an account.
 *
 * Why not simply read them here and consume after the create: a read is not a
 * reservation. Between the check and the charge sits the whole handler —
 * a PoW verify, an IpBan lookup, a uniqueness query and a bcrypt(12) — so a
 * concurrent burst all reads the same pre-burst count and all passes. Measured:
 * 200 simultaneous requests against a cap of 20 admitted all 200; issued
 * serially the same requests admitted exactly 20. The per-/48 bucket is the
 * only control that survives IPv6 address rotation, so losing its atomicity
 * loses the bound entirely.
 *
 * Consume-then-refund keeps the atomic INCR and still gives failed attempts
 * back their points, which is what the fix was actually for: as plain
 * consuming middleware, a user who hit taken-username → taken-email → expired
 * challenge burned 3 of 5 daily points, and 20 garbage POSTs from any address
 * in a target org's /24 locked that whole range out of signup for a day.
 * Enumeration stays bounded by `registerAttempt`, which is never refunded.
 */
export const chargeRegistrationBudgets = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const charged: Array<{ name: string; key: string }> = [];
  let rejection: RateLimiterRes | null = null;

  for (const [name, key] of [['registerDaily', byIp(req)], ['registerSubnet', bySubnet(req)]] as const) {
    if (rejection) break;
    try {
      await getLimiter(name).consume(key);
      charged.push({ name, key });
    } catch (err) {
      if (err instanceof RateLimiterRes) {
        rejection = err;
        // A rejected consume still INCREMENTED — refund it too, or a refused
        // attempt would push the bucket permanently past its cap and keep
        // inflating the subnet's PoW difficulty for everyone behind it.
        charged.push({ name, key });
      // Redis error or unexpected — fail open but log for visibility
      } else console.warn(`[RateLimit] ${name} limiter error, allowing request:`, describeCaughtError(err));
    }
  }

  if (rejection) {
    // Everything taken, back out: the caller is not registering today, so it
    // must cost them nothing on either bucket.
    await Promise.all(charged.map((c) => refundRateLimit(c.name, c.key)));
    answerTooManyRequests(res, rejection.msBeforeNext);
    return;
  }

  // 'finish' fires for every terminal outcome, including errors turned into a
  // response by the error middleware. A client that aborts mid-request emits
  // 'close' without 'finish' and keeps the charge — erring toward charging is
  // the safe direction for an abuse counter.
  res.on('finish', () => {
    const created = res.statusCode >= 200 && res.statusCode < 300;
    if (created) return;
    void Promise.all(charged.map((c) => refundRateLimit(c.name, c.key)));
  });
  next();
};

/**
 * Give back one point of the `name` bucket for `key`: the house way to stop a
 * counter charging a request that failed (consume atomically, then reward on
 * the non-success path — never swap the consume for a read). Fail-open like
 * the limiters: never throws, a store error is only warned about.
 */
export async function refundRateLimit(name: string, key: string): Promise<void> {
  try {
    await getLimiter(name).reward(key);
  } catch (err) {
    // An unrefunded point costs the caller one request from that bucket (one
    // signup from that address today, one delivery this minute) — noisy, never
    // a security failure, so it is only worth logging.
    console.warn(`[RateLimit] ${name} refund failed:`, describeCaughtError(err));
  }
}

/**
 * One point of the `name` bucket for `key`, charged INSIDE a handler: for a
 * charge only some requests of a route take, decided after the body was read.
 * A refusal throws TooManyRequestsError, which the error handler answers
 * with the limiters' own 429 (`Retry-After` and the same body); the refused
 * consume is not given back (a bucket that blocks never gives one back, see
 * createMiddleware). A store error charges nothing and allows, like the
 * middlewares (logged). Answers whether a point is held, so that the caller
 * gives back only a point it took.
 */
export async function chargeOrThrow(name: string, key: string): Promise<boolean> {
  let refusal: RateLimiterRes | null = null;
  try {
    await getLimiter(name).consume(key);
    return true;
  } catch (err) {
    if (err instanceof RateLimiterRes) refusal = err;
    else console.warn(`[RateLimit] ${name} limiter error, allowing request:`, describeCaughtError(err));
  }
  // Decided outside the try, which would swallow the throw
  if (refusal) throw new TooManyRequestsError(Math.ceil(refusal.msBeforeNext / 1000));
  return false;
}

/**
 * Expand an IPv6 literal to its 8 hextets, or null if it is not one.
 *
 * The old implementation was `ip.split(':').slice(0, 3)`, which reads the
 * COMPRESSED text rather than the address: `2001:db8::a` splits to
 * ['2001','db8','','a'], so the third hextet was lost and the address keyed
 * `2001:db8:::/48` while its /48 neighbour `2001:db8:0:1::a` keyed
 * `2001:db8:0::/48`. Worse, with hextets 2 AND 3 both zero the key absorbed
 * the interface id and the /48 limiter degraded to per-address — unbounded,
 * not merely doubled.
 */
function ipv6Hextets(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let text = ip;
  // A trailing dotted quad occupies the last two hextets (::ffff:1.2.3.4)
  const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
  let tail: number[] = [];
  if (dotted) {
    const octets = dotted[1].split('.').map(Number);
    tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    text = text.slice(0, dotted.index);
    if (text.endsWith(':') && !text.endsWith('::')) text = text.slice(0, -1);
  }
  const [head, rest, extra] = text.split('::');
  if (extra !== undefined) return null; // more than one '::' is not an address
  const parse = (part: string) => (part ? part.split(':').map((h) => parseInt(h, 16)) : []);
  const left = parse(head);
  const right = rest === undefined ? [] : parse(rest);
  const filled = [...left, ...right, ...tail];
  if (rest === undefined) return filled.length === 8 ? filled : null;
  const gap = 8 - filled.length;
  if (gap < 0) return null;
  return [...left, ...Array(gap).fill(0), ...right, ...tail];
}

/** Dotted form when these hextets are an IPv4-mapped address, else null. */
function mappedIPv4(h: number[]): string | null {
  if (h[0] || h[1] || h[2] || h[3] || h[4] || h[5] !== 0xffff) return null;
  return `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
}

/**
 * Collapse an address to its network for range-rotation detection: /24 for
 * IPv4 (a home or small hosting range), /48 for IPv6 (the customer-site
 * allocation — /64s are handed out per-device, so grouping by /64 would see
 * every bot as a fresh network).
 *
 * Unparseable input passes through unchanged rather than being decorated with
 * a `/48` suffix — grouping strangers together is worse than not grouping.
 */
export function subnetOf(rawIp: string): string {
  const ip = normalizeIp(rawIp);
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.');
    return `${a}.${b}.${c}.0/24`;
  }
  const hextets = ipv6Hextets(ip);
  if (!hextets) return ip;
  return `${hextets.slice(0, 3).map((h) => h.toString(16)).join(':')}::/48`;
}

const bySubnet = (req: Request) => subnetOf(req.ip || req.socket.remoteAddress || 'unknown');

/**
 * GitHub's published webhook source ranges: the `hooks` list of the GitHub
 * API `GET https://api.github.com/meta`, as read on 2026-10-30. Static on
 * purpose (the server never calls a third party at runtime): an operator
 * updates this list when GitHub changes it, and the test pinning it with it.
 *
 * Deliveries from these ranges are not gated by the unverified-delivery
 * buckets (rateLimitWebhookSignature). The match is on `req.ip`, so behind a
 * reverse proxy it needs TRUST_PROXY / TRUST_PROXY_HOPS set for the topology;
 * otherwise every sender is the proxy's address and nobody matches.
 */
export const GITHUB_HOOK_SOURCE_RANGES: readonly string[] = [
  '192.30.252.0/22',
  '185.199.108.0/22',
  '140.82.112.0/20',
  '143.55.64.0/20',
  '9.234.106.48/28',
  '9.234.98.160/28',
  '9.234.98.176/28',
  '2a0a:a440::/29',
  '2606:50c0::/32',
];

interface ParsedCidr {
  v4: boolean;
  /** 4 octets (IPv4) or 8 hextets (IPv6) of the network address. */
  parts: number[];
  bits: number;
}

/** The parts of a normalised address: 4 octets, 8 hextets, or null. */
function addressParts(ip: string): { v4: boolean; parts: number[] } | null {
  if (net.isIPv4(ip)) return { v4: true, parts: ip.split('.').map(Number) };
  const hextets = ipv6Hextets(ip);
  return hextets ? { v4: false, parts: hextets } : null;
}

/** Parse `address/bits`; throws on a malformed entry (a typo in a static list). */
export function parseCidr(cidr: string): ParsedCidr {
  const [address, bitsText, extra] = cidr.split('/');
  const parsed = extra === undefined && bitsText !== undefined && /^\d{1,3}$/.test(bitsText)
    ? addressParts(address)
    : null;
  const bits = Number(bitsText);
  if (!parsed || bits > (parsed.v4 ? 32 : 128)) throw new Error(`Invalid CIDR: ${cidr}`);
  return { ...parsed, bits };
}

/** True when `rawIp` (any spelling normalizeIp accepts) lies in `range`. An
 *  IPv4-mapped IPv6 address is matched as the IPv4 address it carries. */
export function ipInCidr(rawIp: string, range: ParsedCidr): boolean {
  const addr = addressParts(normalizeIp(rawIp));
  if (!addr || addr.v4 !== range.v4) return false;
  const width = range.v4 ? 8 : 16;
  let left = range.bits;
  for (let i = 0; i < addr.parts.length && left > 0; i++) {
    const take = Math.min(width, left);
    const shift = width - take;
    if ((addr.parts[i] >> shift) !== (range.parts[i] >> shift)) return false;
    left -= take;
  }
  return true;
}

const GITHUB_HOOK_CIDRS = GITHUB_HOOK_SOURCE_RANGES.map(parseCidr);

/** Whether a request address lies in GitHub's published webhook source ranges. */
export function isGitHubHookSource(rawIp: string): boolean {
  return GITHUB_HOOK_CIDRS.some((range) => ipInCidr(rawIp, range));
}

/**
 * How many SUCCESSFUL registrations this caller's subnet has already made in
 * the current daily window — READ without consuming. Feeds the proof-of-work
 * difficulty: pressure raises the price instead of slamming the door (the
 * NAT-friendly posture). Fails soft to 0: no Redis, no extra difficulty.
 *
 * Successes only, since failed attempts are refunded. That is the point: they
 * used to escalate difficulty for every co-resident of the /24, so three
 * fumbles by one neighbour quadrupled the work for everyone behind the same
 * NAT. (A challenge minted in the brief window between a failing attempt's
 * charge and its refund still sees it — self-correcting, and erring toward
 * more work is the safe direction.) Enumeration is bounded by
 * `registerAttempt` / `registerAttemptSubnet` instead, which cost nobody any
 * CPU — and it takes BOTH: per-address alone is not a bound against anyone who
 * can rotate inside a /24 or a /48.
 */
export async function getSubnetRegistrationPressure(req: Request): Promise<number> {
  try {
    const res = await getLimiter('registerSubnet').get(bySubnet(req));
    return res?.consumedPoints ?? 0;
  } catch (err) {
    console.warn('[RateLimit] Subnet pressure read failed (assuming 0):', describeCaughtError(err));
    return 0;
  }
}

/**
 * Consume one point of a per-inbox mail cap. Returns false when over cap,
 * true otherwise — including when the store is unreachable, so a broken
 * counter can never lock users out of verification or password reset.
 *
 * A bucket rather than a bare Redis INCR because the `rl:` prefix is what the
 * e2e fixture clears between specs, what `clearUserRateLimits` can release for
 * a support case, and what the admin rate-limit API can raise during an
 * incident. Decision made OUTSIDE the try, per the house rule.
 */
export async function consumeMailCap(name: 'verifyMail' | 'resetMail', inbox: string): Promise<boolean> {
  let overCap = false;
  try {
    await getLimiter(name).consume(inbox);
  } catch (err) {
    if (err instanceof RateLimiterRes) overCap = true;
    else console.warn(`[RateLimit] ${name} cap check failed (allowing send):`, describeCaughtError(err));
  }
  return !overCap;
}

/**
 * Novel-domain registration budget — see the `registerDomain` config note. A
 * limiter bucket rather than a bare Redis counter on purpose: the `rl:` prefix
 * keeps it inside every existing clearing path (test fixtures, admin resets),
 * and the admin rate-limit API can tune or raise it live like any other bucket.
 *
 * The start of a sign-up READS it (`getDomainRegistrationCount`) for its early
 * answer only: a read is not a reservation, so the bound itself is the
 * completion's atomic charge (`chargeDomainRegistration`), taken right before
 * the account is created and given back (`refundRateLimit`) when none is.
 */
export async function getDomainRegistrationCount(domain: string): Promise<number> {
  try {
    const res = await getLimiter('registerDomain').get(domain);
    return res?.consumedPoints ?? 0;
  } catch (err) {
    console.warn('[RateLimit] Domain budget read failed (assuming 0):', describeCaughtError(err));
    return 0;
  }
}

/** The outcome of `chargeDomainRegistration`. */
export interface DomainRegistrationCharge {
  /** false: the domain's daily budget is spent, and nothing stays charged */
  allowed: boolean;
  /** a point is held that the caller gives back if no account is created */
  charged: boolean;
  /** when the budget has room again (0 unless refused) */
  msBeforeNext: number;
}

/**
 * Take one point of the domain's daily budget for an account about to be
 * created: ONE atomic consume, so concurrent completions each count the ones
 * charged before them. A refused consume incremented too and is given back at
 * once, so the bucket never sits past its cap. Like every bucket this one is a
 * `RateLimiterRedis` with an in-memory insurance limiter: when the store fails,
 * the insurance limiter answers in this process, charges and decides. An error
 * that still reaches this function charges nothing and allows (logged); the
 * decision is made outside the try.
 */
export async function chargeDomainRegistration(domain: string): Promise<DomainRegistrationCharge> {
  let rejection: RateLimiterRes | null = null;
  let charged = false;
  try {
    await getLimiter('registerDomain').consume(domain);
    charged = true;
  } catch (err) {
    if (err instanceof RateLimiterRes) rejection = err;
    else console.warn('[RateLimit] Domain budget charge failed (allowing the registration):', describeCaughtError(err));
  }
  if (rejection) {
    await refundRateLimit('registerDomain', domain);
    return { allowed: false, charged: false, msBeforeNext: rejection.msBeforeNext };
  }
  return { allowed: true, charged, msBeforeNext: 0 };
}

/** The registration cap applied to non-provider domains (the start's early answer reads it). */
export function domainRegistrationCap(): number {
  return getConfig('registerDomain').points;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

// Sign-in counts FAILURES: a right password (or a right TOTP code) is refunded.
// Four middlewares, three buckets: the per-address and per-subnet ones are
// shared by the password step and the TOTP step; the per-account one is keyed
// on the e-mail and network for the password step and on the verified
// challenge token's userId for the TOTP step (`loginAccount`, registry note).
export const rateLimitLogin = createMiddleware('login', byIp, { refundOnSuccess: true });
export const rateLimitLoginSubnet = createMiddleware('loginSubnet', bySubnet, { refundOnSuccess: true });
export const rateLimitLoginAccount = createMiddleware('loginAccount', byLoginAccount, { refundOnSuccess: true });
export const rateLimitTotpAccount = createMiddleware('loginAccount', byTotpAccount, { refundOnSuccess: true });
export const rateLimitRegister = createMiddleware('register', byIp);
export const rateLimitProfileUpdate = createMiddleware('profileUpdate', byUserId);
export const rateLimitInviteUse = createMiddleware('inviteUse', byUserId);
export const rateLimitDmOpen = createMiddleware('dmOpen', byUserId);
export const rateLimitAttachmentRead = createMiddleware('attachmentRead', byIp);
export const rateLimitRegisterAttempt = createMiddleware('registerAttempt', byIp);
export const rateLimitRegisterAttemptSubnet = createMiddleware('registerAttemptSubnet', bySubnet);
export const rateLimitRegisterComplete = createMiddleware('registerComplete', byIp);
export const rateLimitRegisterResend = createMiddleware('registerResend', byIp);
export const rateLimitPowChallenge = createMiddleware('powChallenge', byIp);
export const rateLimitForgotPassword = createMiddleware('forgotPassword', byIp);
export const rateLimitResetPassword = createMiddleware('resetPassword', byIp);
export const rateLimitRefresh = createMiddleware('refresh', byIp);
export const rateLimitLogout = createMiddleware('logout', byIp);
export const rateLimitChangePassword = createMiddleware('changePassword', byIp);
export const rateLimitSessionsRead = createMiddleware('sessionsRead', byUserSession);
/**
 * Set by a route whose account password was wrong (a session sign-out, the
 * password change, the device revoke): the one outcome its bucket keeps
 * charged.
 */
export const STEP_UP_REFUSED_LOCAL = 'stepUpRefused';
/** The ONE guess budget of the account password asked from a session. */
const PASSWORD_STEP_UP_BUCKET = 'sessionRevoke';
export const rateLimitPasswordStepUp = createMiddleware(PASSWORD_STEP_UP_BUCKET, byUserSession, {
  refundUnless: (res) => res.locals[STEP_UP_REFUSED_LOCAL] === true,
});
/**
 * The same bucket and key as rateLimitPasswordStepUp, charged inside a
 * handler: for a route where the password is optional (the device
 * registration), whose requests without one must never touch this bucket.
 * Answers whether a point is held (chargeOrThrow).
 */
export function chargePasswordStepUp(req: Request): Promise<boolean> {
  return chargeOrThrow(PASSWORD_STEP_UP_BUCKET, byUserSession(req));
}
/** Gives back the point chargePasswordStepUp took. */
export function refundPasswordStepUp(req: Request): Promise<void> {
  return refundRateLimit(PASSWORD_STEP_UP_BUCKET, byUserSession(req));
}
export const rateLimitConsent = createMiddleware('consent', byUserId);
// Password guesses against the deletion endpoint are password guesses; keep
// the budget as tight as the TOTP one.
export const rateLimitDeleteAccount = createMiddleware('deleteAccount', byUserId);
export const rateLimitMessageSend = createMiddleware('messageSend', byUserId);
export const rateLimitUpload = createMiddleware('upload', byUserId);
export const rateLimitFriendRequest = createMiddleware('friendRequest', byUserId);
export const rateLimitMemberManage = createMiddleware('memberManage', byUserId);
export const rateLimitMemberRead = createMiddleware('memberRead', byUserId);
export const rateLimitMemberLookup = createMiddleware('memberLookup', byUserId);
export const rateLimitCategoryManage = createMiddleware('categoryManage', byUserId);
export const rateLimitSearch = createMiddleware('search', byUserId);
export const rateLimitStats = createMiddleware('stats', byIp);
export const rateLimitAdmin = createMiddleware('admin', byUserId);
export const rateLimitReport = createMiddleware('report', byUserId);
export const rateLimitSupport = createMiddleware('support', byUserId);
export const rateLimitSupportRead = createMiddleware('supportRead', byUserId);
export const rateLimitTOTP = createMiddleware('totp', byUserId);
export const rateLimitVerifyEmail = createMiddleware('verifyEmail', byIp);
export const rateLimitMailBlock = createMiddleware('mailBlock', byIp);
export const rateLimitResendVerification = createMiddleware('resendVerification', byUserId);
export const rateLimitMarkRead = createMiddleware('markRead', byUserId);
export const rateLimitRoleManage = createMiddleware('roleManage', byUserId);
export const rateLimitSecureChannelManage = createMiddleware('secureChannelManage', byUserId);
// The api-level budget: per USER for a request whose bearer verifies, per
// ADDRESS for the rest (see the `general` registry note). One middleware so
// app.ts mounts it once and a route never charges it a second time.
const generalByAddress = createMiddleware('general', byIp);
const generalByUser = createMiddleware('generalUser', (req) => verifiedBearerUserId(req) ?? byIp(req));

/** The public avatar / icon proxy: no sign-in (an `<img>` carries no bearer),
 *  one request per picture on screen. It has a per-address budget of its own
 *  (`attachmentRead`) and must not spend the address's anonymous budget, or a
 *  busy NAT's sign-ins pay for everyone's avatars. Attachments carry a token
 *  and are charged on their user like any other request. */
function isPublicAssetRead(req: Request): boolean {
  return req.method === 'GET' && req.path.startsWith('/uploads/') && !req.path.startsWith('/uploads/attachments/');
}

export const rateLimitGeneral = (req: Request, res: Response, next: NextFunction): Promise<void> | void => {
  if (isPublicAssetRead(req)) return next();
  return (verifiedBearerUserId(req) !== null ? generalByUser : generalByAddress)(req, res, next);
};
// Authenticated message interactions (edit/delete/react). Keyed by userId — the
// old per-route rateLimitGeneral shared ONE IP bucket with the global api-level
// limiter, so users behind a NAT split a halved 429 budget between them.
export const rateLimitInteract = createMiddleware('interact', byUserId);
export const rateLimitThemeManage = createMiddleware('themeManage', byUserId);
export const rateLimitThemeBrowse = createMiddleware('themeBrowse', byUserId);
export const rateLimitDiscoveryBrowse = createMiddleware('discoveryBrowse', byUserId);
export const rateLimitDiscoveryJoin = createMiddleware('discoveryJoin', byUserId);
/**
 * Set by the device registration for the refusals that wrote nothing and
 * that a client sends again by itself, at every start: the account holds the
 * most devices it may (DeviceLimitError), the request proves neither the
 * account password nor a recent sign-in (DevicePasswordRequiredError), the
 * password it carries is wrong (PasswordStepUpError), or the password's own
 * bucket refused to check it (its 429). The outcomes whose point the hourly
 * registration bucket gives back; the attempts bucket and the password's own
 * bucket are what bound them.
 */
export const DEVICE_REGISTRATION_NOT_COUNTED_LOCAL = 'deviceRegistrationNotCounted';
/** Every registration request, mounted in front of rateLimitE2EDevice. */
export const rateLimitE2EDeviceAttempt = createMiddleware('e2eDeviceAttempt', byUserId);
/** A registration keeps its charge whatever its outcome, except the refusals
 *  marked DEVICE_REGISTRATION_NOT_COUNTED_LOCAL; a request this bucket refuses
 *  adds nothing to it (see the three device buckets in the table above). */
export const rateLimitE2EDevice = createMiddleware('e2eDevice', byUserId, {
  refundUnless: (res) => res.locals[DEVICE_REGISTRATION_NOT_COUNTED_LOCAL] !== true,
  refundRejected: true,
});
/** The revoke's own bucket: no registration request spends it, and neither
 *  does a revoke refused for its password. Charged inside the handler, after
 *  the password check (see the three device buckets in the table above); a
 *  refusal is the limiters' own 429 (chargeOrThrow). */
export function chargeDeviceRevoke(req: Request): Promise<boolean> {
  return chargeOrThrow('e2eDeviceRevoke', byUserId(req));
}
export const rateLimitE2EKeys = createMiddleware('e2eKeys', byUserId);
export const rateLimitE2EBundle = createMiddleware('e2eBundle', byUserId);
export const rateLimitE2EStatus = createMiddleware('e2eStatus', byUserId);
export const rateLimitE2EShares = createMiddleware('e2eShares', byUserId);
export const rateLimitE2EShareAck = createMiddleware('e2eShareAck', byUserId);
export const rateLimitE2EScopeStates = createMiddleware('e2eScopeStates', byUserId);
/**
 * Set by the master-key publication and the key backup's write and delete
 * when the request was refused for its password: a wrong one
 * (PasswordStepUpError) or the step-up bucket's 429. Their only refusals
 * whose point the approval bucket gives back; the step-up bucket bounds them.
 */
export const E2E_APPROVE_NOT_COUNTED_LOCAL = 'e2eApproveNotCounted';
/** Every request keeps its charge, except the refusals marked
 *  E2E_APPROVE_NOT_COUNTED_LOCAL (see e2eApprove in the table above). Keyed
 *  per account and session (byUserSession). */
export const rateLimitE2EApprove = createMiddleware('e2eApprove', byUserSession, {
  refundUnless: (res) => res.locals[E2E_APPROVE_NOT_COUNTED_LOCAL] !== true,
});
// Incoming webhooks. Mount the per-IP bucket FIRST on the execute route; mount
// rateLimitWebhookExecute ONLY AFTER the token has been validated — its key is
// req.params.webhookId, which is attacker-controlled until then.
export const rateLimitWebhookExecuteIp = createMiddleware('webhookExecuteIp', byIp);
export const rateLimitWebhookExecute = createMiddleware('webhookExecute', byWebhookId);

/** The `webhookSigFail` key: the webhook id (mount only AFTER the token
 *  check, like rateLimitWebhookExecute) AND the sender's network. */
const byWebhookAndSubnet = (req: Request) => `${byWebhookId(req)}|${bySubnet(req)}`;

/** The unverified-delivery buckets, tight one first. */
const WEBHOOK_SIGNATURE_BUCKETS: ReadonlyArray<readonly [string, (req: Request) => string]> = [
  ['webhookSigFail', byWebhookAndSubnet],
  ['webhookSigFailIp', bySubnet],
];

/**
 * GitHub-type webhooks, BEFORE the body parser (and after the token check):
 * consume one point of each unverified-delivery bucket atomically, so every
 * delivery in flight holds a point before a byte of its body is read. A
 * spent bucket answers the standard 429 (what this request charged in the
 * other bucket is given back). A store error fails open for that bucket,
 * charging nothing there; the decision is made outside the try. The points
 * are given back once, when the response finishes or the connection closes,
 * if `isVerified(res)` is true (the signature matched over the raw bytes);
 * every other outcome keeps them.
 *
 * A sender inside GitHub's published hook ranges is not gated here at all
 * (isGitHubHookSource): its deliveries keep webhookExecuteIp and the
 * per-webhook charge after verification.
 */
export function rateLimitWebhookSignature(isVerified: (res: Response) => boolean) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (isGitHubHookSource(req.ip || req.socket.remoteAddress || '')) {
      next();
      return;
    }
    const charged: Array<{ name: string; key: string }> = [];
    let refuseFor: number | null = null;
    for (const [name, keyFn] of WEBHOOK_SIGNATURE_BUCKETS) {
      try {
        const key = keyFn(req);
        await getLimiter(name).consume(key);
        charged.push({ name, key });
      } catch (err) {
        if (err instanceof RateLimiterRes) {
          refuseFor = err.msBeforeNext;
          break;
        }
        console.warn(`[RateLimit] ${name} limiter error, allowing request:`, describeCaughtError(err));
      }
    }
    const refundAll = () => Promise.all(charged.map((c) => refundRateLimit(c.name, c.key)));
    if (refuseFor !== null) {
      await refundAll();
      answerTooManyRequests(res, refuseFor);
      return;
    }
    if (charged.length > 0) {
      // 'close' also fires after 'finish' on a normal response: settle once
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        if (isVerified(res)) void refundAll();
      };
      res.on('finish', settle);
      res.on('close', settle);
    }
    next();
  };
}
export const rateLimitWebhookManage = createMiddleware('webhookManage', byUserId);
export const rateLimitWebhookRead = createMiddleware('webhookRead', byUserId);

/** A limiter middleware for a registry row keyed by any request property
 *  (`rateLimitByKey('<row name>', (req) => key)`); same 429 shape and fail-open
 *  behaviour as every exported limiter. */
export const rateLimitByKey = createMiddleware;

// ─── Socket.IO rate limiting ─────────────────────────────────────────────────

const socketBuckets = new WeakMap<object, Map<string, { count: number; resetAt: number }>>();

/**
 * Per-socket, per-event rate limiter for Socket.IO events.
 * Returns true if the event should be allowed, false if rate-limited.
 */
export function socketRateLimit(socket: object, event: string, maxPerMinute: number): boolean {
  let buckets = socketBuckets.get(socket);
  if (!buckets) {
    buckets = new Map();
    socketBuckets.set(socket, buckets);
  }

  const now = Date.now();
  let bucket = buckets.get(event);

  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 60_000 };
    buckets.set(event, bucket);
  }

  bucket.count++;
  return bucket.count <= maxPerMinute;
}
