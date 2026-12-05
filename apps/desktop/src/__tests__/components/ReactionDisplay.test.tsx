import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) };
});
const chat = vi.hoisted(() => ({ toggleReaction: vi.fn(), toggleDMReaction: vi.fn() }));
vi.mock('../../stores/chatStore', () => {
  const useChatStore = <T,>(sel?: (s: typeof chat) => T) => (sel ? sel(chat) : chat);
  useChatStore.getState = () => chat;
  return { useChatStore };
});
vi.mock('../../stores/authStore', () => {
  const state = () => ({ user: { id: 'me' } });
  const useAuthStore = <T,>(sel?: (s: ReturnType<typeof state>) => T) => (sel ? sel(state()) : state());
  return { useAuthStore };
});
const toastError = vi.hoisted(() => vi.fn());
vi.mock('../../stores/toastStore', () => ({ toast: { success: vi.fn(), error: toastError, warning: vi.fn() } }));
vi.mock('../../components/common/EmojiPicker', () => ({
  EmojiPicker: ({ onEmojiSelect }: { onEmojiSelect: (e: string) => void }) => (
    <button data-testid="emoji-picker" onClick={() => onEmojiSelect('🔥')} />
  ),
}));

import { ReactionDisplay, REACTION_TOGGLE_HOLD_MS } from '../../components/chat/ReactionDisplay';

/**
 * Without the right to add (no ADD_REACTIONS) the viewer can still take back
 * a reaction of their own, so only chips of reactions they made stay active;
 * `readOnly` still means nothing can be done at all.
 */

const REACTIONS = [
  { emoji: '👍', count: 1, userIds: ['me'] },
  { emoji: '🎉', count: 2, userIds: ['u-x', 'u-y'] },
];

let container: HTMLDivElement;
let root: Root;
function render(props: { canAdd?: boolean; readOnly?: boolean; reactions?: typeof REACTIONS }) {
  act(() => root.render(
    <ReactionDisplay reactions={props.reactions ?? REACTIONS} messageId="m-1" channelId="ch-1" canAdd={props.canAdd} readOnly={props.readOnly} />,
  ));
}
beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const chipOf = (emoji: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(emoji)) as HTMLButtonElement;
const addButton = () => container.querySelector('button[aria-label="messageItem.addReaction"]') as HTMLButtonElement | null;

describe('ReactionDisplay: canAdd', () => {
  it('false: an own chip is enabled and one click toggles that emoji once', () => {
    render({ canAdd: false });
    expect(chipOf('👍').disabled).toBe(false);
    act(() => chipOf('👍').click());
    expect(chat.toggleReaction).toHaveBeenCalledTimes(1);
    expect(chat.toggleReaction).toHaveBeenCalledWith('ch-1', 'm-1', '👍');
  });

  it('false: another person\'s chip is disabled and a click calls nothing', () => {
    render({ canAdd: false });
    expect(chipOf('🎉').disabled).toBe(true);
    act(() => chipOf('🎉').click());
    expect(chat.toggleReaction).not.toHaveBeenCalled();
  });

  it('false: no add button', () => {
    render({ canAdd: false });
    expect(addButton()).toBeNull();
  });

  it('false: a picker that was open closes, and does not come back with the right', () => {
    render({});
    act(() => addButton()!.click());
    expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull();
    render({ canAdd: false });
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull();
    render({ canAdd: true });
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull();
  });

  it('false with no reactions at all: nothing is rendered', () => {
    render({ canAdd: false, reactions: [] });
    expect(container.querySelector('button')).toBeNull();
  });

  it('default: every chip active, add button present, a click on another chip toggles', () => {
    render({});
    expect(chipOf('👍').disabled).toBe(false);
    expect(chipOf('🎉').disabled).toBe(false);
    expect(addButton()).not.toBeNull();
    act(() => chipOf('🎉').click());
    expect(chat.toggleReaction).toHaveBeenCalledWith('ch-1', 'm-1', '🎉');
  });
});

