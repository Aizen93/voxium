import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The three voice occupancy handlers MainLayout registers, driven with the
 * REAL voice store: for versioned events and snapshots, in each of the orders
 * tested here, the list ends as the server's latest occupancy (#195); without
 * versions everything applies as before. The services the store reaches are
 * replaced, as in stores/voiceStore.test.ts.
 */

vi.mock('mediasoup-client', () => ({ Device: vi.fn() }));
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
vi.mock('../../services/sdpUtils', () => ({ optimizeOpusSDP: vi.fn((sdp: string) => sdp) }));
vi.mock('../../utils/whiteboard', () => ({
  createWhiteboardStream: vi.fn(), WHITEBOARD_WIDTH: 1920, WHITEBOARD_HEIGHT: 1080, WHITEBOARD_FPS: 5,
}));
vi.mock('../../services/e2e/callCrypto', () => ({
  beginCallSignaling: vi.fn(), endCallSignaling: vi.fn(), getCallPeerDevice: vi.fn(),
  encryptCallSignal: vi.fn(), decryptCallSignal: vi.fn(),
}));
vi.mock('../../stores/dmStore', () => ({
  useDMStore: { getState: () => ({ conversations: [], removalSeq: 0, removedAt: {} }) },
  wasRemovedSince: () => false,
}));
// The secure-voice keying the store reaches by dynamic import: each call is
// recorded, to check what it is handed and what it is not
const svk = vi.hoisted(() => ({
  isSecureVoiceSupported: vi.fn(() => true),
  beginSecureVoiceSession: vi.fn(async () => ({ frames: { onFatal: vi.fn() }, deviceId: 'device-me000001', epoch: 'epochME000001' })),
  endSecureVoiceSessionFor: vi.fn(),
  endSecureVoiceSession: vi.fn(),
  getSecureVoiceSession: vi.fn(() => null),
  onParticipantJoined: vi.fn(),
  onParticipantLeft: vi.fn(),
  rotateFresh: vi.fn(),
  confirmMembership: vi.fn(),
  handleInboundKey: vi.fn(),
  handleKeyRequest: vi.fn(),
}));
vi.mock('../../services/e2e/secureVoiceKeys', () => svk);
vi.mock('../../stores/serverStore', () => ({
  useServerStore: { getState: () => ({ channels: [{ id: 'vc', type: 'voice', secure: false }] }) },
}));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'me' } }) },
}));
vi.mock('../../services/e2e/e2eService', () => ({
  getE2EService: () => ({ deviceId: 'device-me000001', fetchDeviceList: vi.fn() }),
}));
vi.mock('../../stores/e2eStore', () => ({
  useE2EStore: { getState: () => ({ ready: true, error: null, initialize: vi.fn() }), subscribe: () => () => {} },
}));
vi.mock('@timephy/rnnoise-wasm', () => ({ NoiseSuppressorWorklet_Name: 'NoiseSuppressorWorklet' }));
vi.mock('@timephy/rnnoise-wasm/NoiseSuppressorWorklet?worker&url', () => ({ default: 'mock-url' }));
vi.mock('../../stores/settingsStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    audioInputDeviceId: '', audioOutputDeviceId: '', noiseGateThreshold: 0.008,
    voiceMode: 'voice_activity' as const, voiceQuality: 'medium' as const, pushToTalkKey: 'Backquote',
    enableNoiseSuppression: true, enableNotificationSounds: true, enableDesktopNotifications: true,
    subscribe: vi.fn(),
  }));
  return { useSettingsStore: store, VOICE_QUALITY_BITRATE: { low: 16000, medium: 32000, high: 64000 } };
});
const sounds = vi.hoisted(() => ({ playJoinSound: vi.fn(), playLeaveSound: vi.fn() }));
vi.mock('../../services/notificationSounds', () => sounds);

import type { VoiceUser } from '@voxium/shared';
import { useVoiceStore } from '../../stores/voiceStore';
import { onSocketReconnect } from '../../services/socket';
import { voiceOccupancySocketHandlers as handlers } from '../../services/voiceOccupancySocketHandlers';
import { forgetOccupancyVersions, _occupancyStateForTests } from '../../stores/voiceOccupancy';

