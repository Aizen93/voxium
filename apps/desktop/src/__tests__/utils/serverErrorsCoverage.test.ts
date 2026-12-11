// @vitest-environment node
// Filesystem checks against the server source and the locale files — no DOM.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TFunction } from 'i18next';
import {
  LIMITS, USERNAME_TAKEN_MESSAGE, SIGNUP_CODE_INVALID_MESSAGE, SIGNUP_EMAIL_REGISTERED_MESSAGE, CONVERSATION_READ_ONLY_MESSAGE,
  SESSION_NOT_FOUND_MESSAGE, SESSION_REVOKE_CURRENT_MESSAGE, TRUSTED_DEVICE_TOKEN_INVALID_MESSAGE, REMEMBER_ME_INVALID_MESSAGE,
  SIGNED_OUT_ELSEWHERE_REASON, SESSION_ENDED_REASON,
} from '@voxium/shared';
import * as shared from '@voxium/shared';
import { translateServerError, ALL_ERROR_KEYS, SESSION_ERROR_KEYS } from '../../utils/serverErrors';
import { scanServerSentences, type ServerSentence, type ServerSentenceScan } from '../helpers/serverSentences';
import { ENGLISH_ON_PURPOSE } from '../helpers/englishOnPurpose';

/**
 * Every English sentence a normal user can receive from the server is shown in
 * the user's language. A mapping that differs from the server's sentence by
 * one character is dead (the raw English shows instead), so each row below
 * also names WHERE the sentence is written: the test finds that exact source
 * text in the server, the shared package or the desktop's own throw sites.
 */

const t = vi.fn((key: string, opts?: Record<string, unknown>) => `${key}|${JSON.stringify(opts ?? {})}`) as unknown as TFunction;

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const LOCALE_DIR = fileURLToPath(new URL('../../i18n/locales/', import.meta.url));

/** All .ts sources (tests, generated code and this mapping module excluded) the sentences can come from. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'generated' || entry === 'locales' || entry === 'node_modules' || entry === 'dist') continue;
      out.push(...sources(full));
    } else if (/\.tsx?$/.test(entry) && !full.endsWith(join('utils', 'serverErrors.ts'))) {
      out.push(full);
    }
  }
  return out;
}
// `\'` inside a single-quoted literal reads as `'` (e.g. "the owner\'s role")
const SOURCE_TEXT = [
  join(ROOT, 'apps', 'server', 'src'),
  join(ROOT, 'packages', 'shared', 'src'),
  join(ROOT, 'apps', 'desktop', 'src'),
].flatMap(sources).map((f) => readFileSync(f, 'utf8')).join('\n').replace(/\\'/g, "'");

/** Present as a quoted literal ('…', "…" or `…`), or as the raw fragment `src` names. */
function written(message: string, src?: string): boolean {
  if (src) return SOURCE_TEXT.includes(src);
  return [`'${message}'`, `"${message}"`, `\`${message}\``].some((q) => SOURCE_TEXT.includes(q));
}

type Row = { msg: string; key: string; vars?: Record<string, number>; src?: string };

