import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────────────────────

// Mock Prisma
vi.mock('../../utils/prisma', () => ({
  prisma: {
    conversation: { findUnique: vi.fn(), update: vi.fn() },
    message: { create: vi.fn() },
    user: { findUnique: vi.fn(), findMany: vi.fn() },
  },
}));

// A call notice is written through the conversation-row-locked message
// writer (utils/conversationLifecycle.ts, tested on its own): here `write`
// runs on the mocked client, with the time the writer would give it
const NOTICE_AT = vi.hoisted(() => new Date('2026-11-16T12:00:00.000Z'));
const mockWriteConversationMessage = vi.hoisted(() => vi.fn());
vi.mock('../../utils/conversationLifecycle', () => ({
  writeConversationMessage: (...args: unknown[]) => mockWriteConversationMessage(...args),
}));

// Mock Redis — store per-test overrides via a mockRedis object
const mockRedis = vi.hoisted(() => {
  const multiChain = {
    hSet: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    sAdd: vi.fn().mockReturnThis(),
    hDel: vi.fn().mockReturnThis(),
    del: vi.fn().mockReturnThis(),
    sRem: vi.fn().mockReturnThis(),
    hLen: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([]),
  };
  return {
    multi: vi.fn().mockReturnValue(multiChain),
    _multiChain: multiChain,
    hSet: vi.fn().mockResolvedValue(1),
    hGet: vi.fn().mockResolvedValue(null),
    hGetAll: vi.fn().mockResolvedValue({}),
    hLen: vi.fn().mockResolvedValue(0),
    hDel: vi.fn().mockResolvedValue(1),
    hExists: vi.fn().mockResolvedValue(0),
    set: vi.fn().mockResolvedValue('OK'),
    get: vi.fn().mockResolvedValue(null),
    del: vi.fn().mockResolvedValue(1),
    sAdd: vi.fn().mockResolvedValue(1),
    sRem: vi.fn().mockResolvedValue(1),
    sCard: vi.fn().mockResolvedValue(0),
    sMembers: vi.fn().mockResolvedValue([]),
    eval: vi.fn().mockResolvedValue(null),
    expire: vi.fn().mockResolvedValue(1),
    // eslint-disable-next-line require-yield
    scanIterator: vi.fn().mockImplementation(async function* () { /* default: no keys */ }),
  };
});

const { mockLiveNodeCounts, mockSocketExists, mockLiveSocketIds } = vi.hoisted(() => ({
  mockLiveNodeCounts: vi.fn().mockResolvedValue({ total: 1, peers: 0 }),
  mockSocketExists: vi.fn().mockResolvedValue(false),
  // null = adapter cannot answer, so the sweep uses the legacy per-socket path
  mockLiveSocketIds: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../utils/redis', () => ({
  getRedis: vi.fn().mockReturnValue(mockRedis),
  NODE_ID: vi.fn().mockReturnValue('test-node-1'),
  liveNodeCounts: mockLiveNodeCounts,
  socketExistsInCluster: mockSocketExists,
  liveClusterSocketIds: mockLiveSocketIds,
}));

// Mock rate limiter — always allow by default
vi.mock('../../middleware/rateLimiter', () => ({
  socketRateLimit: vi.fn().mockReturnValue(true),
}));

// Mock feature flags — dm_voice enabled by default
vi.mock('../../utils/featureFlags', () => ({
  isFeatureEnabled: vi.fn().mockReturnValue(true),
}));

// Mock voiceHandler's leaveCurrentVoiceChannel (server voice mutual exclusion)
vi.mock('../../websocket/voiceHandler', () => ({
  leaveCurrentVoiceChannel: vi.fn(),
}));

import { handleDMVoiceEvents, leaveCurrentDMVoiceChannel, getActiveDMCallCount, getTotalDMVoiceUsers, clearDMVoiceState, endDMCall, endDMCallIfParticipant } from '../../websocket/dmVoiceHandler';
import { prisma } from '../../utils/prisma';
import { socketRateLimit } from '../../middleware/rateLimiter';
import { isFeatureEnabled } from '../../utils/featureFlags';
import { leaveCurrentVoiceChannel } from '../../websocket/voiceHandler';
import { ForbiddenError, NotFoundError } from '../../utils/errors';

beforeEach(() => {
  mockWriteConversationMessage.mockReset().mockImplementation(writeNoticeAs());
});

