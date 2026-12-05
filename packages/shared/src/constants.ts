import pkg from '../package.json' with { type: 'json' };
import type { AnnouncementLegalDoc } from './types.js';

export const APP_NAME = 'Voxium';
export const APP_VERSION = pkg.version;

export const API_VERSION = 'v1';

export const LIMITS = {
  USERNAME_MIN: 3,
  USERNAME_MAX: 32,
  DISPLAY_NAME_MAX: 64,
  /** RFC 5321: a whole address, and its local part (validateEmail) */
  EMAIL_MAX: 254,
  EMAIL_LOCAL_MAX: 64,
  PASSWORD_MIN: 8,
  PASSWORD_MAX: 72,
  SERVER_NAME_MIN: 2,
  SERVER_NAME_MAX: 100,
  CHANNEL_NAME_MIN: 1,
  CHANNEL_NAME_MAX: 100,
  MESSAGE_MAX: 4000,
  BIO_MAX: 500,
  MESSAGES_PER_PAGE: 50,
  MEMBERS_PER_PAGE: 100,
  MAX_SERVERS_PER_USER: 5,
  MAX_CHANNELS_PER_SERVER: 20,
  MAX_VOICE_USERS_PER_CHANNEL: 12,
  /** The most an administrator can set for voice users per channel, on every
   *  write path (global limit and per-space override). A value stored before
   *  this bound existed is still served and enforced as stored. */
  MAX_VOICE_USERS_PER_CHANNEL_ADMIN_MAX: 100,
  /** The channel size the voice path has been load-tested with
   *  (scripts/load-test-voice.ts); the admin dashboard warns above it. */
  VOICE_USERS_PER_CHANNEL_LOAD_TESTED: 25,
  MAX_REACTIONS_PER_MESSAGE: 20,
  MAX_EMOJI_LENGTH: 32,
  CATEGORY_NAME_MIN: 1,
  CATEGORY_NAME_MAX: 100,
  MAX_CATEGORIES_PER_SERVER: 12,
  SEARCH_QUERY_MIN: 2,
  SEARCH_QUERY_MAX: 200,
  SEARCH_RESULTS_PER_PAGE: 25,
  ANNOUNCEMENT_TITLE_MIN: 3,
  ANNOUNCEMENT_TITLE_MAX: 200,
  ANNOUNCEMENT_CONTENT_MAX: 2000,
  REPORT_REASON_MIN: 10,
  REPORT_REASON_MAX: 1000,
  SUPPORT_MESSAGE_MIN: 1,
  SUPPORT_MESSAGE_MAX: 2000,
  MAX_MENTIONS_PER_MESSAGE: 10,
  TOTP_CODE_LENGTH: 6,
  TOTP_BACKUP_CODE_COUNT: 8,
  MAX_ATTACHMENTS_PER_MESSAGE: 5,
  MAX_ATTACHMENT_SIZE: 8 * 1024 * 1024, // 8 MB (default for non-video files)
  MAX_VIDEO_ATTACHMENT_SIZE: 12 * 1024 * 1024, // 12 MB (for video files)
  // A plaintext attachment's stored file name (UTF-16 code units): a longer
  // one is cut, keeping its extension, never refused
  ATTACHMENT_NAME_MAX: 255,
  // Avatars and space icons are 256x256 images the client encodes before the
  // upload (WebP, or PNG on a webview without a WebP encoder): tens of KB, a
  // PNG of noise stays under 300 KB. The presigned PUT is signed for the exact
  // declared size, and the declared size may not exceed these.
  MAX_AVATAR_SIZE: 512 * 1024, // 512 KiB
  MAX_SERVER_ICON_SIZE: 512 * 1024, // 512 KiB
  // Largest edge (px) the stored avatar/icon header may declare
  MAX_IMAGE_ASSET_EDGE: 1024,
  ATTACHMENT_RETENTION_DAYS: 3,
  MAX_ROLES_PER_SERVER: 25,
  ROLE_NAME_MIN: 1,
  ROLE_NAME_MAX: 100,
  NICKNAME_MAX: 32,
  THEME_NAME_MIN: 2,
  THEME_NAME_MAX: 50,
  THEME_DESCRIPTION_MAX: 500,
  THEME_MAX_TAGS: 5,
  THEME_TAG_MAX_LENGTH: 20,
  THEME_MAX_PER_USER: 10,
  THEMES_PER_PAGE: 20,
  THEME_SVG_MAX_SIZE: 10_000, // 10KB max for custom SVG patterns
  // Server discovery
  SERVER_DESCRIPTION_MAX: 300,
  DISCOVERY_MAX_TAGS: 5,
  SERVER_BAN_REASON_MAX: 300,
  JOIN_REQUEST_MESSAGE_MAX: 300,
  // Incoming webhooks
  MAX_WEBHOOKS_PER_SERVER: 10,
  /** secure (invite-only E2E) channels per space, counted apart from MAX_CHANNELS_PER_SERVER */
  MAX_SECURE_CHANNELS_PER_SERVER: 5,
  WEBHOOK_NAME_MAX: 64,
  WEBHOOK_BODY_MAX_BYTES: 1_048_576, // 1 MiB, the execute route's own body parser
  WEBHOOK_EMBEDS_MAX: 10,
  WEBHOOK_EMBED_FIELDS_MAX: 25,
} as const;

