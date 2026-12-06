import { useState, useRef, useEffect, useMemo, memo, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useChatStore } from '../../stores/chatStore';
import { toast } from '../../stores/toastStore';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { ReactionDisplay } from './ReactionDisplay';
import { EmojiPicker } from '../common/EmojiPicker';
import { Avatar } from '../common/Avatar';
import { MessageContent } from './MessageContent';
import { AttachmentDisplay } from './AttachmentDisplay';
import { E2EAttachmentDisplay } from './E2EAttachmentDisplay';
import { UserHoverTarget } from '../common/UserHoverTarget';
import { Pencil, Trash2, SmilePlus, Reply, Flag, Lock } from 'lucide-react';
import { formatDate, formatMessageStamp } from '../../utils/formatDate';
import { clsx } from 'clsx';
import type { Message } from '@voxium/shared';
import { StaffBadge } from '../common/StaffBadge';
import { SupporterBadge } from '../common/SupporterBadge';
import { AppTag } from '../common/AppTag';
import { ReportModal } from './ReportModal';
import { useAuthStore } from '../../stores/authStore';
import { useServerStore } from '../../stores/serverStore';
import { useMember } from '../../hooks/useMember';
import { getTranslatedActionError } from '../../utils/serverErrors';
import { topRole } from '../../utils/roleOrder';
import { isDeletedParticipantId } from '@voxium/shared';
import { isDeletedMessageRow, isDeletedQuote } from '../../services/e2e/displayGate';
import { DeletedMessageRow, DeletedUserAvatar } from '../dm/DeletedParticipant';

interface Props {
  message: Message;
  showHeader: boolean;
  addTopMargin: boolean;
  isOwn: boolean;
  canDelete: boolean;
  channelId?: string;
  conversationId?: string;
  /**
   * A DM whose other side's account was deleted: no edit, reply or reaction
   * (deleting one's own message stays). The stores refuse those too.
   */
  readOnly?: boolean;
  /**
   * The viewer may send in this channel (the server judges a reply like any
   * send). Only false when the channel's bits are KNOWN and lack the bit: a
   * control that prevents a refusal stays usable while they are unknown.
   */
  canReply?: boolean;
  /**
   * The viewer may ADD reactions in this channel (ADD_REACTIONS). False removes
   * the react control and the add button; only the chips of the viewer's own
   * reactions stay active, since taking one's own reaction back needs only
   * VIEW_CHANNEL.
   */
  canReact?: boolean;
}

function formatMessageTime(dateStr: string, t: TFunction) {
  return formatMessageStamp(dateStr, t);
}