const EXACT: Row[] = [
  // The send path, the search filter, the encrypted-message services
  { msg: 'Invalid attachment', key: 'attachmentInvalid' },
  { msg: 'Invalid attachment size', key: 'attachmentSizeInvalid' },
  { msg: 'Attachment does not belong to this channel', key: 'attachmentWrongChannel' },
  { msg: 'Attachment does not belong to this conversation', key: 'attachmentWrongConversation' },
  { msg: 'Invalid channel', key: 'searchChannelInvalid' },
  { msg: 'No conversation with this user', key: 'e2eNoSharedContext' },
  { msg: 'E2E device not found', key: 'e2eDeviceNotFound', src: "NotFoundError('E2E device')" },
  { msg: 'No keys available for this device', key: 'e2eNoKeysAvailable' },
  { msg: 'Unknown device', key: 'e2eUnknownDevice' },
  { msg: 'No E2E device registered', key: 'e2eNoDevice' },
  // DEVICE_PASSWORD_REQUIRED_MESSAGE (shared): a new device, or new keys for
  // one, from a session that proves neither the password nor a recent sign-in
  { msg: 'Your password is required to set up encryption on this device', key: 'devicePasswordRequired' },
  // KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE (shared): the account's key replaced,
  // or its backup replaced or deleted, by a session that proves neither
  { msg: "Your password is required to change your account's encryption key or its backups", key: 'keyChangePasswordRequired' },
  { msg: 'Unknown recipient device', key: 'e2eUnknownRecipientDevice' },
  { msg: 'Recipient is not a participant of this conversation', key: 'e2eRecipientNotParticipant' },
  // The shared theme validators
  { msg: 'Pattern must be an object', key: 'themePatternNotObject' },
  { msg: 'Pattern color must be a valid hex color (#RRGGBB)', key: 'themePatternColor' },
  { msg: 'Pattern opacity must be a number between 0 and 1', key: 'themePatternOpacity' },
  { msg: 'Pattern size must be a number between 4 and 400', key: 'themePatternSize' },
  { msg: 'Pattern angle must be a number between -180 and 180', key: 'themePatternAngle' },
  { msg: 'Custom SVG pattern requires svgData', key: 'themePatternSvgRequired' },
  // The label rule's refusals and the other sentences the new check found
  { msg: 'Invalid search text', key: 'searchTextInvalid' },
  { msg: 'Internal server error', key: 'internalServerError' },
  { msg: 'Storage is unavailable', key: 'storageUnavailable' },
  { msg: 'Not part of this friendship', key: 'notPartOfFriendship' },
  { msg: 'Display name contains unsupported characters', key: 'displayNameUnsupportedChars' },
  { msg: 'Nickname contains unsupported characters', key: 'nicknameUnsupportedChars' },
  { msg: 'Role name contains unsupported characters', key: 'roleNameUnsupportedChars' },
  { msg: 'Category name contains unsupported characters', key: 'categoryNameUnsupportedChars' },
  // ─── Session & account ───
  { msg: 'Email not verified', key: 'emailNotVerified' },
  { msg: 'Invalid or expired token', key: 'invalidOrExpiredToken' },
  { msg: 'Session invalidated', key: 'sessionInvalidated' },
  { msg: 'User not found', key: 'userNotFound' },
  { msg: 'You must accept the Terms of Service and the Privacy Policy to continue', key: 'consentRequired' },
  { msg: 'You must accept the Terms of Service', key: 'mustAcceptTerms' },
  { msg: 'You must accept the Privacy Policy', key: 'mustAcceptPrivacy' },
  { msg: 'You must accept the Terms of Service and the Privacy Policy', key: 'mustAcceptTermsAndPrivacy' },
  { msg: 'Password is incorrect', key: 'passwordIncorrect' },
  // Sign-in sessions (shared constants, read by the server and here)
  { msg: SESSION_NOT_FOUND_MESSAGE, key: 'sessionNotFound' },
  { msg: SESSION_REVOKE_CURRENT_MESSAGE, key: 'sessionRevokeCurrent' },
  { msg: TRUSTED_DEVICE_TOKEN_INVALID_MESSAGE, key: 'trustedDeviceTokenInvalid' },
  { msg: REMEMBER_ME_INVALID_MESSAGE, key: 'rememberMeInvalid' },
  { msg: SIGNED_OUT_ELSEWHERE_REASON, key: 'signedOutElsewhere' },
  { msg: SESSION_ENDED_REASON, key: 'sessionEnded' },
  { msg: 'Two-factor authentication code is required', key: 'twoFactorCodeRequired' },
  { msg: 'Invalid two-factor authentication code', key: 'invalidTwoFactorCode' },
  { msg: 'Email already verified', key: 'emailAlreadyVerified' },
  { msg: 'Too many verification emails requested — try again tomorrow', key: 'tooManyVerificationEmails' },
  { msg: 'Mail to this address is blocked — use the link in an earlier Voxium email to allow it again', key: 'mailBlocked' },
  { msg: 'The verification email could not be sent — please try again later', key: 'verificationEmailSendFailed' },
  { msg: 'Registration challenge is invalid or expired — refresh and try again', key: 'registrationChallengeInvalid' },
  { msg: 'Registration challenge expired before it was solved', key: 'powExpired' },
  { msg: 'WebCrypto unavailable — cannot solve registration challenge', key: 'powUnavailable' },
  { msg: 'Proof-of-work worker failed', key: 'powWorkerFailed' },
  // Verify-first registration (shared constants, read by the server and here)
  { msg: USERNAME_TAKEN_MESSAGE, key: 'usernameTaken' },
  { msg: SIGNUP_CODE_INVALID_MESSAGE, key: 'signupCodeInvalid' },
  { msg: SIGNUP_EMAIL_REGISTERED_MESSAGE, key: 'signupEmailRegistered' },
  { msg: `Username must be at least ${LIMITS.USERNAME_MIN} characters`, key: 'usernameTooShort', vars: { min: LIMITS.USERNAME_MIN }, src: 'Username must be at least ${LIMITS.USERNAME_MIN} characters' },
  { msg: `Username must be at most ${LIMITS.USERNAME_MAX} characters`, key: 'usernameTooLong', vars: { max: LIMITS.USERNAME_MAX }, src: 'Username must be at most ${LIMITS.USERNAME_MAX} characters' },
  { msg: 'Username can only contain letters, numbers, underscores, dots, and hyphens', key: 'usernameInvalidChars' },
  { msg: 'Invalid email address', key: 'invalidEmail' },
  { msg: `Password must be at least ${LIMITS.PASSWORD_MIN} characters`, key: 'passwordTooShort', vars: { min: LIMITS.PASSWORD_MIN }, src: 'Password must be at least ${LIMITS.PASSWORD_MIN} characters' },
  { msg: `Password must be at most ${LIMITS.PASSWORD_MAX} bytes (special characters and emoji count as multiple bytes)`, key: 'passwordTooLong', vars: { max: LIMITS.PASSWORD_MAX }, src: 'Password must be at most ${LIMITS.PASSWORD_MAX} bytes (special characters and emoji count as multiple bytes)' },
  { msg: 'Display name cannot be empty', key: 'displayNameEmpty' },
  { msg: `Display name must be at most ${LIMITS.DISPLAY_NAME_MAX} characters`, key: 'displayNameTooLong', vars: { max: LIMITS.DISPLAY_NAME_MAX }, src: 'Display name must be at most ${LIMITS.DISPLAY_NAME_MAX} characters' },
  { msg: `Bio must be at most ${LIMITS.BIO_MAX} characters`, key: 'bioTooLong', vars: { max: LIMITS.BIO_MAX }, src: 'Bio must be at most ${LIMITS.BIO_MAX} characters' },

  // ─── Servers & membership ───
  { msg: `Server name must be at least ${LIMITS.SERVER_NAME_MIN} characters`, key: 'serverNameTooShort', vars: { min: LIMITS.SERVER_NAME_MIN }, src: 'Server name must be at least ${LIMITS.SERVER_NAME_MIN} characters' },
  { msg: `Server name must be at most ${LIMITS.SERVER_NAME_MAX} characters`, key: 'serverNameTooLong', vars: { max: LIMITS.SERVER_NAME_MAX }, src: 'Server name must be at most ${LIMITS.SERVER_NAME_MAX} characters' },
  { msg: 'You do not have permission to manage server settings', key: 'noPermissionManageServer' },
  { msg: 'You do not have permission to view server settings', key: 'noPermissionViewServerSettings' },
  { msg: 'Only the server owner can delete it', key: 'onlyOwnerCanDelete' },
  { msg: 'Only the server owner can transfer ownership', key: 'onlyOwnerCanTransfer' },
  { msg: 'Only the server owner can change roles', key: 'onlyOwnerCanChangeRoles' },
  { msg: 'Server owner cannot leave. Transfer ownership first.', key: 'ownerCannotLeave' },
  { msg: 'Cannot kick yourself', key: 'cannotKickSelf' },
  { msg: 'Cannot transfer ownership to yourself', key: 'cannotTransferToSelf' },
  { msg: 'Cannot change your own role', key: 'cannotChangeOwnRole' },
  { msg: "Cannot change the owner's role", key: 'cannotChangeOwnerRole' },
  { msg: 'You do not have permission to change your nickname', key: 'noPermissionChangeNickname' },
  { msg: 'You do not have permission to manage nicknames', key: 'noPermissionManageNicknames' },
  { msg: 'Cannot manage the nickname of a member with an equal or higher role', key: 'cannotManageHigherNickname' },
  { msg: 'Nickname cannot be empty', key: 'nicknameEmpty' },
  { msg: `Nickname must be at most ${LIMITS.NICKNAME_MAX} characters`, key: 'nicknameTooLong', vars: { max: LIMITS.NICKNAME_MAX }, src: 'Nickname must be at most ${LIMITS.NICKNAME_MAX} characters' },
  { msg: 'Search text is too long', key: 'searchTextTooLong' },
  { msg: 'Server membership not found', key: 'membershipNotFound', src: "NotFoundError('Server membership')" },
  { msg: 'Member not found', key: 'memberNotFound', src: "NotFoundError('Member')" },
  { msg: 'Target member not found', key: 'memberNotFound', src: "NotFoundError('Target member')" },
  { msg: 'User is not a member of this server', key: 'userNotServerMember' },
  { msg: 'Not a member', key: 'notAMember' },
  { msg: 'Not a participant', key: 'notAParticipant' },
  // the server's refusal in a conversation whose other side is gone, and the
  // client's own (utils/dmParticipant.ts): one shared sentence
  { msg: CONVERSATION_READ_ONLY_MESSAGE, key: 'conversationReadOnly' },
  { msg: 'Not authorized', key: 'notAuthorized' },
  { msg: 'Invite not found', key: 'inviteNotFound', src: "NotFoundError('Invite')" },

  // ─── Channels & categories ───
  { msg: 'You do not have permission to create channels', key: 'noPermissionCreateChannels' },
  { msg: 'You do not have permission to delete channels', key: 'noPermissionDeleteChannels' },
  { msg: 'You do not have permission to update channels', key: 'noPermissionUpdateChannels' },
  { msg: `Channel name must be at least ${LIMITS.CHANNEL_NAME_MIN} character`, key: 'channelNameTooShort', vars: { min: LIMITS.CHANNEL_NAME_MIN }, src: 'Channel name must be at least ${LIMITS.CHANNEL_NAME_MIN} character' },
  { msg: `Channel name must be at most ${LIMITS.CHANNEL_NAME_MAX} characters`, key: 'channelNameTooLong', vars: { max: LIMITS.CHANNEL_NAME_MAX }, src: 'Channel name must be at most ${LIMITS.CHANNEL_NAME_MAX} characters' },
  { msg: 'Channel name contains invalid characters', key: 'channelNameInvalid' },
  { msg: 'Category not found', key: 'categoryNotFound', src: "NotFoundError('Category')" },
  { msg: 'Category not found in this server', key: 'categoryNotFound' },
  { msg: `Category name must be at least ${LIMITS.CATEGORY_NAME_MIN} character`, key: 'categoryNameTooShort', vars: { min: LIMITS.CATEGORY_NAME_MIN }, src: 'Category name must be at least ${LIMITS.CATEGORY_NAME_MIN} character' },
  { msg: `Category name must be at most ${LIMITS.CATEGORY_NAME_MAX} characters`, key: 'categoryNameTooLong', vars: { max: LIMITS.CATEGORY_NAME_MAX }, src: 'Category name must be at most ${LIMITS.CATEGORY_NAME_MAX} characters' },
  { msg: 'One or more channel IDs do not belong to this server', key: 'reorderStale' },
  { msg: 'One or more category IDs do not belong to this server', key: 'reorderStale' },
  // the secure-channel route's type refusal now answers with the quoted form too
  { msg: 'Channel type must be "text" or "voice"', key: 'invalidChannelType' },

  // ─── Roles & permissions ───
  { msg: 'Cannot use reserved role name "everyone"', key: 'roleNameReserved' },
  { msg: 'Cannot explicitly assign the @everyone role', key: 'cannotAssignEveryone' },
  { msg: 'Cannot rename the @everyone role', key: 'cannotRenameEveryone' },
  { msg: 'The @everyone role must stay at position 0', key: 'everyoneMustStayLast' },
  { msg: 'Cannot assign roles at or above your own position', key: 'cannotAssignHigherRole' },
  { msg: "Cannot modify the server owner's roles", key: 'cannotModifyOwnerRoles' },
  { msg: 'Cannot modify roles of a member with an equal or higher role', key: 'cannotModifyHigherMember' },
  { msg: 'Cannot reorder roles at or above your own position', key: 'cannotReorderHigherRoles' },
  { msg: 'Cannot set a role position at or above your own', key: 'cannotSetHigherPosition' },
  { msg: 'Your role is too low in the role order to create roles', key: 'cannotCreateRoleTooLow' },
  { msg: 'Cannot modify overrides for roles at or above your own position', key: 'cannotModifyHigherOverrides' },
  { msg: 'Cannot set overrides for roles at or above your own position', key: 'cannotSetHigherOverrides' },
  { msg: 'Cannot set overrides for permissions you do not have', key: 'cannotOverrideUnheldPermissions' },
  { msg: 'You do not have permission to manage permissions', key: 'noPermissionManagePermissions' },
  { msg: 'Role not found', key: 'roleNotFound', src: "NotFoundError('Role')" },
  { msg: 'One or more role IDs do not belong to this server', key: 'reorderStale' },
  { msg: 'One or more role IDs are invalid', key: 'reorderStale' },
  { msg: 'Role positions must be unique', key: 'reorderStale' },
  { msg: `Role name must be at least ${LIMITS.ROLE_NAME_MIN} character`, key: 'roleNameTooShort', vars: { min: LIMITS.ROLE_NAME_MIN }, src: 'Role name must be at least ${LIMITS.ROLE_NAME_MIN} character' },
  { msg: `Role name must be at most ${LIMITS.ROLE_NAME_MAX} characters`, key: 'roleNameTooLong', vars: { max: LIMITS.ROLE_NAME_MAX }, src: 'Role name must be at most ${LIMITS.ROLE_NAME_MAX} characters' },
  { msg: 'Color must be a valid hex color (e.g., #FF5733)', key: 'invalidRoleColor' },

  // ─── Messages, DMs, reactions, uploads, reports ───
  { msg: 'You can only delete your own messages', key: 'canOnlyDeleteOwnMessages' },
  { msg: 'System messages cannot be edited', key: 'systemMessageNoEdit' },
  { msg: 'Message cannot be empty', key: 'messageEmpty' },
  { msg: `Message must be at most ${LIMITS.MESSAGE_MAX} characters`, key: 'messageTooLong', vars: { max: LIMITS.MESSAGE_MAX }, src: 'Message must be at most ${LIMITS.MESSAGE_MAX} characters' },
  { msg: 'Message not found', key: 'messageNotFound', src: "NotFoundError('Message')" },
  { msg: 'Conversation not found', key: 'conversationNotFound', src: "NotFoundError('Conversation')" },
  { msg: 'Invalid replyToId', key: 'replyTargetUnavailable' },
  { msg: `Max ${LIMITS.MAX_ATTACHMENTS_PER_MESSAGE} attachments`, key: 'maxAttachments', vars: { max: LIMITS.MAX_ATTACHMENTS_PER_MESSAGE }, src: 'Max ${LIMITS.MAX_ATTACHMENTS_PER_MESSAGE} attachments' },
  { msg: `Maximum of ${LIMITS.MAX_REACTIONS_PER_MESSAGE} different reactions per message`, key: 'maxReactions', vars: { max: LIMITS.MAX_REACTIONS_PER_MESSAGE }, src: 'Maximum of ${LIMITS.MAX_REACTIONS_PER_MESSAGE} different reactions per message' },
  { msg: 'Invalid emoji', key: 'invalidEmoji' },
  { msg: 'Emoji cannot be empty', key: 'invalidEmoji' },
  { msg: 'Emoji is too long', key: 'invalidEmoji' },
  { msg: 'Invalid file type', key: 'fileTypeNotAllowed' },
  { msg: 'This conversation is end-to-end encrypted; update your client to send messages', key: 'e2eUpdateToSendDm' },
  { msg: 'This channel is end-to-end encrypted; update your client to send messages', key: 'e2eUpdateToSendChannel' },
  { msg: 'This message is end-to-end encrypted; update your client to edit it', key: 'e2eUpdateToEdit' },
  { msg: 'This channel is end-to-end encrypted; update your client to upload files', key: 'e2eUpdateToUpload' },
  { msg: `Reason must be at least ${LIMITS.REPORT_REASON_MIN} characters`, key: 'reportReasonTooShort', vars: { min: LIMITS.REPORT_REASON_MIN }, src: 'Reason must be at least ${LIMITS.REPORT_REASON_MIN} characters' },
  { msg: `Reason must be at most ${LIMITS.REPORT_REASON_MAX} characters`, key: 'reportReasonTooLong', vars: { max: LIMITS.REPORT_REASON_MAX }, src: 'Reason must be at most ${LIMITS.REPORT_REASON_MAX} characters' },
  { msg: 'Friendship not found', key: 'friendshipNotFound', src: "NotFoundError('Friendship')" },
  { msg: 'Support ticket not found', key: 'supportTicketNotFound', src: "NotFoundError('Support ticket')" },

  // ─── Secure channels & E2E ───
  { msg: 'All invited users must be members of this server', key: 'secureInviteesMustBeMembers' },
  { msg: 'The creator cannot leave — delete the channel instead', key: 'secureCreatorCannotLeave' },
  { msg: 'User is already a member of this channel', key: 'secureAlreadyMember' },
  { msg: 'User is not a member of this channel', key: 'secureNotMember' },
  { msg: 'Only the channel creator can invite members', key: 'secureOnlyCreatorInvites' },
  { msg: 'Only the channel creator can remove members', key: 'secureOnlyCreatorRemoves' },
  { msg: 'Only the channel creator can rename this channel', key: 'secureOnlyCreatorRenames' },
  { msg: 'You do not have permission to create secure channels', key: 'noPermissionCreateSecure' },
  { msg: 'Not a member of this channel', key: 'notChannelMember' },
  { msg: 'Key backup is full', key: 'keyBackupFull' },
  { msg: 'Too many undelivered key shares — retry once recipients come online', key: 'tooManyPendingKeyShares' },

  // ─── Themes ───
  { msg: 'Name is required', key: 'nameRequired' },
  { msg: `Theme name must be at least ${LIMITS.THEME_NAME_MIN} characters`, key: 'themeNameTooShort', vars: { min: LIMITS.THEME_NAME_MIN }, src: 'Theme name must be at least ${LIMITS.THEME_NAME_MIN} characters' },
  { msg: `Theme name must be at most ${LIMITS.THEME_NAME_MAX} characters`, key: 'themeNameTooLong', vars: { max: LIMITS.THEME_NAME_MAX }, src: 'Theme name must be at most ${LIMITS.THEME_NAME_MAX} characters' },
  { msg: `Description must be at most ${LIMITS.THEME_DESCRIPTION_MAX} characters`, key: 'themeDescriptionTooLong', vars: { max: LIMITS.THEME_DESCRIPTION_MAX }, src: 'Description must be at most ${LIMITS.THEME_DESCRIPTION_MAX} characters' },
  { msg: 'Tag cannot be empty', key: 'tagEmpty' },
  { msg: `Tag must be at most ${LIMITS.THEME_TAG_MAX_LENGTH} characters`, key: 'tagTooLong', vars: { max: LIMITS.THEME_TAG_MAX_LENGTH }, src: 'Tag must be at most ${LIMITS.THEME_TAG_MAX_LENGTH} characters' },
  { msg: 'Tag can only contain letters, numbers, spaces, underscores, and hyphens', key: 'tagInvalidChars' },
  { msg: `Maximum ${LIMITS.THEME_MAX_TAGS} tags allowed`, key: 'themeTooManyTags', vars: { max: LIMITS.THEME_MAX_TAGS }, src: 'Maximum ${LIMITS.THEME_MAX_TAGS} tags allowed' },
  { msg: `You can create a maximum of ${LIMITS.THEME_MAX_PER_USER} themes`, key: 'themeCap', vars: { max: LIMITS.THEME_MAX_PER_USER }, src: 'You can create a maximum of ${LIMITS.THEME_MAX_PER_USER} themes' },
  { msg: `SVG data must be at most ${LIMITS.THEME_SVG_MAX_SIZE} characters`, key: 'svgTooLong', vars: { max: LIMITS.THEME_SVG_MAX_SIZE }, src: 'SVG data must be at most ${LIMITS.THEME_SVG_MAX_SIZE} characters' },
  { msg: 'Invalid or unsafe SVG markup', key: 'svgUnsafe' },
  { msg: 'You already have a theme with that name', key: 'themeNameTaken' },
  { msg: 'Theme is already published', key: 'themeAlreadyPublished' },
  { msg: 'Theme is not published', key: 'themeNotPublished' },
  { msg: 'This theme has been removed by an admin', key: 'themeRemovedByAdmin' },
  { msg: 'You can only edit your own themes', key: 'themeNotOwned' },
  { msg: 'You can only delete your own themes', key: 'themeNotOwned' },
  { msg: 'You can only publish your own themes', key: 'themeNotOwned' },
  { msg: 'You can only unpublish your own themes', key: 'themeNotOwned' },
  { msg: 'Theme not found', key: 'themeNotFound', src: "NotFoundError('Theme')" },

  // ─── Voice: voice:error notices and acks ───
  { msg: 'This voice channel no longer exists.', key: 'voiceChannelGone' },
  { msg: 'Voice server restarted — please rejoin the voice channel.', key: 'voiceServerRestarted' },
  { msg: 'You have been disconnected from this voice channel.', key: 'voiceDisconnected' },
  { msg: 'This voice channel requires end-to-end encryption support.', key: 'voiceRequiresE2E' },
  { msg: 'Screen sharing is not available in secure voice channels', key: 'screenShareNotInSecure' },
  { msg: 'Someone else is already sharing in this channel', key: 'screenShareTaken' },
  { msg: 'You do not have permission to speak in this channel', key: 'noPermissionSpeak' },

  // ─── Older rows whose text carries a limit (tested in serverErrors.test.ts too) ───
  { msg: `Description must be at most ${LIMITS.SERVER_DESCRIPTION_MAX} characters`, key: 'descriptionTooLong', vars: { max: LIMITS.SERVER_DESCRIPTION_MAX }, src: 'Description must be at most ${LIMITS.SERVER_DESCRIPTION_MAX} characters' },
  { msg: `Reason must be at most ${LIMITS.SERVER_BAN_REASON_MAX} characters`, key: 'reasonTooLong', vars: { max: LIMITS.SERVER_BAN_REASON_MAX }, src: 'Reason must be at most ${LIMITS.SERVER_BAN_REASON_MAX} characters' },
  { msg: `At most ${LIMITS.DISCOVERY_MAX_TAGS} tags are allowed`, key: 'tooManyTags', vars: { max: LIMITS.DISCOVERY_MAX_TAGS }, src: 'At most ${LIMITS.DISCOVERY_MAX_TAGS} tags are allowed' },
  { msg: `Message must be at most ${LIMITS.JOIN_REQUEST_MESSAGE_MAX} characters`, key: 'joinMessageTooLong', vars: { max: LIMITS.JOIN_REQUEST_MESSAGE_MAX }, src: 'Message must be at most ${LIMITS.JOIN_REQUEST_MESSAGE_MAX} characters' },
  { msg: `Webhook name must be at most ${LIMITS.WEBHOOK_NAME_MAX} characters`, key: 'webhookNameTooLong', vars: { max: LIMITS.WEBHOOK_NAME_MAX }, src: 'Webhook name must be at most ${LIMITS.WEBHOOK_NAME_MAX} characters' },
];