/** The writer as it runs: `write` on its client, then `announce` with the audience read after the commit. */
function writeNoticeAs(opts: { client?: unknown; audience?: unknown[] } = {}) {
  return async (_c: string, _a: string, write: (tx: unknown, ctx: unknown) => Promise<unknown>, announce: (m: unknown, audience: unknown[]) => void) => {
    const context = { createdAt: NOTICE_AT, sides: [], authorFloor: null };
    const message = await write(opts.client ?? prisma, context);
    announce(message, opts.audience ?? []);
    return { message, context };
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Reset all Redis mocks to clean defaults. Must be called in every beforeEach
 *  because vi.clearAllMocks() does NOT clear mockResolvedValue/mockReturnValue. */
function resetRedis() {
  // Reset multi chain
  mockRedis._multiChain.hSet.mockReset().mockReturnThis();
  mockRedis._multiChain.set.mockReset().mockReturnThis();
  mockRedis._multiChain.sAdd.mockReset().mockReturnThis();
  mockRedis._multiChain.hDel.mockReset().mockReturnThis();
  mockRedis._multiChain.del.mockReset().mockReturnThis();
  mockRedis._multiChain.sRem.mockReset().mockReturnThis();
  mockRedis._multiChain.hLen.mockReset().mockReturnThis();
  mockRedis._multiChain.exec.mockReset().mockResolvedValue([]);
  mockRedis.multi.mockReset().mockReturnValue(mockRedis._multiChain);

  // Reset individual commands
  mockRedis.hSet.mockReset().mockResolvedValue(1);
  mockRedis.hExists.mockReset().mockResolvedValue(0);
  mockRedis.hGet.mockReset().mockResolvedValue(null);
  mockRedis.hGetAll.mockReset().mockResolvedValue({});
  mockRedis.hLen.mockReset().mockResolvedValue(0);
  mockRedis.hDel.mockReset().mockResolvedValue(1);
  mockRedis.set.mockReset().mockResolvedValue('OK');
  mockRedis.get.mockReset().mockResolvedValue(null);
  mockRedis.del.mockReset().mockResolvedValue(1);
  mockRedis.sAdd.mockReset().mockResolvedValue(1);
  mockRedis.sRem.mockReset().mockResolvedValue(1);
  mockRedis.sCard.mockReset().mockResolvedValue(0);
  mockRedis.sMembers.mockReset().mockResolvedValue([]);
  mockRedis.eval.mockReset().mockResolvedValue(null);
  mockRedis.expire.mockReset().mockResolvedValue(1);
  // eslint-disable-next-line require-yield
  mockRedis.scanIterator.mockReset().mockImplementation(async function* () { /* no keys */ });
}

function createMockSocket(userId = 'user-1', socketId = 'socket-1') {
  const handlers = new Map<string, Function>();
  const socket = {
    id: socketId,
    data: { userId, dmCallConversationId: undefined as string | undefined },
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
  const fetchSocketsFn = vi.fn().mockResolvedValue([]);
  const socketsLeaveFn = vi.fn();
  return {
    to: vi.fn().mockReturnValue({ emit: emitFn }),
    in: vi.fn().mockReturnValue({ fetchSockets: fetchSocketsFn, socketsLeave: socketsLeaveFn }),
    sockets: {
      sockets: new Map(),
    },
    _emit: emitFn,
    _fetchSockets: fetchSocketsFn,
    _socketsLeave: socketsLeaveFn,
  };
}

const mockUser = {
  id: 'user-1',
  username: 'testuser',
  displayName: 'Test User',
  avatarUrl: null,
};

const mockUser2 = {
  id: 'user-2',
  username: 'testuser2',
  displayName: 'Test User 2',
  avatarUrl: null,
};

const mockConversation = {
  user1Id: 'user-1',
  user2Id: 'user-2',
};

/** What the rebind script hands back when it took effect: the state it
 *  replaced, here with the mute and deafen the joins below state again, so
 *  the rebind has nothing to announce. */
const REBOUND_UNCHANGED = JSON.stringify({ socketId: 'socket-OLD', selfMute: false, selfDeaf: false });

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('dmVoiceHandler — handler registration', () => {
  it('registers all 8 expected event handlers', () => {
    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);

    const expectedEvents = [
      'dm:voice:join',
      'dm:voice:leave',
      'dm:voice:decline',
      'dm:voice:mute',
      'dm:voice:deaf',
      'dm:voice:speaking',
      'dm:voice:signal',
      'disconnecting',
    ];

    expect(handlers.size).toBe(expectedEvents.length);
    for (const event of expectedEvents) {
      expect(handlers.has(event)).toBe(true);
    }
  });
});

// ─── dm:voice:join ──────────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:join', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('rejects non-string conversationId', async () => {
    const handler = handlers.get('dm:voice:join')!;
    await handler(123);
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('rejects empty string conversationId', async () => {
    const handler = handlers.get('dm:voice:join')!;
    await handler('');
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('emits error when dm_voice feature is disabled', async () => {
    vi.mocked(isFeatureEnabled).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');
    expect(socket.emit).toHaveBeenCalledWith('voice:error', { message: 'Voice calls are currently disabled' });
  });

  it('returns silently when conversation not found', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(null);
    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');
    expect(socket.join).not.toHaveBeenCalled();
  });

  it('returns silently when user is not a participant', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
      user1Id: 'other-user-1',
      user2Id: 'other-user-2',
    } as any);
    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');
    expect(socket.join).not.toHaveBeenCalled();
  });

  it('leaves server voice channel before joining DM call (mutual exclusion)', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    // Capacity check: no one in call yet
    mockRedis.hGetAll.mockResolvedValueOnce({});
    // After addDMVoiceUser, 1 user in call
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    expect(leaveCurrentVoiceChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'user-1',
      { force: true }
    );
  });

  it('joins dm voice room and sets socket data', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    // Capacity check: no one in call yet
    mockRedis.hGetAll.mockResolvedValueOnce({});
    // After addDMVoiceUser, first user in call
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(socket.data.dmCallConversationId).toBe('conv-1');
  });

  it('emits dm:voice:offer when first user joins (caller)', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    // Capacity check: no one in call yet
    mockRedis.hGetAll.mockResolvedValueOnce({});
    // 1 user in call (the joiner)
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    // Should emit offer to the dm room
    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:offer', expect.objectContaining({
      conversationId: 'conv-1',
      from: expect.objectContaining({ id: 'user-1' }),
    }));
    // Also emits joined to the caller directly
    expect(socket.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({
      conversationId: 'conv-1',
      user: expect.objectContaining({ id: 'user-1' }),
    }));
  });

  it('uses initial mute/deaf state from client', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({});
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: true }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1', { selfMute: true, selfDeaf: true });

    // Verify addDMVoiceUser was called via Redis multi with correct state
    expect(mockRedis._multiChain.hSet).toHaveBeenCalledWith(
      'dm:voice:users:conv-1',
      'user-1',
      JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: true })
    );
  });

  it('defaults mute/deaf to false when state not provided', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({});
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    expect(mockRedis._multiChain.hSet).toHaveBeenCalledWith(
      'dm:voice:users:conv-1',
      'user-1',
      JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false })
    );
  });

  it('stores a valid deviceId (E2E call-signal routing) and echoes it on joined events', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({});
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1', { selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' });

    expect(mockRedis._multiChain.hSet).toHaveBeenCalledWith(
      'dm:voice:users:conv-1',
      'user-1',
      JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' })
    );
    // The caller's own joined event carries the deviceId the peer will seal to
    expect(socket.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({
      user: expect.objectContaining({ id: 'user-1', deviceId: 'device-aaaa1111' }),
    }));
  });

  it('STRIPS a malformed deviceId — shape-validated routing metadata, never trusted', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({});
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1', { selfMute: false, selfDeaf: false, deviceId: 'not a device id!!' });

    expect(mockRedis._multiChain.hSet).toHaveBeenCalledWith(
      'dm:voice:users:conv-1',
      'user-1',
      JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false })
    );
  });

  it('reconnect rebind preserves the deviceId in the Lua-updated state', async () => {
    // User already in this call → the rebind path runs
    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall
    mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED); // rebind succeeds
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' }),
    });
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1', { selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' });

    const evalCall = mockRedis.eval.mock.calls[0];
    const stateJson = (evalCall[1] as { arguments: string[] }).arguments[1];
    expect(JSON.parse(stateJson)).toMatchObject({ socketId: 'socket-1', deviceId: 'device-aaaa1111' });
    // The rejoin replay to this socket carries the peer's stored deviceId
    expect(socket.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({
      user: expect.objectContaining({ deviceId: 'device-aaaa1111' }),
    }));
  });

  it('a rebind WITHOUT deviceId PRESERVES the stored one (transient E2E hiccup must not strand the peer)', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall
    // updateDMVoiceUserSocket merge-read of the current state
    mockRedis.hGet.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'old-socket', selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' })
    );
    mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED); // rebind succeeds
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' }),
    });
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1', { selfMute: false, selfDeaf: false }); // no deviceId this time

    const evalCall = mockRedis.eval.mock.calls[0];
    const stateJson = (evalCall[1] as { arguments: string[] }).arguments[1];
    // The stored routing hint survives — erasing it would make the peer's next
    // replay read a deviceId-less state and abort the call as "peer must update"
    expect(JSON.parse(stateJson)).toMatchObject({ socketId: 'socket-1', deviceId: 'device-aaaa1111' });
  });

  it('a rebind WITH a different deviceId overwrites (legitimate device change)', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall
    mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false, deviceId: 'device-bbbb2222' }),
    });
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1', { selfMute: false, selfDeaf: false, deviceId: 'device-bbbb2222' });

    // No merge-read when a deviceId is supplied — the fresh value wins
    expect(mockRedis.hGet).not.toHaveBeenCalled();
    const evalCall = mockRedis.eval.mock.calls[0];
    const stateJson = (evalCall[1] as { arguments: string[] }).arguments[1];
    expect(JSON.parse(stateJson)).toMatchObject({ deviceId: 'device-bbbb2222' });
  });

  it('emits dm:voice:joined to room when second user joins', async () => {
    // Set up as user-2 joining a call where user-1 already is
    const { socket: socket2, handlers: handlers2 } = createMockSocket('user-2', 'socket-2');
    const io2 = createMockIO();
    handleDMVoiceEvents(io2 as any, socket2 as any);

    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser2 as any);
    // Capacity check: 1 user already in call (user-1)
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });
    // 2 users in call after join
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });
    // For fetching existing users
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);

    const handler = handlers2.get('dm:voice:join')!;
    await handler('conv-1');

    // Should emit joined to the DM room
    expect(io2.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io2._emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({
      conversationId: 'conv-1',
      user: expect.objectContaining({ id: 'user-2' }),
    }));
  });

  it('sends existing users to the second joiner', async () => {
    // Set up as user-2 joining a call where user-1 already is
    const { socket: socket2, handlers: handlers2 } = createMockSocket('user-2', 'socket-2');
    const io2 = createMockIO();
    handleDMVoiceEvents(io2 as any, socket2 as any);

    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser2 as any);
    // Capacity check: 1 user already in call
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: false }),
    });
    // 2 users in call after join
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: false }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);

    const handler = handlers2.get('dm:voice:join')!;
    await handler('conv-1');

    // The second joiner should receive existing users as individual joined events
    expect(socket2.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({
      conversationId: 'conv-1',
      user: expect.objectContaining({
        id: 'user-1',
        selfMute: true,
        selfDeaf: false,
      }),
    }));
  });

  it('returns silently when user not found in DB', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    // Should not emit any voice events to the room
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:offer', expect.anything());
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:joined', expect.anything());
  });

  it('participant can join as user1Id', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
      user1Id: 'user-1',
      user2Id: 'user-2',
    } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
  });

  it('participant can join as user2Id', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
      user1Id: 'user-2',
      user2Id: 'user-1',
    } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
  });
});

// ─── dm:voice:leave ─────────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:leave', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:leave')!;
    await handler('conv-1');
    // Should not attempt any cleanup
    expect(mockRedis.get).not.toHaveBeenCalled();
  });

  it('calls leaveCurrentDMVoiceChannel on leave', async () => {
    // User is in a call
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:leave')!;
    await handler('conv-1');

    // leaveCurrentDMVoiceChannel checks Redis for user's current call
    expect(mockRedis.get).toHaveBeenCalledWith('dm:voice:call:user-1');
  });
});

// ─── CRIT-1: socket-ownership guard on reconnect ─────────────────────────────

describe('dmVoiceHandler — reconnect ownership (CRIT-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('stale socket does NOT end a call taken over by a newer socket', async () => {
    const { socket, handlers } = createMockSocket('user-1', 'socket-STALE');
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);

    // User is registered as in conv-1, but the call is now owned by a newer socket.
    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall
    mockRedis.hGet.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }),
    ); // ownership check: owner is the newer socket

    const disconnect = handlers.get('disconnecting')!;
    await disconnect();

    // The live call must survive — no ended broadcast, no system message
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:ended', expect.anything());
    // The stale socket only detaches itself from the room
    expect(socket.leave).toHaveBeenCalledWith('dm:voice:conv-1');
  });

  it('owning socket DOES end the call on disconnect', async () => {
    const { socket, handlers } = createMockSocket('user-1', 'socket-1');
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);

    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall
    mockRedis.hGet.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    ); // ownership check: this socket owns the call
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });

    const disconnect = handlers.get('disconnecting')!;
    await disconnect();

    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });

  it('rejoining the same call rebinds the socket without ending it', async () => {
    const { socket, handlers } = createMockSocket('user-1', 'socket-NEW');
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);

    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall → already in conv-1
    mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED); // updateDMVoiceUserSocket → rebound
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser, mockUser2] as any);

    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');

    // Rebind path: socketId updated via Lua, room re-joined, participants rehydrated
    expect(mockRedis.eval).toHaveBeenCalled();
    expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(socket.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({ conversationId: 'conv-1' }));
    // Call is preserved (not ended) and not re-added as a fresh participant
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:ended', expect.anything());
  });

  it('re-arms the unanswered-call timer when a caller reconnects mid-ring (1 participant)', async () => {
    vi.useFakeTimers();
    try {
      const { socket, handlers } = createMockSocket('user-1', 'socket-NEW');
      const io = createMockIO();
      handleDMVoiceEvents(io as any, socket as any);

      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
      mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall → same call
      mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED); // rebound
      mockRedis.hGetAll.mockResolvedValueOnce({
        'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }),
      }); // still ringing: only the caller
      vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);

      await handlers.get('dm:voice:join')!('conv-1');

      // A pending auto-cancel timer must exist so the still-ringing call still times out.
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does NOT arm a timer when reconnecting into an already-answered call (2 participants)', async () => {
    vi.useFakeTimers();
    try {
      const { socket, handlers } = createMockSocket('user-1', 'socket-NEW');
      const io = createMockIO();
      handleDMVoiceEvents(io as any, socket as any);

      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
      mockRedis.get.mockResolvedValueOnce('conv-1');
      mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED);
      mockRedis.hGetAll.mockResolvedValueOnce({
        'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }),
        'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
      }); // answered: two participants
      vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser, mockUser2] as any);

      await handlers.get('dm:voice:join')!('conv-1');

      // Answered call needs no auto-cancel timer.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

// ─── A re-join after a socket reconnect (`rejoin: true`) ─────────────────────
// It resumes the caller's own place in the call and never starts one: a
// caller with no place left is told the call ended, to that socket alone.

