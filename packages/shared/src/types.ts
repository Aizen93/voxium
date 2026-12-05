import type { AnnotationOp, AnnotationScene, AnnotationLiveEvent } from './annotations.js';
import type { ServerJoinMode, DiscoveryTier, WebhookType, SessionClientHint, SessionClientKind, SessionClientOs } from './constants.js';

// ─── User ────────────────────────────────────────────────────────────────────

export type UserRole = 'user' | 'admin' | 'superadmin';

export interface User {
  id: string;
  username: string;
  displayName: string;
  email: string;
  avatarUrl: string | null;
  bio: string | null;
  status: UserStatus;
  role: UserRole;
  totpEnabled: boolean;
  emailVerified: boolean;
  /** The account has not (yet) accepted the current Terms of Service and
   *  Privacy Policy — true for accounts created before consent was collected
   *  at signup. Every functional route and the socket refuse until it is
   *  given (POST /auth/consent); the client shows the consent screen. */
  consentRequired: boolean;
  isSupporter: boolean;
  supporterTier: SupporterTier;
  createdAt: string;
}

export type SupporterTier = 'first' | 'top' | null;

export type UserStatus = 'online' | 'idle' | 'dnd' | 'offline';

/** User without private fields — safe for broadcasting to other clients */
export type PublicUser = Omit<User, 'email' | 'totpEnabled' | 'emailVerified' | 'consentRequired'>;

export interface UserProfile extends User {
  bio: string | null;
  servers: ServerSummary[];
}

// ─── Auth ────────────────────────────────────────────────────────────────────

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

/**
 * One sign-in session of the account, as `GET /auth/sessions` lists it (live
 * sessions only: of the account's current token version and not expired).
 * Both times are ISO 8601 in UTC, rounded down by the server: nothing finer
 * is sent. No address, no user agent, no device name.
 */
export interface SessionSummary {
  /**
   * The session's id: what `DELETE /auth/sessions/:sessionId` takes. Not a
   * credential.
   */
  id: string;
  clientKind: SessionClientKind;
  clientOs: SessionClientOs;
  /**
   * The day it was signed in: UTC midnight of that day (show it as a date in
   * UTC).
   */
  signedInAt: string;
  /** When it last renewed itself, rounded down to the hour. */
  lastActiveAt: string;
  /**
   * The session of the access token that asked ("This device"); false for all
   * of them when that token names none.
   */
  current: boolean;
}

/**
 * `GET /auth/sessions`: the caller's own session first, then the others, most
 * recently renewed first.
 */
export interface SessionListResponse {
  sessions: SessionSummary[];
}

/**
 * `POST /auth/sessions/revoke-others`. `revoked` counts the OTHER sessions
 * that were live and are now ended; a refresh token issued before sessions
 * and never used since has no session to count, and the version bump ends it
 * all the same. The client stores the pair (and the trusted-device token)
 * when they are present, and must not count on their presence: a later
 * server may end the others without moving the caller to a new pair.
 *
 * The request moves the account to a new token version, as a password change
 * does (`POST /auth/change-password`, ChangePasswordRequest), and a client
 * MUST, around either of them:
 *  - before sending, await any renewal in flight, then hold renewals until
 *    the answer is stored: once the change commits, a refresh token of the
 *    old version is refused;
 *  - never store a renewal answer that arrives after the change (its pair is
 *    of the old version);
 *  - send it once at a time (single-flight): a second submit made with the
 *    old access token loses with 401 'Session invalidated' (the version it
 *    was admitted with has moved);
 *  - reopen its socket with the new access token: the server closes every
 *    socket of the account after the commit, the caller's too.
 * An answer lost after the commit cannot be asked for again: the pair the
 * device still holds is of the old version, so it signs in again, and its
 * trusted-device token, of the old version too, no longer skips the
 * two-factor step. A sign-out of one session (`DELETE
 * /auth/sessions/:sessionId`) moves no version, so the trusted-device token
 * of the device signed out stays valid: only this request and a password
 * change end it.
 */
export interface RevokeOtherSessionsResponse {
  revoked: number;
  accessToken?: string;
  refreshToken?: string;
  /**
   * Present only when the request carried a valid trusted-device token of this
   * account: the same trust, re-issued under the new token version, with the
   * same expiry.
   */
  trustedDeviceToken?: string;
}

/**
 * `DELETE /auth/sessions/:sessionId`: that session and its sockets are ended.
 * The account's token version does not move, so the caller keeps its pair,
 * and the trusted-device token of the device signed out stays valid (see
 * RevokeOtherSessionsResponse).
 */
export interface RevokeSessionResponse {
  revoked: 1;
}

// ─── Auth request bodies ─────────────────────────────────────────────────────
// What the server reads from each body. Every field is checked on arrival:
// the types say what a client sends, the server trusts none of it.

/**
 * The kind of app a request comes from: one of SESSION_CLIENT_HINTS.
 * Optional; a value outside the list is ignored, never refused. It labels
 * the session the request opens (a sign-in, the two-factor step, a
 * registration's completion, and a password change or a sign-out of the
 * other sessions only for a caller whose access token names no session); on
 * a refresh it labels nothing.
 */
export interface SessionClientField {
  client?: SessionClientHint;
}

/** `POST /auth/login`. */
export interface LoginRequest extends SessionClientField {
  email: string;
  password: string;
  /** Absent means yes. */
  rememberMe?: boolean;
  /**
   * The trusted-device token a two-factor sign-in answered: no code is
   * asked while it is valid.
   */
  trustedDeviceToken?: string;
}

/**
 * `POST /auth/totp/verify`: the challenge a sign-in answered and the code.
 * `client` labels the session only when the challenge carries no label of
 * the sign-in that asked for it.
 */
export interface TotpVerifyRequest extends SessionClientField {
  totpToken: string;
  code: string;
}

/**
 * `POST /auth/register/complete`: the pending registration and its mailed
 * code.
 */
export interface RegisterCompleteRequest extends SessionClientField {
  pendingId: string;
  code: string;
  /**
   * Another username, after a 409 for a taken one (the same code still
   * holds).
   */
  username?: string;
}

/**
 * `POST /auth/refresh`: the session's refresh token; the answer is a new
 * pair (AuthTokens), to be stored whole: the token sent is replaced.
 */
export interface RefreshRequest extends SessionClientField {
  refreshToken: string;
}

/**
 * `POST /auth/logout`: ends the session the token names on the server,
 * whatever its generation. No bearer needed; the answer is an empty 204.
 */
export interface LogoutRequest {
  refreshToken: string;
}