/** Sentences carrying a number the server picks: [sample message, key, the variable it lands in, the source template]. */
const PATTERNS: Array<{ msg: string; key: string; vars: Record<string, number>; src: string }> = [
  { msg: 'Server can have at most 20 channels', key: 'channelCap', vars: { max: 20 }, src: 'Server can have at most ${limits.maxChannelsPerServer} channels' },
  { msg: 'Server can have at most 5 secure channels', key: 'secureChannelCap', vars: { max: 5 }, src: 'Server can have at most ${limits.maxSecureChannelsPerServer} secure channels' },
  { msg: 'Server can have at most 7 categories', key: 'categoryCap', vars: { max: 7 }, src: 'Server can have at most ${limits.maxCategoriesPerServer} categories' },
  { msg: 'Server can have at most 25 roles', key: 'roleCap', vars: { max: 25 }, src: 'Server can have at most ${LIMITS.MAX_ROLES_PER_SERVER} roles' },
  { msg: 'Server can have at most 3 webhooks', key: 'webhookCap', vars: { max: 3 }, src: 'Server can have at most ${limits.maxWebhooksPerServer} webhooks' },
  { msg: 'You can only create up to 5 servers', key: 'serverCap', vars: { max: 5 }, src: 'You can only create up to ${LIMITS.MAX_SERVERS_PER_USER} servers' },
  { msg: 'This server has reached its member limit (150)', key: 'memberCap', vars: { max: 150 }, src: 'This server has reached its member limit (${limits.maxMembersPerServer})' },
  { msg: 'A secure channel can have at most 25 members', key: 'secureChannelMemberCap', vars: { max: 25 }, src: 'A secure channel can have at most ${E2E_LIMITS.SECURE_CHANNEL_MEMBER_CAP} members' },
  { msg: 'Device limit reached (5) — revoke a device first', key: 'deviceLimit', vars: { max: 5 }, src: 'Device limit reached (${E2E_LIMITS.MAX_DEVICES}) — revoke a device first' },
  { msg: 'Invalid file size (max 8MB)', key: 'fileTooLarge', vars: { max: 8 }, src: 'Invalid file size (max ${maxSize / 1024 / 1024}MB)' },
  { msg: 'Invalid file size (max 12MB)', key: 'fileTooLarge', vars: { max: 12 }, src: 'Invalid file size (max ${LIMITS.MAX_VIDEO_ATTACHMENT_SIZE / 1024 / 1024}MB)' },
  { msg: 'Invalid file size (max 0.5MB)', key: 'fileTooLarge', vars: { max: 0.5 }, src: 'Invalid file size (max ${maxSize / 1024 / 1024}MB)' },
  { msg: 'Search query must be at least 2 characters', key: 'searchQueryTooShort', vars: { min: 2 }, src: 'Search query must be at least ${LIMITS.SEARCH_QUERY_MIN} characters' },
  { msg: 'Search query must be at least 3 characters', key: 'searchQueryTooShort', vars: { min: 3 }, src: 'Search query must be at least ${DISCOVERY_SEARCH_MIN} characters' },
  { msg: 'Search query must be at most 200 characters', key: 'searchQueryTooLong', vars: { max: 200 }, src: 'Search query must be at most ${LIMITS.SEARCH_QUERY_MAX} characters' },
];