/** The legal documents an announcement may name (server, admin and desktop all read this list). */
export const ANNOUNCEMENT_LEGAL_DOCS: readonly AnnouncementLegalDoc[] = ['privacy', 'terms', 'cookies'];

export function isAnnouncementLegalDoc(value: unknown): value is AnnouncementLegalDoc {
  return typeof value === 'string' && (ANNOUNCEMENT_LEGAL_DOCS as readonly string[]).includes(value);
}

/** Incoming webhook kinds: "generic" takes the Discord-shaped payload,
 *  "github" verifies X-Hub-Signature-256 and formats GitHub events. */
export const WEBHOOK_TYPES = ['generic', 'github'] as const;
export type WebhookType = (typeof WEBHOOK_TYPES)[number];

/**
 * The exact message every webhook route answers (403) while the `webhooks`
 * feature flag is off. The desktop's Integrations tab keys its "disabled"
 * state on this sentence, so the server and the client must share one copy.
 */
export const WEBHOOKS_DISABLED_MESSAGE = 'Webhooks are currently disabled';

/**
 * The exact message the server answers a microphone producer (`voice:produce`)
 * from a member who lacks the SPEAK permission in the channel. The desktop
 * keys on this sentence to keep such a member in the call, listening only,
 * instead of reporting a failed connection, so both ends share one copy.
 */
export const VOICE_SPEAK_REFUSED_MESSAGE = 'You do not have permission to speak in this channel';

/**
 * A well-formed voice occupancy version (`VoiceOccupancyVersioned`): a whole
 * number above zero that a JavaScript number holds exactly. The server sends
 * one only when Redis gave it such a number; a client reads anything else as
 * no version at all.
 */
export function isVoiceOccupancyVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The charset of every id a client may hand the server (cuids, role ids, user
 * ids): what `/servers/:id/members/lookup` and the directory's role filter
 * accept, and what the webhook execute route requires of a webhook id before
 * it spends a query. A synthesised webhook author id (`webhook:{id}`) can
 * NEVER pass it, on purpose: the colon keeps it out of every member lookup.
 * No `g` flag, so `.test()` carries no `lastIndex` state between calls.
 */
export const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The prefix of the author id the server synthesises for a webhook-posted
 * message (`webhook:{webhookId}`, or `webhook:deleted` once the webhook is
 * gone; utils/messageAuthor.ts). The colon keeps it out of OPAQUE_ID_RE, so
 * it is never looked up as a user id; the desktop matches reply quotes on it
 * (chatStore.removeWebhookMessages).
 */
export const WEBHOOK_AUTHOR_ID_PREFIX = 'webhook:';

/**
 * The prefix of the id the server gives the placeholder that stands for a
 * deleted account in a direct conversation: `deleted:{conversationId}`, as a
 * conversation's `participant` (with `participantDeleted: true`) and as the
 * author of a message row that has none. Derived from the conversation, never
 * from the account, so it differs per conversation and names nobody. Like
 * the webhook prefix, the colon means it can never EQUAL a user id (a cuid
 * holds no colon) and fails OPAQUE_ID_RE, which the member lookups apply.
 */
export const DELETED_PARTICIPANT_ID_PREFIX = 'deleted:';

/** Whether an id is the server's deleted-account placeholder (DELETED_PARTICIPANT_ID_PREFIX). */
export function isDeletedParticipantId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(DELETED_PARTICIPANT_ID_PREFIX);
}

/**
 * The `type` of the row that stands for a deleted account's message in a
 * conversation that outlived it: only its id, conversation and time remain,
 * with empty content, not encrypted, no author, quote, attachment or reaction.
 */
export const DELETED_MESSAGE_TYPE = 'deleted';

/**
 * Whether a message row is that placeholder: the type AND the shape it
 * always has (not encrypted, empty content), so a row that names the type
 * but carries text or ciphertext is never taken for one.
 */
export function isDeletedMessagePlaceholder(row: { type?: unknown; encrypted?: unknown; content?: unknown }): boolean {
  return row.type === DELETED_MESSAGE_TYPE && row.encrypted !== true && row.content === '';
}

/**
 * The refusal of a write in a direct conversation whose other side's account
 * was deleted (a send, an edit, a reaction, an attachment upload: 403 with
 * this error; a call: `voice:error` with this message). One sentence for the
 * server's answer and the client's own refusal, which the desktop translates
 * (`serverErrors.conversationReadOnly`).
 */
export const CONVERSATION_READ_ONLY_MESSAGE = 'This conversation is read-only';

/**
 * Max serialized dm:voice:signal payload the server will relay (UTF-16 chars,
 * matching the JSON.stringify length check). Signals are opaque olm1 envelopes
 * after the E2E cutover — the cap must fit a base64-inflated audio SDP with
 * envelope framing, with generous headroom.
 */
export const DM_SIGNAL_MAX = 65_536;