/**
 * `POST /auth/change-password`: answered with the caller's new pair
 * (AuthTokens). What a client must do around it is written on
 * RevokeOtherSessionsResponse.
 */
export interface ChangePasswordRequest extends SessionClientField {
  currentPassword: string;
  newPassword: string;
  /**
   * For a caller whose access token names no session: its new session's
   * "Remember me" (absent means yes).
   */
  rememberMe?: boolean;
}

/** `DELETE /auth/sessions/:sessionId`: the account password. */
export interface RevokeSessionRequest {
  password: string;
}

/** `POST /auth/sessions/revoke-others` (RevokeOtherSessionsResponse). */
export interface RevokeOtherSessionsRequest extends SessionClientField {
  /** The account password. */
  password: string;
  /**
   * This device's trusted-device token, when it holds one: re-issued under
   * the new version.
   */
  trustedDeviceToken?: string;
  /**
   * For a caller whose access token names no session: its new session's
   * "Remember me". A boolean; absent means yes.
   */
  rememberMe?: boolean;
}

export interface RegisterRequest {
  username: string;
  email: string;
  password: string;
  displayName?: string;
}

// ─── Server ──────────────────────────────────────────────────────────────────

export interface Server {
  id: string;
  name: string;
  iconUrl: string | null;
  invitesLocked: boolean;
  ownerId: string;
  createdAt: string;
  // Directory profile. Every select
  // that spells out invitesLocked/ownerId/createdAt carries these too.
  description: string | null;
  tags: string[];
  /** "Listed in Explore" — the owner's switch; eligibility also needs invites
   *  unlocked, no admin block and an unbanned owner (materialised server-side). */
  discoverable: boolean;
  joinMode: ServerJoinMode;
}

export interface ServerSummary {
  id: string;
  name: string;
  iconUrl: string | null;
}

export interface ServerDetail extends Server {
  channels: Channel[];
  categories: Category[];
  memberCount: number;
}

export interface CreateServerRequest {
  name: string;
}

// ─── Server discovery ───────────────────────────────────────────────────────

/** One directory card. The three activity inputs are printed on the card —
 *  they ARE the ranking. memberCount is live; the rest is a daily snapshot. */
export interface DiscoveryServer {
  id: string;
  name: string;
  iconUrl: string | null;
  description: string | null;
  tags: string[];
  memberCount: number;
  onlineCount: number;
  weeklyMessages: number;
  joinMode: ServerJoinMode;
  featured: boolean;
  isMember: boolean;
  requestPending: boolean;
  createdAt: string;
  /** When the daily cycle last refreshed the activity figures; null until the first pass. */
  statsRefreshedAt: string | null;
  /** The activity badge: a rank among listed spaces by the same score (DISCOVERY_TIER_TOP_FRACTION); null below Bronze or before the first computation. */
  tier: DiscoveryTier | null;
}

/** The score at every tier's cut, as the stats job stores it (Redis `discovery:tiers`). `thresholds` is null below the minimum population. */
export interface DiscoveryTierThresholds {
  computedAt: string;
  population: number;
  thresholds: Record<DiscoveryTier, number> | null;
}

export interface DiscoveryPage {
  /** Only on the first page without a query — a separate row, never mixed into the ranked list. */
  featured: DiscoveryServer[];
  servers: DiscoveryServer[];
  nextCursor: string | null;
  /** Capped at DISCOVERY_TOTAL_CAP (the client shows "1,000+"). */
  totalCapped: number;
}

/** A user summary carried by bans and join requests. */
export interface ServerMemberSummary {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ServerBan {
  serverId: string;
  userId: string;
  reason: string | null;
  createdAt: string;
  user: ServerMemberSummary;
  bannedBy: { id: string; username: string; displayName: string } | null;
}

export type ServerJoinRequestStatus = 'pending' | 'declined';

export interface ServerJoinRequest {
  id: string;
  serverId: string;
  userId: string;
  message: string | null;
  status: ServerJoinRequestStatus;
  createdAt: string;
  user: ServerMemberSummary;
}

/** 'joined' = the requester got in by another door (invite, open-mode join) and the request was swept. */
export type ServerJoinRequestOutcome = 'approved' | 'declined' | 'cancelled' | 'joined';

/** What the owner's Discovery tab reads from GET /servers/:id — the live
 *  member count, the daily activity snapshot and the curation/block state. */
export interface ServerDiscoveryInfo {
  memberCount: number;
  onlineCount: number;
  weeklyMessages: number;
  statsRefreshedAt: string | null;
  discoveryListed: boolean;
  discoveryBlockedAt: string | null;
  featuredAt: string | null;
  /** The Active sort's score: online × 10 + messages this week + members (DISCOVERY_SCORE_WEIGHTS). */
  activityScore: number;
  tier: DiscoveryTier | null;
  /** The next tier up and the score it starts at; null at the top or without cuts. */
  nextTier: { tier: DiscoveryTier; score: number } | null;
  /** False while the directory has fewer active spaces than DISCOVERY_TIER_MIN_POPULATION (no badges anywhere). */
  tiersAvailable: boolean;
  /** The score every tier starts at, for the ladder; null without cuts. */
  tierThresholds: Record<DiscoveryTier, number> | null;
}

// ─── Category ───────────────────────────────────────────────────────────────

export interface Category {
  id: string;
  name: string;
  serverId: string;
  position: number;
  createdAt: string;
}

// ─── Channel ─────────────────────────────────────────────────────────────────

export type ChannelType = 'text' | 'voice';

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  serverId: string;
  categoryId: string | null;
  position: number;
  createdAt: string;
  /** Invite-only E2E-encrypted channel. Only ever true on `type: 'text'`. */
  secure?: boolean;
  /** Creator (secure channels only) — the sole membership manager. */
  createdById?: string | null;
}

export interface CreateChannelRequest {
  name: string;
  type: ChannelType;
  categoryId?: string;
}

