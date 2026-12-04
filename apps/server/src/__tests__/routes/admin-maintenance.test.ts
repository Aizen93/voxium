import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

// ─── Constants ──────────────────────────────────────────────────────────────

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

function makeToken(overrides: Record<string, unknown> = {}) {
  return jwt.sign(
    { userId: 'admin-1', username: 'admin', tokenVersion: 0, ...overrides },
    JWT_SECRET,
    { algorithm: 'HS256' },
  );
}

// ─── Mocks ──────────────────────────────────────────────────────────────────

/** Both $transaction forms against this file's mock client. */
function runTransaction(arg: unknown): Promise<unknown> {
  return typeof arg === 'function'
    ? (arg as (tx: unknown) => Promise<unknown>)(prismaMock)
    : Promise.all(arg as Promise<unknown>[]);
}

const prismaMock: Record<string, any> = {
  // the platform-ban disarm (utils/webhookLifecycle.ts): holds none unless a test says so
  webhook: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  serverJoinRequest: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn().mockReturnValue({ op: 'request.deleteMany' }) },
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({}),
  },
  server: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  serverMember: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  ipRecord: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  ipBan: {
    findMany: vi.fn().mockResolvedValue([]),
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    upsert: vi.fn(),
  },
  auditLog: {
    create: vi.fn().mockResolvedValue({}),
  },
  // Array form: the ops are already in-flight promises (the model mocks
  // resolve eagerly), so Promise.all faithfully models "everything in the
  // array ran in the txn". Callback form: the callback gets this client.
  $transaction: vi.fn((arg: any) => runTransaction(arg)),
  // The account-row lock a ban transaction takes first
  // The row locks: the row is there unless a test says it is gone
  $queryRaw: vi.fn((_sql: TemplateStringsArray, id: string) => Promise.resolve([{ id }])),
  $queryRawUnsafe: vi.fn().mockResolvedValue([]),
};

vi.mock('../../utils/prisma', () => ({
  prisma: new Proxy({} as any, {
    get(_target, prop) {
      return prismaMock[prop as string];
    },
  }),
}));

// Socket.IO
const mockEmit = vi.fn();
const mockTo = vi.fn(() => ({ emit: mockEmit }));
const mockFetchSockets = vi.fn().mockResolvedValue([]);
const mockDisconnectSockets = vi.fn();
const mockLocalDisconnectSockets = vi.fn();
const mockIn = vi.fn(() => ({ fetchSockets: mockFetchSockets, disconnectSockets: mockDisconnectSockets }));
const mockLocalIn = vi.fn(() => ({ disconnectSockets: mockLocalDisconnectSockets }));
vi.mock('../../websocket/socketServer', () => ({
  getIO: vi.fn(() => ({
    to: mockTo,
    in: mockIn,
    local: { in: mockLocalIn },
  })),
}));

// Rate limiters
vi.mock('../../middleware/rateLimiter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/rateLimiter')>();
  const passthrough = (_req: any, _res: any, next: () => void) => next();
  // The real normalizeIp: the ip-ban tests below are about the write side
  // agreeing with the read side, and a stub would make that vacuous.
  return { rateLimitAdmin: passthrough, normalizeIp: actual.normalizeIp };
});

// Redis
vi.mock('../../utils/redis', () => ({
  getOnlineUsers: vi.fn().mockResolvedValue([]),
}));

// Voice handler
vi.mock('../../websocket/voiceHandler', () => ({
  cleanupServerVoice: vi.fn(),
  getVoiceMediaCounts: vi.fn().mockReturnValue({ producers: 0, consumers: 0 }),
  getTransportCountsByChannel: vi.fn().mockReturnValue({}),
  getActiveVoiceChannelCount: vi.fn().mockResolvedValue(0),
  getTotalVoiceUsers: vi.fn().mockResolvedValue(0),
  getVoiceDiagnostics: vi.fn().mockResolvedValue({}),
}));

// Voice cluster
vi.mock('../../websocket/voiceCluster', () => ({
  broadcastServerVoiceCleanup: vi.fn().mockResolvedValue(undefined),
}));

// DM voice handler
vi.mock('../../websocket/dmVoiceHandler', () => ({
  getActiveDMCallCount: vi.fn().mockResolvedValue(0),
  getTotalDMVoiceUsers: vi.fn().mockResolvedValue(0),
}));

// mediasoup manager
vi.mock('../../mediasoup/mediasoupManager', () => ({
  getSfuStats: vi.fn().mockReturnValue({ workers: [], totalTransports: 0 }),
}));

// Server limits
vi.mock('../../utils/serverLimits', () => ({
  getGlobalLimits: vi.fn().mockResolvedValue({}),
}));

// Sanitize
vi.mock('../../utils/sanitize', () => ({
  sanitizeText: vi.fn((s: string) => s),
}));

// Member broadcast
const mockBroadcastMemberLeft = vi.fn().mockResolvedValue(undefined);
const mockEmitToModerators = vi.fn();
vi.mock('../../utils/moderatorAudience', () => ({ emitToModerators: (...a: any[]) => mockEmitToModerators(...a) }));
vi.mock('../../utils/memberBroadcast', () => ({
  broadcastMemberJoined: vi.fn().mockResolvedValue(undefined),
  broadcastMemberLeft: (...args: any[]) => mockBroadcastMemberLeft(...args),
}));