export const MessageItem = memo(function MessageItem({ message, showHeader, addTopMargin, isOwn, canDelete, channelId, conversationId, readOnly = false, canReply = true, canReact = true }: Props) {
  const { t } = useTranslation();
  const { editMessage, editDMMessage } = useChatStore();
  const [isEditing, setIsEditing] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showReactionPicker, setShowReactionPicker] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const reactionBtnRef = useRef<HTMLButtonElement>(null);

  // the conversation turned read-only under an edit being typed: the edit is dropped
  useEffect(() => {
    if (readOnly) setIsEditing(false);
  }, [readOnly]);

  // the react control goes away (read-only, or the channel's ADD_REACTIONS is
  // gone): the picker's state goes with it, so it does not pop open again when
  // the control comes back
  useEffect(() => {
    if (readOnly || !canReact) setShowReactionPicker(false);
  }, [readOnly, canReact]);

  useEffect(() => {
    if (isEditing && editRef.current) {
      const el = editRef.current;
      el.focus();
      el.selectionStart = el.selectionEnd = el.value.length;
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    }
  }, [isEditing]);

  const handleStartEdit = () => {
    if (readOnly) return;
    setEditContent(message.content);
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditContent('');
  };

  const handleSaveEdit = async () => {
    const trimmed = editContent.trim();
    if (!trimmed || trimmed === message.content) {
      handleCancelEdit();
      return;
    }

    setIsSaving(true);
    try {
      if (conversationId) {
        await editDMMessage(conversationId, message.id, trimmed);
      } else if (channelId) {
        await editMessage(channelId, message.id, trimmed);
      }
      setIsEditing(false);
      setEditContent('');
    } catch (err) {
      console.warn('[MessageItem] Edit failed:', err instanceof Error ? err.message : err);
      toast.error(getTranslatedActionError(err, t, 'chat.failedToEdit'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCancelEdit();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSaveEdit();
    }
  };

  const handleReactionSelect = async (emoji: string) => {
    setShowReactionPicker(false);
    try {
      if (conversationId) {
        await useChatStore.getState().toggleDMReaction(conversationId, message.id, emoji);
      } else if (channelId) {
        await useChatStore.getState().toggleReaction(channelId, message.id, emoji);
      }
    } catch (err) {
      console.warn('[MessageItem] Reaction failed:', err instanceof Error ? err.message : err);
      toast.error(getTranslatedActionError(err, t, 'messageItem.failedToToggleReaction'));
    }
  };

  const editArea = (
    <div className="min-w-0 flex-1">
      <textarea
        ref={editRef}
        value={editContent}
        onChange={(e) => {
          setEditContent(e.target.value);
          const target = e.target;
          target.style.height = 'auto';
          target.style.height = `${Math.min(target.scrollHeight, 200)}px`;
        }}
        onKeyDown={handleEditKeyDown}
        disabled={isSaving}
        className="w-full resize-none rounded-md border border-vox-border bg-vox-bg-floating px-3 py-2 text-sm text-vox-text-primary focus:border-vox-accent-primary focus:outline-none focus:ring-1 focus:ring-vox-accent-primary disabled:opacity-50"
        rows={1}
      />
      <p className="mt-1 text-[11px] text-vox-text-muted">
        {t('messageItem.editHint')}
      </p>
    </div>
  );

  const isSystemMessage = message.type === 'system';
  // The deleted account's placeholder as the author (`deleted:{conversationId}`,
  // DM rows only): no profile card, no badge, no report, the localised name
  const authorDeleted = !!conversationId && isDeletedParticipantId(message.author.id);
  // ...and as the quoted author: the quote says "Message deleted", never text
  const quoteDeleted = !!conversationId && !!message.replyTo && isDeletedQuote(message.replyTo);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const isMentioned = !!(message.mentions && currentUserId && message.mentions.some((m) => m.id === currentUserId));
  // A webhook posted this: the author id is `webhook:<id>` / `webhook:deleted`,
  // never a user. It has no profile, no membership row, no DM and nothing to
  // report — so it reaches no member lookup, no hover target and no Report.
  // Webhooks never post into DMs or encrypted channels: the display gate strips
  // the flag from those rows, and this is the second lock.
  const isWebhook = message.author.isWebhook === true && !message.encrypted && !conversationId;
  // The webhook was deleted since (its rows keep the name they were posted under)
  const isDeletedWebhook = isWebhook && message.webhookId == null;
  // The quoted message is a webhook's: the same two locks as above (a quote
  // on an encrypted or DM row, or an encrypted quote, is never a webhook's)
  const quotesWebhook = message.replyTo?.author.isWebhook === true
    && !message.replyTo.encrypted && !message.encrypted && !conversationId;

  // The author's membership row, for the nickname and the role color (server
  // context only). On a big server the client may not hold it: the hook asks
  // for it, batched, and the message renders with the author it carries
  // until the row lands. A webhook author has none: the hook gets undefined.
  const authorMember = useMember(channelId && !isWebhook ? message.author.id : undefined) ?? null;
  // Messages in a SECURE channel cannot be reported: their content is not
  // the server's to read, so there is nothing a platform moderator could act
  // on — the members deal with each other, and a member who wants the channel
  // gone hands its id (context menu → "Copy channel ID") to a server admin,
  // whose only lever is delete-by-id in server settings. The server refuses
  // such reports too; hiding the button keeps the UI honest about that.
  // (A primitive selector: `.find(...)?.secure === true` never allocates.)
  const inSecureChannel = useServerStore(
    (s) => channelId !== undefined && s.channels.find((c) => c.id === channelId)?.secure === true,
  );
  const authorDisplayName = authorMember?.nickname || message.author.displayName;
  const authorRoleColor = useMemo(
    () => authorMember?.roles?.length
      ? topRole(authorMember.roles)?.color ?? null
      : null,
    [authorMember],
  );

  const handleReply = () => {
    useChatStore.getState().setReplyingTo(message);
  };

  const handleScrollToReply = () => {
    if (!message.replyTo) return;
    const el = document.querySelector(`[data-message-id="${message.replyTo.id}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('bg-vox-accent-primary/10');
      setTimeout(() => el.classList.remove('bg-vox-accent-primary/10'), 1500);
    }
  };

  const replyPreview = (() => {
    if (message.replyTo) {
      // Encrypted parent whose plaintext isn't in the local cache: never show
      // the ciphertext envelope — show a lock placeholder instead
      const replySource = quoteDeleted
        ? t('dm.deletedParticipant.messageDeleted')
        : message.replyTo.encrypted &&
          (!message.replyTo.content || message.replyTo.content.startsWith('{"v":1'))
          ? t('e2e.encryptedMessage')
          : message.replyTo.content;
      const quotedName = conversationId && isDeletedParticipantId(message.replyTo.author.id)
        ? t('dm.deletedParticipant.name')
        : message.replyTo.author.displayName;
      const truncated = replySource.length > 80
        ? replySource.slice(0, 80) + '...'
        : replySource;
      return (
        <div
          onClick={handleScrollToReply}
          className="ml-13 mb-0.5 flex items-center gap-1.5 cursor-pointer text-xs text-vox-text-muted hover:text-vox-text-secondary border-l-2 border-vox-text-muted/40 pl-2"
        >
          <Reply size={12} className="shrink-0 rotate-180" />
          {/* Plain text, never a hover target: the quoted author may be a
              webhook (`webhook:` id, no profile), and the quote shows no badges */}
          <span className="font-semibold text-vox-text-secondary">{quotedName}</span>
          {/* ...but a quoted webhook keeps its APP tag: it picks its own name,
              and a bare "alice" here would pass for the member */}
          {quotesWebhook && <AppTag />}
          <span className={clsx('truncate', quoteDeleted && 'italic')}>{truncated}</span>
        </div>
      );
    }
    if (message.replyToId && !message.replyTo) {
      return (
        <div className="ml-13 mb-0.5 flex items-center gap-1.5 text-xs text-vox-text-muted italic border-l-2 border-vox-text-muted/40 pl-2">
          <Reply size={12} className="shrink-0 rotate-180" />
          <span>{t('messageItem.originalDeleted')}</span>
        </div>
      );
    }
    return null;
  })();

  // A deleted account's message in a DM (the gate's placeholder row): the
  // quiet line alone — no author, no toolbar, no action. DMMessageList renders
  // it itself; this keeps any other list of DM rows to the same shape.
  if (conversationId && isDeletedMessageRow(message)) {
    return <DeletedMessageRow messageId={message.id} createdAt={message.createdAt} />;
  }

  // What the hover toolbar offers (a read-only DM keeps only the delete of one's own)
  const showReply = !isSystemMessage && !readOnly && canReply;
  const showReact = !readOnly && canReact;
  const showEdit = isOwn && !isWebhook && !readOnly;
  // A webhook author is not a user, nor is the deleted account's placeholder:
  // there is no one to report (a moderator deletes the message or the webhook)
  const showReport = !isOwn && !isSystemMessage && !inSecureChannel && !isWebhook && !authorDeleted;
  const hasActions = showReply || showReact || showEdit || canDelete || showReport;

  return (
    <>
      <div
        data-message-id={message.id}
        className={clsx(
          'group relative px-2.5 py-1 rounded-xl transition-colors',
          isMentioned ? 'bg-vox-accent-tint border-l-2 border-vox-accent-primary hover:bg-vox-accent-tint-strong' : 'hover:bg-vox-bg-hover/50',
          addTopMargin && 'mt-4'
        )}
      >
        {replyPreview}

        {/* Hover action buttons */}
        {!isEditing && hasActions && (
          <div data-testid="message-actions" className={clsx(
            'absolute -top-3 right-2 z-10 items-center gap-0.5 rounded-md border border-vox-border bg-vox-bg-secondary px-1 py-0.5 shadow-lg',
            showReactionPicker ? 'flex' : 'hidden group-hover:flex'
          )}>
            {showReply && (
              <button
                onClick={handleReply}
                className="rounded p-1 text-vox-text-muted hover:text-vox-text-primary hover:bg-vox-bg-hover transition-colors"
                title={t('messageItem.reply')}
                aria-label={t('messageItem.reply')}
              >
                <Reply size={14} />
              </button>
            )}
            {showReact && (
              <button
                ref={reactionBtnRef}
                onClick={() => setShowReactionPicker(!showReactionPicker)}
                className="rounded p-1 text-vox-text-muted hover:text-vox-text-primary hover:bg-vox-bg-hover transition-colors"
                title={t('messageItem.addReaction')}
                aria-label={t('messageItem.addReaction')}
              >
                <SmilePlus size={14} />
              </button>
            )}
            {showReact && showReactionPicker && (
              <EmojiPicker
                anchorRef={reactionBtnRef}
                onEmojiSelect={handleReactionSelect}
                onClose={() => setShowReactionPicker(false)}
              />
            )}
            {showEdit && (
              <button
                onClick={handleStartEdit}
                className="rounded p-1 text-vox-text-muted hover:text-vox-text-primary hover:bg-vox-bg-hover transition-colors"
                title={t('messageItem.editMessage')}
                aria-label={t('messageItem.editMessage')}
              >
                <Pencil size={14} />
              </button>
            )}
            {canDelete && (
              <button
                onClick={() => setShowDeleteModal(true)}
                className="rounded p-1 text-vox-text-muted hover:text-vox-accent-danger hover:bg-vox-accent-danger/10 transition-colors"
                title={t('messageItem.deleteMessage')}
                aria-label={t('messageItem.deleteMessage')}
              >
                <Trash2 size={14} />
              </button>
            )}
            {showReport && (
              <button
                onClick={() => setShowReportModal(true)}
                className="rounded p-1 text-vox-text-muted hover:text-vox-accent-warning hover:bg-vox-accent-warning/10 transition-colors"
                title={t('messageItem.report')}
                aria-label={t('messageItem.report')}
              >
                <Flag size={14} />
              </button>
            )}
          </div>
        )}

        {showHeader ? (
          <>
            <div className="flex items-start gap-3">
              {/* Avatar + Name hover target — plain for a webhook author (no profile
                  to open), neutral for the deleted account's placeholder */}
              {authorDeleted ? (
                <div className="mt-0.5 shrink-0">
                  <DeletedUserAvatar size="md" />
                </div>
              ) : isWebhook ? (
                <div className="mt-0.5 shrink-0">
                  <Avatar avatarUrl={message.author.avatarUrl} displayName={message.author.displayName} size="md" />
                </div>
              ) : (
                <UserHoverTarget userId={message.author.id} className="mt-0.5 shrink-0 cursor-pointer">
                  <Avatar avatarUrl={message.author.avatarUrl} displayName={message.author.displayName} size="md" />
                </UserHoverTarget>
              )}

              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  {authorDeleted ? (
                    <span data-testid="deleted-author-name" className="text-[14px] font-semibold text-vox-text-muted">
                      {t('dm.deletedParticipant.name')}
                    </span>
                  ) : isWebhook ? (
                    <span
                      data-testid="webhook-author-name"
                      className={clsx('text-[14px] font-semibold', isDeletedWebhook ? 'text-vox-text-muted' : 'text-vox-text-primary')}
                      title={isDeletedWebhook ? t('messageItem.deletedWebhook') : undefined}
                    >
                      {message.author.displayName}
                    </span>
                  ) : (
                    <UserHoverTarget userId={message.author.id} className="inline">
                      <span
                        className={clsx(
                          'text-[14px] font-semibold cursor-pointer hover:underline',
                          !authorRoleColor && (isOwn ? 'text-vox-accent-primary' : 'text-vox-text-primary')
                        )}
                        style={authorRoleColor ? { color: authorRoleColor } : undefined}
                      >
                        {authorDisplayName}
                      </span>
                    </UserHoverTarget>
                  )}
                  {authorDeleted ? null : isWebhook ? (
                    <AppTag />
                  ) : (
                    <>
                      {(message.author.role === 'admin' || message.author.role === 'superadmin') && <StaffBadge />}
                      {message.author.isSupporter && <SupporterBadge tier={message.author.supporterTier} />}
                    </>
                  )}
                  <span className="font-mono text-[10.5px] text-vox-text-muted/80">
                    {formatMessageTime(message.createdAt, t)}
                  </span>
                  {message.editedAt && !isEditing && (
                    <span className="text-[10px] text-vox-text-muted">{t('messageItem.edited')}</span>
                  )}
                </div>

                {isEditing ? (
                  <div className="mt-1">{editArea}</div>
                ) : (
                  <>
                    {message.content ? (
                      <div className="text-[14.5px] leading-[1.65] text-vox-text-primary/85 break-words">
                        <MessageContent content={message.content} mentions={message.mentions} mentionsEveryone={!message.encrypted && !message.conversationId && !!message.mentionsEveryone} />
                      </div>
                    ) : message.encrypted && !message.e2eAttachments?.length ? (
                      <div className="flex items-center gap-1 text-sm italic text-vox-text-muted">
                        <Lock size={12} />
                        {t('e2e.decryptFailed')}
                      </div>
                    ) : null}
                    {/* E2E: server-side rows are opaque blobs — render only the
                        metas recovered from the decrypted payload */}
                    {message.e2eAttachments && message.e2eAttachments.length > 0 && (
                      <div className="flex flex-col">
                        {message.e2eAttachments.map((meta) => (
                          <E2EAttachmentDisplay key={meta.s3Key} meta={meta} />
                        ))}
                      </div>
                    )}
                    {!message.encrypted && message.attachments && message.attachments.length > 0 && (
                      <div className="flex flex-col">
                        {message.attachments.map((a) => (
                          <AttachmentDisplay key={a.id} attachment={a} />
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
            <ReactionDisplay reactions={message.reactions || []} messageId={message.id} channelId={channelId} conversationId={conversationId} readOnly={readOnly} canAdd={canReact} />
          </>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <div className="w-10 shrink-0 text-center">
                <span className="hidden group-hover:inline font-mono text-[10px] text-vox-text-muted/80">
                  {formatDate('clock', message.createdAt)}
                </span>
              </div>

              {isEditing ? editArea : (
                <div className="min-w-0 flex-1">
                  {message.content ? (
                    <div className="text-[14.5px] leading-[1.65] text-vox-text-primary/85 break-words">
                      <MessageContent content={message.content} mentions={message.mentions} mentionsEveryone={!message.encrypted && !message.conversationId && !!message.mentionsEveryone} />
                      {message.editedAt && (
                        <span className="text-[10px] text-vox-text-muted">{t('messageItem.edited')}</span>
                      )}
                    </div>
                  ) : message.encrypted && !message.e2eAttachments?.length ? (
                    <div className="flex items-center gap-1 text-sm italic text-vox-text-muted">
                      <Lock size={12} />
                      {t('e2e.decryptFailed')}
                    </div>
                  ) : null}
                  {message.e2eAttachments && message.e2eAttachments.length > 0 && (
                    <div className="flex flex-col">
                      {message.e2eAttachments.map((meta) => (
                        <E2EAttachmentDisplay key={meta.s3Key} meta={meta} />
                      ))}
                    </div>
                  )}
                  {!message.encrypted && message.attachments && message.attachments.length > 0 && (
                    <div className="flex flex-col">
                      {message.attachments.map((a) => (
                        <AttachmentDisplay key={a.id} attachment={a} />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <ReactionDisplay reactions={message.reactions || []} messageId={message.id} channelId={channelId} conversationId={conversationId} readOnly={readOnly} canAdd={canReact} />
          </>
        )}
      </div>

      {showDeleteModal && (
        <DeleteConfirmModal
          message={message}
          channelId={channelId}
          conversationId={conversationId}
          onClose={() => setShowDeleteModal(false)}
        />
      )}

      {showReportModal && showReport && (
        <ReportModal
          type="message"
          reportedUserId={message.author.id}
          messageId={message.id}
          reportedContent={message.encrypted ? message.content : undefined}
          onClose={() => setShowReportModal(false)}
        />
      )}
    </>
  );
});