/**
 * At most this many floors of the caller's REMOVED conversations (hidden, with
 * a cleared history) are answered beside the list (`GET /dm`, `cleared`),
 * newest floor first: each device of theirs learns them every session, so a
 * device that missed the removal purges its cache too.
 */
export const DM_CLEARED_LIST_MAX = 200;

/**
 * The conversation list's pages (`GET /dm?limit=&cursor=`): a row carries the
 * other participant and the newest message's preview, so a page is 50 rows by
 * default (more than a list shows at once) and 100 at most. A request with
 * neither parameter is the legacy list (one answer of at most 200 rows).
 */
export const DM_LIST_PAGE_DEFAULT = 50;
export const DM_LIST_PAGE_MAX = 100;

// ─── Screen-share annotations (sharer-drawn overlays, session-only) ──────────
// Serialized-length caps use UTF-16 char counts (JSON.stringify().length),
// matching the DM_SIGNAL_MAX convention. All must stay well under the 1MB
// engine.io frame default.

/** Max serialized chars of one voice:annotation:ops batch (fits one max-size image op). */
export const ANNOTATION_OPS_MAX = 400_000;
/** Max ops per batch. */
export const ANNOTATION_MAX_OPS_PER_BATCH = 64;
/** Max serialized chars of the whole scene (= Redis value cap = snapshot emit cap). */
export const ANNOTATION_SCENE_MAX = 800_000;
/** Max objects in a scene (bounds viewer redraw cost). */
export const ANNOTATION_MAX_OBJECTS = 300;
/** Max points per stroke, appends included. */
export const ANNOTATION_STROKE_MAX_POINTS = 2_000;
/** Max chars for a text overlay. */
export const ANNOTATION_TEXT_MAX = 200;
/** Characters a text overlay may never carry: control chars, and the
 *  bidi-override / zero-width / invisible format characters that let a caption
 *  visually read as something it is not (U+202E flips the rest of the line).
 *  The server REJECTS the whole batch on a hit; the editor strips them before
 *  committing so a pasted tab never desyncs the viewers. Non-global on
 *  purpose (`.test()` on a /g regex mutates lastIndex) — build a /g copy to
 *  strip. */
// eslint-disable-next-line no-control-regex
export const ANNOTATION_TEXT_FORBIDDEN_RE = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
/** Max chars for an image overlay data-URL (≈256KB decoded after base64 inflation). */
export const ANNOTATION_IMAGE_DATAURL_MAX = 360_000;
/** Client-side resize target for overlay images (px, longest edge). */
export const ANNOTATION_IMAGE_MAX_EDGE = 512;
/** Hard cap on an overlay image's DECODED pixel edge, enforced server-side by
 *  header parsing and client-side at decode — a small-byte "image bomb" can
 *  otherwise declare a multi-gigabyte bitmap and crash every viewer. */
export const ANNOTATION_IMAGE_MAX_DECODED_EDGE = 4096;
/** Total stroke points allowed in a scene (all strokes combined) — bounds the
 *  per-frame redraw cost a hostile sharer can impose on every viewer. */
export const ANNOTATION_MAX_SCENE_POINTS = 20_000;
/** Client op-flush throttle — ≤ ~7 batches/s while actively drawing. */
export const ANNOTATION_BATCH_INTERVAL_MS = 150;
/** socketRateLimit bucket for voice:annotation:ops (150ms flush ⇒ ≤400/min + headroom). */
export const ANNOTATION_RATE_PER_MIN = 600;
/** Serialized ops chars a sharer may send per minute — the request-count
 *  limiter alone would allow 600 × 400K chars/min of Redis write amplification. */
export const ANNOTATION_BYTES_PER_MIN = 2_000_000;
/** Client-side wait for a batch ack before sending the next chunk (keeps the
 *  server's read-modify-write single-writer without wedging the queue). */
export const ANNOTATION_ACK_TIMEOUT_MS = 3_000;
/** Undo/redo history depth on the sharer (entries, one per gesture). */
export const ANNOTATION_HISTORY_MAX = 100;
/** Serialized chars the history may retain across both stacks — one undone
 *  `clear` holds every object it removed, images included, so an entry cap
 *  alone could pin tens of MB next to a running screen compositor. */
export const ANNOTATION_HISTORY_BYTES_MAX = 8_000_000;

// ─── voice:annotation:live — the ephemeral sibling of :ops ───────────────────
// Fire-and-forget, no Redis, no rev, no ack, no hydration. Each kind has its
// own socketRateLimit bucket so a reaction burst cannot starve the sharer's
// pointer, and none of them shares the :ops bucket.

/** Laser pointer: 20 Hz is 1200/min; the rest is headroom for pointer-off. */
export const ANNOTATION_LIVE_POINTER_RATE_PER_MIN = 1500;
/** Client-side throttle for pointer moves (ms). */
export const ANNOTATION_LIVE_POINTER_INTERVAL_MS = 50;
/** Reactions per socket per minute. */
export const ANNOTATION_LIVE_REACTION_RATE_PER_MIN = 10;
/** Snapshot notices per socket per minute. */
export const ANNOTATION_LIVE_SNAPSHOT_RATE_PER_MIN = 5;
/** Serialized chars of one live event — a pointer is ~60. */
export const ANNOTATION_LIVE_MAX = 256;
/** The only emoji a reaction may carry — the wire sends an INDEX into this
 *  list, never a string, so no arbitrary Unicode crosses it. Order is wire
 *  format: append only. */