// S3
vi.mock('../../utils/s3', () => ({
  VALID_S3_KEY_RE: /^[a-zA-Z0-9\/_.-]+$/,
  VALID_ATTACHMENT_KEY_RE: /^attachments\//,
  listAllS3Objects: vi.fn().mockResolvedValue([]),
  deleteFromS3: vi.fn().mockResolvedValue(undefined),
}));

// Audit log
// The fire-and-forget writer is observed; the row a ban commits with is the real shape
vi.mock('../../utils/auditLog', async (importOriginal) => ({
  auditLogData: (await importOriginal<typeof import('../../utils/auditLog')>()).auditLogData,
  logAuditEvent: vi.fn(),
}));

// Feature flags
vi.mock('../../utils/featureFlags', () => ({
  isFeatureEnabled: vi.fn().mockReturnValue(true),
}));

// Directory listing column (owner.bannedAt is one of its four inputs)
const mockRecomputeListedForOwner = vi.fn().mockResolvedValue(0);
vi.mock('../../utils/discoveryListing', () => ({
  recomputeListed: vi.fn().mockResolvedValue(true),
  recomputeListedForOwner: (...args: any[]) => mockRecomputeListedForOwner(...args),
}));

// ─── App setup ──────────────────────────────────────────────────────────────

import { adminRouter } from '../../routes/admin';
import { errorHandler } from '../../middleware/errorHandler';
import { listAllS3Objects } from '../../utils/s3';
import { logAuditEvent } from '../../utils/auditLog';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin', adminRouter);
  app.use(errorHandler);
  return app;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * users[id] → row for prisma.user.findUnique — covers both the auth
 * middleware lookup (actor) and the route's target lookup.
 */