describe('dmVoiceHandler — dm:voice:join with rejoin', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;
  const REJOIN = { selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111', rejoin: true };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
    const created = createMockSocket('user-1', 'socket-NEW');
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
  });

  afterEach(() => {
    vi.mocked(prisma.conversation.findUnique).mockReset();
  });

  /** Nothing was started, rung, written, left or joined. */
  function expectNothingStarted() {
    expect(socket.join).not.toHaveBeenCalled();
    expect(mockRedis.multi).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
    expect(leaveCurrentVoiceChannel).not.toHaveBeenCalled();
    expect(mockRedis.eval).not.toHaveBeenCalled();
  }

  /** Neither force-leave ran: the space voice one, nor the DM call one
   *  (leaveCurrentDMVoiceChannel), which would read the caller's call a
   *  second time, then that call's users, then remove the caller. */
  function expectNoForceLeave() {
    expect(leaveCurrentVoiceChannel).not.toHaveBeenCalled();
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
    expect(mockRedis.hGetAll).not.toHaveBeenCalled();
  }

  /** The answer to a re-join with no place left: marked, to this socket alone. */
  const REJOIN_ENDED = ['dm:voice:ended', { conversationId: 'conv-1', rejoin: true }];

  it('the call ended while the socket was away (no call of the caller\'s): answered ended to this socket, no new call rings', async () => {
    vi.useFakeTimers();
    try {
      mockRedis.get.mockResolvedValueOnce(null); // getUserDMCall: no call

      await handlers.get('dm:voice:join')!('conv-1', REJOIN);

      expect(socket.emit.mock.calls).toEqual([REJOIN_ENDED]);
      expectNothingStarted();
      expectNoForceLeave();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('the caller is in a call of ANOTHER conversation: that call is left alone, this re-join is answered ended', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-2');

    await handlers.get('dm:voice:join')!('conv-1', REJOIN);

    expect(socket.emit.mock.calls).toEqual([REJOIN_ENDED]);
    expectNothingStarted();
    // leaveCurrentDMVoiceChannel never ran: it would read that call's users
    expectNoForceLeave();
  });

  it('the call is still there: the socket is rebound in place, as a join into the same call is', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED); // rebound
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false, deviceId: 'device-aaaa1111' }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser, mockUser2] as any);

    await handlers.get('dm:voice:join')!('conv-1', REJOIN);

    // Space voice is left once the rebind took effect, not before
    expect(leaveCurrentVoiceChannel).toHaveBeenCalledTimes(1);
    expect(leaveCurrentVoiceChannel).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'user-1', { force: true });
    expect(vi.mocked(leaveCurrentVoiceChannel).mock.invocationCallOrder[0]).toBeGreaterThan(mockRedis.eval.mock.invocationCallOrder[0]);
    expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(socket.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({ conversationId: 'conv-1' }));
    expect(socket.emit).not.toHaveBeenCalledWith('dm:voice:ended', expect.anything());
    expect(io._emit).not.toHaveBeenCalled();
    // The caller's own call was read once
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
  });

  it('the call ends between the look and the rebind: answered ended, no fresh join falls through', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.eval.mockResolvedValueOnce(0); // the rebind finds the caller gone

    await handlers.get('dm:voice:join')!('conv-1', REJOIN);

    expect(socket.emit.mock.calls).toEqual([REJOIN_ENDED]);
    // A stale re-join pushes no device of the account out of a voice channel:
    // nothing was left before the rebind, and nothing after it failed
    expectNoForceLeave();
    expect(mockRedis.eval).toHaveBeenCalledTimes(1); // the rebind alone
    expect(socket.join).not.toHaveBeenCalled();
    expect(mockRedis.multi).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
  });

  it('a failed read of the caller\'s call is not an end: answered the service error, nothing ended or started', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockRedis.get.mockRejectedValueOnce(new Error('connection lost'));

    await handlers.get('dm:voice:join')!('conv-1', REJOIN);

    expect(socket.emit.mock.calls).toEqual([['voice:error', { message: 'Voice service temporarily unavailable.' }]]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[DMVoice]'), 'connection lost');
    expectNothingStarted();
    error.mockRestore();
  });

  it('a read-only conversation is refused first, as for any join', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ user1Id: 'user-1', user2Id: null } as any);

    await handlers.get('dm:voice:join')!('conv-1', REJOIN);

    expect(socket.emit.mock.calls).toEqual([['voice:error', { message: 'This conversation is read-only' }]]);
    expect(mockRedis.get).not.toHaveBeenCalled();
  });

  it('no flag (an older client), or a flag that is not the boolean true: the join is a fresh one as it always was', async () => {
    vi.useFakeTimers(); // the fresh join arms its ring timer
    try {
      for (const state of [
        { selfMute: false, selfDeaf: false },
        { selfMute: false, selfDeaf: false, rejoin: 'true' },
        { selfMute: false, selfDeaf: false, rejoin: 1 },
      ]) {
        vi.clearAllMocks();
        resetRedis();
        vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
        vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
        mockRedis.get.mockResolvedValueOnce(null); // no call of the caller's
        mockRedis.hGetAll.mockResolvedValueOnce({});
        mockRedis.hGetAll.mockResolvedValueOnce({
          'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }),
        });

        await handlers.get('dm:voice:join')!('conv-1', state);

        expect(socket.emit).not.toHaveBeenCalledWith('dm:voice:ended', expect.anything());
        expect(io._emit).toHaveBeenCalledWith('dm:voice:offer', expect.objectContaining({ conversationId: 'conv-1' }));
        expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
      }
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

// ─── A rebind tells the other person a changed mute or deafen ──────────────
// The other person was told the state the earlier socket held. A rebind
// writes the state the new socket's join stated, so a change between the two
// (a mute clicked while the socket was away, push-to-talk with its key up at
// the re-join) is announced as dm:voice:mute and dm:voice:deaf announce one,
// to the conversation room; an unchanged state announces nothing.

describe('dmVoiceHandler — a rebind announces a changed mute or deafen', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
    const created = createMockSocket('user-1', 'socket-NEW');
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(mockConversation as any);
  });

  afterEach(() => {
    vi.mocked(prisma.conversation.findUnique).mockReset();
  });

  /** The caller holds a place in conv-1 whose stored state, before the
   *  rebind, is `previous` (what the rebind's script hands back). */
  function rebindFrom(previous: string) {
    mockRedis.get.mockResolvedValueOnce('conv-1'); // getUserDMCall
    mockRedis.eval.mockResolvedValueOnce(previous); // the rebind took effect
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: true, selfDeaf: false }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser, mockUser2] as any);
  }

  const held = (selfMute: boolean, selfDeaf: boolean) =>
    JSON.stringify({ socketId: 'socket-OLD', selfMute, selfDeaf, deviceId: 'device-aaaa1111' });
  const stateUpdates = () => io._emit.mock.calls.filter(([event]) => event === 'dm:voice:state_update');

  it.each([
    ['a re-join after a reconnect', { rejoin: true }],
    ['a join into the call the caller already holds', {}],
  ])('%s that comes back muted tells the conversation room', async (_label, extra) => {
    rebindFrom(held(false, false));

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: true, selfDeaf: false, deviceId: 'device-aaaa1111', ...extra });

    expect(stateUpdates()).toEqual([
      ['dm:voice:state_update', { conversationId: 'conv-1', userId: 'user-1', selfMute: true, selfDeaf: false }],
    ]);
    // The room every side of the conversation sits in, as dm:voice:mute uses
    expect(io.to.mock.calls).toEqual([['dm:conv-1']]);
    // Announced once the socket holds its place again
    expect(socket.data.dmCallConversationId).toBe('conv-1');
    expect(socket.emit).not.toHaveBeenCalledWith('dm:voice:ended', expect.anything());
  });

  it('a re-join that comes back un-muted tells the room the microphone is open', async () => {
    rebindFrom(held(true, false));

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: false, selfDeaf: false, rejoin: true });

    expect(stateUpdates()).toEqual([
      ['dm:voice:state_update', { conversationId: 'conv-1', userId: 'user-1', selfMute: false, selfDeaf: false }],
    ]);
  });

  it('a changed deafen alone is announced too', async () => {
    rebindFrom(held(true, false));

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: true, selfDeaf: true, rejoin: true });

    expect(stateUpdates()).toEqual([
      ['dm:voice:state_update', { conversationId: 'conv-1', userId: 'user-1', selfMute: true, selfDeaf: true }],
    ]);
  });

  it('nothing changed: nothing is announced', async () => {
    rebindFrom(held(true, true));

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: true, selfDeaf: true, rejoin: true });

    expect(io._emit).not.toHaveBeenCalled();
    expect(io.to).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('dm:voice:joined', expect.objectContaining({ conversationId: 'conv-1' }));
  });

  it('a stored state that cannot be read counts as changed: the state written is announced, one warning by the error\'s name', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    rebindFrom('{not json');

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: false, selfDeaf: false, rejoin: true });

    expect(stateUpdates()).toEqual([
      ['dm:voice:state_update', { conversationId: 'conv-1', userId: 'user-1', selfMute: false, selfDeaf: false }],
    ]);
    const lines = warn.mock.calls.filter((args) => String(args[0]).includes('[DMVoice]'));
    expect(lines).toHaveLength(1);
    // The parse error's message quotes the stored text: only its name is logged
    expect(lines[0].join(' ')).toContain('SyntaxError');
    expect(lines[0].join(' ')).not.toContain('not json');
    warn.mockRestore();
  });

  it('a stored state without a mute or a deafen counts as changed too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    rebindFrom(JSON.stringify({ socketId: 'socket-OLD' }));

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: true, selfDeaf: false, rejoin: true });

    expect(stateUpdates()).toEqual([
      ['dm:voice:state_update', { conversationId: 'conv-1', userId: 'user-1', selfMute: true, selfDeaf: false }],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('a rebind that finds the caller gone announces nothing', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.eval.mockResolvedValueOnce(0); // no place left

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: true, selfDeaf: false, rejoin: true });

    expect(stateUpdates()).toEqual([]);
    expect(socket.emit.mock.calls).toEqual([['dm:voice:ended', { conversationId: 'conv-1', rejoin: true }]]);
  });

  it('the rebind script hands back the state it replaced and writes nothing for a caller with no place', async () => {
    rebindFrom(held(false, false));

    await handlers.get('dm:voice:join')!('conv-1', { selfMute: true, selfDeaf: false, rejoin: true });

    const [script] = mockRedis.eval.mock.calls[0] as [string, unknown];
    // Read and written in one step: a mute landing between a read and the
    // write could otherwise be announced against a state it never replaced
    expect(script).toMatch(/local prev = redis\.call\('hget', KEYS\[1\], ARGV\[1\]\)/);
    expect(script).toMatch(/if not prev then return 0 end/);
    expect(script).toMatch(/return prev/);
    expect(script.indexOf('return 0')).toBeLessThan(script.indexOf("redis.call('hset'"));
  });
});

