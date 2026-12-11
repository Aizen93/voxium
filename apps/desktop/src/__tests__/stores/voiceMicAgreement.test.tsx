import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * Three things agree after every transition of a call: the person's
 * microphone (what the others hear), the person's own controls (what they
 * see), and what the server was last told (the muted icon and the speaking
 * ring the others see).
 *
 * I.  The push-to-talk hold (`pttActive`) is true exactly while the key holds
 *     the microphone open right now. Whatever closes a microphone the key held
 *     open ends the hold, and the key does nothing more until it is released
 *     and pressed again.
 * II. Once a session exists, the server's self-mute equals the person's own
 *     state (the mute flag, or push-to-talk with the key up), and it is told
 *     when that changes.
 *
 * Everything runs through the real store and the real push-to-talk hook;
 * what the controls show is read from the DOM a probe renders with the real
 * indicator hook. The server is a small fake fed by the socket's emits: it
 * applies a join, a mute and a deafen as the real one does (a voice
 * channel's deafen mutes too, a direct call's does not; an un-mute under a
 * moderator's mute, and an un-deafen under a moderator's deafen, are refused;
 * a voice channel's join re-applies the moderator's mute or deafen it keeps,
 * and lifting the moderator's deafen clears only that) and drops what
 * arrives before it holds the session.
 */

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) };
});

vi.mock('mediasoup-client', () => ({ Device: vi.fn() }));

const socket = vi.hoisted(() => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }));
vi.mock('../../services/socket', () => ({
  getSocket: vi.fn(() => socket),
  onSocketReconnect: vi.fn(),
}));

const aa = vi.hoisted(() => {
  const state = {
    decider: 'audio-thread' as 'audio-thread' | 'page-timer' | null,
    mode: null as 'server' | 'dm' | null,
  };
  return {
    state,
    startSpeakingDetection: vi.fn((_stream: MediaStream, mode: 'server' | 'dm' = 'server') => { state.mode = mode; }),
    stopSpeakingDetection: vi.fn(() => { state.mode = null; }),
    setNoiseGateThreshold: vi.fn(),
    getGatedStream: vi.fn(() => null),
    setNoiseSuppression: vi.fn(),
    onSpeakingChange: vi.fn(),
    applyNoiseSuppression: vi.fn(async (stream: MediaStream) => stream),
    getSuppressedStream: vi.fn(() => null),
    stopNoiseSuppression: vi.fn(),
    setSpeakingDetectionPaused: vi.fn(),
    onNoiseSuppressionFailure: vi.fn(),
    getSpeakingDetectionMode: vi.fn(() => state.mode),
    resendSpeaking: vi.fn(),
    getSpeakingDecider: vi.fn(() => state.decider),
  };
});
vi.mock('../../services/audioAnalyser', () => aa);