// Registered once at module load: the reconnect's synchronous clear
const reconnectHandler = vi.mocked(onSocketReconnect).mock.calls[0]?.[0] as () => Promise<void>;

function vu(id: string, overrides: Partial<VoiceUser> = {}): VoiceUser {
  return {
    id, username: id, displayName: id, avatarUrl: null,
    selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false,
    ...overrides,
  };
}

const listed = (channelId = 'vc') => useVoiceStore.getState().channelUsers.get(channelId)?.map((u) => u.id);
const snapshot = (users: VoiceUser[], occupancyVersion?: number, channelId = 'vc') =>
  handlers.channelUsers({ channelId, serverId: 'srv-1', users, source: 'connect', ...(occupancyVersion !== undefined && { occupancyVersion }) });
const joined = (id: string, occupancyVersion?: number, channelId = 'vc', overrides: Partial<VoiceUser> = {}) =>
  handlers.userJoined({ channelId, serverId: 'srv-1', user: vu(id, overrides), ...(occupancyVersion !== undefined && { occupancyVersion }) });
const left = (userId: string, occupancyVersion?: number, channelId = 'vc', epoch?: string) =>
  handlers.userLeft({ channelId, userId, ...(epoch && { epoch }), ...(occupancyVersion !== undefined && { occupancyVersion }) });

/** Drain the dynamic imports of the secure-voice keying. */
const flushAsync = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  vi.clearAllMocks();
  useVoiceStore.getState().leaveChannel();
  useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, channelUsers: new Map(), channelServers: new Map() });
  forgetOccupancyVersions();
});

describe('voice occupancy handlers — a snapshot never undoes what landed during it (#195)', () => {
  it('a join that lands during the replay is still there after the snapshot', async () => {
    await reconnectHandler();
    joined('b', 11);
    snapshot([vu('a')], 10);
    expect(listed()).toEqual(['a', 'b']);
  });

  it('a leave that lands during the replay stays gone', async () => {
    useVoiceStore.setState({ channelUsers: new Map([['vc', [vu('a'), vu('b')]]]) });
    await reconnectHandler();
    left('b', 11);
    snapshot([vu('a'), vu('b')], 10);
    expect(listed()).toEqual(['a']);
  });

  it('the last occupant leaving during the replay: the snapshot naming them does not bring them back', async () => {
    await reconnectHandler();
    left('a', 11);
    snapshot([vu('a')], 10);
    expect(listed()).toEqual([]);
  });

  it('a snapshot newer than the events replaces the list', () => {
    joined('b', 5);
    joined('c', 6);
    left('c', 7);
    snapshot([vu('a'), vu('c')], 10);
    expect(listed()).toEqual(['a', 'c']);
  });

  it('events at or below the snapshot\'s version change nothing', () => {
    snapshot([vu('a')], 10);
    joined('b', 9);
    left('a', 10);
    joined('c', 10);
    expect(listed()).toEqual(['a']);
  });

  it('a join and its later leave, both arriving after a snapshot newer than both, leave no ghost', () => {
    snapshot([vu('a')], 20);
    joined('b', 12);
    left('b', 13);
    expect(listed()).toEqual(['a']);
  });

  it('two snapshots out of order: the older one, arriving second, changes nothing', () => {
    snapshot([vu('a')], 20);
    snapshot([vu('a'), vu('b')], 10);
    expect(listed()).toEqual(['a']);

    snapshot([vu('a'), vu('c')], 30);
    expect(listed()).toEqual(['a', 'c']);
  });

  it('one reap\'s departures, sharing a version, each apply; a snapshot at that version changes nothing more', () => {
    snapshot([vu('a'), vu('b'), vu('c')], 10);
    left('a', 15);
    left('b', 15);
    expect(listed()).toEqual(['c']);
    snapshot([vu('c')], 15);
    expect(listed()).toEqual(['c']);
  });

  it('the joiner\'s list (just below its own join) is followed by its own arrival', () => {
    useVoiceStore.setState({ activeChannelId: 'vc' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('a')], occupancyVersion: 19 });
    joined('me', 20);
    expect(listed()).toEqual(['a', 'me']);
  });
});