/** Sentences carrying a plain value (a layer, a colour key, a list, a reason): sample, key, variables, source template. */
const TEXT_PATTERNS: Array<{ msg: string; key: string; vars: Record<string, string | number>; src: string }> = [
  { msg: 'Colors must have exactly 3 keys', key: 'themeColorCount', vars: { max: 3 }, src: 'Colors must have exactly ${expected.length} keys' },
  { msg: 'Missing color key: bg-hover', key: 'themeColorMissing', vars: { key: 'bg-hover' }, src: 'Missing color key: ${key}' },
  { msg: 'Color value for "chat" must be a string', key: 'themeColorNotString', vars: { key: 'chat' }, src: 'Color value for "${key}" must be a string' },
  { msg: 'Invalid color value for "border": must be hex (#RRGGBB) or rgba()', key: 'themeColorInvalidAlpha', vars: { key: 'border' }, src: 'Invalid color value for "${key}": must be hex (#RRGGBB) or rgba()' },
  { msg: 'Invalid color value for "chat": must be hex (#RRGGBB)', key: 'themeColorInvalid', vars: { key: 'chat' }, src: 'Invalid color value for "${key}": must be hex (#RRGGBB)' },
  { msg: 'Unknown pattern area: "footer"', key: 'themePatternArea', vars: { key: 'footer' }, src: 'Unknown pattern area: "${key}"' },
  { msg: 'Invalid pattern type: must be one of none, dots, custom-svg', key: 'themePatternType', vars: { types: 'none, dots, custom-svg' }, src: 'Invalid pattern type: must be one of ${THEME_PATTERN_TYPES.join(' },
  { msg: 'Pattern "sidebar": Pattern size must be a number between 4 and 400', key: 'themePatternDetail', vars: { key: 'sidebar', detail: 'serverErrors.themePatternSize|{"defaultValue":"Pattern size must be a number between 4 and 400"}' }, src: 'Pattern "${key}": ${err}' },
  { msg: 'Account banned: spam', key: 'accountBannedReason', vars: { reason: 'spam' }, src: 'Account banned: ${user.banReason}' },
  // a reason of several lines is carried whole
  {
    msg: ['Account banned: spam', 'second line'].join(String.fromCharCode(10)),
    key: 'accountBannedReason',
    vars: { reason: ['spam', 'second line'].join(String.fromCharCode(10)) },
    src: 'Account banned: ${user.banReason}',
  },
];