function mockUsers(users: Record<string, { role?: string; bannedAt?: Date | null }>) {
  prismaMock.user.findUnique.mockImplementation(({ where }: any) => {
    const row = users[where.id];
    if (!row) return Promise.resolve(null);
    return Promise.resolve({
      id: where.id,
      bannedAt: null,
      tokenVersion: 0,
      emailVerified: true, termsAcceptedAt: new Date(0), privacyAcceptedAt: new Date(0),
      role: 'user',
      ...row,
    });
  });
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('POST /admin/users/:userId/ban — atomic IP bans (MED-13)', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.serverMember.findMany.mockResolvedValue([]);
    prismaMock.ipRecord.findMany.mockResolvedValue([]);
    prismaMock.ipBan.createMany.mockResolvedValue({ count: 0 });
    prismaMock.webhook.findMany.mockResolvedValue([]);
    prismaMock.webhook.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.serverJoinRequest.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.auditLog.create.mockResolvedValue({});
    prismaMock.$transaction.mockImplementation((arg: unknown) => runTransaction(arg));
    mockRecomputeListedForOwner.mockResolvedValue(0);
    mockBroadcastMemberLeft.mockResolvedValue(undefined);
    mockEmitToModerators.mockResolvedValue(undefined);
    app = createApp();
  });

  it('disarms the incoming-webhook URLs the banned account holds, in every server, and tells those servers', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    prismaMock.webhook.findMany.mockResolvedValue([{ serverId: 's-1' }, { serverId: 's-2' }]);
    prismaMock.webhook.updateMany.mockResolvedValue({ count: 3 });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });

    expect(res.status).toBe(200);
    expect(prismaMock.webhook.updateMany).toHaveBeenCalledWith({
      where: { OR: [{ lastRotatedById: 'target-1' }, { lastRotatedAt: null, createdById: 'target-1' }] },
      data: { enabled: false, creatorRemovedAt: expect.any(Date) },
    });
    expect(mockTo).toHaveBeenCalledWith('server:s-1');
    expect(mockTo).toHaveBeenCalledWith('server:s-2');
    expect(mockEmit).toHaveBeenCalledWith('webhook:changed', { serverId: 's-1' });
    expect(mockEmit).toHaveBeenCalledWith('webhook:changed', { serverId: 's-2' });
  });

  it('a banned account holding no webhook: nothing written, nothing told', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });
    expect(res.status).toBe(200);
    expect(prismaMock.webhook.updateMany).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalledWith('webhook:changed', expect.anything());
  });

  it('signs the banned account out everywhere: force:logout, then a room-filtered disconnect on this node and cluster-wide', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    const order: string[] = [];
    mockEmit.mockImplementation((ev: string) => { order.push(ev); });
    mockLocalDisconnectSockets.mockImplementation(() => { order.push('disconnect:local'); });
    mockDisconnectSockets.mockImplementation(() => { order.push('disconnect'); });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });

    expect(res.status).toBe(200);
    expect(mockTo).toHaveBeenCalledWith('user:target-1');
    expect(mockEmit).toHaveBeenCalledWith('force:logout', { reason: 'Your account has been banned' });
    expect(mockLocalIn).toHaveBeenCalledWith('user:target-1');
    expect(mockIn).toHaveBeenCalledWith('user:target-1');
    expect(mockLocalDisconnectSockets).toHaveBeenCalledWith(true);
    expect(mockDisconnectSockets).toHaveBeenCalledWith(true);
    expect(order.filter((e) => e === 'force:logout' || e.startsWith('disconnect'))).toEqual(['force:logout', 'disconnect:local', 'disconnect']);
    expect(mockFetchSockets).not.toHaveBeenCalled();
    mockEmit.mockReset();
    mockLocalDisconnectSockets.mockReset();
    mockDisconnectSockets.mockReset();
  });

  it('signs the banned account out right after the ban commits, and a fan-out that fails after it still answers 200', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    const order: string[] = [];
    prismaMock.$transaction.mockImplementation(async (arg: unknown) => {
      const results = await runTransaction(arg);
      order.push('commit');
      return results;
    });
    mockEmit.mockImplementation((ev: string) => { order.push(ev); });
    mockDisconnectSockets.mockImplementation(() => { order.push('disconnect'); });
    prismaMock.serverMember.findMany.mockResolvedValue([{ serverId: 's-1' }]);
    mockBroadcastMemberLeft.mockRejectedValueOnce(new Error('adapter gone'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'User banned' });
    expect(mockEmit).toHaveBeenCalledWith('force:logout', { reason: 'Your account has been banned' });
    expect(mockLocalDisconnectSockets).toHaveBeenCalledWith(true);
    expect(mockDisconnectSockets).toHaveBeenCalledWith(true);
    expect(order.indexOf('force:logout')).toBeGreaterThan(order.indexOf('commit'));
    expect(order.indexOf('disconnect')).toBeGreaterThan(order.indexOf('force:logout'));
    expect(consoleSpy).toHaveBeenCalledWith('[Admin] User target-1 banned, but the member:left broadcast to s-1 failed:', 'adapter gone');
    consoleSpy.mockRestore();
    mockEmit.mockReset();
    mockDisconnectSockets.mockReset();
  });

  describe('the audit row commits with the ban', () => {
    let consoleSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
      consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleSpy.mockRestore();
    });

    const ban = (body: Record<string, unknown> = { reason: 'spam' }) => request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send(body);

    it('writes the user.ban row INSIDE the ban transaction, with the counts the transaction produced', async () => {
      const order: string[] = [];
      prismaMock.$transaction.mockImplementation(async (arg: unknown) => {
        order.push('tx:start');
        const r = await runTransaction(arg);
        order.push('tx:end');
        return r;
      });
      prismaMock.auditLog.create.mockImplementation(async () => { order.push('audit'); return {}; });
      prismaMock.user.update.mockImplementation(async () => { order.push('ban'); return {}; });
      prismaMock.ipRecord.findMany.mockResolvedValue([{ ip: '1.1.1.1' }]);
      prismaMock.ipBan.createMany.mockResolvedValue({ count: 1 });
      prismaMock.webhook.findMany.mockResolvedValue([{ serverId: 's-1' }]);

      const res = await ban({ reason: 'spam', banIps: true });

      expect(res.status).toBe(200);
      expect(order).toEqual(['tx:start', 'ban', 'audit', 'tx:end']);
      expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
        data: {
          actorId: 'admin-1', action: 'user.ban', targetType: 'user', targetId: 'target-1',
          metadata: { reason: 'spam', banIps: true, ipsBanned: 1, knownIps: 1, webhooksDisarmed: 1 },
        },
      });
    });

    it('runs every write of the ban on the TRANSACTION client, with a budget a queued webhook purge cannot exhaust', async () => {
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'target-1' }]),
        webhook: { findMany: vi.fn().mockResolvedValue([{ serverId: 's-1' }]), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        user: { update: vi.fn().mockResolvedValue({}) },
        ipBan: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
        serverJoinRequest: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        auditLog: { create: vi.fn().mockResolvedValue({}) },
      };
      prismaMock.$transaction.mockImplementation((fn: (client: unknown) => Promise<unknown>) => fn(tx));
      prismaMock.ipRecord.findMany.mockResolvedValue([{ ip: '1.1.1.1' }]);

      const res = await ban({ reason: 'spam', banIps: true });

      expect(res.status).toBe(200);
      expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 60_000, maxWait: 10_000 });
      expect(tx.webhook.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'target-1' } }));
      expect(tx.ipBan.createMany).toHaveBeenCalledTimes(1);
      expect(tx.serverJoinRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'target-1' } });
      expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'user.ban', targetId: 'target-1' }) });
      // The account row FIRST, FOR NO KEY UPDATE, before any webhook row: an
      // account deletion takes that row first too, so neither waits crosswise
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      const [sql, lockedId] = tx.$queryRaw.mock.calls[0] as [TemplateStringsArray, string];
      expect(sql.join('?').replace(/\s+/g, ' ')).toBe('SELECT id FROM users WHERE id = ? FOR NO KEY UPDATE');
      expect(lockedId).toBe('target-1');
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.webhook.findMany.mock.invocationCallOrder[0]);
      expect(tx.webhook.updateMany.mock.invocationCallOrder[0]).toBeLessThan(tx.user.update.mock.invocationCallOrder[0]);
      // Nothing the ban writes went through the top-level client
      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.ipBan.createMany).not.toHaveBeenCalled();
      expect(prismaMock.serverJoinRequest.deleteMany).not.toHaveBeenCalled();
      expect(prismaMock.webhook.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
      // The one top-level webhook read is the second disarm pass, after the commit
      expect(prismaMock.webhook.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.webhook.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(tx.auditLog.create.mock.invocationCallOrder[0]);
      // ...and the disarmed server still hears about it, after the commit
      expect(mockEmit).toHaveBeenCalledWith('webhook:changed', { serverId: 's-1' });
    });

    describe('a second disarm pass after the commit', () => {
      const HELD = { OR: [{ lastRotatedById: 'target-1' }, { lastRotatedAt: null, createdById: 'target-1' }] };

      it('disarms a webhook the account created or rotated after the transaction\'s disarm, and hints its server once', async () => {
        const order: string[] = [];
        prismaMock.$transaction.mockImplementation(async (arg: unknown) => {
          const r = await runTransaction(arg);
          order.push('commit');
          return r;
        });
        // In the transaction: one held webhook, in s-1. After the commit: the
        // same one, plus one created meanwhile in s-late
        prismaMock.webhook.findMany
          .mockResolvedValueOnce([{ serverId: 's-1' }])
          .mockResolvedValueOnce([{ serverId: 's-1' }, { serverId: 's-late' }]);
        prismaMock.webhook.updateMany.mockImplementation(async () => { order.push('disarm'); return { count: 1 }; });
        mockEmit.mockImplementation((ev: string) => { order.push(ev); });

        const res = await ban();

        expect(res.status).toBe(200);
        expect(prismaMock.webhook.updateMany).toHaveBeenCalledTimes(2);
        expect(prismaMock.webhook.updateMany).toHaveBeenLastCalledWith({ where: HELD, data: { enabled: false, creatorRemovedAt: expect.any(Date) } });
        expect(order.filter((e) => e === 'disarm' || e === 'commit')).toEqual(['disarm', 'commit', 'disarm']);
        // After the sessions were revoked
        expect(order.lastIndexOf('disarm')).toBeGreaterThan(order.indexOf('force:logout'));
        const hints = mockEmit.mock.calls.filter(([ev]: [string]) => ev === 'webhook:changed').map(([, p]: [string, { serverId: string }]) => p.serverId);
        expect(hints.sort()).toEqual(['s-1', 's-late']);
        mockEmit.mockReset();
      });

      it('a second pass that fails is logged and the ban still answers 200', async () => {
        prismaMock.webhook.findMany
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(new Error('db gone'));

        const res = await ban();

        expect(res.status).toBe(200);
        expect(consoleSpy).toHaveBeenCalledWith('[Admin] User target-1 banned, but the second webhook disarm failed:', 'db gone');
      });
    });

    it('an account deleted between the read and the lock answers 404 like an unknown one, and writes nothing', async () => {
      // The lock finds no row: the deletion committed first
      prismaMock.$queryRaw.mockResolvedValueOnce([]);

      const res = await ban();

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, error: 'User not found' });
      expect(prismaMock.user.update).not.toHaveBeenCalled();
      expect(prismaMock.webhook.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
      expect(mockEmit).not.toHaveBeenCalledWith('force:logout', expect.anything());
    });

    it('writes no audit row and signs nobody out when the transaction fails (no ban)', async () => {
      prismaMock.$transaction.mockRejectedValueOnce(new Error('db gone'));

      const res = await ban();

      expect(res.status).toBe(500);
      expect(mockEmit).not.toHaveBeenCalledWith('force:logout', expect.anything());
      expect(mockRecomputeListedForOwner).not.toHaveBeenCalled();
    });

    it.each([
      ['the directory recompute', () => mockRecomputeListedForOwner.mockRejectedValueOnce(new Error('step failed'))],
      ['the membership read', () => prismaMock.serverMember.findMany.mockRejectedValueOnce(new Error('step failed'))],
      ['the join-request withdrawal notice to s-9', () => {
        prismaMock.serverJoinRequest.findMany.mockResolvedValueOnce([{ serverId: 's-9' }]);
        mockEmitToModerators.mockRejectedValueOnce(new Error('step failed'));
      }],
    ])('a rejecting step after the commit (%s) is logged, the others still run, and the ban answers 200', async (step, arrange) => {
      prismaMock.serverMember.findMany.mockResolvedValue([{ serverId: 's-1' }]);
      arrange();

      const res = await ban();

      expect(res.status).toBe(200);
      expect(prismaMock.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'user.ban' }) }));
      expect(mockEmit).toHaveBeenCalledWith('force:logout', { reason: 'Your account has been banned' });
      expect(consoleSpy).toHaveBeenCalledWith(`[Admin] User target-1 banned, but ${step} failed:`, 'step failed');
      if (step !== 'the membership read') expect(mockBroadcastMemberLeft).toHaveBeenCalledWith('target-1', 's-1');
    });

    it('a webhook:changed hint that throws still lets the rest of the fan-out run', async () => {
      prismaMock.webhook.findMany.mockResolvedValue([{ serverId: 's-1' }]);
      prismaMock.serverMember.findMany.mockResolvedValue([{ serverId: 's-2' }]);
      mockEmit.mockImplementation((ev: string) => { if (ev === 'webhook:changed') throw new Error('adapter gone'); });

      const res = await ban();

      expect(res.status).toBe(200);
      expect(mockBroadcastMemberLeft).toHaveBeenCalledWith('target-1', 's-2');
      expect(consoleSpy).toHaveBeenCalledWith('[Admin] User target-1 banned, but the webhook:changed hint to s-1 failed:', 'adapter gone');
      mockEmit.mockReset();
    });
  });

  it('signs nobody out when the ban transaction fails', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    prismaMock.$transaction.mockRejectedValueOnce(new Error('db gone'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });

    expect(res.status).toBe(500);
    expect(mockEmit).not.toHaveBeenCalledWith('force:logout', expect.anything());
    expect(mockDisconnectSockets).not.toHaveBeenCalled();
    expect(mockLocalDisconnectSockets).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('banIps=true bans account + all known IPs in ONE transaction', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    prismaMock.ipRecord.findMany.mockResolvedValue([{ ip: '1.1.1.1' }, { ip: '2.2.2.2' }]);
    prismaMock.ipBan.createMany.mockResolvedValue({ count: 2 });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam', banIps: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // ipsBanned in the message comes from createMany's { count }
    expect(res.body.message).toContain('2 IP(s)');

    // Exactly one transaction: the statements below all ran on its client
    // (the mock hands the callback this file's client)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(typeof prismaMock.$transaction.mock.calls[0][0]).toBe('function');
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'target-1' },
      data: expect.objectContaining({
        bannedAt: expect.any(Date),
        banReason: 'spam',
        tokenVersion: { increment: 1 },
      }),
    });
    expect(prismaMock.ipBan.createMany).toHaveBeenCalledWith({
      data: [
        { ip: '1.1.1.1', reason: 'spam', bannedBy: 'admin-1' },
        { ip: '2.2.2.2', reason: 'spam', bannedBy: 'admin-1' },
      ],
      skipDuplicates: true,
    });
  });

  it('withdraws the banned account\'s pending join requests in the ban transaction and tells each server\'s moderators', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    prismaMock.serverJoinRequest.findMany.mockResolvedValueOnce([{ serverId: 's-9' }]);
    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });
    expect(res.status).toBe(200);
    expect(prismaMock.serverJoinRequest.findMany).toHaveBeenCalledWith({ where: { userId: 'target-1', status: 'pending' }, select: { serverId: true } });
    expect(prismaMock.serverJoinRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: 'target-1' } });
    // Inside the ban transaction: the delete ran while the callback did
    const txOrder = vi.mocked(prismaMock.$transaction).mock.invocationCallOrder[0];
    expect(prismaMock.serverJoinRequest.deleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(txOrder);
    expect(prismaMock.serverJoinRequest.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.auditLog.create.mock.invocationCallOrder[0]);
    expect(mockEmitToModerators).toHaveBeenCalledWith('s-9', 'server:join_request_resolved', { serverId: 's-9', userId: 'target-1', outcome: 'cancelled' });
  });

  it('hides every server the banned user owns from the directory, after the ban committed', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user' } });
    const order: string[] = [];
    prismaMock.$transaction.mockImplementation(async (arg: unknown) => { order.push('txn'); return runTransaction(arg); });
    mockRecomputeListedForOwner.mockImplementation(async () => { order.push('recompute'); return 2; });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ reason: 'spam' });

    expect(res.status).toBe(200);
    expect(mockRecomputeListedForOwner).toHaveBeenCalledWith('target-1');
    expect(order).toEqual(['txn', 'recompute']);
  });

  it('does not touch the directory when the ban is refused', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'superadmin' } });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/ban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(403);
    expect(mockRecomputeListedForOwner).not.toHaveBeenCalled();
  });
});

