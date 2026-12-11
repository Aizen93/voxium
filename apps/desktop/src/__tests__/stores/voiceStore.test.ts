import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock all external dependencies before importing the store ───────────────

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

const whiteboardMock = vi.hoisted(() => ({ createWhiteboardStream: vi.fn() }));
vi.mock('../../utils/whiteboard', () => ({
  ...whiteboardMock,
  WHITEBOARD_WIDTH: 1920,
  WHITEBOARD_HEIGHT: 1080,
  WHITEBOARD_FPS: 5,
}));

// callCrypto is dynamically imported by voiceStore's send/receive chains —
// vi.mock intercepts dynamic imports too. Default behavior (set in beforeEach):
// encrypt tags the signal into a fake envelope, decrypt passes payloads through
// verbatim, so tests drive the WebRTC layer with plain signal objects.
const cc = vi.hoisted(() => {
  class CallSecurityError extends Error {
    constructor(
      readonly kind: 'legacy-signal' | 'binding-mismatch' | 'peer-not-e2e',
      message: string,
    ) {
      super(message);
      this.name = 'CallSecurityError';
    }
  }
  class E2EIdentityChangedError extends Error {
    constructor(readonly peerUserId: string) {
      super(`identity changed for ${peerUserId}`);
      this.name = 'E2EIdentityChangedError';
    }
  }
  return {
    CallSecurityError,
    E2EIdentityChangedError,
    beginCallSignaling: vi.fn(),
    endCallSignaling: vi.fn(),
    getCallPeerDevice: vi.fn(),
    encryptCallSignal: vi.fn(),
    decryptCallSignal: vi.fn(),
  };
});
vi.mock('../../services/e2e/callCrypto', () => cc);
// Mutable: the read-only refusal of joinDMCall reads the loaded conversations
const dmEnv = vi.hoisted(() => ({
  conversations: [] as Array<Record<string, unknown>>,
  // the removals of this session (dmStore.removedAt / removalSeq)
  removalSeq: 0,
  removedAt: {} as Record<string, number>,
}));
vi.mock('../../stores/dmStore', () => ({
  useDMStore: { getState: () => ({ conversations: dmEnv.conversations, removalSeq: dmEnv.removalSeq, removedAt: dmEnv.removedAt }) },
  // the real rule (dmStore.ts), on this mock's state
  wasRemovedSince: (conversationId: string, mark: number) => (dmEnv.removedAt[conversationId] ?? -1) > mark,
}));

// The secure-voice keying module, reached by dynamic import from the store:
// the re-announcement gate in addUserToChannel decides whether a peer is
// keyed again, and these tests pin it
const svk = vi.hoisted(() => ({
  isSecureVoiceSupported: vi.fn(() => true),
  beginSecureVoiceSession: vi.fn(async (_channelId: string) => ({
    frames: { onFatal: vi.fn() },
    deviceId: 'device-me000001',
    epoch: 'epochME000001',
  })),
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

// joinChannel resolves the channel record (the `secure` flag decides the join
// shape and an unresolvable channel fails closed) — give it the test channels.
vi.mock('../../stores/serverStore', () => ({
  useServerStore: {
    getState: () => ({
      channels: [
        { id: 'ch-race', type: 'voice', secure: false },
        { id: 'ch-ok', type: 'voice', secure: false },
      ],
    }),
  },
}));

// The E2E environment joinDMCall consults for our own call device (all
// reached via dynamic imports). Mutable so tests can simulate init-in-flight
// and unavailable-device states.
const e2eEnv = vi.hoisted(() => ({
  deviceId: 'device-me000001' as string | null,
  ready: true,
  error: null as string | null,
  // what stopped the last failed start (e2eStore): a vault a newer version wrote
  startFailureKind: null as 'vault-newer' | null,
  // runs when the store reads that kind for a toast's words (a newer join or call landing meanwhile)
  onKindRead: null as null | (() => void),
  initialize: vi.fn(async (_userId: string) => {}),
  subscribers: [] as Array<(s: { ready: boolean; error: string | null }) => void>,
}));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'me' } }) },
}));
vi.mock('../../services/e2e/e2eService', () => ({
  getE2EService: () => ({
    get deviceId(): string {
      if (e2eEnv.deviceId === null) throw new Error('e2e service not initialized');
      return e2eEnv.deviceId;
    },
    fetchDeviceList: vi.fn(async () => ({ devices: [], servedDeviceCount: 0, listVersion: 0, masterKey: null })),
  }),
}));
vi.mock('../../stores/e2eStore', () => ({
  useE2EStore: {
    getState: () => ({
      ready: e2eEnv.ready,
      error: e2eEnv.error,
      get startFailureKind() {
        e2eEnv.onKindRead?.();
        return e2eEnv.startFailureKind;
      },
      initialize: e2eEnv.initialize,
    }),
    subscribe: (cb: (s: { ready: boolean; error: string | null }) => void) => {
      e2eEnv.subscribers.push(cb);
      return () => {};
    },
  },
}));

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

import { useVoiceStore, isMicProducer, registerShareMaskHooks } from '../../stores/voiceStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { toast } from '../../stores/toastStore';
import i18n from '../../i18n';
import { getSocket, onSocketReconnect } from '../../services/socket';
import { Device } from 'mediasoup-client';
import type { VoiceUser } from '@voxium/shared';

// Captured at import, before any beforeEach clears the mock: voiceStore
// registers its one reconnect handler at module load
const reconnectHandler = vi.mocked(onSocketReconnect).mock.calls[0]?.[0] as () => Promise<void>;
import type { Producer, Consumer } from 'mediasoup-client/types';

// ─── Fakes ───────────────────────────────────────────────────────────────────