/** One row of a secure channel's member list. */
export interface SecureChannelMember {
  userId: string;
  isCreator: boolean;
  addedAt: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

// ─── Message ─────────────────────────────────────────────────────────────────

export interface ReactionGroup {
  emoji: string;
  count: number;
  userIds: string[];
}

export interface Attachment {
  id: string;
  s3Key: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  expired: boolean;
}

export interface Message {
  id: string;
  content: string;
  /** E2E DMs: content is a ciphertext envelope (client decrypts locally). */
  encrypted?: boolean;
  /** E2E DMs, client-side only: attachment metadata recovered from the
   *  decrypted payload (real names/keys — never sent to the server). */
  e2eAttachments?: import('./e2e.js').E2EAttachmentMeta[];
  type?: string;
  channelId: string | null;
  conversationId?: string | null;
  replyToId?: string | null;
  replyTo?: {
    id: string;
    content: string;
    encrypted?: boolean;
    author: MessageAuthor;
  } | null;
  /** Always present: for a webhook-authored row the server synthesises it
   *  (`isWebhook: true`, id `webhook:{webhookId}` — never a user id). */
  author: MessageAuthor;
  /** Set when an incoming webhook posted the message (null once the webhook
   *  is deleted: the message stays, labelled with the name it posted under). */
  webhookId?: string | null;
  /** The name the webhook posted under, frozen at post time: what labels the
   *  row once the webhook is deleted. Only on webhook-authored rows. */
  webhookName?: string | null;
  mentions?: MessageAuthor[];
  /** The server's word that this message pings the whole channel: the author
   *  wrote `@everyone` AND held MENTION_EVERYONE there when it was sent (or
   *  last edited). Absent or false: the token, if present, is plain text. */
  mentionsEveryone?: boolean;
  attachments?: Attachment[];
  createdAt: string;
  editedAt: string | null;
  reactions: ReactionGroup[];
}

export interface MessageAuthor {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  role?: UserRole;
  isSupporter?: boolean;
  supporterTier?: SupporterTier;
  /** A synthesised author for a webhook-posted message: there is no user
   *  behind it (no profile, no DM, no mention). */
  isWebhook?: boolean;
}

// ─── Incoming Webhooks ───────────────────────────────────────────────────────

/** A webhook as the management API lists it. Never carries the token, its
 *  hash or the GitHub secret. */
export interface Webhook {
  id: string;
  serverId: string;
  channelId: string;
  name: string;
  type: WebhookType;
  enabled: boolean;
  /** Set while a platform admin's disable is in force: `enabled` is false and
   *  the owner's PATCH { enabled: true } answers 403 until an admin re-enables. */
  adminDisabledAt: string | null;
  /** Set when a kick or ban of the member who held the live URL (the creator,
   *  or whoever rotated it last) disabled the webhook: the URL may have left
   *  with them. Cleared by any enable (owner or admin) or a rotate. */
  creatorRemovedAt: string | null;
  createdBy: { id: string; username: string; displayName: string } | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** The last rotation of the credential, and who did it (null before the first). */
  lastRotatedAt: string | null;
  lastRotatedBy: { id: string; username: string; displayName: string } | null;
}

/** A channel a webhook may be bound to by THIS caller (GET
 *  /servers/:serverId/webhooks/targets): a non-secure text channel of the
 *  server the caller can VIEW and SEND_MESSAGES in, as the create and move
 *  checks decide it. */
export interface WebhookTarget {
  id: string;
  name: string;
  categoryId: string | null;
  position: number;
}

/** One row of `GET /servers/:serverId/channels/attachment-targets`: a
 *  non-secure text channel of the space where the caller holds VIEW_CHANNEL,
 *  SEND_MESSAGES and ATTACH_FILES, i.e. where a message with an attachment
 *  can be posted. */
export interface AttachmentTarget {
  id: string;
  name: string;
  categoryId: string | null;
  position: number;
}

/** The create/rotate answer: the plaintext token (and, for "github", the
 *  signing secret) are shown exactly once. */
export type WebhookCreated = Webhook & { token: string; secret?: string };

/** A row of the platform-admin webhook list (GET /admin/servers/:id/webhooks):
 *  every webhook of the server, plus its channel's name. `null` for a secure
 *  channel, which a webhook never targets (the create and move checks refuse
 *  one): should a row ever point at one, its name stays off the dashboard. */
export interface AdminWebhook extends Webhook {
  channelName: string | null;
}

export interface SendMessageRequest {
  content: string;
}

// ─── Voice ───────────────────────────────────────────────────────────────────

export interface VoiceState {
  userId: string;
  channelId: string;
  serverId: string;
  selfMute: boolean;
  selfDeaf: boolean;
}

export interface VoiceUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  selfMute: boolean;
  selfDeaf: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
  speaking: boolean;
  screenSharing?: boolean;
  /** E2E device this participant joined SECURE voice from — peers seal media
   *  keys to exactly it (spec §21). Absent for plaintext channels. */
  deviceId?: string;
  /** This participant's SECURE voice session epoch. Peers echo it back as
   *  `recipientEpoch` inside every sealed key so a key from one of their dead
   *  sessions can never be installed in a later one (spec §21). The server
   *  only shape-checks and relays it; the binding is cryptographic. */
  epoch?: string;
}

/**
 * The field a voice occupancy event and snapshot carry (`voice:user_joined`,
 * `voice:user_left`, `voice:channel_users`): the channel's occupancy VERSION,
 * a whole number that only grows for the channel, given by the server to each
 * join, leave and reap of it (in the same Redis step as the write) and read
 * with the occupant list by a snapshot (`isVoiceOccupancyVersion` says what a
 * well-formed one is). A list carrying version S holds every change up to S;
 * an event carrying a version the list already reflects changes nothing, and
 * a snapshot older than the list leaves it as it is. Optional both ways: an
 * event or a list without it applies as before.
 */
export interface VoiceOccupancyVersioned {
  occupancyVersion?: number;
}

// ─── mediasoup SFU ──────────────────────────────────────────────────────────

/**
 * Transport parameters sent from server to client on voice:transport_created.
 * Uses `unknown` for mediasoup internal types to avoid coupling shared package
 * to mediasoup — the client casts to mediasoup-client types, the server uses
 * mediasoup/node types.
 */
export interface TransportOptions {
  id: string;
  iceParameters: Record<string, unknown>;
  iceCandidates: Record<string, unknown>[];
  dtlsParameters: Record<string, unknown>;
}

export interface ConsumerOptions {
  id: string;
  producerId: string;
  kind: 'audio' | 'video';
  rtpParameters: Record<string, unknown>;
  producerUserId: string;
  appData?: Record<string, unknown>;
}

// ─── Unread ─────────────────────────────────────────────────────────────────

export interface UnreadCount {
  channelId: string;
  serverId: string;
  count: number;
}

// ─── Direct Messages ────────────────────────────────────────────────────────