describe('POST /admin/users/:userId/unban — shared-IP-aware release (MED-13)', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.ipBan.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.$transaction.mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops));
    app = createApp();
  });

  function mockUnbanTarget() {
    mockUsers({
      'admin-1': { role: 'admin' },
      'target-1': { role: 'user', bannedAt: new Date('2026-01-01T00:00:00Z') },
    });
  }

  it('releases only IPs not shared with another banned user, inside the transaction', async () => {
    mockUnbanTarget();
    // 1st call: the target's known IPs. 2nd call (has ip: { in }): IPs shared
    // with OTHER banned users → 2.2.2.2 must stay banned.
    prismaMock.ipRecord.findMany.mockImplementation(({ where }: any) => {
      if (where.ip) return Promise.resolve([{ ip: '2.2.2.2' }]);
      return Promise.resolve([{ ip: '1.1.1.1' }, { ip: '2.2.2.2' }]);
    });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // The shared-IP resolution query filters by the target's IPs in ONE query
    expect(prismaMock.ipRecord.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.ipRecord.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({
        ip: { in: ['1.1.1.1', '2.2.2.2'] },
        userId: { not: 'target-1' },
      }),
    }));

    // Only the unshared IP is released
    expect(prismaMock.ipBan.deleteMany).toHaveBeenCalledWith({
      where: { ip: { in: ['1.1.1.1'] } },
    });

    // Unban + IP release happen in one transaction (user.update + deleteMany)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const txnOps = prismaMock.$transaction.mock.calls[0][0];
    expect(Array.isArray(txnOps)).toBe(true);
    expect(txnOps).toHaveLength(2);
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'target-1' },
      data: { bannedAt: null, banReason: null },
    });
  });

  it('when ALL IPs are shared with other banned users, no deleteMany but the unban still runs', async () => {
    mockUnbanTarget();
    prismaMock.ipRecord.findMany.mockImplementation(({ where }: any) => {
      if (where.ip) return Promise.resolve([{ ip: '1.1.1.1' }, { ip: '2.2.2.2' }]);
      return Promise.resolve([{ ip: '1.1.1.1' }, { ip: '2.2.2.2' }]);
    });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(200);
    expect(prismaMock.ipBan.deleteMany).not.toHaveBeenCalled();

    // The transaction still runs the user update alone
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const txnOps = prismaMock.$transaction.mock.calls[0][0];
    expect(txnOps).toHaveLength(1);
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'target-1' },
      data: { bannedAt: null, banReason: null },
    });
  });

  it('brings the unbanned user\'s eligible servers back to the directory, after the unban committed', async () => {
    mockUnbanTarget();
    prismaMock.ipRecord.findMany.mockResolvedValue([]);
    const order: string[] = [];
    prismaMock.$transaction.mockImplementation(async (ops: Promise<unknown>[]) => { order.push('txn'); return Promise.all(ops); });
    mockRecomputeListedForOwner.mockImplementation(async () => { order.push('recompute'); return 1; });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(200);
    expect(mockRecomputeListedForOwner).toHaveBeenCalledWith('target-1');
    expect(order).toEqual(['txn', 'recompute']);
  });

  it('does not touch the directory when the user is not banned (400)', async () => {
    mockUsers({ 'admin-1': { role: 'admin' }, 'target-1': { role: 'user', bannedAt: null } });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(400);
    expect(mockRecomputeListedForOwner).not.toHaveBeenCalled();
  });

  it('runs the batch with the long budget: an account deletion of the same account holds its row through the cascade', async () => {
    mockUnbanTarget();
    prismaMock.ipRecord.findMany.mockResolvedValue([]);

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(200);
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Array), { timeout: 60_000, maxWait: 10_000 });
  });

  it('an account deleted between the read and the batch answers 404 User, recomputes nothing and audits nothing', async () => {
    mockUnbanTarget();
    prismaMock.ipRecord.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockRejectedValueOnce(Object.assign(
      new Error('An operation failed because it depends on one or more records that were required but not found. No record was found for an update.'),
      { code: 'P2025', meta: { modelName: 'User', cause: 'No record was found for an update.' } },
    ));

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({});

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('User not found');
    expect(mockRecomputeListedForOwner).not.toHaveBeenCalled();
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled();
  });

  it('any other failure of the batch is not turned into a not-found', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUnbanTarget();
    prismaMock.ipRecord.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockRejectedValueOnce(new Error('db gone'));
    try {
      const res = await request(app)
        .post('/api/v1/admin/users/target-1/unban')
        .set('Authorization', `Bearer ${makeToken()}`)
        .send({});

      expect(res.status).toBe(500);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('admin exports page by position (MED-12)', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
  });

  const idOf = (i: number) => `r${String(i).padStart(5, '0')}`;

  /**
   * Answers `where.id.gt` like PostgreSQL and, like Prisma 7, answers NOTHING
   * for a `cursor` naming a row that is gone. `afterFirst` runs once the
   * first page was served.
   */
  function answer(rows: any[], afterFirst?: () => void) {
    let calls = 0;
    return (args: any) => {
      calls++;
      let found = rows.filter((r) => !args.where?.bannedAt || r.bannedAt);
      if (args.cursor) {
        const at = found.findIndex((r) => r.id === args.cursor.id);
        found = at < 0 ? [] : found.slice(at + (args.skip ?? 0));
      }
      const gt = args.where?.id?.gt;
      if (gt !== undefined) found = found.filter((r) => r.id > gt);
      const page = found.slice(0, args.take);
      if (calls === 1) afterFirst?.();
      return Promise.resolve(page);
    };
  }

  const table = (n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) => ({ id: idOf(i), username: `user${i}`, ...extra }));

  const exportCases: Array<{ path: string; model: string; extra: Record<string, unknown>; where: Record<string, unknown> }> = [
    { path: 'users', model: 'user', extra: {}, where: {} },
    { path: 'servers', model: 'server', extra: { owner: { username: 'o' }, _count: { members: 0, channels: 0 } }, where: {} },
    { path: 'bans', model: 'user', extra: { bannedAt: new Date(0) }, where: { bannedAt: { not: null } } },
    { path: 'ip-bans', model: 'ipBan', extra: { creator: { username: 'a' } }, where: {} },
  ];

  it.each(exportCases)('pages /export/$path by id and sends no cursor', async ({ path, model, extra, where }) => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    prismaMock[model].findMany.mockImplementation(answer(table(1003, extra)));

    const res = await request(app)
      .get(`/api/v1/admin/export/${path}`)
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1003);
    const calls = prismaMock[model].findMany.mock.calls.map((c: any[]) => c[0]);
    expect(calls).toHaveLength(2);
    // its own filter on every page, the position only from the second
    expect(calls[0].where ?? {}).toEqual(where);
    expect(calls[1].where).toEqual({ ...where, id: { gt: idOf(999) } });
    for (const c of calls) {
      expect(c).not.toHaveProperty('cursor');
      expect(c).not.toHaveProperty('skip');
      expect(c).toMatchObject({ orderBy: { id: 'asc' }, take: 1000 });
    }
  });

  it('keeps the rows after a page boundary whose row was deleted meanwhile', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    const rows = table(1003);
    prismaMock.user.findMany.mockImplementation(answer(rows, () => rows.splice(999, 1)));

    const res = await request(app)
      .get('/api/v1/admin/export/users')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1003);
    expect(res.body.data.map((r: any) => r.id).slice(-3)).toEqual([idOf(1000), idOf(1001), idOf(1002)]);
  });

  it('answers one short page with one request', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    prismaMock.user.findMany.mockImplementation(answer(table(3)));

    const res = await request(app)
      .get('/api/v1/admin/export/users')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.body.data).toHaveLength(3);
    expect(prismaMock.user.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('GET /admin/top-servers — subquery aggregation (MED-12)', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
  });

  it('returns plain Numbers and aggregates via GROUP BY subqueries, not COUNT(DISTINCT) over a cartesian join', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    prismaMock.$queryRawUnsafe.mockResolvedValue([
      { id: 's1', name: 'Big Server', message_count: 5n, member_count: 3n },
    ]);

    const res = await request(app)
      .get('/api/v1/admin/top-servers')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { id: 's1', name: 'Big Server', messageCount: 5, memberCount: 3 },
    ]);
    expect(typeof res.body.data[0].messageCount).toBe('number');
    expect(typeof res.body.data[0].memberCount).toBe('number');

    // Regression guard: messages aggregated per server in a subquery — the old
    // double LEFT JOIN + COUNT(DISTINCT) produced a cartesian rowset
    const sql = prismaMock.$queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain('GROUP BY c.server_id');
    expect(sql).not.toContain('COUNT(DISTINCT');
  });
});

