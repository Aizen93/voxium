import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────────────────────

const { mockRouter, mockSendTransport, mockRecvTransport, createFakeProducer, createFakeConsumer } = vi.hoisted(() => {
  let producerSeq = 0;
  let consumerSeq = 0;
  // producerId → kind, so fake consumers inherit the right kind
  const producerKinds = new Map<string, string>();

  /** Fake mediasoup Producer — kind/appData flow through like the real thing */
  const createFakeProducer = (kind: string, appData: Record<string, unknown>) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const producer: any = {
      id: `producer-${++producerSeq}`,
      kind,
      appData,
      paused: false,
      closed: false,
      on: vi.fn(),
    };
    producer.pause = vi.fn(() => { producer.paused = true; });
    producer.resume = vi.fn(() => { producer.paused = false; });
    producer.close = vi.fn(() => { producer.closed = true; });
    producerKinds.set(producer.id, kind);
    return producer;
  };

  /** Fake mediasoup Consumer — kind mirrors the source producer's kind */
  const createFakeConsumer = (producerId: string, kind?: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const consumer: any = {
      id: `consumer-${++consumerSeq}`,
      producerId,
      kind: kind ?? producerKinds.get(producerId) ?? 'audio',
      rtpParameters: {},
      appData: {},
      paused: true,
      closed: false,
      pause: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
    };
    consumer.close = vi.fn(() => { consumer.closed = true; });
    return consumer;
  };

  const mockRouter = {
    rtpCapabilities: { codecs: [], headerExtensions: [] },
    canConsume: vi.fn().mockReturnValue(true),
  };
  const mockSendTransport = {
    id: 'send-transport-1',
    iceParameters: {},
    iceCandidates: [],
    dtlsParameters: {},
    closed: false,
    produce: vi.fn(),
    close: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    setMaxOutgoingBitrate: vi.fn().mockResolvedValue(undefined),
  };
  const mockRecvTransport = {
    id: 'recv-transport-1',
    iceParameters: {},
    iceCandidates: [],
    dtlsParameters: {},
    closed: false,
    consume: vi.fn(),
    close: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    setMaxOutgoingBitrate: vi.fn().mockResolvedValue(undefined),
  };
  return { mockRouter, mockSendTransport, mockRecvTransport, createFakeProducer, createFakeConsumer };
});

// Mock Prisma
vi.mock('../../utils/prisma', () => ({
  prisma: {
    channel: { findUnique: vi.fn() },
    serverMember: { findUnique: vi.fn() },
    user: { findUnique: vi.fn(), findMany: vi.fn() },
  },
}));

// Mock Redis
const mockVoiceRedis = vi.hoisted(() => ({
  multi: vi.fn().mockReturnValue({
    hSet: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    sAdd: vi.fn().mockReturnThis(),
    hDel: vi.fn().mockReturnThis(),
    del: vi.fn().mockReturnThis(),
    sRem: vi.fn().mockReturnThis(),
    get: vi.fn().mockReturnThis(),
    hGetAll: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([]),
  }),
  hSet: vi.fn().mockResolvedValue(1),
  hGetAll: vi.fn().mockResolvedValue({}),
  set: vi.fn().mockResolvedValue('OK'),
  del: vi.fn().mockResolvedValue(1),
  sRem: vi.fn().mockResolvedValue(1),
  sCard: vi.fn().mockResolvedValue(0),
  sMembers: vi.fn().mockResolvedValue([]),
  get: vi.fn().mockResolvedValue(null),
  mGet: vi.fn().mockResolvedValue([]),
  exists: vi.fn().mockResolvedValue(0),
  // Every owner script: answered by answerScript (set up below the imports)
  eval: vi.fn(),
  // eslint-disable-next-line require-yield
  scanIterator: vi.fn().mockImplementation(async function* () { /* default: no keys */ }),
}));
vi.mock('../../utils/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockVoiceRedis),
  NODE_ID: vi.fn().mockReturnValue('test-node-1'),
  isNodeAlive: vi.fn().mockResolvedValue(false),
  socketExistsInCluster: vi.fn().mockResolvedValue(false),
  liveNodeCounts: vi.fn().mockResolvedValue({ total: 1, peers: 0 }),
  // Mirrors the real contract: null when the io has no adapter snapshot
  // (the test io has no of()), a Set when it does, a throw when it is partial
  liveClusterSocketIds: vi.fn().mockResolvedValue(null),
  // No peer can have seen this node dead: occupancy events may go out without
  // a version after the bound, as before (the gate's own tests turn it off)
  heartbeatProvablyFresh: vi.fn().mockReturnValue(true),
}));

// Mock the relay layer — routing decisions are tested here; the relay transport
// itself is covered by voiceRelay.test.ts. Defaults = single-node behavior.
const mockRelay = vi.hoisted(() => ({
  getRemoteSession: vi.fn().mockReturnValue(undefined),
  setRemoteSession: vi.fn(),
  clearRemoteSession: vi.fn(),
  relayVoiceEvent: vi.fn().mockResolvedValue(undefined),
  resolveOrClaimChannelOwner: vi.fn().mockResolvedValue('test-node-1'),
  dropShim: vi.fn(),
}));
vi.mock('../../websocket/voiceRelay', () => mockRelay);

// Mock rate limiter — always allow
vi.mock('../../middleware/rateLimiter', () => ({
  socketRateLimit: vi.fn().mockReturnValue(true),
}));

// Mock feature flags — voice enabled by default
vi.mock('../../utils/featureFlags', () => ({
  isFeatureEnabled: vi.fn().mockReturnValue(true),
}));

// Mock permission calculator — allow by default
vi.mock('../../utils/permissionCalculator', () => ({
  hasChannelPermission: vi.fn().mockResolvedValue(true),
  hasServerPermission: vi.fn().mockResolvedValue(true),
  getHighestRolePosition: vi.fn().mockResolvedValue(Infinity),
  Permissions: { CONNECT: 1n << 14n },
}));

// Mock mediasoup manager — transports can produce/consume with fake objects
vi.mock('../../mediasoup/mediasoupManager', () => ({
  getOrCreateRouter: vi.fn().mockResolvedValue(mockRouter),
  createWebRtcTransport: vi.fn().mockImplementation(() =>
    Promise.resolve({
      ...mockRecvTransport,
      id: `transport-${Math.random()}`,
      close: vi.fn(),
      setMaxOutgoingBitrate: vi.fn().mockResolvedValue(undefined),
      produce: vi.fn().mockImplementation(({ kind, appData }: { kind: string; appData: Record<string, unknown> }) =>
        Promise.resolve(createFakeProducer(kind, appData))),
      consume: vi.fn().mockImplementation(({ producerId }: { producerId: string }) =>
        Promise.resolve(createFakeConsumer(producerId))),
    }),
  ),
  releaseRouter: vi.fn(),
  releaseServerRouters: vi.fn(),
  getRouter: vi.fn().mockReturnValue(mockRouter),
}));

vi.mock('../../mediasoup/mediasoupConfig', () => ({
  RECV_TRANSPORT_MAX_BITRATE: 1500000,
  SCREEN_SHARE_RECV_MAX_BITRATE: 4000000,
}));

// Mock DM voice handler
vi.mock('../../websocket/dmVoiceHandler', () => ({
  leaveCurrentDMVoiceChannel: vi.fn().mockResolvedValue(undefined),
}));

// Mock serverLimits
vi.mock('../../utils/serverLimits', () => ({
  getEffectiveLimits: vi.fn().mockResolvedValue({
    maxChannelsPerServer: 20,
    maxVoiceUsersPerChannel: 12,
    maxCategoriesPerServer: 12,
    maxMembersPerServer: 0,
  }),
}));

import { handleVoiceEvents, leaveCurrentVoiceChannel, clearVoiceState, reapOrphanedRemoteParticipants, dispatchVoiceEvent, handleWorkerDeath, getVoiceDiagnostics, cleanupChannelVoice, cleanupServerVoice, evictUserFromChannelVoice, getVoiceStateForServers, replayVoiceState, VOICE_SESSION_TAKEN_OVER, checkChannelOwnership } from '../../websocket/voiceHandler';
import { VOICE_SPEAK_REFUSED_MESSAGE } from '@voxium/shared';
import {
  OCCUPANCY_VERSION_WAIT_MS, occupancyVersionKey, REAP_SCRIPT, reapScriptArgs,
  JOIN_SCRIPT, LEAVE_SCRIPT, STATE_SCRIPT, SCREEN_SCRIPT, joinScriptArgs, leaveScriptArgs, stateScriptArgs, screenScriptArgs,
} from '../../utils/voiceMirror';
import { prisma } from '../../utils/prisma';
import { socketRateLimit } from '../../middleware/rateLimiter';
import { isFeatureEnabled } from '../../utils/featureFlags';
import { getEffectiveLimits } from '../../utils/serverLimits';

// ─── Owner scripts ──────────────────────────────────────────────────────────
// Every write of a channel's mirror is one owner script (utils/voiceMirror.ts).
// The mocked Redis cannot run Lua: by default each script answers what a
// healthy owner's would, without a version; a test queues the answers it
// needs (a reply, an Error to reject with, or a promise it settles itself).

type ScriptArgs = { keys: string[]; arguments: string[] };
const scriptAnswers = new Map<string, Array<unknown>>();
const DEFAULT_SCRIPT_REPLY = new Map<string, unknown>([
  [JOIN_SCRIPT, [1, null]],
  [LEAVE_SCRIPT, [1, null]],
  [STATE_SCRIPT, [1]],
  [SCREEN_SCRIPT, [1]],
]);

function answerScript(script: string): Promise<unknown> {
  const queued = scriptAnswers.get(script);
  if (queued && queued.length > 0) {
    const answer = queued.shift();
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer);
  }
  return Promise.resolve(DEFAULT_SCRIPT_REPLY.has(script) ? DEFAULT_SCRIPT_REPLY.get(script) : 1);
}

/** The next answers of `script`, in the order its calls are issued. */
function queueScript(script: string, ...answers: unknown[]): void {
  scriptAnswers.set(script, [...(scriptAnswers.get(script) ?? []), ...answers]);
}

/** The arguments of every call of `script`, in order. */
function scriptCalls(script: string): ScriptArgs[] {
  return mockVoiceRedis.eval.mock.calls.filter((call: unknown[]) => call[0] === script).map((call: unknown[]) => call[1] as ScriptArgs);
}

beforeEach(() => {
  scriptAnswers.clear();
  mockVoiceRedis.eval.mockImplementation(answerScript);
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function createMockSocket(userId = 'user-1', socketId = 'socket-1') {
  const handlers = new Map<string, Function>();
  const socket = {
    id: socketId,
    data: { userId, voiceChannelId: undefined as string | undefined },
    join: vi.fn(),
    leave: vi.fn(),
    emit: vi.fn(),
    on: vi.fn((event: string, handler: Function) => {
      handlers.set(event, handler);
    }),
    rooms: new Set<string>(),
  };
  return { socket, handlers };
}

function createMockIO() {
  const emitFn = vi.fn();
  const localEmitFn = vi.fn();
  const socketsJoinFn = vi.fn();
  const socketsLeaveFn = vi.fn();
  return {
    to: vi.fn().mockReturnValue({ emit: emitFn }),
    in: vi.fn().mockReturnValue({ socketsJoin: socketsJoinFn, socketsLeave: socketsLeaveFn }),
    // This node's own sockets only (io.local)
    local: { to: vi.fn().mockReturnValue({ emit: localEmitFn }) },
    sockets: {
      sockets: new Map(),
    },
    _emit: emitFn,
    _localEmit: localEmitFn,
    _socketsJoin: socketsJoinFn,
    _socketsLeave: socketsLeaveFn,
  };
}

/** A departure goes out once its mirror write answered (a few microtasks with
 *  the mocked Redis): let it out before asserting on it, or on its absence. */
function settleDepartures(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('voiceHandler — voice:join', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('rejects non-string channelId', async () => {
    const handler = handlers.get('voice:join')!;
    await handler(123); // not a string
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', expect.anything());
    // Should silently return due to isString check
    expect(socket.join).not.toHaveBeenCalled();
  });

  it('emits error when voice feature is disabled', async () => {
    vi.mocked(isFeatureEnabled).mockReturnValueOnce(false);
    const handler = handlers.get('voice:join')!;
    await handler('channel-1');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice channels are currently disabled' });
  });

  it('emits error when channel not found', async () => {
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce(null);
    const handler = handlers.get('voice:join')!;
    await handler('channel-1');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice channel not found.' });
  });

  it('emits error when channel is not voice type', async () => {
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce({ serverId: 's1', type: 'text' } as any);
    const handler = handlers.get('voice:join')!;
    await handler('channel-1');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice channel not found.' });
  });

  it('emits error when user is not a server member', async () => {
    // TWO lookups: the routing wrapper's opacity check, then the handler's own
    vi.mocked(prisma.channel.findUnique)
      .mockResolvedValueOnce({ serverId: 's1', type: 'voice' } as any)
      .mockResolvedValueOnce({ serverId: 's1', type: 'voice' } as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValueOnce(null);
    const handler = handlers.get('voice:join')!;
    await handler('channel-1');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'You are not a member of this server.' });
  });

  it('does not emit full error when channel is empty and the limit is 1', async () => {
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce({ serverId: 's1', type: 'voice' } as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValueOnce({ userId: 'user-1', serverId: 's1' } as any);
    vi.mocked(getEffectiveLimits).mockResolvedValueOnce({
      maxChannelsPerServer: 20,
      maxVoiceUsersPerChannel: 1,
      maxCategoriesPerServer: 12,
      maxMembersPerServer: 0,
    });
    const handler = handlers.get('voice:join')!;
    await handler('channel-1');
    // An empty channel holds no other occupant: 0 is below the limit of 1, so
    // the "full" error is not emitted
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', { message: 'Voice channel is full' });
  });

  it('emits rate limited when rate limit exceeded', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:join')!;
    await handler('channel-1');
    // Should return early — no channel lookup
    expect(prisma.channel.findUnique).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — voice:transport:connect ACK callback', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('calls ackCallback with error when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const ackCallback = vi.fn();
    const handler = handlers.get('voice:transport:connect')!;
    await handler({ transportId: 'send-transport-1', dtlsParameters: {} }, ackCallback);
    expect(ackCallback).toHaveBeenCalledWith({ error: 'Rate limited' });
  });

  it('calls ackCallback with error when data is invalid', async () => {
    const ackCallback = vi.fn();
    const handler = handlers.get('voice:transport:connect')!;
    await handler({ transportId: '', dtlsParameters: {} }, ackCallback);
    expect(ackCallback).toHaveBeenCalledWith({ error: 'Invalid parameters' });
  });

  it('calls ackCallback with error when data has missing dtlsParameters', async () => {
    const ackCallback = vi.fn();
    const handler = handlers.get('voice:transport:connect')!;
    await handler({ transportId: 'send-transport-1', dtlsParameters: null }, ackCallback);
    expect(ackCallback).toHaveBeenCalledWith({ error: 'Invalid parameters' });
  });

  it('calls ackCallback with error when not in a voice channel', async () => {
    socket.data.voiceChannelId = undefined;
    const ackCallback = vi.fn();
    const handler = handlers.get('voice:transport:connect')!;
    await handler({ transportId: 'send-transport-1', dtlsParameters: { role: 'client' } }, ackCallback);
    expect(ackCallback).toHaveBeenCalledWith({ error: 'Not in a voice channel' });
  });

  it('calls ackCallback with error when user media state not found', async () => {
    socket.data.voiceChannelId = 'channel-999';
    const ackCallback = vi.fn();
    const handler = handlers.get('voice:transport:connect')!;
    await handler({ transportId: 'send-transport-1', dtlsParameters: { role: 'client' } }, ackCallback);
    expect(ackCallback).toHaveBeenCalledWith({ error: 'Voice state not found' });
  });

  it('calls ackCallback with error when transport not found', async () => {
    // Need to set up voice state by pretending user joined
    socket.data.voiceChannelId = 'channel-1';
    // There's no actual voice state in the Map for this test
    const ackCallback = vi.fn();
    const handler = handlers.get('voice:transport:connect')!;
    await handler({ transportId: 'nonexistent-transport', dtlsParameters: { role: 'client' } }, ackCallback);
    // The handler checks for voice state first, then transport — the error depends on
    // whether the user has voice state in the internal Map
    expect(ackCallback).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringMatching(/not found/i) }),
    );
  });

  it('handles missing ackCallback gracefully (no crash)', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:transport:connect')!;
    // Should not throw when ackCallback is undefined
    await handler({ transportId: 'send-transport-1', dtlsParameters: {} }, undefined);
  });
});

describe('voiceHandler — voice:mute', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:mute')!;
    handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('applies a 120/min rate limit (P3)', () => {
    socket.data.voiceChannelId = 'ch-1';
    const handler = handlers.get('voice:mute')!;
    handler(true);
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'voice:mute', 120);
  });

  it('rejects non-boolean muted value', () => {
    const handler = handlers.get('voice:mute')!;
    handler('yes' as any); // not boolean
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when not in a voice channel', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:mute')!;
    handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — voice:deaf', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('applies a 120/min rate limit (P3)', () => {
    socket.data.voiceChannelId = 'ch-1';
    const handler = handlers.get('voice:deaf')!;
    handler(true);
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'voice:deaf', 120);
  });

  it('rejects non-boolean deafened value', () => {
    const handler = handlers.get('voice:deaf')!;
    handler(42 as any);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when not in a voice channel', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:deaf')!;
    handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — voice:speaking', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('rejects non-boolean speaking value', () => {
    const handler = handlers.get('voice:speaking')!;
    handler('true' as any);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when not in a voice channel', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:speaking')!;
    handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — voice:leave', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:leave')!;
    handler();
    expect(socket.leave).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — disconnecting cleanup', () => {
  it('registers a disconnecting handler', () => {
    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
    expect(handlers.has('disconnecting')).toBe(true);
  });

  it('disconnecting handler does not throw when not in a voice channel', () => {
    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    socket.data.voiceChannelId = undefined;
    handleVoiceEvents(io as any, socket as any);
    const handler = handlers.get('disconnecting')!;
    expect(() => handler()).not.toThrow();
  });
});

describe('voiceHandler — leaveCurrentVoiceChannel', () => {
  it('does nothing when voiceChannelId is undefined', () => {
    const { socket } = createMockSocket();
    const io = createMockIO();
    socket.data.voiceChannelId = undefined;
    leaveCurrentVoiceChannel(io as any, socket as any, 'user-1');
    expect(socket.leave).not.toHaveBeenCalled();
    expect(io.to).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — reconnect ownership (CRIT-1)', () => {
  // Uses distinct userIds/channels per test so the module-global voice map can't
  // cross-contaminate (findUserVoiceChannel searches by userId across all channels).
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.channel.findUnique).mockResolvedValue({ serverId: 's1', type: 'voice' } as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValue({ userId: 'x', serverId: 's1' } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'x', username: 'u', displayName: 'U', avatarUrl: null } as any);
    vi.mocked(prisma.user.findMany).mockResolvedValue([] as any);
  });

  it('stale socket disconnect does NOT tear down a session a newer socket took over', async () => {
    // Original socket joins the channel.
    const c1 = createMockSocket('user-A', 'socket-A1');
    const io1 = createMockIO();
    handleVoiceEvents(io1 as any, c1.socket as any);
    await c1.handlers.get('voice:join')!('ch-A');

    // Reconnect: a new socket for the same user (re)joins, force-evicting the old session.
    const c2 = createMockSocket('user-A', 'socket-A2');
    const io2 = createMockIO();
    handleVoiceEvents(io2 as any, c2.socket as any);
    await c2.handlers.get('voice:join')!('ch-A');

    io1._emit.mockClear();

    // The old socket finally times out. Its stale disconnect must NOT remove user-A,
    // whose live session is now owned by socket-A2.
    await c1.handlers.get('disconnecting')!();
    await settleDepartures();
    expect(io1._emit).not.toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-A', userId: 'user-A' });
  });

  it('owning socket disconnect DOES tear down the session', async () => {
    const c1 = createMockSocket('user-B', 'socket-B1');
    const io1 = createMockIO();
    handleVoiceEvents(io1 as any, c1.socket as any);
    await c1.handlers.get('voice:join')!('ch-B');

    io1._emit.mockClear();
    await c1.handlers.get('disconnecting')!();
    await settleDepartures();
    expect(io1._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-B', userId: 'user-B' });
  });

  it('force-evict clears the old socket so its delayed disconnect is a no-op (no crash/leak)', async () => {
    // One shared io, as on a real node — both sockets live in io.sockets.sockets.
    const io = createMockIO();
    const c1 = createMockSocket('user-C', 'socket-C1');
    const c2 = createMockSocket('user-C', 'socket-C2');
    io.sockets.sockets.set('socket-C1', c1.socket);
    io.sockets.sockets.set('socket-C2', c2.socket);
    handleVoiceEvents(io as any, c1.socket as any);
    handleVoiceEvents(io as any, c2.socket as any);

    await c1.handlers.get('voice:join')!('ch-C');
    expect(c1.socket.data.voiceChannelId).toBe('ch-C');

    // Reconnect: the new socket (re)joins and force-evicts the old session.
    await c2.handlers.get('voice:join')!('ch-C');
    // The old socket's voice state must be cleared so its ping-timeout disconnect no-ops.
    expect(c1.socket.data.voiceChannelId).toBeUndefined();

    io._emit.mockClear();
    // The old socket finally disconnects — must NOT tear down the live session.
    await expect((async () => c1.handlers.get('disconnecting')!())()).resolves.not.toThrow();
    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-C', userId: 'user-C' });
  });
});

describe('voiceHandler — clearVoiceState (boot cleanup, multi-node aware)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVoiceRedis.del.mockResolvedValue(1);
    mockVoiceRedis.sMembers.mockResolvedValue([]);
    mockVoiceRedis.get.mockResolvedValue(null);
    mockVoiceRedis.hGetAll.mockResolvedValue({});
    vi.mocked(redisIsNodeAlive).mockResolvedValue(false);
    // eslint-disable-next-line require-yield
    mockVoiceRedis.scanIterator.mockImplementation(async function* () { /* no keys */ });
  });

  it('reaps OWN channels but never touches a live peer node\'s mirror or persistent moderation keys', async () => {
    mockVoiceRedis.sMembers.mockResolvedValue(['ch-own', 'ch-peer']);
    mockVoiceRedis.get.mockImplementation((key: string) => {
      if (key === 'voice:channel:node:ch-own') return Promise.resolve('test-node-1');
      if (key === 'voice:channel:node:ch-peer') return Promise.resolve('peer-node');
      return Promise.resolve(null);
    });
    vi.mocked(redisIsNodeAlive).mockImplementation(async (nodeId: string) => nodeId === 'peer-node');
    mockVoiceRedis.hGetAll.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:users:ch-own' ? { 'u-1': '{}' } : {}));

    mockVoiceRedis.eval.mockResolvedValueOnce([1, V2, ['u-1', '{}']]);

    await clearVoiceState();

    // Own channel reaped in one script, compared on THIS node's id, with the
    // participant's reverse-lookup key declared
    expect(mockVoiceRedis.eval).toHaveBeenCalledTimes(1);
    expect(mockVoiceRedis.eval).toHaveBeenCalledWith(REAP_SCRIPT, reapScriptArgs('ch-own', 'test-node-1', null, ['u-1']));
    // Live peer's channel untouched
    const touched = mockVoiceRedis.eval.mock.calls.flatMap((call: unknown[]) => (call[1] as { keys: string[] }).keys);
    expect(touched).not.toContain('voice:channel:users:ch-peer');
    // Persistent moderation keys never deleted
    const allDeleted = [...touched, ...mockVoiceRedis.del.mock.calls.flat()];
    expect(allDeleted.some((k) => String(k).includes('voice:server_muted') || String(k).includes('voice:server_deafened'))).toBe(false);
  });

  it('an own channel is reaped only while its owner key still names this node: a key written meanwhile keeps the channel, and nothing is announced', async () => {
    mockVoiceRedis.sMembers.mockResolvedValue(['ch-own']);
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:node:ch-own' ? 'test-node-1' : null));
    mockVoiceRedis.hGetAll.mockResolvedValue({ 'u-1': '{}' });
    mockVoiceRedis.eval.mockResolvedValueOnce([0, 'peer-node']);

    const io = createMockIO();
    await clearVoiceState(io as any);

    expect(mockVoiceRedis.eval.mock.calls[0][1].arguments[0]).toBe('test-node-1');
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('an orphaned owner key of this node is reaped compared on this node\'s id', async () => {
    mockVoiceRedis.scanIterator.mockImplementation(async function* (opts: { MATCH?: string }) {
      if (opts?.MATCH === 'voice:channel:node:*') yield ['voice:channel:node:ch-orphan'];
    });
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:node:ch-orphan' ? 'test-node-1' : null));
    mockVoiceRedis.eval.mockResolvedValueOnce([1, V2, []]);

    await clearVoiceState();

    expect(mockVoiceRedis.eval).toHaveBeenCalledWith(REAP_SCRIPT, reapScriptArgs('ch-orphan', 'test-node-1', null, []));
  });

  it('reaps channels owned by DEAD nodes and emits voice:user_left for each ghost', async () => {
    mockVoiceRedis.sMembers.mockResolvedValue(['ch-dead']);
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:node:ch-dead' ? 'gone-node' : null));
    vi.mocked(redisIsNodeAlive).mockResolvedValue(false);
    mockVoiceRedis.hGetAll.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:users:ch-dead' ? { 'u-9': '{}' } : {}));
    mockVoiceRedis.eval.mockResolvedValueOnce([1, V2, ['u-9', '{}']]);

    const io = createMockIO();
    await clearVoiceState(io as any);

    expect(mockVoiceRedis.eval).toHaveBeenCalledWith(REAP_SCRIPT, reapScriptArgs('ch-dead', 'gone-node', null, ['u-9']));
    expect(io.to).toHaveBeenCalledWith('channel:ch-dead');
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-dead', userId: 'u-9', occupancyVersion: V2 });
  });

  it('the departure of a reaped ghost carries the epoch its mirror entry holds, and none when the entry holds no well-formed one', async () => {
    mockVoiceRedis.sMembers.mockResolvedValue(['ch-dead-e2e']);
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:node:ch-dead-e2e' ? 'gone-node' : null));
    vi.mocked(redisIsNodeAlive).mockResolvedValue(false);
    const entries = {
      'u-e1': JSON.stringify({ selfMute: false, selfDeaf: false, e2eDeviceId: 'device-aaaa1111', e2eEpoch: 'epochAAAA0001' }),
      'u-e2': JSON.stringify({ selfMute: false, selfDeaf: false, e2eEpoch: 'no' }),
      'u-e3': 'not json',
      'u-e4': 'null',
    };
    mockVoiceRedis.hGetAll.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:users:ch-dead-e2e' ? entries : {}));
    mockVoiceRedis.eval.mockResolvedValueOnce([1, V2, Object.entries(entries).flat()]);

    const io = createMockIO();
    await clearVoiceState(io as any);

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-dead-e2e', userId: 'u-e1', epoch: 'epochAAAA0001', occupancyVersion: V2 });
    for (const userId of ['u-e2', 'u-e3', 'u-e4']) {
      expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-dead-e2e', userId, occupancyVersion: V2 });
    }
    // Every entry's reverse key is declared, whatever the entry holds
    const keys = (mockVoiceRedis.eval.mock.calls[0][1] as { keys: string[] }).keys;
    for (const userId of ['u-e1', 'u-e2', 'u-e3', 'u-e4']) expect(keys).toContain(`voice:user:${userId}`);
  });

  it('reaps orphaned voice:user keys pointing at channels no longer active', async () => {
    mockVoiceRedis.scanIterator.mockImplementation(async function* (opts: { MATCH?: string }) {
      if (opts?.MATCH === 'voice:user:*') yield ['voice:user:u-orphan'];
    });
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:user:u-orphan' ? 'ch-gone' : null));

    await clearVoiceState();

    expect(mockVoiceRedis.del).toHaveBeenCalledWith('voice:user:u-orphan');
  });

  it('preserves a voice:user key referencing a LIVE peer\'s channel created during our boot (TOCTOU guard)', async () => {
    mockVoiceRedis.scanIterator.mockImplementation(async function* (opts: { MATCH?: string }) {
      if (opts?.MATCH === 'voice:user:*') yield ['voice:user:u-fresh'];
    });
    mockVoiceRedis.get.mockImplementation((key: string) => {
      if (key === 'voice:user:u-fresh') return Promise.resolve('ch-fresh'); // not in our activeSet snapshot
      if (key === 'voice:channel:node:ch-fresh') return Promise.resolve('peer-node');
      return Promise.resolve(null);
    });
    vi.mocked(redisIsNodeAlive).mockImplementation(async (nodeId: string) => nodeId === 'peer-node');

    await clearVoiceState();

    expect(mockVoiceRedis.del).not.toHaveBeenCalledWith('voice:user:u-fresh');
  });

  it('is a no-op when there is nothing stale', async () => {
    await clearVoiceState();
    expect(mockVoiceRedis.del).not.toHaveBeenCalled();
    expect(mockVoiceRedis.eval).not.toHaveBeenCalled();
    const chain = mockVoiceRedis.multi();
    expect(chain.exec).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — handler registration', () => {
  it('registers all 18 expected event handlers', () => {
    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    handleVoiceEvents(io as any, socket as any);

    const expectedEvents = [
      'voice:join',
      'voice:leave',
      'voice:transport:connect',
      'voice:produce',
      'voice:producer:close',
      'voice:rtp_capabilities',
      'voice:consumer:resume',
      'voice:mute',
      'voice:deaf',
      'voice:speaking',
      'voice:server_mute',
      'voice:server_deafen',
      'voice:force_move',
      'voice:e2e:key',
      'voice:e2e:key_request',
      'voice:screen_share:start',
      'voice:screen_share:stop',
      'disconnecting',
    ];

    expect(expectedEvents.length).toBe(18);
    expect(handlers.size).toBe(18);

    for (const event of expectedEvents) {
      expect(handlers.has(event)).toBe(true);
    }
  });

  // The P2P voice:signal of voice channels ended with the SFU; no tagged
  // client (2.0.0, 2.1.x) sends it. Nothing listens for it any more: Socket.IO
  // drops an event without a listener, and it is no longer relayed
  it('no longer listens for the P2P voice:signal (the DM call path, dm:voice:signal, is another handler)', () => {
    const { socket, handlers } = createMockSocket();
    handleVoiceEvents(createMockIO() as any, socket as any);
    expect(handlers.has('voice:signal')).toBe(false);
    expect(socket.on).not.toHaveBeenCalledWith('voice:signal', expect.anything());
  });

  it('a voice:signal an older node still relays during a rolling deploy is dropped quietly on the owner', async () => {
    const io = createMockIO();
    const shim = { id: 'shim-old-node', data: { userId: 'old-1' }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ack = vi.fn();

    await expect(dispatchVoiceEvent(io as any, shim as any, 'voice:signal', [{ to: 'old-2', signal: { type: 'offer' } }], ack)).resolves.toBeUndefined();

    expect(shim.emit).not.toHaveBeenCalled();
    expect(io.to).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    error.mockRestore();
    warn.mockRestore();
  });
});

// ─── voice:server_mute ──────────────────────────────────────────────────────

describe('voiceHandler — voice:server_mute', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:server_mute')!;
    handler({ userId: 'user-2', muted: true });
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects non-object payload', () => {
    const handler = handlers.get('voice:server_mute')!;
    handler('invalid');
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects payload with wrong types', () => {
    const handler = handlers.get('voice:server_mute')!;
    handler({ userId: 123, muted: 'yes' });
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when actor not in a voice channel', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:server_mute')!;
    handler({ userId: 'user-2', muted: true });
    expect(io.to).not.toHaveBeenCalled();
  });
});