// ─── clearDMVoiceState boot cleanup ──────────────────────────────────────────

describe('dmVoiceHandler — clearDMVoiceState (boot cleanup)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('scans and deletes ALL dm:voice:* keys, including an orphaned call key not in the active set', async () => {
    mockRedis.scanIterator.mockImplementation(async function* () {
      yield ['dm:voice:active', 'dm:voice:users:conv-1'];
      // An orphaned call key NOT reachable from the active set — the active-set-derived
      // cleanup would have missed this; the SCAN-based cleanup must reap it.
      yield ['dm:voice:call:user-1', 'dm:voice:call:orphan-user'];
    });

    await clearDMVoiceState();

    expect(mockRedis.del).toHaveBeenCalledWith([
      'dm:voice:active',
      'dm:voice:users:conv-1',
      'dm:voice:call:user-1',
      'dm:voice:call:orphan-user',
    ]);
  });

  it('is a no-op when there are no dm:voice keys', async () => {
    await clearDMVoiceState();
    expect(mockRedis.del).not.toHaveBeenCalled();
  });
});

// ─── clearDMVoiceState multi-node scoped reap ────────────────────────────────

describe('dmVoiceHandler — clearDMVoiceState (multi-node scoped reap)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
    mockLiveNodeCounts.mockResolvedValue({ total: 1, peers: 0 });
    mockSocketExists.mockResolvedValue(false);
    mockLiveSocketIds.mockResolvedValue(null);
  });

  it('with live peers: reaps ONLY participants whose socket is gone cluster-wide', async () => {
    mockLiveNodeCounts.mockResolvedValue({ total: 2, peers: 1 });
    mockRedis.sMembers.mockResolvedValue(['conv-9']);
    mockRedis.hGetAll.mockImplementation((key: string) =>
      Promise.resolve(key === 'dm:voice:users:conv-9' ? {
        'u-dead': JSON.stringify({ socketId: 's-dead', selfMute: false, selfDeaf: false }),
        'u-live': JSON.stringify({ socketId: 's-live', selfMute: false, selfDeaf: false }),
      } : {}));
    mockSocketExists.mockImplementation(async (_io: unknown, socketId: string) => socketId === 's-live');

    const io = createMockIO();
    await clearDMVoiceState(io as never);

    // The crash ghost is removed atomically (Lua eval) and announced to the call room
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ arguments: ['u-dead', 'conv-9'] }),
    );
    expect(io.to).toHaveBeenCalledWith('dm:voice:conv-9');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-9', userId: 'u-dead' });
    // The peer count reaches the snapshot, which is what lets it refuse an
    // adapter answer that could only have covered this node — without it a
    // Redis pub/sub blip during a boot hangs up every live call in the cluster.
    expect(mockLiveSocketIds).toHaveBeenCalledWith(io, 1);
    // The live cross-node participant is untouched
    expect(mockRedis.eval).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ arguments: ['u-live', 'conv-9'] }),
    );
    // And crucially: NO full wipe of dm:voice:* keys
    expect(mockRedis.del).not.toHaveBeenCalledWith(expect.arrayContaining([expect.any(String)]));
  });

  it('with live peers: reaps orphaned dm:voice:call keys whose user is no longer in the call hash', async () => {
    mockLiveNodeCounts.mockResolvedValue({ total: 2, peers: 1 });
    mockRedis.sMembers.mockResolvedValue([]);
    mockRedis.scanIterator.mockImplementation(async function* (opts: { MATCH?: string }) {
      if (opts?.MATCH === 'dm:voice:call:*') yield ['dm:voice:call:u-orphan'];
    });
    mockRedis.get.mockImplementation((key: string) =>
      Promise.resolve(key === 'dm:voice:call:u-orphan' ? 'conv-x' : null));
    mockRedis.hExists.mockResolvedValue(0);

    const io = createMockIO();
    await clearDMVoiceState(io as never);

    expect(mockRedis.del).toHaveBeenCalledWith('dm:voice:call:u-orphan');
  });

  it('falls back to the full wipe when this is the sole node, even with io provided', async () => {
    mockLiveNodeCounts.mockResolvedValue({ total: 1, peers: 0 });
    mockRedis.scanIterator.mockImplementation(async function* () {
      yield ['dm:voice:active', 'dm:voice:users:conv-1'];
    });

    const io = createMockIO();
    await clearDMVoiceState(io as never);

    expect(mockRedis.del).toHaveBeenCalledWith(['dm:voice:active', 'dm:voice:users:conv-1']);
  });

  // The deferred retry of a refused boot sweep runs AFTER server.listen(). By
  // then the corpse heartbeat it was waiting out has expired, so the node
  // reads as sole — and the full wipe would hang up every call that started
  // in the meantime. The retry must take the scoped path regardless.
  it('allowFullWipe:false never full-wipes, even as the sole node — only socket-dead participants go', async () => {
    mockLiveNodeCounts.mockResolvedValue({ total: 1, peers: 0 });
    mockRedis.sMembers.mockResolvedValue(['conv-9']);
    mockRedis.hGetAll.mockImplementation((key: string) =>
      Promise.resolve(key === 'dm:voice:users:conv-9' ? {
        'u-ghost': JSON.stringify({ socketId: 's-ghost', selfMute: false, selfDeaf: false }),
        'u-live': JSON.stringify({ socketId: 's-live', selfMute: false, selfDeaf: false }),
      } : {}));
    // Sole node after listen(): the adapter's own room set IS the cluster's
    mockLiveSocketIds.mockResolvedValue(new Set(['s-live', 'user:u-live']));
    mockRedis.scanIterator.mockImplementation(async function* () {
      yield ['dm:voice:active', 'dm:voice:users:conv-9', 'dm:voice:call:u-live'];
    });

    const io = createMockIO();
    const result = await clearDMVoiceState(io as never, { allowFullWipe: false });

    expect(result).toEqual({ skipped: false });
    expect(mockLiveSocketIds).toHaveBeenCalledWith(io, 0);
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ arguments: ['u-ghost', 'conv-9'] }),
    );
    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-9', userId: 'u-ghost' });
    expect(mockRedis.eval).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ arguments: ['u-live', 'conv-9'] }),
    );
    // The full wipe's signature is a single del of every scanned dm:voice:* key
    expect(mockRedis.del).not.toHaveBeenCalledWith(expect.arrayContaining(['dm:voice:active']));
  });
});

// ─── dm:voice:decline ───────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:decline', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('rejects non-string conversationId', async () => {
    const handler = handlers.get('dm:voice:decline')!;
    await handler(42);
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('rejects empty string conversationId', async () => {
    const handler = handlers.get('dm:voice:decline')!;
    await handler('');
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
  });

  it('returns silently when conversation not found', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(null);
    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('returns silently when user is not a participant', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
      user1Id: 'other-user-1',
      user2Id: 'other-user-2',
    } as any);
    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('returns silently when no users in the call', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    // getDMVoiceUsers returns empty map
    mockRedis.hGetAll.mockResolvedValueOnce({});

    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');

    expect(io._emit).not.toHaveBeenCalled();
  });

  it('ends the call for all users when declined', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    // Caller is in the call
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');

    // Should emit left and ended events
    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', expect.objectContaining({ conversationId: 'conv-1' }));
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });

  it('cleans up Redis state for all users when declined', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');

    // removeDMVoiceUser is called for each user in the call via an atomic Lua script
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      { keys: ['dm:voice:users:conv-1', 'dm:voice:call:user-2', 'dm:voice:active'], arguments: ['user-2', 'conv-1'] },
    );
  });

  it('participant can decline as user1Id', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
      user1Id: 'user-1',
      user2Id: 'user-2',
    } as any);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');

    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });

  it('participant can decline as user2Id', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({
      user1Id: 'user-2',
      user2Id: 'user-1',
    } as any);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });

    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');

    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });
});

// ─── dm:voice:mute ──────────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:mute', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:mute')!;
    await handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects non-boolean muted value', async () => {
    const handler = handlers.get('dm:voice:mute')!;
    await handler('yes');
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects number muted value', async () => {
    const handler = handlers.get('dm:voice:mute')!;
    await handler(1);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when not in a DM call (no dmCallConversationId)', async () => {
    socket.data.dmCallConversationId = undefined;
    const handler = handlers.get('dm:voice:mute')!;
    await handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when user state not found in Redis', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(null);
    const handler = handlers.get('dm:voice:mute')!;
    await handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('updates mute state atomically via Lua and emits state_update', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    // Lua script returns the updated JSON string
    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: false })
    );

    const handler = handlers.get('dm:voice:mute')!;
    await handler(true);

    // Should call eval with Lua script
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      { keys: ['dm:voice:users:conv-1'], arguments: ['user-1', '1'] },
    );

    // Should emit state update to the dm room
    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:state_update', {
      conversationId: 'conv-1',
      userId: 'user-1',
      selfMute: true,
      selfDeaf: false,
    });
  });

  it('unmutes by setting selfMute to false', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false })
    );

    const handler = handlers.get('dm:voice:mute')!;
    await handler(false);

    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      { keys: ['dm:voice:users:conv-1'], arguments: ['user-1', '0'] },
    );

    expect(io._emit).toHaveBeenCalledWith('dm:voice:state_update', {
      conversationId: 'conv-1',
      userId: 'user-1',
      selfMute: false,
      selfDeaf: false,
    });
  });

  it('preserves selfDeaf state when toggling mute', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: true })
    );

    const handler = handlers.get('dm:voice:mute')!;
    await handler(true);

    expect(io._emit).toHaveBeenCalledWith('dm:voice:state_update', {
      conversationId: 'conv-1',
      userId: 'user-1',
      selfMute: true,
      selfDeaf: true,
    });
  });
});