export const ANNOTATION_REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '🔥', '👏', '🤔'] as const;
/** How long a viewer keeps painting a laser dot after the last update. */
export const ANNOTATION_LIVE_POINTER_FADE_MS = 700;

// ─── Vanishing ink ───────────────────────────────────────────────────────────
// A stroke with `fade: true` is REMOVED by the sharer ANNOTATION_FADE_AFTER_MS
// after it is finished (authoritative: late joiners and old clients see the
// remove), and every client fades it on its OWN clock from the last append it
// saw, over the final ANNOTATION_FADE_OUT_MS. No timestamp travels.
export const ANNOTATION_FADE_AFTER_MS = 3_000;
export const ANNOTATION_FADE_OUT_MS = 800;

// ─── Server discovery ────────────────────────────────────────────────────────

/** The tag vocabulary. Fixed and lowercase on purpose: free-text tags need
 *  moderation and cannot be translated or indexed cleanly. Grows by PR, and
 *  every entry ships with a `discovery.tags.*` label in all 11 locales. */
export const DISCOVERY_TAGS = [
  'gaming', 'esports', 'open-source', 'programming', 'science', 'education',
  'languages', 'music', 'art', 'film-tv', 'creators', 'community',
] as const;
export type DiscoveryTag = (typeof DISCOVERY_TAGS)[number];

/** Who may join a listed server: approval-first (the default — with every
 *  server listed by default, no community becomes an open door overnight)
 *  or open (Join lands in the server at once). */
export const SERVER_JOIN_MODES = ['approval', 'open'] as const;
export type ServerJoinMode = (typeof SERVER_JOIN_MODES)[number];

/** The four transparent sorts. Nothing is personalised. */
export const DISCOVERY_SORTS = ['active', 'members', 'newest', 'name'] as const;
export type DiscoverySort = (typeof DISCOVERY_SORTS)[number];

/** Active = online × 10 + messages in 7 days × 1 + members × 1. The ONE place
 *  the weights live: the stats job interpolates them into its UPDATE and the
 *  card prints the three inputs, so the ranking is auditable by anyone. */
export const DISCOVERY_SCORE_WEIGHTS = { online: 10, messages: 1, members: 1 } as const;

/** Activity badges, from the same score and nothing else: a badge is a RANK
 *  among the listed spaces that have any activity — the top half earns
 *  Bronze, the top 1% Diamond. Lowest to highest. The cuts (the score at each
 *  percentile) are recomputed hourly by the stats job; a tie at a cut is in. */
export const DISCOVERY_TIERS = ['bronze', 'silver', 'gold', 'platinum', 'diamond'] as const;
export type DiscoveryTier = (typeof DISCOVERY_TIERS)[number];
/** The top fraction of active listed spaces each tier covers. */
export const DISCOVERY_TIER_TOP_FRACTION: Record<DiscoveryTier, number> = {
  bronze: 0.5, silver: 0.25, gold: 0.1, platinum: 0.03, diamond: 0.01,
};
/** No badges at all below this many active listed spaces: six servers have no "top 1%". */
export const DISCOVERY_TIER_MIN_POPULATION = 10;
export function isDiscoveryTier(value: unknown): value is DiscoveryTier {
  return typeof value === 'string' && (DISCOVERY_TIERS as readonly string[]).includes(value);
}

/**
 * Member lists. Two views, two contracts: the People panel is a PRESENCE
 * view (everyone while the server is small, the online slice above that),
 * Server settings → Members is a server-paged DIRECTORY.
 */
export const MEMBER_LIST = {
  /** Up to this many members the People panel loads everyone, offline
   *  included. Above it the panel loads the online members only, and this is
   *  also where the online slice stops (staff and the viewer first, then by
   *  join date) — the rest is reported as a count. 250: a mid-sized
   *  community's offline tail is already a list nobody scrolls, and the
   *  directory has it. */
  PEOPLE_MAX_ROWS: 250,
  /** Ids one batched member lookup accepts. */
  LOOKUP_MAX_IDS: 100,
  /** Rows a member search returns at most; the mention autocomplete asks for the default. */
  SEARCH_MAX: 20,
  SEARCH_DEFAULT: 8,
  /** Directory search text, in characters. */
  QUERY_MAX: 100,
  /** How long typing settles before a member search goes to the server. */
  TYPING_DEBOUNCE_MS: 300,
} as const;

/** Directory role filters besides a role id: the coarse roles and "no role". */
export const MEMBER_DIRECTORY_ROLE_FILTERS = ['owner', 'admin', 'none'] as const;

export const DISCOVERY_PAGE_SIZE = 24;
export const DISCOVERY_MAX_PAGE_SIZE = 48;
/** Keyset depth cap — beyond it the answer is "refine your search". */
export const DISCOVERY_MAX_PAGES = 50;
/** Totals are never a full count: count over a subquery limited to CAP + 1
 *  rows, shown as "1,000+". */