describe('ReactionDisplay: a toggle in flight', () => {
  const deferred = () => {
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  it('two fast clicks on an own chip call the action once', async () => {
    const d = deferred();
    chat.toggleReaction.mockReturnValueOnce(d.promise);
    render({});
    act(() => { chipOf('👍').click(); chipOf('👍').click(); });
    expect(chat.toggleReaction).toHaveBeenCalledTimes(1);
    await act(async () => { d.resolve(); await d.promise; });
  });

  it('after the first toggle settles, a click calls the action again', async () => {
    const d = deferred();
    chat.toggleReaction.mockReturnValueOnce(d.promise).mockResolvedValue(undefined);
    render({});
    act(() => chipOf('👍').click());
    await act(async () => { d.resolve(); await d.promise; });
    act(() => chipOf('👍').click());
    expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
  });

  it('after a rejection the mark is cleared, the error toast shows and a later click goes out', async () => {
    const d = deferred();
    chat.toggleReaction.mockReturnValueOnce(d.promise).mockResolvedValue(undefined);
    render({});
    act(() => chipOf('👍').click());
    await act(async () => { d.reject(new Error('boom')); await d.promise.catch(() => undefined); });
    expect(toastError).toHaveBeenCalledTimes(1);
    act(() => chipOf('👍').click());
    expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
  });

  it('a click on another emoji while one is pending still goes out', async () => {
    const d = deferred();
    chat.toggleReaction.mockReturnValueOnce(d.promise).mockResolvedValue(undefined);
    render({});
    act(() => chipOf('👍').click());
    act(() => chipOf('🎉').click());
    expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
    expect(chat.toggleReaction).toHaveBeenLastCalledWith('ch-1', 'm-1', '🎉');
    await act(async () => { d.resolve(); await d.promise; });
  });

  describe('a toggle that never answers', () => {
    const never = () => new Promise<void>(() => undefined);
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => {
      vi.useRealTimers();
      chat.toggleReaction.mockReset();
    });

    it('holds its emoji back until the hold has run out, then a click goes out again', () => {
      chat.toggleReaction.mockReturnValue(never());
      render({});
      act(() => chipOf('👍').click());
      act(() => { vi.advanceTimersByTime(REACTION_TOGGLE_HOLD_MS - 1); });
      act(() => chipOf('👍').click());
      expect(chat.toggleReaction).toHaveBeenCalledTimes(1);
      act(() => { vi.advanceTimersByTime(1); });
      act(() => chipOf('👍').click());
      expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
    });

    it('the late answer of the first toggle does not free the mark of the one sent after it', async () => {
      const first = deferred();
      chat.toggleReaction.mockReturnValueOnce(first.promise).mockReturnValue(never());
      render({});
      act(() => chipOf('👍').click());
      act(() => { vi.advanceTimersByTime(REACTION_TOGGLE_HOLD_MS); });
      act(() => chipOf('👍').click());
      expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
      await act(async () => { first.resolve(); await first.promise; });
      act(() => chipOf('👍').click());
      expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
    });

    it('a clock set back while a toggle is unanswered lets the next click through', () => {
      chat.toggleReaction.mockReturnValue(never());
      render({});
      act(() => chipOf('👍').click());
      vi.setSystemTime(Date.now() - 60_000);
      act(() => chipOf('👍').click());
      expect(chat.toggleReaction).toHaveBeenCalledTimes(2);
    });
  });
});

describe('ReactionDisplay: readOnly', () => {
  it('everything inert, own chips included, no add button', () => {
    render({ readOnly: true });
    expect(chipOf('👍').disabled).toBe(true);
    expect(chipOf('🎉').disabled).toBe(true);
    expect(addButton()).toBeNull();
    act(() => chipOf('👍').click());
    expect(chat.toggleReaction).not.toHaveBeenCalled();
  });

  it('readOnly wins over canAdd', () => {
    render({ readOnly: true, canAdd: true });
    expect(chipOf('👍').disabled).toBe(true);
  });
});