describe('translateServerError — every sentence a member can receive', () => {
  it.each(EXACT)('maps "$msg" → serverErrors.$key', ({ msg, key, vars }) => {
    expect(translateServerError(msg, t)).toBe(`serverErrors.${key}|${JSON.stringify({ defaultValue: msg, ...vars })}`);
  });

  it.each(EXACT)('"$msg" is written verbatim where it is sent from', ({ msg, src }) => {
    expect(written(msg, src), src ?? msg).toBe(true);
  });

  it.each(PATTERNS)('matches "$msg" by pattern and carries the number', ({ msg, key, vars }) => {
    expect(translateServerError(msg, t)).toBe(`serverErrors.${key}|${JSON.stringify({ defaultValue: msg, ...vars })}`);
  });

  it.each(TEXT_PATTERNS)('matches "$msg" by pattern and carries the value as text', ({ msg, key, vars }) => {
    expect(translateServerError(msg, t)).toBe(`serverErrors.${key}|${JSON.stringify({ defaultValue: msg, ...vars })}`);
  });

  it.each(TEXT_PATTERNS)('the template behind "$msg" is the one the server writes', ({ src }) => {
    expect(SOURCE_TEXT.includes(src), src).toBe(true);
  });

  it('a pattern refusal inside a pattern is translated before it is placed', () => {
    const inner = 'Pattern color must be a valid hex color (#RRGGBB)';
    const detail = translateServerError(inner, t);
    expect(translateServerError(`Pattern "sidebar": ${inner}`, t)).toBe(
      `serverErrors.themePatternDetail|${JSON.stringify({ defaultValue: `Pattern "sidebar": ${inner}`, key: 'sidebar', detail })}`,
    );
    // an unknown inner sentence stays as the server wrote it
    expect(translateServerError('Pattern "chat": something new', t)).toContain('"detail":"something new"');
  });

  it.each(PATTERNS)('the template behind "$msg" is the one the server writes', ({ src }) => {
    expect(SOURCE_TEXT.includes(src), src).toBe(true);
  });

  it('patterns are anchored: a longer or reworded sentence stays raw', () => {
    for (const raw of [
      'Server can have at most 20 channels!',
      'The server can have at most 20 channels',
      'Server can have at most many roles',
      'Invalid file size (max 8 MB)',
      'Device limit reached (5)',
      'This server has reached its member limit',
    ]) {
      expect(translateServerError(raw, t)).toBe(raw);
    }
  });

  it('getTranslatedError reaches the new rows from an axios answer and from a thrown Error', async () => {
    const { getTranslatedError } = await import('../../utils/serverErrors');
    const axiosErr = Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true,
      response: { status: 400, data: { success: false, error: 'Cannot kick yourself' } },
    });
    expect(getTranslatedError(axiosErr, t)).toMatch(/^serverErrors\.cannotKickSelf\|/);
    // the client-side proof of work reaches the registration form the same way
    expect(getTranslatedError(new Error('Proof-of-work worker failed'), t)).toMatch(/^serverErrors\.powWorkerFailed\|/);
  });
});

