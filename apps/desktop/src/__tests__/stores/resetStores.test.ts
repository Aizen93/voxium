import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock all external dependencies before importing the stores ──────────────
// resetStores transitively imports voiceStore, so it needs the same module
// mocks as voiceStore.test.ts, plus the api mock for the REST-backed stores.

vi.mock('../../services/api', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ data: { data: [] } }),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    put: vi.fn(),
  },
}));

vi.mock('mediasoup-client', () => ({
  Device: vi.fn(),
}));

vi.mock('../../services/socket', () => ({
  getSocket: vi.fn().mockReturnValue({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
  onSocketReconnect: vi.fn(),
}));

vi.mock('../../services/audioAnalyser', () => ({
  startSpeakingDetection: vi.fn(),
  stopSpeakingDetection: vi.fn(),
  setNoiseGateThreshold: vi.fn(),
  getGatedStream: vi.fn().mockReturnValue(null),
  setNoiseSuppression: vi.fn(),
  onSpeakingChange: vi.fn(),
  applyNoiseSuppression: vi.fn().mockImplementation((stream: MediaStream) => Promise.resolve(stream)),
  getSuppressedStream: vi.fn().mockReturnValue(null),
  stopNoiseSuppression: vi.fn(),
  setSpeakingDetectionPaused: vi.fn(),
  onNoiseSuppressionFailure: vi.fn(),
  getSpeakingDetectionMode: vi.fn().mockReturnValue(null),
  resendSpeaking: vi.fn(),
}));

vi.mock('../../services/sdpUtils', () => ({
  optimizeOpusSDP: vi.fn((sdp: string) => sdp),
}));

// the real sweep, its reset watched
vi.mock('../../services/cacheSweep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/cacheSweep')>();
  return { ...actual, resetCacheSweep: vi.fn(actual.resetCacheSweep) };
});

vi.mock('@timephy/rnnoise-wasm', () => ({
  NoiseSuppressorWorklet_Name: 'NoiseSuppressorWorklet',
}));
vi.mock('@timephy/rnnoise-wasm/NoiseSuppressorWorklet?worker&url', () => ({
  default: 'mock-url',
}));

vi.mock('../../stores/settingsStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    audioInputDeviceId: '',
    audioOutputDeviceId: '',
    noiseGateThreshold: 0.008,
    voiceMode: 'voice_activity' as const,
    voiceQuality: 'medium' as const,
    pushToTalkKey: 'Backquote',
    enableNoiseSuppression: true,
    enableNotificationSounds: true,
    enableDesktopNotifications: true,
    setAudioInputDeviceId: vi.fn(),
    setAudioOutputDeviceId: vi.fn(),
    setNoiseGateThreshold: vi.fn(),
    setVoiceMode: vi.fn(),
    setVoiceQuality: vi.fn(),
    setPushToTalkKey: vi.fn(),
    setEnableNoiseSuppression: vi.fn(),
    setEnableNotificationSounds: vi.fn(),
    setEnableDesktopNotifications: vi.fn(),
    subscribe: vi.fn(),
  }));
  return {
    useSettingsStore: store,
    VOICE_QUALITY_BITRATE: { low: 16000, medium: 32000, high: 64000 },
  };
});

import { resetAccountStores } from '../../stores/resetStores';
import { useServerStore } from '../../stores/serverStore';
import { useChatStore, chatViewEpoch, channelView } from '../../stores/chatStore';
import { useDMStore } from '../../stores/dmStore';
import { useFriendStore } from '../../stores/friendStore';
import { useSupportStore } from '../../stores/supportStore';
import { useAnnouncementStore } from '../../stores/announcementStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVoiceStore } from '../../stores/voiceStore';
import { useAnnotationStore } from '../../stores/annotationStore';
import { useAnnotationLiveStore } from '../../stores/annotationLiveStore';
import { useDiscoveryStore } from '../../stores/discoveryStore';
import { api } from '../../services/api';
import { arrivalMark, hasDueRows, noteSessionsAvailable, noteUndecrypted, syncWithView } from '../../services/e2e/undecryptedRows';
import { registerE2ESessionUser } from '../../services/e2e/session';
import { clearedFloorOf, isAtOrBelowClearedFloor } from '../../services/e2e/clearedFloors';
import { applyClearedFloor, clearedHistoryPurgesSettled } from '../../services/dmClearedHistory';
import { resetCacheSweep } from '../../services/cacheSweep';
import { handleMessageBulkDeleted, isPurgedWebhookMessage, UNREAD_REFRESH_DEBOUNCE_MS } from '../../services/webhookSocketHandlers';
import { admitOccupancyEvent, _occupancyStateForTests } from '../../stores/voiceOccupancy';
import type { Server, ServerMember, Conversation, Friendship, Message } from '@voxium/shared';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const fakeServer = { id: 'srv-1', name: 'Old Account Server', ownerId: 'u-prev' } as unknown as Server;
const fakeMember = { userId: 'u-prev', serverId: 'srv-1', role: 'member', user: { id: 'u-prev', username: 'prev' } } as unknown as ServerMember;
const fakeConversation = { id: 'conv-1', participant: { id: 'u-friend', username: 'friend' } } as unknown as Conversation;
const fakeFriendship = { id: 'fr-1', status: 'accepted', user: { id: 'u-friend', username: 'friend' } } as unknown as Friendship;
const fakeMessage = { id: 'msg-1', content: 'leftover from previous account', channelId: 'ch-1' } as unknown as Message;

