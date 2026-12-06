import { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { getTranslatedError } from '../../utils/serverErrors';
import { Plus } from 'lucide-react';
import { useChatStore } from '../../stores/chatStore';
import { useAuthStore } from '../../stores/authStore';
import { toast } from '../../stores/toastStore';
import { EmojiPicker } from '../common/EmojiPicker';
import { isYoungerThan } from '../../utils/age';
import type { ReactionGroup } from '@voxium/shared';

/**
 * How long a toggle that has no answer yet holds its emoji back on this
 * message. Past it the chip takes a click again: a request with no answer
 * yet (the API client ends one only after minutes, services/apiTimeouts.ts)
 * must not leave a reaction unusable for that long.
 */
export const REACTION_TOGGLE_HOLD_MS = 10_000;

interface Props {
  reactions: ReactionGroup[];
  messageId: string;
  channelId?: string;
  conversationId?: string;
  /** A read-only DM (the other side's account was deleted): the reactions are shown, never toggled or added. */
  readOnly?: boolean;
  /**
   * False when the viewer may not ADD reactions here (no ADD_REACTIONS): the add control and its picker
   * are absent and only the chips of reactions the viewer made stay active (a click takes them back);
   * every other chip is inert, since a click on it would add. `readOnly` still means nothing at all.
   */
  canAdd?: boolean;
}

export function ReactionDisplay({ reactions, messageId, channelId, conversationId, readOnly = false, canAdd = true }: Props) {
  const { t } = useTranslation();
  const [showPicker, setShowPicker] = useState(false);
  const userId = useAuthStore((s) => s.user?.id);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  // emoji whose toggle this component sent and the server has not answered,
  // with the time each was sent: a second click on one would send the
  // opposite action for the same reaction
  const pendingToggles = useRef<Map<string, number>>(new Map());

  // the add control goes away (read-only, or no ADD_REACTIONS): its picker
  // state goes with it, so it does not reopen when the control comes back
  useEffect(() => {
    if (readOnly || !canAdd) setShowPicker(false);
  }, [readOnly, canAdd]);

  if (reactions.length === 0 && (!showPicker || readOnly || !canAdd)) return null;

  // A chip the viewer may not act on: everything in a read-only view; without
  // the right to add, every chip but one of the viewer's own reactions
  const isInert = (group: ReactionGroup) => readOnly || (!canAdd && !(userId && group.userIds.includes(userId)));

  const handleToggle = async (emoji: string) => {
    const group = reactions.find((r) => r.emoji === emoji);
    // an emoji from the picker is an add: only reached while adding is allowed
    if (readOnly || (group ? isInert(group) : !canAdd)) return;
    if (isYoungerThan(pendingToggles.current.get(emoji), REACTION_TOGGLE_HOLD_MS)) return;
    const sentAt = Date.now();
    pendingToggles.current.set(emoji, sentAt);
    try {
      if (conversationId) {
        await useChatStore.getState().toggleDMReaction(conversationId, messageId, emoji);
      } else if (channelId) {
        await useChatStore.getState().toggleReaction(channelId, messageId, emoji);
      }
    } catch (err) {
      toast.error(getTranslatedError(err, t, 'messageItem.failedToToggleReaction'));
    } finally {
      // a toggle sent after this one's hold ran out keeps its own mark
      if (pendingToggles.current.get(emoji) === sentAt) pendingToggles.current.delete(emoji);
    }
  };

  const handlePickerSelect = (emoji: string) => {
    handleToggle(emoji);
    setShowPicker(false);
  };

  return (
    <div className="flex flex-wrap items-center gap-1 pl-[52px] mt-1">
      {reactions.map((r) => {
        const isOwn = userId ? r.userIds.includes(userId) : false;
        return (
          <button
            key={r.emoji}
            onClick={() => handleToggle(r.emoji)}
            disabled={isInert(r)}
            className={`flex h-[26px] items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors disabled:cursor-default ${
              isOwn
                ? 'border-vox-accent-primary/40 bg-vox-accent-tint text-vox-text-primary'
                : 'border-vox-border bg-vox-bg-hover text-vox-text-secondary hover:border-vox-border-strong'
            }`}
          >
            <span>{r.emoji}</span>
            <span className="font-mono text-[11px]">{r.count}</span>
          </button>
        );
      })}
      {!readOnly && canAdd && (
        <button
          ref={addBtnRef}
          onClick={() => setShowPicker(!showPicker)}
          className="flex h-[26px] w-[30px] items-center justify-center rounded-full border border-dashed border-vox-border-strong text-vox-text-muted hover:border-vox-text-muted hover:text-vox-text-primary transition-colors"
          title={t('messageItem.addReaction')}
          aria-label={t('messageItem.addReaction')}
        >
          <Plus size={12} />
        </button>
      )}
      {!readOnly && canAdd && showPicker && (
        <EmojiPicker
          anchorRef={addBtnRef}
          onEmojiSelect={handlePickerSelect}
          onClose={() => setShowPicker(false)}
        />
      )}
    </div>
  );
}