describe('the serverErrors.* keys exist in all 11 locales', () => {
  const files = readdirSync(LOCALE_DIR).filter((f) => f.endsWith('.json'));
  const bundles = files.map((f) => ({
    name: f.replace(/\.json$/, ''),
    errors: (JSON.parse(readFileSync(join(LOCALE_DIR, f), 'utf8')) as { serverErrors: Record<string, string> }).serverErrors,
  }));
  const en = bundles.find((b) => b.name === 'en')!.errors;
  const placeholders = (s: string) => [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();

  it('covers 11 locales and every key the module can produce', () => {
    expect(bundles).toHaveLength(11);
    expect(ALL_ERROR_KEYS.length).toBeGreaterThan(250);
    const missing = bundles.flatMap((b) => ALL_ERROR_KEYS.filter((k) => !(typeof b.errors[k] === 'string' && b.errors[k].length > 0)).map((k) => `${b.name}: ${k}`));
    expect(missing).toEqual([]);
  });

  it('the session subset is mapped (every key a member can meet on the session screen)', () => {
    expect(SESSION_ERROR_KEYS.filter((k) => !ALL_ERROR_KEYS.includes(k))).toEqual([]);
  });

  it('every translation names the same {{placeholders}} as English', () => {
    const drift = bundles.flatMap((b) => ALL_ERROR_KEYS
      .filter((k) => placeholders(b.errors[k] ?? '').join() !== placeholders(en[k]).join())
      .map((k) => `${b.name}: ${k}`));
    expect(drift).toEqual([]);
  });

  it('every key whose English text needs a number is given one by its mapping', () => {
    const withVars = new Set([...EXACT, ...PATTERNS, ...TEXT_PATTERNS].filter((r) => r.vars).map((r) => r.key));
    const needy = ALL_ERROR_KEYS.filter((k) => placeholders(en[k]).length > 0);
    expect(needy.filter((k) => !withVars.has(k))).toEqual([]);
    // and only these ever travel: the numbers, and the plain values the text patterns carry
    expect([...new Set(needy.flatMap((k) => placeholders(en[k])))].sort()).toEqual(['detail', 'key', 'max', 'min', 'reason', 'types']);
  });
});

/**
 * The other direction: every sentence the SERVER can answer is either
 * translated or listed (helpers/englishOnPurpose.ts, each group with its
 * reason). The sentences are READ from the server sources, never imported.
 *
 * What the scan sees: the message of `new <X>Error(…)` (a literal, a `+` chain,
 * a template, or a named top-level string constant of the server or shared),
 * `error: '…'` fields, `voice:error` messages and the `return '…';` sentences of
 * the shared validators. What it cannot see (counted by `scan.unseen`): a
 * message held in a variable or built by a call (`new BadRequestError(msg)`),
 * a sentence a library or the framework answers, and a sentence a route builds
 * in an object it assembles away from an `error:` key. A template is read with
 * its `${LIMITS.X}` and other shared names resolved and any other expression
 * as 1, then tried against the mapping like a real answer.
 */
const SCAN = scanServerSentences(ROOT);

function resolveTemplate(text: string): string {
  return text.replace(/\$\{([^}]*)\}/g, (_m, expr: string) => {
    let value: unknown = shared;
    for (const part of expr.trim().split('.')) value = (value as Record<string, unknown> | undefined)?.[part];
    return typeof value === 'number' || typeof value === 'string' ? String(value) : '1';
  });
}