// ─── voice:server_deafen ────────────────────────────────────────────────────

describe('voiceHandler — voice:server_deafen', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:server_deafen')!;
    handler({ userId: 'user-2', deafened: true });
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects non-object payload', () => {
    const handler = handlers.get('voice:server_deafen')!;
    handler(null);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects payload with wrong types', () => {
    const handler = handlers.get('voice:server_deafen')!;
    handler({ userId: 'user-2', deafened: 'true' });
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when actor not in a voice channel', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:server_deafen')!;
    handler({ userId: 'user-2', deafened: true });
    expect(io.to).not.toHaveBeenCalled();
  });
});

// ─── voice:force_move ───────────────────────────────────────────────────────

describe('voiceHandler — voice:force_move', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('voice:force_move')!;
    handler({ userId: 'user-2', targetChannelId: 'ch-2' });
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects non-object payload', () => {
    const handler = handlers.get('voice:force_move')!;
    handler(42);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects payload with wrong types', () => {
    const handler = handlers.get('voice:force_move')!;
    handler({ userId: 123, targetChannelId: true });
    expect(io.to).not.toHaveBeenCalled();
  });

  it('does NOT require actor to be in a voice channel (cross-channel move)', async () => {
    // Actor is NOT in any voice channel
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:force_move')!;
    // The handler should still proceed (not return early) and emit voice:error
    // because the target user is not in any voice channel (voiceChannelUsers is empty)
    await handler({ userId: 'user-2', targetChannelId: 'ch-2' });
    // It should emit voice:error "User is not in a voice channel." for the target,
    // NOT silently return like mute/deaf do for actor-not-in-channel
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'User is not in a voice channel.' });
  });

  it('emits error when target user is not in any voice channel', async () => {
    // Actor can be in any state — force_move searches all channels for target
    socket.data.voiceChannelId = 'ch-1';
    const handler = handlers.get('voice:force_move')!;
    await handler({ userId: 'user-99', targetChannelId: 'ch-2' });
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'User is not in a voice channel.' });
  });
});

// ─── deafen-implies-mute ────────────────────────────────────────────────────

describe('voiceHandler — deafen-implies-mute (voice:deaf)', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when not in a voice channel (no crash)', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:deaf')!;
    handler(true);
    // Should not throw or emit
    expect(io.to).not.toHaveBeenCalled();
  });
});

// ─── server-muted blocks unmute ─────────────────────────────────────────────

describe('voiceHandler — server-muted blocks self-unmute (voice:mute)', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
  });

  it('returns early when not in a voice channel', () => {
    socket.data.voiceChannelId = undefined;
    const handler = handlers.get('voice:mute')!;
    // Trying to unmute
    handler(false);
    expect(io.to).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P1 regression tests — screen share protocol (HIGH-1), SPEAK bypass (HIGH-4),
// private-channel broadcasts (HIGH-8), server-deafen enforcement (HIGH-12)
// ═══════════════════════════════════════════════════════════════════════════

import { hasChannelPermission } from '../../utils/permissionCalculator';
import { createWebRtcTransport, getOrCreateRouter } from '../../mediasoup/mediasoupManager';
import { isNodeAlive as redisIsNodeAlive, socketExistsInCluster as redisSocketExists, liveNodeCounts as redisLiveNodeCounts, liveClusterSocketIds as redisLiveSocketIds, heartbeatProvablyFresh as redisHeartbeatFresh } from '../../utils/redis';

/** All transports created since the last vi.clearAllMocks(), in creation order:
 *  [A.send, A.recv, B.send, B.recv, ...] per join. */
async function getCreatedTransports() {
  return Promise.all(vi.mocked(createWebRtcTransport).mock.results.map((r) => r.value));
}

function mockJoinablePrisma() {
  vi.mocked(prisma.channel.findUnique).mockResolvedValue({ serverId: 's1', type: 'voice' } as any);
  vi.mocked(prisma.serverMember.findUnique).mockResolvedValue({ userId: 'x', serverId: 's1' } as any);
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'x', username: 'u', displayName: 'U', avatarUrl: null } as any);
  vi.mocked(prisma.user.findMany).mockResolvedValue([] as any);
}

describe('voiceHandler — voice:produce ACK contract (HIGH-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
  });

  it('acks an error when rate limited (never silent)', async () => {
    const { socket, handlers } = createMockSocket('prod-rl', 'sock-prod-rl');
    handleVoiceEvents(createMockIO() as any, socket as any);
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack);
    expect(ack).toHaveBeenCalledWith({ error: 'Rate limited' });
  });

  it('acks an error on invalid parameters', async () => {
    const { socket, handlers } = createMockSocket('prod-inv', 'sock-prod-inv');
    handleVoiceEvents(createMockIO() as any, socket as any);
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'weird', rtpParameters: {} }, ack);
    expect(ack).toHaveBeenCalledWith({ error: 'Invalid parameters' });
  });

  it('acks an error when not in a voice channel', async () => {
    const { socket, handlers } = createMockSocket('prod-noch', 'sock-prod-noch');
    handleVoiceEvents(createMockIO() as any, socket as any);
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack);
    expect(ack).toHaveBeenCalledWith({ error: 'Not in a voice channel' });
  });

  it('acks the producerId on a successful mic produce', async () => {
    const { socket, handlers } = createMockSocket('prod-ok', 'sock-prod-ok');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-prod-ok');
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack);
    expect(ack).toHaveBeenCalledWith({ producerId: expect.stringMatching(/^producer-/) });
  });

  it('acks an error (does NOT hang) when video is produced without an active screen share', async () => {
    const { socket, handlers } = createMockSocket('prod-vid', 'sock-prod-vid');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-prod-vid');
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, ack);
    expect(ack).toHaveBeenCalledWith({ error: 'Not the active screen sharer' });
  });

  it('replaces an existing producer of the same type instead of leaking it', async () => {
    const { socket, handlers } = createMockSocket('prod-dup', 'sock-prod-dup');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-prod-dup');

    const ack1 = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack1);
    const ack2 = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack2);

    expect(ack2).toHaveBeenCalledWith({ producerId: expect.stringMatching(/^producer-/) });
    // The first mic producer was closed when the second replaced it
    const [sendTransport] = await getCreatedTransports();
    const firstProducer = await sendTransport.produce.mock.results[0].value;
    expect(firstProducer.close).toHaveBeenCalled();
  });

  it('pauses the mic producer at produce time when self-muted, but NOT screen audio', async () => {
    const { socket, handlers } = createMockSocket('prod-mute', 'sock-prod-mute');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-prod-mute', { selfMute: true, selfDeaf: false });

    // Mic while muted → paused immediately
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    const [sendTransport] = await getCreatedTransports();
    const micProducer = await sendTransport.produce.mock.results[0].value;
    expect(micProducer.pause).toHaveBeenCalled();

    // Claim the sharer slot, then produce screen audio → NOT paused despite mute
    handlers.get('voice:screen_share:start')!(vi.fn());
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } },
      vi.fn(),
    );
    const screenAudioProducer = await sendTransport.produce.mock.results[1].value;
    expect(screenAudioProducer.appData).toEqual({ type: 'screen-audio', userId: 'prod-mute' });
    expect(screenAudioProducer.pause).not.toHaveBeenCalled();
  });
});

describe('voiceHandler — SPEAK bypass via client appData (HIGH-4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('treats claimed screen-audio from a NON-sharer as mic audio and enforces SPEAK', async () => {
    const { socket, handlers } = createMockSocket('bypass-1', 'sock-bypass-1');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-bypass-1'); // CONNECT check consumes one allow

    // Deny SPEAK for the produce
    vi.mocked(hasChannelPermission).mockResolvedValueOnce(false);
    const ack = vi.fn();
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } },
      ack,
    );
    expect(ack).toHaveBeenCalledWith({ error: 'You do not have permission to speak in this channel' });
  });

  it('stores server-derived appData — a non-sharer mic claim is forced to type "audio"', async () => {
    const { socket, handlers } = createMockSocket('bypass-2', 'sock-bypass-2');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-bypass-2');

    const ack = vi.fn();
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio', evil: 'field' } },
      ack,
    );
    expect(ack).toHaveBeenCalledWith({ producerId: expect.any(String) });
    const [sendTransport] = await getCreatedTransports();
    // Forced to 'audio' (silence-pausing + mute apply), client fields dropped
    expect(sendTransport.produce).toHaveBeenCalledWith(
      expect.objectContaining({ appData: { type: 'audio', userId: 'bypass-2' } }),
    );
  });

  it('allows screen audio WITHOUT a SPEAK check for the active sharer', async () => {
    const { socket, handlers } = createMockSocket('bypass-3', 'sock-bypass-3');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-bypass-3');
    handlers.get('voice:screen_share:start')!(vi.fn());

    // From here on, ANY permission check would fail — screen audio must not need one
    vi.mocked(hasChannelPermission).mockResolvedValue(false);
    const ack = vi.fn();
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } },
      ack,
    );
    expect(ack).toHaveBeenCalledWith({ producerId: expect.any(String) });
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });
});

describe('voiceHandler — "speaking" is broadcast only for a session holding a microphone producer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockVoiceRedis.get.mockResolvedValue(null);
  });

  const speakingBroadcasts = (io: ReturnType<typeof createMockIO>) =>
    io._emit.mock.calls.filter(([event]) => event === 'voice:speaking').map(([, payload]) => payload);

  async function joined(id: string) {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket(id, `sock-${id}`);
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!(`ch-${id}`);
    return { io, socket, handlers };
  }

  it('a member refused the microphone (no SPEAK) never has "speaking" broadcast, and "not speaking" still goes out', async () => {
    const { io, handlers } = await joined('nomic-1');
    vi.mocked(hasChannelPermission).mockResolvedValueOnce(false); // SPEAK, for the produce
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack);
    expect(ack).toHaveBeenCalledWith({ error: VOICE_SPEAK_REFUSED_MESSAGE });
    io._emit.mockClear();

    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);
    handlers.get('voice:speaking')!(false);
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-1', userId: 'nomic-1', speaking: false }]);
  });

  it('screen audio alone is not a microphone: a sharer without one has no "speaking" broadcast', async () => {
    const { io, handlers } = await joined('nomic-2');
    handlers.get('voice:screen_share:start')!(vi.fn());
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } }, vi.fn());
    io._emit.mockClear();

    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('once the microphone producer is closed, "speaking" is no longer broadcast but "not speaking" is', async () => {
    const { io, handlers } = await joined('nomic-3');
    const ack = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack);
    io._emit.mockClear();
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-3', userId: 'nomic-3', speaking: true }]);

    handlers.get('voice:producer:close')!({ producerId: ack.mock.calls[0][0].producerId });
    io._emit.mockClear();
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);
    handlers.get('voice:speaking')!(false);
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-3', userId: 'nomic-3', speaking: false }]);
  });

  it('a microphone producer closed under the session (still in its map) counts as none', async () => {
    const { io, handlers } = await joined('nomic-4');
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    const transports = await getCreatedTransports();
    const mic = await transports[transports.length - 2].produce.mock.results[0].value;
    mic.closed = true;
    io._emit.mockClear();

    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a "speaking" sent before the microphone producer existed is broadcast when the producer is stored', async () => {
    const { io, handlers } = await joined('nomic-5');
    io._emit.mockClear();
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);

    io.to.mockClear();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-5', userId: 'nomic-5', speaking: true }]);
    // The replay goes to the channel's room and nowhere else
    expect(io.to.mock.calls.map(([room]) => room)).toEqual(['channel:ch-nomic-5']);
  });

  it('a session ended while the produce waits for its permission check gets no replay', async () => {
    const { io, handlers } = await joined('nomic-5b');
    handlers.get('voice:speaking')!(true);
    let allow!: (value: boolean) => void;
    vi.mocked(hasChannelPermission).mockImplementationOnce(() => new Promise<boolean>((resolve) => { allow = resolve; }));
    const producing = handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    await handlers.get('voice:leave')!();
    io._emit.mockClear();
    allow(true);
    await producing;
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a PAUSED microphone producer still counts as held: mediasoup clears `paused` only after resume returns', async () => {
    const { io, handlers } = await joined('nomic-5c');
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    const transports = await getCreatedTransports();
    const mic = await transports[transports.length - 2].produce.mock.results[0].value;
    handlers.get('voice:speaking')!(false); // the silence gate pauses it
    // The resume request has not returned yet: `paused` stays true meanwhile
    mic.resume.mockImplementation(() => Promise.resolve());
    mic.paused = true;
    io._emit.mockClear();

    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-5c', userId: 'nomic-5c', speaking: true }]);
  });

  it('nothing is broadcast at the producer when the latest state was "not speaking", or for screen audio', async () => {
    const { io, handlers } = await joined('nomic-6');
    handlers.get('voice:speaking')!(true);
    handlers.get('voice:speaking')!(false);
    io._emit.mockClear();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    expect(speakingBroadcasts(io)).toEqual([]);

    handlers.get('voice:speaking')!(true);
    handlers.get('voice:screen_share:start')!(vi.fn());
    io._emit.mockClear();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } }, vi.fn());
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a server-muted participant never has "speaking" broadcast, at the event or at the producer, and "not speaking" goes out', async () => {
    // Server-muted before the join (persisted moderation state)
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:server_muted:s1:nomic-7' ? '1' : null));
    const { io, handlers } = await joined('nomic-7');
    io._emit.mockClear();
    handlers.get('voice:speaking')!(true);
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);
    handlers.get('voice:speaking')!(false);
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-7', userId: 'nomic-7', speaking: false }]);
  });

  it('a ring shown before a moderator\'s server-mute is turned off by the next "not speaking"', async () => {
    const { io, handlers } = await joined('nomic-8');
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    handlers.get('voice:speaking')!(true);
    const moderator = createMockSocket('mod-nomic-8', 'sock-mod-nomic-8');
    handleVoiceEvents(io as any, moderator.socket as any);
    await moderator.handlers.get('voice:join')!('ch-nomic-8');
    await moderator.handlers.get('voice:server_mute')!({ userId: 'nomic-8', muted: true });
    io._emit.mockClear();

    handlers.get('voice:speaking')!(false);
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-8', userId: 'nomic-8', speaking: false }]);
  });

  describe('a moderator server mute or deafen turns the ring off at once', () => {
    async function speakerAndModerator(id: string) {
      const { io, handlers } = await joined(id);
      await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
      const moderator = createMockSocket(`mod-${id}`, `sock-mod-${id}`);
      handleVoiceEvents(io as any, moderator.socket as any);
      await moderator.handlers.get('voice:join')!(`ch-${id}`);
      return { io, handlers, moderator: moderator.handlers };
    }
    const off = (id: string) => ({ channelId: `ch-${id}`, userId: id, speaking: false });

    it('server mute while shown speaking emits one "not speaking", to the channel room only', async () => {
      const { io, handlers, moderator } = await speakerAndModerator('nomic-m1');
      handlers.get('voice:speaking')!(true);
      io._emit.mockClear();
      io.to.mockClear();
      await moderator.get('voice:server_mute')!({ userId: 'nomic-m1', muted: true });
      expect(speakingBroadcasts(io)).toEqual([off('nomic-m1')]);
      expect(new Set(io.to.mock.calls.map(([room]) => room))).toEqual(new Set(['channel:ch-nomic-m1']));
    });

    it('server mute while the latest state sent is "not speaking" still emits one "not speaking" (the one sent may be held, the ring lit)', async () => {
      const { io, handlers, moderator } = await speakerAndModerator('nomic-m2');
      handlers.get('voice:speaking')!(true);
      handlers.get('voice:speaking')!(false);
      io._emit.mockClear();
      await moderator.get('voice:server_mute')!({ userId: 'nomic-m2', muted: true });
      expect(speakingBroadcasts(io)).toEqual([off('nomic-m2')]);
    });

    it('server deafen while the latest state sent is "not speaking" still emits one "not speaking"', async () => {
      const { io, handlers, moderator } = await speakerAndModerator('nomic-m2b');
      handlers.get('voice:speaking')!(true);
      handlers.get('voice:speaking')!(false);
      io._emit.mockClear();
      await moderator.get('voice:server_deafen')!({ userId: 'nomic-m2b', deafened: true });
      expect(speakingBroadcasts(io)).toEqual([off('nomic-m2b')]);
    });

    it('server mute of a participant who never sent a state emits one "not speaking"', async () => {
      const { io, moderator } = await speakerAndModerator('nomic-m2c');
      io._emit.mockClear();
      await moderator.get('voice:server_mute')!({ userId: 'nomic-m2c', muted: true });
      expect(speakingBroadcasts(io)).toEqual([off('nomic-m2c')]);
    });

    it('server deafen while shown speaking emits one "not speaking"', async () => {
      const { io, handlers, moderator } = await speakerAndModerator('nomic-m3');
      handlers.get('voice:speaking')!(true);
      io._emit.mockClear();
      await moderator.get('voice:server_deafen')!({ userId: 'nomic-m3', deafened: true });
      expect(speakingBroadcasts(io)).toEqual([off('nomic-m3')]);
    });

    it('un-mute and un-deafen emit none, and the next "speaking" is let through', async () => {
      const { io, handlers, moderator } = await speakerAndModerator('nomic-m4');
      handlers.get('voice:speaking')!(true);
      await moderator.get('voice:server_deafen')!({ userId: 'nomic-m4', deafened: true });
      io._emit.mockClear();
      await moderator.get('voice:server_deafen')!({ userId: 'nomic-m4', deafened: false });
      await moderator.get('voice:server_mute')!({ userId: 'nomic-m4', muted: false });
      expect(speakingBroadcasts(io)).toEqual([]);
      handlers.get('voice:speaking')!(true);
      expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-m4', userId: 'nomic-m4', speaking: true }]);
    });
  });

  it('on the owner node, a relayed participant behind a shim follows the same rule', async () => {
    const io = createMockIO();
    const shim = { id: 'shim-nomic-9', data: { userId: 'nomic-9' }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-nomic-9', null], vi.fn());
    io._emit.mockClear();

    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [true]);
    expect(speakingBroadcasts(io)).toEqual([]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:produce', [{ kind: 'audio', rtpParameters: {} }], vi.fn());
    expect(speakingBroadcasts(io)).toEqual([{ channelId: 'ch-nomic-9', userId: 'nomic-9', speaking: true }]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [false]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [true]);
    expect(speakingBroadcasts(io).map((p) => p.speaking)).toEqual([true, false, true]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:leave', []);
  });
});

describe('voiceHandler — the self-mute and the speaking ring agree', () => {
  // What the server holds as a session's self-mute is the person's own state:
  // the mute flag, or push-to-talk with its key up (a push-to-talk join states
  // itself muted, the key's press and release send voice:mute). A session it
  // holds self-muted is never shown speaking, and the ring follows a change of
  // that state at once.
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockVoiceRedis.get.mockResolvedValue(null);
  });

  const speakingBroadcasts = (io: ReturnType<typeof createMockIO>) =>
    io._emit.mock.calls.filter(([event]) => event === 'voice:speaking').map(([, payload]) => payload);
  const stateUpdates = (io: ReturnType<typeof createMockIO>) =>
    io._emit.mock.calls.filter(([event]) => event === 'voice:state_update').map(([, payload]) => payload);
  const ring = (id: string, speaking: boolean) => ({ channelId: `ch-${id}`, userId: id, speaking });

  /** A joined participant holding a microphone producer, joined with `state`. */
  async function inCall(id: string, state?: { selfMute: boolean; selfDeaf: boolean }) {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket(id, `sock-${id}`);
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!(`ch-${id}`, state);
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    const transports = await getCreatedTransports();
    const mic = await transports[transports.length - 2].produce.mock.results[0].value;
    io._emit.mockClear();
    io.to.mockClear();
    return { io, socket, handlers, mic };
  }

  it('a deafen, then the push-to-talk key: deafened and not muted, the microphone producer live and its ring shown', async () => {
    const { io, handlers, mic } = await inCall('sm-0');
    handlers.get('voice:deaf')!(true);
    expect(stateUpdates(io).at(-1)).toMatchObject({ selfMute: true, selfDeaf: true });
    expect(mic.paused).toBe(true);

    handlers.get('voice:mute')!(false);
    expect(stateUpdates(io).at(-1)).toMatchObject({ selfMute: false, selfDeaf: true });
    expect(mic.paused).toBe(false);
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io).at(-1)).toEqual(ring('sm-0', true));
  });

  it('a session joined self-muted (push-to-talk, the key up) is never shown speaking; "not speaking" still goes out', async () => {
    const { io, handlers } = await inCall('sm-1', { selfMute: true, selfDeaf: false });
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([]);
    handlers.get('voice:speaking')!(false);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-1', false)]);
  });

  it('a "speaking" sent before the producer of a self-muted session gets no replay at the producer', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('sm-1b', 'sock-sm-1b');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-sm-1b', { selfMute: true, selfDeaf: false });
    handlers.get('voice:speaking')!(true);
    io._emit.mockClear();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a self-mute switched on while shown speaking turns the ring off at once, to the channel room only', async () => {
    const { io, handlers } = await inCall('sm-2');
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-2', true)]);
    io._emit.mockClear();
    io.to.mockClear();

    handlers.get('voice:mute')!(true);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-2', false)]);
    expect(new Set(io.to.mock.calls.map(([room]) => room))).toEqual(new Set(['channel:ch-sm-2']));
  });

  it('a self-mute switched on while not speaking sends "not speaking" all the same; sent again while muted it adds nothing', async () => {
    const { io, handlers } = await inCall('sm-3');
    handlers.get('voice:speaking')!(true);
    handlers.get('voice:speaking')!(false);
    io._emit.mockClear();
    // The latest state SENT says nothing of what was last broadcast (a "not
    // speaking" can be held by the indicator's budget): a "not speaking"
    // more is harmless
    handlers.get('voice:mute')!(true);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-3', false)]);

    handlers.get('voice:speaking')!(true); // refused: muted
    handlers.get('voice:mute')!(true); // no change
    expect(speakingBroadcasts(io)).toEqual([ring('sm-3', false)]);
  });

  it('the deafen that implies the mute turns the ring off the same way', async () => {
    const { io, handlers } = await inCall('sm-4');
    handlers.get('voice:speaking')!(true);
    io._emit.mockClear();
    handlers.get('voice:deaf')!(true);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-4', false)]);
  });

  it('un-muted while its latest state is "speaking": the ring is shown once (the key\'s un-mute may arrive after the detector\'s "speaking")', async () => {
    const { io, handlers } = await inCall('sm-5', { selfMute: true, selfDeaf: false });
    handlers.get('voice:speaking')!(true); // refused while muted, recorded
    expect(speakingBroadcasts(io)).toEqual([]);

    handlers.get('voice:mute')!(false);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-5', true)]);
    expect(new Set(io.to.mock.calls.map(([room]) => room))).toEqual(new Set(['channel:ch-sm-5']));
    // Once: an un-mute that changes nothing shows nothing more
    handlers.get('voice:mute')!(false);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-5', true)]);
  });

  it('un-muted first, then "speaking": the ring is shown once, at the speaking', async () => {
    const { io, handlers } = await inCall('sm-6', { selfMute: true, selfDeaf: false });
    handlers.get('voice:mute')!(false);
    expect(speakingBroadcasts(io)).toEqual([]);
    handlers.get('voice:speaking')!(true);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-6', true)]);
  });

  it('un-muted with its latest state "not speaking", with no microphone producer, or under a server mute: nothing is shown', async () => {
    const quiet = await inCall('sm-7', { selfMute: true, selfDeaf: false });
    quiet.handlers.get('voice:speaking')!(true);
    quiet.handlers.get('voice:speaking')!(false);
    quiet.io._emit.mockClear();
    quiet.handlers.get('voice:mute')!(false);
    expect(speakingBroadcasts(quiet.io)).toEqual([]);

    const closed = await inCall('sm-8', { selfMute: true, selfDeaf: false });
    closed.handlers.get('voice:speaking')!(true);
    closed.handlers.get('voice:producer:close')!({ producerId: closed.mic.id });
    closed.io._emit.mockClear();
    closed.handlers.get('voice:mute')!(false);
    expect(speakingBroadcasts(closed.io)).toEqual([]);

    // Server-muted before the join: the un-mute itself is refused
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:server_muted:s1:sm-9' ? '1' : null));
    const moderated = await inCall('sm-9', { selfMute: true, selfDeaf: false });
    moderated.handlers.get('voice:speaking')!(true);
    moderated.handlers.get('voice:mute')!(false);
    expect(speakingBroadcasts(moderated.io)).toEqual([]);
    expect(stateUpdates(moderated.io)).toEqual([]);
  });

  it('on the owner node, a relayed participant behind a shim gets the same treatment', async () => {
    const io = createMockIO();
    const shim = { id: 'shim-sm-10', data: { userId: 'sm-10' }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-sm-10', { selfMute: true, selfDeaf: false }], vi.fn());
    await dispatchVoiceEvent(io as any, shim as any, 'voice:produce', [{ kind: 'audio', rtpParameters: {} }], vi.fn());
    io._emit.mockClear();

    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [true]);
    expect(speakingBroadcasts(io)).toEqual([]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:mute', [false]);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-10', true)]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:mute', [true]);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-10', true), ring('sm-10', false)]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [true]);
    expect(speakingBroadcasts(io)).toHaveLength(2);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:leave', []);
  });

  it('on the owner node, a relayed participant\'s self-mute switched on while its latest state is "not speaking" turns the ring off too', async () => {
    const io = createMockIO();
    const shim = { id: 'shim-sm-11', data: { userId: 'sm-11' }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-sm-11', { selfMute: false, selfDeaf: false }], vi.fn());
    await dispatchVoiceEvent(io as any, shim as any, 'voice:produce', [{ kind: 'audio', rtpParameters: {} }], vi.fn());
    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [true]);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [false]);
    io._emit.mockClear();
    io.to.mockClear();

    await dispatchVoiceEvent(io as any, shim as any, 'voice:mute', [true]);
    expect(speakingBroadcasts(io)).toEqual([ring('sm-11', false)]);
    expect(new Set(io.to.mock.calls.map(([room]) => room))).toEqual(new Set(['channel:ch-sm-11']));
    await dispatchVoiceEvent(io as any, shim as any, 'voice:leave', []);
  });
});