// NOTE: this route has a 60-second in-module cache (topUploadersCache) that
// persists across tests in this file — every test past the first moves the
// clock beyond that TTL first, so no hit asserts against a cached response.
describe('GET /admin/storage/top-uploaders — SQL aggregation + top-N name resolution (MED-12)', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
  });

  it('aggregates attachments in two grouped queries and resolves names for only the top entities', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    prismaMock.$queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql.includes('m.author_id')) {
        return Promise.resolve([{ entity_id: 'u1', file_count: 2n, total_size: 100n }]);
      }
      return Promise.resolve([{ entity_id: 'srv1', file_count: 1n, total_size: 50n }]);
    });
    prismaMock.user.findMany.mockResolvedValue([{ id: 'u1', username: 'alice' }]);
    prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', name: 'My Server' }]);

    const res = await request(app)
      .get('/api/v1/admin/storage/top-uploaders')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);

    // Two grouped queries: per-user rows + per-server rows
    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledTimes(2);

    // Names are looked up for ONLY the ranked top entities' ids
    expect(prismaMock.user.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['u1'] } },
    }));
    expect(prismaMock.server.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.server.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['srv1'] } },
    }));

    // Sorted by totalSize desc, names resolved, bigints converted to Numbers
    expect(res.body.data).toEqual([
      { entityId: 'u1', type: 'user', fileCount: 2, totalSize: 100, entityName: 'alice' },
      { entityId: 'srv1', type: 'server', fileCount: 1, totalSize: 50, entityName: 'My Server' },
    ]);
    expect(typeof res.body.data[0].fileCount).toBe('number');
    expect(typeof res.body.data[0].totalSize).toBe('number');
  });
});