export interface Conversation {
  id: string;
  /** The list's order key as the server last served it (`GET /dm` in its paged
   *  mode only; a row opened locally and a legacy answer carry none). */
  updatedAt?: string;
  /** null: that side's account was deleted (the conversation outlived it). */
  user1Id: string | null;
  user2Id: string | null;
  participant: MessageAuthor; // the OTHER user (populated at query time)
  /** Present (and true) only when the other side's account was deleted:
   *  `participant` is then the server's placeholder ("Deleted user", id
   *  `deleted:{conversationId}`, DELETED_PARTICIPANT_ID_PREFIX), never a user. */
  participantDeleted?: boolean;
  /** With the notice text, `type` decides whether an unencrypted preview may
   *  be shown at all: only a listed system notice can be plaintext since the
   *  2.0 cutover (a 2.0 server sends no `type`; the text still decides). */
  lastMessage: { id: string; content: string; encrypted?: boolean; type?: Message['type']; createdAt: string; authorId: string } | null;
  /** E2E DMs: when this conversation started being encrypted. Always set —
   *  conversations are born encrypted (docs/e2e-always-on-plan.md §4.2), so
   *  this is status, never a flag to branch "is encryption on?" against. */
  encryptedAt: string;
  createdAt: string;
  /** The reader's FLOOR (ISO time), present only once they removed the
   *  conversation clearing its history: nothing at or below it is served to
   *  them again, and their device purges what it cached up to it. Absent
   *  otherwise (a 2.1.x server never sends it). */
  clearedUntil?: string;
}

/**
 * The floor of a conversation the reader removed with its history cleared and
 * that is off their list (`GET /dm` answers these as `cleared`, beside `data`,
 * at most DM_CLEARED_LIST_MAX, newest floor first; absent when there is none).
 */
export interface ClearedConversationFloor {
  conversationId: string;
  clearedUntil: string;
}

/**
 * Query parameters of `GET /dm` (the conversation list). Neither present: the
 * legacy list (at most 200 rows, no `nextCursor`). Either present: one page of
 * `limit` rows (DM_LIST_PAGE_DEFAULT when absent, DM_LIST_PAGE_MAX at most)
 * after `cursor`, a `nextCursor` of the answer handed back verbatim.
 */
export interface DMListRequest {
  limit?: string;
  cursor?: string;
}

/** The part of the `GET /dm` answer that pages: present only when more rows exist. */
export interface DMListPageInfo {
  nextCursor?: string;
}

export interface DMUnreadCount {
  conversationId: string;
  count: number;
}

// ─── Friendships ────────────────────────────────────────────────────────────

export type FriendshipStatus = 'pending' | 'accepted';

export interface FriendUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  status: UserStatus;
}

export interface Friendship {
  id: string;
  requesterId: string;
  addresseeId: string;
  status: FriendshipStatus;
  createdAt: string;
  user: FriendUser; // the OTHER user
}

// ─── WebSocket Events ────────────────────────────────────────────────────────