vi.mock('../../services/sdpUtils', () => ({ optimizeOpusSDP: vi.fn((sdp: string) => sdp) }));
vi.mock('../../services/e2e/callCrypto', () => ({
  beginCallSignaling: vi.fn(), endCallSignaling: vi.fn(), getCallPeerDevice: vi.fn(),
  encryptCallSignal: vi.fn(), decryptCallSignal: vi.fn(),
  CallSecurityError: class extends Error {}, E2EIdentityChangedError: class extends Error {},
}));
vi.mock('../../services/e2e/secureVoiceKeys', () => ({
  isSecureVoiceSupported: vi.fn(() => true),
  beginSecureVoiceSession: vi.fn(),
  endSecureVoiceSession: vi.fn(),
  endSecureVoiceSessionFor: vi.fn(),
}));
vi.mock('../../stores/dmStore', () => ({
  useDMStore: { getState: () => ({ conversations: [], removalSeq: 0, removedAt: {} }) },
  wasRemovedSince: () => false,
}));
vi.mock('../../stores/serverStore', () => ({
  useServerStore: { getState: () => ({ channels: [{ id: 'ch-1', type: 'voice', secure: false }] }) },
}));
vi.mock('../../stores/authStore', () => ({ useAuthStore: { getState: () => ({ user: { id: 'me' } }) } }));
vi.mock('../../services/e2e/e2eService', () => ({
  getE2EService: () => ({ deviceId: 'device-me000001', fetchDeviceList: vi.fn(async () => ({})) }),
}));
// `ready` false holds a direct call's join before it goes out (it waits for
// encryption to start, up to its timeout)
const e2e = vi.hoisted(() => ({ ready: true }));
vi.mock('../../stores/e2eStore', () => ({
  useE2EStore: { getState: () => ({ ready: e2e.ready, error: null, initialize: vi.fn(async () => {}) }), subscribe: () => () => {} },
}));
vi.mock('@timephy/rnnoise-wasm', () => ({ NoiseSuppressorWorklet_Name: 'NoiseSuppressorWorklet' }));
vi.mock('@timephy/rnnoise-wasm/NoiseSuppressorWorklet?worker&url', () => ({ default: 'mock-url' }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('../../stores/toastStore', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

vi.mock('../../stores/settingsStore', async () => {
  const { create } = await import('zustand');
  const store = create<Record<string, unknown>>((set) => ({
    audioInputDeviceId: 'mic-a',
    audioOutputDeviceId: '',
    noiseGateThreshold: 0.008,
    voiceMode: 'push_to_talk',
    pushToTalkKey: 'Space',
    voiceQuality: 'medium',
    enableNoiseSuppression: true,
    noiseSuppressionUnavailable: false,
    setNoiseSuppressionUnavailable: vi.fn((unavailable: boolean) => set({ noiseSuppressionUnavailable: unavailable })),
    setAudioInputDeviceId: vi.fn((deviceId: string) => set({ audioInputDeviceId: deviceId })),
  }));
  return { useSettingsStore: store, VOICE_QUALITY_BITRATE: { low: 16000, medium: 32000, high: 64000 } };
});

import { useVoiceStore, isMicProducer } from '../../stores/voiceStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePushToTalk } from '../../hooks/usePushToTalk';
import { useLocalMicIndicator } from '../../hooks/useLocalMicIndicator';
import { onSocketReconnect } from '../../services/socket';
import { toast } from '../../stores/toastStore';
import { Device } from 'mediasoup-client';
import type { Producer } from 'mediasoup-client/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Captured at import, before any beforeEach clears the mock: voiceStore
// registers its one reconnect handler at module load
const reconnectHandler = vi.mocked(onSocketReconnect).mock.calls[0]?.[0] as () => Promise<void>;

// ─── Fakes ───────────────────────────────────────────────────────────────────

type FakeTrack = { kind: 'audio'; label: string; enabled: boolean; readyState: 'live' | 'ended'; stop: ReturnType<typeof vi.fn> };

function fakeStream(label: string, enabled = false) {
  const track: FakeTrack = { kind: 'audio', label, enabled, readyState: 'live', stop: vi.fn() };
  track.stop.mockImplementation(() => { track.readyState = 'ended'; });
  return { id: label, track, getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream & { track: FakeTrack };
}

function fakeMicProducer(id: string) {
  const producer = {
    id,
    kind: 'audio',
    appData: { type: 'audio' },
    closed: false,
    paused: false,
    pause: vi.fn(() => { producer.paused = true; }),
    resume: vi.fn(() => { producer.paused = false; }),
    close: vi.fn(() => { producer.closed = true; }),
    replaceTrack: vi.fn(async () => {}),
  };
  return producer;
}
type FakeProducer = ReturnType<typeof fakeMicProducer>;

/** What the server holds for this member, fed by the socket's emits. */
const server = { live: true, mute: false, deaf: false, moderatorMuted: false, moderatorDeafened: false };

function serverReceives(event: string, ...args: unknown[]) {
  switch (event) {
    case 'voice:join':
    case 'dm:voice:join': {
      const state = args[1] as { selfMute: boolean; selfDeaf: boolean };
      server.mute = state.selfMute;
      server.deaf = state.selfDeaf;
      // A voice channel's join re-applies a moderator's mute or deafen the
      // server keeps for the member: the self-mute with it, and for a
      // deafen the self-deafen and the moderator's mute too
      if (event === 'voice:join' && (server.moderatorMuted || server.moderatorDeafened)) server.mute = true;
      if (event === 'voice:join' && server.moderatorDeafened) {
        server.deaf = true;
        server.moderatorMuted = true;
      }
      return;
    }
    case 'voice:mute':
      if (!server.live) return;
      if (args[0] === false && server.moderatorMuted) return; // the server's own refusal
      server.mute = args[0] as boolean;
      return;
    case 'dm:voice:mute':
      if (!server.live) return;
      server.mute = args[0] as boolean;
      return;
    case 'voice:deaf':
      if (!server.live) return;
      if (args[0] === false && server.moderatorDeafened) return; // the server's own refusal
      server.deaf = args[0] as boolean;
      if (args[0] === true) server.mute = true; // a voice channel's deafen mutes too
      return;
    case 'dm:voice:deaf':
      if (!server.live) return;
      server.deaf = args[0] as boolean; // a direct call's does not
      return;
  }
}

/** The microphone the call uses now, and whether anyone hears it. */
const micTrack = () => useVoiceStore.getState().localStream?.getAudioTracks()[0] as unknown as FakeTrack | undefined;
function heard(): boolean {
  const state = useVoiceStore.getState();
  if (!micTrack()?.enabled) return false;
  if (!state.activeChannelId) return true;
  return [...state.msProducers.values()].some((p) => isMicProducer(p) && !(p as unknown as FakeProducer).paused);
}

function Probe() {
  usePushToTalk();
  const mic = useLocalMicIndicator();
  return <span data-testid="mic" data-off={String(mic.micOff)} data-manual={String(mic.manualMute)} data-label={mic.label} />;
}

let container: HTMLDivElement;
let root: Root;
let producer: FakeProducer;
let opens: Array<MediaStream & { track: FakeTrack }>;

/** What the person's own controls show, read from the DOM. */
function shown() {
  const el = container.querySelector('[data-testid="mic"]')!;
  return { off: el.getAttribute('data-off') === 'true', manual: el.getAttribute('data-manual') === 'true', label: el.getAttribute('data-label') };
}

/** Dispatches one key event as a browser does and answers whether its default was prevented. */
function key(type: 'keydown' | 'keyup', init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent(type, { code: 'Space', cancelable: true, bubbles: true, ...init });
  act(() => { window.dispatchEvent(event); });
  return event.defaultPrevented;
}
const press = () => key('keydown');
const repeat = () => key('keydown', { repeat: true });
const lift = () => key('keyup');

const store = () => useVoiceStore.getState();
const lastPause = () => aa.setSpeakingDetectionPaused.mock.calls.at(-1)?.[0];
const emitted = () => socket.emit.mock.calls.map((call) => call.slice(0, 2));
const flushAsync = async () => {
  for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); });
};

/**
 * After a step (and the release's debounce and pause have run out): the
 * server shows the member muted exactly when nobody hears them, the controls
 * show the muted icon exactly then, and the hold is on exactly while the
 * push-to-talk key holds the microphone open.
 */
function expectAgreement(step: string) {
  act(() => { vi.advanceTimersByTime(200); });
  const open = heard();
  expect(server.mute || server.moderatorMuted, `${step}: what the others are shown`).toBe(!open);
  expect(shown().off, `${step}: the person's own controls`).toBe(!open);
  const pushToTalk = useSettingsStore.getState().voiceMode === 'push_to_talk';
  expect(store().pttActive, `${step}: the push-to-talk hold`).toBe(pushToTalk && open);
}

/** In a voice channel on `mic`, the server holding a session told `told`. */
function inVoiceChannel(told: { mute: boolean; deaf?: boolean }) {
  act(() => {
    useVoiceStore.setState({
      activeChannelId: 'ch-1',
      activeVoiceServerId: 'srv-1',
      dmCallConversationId: null,
      localStream: fakeStream('mic-a'),
      msProducers: new Map([[producer.id, producer as unknown as Producer]]),
    });
  });
  aa.state.mode = 'server';
  server.mute = told.mute;
  server.deaf = told.deaf ?? false;
}

/** In a direct call on `mic`, the server holding its place told `told`. */
function inDirectCall(told: { mute: boolean; deaf?: boolean }) {
  act(() => {
    useVoiceStore.setState({
      activeChannelId: null,
      dmCallConversationId: 'conv-1',
      localStream: fakeStream('mic-a'),
      msProducers: new Map(),
    });
  });
  aa.state.mode = 'dm';
  server.mute = told.mute;
  server.deaf = told.deaf ?? false;
}

/** A moderator's mute or its lift, told to this client with the deafen the
 *  server keeps for the member as it is. */
const moderatorMutes = (muted: boolean) => {
  server.moderatorMuted = muted;
  act(() => { store().updateUserState('ch-1', 'me', server.mute, server.deaf, muted, server.moderatorDeafened); });
};

/** A moderator's deafen (their mute with it) or its lift, applied as the
 *  server does and told to this client: the lift clears only the deafen. */
const moderatorDeafens = (deafened: boolean) => {
  server.moderatorDeafened = deafened;
  if (deafened) server.moderatorMuted = true;
  act(() => { store().updateUserState('ch-1', 'me', server.mute, server.deaf, server.moderatorMuted, deafened); });
};

/** The deafen the others are shown is the one the person's controls show. */
function expectDeafAgreement(step: string) {
  expect(server.deaf || server.moderatorDeafened, `${step}: the deafen the others are shown`).toBe(store().selfDeaf);
}

const switchDevice = async (deviceId: string) => {
  act(() => { (useSettingsStore.getState().setAudioInputDeviceId as (id: string) => void)(deviceId); });
  await flushAsync();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  aa.state.decider = 'audio-thread';
  aa.state.mode = null;
  e2e.ready = true;
  server.live = true;
  server.mute = true;
  server.deaf = false;
  server.moderatorMuted = false;
  server.moderatorDeafened = false;
  socket.emit.mockImplementation((event: string, ...args: unknown[]) => serverReceives(event, ...args));
  opens = [];
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async (constraints: { audio: { deviceId?: { exact: string } } }) => {
        const stream = fakeStream(constraints.audio.deviceId?.exact ?? 'default', true);
        opens.push(stream);
        return stream;
      }),
    },
  });
  useSettingsStore.setState({ voiceMode: 'push_to_talk', pushToTalkKey: 'Space', enableNoiseSuppression: true, audioInputDeviceId: 'mic-a' });
  producer = fakeMicProducer('mic-1');
  useVoiceStore.setState({
    localUserId: 'me',
    activeChannelId: null,
    activeVoiceServerId: null,
    dmCallConversationId: null,
    dmCallUsers: [],
    localStream: null,
    selfMute: false,
    selfDeaf: false,
    deafenedByModerator: false,
    pttActive: false,
    msProducers: new Map(),
    msSendTransport: null,
    peers: new Map(),
    remoteAudios: new Map(),
    channelUsers: new Map([['ch-1', [{ id: 'me', selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false } as never]]]),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root.render(<Probe />); });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  store().stopLatencyMeasurement();
  useVoiceStore.setState({ activeChannelId: null, dmCallConversationId: null, localStream: null, msProducers: new Map(), pttActive: false });
  vi.useRealTimers();
});

// ─── a mute or a deafen ends the hold ─────────────────────────────────────