describe('voiceHandler — screen share slot protocol (HIGH-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
  });

  it('start acks ok:true and broadcasts to the channel visibility room', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ss-1', 'sock-ss-1');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ss-1');

    const ack = vi.fn();
    handlers.get('voice:screen_share:start')!(ack);
    // annotationsVersion advertises the wire version this cluster validates
    // (feature flags are mocked enabled here, so v2)
    expect(ack).toHaveBeenCalledWith({ ok: true, annotationsVersion: 2 });
    expect(io.to).toHaveBeenCalledWith('channel:ch-ss-1');
    expect(io._emit).toHaveBeenCalledWith('voice:screen_share:start', { channelId: 'ch-ss-1', userId: 'ss-1' });
  });

  it('start acks ok:false when someone else is already sharing', async () => {
    const io = createMockIO();
    const a = createMockSocket('ss-2a', 'sock-ss-2a');
    const b = createMockSocket('ss-2b', 'sock-ss-2b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    a.socket.data.voiceChannelId = 'ch-ss-2';
    b.socket.data.voiceChannelId = 'ch-ss-2';

    a.handlers.get('voice:screen_share:start')!(vi.fn());
    const ackB = vi.fn();
    b.handlers.get('voice:screen_share:start')!(ackB);
    expect(ackB).toHaveBeenCalledWith({ ok: false, error: 'Someone else is already sharing in this channel' });
  });

  it('re-claim by the same user is idempotent (retry after failed produce)', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ss-3', 'sock-ss-3');
    handleVoiceEvents(io as any, socket as any);
    socket.data.voiceChannelId = 'ch-ss-3';

    handlers.get('voice:screen_share:start')!(vi.fn());
    const ack2 = vi.fn();
    handlers.get('voice:screen_share:start')!(ack2);
    expect(ack2).toHaveBeenCalledWith({ ok: true, annotationsVersion: 2 });
  });

  it('start advertises annotationsVersion 1 while the annotations_v2 flag is off', async () => {
    const { isFeatureEnabled } = await import('../../utils/featureFlags');
    vi.mocked(isFeatureEnabled).mockImplementation((name: string) => name !== 'annotations_v2');
    try {
      const { socket, handlers } = createMockSocket('ss-3b', 'sock-ss-3b');
      handleVoiceEvents(createMockIO() as any, socket as any);
      socket.data.voiceChannelId = 'ch-ss-3b';
      const ack = vi.fn();
      handlers.get('voice:screen_share:start')!(ack);
      expect(ack).toHaveBeenCalledWith({ ok: true, annotationsVersion: 1 });
    } finally {
      vi.mocked(isFeatureEnabled).mockReset();
      vi.mocked(isFeatureEnabled).mockReturnValue(true);
    }
  });

  it('start acks ok:false when not in a voice channel', () => {
    const { socket, handlers } = createMockSocket('ss-4', 'sock-ss-4');
    handleVoiceEvents(createMockIO() as any, socket as any);
    const ack = vi.fn();
    handlers.get('voice:screen_share:start')!(ack);
    expect(ack).toHaveBeenCalledWith({ ok: false, error: 'Not in a voice channel' });
  });

  it('stop closes the sharer\'s screen producers server-side but leaves the mic producer', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ss-5', 'sock-ss-5');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ss-5');

    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    handlers.get('voice:screen_share:start')!(vi.fn());
    await handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, vi.fn());
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } }, vi.fn(),
    );

    const [sendTransport] = await getCreatedTransports();
    const mic = await sendTransport.produce.mock.results[0].value;
    const screenVideo = await sendTransport.produce.mock.results[1].value;
    const screenAudio = await sendTransport.produce.mock.results[2].value;

    handlers.get('voice:screen_share:stop')!();

    expect(screenVideo.close).toHaveBeenCalled();
    expect(screenAudio.close).toHaveBeenCalled();
    expect(mic.close).not.toHaveBeenCalled();
    expect(io._emit).toHaveBeenCalledWith('voice:screen_share:stop', { channelId: 'ch-ss-5', userId: 'ss-5' });
  });

  it('the SECOND screen share of a session works (share → stop → share)', async () => {
    const { socket, handlers } = createMockSocket('ss-6', 'sock-ss-6');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-ss-6');

    // First share: mic + screen video + screen audio (3 producers)
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    handlers.get('voice:screen_share:start')!(vi.fn());
    await handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, vi.fn());
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } }, vi.fn(),
    );
    handlers.get('voice:screen_share:stop')!();

    // Second share: previously hit the producer cap and never acked → client hang
    const startAck = vi.fn();
    handlers.get('voice:screen_share:start')!(startAck);
    expect(startAck).toHaveBeenCalledWith({ ok: true, annotationsVersion: 2 });

    const videoAck = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, videoAck);
    expect(videoAck).toHaveBeenCalledWith({ producerId: expect.any(String) });

    const audioAck = vi.fn();
    await handlers.get('voice:produce')!(
      { kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } }, audioAck,
    );
    expect(audioAck).toHaveBeenCalledWith({ producerId: expect.any(String) });
  });

  it('voice:producer:close closes only the named producer', async () => {
    const { socket, handlers } = createMockSocket('ss-7', 'sock-ss-7');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-ss-7');

    const micAck = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, micAck);
    handlers.get('voice:screen_share:start')!(vi.fn());
    const vidAck = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, vidAck);

    const videoProducerId = vidAck.mock.calls[0][0].producerId;
    handlers.get('voice:producer:close')!({ producerId: videoProducerId });

    const [sendTransport] = await getCreatedTransports();
    const mic = await sendTransport.produce.mock.results[0].value;
    const video = await sendTransport.produce.mock.results[1].value;
    expect(video.close).toHaveBeenCalled();
    expect(mic.close).not.toHaveBeenCalled();
  });

  it('voice:producer:close ignores producers not owned by this user session', async () => {
    const { socket, handlers } = createMockSocket('ss-8', 'sock-ss-8');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-ss-8');
    // Unknown producer id — must be a silent no-op, no crash
    expect(() => handlers.get('voice:producer:close')!({ producerId: 'not-mine' })).not.toThrow();
  });
});

describe('voiceHandler — screen-share annotation lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
  });

  it('share start SEEDS an empty rev-0 scene (never a restart resync of drafts); stop deletes it', async () => {
    const { socket, handlers } = createMockSocket('ann-1', 'sock-ann-1');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-ann-1');

    handlers.get('voice:screen_share:start')!(vi.fn());
    // A seed, NOT a bare delete, in the claim's own owner script: the share's
    // first ops batch must find its own scene, or the restart path re-sends
    // every pre-flight draft byte
    expect(scriptCalls(SCREEN_SCRIPT)).toEqual([
      screenScriptArgs({ nodeId: 'test-node-1', channelId: 'ch-ann-1', sharerUserId: 'ann-1', keepScene: false }),
    ]);
    const claim = scriptCalls(SCREEN_SCRIPT)[0];
    expect(claim.keys).toEqual(['voice:channel:node:ch-ann-1', 'voice:screen:ch-ann-1', 'voice:annotations:ch-ann-1']);
    expect(claim.arguments).toEqual([
      'test-node-1', 'ann-1', '0', JSON.stringify({ rev: 0, sharerUserId: 'ann-1', scene: { objects: [] } }), '14400',
    ]);
    expect(mockVoiceRedis.set).not.toHaveBeenCalled();
    expect(mockVoiceRedis.del).not.toHaveBeenCalled();

    handlers.get('voice:screen_share:stop')!();
    expect(scriptCalls(SCREEN_SCRIPT)[1].arguments.slice(0, 3)).toEqual(['test-node-1', '', '0']);
  });

  it('an idempotent SAME-USER re-claim preserves the annotation scene (rev-desync guard)', async () => {
    const { socket, handlers } = createMockSocket('ann-6', 'sock-ann-6');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-ann-6');

    handlers.get('voice:screen_share:start')!(vi.fn()); // fresh claim — wipes

    // Retry after a failed produce (documented idempotent path) — the
    // in-progress scene and its rev counter MUST survive
    const ack = vi.fn();
    handlers.get('voice:screen_share:start')!(ack);
    expect(ack).toHaveBeenCalledWith({ ok: true, annotationsVersion: 2 });
    expect(scriptCalls(SCREEN_SCRIPT).map((args) => args.arguments[2])).toEqual(['0', '1']);
  });

  it('the sharer leaving voice deletes the annotation scene key, in the share\'s end before the leave', async () => {
    const { socket, handlers } = createMockSocket('ann-2', 'sock-ann-2');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-ann-2');
    handlers.get('voice:screen_share:start')!(vi.fn());
    mockVoiceRedis.eval.mockClear();

    await handlers.get('voice:leave')!();
    expect(mockVoiceRedis.eval.mock.calls.map((call: unknown[]) => call[0])).toEqual([SCREEN_SCRIPT, LEAVE_SCRIPT]);
    expect(scriptCalls(SCREEN_SCRIPT)[0].arguments.slice(0, 3)).toEqual(['test-node-1', '', '0']);
  });

  it('voice:join hydrates a late joiner with the stored annotation scene', async () => {
    const io = createMockIO();
    const a = createMockSocket('ann-3a', 'sock-ann-3a');
    handleVoiceEvents(io as any, a.socket as any);
    await a.handlers.get('voice:join')!('ch-ann-3');
    a.handlers.get('voice:screen_share:start')!(vi.fn());

    const scene = { objects: [{ id: 's1', kind: 'stroke', tool: 'pen', color: '#ff0000', width: 0.005, points: [0.1, 0.1, 0.2, 0.2] }] };
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:annotations:ch-ann-3'
        ? JSON.stringify({ rev: 7, sharerUserId: 'ann-3a', scene })
        : null),
    );

    const b = createMockSocket('ann-3b', 'sock-ann-3b');
    handleVoiceEvents(io as any, b.socket as any);
    await b.handlers.get('voice:join')!('ch-ann-3');

    expect(b.socket.emit).toHaveBeenCalledWith('voice:screen_share:state', { channelId: 'ch-ann-3', sharingUserId: 'ann-3a' });
    expect(b.socket.emit).toHaveBeenCalledWith('voice:annotation:state', {
      channelId: 'ch-ann-3', sharingUserId: 'ann-3a', rev: 7, scene,
    });
  });

  it('voice:join does NOT hydrate a stale scene attributed to a DIFFERENT sharer (handoff race)', async () => {
    const io = createMockIO();
    const a = createMockSocket('ann-7a', 'sock-ann-7a');
    handleVoiceEvents(io as any, a.socket as any);
    await a.handlers.get('voice:join')!('ch-ann-7');
    a.handlers.get('voice:screen_share:start')!(vi.fn());

    // Previous sharer's scene still in Redis (fire-and-forget DEL not landed)
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:annotations:ch-ann-7'
        ? JSON.stringify({ rev: 9, sharerUserId: 'previous-sharer', scene: { objects: [] } })
        : null),
    );

    const b = createMockSocket('ann-7b', 'sock-ann-7b');
    handleVoiceEvents(io as any, b.socket as any);
    await b.handlers.get('voice:join')!('ch-ann-7');

    const annotationEmits = b.socket.emit.mock.calls.filter(([event]) => event === 'voice:annotation:state');
    expect(annotationEmits).toHaveLength(0);
  });

  it('voice:join does NOT emit annotation state when no scene is stored', async () => {
    const io = createMockIO();
    const a = createMockSocket('ann-4a', 'sock-ann-4a');
    handleVoiceEvents(io as any, a.socket as any);
    await a.handlers.get('voice:join')!('ch-ann-4');
    a.handlers.get('voice:screen_share:start')!(vi.fn());

    const b = createMockSocket('ann-4b', 'sock-ann-4b');
    handleVoiceEvents(io as any, b.socket as any);
    await b.handlers.get('voice:join')!('ch-ann-4');

    const annotationEmits = b.socket.emit.mock.calls.filter(([event]) => event === 'voice:annotation:state');
    expect(annotationEmits).toHaveLength(0);
  });

  it('cleanupServerVoice deletes the annotation scene key for every reaped channel', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ann-5', 'sock-ann-5');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ann-5');

    mockVoiceRedis.del.mockClear();
    cleanupServerVoice(io as any, 's1');
    expect(mockVoiceRedis.del).toHaveBeenCalledWith('voice:annotations:ch-ann-5');
  });
});

describe('voiceHandler — private channel broadcasts (HIGH-8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('voice:user_joined broadcasts to the channel room, NOT the server room', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('h8-1', 'sock-h8-1');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-h8-1');

    expect(io.to).toHaveBeenCalledWith('channel:ch-h8-1');
    expect(io.to).not.toHaveBeenCalledWith('server:s1');
    expect(io._emit).toHaveBeenCalledWith('voice:user_joined', expect.objectContaining({ channelId: 'ch-h8-1' }));
  });

  it('the joining socket enters the channel visibility room', async () => {
    const { socket, handlers } = createMockSocket('h8-2', 'sock-h8-2');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-h8-2');
    expect(socket.join).toHaveBeenCalledWith('voice:ch-h8-2');
    expect(socket.join).toHaveBeenCalledWith('channel:ch-h8-2');
  });

  it('voice:speaking broadcasts to the channel room, NOT the server room', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('h8-3', 'sock-h8-3');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-h8-3');
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    io.to.mockClear();
    io._emit.mockClear();

    handlers.get('voice:speaking')!(true);
    expect(io.to).toHaveBeenCalledWith('channel:ch-h8-3');
    expect(io.to).not.toHaveBeenCalledWith('server:s1');
    expect(io._emit).toHaveBeenCalledWith('voice:speaking', { channelId: 'ch-h8-3', userId: 'h8-3', speaking: true });
  });

  it('voice:user_left broadcasts to the channel room on leave', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('h8-4', 'sock-h8-4');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-h8-4');
    io.to.mockClear();
    io._emit.mockClear();

    handlers.get('voice:leave')!();
    await settleDepartures();
    expect(io.to).toHaveBeenCalledWith('channel:ch-h8-4');
    expect(io.to).not.toHaveBeenCalledWith('server:s1');
    // A plaintext channel's session announces no epoch (and the mocked Redis
    // gives no version): the departure keeps its two fields
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-h8-4', userId: 'h8-4' });
  });

  it('a CONNECT-without-VIEW participant is removed from the visibility room on leave', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('h8-5', 'sock-h8-5');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-h8-5'); // CONNECT allowed (default mock)

    // The post-leave VIEW re-check denies — socket must leave the channel room
    vi.mocked(hasChannelPermission).mockResolvedValueOnce(false);
    handlers.get('voice:leave')!();
    await new Promise((r) => setTimeout(r, 0)); // flush the fire-and-forget check

    expect(socket.leave).toHaveBeenCalledWith('channel:ch-h8-5');
  });

  it('a VIEW-permitted member KEEPS the visibility room subscription after leaving voice', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('h8-6', 'sock-h8-6');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-h8-6');

    handlers.get('voice:leave')!(); // VIEW re-check passes (default mock: true)
    await new Promise((r) => setTimeout(r, 0));

    expect(socket.leave).toHaveBeenCalledWith('voice:ch-h8-6');
    expect(socket.leave).not.toHaveBeenCalledWith('channel:ch-h8-6');
  });

  describe('every way out of a voice channel asks the VIEW question', () => {
    afterEach(() => {
      vi.mocked(hasChannelPermission).mockResolvedValue(true);
    });

    /** CONNECT is granted (the join's question); VIEW_CHANNEL (the question
     *  asked on the way out) and anything else is not. */
    function connectWithoutView() {
      vi.mocked(hasChannelPermission).mockImplementation((async (...args: unknown[]) => args[3] === (1n << 14n)) as never);
    }
    const flushViewCheck = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('a join that ends at its Router: a socket without VIEW leaves the visibility room it had entered', async () => {
      connectWithoutView();
      vi.mocked(getOrCreateRouter).mockRejectedValueOnce(new Error('no worker'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { socket, handlers } = createMockSocket('h8-7', 'sock-h8-7');
      handleVoiceEvents(createMockIO() as any, socket as any);
      await handlers.get('voice:join')!('ch-h8-7');
      await flushViewCheck();

      expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice server unavailable. Please try again later.' });
      expect(socket.join).toHaveBeenCalledWith('channel:ch-h8-7');
      expect(socket.leave).toHaveBeenCalledWith('voice:ch-h8-7');
      expect(socket.leave).toHaveBeenCalledWith('channel:ch-h8-7');
      errorSpy.mockRestore();
    });

    it('a join that ends at its transports: a socket without VIEW leaves the visibility room it had entered', async () => {
      connectWithoutView();
      vi.mocked(createWebRtcTransport).mockRejectedValueOnce(new Error('no port'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { socket, handlers } = createMockSocket('h8-8', 'sock-h8-8');
      handleVoiceEvents(createMockIO() as any, socket as any);
      await handlers.get('voice:join')!('ch-h8-8');
      await flushViewCheck();

      expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Failed to create voice connection.' });
      expect(socket.leave).toHaveBeenCalledWith('voice:ch-h8-8');
      expect(socket.leave).toHaveBeenCalledWith('channel:ch-h8-8');
      errorSpy.mockRestore();
    });

    it('a join that ends early keeps the visibility room for a socket that may VIEW the channel', async () => {
      vi.mocked(getOrCreateRouter).mockRejectedValueOnce(new Error('no worker'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { socket, handlers } = createMockSocket('h8-9', 'sock-h8-9');
      handleVoiceEvents(createMockIO() as any, socket as any);
      await handlers.get('voice:join')!('ch-h8-9');
      await flushViewCheck();

      expect(socket.leave).toHaveBeenCalledWith('voice:ch-h8-9');
      expect(socket.leave).not.toHaveBeenCalledWith('channel:ch-h8-9');
      errorSpy.mockRestore();
    });

    it('a participant without VIEW who joins the same channel again keeps the room of the new session, and loses it at the leave', async () => {
      connectWithoutView();
      const io = createMockIO();
      const { socket, handlers } = createMockSocket('h8-10', 'sock-h8-10');
      handleVoiceEvents(io as any, socket as any);
      await handlers.get('voice:join')!('ch-h8-10');
      // The second join force-leaves the first session, which asks the VIEW
      // question; its answer arrives once the socket is in the channel again
      await handlers.get('voice:join')!('ch-h8-10');
      await flushViewCheck();
      expect(socket.data.voiceChannelId).toBe('ch-h8-10');
      expect(socket.leave).toHaveBeenCalledWith('voice:ch-h8-10');
      expect(socket.leave).not.toHaveBeenCalledWith('channel:ch-h8-10');

      handlers.get('voice:leave')!();
      await flushViewCheck();
      expect(socket.leave).toHaveBeenCalledWith('channel:ch-h8-10');
      await settleDepartures();
    });

    it('a second socket of the same user takes the session: the evicted socket without VIEW leaves the visibility room', async () => {
      connectWithoutView();
      const io = createMockIO();
      const first = createMockSocket('h8-11', 'sock-h8-11-a');
      const second = createMockSocket('h8-11', 'sock-h8-11-b');
      io.sockets.sockets.set(first.socket.id, first.socket);
      handleVoiceEvents(io as any, first.socket as any);
      handleVoiceEvents(io as any, second.socket as any);
      await first.handlers.get('voice:join')!('ch-h8-11');

      await second.handlers.get('voice:join')!('ch-h8-11');
      await flushViewCheck();
      expect(first.socket.data.voiceChannelId).toBeUndefined();
      expect(first.socket.leave).toHaveBeenCalledWith('voice:ch-h8-11');
      expect(first.socket.leave).toHaveBeenCalledWith('channel:ch-h8-11');
      // The socket that holds the session keeps the room
      expect(second.socket.leave).not.toHaveBeenCalledWith('channel:ch-h8-11');
      cleanupChannelVoice(io as any, 'ch-h8-11');
    });

    it('a stale socket whose session a newer socket holds leaves the visibility room at its own leave, without VIEW', async () => {
      connectWithoutView();
      const io = createMockIO();
      const first = createMockSocket('h8-12', 'sock-h8-12-a');
      const second = createMockSocket('h8-12', 'sock-h8-12-b');
      handleVoiceEvents(io as any, first.socket as any);
      handleVoiceEvents(io as any, second.socket as any);
      await first.handlers.get('voice:join')!('ch-h8-12');
      // The newer socket takes the session; this node did not find the old
      // socket (it is not in the mock's registry), so its own record stays
      await second.handlers.get('voice:join')!('ch-h8-12');
      await flushViewCheck();
      expect(first.socket.data.voiceChannelId).toBe('ch-h8-12');
      first.socket.leave.mockClear();

      first.handlers.get('voice:leave')!();
      await flushViewCheck();
      expect(first.socket.leave).toHaveBeenCalledWith('voice:ch-h8-12');
      expect(first.socket.leave).toHaveBeenCalledWith('channel:ch-h8-12');
      expect(second.socket.data.voiceChannelId).toBe('ch-h8-12');
      cleanupChannelVoice(io as any, 'ch-h8-12');
    });
  });
});

describe('voiceHandler — server-deafen enforcement (HIGH-12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  async function setupTwoUsersWithConsumer() {
    const io = createMockIO();
    const a = createMockSocket('h12-A', 'sock-h12-A');
    const b = createMockSocket('h12-B', 'sock-h12-B');
    io.sockets.sockets.set('sock-h12-A', a.socket);
    io.sockets.sockets.set('sock-h12-B', b.socket);
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);

    await a.handlers.get('voice:join')!('ch-h12');
    await b.handlers.get('voice:join')!('ch-h12');
    await b.handlers.get('voice:rtp_capabilities')!({ rtpCapabilities: { codecs: [] } });
    // A produces mic → server creates an audio consumer for B, announced via
    // io.to(B's socketId) (cross-node-safe emit)
    await a.handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());

    expect(io.to).toHaveBeenCalledWith('sock-h12-B');
    const newConsumerCall = io._emit.mock.calls.find((c: unknown[]) => c[0] === 'voice:new_consumer');
    expect(newConsumerCall).toBeTruthy();
    const consumerId = (newConsumerCall![1] as { id: string }).id;

    const transports = await getCreatedTransports();
    const bRecv = transports[3]; // A.send, A.recv, B.send, B.recv
    const consumer = await bRecv.consume.mock.results[0].value;

    return { io, a, b, consumerId, consumer };
  }

  it('pauses the target\'s audio consumers server-side and blocks their resume while deafened', async () => {
    const { a, b, consumerId, consumer } = await setupTwoUsersWithConsumer();

    // A (moderator) server-deafens B
    await a.handlers.get('voice:server_deafen')!({ userId: 'h12-B', deafened: true });
    expect(consumer.pause).toHaveBeenCalled();

    // A modified client trying to resume its consumer is blocked server-side
    consumer.resume.mockClear();
    await b.handlers.get('voice:consumer:resume')!({ consumerId });
    expect(consumer.resume).not.toHaveBeenCalled();
  });

  it('resumes the target\'s audio consumers on un-deafen', async () => {
    const { a, consumer } = await setupTwoUsersWithConsumer();

    await a.handlers.get('voice:server_deafen')!({ userId: 'h12-B', deafened: true });
    consumer.resume.mockClear();
    await a.handlers.get('voice:server_deafen')!({ userId: 'h12-B', deafened: false });
    expect(consumer.resume).toHaveBeenCalled();
  });

  it('normal consumer:resume works when not deafened', async () => {
    const { b, consumerId, consumer } = await setupTwoUsersWithConsumer();
    consumer.resume.mockClear();
    await b.handlers.get('voice:consumer:resume')!({ consumerId });
    expect(consumer.resume).toHaveBeenCalled();
  });
});

describe('voiceHandler — multi-node routing (HIGH-15)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  it('voice:join executes locally when this node owns (or claims) the channel', async () => {
    const { socket, handlers } = createMockSocket('mn-1', 'sock-mn-1');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-mn-1');

    expect(mockRelay.relayVoiceEvent).not.toHaveBeenCalled();
    expect(socket.join).toHaveBeenCalledWith('voice:ch-mn-1'); // local join ran
  });

  it('the owner claim gets the io and asks whether a user holds a session in THAT channel on this node', async () => {
    const io = createMockIO();
    const first = createMockSocket('mn-own-1', 'sock-mn-own-1');
    handleVoiceEvents(io as any, first.socket as any);
    await first.handlers.get('voice:join')!('ch-mn-own');
    const other = createMockSocket('mn-own-2', 'sock-mn-own-2');
    handleVoiceEvents(io as any, other.socket as any);
    await other.handlers.get('voice:join')!('ch-mn-own-elsewhere');

    // What the claim sees while it runs: the joiner's own join has not run yet,
    // so a session of theirs the claim reaped is announced as a departure
    let joinerDuringClaim: boolean | undefined;
    mockRelay.resolveOrClaimChannelOwner.mockImplementationOnce(async (_io: unknown, _channelId: string, holds: (userId: string) => boolean) => {
      joinerDuringClaim = holds('mn-own-3');
      return 'test-node-1';
    });
    const joiner = createMockSocket('mn-own-3', 'sock-mn-own-3');
    handleVoiceEvents(io as any, joiner.socket as any);
    await joiner.handlers.get('voice:join')!('ch-mn-own');
    expect(joinerDuringClaim).toBe(false);

    const [claimIo, claimChannel, holdsSessionHere] = mockRelay.resolveOrClaimChannelOwner.mock.calls.at(-1)!;
    expect(claimIo).toBe(io);
    expect(claimChannel).toBe('ch-mn-own');
    expect(holdsSessionHere('mn-own-1')).toBe(true);   // in that channel here
    expect(holdsSessionHere('mn-own-2')).toBe(false);  // here, but in another channel
    expect(holdsSessionHere('nobody')).toBe(false);
  });

  it('voice:join relays to a remote owner and records the remote session (no local mediasoup work)', async () => {
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('peer-node');
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce({ serverId: 's1', type: 'voice', secure: false } as any);
    const { socket, handlers } = createMockSocket('mn-2', 'sock-mn-2');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-mn-2', { selfMute: true, selfDeaf: false });

    expect(mockRelay.setRemoteSession).toHaveBeenCalledWith('sock-mn-2', {
      userId: 'mn-2', channelId: 'ch-mn-2', ownerNodeId: 'peer-node',
    });
    expect(mockRelay.relayVoiceEvent).toHaveBeenCalledWith(
      'peer-node', 'voice:join', socket, ['ch-mn-2', { selfMute: true, selfDeaf: false }],
      expect.any(Function), // internal relay ACK — guards against a dead owner
    );
    // The wrapper reads the channel ONCE, to decide whether opacity applies —
    // a secure channel has to be authorized before the owner claim and the
    // force-leave, or those side effects become the oracle themselves. For a
    // plaintext channel it does no membership work: the OWNER validates.
    expect(prisma.channel.findUnique).toHaveBeenCalledTimes(1);
    expect(hasChannelPermission).not.toHaveBeenCalled();
    expect(socket.join).not.toHaveBeenCalledWith('voice:ch-mn-2');
  });

  it('a failed/timed-out relayed join surfaces voice:error and clears the session (no silent hang)', async () => {
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('peer-node');
    const { socket, handlers } = createMockSocket('mn-2b', 'sock-mn-2b');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-mn-2b');

    const joinAck = mockRelay.relayVoiceEvent.mock.calls[0][4] as (r: unknown) => void;
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-2b', channelId: 'ch-mn-2b', ownerNodeId: 'peer-node' });
    joinAck({ error: 'Voice node timeout' });

    expect(mockRelay.clearRemoteSession).toHaveBeenCalledWith('sock-mn-2b');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice server unavailable. Please try again later.' });
  });

  it('a successful relayed join ACK leaves the session intact', async () => {
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('peer-node');
    const { socket, handlers } = createMockSocket('mn-2c', 'sock-mn-2c');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('ch-mn-2c');

    const joinAck = mockRelay.relayVoiceEvent.mock.calls[0][4] as (r: unknown) => void;
    joinAck({ ok: true });

    expect(mockRelay.clearRemoteSession).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', expect.anything());
  });

  it('session-routed events relay to the owner when the session is remote', async () => {
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-3', channelId: 'ch-r', ownerNodeId: 'peer-node' });
    const { socket, handlers } = createMockSocket('mn-3', 'sock-mn-3');
    handleVoiceEvents(createMockIO() as any, socket as any);

    handlers.get('voice:mute')!(true);

    expect(mockRelay.relayVoiceEvent).toHaveBeenCalledWith('peer-node', 'voice:mute', socket, [true], undefined);
  });

  it('forwards the client ACK callback for ack-carrying events', async () => {
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-4', channelId: 'ch-r', ownerNodeId: 'peer-node' });
    const { socket, handlers } = createMockSocket('mn-4', 'sock-mn-4');
    handleVoiceEvents(createMockIO() as any, socket as any);

    const ack = vi.fn();
    handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack);

    expect(mockRelay.relayVoiceEvent).toHaveBeenCalledWith(
      'peer-node', 'voice:produce', socket, [{ kind: 'audio', rtpParameters: {} }], ack,
    );
  });

  it('a relayed screen_share:start ack carries the HOME node annotationsVersion, not the owner one', async () => {
    // The owner answers the claim but this node validates the ops: during a
    // rolling deploy the two can disagree, and the client must follow the
    // node that will actually accept or reject what it draws.
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-4b', channelId: 'ch-r', ownerNodeId: 'peer-node' });
    const { socket, handlers } = createMockSocket('mn-4b', 'sock-mn-4b');
    handleVoiceEvents(createMockIO() as any, socket as any);

    const clientAck = vi.fn();
    handlers.get('voice:screen_share:start')!(clientAck);
    const relayedAck = mockRelay.relayVoiceEvent.mock.calls[0][4] as (r: unknown) => void;

    relayedAck({ ok: true }); // an older owner: no version at all
    expect(clientAck).toHaveBeenLastCalledWith({ ok: true, annotationsVersion: 2 });
    relayedAck({ ok: true, annotationsVersion: 7 }); // a newer owner: overridden
    expect(clientAck).toHaveBeenLastCalledWith({ ok: true, annotationsVersion: 2 });
    relayedAck({ ok: false, error: 'Someone else is already sharing in this channel' }); // failures untouched
    expect(clientAck).toHaveBeenLastCalledWith({ ok: false, error: 'Someone else is already sharing in this channel' });
  });

  it('a LOCAL session always runs in place even if a stale remote session record exists', async () => {
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-5', channelId: 'ch-r', ownerNodeId: 'peer-node' });
    const { socket, handlers } = createMockSocket('mn-5', 'sock-mn-5');
    const io = createMockIO();
    handleVoiceEvents(io as any, socket as any);
    socket.data.voiceChannelId = 'ch-local';

    handlers.get('voice:mute')!(true);

    expect(mockRelay.relayVoiceEvent).not.toHaveBeenCalled();
  });

  it('disconnecting relays the disconnect to the owner instead of tearing down locally', async () => {
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-6', channelId: 'ch-r', ownerNodeId: 'peer-node' });
    const { socket, handlers } = createMockSocket('mn-6', 'sock-mn-6');
    const io = createMockIO();
    handleVoiceEvents(io as any, socket as any);

    handlers.get('disconnecting')!();

    expect(mockRelay.relayVoiceEvent).toHaveBeenCalledWith('peer-node', 'disconnecting', socket, []);
    expect(mockRelay.clearRemoteSession).toHaveBeenCalledWith('sock-mn-6');
    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
  });

  it('voice:force_move relays to the node owning the TARGET\'s channel', async () => {
    mockVoiceRedis.get.mockImplementation((key: string) => {
      if (key === 'voice:user:target-x') return Promise.resolve('ch-t');
      if (key === 'voice:channel:node:ch-t') return Promise.resolve('peer-node');
      return Promise.resolve(null);
    });
    const { socket, handlers } = createMockSocket('mn-7', 'sock-mn-7');
    handleVoiceEvents(createMockIO() as any, socket as any);

    await handlers.get('voice:force_move')!({ userId: 'target-x', targetChannelId: 'ch-dest' });

    expect(mockRelay.relayVoiceEvent).toHaveBeenCalledWith(
      'peer-node', 'voice:force_move', socket, [{ userId: 'target-x', targetChannelId: 'ch-dest' }],
    );
    // Local handler must NOT run (it would emit 'User is not in a voice channel.')
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', expect.anything());
    mockVoiceRedis.get.mockResolvedValue(null);
  });

  it('emits voice:error when ownership resolution fails (never a silent hang)', async () => {
    mockRelay.resolveOrClaimChannelOwner.mockRejectedValueOnce(new Error('redis down'));
    const { socket, handlers } = createMockSocket('mn-8', 'sock-mn-8');
    handleVoiceEvents(createMockIO() as any, socket as any);

    await handlers.get('voice:join')!('ch-mn-8');

    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice server unavailable. Please try again later.' });
    expect(mockRelay.relayVoiceEvent).not.toHaveBeenCalled();
  });

  it('switching channels ends a previous remote session on its old owner', async () => {
    mockRelay.getRemoteSession.mockReturnValue({ userId: 'mn-9', channelId: 'ch-old', ownerNodeId: 'old-owner' });
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1'); // new channel is local
    const { socket, handlers } = createMockSocket('mn-9', 'sock-mn-9');
    handleVoiceEvents(createMockIO() as any, socket as any);

    await handlers.get('voice:join')!('ch-new');

    expect(mockRelay.relayVoiceEvent).toHaveBeenCalledWith('old-owner', 'voice:leave', socket, []);
    expect(mockRelay.clearRemoteSession).toHaveBeenCalledWith('sock-mn-9');
  });
});