export const DISCOVERY_TOTAL_CAP = 1000;
/** 3 characters so the trigram index is usable; 64 bounds the ILIKE pattern. */
export const DISCOVERY_SEARCH_MIN = 3;
export const DISCOVERY_SEARCH_MAX = 64;

/** A declined request is the cooldown marker; the sweep deletes it after this. */
export const JOIN_REQUEST_DECLINE_COOLDOWN_DAYS = 7;
/** Pending requests older than this are deleted; the user can ask again. */
export const JOIN_REQUEST_PENDING_TTL_DAYS = 30;

// ─── Retention and trust periods the UI and the legal copy quote ─────────────
// One copy each: the server jobs run on them, and the admin dashboard and the
// locale fact test read them from here instead of restating the number.

/** IpRecord rows unseen for this long are deleted by the registration hygiene sweep. */
export const IP_RECORD_RETENTION_DAYS = 180;
/**
 * A moderation report filed by or about an account that was deleted is kept
 * this many calendar months after that deletion (the earlier one when both
 * sides are gone), then deleted by the report retention job.
 */
export const REPORT_RETENTION_MONTHS = 12;
/** The orphan sweep never deletes an unreferenced S3 object younger than this. */
export const ORPHAN_GRACE_DAYS = 7;
/** Lifetime of the trusted-device token a successful TOTP sign-in issues (skips TOTP on that device). */
export const TRUSTED_DEVICE_TTL_DAYS = 30;

// ─── Sign-in sessions ────────────────────────────────────────────────────────
// One record per signed-in device or browser (the server's `sessions` table).
// A refresh token names its session and the generation it was issued as; the
// record holds a coarse label from the closed lists below, never an address,
// a user agent or a name someone typed.

export const SESSIONS = {
  /** A session ends this long after its sign-in, however often it renews. */
  MAX_AGE_DAYS: 365,
  /** Live sessions per account; a sign-in past it ends the least recently renewed ones, it is never refused. */
  MAX_PER_ACCOUNT: 25,
  /** The refresh token a renewal just replaced is answered again for this long (the database's clock). */
  REUSE_GRACE_SECONDS: 120,
} as const;

/** What a session is labelled as: the kind of app that signed in. */
export const SESSION_CLIENT_KINDS = ['desktop', 'web', 'admin', 'android', 'ios', 'unknown'] as const;
export type SessionClientKind = (typeof SESSION_CLIENT_KINDS)[number];

/** The `client` value a sign-in or a refresh body may carry. Anything else is ignored. */
export const SESSION_CLIENT_HINTS = ['desktop', 'web', 'admin', 'android', 'ios'] as const;
export type SessionClientHint = (typeof SESSION_CLIENT_HINTS)[number];

/** The operating system of a session, derived once at sign-in from the user agent, which is not kept. */
export const SESSION_CLIENT_OSES = ['windows', 'macos', 'linux', 'android', 'ios', 'other'] as const;
export type SessionClientOs = (typeof SESSION_CLIENT_OSES)[number];

/** `force:logout` reason when the server ended this session (a sign-out sent with its refresh token, a reused refresh token, too many sessions). */
export const SESSION_ENDED_REASON = 'Your session has ended';
/** `force:logout` reason when the account signed this session out from another of its sessions. */
export const SIGNED_OUT_ELSEWHERE_REASON = 'You were signed out from another device';
/**
 * The 404 of a per-session sign-out: an unknown session id and another
 * account's one answer the same.
 */
export const SESSION_NOT_FOUND_MESSAGE = 'Session not found';
/**
 * The 400 of a per-session sign-out aimed at the caller's own session: signing
 * out is what ends that one.
 */
export const SESSION_REVOKE_CURRENT_MESSAGE = 'This is the session you are using: sign out to end it';
/**
 * The 400 of a session sign-out whose step-up password is wrong (the one answer
 * its bucket keeps charged).
 */
export const STEP_UP_PASSWORD_INCORRECT_MESSAGE = 'Password is incorrect';
/**
 * The 400 of a sign-out of the other sessions whose `trustedDeviceToken` is
 * not a string of a token's size.
 */
export const TRUSTED_DEVICE_TOKEN_INVALID_MESSAGE = 'Invalid trusted device token';
/**
 * The 400 of a sign-out of the other sessions whose `rememberMe` is present
 * and not a boolean.
 */
export const REMEMBER_ME_INVALID_MESSAGE = 'rememberMe must be true or false';
/** Minimum age to use the Service: France's age of digital consent; the Terms and the Privacy Policy read it. */
export const MINIMUM_AGE = 15;

/** Characters that text shown to STRANGERS (a server description, a join
 *  request message, a ban reason) may never carry: control characters and the
 *  bidi-override / zero-width / invisible format characters that let text
 *  visually read as something it is not — ANNOTATION_TEXT_FORBIDDEN_RE's set
 *  plus the C1 controls, the soft hyphen, the Arabic and Mongolian format
 *  marks, the line/paragraph separators, the interlinear annotation and
 *  noncharacter block, and the TAG characters (U+E0000–E007F, invisible text
 *  carriers — hence the `u` flag, without which no astral code point can be
 *  matched at all). The newline (U+000A) is allowed because descriptions are
 *  multi-line. Non-global on purpose (`.test()` on a /g regex mutates
 *  lastIndex). */