describe('a mute or a deafen clicked while the key holds the microphone open ends the hold', () => {
  it('a mute: the hold ends, the controls show the mute flag', () => {
    inVoiceChannel({ mute: true });
    press();
    expect(store().pttActive).toBe(true);
    act(() => store().toggleMute());
    expect(micTrack()!.enabled).toBe(false);
    expect(store().pttActive).toBe(false);
    expect(shown()).toMatchObject({ off: true, manual: true });
  });

  it('a deafen: the hold ends too', () => {
    inVoiceChannel({ mute: true });
    press();
    act(() => store().toggleDeaf());
    expect(micTrack()!.enabled).toBe(false);
    expect(store().pttActive).toBe(false);
    expect(shown()).toMatchObject({ off: true, manual: true });
  });

  it('the key still down does nothing more: its repeats and its release stay taken, nothing reopens or is sent', () => {
    inVoiceChannel({ mute: true });
    expect(press()).toBe(true);
    act(() => store().toggleMute());
    const sent = socket.emit.mock.calls.length;
    const resumed = producer.resume.mock.calls.length;

    // Taken, so Space or Enter never presses the mute button just clicked
    expect(repeat()).toBe(true);
    expect(repeat()).toBe(true);
    expect(lift()).toBe(true);
    act(() => { vi.advanceTimersByTime(1_000); });

    expect(micTrack()!.enabled).toBe(false);
    expect(producer.resume).toHaveBeenCalledTimes(resumed);
    expect(socket.emit.mock.calls.length).toBe(sent);
    // The next press is a new hold: under the flag it opens the microphone
    expect(press()).toBe(true);
    expect(micTrack()!.enabled).toBe(true);
  });

  it('a device switched after the mute, with the key still down, goes live closed', async () => {
    inVoiceChannel({ mute: true });
    press();
    act(() => store().toggleMute());
    await switchDevice('mic-b');
    expect(store().localStream).toBe(opens.at(-1));
    expect(micTrack()!.enabled).toBe(false);
  });

  it('a direct call: the same', () => {
    inDirectCall({ mute: true });
    press();
    act(() => store().toggleMute());
    expect(store().pttActive).toBe(false);
    expect(shown()).toMatchObject({ off: true, manual: true });
  });
});

// ─── whatever else closes a microphone the key held open ──────────────────

describe('whatever else closes a microphone the key held open ends the hold', () => {
  it('a moderator\'s mute arriving while the key holds the microphone open under the flag', () => {
    inVoiceChannel({ mute: true });
    act(() => store().toggleMute());
    press();
    expect(micTrack()!.enabled).toBe(true);

    moderatorMutes(true);
    expect(micTrack()!.enabled).toBe(false);
    expect(producer.paused).toBe(true);
    expect(store().pttActive).toBe(false);
    expect(lastPause()).toBe(true);
    expect(shown()).toMatchObject({ off: true, manual: true });
  });

  it('a transport restart under the flag closes the raw track and ends the hold', () => {
    inVoiceChannel({ mute: true });
    act(() => store().toggleMute());
    press();
    act(() => { store().handleVoiceRejoin('ch-1', 'transport-gone'); });
    expect(micTrack()!.enabled).toBe(false);
    expect(store().pttActive).toBe(false);
    expect(shown()).toMatchObject({ off: true, manual: true });
  });

  it('a direct call\'s re-join after a reconnect closes the microphone under push-to-talk and ends the hold', async () => {
    inDirectCall({ mute: false });
    press();
    expect(micTrack()!.enabled).toBe(true);
    await act(async () => { await reconnectHandler(); });
    expect(micTrack()!.enabled).toBe(false);
    expect(store().pttActive).toBe(false);
    // Push-to-talk waiting for its key: the muted icon, not the manual mute
    expect(shown()).toMatchObject({ off: true, manual: false });
  });
});

// ─── the key under a moderator's mute ────────────────────────────────────

describe('the push-to-talk key under a moderator\'s mute', () => {
  it('is refused as the unmute click is: one notice a press, nothing opened or sent; the press, its repeats and its release are taken', () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    const sent = socket.emit.mock.calls.length;

    expect(press()).toBe(true);
    expect(repeat()).toBe(true);
    expect(repeat()).toBe(true);
    expect(repeat()).toBe(true);
    expect(lift()).toBe(true);
    expect(store().pttActive).toBe(false);
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith('voice.toasts.mutedByModerator');
    expect(micTrack()!.enabled).toBe(false);
    expect(producer.resume).not.toHaveBeenCalled();
    expect(socket.emit.mock.calls.length).toBe(sent);
    expectAgreement('a press under a moderator\'s mute');

    // Each press is refused with its notice
    press();
    lift();
    expect(toast.warning).toHaveBeenCalledTimes(2);
  });

  it('once the moderator lifts the mute, the key opens the microphone again', () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    moderatorMutes(false);
    expect(press()).toBe(true);
    expect(micTrack()!.enabled).toBe(true);
    expectAgreement('pressed after the moderator lifted the mute');
  });

  it('across a reconnect: a press before the re-join is answered is closed by the answer, a press after it is refused', async () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    await act(async () => { await reconnectHandler(); });

    // The reconnect forgot every row: the moderator's mute is not known here
    // until the server answers the re-join
    expect(press()).toBe(true);
    expect(micTrack()!.enabled).toBe(true);

    // The answer: the member's row with the mute the server keeps for them, then the update it sends them
    act(() => {
      store().addUserToChannel('ch-1', { id: 'me', selfMute: true, selfDeaf: false, serverMuted: true, serverDeafened: false } as never);
      store().updateUserState('ch-1', 'me', true, false, true, false);
    });
    expect(micTrack()!.enabled).toBe(false);
    expectAgreement('the re-join answered');

    // The press taken before the answer is released as taken; the next one is refused, taken and holds nothing
    expect(lift()).toBe(true);
    expect(press()).toBe(true);
    expect(store().pttActive).toBe(false);
    expect(micTrack()!.enabled).toBe(false);
    expectAgreement('a press after the answer');
    expect(lift()).toBe(true);
  });

  /**
   * A key event on the focused element, as a browser dispatches it, followed
   * by the browser's own activation of a focused button when the default was
   * not prevented: Enter presses it at the key's press and at every repeat,
   * Space at the release. The button here is the mute control: a press of it
   * is another refused un-mute, with another notice.
   */
  function keyOnFocused(type: 'keydown' | 'keyup', code: 'Space' | 'Enter', repeat = false) {
    const target = document.activeElement ?? document.body;
    const event = new KeyboardEvent(type, { code, key: code === 'Space' ? ' ' : 'Enter', repeat, cancelable: true, bubbles: true });
    act(() => { target.dispatchEvent(event); });
    const activates = code === 'Enter' ? type === 'keydown' : type === 'keyup';
    if (!event.defaultPrevented && activates && target instanceof HTMLButtonElement) act(() => { target.click(); });
  }

  it.each(['Space', 'Enter'] as const)('with %s bound and the mute button focused: the button is not pressed at the press, at a repeat or at the release', (code) => {
    act(() => { useSettingsStore.setState({ pushToTalkKey: code }); });
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    const button = document.createElement('button');
    const clicked = vi.fn(() => store().toggleMute());
    button.addEventListener('click', clicked);
    document.body.appendChild(button);
    button.focus();
    try {
      keyOnFocused('keydown', code);
      keyOnFocused('keydown', code, true);
      keyOnFocused('keydown', code, true);
      keyOnFocused('keyup', code);
      expect(clicked).not.toHaveBeenCalled();
      // One notice for the one press
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(store().pttActive).toBe(false);
      expect(micTrack()!.enabled).toBe(false);
      expectAgreement('a refused press on the focused mute button');
    } finally {
      button.remove();
    }
  });

  it('typed into a text field the key is a character there: left alone, and no notice', () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    try {
      expect(press()).toBe(false);
      expect(repeat()).toBe(false);
      expect(lift()).toBe(false);
      expect(toast.warning).not.toHaveBeenCalled();
    } finally {
      field.remove();
    }
  });

  it('a refused press let go while the window is away: the key is anyone\'s again', () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    expect(press()).toBe(true);
    act(() => { window.dispatchEvent(new Event('blur')); });
    expect(repeat()).toBe(false);
    expect(lift()).toBe(false);
  });

  it('a refused press held while the voice mode is switched away and back: the key is not left taken', () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    expect(press()).toBe(true);
    act(() => { useSettingsStore.setState({ voiceMode: 'voice_activity' }); });
    act(() => { useSettingsStore.setState({ voiceMode: 'push_to_talk' }); });
    // The key still down: its repeats and its release are anyone's
    expect(repeat()).toBe(false);
    expect(lift()).toBe(false);
    expect(store().pttActive).toBe(false);
    expect(micTrack()!.enabled).toBe(false);
    expectAgreement('the mode switched away and back');
  });

  it('behaviour pin: a refused press whose release never reached the page, then the lift: the next press opens the microphone and its release closes it', () => {
    // This pins what the person gets, not the clear of the refused press:
    // each press is judged afresh by the refusal check, so it passes with or
    // without that clear. The text-field test below is the one that holds it
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    expect(press()).toBe(true);
    // Its release never reached the page (and the window kept its focus)
    moderatorMutes(false);
    expect(press()).toBe(true);
    expect(store().pttActive).toBe(true);
    expect(micTrack()!.enabled).toBe(true);
    expectAgreement('a new press after the lift');
    expect(lift()).toBe(true);
    expectAgreement('released');
  });

  it('a refused press whose release never reached the page: a new press typed into a text field is a character there, with its repeats', () => {
    inVoiceChannel({ mute: true });
    moderatorMutes(true);
    expect(press()).toBe(true);
    // Its release never reached the page; the next press lands in a text
    // field, where a held key types at every repeat
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    try {
      expect(press()).toBe(false);
      expect(repeat()).toBe(false);
      expect(repeat()).toBe(false);
      expect(lift()).toBe(false);
      expect(toast.warning).toHaveBeenCalledTimes(1);
    } finally {
      field.remove();
    }
  });
});