describe('GET /admin/storage/top-uploaders — avatar and icon keys', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    // Past the cache the previous describe filled
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    app = createApp();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attributes uploaded AND adopted avatar/icon keys to their owner, merged with the attachment totals', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    vi.mocked(listAllS3Objects).mockResolvedValueOnce([
      // An uploaded key: {id}-{ts}.webp
      { key: 'avatars/cuser1-1700000000000.webp', size: 10, lastModified: new Date() },
      // An adopted copy: {id}-{ts}-{12 hex}.webp
      { key: 'avatars/cuser1-1700000000001-0123456789ab.webp', size: 20, lastModified: new Date() },
      { key: 'server-icons/csrv1-1700000000002-abcdef012345.webp', size: 30, lastModified: new Date() },
      // No owner id before a dash: skipped
      { key: 'avatars/-1700000000003.webp', size: 999, lastModified: new Date() },
      { key: 'avatars/nodash.webp', size: 999, lastModified: new Date() },
      // Attachments come from the database, never from the listing
      { key: 'attachments/ch-c1/1700000000004-a.pdf', size: 999, lastModified: new Date() },
    ] as never);
    prismaMock.$queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql.includes('m.author_id')) {
        return Promise.resolve([{ entity_id: 'cuser1', file_count: 2n, total_size: 100n }]);
      }
      return Promise.resolve([{ entity_id: 'csrv1', file_count: 1n, total_size: 50n }]);
    });
    prismaMock.user.findMany.mockResolvedValue([{ id: 'cuser1', username: 'alice' }]);
    prismaMock.server.findMany.mockResolvedValue([{ id: 'csrv1', name: 'My Space' }]);

    const res = await request(app)
      .get('/api/v1/admin/storage/top-uploaders')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(prismaMock.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['cuser1'] } },
    }));
    expect(prismaMock.server.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['csrv1'] } },
    }));
    // One entry per owner, nothing left over as a 'Deleted' entity
    expect(res.body.data).toEqual([
      { entityId: 'cuser1', type: 'user', fileCount: 4, totalSize: 130, entityName: 'alice' },
      { entityId: 'csrv1', type: 'server', fileCount: 2, totalSize: 80, entityName: 'My Space' },
    ]);
  });
});