// eslint-disable-next-line no-control-regex
export const DISCOVERY_TEXT_FORBIDDEN_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\uFFFE\uFFFF\u{E0000}-\u{E007F}]/u;

export const THEME_PATTERN_TYPES = ['none', 'stripes', 'grid', 'dots', 'crosshatch', 'custom-svg'] as const;
export type ThemePatternType = (typeof THEME_PATTERN_TYPES)[number];

export const THEME_PATTERN_AREAS = ['sidebar', 'channel', 'chat'] as const;
export type ThemePatternArea = (typeof THEME_PATTERN_AREAS)[number];

export const ALLOWED_ATTACHMENT_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'application/pdf',
  'text/plain', 'text/csv',
  'audio/mpeg', 'audio/ogg', 'audio/wav',
  'video/mp4', 'video/webm',
] as const;

export function getMaxAttachmentSize(mimeType: string): number {
  return mimeType.startsWith('video/') ? LIMITS.MAX_VIDEO_ATTACHMENT_SIZE : LIMITS.MAX_ATTACHMENT_SIZE;
}

export const INVITE_CODE_LENGTH = 8;

/** Regex to match @[userId] mention tokens in message content */
export const MENTION_RE = /@\[([^\]]{1,30})\]/g;

/** The `@everyone` token, exactly this spelling. */
export const EVERYONE_MENTION = '@everyone';

/**
 * Where `@everyone` tokens start in `content`: the token is not preceded by
 * a word character or another `@` (`me@everyone`, `@@everyone` are not it),
 * not a prefix of a longer word (`@everyone-else`, `@everyone2` are not it),
 * and never inside a user mention (`@[…]`). One function for the server (does
 * the message ping?) and the renderer (where to draw the badge), so the two
 * can never disagree — and a plain scan rather than a lookbehind regex, which
 * the oldest WebKit the desktop app runs on rejects at parse time (a syntax
 * error there takes the whole bundle down). Whether the token PINGS anyone is
 * the server's decision at send time (`Message.mentionsEveryone`: the author
 * held MENTION_EVERYONE in the channel); a renderer must never treat the bare
 * text as a mention.
 */
export function findEveryoneMentions(content: string): number[] {
  const mentionSpans: Array<[number, number]> = [];
  const re = new RegExp(MENTION_RE.source, MENTION_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) mentionSpans.push([m.index, m.index + m[0].length]);
  const insideMention = (i: number) => mentionSpans.some(([s, e]) => i >= s && i < e);

  const found: number[] = [];
  let from = 0;
  for (;;) {
    const i = content.indexOf(EVERYONE_MENTION, from);
    if (i < 0) break;
    from = i + EVERYONE_MENTION.length;
    const before = i === 0 ? '' : content[i - 1];
    const after = content[i + EVERYONE_MENTION.length] ?? '';
    if (before !== '' && /[\w@]/.test(before)) continue;
    if (after !== '' && /[\w-]/.test(after)) continue;
    if (insideMention(i)) continue;
    found.push(i);
  }
  return found;
}

/** Whether `content` contains an @everyone token. */
export function mentionsEveryone(content: string): boolean {
  return findEveryoneMentions(content).length > 0;
}