// ─── a moderator's mute sets the flag, and the server is told ─────────────

describe('a moderator\'s mute sets the flag, and the server holds the self-mute with it', () => {
  it('voice activity: the flag set by the mute is sent, so lifting the moderator\'s mute leaves the member shown muted', () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    inVoiceChannel({ mute: false });
    act(() => { micTrack()!.enabled = true; });
    expectAgreement('in the call, open');

    moderatorMutes(true);
    expect(store().selfMute).toBe(true);
    expect(emitted()).toContainEqual(['voice:mute', true]);
    expectAgreement('muted by a moderator');

    moderatorMutes(false);
    expect(store().selfMute).toBe(true);
    expectAgreement('the moderator lifted it, the flag stays');

    act(() => store().toggleMute());
    expectAgreement('the member un-mutes');
  });

  it('a mute that does not concern the session held (another channel) sends nothing', () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    inVoiceChannel({ mute: false });
    act(() => { store().updateUserState('ch-other', 'me', false, false, true, false); });
    expect(emitted()).not.toContainEqual(['voice:mute', true]);
  });
});

// ─── a change of mode or key while the key is involved ────────────────────

describe('a switch of voice mode or of the push-to-talk key', () => {
  it('to voice activity while the key holds the microphone open with no flag: it stays open and the server is told so', () => {
    inVoiceChannel({ mute: true });
    press();
    act(() => { useSettingsStore.setState({ voiceMode: 'voice_activity' }); });
    expect(micTrack()!.enabled).toBe(true);
    expectAgreement('switched to voice activity');
  });

  it('to voice activity while the key holds the microphone open under the flag: it closes, detection pauses, the hold ends', () => {
    inVoiceChannel({ mute: true });
    act(() => store().toggleMute());
    press();
    expect(lastPause()).toBe(false);
    act(() => { useSettingsStore.setState({ voiceMode: 'voice_activity' }); });
    expect(micTrack()!.enabled).toBe(false);
    expect(lastPause()).toBe(true);
    expectAgreement('switched to voice activity under the flag');
  });

  it('to voice activity right after a release under the flag: the mute the release owed still reaches the server', () => {
    inDirectCall({ mute: true });
    act(() => store().toggleMute());
    press();
    expect(server.mute).toBe(false);
    lift();
    act(() => { vi.advanceTimersByTime(50); }); // inside the release's debounce
    act(() => { useSettingsStore.setState({ voiceMode: 'voice_activity' }); });
    expectAgreement('switched to voice activity inside the debounce');
  });

  it('to voice activity with the release\'s timer firing before the hook\'s clean-up: the mute it owed is not sent over the open microphone', () => {
    inVoiceChannel({ mute: true });
    press();
    lift();
    // One step: the switch, then the timer, before React runs the clean-up
    act(() => {
      useSettingsStore.setState({ voiceMode: 'voice_activity' });
      vi.advanceTimersByTime(200);
    });
    expect(micTrack()!.enabled).toBe(true);
    expect(emitted().at(-1)).toEqual(['voice:mute', false]);
    expectAgreement('switched to voice activity as the release\'s timer fired');
  });

  it('another key chosen right after a release: the mute the release owed is sent at once, not dropped', () => {
    inVoiceChannel({ mute: true });
    press();
    lift();
    act(() => { vi.advanceTimersByTime(50); });
    act(() => { useSettingsStore.setState({ pushToTalkKey: 'KeyV' }); });
    expect(server.mute).toBe(true);
    expectAgreement('another key');
  });
});

// ─── an un-mute under push-to-talk with the key up ───────────────────────

describe('an un-mute clicked under push-to-talk with the key up', () => {
  it('clears the flag only: the microphone stays closed and the server keeps the member muted', () => {
    inVoiceChannel({ mute: true });
    act(() => store().toggleMute());
    expectAgreement('muted');
    const resumed = producer.resume.mock.calls.length;

    act(() => store().toggleMute());
    expect(store().selfMute).toBe(false);
    expect(emitted()).not.toContainEqual(['voice:mute', false]);
    expect(producer.resume).toHaveBeenCalledTimes(resumed);
    // Push-to-talk waiting for its key: the muted icon, not the manual mute
    expect(shown()).toMatchObject({ off: true, manual: false, label: 'settings.audio.holdToTransmit' });
    expectAgreement('un-muted with the key up');
  });

  it('a direct call: the same', () => {
    inDirectCall({ mute: true });
    act(() => store().toggleMute());
    act(() => store().toggleMute());
    expect(emitted()).not.toContainEqual(['dm:voice:mute', false]);
    expectAgreement('un-muted with the key up');
  });

  it('outside push-to-talk the un-mute opens the microphone and tells the server, as always', () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    inVoiceChannel({ mute: true });
    act(() => { useVoiceStore.setState({ selfMute: true }); });
    act(() => store().toggleMute());
    expect(emitted()).toContainEqual(['voice:mute', false]);
    expect(micTrack()!.enabled).toBe(true);
  });
});

// ─── a direct call's deafen ──────────────────────────────────────────────

describe('a deafen in a direct call', () => {
  it('that closes an open microphone tells the server the mute first, then the deafen', () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    inDirectCall({ mute: false });
    act(() => { micTrack()!.enabled = true; });
    act(() => store().toggleDeaf());
    const calls = emitted();
    expect(calls.slice(-2)).toEqual([['dm:voice:mute', true], ['dm:voice:deaf', true]]);
    expectAgreement('deafened');
  });

  it('with push-to-talk\'s key up there is nothing to close: only the deafen is sent', () => {
    inDirectCall({ mute: true });
    act(() => store().toggleDeaf());
    expect(emitted()).toEqual([['dm:voice:deaf', true]]);
    expectAgreement('deafened with the key up');
  });
});

// ─── what a join was not there to receive ────────────────────────────────

/** The server answers the join: the session exists there from now on. */
const holdsTheSession = () => { server.live = true; };