// ─── dm:voice:deaf ──────────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:deaf', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:deaf')!;
    await handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects non-boolean deafened value', async () => {
    const handler = handlers.get('dm:voice:deaf')!;
    await handler('true');
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects number deafened value', async () => {
    const handler = handlers.get('dm:voice:deaf')!;
    await handler(0);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when not in a DM call', async () => {
    socket.data.dmCallConversationId = undefined;
    const handler = handlers.get('dm:voice:deaf')!;
    await handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when user state not found in Redis', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(null);
    const handler = handlers.get('dm:voice:deaf')!;
    await handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('updates deaf state atomically via Lua and emits state_update', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: true })
    );

    const handler = handlers.get('dm:voice:deaf')!;
    await handler(true);

    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      { keys: ['dm:voice:users:conv-1'], arguments: ['user-1', '1'] },
    );

    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:state_update', {
      conversationId: 'conv-1',
      userId: 'user-1',
      selfMute: false,
      selfDeaf: true,
    });
  });

  it('undeafens by setting selfDeaf to false', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: false })
    );

    const handler = handlers.get('dm:voice:deaf')!;
    await handler(false);

    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      { keys: ['dm:voice:users:conv-1'], arguments: ['user-1', '0'] },
    );

    expect(io._emit).toHaveBeenCalledWith('dm:voice:state_update', {
      conversationId: 'conv-1',
      userId: 'user-1',
      selfMute: true,
      selfDeaf: false,
    });
  });

  it('preserves selfMute state when toggling deaf', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-1', selfMute: true, selfDeaf: true })
    );

    const handler = handlers.get('dm:voice:deaf')!;
    await handler(true);

    expect(io._emit).toHaveBeenCalledWith('dm:voice:state_update', {
      conversationId: 'conv-1',
      userId: 'user-1',
      selfMute: true,
      selfDeaf: true,
    });
  });
});

// ─── dm:voice:speaking ──────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:speaking', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  describe('over its budget the latest state wins (#90)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      socket.data.dmCallConversationId = 'conv-1';
      socket.rooms.add('dm:voice:conv-1');
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const sent = () => io._emit.mock.calls.filter(([event]) => event === 'dm:voice:speaking').map(([, p]) => p.speaking);
    const toggles = (count: number) => {
      for (let i = 0; i < count; i++) handlers.get('dm:voice:speaking')!(i % 2 === 0);
    };

    it('an honest choppy speaker (~360 toggles a minute) has every one sent', () => {
      toggles(360);
      expect(sent()).toHaveLength(360);
    });

    it('past 360 a minute (the indicator budget) the last state is held, never dropped, and sent when the window ends', async () => {
      toggles(365); // ends on true
      expect(sent()).toHaveLength(360);
      expect(sent().at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent()).toHaveLength(361);
      expect(sent().at(-1)).toBe(true);
    });

    it('a held state is not sent once that call ended (the socket left its room)', async () => {
      toggles(361);
      socket.rooms.delete('dm:voice:conv-1');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent()).toHaveLength(360);
      expect(socket.data.dmCallConversationId).toBeUndefined();
    });

    it('a held state is not sent for a call in another conversation', async () => {
      toggles(361);
      socket.data.dmCallConversationId = 'conv-2';
      socket.rooms.add('dm:voice:conv-2');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent()).toHaveLength(360);
    });

    it('a held state is not sent once its call ended, even when this socket is in a NEW call of the same conversation', async () => {
      toggles(361); // the 361st is held
      // That call ends elsewhere: this node sees only the room leave
      socket.rooms.delete('dm:voice:conv-1');
      // A new call of the same conversation, joined on this socket
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
      mockRedis.hGetAll.mockResolvedValueOnce({});
      mockRedis.hGetAll.mockResolvedValueOnce({
        'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
      });
      await handlers.get('dm:voice:join')!('conv-1');
      expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
      socket.rooms.add('dm:voice:conv-1'); // what socket.join does on a real socket
      expect(socket.data.dmCallConversationId).toBe('conv-1');

      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent()).toHaveLength(360);
    });

    it('a state sent in the new call still goes out (only the old call\'s held one is dropped)', async () => {
      socket.rooms.delete('dm:voice:conv-1');
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
      mockRedis.hGetAll.mockResolvedValueOnce({});
      mockRedis.hGetAll.mockResolvedValueOnce({
        'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
      });
      await handlers.get('dm:voice:join')!('conv-1');
      socket.rooms.add('dm:voice:conv-1');
      handlers.get('dm:voice:speaking')!(true);
      expect(sent()).toEqual([true]);
    });
  });

  it('rejects non-boolean speaking value', () => {
    const handler = handlers.get('dm:voice:speaking')!;
    handler('speaking');
    expect(io.to).not.toHaveBeenCalled();
  });

  it('rejects number speaking value', () => {
    const handler = handlers.get('dm:voice:speaking')!;
    handler(1);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('returns early when not in a DM call', () => {
    socket.data.dmCallConversationId = undefined;
    const handler = handlers.get('dm:voice:speaking')!;
    handler(true);
    expect(io.to).not.toHaveBeenCalled();
  });

  it('emits speaking event to DM room', () => {
    socket.data.dmCallConversationId = 'conv-1';
    socket.rooms.add('dm:voice:conv-1');
    const handler = handlers.get('dm:voice:speaking')!;
    handler(true);

    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:speaking', {
      conversationId: 'conv-1',
      userId: 'user-1',
      speaking: true,
    });
  });

  it('emits not-speaking event', () => {
    socket.data.dmCallConversationId = 'conv-1';
    socket.rooms.add('dm:voice:conv-1');
    const handler = handlers.get('dm:voice:speaking')!;
    handler(false);

    expect(io._emit).toHaveBeenCalledWith('dm:voice:speaking', {
      conversationId: 'conv-1',
      userId: 'user-1',
      speaking: false,
    });
  });

  it('says nothing for a call that ended from elsewhere: the socket left the call room, its data did not', () => {
    // endDMCall (a decline, a deleted conversation) makes every socket leave
    // dm:voice:{id} adapter-wide, but cannot reach socket.data on another node
    socket.data.dmCallConversationId = 'conv-1';
    const handler = handlers.get('dm:voice:speaking')!;

    handler(true);

    expect(io.to).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    // ...and the stale pointer is dropped, so the next one is a plain early return
    expect(socket.data.dmCallConversationId).toBeUndefined();
  });

  it('end to end: after a decline ends the call, the caller\'s speaking events stop', async () => {
    // The caller is in the call on this socket
    socket.data.dmCallConversationId = 'conv-1';
    socket.rooms.add('dm:voice:conv-1');
    // The adapter-wide room leave reaches this socket on its own node
    io._socketsLeave.mockImplementation((room: string) => { socket.rooms.delete(room); });
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    mockRedis.hGetAll.mockResolvedValueOnce({ 'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }) });
    vi.mocked(prisma.message.create).mockResolvedValueOnce({
      id: 'msg-1', content: 'call_ended', type: 'system', channelId: null, conversationId: 'conv-1', authorId: 'user-1',
      author: mockUser, createdAt: new Date(), editedAt: null,
    } as any);
    const callee = createMockSocket('user-2', 'socket-2');
    handleDMVoiceEvents(io as any, callee.socket as any);
    await callee.handlers.get('dm:voice:decline')!('conv-1');
    io.to.mockClear();
    io._emit.mockClear();

    handlers.get('dm:voice:speaking')!(true);

    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:speaking', expect.anything());
  });
});

// ─── dm:voice:signal ────────────────────────────────────────────────────────