export const WS_EVENTS = {
  MESSAGE_NEW: 'message:new',
  MESSAGE_UPDATE: 'message:update',
  MESSAGE_DELETE: 'message:delete',
  CHANNEL_CREATED: 'channel:created',
  CHANNEL_UPDATED: 'channel:updated',
  CHANNEL_DELETED: 'channel:deleted',
  // Secure channels only — emitted to the channel:{id} room on invite/remove/
  // leave so member lists refresh and clients re-key on next send. Secure
  // channel events NEVER go to server:{id} (non-members must learn nothing).
  CHANNEL_MEMBERS_UPDATED: 'channel:members_updated',
  CATEGORY_CREATED: 'category:created',
  CATEGORY_UPDATED: 'category:updated',
  CATEGORY_DELETED: 'category:deleted',
  MEMBER_JOINED: 'member:joined',
  MEMBER_LEFT: 'member:left',
  PRESENCE_UPDATE: 'presence:update',
  VOICE_CHANNEL_USERS: 'voice:channel_users',
  VOICE_USER_JOINED: 'voice:user_joined',
  VOICE_USER_LEFT: 'voice:user_left',
  VOICE_STATE_UPDATE: 'voice:state_update',
  VOICE_SPEAKING: 'voice:speaking',
  VOICE_E2E_KEY: 'voice:e2e:key',
  VOICE_E2E_KEY_REQUEST: 'voice:e2e:key_request',
  VOICE_ERROR: 'voice:error',
  VOICE_REJOIN: 'voice:rejoin',
  VOICE_TRANSPORT_CREATED: 'voice:transport_created',
  VOICE_TRANSPORT_CONNECT: 'voice:transport:connect',
  VOICE_PRODUCE: 'voice:produce',
  VOICE_NEW_CONSUMER: 'voice:new_consumer',
  VOICE_CONSUMER_RESUME: 'voice:consumer:resume',
  VOICE_PRODUCER_CLOSE: 'voice:producer:close',
  VOICE_PRODUCER_CLOSED: 'voice:producer_closed',
  VOICE_RTP_CAPABILITIES: 'voice:rtp_capabilities',
  TYPING_START: 'typing:start',
  TYPING_STOP: 'typing:stop',
  CHANNEL_JOIN: 'channel:join',
  CHANNEL_LEAVE: 'channel:leave',
  VOICE_JOIN: 'voice:join',
  VOICE_LEAVE: 'voice:leave',
  VOICE_MUTE: 'voice:mute',
  VOICE_DEAF: 'voice:deaf',
  MESSAGE_REACTION_UPDATE: 'message:reaction_update',
  SERVER_UPDATED: 'server:updated',
  USER_UPDATED: 'user:updated',
  UNREAD_INIT: 'unread:init',
  DM_MESSAGE_NEW: 'dm:message:new',
  DM_MESSAGE_UPDATE: 'dm:message:update',
  DM_MESSAGE_DELETE: 'dm:message:delete',
  DM_TYPING_START: 'dm:typing:start',
  DM_TYPING_STOP: 'dm:typing:stop',
  DM_JOIN: 'dm:join',
  DM_MESSAGE_REACTION_UPDATE: 'dm:message:reaction_update',
  DM_UNREAD_INIT: 'dm:unread:init',
  DM_VOICE_OFFER: 'dm:voice:offer',
  DM_VOICE_JOINED: 'dm:voice:joined',
  DM_VOICE_LEFT: 'dm:voice:left',
  DM_VOICE_STATE_UPDATE: 'dm:voice:state_update',
  DM_VOICE_SPEAKING: 'dm:voice:speaking',
  DM_VOICE_SIGNAL: 'dm:voice:signal',
  DM_VOICE_JOIN: 'dm:voice:join',
  DM_VOICE_LEAVE: 'dm:voice:leave',
  DM_VOICE_MUTE: 'dm:voice:mute',
  DM_VOICE_DEAF: 'dm:voice:deaf',
  DM_VOICE_ENDED: 'dm:voice:ended',
  DM_VOICE_DECLINE: 'dm:voice:decline',
  FRIEND_REQUEST_RECEIVED: 'friend:request_received',
  FRIEND_REQUEST_ACCEPTED: 'friend:request_accepted',
  FRIEND_REMOVED: 'friend:removed',
  DM_CONVERSATION_DELETED: 'dm:conversation:deleted',
  DM_CONVERSATION_READ_ONLY: 'dm:conversation:read_only',
  MEMBER_ROLE_UPDATED: 'member:role_updated',
  MEMBER_KICKED: 'member:kicked',
  SERVER_DELETED: 'server:deleted',
  // Server discovery join requests. The first two go ONLY to the moderator
  // audience (user:{id} rooms of KICK_MEMBERS / ADMINISTRATOR holders + the
  // owner — never server:{id}); the last two go to the requester's user room.
  SERVER_JOIN_REQUEST: 'server:join_request',
  SERVER_JOIN_REQUEST_RESOLVED: 'server:join_request_resolved',
  SERVER_JOIN_APPROVED: 'server:join_approved',
  SERVER_JOIN_DECLINED: 'server:join_declined',
  // The ban list of a space changed (unban, kick, heir unban). Moderator
  // audience only, and carries no ban data: the client refetches the list.
  SERVER_BANS_CHANGED: 'server:bans_changed',
  VOICE_SERVER_MUTE: 'voice:server_mute',
  VOICE_SERVER_DEAFEN: 'voice:server_deafen',
  VOICE_FORCE_MOVE: 'voice:force_move',
  VOICE_FORCE_MOVED: 'voice:force_moved',
  VOICE_SCREEN_SHARE_START: 'voice:screen_share:start',
  VOICE_SCREEN_SHARE_STOP: 'voice:screen_share:stop',
  VOICE_SCREEN_SHARE_STATE: 'voice:screen_share:state',
  VOICE_ANNOTATION_OPS: 'voice:annotation:ops',
  VOICE_ANNOTATION_STATE: 'voice:annotation:state',
  VOICE_ANNOTATION_LIVE: 'voice:annotation:live',
  ADMIN_METRICS: 'admin:metrics',
  ADMIN_SUBSCRIBE_METRICS: 'admin:subscribe_metrics',
  ADMIN_UNSUBSCRIBE_METRICS: 'admin:unsubscribe_metrics',
  ANNOUNCEMENT_NEW: 'announcement:new',
  ANNOUNCEMENT_INIT: 'announcement:init',
  REPORT_NEW: 'report:new',
  ADMIN_SUBSCRIBE_REPORTS: 'admin:subscribe_reports',
  ADMIN_UNSUBSCRIBE_REPORTS: 'admin:unsubscribe_reports',
  SUPPORT_MESSAGE_NEW: 'support:message:new',
  SUPPORT_STATUS_CHANGE: 'support:status_change',
  SUPPORT_TICKET_NEW: 'support:ticket:new',
  ADMIN_SUBSCRIBE_SUPPORT: 'admin:subscribe_support',
  ADMIN_UNSUBSCRIBE_SUPPORT: 'admin:unsubscribe_support',
  FORCE_LOGOUT: 'force:logout',
  // Roles & Permissions
  ROLE_CREATED: 'role:created',
  ROLE_UPDATED: 'role:updated',
  ROLE_DELETED: 'role:deleted',
  ROLE_REORDERED: 'role:reordered',
  MEMBER_ROLES_UPDATED: 'member:roles_updated',
  CHANNEL_PERMISSIONS_UPDATED: 'channel:permissions_updated',
  MEMBER_NICKNAME_UPDATED: 'member:nickname_updated',
  // Incoming webhooks: the server's webhook list changed (moderators refetch);
  // a webhook's messages were purged from one channel in one statement.
  WEBHOOK_CHANGED: 'webhook:changed',
  MESSAGE_BULK_DELETED: 'message:bulk_deleted',
  // A webhook was deleted WITHOUT purge: its rows in one channel now read as a
  // deleted webhook's (sent to that channel's room, never the space room).
  WEBHOOK_MESSAGES_DETACHED: 'webhook:messages_detached',
} as const;