/** The voice channel's answer: the transports are made, then nothing more. */
function transportsMadeThenNothing() {
  vi.mocked(Device).mockImplementation(function device() {
    return { load: () => new Promise(() => {}) };
  } as never);
}

async function joinVoiceChannel() {
  await act(async () => { await store().joinChannel('ch-1', 'srv-1', { secure: false }); });
  server.live = false; // the server is still preparing the session
}

const transportCreated = () => act(() => {
  void store().handleTransportCreated({ routerRtpCapabilities: {}, sendTransport: {}, recvTransport: {} } as never);
});

/** The join's answer: the server tells this client the moderator's mute
 *  or deafen it re-applied, then the transports arrive. */
function joinAnswered(channelId = 'ch-1') {
  holdsTheSession();
  if (server.moderatorMuted || server.moderatorDeafened) {
    act(() => { store().updateUserState(channelId, 'me', server.mute, server.deaf, server.moderatorMuted, server.moderatorDeafened); });
  }
  transportCreated();
}

/** Another member's audio, made as a consumer makes it: muted while deafened. */
function otherMemberHeard() {
  const audio = { muted: store().selfDeaf, pause: vi.fn(), remove: vi.fn(), srcObject: null };
  act(() => { useVoiceStore.setState({ remoteAudios: new Map([['peer-1', audio as unknown as HTMLAudioElement]]) }); });
  return audio;
}

describe('a mute, a deafen or a key press sent before the server holds the session', () => {
  beforeEach(() => {
    transportsMadeThenNothing();
  });

  it('a voice channel: a key pressed meanwhile is told again once the session exists', async () => {
    await joinVoiceChannel();
    expect(server.mute).toBe(true);
    press();
    expect(micTrack()!.enabled).toBe(true);
    expect(server.mute).toBe(true); // dropped: no session yet

    holdsTheSession();
    transportCreated();
    expect(server.mute).toBe(false);
  });

  it('a voice channel: a mute clicked meanwhile is told again', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    await joinVoiceChannel();
    expect(server.mute).toBe(false);
    act(() => store().toggleMute());

    holdsTheSession();
    transportCreated();
    expect(server.mute).toBe(true);
  });

  it('a voice channel: nothing changed, nothing more is sent; a repeated answer repeats the true state and nothing else', async () => {
    await joinVoiceChannel();
    holdsTheSession();
    const sent = socket.emit.mock.calls.length;
    transportCreated();
    const after = socket.emit.mock.calls.slice(sent).map(([event]) => event);
    expect(after).not.toContain('voice:mute');
    expect(after).not.toContain('voice:deaf');

    // Another answer is compared with the latest join again: the key pressed
    // since is told once more, and nothing else is sent
    press();
    const pressed = socket.emit.mock.calls.length;
    transportCreated();
    expect(socket.emit.mock.calls.slice(pressed).map((call) => call.slice(0, 2)).filter(([event]) => event === 'voice:mute' || event === 'voice:deaf'))
      .toEqual([['voice:mute', false]]);
    expect(server.mute).toBe(false);
  });

  it('a voice channel: two joins before the first answer (a transport restart, then the server\'s voice:rejoin) that state different things: each answer is compared with the latest join', async () => {
    await joinVoiceChannel();
    holdsTheSession();
    transportCreated();
    const joinsStatedMuted = () => socket.emit.mock.calls
      .filter(([event]) => event === 'voice:join')
      .map((call) => (call[2] as { selfMute: boolean }).selfMute);
    const stateSentSince = (count: number) => socket.emit.mock.calls.slice(count)
      .map((call) => call.slice(0, 2))
      .filter(([event]) => event === 'voice:mute' || event === 'voice:deaf');

    // Both joins go out before either is answered: the first states the key
    // up, the key is pressed, the second states the microphone open
    act(() => { store().handleVoiceRejoin('ch-1'); });
    server.live = false;
    press();
    expect(micTrack()!.enabled).toBe(true);
    act(() => { store().handleVoiceRejoin('ch-1'); });
    expect(joinsStatedMuted().slice(-2)).toEqual([true, false]);

    // The first join's answer, for the session the server wrote from that
    // join (muted): the microphone is as the latest join states it, so
    // nothing is sent; the second join's session replaces this one
    server.mute = true;
    holdsTheSession();
    let sent = socket.emit.mock.calls.length;
    transportCreated();
    expect(stateSentSince(sent)).toEqual([]);

    // The key let go while the server replaces that session with the second
    // join's, which it writes from what that join stated (the microphone open)
    server.live = false;
    lift();
    act(() => { vi.advanceTimersByTime(200); });
    expect(micTrack()!.enabled).toBe(false);
    server.mute = false;
    holdsTheSession();

    // The second join's answer: the microphone closed since that join is told
    sent = socket.emit.mock.calls.length;
    transportCreated();
    expect(stateSentSince(sent)).toEqual([['voice:mute', true]]);
    expect(server.mute).toBe(true);
    expectAgreement('the second join answered');
  });

  it('a voice channel: a moderator\'s mute the server keeps for the member is what it holds, and nothing more is sent', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    await joinVoiceChannel();
    expect(server.mute).toBe(false);
    holdsTheSession();
    // The join's answer: the server re-applied the mute it keeps (the
    // self-mute with it) and tells this client, which sets its flag
    server.mute = true;
    moderatorMutes(true);
    expect(store().selfMute).toBe(true);
    const sent = socket.emit.mock.calls.length;

    transportCreated();
    const after = socket.emit.mock.calls.slice(sent).map(([event]) => event);
    expect(after).not.toContain('voice:mute');
    expect(after).not.toContain('voice:deaf');
    expectAgreement('joined under a moderator\'s mute');
  });

  it('a voice channel: a moderator\'s deafen the server keeps for the member is what it holds, and nothing more is sent', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    await joinVoiceChannel();
    expect(server).toMatchObject({ mute: false, deaf: false });
    holdsTheSession();
    // The join's answer: the server re-applied the deafen it keeps (its
    // mute, the self-mute and the self-deafen with it) and tells this client,
    // which sets both flags
    Object.assign(server, { mute: true, deaf: true, moderatorMuted: true });
    act(() => { store().updateUserState('ch-1', 'me', true, true, true, true); });
    expect(store()).toMatchObject({ selfMute: true, selfDeaf: true });
    const sent = socket.emit.mock.calls.length;

    transportCreated();
    const after = socket.emit.mock.calls.slice(sent).map(([event]) => event);
    expect(after).not.toContain('voice:mute');
    expect(after).not.toContain('voice:deaf');
    expectAgreement('joined under a moderator\'s deafen');
  });

  it('a voice channel: a moderator\'s deafen without their mute in the answer still counts the self-mute the join re-applied with it', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    // The deafen the server keeps for the member, and the mute it brought
    Object.assign(server, { moderatorMuted: true, moderatorDeafened: true });
    await joinVoiceChannel();
    // The join stated the microphone open; the server re-applied the deafen,
    // the self-mute and the self-deafen with it
    expect(server).toMatchObject({ mute: true, deaf: true });
    holdsTheSession();
    // A moderator lifts the mute and keeps the deafen after the re-apply and
    // before the answer: the row the answer comes with is deafened, not muted
    server.moderatorMuted = false;
    act(() => { store().updateUserState('ch-1', 'me', server.mute, server.deaf, false, true); });
    expect(store()).toMatchObject({ selfMute: false, selfDeaf: true });
    const sent = socket.emit.mock.calls.length;

    transportCreated();
    // The self-mute the server holds is told to end; the deafen it holds is
    // the one the controls show, so it is not sent
    expect(socket.emit.mock.calls.slice(sent).map((call) => call.slice(0, 2))
      .filter(([event]) => event === 'voice:mute' || event === 'voice:deaf')).toEqual([['voice:mute', false]]);
    expect(server).toMatchObject({ mute: false, deaf: true });
    expect(shown().off).toBe(false);
    expectDeafAgreement('answered deafened, not muted');
  });

  it('a voice channel: a deafen, then the key pressed, while the join is answered: heard, shown deafened and not muted', async () => {
    await joinVoiceChannel();
    act(() => store().toggleDeaf());
    press();
    expect(micTrack()!.enabled).toBe(true);

    holdsTheSession();
    transportCreated();
    expect(server).toMatchObject({ mute: false, deaf: true });
    expect(store()).toMatchObject({ pttActive: true, selfDeaf: true });
    expect(shown()).toMatchObject({ off: false });
  });

  it('a voice channel: the same after a join that stated the microphone open (a restart taken with the key held): the deafen counts as a mute there too', async () => {
    await joinVoiceChannel();
    holdsTheSession();
    transportCreated();
    press();
    // The restart's join states what the key does: the microphone open
    act(() => { store().handleVoiceRejoin('ch-1'); });
    expect(server).toMatchObject({ mute: false, deaf: false });
    server.live = false;

    act(() => store().toggleDeaf()); // closes the microphone, ends the hold
    lift();
    press(); // the key under the flag: heard, deafened
    expect(micTrack()!.enabled).toBe(true);

    holdsTheSession();
    transportCreated();
    // The deafen muted the session on the server, and the open microphone is told after it
    expect(server).toMatchObject({ mute: false, deaf: true });
    expect(store()).toMatchObject({ pttActive: true, selfDeaf: true });
    expect(shown()).toMatchObject({ off: false });
  });

  it('a direct call: a key pressed meanwhile is told again when the call confirms the place, with the ring', async () => {
    await act(async () => { await store().joinDMCall('conv-1'); });
    server.live = false;
    expect(server.mute).toBe(true);
    press();

    holdsTheSession();
    act(() => store().addDMCallUser({ id: 'me', selfMute: true, selfDeaf: false } as never));
    expect(server.mute).toBe(false);
    expect(aa.resendSpeaking).toHaveBeenCalled();
  });

  it('a direct call: a deafen clicked meanwhile is told again, with its mute', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    await act(async () => { await store().joinDMCall('conv-1'); });
    server.live = false;
    act(() => store().toggleDeaf());

    holdsTheSession();
    act(() => store().addDMCallUser({ id: 'me', selfMute: false, selfDeaf: false } as never));
    expect(server).toMatchObject({ mute: true, deaf: true });

    // The place listed again (a rebind's answer) is compared with the latest
    // join again: the true state is told once more, and nothing else is sent
    const sent = socket.emit.mock.calls.length;
    act(() => store().addDMCallUser({ id: 'me', selfMute: true, selfDeaf: true } as never));
    expect(socket.emit.mock.calls.slice(sent).map((call) => call.slice(0, 2))).toEqual([['dm:voice:mute', true], ['dm:voice:deaf', true]]);
    expect(server).toMatchObject({ mute: true, deaf: true });
  });

  it('a direct call: an answer that arrives after its call ended, while another call to the same person is set up, sends nothing', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    await act(async () => { await store().joinDMCall('conv-1'); }); // states the microphone open
    act(() => store().leaveDMCall());
    act(() => store().toggleMute()); // the flag, set between the two calls
    // The second call waits for encryption to start before its join goes out
    e2e.ready = false;
    let joined!: Promise<void>;
    act(() => { joined = store().joinDMCall('conv-1'); });
    await flushAsync();
    expect(store().dmCallConversationId).toBe('conv-1');
    const sent = socket.emit.mock.calls.length;

    // The first call's own place, confirmed late
    act(() => store().addDMCallUser({ id: 'me', selfMute: false, selfDeaf: false } as never));
    expect(socket.emit.mock.calls.length).toBe(sent);

    e2e.ready = true;
    await act(async () => { vi.advanceTimersByTime(10_000); await joined; });
    // The second call's own join goes out, and states the flag
    expect(socket.emit.mock.calls.slice(sent).map(([event]) => event)).toContain('dm:voice:join');
    expect(server.mute).toBe(true);
  });

  it('an answer of one kind of call never tells what a join of the other kind stated', async () => {
    await joinVoiceChannel(); // states the key up, not deafened
    // A direct call's place confirmed in the same session, the store's call
    // fields set directly: every path of the app that changes the kind of
    // call also moves the session, which the check of the session covers
    act(() => { useVoiceStore.setState({ activeChannelId: null, dmCallConversationId: 'conv-1', selfDeaf: true }); });
    const sent = socket.emit.mock.calls.length;
    act(() => store().addDMCallUser({ id: 'me', selfMute: true, selfDeaf: true } as never));
    expect(socket.emit.mock.calls.length).toBe(sent);
  });
});