describe('dmVoiceHandler — dm:voice:signal', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('returns early when rate limited', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: 'user-2', signal: { type: 'offer' } });
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('rejects null data', async () => {
    const handler = handlers.get('dm:voice:signal')!;
    await handler(null);
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('rejects non-object data', async () => {
    const handler = handlers.get('dm:voice:signal')!;
    await handler('invalid');
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('rejects data with non-string "to" field', async () => {
    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: 123, signal: {} });
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('rejects data with empty "to" field', async () => {
    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: '', signal: {} });
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('rejects undefined/null/function signals WITHOUT throwing (latent stringify crash)', async () => {
    // JSON.stringify(undefined | function) returns undefined — `.length` on it
    // used to throw inside the async handler, an unhandled rejection any
    // client could trigger with one malformed frame.
    socket.data.dmCallConversationId = 'conv-1';
    const handler = handlers.get('dm:voice:signal')!;
    await expect(handler({ to: 'user-2', signal: undefined })).resolves.toBeUndefined();
    await expect(handler({ to: 'user-2' })).resolves.toBeUndefined();
    await expect(handler({ to: 'user-2', signal: null })).resolves.toBeUndefined();
    await expect(handler({ to: 'user-2', signal: () => 'nope' })).resolves.toBeUndefined();
    await expect(handler({ to: 'user-2', signal: 42 })).resolves.toBeUndefined();
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('relays STRING signals (olm1 envelopes after the E2E cutover)', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.hGet.mockResolvedValueOnce(JSON.stringify({ socketId: 'sock-2', selfMute: false, selfDeaf: false }));
    const handler = handlers.get('dm:voice:signal')!;
    const envelope = '{"v":1,"e":"olm1","t":0,"b":"Y2lwaGVydGV4dA"}';

    await handler({ to: 'user-2', signal: envelope });

    expect(io.to).toHaveBeenCalledWith('sock-2');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:signal', { from: 'user-1', signal: envelope });
  });

  it('rejects signal payload exceeding 64KB', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    const handler = handlers.get('dm:voice:signal')!;
    // Create a string > 64KB
    const largeSignal = 'x'.repeat(65537);
    await handler({ to: 'user-2', signal: largeSignal });
    // Should return before looking up target in Redis
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('returns early when not in a DM call', async () => {
    socket.data.dmCallConversationId = undefined;
    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: 'user-2', signal: { type: 'offer' } });
    expect(mockRedis.hGet).not.toHaveBeenCalled();
  });

  it('relays signal to target user via their socketId', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.hGet.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false })
    );

    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: 'user-2', signal: { type: 'offer', sdp: 'test-sdp' } });

    // Should look up target's state in Redis
    expect(mockRedis.hGet).toHaveBeenCalledWith('dm:voice:users:conv-1', 'user-2');

    // Should relay to target's socketId
    expect(io.to).toHaveBeenCalledWith('socket-2');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:signal', {
      from: 'user-1',
      signal: { type: 'offer', sdp: 'test-sdp' },
    });
  });

  it('does nothing when target user is not in the call', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.hGet.mockResolvedValueOnce(null);

    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: 'user-2', signal: { type: 'offer' } });

    // Should look up but not emit
    expect(mockRedis.hGet).toHaveBeenCalledWith('dm:voice:users:conv-1', 'user-2');
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('accepts signal payload just under 64KB', async () => {
    socket.data.dmCallConversationId = 'conv-1';
    mockRedis.hGet.mockResolvedValueOnce(
      JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false })
    );

    const handler = handlers.get('dm:voice:signal')!;
    // Create a string exactly at the limit boundary (JSON.stringify adds quotes, so content must be smaller)
    const signalContent = 'x'.repeat(65530);
    await handler({ to: 'user-2', signal: signalContent });

    // Should successfully relay
    expect(io.to).toHaveBeenCalledWith('socket-2');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:signal', {
      from: 'user-1',
      signal: signalContent,
    });
  });
});

// ─── disconnecting ──────────────────────────────────────────────────────────

describe('dmVoiceHandler — disconnecting cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('registers a disconnecting handler', () => {
    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
    expect(handlers.has('disconnecting')).toBe(true);
  });

  it('calls leaveCurrentDMVoiceChannel on disconnect', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);

    const handler = handlers.get('disconnecting')!;
    await handler();

    // Should attempt to look up user's current call
    expect(mockRedis.get).toHaveBeenCalledWith('dm:voice:call:user-1');
  });

  it('does not throw when user is not in a DM call', async () => {
    const { socket, handlers } = createMockSocket();
    const io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);

    const handler = handlers.get('disconnecting')!;
    // Should not throw
    await expect(handler()).resolves.toBeUndefined();
  });
});

// ─── leaveCurrentDMVoiceChannel ─────────────────────────────────────────────

describe('dmVoiceHandler — leaveCurrentDMVoiceChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('does nothing when user has no active DM call', async () => {
    const { socket } = createMockSocket();
    const io = createMockIO();

    await leaveCurrentDMVoiceChannel(io as any, socket as any, 'user-1');

    expect(socket.leave).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
  });

  it('removes user from call, leaves socket room, and clears socket data', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    // Users before removal — only the leaving user, simplest case
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const { socket } = createMockSocket();
    socket.data.dmCallConversationId = 'conv-1';
    const io = createMockIO();

    await leaveCurrentDMVoiceChannel(io as any, socket as any, 'user-1');

    expect(socket.leave).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(socket.data.dmCallConversationId).toBeUndefined();
  });

  it('emits dm:voice:left and dm:voice:ended', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    const { socket } = createMockSocket();
    const io = createMockIO();

    await leaveCurrentDMVoiceChannel(io as any, socket as any, 'user-1');

    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-1', userId: 'user-1' });
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });

  it('cleans up remaining users when the leaving user exits (1-on-1 call ends)', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    // Both users in call before leave
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
      'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }),
    });

    const { socket } = createMockSocket();
    const io = createMockIO();

    await leaveCurrentDMVoiceChannel(io as any, socket as any, 'user-1');

    // Every socket of the call (user-2's included) leaves the voice room via
    // one room-addressed socketsLeave — adapter-wide and fire-and-forget.
    // NEVER fetchSockets here: it waits for every cluster node's reply, so
    // one dead peer node made this throw and the left/ended emits below never
    // reached the remaining participant.
    expect(io.in).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._socketsLeave).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._fetchSockets).not.toHaveBeenCalled();

    // Should remove user-2 from Redis (via the atomic Lua script)
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      { keys: ['dm:voice:users:conv-1', 'dm:voice:call:user-2', 'dm:voice:active'], arguments: ['user-2', 'conv-1'] },
    );
  });

  it('a force-end from ANOTHER socket of the same user empties the room, so the registered socket stops relaying speaking', async () => {
    // user-1 is in the call on socket-1; their socket-NEW (a second device, a
    // reconnect, a server voice join) forces the end
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });
    const registered = createMockSocket('user-1', 'socket-1');
    const forcing = createMockSocket('user-1', 'socket-NEW');
    const io = createMockIO();
    handleDMVoiceEvents(io as any, registered.socket as any);
    registered.socket.data.dmCallConversationId = 'conv-1';
    registered.socket.rooms.add('dm:voice:conv-1');
    // The adapter-wide leave reaches the registered socket on its own node
    io._socketsLeave.mockImplementation((room: string) => { registered.socket.rooms.delete(room); });

    await leaveCurrentDMVoiceChannel(io as any, forcing.socket as any, 'user-1', { force: true });

    expect(io.in).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(registered.socket.rooms.has('dm:voice:conv-1')).toBe(false);
    io.to.mockClear();
    io._emit.mockClear();
    registered.handlers.get('dm:voice:speaking')!(true);
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:speaking', expect.anything());
  });

  it('creates a system message for call ended', async () => {
    mockRedis.get.mockResolvedValueOnce('conv-1');
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    vi.mocked(prisma.message.create).mockResolvedValueOnce({
      id: 'msg-1',
      content: 'Voice call ended',
      type: 'system',
      channelId: null,
      conversationId: 'conv-1',
      authorId: 'user-1',
      author: mockUser,
      createdAt: new Date('2026-01-01'),
      editedAt: null,
    } as any);

    const { socket } = createMockSocket();
    const io = createMockIO();

    await leaveCurrentDMVoiceChannel(io as any, socket as any, 'user-1');

    // Wait for async system message creation
    await vi.waitFor(() => {
      expect(prisma.message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            content: 'Voice call ended',
            type: 'system',
            conversationId: 'conv-1',
            authorId: 'user-1',
          }),
        })
      );
    });
  });
});

// ─── getActiveDMCallCount ───────────────────────────────────────────────────

describe('dmVoiceHandler — getActiveDMCallCount', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('returns count from Redis sCard', async () => {
    mockRedis.sCard.mockResolvedValueOnce(5);
    const count = await getActiveDMCallCount();
    expect(count).toBe(5);
    expect(mockRedis.sCard).toHaveBeenCalledWith('dm:voice:active');
  });

  it('returns 0 when no active calls', async () => {
    const count = await getActiveDMCallCount();
    expect(count).toBe(0);
  });
});

// ─── getTotalDMVoiceUsers ───────────────────────────────────────────────────

describe('dmVoiceHandler — getTotalDMVoiceUsers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('returns 0 when no active conversations', async () => {
    const count = await getTotalDMVoiceUsers();
    expect(count).toBe(0);
    expect(mockRedis.sMembers).toHaveBeenCalledWith('dm:voice:active');
  });

  it('sums user counts across active conversations', async () => {
    mockRedis.sMembers.mockResolvedValueOnce(['conv-1', 'conv-2']);
    mockRedis._multiChain.exec.mockResolvedValueOnce([2, 2]);

    const count = await getTotalDMVoiceUsers();
    expect(count).toBe(4);
  });

  it('handles non-number results in pipeline', async () => {
    mockRedis.sMembers.mockResolvedValueOnce(['conv-1']);
    mockRedis._multiChain.exec.mockResolvedValueOnce([null]);

    const count = await getTotalDMVoiceUsers();
    expect(count).toBe(0);
  });
});

// ─── Rate limiting ──────────────────────────────────────────────────────────

describe('dmVoiceHandler — rate limiting', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();

    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('dm:voice:join uses rate limit of 10 per minute', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:join')!;
    await handler('conv-1');
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'dm:voice:join', 10);
  });

  it('dm:voice:leave uses rate limit of 30 per minute', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:leave')!;
    await handler('conv-1');
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'dm:voice:leave', 30);
  });

  it('dm:voice:decline uses rate limit of 10 per minute', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:decline')!;
    await handler('conv-1');
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'dm:voice:decline', 10);
  });

  it('dm:voice:mute uses rate limit of 120 per minute (PTT presses emit mute/unmute pairs)', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:mute')!;
    await handler(true);
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'dm:voice:mute', 120);
  });

  it('dm:voice:deaf uses rate limit of 120 per minute', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:deaf')!;
    await handler(true);
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'dm:voice:deaf', 120);
  });

  it('dm:voice:speaking does not go through the drop-on-limit socketRateLimit (its budget is latest-wins)', () => {
    socket.data.dmCallConversationId = 'conv-1';
    handlers.get('dm:voice:speaking')!(true);
    expect(socketRateLimit).not.toHaveBeenCalledWith(socket, 'dm:voice:speaking', expect.anything());
  });

  it('dm:voice:signal uses rate limit of 300 per minute', async () => {
    vi.mocked(socketRateLimit).mockReturnValueOnce(false);
    const handler = handlers.get('dm:voice:signal')!;
    await handler({ to: 'user-2', signal: {} });
    expect(socketRateLimit).toHaveBeenCalledWith(socket, 'dm:voice:signal', 300);
  });
});

// ─── Batched boot sweep (F9) ────────────────────────────────────────────────