describe('voice occupancy handlers — what stays as before', () => {
  it('a server without versions: every snapshot and event applies as it did', () => {
    snapshot([vu('a'), vu('b')]);
    expect(listed()).toEqual(['a', 'b']);
    left('b');
    joined('c');
    expect(listed()).toEqual(['a', 'c']);
    // The undoing #195 is about, on a server that sends no version
    snapshot([vu('a'), vu('b')]);
    expect(listed()).toEqual(['a', 'b']);
  });

  it('a list or event without a version (the store\'s own rewrites included) leaves the bookkeeping alone', () => {
    snapshot([vu('a')], 10);
    useVoiceStore.getState().setChannelUsers('vc', [vu('a', { screenSharing: true })]);
    joined('b');
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: {} });
    // A late event at or below the snapshot is still recognised as reflected
    left('a', 9);
    expect(listed()).toEqual(['a', 'b']);
  });

  it('beside versioned facts, an unversioned event and list (a node on the old code next to a new one) apply as before versions, and the next versioned events are judged by the bookkeeping as it was', () => {
    snapshot([vu('a')], 10);
    joined('b', 12);
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: { b: 12 } });

    // From the old node: applied as they always were
    joined('c');
    expect(listed()).toEqual(['a', 'b', 'c']);
    left('a');
    expect(listed()).toEqual(['b', 'c']);
    snapshot([vu('a'), vu('d')]);
    expect(listed()).toEqual(['a', 'd']);
    // ... and they left the bookkeeping as the versioned facts made it
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: { b: 12 } });

    // The next versioned events are judged by it: at or below what it
    // reflects changes nothing, above it applies
    left('a', 9);
    joined('b', 12);
    expect(listed()).toEqual(['a', 'd']);
    joined('e', 13);
    left('d', 14);
    expect(listed()).toEqual(['a', 'e']);
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: { b: 12, e: 13, d: 14 } });
  });

  it('a malformed version reads as none', () => {
    snapshot([vu('a')], 10);
    // Applied as an unversioned departure: the row goes (the emptied list with it)
    left('a', '11' as unknown as number);
    expect(listed()).toBeUndefined();
    expect(_occupancyStateForTests('vc')).toEqual({ snapshot: 10, latest: {} });
  });

  it('the reconnect\'s synchronous clear forgets what the lists reflected', async () => {
    snapshot([vu('a')], 100);
    joined('b', 101);
    await reconnectHandler();
    expect(listed()).toBeUndefined();
    expect(_occupancyStateForTests('vc')).toBeUndefined();
  });

  it('the ACTIVE channel\'s connect snapshot is still ignored, and records no version', () => {
    useVoiceStore.setState({ activeChannelId: 'vc', channelUsers: new Map([['vc', [vu('me'), vu('a')]]]) });
    snapshot([vu('me-old'), vu('gone')], 50);
    expect(listed()).toEqual(['me', 'a']);
    expect(_occupancyStateForTests('vc')).toBeUndefined();
  });

  it('the join and leave sounds follow the events, reflected or not', () => {
    useVoiceStore.setState({ activeChannelId: 'vc' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('a'), vu('b')], occupancyVersion: 10 });
    joined('a', 9);
    left('b', 8);
    expect(listed()).toEqual(['a', 'b']);
    expect(sounds.playJoinSound).toHaveBeenCalledTimes(1);
    expect(sounds.playLeaveSound).toHaveBeenCalledTimes(1);
  });

  it('the screen-share reference follows the row: a departure already reflected keeps a sharer who is back', () => {
    useVoiceStore.setState({ activeChannelId: 'vc' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('a')], occupancyVersion: 10 });
    useVoiceStore.setState({ screenSharingUserId: 'a' });
    left('a', 9);
    expect(useVoiceStore.getState().screenSharingUserId).toBe('a');
    left('a', 11);
    expect(useVoiceStore.getState().screenSharingUserId).toBeNull();
  });

  it('the sharer-gone check reads the merged list: a sharer whose arrival is newer than the list stays', () => {
    useVoiceStore.setState({ activeChannelId: 'vc' });
    joined('b', 11);
    useVoiceStore.setState({ screenSharingUserId: 'b' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('a')], occupancyVersion: 10 });
    expect(listed()).toEqual(['a', 'b']);
    expect(useVoiceStore.getState().screenSharingUserId).toBe('b');
  });
});