// ─── a moderator's deafen lifted ─────────────────────────────────────────

describe('a moderator\'s deafen lifted: the server is told the self-deafen ends, the mute stays', () => {
  beforeEach(() => {
    transportsMadeThenNothing();
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
  });

  it('after a join under the deafen: the server ends not deafened and still muted, as the controls show', async () => {
    // The deafen the server keeps for the member, and the mute it brought
    Object.assign(server, { moderatorMuted: true, moderatorDeafened: true });
    await joinVoiceChannel();
    // The join stated the member hearing; the server re-applied the deafen
    expect(server).toMatchObject({ mute: true, deaf: true });
    joinAnswered();
    expect(store()).toMatchObject({ selfMute: true, selfDeaf: true });
    expectDeafAgreement('joined under the deafen');
    expectAgreement('joined under the deafen');
    const sent = socket.emit.mock.calls.length;

    moderatorDeafens(false);
    expect(socket.emit.mock.calls.slice(sent).map((call) => call.slice(0, 2))).toEqual([['voice:deaf', false]]);
    expect(server).toMatchObject({ deaf: false, mute: true, moderatorMuted: true });
    expect(store()).toMatchObject({ selfDeaf: false, selfMute: true });
    expectDeafAgreement('the deafen lifted');
    expectAgreement('the deafen lifted');
  });

  it('after a transport restart under a deafen given mid-session: the same', async () => {
    await joinVoiceChannel();
    joinAnswered();
    expect(server).toMatchObject({ mute: false, deaf: false });

    moderatorDeafens(true);
    // This client told its mute; the deafen is the moderator's alone
    expect(server).toMatchObject({ mute: true, deaf: false });
    expect(store()).toMatchObject({ selfMute: true, selfDeaf: true });
    expectDeafAgreement('deafened by a moderator');

    // The restart's join states the deafen the controls show
    act(() => { store().handleVoiceRejoin('ch-1'); });
    expect(server).toMatchObject({ mute: true, deaf: true });
    server.live = false;
    joinAnswered();
    expectDeafAgreement('restarted under the deafen');

    moderatorDeafens(false);
    expect(server).toMatchObject({ deaf: false, mute: true, moderatorMuted: true });
    expect(store()).toMatchObject({ selfDeaf: false, selfMute: true });
    expectDeafAgreement('the deafen lifted');
    expectAgreement('the deafen lifted');
  });

  it('a deafen given and lifted mid-session still ends agreed', async () => {
    await joinVoiceChannel();
    joinAnswered();

    moderatorDeafens(true);
    expectDeafAgreement('deafened by a moderator');
    expectAgreement('deafened by a moderator');

    moderatorDeafens(false);
    expect(server).toMatchObject({ deaf: false, mute: true, moderatorMuted: true });
    expect(store()).toMatchObject({ selfDeaf: false, selfMute: true });
    expectDeafAgreement('the deafen lifted');
    expectAgreement('the deafen lifted');
  });

  it('a lift that does not concern the session held (another channel) sends nothing and gives no hearing back', () => {
    inVoiceChannel({ mute: false });
    const audio = otherMemberHeard();
    // Deafened by a moderator in the channel held
    moderatorDeafens(true);
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });
    // This client also lists itself deafened in another channel
    act(() => {
      useVoiceStore.setState({
        channelUsers: new Map([
          ...store().channelUsers,
          ['ch-other', [{ id: 'me', selfMute: true, selfDeaf: true, serverMuted: true, serverDeafened: true } as never]],
        ]),
      });
    });
    const sent = socket.emit.mock.calls.length;
    act(() => { store().updateUserState('ch-other', 'me', true, true, true, false); });
    expect(socket.emit.mock.calls.slice(sent).map((call) => call.slice(0, 2))).not.toContainEqual(['voice:deaf', false]);
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });
    expect(audio.muted).toBe(true);
  });
});