describe('voiceHandler — dispatchVoiceEvent (owner side, HIGH-15)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('auto-acks internal-ACK events (voice:join) on completion so the home node can detect dead owners', async () => {
    const io = createMockIO();
    const shim = {
      id: 'shim-da-1', data: { userId: 'da-1' },
      emit: vi.fn(), join: vi.fn(), leave: vi.fn(),
    };
    const ack = vi.fn();
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-da-1', null], ack);

    expect(ack).toHaveBeenCalledWith({ ok: true });
    expect(shim.data).toMatchObject({ voiceChannelId: 'ch-da-1' }); // shim.data persisted the join
    // Clean up the session
    await dispatchVoiceEvent(io as any, shim as any, 'voice:leave', []);
  });

  it('passes client-facing ACKs INTO the handler (produce acks itself, never double-acks)', async () => {
    const io = createMockIO();
    const shim = {
      id: 'shim-da-2', data: { userId: 'da-2' },
      emit: vi.fn(), join: vi.fn(), leave: vi.fn(),
    };
    const ack = vi.fn();
    // No session on this node → the produce handler acks its own error
    await dispatchVoiceEvent(io as any, shim as any, 'voice:produce', [{ kind: 'audio', rtpParameters: {} }], ack);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith({ error: 'Not in a voice channel' });
  });
});

describe('voiceHandler — reapOrphanedRemoteParticipants (HIGH-15)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
    vi.mocked(redisSocketExists).mockResolvedValue(false);
  });

  it('tears down sessions whose socket is gone cluster-wide', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('orph-1', 'sock-orph-1');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-orph-1');
    io._emit.mockClear();

    // Socket is neither local (not in io.sockets.sockets) nor anywhere else
    await reapOrphanedRemoteParticipants(io as any);

    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-orph-1', userId: 'orph-1' });
  });

  it('leaves locally-connected sockets untouched', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('orph-2', 'sock-orph-2');
    io.sockets.sockets.set('sock-orph-2', socket);
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-orph-2');
    io._emit.mockClear();

    await reapOrphanedRemoteParticipants(io as any);

    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-orph-2', userId: 'orph-2' });
    // Clean up for other tests
    handlers.get('voice:leave')!();
  });

  it('leaves sessions whose socket exists elsewhere in the cluster untouched', async () => {
    vi.mocked(redisSocketExists).mockResolvedValue(true);
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('orph-3', 'sock-orph-3');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-orph-3');
    io._emit.mockClear();

    await reapOrphanedRemoteParticipants(io as any);

    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-orph-3', userId: 'orph-3' });
    // Clean up for other tests
    socket.data.voiceChannelId = 'ch-orph-3';
    handlers.get('voice:leave')!();
  });

  // The per-socket fetchSockets had the boot sweeps' trap: a peer whose Redis
  // SUBSCRIBER connection is mid-reconnect, heartbeat still fresh, is invisible
  // to the adapter, which answers with LOCAL sockets only — so every relayed
  // participant that peer hosted read as dead and was evicted from its call.
  it("skips the whole sweep when the cluster snapshot is refused, rather than evicting a live peer's participants", async () => {
    vi.mocked(redisLiveNodeCounts).mockResolvedValueOnce({ total: 2, peers: 1 });
    vi.mocked(redisLiveSocketIds).mockRejectedValueOnce(new Error('adapter sees 1 server(s) but 1 peer heartbeat(s) are live'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('orph-4', 'sock-orph-4');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-orph-4');
    io._emit.mockClear();

    await reapOrphanedRemoteParticipants(io as any);

    expect(redisLiveSocketIds).toHaveBeenCalledWith(io, 1);
    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-orph-4', userId: 'orph-4' });
    expect(redisSocketExists).not.toHaveBeenCalled(); // no per-socket fallback either
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipping this orphan sweep'), expect.anything());
    warn.mockRestore();
    socket.data.voiceChannelId = 'ch-orph-4';
    handlers.get('voice:leave')!();
  });

  it('uses ONE snapshot for the whole sweep, reaping only sockets absent from it', async () => {
    vi.mocked(redisLiveNodeCounts).mockResolvedValueOnce({ total: 2, peers: 1 });
    vi.mocked(redisLiveSocketIds).mockResolvedValueOnce(new Set(['sock-orph-5b', 'user:orph-5b']));
    const io = createMockIO();
    const a = createMockSocket('orph-5a', 'sock-orph-5a');
    const b = createMockSocket('orph-5b', 'sock-orph-5b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-orph-5');
    await b.handlers.get('voice:join')!('ch-orph-5');
    io._emit.mockClear();

    await reapOrphanedRemoteParticipants(io as any);

    expect(redisLiveSocketIds).toHaveBeenCalledTimes(1);
    expect(redisSocketExists).not.toHaveBeenCalled();
    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-orph-5', userId: 'orph-5a' });
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-orph-5', userId: 'orph-5b' });
    b.socket.data.voiceChannelId = 'ch-orph-5';
    b.handlers.get('voice:leave')!();
  });

  it('does not touch Redis at all when every participant is local', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('orph-6', 'sock-orph-6');
    io.sockets.sockets.set('sock-orph-6', socket);
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-orph-6');
    vi.mocked(redisLiveNodeCounts).mockClear();

    await reapOrphanedRemoteParticipants(io as any);

    expect(redisLiveNodeCounts).not.toHaveBeenCalled();
    handlers.get('voice:leave')!();
  });
});

describe('voiceHandler — screen-share recv bitrate lift (HIGH-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('raises the viewer\'s recv-transport cap when a video consumer is created', async () => {
    const io = createMockIO();
    const a = createMockSocket('br-A', 'sock-br-A');
    const b = createMockSocket('br-B', 'sock-br-B');
    io.sockets.sockets.set('sock-br-A', a.socket);
    io.sockets.sockets.set('sock-br-B', b.socket);
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);

    await a.handlers.get('voice:join')!('ch-br');
    await b.handlers.get('voice:join')!('ch-br');
    await b.handlers.get('voice:rtp_capabilities')!({ rtpCapabilities: { codecs: [] } });

    // A shares screen (video producer) → B consumes video → cap lifted
    a.handlers.get('voice:screen_share:start')!(vi.fn());
    await a.handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, vi.fn());

    const transports = await getCreatedTransports();
    const bRecv = transports[3];
    expect(bRecv.setMaxOutgoingBitrate).toHaveBeenCalledWith(4000000);
  });
});

describe('voiceHandler — ghost guard on leave during persisted-mute read (MED-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('a user disconnecting DURING the voice:join Redis read is not broadcast as joined', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('med6-u', 'sock-med6');
    handleVoiceEvents(io as any, socket as any);

    // Park the join on the persisted server-mute/deafen Redis read: capture the
    // resolvers so the leave can run in the gap before they resolve.
    const resolvers: Array<(v: string | null) => void> = [];
    mockVoiceRedis.get.mockImplementation((key: string) => {
      if (key.startsWith('voice:server_muted') || key.startsWith('voice:server_deafened')) {
        return new Promise<string | null>((resolve) => { resolvers.push(resolve); });
      }
      return Promise.resolve(null);
    });

    const joinPromise = handlers.get('voice:join')!('ch-med6');
    await new Promise((r) => setTimeout(r, 0)); // flush microtasks up to the parked read
    expect(resolvers.length).toBe(2); // sanity: join is parked on the mute+deafen gets

    // The user leaves while the join is still awaiting Redis
    handlers.get('voice:leave')!();

    io._emit.mockClear();
    const chain = mockVoiceRedis.multi();
    chain.hSet.mockClear();

    for (const resolve of resolvers) resolve(null);
    await joinPromise;

    // The aborted join must not broadcast the ghost or mirror it to Redis
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_joined', expect.anything());
    expect(chain.hSet).not.toHaveBeenCalled();

    mockVoiceRedis.get.mockResolvedValue(null);
  });

  /** Each user's info row names that user, so an arrival names its joiner. */
  const userInfoById = () => vi.mocked(prisma.user.findUnique).mockImplementation(((args: { where: { id: string } }) =>
    Promise.resolve({ id: args.where.id, username: args.where.id, displayName: args.where.id, avatarUrl: null })) as never);

  /** Whether `userId` was announced as arriving, and what its socket was sent. */
  const announcedArrival = (io: ReturnType<typeof createMockIO>, userId: string) =>
    io._emit.mock.calls.some((c: unknown[]) => c[0] === 'voice:user_joined' && (c[1] as { user: { id: string } }).user.id === userId);
  const sentTo = (socket: ReturnType<typeof createMockSocket>['socket']) => socket.emit.mock.calls.map((c: unknown[]) => c[0]);

  it('a user leaving DURING the read of the occupants\' user info is not announced as arriving after their departure', async () => {
    userInfoById();
    const io = createMockIO();
    const a = createMockSocket('gg-1a', 'sock-gg-1a');
    const b = createMockSocket('gg-1b', 'sock-gg-1b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-gg-1');
    let release!: (rows: unknown[]) => void;
    vi.mocked(prisma.user.findMany).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);

    const join = b.handlers.get('voice:join')!('ch-gg-1');
    await vi.waitFor(() => expect(release).toBeDefined());
    b.handlers.get('voice:leave')!();
    release([{ id: 'gg-1a', username: 'a', displayName: 'A', avatarUrl: null }]);
    await join;
    await settleDepartures();

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', expect.objectContaining({ channelId: 'ch-gg-1', userId: 'gg-1b' }));
    expect(announcedArrival(io, 'gg-1b')).toBe(false);
    expect(sentTo(b.socket)).not.toContain('voice:transport_created');
    // Nor the occupants' list, which that read was for
    expect(sentTo(b.socket)).not.toContain('voice:channel_users');
    a.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a user leaving DURING the late joiner\'s annotation hydration is not announced as arriving after their departure', async () => {
    userInfoById();
    const io = createMockIO();
    const a = createMockSocket('gg-2a', 'sock-gg-2a');
    const b = createMockSocket('gg-2b', 'sock-gg-2b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-gg-2');
    a.handlers.get('voice:screen_share:start')!(vi.fn());
    let release!: (raw: string | null) => void;
    mockVoiceRedis.get.mockImplementation((key: string) => (key === 'voice:annotations:ch-gg-2'
      ? new Promise<string | null>((resolve) => { release = resolve; })
      : Promise.resolve(null)));

    try {
      const join = b.handlers.get('voice:join')!('ch-gg-2');
      await vi.waitFor(() => expect(release).toBeDefined());
      b.handlers.get('voice:leave')!();
      release(JSON.stringify({ rev: 0, sharerUserId: 'gg-2a', scene: { objects: [] } }));
      await join;
      await settleDepartures();
    } finally {
      mockVoiceRedis.get.mockResolvedValue(null);
    }

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', expect.objectContaining({ channelId: 'ch-gg-2', userId: 'gg-2b' }));
    expect(announcedArrival(io, 'gg-2b')).toBe(false);
    expect(sentTo(b.socket)).not.toContain('voice:transport_created');
    // Nor the scene that read was for (the share's state went out before it)
    expect(sentTo(b.socket)).toContain('voice:screen_share:state');
    expect(sentTo(b.socket)).not.toContain('voice:annotation:state');
    a.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('an occupant who leaves DURING the read of the occupants\' user info is left out of the joiner\'s list; one who stays is listed as they are', async () => {
    userInfoById();
    const io = createMockIO();
    const a = createMockSocket('gg-4a', 'sock-gg-4a');
    const c = createMockSocket('gg-4c', 'sock-gg-4c');
    const b = createMockSocket('gg-4b', 'sock-gg-4b');
    for (const peer of [a, c, b]) handleVoiceEvents(io as any, peer.socket as any);
    await a.handlers.get('voice:join')!('ch-gg-4', { selfMute: true, selfDeaf: false });
    await c.handlers.get('voice:join')!('ch-gg-4');
    let release!: (rows: unknown[]) => void;
    vi.mocked(prisma.user.findMany).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);

    const join = b.handlers.get('voice:join')!('ch-gg-4');
    await vi.waitFor(() => expect(release).toBeDefined());
    c.handlers.get('voice:leave')!();
    release([
      { id: 'gg-4a', username: 'a', displayName: 'A', avatarUrl: null },
      { id: 'gg-4c', username: 'c', displayName: 'C', avatarUrl: null },
    ]);
    await join;
    await settleDepartures();

    const lists = b.socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:channel_users');
    expect(lists).toHaveLength(1);
    expect((lists[0][1] as { users: unknown[] }).users).toEqual([expect.objectContaining({ id: 'gg-4a', selfMute: true })]);
    expect(announcedArrival(io, 'gg-4b')).toBe(true);
    a.handlers.get('voice:leave')!();
    b.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('the only other occupant leaving DURING that read: the joiner\'s list names nobody', async () => {
    userInfoById();
    const io = createMockIO();
    const a = createMockSocket('gg-5a', 'sock-gg-5a');
    const b = createMockSocket('gg-5b', 'sock-gg-5b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-gg-5');
    let release!: (rows: unknown[]) => void;
    vi.mocked(prisma.user.findMany).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);

    const join = b.handlers.get('voice:join')!('ch-gg-5');
    await vi.waitFor(() => expect(release).toBeDefined());
    a.handlers.get('voice:leave')!();
    release([{ id: 'gg-5a', username: 'a', displayName: 'A', avatarUrl: null }]);
    await join;
    await settleDepartures();

    const lists = b.socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:channel_users');
    expect(lists.map((call: unknown[]) => (call[1] as { users: unknown[] }).users)).toEqual([[]]);
    b.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a join overtaken by a re-join of the same socket DURING that read sends no list of its own: the joiner gets one list and one set of transports, the new session\'s', async () => {
    userInfoById();
    const io = createMockIO();
    const a = createMockSocket('gg-6a', 'sock-gg-6a');
    const b = createMockSocket('gg-6b', 'sock-gg-6b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-gg-6');
    let release!: (rows: unknown[]) => void;
    vi.mocked(prisma.user.findMany).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);

    const overtaken = b.handlers.get('voice:join')!('ch-gg-6');
    await vi.waitFor(() => expect(release).toBeDefined());
    await b.handlers.get('voice:join')!('ch-gg-6');
    release([{ id: 'gg-6a', username: 'a', displayName: 'A', avatarUrl: null }]);
    await overtaken;
    await settleDepartures();

    expect(sentTo(b.socket).filter((event: unknown) => event === 'voice:channel_users')).toHaveLength(1);
    expect(sentTo(b.socket).filter((event: unknown) => event === 'voice:transport_created')).toHaveLength(1);
    a.handlers.get('voice:leave')!();
    b.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a join whose session is still current after both awaits is announced, and gets its transports', async () => {
    userInfoById();
    const io = createMockIO();
    const a = createMockSocket('gg-3a', 'sock-gg-3a');
    const b = createMockSocket('gg-3b', 'sock-gg-3b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-gg-3');
    a.handlers.get('voice:screen_share:start')!(vi.fn());

    await b.handlers.get('voice:join')!('ch-gg-3');

    expect(announcedArrival(io, 'gg-3b')).toBe(true);
    expect(sentTo(b.socket)).toContain('voice:transport_created');
    a.handlers.get('voice:leave')!();
    b.handlers.get('voice:leave')!();
    await settleDepartures();
  });
});

describe('voiceHandler — worker death eviction (MED-7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('evicts participants, tells each socket to rejoin, and broadcasts voice:user_left', async () => {
    const io = createMockIO();
    (io as any).in = vi.fn().mockReturnValue({ socketsJoin: vi.fn(), socketsLeave: vi.fn() });
    const { socket, handlers } = createMockSocket('med7-u', 'sock-med7');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-med7');

    io.to.mockClear();
    io._emit.mockClear();

    handleWorkerDeath(io as any, ['ch-med7']);

    // The participant's socket is told to rejoin...
    expect(io.to).toHaveBeenCalledWith('sock-med7');
    expect(io._emit).toHaveBeenCalledWith('voice:error', { message: expect.stringContaining('rejoin') });
    // ...and the channel sees them leave
    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-med7', userId: 'med7-u' });
  });

  it('a second handleWorkerDeath for the same channel is a no-op', async () => {
    const io = createMockIO();
    (io as any).in = vi.fn().mockReturnValue({ socketsJoin: vi.fn(), socketsLeave: vi.fn() });
    const { socket, handlers } = createMockSocket('med7-v', 'sock-med7-v');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-med7-b');

    handleWorkerDeath(io as any, ['ch-med7-b']);
    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-med7-b', userId: 'med7-v' });

    io._emit.mockClear();
    handleWorkerDeath(io as any, ['ch-med7-b']);
    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
  });
});

// ─── Secure voice channels (spec §21) ───────────────────────────────────────

function mockJoinableSecurePrisma(serverId = 'ssec') {
  vi.mocked(prisma.channel.findUnique).mockResolvedValue({ serverId, type: 'voice', secure: true } as any);
  vi.mocked(prisma.serverMember.findUnique).mockResolvedValue({ userId: 'x', serverId } as any);
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'x', username: 'u', displayName: 'U', avatarUrl: null } as any);
  vi.mocked(prisma.user.findMany).mockResolvedValue([] as any);
}

const DEVICE = 'device-aaaa1111';
const EPOCH = 'epochAAAA0001';

describe('voiceHandler — secure voice channels (spec §21)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinableSecurePrisma();
  });

  it('join stores a valid deviceId and broadcasts it on voice:user_joined', async () => {
    const { socket, handlers } = createMockSocket('sv-1', 'sock-sv-1');
    const io = createMockIO();
    handleVoiceEvents(io as any, socket as any);

    await handlers.get('voice:join')!('sec-a', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    expect(io._emit).toHaveBeenCalledWith('voice:user_joined', expect.objectContaining({
      channelId: 'sec-a',
      user: expect.objectContaining({ deviceId: DEVICE }),
    }));
    // Mirrored to Redis so cross-node replays carry the routing hint too
    const [join] = scriptCalls(JOIN_SCRIPT);
    expect(join.keys[1]).toBe('voice:channel:users:sec-a');
    expect(join.arguments[2]).toBe('sv-1');
    expect(join.arguments[3]).toContain('"e2eDeviceId":"' + DEVICE + '"');
    // ...and every state rewrite keeps it
    handlers.get('voice:mute')!(true);
    expect(scriptCalls(STATE_SCRIPT)[0].arguments[2]).toContain('"e2eDeviceId":"' + DEVICE + '"');
  });

  it('REFUSES a secure join with a malformed E2E announcement, and ignores deviceId on plaintext channels', async () => {
    const { socket, handlers } = createMockSocket('sv-2', 'sock-sv-2');
    const io = createMockIO();
    handleVoiceEvents(io as any, socket as any);

    // A secure voice channel has no plaintext mode: a participant nobody can
    // key must not be admitted at all.
    await handlers.get('voice:join')!('sec-b', { selfMute: false, selfDeaf: false, deviceId: 'bad device!!', epoch: EPOCH });
    expect(io._emit.mock.calls.find((c: unknown[]) => c[0] === 'voice:user_joined')).toBeUndefined();
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'This voice channel requires end-to-end encryption support.' });

    // Same when the epoch is missing entirely (an un-updated client)
    vi.clearAllMocks();
    mockJoinableSecurePrisma();
    const { socket: s0, handlers: h0 } = createMockSocket('sv-2b', 'sock-sv-2b');
    const io0 = createMockIO();
    handleVoiceEvents(io0 as any, s0 as any);
    await h0.get('voice:join')!('sec-b2', { selfMute: false, selfDeaf: false, deviceId: DEVICE });
    expect(io0._emit.mock.calls.find((c: unknown[]) => c[0] === 'voice:user_joined')).toBeUndefined();

    // Plaintext channel: a well-formed deviceId is still not honored
    vi.clearAllMocks();
    mockJoinablePrisma();
    const { socket: s2, handlers: h2 } = createMockSocket('sv-3', 'sock-sv-3');
    const io2 = createMockIO();
    handleVoiceEvents(io2 as any, s2 as any);
    await h2.get('voice:join')!('plain-b', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });
    const joined2 = io2._emit.mock.calls.find((c: unknown[]) => c[0] === 'voice:user_joined');
    expect((joined2![1] as { user: Record<string, unknown> }).user.deviceId).toBeUndefined();
  });

  it('rejects video AND claimed screen-audio producers (audio-only v1)', async () => {
    const { socket, handlers } = createMockSocket('sv-4', 'sock-sv-4');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('sec-c', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    const ack1 = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'video', rtpParameters: {} }, ack1);
    expect(ack1).toHaveBeenCalledWith({ error: 'Screen sharing is not available in secure voice channels' });

    const ack2 = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {}, appData: { type: 'screen-audio' } }, ack2);
    expect(ack2).toHaveBeenCalledWith({ error: 'Screen sharing is not available in secure voice channels' });

    // Plain mic audio still works
    const ack3 = vi.fn();
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, ack3);
    expect(ack3).toHaveBeenCalledWith({ producerId: expect.any(String) });
  });

  it('rejects the screen-share slot claim', async () => {
    const { socket, handlers } = createMockSocket('sv-5', 'sock-sv-5');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('sec-d', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    const cb = vi.fn();
    handlers.get('voice:screen_share:start')!(cb);
    expect(cb).toHaveBeenCalledWith({ ok: false, error: 'Screen sharing is not available in secure voice channels' });
  });

  it('force_move out of a secure channel is refused with the opacity-preserving error', async () => {
    const { socket, handlers } = createMockSocket('sv-6', 'sock-sv-6');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('sec-e', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    const { socket: actor, handlers: actorHandlers } = createMockSocket('sv-mod', 'sock-sv-mod');
    handleVoiceEvents(createMockIO() as any, actor as any);
    await actorHandlers.get('voice:force_move')!({ userId: 'sv-6', targetChannelId: 'anywhere' });

    // Same message a moderator gets for a user in NO channel — no oracle
    expect(actor.emit).toHaveBeenCalledWith('voice:error', { message: 'User is not in a voice channel.' });
  });

  it('force_move INTO a secure channel is refused like a nonexistent target', async () => {
    // Target user sits in a PLAINTEXT channel
    vi.clearAllMocks();
    mockJoinablePrisma();
    const { socket, handlers } = createMockSocket('sv-7', 'sock-sv-7');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('plain-e');

    // The move target resolves to a SECURE voice channel
    vi.mocked(prisma.channel.findUnique).mockResolvedValue({ serverId: 's1', type: 'voice', secure: true } as any);
    const { socket: actor, handlers: actorHandlers } = createMockSocket('sv-mod2', 'sock-sv-mod2');
    handleVoiceEvents(createMockIO() as any, actor as any);
    await actorHandlers.get('voice:force_move')!({ userId: 'sv-7', targetChannelId: 'sec-target' });

    expect(actor.emit).toHaveBeenCalledWith('voice:error', { message: 'Invalid target voice channel.' });
  });

  it('voice:e2e:key relays opaque envelopes between co-participants only', async () => {
    const io = createMockIO();
    const { socket: a, handlers: ha } = createMockSocket('sv-ka', 'sock-sv-ka');
    handleVoiceEvents(io as any, a as any);
    await ha.get('voice:join')!('sec-k', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    mockJoinableSecurePrisma();
    const { socket: b, handlers: hb } = createMockSocket('sv-kb', 'sock-sv-kb');
    handleVoiceEvents(io as any, b as any);
    await hb.get('voice:join')!('sec-k', { selfMute: false, selfDeaf: false, deviceId: 'device-bbbb2222', epoch: 'epochBBBB0001' });

    io.to.mockClear();
    io._emit.mockClear();

    const envelope = '{"v":1,"e":"olm1","t":0,"b":"Zg"}';
    ha.get('voice:e2e:key')!({ to: 'sv-kb', envelope });

    expect(io.to).toHaveBeenCalledWith('sock-sv-kb');
    expect(io._emit).toHaveBeenCalledWith('voice:e2e:key', {
      channelId: 'sec-k',
      from: 'sv-ka',
      fromDeviceId: DEVICE,
      envelope,
    });

    // Gating: non-participant target, self-target, non-envelope shape,
    // oversized payload — all dropped without relay
    io._emit.mockClear();
    ha.get('voice:e2e:key')!({ to: 'stranger', envelope });
    ha.get('voice:e2e:key')!({ to: 'sv-ka', envelope });
    ha.get('voice:e2e:key')!({ to: 'sv-kb', envelope: '{"type":"plaintext"}' });
    ha.get('voice:e2e:key')!({ to: 'sv-kb', envelope: '{"v":1,"e":"olm1"' + 'x'.repeat(20000) });
    ha.get('voice:e2e:key')!({ to: 'sv-kb', envelope: 42 });
    expect(io._emit).not.toHaveBeenCalled();

    // key_request relays with the same co-presence gate
    hb.get('voice:e2e:key_request')!({ to: 'sv-ka' });
    expect(io._emit).toHaveBeenCalledWith('voice:e2e:key_request', { channelId: 'sec-k', from: 'sv-kb' });
    io._emit.mockClear();
    hb.get('voice:e2e:key_request')!({ to: 'nobody' });
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('voice:e2e:key never relays from a PLAINTEXT channel', async () => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('sv-kp', 'sock-sv-kp');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('plain-k');

    io._emit.mockClear();
    handlers.get('voice:e2e:key')!({ to: 'anyone', envelope: '{"v":1,"e":"olm1","t":0,"b":"Zg"}' });
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('getVoiceDiagnostics is BLIND to secure channels (admin opacity)', async () => {
    const { socket, handlers } = createMockSocket('sv-8', 'sock-sv-8');
    handleVoiceEvents(createMockIO() as any, socket as any);
    await handlers.get('voice:join')!('sec-diag', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    mockJoinablePrisma();
    const { socket: s2, handlers: h2 } = createMockSocket('sv-9', 'sock-sv-9');
    handleVoiceEvents(createMockIO() as any, s2 as any);
    await h2.get('voice:join')!('plain-diag');

    const diag = getVoiceDiagnostics();
    const ids = diag.map((d) => d.channelId);
    expect(ids).toContain('plain-diag');
    expect(ids).not.toContain('sec-diag');
  });

  it('evictUserFromChannelVoice tears down one member; cleanupChannelVoice empties the channel', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('sv-ev', 'sock-sv-ev');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('sec-ev', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    evictUserFromChannelVoice(io as any, 'sec-ev', 'sv-ev');
    expect(io.to).toHaveBeenCalledWith('sock-sv-ev');
    expect(io._emit).toHaveBeenCalledWith('voice:error', { message: 'You have been disconnected from this voice channel.' });
    // The departure carries the epoch of the session that left
    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'sec-ev', userId: 'sv-ev', epoch: EPOCH });

    // Rejoin, then delete the whole channel
    mockJoinableSecurePrisma();
    const { socket: s2, handlers: h2 } = createMockSocket('sv-ev2', 'sock-sv-ev2');
    handleVoiceEvents(io as any, s2 as any);
    await h2.get('voice:join')!('sec-ev2', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    io._emit.mockClear();
    cleanupChannelVoice(io as any, 'sec-ev2');
    expect(io._emit).toHaveBeenCalledWith('voice:error', { message: 'This voice channel no longer exists.' });
    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'sec-ev2', userId: 'sv-ev2', epoch: EPOCH });
    // Idempotent on an already-empty channel
    cleanupChannelVoice(io as any, 'sec-ev2');
  });

  it('eviction CLEARS the evicted local socket so it cannot keep acting on the channel', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('sv-ev3', 'sock-sv-ev3');
    io.sockets.sockets.set('sock-sv-ev3', socket); // local participant
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('sec-ev3', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });
    expect(socket.data.voiceChannelId).toBe('sec-ev3');

    evictUserFromChannelVoice(io as any, 'sec-ev3', 'sv-ev3');

    // Left set, the routed-event wrapper would keep running handlers for a
    // channel this member was removed from (speaking/key_request injection).
    expect(socket.data.voiceChannelId).toBeUndefined();
  });

  it('announces the E2E epoch to peers and mirrors it (recipient-session binding)', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('sv-ep', 'sock-sv-ep');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('sec-ep', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });

    const joined = io._emit.mock.calls.find((c) => c[0] === 'voice:user_joined');
    expect(joined?.[1].user).toMatchObject({ deviceId: DEVICE, epoch: EPOCH });
  });

  it('a departure carries the epoch of the session that left: a re-join announces the new epoch after the old session leaves with its own', async () => {
    const io = createMockIO();
    const { socket: first, handlers: h1 } = createMockSocket('sv-rj', 'sock-sv-rj-1');
    handleVoiceEvents(io as any, first as any);
    await h1.get('voice:join')!('sec-rj', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: EPOCH });
    io._emit.mockClear();

    // The same user joins again from a new socket (a reconnect), in a new session
    mockJoinableSecurePrisma();
    const { socket: second, handlers: h2 } = createMockSocket('sv-rj', 'sock-sv-rj-2');
    handleVoiceEvents(io as any, second as any);
    await h2.get('voice:join')!('sec-rj', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: 'epochNEWW0002' });

    const events = io._emit.mock.calls.map((call) => call[0]);
    const left = io._emit.mock.calls.find((call) => call[0] === 'voice:user_left');
    const joined = io._emit.mock.calls.find((call) => call[0] === 'voice:user_joined');
    expect(left?.[1]).toEqual({ channelId: 'sec-rj', userId: 'sv-rj', epoch: EPOCH });
    expect(joined?.[1].user).toMatchObject({ deviceId: DEVICE, epoch: 'epochNEWW0002' });
    expect(events.indexOf('voice:user_left')).toBeLessThan(events.indexOf('voice:user_joined'));
  });

  it('strips a malformed epoch rather than relaying it', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('sv-ep2', 'sock-sv-ep2');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('sec-ep2', { selfMute: false, selfDeaf: false, deviceId: DEVICE, epoch: 'no' });

    const joined = io._emit.mock.calls.find((c) => c[0] === 'voice:user_joined');
    expect(joined?.[1].user.epoch).toBeUndefined();
  });
});