describe('dmVoiceHandler — clearDMVoiceState uses ONE cluster snapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
    mockLiveNodeCounts.mockResolvedValue({ total: 2, peers: 1 });
    mockLiveSocketIds.mockResolvedValue(null);
  });

  function twoParticipants() {
    mockRedis.sMembers.mockResolvedValue(['conv-9']);
    mockRedis.hGetAll.mockImplementation((key: string) =>
      Promise.resolve(key === 'dm:voice:users:conv-9' ? {
        'u-dead': JSON.stringify({ socketId: 's-dead', selfMute: false, selfDeaf: false }),
        'u-live': JSON.stringify({ socketId: 's-live', selfMute: false, selfDeaf: false }),
      } : {}));
  }

  it('asks the adapter ONCE and never probes per socket', async () => {
    // The old loop did a cluster-wide fetchSockets PER ENTRY, including every
    // live socket on every peer — just to `continue`.
    twoParticipants();
    mockLiveSocketIds.mockResolvedValue(new Set(['s-live']));

    const io = createMockIO();
    await clearDMVoiceState(io as never);

    expect(mockLiveSocketIds).toHaveBeenCalledTimes(1);
    expect(mockSocketExists).not.toHaveBeenCalled();
    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-9', userId: 'u-dead' });
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-9', userId: 'u-live' });
  });

  it('reaps NOTHING when the snapshot times out — a partial answer would hang up live calls', async () => {
    twoParticipants();
    mockLiveSocketIds.mockRejectedValue(new Error('timeout reached while waiting for allRooms response'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const io = createMockIO();
    await clearDMVoiceState(io as never);

    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('dmVoiceHandler — clearDMVoiceState snapshot ordering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
    mockLiveNodeCounts.mockResolvedValue({ total: 2, peers: 1 });
    mockLiveSocketIds.mockResolvedValue(null);
  });

  it('reads the call state BEFORE snapshotting liveness', async () => {
    // Snapshot first and a call that starts between the two looks dead: absent
    // from the snapshot, present in the hash, and hung up while it is live.
    const order: string[] = [];
    mockRedis.sMembers.mockImplementation(async () => { order.push('state'); return []; });
    mockLiveSocketIds.mockImplementation(async () => { order.push('snapshot'); return new Set(); });

    await clearDMVoiceState(createMockIO() as never);

    expect(order).toEqual(['state', 'snapshot']);
  });

  it('still reaps orphaned reverse-keys when the snapshot fails', async () => {
    // The dm:voice:call:* scan compares Redis against Redis and never consults
    // socket liveness — a failed snapshot must not take it down too.
    mockRedis.sMembers.mockResolvedValue([]);
    mockLiveSocketIds.mockRejectedValue(new Error('timeout'));
    mockRedis.scanIterator.mockImplementation(async function* () {
      yield ['dm:voice:call:u-orphan'];
    });
    mockRedis.get.mockResolvedValue('conv-gone');
    mockRedis.hExists.mockResolvedValue(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await clearDMVoiceState(createMockIO() as never);

    expect(mockRedis.del).toHaveBeenCalledWith('dm:voice:call:u-orphan');
    warn.mockRestore();
  });
});

// ─── endDMCall (a call ended from outside, e.g. the conversation deleted) ────

describe('dmVoiceHandler — endDMCall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  const inCall = {
    'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: true, selfDeaf: false }),
  };

  it('removes every participant of THIS call, read from the call hash', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);

    const removed = await endDMCall(io as any, 'conv-1', { notice: false });

    expect(removed).toEqual(['user-1', 'user-2']);
    expect(mockRedis.hGetAll).toHaveBeenCalledWith('dm:voice:users:conv-1');
    expect(mockRedis.eval).toHaveBeenCalledTimes(2);
    expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), {
      keys: ['dm:voice:users:conv-1', 'dm:voice:call:user-1', 'dm:voice:active'], arguments: ['user-1', 'conv-1'],
    });
    expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), {
      keys: ['dm:voice:users:conv-1', 'dm:voice:call:user-2', 'dm:voice:active'], arguments: ['user-2', 'conv-1'],
    });
  });

  it("names the user it is given in dm:voice:left (an account deletion names the conversation's placeholder, never the deleted account)", async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);

    await endDMCall(io as any, 'conv-1', { notice: false, leftUserId: 'deleted:conv-1' });

    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-1', userId: 'deleted:conv-1' });
    expect(io._emit).not.toHaveBeenCalledWith('dm:voice:left', expect.objectContaining({ userId: 'user-1' }));
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });

  it('makes every socket in the call room leave it with ONE adapter-wide operation, never a fetch', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);

    await endDMCall(io as any, 'conv-1', { notice: false });

    expect(io.in).toHaveBeenCalledTimes(1);
    expect(io.in).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._socketsLeave).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._fetchSockets).not.toHaveBeenCalled();
  });

  it('tells both sides through the events the client already handles, after the state is gone', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);

    await endDMCall(io as any, 'conv-1', { notice: false });

    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:left', { conversationId: 'conv-1', userId: 'user-1' });
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
    const endedIndex = io._emit.mock.calls.findIndex(([event]: [string]) => event === 'dm:voice:ended');
    expect(io._emit.mock.invocationCallOrder[endedIndex]).toBeGreaterThan(mockRedis.eval.mock.invocationCallOrder[1]);
  });

  it('writes no "call ended" notice when asked not to (a deleted conversation cannot hold it)', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);

    await endDMCall(io as any, 'conv-1', { notice: false });

    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('writes the "call ended" notice when asked to', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    vi.mocked(prisma.message.create).mockResolvedValueOnce({
      id: 'msg-1', content: 'call_ended', type: 'system', channelId: null, conversationId: 'conv-1', authorId: 'user-1',
      author: mockUser, createdAt: new Date(), editedAt: null,
    } as any);

    await endDMCall(io as any, 'conv-1', { notice: true });

    expect(prisma.message.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'system', conversationId: 'conv-1', authorId: 'user-1' }),
    }));
  });

  it('without a call: touches nothing (no state, no room, no event, no notice)', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce({});

    const removed = await endDMCall(io as any, 'conv-1', { notice: true });

    expect(removed).toEqual([]);
    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(io._socketsLeave).not.toHaveBeenCalled();
  });

  it('clears the ring timer this node armed for the call', async () => {
    vi.useFakeTimers();
    try {
      // Arm it: a caller reconnecting into a call that is still ringing
      const { socket, handlers } = createMockSocket('user-1', 'socket-NEW');
      const io = createMockIO();
      handleDMVoiceEvents(io as any, socket as any);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
      mockRedis.get.mockResolvedValueOnce('conv-1');
      mockRedis.eval.mockResolvedValueOnce(REBOUND_UNCHANGED);
      mockRedis.hGetAll.mockResolvedValueOnce({ 'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }) });
      vi.mocked(prisma.user.findMany).mockResolvedValueOnce([mockUser] as any);
      await handlers.get('dm:voice:join')!('conv-1');
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      mockRedis.hGetAll.mockResolvedValueOnce({ 'user-1': JSON.stringify({ socketId: 'socket-NEW', selfMute: false, selfDeaf: false }) });
      await endDMCall(io as any, 'conv-1', { notice: false });

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('dm:voice:decline ends the call through it: the room leave included', async () => {
    const io = createMockIO();
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
    mockRedis.hGetAll.mockResolvedValueOnce({ 'user-2': JSON.stringify({ socketId: 'socket-2', selfMute: false, selfDeaf: false }) });
    vi.mocked(prisma.message.create).mockResolvedValueOnce({
      id: 'msg-1', content: 'call_ended', type: 'system', channelId: null, conversationId: 'conv-1', authorId: 'user-2',
      author: mockUser2, createdAt: new Date(), editedAt: null,
    } as any);

    const decliner = createMockSocket('user-1', 'socket-1');
    handleDMVoiceEvents(io as any, decliner.socket as any);
    await decliner.handlers.get('dm:voice:decline')!('conv-1');

    expect(io.in).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._socketsLeave).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
    // The decline keeps its notice, authored by the caller who rang
    expect(prisma.message.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'system', conversationId: 'conv-1', authorId: 'user-2' }),
    }));
  });
});

// ─── Call notices are messages like any other ────────────────────────────────
// Written through the conversation-row-locked writer, so a notice carries a
// time after every floor and brings the conversation back for a side that
// removed it; a call ended by a removal (routes/dm.ts, endDMCall with
// notice: false) must therefore leave no path that writes one.