// ─── the person's own deafen under a moderator's ─────────────────────────

describe('a person\'s own deafen survives a moderator\'s deafen and its lift', () => {
  beforeEach(() => {
    transportsMadeThenNothing();
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
  });

  const deafSentSince = (count: number) => socket.emit.mock.calls.slice(count)
    .map((call) => call.slice(0, 2))
    .filter(([event]) => event === 'voice:deaf');

  /** Still deafened by their own choice: the controls, the other members'
   *  audio and the server agree. */
  function expectOwnDeafenKept(step: string, audio: { muted: boolean }) {
    expect(store().selfDeaf, `${step}: the person's own controls`).toBe(true);
    expect(audio.muted, `${step}: the other members' audio`).toBe(true);
    expect(server.deaf, `${step}: the self-deafen the server holds`).toBe(true);
    expectDeafAgreement(step);
  }

  it('deafened by their own choice, then by a moderator: the lift leaves them deafened everywhere and sends nothing', async () => {
    await joinVoiceChannel();
    joinAnswered();
    const audio = otherMemberHeard();
    act(() => store().toggleDeaf());
    expect(audio.muted).toBe(true);
    expect(server).toMatchObject({ deaf: true, mute: true });

    moderatorDeafens(true);
    expect(store().deafenedByModerator).toBe(false);
    expectOwnDeafenKept('deafened by a moderator as well', audio);

    const sent = socket.emit.mock.calls.length;
    moderatorDeafens(false);
    expect(deafSentSince(sent)).toEqual([]);
    expectOwnDeafenKept('the moderator\'s deafen lifted', audio);
  });

  it('the same with a transport restart between the moderator\'s deafen and the lift', async () => {
    await joinVoiceChannel();
    joinAnswered();
    act(() => store().toggleDeaf());
    moderatorDeafens(true);

    // The restart's join states the person's own deafen, and the server
    // re-applies the moderator's with it
    act(() => { store().handleVoiceRejoin('ch-1'); });
    expect(server).toMatchObject({ mute: true, deaf: true });
    server.live = false;
    joinAnswered();
    const audio = otherMemberHeard();
    expectOwnDeafenKept('restarted under both deafens', audio);

    const sent = socket.emit.mock.calls.length;
    moderatorDeafens(false);
    expect(deafSentSince(sent)).toEqual([]);
    expectOwnDeafenKept('the moderator\'s deafen lifted', audio);
  });

  it('deafened before joining a channel where a moderator\'s deafen is kept: that deafen is their own, and stays after the lift', async () => {
    act(() => store().toggleDeaf()); // outside a call: only their own state
    Object.assign(server, { moderatorMuted: true, moderatorDeafened: true });
    await joinVoiceChannel();
    expect(socket.emit.mock.calls.filter(([event]) => event === 'voice:join').at(-1)?.[2]).toMatchObject({ selfDeaf: true });
    joinAnswered();
    expect(store().deafenedByModerator).toBe(false);
    const audio = otherMemberHeard();

    const sent = socket.emit.mock.calls.length;
    moderatorDeafens(false);
    expect(deafSentSince(sent)).toEqual([]);
    expectOwnDeafenKept('the moderator\'s deafen lifted', audio);
  });

  it('joined hearing under a moderator\'s deafen: that deafen is the moderator\'s, and the lift gives the hearing back and tells the server', async () => {
    // The deafen the server keeps; its re-apply brings the moderator's mute
    server.moderatorDeafened = true;
    await joinVoiceChannel();
    expect(socket.emit.mock.calls.filter(([event]) => event === 'voice:join').at(-1)?.[2]).toMatchObject({ selfDeaf: false });
    expect(server).toMatchObject({ mute: true, deaf: true, moderatorMuted: true });
    joinAnswered();
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });
    const audio = otherMemberHeard();
    expect(audio.muted).toBe(true);

    const sent = socket.emit.mock.calls.length;
    moderatorDeafens(false);
    expect(deafSentSince(sent)).toEqual([['voice:deaf', false]]);
    expect(store()).toMatchObject({ selfDeaf: false, deafenedByModerator: false, selfMute: true });
    expect(audio.muted).toBe(false);
    expect(server).toMatchObject({ deaf: false, mute: true, moderatorMuted: true });
    expectDeafAgreement('the deafen lifted');
    expectAgreement('the deafen lifted');
  });

  it('a moderator\'s deafen is not saved as the person\'s own preference', async () => {
    localStorage.removeItem('voxium_voice_prefs');
    await joinVoiceChannel();
    joinAnswered();
    moderatorDeafens(true);
    // The moderator lifts the mute and keeps the deafen; the person un-mutes
    const sent = socket.emit.mock.calls.length;
    moderatorMutes(false);
    expect(deafSentSince(sent)).toEqual([]);
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });
    act(() => store().toggleMute());
    expect(store()).toMatchObject({ selfMute: false, selfDeaf: true });
    expect(JSON.parse(localStorage.getItem('voxium_voice_prefs') ?? '{}')).toEqual({ selfMute: false, selfDeaf: false });
  });

  it('a moderator\'s deafen ends with the session: leaving gives the hearing back, the next channel is joined hearing, and a stray lift there changes nothing', async () => {
    await joinVoiceChannel();
    joinAnswered();
    moderatorDeafens(true);
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });

    act(() => store().leaveChannel());
    expect(store()).toMatchObject({ activeChannelId: null, selfDeaf: false, deafenedByModerator: false });

    // Another channel, where no deafen is kept for the member
    Object.assign(server, { moderatorMuted: false, moderatorDeafened: false });
    await act(async () => { await store().joinChannel('ch-2', 'srv-1', { secure: false }); });
    expect(socket.emit.mock.calls.filter(([event]) => event === 'voice:join').at(-1)?.slice(1)).toEqual(['ch-2', expect.objectContaining({ selfDeaf: false })]);
    joinAnswered('ch-2');
    const audio = otherMemberHeard();
    expect(audio.muted).toBe(false);

    // A lift arriving there for a row this client still lists deafened
    act(() => {
      useVoiceStore.setState({
        channelUsers: new Map([['ch-2', [{ id: 'me', selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: true } as never]]]),
      });
    });
    const sent = socket.emit.mock.calls.length;
    act(() => { store().updateUserState('ch-2', 'me', server.mute, server.deaf, false, false); });
    expect(deafSentSince(sent)).toEqual([]);
    expect(store()).toMatchObject({ selfDeaf: false, deafenedByModerator: false });
    expect(audio.muted).toBe(false);
  });

  it('a moderator\'s deafen ends with the session on a direct switch too: the next channel is joined hearing', async () => {
    await joinVoiceChannel();
    joinAnswered();
    moderatorDeafens(true);
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });

    // Another channel joined straight from this one, with no leave first
    Object.assign(server, { moderatorMuted: false, moderatorDeafened: false });
    await act(async () => { await store().joinChannel('ch-2', 'srv-1', { secure: false }); });
    expect(socket.emit.mock.calls.filter(([event]) => event === 'voice:join').at(-1)?.slice(1)).toEqual(['ch-2', expect.objectContaining({ selfDeaf: false })]);
    expect(store()).toMatchObject({ activeChannelId: 'ch-2', selfDeaf: false, deafenedByModerator: false });
  });

  it('the person\'s own deafen toggle makes the deafen theirs, even after a lift this client never received', async () => {
    await joinVoiceChannel();
    joinAnswered();
    moderatorDeafens(true);
    // The moderator lifts the deafen and the row comes back in a list (a
    // replay), not as the lift's event: this client never applies the lift
    server.moderatorDeafened = false;
    act(() => {
      useVoiceStore.setState({
        channelUsers: new Map([['ch-1', [{ id: 'me', selfMute: true, selfDeaf: true, serverMuted: true, serverDeafened: false } as never]]]),
      });
    });
    expect(store()).toMatchObject({ selfDeaf: true, deafenedByModerator: true });

    // Un-deafened, then deafened again, by the person
    act(() => store().toggleDeaf());
    act(() => store().toggleDeaf());
    const audio = otherMemberHeard();
    expect(server.deaf).toBe(true);

    // A moderator's deafen and its lift leave that deafen alone
    moderatorDeafens(true);
    const sent = socket.emit.mock.calls.length;
    moderatorDeafens(false);
    expect(deafSentSince(sent)).toEqual([]);
    expectOwnDeafenKept('the moderator\'s deafen lifted', audio);
  });

  it('a moderator\'s deafen about another channel changes nothing here', () => {
    inVoiceChannel({ mute: false });
    const audio = otherMemberHeard();
    act(() => {
      useVoiceStore.setState({
        channelUsers: new Map([
          ['ch-1', [{ id: 'me', selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false } as never]],
          ['ch-other', [{ id: 'me', selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false } as never]],
        ]),
      });
    });
    act(() => { store().updateUserState('ch-other', 'me', false, false, true, true); });
    expect(store()).toMatchObject({ selfDeaf: false, deafenedByModerator: false });
    expect(audio.muted).toBe(false);
  });
});