// ─── POST /admin/ip-bans — the write side must agree with every reader ───────

describe('POST /admin/ip-bans — stores the canonical address form', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.ipBan.upsert.mockImplementation(({ create }: any) =>
      Promise.resolve({ id: 'ban-1', ...create, createdAt: new Date() }));
    app = createApp();
  });

  // Every reader — login, register, the socket handshake — looks the ban up
  // by normalizeIp() of the caller's address against an exact-match unique
  // column. A row stored in the operator's spelling was a ban nothing hit.
  it.each([
    ['2001:DB8::1', '2001:db8::1'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['2001:db8:0:0:0:0:0:1', '2001:db8::1'],
    ['fe80::1%eth0', 'fe80::1'],
    ['  203.0.113.9  ', '203.0.113.9'],
  ])('%s is stored as %s', async (typed, stored) => {
    mockUsers({ 'admin-1': { role: 'admin' } });

    const res = await request(app)
      .post('/api/v1/admin/ip-bans')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ ip: typed, reason: 'abuse' });

    expect(res.status).toBe(201);
    expect(prismaMock.ipBan.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { ip: stored },
      create: expect.objectContaining({ ip: stored }),
    }));
    expect(res.body.data.ip).toBe(stored);
  });

  it('re-banning an address in another spelling updates the existing row instead of 500ing on the unique index', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    prismaMock.ipBan.upsert.mockResolvedValue({ id: 'ban-existing', ip: '2001:db8::1', reason: 'again', createdAt: new Date() });

    const res = await request(app)
      .post('/api/v1/admin/ip-bans')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ ip: '2001:DB8:0:0:0:0:0:1', reason: 'again' });

    expect(res.status).toBe(201);
    expect(prismaMock.ipBan.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { ip: '2001:db8::1' },
      update: expect.objectContaining({ reason: 'again' }),
    }));
  });

  it('still rejects something that is not an address', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });

    const res = await request(app)
      .post('/api/v1/admin/ip-bans')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ ip: 'not-an-ip' });

    expect(res.status).toBe(400);
    expect(prismaMock.ipBan.upsert).not.toHaveBeenCalled();
  });
});