describe('dmVoiceHandler — call notices', () => {
  const inCall = { 'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }) };
  const noticeRow = (content: string, authorId = 'user-1') => ({
    id: 'msg-n', content, type: 'system', channelId: null, conversationId: 'conv-1', authorId,
    author: mockUser, createdAt: NOTICE_AT, editedAt: null,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('a notice goes through the writer with its author, carries the time the writer gives it, and is sent after it committed', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    vi.mocked(prisma.message.create).mockResolvedValueOnce(noticeRow('Voice call ended') as any);

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(io._emit).toHaveBeenCalledWith('dm:message:new', expect.objectContaining({ id: 'msg-n', createdAt: NOTICE_AT.toISOString() })));
    expect(mockWriteConversationMessage).toHaveBeenCalledWith('conv-1', 'user-1', expect.any(Function), expect.any(Function));
    expect(prisma.message.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { content: 'Voice call ended', type: 'system', conversationId: 'conv-1', authorId: 'user-1', createdAt: NOTICE_AT },
    }));
  });

  it('the notice row is inserted on the writer\'s transaction client, never on the shared one', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    const txCreate = vi.fn().mockResolvedValue(noticeRow('Voice call ended'));
    mockWriteConversationMessage.mockImplementationOnce(writeNoticeAs({ client: { message: { create: txCreate } } }));

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(io._emit).toHaveBeenCalledWith('dm:message:new', expect.objectContaining({ id: 'msg-n' })));
    expect(txCreate).toHaveBeenCalledTimes(1);
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('a notice goes to the audience read after its commit, through the shared helper: a side whose floor a removal raised to it meanwhile is left out', async () => {
    const io = createMockIO();
    const except = vi.fn().mockReturnValue({ emit: io._emit });
    io.to.mockReturnValue({ emit: io._emit, except });
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    vi.mocked(prisma.message.create).mockResolvedValueOnce(noticeRow('Voice call ended') as any);
    mockWriteConversationMessage.mockImplementationOnce(writeNoticeAs({
      audience: [
        { userId: 'user-1', hiddenAt: null, clearedAt: null },
        { userId: 'user-2', hiddenAt: NOTICE_AT, clearedAt: NOTICE_AT },
      ],
    }));

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(io._emit).toHaveBeenCalledWith('dm:message:new', expect.objectContaining({ id: 'msg-n' })));
    expect(io.to).toHaveBeenCalledWith('dm:conv-1');
    expect(except).toHaveBeenCalledWith(['user:user-2']);
  });

  it('a notice the writer refuses because the conversation was deleted meanwhile is a warning, not an error, and sends nothing', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    mockWriteConversationMessage.mockRejectedValueOnce(new NotFoundError('Conversation'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[DMVoice] No call notice in conversation conv-1: Conversation not found'));
    expect(errorLog).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalledWith('dm:message:new', expect.anything());
    errorLog.mockRestore();
    warn.mockRestore();
  });

  it('a notice the writer refuses because the conversation is read-only (the other side was deleted) is a warning, not an error, and sends nothing', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    mockWriteConversationMessage.mockRejectedValueOnce(new ForbiddenError('This conversation is read-only'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[DMVoice] No call notice in conversation conv-1: it is read-only'));
    expect(errorLog).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalledWith('dm:message:new', expect.anything());
    errorLog.mockRestore();
    warn.mockRestore();
  });

  it('a notice the writer refuses because its author is no longer a side of the conversation (their account was deleted meanwhile) is a warning too', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    mockWriteConversationMessage.mockRejectedValueOnce(new ForbiddenError('Not a participant of this conversation'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[DMVoice] No call notice in conversation conv-1: Not a participant of this conversation'));
    expect(errorLog).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalledWith('dm:message:new', expect.anything());
    errorLog.mockRestore();
    warn.mockRestore();
  });

  it('a notice the writer could not write for any other reason (a failed statement) stays an error', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    const failure = Object.assign(new Error('the statement failed'), { code: 'P1017' });
    mockWriteConversationMessage.mockRejectedValueOnce(failure);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await endDMCall(io as any, 'conv-1', { notice: true });

    await vi.waitFor(() => expect(errorLog).toHaveBeenCalledWith('[DMVoice] Failed to create system message:', expect.stringContaining('Error [P1017]: the statement failed')));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('No call notice'));
    expect(io._emit).not.toHaveBeenCalledWith('dm:message:new', expect.anything());
    errorLog.mockRestore();
    warn.mockRestore();
  });

  it('after a call was ended from elsewhere (a removal), the remover\'s socket leaving it writes no notice', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValueOnce(inCall);
    await endDMCall(io as any, 'conv-1', { notice: false });
    // the call's state is gone: no call to leave
    mockRedis.get.mockResolvedValueOnce(null);
    const { socket } = createMockSocket('user-1', 'socket-1');

    await leaveCurrentDMVoiceChannel(io as any, socket as any, 'user-1');

    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it('a ring timer that fires after the call was ended from elsewhere writes no notice', async () => {
    vi.useFakeTimers();
    try {
      const { socket, handlers } = createMockSocket('user-1', 'socket-1');
      const io = createMockIO();
      handleDMVoiceEvents(io as any, socket as any);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(mockConversation as any);
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
      vi.mocked(prisma.message.create).mockResolvedValueOnce(noticeRow('Voice call started') as any);
      // capacity check: nobody yet; after the add: the caller alone, ringing
      mockRedis.hGetAll.mockResolvedValueOnce({}).mockResolvedValueOnce(inCall);
      await handlers.get('dm:voice:join')!('conv-1');
      await vi.waitFor(() => expect(prisma.message.create).toHaveBeenCalledTimes(1));
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      // the call was ended elsewhere meanwhile: the hash is empty when the timer fires
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockRedis.hGetAll).toHaveBeenLastCalledWith('dm:voice:users:conv-1');

      expect(prisma.message.create).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prisma.message.create).mock.calls[0][0]).toMatchObject({ data: { content: 'Voice call started' } });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

// ─── A removal ends only a call the remover is in ────────────────────────────
// routes/dm.ts calls endDMCallIfParticipant() after a removal that kept the
// conversation: the other person is told nothing, so their ring to the
// remover is left to end by a decline or a timeout.

describe('dmVoiceHandler — endDMCallIfParticipant', () => {
  const entry = (socketId: string) => JSON.stringify({ socketId, selfMute: false, selfDeaf: false });

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
  });

  it('no call: touches nothing', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValue({});

    expect(await endDMCallIfParticipant(io as any, 'conv-1', 'user-1', { notice: false })).toEqual([]);
    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
  });

  it("the remover's own outgoing ring ends, with no notice", async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValue({ 'user-1': entry('socket-1') });

    expect(await endDMCallIfParticipant(io as any, 'conv-1', 'user-1', { notice: false })).toEqual(['user-1']);
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
  });

  it("the other person's ring to the remover is left alone: no state removed, no event, no notice", async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValue({ 'user-2': entry('socket-2') });

    expect(await endDMCallIfParticipant(io as any, 'conv-1', 'user-1', { notice: false })).toEqual([]);
    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(io._socketsLeave).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
  });

  it('a connected call ends for both, with no notice', async () => {
    const io = createMockIO();
    mockRedis.hGetAll.mockResolvedValue({ 'user-1': entry('socket-1'), 'user-2': entry('socket-2') });

    expect(await endDMCallIfParticipant(io as any, 'conv-1', 'user-1', { notice: false })).toEqual(['user-1', 'user-2']);
    expect(io._socketsLeave).toHaveBeenCalledWith('dm:voice:conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
  });

  it("whichever of the remover's sockets is in the call (the hash is keyed by user, its socket another device's)", async () => {
    for (const calls of [{ 'user-1': entry('socket-on-phone') }, { 'user-1': entry('socket-on-laptop'), 'user-2': entry('socket-2') }]) {
      const io = createMockIO();
      mockRedis.hGetAll.mockResolvedValue(calls);
      const removed = await endDMCallIfParticipant(io as any, 'conv-1', 'user-1', { notice: false });
      expect(removed).toContain('user-1');
      expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
    }
  });
});

// ─── A conversation whose other side was deleted (NULL side) ────────────────
// The rows are constructed (an account deletion that keeps the conversation
// writes them). The participant checks compare a side with the caller
// (`null !== userId`): the remaining person passes them but is refused a call
// (the conversation is read-only), nobody passes as the deleted side.

describe('dmVoiceHandler — a conversation whose other side was deleted (NULL side)', () => {
  let socket: ReturnType<typeof createMockSocket>['socket'];
  let handlers: ReturnType<typeof createMockSocket>['handlers'];
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedis();
    const created = createMockSocket();
    socket = created.socket;
    handlers = created.handlers;
    io = createMockIO();
    handleDMVoiceEvents(io as any, socket as any);
  });

  it('dm:voice:join: nobody passes as the deleted side, and a row with both sides gone admits nobody', async () => {
    for (const sides of [{ user1Id: null, user2Id: 'user-2' }, { user1Id: 'user-2', user2Id: null }, { user1Id: null, user2Id: null }]) {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(sides as any);
      await handlers.get('dm:voice:join')!('conv-1');
    }
    expect(leaveCurrentVoiceChannel).not.toHaveBeenCalled();
    expect(socket.join).not.toHaveBeenCalled();
    expect(mockRedis.hGetAll).not.toHaveBeenCalled();
  });

  it('dm:voice:join: the remaining person is answered voice:error with the read-only sentence, before anything is left, rung or written', async () => {
    for (const sides of [{ user1Id: 'user-1', user2Id: null }, { user1Id: null, user2Id: 'user-1' }]) {
      vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce(sides as any);
      await handlers.get('dm:voice:join')!('conv-1', { selfMute: false, selfDeaf: false });
    }

    expect(socket.emit.mock.calls).toEqual([
      ['voice:error', { message: 'This conversation is read-only' }],
      ['voice:error', { message: 'This conversation is read-only' }],
    ]);
    expect(leaveCurrentVoiceChannel).not.toHaveBeenCalled();
    expect(socket.join).not.toHaveBeenCalled();
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockRedis.hGetAll).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();
    expect(mockWriteConversationMessage).not.toHaveBeenCalled();
  });

  it('dm:voice:join: a live conversation is joined as before', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ user1Id: 'user-1', user2Id: 'user-2' } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mockUser as any);
    mockRedis.hGetAll.mockResolvedValueOnce({});
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });

    await handlers.get('dm:voice:join')!('conv-1');

    expect(leaveCurrentVoiceChannel).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'user-1', { force: true });
    expect(socket.join).toHaveBeenCalledWith('dm:voice:conv-1');
  });

  it('dm:voice:decline: the deleted side never ends a call; the remaining person still can', async () => {
    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ user1Id: null, user2Id: 'user-2' } as any);
    await handlers.get('dm:voice:decline')!('conv-1');
    expect(mockRedis.hGetAll).not.toHaveBeenCalled();
    expect(io._emit).not.toHaveBeenCalled();

    vi.mocked(prisma.conversation.findUnique).mockResolvedValueOnce({ user1Id: null, user2Id: 'user-1' } as any);
    mockRedis.hGetAll.mockResolvedValueOnce({
      'user-1': JSON.stringify({ socketId: 'socket-1', selfMute: false, selfDeaf: false }),
    });
    await handlers.get('dm:voice:decline')!('conv-1');
    expect(io._emit).toHaveBeenCalledWith('dm:voice:ended', { conversationId: 'conv-1' });
  });
});