function fakeProducer(appType: string, kind: 'audio' | 'video' = appType === 'screen-video' ? 'video' : 'audio') {
  return {
    id: `producer-${appType}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    appData: { type: appType },
    closed: false,
    paused: false,
    pause: vi.fn(),
    resume: vi.fn(),
    close: vi.fn(),
  };
}

function fakeConsumer() {
  return {
    id: `consumer-${Math.random().toString(36).slice(2, 8)}`,
    close: vi.fn(),
  };
}

function fakeAudioElement() {
  return {
    muted: false,
    pause: vi.fn(),
    srcObject: {} as unknown,
    remove: vi.fn(),
  };
}

/** Minimal RTCPeerConnection double tracking signaling state transitions. */
class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  localDescription: { type: string; sdp?: string } | null = null;
  remoteDescription: { type: string; sdp?: string } | null = null;
  signalingState = 'stable';
  iceConnectionState = 'new';
  connectionState = 'new';
  onnegotiationneeded: (() => void) | null = null;
  onicecandidate: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: (() => void) | null = null;
  addTrack = vi.fn();
  close = vi.fn();
  addIceCandidate = vi.fn().mockResolvedValue(undefined);
  createOffer = vi.fn().mockResolvedValue({ type: 'offer', sdp: 'x' });
  createAnswer = vi.fn().mockResolvedValue({ type: 'answer', sdp: 'x' });
  setLocalDescription = vi.fn().mockImplementation((desc: { type: string; sdp?: string }) => {
    if (desc?.type === 'rollback') {
      this.localDescription = null;
      this.signalingState = 'stable';
    } else {
      this.localDescription = desc;
      this.signalingState = desc?.type === 'offer' ? 'have-local-offer' : 'stable';
    }
    return Promise.resolve();
  });
  setRemoteDescription = vi.fn().mockImplementation((desc: { type: string; sdp?: string }) => {
    this.remoteDescription = desc;
    this.signalingState = desc?.type === 'offer' ? 'have-remote-offer' : 'stable';
    return Promise.resolve();
  });
  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }
}

/** Drain the send/receive chains: dynamic imports + crypto are microtasks,
 *  peer creation is a macrotask — a few timer rounds settle everything. */
const flushAsync = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};

describe('voiceStore', () => {
  beforeEach(() => {
    // Reset store to initial state
    useVoiceStore.setState({
      localUserId: null,
      activeChannelId: null,
      activeVoiceServerId: null,
      selfMute: false,
      selfDeaf: false,
      pttActive: false,
      localStream: null,
      latency: null,
      dmCallConversationId: null,
      dmCallUsers: [],
      dmCallPeerDevice: null,
      incomingCall: null,
      peers: new Map(),
      remoteAudios: new Map(),
    });
    // Reset the module-level signal chains / pre-pin buffer (leaveDMCall is a
    // no-op socket-wise here because the state was just cleared)
    useVoiceStore.getState().leaveDMCall();
    for (const fn of [cc.beginCallSignaling, cc.endCallSignaling, cc.getCallPeerDevice, cc.encryptCallSignal, cc.decryptCallSignal]) {
      fn.mockReset();
    }
    cc.getCallPeerDevice.mockReturnValue(null);
    cc.encryptCallSignal.mockImplementation(async (_conv: string, _peer: unknown, signal: unknown) =>
      JSON.stringify({ env: signal }));
    cc.decryptCallSignal.mockImplementation(async (_conv: string, _peer: unknown, payload: unknown) => payload);
    e2eEnv.deviceId = 'device-me000001';
    e2eEnv.ready = true;
    e2eEnv.error = null;
    e2eEnv.startFailureKind = null;
    e2eEnv.onKindRead = null;
    e2eEnv.initialize.mockClear();
    e2eEnv.subscribers.length = 0;
    vi.mocked(vi.mocked(getSocket)()!.emit).mockClear();
  });

  describe('ICE_SERVERS (STUN configuration)', () => {
    it('should derive STUN host from VITE_WS_URL', () => {
      // The ICE_SERVERS constant is module-level, we verify it indirectly
      // by checking that the store initializes without errors
      const state = useVoiceStore.getState();
      expect(state).toBeDefined();
      expect(state.localUserId).toBeNull();
    });
  });

  describe('pttActive state', () => {
    it('should initialize pttActive as false', () => {
      expect(useVoiceStore.getState().pttActive).toBe(false);
    });

    it('should allow setting pttActive', () => {
      useVoiceStore.setState({ pttActive: true });
      expect(useVoiceStore.getState().pttActive).toBe(true);
    });

    it('should reset pttActive when leaveDMCall is called', () => {
      useVoiceStore.setState({ pttActive: true, dmCallConversationId: 'conv-1' });
      useVoiceStore.getState().leaveDMCall();
      expect(useVoiceStore.getState().pttActive).toBe(false);
    });

    it('should reset pttActive when leaveChannel is called', () => {
      useVoiceStore.setState({ pttActive: true, activeChannelId: 'ch-1' });
      useVoiceStore.getState().leaveChannel();
      expect(useVoiceStore.getState().pttActive).toBe(false);
    });
  });

  describe('share pre-flight lifecycle', () => {
    const noopHooks: Parameters<typeof registerShareMaskHooks>[0] = {
      hasMasks: () => false,
      preflightCompositeHandles: () => ({}) as never,
      clearPreflightMasks: () => {},
    };
    const fakeShareStream = (stop: () => void) => ({
      getTracks: () => [{ stop, readyState: 'live' }],
      getVideoTracks: () => [],
      getAudioTracks: () => [],
    }) as unknown as MediaStream;

    afterEach(() => {
      registerShareMaskHooks(noopHooks);
      vi.mocked(vi.mocked(getSocket)()!.emit).mockReset();
      useVoiceStore.setState({
        pendingShare: null, screenShareSourceKey: null, isScreenSharing: false,
        screenStream: null, msSendTransport: null, msDevice: null,
      });
    });

    it('cancelPendingShare stops the capture and drops the pre-flight masks', () => {
      const stop = vi.fn();
      const clear = vi.fn();
      registerShareMaskHooks({ ...noopHooks, clearPreflightMasks: clear });
      useVoiceStore.setState({ pendingShare: { stream: fakeShareStream(stop), sourceKey: 'window:1280x720', displaySurface: 'window' } });
      useVoiceStore.getState().cancelPendingShare();
      expect(useVoiceStore.getState().pendingShare).toBeNull();
      expect(stop).toHaveBeenCalled();
      expect(clear).toHaveBeenCalled();
    });

    it('leaveChannel abandons an open pre-flight — logout replaces the state before the modal effect can', () => {
      const stop = vi.fn();
      useVoiceStore.setState({
        activeChannelId: 'chan-1',
        pendingShare: { stream: fakeShareStream(stop), sourceKey: 'window:1280x720', displaySurface: 'window' },
      });
      useVoiceStore.getState().leaveChannel();
      expect(useVoiceStore.getState().pendingShare).toBeNull();
      expect(stop).toHaveBeenCalled(); // the OS capture indicator must go out
    });

    it('a rejected claim cleans up like a cancel: source key cleared, masks dropped, tracks stopped', async () => {
      const stop = vi.fn();
      const clear = vi.fn();
      registerShareMaskHooks({ ...noopHooks, clearPreflightMasks: clear });
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockImplementation(((event: string, ...args: unknown[]) => {
        if (event === 'voice:screen_share:start') {
          const cb = args[0];
          if (typeof cb === 'function') (cb as (r: unknown) => void)({ ok: false, error: 'Someone else is already sharing in this channel' });
        }
        return socket;
      }) as never);
      useVoiceStore.setState({
        activeChannelId: 'chan-1',
        msSendTransport: {} as never,
        msDevice: {} as never,
        pendingShare: { stream: fakeShareStream(stop), sourceKey: 'window:1280x720', displaySurface: 'window' },
      });
      await useVoiceStore.getState().confirmPendingShare();
      expect(useVoiceStore.getState().pendingShare).toBeNull();
      // The stop is emitted even though the claim seemed to fail: a lost ack
      // can leave the server believing we hold the slot (its handler no-ops
      // for non-sharers), and the echoed broadcast clears a stranded id
      expect(vi.mocked(socket.emit)).toHaveBeenCalledWith('voice:screen_share:stop');
      // A stale key would make maskLayoutStore misread the NEXT pre-flight's cancel as a confirm
      expect(useVoiceStore.getState().screenShareSourceKey).toBeNull();
      expect(useVoiceStore.getState().isScreenSharing).toBe(false);
      expect(clear).toHaveBeenCalled();
      expect(stop).toHaveBeenCalled();
    });

    it('the produce decision is taken BEFORE the claim — a mask wipe landing mid-ack cannot cause a raw produce', async () => {
      let masksNow = true;
      const deadRaw = { readyState: 'ended' }; // prepareComposite refuses fast on an ended raw track
      registerShareMaskHooks({
        hasMasks: () => masksNow,
        preflightCompositeHandles: () => ({ rawTrack: deadRaw, getMasks: () => [] }) as never,
        clearPreflightMasks: vi.fn(),
      });
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockImplementation(((event: string, ...args: unknown[]) => {
        if (event === 'voice:screen_share:start') {
          masksNow = false; // the wipe lands while the ack is in flight
          const cb = args[0];
          if (typeof cb === 'function') (cb as (r: unknown) => void)({ ok: true, annotationsVersion: 2 });
        }
        return socket;
      }) as never);
      const track = { readyState: 'live', getSettings: () => ({ width: 100, height: 100 }), contentHint: '', onended: null as null | (() => void), stop: vi.fn() };
      const produce = vi.fn();
      useVoiceStore.setState({
        activeChannelId: 'chan-1',
        msSendTransport: { produce } as never,
        msDevice: { canProduce: () => true } as never,
        pendingShare: {
          stream: { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] } as never,
          sourceKey: 'window:100x100',
          displaySurface: 'window',
        },
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await useVoiceStore.getState().confirmPendingShare();
      warnSpy.mockRestore();
      // FAIL CLOSED: the compositor path was attempted (and aborted here) —
      // the RAW track was never handed to produce()
      expect(produce).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().isScreenSharing).toBe(false);
    });

    it('a capture that ends during the produce round-trip aborts instead of resurrecting a dead share', async () => {
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockImplementation(((event: string, ...args: unknown[]) => {
        if (event === 'voice:screen_share:start') {
          const cb = args[0];
          if (typeof cb === 'function') (cb as (r: unknown) => void)({ ok: true, annotationsVersion: 2 });
        }
        return socket;
      }) as never);
      const track = {
        readyState: 'live',
        getSettings: () => ({ width: 100, height: 100, displaySurface: 'window' }),
        contentHint: '',
        onended: null as null | (() => void),
        stop: vi.fn(),
      };
      const producer = { id: 'p1', closed: false, close: vi.fn(), appData: { type: 'screen-video' } };
      const produce = vi.fn(async () => {
        track.readyState = 'ended'; // the user hit the browser's Stop mid-produce
        return producer;
      });
      useVoiceStore.setState({
        activeChannelId: 'chan-1',
        msSendTransport: { produce } as never,
        msDevice: { canProduce: () => true } as never,
        pendingShare: {
          stream: { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] } as never,
          sourceKey: 'window:100x100',
          displaySurface: 'window',
        },
      });
      await useVoiceStore.getState().confirmPendingShare();
      expect(useVoiceStore.getState().isScreenSharing).toBe(false);
      expect(producer.close).toHaveBeenCalled(); // the half-created producer is rolled back
      expect(vi.mocked(socket.emit)).toHaveBeenCalledWith('voice:screen_share:stop'); // slot freed
      expect(useVoiceStore.getState().screenShareSourceKey).toBeNull();
    });
  });

  describe('startWhiteboardShare', () => {
    const boardTrack = () => ({
      readyState: 'live' as const,
      kind: 'video',
      getSettings: () => ({}),
      contentHint: '',
      onended: null as null | (() => void),
      stop: vi.fn(),
    });
    const boardStream = (track: ReturnType<typeof boardTrack>) => ({
      getTracks: () => [track],
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
    }) as unknown as MediaStream;

    afterEach(() => {
      whiteboardMock.createWhiteboardStream.mockReset();
      vi.mocked(vi.mocked(getSocket)()!.emit).mockReset();
      useVoiceStore.getState().stopScreenShare();
      useVoiceStore.setState({
        isScreenSharing: false, screenStream: null, screenShareSourceKey: null,
        shareKind: 'screen', msSendTransport: null, msDevice: null, secureVoiceActive: false,
        msProducers: new Map(),
      });
    });

    it('produces from the injected canvas track — getDisplayMedia is never touched', async () => {
      const gdm = vi.fn();
      Object.defineProperty(navigator, 'mediaDevices', { value: { getDisplayMedia: gdm }, configurable: true });
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockImplementation(((event: string, ...args: unknown[]) => {
        if (event === 'voice:screen_share:start') {
          const cb = args[0];
          if (typeof cb === 'function') (cb as (r: unknown) => void)({ ok: true, annotationsVersion: 2 });
        }
        return socket;
      }) as never);
      const track = boardTrack();
      whiteboardMock.createWhiteboardStream.mockReturnValue({ stream: boardStream(track), canvas: {} });
      const producer = { id: 'wb-1', closed: false, close: vi.fn(), appData: { type: 'screen-video' } };
      const produce = vi.fn(async () => producer);
      useVoiceStore.setState({
        activeChannelId: 'chan-1',
        msSendTransport: { produce } as never,
        msDevice: { canProduce: () => true } as never,
      });

      await useVoiceStore.getState().startWhiteboardShare();

      expect(gdm).not.toHaveBeenCalled();
      expect(produce).toHaveBeenCalledWith(expect.objectContaining({ track }));
      const state = useVoiceStore.getState();
      expect(state.isScreenSharing).toBe(true);
      expect(state.shareKind).toBe('whiteboard');
      // A key no SCREEN layout can ever collide with ('unknown:1920x1080' is
      // a real getSettings shape) — and nothing can save under it either
      expect(state.screenShareSourceKey).toBe('whiteboard:1920x1080');
    });

    it('refuses in secure voice (audio-only, spec 21): nothing claimed, no board even built', async () => {
      const socket = vi.mocked(getSocket)()!;
      useVoiceStore.setState({
        activeChannelId: 'chan-1',
        msSendTransport: {} as never,
        msDevice: {} as never,
        secureVoiceActive: true,
      });
      await useVoiceStore.getState().startWhiteboardShare();
      expect(whiteboardMock.createWhiteboardStream).not.toHaveBeenCalled();
      expect(vi.mocked(socket.emit)).not.toHaveBeenCalledWith('voice:screen_share:start', expect.anything());
      expect(useVoiceStore.getState().shareKind).toBe('screen');
    });
  });

  describe('setLocalUserId', () => {
    it('should set localUserId', () => {
      useVoiceStore.getState().setLocalUserId('user-123');
      expect(useVoiceStore.getState().localUserId).toBe('user-123');
    });
  });

  describe('setIncomingCall', () => {
    it('should set incoming call data', () => {
      const callData = {
        conversationId: 'conv-1',
        from: { id: 'user-2', username: 'bob', displayName: 'Bob', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false },
      };
      useVoiceStore.getState().setIncomingCall(callData);
      expect(useVoiceStore.getState().incomingCall).toEqual(callData);
    });

    it('should clear incoming call with null', () => {
      useVoiceStore.getState().setIncomingCall(null);
      expect(useVoiceStore.getState().incomingCall).toBeNull();
    });
  });

  describe('declineCall', () => {
    it('should clear incomingCall state', () => {
      useVoiceStore.setState({
        incomingCall: {
          conversationId: 'conv-1',
          from: { id: 'user-2', username: 'bob', displayName: 'Bob', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false },
        },
      });
      useVoiceStore.getState().declineCall();
      expect(useVoiceStore.getState().incomingCall).toBeNull();
    });
  });

  describe('addDMCallUser', () => {
    const bob = { id: 'user-2', username: 'bob', displayName: 'Bob', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false, deviceId: 'device-bob00001' };

    it('should add a user to dmCallUsers and pin their E2E call device', () => {
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', localUserId: 'user-1' });
      useVoiceStore.getState().addDMCallUser(bob);
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(1);
      expect(useVoiceStore.getState().dmCallUsers[0].id).toBe('user-2');
      expect(useVoiceStore.getState().dmCallPeerDevice).toEqual({ userId: 'user-2', deviceId: 'device-bob00001' });
    });

    it('should not add duplicate users', () => {
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', localUserId: 'user-1' });
      useVoiceStore.getState().addDMCallUser(bob);
      useVoiceStore.getState().addDMCallUser(bob);
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(1);
    });

    it('does NOT demand a deviceId for the local user echo', () => {
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', localUserId: 'user-1' });
      const self = { ...bob, id: 'user-1', deviceId: undefined };
      useVoiceStore.getState().addDMCallUser(self);
      expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(1);
      expect(useVoiceStore.getState().dmCallPeerDevice).toBeNull();
    });
  });

  describe('removeDMCallUser', () => {
    it('should remove a user from dmCallUsers', () => {
      const user = { id: 'user-2', username: 'bob', displayName: 'Bob', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false };
      useVoiceStore.setState({ dmCallUsers: [user] });
      useVoiceStore.getState().removeDMCallUser('user-2');
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(0);
    });
  });

  describe('updateDMCallUserState', () => {
    it('should update mute/deaf state for a DM call user', () => {
      const user = { id: 'user-2', username: 'bob', displayName: 'Bob', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false };
      useVoiceStore.setState({ dmCallUsers: [user] });
      useVoiceStore.getState().updateDMCallUserState('user-2', true, true);
      const updated = useVoiceStore.getState().dmCallUsers[0];
      expect(updated.selfMute).toBe(true);
      expect(updated.selfDeaf).toBe(true);
    });
  });

  describe('setDMCallUserSpeaking', () => {
    it('should update speaking state for a DM call user', () => {
      const user = { id: 'user-2', username: 'bob', displayName: 'Bob', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false };
      useVoiceStore.setState({ dmCallUsers: [user] });
      useVoiceStore.getState().setDMCallUserSpeaking('user-2', true);
      expect(useVoiceStore.getState().dmCallUsers[0].speaking).toBe(true);
    });
  });

  describe('destroyPeer', () => {
    it('should remove a peer and clean up audio element', () => {
      const mockPc = { close: vi.fn() };
      const mockAudio = { pause: vi.fn(), srcObject: {}, remove: vi.fn() };
      useVoiceStore.setState({
        peers: new Map([['user-2', { pc: mockPc as unknown as RTCPeerConnection, makingOffer: false, pendingCandidates: [] }]]),
        remoteAudios: new Map([['user-2', mockAudio as unknown as HTMLAudioElement]]),
      });
      useVoiceStore.getState().destroyPeer('user-2');
      expect(useVoiceStore.getState().peers.size).toBe(0);
      expect(useVoiceStore.getState().remoteAudios.size).toBe(0);
      expect(mockPc.close).toHaveBeenCalled();
      expect(mockAudio.pause).toHaveBeenCalled();
    });

    it('should handle destroying a non-existent peer gracefully', () => {
      expect(() => useVoiceStore.getState().destroyPeer('nonexistent')).not.toThrow();
    });
  });

  describe('destroyAllPeers', () => {
    it('should destroy all peers and audio elements', () => {
      const mockPc1 = { close: vi.fn() };
      const mockPc2 = { close: vi.fn() };
      useVoiceStore.setState({
        peers: new Map([
          ['user-2', { pc: mockPc1 as unknown as RTCPeerConnection, makingOffer: false, pendingCandidates: [] }],
          ['user-3', { pc: mockPc2 as unknown as RTCPeerConnection, makingOffer: false, pendingCandidates: [] }],
        ]),
      });
      useVoiceStore.getState().destroyAllPeers();
      expect(useVoiceStore.getState().peers.size).toBe(0);
      expect(mockPc1.close).toHaveBeenCalled();
      expect(mockPc2.close).toHaveBeenCalled();
    });
  });

  describe('toggleMute / toggleDeaf', () => {
    it('should toggle selfMute', () => {
      expect(useVoiceStore.getState().selfMute).toBe(false);
      useVoiceStore.getState().toggleMute();
      expect(useVoiceStore.getState().selfMute).toBe(true);
      useVoiceStore.getState().toggleMute();
      expect(useVoiceStore.getState().selfMute).toBe(false);
    });

    it('should toggle selfDeaf', () => {
      expect(useVoiceStore.getState().selfDeaf).toBe(false);
      useVoiceStore.getState().toggleDeaf();
      expect(useVoiceStore.getState().selfDeaf).toBe(true);
    });
  });

  // ─── P1: screen share + mute filtering (HIGH-1) ──────────────────────────

  describe('isMicProducer', () => {
    it('matches only the mic producer, never screen audio/video', () => {
      expect(isMicProducer(fakeProducer('audio') as unknown as Producer)).toBe(true);
      expect(isMicProducer(fakeProducer('screen-audio') as unknown as Producer)).toBe(false);
      expect(isMicProducer(fakeProducer('screen-video') as unknown as Producer)).toBe(false);
    });
  });

  describe('toggleMute — screen audio keeps flowing (HIGH-1)', () => {
    it('pauses only the mic producer, not screen-share audio', () => {
      const mic = fakeProducer('audio');
      const screenAudio = fakeProducer('screen-audio');
      useVoiceStore.setState({
        activeChannelId: 'ch-1',
        msProducers: new Map([[mic.id, mic], [screenAudio.id, screenAudio]]) as unknown as Map<string, Producer>,
      });

      useVoiceStore.getState().toggleMute(); // mute

      expect(mic.pause).toHaveBeenCalled();
      expect(screenAudio.pause).not.toHaveBeenCalled();
    });
  });

  describe('handleProducerClosed — precise per-consumer cleanup (HIGH-1)', () => {
    it('closing the screen-audio consumer removes ONLY the -screen element, never the mic element', () => {
      const consumer = fakeConsumer();
      const micAudio = fakeAudioElement();
      const screenAudio = fakeAudioElement();
      useVoiceStore.setState({
        msConsumers: new Map([
          [consumer.id, { consumer: consumer as unknown as Consumer, producerUserId: 'user-2', appType: 'screen-audio' }],
        ]),
        remoteAudios: new Map([
          ['user-2', micAudio as unknown as HTMLAudioElement],
          ['user-2-screen', screenAudio as unknown as HTMLAudioElement],
        ]),
      });

      useVoiceStore.getState().handleProducerClosed({ consumerId: consumer.id, producerUserId: 'user-2' });

      expect(screenAudio.remove).toHaveBeenCalled();
      expect(micAudio.remove).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().remoteAudios.has('user-2')).toBe(true);
      expect(useVoiceStore.getState().remoteAudios.has('user-2-screen')).toBe(false);
    });

    it('closing the screen-video consumer clears the remote stream but leaves audio elements', () => {
      const consumer = fakeConsumer();
      const micAudio = fakeAudioElement();
      useVoiceStore.setState({
        msConsumers: new Map([
          [consumer.id, { consumer: consumer as unknown as Consumer, producerUserId: 'user-2', appType: 'screen-video' }],
        ]),
        remoteAudios: new Map([['user-2', micAudio as unknown as HTMLAudioElement]]),
        remoteScreenStream: {} as MediaStream,
      });

      useVoiceStore.getState().handleProducerClosed({ consumerId: consumer.id, producerUserId: 'user-2' });

      expect(useVoiceStore.getState().remoteScreenStream).toBeNull();
      expect(micAudio.remove).not.toHaveBeenCalled();
    });

    it('closing the mic consumer removes only the mic element', () => {
      const consumer = fakeConsumer();
      const micAudio = fakeAudioElement();
      const screenAudio = fakeAudioElement();
      useVoiceStore.setState({
        msConsumers: new Map([
          [consumer.id, { consumer: consumer as unknown as Consumer, producerUserId: 'user-2', appType: 'audio' }],
        ]),
        remoteAudios: new Map([
          ['user-2', micAudio as unknown as HTMLAudioElement],
          ['user-2-screen', screenAudio as unknown as HTMLAudioElement],
        ]),
      });

      useVoiceStore.getState().handleProducerClosed({ consumerId: consumer.id, producerUserId: 'user-2' });

      expect(micAudio.remove).toHaveBeenCalled();
      expect(screenAudio.remove).not.toHaveBeenCalled();
    });

    it('is a no-op for an unknown consumerId', () => {
      expect(() =>
        useVoiceStore.getState().handleProducerClosed({ consumerId: 'nope', producerUserId: 'user-2' }),
      ).not.toThrow();
    });
  });

  describe('stopScreenShare — closes producers on both sides (HIGH-1)', () => {
    it('emits voice:producer:close per screen producer and voice:screen_share:stop, leaving the mic alone', () => {
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockClear();

      const mic = fakeProducer('audio');
      const screenVideo = fakeProducer('screen-video');
      const screenAudio = fakeProducer('screen-audio');
      useVoiceStore.setState({
        activeChannelId: 'ch-1',
        isScreenSharing: true,
        screenStream: { getTracks: () => [] } as unknown as MediaStream,
        msProducers: new Map([
          [mic.id, mic],
          [screenVideo.id, screenVideo],
          [screenAudio.id, screenAudio],
        ]) as unknown as Map<string, Producer>,
      });

      useVoiceStore.getState().stopScreenShare();

      expect(socket.emit).toHaveBeenCalledWith('voice:producer:close', { producerId: screenVideo.id });
      expect(socket.emit).toHaveBeenCalledWith('voice:producer:close', { producerId: screenAudio.id });
      expect(socket.emit).not.toHaveBeenCalledWith('voice:producer:close', { producerId: mic.id });
      expect(socket.emit).toHaveBeenCalledWith('voice:screen_share:stop');

      expect(screenVideo.close).toHaveBeenCalled();
      expect(screenAudio.close).toHaveBeenCalled();
      expect(mic.close).not.toHaveBeenCalled();

      const state = useVoiceStore.getState();
      expect(state.isScreenSharing).toBe(false);
      expect(state.screenStream).toBeNull();
      expect(state.msProducers.size).toBe(1); // mic only
    });
  });

  describe('replaceScreenVideoTrack — privacy-mask compositor swap', () => {
    it('swaps the track on the live screen-video producer only', async () => {
      const mic = { ...fakeProducer('audio'), replaceTrack: vi.fn().mockResolvedValue(undefined) };
      const screenVideo = { ...fakeProducer('screen-video'), replaceTrack: vi.fn().mockResolvedValue(undefined) };
      useVoiceStore.setState({
        msProducers: new Map([[mic.id, mic], [screenVideo.id, screenVideo]]) as unknown as Map<string, Producer>,
      });

      const track = { id: 'composite-track' } as unknown as MediaStreamTrack;
      await useVoiceStore.getState().replaceScreenVideoTrack(track);

      expect(screenVideo.replaceTrack).toHaveBeenCalledWith({ track });
      expect(mic.replaceTrack).not.toHaveBeenCalled();
    });

    it('throws when no live screen-video producer exists (compositor must not silently no-op)', async () => {
      const closed = { ...fakeProducer('screen-video'), closed: true, replaceTrack: vi.fn() };
      useVoiceStore.setState({
        msProducers: new Map([[closed.id, closed]]) as unknown as Map<string, Producer>,
      });
      await expect(useVoiceStore.getState().replaceScreenVideoTrack({} as MediaStreamTrack)).rejects.toThrow();
      expect(closed.replaceTrack).not.toHaveBeenCalled();
    });

    it('setScreenVideoProducerPaused gates ONLY the screen-video producer, never the mic', () => {
      const mic = fakeProducer('audio');
      const screenVideo = fakeProducer('screen-video');
      useVoiceStore.setState({
        msProducers: new Map([[mic.id, mic], [screenVideo.id, screenVideo]]) as unknown as Map<string, Producer>,
      });

      useVoiceStore.getState().setScreenVideoProducerPaused(true);
      expect(screenVideo.pause).toHaveBeenCalled();
      expect(mic.pause).not.toHaveBeenCalled();
      // The sharer's only signal that viewers see a frozen frame
      expect(useVoiceStore.getState().screenShareFrozen).toBe(true);

      screenVideo.paused = true;
      useVoiceStore.getState().setScreenVideoProducerPaused(false);
      expect(screenVideo.resume).toHaveBeenCalled();
      expect(mic.resume).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().screenShareFrozen).toBe(false);
    });
  });

  describe('joinChannel — generation guard (MED-9)', () => {
    it('a join superseded by leaveChannel mid-mic-acquisition never emits voice:join', async () => {
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockClear();

      // Start joining, then leave synchronously while the (async) mic
      // acquisition is still in flight — the stale join must be abandoned.
      const joinPromise = useVoiceStore.getState().joinChannel('ch-race');
      useVoiceStore.getState().leaveChannel();
      await joinPromise;

      const joinEmits = vi.mocked(socket.emit).mock.calls.filter((c) => c[0] === 'voice:join');
      expect(joinEmits).toHaveLength(0);
      expect(useVoiceStore.getState().activeChannelId).toBeNull();
    });

    it('a channel gone on the server mid-mic-acquisition supersedes the join too (the teardown moves the generation)', async () => {
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockClear();

      const joinPromise = useVoiceStore.getState().joinChannel('ch-race');
      useVoiceStore.getState().handleVoiceChannelGone();
      await joinPromise;

      const emitted = vi.mocked(socket.emit).mock.calls.map((c) => c[0]);
      expect(emitted).not.toContain('voice:join');
      // The server already removed the session: nothing is said about it
      expect(emitted).not.toContain('voice:leave');
      expect(useVoiceStore.getState().activeChannelId).toBeNull();
    });

    it('control: an unimpeded join emits voice:join for the channel', async () => {
      const socket = vi.mocked(getSocket)()!;
      vi.mocked(socket.emit).mockClear();

      // navigator.mediaDevices is undefined in jsdom → listen-only join
      await useVoiceStore.getState().joinChannel('ch-ok');

      expect(socket.emit).toHaveBeenCalledWith(
        'voice:join',
        'ch-ok',
        expect.objectContaining({ selfMute: expect.any(Boolean), selfDeaf: expect.any(Boolean) }),
      );
      expect(useVoiceStore.getState().activeChannelId).toBe('ch-ok');

      // Clean up latency interval / voice state for subsequent tests
      useVoiceStore.getState().leaveChannel();
    });
  });

  describe('updateUserState — server-deafen enforcement (HIGH-12)', () => {
    // Reset here, not at the end of a test body: a failing assertion would
    // otherwise leave the session and the record set for the tests after it
    afterEach(() => {
      useVoiceStore.setState({ activeChannelId: null, deafenedByModerator: false });
    });

    it('mutes every remote audio element when the local user is server-deafened', () => {
      const micAudio = fakeAudioElement();
      const screenAudio = fakeAudioElement();
      useVoiceStore.setState({
        localUserId: 'me',
        // The deafen concerns the voice session this client holds
        activeChannelId: 'ch-1',
        selfDeaf: false,
        channelUsers: new Map([['ch-1', [
          { id: 'me', username: 'me', displayName: 'Me', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false },
        ]]]),
        remoteAudios: new Map([
          ['user-2', micAudio as unknown as HTMLAudioElement],
          ['user-2-screen', screenAudio as unknown as HTMLAudioElement],
        ]),
      });

      useVoiceStore.getState().updateUserState('ch-1', 'me', false, false, false, true);

      expect(micAudio.muted).toBe(true);
      expect(screenAudio.muted).toBe(true);
      expect(useVoiceStore.getState().selfDeaf).toBe(true);
      expect(useVoiceStore.getState().deafenedByModerator).toBe(true);
    });

    it('restores hearing when the server-deafen is lifted (un-deafen)', () => {
      const micAudio = fakeAudioElement();
      micAudio.muted = true;
      useVoiceStore.setState({
        localUserId: 'me',
        activeChannelId: 'ch-1',
        selfDeaf: true, // forced on by the earlier server-deafen
        deafenedByModerator: true,
        channelUsers: new Map([['ch-1', [
          { id: 'me', username: 'me', displayName: 'Me', avatarUrl: null, selfMute: true, selfDeaf: true, serverMuted: true, serverDeafened: true, speaking: false },
        ]]]),
        remoteAudios: new Map([['user-2', micAudio as unknown as HTMLAudioElement]]),
      });

      // Moderator un-deafens us
      useVoiceStore.getState().updateUserState('ch-1', 'me', true, false, true, false);

      expect(micAudio.muted).toBe(false);
      expect(useVoiceStore.getState().selfDeaf).toBe(false);
      expect(useVoiceStore.getState().deafenedByModerator).toBe(false);
    });

    it('does NOT force-undeafen a self-deafened user on unrelated state updates', () => {
      const micAudio = fakeAudioElement();
      micAudio.muted = true;
      useVoiceStore.setState({
        localUserId: 'me',
        // The update concerns the voice session this client holds: it is the
        // rule itself, not the channel check, that leaves the deafen alone
        activeChannelId: 'ch-1',
        selfMute: true,
        selfDeaf: true, // user's own choice — was never server-deafened
        channelUsers: new Map([['ch-1', [
          { id: 'me', username: 'me', displayName: 'Me', avatarUrl: null, selfMute: true, selfDeaf: true, serverMuted: false, serverDeafened: false, speaking: false },
        ]]]),
        remoteAudios: new Map([['user-2', micAudio as unknown as HTMLAudioElement]]),
      });

      // e.g. a moderator server-mutes us — serverDeafened stays false
      useVoiceStore.getState().updateUserState('ch-1', 'me', true, true, true, false);

      expect(micAudio.muted).toBe(true);
      expect(useVoiceStore.getState().selfDeaf).toBe(true);
      expect(useVoiceStore.getState().deafenedByModerator).toBe(false);
    });

    it('pauses only the mic producer when server-muted', () => {
      const mic = fakeProducer('audio');
      const screenAudio = fakeProducer('screen-audio');
      useVoiceStore.setState({
        localUserId: 'me',
        selfMute: false,
        // A moderator's mute applies in the voice channel this client is in
        activeChannelId: 'ch-1',
        channelUsers: new Map([['ch-1', []]]),
        msProducers: new Map([[mic.id, mic], [screenAudio.id, screenAudio]]) as unknown as Map<string, Producer>,
      });

      useVoiceStore.getState().updateUserState('ch-1', 'me', false, false, true, false);

      expect(mic.pause).toHaveBeenCalled();
      expect(screenAudio.pause).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().selfMute).toBe(true);
    });
  });

  // ─── P3: ICE candidate queueing in handleDMSignal ─────────────────────────

  describe('handleDMSignal — ICE candidate queue (P3)', () => {
    const PEER = { userId: 'peer-x', deviceId: 'device-peerx001' };

    beforeEach(() => {
      FakeRTCPeerConnection.instances = [];
      vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
      // Identity constructors: `new RTCSessionDescription(init)` → init
      vi.stubGlobal('RTCSessionDescription', function (this: unknown, init: unknown) { return init; });
      vi.stubGlobal('RTCIceCandidate', function (this: unknown, init: unknown) { return init; });
      // Signals only flow once the call peer's device is pinned (spec §20);
      // the mocked decrypt passes payloads through verbatim
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });
    });

    afterEach(() => {
      useVoiceStore.getState().destroyAllPeers();
      vi.unstubAllGlobals();
    });

    it('queues candidates arriving before the remote description and flushes them on answer', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.getState().createDMPeer('peer-x', true);
      await flushAsync(); // let the initiator offer chain settle

      const pc = FakeRTCPeerConnection.instances[0];
      expect(pc).toBeDefined();
      expect(pc.signalingState).toBe('have-local-offer');

      // ICE candidate races ahead of the answer → must be queued, not dropped
      useVoiceStore.getState().handleDMSignal('peer-x', {
        type: 'ice-candidate',
        candidate: { candidate: 'c1' },
      });
      await flushAsync(); // decrypt chain
      expect(pc.addIceCandidate).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().peers.get('peer-x')!.pendingCandidates).toHaveLength(1);

      // Answer arrives → remote description set → queue flushed
      useVoiceStore.getState().handleDMSignal('peer-x', { type: 'answer', sdp: 'remote' });
      await flushAsync();

      expect(pc.addIceCandidate).toHaveBeenCalledTimes(1);
      expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: 'c1' });
      expect(useVoiceStore.getState().peers.get('peer-x')!.pendingCandidates).toHaveLength(0);
    });

    it('control: a candidate arriving AFTER the answer is applied immediately', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.getState().createDMPeer('peer-x', true);
      await flushAsync();

      const pc = FakeRTCPeerConnection.instances[0];
      useVoiceStore.getState().handleDMSignal('peer-x', { type: 'answer', sdp: 'remote' });
      await flushAsync();
      expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'remote' });

      useVoiceStore.getState().handleDMSignal('peer-x', {
        type: 'ice-candidate',
        candidate: { candidate: 'c2' },
      });
      await flushAsync();

      expect(pc.addIceCandidate).toHaveBeenCalledTimes(1);
      expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: 'c2' });
      expect(useVoiceStore.getState().peers.get('peer-x')!.pendingCandidates).toHaveLength(0);
    });
  });

  describe('DM call signaling — E2E cutover (spec §20)', () => {
    const PEER = { userId: 'peer-x', deviceId: 'device-peerx001' };
    const peerUser = { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false };
    const socketEmit = () => vi.mocked(vi.mocked(getSocket)()!.emit);

    beforeEach(() => {
      FakeRTCPeerConnection.instances = [];
      vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
      vi.stubGlobal('RTCSessionDescription', function (this: unknown, init: unknown) { return init; });
      vi.stubGlobal('RTCIceCandidate', function (this: unknown, init: unknown) { return init; });
    });

    afterEach(() => {
      useVoiceStore.getState().destroyAllPeers();
      vi.unstubAllGlobals();
    });

    it('seals every outbound signal to the pinned device and emits ONLY envelopes', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });

      useVoiceStore.getState().createDMPeer('peer-x', true); // initiator → offer
      await flushAsync();

      expect(cc.encryptCallSignal).toHaveBeenCalledWith('conv-1', PEER, { type: 'offer', sdp: 'x' });
      const signalEmits = socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:signal');
      expect(signalEmits).toHaveLength(1);
      // The wire payload is the fake envelope from the encrypt mock — the
      // plaintext signal object must never be emitted
      expect(signalEmits[0][1]).toEqual({
        to: 'peer-x',
        signal: JSON.stringify({ env: { type: 'offer', sdp: 'x' } }),
      });
    });

    it('drops outbound signals once the call has ended (no plaintext, no ghost envelope)', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });
      // Slow encrypt: hang up while the offer is being sealed
      cc.encryptCallSignal.mockImplementation(async (_c: string, _p: unknown, signal: unknown) => {
        await new Promise((r) => setTimeout(r, 0));
        return JSON.stringify({ env: signal });
      });

      useVoiceStore.getState().createDMPeer('peer-x', true);
      useVoiceStore.getState().leaveDMCall();
      await flushAsync();

      const signalEmits = socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:signal');
      expect(signalEmits).toHaveLength(0);
    });

    it('aborts the call when an inbound signal is legacy plaintext (hard cutover)', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER, dmCallUsers: [peerUser] });
      cc.decryptCallSignal.mockRejectedValue(new cc.CallSecurityError('legacy-signal', 'not an envelope'));

      useVoiceStore.getState().handleDMSignal('peer-x', { type: 'offer', sdp: 'plaintext' });
      await flushAsync();

      expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(0);
      expect(socketEmit()).toHaveBeenCalledWith('dm:voice:leave', 'conv-1');
    });

    it('aborts the call when the peer identity changes mid-call — never degrades', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });
      cc.decryptCallSignal.mockRejectedValue(new cc.E2EIdentityChangedError('peer-x'));

      useVoiceStore.getState().handleDMSignal('peer-x', '{"v":1,"e":"olm1","t":1,"b":"x"}');
      await flushAsync();

      expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
    });

    it.each(['inbound', 'outbound'])(
      'drops an %s signal the session’s end overtook quietly, without an error or an abort',
      async (direction) => {
        // logout already left the call: there is nothing to abort or report
        useVoiceStore.getState().setLocalUserId('me');
        useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER, dmCallUsers: [peerUser] });
        const ended = Object.assign(new Error('E2E service disposed'), { name: 'E2EServiceDisposedError' });
        const error = vi.spyOn(console, 'error');
        try {
          if (direction === 'inbound') {
            cc.decryptCallSignal.mockRejectedValue(ended);
            useVoiceStore.getState().handleDMSignal('peer-x', '{"v":1,"e":"olm1","t":1,"b":"x"}');
          } else {
            cc.encryptCallSignal.mockRejectedValue(ended);
            useVoiceStore.getState().createDMPeer('peer-x', true);
          }
          await flushAsync();
          expect(error.mock.calls.flat().map(String).join('\n')).not.toMatch(/aborting call/);
          expect(socketEmit()).not.toHaveBeenCalledWith('dm:voice:leave', 'conv-1');
        } finally {
          error.mockRestore();
        }
      }
    );

    it('aborts when the peer joins without an E2E call device (un-updated client)', () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1' });

      useVoiceStore.getState().addDMCallUser(peerUser); // no deviceId

      expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(0);
    });

    it('buffers signals arriving before the pin and flushes them once the joined event lands', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1' });

      // The peer's offer beats their dm:voice:joined event — must buffer
      useVoiceStore.getState().handleDMSignal('peer-x', { type: 'offer', sdp: 'early' });
      await flushAsync();
      expect(cc.decryptCallSignal).not.toHaveBeenCalled();

      // joined event pins the device → session begins → buffer flushes in order
      useVoiceStore.getState().addDMCallUser({ ...peerUser, deviceId: PEER.deviceId });
      await flushAsync();

      expect(cc.beginCallSignaling).toHaveBeenCalledWith('conv-1', PEER);
      expect(cc.decryptCallSignal).toHaveBeenCalledWith('conv-1', PEER, { type: 'offer', sdp: 'early' });
      // The buffered offer drove responder-peer creation
      const pc = FakeRTCPeerConnection.instances[0];
      expect(pc).toBeDefined();
      expect(pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'offer', sdp: 'early' });
    });

    it('re-pins and tears down the old peer when the call peer rejoins from another device', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      const mockPc = { close: vi.fn() };
      useVoiceStore.setState({
        dmCallConversationId: 'conv-1',
        dmCallPeerDevice: PEER,
        dmCallUsers: [peerUser],
        peers: new Map([['peer-x', { pc: mockPc as unknown as RTCPeerConnection, makingOffer: false, pendingCandidates: [] }]]),
      });

      useVoiceStore.getState().addDMCallUser({ ...peerUser, deviceId: 'device-peerx002' });
      await flushAsync();

      expect(useVoiceStore.getState().dmCallPeerDevice).toEqual({ userId: 'peer-x', deviceId: 'device-peerx002' });
      expect(mockPc.close).toHaveBeenCalled(); // old DTLS session is dead
      expect(cc.beginCallSignaling).toHaveBeenCalledWith('conv-1', { userId: 'peer-x', deviceId: 'device-peerx002' });
      expect(useVoiceStore.getState().dmCallUsers).toHaveLength(1); // no duplicate entry
    });

    describe('a direct call whose peer connection fails', () => {
      const toldCount = () => toastError.mock.calls.length;
      const failPeer = async (opts: { connectedFirst?: boolean } = {}) => {
        useVoiceStore.getState().createDMPeer('peer-x', true);
        await flushAsync();
        const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
        const handler = pc.onconnectionstatechange;
        if (opts.connectedFirst) {
          pc.connectionState = 'connected';
          handler?.();
        }
        pc.connectionState = 'failed';
        handler?.();
        return { pc, handler };
      };
      const toldKeys = () => toastError.mock.calls.map((c: unknown[]) => c[0] as string);
      const FAILED = () => i18n.t('e2e.callConnectFailed');
      const LOST = () => i18n.t('e2e.callConnectionLost');
      let toastError: ReturnType<typeof vi.spyOn>;
      let consoleError: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        useVoiceStore.getState().setLocalUserId('me');
        useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });
        toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
        consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      });
      afterEach(() => {
        toastError.mockRestore();
        consoleError.mockRestore();
      });

      it('says once that the call could not connect, and still destroys the peer and logs', async () => {
        const { pc } = await failPeer();

        expect(toldKeys()).toEqual([FAILED()]);
        expect(FAILED()).not.toBe('e2e.callConnectFailed'); // a real sentence, not the raw key
        expect(LOST()).not.toBe('e2e.callConnectionLost');
        expect(FAILED()).not.toBe(LOST());
        expect(pc.close).toHaveBeenCalled();
        expect(useVoiceStore.getState().peers.size).toBe(0);
        expect(consoleError.mock.calls.flat().map(String).join('\n')).toMatch(
          /\[DMVoice\] Connection failed permanently with peer-x/
        );
      });

      it('says nothing more when the peer is made again and fails again in the same call', async () => {
        await failPeer();
        await failPeer();

        expect(toldCount()).toBe(1);
        expect(useVoiceStore.getState().peers.size).toBe(0); // the second one was destroyed too
      });

      it('says it again for a new call', async () => {
        await failPeer();
        useVoiceStore.getState().leaveDMCall();
        useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });
        await failPeer();

        expect(toldCount()).toBe(2);
      });

      it('says the connection was lost, not that it could not connect, for a peer that had connected', async () => {
        await failPeer({ connectedFirst: true });

        expect(toldKeys()).toEqual([LOST()]);
        expect(useVoiceStore.getState().peers.size).toBe(0);
      });

      it('says each sentence at most once in a call', async () => {
        await failPeer({ connectedFirst: true });
        await failPeer({ connectedFirst: true });
        await failPeer();
        await failPeer();

        expect(toldKeys()).toEqual([LOST(), FAILED()]);
      });

      it('says one of each when the first peer never connected and the peer made again connects and drops', async () => {
        await failPeer();
        await failPeer({ connectedFirst: true });

        expect(toldKeys()).toEqual([FAILED(), LOST()]);
      });

      it('starts fresh in a new call, for both sentences', async () => {
        await failPeer();
        await failPeer({ connectedFirst: true });
        useVoiceStore.getState().leaveDMCall();
        useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });
        await failPeer({ connectedFirst: true });
        await failPeer();

        expect(toldKeys()).toEqual([FAILED(), LOST(), LOST(), FAILED()]);
      });

      it('says nothing for a call that is ending', async () => {
        useVoiceStore.getState().createDMPeer('peer-x', true);
        await flushAsync();
        const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
        const handler = pc.onconnectionstatechange;
        useVoiceStore.getState().leaveDMCall();
        pc.connectionState = 'failed';
        handler?.(); // a late event of a connection the end already closed

        expect(toldCount()).toBe(0);
      });

      it('says nothing when no direct call is up (a space voice session)', async () => {
        useVoiceStore.getState().createDMPeer('peer-x', true);
        await flushAsync();
        const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
        useVoiceStore.setState({ dmCallConversationId: null, activeChannelId: 'ch-ok' });
        pc.connectionState = 'failed';
        pc.onconnectionstatechange?.();

        expect(toldCount()).toBe(0);
        expect(useVoiceStore.getState().peers.size).toBe(0); // the teardown is unchanged
      });

      it('says nothing for a peer that was already replaced', async () => {
        useVoiceStore.getState().createDMPeer('peer-x', true);
        await flushAsync();
        const old = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
        const staleHandler = old.onconnectionstatechange;
        useVoiceStore.setState({
          peers: new Map([['peer-x', { pc: { close: vi.fn() } as unknown as RTCPeerConnection, makingOffer: false, pendingCandidates: [] }]]),
        });
        old.connectionState = 'failed';
        staleHandler?.();

        expect(toldCount()).toBe(0);
      });
    });

    it('drops signals from anyone who is not the pinned call peer', async () => {
      useVoiceStore.getState().setLocalUserId('me');
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });

      useVoiceStore.getState().handleDMSignal('mallory', { type: 'offer', sdp: 'evil' });
      await flushAsync();

      expect(cc.decryptCallSignal).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().peers.size).toBe(0);
      expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1'); // call unharmed
    });

    it('leaveDMCall clears the pin and the callCrypto session state', async () => {
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });

      useVoiceStore.getState().leaveDMCall();
      await flushAsync();

      expect(useVoiceStore.getState().dmCallPeerDevice).toBeNull();
      expect(cc.endCallSignaling).toHaveBeenCalledWith('conv-1');
    });

    it('handleDMCallEnded (server-initiated end) does the FULL teardown without echoing dm:voice:leave', async () => {
      useVoiceStore.setState({
        dmCallConversationId: 'conv-1',
        dmCallPeerDevice: PEER,
        dmCallUsers: [peerUser],
        pttActive: true,
      });

      useVoiceStore.getState().handleDMCallEnded();
      await flushAsync();

      const state = useVoiceStore.getState();
      expect(state.dmCallConversationId).toBeNull();
      expect(state.dmCallUsers).toHaveLength(0);
      // The pin and crypto session must not survive into the next call —
      // an inline cleanup that skipped these once left them stale
      expect(state.dmCallPeerDevice).toBeNull();
      expect(cc.endCallSignaling).toHaveBeenCalledWith('conv-1');
      expect(state.pttActive).toBe(false);
      // The server already ended the call — echoing leave back would be wrong
      expect(socketEmit()).not.toHaveBeenCalledWith('dm:voice:leave', expect.anything());
    });

    it('an immediate re-dial of the SAME conversation is not torn down by the previous call\'s deferred cleanup', async () => {
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallPeerDevice: PEER });

      useVoiceStore.getState().handleDMCallEnded();
      // Re-dial lands before the dynamic-import cleanup continuation runs
      useVoiceStore.setState({ dmCallConversationId: 'conv-1' });
      await flushAsync();

      expect(cc.endCallSignaling).not.toHaveBeenCalled();
    });

    it('joinDMCall announces our E2E deviceId on dm:voice:join', async () => {
      useVoiceStore.getState().setLocalUserId('me');

      await useVoiceStore.getState().joinDMCall('conv-1');

      expect(socketEmit()).toHaveBeenCalledWith('dm:voice:join', 'conv-1',
        expect.objectContaining({ deviceId: 'device-me000001' }));
      // A call the user starts or answers is never a re-join
      const join = socketEmit().mock.calls.find((c) => c[0] === 'dm:voice:join');
      expect(join?.[2]).not.toHaveProperty('rejoin');
    });

    it('REFUSES to start a call when our E2E device is unavailable — the peer must never see a deviceless join', async () => {
      e2eEnv.deviceId = null; // deviceId getter throws (init genuinely failed)
      useVoiceStore.getState().setLocalUserId('me');

      await useVoiceStore.getState().joinDMCall('conv-1');

      expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
      const joins = socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join');
      expect(joins).toHaveLength(0);
    });

    it('says why when the call cannot start: "try again in a moment", or the newer-vault sentence when a newer version wrote this device’s vault', async () => {
      const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        e2eEnv.deviceId = null;
        useVoiceStore.getState().setLocalUserId('me');
        await useVoiceStore.getState().joinDMCall('conv-1');
        expect(toastError).toHaveBeenLastCalledWith(i18n.t('e2e.callNotReady'));

        // trying again cannot help: the sentence says what can
        e2eEnv.startFailureKind = 'vault-newer';
        await useVoiceStore.getState().joinDMCall('conv-1');
        expect(toastError).toHaveBeenLastCalledWith(i18n.t('e2e.vaultNewerBrowser'));
        expect(i18n.t('e2e.vaultNewerBrowser')).not.toBe(i18n.t('e2e.callNotReady'));
        expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
      } finally {
        e2eEnv.startFailureKind = null;
        toastError.mockRestore();
        warn.mockRestore();
      }
    });

    it('a call that cannot start says nothing when another call or leave came while its words were read', async () => {
      const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        e2eEnv.deviceId = null;
        e2eEnv.startFailureKind = 'vault-newer';
        // the session moves on while the store is read for the toast's words
        e2eEnv.onKindRead = () => useVoiceStore.getState().handleDMCallEnded();
        useVoiceStore.getState().setLocalUserId('me');
        await useVoiceStore.getState().joinDMCall('conv-1');
        expect(toastError).not.toHaveBeenCalled();
        expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
      } finally {
        e2eEnv.onKindRead = null;
        e2eEnv.startFailureKind = null;
        toastError.mockRestore();
        warn.mockRestore();
      }
    });

    it('waits for in-flight E2E init before joining (first call right after app launch)', async () => {
      e2eEnv.ready = false;
      useVoiceStore.getState().setLocalUserId('me');

      const joinPromise = useVoiceStore.getState().joinDMCall('conv-1');
      await flushAsync();
      // Still waiting on readiness: init kicked, nothing emitted yet
      expect(e2eEnv.initialize).toHaveBeenCalledWith('me');
      expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);

      e2eEnv.ready = true;
      for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
      await joinPromise;

      expect(socketEmit()).toHaveBeenCalledWith('dm:voice:join', 'conv-1',
        expect.objectContaining({ deviceId: 'device-me000001' }));
    });

    it('a removal of the conversation while the call is being set up stops it before its join: no dm:voice:join, the stream it opened stopped', async () => {
      const track = { kind: 'audio', enabled: true, readyState: 'live', stop: vi.fn(), getSettings: () => ({}) };
      const stream = { getTracks: () => [track], getAudioTracks: () => [track], id: 'mic-1' };
      vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) } });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      e2eEnv.ready = false;
      useVoiceStore.getState().setLocalUserId('me');
      try {
        const joinPromise = useVoiceStore.getState().joinDMCall('conv-1');
        await flushAsync();
        expect(useVoiceStore.getState().localStream).not.toBeNull();

        // removed (on another device: the event's mark, dmStore.applyConversationRemoval) while it waits
        dmEnv.removalSeq = 1;
        dmEnv.removedAt = { 'conv-1': 1 };
        e2eEnv.ready = true;
        for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
        await joinPromise;

        expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
        expect(useVoiceStore.getState().localStream).toBeNull();
        expect(track.stop).toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith('[DMVoice] Not joining a call of a conversation removed while it was set up');
      } finally {
        dmEnv.removalSeq = 0;
        dmEnv.removedAt = {};
        vi.unstubAllGlobals();
        warn.mockRestore();
      }
    });

    it('a removal of ANOTHER conversation while the call is being set up changes nothing: the join goes out', async () => {
      e2eEnv.ready = false;
      useVoiceStore.getState().setLocalUserId('me');
      try {
        const joinPromise = useVoiceStore.getState().joinDMCall('conv-1');
        await flushAsync();

        dmEnv.removalSeq = 1;
        dmEnv.removedAt = { 'conv-2': 1 };
        e2eEnv.ready = true;
        for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
        await joinPromise;

        expect(socketEmit()).toHaveBeenCalledWith('dm:voice:join', 'conv-1',
          expect.objectContaining({ deviceId: 'device-me000001' }));
        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
      } finally {
        dmEnv.removalSeq = 0;
        dmEnv.removedAt = {};
      }
    });

    describe('a read-only conversation (the other side\'s account was deleted)', () => {
      const readOnly = {
        id: 'conv-ro',
        participant: { id: 'deleted:conv-ro', username: 'deleted', displayName: 'Deleted user', avatarUrl: null },
        participantDeleted: true,
      };
      afterEach(() => {
        dmEnv.conversations = [];
      });

      it('joinDMCall refuses before anything: no voice channel left, no microphone, no join, no device-list request', async () => {
        dmEnv.conversations = [readOnly];
        useVoiceStore.getState().setLocalUserId('me');
        useVoiceStore.setState({ activeChannelId: 'ch-ok' });
        const leaveChannel = vi.spyOn(useVoiceStore.getState(), 'leaveChannel');
        const getUserMedia = vi.fn();
        vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia } });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await useVoiceStore.getState().joinDMCall('conv-ro');

        expect(leaveChannel).not.toHaveBeenCalled();
        expect(getUserMedia).not.toHaveBeenCalled();
        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
        expect(useVoiceStore.getState().activeChannelId).toBe('ch-ok');
        expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
        expect(warn).toHaveBeenCalledWith('[DMVoice] Refusing a call in a read-only conversation');
        warn.mockRestore();
        useVoiceStore.setState({ activeChannelId: null });
      });

      it('recognised by the placeholder id alone, without the flag', async () => {
        dmEnv.conversations = [{ ...readOnly, participantDeleted: undefined }];
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await useVoiceStore.getState().joinDMCall('conv-ro');
        expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
        warn.mockRestore();
      });

      it('accepting a ring of that conversation joins nothing and drops the ring', async () => {
        dmEnv.conversations = [readOnly];
        useVoiceStore.setState({ incomingCall: { conversationId: 'conv-ro', from: peerUser } });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await useVoiceStore.getState().acceptCall();

        expect(useVoiceStore.getState().incomingCall).toBeNull();
        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
        expect(socketEmit().mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
        warn.mockRestore();
      });

      it('another conversation still calls as before', async () => {
        dmEnv.conversations = [readOnly, { id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } }];
        useVoiceStore.getState().setLocalUserId('me');

        await useVoiceStore.getState().joinDMCall('conv-1');

        expect(socketEmit()).toHaveBeenCalledWith('dm:voice:join', 'conv-1', expect.objectContaining({ deviceId: 'device-me000001' }));
      });
    });
  });
});

// ─── Voice occupancy lists vs. a socket reconnect ────────────────────────────

function vu(id: string, overrides: Partial<VoiceUser> = {}): VoiceUser {
  return {
    id, username: id, displayName: id, avatarUrl: null,
    selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false,
    ...overrides,
  };
}

describe('voiceStore — socket reconnect clears stale voice occupancy', () => {
  // This describe's own socket: the shared mock may carry one-shot return
  // values an earlier test queued, and the handler must emit on the very
  // object these assertions watch
  const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };

  beforeEach(() => {
    // A full leave first: an earlier test's secure join leaves the module-level
    // secure-session marker behind, and the reconnect handler routes a channel
    // it matches through the secure re-join instead of the plain re-emit
    useVoiceStore.getState().leaveChannel();
    vi.mocked(getSocket).mockReset();
    vi.mocked(getSocket).mockReturnValue(socket as never);
    socket.emit.mockClear();
    useVoiceStore.setState({
      localUserId: 'me',
      activeChannelId: null,
      activeVoiceServerId: null,
      dmCallConversationId: null,
      // The flags travel with the re-join; an earlier toggleMute test leaves them set
      selfMute: false,
      selfDeaf: false,
      channelUsers: new Map(),
      channelServers: new Map(),
    });
  });

  afterEach(() => {
    useVoiceStore.getState().stopLatencyMeasurement();
  });

  it('registers exactly one reconnect handler at module load', () => {
    expect(typeof reconnectHandler).toBe('function');
  });

  describe('the re-join of a DM call', () => {
    afterEach(() => {
      dmEnv.conversations = [];
      useVoiceStore.setState({ dmCallConversationId: null });
    });

    it('re-joins a live conversation\'s call, saying it is a re-join', async () => {
      dmEnv.conversations = [{ id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } }];
      // The place in the call is confirmed (a dm:voice:joined naming this account)
      useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallUsers: [vu('me')] });
      await reconnectHandler();
      // The server answers dm:voice:ended to a re-join whose call is gone,
      // instead of starting a new call that rings the other person
      expect(socket.emit).toHaveBeenCalledWith('dm:voice:join', 'conv-1', expect.objectContaining({ deviceId: 'device-me000001', rejoin: true }));
    });

    describe('a call whose place the server has not confirmed', () => {
      const peerConversation = { id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } };
      const joinKinds = () => socket.emit.mock.calls
        .filter((c) => c[0] === 'dm:voice:join')
        .map((c) => ((c[2] as { rejoin?: boolean } | undefined)?.rejoin === true ? 'rejoin' : 'join'));

      beforeEach(() => {
        useVoiceStore.getState().leaveDMCall();
        useVoiceStore.setState({ dmCallUsers: [] });
        dmEnv.conversations = [peerConversation];
        socket.emit.mockClear();
      });

      afterEach(() => {
        useVoiceStore.getState().leaveDMCall();
        useVoiceStore.setState({ dmCallUsers: [] });
        e2eEnv.ready = true;
      });

      it('a reconnect while the first join is unanswered sends a plain join, and a marked end does not end the call', async () => {
        await useVoiceStore.getState().joinDMCall('conv-1');
        await reconnectHandler();
        expect(joinKinds()).toEqual(['join', 'join']);

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1', rejoin: true });
        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
      });

      it('a reconnect while joinDMCall waits for the device id sends nothing marked', async () => {
        e2eEnv.ready = false;
        const joining = useVoiceStore.getState().joinDMCall('conv-1');
        await flushAsync();
        const reconnecting = reconnectHandler();
        await flushAsync();
        e2eEnv.ready = true;
        for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
        await Promise.all([joining, reconnecting]);

        expect(joinKinds()).not.toContain('rejoin');
        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
      });

      it('a reconnect with only the other person in the call list sends a plain join', async () => {
        await useVoiceStore.getState().joinDMCall('conv-1');
        useVoiceStore.setState({ dmCallUsers: [vu('peer-x')] });
        await reconnectHandler();
        expect(joinKinds()).toEqual(['join', 'join']);
      });

      it('a reconnect after a dm:voice:joined naming this account sends the re-join, and a marked end ends the call', async () => {
        await useVoiceStore.getState().joinDMCall('conv-1');
        useVoiceStore.getState().addDMCallUser(vu('me'));
        await reconnectHandler();
        expect(joinKinds()).toEqual(['join', 'rejoin']);

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1', rejoin: true });
        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
      });
    });

    it('the call ends while its device id resolves (the E2E start in flight): nothing is re-joined', async () => {
      dmEnv.conversations = [{ id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } }];
      useVoiceStore.setState({ dmCallConversationId: 'conv-1' });
      e2eEnv.ready = false;
      try {
        const done = reconnectHandler();
        await flushAsync();
        // The other person hung up meanwhile (dm:voice:ended)
        useVoiceStore.getState().handleDMCallEnded();
        e2eEnv.ready = true;
        for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
        await done;

        expect(socket.emit.mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
      } finally {
        e2eEnv.ready = true;
      }
    });

    it('a mute, a deafen and push-to-talk chosen while the device id resolves are what the re-join states', async () => {
      dmEnv.conversations = [{ id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } }];
      const joinState = () => {
        const joins = socket.emit.mock.calls.filter((c) => c[0] === 'dm:voice:join');
        expect(joins).toHaveLength(1);
        return joins[0][2] as { selfMute: boolean; selfDeaf: boolean };
      };
      const held = async (change: () => void) => {
        socket.emit.mockClear();
        useVoiceStore.setState({ dmCallConversationId: 'conv-1', selfMute: false, selfDeaf: false });
        e2eEnv.ready = false;
        const done = reconnectHandler();
        await flushAsync();
        change();
        e2eEnv.ready = true;
        for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
        await done;
        return joinState();
      };
      try {
        expect(await held(() => useVoiceStore.setState({ selfMute: true, selfDeaf: true }))).toMatchObject({ selfMute: true, selfDeaf: true });
        expect(await held(() => {})).toMatchObject({ selfMute: false, selfDeaf: false });
        expect(await held(() => useSettingsStore.setState({ voiceMode: 'push_to_talk' }))).toMatchObject({ selfMute: true });
      } finally {
        e2eEnv.ready = true;
        useSettingsStore.setState({ voiceMode: 'voice_activity' });
        useVoiceStore.getState().leaveDMCall();
        useVoiceStore.setState({ selfMute: false, selfDeaf: false });
      }
    });

    it('another call begins while the device id resolves: the old one is not re-joined', async () => {
      dmEnv.conversations = [
        { id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } },
        { id: 'conv-2', participant: { id: 'peer-y', username: 'other', displayName: 'Other', avatarUrl: null } },
      ];
      useVoiceStore.setState({ dmCallConversationId: 'conv-1' });
      e2eEnv.ready = false;
      try {
        const done = reconnectHandler();
        await flushAsync();
        const answered = useVoiceStore.getState().joinDMCall('conv-2');
        e2eEnv.ready = true;
        for (const cb of e2eEnv.subscribers.splice(0)) cb({ ready: true, error: null });
        await Promise.all([done, answered]);

        const joins = socket.emit.mock.calls.filter((c) => c[0] === 'dm:voice:join');
        expect(joins.map((c) => c[1])).toEqual(['conv-2']);
        expect(joins[0][2]).not.toHaveProperty('rejoin');
      } finally {
        e2eEnv.ready = true;
      }
    });

    describe('the server\'s dm:voice:ended', () => {
      const peerConversation = { id: 'conv-1', participant: { id: 'peer-x', username: 'peer', displayName: 'Peer', avatarUrl: null } };
      const ring = { conversationId: 'conv-1', from: vu('peer-x') };

      afterEach(() => {
        useVoiceStore.setState({ incomingCall: null });
      });

      /** In conv-1's call, re-joined after a reconnect. */
      async function reJoined() {
        dmEnv.conversations = [peerConversation];
        // The place in the call is confirmed (a dm:voice:joined naming this account)
        useVoiceStore.setState({ dmCallConversationId: 'conv-1', dmCallUsers: [vu('me')] });
        await reconnectHandler();
        expect(socket.emit).toHaveBeenCalledWith('dm:voice:join', 'conv-1', expect.objectContaining({ rejoin: true }));
      }

      it('the answer to the re-join, while its call is still the current one, ends that call', async () => {
        await reJoined();

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1', rejoin: true });

        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
      });

      it('a late answer to the re-join, after the call was hung up and placed again with the same person, ends nothing', async () => {
        await reJoined();
        useVoiceStore.getState().leaveDMCall();
        await useVoiceStore.getState().joinDMCall('conv-1');
        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
        const endCalls = cc.endCallSignaling.mock.calls.length;
        socket.emit.mockClear();

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1', rejoin: true });
        await flushAsync();

        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
        expect(socket.emit).not.toHaveBeenCalledWith('dm:voice:leave', expect.anything());
        expect(cc.endCallSignaling.mock.calls.length).toBe(endCalls);
      });

      it('a late answer to the re-join leaves the same person\'s new ring alone', async () => {
        await reJoined();
        useVoiceStore.getState().leaveDMCall();
        useVoiceStore.getState().setIncomingCall(ring);

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1', rejoin: true });

        expect(useVoiceStore.getState().incomingCall).toEqual(ring);
      });

      it('a marked answer this device sent no re-join for ends nothing', () => {
        // beforeEach's leave moved the generation past any earlier re-join
        useVoiceStore.setState({ dmCallConversationId: 'conv-1' });

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1', rejoin: true });

        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
      });

      it('an unmarked end is unchanged: it ends the current call of that conversation, whichever session sent what', async () => {
        await reJoined();
        useVoiceStore.getState().leaveDMCall();
        await useVoiceStore.getState().joinDMCall('conv-1');

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1' });

        expect(useVoiceStore.getState().dmCallConversationId).toBeNull();
        // Without emitting dm:voice:leave back: the server ended it
        expect(socket.emit.mock.calls.filter((c) => c[0] === 'dm:voice:leave')).toHaveLength(1); // the hang-up above
      });

      it('an unmarked end drops the ring of that conversation, and only of that one', () => {
        useVoiceStore.setState({ incomingCall: ring });

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-2' });
        expect(useVoiceStore.getState().incomingCall).toEqual(ring);

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-1' });
        expect(useVoiceStore.getState().incomingCall).toBeNull();
      });

      it('an unmarked end of another conversation leaves the current call alone', () => {
        useVoiceStore.setState({ dmCallConversationId: 'conv-1' });

        useVoiceStore.getState().handleDMVoiceEnded({ conversationId: 'conv-2' });

        expect(useVoiceStore.getState().dmCallConversationId).toBe('conv-1');
      });
    });

    it('never re-joins a call of a conversation that turned read-only meanwhile', async () => {
      dmEnv.conversations = [{ id: 'conv-ro', participant: { id: 'deleted:conv-ro', username: 'deleted', displayName: 'Deleted user', avatarUrl: null }, participantDeleted: true }];
      useVoiceStore.setState({ dmCallConversationId: 'conv-ro' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await reconnectHandler();
      expect(socket.emit.mock.calls.filter((c) => c[0] === 'dm:voice:join')).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith('[DMVoice] Not re-joining a call in a read-only conversation');
      warn.mockRestore();
    });
  });

  it('empties every voice list on reconnect, even when not in voice — the server only replays occupied channels', () => {
    // A channel that emptied while the socket was gone is never replayed, so
    // its last known occupants stayed on screen for good
    useVoiceStore.setState({
      channelUsers: new Map([['ch-emptied', [vu('ghost')]], ['ch-busy', [vu('peer')]]]),
      channelServers: new Map([['ch-emptied', 'srv-1'], ['ch-busy', 'srv-1']]),
    });

    void reconnectHandler();

    expect(useVoiceStore.getState().channelUsers.size).toBe(0);
    // The channel → server map is a fact about channels, not occupants: kept
    expect(useVoiceStore.getState().channelServers.get('ch-emptied')).toBe('srv-1');
  });

  it('clears SYNCHRONOUSLY, before the re-join of the active channel goes out', async () => {
    useVoiceStore.setState({
      activeChannelId: 'ch-reconnect',
      activeVoiceServerId: 'srv-1',
      channelUsers: new Map([['ch-reconnect', [vu('me'), vu('ghost')]]]),
    });
    const socketEmit = socket.emit;

    const done = reconnectHandler();
    // Nothing has been awaited yet: the replay that follows the server's
    // CONNECT packet cannot be processed before this ran
    expect(useVoiceStore.getState().channelUsers.size).toBe(0);
    expect(socketEmit).not.toHaveBeenCalledWith('voice:join', expect.anything(), expect.anything());

    await done;

    // No microphone is held in this test, so the re-join states it muted
    expect(socketEmit).toHaveBeenCalledWith('voice:join', 'ch-reconnect', expect.objectContaining({ selfMute: true, selfDeaf: false }));
    expect(useVoiceStore.getState().activeChannelId).toBe('ch-reconnect');
  });

  it('a replay after the clear rebuilds the list from the server\'s truth', () => {
    useVoiceStore.setState({ channelUsers: new Map([['ch-emptied', [vu('ghost')]]]) });

    void reconnectHandler();
    useVoiceStore.getState().setChannelUsers('ch-busy', [vu('peer')], 'srv-1');

    const lists = useVoiceStore.getState().channelUsers;
    expect([...lists.keys()]).toEqual(['ch-busy']);
    expect(lists.get('ch-busy')).toEqual([vu('peer')]);
  });
});

describe('voiceStore — addUserToChannel re-announcement of a listed participant', () => {
  beforeEach(() => {
    useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, channelUsers: new Map() });
  });

  it('refreshes the flags of a plaintext participant already listed instead of keeping the stale row', () => {
    // A ghost row (a missed voice:user_left before this re-join) kept the
    // flags of the session that ended
    useVoiceStore.setState({ channelUsers: new Map([['ch-ok', [vu('peer', { selfMute: false, selfDeaf: false })]]]) });

    useVoiceStore.getState().addUserToChannel('ch-ok', vu('peer', { selfMute: true, selfDeaf: true }), 'srv-1');

    const list = useVoiceStore.getState().channelUsers.get('ch-ok')!;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'peer', selfMute: true, selfDeaf: true });
  });

  it('still appends a participant that was not listed', () => {
    useVoiceStore.setState({ channelUsers: new Map([['ch-ok', [vu('peer')]]]) });

    useVoiceStore.getState().addUserToChannel('ch-ok', vu('other'), 'srv-1');

    expect(useVoiceStore.getState().channelUsers.get('ch-ok')!.map((u) => u.id)).toEqual(['peer', 'other']);
    expect(useVoiceStore.getState().channelServers.get('ch-ok')).toBe('srv-1');
  });
});

describe('voiceStore — secure voice re-announcement keying (spec 21)', () => {
  const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };

  beforeEach(async () => {
    useVoiceStore.getState().leaveChannel();
    vi.mocked(getSocket).mockReset();
    vi.mocked(getSocket).mockReturnValue(socket as never);
    svk.onParticipantJoined.mockClear();
    useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, selfMute: false, selfDeaf: false, channelUsers: new Map() });
    // A live secure session on ch-sec: the join path registers it
    await useVoiceStore.getState().joinChannel('ch-sec', 'srv-1', { secure: true });
    expect(useVoiceStore.getState().activeChannelId).toBe('ch-sec');
  });

  afterEach(() => {
    useVoiceStore.getState().leaveChannel();
  });

  it('a secure session that cannot start says why: "try again", or the newer-vault sentence when a newer version wrote this device’s vault', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // this describe's own start: whatever an earlier test left (its own beforeEach resets nothing of E2E)
    e2eEnv.startFailureKind = null;
    try {
      useVoiceStore.getState().leaveChannel();
      svk.beginSecureVoiceSession.mockRejectedValueOnce(new Error('e2e service not initialized'));
      await useVoiceStore.getState().joinChannel('ch-sec', 'srv-1', { secure: true });
      expect(toastError).toHaveBeenLastCalledWith(i18n.t('secureVoice.cantJoin'));
      expect(useVoiceStore.getState().activeChannelId).toBeNull();

      e2eEnv.startFailureKind = 'vault-newer';
      svk.beginSecureVoiceSession.mockRejectedValueOnce(new Error('e2e service not initialized'));
      await useVoiceStore.getState().joinChannel('ch-sec', 'srv-1', { secure: true });
      expect(toastError).toHaveBeenLastCalledWith(i18n.t('e2e.vaultNewerBrowser'));
      expect(useVoiceStore.getState().activeChannelId).toBeNull();
    } finally {
      e2eEnv.startFailureKind = null;
      toastError.mockRestore();
      error.mockRestore();
    }
  });

  it('a secure session that cannot start says nothing when another join or leave came while its words were read', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    e2eEnv.startFailureKind = 'vault-newer';
    try {
      useVoiceStore.getState().leaveChannel();
      svk.beginSecureVoiceSession.mockRejectedValueOnce(new Error('e2e service not initialized'));
      // the session moves on while the store is read for the toast's words
      e2eEnv.onKindRead = () => useVoiceStore.getState().leaveChannel();
      await useVoiceStore.getState().joinChannel('ch-sec', 'srv-1', { secure: true });
      expect(toastError).not.toHaveBeenCalled();
      expect(useVoiceStore.getState().activeChannelId).toBeNull();
    } finally {
      e2eEnv.onKindRead = null;
      e2eEnv.startFailureKind = null;
      toastError.mockRestore();
      error.mockRestore();
    }
  });

  it('a same-session re-announcement refreshes the row but NEVER keys the peer again', async () => {
    const peer = vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0001' });
    useVoiceStore.getState().addUserToChannel('ch-sec', peer, 'srv-1');
    await flushAsync();
    expect(svk.onParticipantJoined).toHaveBeenCalledTimes(1);
    expect(svk.onParticipantJoined).toHaveBeenCalledWith('ch-sec', peer, { initialReplay: false });

    useVoiceStore.getState().addUserToChannel('ch-sec', { ...peer, selfMute: true }, 'srv-1');
    await flushAsync();

    expect(svk.onParticipantJoined).toHaveBeenCalledTimes(1);
    const list = useVoiceStore.getState().channelUsers.get('ch-sec')!;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'peer', selfMute: true, deviceId: 'device-peer0001', epoch: 'epochPEER0001' });
  });

  it('a re-announcement with a NEW device or epoch keys the peer again (their re-pin must run)', async () => {
    const peer = vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0001' });
    useVoiceStore.getState().addUserToChannel('ch-sec', peer, 'srv-1');
    await flushAsync();

    const rejoined = { ...peer, epoch: 'epochPEER0002' };
    useVoiceStore.getState().addUserToChannel('ch-sec', rejoined, 'srv-1');
    await flushAsync();

    expect(svk.onParticipantJoined).toHaveBeenCalledTimes(2);
    expect(svk.onParticipantJoined).toHaveBeenLastCalledWith('ch-sec', rejoined, { initialReplay: false });
    const list = useVoiceStore.getState().channelUsers.get('ch-sec')!;
    expect(list).toHaveLength(1);
    expect(list[0].epoch).toBe('epochPEER0002');
  });

  it('the local user\'s own echo is never keyed', async () => {
    useVoiceStore.getState().addUserToChannel('ch-sec', vu('me', { deviceId: 'device-me000001', epoch: 'epochME000001' }), 'srv-1');
    await flushAsync();

    expect(svk.onParticipantJoined).not.toHaveBeenCalled();
  });

  describe('a departure naming an E2E epoch', () => {
    const listed = vu('peer', { deviceId: 'device-peer0001', epoch: 'epochPEER0002' });

    beforeEach(async () => {
      useVoiceStore.getState().addUserToChannel('ch-sec', listed, 'srv-1');
      await flushAsync();
      svk.onParticipantLeft.mockClear();
    });

    it('of a session other than the one listed changes nothing', async () => {
      const applied = useVoiceStore.getState().removeUserFromChannel('ch-sec', 'peer', 'epochPEER0001');
      await flushAsync();

      expect(applied).toBe(false);
      expect(useVoiceStore.getState().channelUsers.get('ch-sec')).toEqual([listed]);
      expect(svk.onParticipantLeft).not.toHaveBeenCalled();
    });

    it('of the session listed removes the row and passes the epoch on', async () => {
      const applied = useVoiceStore.getState().removeUserFromChannel('ch-sec', 'peer', 'epochPEER0002');
      await flushAsync();

      expect(applied).toBe(true);
      expect(useVoiceStore.getState().channelUsers.get('ch-sec')).toBeUndefined();
      expect(svk.onParticipantLeft).toHaveBeenCalledWith('ch-sec', 'peer', 'epochPEER0002');
    });

    it('without an epoch applies as before', async () => {
      const applied = useVoiceStore.getState().removeUserFromChannel('ch-sec', 'peer');
      await flushAsync();

      expect(applied).toBe(true);
      expect(useVoiceStore.getState().channelUsers.get('ch-sec')).toBeUndefined();
      expect(svk.onParticipantLeft).toHaveBeenCalledWith('ch-sec', 'peer', undefined);
    });

    it('for a row listed without an epoch applies as before', async () => {
      useVoiceStore.setState({ channelUsers: new Map([['ch-sec', [vu('peer')]]]) });

      const applied = useVoiceStore.getState().removeUserFromChannel('ch-sec', 'peer', 'epochPEER0001');
      await flushAsync();

      expect(applied).toBe(true);
      expect(useVoiceStore.getState().channelUsers.get('ch-sec')).toBeUndefined();
      expect(svk.onParticipantLeft).toHaveBeenCalledWith('ch-sec', 'peer', 'epochPEER0001');
    });
  });
});

describe('voiceStore — snapshot replays vs. the channel being re-joined', () => {
  beforeEach(() => {
    useVoiceStore.getState().leaveChannel();
    useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, channelUsers: new Map(), channelServers: new Map() });
  });

  it('ignores a connect-time snapshot for the ACTIVE channel (the re-join replays it, and the snapshot can land after)', () => {
    useVoiceStore.setState({ activeChannelId: 'ch-live', channelUsers: new Map([['ch-live', [vu('me'), vu('peer')]]]) });

    useVoiceStore.getState().setChannelUsers('ch-live', [vu('me-old'), vu('left-peer')], 'srv-1', 'connect');

    expect(useVoiceStore.getState().channelUsers.get('ch-live')!.map((u) => u.id)).toEqual(['me', 'peer']);
  });

  it('applies a connect-time snapshot for every OTHER channel', () => {
    useVoiceStore.setState({ activeChannelId: 'ch-live' });

    useVoiceStore.getState().setChannelUsers('ch-other', [vu('a'), vu('b')], 'srv-1', 'connect');

    expect(useVoiceStore.getState().channelUsers.get('ch-other')!.map((u) => u.id)).toEqual(['a', 'b']);
    expect(useVoiceStore.getState().channelServers.get('ch-other')).toBe('srv-1');
  });

  it('applies the JOIN replay (no source) for the active channel, as before', () => {
    useVoiceStore.setState({ activeChannelId: 'ch-live', channelUsers: new Map([['ch-live', [vu('stale')]]]) });

    useVoiceStore.getState().setChannelUsers('ch-live', [vu('peer')], 'srv-1');

    expect(useVoiceStore.getState().channelUsers.get('ch-live')!.map((u) => u.id)).toEqual(['peer']);
  });

  it('applies a connect-time snapshot when not in voice at all', () => {
    useVoiceStore.getState().setChannelUsers('ch-any', [vu('a')], 'srv-1', 'connect');

    expect(useVoiceStore.getState().channelUsers.get('ch-any')).toHaveLength(1);
  });
});

describe('voiceStore — handleVoiceError (channel-scoped notices)', () => {
  const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };

  beforeEach(() => {
    useVoiceStore.getState().leaveChannel();
    vi.mocked(getSocket).mockReset();
    vi.mocked(getSocket).mockReturnValue(socket as never);
    socket.emit.mockClear();
    useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, activeVoiceServerId: null, dmCallConversationId: null, channelUsers: new Map() });
  });

  it('a notice scoped to the channel we are in ends the call and is acted on', () => {
    useVoiceStore.setState({ activeChannelId: 'ch-a', activeVoiceServerId: 'srv-1' });

    const acted = useVoiceStore.getState().handleVoiceError({ message: 'Your voice session moved to another device.', channelId: 'ch-a' });

    expect(acted).toBe(true);
    expect(useVoiceStore.getState().activeChannelId).toBeNull();
    expect(socket.emit).toHaveBeenCalledWith('voice:leave');
  });

  it('a notice scoped to a channel we have since LEFT is ignored: it must not end the call we are in now', () => {
    // Device A was in C, device B joined C (notice to A in flight), A moved to
    // E and evicted B in turn; A's late notice about C must leave E alone
    useVoiceStore.setState({ activeChannelId: 'ch-e', activeVoiceServerId: 'srv-1' });

    const acted = useVoiceStore.getState().handleVoiceError({ message: 'Your voice session moved to another device.', channelId: 'ch-c' });

    expect(acted).toBe(false);
    expect(useVoiceStore.getState().activeChannelId).toBe('ch-e');
    expect(socket.emit).not.toHaveBeenCalledWith('voice:leave');
  });

  it('an unscoped error ends whatever is active (a server voice channel), as before', () => {
    useVoiceStore.setState({ activeChannelId: 'ch-a', activeVoiceServerId: 'srv-1' });

    expect(useVoiceStore.getState().handleVoiceError({ message: 'Voice server unavailable. Please try again later.' })).toBe(true);
    expect(useVoiceStore.getState().activeChannelId).toBeNull();
  });

  it('an unscoped error with nothing active still reports acted (the message is shown)', () => {
    expect(useVoiceStore.getState().handleVoiceError({ message: 'Voice channels are currently disabled' })).toBe(true);
    expect(socket.emit).not.toHaveBeenCalledWith('voice:leave');
  });
});

// The server's voice:rejoin: the node that held this client's session ended
// it (the channel is no longer that node's, or the session's join failed
// there). The store joins again through
// the same body as a failed transport, its retry cap included, and only for
// the session the event names by its send transport.

/** mediasoup Devices whose transports are fakes carrying the ids the server
 *  sent; `fail(id)` fails one's connection as a lost DTLS link does. */
function fakeTransports() {
  const made: Array<{ id: string; closed: boolean; close: ReturnType<typeof vi.fn> }> = [];
  const onState = new Map<string, (state: string) => void>();
  vi.mocked(Device).mockImplementation(function fakeDevice() {
    const make = (options: { id: string }) => {
      const transport = {
        id: options.id,
        closed: false,
        on: vi.fn((event: string, handler: (state: string) => void) => {
          if (event === 'connectionstatechange') onState.set(options.id, handler);
        }),
        close: vi.fn(() => { transport.closed = true; }),
        produce: vi.fn(),
      };
      made.push(transport);
      return transport;
    };
    return { load: vi.fn(async () => {}), rtpCapabilities: {}, canProduce: () => false, createSendTransport: make, createRecvTransport: make };
  } as never);
  const created = (sendId: string) => ({
    routerRtpCapabilities: {},
    sendTransport: { id: sendId, iceParameters: {}, iceCandidates: [], dtlsParameters: {} },
    recvTransport: { id: `${sendId}-recv`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} },
  });
  return {
    made,
    /** The server's voice:transport_created for a session whose send transport is `sendId`. */
    connect: (sendId: string) => useVoiceStore.getState().handleTransportCreated(created(sendId) as never),
    fail: (id: string) => onState.get(id)!('failed'),
  };
}

describe('voiceStore — handleVoiceRejoin', () => {
  const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  let toastError: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    useVoiceStore.getState().leaveChannel();
    vi.mocked(getSocket).mockReset();
    vi.mocked(getSocket).mockReturnValue(socket as never);
    const { toast } = await import('../../stores/toastStore');
    toastError = vi.spyOn(toast, 'error');
    svk.beginSecureVoiceSession.mockClear();
    useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, activeVoiceServerId: null, dmCallConversationId: null, selfMute: false, selfDeaf: false, channelUsers: new Map() });
    // A plaintext session in ch-ok, with its retry count at 0
    await useVoiceStore.getState().joinChannel('ch-ok', 'srv-1');
    socket.emit.mockClear();
  });

  afterEach(() => {
    toastError.mockRestore();
    useVoiceStore.getState().leaveChannel();
    vi.mocked(Device).mockReset();
  });

  const joinEmits = () => socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:join');

  it('a notice about another channel, or a payload that is no channel id, changes nothing', () => {
    expect(useVoiceStore.getState().handleVoiceRejoin('ch-other')).toBe(false);
    expect(useVoiceStore.getState().handleVoiceRejoin(undefined as never)).toBe(false);
    expect(useVoiceStore.getState().handleVoiceRejoin('')).toBe(false);
    expect(socket.emit).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().activeChannelId).toBe('ch-ok');
  });

  it('with nothing active it changes nothing', () => {
    useVoiceStore.getState().leaveChannel();
    socket.emit.mockClear();
    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok')).toBe(false);
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('for the channel this client is in, joins it again as a failed transport does: the light re-emit, the channel kept, the connection-lost notice', () => {
    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok')).toBe(true);

    expect(joinEmits()).toEqual([['voice:join', 'ch-ok', { selfMute: true, selfDeaf: false }]]);
    expect(useVoiceStore.getState().activeChannelId).toBe('ch-ok');
    expect(useVoiceStore.getState().activeVoiceServerId).toBe('srv-1');
    expect(socket.emit).not.toHaveBeenCalledWith('voice:leave');
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('1/3'));
  });

  it('shares the failed transport\'s retry cap: past it the client tells the user and leaves', () => {
    for (let i = 0; i < 3; i++) expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok')).toBe(true);
    expect(joinEmits()).toHaveLength(3);

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok')).toBe(true);
    expect(joinEmits()).toHaveLength(3);
    expect(socket.emit).toHaveBeenCalledWith('voice:leave');
    expect(useVoiceStore.getState().activeChannelId).toBeNull();
    expect(toastError).toHaveBeenLastCalledWith(expect.stringContaining('rejoin manually'));
  });

  it('naming the current send transport, it acts: that session\'s media goes and the join is sent again', async () => {
    const t = fakeTransports();
    await t.connect('tr-cur-1');
    socket.emit.mockClear();

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok', 'tr-cur-1')).toBe(true);

    expect(joinEmits()).toHaveLength(1);
    expect(t.made.find((x) => x.id === 'tr-cur-1')!.closed).toBe(true);
    expect(useVoiceStore.getState().msSendTransport).toBeNull();
  });

  it('without an id while a send transport is held (an older server), it acts as before', async () => {
    const t = fakeTransports();
    await t.connect('tr-old-srv-1');
    socket.emit.mockClear();

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok')).toBe(true);
    expect(joinEmits()).toHaveLength(1);
  });

  it('naming a send transport already replaced (the client joined again by itself), it is ignored: the new session untouched, no retry spent', async () => {
    const debug = vi.spyOn(console, 'log').mockImplementation(() => {});
    const t = fakeTransports();
    await t.connect('tr-rep-1');
    t.fail('tr-rep-1'); // the transport fails: the client joins again (1/3)
    await t.connect('tr-rep-2');
    socket.emit.mockClear();
    toastError.mockClear();

    // The old owner's late notice about the first session
    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok', 'tr-rep-1')).toBe(false);

    expect(joinEmits()).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
    // One debug line (development builds only)
    expect(debug).toHaveBeenCalledWith('[Voice] voice:rejoin about an earlier session ignored:', 'tr-rep-1');
    const current = useVoiceStore.getState().msSendTransport as unknown as { id: string; closed: boolean };
    expect(current.id).toBe('tr-rep-2');
    expect(current.closed).toBe(false);
    // The retry it did not spend: the next real loss is the second attempt
    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok', 'tr-rep-2')).toBe(true);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('2/3'));
    debug.mockRestore();
  });

  it('still joining after its own transport failed, a notice naming that failed transport is ignored (one loss, one re-join)', async () => {
    const debug = vi.spyOn(console, 'log').mockImplementation(() => {});
    const t = fakeTransports();
    await t.connect('tr-fail-1');
    t.fail('tr-fail-1'); // joining again: no send transport now
    expect(joinEmits()).toHaveLength(1);
    expect(useVoiceStore.getState().msSendTransport).toBeNull();

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok', 'tr-fail-1')).toBe(false);
    expect(joinEmits()).toHaveLength(1);
    debug.mockRestore();
  });

  it('still joining, a notice naming a transport it never held (the join it is waiting for) acts', async () => {
    const t = fakeTransports();
    await t.connect('tr-held-1');
    t.fail('tr-held-1');
    socket.emit.mockClear();

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-ok', 'tr-never-sent-1')).toBe(true);
    expect(joinEmits()).toHaveLength(1);
  });
});

describe('voiceStore — handleVoiceRejoin in a secure voice channel', () => {
  const socket = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const fixedEpoch = svk.beginSecureVoiceSession.getMockImplementation()!;

  beforeEach(async () => {
    useVoiceStore.getState().leaveChannel();
    vi.mocked(getSocket).mockReset();
    vi.mocked(getSocket).mockReturnValue(socket as never);
    // A new epoch at each session start, as the real module mints one
    let starts = 0;
    svk.beginSecureVoiceSession.mockImplementation(async () => ({
      frames: { onFatal: vi.fn() },
      deviceId: 'device-me000001',
      epoch: `epochME${String(++starts).padStart(6, '0')}`,
    }));
    useVoiceStore.setState({ localUserId: 'me', activeChannelId: null, selfMute: false, selfDeaf: false, channelUsers: new Map() });
    await useVoiceStore.getState().joinChannel('ch-sec', 'srv-1', { secure: true });
  });

  afterEach(() => {
    useVoiceStore.getState().leaveChannel();
    svk.beginSecureVoiceSession.mockImplementation(fixedEpoch);
    vi.mocked(Device).mockReset();
  });

  it('goes through a whole new join: a new secure session, with a fresh epoch, before the join is sent', async () => {
    const firstJoin = socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:join').at(-1)!;
    expect(firstJoin[2]).toMatchObject({ epoch: 'epochME000001' });
    svk.beginSecureVoiceSession.mockClear();
    socket.emit.mockClear();

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-sec')).toBe(true);
    await flushAsync();

    expect(svk.beginSecureVoiceSession).toHaveBeenCalledTimes(1);
    expect(svk.beginSecureVoiceSession.mock.calls[0][0]).toBe('ch-sec');
    const joins = socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:join');
    expect(joins).toHaveLength(1);
    expect(joins[0][1]).toBe('ch-sec');
    expect(joins[0][2]).toMatchObject({ deviceId: 'device-me000001', epoch: 'epochME000002' });
    expect(useVoiceStore.getState().activeChannelId).toBe('ch-sec');
  });

  it('naming its current send transport, it starts the whole new session too', async () => {
    const t = fakeTransports();
    await t.connect('tr-sec-1');
    svk.beginSecureVoiceSession.mockClear();
    socket.emit.mockClear();

    expect(useVoiceStore.getState().handleVoiceRejoin('ch-sec', 'tr-sec-1')).toBe(true);
    await flushAsync();

    expect(svk.beginSecureVoiceSession).toHaveBeenCalledTimes(1);
    const joins = socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:join');
    expect(joins.map((call: unknown[]) => (call[2] as { epoch: string }).epoch)).toEqual(['epochME000002']);
  });
});