export interface ServerToClientEvents {
  'message:new': (message: Message) => void;
  'message:update': (message: Message) => void;
  'message:delete': (data: { messageId: string; channelId: string }) => void;
  'message:bulk_deleted': (data: { channelId: string; webhookId: string; count: number }) => void;
  'webhook:messages_detached': (data: { channelId: string; webhookId: string }) => void;
  'webhook:changed': (data: { serverId: string }) => void;
  'channel:created': (channel: Channel) => void;
  'channel:updated': (channel: Channel) => void;
  'channel:deleted': (data: { channelId: string; serverId: string }) => void;
  'channel:members_updated': (data: { channelId: string; serverId: string; members: SecureChannelMember[] }) => void;
  'category:created': (category: Category) => void;
  'category:updated': (category: Category) => void;
  'category:deleted': (data: { categoryId: string; serverId: string }) => void;
  'member:joined': (data: { serverId: string; user: PublicUser }) => void;
  'member:left': (data: { serverId: string; userId: string }) => void;
  'presence:update': (data: { userId: string; status: UserStatus }) => void;
  // serverId lets clients keep a channel→server map for cross-server voice
  // presence (the spaces strip's "live" indicators). Removal events don't
  // carry it — removing by channelId alone is always sufficient.
  // `source: 'connect'` marks a SNAPSHOT replay (socket connect, joining a
  // server) as opposed to the list a voice:join answers with: a client that is
  // re-joining its own channel ignores the snapshot for THAT channel, since its
  // join replay is fresher and the snapshot can land after it.
  // `occupancyVersion` (all three): see VoiceOccupancyVersioned.
  'voice:channel_users': (data: { channelId: string; serverId?: string; users: VoiceUser[]; source?: 'connect' } & VoiceOccupancyVersioned) => void;
  'voice:user_joined': (data: { channelId: string; serverId?: string; user: VoiceUser } & VoiceOccupancyVersioned) => void;
  // `epoch` is the E2E session epoch of the session that left (secure voice
  // channels only, spec §21.4): a client holding another epoch for that
  // participant ignores the departure. Absent, a departure applies as before.
  'voice:user_left': (data: { channelId: string; userId: string; epoch?: string } & VoiceOccupancyVersioned) => void;
  'voice:state_update': (data: { channelId: string; userId: string; selfMute: boolean; selfDeaf: boolean; serverMuted: boolean; serverDeafened: boolean }) => void;
  'voice:speaking': (data: { channelId: string; userId: string; speaking: boolean }) => void;
  // Secure voice channels (spec §21): an Olm-sealed media sender key relayed
  // between two participants. The server never parses `envelope`;
  // `fromDeviceId` is the sender's announced device (routing hint — the
  // binding inside the envelope is what the receiver trusts).
  'voice:e2e:key': (data: { channelId: string; from: string; fromDeviceId: string; envelope: string }) => void;
  'voice:e2e:key_request': (data: { channelId: string; from: string }) => void;
  'voice:force_moved': (data: { channelId: string; userId: string; targetChannelId: string }) => void;
  // `channelId`, when present, scopes the error to ONE server voice channel:
  // the client acts on it only while that channel is its active one (a late
  // notice about a channel it has since left must not end its new call).
  'voice:error': (data: { message: string; channelId?: string }) => void;
  // The node that held this socket's voice session in `channelId` ended it
  // and asks the client to join again, through the owner as it is now: the
  // channel is no longer that node's (another node took it over, or reaped
  // it while that node could not reach Redis; the reap announced the
  // departure, or the node does when no reap can have seen the session), or
  // the session's join script failed (sent whether or not the node still
  // owns the channel: the session is then undone through the ordinary
  // leave, whose departure follows unless that leave is refused and no
  // arrival was announced for the session).
  // `transportId` is the id of the send transport of the session it ended:
  // the client acts on the event only for that session (one whose current
  // send transport is that one, or one still joining that did not hold that
  // one last), and, without it (an older server), on its session in that
  // channel, whichever it is.
  'voice:rejoin': (data: { channelId: string; transportId?: string }) => void;
  'voice:transport_created': (data: {
    routerRtpCapabilities: unknown;
    sendTransport: TransportOptions;
    recvTransport: TransportOptions;
  }) => void;
  'voice:new_consumer': (data: ConsumerOptions) => void;
  'voice:producer_closed': (data: { consumerId: string; producerUserId: string }) => void;
  'pong:latency': (timestamp: number) => void;
  'typing:start': (data: { channelId: string; userId: string; username: string }) => void;
  'typing:stop': (data: { channelId: string; userId: string }) => void;
  'message:reaction_update': (data: {
    messageId: string;
    channelId: string;
    emoji: string;
    userId: string;
    action: 'add' | 'remove';
    reactions: ReactionGroup[];
  }) => void;
  'server:updated': (server: Server) => void;
  'user:updated': (data: { userId: string; displayName?: string; avatarUrl?: string | null; role?: string; isSupporter?: boolean; supporterTier?: string | null }) => void;
  'unread:init': (data: { unreads: UnreadCount[] }) => void;
  'dm:message:new': (message: Message) => void;
  'dm:message:update': (message: Message) => void;
  'dm:message:delete': (data: { messageId: string; conversationId: string }) => void;
  'dm:typing:start': (data: { conversationId: string; userId: string; username: string }) => void;
  'dm:typing:stop': (data: { conversationId: string; userId: string }) => void;
  'dm:message:reaction_update': (data: {
    messageId: string;
    conversationId: string;
    emoji: string;
    userId: string;
    action: 'add' | 'remove';
    reactions: ReactionGroup[];
  }) => void;
  'dm:unread:init': (data: { unreads: DMUnreadCount[] }) => void;
  'dm:voice:offer': (data: { conversationId: string; from: VoiceUser }) => void;
  // deviceId = the E2E device the participant answered from — peers seal call
  // signals to exactly that device (docs/e2e-dm-spec.md §20)
  'dm:voice:joined': (data: { conversationId: string; user: VoiceUser & { deviceId?: string } }) => void;
  'dm:voice:left': (data: { conversationId: string; userId: string }) => void;
  'dm:voice:state_update': (data: { conversationId: string; userId: string; selfMute: boolean; selfDeaf: boolean }) => void;
  'dm:voice:speaking': (data: { conversationId: string; userId: string; speaking: boolean }) => void;
  'dm:voice:signal': (data: { from: string; signal: unknown }) => void;
  // rejoin: true only on the answer to a re-join (dm:voice:join with rejoin)
  // whose caller no longer has a place in the call, sent to that socket
  // alone: the client acts on it only while the call that sent the re-join
  // is still its current one. Absent on every other end (an older client
  // ignores the field)
  'dm:voice:ended': (data: { conversationId: string; rejoin?: boolean }) => void;
  // clearedUntil: the floor the remover's own history was cleared to
  // (ISO time), sent only to the remover's user room
  'dm:conversation:deleted': (data: { conversationId: string; clearedUntil?: string }) => void;
  // the other side's account was deleted: the conversation stays, read-only
  'dm:conversation:read_only': (data: { conversationId: string }) => void;
  'friend:request_received': (data: { friendship: Friendship }) => void;
  'friend:request_accepted': (data: { friendship: Friendship }) => void;
  'friend:removed': (data: { userId: string }) => void;
  'member:role_updated': (data: { serverId: string; userId: string; role: MemberRole }) => void;
  'member:roles_updated': (data: { serverId: string; userId: string; roleIds: string[] }) => void;
  'role:created': (data: { serverId: string; role: Role }) => void;
  'role:updated': (data: { serverId: string; role: Role }) => void;
  'role:deleted': (data: { serverId: string; roleId: string }) => void;
  'role:reordered': (data: { serverId: string; roles: { id: string; position: number }[] }) => void;
  'channel:permissions_updated': (data: { serverId: string }) => void;
  'member:nickname_updated': (data: { serverId: string; userId: string; nickname: string | null }) => void;
  'member:kicked': (data: { serverId: string; userId: string }) => void;
  'server:deleted': (data: { serverId: string }) => void;
  // Server discovery join requests (moderator audience only — never server:{id})
  'server:join_request': (data: { serverId: string; request: ServerJoinRequest }) => void;
  'server:join_request_resolved': (data: { serverId: string; userId: string; outcome: ServerJoinRequestOutcome }) => void;
  // Moderator audience only, no ban data: the client fetches the list again
  'server:bans_changed': (data: { serverId: string }) => void;
  // To the requester's user:{id} room
  'server:join_approved': (data: { server: Server }) => void;
  'server:join_declined': (data: { serverId: string; serverName: string }) => void;
  'voice:screen_share:start': (data: { channelId: string; userId: string }) => void;
  'voice:screen_share:stop': (data: { channelId: string; userId: string }) => void;
  'voice:screen_share:state': (data: { channelId: string; sharingUserId: string | null }) => void;
  // rev = server-assigned monotonic counter per share session — late joiners
  // drop ops with rev <= the snapshot's rev (snapshot and ops can arrive from
  // different nodes with no cross-node ordering guarantee)
  'voice:annotation:ops': (data: { channelId: string; userId: string; rev: number; ops: AnnotationOp[] }) => void;
  // restarted: the server's rev counter started over (scene key lost to TTL
  // expiry, Redis loss or a cleanup del mid-share) and this snapshot is the
  // new generation's baseline — a viewer must drop everything it buffered from
  // the previous generation rather than replay it over the snapshot.
  'voice:annotation:state': (data: { channelId: string; sharingUserId: string; rev: number; scene: AnnotationScene; restarted?: boolean }) => void;
  // Ephemeral: never persisted, never hydrated, no rev. A late joiner simply
  // sees the next one; a lost one costs nothing (pointers fade on the
  // viewer's own clock). Sender excluded — it local-echoes.
  'voice:annotation:live': (data: { channelId: string; userId: string; ev: AnnotationLiveEvent }) => void;
  'announcement:new': (announcement: Announcement) => void;
  'announcement:init': (data: { announcements: Announcement[] }) => void;
  'admin:metrics': (data: AdminMetricsSnapshot) => void;
  'report:new': (data: { total: number }) => void;
  'force:logout': (data: { reason: string }) => void;
  'support:message:new': (message: SupportMessageData) => void;
  'support:status_change': (data: { ticketId: string; status: SupportTicketStatus; claimedById?: string; claimedByUsername?: string }) => void;
  'support:ticket:new': (data: { total: number }) => void;
}