// ─── a mute clicked while the join opens the microphone ──────────────────

describe('a mute clicked while a join opens the microphone and its pipeline', () => {
  function holdPipeline() {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => { resolve = r; });
    aa.applyNoiseSuppression.mockImplementationOnce(async (stream: MediaStream) => { await gate; return stream; });
    return () => resolve();
  }

  it('a voice channel starts muted, and the join says so', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    const open = holdPipeline();
    let joined!: Promise<void>;
    act(() => { joined = store().joinChannel('ch-1', 'srv-1', { secure: false }); });
    await flushAsync();
    expect(aa.applyNoiseSuppression).toHaveBeenCalled();
    act(() => store().toggleMute());
    open();
    await act(async () => { await joined; });

    expect(store().selfMute).toBe(true);
    expect(micTrack()!.enabled).toBe(false);
    expect(server.mute).toBe(true);
    expect(shown()).toMatchObject({ off: true, manual: true });
  });

  it('a direct call: the same', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    const open = holdPipeline();
    let joined!: Promise<void>;
    act(() => { joined = store().joinDMCall('conv-1'); });
    await flushAsync();
    expect(aa.applyNoiseSuppression).toHaveBeenCalled();
    act(() => store().toggleMute());
    open();
    await act(async () => { await joined; });

    expect(store().selfMute).toBe(true);
    expect(micTrack()!.enabled).toBe(false);
    expect(server.mute).toBe(true);
  });

  it('a deafen clicked meanwhile: the join states it deafened and muted, and the microphone is closed', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    const open = holdPipeline();
    let joined!: Promise<void>;
    act(() => { joined = store().joinChannel('ch-1', 'srv-1', { secure: false }); });
    await flushAsync();
    act(() => store().toggleDeaf());
    open();
    await act(async () => { await joined; });

    expect(store()).toMatchObject({ selfMute: true, selfDeaf: true });
    expect(micTrack()!.enabled).toBe(false);
    expect(server).toMatchObject({ mute: true, deaf: true });
  });

  it('push-to-talk chosen meanwhile: the join states the key up and the microphone is closed', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    const open = holdPipeline();
    let joined!: Promise<void>;
    act(() => { joined = store().joinDMCall('conv-1'); });
    await flushAsync();
    act(() => { useSettingsStore.setState({ voiceMode: 'push_to_talk' }); });
    open();
    await act(async () => { await joined; });

    expect(micTrack()!.enabled).toBe(false);
    expect(server.mute).toBe(true);
    expectAgreement('joined under push-to-talk');
  });

  it('nothing clicked: the join is the ordinary one', async () => {
    useSettingsStore.setState({ voiceMode: 'voice_activity' });
    await act(async () => { await store().joinChannel('ch-1', 'srv-1', { secure: false }); });
    expect(store().selfMute).toBe(false);
    expect(micTrack()!.enabled).toBe(true);
    expect(server.mute).toBe(false);
  });
});

// ─── The two invariants, walked ─────────────────────────────────────────────

describe('the microphone, the controls and the server agree after every step', () => {
  it('a voice channel under push-to-talk', async () => {
    inVoiceChannel({ mute: true });
    expectAgreement('joined, key up');
    press();
    expectAgreement('key pressed');
    act(() => store().toggleMute());
    expectAgreement('mute clicked while held');
    repeat();
    repeat();
    expectAgreement('repeats');
    lift();
    expectAgreement('released');
    press();
    expectAgreement('pressed under the flag');
    act(() => store().toggleDeaf());
    expectAgreement('deafened while held');
    lift();
    press();
    expectAgreement('pressed while deafened');
    lift();
    expectAgreement('released while deafened');
    act(() => store().toggleDeaf());
    expectAgreement('un-deafened');
    act(() => store().toggleMute());
    expectAgreement('un-muted with the key up');
    press();
    expectAgreement('pressed');
    await switchDevice('mic-b');
    expectAgreement('device switched while held');
    act(() => store().toggleMute());
    expectAgreement('muted while held on the new device');
    await switchDevice('mic-c');
    expectAgreement('device switched after the mute, key still down');
    lift();
    act(() => store().toggleMute());
    expectAgreement('un-muted, key up');
    press();
    moderatorMutes(true);
    expectAgreement('a moderator\'s mute while held');
    lift();
    moderatorMutes(false);
    expectAgreement('the moderator lifted it');
    act(() => store().toggleMute());
    expectAgreement('un-muted after the moderator');
    press();
    expectAgreement('pressed again');
    act(() => { useSettingsStore.setState({ voiceMode: 'voice_activity' }); });
    expectAgreement('switched to voice activity while held');
    act(() => store().toggleMute());
    expectAgreement('muted under voice activity');
    act(() => { useSettingsStore.setState({ voiceMode: 'push_to_talk' }); });
    expectAgreement('back to push-to-talk');
  });

  it('a direct call under push-to-talk', async () => {
    inDirectCall({ mute: true });
    expectAgreement('in the call, key up');
    press();
    expectAgreement('key pressed');
    act(() => store().toggleDeaf());
    expectAgreement('deafened while held');
    repeat();
    lift();
    expectAgreement('released after the deafen');
    press();
    expectAgreement('pressed while deafened');
    lift();
    act(() => store().toggleDeaf());
    expectAgreement('un-deafened');
    act(() => store().toggleMute());
    expectAgreement('un-muted with the key up');
    press();
    await switchDevice('mic-b');
    expectAgreement('device switched while held');
    act(() => store().toggleMute());
    expectAgreement('muted while held');
    lift();
    press();
    expectAgreement('pressed under the flag');
    lift();
    act(() => { vi.advanceTimersByTime(50); });
    act(() => { useSettingsStore.setState({ voiceMode: 'voice_activity' }); });
    expectAgreement('voice activity right after a release, under the flag');
    act(() => store().toggleMute());
    expectAgreement('un-muted under voice activity');
    act(() => store().toggleDeaf());
    expectAgreement('deafened under voice activity');
    act(() => store().toggleDeaf());
    act(() => store().toggleMute());
    expectAgreement('un-deafened and un-muted');
    act(() => { useSettingsStore.setState({ voiceMode: 'push_to_talk' }); });
    expectAgreement('back to push-to-talk');
  });
});