// ─── §19 opacity on voice:join (F14) ────────────────────────────────────────

describe('voiceHandler — secure voice channel join is opaque to non-members', () => {
  const NOT_FOUND = { message: 'Voice channel not found.' };
  const SECURE_ROW = { serverId: 's1', type: 'voice', secure: true };

  beforeEach(() => {
    vi.clearAllMocks();
    // mockReset on the mocks these tests queue once-values for: clearAllMocks
    // keeps queued mockResolvedValueOnce values, so a once-value a test never
    // consumed armed the NEXT test — this describe used to pass in the full
    // run and fail when run on its own. Defaults re-established after.
    vi.mocked(prisma.channel.findUnique).mockReset();
    vi.mocked(prisma.serverMember.findUnique).mockReset();
    vi.mocked(hasChannelPermission).mockReset();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  afterEach(() => {
    // Leave nothing queued for the describes that follow
    vi.mocked(prisma.channel.findUnique).mockReset();
    vi.mocked(prisma.serverMember.findUnique).mockReset();
    vi.mocked(hasChannelPermission).mockReset();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  // There are TWO paths into the join and both have a secure arm. The
  // routing wrapper's pre-check answers a non-member before the inner
  // handler runs; the inner handler's own membership + CONNECT checks are
  // what the relay/dispatch path — which never passes through the wrapper —
  // relies on. Each arm is exercised on its own: a test that only reaches the
  // wrapper leaves the inner arm's opacity entirely unverified.

  it('wrapper: answers a secure channel the user cannot CONNECT to exactly like a nonexistent channel', async () => {
    const { socket, handlers } = createMockSocket('probe-1', 'sock-probe-1');
    handleVoiceEvents(createMockIO() as any, socket as any);
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce(SECURE_ROW as any);
    vi.mocked(hasChannelPermission).mockResolvedValueOnce(false);

    await handlers.get('voice:join')!('sec-hidden');

    expect(socket.emit).toHaveBeenCalledWith('voice:error', NOT_FOUND);
    expect(prisma.serverMember.findUnique).not.toHaveBeenCalled(); // never reached the inner handler
  });

  it('inner handler: answers a non-SERVER-member exactly like a nonexistent channel', async () => {
    const { socket, handlers } = createMockSocket('probe-1b', 'sock-probe-1b');
    handleVoiceEvents(createMockIO() as any, socket as any);
    // One row for the wrapper's pre-check (which passes: CONNECT defaults to
    // true), one for the inner handler's own lookup
    vi.mocked(prisma.channel.findUnique)
      .mockResolvedValueOnce(SECURE_ROW as any)
      .mockResolvedValueOnce(SECURE_ROW as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValueOnce(null);

    await handlers.get('voice:join')!('sec-hidden');

    expect(prisma.serverMember.findUnique).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith('voice:error', NOT_FOUND);
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', { message: 'You are not a member of this server.' });
  });

  it('inner handler: answers a server member who is not a CHANNEL member exactly like a nonexistent channel', async () => {
    const { socket, handlers } = createMockSocket('probe-2', 'sock-probe-2');
    handleVoiceEvents(createMockIO() as any, socket as any);
    vi.mocked(prisma.channel.findUnique)
      .mockResolvedValueOnce(SECURE_ROW as any)
      .mockResolvedValueOnce(SECURE_ROW as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValueOnce({ userId: 'probe-2', serverId: 's1' } as any);
    // Wrapper pre-check passes, the inner handler's own CONNECT check fails:
    // computeUserChannelPermissions returns 0n for a non-ChannelMember of a
    // secure channel, ahead of the owner/ADMINISTRATOR fast paths
    vi.mocked(hasChannelPermission)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await handlers.get('voice:join')!('sec-hidden');

    expect(hasChannelPermission).toHaveBeenCalledTimes(2);
    expect(socket.emit).toHaveBeenCalledWith('voice:error', NOT_FOUND);
    // The oracle was the message string — nothing else distinguishes the two
    expect(socket.emit).not.toHaveBeenCalledWith('voice:error', { message: 'You do not have permission to join this voice channel.' });
  });

  it('relay path: a non-member shim dispatched by the owner node gets the opaque answer too', async () => {
    // dispatchVoiceEvent → createVoiceHandlers bypasses the wrapper entirely;
    // the inner handler's secure arms are the ONLY defense here.
    const io = createMockIO();
    const shim = { id: 'shim-probe', data: { userId: 'probe-5' }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce(SECURE_ROW as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValueOnce(null);

    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['sec-hidden', null], vi.fn());

    expect(shim.emit).toHaveBeenCalledWith('voice:error', NOT_FOUND);
    expect(shim.emit).not.toHaveBeenCalledWith('voice:error', { message: 'You are not a member of this server.' });
  });

  it('charges the SAME rate-limit bucket a nonexistent id charges', async () => {
    // The message was only half the oracle. The wrapper answered a secure
    // channel before the inner handler's 'voice:join' bucket was touched, so a
    // prober could spend that bucket on random ids — which then go unanswered —
    // and tell a real secure channel apart by the fact that it still replies.
    const { socket, handlers } = createMockSocket('probe-4', 'sock-probe-4');
    handleVoiceEvents(createMockIO() as any, socket as any);
    vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce({ serverId: 's1', type: 'voice', secure: true } as any);
    vi.mocked(hasChannelPermission).mockResolvedValueOnce(false);

    await handlers.get('voice:join')!('sec-hidden');

    expect(vi.mocked(socketRateLimit)).toHaveBeenCalledWith(socket, 'voice:join', 10);
  });

  it('claims no channel ownership for a secure, a nonexistent, or a text-channel id', async () => {
    // Claiming writes voice:channel:node:{id}, and for a remote-owned channel
    // it force-leaves whatever call the caller was in — a side effect a prober
    // can feel. All three non-joinable answers must leave cluster state alone.
    for (const [label, row] of [
      ['secure', { serverId: 's1', type: 'voice', secure: true }],
      ['nonexistent', null],
      ['text channel', { serverId: 's1', type: 'text', secure: false }],
    ] as const) {
      vi.clearAllMocks();
      const { socket, handlers } = createMockSocket(`probe-${label}`, `sock-${label}`);
      handleVoiceEvents(createMockIO() as any, socket as any);
      vi.mocked(prisma.channel.findUnique).mockResolvedValueOnce(row as any);
      vi.mocked(hasChannelPermission).mockResolvedValueOnce(false);

      await handlers.get('voice:join')!('probe-id');

      expect(socket.emit, label).toHaveBeenCalledWith('voice:error', NOT_FOUND);
      expect(mockRelay.resolveOrClaimChannelOwner, label).not.toHaveBeenCalled();
    }
  });

  it('keeps the informative messages for NON-secure voice channels', async () => {
    const { socket, handlers } = createMockSocket('probe-3', 'sock-probe-3');
    handleVoiceEvents(createMockIO() as any, socket as any);
    vi.mocked(prisma.channel.findUnique)
      .mockResolvedValueOnce({ serverId: 's1', type: 'voice', secure: false } as any)
      .mockResolvedValueOnce({ serverId: 's1', type: 'voice', secure: false } as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValueOnce({ userId: 'probe-3', serverId: 's1' } as any);
    vi.mocked(hasChannelPermission).mockResolvedValueOnce(false);

    await handlers.get('voice:join')!('open-vc');

    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'You do not have permission to join this voice channel.' });
  });
});

// ─── Connect-time replay carries the E2E routing hints (F3) ─────────────────

describe('voiceHandler — getVoiceStateForServers', () => {
  /** Drive the two pipelined exec() calls: channel→server, then the user hashes. */
  function mockMirror(channelId: string, serverId: string, users: Record<string, string>) {
    mockVoiceRedis.sMembers.mockResolvedValueOnce([channelId]);
    const chain = mockVoiceRedis.multi();
    chain.exec.mockResolvedValueOnce([serverId]).mockResolvedValueOnce([users]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('carries e2eDeviceId/e2eEpoch through the round trip', async () => {
    // Dropping these made every occupant trip the client's "joined without an
    // E2E device/epoch" branch on reconnect, which deletes their buffered keys
    // and never re-vets them (spec §21).
    mockMirror('sec-vc', 'srv-1', {
      'u-1': JSON.stringify({
        selfMute: true, selfDeaf: false, nodeId: 'n1',
        e2eDeviceId: 'device-aaaa1111', e2eEpoch: 'epochAAAA0001',
      }),
    });

    const [state] = await getVoiceStateForServers(['srv-1']);

    expect(state.userStates.get('u-1')).toMatchObject({
      selfMute: true,
      selfDeaf: false,
      serverMuted: false,
      serverDeafened: false,
      e2eDeviceId: 'device-aaaa1111',
      e2eEpoch: 'epochAAAA0001',
    });
  });

  it('skips a malformed mirror entry instead of throwing', async () => {
    // The unguarded JSON.parse here aborted the REST of connection setup for
    // every user connecting to that server — unread counts, DM presence, the
    // status:'online' write — on one bad hash value.
    mockMirror('vc', 'srv-1', {
      'u-bad': 'not json at all',
      'u-good': JSON.stringify({ selfMute: false, selfDeaf: false }),
    });

    const [state] = await getVoiceStateForServers(['srv-1']);

    expect(state.userIds).toEqual(['u-good']);
    expect(state.userStates.has('u-bad')).toBe(false);
  });

  it('drops a channel whose entries are ALL unparseable rather than replaying an empty one', async () => {
    mockMirror('vc', 'srv-1', { 'u-bad': '{{{' });

    await expect(getVoiceStateForServers(['srv-1'])).resolves.toEqual([]);
  });

  // Valid JSON that is not an object slipped past the parse guard: `null`
  // parses cleanly and the first property read then threw OUTSIDE the try —
  // the exact outer-catch abort the guard was added to prevent.
  it.each([
    ['null', 'null'],
    ['a number', '1'],
    ['a string', '"x"'],
    ['an array', '[1]'],
  ])('skips a mirror entry that is valid JSON but %s', async (_what, json) => {
    mockMirror('vc', 'srv-1', {
      'u-bad': json,
      'u-good': JSON.stringify({ selfMute: true, selfDeaf: false }),
    });

    const [state] = await getVoiceStateForServers(['srv-1']);

    expect(state.userIds).toEqual(['u-good']);
    expect(state.userStates.get('u-good')?.selfMute).toBe(true);
  });
});

// ─── Occupancy replay (connect, and joining a server) ───────────────────────

describe('voiceHandler — replayVoiceState', () => {
  /** Drive the three pipelined exec() calls: channel→server, the user hashes,
   *  then the sharers (one per entry, null without a share). */
  function mockMirror(entries: Array<{ channelId: string; serverId: string; users: Record<string, string>; sharer?: string }>) {
    mockVoiceRedis.sMembers.mockResolvedValueOnce(entries.map((e) => e.channelId));
    const chain = mockVoiceRedis.multi();
    chain.exec
      .mockResolvedValueOnce(entries.map((e) => e.serverId))
      .mockResolvedValueOnce(entries.map((e) => e.users))
      .mockResolvedValueOnce(entries.map((e) => e.sharer ?? null));
  }

  function target() {
    return { emit: vi.fn() };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'u-1', username: 'one', displayName: 'One', avatarUrl: null },
      { id: 'u-2', username: 'two', displayName: 'Two', avatarUrl: null },
    ] as any);
  });

  it('emits one voice:channel_users per occupied channel, in the join replay shape', async () => {
    mockMirror([{
      channelId: 'vc', serverId: 'srv-1',
      users: {
        'u-1': JSON.stringify({ selfMute: true, selfDeaf: false, serverMuted: false, serverDeafened: true }),
        'u-2': JSON.stringify({ selfMute: false, selfDeaf: false }),
      },
    }]);
    const t = target();

    await replayVoiceState(t, ['srv-1'], new Set(['vc']));

    expect(t.emit).toHaveBeenCalledTimes(1);
    expect(t.emit).toHaveBeenCalledWith('voice:channel_users', {
      channelId: 'vc',
      serverId: 'srv-1',
      users: [
        { id: 'u-1', username: 'one', displayName: 'One', avatarUrl: null, selfMute: true, selfDeaf: false, serverMuted: false, serverDeafened: true, speaking: false },
        { id: 'u-2', username: 'two', displayName: 'Two', avatarUrl: null, selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false },
      ],
    });
  });

  it('forwards e2eDeviceId/e2eEpoch as deviceId/epoch, matching the voice:join replay shape', async () => {
    // A replay without them makes every occupant trip the client's "joined
    // without an E2E device/epoch" branch, which drops their buffered keys and
    // never re-vets them (spec §21)
    mockMirror([{
      channelId: 'sec-vc', serverId: 'srv-1',
      users: { 'u-1': JSON.stringify({ selfMute: false, selfDeaf: false, e2eDeviceId: 'device-aaaa1111', e2eEpoch: 'epochAAAA0001' }) },
    }]);
    const t = target();

    await replayVoiceState(t, ['srv-1'], new Set(['sec-vc']));

    const users = (t.emit.mock.calls[0][1] as { users: Array<Record<string, unknown>> }).users;
    expect(users[0]).toMatchObject({ id: 'u-1', deviceId: 'device-aaaa1111', epoch: 'epochAAAA0001' });
  });

  it('omits the E2E keys entirely for a plaintext channel, rather than sending undefined', async () => {
    mockMirror([{ channelId: 'vc', serverId: 'srv-1', users: { 'u-1': JSON.stringify({ selfMute: false, selfDeaf: false }) } }]);
    const t = target();

    await replayVoiceState(t, ['srv-1'], new Set(['vc']));

    const users = (t.emit.mock.calls[0][1] as { users: Array<Record<string, unknown>> }).users;
    expect(users[0]).not.toHaveProperty('deviceId');
    expect(users[0]).not.toHaveProperty('epoch');
  });

  it('never replays a channel outside the visible set (channel:{id} is the VIEW boundary)', async () => {
    mockMirror([
      { channelId: 'vc-public', serverId: 'srv-1', users: { 'u-1': JSON.stringify({ selfMute: false, selfDeaf: false }) } },
      { channelId: 'vc-staff', serverId: 'srv-1', users: { 'u-2': JSON.stringify({ selfMute: false, selfDeaf: false }) } },
    ]);
    const t = target();

    await replayVoiceState(t, ['srv-1'], new Set(['vc-public']));

    expect(t.emit).toHaveBeenCalledTimes(1);
    expect(t.emit.mock.calls[0][1]).toMatchObject({ channelId: 'vc-public' });
  });

  it('adds the screen-share state of a channel with a sharer, read in ONE pipelined round trip (connect hot path)', async () => {
    mockMirror([
      { channelId: 'vc', serverId: 'srv-1', users: { 'u-1': JSON.stringify({ selfMute: false, selfDeaf: false }) }, sharer: 'u-1' },
      { channelId: 'vc-quiet', serverId: 'srv-1', users: { 'u-2': JSON.stringify({ selfMute: false, selfDeaf: false }) } },
    ]);
    const t = target();

    await replayVoiceState(t, ['srv-1'], new Set(['vc', 'vc-quiet']));

    expect(t.emit).toHaveBeenCalledWith('voice:screen_share:state', { channelId: 'vc', sharingUserId: 'u-1' });
    expect(t.emit).not.toHaveBeenCalledWith('voice:screen_share:state', expect.objectContaining({ channelId: 'vc-quiet' }));
    // Never a GET per channel
    expect(mockVoiceRedis.get).not.toHaveBeenCalled();
    const chain = mockVoiceRedis.multi();
    expect(chain.get).toHaveBeenCalledWith('voice:screen:vc');
    expect(chain.get).toHaveBeenCalledWith('voice:screen:vc-quiet');
  });

  it('emits nothing when no visible channel has occupants', async () => {
    mockVoiceRedis.sMembers.mockResolvedValueOnce([]);
    const t = target();

    await replayVoiceState(t, ['srv-1'], new Set(['vc']));

    expect(t.emit).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('stamps every list with source "connect" when asked (a snapshot the client may ignore for its own channel), and omits the key otherwise', async () => {
    mockMirror([{ channelId: 'vc', serverId: 'srv-1', users: { 'u-1': JSON.stringify({ selfMute: false, selfDeaf: false }) } }]);
    const snapshot = target();
    await replayVoiceState(snapshot, ['srv-1'], new Set(['vc']), { source: 'connect' });
    expect(snapshot.emit.mock.calls[0][1]).toMatchObject({ channelId: 'vc', source: 'connect' });

    mockMirror([{ channelId: 'vc', serverId: 'srv-1', users: { 'u-1': JSON.stringify({ selfMute: false, selfDeaf: false }) } }]);
    const plain = target();
    await replayVoiceState(plain, ['srv-1'], new Set(['vc']));
    expect(plain.emit.mock.calls[0][1]).not.toHaveProperty('source');
  });
});

// ─── A newer connection of the same user takes the session ──────────────────

describe('voiceHandler — session takeover notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.channel.findUnique).mockResolvedValue({ serverId: 's1', type: 'voice' } as any);
    vi.mocked(prisma.serverMember.findUnique).mockResolvedValue({ userId: 'x', serverId: 's1' } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'x', username: 'u', displayName: 'U', avatarUrl: null } as any);
    vi.mocked(prisma.user.findMany).mockResolvedValue([] as any);
  });

  it('tells the evicted socket its session moved when ANOTHER socket of the user joins', async () => {
    // The same account on a second device: the first device's client still
    // shows a connected panel over closed transports, and ~30 s later its DTLS
    // failure handler re-joins and evicts the newer device in turn
    const io = createMockIO();
    const c1 = createMockSocket('user-T', 'socket-T1');
    const c2 = createMockSocket('user-T', 'socket-T2');
    io.sockets.sockets.set('socket-T1', c1.socket);
    io.sockets.sockets.set('socket-T2', c2.socket);
    handleVoiceEvents(io as any, c1.socket as any);
    handleVoiceEvents(io as any, c2.socket as any);
    await c1.handlers.get('voice:join')!('ch-T');
    io.to.mockClear();
    io._emit.mockClear();

    await c2.handlers.get('voice:join')!('ch-T');

    expect(io.to).toHaveBeenCalledWith('socket-T1');
    // Scoped to the channel: a notice arriving after that device moved on to
    // another channel must not end its new call
    expect(io._emit).toHaveBeenCalledWith('voice:error', { message: VOICE_SESSION_TAKEN_OVER, channelId: 'ch-T' });
    // The newer socket owns the session
    expect(c2.socket.data.voiceChannelId).toBe('ch-T');
    expect(c1.socket.data.voiceChannelId).toBeUndefined();
  });

  it('is silent when the SAME socket re-joins (a transport restart on one connection)', async () => {
    const io = createMockIO();
    const c1 = createMockSocket('user-S', 'socket-S1');
    io.sockets.sockets.set('socket-S1', c1.socket);
    handleVoiceEvents(io as any, c1.socket as any);
    await c1.handlers.get('voice:join')!('ch-S');
    io._emit.mockClear();

    await c1.handlers.get('voice:join')!('ch-S');

    expect(io._emit).not.toHaveBeenCalledWith('voice:error', expect.objectContaining({ message: VOICE_SESSION_TAKEN_OVER }));
    expect(c1.socket.data.voiceChannelId).toBe('ch-S');
  });

  it('is silent on a plain leave or disconnect of the owning socket', async () => {
    const io = createMockIO();
    const c1 = createMockSocket('user-L', 'socket-L1');
    handleVoiceEvents(io as any, c1.socket as any);
    await c1.handlers.get('voice:join')!('ch-L');
    io._emit.mockClear();

    c1.handlers.get('voice:leave')!();

    expect(io._emit).not.toHaveBeenCalledWith('voice:error', expect.anything());
    await settleDepartures();
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-L', userId: 'user-L' });
  });
});

// ─── The voice user cap counts the other occupants ──────────────────────────
// The occupants of a channel are keyed by user id and the cap is checked before
// the force-leave, so a member's own session counted against them: at the cap
// their re-join (a transport restart, the same account on a second device) was
// answered 'Voice channel is full', which names no channel, and the client
// left the call. The join replaces that session, so only the others count.
describe('voiceHandler — the voice user cap counts the other occupants', () => {
  const FULL = { message: 'Voice channel is full' };
  const limitsWith = (maxVoiceUsersPerChannel: number) => ({
    maxChannelsPerServer: 20,
    maxVoiceUsersPerChannel,
    maxCategoriesPerServer: 12,
    maxMembersPerServer: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
    vi.mocked(getEffectiveLimits).mockResolvedValue(limitsWith(2));
  });

  afterEach(() => {
    vi.mocked(getEffectiveLimits).mockResolvedValue(limitsWith(12));
  });

  function participant(io: ReturnType<typeof createMockIO>, userId: string, socketId: string) {
    const created = createMockSocket(userId, socketId);
    io.sockets.sockets.set(socketId, created.socket);
    handleVoiceEvents(io as any, created.socket as any);
    return created;
  }

  const transportsSentTo = (socket: { emit: ReturnType<typeof vi.fn> }) =>
    socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:transport_created').length;

  it('accepts the re-join of a member already in the channel at the cap', async () => {
    const io = createMockIO();
    const a = participant(io, 'cap-a', 'sock-cap-a');
    const b = participant(io, 'cap-b', 'sock-cap-b');
    await a.handlers.get('voice:join')!('ch-cap-1');
    await b.handlers.get('voice:join')!('ch-cap-1');
    expect(transportsSentTo(a.socket)).toBe(1);

    // Two occupants, limit 2: the channel is full, and A joins it again
    await a.handlers.get('voice:join')!('ch-cap-1');

    expect(a.socket.emit).not.toHaveBeenCalledWith('voice:error', FULL);
    expect(transportsSentTo(a.socket)).toBe(2);
    expect(a.socket.data.voiceChannelId).toBe('ch-cap-1');
    cleanupChannelVoice(io as any, 'ch-cap-1');
  });

  it('still refuses another user at the cap', async () => {
    const io = createMockIO();
    const a = participant(io, 'cap2-a', 'sock-cap2-a');
    const b = participant(io, 'cap2-b', 'sock-cap2-b');
    const c = participant(io, 'cap2-c', 'sock-cap2-c');
    await a.handlers.get('voice:join')!('ch-cap-2');
    await b.handlers.get('voice:join')!('ch-cap-2');

    await c.handlers.get('voice:join')!('ch-cap-2');

    expect(c.socket.emit).toHaveBeenCalledWith('voice:error', FULL);
    expect(transportsSentTo(c.socket)).toBe(0);
    expect(c.socket.data.voiceChannelId).toBeUndefined();
    // The two in the channel keep their sessions
    expect(a.socket.data.voiceChannelId).toBe('ch-cap-2');
    expect(b.socket.data.voiceChannelId).toBe('ch-cap-2');
    cleanupChannelVoice(io as any, 'ch-cap-2');
  });

  it('accepts a second socket of the same user at the cap and tells the first its session moved', async () => {
    const io = createMockIO();
    const first = participant(io, 'cap3-a', 'sock-cap3-a1');
    const b = participant(io, 'cap3-b', 'sock-cap3-b');
    const second = participant(io, 'cap3-a', 'sock-cap3-a2');
    await first.handlers.get('voice:join')!('ch-cap-3');
    await b.handlers.get('voice:join')!('ch-cap-3');
    io.to.mockClear();
    io._emit.mockClear();

    await second.handlers.get('voice:join')!('ch-cap-3');

    expect(second.socket.emit).not.toHaveBeenCalledWith('voice:error', FULL);
    expect(transportsSentTo(second.socket)).toBe(1);
    expect(second.socket.data.voiceChannelId).toBe('ch-cap-3');
    expect(io.to).toHaveBeenCalledWith('sock-cap3-a1');
    expect(io._emit).toHaveBeenCalledWith('voice:error', { message: VOICE_SESSION_TAKEN_OVER, channelId: 'ch-cap-3' });
    expect(first.socket.data.voiceChannelId).toBeUndefined();
    cleanupChannelVoice(io as any, 'ch-cap-3');
  });

  it('refuses a first join when the limit is 0', async () => {
    vi.mocked(getEffectiveLimits).mockResolvedValue(limitsWith(0));
    const io = createMockIO();
    const a = participant(io, 'cap4-a', 'sock-cap4-a');

    await a.handlers.get('voice:join')!('ch-cap-4');

    expect(a.socket.emit).toHaveBeenCalledWith('voice:error', FULL);
    expect(transportsSentTo(a.socket)).toBe(0);
    expect(a.socket.data.voiceChannelId).toBeUndefined();
  });

  // The cap is checked before the join's awaits and the seat is taken at the
  // insert after them: a join parked on the router lets another one through.
  describe('a race for a seat between the check and the insert', () => {
    beforeEach(() => {
      // Each joiner's own row, so the arrivals announced can be told apart
      vi.mocked(prisma.user.findUnique).mockImplementation((async (args: { where: { id: string } }) => (
        { id: args.where.id, username: args.where.id, displayName: args.where.id, avatarUrl: null }
      )) as never);
    });

    afterEach(() => {
      mockJoinablePrisma();
    });

    /** The next router lookup waits until the returned function is called. */
    function parkNextRouter(): () => void {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(getOrCreateRouter).mockImplementationOnce((async () => { await gate; return mockRouter; }) as never);
      return release;
    }

    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    const occupants = (channelId: string) =>
      (getVoiceDiagnostics().find((entry) => entry.channelId === channelId)?.users ?? []).map((u) => u.userId).sort();

    const arrivalsAnnounced = (io: ReturnType<typeof createMockIO>, userId: string) =>
      io._emit.mock.calls.filter((call: unknown[]) =>
        call[0] === 'voice:user_joined' && (call[1] as { user: { id: string } }).user.id === userId).length;

    it('refuses a newcomer whose check passed for the last seat another newcomer took first', async () => {
      const io = createMockIO();
      const a = participant(io, 'cap5-a', 'sock-cap5-a');
      const b = participant(io, 'cap5-b', 'sock-cap5-b');
      const c = participant(io, 'cap5-c', 'sock-cap5-c');
      await a.handlers.get('voice:join')!('ch-cap-5');

      // B passes the check for the last seat, then waits for the router
      const releaseRouter = parkNextRouter();
      const bJoin = b.handlers.get('voice:join')!('ch-cap-5');
      await flush();
      expect(getOrCreateRouter).toHaveBeenLastCalledWith('ch-cap-5');
      expect(b.socket.emit).not.toHaveBeenCalledWith('voice:error', FULL);

      // C takes the last seat meanwhile
      await c.handlers.get('voice:join')!('ch-cap-5');
      expect(transportsSentTo(c.socket)).toBe(1);
      const madeBeforeB = vi.mocked(createWebRtcTransport).mock.results.length;

      releaseRouter();
      await bJoin;

      expect(b.socket.emit).toHaveBeenCalledWith('voice:error', FULL);
      expect(transportsSentTo(b.socket)).toBe(0);
      const madeForB = await Promise.all(vi.mocked(createWebRtcTransport).mock.results.slice(madeBeforeB).map((r) => r.value));
      expect(madeForB).toHaveLength(2);
      for (const transport of madeForB) expect(transport.close).toHaveBeenCalled();
      expect(b.socket.data.voiceChannelId).toBeUndefined();
      expect(b.socket.leave).toHaveBeenCalledWith('voice:ch-cap-5');
      // A viewer of the channel keeps its events
      expect(b.socket.leave).not.toHaveBeenCalledWith('channel:ch-cap-5');
      expect(occupants('ch-cap-5')).toEqual(['cap5-a', 'cap5-c']);
      expect(arrivalsAnnounced(io, 'cap5-b')).toBe(0);
      expect(arrivalsAnnounced(io, 'cap5-c')).toBe(1);
      cleanupChannelVoice(io as any, 'ch-cap-5');
    });

    it('a refused newcomer without VIEW leaves the visibility room its join had entered', async () => {
      // CONNECT is granted; VIEW_CHANNEL, asked on the way out, is not
      vi.mocked(hasChannelPermission).mockImplementation((async (...args: unknown[]) => args[3] === (1n << 14n)) as never);
      try {
        const io = createMockIO();
        const a = participant(io, 'cap7-a', 'sock-cap7-a');
        const b = participant(io, 'cap7-b', 'sock-cap7-b');
        const c = participant(io, 'cap7-c', 'sock-cap7-c');
        await a.handlers.get('voice:join')!('ch-cap-7');

        const releaseRouter = parkNextRouter();
        const bJoin = b.handlers.get('voice:join')!('ch-cap-7');
        await flush();
        await c.handlers.get('voice:join')!('ch-cap-7');
        releaseRouter();
        await bJoin;
        await flush();

        expect(b.socket.emit).toHaveBeenCalledWith('voice:error', FULL);
        expect(b.socket.join).toHaveBeenCalledWith('channel:ch-cap-7');
        expect(b.socket.leave).toHaveBeenCalledWith('channel:ch-cap-7');
        // The two who hold a seat keep the room of their own channel
        expect(a.socket.leave).not.toHaveBeenCalledWith('channel:ch-cap-7');
        expect(c.socket.leave).not.toHaveBeenCalledWith('channel:ch-cap-7');
        cleanupChannelVoice(io as any, 'ch-cap-7');
      } finally {
        vi.mocked(hasChannelPermission).mockResolvedValue(true);
      }
    });

    it('lets a member re-joining at the cap back in when a newcomer took the seat meanwhile: one over the cap until someone leaves', async () => {
      const io = createMockIO();
      const a = participant(io, 'cap6-a', 'sock-cap6-a');
      const b = participant(io, 'cap6-b', 'sock-cap6-b');
      const c = participant(io, 'cap6-c', 'sock-cap6-c');
      await a.handlers.get('voice:join')!('ch-cap-6');
      await b.handlers.get('voice:join')!('ch-cap-6');

      // A re-joins at the cap: its seat is its own, given up at the
      // force-leave, and it waits for the router
      const releaseRouter = parkNextRouter();
      const aRejoin = a.handlers.get('voice:join')!('ch-cap-6');
      await flush();
      expect(occupants('ch-cap-6')).toEqual(['cap6-b']);

      // C finds the seat free and takes it
      await c.handlers.get('voice:join')!('ch-cap-6');
      expect(c.socket.data.voiceChannelId).toBe('ch-cap-6');

      releaseRouter();
      await aRejoin;

      expect(a.socket.emit).not.toHaveBeenCalledWith('voice:error', FULL);
      expect(transportsSentTo(a.socket)).toBe(2);
      expect(a.socket.data.voiceChannelId).toBe('ch-cap-6');
      expect(occupants('ch-cap-6')).toEqual(['cap6-a', 'cap6-b', 'cap6-c']);
      cleanupChannelVoice(io as any, 'ch-cap-6');
    });
  });
});

// ─── voice:speaking over the rate limit (#90) ───────────────────────────────
// The mic producer pauses on "not speaking" and resumes on "speaking". The
// events used to pass a fixed 120-a-minute limit FIRST: once a socket had spent
// it, the event that would resume the producer was dropped with the rest, and a
// producer left paused by the last accepted "false" stayed paused on the SFU
// while the person talked. These run the REAL fixed-window limiter.
describe('voiceHandler — voice:speaking keeps the latest state over the rate limit (#90)', () => {
  let realSocketRateLimit: typeof socketRateLimit;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
    ({ socketRateLimit: realSocketRateLimit } = await vi.importActual<typeof import('../../middleware/rateLimiter')>('../../middleware/rateLimiter'));
    vi.mocked(socketRateLimit).mockImplementation(realSocketRateLimit);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(socketRateLimit).mockReset();
    vi.mocked(socketRateLimit).mockReturnValue(true);
  });

  /** A joined local participant with a live mic producer. */
  async function joinedSpeaker(id: string) {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket(id, `sock-${id}`);
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!(`ch-${id}`);
    await handlers.get('voice:produce')!({ kind: 'audio', rtpParameters: {} }, vi.fn());
    const transports = await getCreatedTransports();
    const sendTransport = transports[transports.length - 2];
    const mic = await sendTransport.produce.mock.results[0].value;
    io._emit.mockClear();
    return { io, socket, handlers, mic };
  }

  /** `count` alternating speaking events starting with `true`. */
  function toggles(speak: (s: boolean) => unknown, count: number) {
    for (let i = 0; i < count; i++) speak(i % 2 === 0);
  }

  const speakingBroadcasts = (io: ReturnType<typeof createMockIO>) =>
    io._emit.mock.calls.filter(([event]) => event === 'voice:speaking').map(([, payload]) => payload.speaking);

  it('121 toggles in a minute, the last one "speaking": the mic producer ends RESUMED', async () => {
    const { handlers, mic } = await joinedSpeaker('sp-1');
    toggles((s) => handlers.get('voice:speaking')!(s), 121);
    expect(mic.paused).toBe(false);
    expect(mic.resume).toHaveBeenCalledTimes(61);
    expect(mic.pause).toHaveBeenCalledTimes(60);
  });

  it('an honest choppy speaker (~360 toggles a minute) has every one broadcast: the ring follows them live', async () => {
    const { io, handlers } = await joinedSpeaker('sp-2a');
    toggles((s) => handlers.get('voice:speaking')!(s), 360);
    expect(speakingBroadcasts(io)).toHaveLength(360);
  });

  it('the broadcast stays limited (360 a minute: it reaches every viewer of the channel), and the last state goes out when the window ends', async () => {
    const { io, handlers } = await joinedSpeaker('sp-2');
    toggles((s) => handlers.get('voice:speaking')!(s), 365); // ends on true
    expect(speakingBroadcasts(io)).toHaveLength(360);
    expect(speakingBroadcasts(io).at(-1)).toBe(false); // the 360th accepted one

    await vi.advanceTimersByTimeAsync(60_000);
    expect(speakingBroadcasts(io)).toHaveLength(361);
    expect(io._emit).toHaveBeenLastCalledWith('voice:speaking', { channelId: 'ch-sp-2', userId: 'sp-2', speaking: true });
  });

  it('past the indicator budget the producer still follows every state (its own budget is 600)', async () => {
    const { io, handlers, mic } = await joinedSpeaker('sp-2b');
    toggles((s) => handlers.get('voice:speaking')!(s), 401); // ends on true
    expect(speakingBroadcasts(io)).toHaveLength(360);
    expect(mic.pause.mock.calls.length + mic.resume.mock.calls.length).toBe(401);
    expect(mic.paused).toBe(false);
  });

  it('the producer work is bounded too, and the held state is applied when that window ends', async () => {
    const { handlers, mic } = await joinedSpeaker('sp-3');
    toggles((s) => handlers.get('voice:speaking')!(s), 700); // ends on false
    expect(mic.pause.mock.calls.length + mic.resume.mock.calls.length).toBe(600);
    expect(mic.paused).toBe(true); // the 600th accepted one was false

    handlers.get('voice:speaking')!(true); // over the budget: held
    expect(mic.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mic.paused).toBe(false);
    expect(mic.pause.mock.calls.length + mic.resume.mock.calls.length).toBe(601);
  });

  it('a held "speaking" never resumes a producer the person muted meanwhile', async () => {
    const { handlers, mic } = await joinedSpeaker('sp-4');
    toggles((s) => handlers.get('voice:speaking')!(s), 600); // the producer budget is spent, ends on false
    handlers.get('voice:speaking')!(true); // held
    handlers.get('voice:mute')!(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mic.paused).toBe(true);
  });

  it('a held state is dropped once the participant left (no broadcast, no producer call)', async () => {
    const { io, handlers, mic } = await joinedSpeaker('sp-5');
    toggles((s) => handlers.get('voice:speaking')!(s), 601); // the 601st (true) is held for the producer
    handlers.get('voice:leave')!();
    const calls = mic.pause.mock.calls.length + mic.resume.mock.calls.length;
    io._emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mic.pause.mock.calls.length + mic.resume.mock.calls.length).toBe(calls);
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a held state never overwrites a newer one accepted in the next window', async () => {
    const { handlers, mic } = await joinedSpeaker('sp-6');
    toggles((s) => handlers.get('voice:speaking')!(s), 600); // spent, ends on false
    handlers.get('voice:speaking')!(false); // held
    // The window ends but its timer has not run yet (a busy event loop):
    // the next event opens a new window and is applied at once
    vi.setSystemTime(Date.now() + 60_001);
    handlers.get('voice:speaking')!(true);
    expect(mic.paused).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mic.paused).toBe(false); // the stale "false" was dropped
  });

  it('a server-muted participant never has a held state broadcast', async () => {
    const { io, handlers } = await joinedSpeaker('sp-7');
    toggles((s) => handlers.get('voice:speaking')!(s), 601); // the 601st is held
    // A moderator in the same channel mutes them meanwhile
    const moderator = createMockSocket('mod-7', 'sock-mod-7');
    handleVoiceEvents(io as any, moderator.socket as any);
    await moderator.handlers.get('voice:join')!('ch-sp-7');
    await moderator.handlers.get('voice:server_mute')!({ userId: 'sp-7', muted: true });
    io._emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a held "speaking" applied after a self-mute is not broadcast', async () => {
    const { io, handlers } = await joinedSpeaker('sp-7a');
    toggles((s) => handlers.get('voice:speaking')!(s), 360); // the indicator budget is spent, ends on false
    handlers.get('voice:speaking')!(true); // held
    handlers.get('voice:mute')!(true);
    io._emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a self-mute switched on while the budget holds a "not speaking" turns the lit ring off at once, not when the window ends', async () => {
    const { io, handlers } = await joinedSpeaker('sp-7d');
    toggles((s) => handlers.get('voice:speaking')!(s), 359); // ends on true
    handlers.get('voice:speaking')!(true); // the 360th, the last the budget lets through
    expect(speakingBroadcasts(io)).toHaveLength(360);
    expect(speakingBroadcasts(io).at(-1)).toBe(true); // the ring is lit
    handlers.get('voice:speaking')!(false); // held until the window ends
    expect(speakingBroadcasts(io)).toHaveLength(360);
    io._emit.mockClear();

    handlers.get('voice:mute')!(true);
    expect(speakingBroadcasts(io)).toEqual([false]);
  });

  /** A moderator in the speaker's channel, on the speaker's io. */
  async function moderatorIn(io: ReturnType<typeof createMockIO>, id: string) {
    const moderator = createMockSocket(`mod-${id}`, `sock-mod-${id}`);
    handleVoiceEvents(io as any, moderator.socket as any);
    await moderator.handlers.get('voice:join')!(`ch-${id}`);
    return moderator.handlers;
  }

  it.each([
    ['mute', 'voice:server_mute', (id: string) => ({ userId: id, muted: true })],
    ['deafen', 'voice:server_deafen', (id: string) => ({ userId: id, deafened: true })],
  ] as const)('a moderator\'s %s switched on while the budget holds a "not speaking" turns the lit ring off at once', async (kind, event, payload) => {
    const id = `sp-7e-${kind}`;
    const { io, handlers } = await joinedSpeaker(id);
    const moderator = await moderatorIn(io, id);
    toggles((s) => handlers.get('voice:speaking')!(s), 359); // ends on true
    handlers.get('voice:speaking')!(true); // the 360th, the last the budget lets through
    expect(speakingBroadcasts(io)).toHaveLength(360);
    expect(speakingBroadcasts(io).at(-1)).toBe(true); // the ring is lit
    handlers.get('voice:speaking')!(false); // held until the window ends
    expect(speakingBroadcasts(io)).toHaveLength(360);
    io._emit.mockClear();

    await moderator.get(event)!(payload(id));
    expect(speakingBroadcasts(io)).toEqual([false]);
  });

  it('a held "speaking" applied after the microphone producer closed is not broadcast', async () => {
    const { io, handlers, mic } = await joinedSpeaker('sp-7b');
    toggles((s) => handlers.get('voice:speaking')!(s), 360); // the indicator budget is spent, ends on false
    handlers.get('voice:speaking')!(true); // held
    handlers.get('voice:producer:close')!({ producerId: mic.id });
    io._emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(speakingBroadcasts(io)).toEqual([]);
  });

  it('a held "not speaking" is broadcast even after the microphone producer closed (the ring goes off)', async () => {
    const { io, handlers, mic } = await joinedSpeaker('sp-7c');
    toggles((s) => handlers.get('voice:speaking')!(s), 361); // the 361st (true) is held
    handlers.get('voice:speaking')!(false); // replaces it
    handlers.get('voice:producer:close')!({ producerId: mic.id });
    io._emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(speakingBroadcasts(io)).toEqual([false]);
  });

  it('a producer that refuses the pause or the resume is logged, never thrown', async () => {
    const { handlers, mic } = await joinedSpeaker('sp-8');
    mic.resume.mockReturnValueOnce(Promise.reject(new Error('Producer closed')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => handlers.get('voice:speaking')!(true)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Voice]'), 'Producer closed');
    warn.mockRestore();
  });

  it('on the owner node (a relayed participant behind a shim) the latest state wins the same way', async () => {
    const io = createMockIO();
    const shim = { id: 'shim-sp-9', data: { userId: 'sp-9' }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-sp-9', null], vi.fn());
    await dispatchVoiceEvent(io as any, shim as any, 'voice:produce', [{ kind: 'audio', rtpParameters: {} }], vi.fn());
    const transports = await getCreatedTransports();
    const mic = await transports[transports.length - 2].produce.mock.results[0].value;

    for (let i = 0; i < 121; i++) await dispatchVoiceEvent(io as any, shim as any, 'voice:speaking', [i % 2 === 0]);
    expect(mic.paused).toBe(false);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:leave', []);
  });

  describe('on the home node of a participant whose channel lives on another node', () => {
    const session = { userId: 'sp-10', channelId: 'ch-remote', ownerNodeId: 'peer-node' };
    const relayed = (event: string) => mockRelay.relayVoiceEvent.mock.calls.filter(([, e]) => e === event);

    it('speaking has a relay budget of its own: other voice events still go through, and the last state is relayed when it ends', async () => {
      mockRelay.getRemoteSession.mockReturnValue(session);
      const { socket, handlers } = createMockSocket('sp-10', 'sock-sp-10');
      handleVoiceEvents(createMockIO() as any, socket as any);

      toggles((s) => handlers.get('voice:speaking')!(s), 700); // ends on false
      handlers.get('voice:speaking')!(true); // over its budget: held
      expect(relayed('voice:speaking')).toHaveLength(600);
      expect(relayed('voice:speaking').at(-1)![3]).toEqual([false]);

      // The shared budget the other routed events use is untouched
      handlers.get('voice:mute')!(true);
      expect(relayed('voice:mute')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayed('voice:speaking')).toHaveLength(601);
      expect(relayed('voice:speaking').at(-1)).toEqual(['peer-node', 'voice:speaking', socket, [true]]);
    });

    it('a held state is not relayed once that remote session ended', async () => {
      mockRelay.getRemoteSession.mockReturnValue(session);
      const { socket, handlers } = createMockSocket('sp-11', 'sock-sp-11');
      handleVoiceEvents(createMockIO() as any, socket as any);
      toggles((s) => handlers.get('voice:speaking')!(s), 601); // the 601st is held
      mockRelay.getRemoteSession.mockReturnValue(undefined); // left meanwhile
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayed('voice:speaking')).toHaveLength(600);
    });
  });
});