function populateAccountStores() {
  useServerStore.setState({
    servers: [fakeServer],
    activeServerId: 'srv-1',
    members: [fakeMember],
    activeChannelId: 'ch-1',
    unreadCounts: { 'ch-1': 3 },
    serverUnreadCounts: { 'srv-1': 3 },
  });
  useDMStore.setState({
    conversations: [fakeConversation],
    activeConversationId: 'conv-1',
    dmUnreadCounts: { 'conv-1': 2 },
  });
  useFriendStore.setState({
    friends: [fakeFriendship],
    pendingIncoming: [fakeFriendship],
    activeTab: 'all',
    showFriendsView: true,
  });
  useChatStore.setState({
    messages: [fakeMessage],
    hasMore: true,
    replyingTo: fakeMessage,
  });
  useSupportStore.setState({
    messages: [{ id: 'sup-1', content: 'help', authorId: 'u-prev' } as never],
    showSupportView: true,
  });
  useAnnouncementStore.setState({
    announcements: [{ id: 'ann-1', title: 'old' } as never],
  });
  useAnnotationStore.setState({
    scene: { objects: [{ id: 's-1', kind: 'stroke', tool: 'pen', color: '#ff0000', width: 0.005, points: [0.1, 0.1, 0.2, 0.2] } as never] },
    rev: 4,
    sceneChannelId: 'ch-1',
    isEditing: true,
    masks: [{ id: 'm-1', x: 0.1, y: 0.1, w: 0.2, h: 0.2 }],
  });
  useAnnotationLiveStore.setState({
    pointer: { x: 0.5, y: 0.5, at: 1, trail: [] },
    reactions: [{ id: 'r1', userId: 'u-2', e: 0, at: 1 }],
    snapshotNotice: { userId: 'u-2', at: 1 },
  });
  // Explore: the browse and the previous account's isMember/requestPending flags
  useDiscoveryStore.setState({
    query: 'raid', tag: 'gaming', sort: 'members', status: 'ready', totalCapped: 3, nextCursor: 'c1',
    servers: [{ id: 'srv-x', name: 'X', isMember: true, requestPending: false } as never],
    featured: [{ id: 'srv-f', name: 'F', isMember: false, requestPending: true } as never],
  });
}