export const THEME_COLOR_KEYS = [
  'bg-primary', 'bg-secondary', 'bg-tertiary', 'bg-hover', 'bg-active', 'bg-floating',
  'sidebar', 'channel', 'chat',
  'text-primary', 'text-secondary', 'text-muted', 'text-link',
  'accent-primary', 'accent-hover', 'accent-success', 'accent-warning', 'accent-danger', 'accent-info',
  'border',
  'voice-connected', 'voice-speaking', 'voice-muted',
  'scrollbar-thumb', 'scrollbar-thumb-hover',
  'selection-bg', 'selection-text',
] as const;

export type ThemeColorKey = (typeof THEME_COLOR_KEYS)[number];

export const THEME_COLOR_GROUPS: Record<string, readonly ThemeColorKey[]> = {
  'Backgrounds': ['bg-primary', 'bg-secondary', 'bg-tertiary', 'bg-hover', 'bg-active', 'bg-floating'],
  'Layout': ['sidebar', 'channel', 'chat'],
  'Text': ['text-primary', 'text-secondary', 'text-muted', 'text-link'],
  'Accents': ['accent-primary', 'accent-hover', 'accent-success', 'accent-warning', 'accent-danger', 'accent-info'],
  'Borders': ['border'],
  'Voice': ['voice-connected', 'voice-speaking', 'voice-muted'],
  'Scrollbar': ['scrollbar-thumb', 'scrollbar-thumb-hover'],
  'Selection': ['selection-bg', 'selection-text'],
} as const;

/**
 * The theme keys that paint ON another surface instead of BEING one, where an
 * alpha channel is meaningful — and, since the 2026 redesign, the norm: hover,
 * active, hairline borders and scrollbars are mixed from the accent family into
 * transparency, which is what keeps a dark theme tinted rather than grey.
 *
 * Everything else is an opaque surface. Alpha on those would let whatever sits
 * behind show through a panel that is supposed to be solid, so the validator
 * keeps them hex-only — see `isValidThemeColorValue`.
 */
export const TRANSLUCENT_THEME_COLOR_KEYS: readonly ThemeColorKey[] = [
  'bg-hover',
  'bg-active',
  'border',
  'scrollbar-thumb',
  'scrollbar-thumb-hover',
  'selection-bg',
  'selection-text',
] as const;

export const BUILT_IN_THEME_IDS = ['dark', 'light', 'midnight', 'tactical'] as const;

// ─── Verify-first registration ──────────────────────────────────────────────
// No account exists until the 6-digit code mailed to the address comes back.
// The start of a registration answers the same for every address (new, already
// registered, blocked, recently mailed), so it reveals nothing about any of them.
export const SIGNUP = {
  CODE_LENGTH: 6,
  /** a mailed code works this long */
  CODE_TTL_MINUTES: 15,
  /** a pending registration (and its id) lives this long */
  PENDING_TTL_MINUTES: 60,
  /** wrong codes allowed per pending registration before it is burned */
  MAX_CODE_ATTEMPTS: 10,
  /** one resend per pending registration, no earlier than this after the first mail */
  RESEND_AFTER_SECONDS: 600,
  MAX_RESENDS: 1,
  /** sign-up mails one mailbox can receive per window, whatever the number of attempts */
  LEDGER_MAX_MAILS: 2,
  /** of those, the "you already have an account" notice goes out only on an otherwise empty window */
  LEDGER_MAX_NOTICES: 1,
  LEDGER_WINDOW_DAYS: 30,
} as const;

/** The only synchronous conflict of a registration start: usernames are public. */
export const USERNAME_TAKEN_MESSAGE = 'This username is already taken';
/** Every refused completion (wrong, expired or used-up code, unknown id): one answer. */
export const SIGNUP_CODE_INVALID_MESSAGE = 'Invalid or expired code';
/** Only ever shown to someone who just proved they read the mailbox. */
export const SIGNUP_EMAIL_REGISTERED_MESSAGE = 'This email address already has an account. Sign in instead.';