describe('voice occupancy handlers — what the secure-voice keying is handed', () => {
  const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };

  beforeEach(async () => {
    const { getSocket } = await import('../../services/socket');
    vi.mocked(getSocket).mockReturnValue(socket as never);
    await useVoiceStore.getState().joinChannel('vc', 'srv-1', { secure: true });
    svk.onParticipantJoined.mockClear();
    svk.onParticipantLeft.mockClear();
  });

  afterEach(() => {
    useVoiceStore.getState().leaveChannel();
  });

  it('a list refused as older than the one shown is not handed to the keying', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0002' })], occupancyVersion: 20 });
    await flushAsync();
    expect(svk.onParticipantJoined.mock.calls.map(([, user, opts]) => [(user as VoiceUser).epoch, (opts as { initialReplay: boolean }).initialReplay]))
      .toEqual([['epochPEER0002', true]]);
    svk.onParticipantJoined.mockClear();

    // An earlier join\'s list, sent late: the peer\'s previous session, and someone who has left since
    const stale = [vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0001' }), vu('other', { deviceId: 'device-othr0001', epoch: 'epochOTHR0001' })];
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: stale, occupancyVersion: 10 });
    await flushAsync();

    expect(listed()).toEqual(['peer']);
    expect(useVoiceStore.getState().channelUsers.get('vc')![0].epoch).toBe('epochPEER0002');
    expect(svk.onParticipantJoined).not.toHaveBeenCalled();
  });

  it('a list without a version keys its occupants as before, whatever versions the store holds', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0002' })], occupancyVersion: 20 });
    await flushAsync();
    svk.onParticipantJoined.mockClear();

    const other = vu('other', { deviceId: 'device-othr0001', epoch: 'epochOTHR0001' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [other] });
    await flushAsync();

    expect(svk.onParticipantJoined).toHaveBeenCalledWith('vc', other, { initialReplay: true });
  });

  it('a newer list, with no event newer than it, keys the occupants it names', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0002' })], occupancyVersion: 20 });
    await flushAsync();
    svk.onParticipantJoined.mockClear();

    const newer = vu('other', { deviceId: 'device-othr0001', epoch: 'epochOTHR0001' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [newer], occupancyVersion: 30 });
    await flushAsync();

    expect(listed()).toEqual(['other']);
    expect(svk.onParticipantJoined).toHaveBeenCalledWith('vc', newer, { initialReplay: true });
  });

  // Handed over whatever its version: a wrong departure costs that peer our
  // key until one of the two joins again, a real one withheld would leave
  // someone who has left keyed
  it('a departure already reflected is still handed over, with its epoch, and answers as the epoch rule says', async () => {
    const peer = vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0001' });
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [peer], occupancyVersion: 20 });
    await flushAsync();

    expect(useVoiceStore.getState().removeUserFromChannel('vc', 'peer', 'epochPEER0001', 15)).toBe(true);
    await flushAsync();
    expect(listed()).toEqual(['peer']);
    expect(svk.onParticipantLeft).toHaveBeenCalledWith('vc', 'peer', 'epochPEER0001');

    // Another session's departure is still refused by the epoch, whatever its version
    expect(useVoiceStore.getState().removeUserFromChannel('vc', 'peer', 'epochPEER0000', 25)).toBe(false);
  });

  // P's sessions: e1 (ended) and e2 (current); the list shows P with e2 at 19
  const p = (epoch: 'e1' | 'e2' | 'e3') => vu('peer', { deviceId: 'device-peer0001', epoch: { e1: 'epochPEER0001', e2: 'epochPEER0002', e3: 'epochPEER0003' }[epoch] });
  /** Every session of P handed to the keying, in order, with how it was handed. */
  const keyedSessionsOfP = () => svk.onParticipantJoined.mock.calls
    .filter(([, user]) => (user as VoiceUser).id === 'peer')
    .map(([, user, opts]) => [(user as VoiceUser).epoch, (opts as { initialReplay: boolean }).initialReplay]);

  it('an arrival refused by its version is not handed to the keying, even when it announces another session: the list e2 @19, then e1 @15, then e2 @18 leaves the keying on e2', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [p('e2')], occupancyVersion: 19 });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e1'), occupancyVersion: 15 });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e2'), occupancyVersion: 18 });
    await flushAsync();

    expect(useVoiceStore.getState().channelUsers.get('vc')!.map((u) => u.epoch)).toEqual(['epochPEER0002']);
    // The list's own keying at our join is the only session P was handed as
    expect(keyedSessionsOfP()).toEqual([['epochPEER0002', true]]);
  });

  it('the mirror order (the list e2 @19, then e2 @18, then e1 @15) leaves the keying on e2 too', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [p('e2')], occupancyVersion: 19 });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e2'), occupancyVersion: 18 });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e1'), occupancyVersion: 15 });
    await flushAsync();

    expect(useVoiceStore.getState().channelUsers.get('vc')!.map((u) => u.epoch)).toEqual(['epochPEER0002']);
    expect(keyedSessionsOfP()).toEqual([['epochPEER0002', true]]);
  });

  it('a list naming an occupant whose arrival is newer than it hands over the session the store shows, never the list\'s earlier one: e2 @25, then the list e1 @20', async () => {
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e2'), occupancyVersion: 25 });
    const other = vu('other', { deviceId: 'device-othr0001', epoch: 'epochOTHR0001' });
    // Not an order the owner node produces (it sends each row as it is when
    // the list goes out, and its own events after it): the rule does not rest on that
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [p('e1'), other], occupancyVersion: 20 });
    await flushAsync();

    expect(useVoiceStore.getState().channelUsers.get('vc')!.map((u) => u.epoch)).toEqual(['epochPEER0002', 'epochOTHR0001']);
    // The arrival handed e2; the list hands the row shown for that name (e2
    // again, which the keying ignores as the session it holds), never e1
    expect(keyedSessionsOfP()).toEqual([['epochPEER0002', false], ['epochPEER0002', true]]);
    expect(svk.onParticipantJoined).toHaveBeenCalledWith('vc', other, { initialReplay: true });
    expect(svk.onParticipantJoined).toHaveBeenCalledTimes(3);
  });

  it('a list naming an occupant whose departure is newer than it does not hand them over: left @23, then the list @20', async () => {
    handlers.userLeft({ channelId: 'vc', userId: 'peer', epoch: 'epochPEER0001', occupancyVersion: 23 });
    const other = vu('other', { deviceId: 'device-othr0001', epoch: 'epochOTHR0001' });
    // The server leaves out an occupant who left while the list was built; a
    // list that names one all the same is not followed
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [p('e1'), other], occupancyVersion: 20 });
    await flushAsync();

    expect(listed()).toEqual(['other']);
    expect(keyedSessionsOfP()).toEqual([]);
    expect(svk.onParticipantJoined.mock.calls.map(([, user]) => (user as VoiceUser).id)).toEqual(['other']);
  });

  it('an arrival of another session WITHOUT a version is handed over as before (a server from before versions)', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [p('e2')], occupancyVersion: 19 });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e3') });
    await flushAsync();

    expect(useVoiceStore.getState().channelUsers.get('vc')!.map((u) => u.epoch)).toEqual(['epochPEER0003']);
    expect(keyedSessionsOfP()).toEqual([['epochPEER0002', true], ['epochPEER0003', false]]);
  });

  it('an arrival of a new session the list admits by its version is handed over', async () => {
    handlers.channelUsers({ channelId: 'vc', serverId: 'srv-1', users: [p('e2')], occupancyVersion: 19 });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-1', user: p('e3'), occupancyVersion: 20 });
    await flushAsync();

    expect(useVoiceStore.getState().channelUsers.get('vc')!.map((u) => u.epoch)).toEqual(['epochPEER0003']);
    expect(keyedSessionsOfP()).toEqual([['epochPEER0002', true], ['epochPEER0003', false]]);
  });

  it('a refused arrival still plays the join sound and fixes the channel\'s space, as before', async () => {
    handlers.channelUsers({ channelId: 'vc', users: [p('e2')], occupancyVersion: 19 });
    useVoiceStore.setState({ channelServers: new Map() });
    handlers.userJoined({ channelId: 'vc', serverId: 'srv-9', user: p('e1'), occupancyVersion: 15 });

    expect(sounds.playJoinSound).toHaveBeenCalledTimes(1);
    expect(useVoiceStore.getState().channelServers.get('vc')).toBe('srv-9');
  });
});