describe('resetAccountStores (HIGH-14b)', () => {
  beforeEach(() => {
    resetAccountStores();
  });

  it('retires an Explore page that was in flight at logout — it must not paint the next account\'s first open', async () => {
    let resolve!: (v: unknown) => void;
    (api.get as unknown as { mockReturnValueOnce: (v: unknown) => void }).mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const pending = useDiscoveryStore.getState().fetchFirst();
    resetAccountStores();
    resolve({ data: { data: { featured: [], servers: [{ id: 'srv-prev', name: 'Previous account', isMember: true, requestPending: false }], nextCursor: null, totalCapped: 1 } } });
    await pending;
    expect(useDiscoveryStore.getState().servers).toEqual([]);
    expect(useDiscoveryStore.getState().status).toBe('idle');
    expect(useDiscoveryStore.getState().loading).toBe(false);
  });

  it('wipes every populated account-scoped store back to its initial state', () => {
    populateAccountStores();

    resetAccountStores();

    // serverStore
    const server = useServerStore.getState();
    expect(server.servers).toEqual([]);
    expect(server.activeServerId).toBeNull();
    expect(server.members).toEqual([]);

    // discoveryStore — another account must not inherit "Requested"/"Open" cards or the browse
    const discovery = useDiscoveryStore.getState();
    expect(discovery.servers).toEqual([]);
    expect(discovery.featured).toEqual([]);
    expect(discovery.query).toBe('');
    expect(discovery.tag).toBe('');
    expect(discovery.sort).toBe('active');
    expect(discovery.status).toBe('idle');
    expect(discovery.nextCursor).toBeNull();
    expect(server.activeChannelId).toBeNull();
    expect(server.unreadCounts).toEqual({});
    expect(server.serverUnreadCounts).toEqual({});

    // dmStore
    const dm = useDMStore.getState();
    expect(dm.conversations).toEqual([]);
    expect(dm.activeConversationId).toBeNull();
    expect(dm.dmUnreadCounts).toEqual({});

    // friendStore
    const friend = useFriendStore.getState();
    expect(friend.friends).toEqual([]);
    expect(friend.pendingIncoming).toEqual([]);
    expect(friend.activeTab).toBe('online');
    expect(friend.showFriendsView).toBe(false);

    // chatStore
    const chat = useChatStore.getState();
    expect(chat.messages).toEqual([]);
    expect(chat.hasMore).toBe(false);
    expect(chat.replyingTo).toBeNull();

    // supportStore
    const support = useSupportStore.getState();
    expect(support.messages).toEqual([]);
    expect(support.showSupportView).toBe(false);

    // announcementStore
    expect(useAnnouncementStore.getState().announcements).toEqual([]);

    // annotationStore
    const annotations = useAnnotationStore.getState();
    expect(annotations.scene.objects).toEqual([]);
    expect(annotations.rev).toBe(0);
    expect(annotations.sceneChannelId).toBeNull();
    expect(annotations.isEditing).toBe(false);
    expect(annotations.masks).toEqual([]);

    // annotationLiveStore
    const live = useAnnotationLiveStore.getState();
    expect(live.pointer).toBeNull();
    expect(live.reactions).toEqual([]);
    expect(live.snapshotNotice).toBeNull();
  });

  it('annotation DEVICE prefs survive the reset — persist writes from store state', () => {
    // persistPrefs/setShowReactions write these back to localStorage from the
    // STORE, so reverting them to the module-load snapshot would clobber the
    // stored prefs on the first post-relogin change (same rule as selfMute)
    useAnnotationStore.setState({ inkMode: 'vanishing', textSize: 0.07, recentColors: ['#aabbcc'], showReactions: false });
    resetAccountStores();
    const s = useAnnotationStore.getState();
    expect(s.inkMode).toBe('vanishing');
    expect(s.textSize).toBe(0.07);
    expect(s.recentColors).toEqual(['#aabbcc']);
    expect(s.showReactions).toBe(false);
  });

  it('clears the annotation history that lives OUTSIDE the zustand slice', () => {
    // Module-level stacks are invisible to the setState(initial, true) loop;
    // without an explicit reset the next account could undo this one's work
    useVoiceStore.setState({ activeChannelId: 'ch-1' });
    useAnnotationStore.getState().localApply([{ t: 'add', obj: { id: 'h-1', kind: 'shape', shape: 'rect', color: '#00ff00', width: 0.004, x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }]);
    expect(useAnnotationStore.getState().canUndo).toBe(true);

    resetAccountStores();

    expect(useAnnotationStore.getState().canUndo).toBe(false);
    useVoiceStore.setState({ activeChannelId: 'ch-1' });
    useAnnotationStore.getState().undo(); // nothing left to undo: the stack itself is gone
    expect(useAnnotationStore.getState()).toMatchObject({ canUndo: false, canRedo: false });
  });

  it('drops the rows held to be decrypted again, which also live outside the stores', () => {
    // a row the gate could not open, its session announced while its decrypt
    // ran: due for the leaving account until the reset
    const row = (id: string) =>
      ({ id, content: '{"v":1,"e":"megolm1","sid":"c2Vzc2lvbg","b":"Y2lwaGVy"}', encrypted: true, conversationId: 'conv-1' }) as Message;
    const shown = (id: string) => ({ ...row(id), content: '' }) as Message;
    const mark = arrivalMark();
    noteSessionsAvailable('conv-1', ['c2Vzc2lvbg']);
    noteUndecrypted(row('m-1'), 'conv-1', mark);
    noteUndecrypted(row('m-2'), 'conv-1', mark);
    syncWithView('conv-1', [shown('m-1')]);
    expect(hasDueRows('conv-1')).toBe(true);

    resetAccountStores();

    // neither the held row, nor the failure still waiting for the view, nor the announcement
    syncWithView('conv-1', [shown('m-1'), shown('m-2')]);
    expect(hasDueRows('conv-1')).toBe(false);
    noteUndecrypted(row('m-3'), 'conv-1', mark);
    syncWithView('conv-1', [shown('m-3')]);
    expect(hasDueRows('conv-1')).toBe(false);
  });

  it('drops what the chat view remembered outside the store, and lands nothing gated for its view', () => {
    const row = (id: string) =>
      ({ id, content: id, channelId: 'ch-1', author: { id: 'u-prev' }, createdAt: '2026-11-20T10:00:00.000Z', editedAt: null }) as unknown as Message;
    const ch = channelView('ch-1');
    useChatStore.setState({ viewScope: ch });
    const view = chatViewEpoch();
    useChatStore.getState().deleteMessage('m-deleted', { deletedOnServerIn: ch });
    useChatStore.getState().updateMessage({ ...row('m-edited'), content: 'edited', editedAt: '2026-11-20T10:05:00.000Z' }, ch);

    resetAccountStores();

    // the view is of nothing: whatever a handler of the leaving account writes lands nowhere
    expect(useChatStore.getState().viewScope).toBeNull();
    expect(useChatStore.getState().addMessage(row('m-late'), ch)).toBe('dropped');
    // the next account opens the same channel: a decrypt the leaving account's handler started lands nowhere
    useChatStore.setState({ viewScope: ch });
    expect(useChatStore.getState().addMessage(row('m-late'), ch, view)).toBe('dropped');
    // and its view starts with nothing remembered
    expect(useChatStore.getState().addMessage(row('m-deleted'), ch)).toBe('added');
    expect(useChatStore.getState().addMessage(row('m-edited'), ch)).toBe('added');
    expect(useChatStore.getState().messages.find((m) => m.id === 'm-edited')?.content).toBe('m-edited');
  });

  it('forgets the webhooks it remembered as purged and the unread refresh still waiting', () => {
    vi.useFakeTimers();
    try {
      const getMock = api.get as unknown as { mockClear: () => void; mock: { calls: unknown[][] } };
      useServerStore.setState({ unreadCounts: { 'ch-1': 3 }, unreadChannelServers: { 'ch-1': 'srv-1' } });
      handleMessageBulkDeleted({ channelId: 'ch-1', webhookId: 'wh-1', count: 2 }, () => false);
      expect(isPurgedWebhookMessage({ webhookId: 'wh-1' })).toBe(true);
      getMock.mockClear();

      resetAccountStores();
      vi.advanceTimersByTime(UNREAD_REFRESH_DEBOUNCE_MS * 2);

      expect(isPurgedWebhookMessage({ webhookId: 'wh-1' })).toBe(false);
      expect(getMock.mock.calls.filter((c) => String(c[0]).endsWith('/channels/unread'))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unread answer asked for before the logout applies nothing', async () => {
    let resolve!: (v: unknown) => void;
    useServerStore.setState({ unreadCounts: { 'ch-1': 3 }, serverUnreadCounts: { 'srv-1': 3 }, unreadChannelServers: { 'ch-1': 'srv-1' } });
    (api.get as unknown as { mockReturnValueOnce: (v: unknown) => void }).mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const run = useServerStore.getState().refreshChannelUnread(['ch-1']);

    resetAccountStores();
    // the next account has a count for the same channel id
    useServerStore.setState({ unreadCounts: { 'ch-1': 8 }, serverUnreadCounts: { 'srv-1': 8 }, unreadChannelServers: { 'ch-1': 'srv-1' } });
    resolve({ data: { data: [{ channelId: 'ch-1', serverId: 'srv-1', count: 1 }] } });
    await run;

    expect(useServerStore.getState().unreadCounts['ch-1']).toBe(8);
  });

  it('a chat page in flight at logout lands for nobody, the next account opening the same channel included', async () => {
    let resolve!: (v: unknown) => void;
    (api.get as unknown as { mockReturnValueOnce: (v: unknown) => void }).mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const pending = useChatStore.getState().fetchMessages('ch-1');

    resetAccountStores();
    useChatStore.setState({ viewScope: channelView('ch-1') });
    resolve({ data: { data: [{ id: 'm-prev', content: 'the leaving account\'s', channelId: 'ch-1', createdAt: '2026-11-20T10:00:00.000Z' }], hasMore: false } });
    await pending;

    expect(useChatStore.getState().messages).toEqual([]);
    expect(useChatStore.getState().isLoading).toBe(false);
  });

  it('drops the floors of the histories the leaving account cleared, which live outside the stores too', async () => {
    registerE2ESessionUser(() => 'leaving-user');
    try {
      applyClearedFloor('conv-1', '2026-11-10T10:00:00.000Z', 'test');
      expect(clearedFloorOf('leaving-user', 'conv-1')).not.toBeNull();

      resetAccountStores();

      expect(clearedFloorOf('leaving-user', 'conv-1')).toBeNull();
      expect(isAtOrBelowClearedFloor('leaving-user', 'conv-1', '2026-11-10T10:00:00.000Z')).toBe(false);
      // the purge it had asked for applies nothing for the next account
      await clearedHistoryPurgesSettled();
    } finally {
      registerE2ESessionUser(null);
    }
  });

  it('stops the sweep of the plaintext cache: a run still going applies nothing for the next account', () => {
    vi.mocked(resetCacheSweep).mockClear();
    resetAccountStores();
    expect(resetCacheSweep).toHaveBeenCalledTimes(1);
  });

  it('store actions still work after a replace-reset', () => {
    populateAccountStores();
    resetAccountStores();

    // friendStore setter
    useFriendStore.getState().setActiveTab('pending');
    expect(useFriendStore.getState().activeTab).toBe('pending');

    // dmStore setter
    useDMStore.getState().addConversation(fakeConversation);
    expect(useDMStore.getState().conversations).toHaveLength(1);
    expect(useDMStore.getState().conversations[0].id).toBe('conv-1');

    // serverStore setter (activeServerId is null → no API side effects)
    useServerStore.getState().setActiveChannel('ch-77');
    expect(useServerStore.getState().activeChannelId).toBe('ch-77');

    // chatStore setter
    useChatStore.getState().setReplyingTo(fakeMessage);
    expect(useChatStore.getState().replyingTo).toBe(fakeMessage);
  });

  it('forgets what the voice occupancy lists reflected, which lives outside the store too', () => {
    useVoiceStore.getState().setChannelUsers('vc-ov', [], 'srv-1', undefined, 1_790_000_000_000_001);
    admitOccupancyEvent('vc-ov', 'u-1', 1_790_000_000_000_002);
    expect(_occupancyStateForTests('vc-ov')).toBeDefined();

    resetAccountStores();

    expect(_occupancyStateForTests('vc-ov')).toBeUndefined();
  });

  it('resetting twice in a row is idempotent', () => {
    populateAccountStores();
    resetAccountStores();
    resetAccountStores();

    expect(useServerStore.getState().servers).toEqual([]);
    expect(useDMStore.getState().conversations).toEqual([]);
    expect(useFriendStore.getState().friends).toEqual([]);
  });

  it('does NOT reset settingsStore (device-level preferences survive logout)', () => {
    useSettingsStore.setState({ audioInputDeviceId: 'mic-42' } as never);
    populateAccountStores();

    resetAccountStores();

    expect((useSettingsStore.getState() as { audioInputDeviceId: string }).audioInputDeviceId).toBe('mic-42');
    // Account stores were still wiped in the same call
    expect(useServerStore.getState().servers).toEqual([]);
  });

  it('preserves device-scoped localStorage-backed fields inside account stores', () => {
    // These live inside otherwise account-scoped stores but are persisted
    // device preferences: reverting them to the module-load snapshot would
    // make the next persist call write STALE values back to localStorage
    // (dropped mute prefs, resurrected dismissed announcements).
    useVoiceStore.setState({ selfMute: true, selfDeaf: true });
    useAnnouncementStore.setState({ dismissedIds: ['ann-1', 'ann-2'] } as never);
    populateAccountStores();

    resetAccountStores();

    expect(useVoiceStore.getState().selfMute).toBe(true);
    expect(useVoiceStore.getState().selfDeaf).toBe(true);
    expect(useAnnouncementStore.getState().dismissedIds).toEqual(['ann-1', 'ann-2']);
    // While the account-scoped fields of the same stores were wiped
    expect(useVoiceStore.getState().channelUsers.size).toBe(0);
    expect(useAnnouncementStore.getState().announcements).toEqual([]);
  });

  it('drops a deafen a moderator set and keeps the person their own', () => {
    // The moderator's deafen is not the person's preference: the next
    // account on this device starts hearing, its own mute kept
    useVoiceStore.setState({ selfMute: true, selfDeaf: true, deafenedByModerator: true });

    resetAccountStores();

    expect(useVoiceStore.getState().selfMute).toBe(true);
    expect(useVoiceStore.getState().selfDeaf).toBe(false);
    expect(useVoiceStore.getState().deafenedByModerator).toBe(false);
  });
});