// ─── Occupancy versions (#195) ──────────────────────────────────────────────
// Every join, leave and reap of a channel runs the version script inside the
// MULTI that writes it, its events carry the version that MULTI answered, and
// a snapshot reads occupants and versions in one MULTI. The mocked Redis
// cannot run the Lua: its text is pinned by utils/voiceMirror.test.ts and
// what it computes is exercised by scripts/test-multi-node.ts on a real Redis.

/** One MULTI: its commands recorded in order, exec answered by the test
 *  (a list of replies, an error, or a promise it settles itself). */
function versionedMulti(answer: unknown[] | Error | Promise<unknown[]>) {
  const commands: Array<[string, ...unknown[]]> = [];
  const chain: Record<string, unknown> = {};
  for (const name of ['hSet', 'set', 'sAdd', 'hDel', 'del', 'sRem', 'get', 'hGetAll', 'eval']) {
    chain[name] = vi.fn((...args: unknown[]) => {
      commands.push([name, ...args]);
      return chain;
    });
  }
  chain.exec = vi.fn(() => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)));
  return { chain, commands };
}

/** The MULTIs the next `multi()` calls return, in order. */
function nextMultis(...chains: Array<{ chain: Record<string, unknown> }>) {
  for (const { chain } of chains) mockVoiceRedis.multi.mockImplementationOnce(() => chain as never);
}

const V1 = 1_790_000_000_000_001;
const V2 = 1_790_000_000_000_002;
const V3 = 1_790_000_000_000_003;

function joinedCalls(io: ReturnType<typeof createMockIO>) {
  return io._emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:user_joined');
}

/** The voice:rejoin a session's socket (or shim) is sent: its channel, and
 *  the id of the send transport of the session that ended, read from the
 *  last transports its join sent it (any id when its join sent it none: the
 *  emitters' own tests pin that one). */
function rejoinOf(socket: { emit: ReturnType<typeof vi.fn> }, channelId: string) {
  const created = socket.emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:transport_created').at(-1);
  return { channelId, transportId: created ? (created[1] as { sendTransport: { id: string } }).sendTransport.id : expect.any(String) };
}

describe('voiceHandler — occupancy versions (#195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });
  afterEach(() => vi.useRealTimers());

  it('a join runs ONE owner script with the whole join, and voice:user_joined carries its version', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-1', 'sock-ov-1');
    handleVoiceEvents(io as any, socket as any);
    queueScript(JOIN_SCRIPT, [1, V1]);

    await handlers.get('voice:join')!('ch-ov-1');

    const joins = scriptCalls(JOIN_SCRIPT);
    expect(joins).toHaveLength(1);
    expect(joins[0]).toEqual(joinScriptArgs({
      nodeId: 'test-node-1', channelId: 'ch-ov-1', serverId: 's1', userId: 'ov-1', mayClaim: true,
      row: JSON.stringify({ selfMute: false, selfDeaf: false, serverMuted: false, serverDeafened: false, nodeId: 'test-node-1' }),
    }));
    expect(mockVoiceRedis.multi).not.toHaveBeenCalled();
    expect(joinedCalls(io)).toEqual([['voice:user_joined', expect.objectContaining({ channelId: 'ch-ov-1', occupancyVersion: V1 })]]);
    handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('the joiner\'s list of those already there carries the version just BELOW the join (its own arrival then still applies)', async () => {
    const io = createMockIO();
    const first = createMockSocket('ov-2a', 'sock-ov-2a');
    const second = createMockSocket('ov-2b', 'sock-ov-2b');
    handleVoiceEvents(io as any, first.socket as any);
    handleVoiceEvents(io as any, second.socket as any);
    queueScript(JOIN_SCRIPT, [1, V1], [1, V2]);
    await first.handlers.get('voice:join')!('ch-ov-2');
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: 'ov-2a', username: 'a', displayName: 'A', avatarUrl: null }] as any);

    await second.handlers.get('voice:join')!('ch-ov-2');

    const list = second.socket.emit.mock.calls.find((c: unknown[]) => c[0] === 'voice:channel_users');
    expect(list?.[1]).toMatchObject({ channelId: 'ch-ov-2', occupancyVersion: V2 - 1 });
    expect((list?.[1] as { users: Array<{ id: string }> }).users.map((u) => u.id)).toEqual(['ov-2a']);
    expect(joinedCalls(io).at(-1)?.[1]).toMatchObject({ channelId: 'ch-ov-2', occupancyVersion: V2 });
    first.handlers.get('voice:leave')!();
    second.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it("changes written between a join's write and the building of the joiner's list: the list holds them, is still labelled just below the join, and their own events are above that label", async () => {
    const io = createMockIO();
    const a = createMockSocket('ov-13a', 'sock-ov-13a');
    const b = createMockSocket('ov-13b', 'sock-ov-13b');
    const c = createMockSocket('ov-13c', 'sock-ov-13c');
    for (const s of [a, b, c]) handleVoiceEvents(io as any, s.socket as any);
    queueScript(JOIN_SCRIPT, [1, V1]);
    await a.handlers.get('voice:join')!('ch-ov-13');
    // B's join writes at V2 and waits on its user read; meanwhile C joins
    // (V3) and A leaves (V4), both written after B's join
    const V4 = V3 + 1;
    queueScript(JOIN_SCRIPT, [1, V2], [1, V3]);
    queueScript(LEAVE_SCRIPT, [1, V4]);
    let release!: (row: unknown) => void;
    vi.mocked(prisma.user.findUnique).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);
    io._emit.mockClear();

    const bJoin = b.handlers.get('voice:join')!('ch-ov-13');
    await vi.waitFor(() => expect(release).toBeDefined());
    await c.handlers.get('voice:join')!('ch-ov-13');
    a.handlers.get('voice:leave')!();
    await settleDepartures();
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: 'ov-13c', username: 'c', displayName: 'C', avatarUrl: null }] as any);
    release({ id: 'ov-13b', username: 'b', displayName: 'B', avatarUrl: null });
    await bJoin;

    const list = b.socket.emit.mock.calls.find((call: unknown[]) => call[0] === 'voice:channel_users')?.[1] as { users: Array<{ id: string }>; occupancyVersion?: number };
    expect(list.users.map((u) => u.id)).toEqual(['ov-13c']);
    expect(list.occupancyVersion).toBe(V2 - 1);
    // The two changes' own events, as sent: each above the list's label, so a
    // client applies them again on top of it, harmlessly
    const occupancy = io._emit.mock.calls
      .filter((call: unknown[]) => call[0] === 'voice:user_joined' || call[0] === 'voice:user_left')
      .map((call: unknown[]) => [call[0], (call[1] as { occupancyVersion?: number }).occupancyVersion]);
    expect(occupancy).toEqual([['voice:user_joined', V3], ['voice:user_left', V4], ['voice:user_joined', V2]]);
    for (const [, version] of occupancy.slice(0, 2)) expect(version).toBeGreaterThan(list.occupancyVersion!);
    b.handlers.get('voice:leave')!();
    c.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a join whose script fails is not kept: nothing of it is sent, the session leaves through the ordinary leave, and its socket is asked to join again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const first = createMockSocket('ov-3a', 'sock-ov-3a');
    const second = createMockSocket('ov-3b', 'sock-ov-3b');
    handleVoiceEvents(io as any, first.socket as any);
    handleVoiceEvents(io as any, second.socket as any);
    await first.handlers.get('voice:join')!('ch-ov-3');
    io._emit.mockClear();
    // Redis refused the script (over its memory limit), or the connection
    // dropped it in flight: its outcome is unknown
    queueScript(JOIN_SCRIPT, new Error('OOM command not allowed'));
    queueScript(LEAVE_SCRIPT, [1, V2]);

    await second.handlers.get('voice:join')!('ch-ov-3');
    await settleDepartures();

    const sent = second.socket.emit.mock.calls.map((c: unknown[]) => c[0]);
    expect(sent).not.toContain('voice:channel_users');
    expect(sent).not.toContain('voice:transport_created');
    expect(joinedCalls(io)).toEqual([]);
    // The ordinary leave: its script removes a row that did land, and its departure goes out
    expect(scriptCalls(LEAVE_SCRIPT).map((args) => args.arguments.slice(1, 3))).toEqual([['ov-3b', '0']]);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-3', userId: 'ov-3b', occupancyVersion: V2 });
    expect(second.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(second.socket, 'ch-ov-3'));
    expect(second.socket.data.voiceChannelId).toBeUndefined();
    // The channel's other session is untouched
    expect(first.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(warn).toHaveBeenCalledWith('[Redis] Voice mirror failed:', 'OOM command not allowed');
    warn.mockRestore();
    first.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a join whose script fails AFTER its arrival went out without a version still ends its session and asks its socket to join again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-3c', 'sock-ov-3c');
    handleVoiceEvents(io as any, socket as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let fail!: (err: Error) => void;
    queueScript(JOIN_SCRIPT, new Promise((_resolve, reject) => { fail = reject; }));

    const joining = handlers.get('voice:join')!('ch-ov-3c');
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    await joining;
    expect(joinedCalls(io)).toHaveLength(1);
    expect(joinedCalls(io)[0][1]).not.toHaveProperty('occupancyVersion');

    fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(socket, 'ch-ov-3c'));
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-3c', userId: 'ov-3c' });
    warn.mockRestore();
  });

  it('a leave runs ONE owner script, and voice:user_left goes out once that script answered, with its version', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-4', 'sock-ov-4');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ov-4');
    io._emit.mockClear();
    let answer!: (reply: unknown) => void;
    queueScript(LEAVE_SCRIPT, new Promise((resolve) => { answer = resolve; }));

    handlers.get('voice:leave')!();
    await settleDepartures();
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());

    answer([1, V2]);
    await settleDepartures();
    expect(scriptCalls(LEAVE_SCRIPT)).toEqual([leaveScriptArgs({ nodeId: 'test-node-1', channelId: 'ch-ov-4', userId: 'ov-4', channelEmpty: true })]);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-4', userId: 'ov-4', occupancyVersion: V2 });
  });

  it('the leave that empties a channel says so to its script, and nothing deletes the channel\'s version key', async () => {
    const io = createMockIO();
    const a = createMockSocket('ov-5a', 'sock-ov-5a');
    const b = createMockSocket('ov-5b', 'sock-ov-5b');
    handleVoiceEvents(io as any, a.socket as any);
    handleVoiceEvents(io as any, b.socket as any);
    await a.handlers.get('voice:join')!('ch-ov-5');
    await b.handlers.get('voice:join')!('ch-ov-5');

    a.handlers.get('voice:leave')!();
    b.handlers.get('voice:leave')!();
    await settleDepartures();

    expect(scriptCalls(LEAVE_SCRIPT).map((args) => args.arguments[2])).toEqual(['0', '1']);
    expect(mockVoiceRedis.del).not.toHaveBeenCalledWith(occupancyVersionKey('ch-ov-5'));
  });

  it('a leave whose script does not answer goes out without a version once the bound has passed', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-6', 'sock-ov-6');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ov-6');
    io._emit.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queueScript(LEAVE_SCRIPT, new Promise(() => { /* Redis away: never answers */ }));

    handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS - 1);
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
    await vi.advanceTimersByTimeAsync(1);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-6', userId: 'ov-6' });
  });

  it('a leave whose script fails goes out without a version, and the failure is logged by its message', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-7', 'sock-ov-7');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ov-7');
    io._emit.mockClear();
    queueScript(LEAVE_SCRIPT, new Error('connection lost'));

    handlers.get('voice:leave')!();
    await settleDepartures();

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-7', userId: 'ov-7' });
    expect(warn).toHaveBeenCalledWith('[Redis] Voice mirror failed:', 'connection lost');
    warn.mockRestore();
  });

  it('a leave whose version was not written (a full Redis lets the leave through and refuses that write) goes out without a version, with one warning, and is no failed write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-12', 'sock-ov-12');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ov-12');
    queueScript(LEAVE_SCRIPT, [1, 0]);

    handlers.get('voice:leave')!();
    await settleDepartures();

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-12', userId: 'ov-12' });
    const line = '[Voice] Occupancy version not written for channel ch-ov-12; the write stands, without a version';
    expect(warn.mock.calls.filter((c) => c[0] === line)).toEqual([[line]]);
    expect(warn).not.toHaveBeenCalledWith('[Redis] Voice mirror failed:', expect.anything());
    warn.mockRestore();
  });

  it('a forced leave by a re-join: the old session leaves with its version BEFORE the new session arrives with a higher one', async () => {
    const io = createMockIO();
    const first = createMockSocket('ov-8', 'sock-ov-8a');
    const second = createMockSocket('ov-8', 'sock-ov-8b');
    handleVoiceEvents(io as any, first.socket as any);
    handleVoiceEvents(io as any, second.socket as any);
    queueScript(JOIN_SCRIPT, [1, V1]);
    await first.handlers.get('voice:join')!('ch-ov-8');
    io._emit.mockClear();
    queueScript(LEAVE_SCRIPT, [1, V2]);
    queueScript(JOIN_SCRIPT, [1, V3]);

    await second.handlers.get('voice:join')!('ch-ov-8');

    const occupancy = io._emit.mock.calls
      .filter((c: unknown[]) => c[0] === 'voice:user_left' || c[0] === 'voice:user_joined')
      .map((c: unknown[]) => [c[0], (c[1] as { occupancyVersion?: number }).occupancyVersion]);
    expect(occupancy).toEqual([['voice:user_left', V2], ['voice:user_joined', V3]]);
    second.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('an eviction, a deleted channel and a dead worker announce the departure with its leave version', async () => {
    const io = createMockIO();
    (io as any).in = vi.fn().mockReturnValue({ socketsJoin: vi.fn(), socketsLeave: vi.fn() });
    const evicted = createMockSocket('ov-9a', 'sock-ov-9a');
    const deleted = createMockSocket('ov-9b', 'sock-ov-9b');
    const crashed = createMockSocket('ov-9c', 'sock-ov-9c');
    for (const c of [evicted, deleted, crashed]) handleVoiceEvents(io as any, c.socket as any);
    await evicted.handlers.get('voice:join')!('ch-ov-9a');
    await deleted.handlers.get('voice:join')!('ch-ov-9b');
    await crashed.handlers.get('voice:join')!('ch-ov-9c');
    io._emit.mockClear();
    queueScript(LEAVE_SCRIPT, [1, V1], [1, V2], [1, V3]);

    evictUserFromChannelVoice(io as any, 'ch-ov-9a', 'ov-9a');
    cleanupChannelVoice(io as any, 'ch-ov-9b');
    handleWorkerDeath(io as any, ['ch-ov-9c']);
    await settleDepartures();

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-9a', userId: 'ov-9a', occupancyVersion: V1 });
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-9b', userId: 'ov-9b', occupancyVersion: V2 });
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-9c', userId: 'ov-9c', occupancyVersion: V3 });
  });

  it('the orphan sweep announces the departure with its leave version', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-11', 'sock-ov-11');
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ov-11');
    io._emit.mockClear();
    vi.mocked(redisSocketExists).mockResolvedValue(false);
    // The sweep also ends sessions earlier tests left behind: every leave of
    // it answers V1
    mockVoiceRedis.eval.mockImplementation((script: string) => (script === LEAVE_SCRIPT ? Promise.resolve([1, V1]) : answerScript(script)));

    await reapOrphanedRemoteParticipants(io as any);
    await settleDepartures();

    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-11', userId: 'ov-11', occupancyVersion: V1 });
  });

  it('the boot cleanup\'s reap announces each ghost with the reap\'s version (a node restart moves it on)', async () => {
    mockVoiceRedis.sMembers.mockResolvedValueOnce(['ch-ov-boot']).mockResolvedValue([]);
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'voice:channel:node:ch-ov-boot' ? 'test-node-1' : null));
    mockVoiceRedis.hGetAll.mockResolvedValueOnce({ 'u-b1': '{}', 'u-b2': '{}' });
    // eslint-disable-next-line require-yield
    mockVoiceRedis.scanIterator.mockImplementation(async function* () { /* no keys */ });
    mockVoiceRedis.eval.mockResolvedValueOnce([1, V2, ['u-b1', '{}', 'u-b2', '{}']]);
    const io = createMockIO();

    await clearVoiceState(io as any);

    expect(mockVoiceRedis.eval).toHaveBeenCalledWith(REAP_SCRIPT, reapScriptArgs('ch-ov-boot', 'test-node-1', null, ['u-b1', 'u-b2']));
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-boot', userId: 'u-b1', occupancyVersion: V2 });
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-ov-boot', userId: 'u-b2', occupancyVersion: V2 });
    mockVoiceRedis.get.mockResolvedValue(null);
    mockVoiceRedis.sMembers.mockResolvedValue([]);
  });

  it('the boot cleanup: a reap whose version was not written announces its ghosts without a version, and the next channel is reaped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockVoiceRedis.sMembers.mockResolvedValueOnce(['ch-ov-boot-a', 'ch-ov-boot-b']).mockResolvedValue([]);
    mockVoiceRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key.startsWith('voice:channel:node:ch-ov-boot-') ? 'test-node-1' : null));
    mockVoiceRedis.hGetAll.mockResolvedValueOnce({ 'u-ba': '{}' }).mockResolvedValueOnce({ 'u-bb': '{}' });
    // eslint-disable-next-line require-yield
    mockVoiceRedis.scanIterator.mockImplementation(async function* () { /* no keys */ });
    mockVoiceRedis.eval
      .mockResolvedValueOnce([1, 0, ['u-ba', '{}']])
      .mockResolvedValueOnce([1, V2, ['u-bb', '{}']]);
    const io = createMockIO();

    try {
      await clearVoiceState(io as any);
    } finally {
      mockVoiceRedis.get.mockResolvedValue(null);
      mockVoiceRedis.sMembers.mockResolvedValue([]);
    }

    expect(io._emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:user_left')).toEqual([
      ['voice:user_left', { channelId: 'ch-ov-boot-a', userId: 'u-ba' }],
      ['voice:user_left', { channelId: 'ch-ov-boot-b', userId: 'u-bb', occupancyVersion: V2 }],
    ]);
    expect(warn).toHaveBeenCalledWith('[Voice] Occupancy version not written for channel ch-ov-boot-a; the write stands, without a version');
    warn.mockRestore();
  });

  it('a space\'s deletion never deletes a channel\'s version key', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ov-10', 'sock-ov-10');
    io.sockets.sockets.set('sock-ov-10', socket);
    handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-ov-10');
    mockVoiceRedis.del.mockClear();

    cleanupServerVoice(io as any, 's1');

    expect(mockVoiceRedis.del).toHaveBeenCalledWith('voice:channel:users:ch-ov-10');
    expect(mockVoiceRedis.del).not.toHaveBeenCalledWith(occupancyVersionKey('ch-ov-10'));
  });
});