function isTranslated(sentence: string): boolean {
  const probe = resolveTemplate(sentence);
  return translateServerError(probe, t) !== probe;
}

function isListed(s: ServerSentence): boolean {
  return ENGLISH_ON_PURPOSE.some(
    (g) =>
      (g.files && s.files.every((f) => g.files!.includes(f))) ||
      g.sentences?.includes(s.text) ||
      g.patterns?.some((p) => p.re.test(s.text)),
  );
}

/** Every file that writes the sentence is listed as a whole. */
function inListedFile(s: ServerSentence): boolean {
  return ENGLISH_ON_PURPOSE.some((g) => g.files && s.files.every((f) => g.files!.includes(f)));
}

/** The sentences that are neither translated nor listed. */
function unclassified(scan: ServerSentenceScan): string[] {
  return scan.sentences.filter((s) => !isTranslated(s.text) && !isListed(s)).map((s) => `${s.text}  (${s.files.join(', ')})`);
}

/**
 * The sites of a read shape whose sentence the scan cannot read, per file. When
 * this fails: open the site, and either (a) map the sentence it can answer in
 * utils/serverErrors.ts, (b) list it in helpers/englishOnPurpose.ts with a
 * reason, or (c) when the scan truly cannot read it (a variable, a call, a
 * longer conditional) and it is neither, change the number here.
 */