export interface ClientToServerEvents {
  'channel:join': (channelId: string) => void;
  'channel:leave': (channelId: string) => void;
  // deviceId: the E2E device the client will seal/open media keys on; epoch:
  // this join's media-session id, which peers echo back inside sealed keys so
  // dead-session keys cannot be re-installed. Both are only honored for SECURE
  // voice channels and shape-validated server-side (spec §21)
  'voice:join': (channelId: string, state?: { selfMute: boolean; selfDeaf: boolean; deviceId?: string; epoch?: string }) => void;
  'voice:leave': () => void;
  'voice:mute': (muted: boolean) => void;
  'voice:deaf': (deafened: boolean) => void;
  'voice:speaking': (speaking: boolean) => void;
  // Secure voice channels: relay an Olm-sealed media key to one co-participant
  'voice:e2e:key': (data: { to: string; envelope: string }) => void;
  'voice:e2e:key_request': (data: { to: string }) => void;
  'voice:transport:connect': (data: { transportId: string; dtlsParameters: unknown }, callback: (response: { error?: string }) => void) => void;
  'voice:produce': (
    data: { kind: 'audio' | 'video'; rtpParameters: unknown; appData?: Record<string, unknown> },
    callback: (response: { producerId?: string; error?: string }) => void,
  ) => void;
  'voice:producer:close': (data: { producerId: string }) => void;
  'voice:consumer:resume': (data: { consumerId: string }) => void;
  'voice:rtp_capabilities': (data: { rtpCapabilities: unknown }) => void;
  'ping:latency': (timestamp: number) => void;
  'typing:start': (channelId: string) => void;
  'typing:stop': (channelId: string) => void;
  'dm:join': (conversationId: string) => void;
  'dm:typing:start': (conversationId: string) => void;
  'dm:typing:stop': (conversationId: string) => void;
  // rejoin: true only from a client re-joining its call after a socket
  // reconnect: the server then rebinds the caller's place in that call, and
  // answers dm:voice:ended with rejoin: true (to this socket alone) when the
  // caller no longer has one, instead of starting a new call that rings the
  // other person.
  // Absent (an older client), the join behaves as it always did
  'dm:voice:join': (conversationId: string, state?: { selfMute: boolean; selfDeaf: boolean; deviceId?: string; rejoin?: boolean }) => void;
  'dm:voice:leave': (conversationId: string) => void;
  'dm:voice:mute': (muted: boolean) => void;
  'dm:voice:deaf': (deafened: boolean) => void;
  'dm:voice:speaking': (speaking: boolean) => void;
  'dm:voice:signal': (data: { to: string; signal: unknown }) => void;
  'dm:voice:decline': (conversationId: string) => void;
  'voice:server_mute': (data: { userId: string; muted: boolean }) => void;
  'voice:server_deafen': (data: { userId: string; deafened: boolean }) => void;
  'voice:force_move': (data: { userId: string; targetChannelId: string }) => void;
  // annotationsVersion: the wire version this server VALIDATES (absent = 1).
  // New clients hide the v2 tools when it is missing or 1, so a sharer on a
  // not-yet-deployed server never ships ops that get rejected after the local
  // echo already drew them.
  'voice:screen_share:start': (callback?: (response: { ok: boolean; error?: string; annotationsVersion?: number }) => void) => void;
  'voice:screen_share:stop': () => void;
  // restarted: the authoritative scene was rebuilt from empty for this batch
  // (fresh share, Redis loss, TTL expiry, corrupt state) — the sharer's client
  // re-sends its full local scene so viewers regain pre-loss objects
  'voice:annotation:ops': (data: { channelId: string; ops: AnnotationOp[] }, callback?: (response: { ok: boolean; error?: string; restarted?: boolean }) => void) => void;
  // Ephemeral sibling of :ops — see ServerToClientEvents. Authorization is per
  // kind: pointer = active sharer; reaction / snapshot = anyone in the voice
  // channel. No callback by design.
  'voice:annotation:live': (data: { channelId: string; ev: AnnotationLiveEvent }) => void;
  'admin:subscribe_metrics': () => void;
  'admin:unsubscribe_metrics': () => void;
  'admin:subscribe_reports': () => void;
  'admin:unsubscribe_reports': () => void;
  'admin:subscribe_support': () => void;
  'admin:unsubscribe_support': () => void;
}

// ─── API Response ────────────────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

// ─── Server Member ───────────────────────────────────────────────────────────

export type MemberRole = 'owner' | 'admin' | 'member';

export interface ServerMember {
  userId: string;
  serverId: string;
  role: MemberRole;
  nickname: string | null;
  joinedAt: string;
  user: PublicUser;
  roles?: Role[];
}

/**
 * GET /servers/:id/members/online — the People panel's slice. `full` means
 * the server is small enough that every member is here, offline included;
 * otherwise only members whose status is not offline, with the viewer and
 * the owner/admins first, and `truncated` when online members exist beyond
 * the cap (`onlineCount` is the server's figure either way).
 */
export interface ServerPeople {
  data: ServerMember[];
  memberCount: number;
  onlineCount: number;
  full: boolean;
  truncated: boolean;
}

/** GET /servers/:id/members (keyset mode) — one page of the directory. */
export interface MemberDirectoryPage {
  data: ServerMember[];
  /** Members matching the filter (the whole membership when unfiltered). */
  total: number;
  hasMore: boolean;
  /** Opaque, signed; hand it back as `cursor` for the next page. */
  nextCursor: string | null;
}

// ─── Roles & Permissions ────────────────────────────────────────────────────

export interface Role {
  id: string;
  serverId: string;
  name: string;
  color: string | null;
  position: number;
  permissions: string; // bigint as decimal string
  isDefault: boolean;
  createdAt: string;
}

export interface ChannelPermissionOverride {
  id: string;
  channelId: string;
  roleId: string;
  allow: string; // bigint as decimal string
  deny: string;  // bigint as decimal string
  role?: Role;
}

/**
 * `knownPermissions` on the three permission writes: the bitmask (decimal
 * string) of every permission the calling build knows. The server takes those
 * bits from the request and keeps every other bit as stored, so a client
 * never clears a permission it does not know. Omitted, the server assumes the
 * bits a 2.1.x client knows (`LEGACY_CLIENT_KNOWN_PERMISSIONS`). A client
 * sends it with every permission value it sends.
 */
export interface CreateRoleRequest {
  name: string;
  color?: string | null;
  permissions?: string;
  knownPermissions?: string;
}

export interface UpdateRoleRequest {
  name?: string;
  color?: string | null;
  /** Sent only when a permission changed: a rename or a colour change sends none. */
  permissions?: string;
  knownPermissions?: string;
}