// ─── The owner fence ────────────────────────────────────────────────────────
// Every owner write is a script that writes only while the owner key names
// this node. A refusal that proves the channel is another node's now (or was
// reaped from under this node) ends this node's sessions of it, writing
// nothing to Redis and sending nothing to the channel's room; each socket is
// asked to join again. What the scripts do on a real Redis is pinned by
// utils/voiceMirror.test.ts and exercised by scripts/test-multi-node.ts.

/** Every Redis command a test can see on the mocked client. */
function redisCommandCount(): number {
  const direct = ['eval', 'hSet', 'set', 'del', 'sRem', 'get', 'mGet', 'hGetAll', 'sMembers', 'exists', 'multi'] as const;
  return direct.reduce((n, name) => n + (mockVoiceRedis[name] as ReturnType<typeof vi.fn>).mock.calls.length, 0);
}

describe('voiceHandler — the owner fence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  /** Two local sockets and one relayed participant (a shim) in one channel. */
  async function channelOfThree(channelId: string) {
    const io = createMockIO();
    const a = createMockSocket(`${channelId}-a`, `sock-${channelId}-a`);
    const b = createMockSocket(`${channelId}-b`, `sock-${channelId}-b`);
    for (const s of [a, b]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
    }
    const shim = { id: `shim-${channelId}`, data: { userId: `${channelId}-r` } as { userId: string; voiceChannelId?: string }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    await a.handlers.get('voice:join')!(channelId);
    await b.handlers.get('voice:join')!(channelId);
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', [channelId, null], vi.fn());
    await settleDepartures();
    return { io, a, b, shim };
  }

  it('only the channel\'s first join since its local state was made may claim an absent owner key; after the channel empties, the next first join may again', async () => {
    const { a, b, shim, io } = await channelOfThree('ch-fz-1');
    expect(scriptCalls(JOIN_SCRIPT).map((args) => args.arguments[1])).toEqual(['1', '0', '0']);

    a.handlers.get('voice:leave')!();
    b.handlers.get('voice:leave')!();
    await dispatchVoiceEvent(io as any, shim as any, 'voice:leave', []);
    await settleDepartures();
    await a.handlers.get('voice:join')!('ch-fz-1');
    expect(scriptCalls(JOIN_SCRIPT).map((args) => args.arguments[1])).toEqual(['1', '0', '0', '1']);
    a.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('every owner write names this node and declares the owner key first', async () => {
    const { a, io, shim } = await channelOfThree('ch-fz-2');
    a.handlers.get('voice:mute')!(true);
    a.handlers.get('voice:screen_share:start')!(vi.fn());
    a.handlers.get('voice:leave')!();
    await settleDepartures();

    for (const script of [JOIN_SCRIPT, STATE_SCRIPT, SCREEN_SCRIPT, LEAVE_SCRIPT]) {
      const calls = scriptCalls(script);
      expect(calls.length).toBeGreaterThan(0);
      for (const args of calls) {
        expect(args.keys[0]).toBe('voice:channel:node:ch-fz-2');
        expect(args.arguments[0]).toBe('test-node-1');
      }
    }
    expect(scriptCalls(STATE_SCRIPT)[0]).toEqual(stateScriptArgs({
      nodeId: 'test-node-1', channelId: 'ch-fz-2', userId: 'ch-fz-2-a',
      row: JSON.stringify({ selfMute: true, selfDeaf: false, serverMuted: false, serverDeafened: false, nodeId: 'test-node-1' }),
    }));
    // No other write of the mirror on these paths
    expect(mockVoiceRedis.hSet).not.toHaveBeenCalled();
    expect(mockVoiceRedis.set).not.toHaveBeenCalled();
    expect(mockVoiceRedis.multi).not.toHaveBeenCalled();
    cleanupChannelVoice(io as any, 'ch-fz-2');
    void shim;
    await settleDepartures();
  });

  describe('a late write of each kind after a takeover changes nothing and ends the channel here', () => {
    it.each([
      ['a state update', 'mute'],
      ['a screen claim', 'screen'],
      ['a leave', 'leave'],
    ])('%s refused for another owner: every session of the channel ends here, with no Redis write, no departure and nothing to the channel room but this node\'s replay; each socket is asked to join again', async (_what, kind) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const channelId = `ch-fz-late-${kind}`;
      const { io, a, b, shim } = await channelOfThree(channelId);
      const { releaseRouter } = await import('../../mediasoup/mediasoupManager');
      vi.mocked(releaseRouter).mockClear();
      const script = kind === 'mute' ? STATE_SCRIPT : kind === 'screen' ? SCREEN_SCRIPT : LEAVE_SCRIPT;
      let answer!: (reply: unknown) => void;
      queueScript(script, new Promise((resolve) => { answer = resolve; }));

      if (kind === 'mute') a.handlers.get('voice:mute')!(true);
      else if (kind === 'screen') a.handlers.get('voice:screen_share:start')!(vi.fn());
      else a.handlers.get('voice:leave')!();
      await settleDepartures();
      const commandsBefore = redisCommandCount();
      io.to.mockClear();
      io.in.mockClear();
      io._socketsLeave.mockClear();
      io._emit.mockClear();

      const replayRead = versionedMulti([{}, null]);
      nextMultis(replayRead);
      answer([0, 'node-B']);
      await settleDepartures();

      // No Redis write: the one command is the replay's read (a MULTI of
      // reads). No emit to the channel room on every node, no departure
      expect(redisCommandCount()).toBe(commandsBefore + 1);
      expect(replayRead.commands.map(([name]) => name)).toEqual(['hGetAll', 'get']);
      expect(io.local.to).toHaveBeenCalledWith(`channel:${channelId}`);
      expect(io.to).not.toHaveBeenCalledWith(`channel:${channelId}`);
      expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
      // Local sockets: out of the voice room, channel cleared, asked to rejoin
      const stillIn = kind === 'leave' ? [b] : [a, b];
      for (const s of stillIn) {
        expect(s.socket.leave).toHaveBeenCalledWith(`voice:${channelId}`);
        expect(s.socket.data.voiceChannelId).toBeUndefined();
        expect(s.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(s.socket, channelId));
      }
      if (kind === 'leave') expect(a.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
      // The relayed participant: through the adapter, to its home node
      expect(io.in).toHaveBeenCalledWith(shim.id);
      expect(io._socketsLeave).toHaveBeenCalledWith(`voice:${channelId}`);
      expect(io.to).toHaveBeenCalledWith(shim.id);
      expect(io._emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(shim, channelId));
      expect(mockRelay.dropShim).toHaveBeenCalledWith(shim.id);
      expect(releaseRouter).toHaveBeenCalledWith(channelId);
      expect(getVoiceDiagnostics().some((d) => d.channelId === channelId)).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`[Voice] Channel ${channelId} is no longer this node's (owner: node-B)`));
      warn.mockRestore();
    });

    it('a join refused for another owner sends nothing of the join, and every session of the channel here (the joiner too) is asked to join again', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { io, a, b } = await channelOfThree('ch-fz-late-join');
      const c = createMockSocket('ch-fz-late-join-c', 'sock-ch-fz-late-join-c');
      io.sockets.sockets.set(c.socket.id, c.socket);
      handleVoiceEvents(io as any, c.socket as any);
      io._emit.mockClear();
      queueScript(JOIN_SCRIPT, [0, 'node-B']);

      await c.handlers.get('voice:join')!('ch-fz-late-join');
      await settleDepartures();

      const sent = c.socket.emit.mock.calls.map((call: unknown[]) => call[0]);
      expect(sent).not.toContain('voice:channel_users');
      expect(sent).not.toContain('voice:transport_created');
      expect(joinedCalls(io)).toEqual([]);
      for (const s of [a, b]) expect(s.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(s.socket, 'ch-fz-late-join'));
      // The refused joiner was never sent its transports: its id is the send
      // transport its join made (after A's, B's and the shim's pairs)
      const created = await getCreatedTransports();
      expect(created).toHaveLength(8);
      expect(c.socket.emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-fz-late-join', transportId: (created[6] as { id: string }).id });
      expect(scriptCalls(LEAVE_SCRIPT)).toEqual([]);
      warn.mockRestore();
    });
  });

  it('a refusal with no owner ends the channel only when it was mirrored when the write was issued', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('fz-3', 'sock-fz-3');
    io.sockets.sockets.set(socket.id, socket);
    handleVoiceEvents(io as any, socket as any);
    // The join waits on its persisted-mute read: its session is in the map,
    // its script not issued yet, so the channel is not mirrored
    let release!: (value: string | null) => void;
    mockVoiceRedis.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const joining = handlers.get('voice:join')!('ch-fz-3');
    await vi.waitFor(() => expect(release).toBeDefined());
    queueScript(STATE_SCRIPT, [0, ''], [0, '']);
    handlers.get('voice:mute')!(true);
    await settleDepartures();
    expect(socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());

    release(null);
    await joining;
    expect(joinedCalls(io)).toHaveLength(1);
    // Mirrored now: the same refusal proves the loss
    handlers.get('voice:mute')!(false);
    await settleDepartures();
    expect(socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(socket, 'ch-fz-3'));
    warn.mockRestore();
  });

  it('a refused write\'s answer never ends a local state of the channel made after the write was issued', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const first = createMockSocket('fz-4a', 'sock-fz-4a');
    const second = createMockSocket('fz-4b', 'sock-fz-4b');
    for (const s of [first, second]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
    }
    await first.handlers.get('voice:join')!('ch-fz-4');
    let answer!: (reply: unknown) => void;
    queueScript(STATE_SCRIPT, new Promise((resolve) => { answer = resolve; }));
    first.handlers.get('voice:mute')!(true);
    // The channel empties and fills again before the answer lands
    first.handlers.get('voice:leave')!();
    await second.handlers.get('voice:join')!('ch-fz-4');

    answer([0, 'node-B']);
    await settleDepartures();

    expect(second.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(second.socket.data.voiceChannelId).toBe('ch-fz-4');
    warn.mockRestore();
    second.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a leave that empties the channel deletes the owner key while a join of the same channel is pending here: that join may claim, and nobody is asked to join again', async () => {
    const io = createMockIO();
    const a = createMockSocket('fz-5a', 'sock-fz-5a');
    const b = createMockSocket('fz-5b', 'sock-fz-5b');
    for (const s of [a, b]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
    }
    await a.handlers.get('voice:join')!('ch-fz-5');
    // B's join waits on its transports: not in the channel's map yet
    let releaseTransport!: () => void;
    const { createWebRtcTransport: create } = await import('../../mediasoup/mediasoupManager');
    const real = vi.mocked(create).getMockImplementation()!;
    vi.mocked(create).mockImplementationOnce((router) => new Promise((resolve) => { releaseTransport = () => resolve(real(router) as never); }) as never);
    const bJoin = b.handlers.get('voice:join')!('ch-fz-5');
    await vi.waitFor(() => expect(releaseTransport).toBeDefined());

    a.handlers.get('voice:leave')!();
    releaseTransport();
    await bJoin;
    await settleDepartures();

    // The leave said the channel is empty (its script deletes the owner key),
    // and B's join, issued after it, may claim the key back
    expect(scriptCalls(LEAVE_SCRIPT).map((args) => args.arguments[2])).toEqual(['1']);
    expect(scriptCalls(JOIN_SCRIPT).map((args) => args.arguments[1])).toEqual(['1', '1']);
    for (const s of [a, b]) expect(s.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(joinedCalls(io).map((call) => (call[1] as { user: { id: string } }).user.id)).toHaveLength(2);
    b.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a claim this node wins while it holds mirrored sessions of the channel ends them first: the joining socket is asked nothing, the same user\'s other socket is told its session moved, the others are asked to join again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, a, b, shim } = await channelOfThree('ch-fz-6');
    // The same user as A, on another device
    const a2 = createMockSocket('ch-fz-6-a', 'sock-ch-fz-6-a2');
    io.sockets.sockets.set(a2.socket.id, a2.socket);
    handleVoiceEvents(io as any, a2.socket as any);
    let priorAnswer: unknown = 'not asked';
    mockRelay.resolveOrClaimChannelOwner.mockImplementationOnce(async (_io: unknown, _ch: string, _holds: unknown, prior?: () => (() => void) | undefined) => {
      const end = prior?.();
      priorAnswer = typeof end;
      end?.(); // the claim won
      return 'test-node-1';
    });
    const commandsBefore = redisCommandCount();
    io._emit.mockClear();

    await a2.handlers.get('voice:join')!('ch-fz-6');
    await settleDepartures();

    expect(priorAnswer).toBe('function');
    expect(a.socket.emit).toHaveBeenCalledWith('voice:error', { message: VOICE_SESSION_TAKEN_OVER, channelId: 'ch-fz-6' });
    expect(a.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(b.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(b.socket, 'ch-fz-6'));
    expect(io._emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(shim, 'ch-fz-6')); // the shim, through the adapter
    expect(a2.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    // The old sessions' departures were announced by the reap: none again
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
    // The join goes on as the channel's only session here, and may claim
    const joins = scriptCalls(JOIN_SCRIPT);
    expect(joins.at(-1)!.arguments.slice(1, 3)).toEqual(['1', 'ch-fz-6-a']);
    // The two persisted-mute reads, the join script and the replay's one
    // read (a MULTI): no write for the ended sessions
    expect(redisCommandCount() - commandsBefore).toBe(4);
    expect(mockVoiceRedis.eval.mock.calls.filter((call: unknown[]) => call[0] !== JOIN_SCRIPT)).toEqual([]);
    expect(joinedCalls(io)).toHaveLength(1);
    void shim;
    a2.handlers.get('voice:leave')!();
    await settleDepartures();
    warn.mockRestore();
  });

  it('a claim won by a socket that itself held one of the reaped sessions (its client joining again) ends that session without asking it to join again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, a, b } = await channelOfThree('ch-fz-6b');
    mockRelay.resolveOrClaimChannelOwner.mockImplementationOnce(async (_io: unknown, _ch: string, _holds: unknown, prior?: () => (() => void) | undefined) => {
      prior?.()?.();
      return 'test-node-1';
    });
    io._emit.mockClear();

    await a.handlers.get('voice:join')!('ch-fz-6b');
    await settleDepartures();

    expect(a.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(a.socket.emit).not.toHaveBeenCalledWith('voice:error', expect.anything());
    expect(b.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(b.socket, 'ch-fz-6b'));
    expect(a.socket.data.voiceChannelId).toBe('ch-fz-6b');
    expect(joinedCalls(io)).toHaveLength(1);
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
    a.handlers.get('voice:leave')!();
    await settleDepartures();
    warn.mockRestore();
  });

  it('a claim of a channel this node holds no mirrored session of ends nothing', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('fz-7', 'sock-fz-7');
    handleVoiceEvents(io as any, socket as any);
    let priorAnswer: unknown = 'not asked';
    mockRelay.resolveOrClaimChannelOwner.mockImplementationOnce(async (_io: unknown, _ch: string, _holds: unknown, prior?: () => (() => void) | undefined) => {
      priorAnswer = prior?.();
      return 'test-node-1';
    });

    await handlers.get('voice:join')!('ch-fz-7');

    expect(priorAnswer).toBeUndefined();
    expect(joinedCalls(io)).toHaveLength(1);
    handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('ending a lost channel is idempotent, and leaves another channel of the node alone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, a } = await channelOfThree('ch-fz-8');
    const other = createMockSocket('fz-8-other', 'sock-fz-8-other');
    io.sockets.sockets.set(other.socket.id, other.socket);
    handleVoiceEvents(io as any, other.socket as any);
    await other.handlers.get('voice:join')!('ch-fz-8-other');
    queueScript(STATE_SCRIPT, [0, 'node-B'], [0, 'node-B']);

    a.handlers.get('voice:mute')!(true);
    a.handlers.get('voice:deaf')!(true);
    await settleDepartures();

    const rejoins = a.socket.emit.mock.calls.filter((call: unknown[]) => call[0] === 'voice:rejoin');
    expect(rejoins).toHaveLength(1);
    expect(other.socket.data.voiceChannelId).toBe('ch-fz-8-other');
    expect(other.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    warn.mockRestore();
    other.handlers.get('voice:leave')!();
    await settleDepartures();
  });
});

describe('voiceHandler — a snapshot reads occupants and versions together (#195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'u-1', username: 'one', displayName: 'One', avatarUrl: null },
      { id: 'u-2', username: 'two', displayName: 'Two', avatarUrl: null },
    ] as any);
  });

  /** SMEMBERS, the MULTI of servers, then the MULTI of occupants and versions. */
  function mirrorWith(channels: Array<{ channelId: string; serverId: string; users: Record<string, string>; version: unknown }>) {
    mockVoiceRedis.sMembers.mockResolvedValueOnce(channels.map((c) => c.channelId));
    const servers = versionedMulti(channels.map((c) => c.serverId));
    const occupants = versionedMulti([...channels.map((c) => c.users), ...channels.map((c) => c.version)]);
    nextMultis(servers, occupants);
    return { servers, occupants };
  }

  it('reads every channel\'s occupants and then every channel\'s version in ONE MULTI, after one SMEMBERS and one MULTI of servers, whatever the number of channels and spaces', async () => {
    const channels = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({
      channelId: `vc-${id}`, serverId: `srv-${i % 3}`, users: { 'u-1': '{}' }, version: String(V1 + i),
    }));
    const { servers, occupants } = mirrorWith(channels);

    const states = await getVoiceStateForServers(['srv-0', 'srv-1', 'srv-2']);

    expect(mockVoiceRedis.sMembers).toHaveBeenCalledTimes(1);
    expect(mockVoiceRedis.multi).toHaveBeenCalledTimes(2);
    expect(servers.chain.exec).toHaveBeenCalledTimes(1);
    expect(occupants.chain.exec).toHaveBeenCalledTimes(1);
    expect(occupants.commands).toEqual([
      ...channels.map((c) => ['hGetAll', `voice:channel:users:${c.channelId}`]),
      ...channels.map((c) => ['get', occupancyVersionKey(c.channelId)]),
    ]);
    expect(mockVoiceRedis.get).not.toHaveBeenCalled();
    expect(states.map((s) => [s.channelId, s.occupancyVersion])).toEqual(channels.map((c, i) => [c.channelId, V1 + i]));
  });

  it.each([
    ['absent', null],
    ['not a number', 'abc'],
    ['zero', '0'],
    ['negative', '-5'],
    ['a fraction', '1.5'],
    ['longer than a safe integer', '90071992547409930'],
    ['beyond the safe integers', '9007199254740993'],
    // Number() would read these two as whole numbers: only digits are a version
    ['in exponent form', '1e15'],
    ['padded', ' 12'],
  ])('a stored version %s reads as none, and the list is still read', async (_what, stored) => {
    mirrorWith([{ channelId: 'vc', serverId: 'srv-1', users: { 'u-1': '{}' }, version: stored }]);

    const [state] = await getVoiceStateForServers(['srv-1']);

    expect(state.userIds).toEqual(['u-1']);
    expect(state).not.toHaveProperty('occupancyVersion');
  });

  it('replayVoiceState sends each list with the version its occupants were read at, and a list without one has no key', async () => {
    mirrorWith([
      { channelId: 'vc-1', serverId: 'srv-1', users: { 'u-1': '{}' }, version: String(V2) },
      { channelId: 'vc-2', serverId: 'srv-1', users: { 'u-2': '{}' }, version: null },
    ]);
    nextMultis(versionedMulti([null, null]));
    const t = { emit: vi.fn() };

    await replayVoiceState(t, ['srv-1'], new Set(['vc-1', 'vc-2']), { source: 'connect' });

    const lists = t.emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:channel_users').map((c: unknown[]) => c[1]);
    expect(lists[0]).toMatchObject({ channelId: 'vc-1', source: 'connect', occupancyVersion: V2 });
    expect(lists[1]).toMatchObject({ channelId: 'vc-2', source: 'connect' });
    expect(lists[1]).not.toHaveProperty('occupancyVersion');
  });
});

// ─── The channel ownership check ────────────────────────────────────────────

describe('voiceHandler — checkChannelOwnership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  /** Joins one local socket to each channel; answers the sockets. */
  async function joinEach(io: ReturnType<typeof createMockIO>, prefix: string, channelIds: string[]) {
    const sockets = [];
    for (const channelId of channelIds) {
      const s = createMockSocket(`${prefix}-${channelId}`, `sock-${prefix}-${channelId}`);
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
      await s.handlers.get('voice:join')!(channelId);
      sockets.push(s);
    }
    await settleDepartures();
    return sockets;
  }

  /** The owner keys one MGET call read. */
  const mgetKeys = (call: number) => mockVoiceRedis.mGet.mock.calls[call][0] as string[];

  it('reads every served channel\'s owner key in ONE MGET; a key naming this node changes nothing', async () => {
    const io = createMockIO();
    const sockets = await joinEach(io, 'oc1', ['ch-oc1-a', 'ch-oc1-b', 'ch-oc1-c']);
    mockVoiceRedis.mGet.mockImplementationOnce(async (keys: string[]) => keys.map(() => 'test-node-1'));
    const commandsBefore = mockVoiceRedis.eval.mock.calls.length + mockVoiceRedis.get.mock.calls.length;

    await checkChannelOwnership(io as any);

    expect(mockVoiceRedis.mGet).toHaveBeenCalledTimes(1);
    expect(mgetKeys(0)).toEqual(expect.arrayContaining(['voice:channel:node:ch-oc1-a', 'voice:channel:node:ch-oc1-b', 'voice:channel:node:ch-oc1-c']));
    expect(mockVoiceRedis.eval.mock.calls.length + mockVoiceRedis.get.mock.calls.length).toBe(commandsBefore);
    for (const s of sockets) {
      expect(s.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
      expect(s.socket.data.voiceChannelId).toBeDefined();
    }
    for (const s of sockets) s.handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('a key naming another node, or none for a mirrored channel, ends that channel here with no Redis write and nothing to its room on every node', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const [taken, reaped, kept] = await joinEach(io, 'oc2', ['ch-oc2-taken', 'ch-oc2-reaped', 'ch-oc2-kept']);
    mockVoiceRedis.mGet.mockImplementationOnce(async (keys: string[]) => keys.map((key) =>
      key.endsWith('ch-oc2-taken') ? 'node-B' : key.endsWith('ch-oc2-reaped') ? null : 'test-node-1'));
    const evalsBefore = mockVoiceRedis.eval.mock.calls.length;
    io.to.mockClear();

    await checkChannelOwnership(io as any);

    expect(taken.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(taken.socket, 'ch-oc2-taken'));
    expect(reaped.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(reaped.socket, 'ch-oc2-reaped'));
    expect(kept.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(mockVoiceRedis.eval.mock.calls.length).toBe(evalsBefore);
    expect(io.to).not.toHaveBeenCalledWith('channel:ch-oc2-taken');
    expect(io.to).not.toHaveBeenCalledWith('channel:ch-oc2-reaped');
    kept.handlers.get('voice:leave')!();
    await settleDepartures();
    warn.mockRestore();
  });

  it('a key naming none for a channel whose join is still to write it is no loss', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('oc3', 'sock-oc3');
    io.sockets.sockets.set(socket.id, socket);
    handleVoiceEvents(io as any, socket as any);
    // The join waits on its persisted-mute read: in the channel's map, not mirrored
    let release!: (value: string | null) => void;
    mockVoiceRedis.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const joining = handlers.get('voice:join')!('ch-oc3');
    await vi.waitFor(() => expect(release).toBeDefined());
    mockVoiceRedis.mGet.mockImplementationOnce(async (keys: string[]) => keys.map((key) => (key.endsWith(':ch-oc3') ? null : 'test-node-1')));

    await checkChannelOwnership(io as any);

    expect(socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    release(null);
    await joining;
    expect(socket.emit).toHaveBeenCalledWith('voice:transport_created', expect.anything());
    handlers.get('voice:leave')!();
    await settleDepartures();
  });

  it('never runs twice at once, and a failed read is logged by its message and skipped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const [s] = await joinEach(io, 'oc4', ['ch-oc4']);
    let answer!: () => void;
    mockVoiceRedis.mGet.mockImplementationOnce((keys: string[]) => new Promise((resolve) => { answer = () => resolve(keys.map(() => 'test-node-1')); }));

    const first = checkChannelOwnership(io as any);
    await checkChannelOwnership(io as any);
    expect(mockVoiceRedis.mGet).toHaveBeenCalledTimes(1);
    answer();
    await first;

    mockVoiceRedis.mGet.mockRejectedValueOnce(new Error('connection lost'));
    await checkChannelOwnership(io as any);
    expect(warn).toHaveBeenCalledWith('[Voice] Channel ownership check failed (skipped until the next one):', 'connection lost');
    expect(s.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());

    mockVoiceRedis.mGet.mockImplementationOnce(async (keys: string[]) => keys.map(() => 'test-node-1'));
    await checkChannelOwnership(io as any);
    expect(mockVoiceRedis.mGet).toHaveBeenCalledTimes(3);
    s.handlers.get('voice:leave')!();
    await settleDepartures();
    warn.mockRestore();
  });

  it('an answer never ends a local state of the channel made after the read was issued', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const [a] = await joinEach(io, 'oc5a', ['ch-oc5']);
    let answer!: () => void;
    mockVoiceRedis.mGet.mockImplementationOnce((keys: string[]) => new Promise((resolve) => { answer = () => resolve(keys.map((key) => (key.endsWith(':ch-oc5') ? 'node-B' : 'test-node-1'))); }));
    const check = checkChannelOwnership(io as any);
    a.handlers.get('voice:leave')!();
    const [b] = await joinEach(io, 'oc5b', ['ch-oc5']);

    answer();
    await check;

    expect(b.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(b.socket.data.voiceChannelId).toBe('ch-oc5');
    b.handlers.get('voice:leave')!();
    await settleDepartures();
    warn.mockRestore();
  });

  it('reads nothing while this node serves no voice channel', async () => {
    vi.resetModules();
    const fresh = await import('../../websocket/voiceHandler');
    await fresh.checkChannelOwnership(createMockIO() as any);
    expect(mockVoiceRedis.mGet).not.toHaveBeenCalled();
  });
});

// ─── The unversioned fallback, gated on the heartbeat ───────────────────────
// An occupancy event goes out without a version only while no peer can have
// seen this node dead; otherwise it waits for its write.

describe('voiceHandler — occupancy events while no peer can be sure this node is alive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });
  afterEach(() => {
    vi.mocked(redisHeartbeatFresh).mockReturnValue(true);
    vi.useRealTimers();
  });

  /** A local socket joined to `channelId` while the heartbeat is fresh. */
  async function joined(io: ReturnType<typeof createMockIO>, userId: string, channelId: string) {
    const s = createMockSocket(userId, `sock-${userId}`);
    io.sockets.sockets.set(s.socket.id, s.socket);
    handleVoiceEvents(io as any, s.socket as any);
    await s.handlers.get('voice:join')!(channelId);
    return s;
  }

  it('a departure whose write has not answered at the bound waits for it, and goes out with its version', async () => {
    const io = createMockIO();
    const s = await joined(io, 'gate-1', 'ch-gate-1');
    io._emit.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false);
    let answer!: (reply: unknown) => void;
    queueScript(LEAVE_SCRIPT, new Promise((resolve) => { answer = resolve; }));

    s.handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS * 30);
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());

    answer([1, V2]);
    await vi.advanceTimersByTimeAsync(0);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-gate-1', userId: 'gate-1', occupancyVersion: V2 });
  });

  it('the same departure goes out without a version at the bound while the heartbeat is fresh (as before)', async () => {
    const io = createMockIO();
    const s = await joined(io, 'gate-2', 'ch-gate-2');
    io._emit.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queueScript(LEAVE_SCRIPT, new Promise(() => { /* never answers */ }));

    s.handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    expect(io._emit).toHaveBeenCalledWith('voice:user_left', { channelId: 'ch-gate-2', userId: 'gate-2' });
  });

  it('a departure whose write the fence refuses while it waits is never sent, and the channel\'s other sessions end here', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const a = await joined(io, 'gate-3a', 'ch-gate-3');
    const b = await joined(io, 'gate-3b', 'ch-gate-3');
    io._emit.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false);
    let answer!: (reply: unknown) => void;
    queueScript(LEAVE_SCRIPT, new Promise((resolve) => { answer = resolve; }));

    a.handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS * 5);
    answer([0, 'node-B']);
    await vi.advanceTimersByTimeAsync(0);

    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
    expect(b.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(b.socket, 'ch-gate-3'));
    warn.mockRestore();
  });

  // A failed write's outcome is unknown: its departure goes out without a
  // version whatever the read says; the read decides only whether the
  // channel's other sessions here end
  it.each([
    ['names this node: the departure goes out without a version', 'test-node-1', true, false],
    ['names another node: the departure goes out without a version, and the channel\'s other sessions end here', 'node-B', true, true],
    // The leave does not empty the channel: its script never deletes the key
    ['names none: the departure goes out without a version, and the channel\'s other sessions end here', null, true, true],
  ])('a departure whose write failed reads the owner key once; the key %s', async (_what, owner, sent, ended) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const a = await joined(io, `gate-4a-${owner}`, `ch-gate-4-${owner}`);
    const b = await joined(io, `gate-4b-${owner}`, `ch-gate-4-${owner}`);
    io._emit.mockClear();
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false);
    queueScript(LEAVE_SCRIPT, new Error('connection lost'));
    mockVoiceRedis.get.mockClear();
    mockVoiceRedis.get.mockImplementation((key: string) => Promise.resolve(key === `voice:channel:node:ch-gate-4-${owner}` ? owner : null));

    try {
      a.handlers.get('voice:leave')!();
      await settleDepartures();
    } finally {
      mockVoiceRedis.get.mockResolvedValue(null);
    }

    expect(mockVoiceRedis.get.mock.calls.filter((c: unknown[]) => c[0] === `voice:channel:node:ch-gate-4-${owner}`)).toHaveLength(1);
    const departures = io._emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:user_left');
    expect(departures).toEqual(sent ? [['voice:user_left', { channelId: `ch-gate-4-${owner}`, userId: `gate-4a-${owner}` }]] : []);
    expect(b.socket.emit.mock.calls.some((c: unknown[]) => c[0] === 'voice:rejoin')).toBe(ended);
    if (!ended) {
      b.handlers.get('voice:leave')!();
      await settleDepartures();
    }
    warn.mockRestore();
  });

  it('a departure whose write failed and whose owner key cannot be read either goes out without a version, and ends nothing else', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const a = await joined(io, 'gate-7a', 'ch-gate-7');
    const b = await joined(io, 'gate-7b', 'ch-gate-7');
    io._emit.mockClear();
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false);
    queueScript(LEAVE_SCRIPT, new Error('connection lost'));
    mockVoiceRedis.get.mockImplementation((key: string) => (key === 'voice:channel:node:ch-gate-7' ? Promise.reject(new Error('connection lost')) : Promise.resolve(null)));

    try {
      a.handlers.get('voice:leave')!();
      await settleDepartures();
    } finally {
      mockVoiceRedis.get.mockResolvedValue(null);
    }

    expect(io._emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:user_left')).toEqual([['voice:user_left', { channelId: 'ch-gate-7', userId: 'gate-7a' }]]);
    expect(b.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    vi.mocked(redisHeartbeatFresh).mockReturnValue(true);
    b.handlers.get('voice:leave')!();
    await settleDepartures();
    warn.mockRestore();
  });

  // The sole occupant leaves; the leave lands, but its reply is lost (the
  // connection reset), while the heartbeat cannot be proved fresh. An absent
  // key is that leave's own delete or a peer's reap: nobody is in the channel
  // in Redis either way
  it.each([
    ['absent: its departure goes out without a version', null, true],
    ['names another node: its departure goes out without a version, and nothing is left here to end', 'node-B', true],
  ])('the leave that empties the channel, whose write failed: the owner key read after it is %s', async (_what, owner, sent) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const channelId = `ch-gate-6-${owner}`;
    const a = await joined(io, `gate-6-${owner}`, channelId);
    io._emit.mockClear();
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false);
    queueScript(LEAVE_SCRIPT, new Error('connection reset'));
    mockVoiceRedis.get.mockClear();
    mockVoiceRedis.get.mockImplementation((key: string) => Promise.resolve(key === `voice:channel:node:${channelId}` ? owner : null));

    try {
      a.handlers.get('voice:leave')!();
      await settleDepartures();
    } finally {
      mockVoiceRedis.get.mockResolvedValue(null);
    }

    expect(scriptCalls(LEAVE_SCRIPT).at(-1)!.arguments[2]).toBe('1'); // it emptied the channel
    expect(mockVoiceRedis.get.mock.calls.filter((c: unknown[]) => c[0] === `voice:channel:node:${channelId}`)).toHaveLength(1);
    const departures = io._emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:user_left');
    expect(departures).toEqual(sent ? [['voice:user_left', { channelId, userId: `gate-6-${owner}` }]] : []);
    expect(a.socket.emit).not.toHaveBeenCalledWith('voice:rejoin', expect.anything());
    expect(warn).toHaveBeenCalledWith('[Redis] Voice mirror failed:', 'connection reset');
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(`[Voice] Channel ${channelId} is no longer this node's`));
    warn.mockRestore();
  });

  it('a join whose write has not answered at the bound waits for it: its list, arrival and transports go out once it is written, with its version', async () => {
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('gate-5', 'sock-gate-5');
    handleVoiceEvents(io as any, socket as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false);
    let answer!: (reply: unknown) => void;
    queueScript(JOIN_SCRIPT, new Promise((resolve) => { answer = resolve; }));

    const joining = handlers.get('voice:join')!('ch-gate-5');
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS * 10);
    expect(joinedCalls(io)).toEqual([]);
    expect(socket.emit).not.toHaveBeenCalledWith('voice:transport_created', expect.anything());

    answer([1, V3]);
    await joining;
    expect(joinedCalls(io)).toEqual([['voice:user_joined', expect.objectContaining({ channelId: 'ch-gate-5', occupancyVersion: V3 })]]);
    expect(socket.emit).toHaveBeenCalledWith('voice:transport_created', expect.anything());
    vi.mocked(redisHeartbeatFresh).mockReturnValue(true);
    handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(0);
  });
});