const UNSEEN_SITES: Record<string, number> = {
  'apps/server/src/app.ts': 2,
  'apps/server/src/middleware/errorHandler.ts': 2,
  // chargeOrThrow's `new TooManyRequestsError(<seconds>)`: the argument is the
  // wait, the sentence is the class's default, the limiters' own 429
  // ('Too many requests. Please try again later.', mapped as tooManyRequests)
  'apps/server/src/middleware/rateLimiter.ts': 1,
  'apps/server/src/middleware/requireFeature.ts': 1,
  'apps/server/src/routes/auth.ts': 2,
  'apps/server/src/routes/categories.ts': 2,
  'apps/server/src/routes/channels.ts': 1,
  'apps/server/src/routes/discovery.ts': 2,
  'apps/server/src/routes/dm.ts': 1,
  'apps/server/src/routes/messages.ts': 3,
  'apps/server/src/routes/roles.ts': 6,
  'apps/server/src/routes/search.ts': 1,
  'apps/server/src/routes/secureChannels.ts': 2,
  'apps/server/src/routes/servers.ts': 7,
  'apps/server/src/routes/themes.ts': 10,
  'apps/server/src/routes/users.ts': 2,
  'apps/server/src/routes/webhookExecute.ts': 4,
  'apps/server/src/routes/webhooks.ts': 2,
  'apps/server/src/services/authService.ts': 3,
  'apps/server/src/services/sessionService.ts': 2,
  'apps/server/src/services/signupService.ts': 6,
  'apps/server/src/utils/attachmentCleanup.ts': 1,
  'apps/server/src/utils/errors.ts': 1,
  // `error:` of a recorded job run (written, selected, listed for the admin
  // dashboard) and of a failed tick: the job registry's own fields, never an answer
  'apps/server/src/utils/jobStore.ts': 3,
  'apps/server/src/utils/jobs.ts': 2,
  'apps/server/src/utils/permissionWrites.ts': 2,
  'apps/server/src/utils/s3.ts': 5,
  'apps/server/src/utils/uploadVerification.ts': 2,
  'apps/server/src/utils/webhooks/discordPayload.ts': 1,
  'apps/server/src/utils/webhooks/githubFormatter.ts': 1,
  'apps/server/src/websocket/annotationHandler.ts': 1,
  'apps/server/src/websocket/voiceHandler.ts': 2,
  'apps/server/src/websocket/voiceRelay.ts': 2,
  'packages/shared/src/constants.ts': 1,
  'packages/shared/src/validators.ts': 1,
};

describe('every server sentence is translated or listed as English on purpose', () => {
  it('reads the sentences it is meant to read', () => {
    const texts = new Set(SCAN.sentences.map((s) => s.text));
    // new NotFoundError('Server'), a template, a shared constant, a voice:error message, a validator's return,
    // a conditional's two sentences, an error class that writes its own, a constructor default
    for (const known of [
      'Server not found',
      'Email not verified',
      USERNAME_TAKEN_MESSAGE,
      CONVERSATION_READ_ONLY_MESSAGE,
      'Voice channel is full',
      'Invalid search text',
      'Username can only contain letters, numbers, underscores, dots, and hyphens',
      'Username must be at least ${LIMITS.USERNAME_MIN} characters',
      'Account banned: ${user.banReason}',
      'Your account has been banned',
      'Invalid color value for "${key}": must be hex (#RRGGBB)',
      'Session not found',
      'Transfer or delete the servers you own before deleting your account',
      'Forbidden',
      'Request body too large',
      'Internal server error',
    ]) {
      expect(texts.has(known), known).toBe(true);
    }
    expect(SCAN.sentences.length).toBeGreaterThan(500);
  });

  it('no sentence is neither mapped nor listed (map it in utils/serverErrors.ts, or list it with a reason)', () => {
    expect(unclassified(SCAN)).toEqual([]);
  });

  it('the classifier refuses a new sentence and accepts a mapped or listed one (synthetic input only)', () => {
    const synthetic = (text: string, ...files: string[]): ServerSentenceScan => ({
      sentences: [{ text, files }],
      unseen: {},
    });
    const route = 'apps/server/src/routes/servers.ts';
    // new and unknown: refused
    expect(unclassified(synthetic('A sentence nobody translated yet', route))).toHaveLength(1);
    // mapped: accepted
    expect(unclassified(synthetic('Server not found', route))).toEqual([]);
    // listed by name: accepted
    expect(unclassified(synthetic('Invalid cursor', route))).toEqual([]);
    // a new sentence of a listed SHAPE is accepted by the classifier, so the pinned count is what catches it
    expect(unclassified(synthetic('widgetId must be a string', route))).toEqual([]);
    // an admin-only file exempts what only it writes, not a sentence a member route writes as well
    expect(unclassified(synthetic('Only an admin reads this', 'apps/server/src/routes/admin.ts'))).toEqual([]);
    expect(unclassified(synthetic('Only an admin reads this', 'apps/server/src/routes/admin.ts', 'apps/server/src/routes/dm.ts'))).toHaveLength(1);
  });

  it('every listed sentence is still written by the server and still untranslated', () => {
    const written = new Map(SCAN.sentences.map((s) => [s.text, s] as const));
    const stale: string[] = [];
    for (const g of ENGLISH_ON_PURPOSE) {
      for (const text of g.sentences ?? []) {
        if (!written.has(text)) stale.push(`gone from the server: ${text}`);
        else if (isTranslated(text)) stale.push(`translated now, remove it from the list: ${text}`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('every listed file exists, writes at least one sentence, and each group states its reason', () => {
    const files = new Set(SCAN.sentences.flatMap((s) => s.files));
    const problems: string[] = [];
    for (const g of ENGLISH_ON_PURPOSE) {
      for (const f of g.files ?? []) if (!files.has(f)) problems.push(`no sentence found in ${f}`);
      expect(g.reason.length, 'a group states its reason').toBeGreaterThan(40);
    }
    expect(problems).toEqual([]);
  });

  it('a listed shape matches exactly the sentences it matched when it was reviewed', () => {
    // a new sentence of that shape raises the count: read it, map it or list it by name, then update the number
    const counts = ENGLISH_ON_PURPOSE.flatMap((g) => g.patterns ?? []).map((p) => ({
      re: String(p.re),
      matches: SCAN.sentences.filter((s) => p.re.test(s.text) && !isTranslated(s.text) && !inListedFile(s)).length,
      expected: p.matches,
    }));
    expect(counts.filter((c) => c.matches !== c.expected)).toEqual([]);
  });

  it('the sites the scan cannot read are the ones counted here, file by file', () => {
    expect(SCAN.unseen).toEqual(UNSEEN_SITES);
  });
});