/** Both masks zero (after the merge) removes the override. */
export interface SetChannelPermissionOverrideRequest {
  allow: string;
  deny: string;
  knownPermissions?: string;
}

export interface EffectivePermissions {
  permissions: string; // bigint as decimal string
  source: 'owner' | 'computed';
}

// ─── Search ─────────────────────────────────────────────────────────────────

export interface SearchResult {
  id: string;
  content: string;
  type?: string;
  channelId: string | null;
  conversationId?: string | null;
  author: MessageAuthor;
  createdAt: string;
  editedAt: string | null;
  channelName?: string;
}

// ─── Invite ──────────────────────────────────────────────────────────────────

export interface Invite {
  code: string;
  serverId: string;
  createdBy: string;
  expiresAt: string | null;
}

// ─── Admin ──────────────────────────────────────────────────────────────────

export interface AdminUser {
  id: string;
  username: string;
  displayName: string;
  email: string;
  avatarUrl: string | null;
  role: UserRole;
  status: UserStatus;
  isSupporter: boolean;
  supporterTier: SupporterTier;
  bannedAt: string | null;
  banReason: string | null;
  createdAt: string;
  /** Present on the detail endpoint (abuse triage surfaces). */
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
}

/** One sighting of a user from an IP, as the admin detail endpoint returns it. */
export interface AdminIpRecord {
  ip: string;
  /** How this IP was FIRST seen: 'register' | 'login' | 'socket'. */
  kind: string;
  country: string | null;
  lastSeenAt: string;
}

export interface AdminServer {
  id: string;
  name: string;
  iconUrl: string | null;
  ownerId: string;
  ownerUsername: string;
  memberCount: number;
  channelCount: number;
  messageCount: number;
  createdAt: string;
  // Directory state (server discovery)
  description: string | null;
  tags: string[];
  discoverable: boolean;
  /** The materialised eligibility: discoverable AND invites unlocked AND not blocked AND owner not banned. */
  discoveryListed: boolean;
  joinMode: ServerJoinMode;
  featuredAt: string | null;
  discoveryBlockedAt: string | null;
  invitesLocked: boolean;
  /** The fourth listing input: a platform-banned owner hides every server they own. */
  ownerBannedAt: string | null;
}

/** What GET /admin/export/servers returns per row — the pre-directory columns only. */
export type AdminServerExport = Pick<AdminServer, 'id' | 'name' | 'iconUrl' | 'ownerId' | 'ownerUsername' | 'memberCount' | 'channelCount' | 'messageCount' | 'createdAt'>;

export interface BanRecord {
  id: string;
  username: string;
  displayName: string;
  email: string;
  bannedAt: string;
  banReason: string | null;
}

export interface IpBanRecord {
  id: string;
  ip: string;
  reason: string | null;
  bannedBy: string;
  bannedByUsername: string;
  createdAt: string;
}

export interface AdminDashboardStats {
  totalUsers: number;
  totalServers: number;
  totalMessages: number;
  onlineUsers: number;
  bannedUsers: number;
  pendingReports: number;
  openTickets: number;
  totalConversations: number;
  totalFriendships: number;
}

export interface GeoStat {
  countryCode: string;
  country: string;
  count: number;
}

export interface AdminMetricsSnapshot {
  onlineUsers: number;
  voiceChannels: number;
  voiceUsers: number;
  dmCalls: number;
  dmVoiceUsers: number;
  messagesLastHour: number;
}

export interface SfuWorkerStats {
  pid: number;
  routerCount: number;
  transportCount: number;
  /** User CPU time in ms */
  cpuUser: number;
  /** System CPU time in ms */
  cpuSystem: number;
  /** Max resident set size in KB */
  memoryRss: number;
}

export interface SfuStats {
  workers: SfuWorkerStats[];
  totalRouters: number;
  portRange: { min: number; max: number; total: number };
  /** The udp+tcp ports the per-worker WebRtcServers listen on; null in the per-transport listen mode (MEDIASOUP_WEBRTC_SERVER=false), where portRange bounds the transport count. */
  webRtcServer: { ports: number[] } | null;
}

export interface SfuMediaCounts {
  totalTransports: number;
  totalProducers: number;
  totalConsumers: number;
}

// ─── Infrastructure Server Locations ─────────────────────────────────────

export interface InfraServer {
  id: string;
  name: string;
  country: string;
  city: string;
  provider: string;
  latitude: number;
  longitude: number;
  createdAt: string;
}

// ─── Resource Limits ─────────────────────────────────────────────────────

export interface ResourceLimits {
  maxChannelsPerServer: number;
  maxVoiceUsersPerChannel: number;
  maxCategoriesPerServer: number;
  maxMembersPerServer: number; // 0 = unlimited
  maxWebhooksPerServer: number;
  /** secure channels per space; maxChannelsPerServer counts the other channels */
  maxSecureChannelsPerServer: number;
}

export interface ServerResourceLimits {
  maxChannelsPerServer: number | null;
  maxVoiceUsersPerChannel: number | null;
  maxCategoriesPerServer: number | null;
  maxMembersPerServer: number | null;
  maxWebhooksPerServer: number | null;
  maxSecureChannelsPerServer: number | null;
}

// ─── Storage ─────────────────────────────────────────────────────────────────

export interface StorageStats {
  totalFiles: number;
  totalSize: number;
  avatarCount: number;
  avatarSize: number;
  serverIconCount: number;
  serverIconSize: number;
  attachmentCount: number;
  attachmentSize: number;
  orphanCount: number;
  orphanSize: number;
}

export interface StorageFile {
  key: string;
  type: 'avatar' | 'server-icon' | 'attachment';
  size: number;
  lastModified: string | null;
  linkedEntity: string | null;
  linkedEntityId: string | null;
  isOrphan: boolean;
  isExpired?: boolean;
}

export interface StorageTopUploader {
  entityId: string;
  entityName: string;
  type: 'user' | 'server';
  fileCount: number;
  totalSize: number;
}

// ─── Reports ────────────────────────────────────────────────────────────────

export type ReportStatus = 'pending' | 'resolved' | 'dismissed';
/** 'server' = a directory listing (the owner is the reported user; name and description snapshot in messageContent). */
export type ReportType = 'message' | 'user' | 'server';