describe('POST /admin/users/:userId/unban — the ban hierarchy applies to the lift too', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.ipBan.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.ipRecord.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops));
    app = createApp();
  });

  it('an admin cannot unban another admin (the ban was a superadmin\'s to place, so it is theirs to lift)', async () => {
    mockUsers({
      'admin-1': { role: 'admin' },
      'target-1': { role: 'admin', bannedAt: new Date('2026-01-01T00:00:00Z') },
    });

    const res = await request(app)
      .post('/api/v1/admin/users/target-1/unban')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain('super admins');
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });
});

describe('GET /admin/storage/files — a failing object store is logged by name and status', () => {
  it('answers 500 and logs the described failure, never the store message', async () => {
    mockUsers({ 'admin-1': { role: 'admin' } });
    const app = createApp();
    vi.mocked(listAllS3Objects).mockRejectedValueOnce(
      Object.assign(new Error('connect ECONNREFUSED store.example:9000 bucket private-bucket'), { name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } }),
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app).get('/api/v1/admin/storage/files').set('Authorization', `Bearer ${makeToken()}`);

      expect(res.status).toBe(500);
      const logged = errorSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('The object store call failed (ServiceUnavailable, HTTP 503)');
      expect(logged).not.toContain('store.example');
      expect(logged).not.toContain('private-bucket');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