// ─── Ending a lost channel never stops halfway ──────────────────────────────

describe('voiceHandler — a lost channel is ended whatever one step does', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  it('a session whose transport refuses to close is logged by its message; every other session still ends and is asked to join again, and the Router is released', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { createWebRtcTransport: create, releaseRouter } = await import('../../mediasoup/mediasoupManager');
    const real = vi.mocked(create).getMockImplementation()!;
    // The first joiner's send transport throws when closed
    vi.mocked(create).mockImplementationOnce(async (router) => {
      const transport = await (real(router) as Promise<Record<string, unknown>>);
      transport.close = vi.fn(() => { throw new Error('transport busy'); });
      return transport as never;
    });
    const a = createMockSocket('st-a', 'sock-st-a');
    const b = createMockSocket('st-b', 'sock-st-b');
    for (const s of [a, b]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
      await s.handlers.get('voice:join')!('ch-st');
    }
    vi.mocked(releaseRouter).mockClear();
    queueScript(STATE_SCRIPT, [0, 'node-B']);

    b.handlers.get('voice:mute')!(true);
    await settleDepartures();

    expect(warn).toHaveBeenCalledWith('[Voice] Ending lost channel ch-st: closing the media of st-a failed:', 'transport busy');
    for (const s of [a, b]) {
      expect(s.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(s.socket, 'ch-st'));
      expect(s.socket.data.voiceChannelId).toBeUndefined();
    }
    expect(releaseRouter).toHaveBeenCalledWith('ch-st');
    warn.mockRestore();
  });

  it('a handler of an owner write\'s answer that throws is logged, never left unhandled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('st-c', 'sock-st-c');
    handleVoiceEvents(io as any, socket as any);
    socket.emit.mockImplementation((event: string) => {
      if (event === 'voice:rejoin') throw new Error('socket closed');
    });
    queueScript(JOIN_SCRIPT, new Error('connection lost'));

    try {
      await handlers.get('voice:join')!('ch-st-c');
      await settleDepartures();
      await settleDepartures();
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(warn).toHaveBeenCalledWith('[Voice] Handling a voice mirror answer failed:', 'socket closed');
    expect(unhandled).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a channel left with no session (a join that failed at its Router) is not read by the ownership check', async () => {
    vi.resetModules();
    const fresh = await import('../../websocket/voiceHandler');
    const media = await import('../../mediasoup/mediasoupManager');
    vi.mocked(media.getOrCreateRouter).mockRejectedValueOnce(new Error('no worker'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('st-d', 'sock-st-d');
    fresh.handleVoiceEvents(io as any, socket as any);
    await handlers.get('voice:join')!('ch-st-d');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice server unavailable. Please try again later.' });

    await fresh.checkChannelOwnership(io as any);
    expect(mockVoiceRedis.mGet).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

// ─── A lost channel is replayed to this node's own viewers ──────────────────
// The reap's departures went out through Redis while this node's subscriber
// could be down, and ending the sessions announces no departure a reap could
// see: once they have ended, the node reads the channel's occupancy once and
// sends it to its own sockets of the channel room, as a snapshot.

describe('voiceHandler — a lost channel is replayed to this node\'s viewers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  /** Two local sockets in `channelId`; `lose()` has the second one's state
   *  write refused for another owner (the mute's own state event, sent at
   *  once, is cleared from the room's mocks before the refusal lands). */
  async function channelOfTwo(channelId: string) {
    const io = createMockIO();
    const a = createMockSocket(`${channelId}-a`, `sock-${channelId}-a`);
    const b = createMockSocket(`${channelId}-b`, `sock-${channelId}-b`);
    for (const s of [a, b]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
      await s.handlers.get('voice:join')!(channelId);
    }
    await settleDepartures();
    const lose = async () => {
      let answer!: (reply: unknown) => void;
      queueScript(STATE_SCRIPT, new Promise((resolve) => { answer = resolve; }));
      b.handlers.get('voice:mute')!(true);
      await settleDepartures();
      io.to.mockClear();
      io._emit.mockClear();
      answer([0, 'node-B']);
      await settleDepartures();
    };
    return { io, a, b, lose };
  }

  it('reads the channel\'s occupants and version in ONE MULTI and sends them to this node\'s sockets of the channel room only, as a snapshot with the version read; nothing is written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, a, b, lose } = await channelOfTwo('ch-rp-1');
    const read = versionedMulti([
      { 'u-new': JSON.stringify({ selfMute: true, selfDeaf: false, serverMuted: false, serverDeafened: false, nodeId: 'node-B' }) },
      String(V2),
    ]);
    nextMultis(read);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: 'u-new', username: 'n', displayName: 'N', avatarUrl: null }] as any);
    const writes = () => ['hSet', 'set', 'del', 'sRem'].reduce((n, name) => n + (mockVoiceRedis[name as 'hSet'] as ReturnType<typeof vi.fn>).mock.calls.length, 0);
    const writesBefore = writes();
    const evalsBefore = mockVoiceRedis.eval.mock.calls.length;

    await lose();

    // The sessions ended (each asked to join again) before the replay
    for (const s of [a, b]) expect(s.socket.data.voiceChannelId).toBeUndefined();
    expect(read.commands).toEqual([
      ['hGetAll', 'voice:channel:users:ch-rp-1'],
      ['get', occupancyVersionKey('ch-rp-1')],
    ]);
    expect(io.local.to.mock.calls).toEqual([['channel:ch-rp-1']]);
    expect(io._localEmit.mock.calls).toEqual([['voice:channel_users', {
      channelId: 'ch-rp-1',
      serverId: 's1',
      users: [{ id: 'u-new', username: 'n', displayName: 'N', avatarUrl: null, selfMute: true, selfDeaf: false, serverMuted: false, serverDeafened: false, speaking: false }],
      source: 'connect',
      occupancyVersion: V2,
    }]]);
    // Not to the room on every node, no departure, nothing written, no script
    expect(io.to).not.toHaveBeenCalledWith('channel:ch-rp-1');
    expect(io._emit).not.toHaveBeenCalledWith('voice:user_left', expect.anything());
    expect(writes()).toBe(writesBefore);
    expect(mockVoiceRedis.eval.mock.calls.length).toBe(evalsBefore + 1); // the refused state write only
    warn.mockRestore();
  });

  it('a channel with nobody left is sent as an empty list with its version, and no user is looked up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, lose } = await channelOfTwo('ch-rp-2');
    nextMultis(versionedMulti([{}, String(V3)]));
    vi.mocked(prisma.user.findMany).mockClear();

    await lose();

    expect(io._localEmit.mock.calls).toEqual([['voice:channel_users', {
      channelId: 'ch-rp-2', serverId: 's1', users: [], source: 'connect', occupancyVersion: V3,
    }]]);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a failing read is logged by its message and sends nothing; the sessions still end and are asked to join again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { releaseRouter } = await import('../../mediasoup/mediasoupManager');
    const { io, a, b, lose } = await channelOfTwo('ch-rp-3');
    vi.mocked(releaseRouter).mockClear();
    nextMultis(versionedMulti(new Error('connection lost')));

    await lose();

    expect(warn).toHaveBeenCalledWith('[Voice] Replaying lost channel ch-rp-3 to this node\'s viewers failed; nothing sent:', 'connection lost');
    expect(io._localEmit).not.toHaveBeenCalled();
    for (const s of [a, b]) {
      expect(s.socket.data.voiceChannelId).toBeUndefined();
      expect(s.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(s.socket, 'ch-rp-3'));
    }
    expect(releaseRouter).toHaveBeenCalledWith('ch-rp-3');
    expect(getVoiceDiagnostics().some((d) => d.channelId === 'ch-rp-3')).toBe(false);
    warn.mockRestore();
  });

  it('a failing user lookup is logged by its message and sends nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, lose } = await channelOfTwo('ch-rp-4');
    nextMultis(versionedMulti([{ 'u-new': '{}' }, String(V2)]));
    vi.mocked(prisma.user.findMany).mockRejectedValueOnce(new Error('database unavailable'));

    await lose();

    expect(warn).toHaveBeenCalledWith('[Voice] Replaying lost channel ch-rp-4 to this node\'s viewers failed; nothing sent:', 'database unavailable');
    expect(io._localEmit).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('an ownership check that finds the channel lost replays it the same way, and a second end of the same channel replays nothing more', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, a } = await channelOfTwo('ch-rp-5');
    // A state write still unanswered when the check ends the channel
    let answer!: (reply: unknown) => void;
    queueScript(STATE_SCRIPT, new Promise((resolve) => { answer = resolve; }));
    a.handlers.get('voice:mute')!(true);
    nextMultis(versionedMulti([{}, String(V1)]));
    mockVoiceRedis.mGet.mockImplementationOnce(async (keys: string[]) => keys.map((key) => (key.endsWith(':ch-rp-5') ? 'node-B' : 'test-node-1')));

    await checkChannelOwnership(io as any);
    await settleDepartures();
    answer([0, 'node-B']);
    await settleDepartures();

    expect(io._localEmit.mock.calls).toEqual([['voice:channel_users', expect.objectContaining({ channelId: 'ch-rp-5', source: 'connect', occupancyVersion: V1 })]]);
    expect(mockVoiceRedis.multi).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

// ─── An arrival this node announced is never left without its departure ────
// A join whose write is unanswered at the bound, while the heartbeat is
// fresh, announces its arrival without a version, and the session is marked
// until its write answers written. A marked session's write that is refused,
// or its session ended with a lost channel, cannot have been seen by any
// reap: this node announces its departure, once (the one rule for
// departures, departAfterWrite).

describe('voiceHandler — a session whose arrival went out before its join was confirmed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });
  afterEach(() => vi.useRealTimers());

  const departuresIn = (io: ReturnType<typeof createMockIO>) => io._emit.mock.calls.filter((c: unknown[]) => c[0] === 'voice:user_left');

  /** One session already in `channelId`, then a second join whose script
   *  answers only when the test says so, past the bound (its arrival out). */
  async function arrivalUnanswered(channelId: string, join?: { deviceId: string; epoch: string }) {
    const io = createMockIO();
    const first = createMockSocket(`${channelId}-first`, `sock-${channelId}-first`);
    const second = createMockSocket(`${channelId}-second`, `sock-${channelId}-second`);
    for (const s of [first, second]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
    }
    await first.handlers.get('voice:join')!(channelId, join && { selfMute: false, selfDeaf: false, deviceId: 'device-first001', epoch: 'epochFIRST001' });
    await settleDepartures();
    io._emit.mockClear();
    let answer!: (reply: unknown) => void;
    let fail!: (err: Error) => void;
    queueScript(JOIN_SCRIPT, new Promise((resolve, reject) => { answer = resolve; fail = reject; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const joining = second.handlers.get('voice:join')!(channelId, join && { selfMute: false, selfDeaf: false, ...join });
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    await joining;
    return { io, first, second, answer: (reply: unknown) => answer(reply), fail: (err: Error) => fail(err) };
  }

  it('refused after its arrival went out: exactly one departure, for that session, without a version, sent before the channel ends here; none for the others', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, first, second, answer } = await arrivalUnanswered('ch-ar-1');
    expect(joinedCalls(io)).toHaveLength(1);
    expect(joinedCalls(io)[0][1]).not.toHaveProperty('occupancyVersion');

    answer([0, 'node-B']);
    await vi.advanceTimersByTimeAsync(0);

    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-1', userId: 'ch-ar-1-second' }]]);
    // Before the channel ends here: before anyone is asked to join again
    const departureAt = io._emit.mock.invocationCallOrder[io._emit.mock.calls.findIndex((c: unknown[]) => c[0] === 'voice:user_left')];
    const rejoinAt = (s: typeof first) => s.socket.emit.mock.invocationCallOrder[s.socket.emit.mock.calls.findIndex((c: unknown[]) => c[0] === 'voice:rejoin')];
    expect(departureAt).toBeLessThan(rejoinAt(first));
    expect(departureAt).toBeLessThan(rejoinAt(second));
    warn.mockRestore();
  });

  it('carries the session\'s E2E epoch, as every live leave does', async () => {
    mockJoinableSecurePrisma();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, answer } = await arrivalUnanswered('ch-ar-2', { deviceId: DEVICE, epoch: EPOCH });

    answer([0, 'node-B']);
    await vi.advanceTimersByTimeAsync(0);

    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-2', userId: 'ch-ar-2-second', epoch: EPOCH }]]);
    warn.mockRestore();
  });

  it('a refusal BEFORE the arrival went out announces nothing; the joining socket is asked to join again with the others, also when the key is absent while the channel was mirrored', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const first = createMockSocket('ar-3-first', 'sock-ar-3-first');
    const second = createMockSocket('ar-3-second', 'sock-ar-3-second');
    for (const s of [first, second]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
    }
    await first.handlers.get('voice:join')!('ch-ar-3');
    await settleDepartures();
    io._emit.mockClear();
    // Mirrored already: the second join may not claim, and the key is gone
    queueScript(JOIN_SCRIPT, [0, '']);

    await second.handlers.get('voice:join')!('ch-ar-3');
    await settleDepartures();

    expect(scriptCalls(JOIN_SCRIPT).at(-1)!.arguments[1]).toBe('0');
    expect(joinedCalls(io)).toEqual([]);
    expect(departuresIn(io)).toEqual([]);
    expect(second.socket.emit).not.toHaveBeenCalledWith('voice:transport_created', expect.anything());
    // Each names its own session's send transport: the first's was sent to
    // it, the refused joiner's never was (the second pair its join made)
    const created = await getCreatedTransports();
    expect(created).toHaveLength(4);
    expect(first.socket.emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-ar-3', transportId: (created[0] as { id: string }).id });
    expect(second.socket.emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-ar-3', transportId: (created[2] as { id: string }).id });
    warn.mockRestore();
  });

  it('a session that left meanwhile, its leave refused too: one departure in all, though both the join\'s refusal and the leave\'s owe it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, second, answer } = await arrivalUnanswered('ch-ar-4');
    let answerLeave!: (reply: unknown) => void;
    queueScript(LEAVE_SCRIPT, new Promise((resolve) => { answerLeave = resolve; }));
    vi.mocked(redisHeartbeatFresh).mockReturnValue(false); // the leave waits for its write
    try {
      second.handlers.get('voice:leave')!();
      await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
      expect(departuresIn(io)).toEqual([]);

      answer([0, 'node-B']);
      await vi.advanceTimersByTimeAsync(0);
      answerLeave([0, 'node-B']);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.mocked(redisHeartbeatFresh).mockReturnValue(true);
    }

    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-4', userId: 'ch-ar-4-second' }]]);
    warn.mockRestore();
  });

  it('a session whose leave already announced it (out without a version at the bound) is not announced again by the join\'s refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, second, answer } = await arrivalUnanswered('ch-ar-5');
    queueScript(LEAVE_SCRIPT, new Promise(() => { /* unanswered */ }));

    second.handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    expect(departuresIn(io)).toHaveLength(1);

    answer([0, 'node-B']);
    await vi.advanceTimersByTimeAsync(0);

    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-5', userId: 'ch-ar-5-second' }]]);
    warn.mockRestore();
  });

  it('a join that FAILED after its arrival went out leaves through the ordinary leave: exactly one departure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, second, fail } = await arrivalUnanswered('ch-ar-6');

    fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-6', userId: 'ch-ar-6-second' }]]);
    expect(second.socket.emit).toHaveBeenCalledWith('voice:rejoin', expect.objectContaining({ channelId: 'ch-ar-6' }));
    warn.mockRestore();
  });

  it('a join that FAILED after its arrival went out, its undo leave REFUSED (a peer reaped the channel meanwhile): one departure, without a version; the channel\'s other session ends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, first, second, fail } = await arrivalUnanswered('ch-ar-7');
    queueScript(LEAVE_SCRIPT, [0, '']); // absent key, channel mirrored: the loss

    fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(scriptCalls(LEAVE_SCRIPT).at(-1)!.arguments.slice(1, 3)).toEqual(['ch-ar-7-second', '0']);
    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-7', userId: 'ch-ar-7-second' }]]);
    expect(first.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(first.socket, 'ch-ar-7'));
    warn.mockRestore();
  });

  it('the same, for the sole occupant (its undo leave empties the channel): one departure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('ar-7b', 'sock-ar-7b');
    io.sockets.sockets.set(socket.id, socket);
    handleVoiceEvents(io as any, socket as any);
    let fail!: (err: Error) => void;
    queueScript(JOIN_SCRIPT, new Promise((_resolve, reject) => { fail = reject; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const joining = handlers.get('voice:join')!('ch-ar-7b');
    await vi.advanceTimersByTimeAsync(OCCUPANCY_VERSION_WAIT_MS);
    await joining;
    expect(joinedCalls(io)).toHaveLength(1);
    io._emit.mockClear();
    queueScript(LEAVE_SCRIPT, [0, '']);

    fail(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(scriptCalls(LEAVE_SCRIPT).at(-1)!.arguments.slice(1, 3)).toEqual(['ar-7b', '1']);
    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-7b', userId: 'ar-7b' }]]);
    warn.mockRestore();
  });

  it('a session whose join answered written AFTER its arrival went out (the mark cleared): its refused leave sends no departure, the reap having seen its row', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, first, second, answer } = await arrivalUnanswered('ch-ar-8');
    answer([1, V3]);
    await vi.advanceTimersByTimeAsync(0);
    queueScript(LEAVE_SCRIPT, [0, 'node-B']);

    second.handlers.get('voice:leave')!();
    await vi.advanceTimersByTimeAsync(0);

    expect(departuresIn(io)).toEqual([]);
    expect(first.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(first.socket, 'ch-ar-8'));
    warn.mockRestore();
  });

  it('an ownership check that ends the channel before the join\'s refusal lands announces nothing (the end of a channel never does); the refusal then announces that session, once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io, first, answer } = await arrivalUnanswered('ch-ar-9');
    mockVoiceRedis.mGet.mockImplementationOnce(async (keys: string[]) => keys.map((key) => (key.endsWith(':ch-ar-9') ? 'node-B' : 'test-node-1')));

    await checkChannelOwnership(io as any);
    await vi.advanceTimersByTimeAsync(0);
    expect(departuresIn(io)).toEqual([]);
    expect(first.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(first.socket, 'ch-ar-9'));

    answer([0, 'node-B']);
    await vi.advanceTimersByTimeAsync(0);
    expect(departuresIn(io)).toEqual([['voice:user_left', { channelId: 'ch-ar-9', userId: 'ch-ar-9-second' }]]);
    warn.mockRestore();
  });
});

// ─── voice:rejoin names the session it ends ─────────────────────────────────
// The event carries the id of the ended session's send transport, so a
// client that already joined again by itself ignores a late one.

describe('voiceHandler — voice:rejoin names the session it ends', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  const sentTransportId = (emit: ReturnType<typeof vi.fn>) =>
    (emit.mock.calls.find((c: unknown[]) => c[0] === 'voice:transport_created')![1] as { sendTransport: { id: string } }).sendTransport.id;

  it('ending a lost channel sends each local socket and each relayed participant the id of ITS session\'s send transport', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const a = createMockSocket('rj-a', 'sock-rj-a');
    io.sockets.sockets.set(a.socket.id, a.socket);
    handleVoiceEvents(io as any, a.socket as any);
    const shim = { id: 'shim-rj', data: { userId: 'rj-r' } as { userId: string; voiceChannelId?: string }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    await a.handlers.get('voice:join')!('ch-rj-1');
    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-rj-1', null], vi.fn());
    await settleDepartures();
    const localId = sentTransportId(a.socket.emit);
    const shimId = sentTransportId(shim.emit);
    expect(localId).not.toBe(shimId);
    queueScript(STATE_SCRIPT, [0, 'node-B']);

    a.handlers.get('voice:mute')!(true);
    await settleDepartures();

    expect(a.socket.emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-rj-1', transportId: localId });
    // The relayed participant, through the adapter to its home node
    expect(io.to).toHaveBeenCalledWith(shim.id);
    expect(io._emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-rj-1', transportId: shimId });
    warn.mockRestore();
  });

  it('a relayed join refused by the fence: its home node hears the join answered (so it sends no voice:error) and the socket is asked to join again, naming that join\'s send transport', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const a = createMockSocket('rj-c', 'sock-rj-c');
    io.sockets.sockets.set(a.socket.id, a.socket);
    handleVoiceEvents(io as any, a.socket as any);
    await a.handlers.get('voice:join')!('ch-rj-3');
    await settleDepartures();
    const shim = { id: 'shim-rj-c', data: { userId: 'rj-c-r' } as { userId: string; voiceChannelId?: string }, emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    const relayAck = vi.fn();
    queueScript(JOIN_SCRIPT, [0, 'node-B']);

    await dispatchVoiceEvent(io as any, shim as any, 'voice:join', ['ch-rj-3', null], relayAck);
    await settleDepartures();

    // The relay's own ack: the home node sends voice:error only for one not ok
    expect(relayAck).toHaveBeenCalledWith({ ok: true });
    expect(shim.emit).not.toHaveBeenCalledWith('voice:transport_created', expect.anything());
    const [, , shimSend] = await getCreatedTransports(); // A's send and recv, then the shim's send
    expect(io.to).toHaveBeenCalledWith(shim.id);
    expect(io._emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-rj-3', transportId: (shimSend as { id: string }).id });
    expect(a.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(a.socket, 'ch-rj-3'));
    warn.mockRestore();
  });

  it('a join whose script failed sends its socket the id of that join\'s send transport, never sent to it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const { socket, handlers } = createMockSocket('rj-b', 'sock-rj-b');
    handleVoiceEvents(io as any, socket as any);
    queueScript(JOIN_SCRIPT, new Error('connection lost'));

    await handlers.get('voice:join')!('ch-rj-2');
    await settleDepartures();

    const [send] = await getCreatedTransports();
    expect(socket.emit).not.toHaveBeenCalledWith('voice:transport_created', expect.anything());
    expect(socket.emit).toHaveBeenCalledWith('voice:rejoin', { channelId: 'ch-rj-2', transportId: (send as { id: string }).id });
    warn.mockRestore();
  });
});

// ─── Known and accepted: a failed first join keeps its channel mirrored ─────
// A channel's first join whose script failed without landing ends only that
// session; while the channel keeps another session here, it stays mirrored,
// so the next join of it may not claim an absent owner key. When this node's
// claim expired meanwhile (a Redis outage longer than OWNER_CLAIM_TTL_S),
// that join is refused and the channel's sessions here are asked to join
// again: accepted (they join again through whoever owns the channel then).

describe('voiceHandler — a first join that failed without landing (known, accepted)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJoinablePrisma();
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    mockRelay.getRemoteSession.mockReturnValue(undefined);
    mockRelay.resolveOrClaimChannelOwner.mockResolvedValue('test-node-1');
  });

  it('leaves the channel mirrored while another session stays: that session\'s join may not claim, and a refusal for an absent key asks it to join again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = createMockIO();
    const a = createMockSocket('ff-a', 'sock-ff-a');
    const b = createMockSocket('ff-b', 'sock-ff-b');
    for (const s of [a, b]) {
      io.sockets.sockets.set(s.socket.id, s.socket);
      handleVoiceEvents(io as any, s.socket as any);
    }
    // B's join waits on its persisted-mute read: in the channel's map, its
    // script not issued yet
    let release!: (value: string | null) => void;
    mockVoiceRedis.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const bJoin = b.handlers.get('voice:join')!('ch-ff');
    await vi.waitFor(() => expect(release).toBeDefined());
    // A's join is the channel's first script; it fails without landing
    queueScript(JOIN_SCRIPT, new Error('connection lost'));
    await a.handlers.get('voice:join')!('ch-ff');
    await settleDepartures();
    expect(scriptCalls(JOIN_SCRIPT).map((args) => args.arguments.slice(1, 3))).toEqual([['1', 'ff-a']]);
    expect(scriptCalls(LEAVE_SCRIPT).map((args) => args.arguments.slice(1, 3))).toEqual([['ff-a', '0']]);

    // The claim expired meanwhile: B's join finds no owner key
    queueScript(JOIN_SCRIPT, [0, '']);
    release(null);
    await bJoin;
    await settleDepartures();

    expect(scriptCalls(JOIN_SCRIPT).map((args) => args.arguments.slice(1, 3))).toEqual([['1', 'ff-a'], ['0', 'ff-b']]);
    expect(b.socket.emit).toHaveBeenCalledWith('voice:rejoin', rejoinOf(b.socket, 'ch-ff'));
    expect(b.socket.data.voiceChannelId).toBeUndefined();
    warn.mockRestore();
  });
});