export interface Report {
  id: string;
  type: ReportType;
  status: ReportStatus;
  reason: string;
  /** null once the reporter's account is deleted (the report outlives it: `reporterDeletedAt`). */
  reporterId: string | null;
  reporterUsername: string | null;
  /** null once the reported account is deleted (`reportedUserDeletedAt`); `reportedUsername` is kept. */
  reportedUserId: string | null;
  reportedUsername: string;
  /** When the reporter's account was deleted. Optional: a server older than this field does not send it. */
  reporterDeletedAt?: string | null;
  /** When the reported account was deleted; such a report cannot ban anyone. Optional, as above. */
  reportedUserDeletedAt?: string | null;
  /**
   * When the report will be deleted: REPORT_RETENTION_MONTHS after the
   * earlier deletion of its accounts; null while neither is deleted.
   * Optional, as above.
   */
  expiresAt?: string | null;
  messageId: string | null;
  messageContent: string | null;
  /**
   * Where `messageContent` came from. 'server' = copied from the stored
   * message. 'reporter' = supplied by the reporting client because the message
   * is end-to-end encrypted — the server CANNOT verify it against the
   * ciphertext, so moderators must treat it as an unverified claim.
   */
  contentSource: 'server' | 'reporter';
  channelId: string | null;
  conversationId: string | null;
  serverId: string | null;
  resolvedById: string | null;
  resolvedByUsername: string | null;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

// ─── Support Tickets ────────────────────────────────────────────────────────

export type SupportTicketStatus = 'open' | 'claimed' | 'closed';

export interface SupportTicket {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  status: SupportTicketStatus;
  claimedById: string | null;
  claimedByUsername: string | null;
  lastMessage: string | null;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SupportMessageData {
  id: string;
  ticketId: string;
  authorId: string;
  content: string;
  type: 'user' | 'system';
  createdAt: string;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    role: UserRole;
  };
}

// ─── Community Themes ────────────────────────────────────────────────────────

export type ThemeColors = Record<import('./constants.js').ThemeColorKey, string>;

export type ThemeStatus = 'draft' | 'published' | 'removed';

export interface ThemePattern {
  type: import('./constants.js').ThemePatternType;
  color: string;
  opacity: number;
  size?: number;
  angle?: number;
  svgData?: string;
}

export type ThemePatterns = Partial<Record<import('./constants.js').ThemePatternArea, ThemePattern>>;

export interface CommunityThemeData {
  name: string;
  description: string;
  tags: string[];
  colors: ThemeColors;
  patterns?: ThemePatterns;
  version: number;
}

export interface CommunityTheme extends CommunityThemeData {
  id: string;
  authorId: string;
  authorUsername: string;
  authorDisplayName: string;
  status: ThemeStatus;
  installCount: number;
  createdAt: string;
  updatedAt: string;
}

// ─── Audit Log ──────────────────────────────────────────────────────────────

export type AuditAction =
  | 'user.ban' | 'user.unban' | 'user.delete' | 'user.role_change'
  | 'server.delete' | 'server.transfer'
  | 'server.discovery_feature' | 'server.discovery_unfeature'
  | 'server.discovery_block' | 'server.discovery_unblock'
  | 'ip_ban.create' | 'ip_ban.delete'
  | 'storage.file_delete' | 'storage.cleanup_orphans'
  | 'registration.hygiene_sweep'
  | 'announcement.create' | 'announcement.publish' | 'announcement.delete'
  | 'report.resolve' | 'report.dismiss' | 'report.retention_sweep'
  | 'support.claim' | 'support.close'
  | 'ratelimit.update' | 'ratelimit.reset' | 'ratelimit.clear_user'
  | 'feature_flag.update' | 'feature_flag.reset'
  | 'webhook.disable' | 'webhook.enable' | 'webhook.delete'
  | 'limits.update_global' | 'limits.update_server' | 'limits.reset_server'
  | 'job.update';

// ─── Scheduled jobs (admin) ────────────────────────────────────────────────

/** A scheduled job's mode: `count` works out what it would do without doing it. */
export type JobMode = 'off' | 'count' | 'on';
export type JobRunOutcome = 'success' | 'failed' | 'skipped';

export type AdminJobSchedule =
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'interval'; seconds: number };

/** One recorded run of a job. `summary` holds numbers and a few fixed words only. */
export interface AdminJobRun {
  id: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  nodeId: string;
  mode: Exclude<JobMode, 'off'>;
  outcome: JobRunOutcome;
  skipReason: string | null;
  summary: Record<string, number | string> | null;
  /** A failure as the server's log describes it. */
  error: string | null;
}

/** One job of the server's registry, as GET /admin/jobs lists it. */
export interface AdminJob {
  name: string;
  title: string;
  description: string;
  schedule: AdminJobSchedule;
  scheduleText: string;
  switchable: boolean;
  notSwitchableReason: string | null;
  supportsCountOnly: boolean;
  defaultMode: JobMode;
  mode: JobMode;
  /** The stored mode is one this server cannot run the job in: the job does not run (`mode` reads `off`). */
  modeUnrunnable: boolean;
  /** When an administrator last set the mode, and who (null once that account is deleted). */
  setAt: string | null;
  setBy: { id: string; username: string } | null;
  lastRun: AdminJobRun | null;
  lastFailure: AdminJobRun | null;
  /** The next slot of a daily job, in the server's time; null for an interval job. */
  nextRunAt: string | null;
  /** The last run started more than twice the longest gap its records can have ago (never for a job that is off). */
  overdue: boolean;
  /** A switchable job that is on and has no recorded run yet (not overdue). */
  neverRecorded: boolean;
}

/** GET /admin/jobs/:name/runs: newest first; `nextCursor` is the `before` of the next page. */
export interface AdminJobRunsPage {
  runs: AdminJobRun[];
  nextCursor: string | null;
}

// ─── Announcements ─────────────────────────────────────────────────────────

export type AnnouncementType = 'info' | 'warning' | 'maintenance';
export type AnnouncementScope = 'global' | 'servers';
/** The legal document an announcement may point readers at. */
export type AnnouncementLegalDoc = 'privacy' | 'terms' | 'cookies';

export interface Announcement {
  id: string;
  title: string;
  content: string;
  type: AnnouncementType;
  scope: AnnouncementScope;
  serverIds: string[];
  createdById: string;
  createdByUsername: string;
  publishedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  /** Optional: a server older than this field does not send it. */
  legalDoc?: AnnouncementLegalDoc | null;
}

export interface AuditLogEntry {
  id: string;
  actorId: string | null;
  actorUsername: string | null;
  action: AuditAction;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * Consent flags a registration must carry. Two separate decisions, one per
 * document (CNIL: no bundled or pre-ticked consent); the server refuses a
 * registration without both and records when each was given.
 */
export interface RegistrationConsent {
  acceptTerms: boolean;
  acceptPrivacy: boolean;
}
