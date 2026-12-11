import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// ─── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('../../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user-1', username: 'alice', role: 'user', tokenVersion: 0, emailVerified: true };
    next();
  },
  requireVerifiedEmail: (_req: any, _res: any, next: any) => next(),
  requireConsent: (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../../middleware/rateLimiter', () => {
  const passthrough = (_req: any, _res: any, next: any) => next();
  return {
    rateLimitReport: passthrough,
  };
});

const mockEmit = vi.fn();
const mockTo = vi.fn().mockReturnValue({ emit: mockEmit });
vi.mock('../../websocket/socketServer', () => ({
  getIO: vi.fn(() => ({ to: mockTo })),
}));

vi.mock('../../utils/prisma', () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    server: { findUnique: vi.fn() },
    report: { findFirst: vi.fn(), create: vi.fn(), count: vi.fn().mockResolvedValue(0) },
    serverMember: { findUnique: vi.fn() },
    channelMember: { findUnique: vi.fn() },
    message: { findUnique: vi.fn() },
    // the DM check reads the conversation view (utils/conversationVisibility.ts)
    conversation: { findUnique: vi.fn() },
  },
}));

// A channel's message is reported only by someone who can view the channel:
// the route asks the permission calculator, which is what these tests answer
// for (its own rules have their own suite).
vi.mock('../../utils/permissionCalculator', () => ({
  hasChannelPermission: vi.fn(),
}));

import { Permissions } from '@voxium/shared';
import { prisma } from '../../utils/prisma';
import { hasChannelPermission } from '../../utils/permissionCalculator';
import { reportsRouter } from '../../routes/reports';
import { errorHandler } from '../../middleware/errorHandler';

// ─── App setup ──────────────────────────────────────────────────────────────

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/reports', reportsRouter);
  app.use(errorHandler);
  return app;
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('Report Routes — input validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 400 when reportedUserId is missing', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({ type: 'user', reason: 'Spam user doing spam things' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/reportedUserId/i);
  });

  it('returns 400 when reportedUserId is not a string', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({ type: 'user', reportedUserId: 12345, reason: 'Spam user doing spam things' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/reportedUserId/i);
  });

  it('returns 400 when messageId is not a string for message reports, before any statement is given the value', async () => {
    // a number, a filter-shaped object, an array, an empty string, none at all
    for (const messageId of [99999, { not: 'x' }, ['msg-1'], '', undefined, null]) {
      const res = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-2', messageId, reason: 'Offensive message content here' });

      expect(res.status, JSON.stringify(messageId)).toBe(400);
      expect(res.body.error).toBe('messageId is required for message reports');
    }
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.report.findFirst).not.toHaveBeenCalled();
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
  });

  it('returns 400 with invalid report type', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({ type: 'invalid', reportedUserId: 'user-2', reason: 'Some reason text here' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid report type/i);
  });
});

describe('Report Routes — E2E message reports', () => {
  const baseDMMessage = {
    id: 'msg-1',
    content: 'server-side content',
    encrypted: false,
    channelId: null,
    conversationId: 'conv-1',
    authorId: 'user-2',
    createdAt: new Date('2026-11-11T10:00:00.000Z'),
    channel: null,
  };
  const conversationView = (reads: unknown[] = [], sides = { user1Id: 'user-1', user2Id: 'user-2' }) => ({ id: 'conv-1', ...sides, reads });

  function mockHappyPath(message: Record<string, unknown>) {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-2', username: 'bob' } as any);
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.message.findUnique).mockResolvedValue(message as any);
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView() as any);
    vi.mocked(prisma.report.create).mockResolvedValue({ id: 'report-1' } as any);
  }

  // ── A DM message the reporter cleared from their own history (#47) ─────

  describe('the reporter\'s floor', () => {
    const floor = new Date('2026-11-10T10:00:00.000Z');

    it('a message at or below it answers like a missing message, and no report is filed', async () => {
      for (const createdAt of [new Date('2026-11-09T10:00:00.000Z'), floor]) {
        mockHappyPath({ ...baseDMMessage, createdAt });
        vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView([{ userId: 'user-1', hiddenAt: null, clearedAt: floor }]) as any);
        const res = await request(createApp())
          .post('/api/v1/reports')
          .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('Message not found');
      }
      expect(prisma.report.create).not.toHaveBeenCalled();
      expect((vi.mocked(prisma.message.findUnique).mock.calls[0][0] as any).select.createdAt).toBe(true);
    });

    it('a message above it is reported as before; the other person\'s floor changes nothing for the reporter', async () => {
      mockHappyPath(baseDMMessage);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView([
        { userId: 'user-1', hiddenAt: null, clearedAt: floor },
        { userId: 'user-2', hiddenAt: null, clearedAt: new Date('2026-11-12T00:00:00.000Z') },
      ]) as any);

      const res = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });

      expect(res.status).toBe(201);
    });

    it('a reporter who is not a participant (a NULL side admits nobody) is answered like a missing message', async () => {
      mockHappyPath(baseDMMessage);
      vi.mocked(prisma.message.findUnique).mockResolvedValueOnce(null as any);
      const missing = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });
      expect(missing.status).toBe(404);

      for (const sides of [{ user1Id: 'user-3', user2Id: 'user-2' }, { user1Id: null as any, user2Id: 'user-2' }]) {
        mockHappyPath(baseDMMessage);
        vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView([], sides) as any);
        const res = await request(createApp())
          .post('/api/v1/reports')
          .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });
        expect(res.status).toBe(404);
        expect(res.body).toEqual(missing.body);
        expect(res.body.error).toBe('Message not found');
      }
      expect(prisma.report.create).not.toHaveBeenCalled();
    });

    it('a conversation that no longer exists answers the same, and so does a wrong author named by someone outside it', async () => {
      mockHappyPath(baseDMMessage);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(null as any);
      const gone = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });
      expect(gone.status).toBe(404);
      expect(gone.body.error).toBe('Message not found');

      // the author is 'user-2': someone outside the conversation who names
      // another account learns nothing about who wrote the message
      mockHappyPath(baseDMMessage);
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-9', username: 'zed' } as any);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView([], { user1Id: 'user-3', user2Id: 'user-2' }) as any);
      const outsider = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-9', messageId: 'msg-1', reason: 'Harassment in this DM' });
      expect(outsider.status).toBe(404);
      expect(outsider.body).toEqual(gone.body);
      expect(prisma.report.create).not.toHaveBeenCalled();
    });

    it('a participant who names the wrong author of a message at or below their floor gets the missing message, not the author answer', async () => {
      mockHappyPath({ ...baseDMMessage, createdAt: floor });
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-9', username: 'zed' } as any);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView([{ userId: 'user-1', hiddenAt: null, clearedAt: floor }]) as any);

      const res = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-9', messageId: 'msg-1', reason: 'Harassment in this DM' });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Message not found');
    });

    it('a pending report of theirs on a message they cleared is not answered: the missing message, and the look never runs', async () => {
      mockHappyPath({ ...baseDMMessage, createdAt: floor });
      vi.mocked(prisma.report.findFirst).mockResolvedValue({ id: 'rep-1' } as any);
      vi.mocked(prisma.conversation.findUnique).mockResolvedValue(conversationView([{ userId: 'user-1', hiddenAt: null, clearedAt: floor }]) as any);

      const res = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Message not found');
      expect(prisma.report.findFirst).not.toHaveBeenCalled();
    });

    it('a conversation read that fails is the 500 it is, never the answer of a missing message', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockHappyPath(baseDMMessage);
      vi.mocked(prisma.conversation.findUnique).mockRejectedValue(new Error('connection lost'));
      try {
        const res = await request(createApp())
          .post('/api/v1/reports')
          .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });

        expect(res.status).toBe(500);
        expect(res.body.error).not.toBe('Message not found');
        expect(prisma.report.create).not.toHaveBeenCalled();
      } finally {
        errSpy.mockRestore();
      }
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.count).mockResolvedValue(0);
  });

  it('copies server content for plaintext messages (contentSource=server)', async () => {
    mockHappyPath(baseDMMessage);

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });

    expect(res.status).toBe(201);
    expect(prisma.report.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ messageContent: 'server-side content', contentSource: 'server' }),
      })
    );
  });

  it('uses reporter-provided plaintext for encrypted messages (contentSource=reporter)', async () => {
    mockHappyPath({ ...baseDMMessage, encrypted: true, content: '{"v":1,"e":"olm1","t":1,"b":"QWJj"}' });

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({
        type: 'message',
        reportedUserId: 'user-2',
        messageId: 'msg-1',
        reason: 'Harassment in this DM',
        reportedContent: 'the decrypted text I saw',
      });

    expect(res.status).toBe(201);
    expect(prisma.report.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ messageContent: 'the decrypted text I saw', contentSource: 'reporter' }),
      })
    );
    // the ciphertext itself must never be copied into the report
    const created = vi.mocked(prisma.report.create).mock.calls[0][0] as any;
    expect(created.data.messageContent).not.toContain('olm1');
  });

  it('stores null content for encrypted messages when the reporter provides none', async () => {
    mockHappyPath({ ...baseDMMessage, encrypted: true, content: '{"v":1,"e":"olm1","t":1,"b":"QWJj"}' });

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: 'Harassment in this DM' });

    expect(res.status).toBe(201);
    expect(prisma.report.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ messageContent: null, contentSource: 'reporter' }),
      })
    );
  });

  it('rejects oversized reporter-provided content', async () => {
    mockHappyPath({ ...baseDMMessage, encrypted: true });

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({
        type: 'message',
        reportedUserId: 'user-2',
        messageId: 'msg-1',
        reason: 'Harassment in this DM',
        reportedContent: 'x'.repeat(4001),
      });

    expect(res.status).toBe(400);
    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  // ── SECURE channel messages ────────────────────────────────────────────

  const baseSecureMessage = {
    id: 'msg-9',
    content: '{"v":1,"e":"megolm1","sid":"c2Vzcw","b":"QWJj"}',
    encrypted: true,
    channelId: 'sec-1',
    conversationId: null,
    authorId: 'user-2',
    channel: { serverId: 'srv-1', secure: true },
  };

  // Messages in a secure channel cannot be reported, by anyone: the content
  // is not the server's to read, so the only "evidence" would be text the
  // reporter typed. The members deal with each other; a member who wants the
  // channel gone copies its id from the context menu and hands it to a server
  // admin, whose lever is delete-by-id in server settings.
  it('a secure-channel MEMBER cannot report — answered like a nonexistent message', async () => {
    mockHappyPath(baseSecureMessage);
    vi.mocked(prisma.channelMember.findUnique).mockResolvedValue({ userId: 'user-1' } as any);

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({
        type: 'message',
        reportedUserId: 'user-2',
        messageId: 'msg-9',
        reason: 'Harassment in this channel',
        reportedContent: 'the decrypted offending text',
      });

    expect(res.status).toBe(404);
    expect(prisma.report.create).not.toHaveBeenCalled();
    // Refused BEFORE any membership or permission lookup: the answer — and its
    // cost — is the same for a member, a non-member, and a message that does
    // not exist
    expect(prisma.channelMember.findUnique).not.toHaveBeenCalled();
    expect(prisma.serverMember.findUnique).not.toHaveBeenCalled();
    expect(hasChannelPermission).not.toHaveBeenCalled();
  });

  it('a server member who is NOT a channel member gets 404 — not an oracle', async () => {
    mockHappyPath(baseSecureMessage);
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    vi.mocked(prisma.channelMember.findUnique).mockResolvedValue(null);

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/reports')
      .send({
        type: 'message',
        reportedUserId: 'user-2',
        messageId: 'msg-9',
        reason: 'Fishing for secure channels',
      });

    expect(res.status).toBe(404);
    expect(prisma.report.create).not.toHaveBeenCalled();
  });
});

// ─── A channel's message is reported only by someone who can view it ───────
// The rule: a message its reporter cannot see answers exactly like a message
// that does not exist, and nothing else about it is answered first (who wrote
// it). In a channel that is VIEW_CHANNEL there, which a member of the space
// can lack and nobody outside the space holds.

describe('Report Routes — only a message its reporter can see', () => {
  const REASON = 'Harassing other members in the channel';
  const MESSAGE = {
    id: 'msg-1', content: 'hi', encrypted: false, channelId: 'ch-1', conversationId: null, authorId: 'user-2',
    createdAt: new Date('2026-11-11T10:00:00.000Z'), channel: { serverId: 'srv-1', secure: false },
  };
  const send = (reportedUserId = 'user-2') => request(createApp())
    .post('/api/v1/reports')
    .send({ type: 'message', reportedUserId, messageId: 'msg-1', reason: REASON });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.count).mockResolvedValue(1 as any);
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.report.create).mockResolvedValue({ id: 'report-1' } as any);
    vi.mocked(prisma.user.findUnique).mockImplementation((async ({ where }: any) => ({ id: where.id, username: `name-of-${where.id}` })) as any);
    vi.mocked(prisma.message.findUnique).mockResolvedValue(MESSAGE as any);
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('asks for VIEW_CHANNEL in the message\'s own channel and space, for the reporter', async () => {
    const res = await send();

    expect(res.status).toBe(201);
    expect(hasChannelPermission).toHaveBeenCalledTimes(1);
    expect(hasChannelPermission).toHaveBeenCalledWith('user-1', 'ch-1', 'srv-1', Permissions.VIEW_CHANNEL);
    expect(prisma.report.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ messageId: 'msg-1', channelId: 'ch-1', serverId: 'srv-1', messageContent: 'hi', contentSource: 'server' }),
    });
  });

  it('a reporter who cannot view the channel gets the answer of a missing message, word for word, and no report is filed', async () => {
    vi.mocked(prisma.message.findUnique).mockResolvedValueOnce(null as any);
    const missing = await send();
    expect(missing.status).toBe(404);
    expect(hasChannelPermission).not.toHaveBeenCalled();

    vi.mocked(hasChannelPermission).mockResolvedValue(false);
    const unseen = await send();

    expect(unseen.status).toBe(404);
    expect(unseen.body).toEqual(missing.body);
    expect(unseen.body.error).toBe('Message not found');
    expect(prisma.report.create).not.toHaveBeenCalled();
    expect(prisma.report.count).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('who wrote a message is answered only to someone who can see it', async () => {
    // the author is 'user-2'; the report names 'user-9'
    vi.mocked(hasChannelPermission).mockResolvedValue(false);
    const unseen = await send('user-9');
    expect(unseen.status).toBe(404);
    expect(unseen.body.error).toBe('Message not found');

    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    const seen = await send('user-9');
    expect(seen.status).toBe(400);
    expect(seen.body.error).toBe('Reported user does not match message author');

    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('whether a report of theirs is pending is answered only to someone who can see the message', async () => {
    const DUPLICATE = 'You already have a pending report against this target';
    vi.mocked(prisma.report.findFirst).mockResolvedValue({ id: 'rep-1' } as any);

    // a reporter who has since lost the view: the missing message, and the look never runs
    vi.mocked(hasChannelPermission).mockResolvedValue(false);
    const unseen = await send();
    expect(unseen.status).toBe(404);
    expect(unseen.body.error).toBe('Message not found');
    expect(prisma.report.findFirst).not.toHaveBeenCalled();

    // one who sees it: the look, by reporter, account, message and pending
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    const seen = await send();
    expect(seen.status).toBe(400);
    expect(seen.body.error).toBe(DUPLICATE);
    expect(prisma.report.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.report.findFirst).toHaveBeenCalledWith({
      where: { reporterId: 'user-1', reportedUserId: 'user-2', messageId: 'msg-1', status: 'pending' },
      select: { id: true },
    });

    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('the pending look comes after the author comparison: a wrong author is answered first', async () => {
    vi.mocked(prisma.report.findFirst).mockResolvedValue({ id: 'rep-1' } as any);

    const res = await send('user-9');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Reported user does not match message author');
    expect(prisma.report.findFirst).not.toHaveBeenCalled();
  });

  it('a user report still looks for its own pending report first, by reporter and account', async () => {
    vi.mocked(prisma.report.findFirst).mockResolvedValue({ id: 'rep-1' } as any);

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('You already have a pending report against this target');
    expect(prisma.report.findFirst).toHaveBeenCalledWith({
      where: { reporterId: 'user-1', reportedUserId: 'user-2', status: 'pending', type: 'user' },
      select: { id: true },
    });
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('a row that belongs to no channel and no conversation is nobody\'s to report', async () => {
    for (const row of [
      { ...MESSAGE, channelId: null, channel: null },
      { ...MESSAGE, channelId: 'ch-1', channel: null },
    ]) {
      vi.mocked(prisma.message.findUnique).mockResolvedValue(row as any);
      const res = await send();
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Message not found');
    }
    expect(hasChannelPermission).not.toHaveBeenCalled();
    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('a permission read that fails is the 500 it is, never the answer of a missing message', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(hasChannelPermission).mockRejectedValue(new Error('connection lost'));
    try {
      const res = await send();

      expect(res.status).toBe(500);
      expect(res.body.error).not.toBe('Message not found');
      expect(prisma.report.create).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

// ─── Webhook-posted messages (no user author) ───────────────────────────────

describe('Report Routes — webhook-posted messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.count).mockResolvedValue(0);
  });

  it('a webhook message (authorId null) cannot be pinned on a user: 400, no report written', async () => {
    // The row as the route selects it, plus the webhook columns a webhook row
    // carries: authorId is NULL, so no reportedUserId can ever match it.
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-2' } as any);
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.message.findUnique).mockResolvedValue({
      id: 'msg-wh',
      content: 'Build #42 passed',
      encrypted: false,
      channelId: 'ch-1',
      conversationId: null,
      authorId: null,
      webhookId: 'wh1',
      webhookName: 'CI',
      channel: { serverId: 'srv-1', secure: false },
    } as any);
    vi.mocked(hasChannelPermission).mockResolvedValue(true);

    const res = await request(createApp())
      .post('/api/v1/reports')
      .send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-wh', reason: 'Spam from this integration' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: 'Reported user does not match message author' });
    expect(prisma.message.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'msg-wh' } }));
    expect(prisma.report.create).not.toHaveBeenCalled();
  });
});

// ─── A deleted account's placeholder row in a kept conversation (#131) ─────

describe('Report Routes — a placeholder row of a deleted account', () => {
  const placeholder = {
    id: 'msg-p', content: '', encrypted: false, channelId: null, conversationId: 'conv-1',
    authorId: null, createdAt: new Date('2026-11-11T10:00:00.000Z'), channel: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.count).mockResolvedValue(0);
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.message.findUnique).mockResolvedValue(placeholder as any);
    vi.mocked(prisma.conversation.findUnique).mockResolvedValue({ id: 'conv-1', user1Id: 'user-1', user2Id: null, reads: [] } as any);
  });

  it("names the placeholder id or the deleted account's old id: no such account, 404 User, no report", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
    for (const reportedUserId of ['deleted:conv-1', 'user-2']) {
      const res = await request(createApp())
        .post('/api/v1/reports')
        .send({ type: 'message', reportedUserId, messageId: 'msg-p', reason: 'Harassment in this DM' });
      expect(res.status, reportedUserId).toBe(404);
      expect(res.body.error).toBe('User not found');
    }
    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('pinned on a live account: the row has no author, 400 author mismatch, no report', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-3' } as any);

    const res = await request(createApp())
      .post('/api/v1/reports')
      .send({ type: 'message', reportedUserId: 'user-3', messageId: 'msg-p', reason: 'Harassment in this DM' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Reported user does not match message author');
    expect(prisma.report.create).not.toHaveBeenCalled();
  });
});

// ─── Server reports (directory listings) ────────────────────────────────────

describe('Report Routes — type: server', () => {
  const REASON = 'This listing is spam and misleading';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.report.create).mockResolvedValue({} as any);
    vi.mocked(prisma.report.count).mockResolvedValue(1 as any);
  });

  it('requires serverId (and not reportedUserId — the owner is resolved from the listing)', async () => {
    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'server', reason: REASON });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/serverId/);
  });

  it('answers a hidden server exactly like a nonexistent one, before any report lookup', async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValueOnce(null as any);
    const missing = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'zzz', reason: REASON });
    vi.mocked(prisma.server.findUnique).mockResolvedValueOnce({ id: 'srv-1', name: 'S', description: 'd', ownerId: 'owner-1', discoveryListed: false } as any);
    const hidden = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });
    expect(missing.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
    expect(prisma.report.findFirst).not.toHaveBeenCalled();
    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('refuses the owner reporting their own server', async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'S', description: null, ownerId: 'user-1', discoveryListed: true } as any);
    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/own server/);
  });

  it('dedupes on (reporter, server, pending)', async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'S', description: null, ownerId: 'owner-1', discoveryListed: true } as any);
    vi.mocked(prisma.report.findFirst).mockResolvedValue({ id: 'rep-1' } as any);
    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });
    expect(res.status).toBe(400);
    expect(prisma.report.findFirst).toHaveBeenCalledWith({
      where: { reporterId: 'user-1', serverId: 'srv-1', type: 'server', status: 'pending' },
      select: { id: true },
    });
    expect(prisma.report.create).not.toHaveBeenCalled();
  });

  it('files the report against the owner with the name + description snapshot (contentSource server) and notifies admins', async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'Shady Lounge', description: 'Totally legit', ownerId: 'owner-1', discoveryListed: true, owner: { username: 'shady-owner' } } as any);

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });

    expect(res.status).toBe(201);
    expect(prisma.report.create).toHaveBeenCalledWith({
      data: {
        type: 'server',
        reason: REASON,
        reporterId: 'user-1',
        reportedUserId: 'owner-1',
        reportedUsername: 'shady-owner',
        messageId: null,
        messageContent: 'Shady Lounge\n\nTotally legit',
        contentSource: 'server',
        channelId: null,
        conversationId: null,
        serverId: 'srv-1',
      },
    });
    expect(mockTo).toHaveBeenCalledWith('admin:reports');
    expect(mockEmit).toHaveBeenCalledWith('report:new', { total: 1 });
  });

  it('a server without a description snapshots the name alone', async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'Quiet', description: null, ownerId: 'owner-1', discoveryListed: true, owner: { username: 'quiet-owner' } } as any);
    await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });
    expect(prisma.report.create).toHaveBeenCalledWith({ data: expect.objectContaining({ messageContent: 'Quiet' }) });
  });
});

// ─── Two identical reports at once ──────────────────────────────────────────
//
// The look for a pending report and the insert are two statements: two
// identical reports sent together both pass the look. The database refuses
// the second insert (the partial unique indexes of migration
// 20261111150000_reports_one_pending_per_target), and its unique violation
// must get the look's own answer, never a 500.

describe('Report Routes — the duplicate the look cannot see', () => {
  const REASON = 'Harassing other members in the channel';
  const DUPLICATE = 'You already have a pending report against this target';
  /** A unique violation as the pg adapter reports it (shape printed from a real one): the index named in `meta`. */
  const p2002 = (index: string) => Object.assign(new Error(`Unique constraint failed on the constraint: \`${index}\``), {
    code: 'P2002',
    meta: {
      modelName: 'Report',
      driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode: '23505', kind: 'UniqueConstraintViolation', constraint: { index }, table: 'reports' } },
    },
  });

  /** Two requests at once: both pass the look, the database admits the first insert and refuses the second. */
  function databaseAdmitsOne(index: string) {
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    let inserted = 0;
    vi.mocked(prisma.report.create).mockImplementation((async () => {
      inserted += 1;
      if (inserted > 1) throw p2002(index);
      return {};
    }) as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.count).mockResolvedValue(1 as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-2' } as any);
  });

  it('two identical USER reports at once: one is filed, the other gets the existing 400', async () => {
    databaseAdmitsOne('reports_pending_user_key');
    const send = () => request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });

    const [a, b] = await Promise.all([send(), send()]);

    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect((a.status === 400 ? a : b).body.error).toBe(DUPLICATE);
    expect(prisma.report.findFirst).toHaveBeenCalledTimes(2);
    // admins hear about the one report filed, not about the refusal
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  it('two identical MESSAGE reports at once: one is filed, the other gets the existing 400', async () => {
    databaseAdmitsOne('reports_pending_message_key');
    vi.mocked(prisma.message.findUnique).mockResolvedValue({
      id: 'msg-1', content: 'hi', encrypted: false, channelId: 'ch-1', conversationId: null, authorId: 'user-2',
      channel: { serverId: 'srv-1', secure: false },
    } as any);
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
    const send = () => request(createApp()).post('/api/v1/reports').send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: REASON });

    const [a, b] = await Promise.all([send(), send()]);

    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect((a.status === 400 ? a : b).body.error).toBe(DUPLICATE);
  });

  it('two identical SPACE reports at once: one is filed, the other gets the existing 400', async () => {
    databaseAdmitsOne('reports_pending_server_key');
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'S', description: null, ownerId: 'owner-1', discoveryListed: true, owner: { username: 'owner' } } as any);
    const send = () => request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });

    const [a, b] = await Promise.all([send(), send()]);

    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect((a.status === 400 ? a : b).body.error).toBe(DUPLICATE);
  });

  it('a unique violation of another index (the primary key) is not a duplicate report: it surfaces as the 500 it is', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.report.create).mockRejectedValue(p2002('reports_pkey'));
    try {
      const res = await request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });

      expect(res.status).toBe(500);
      expect(res.body.error).not.toBe(DUPLICATE);
      expect(mockEmit).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('a unique violation whose meta names no index is not taken for a duplicate report either', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    // the message quotes a pending index, the meta does not: the meta decides
    vi.mocked(prisma.report.create).mockRejectedValue(Object.assign(new Error('Unique constraint failed on the constraint: `reports_pending_user_key`'), { code: 'P2002' }));
    try {
      const res = await request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });
      expect(res.status).toBe(500);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('the index named as the meta target (the form without the pg adapter) is a duplicate report too', async () => {
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.report.create).mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: 'reports_pending_server_key' } }));
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'S', description: null, ownerId: 'owner-1', discoveryListed: true, owner: { username: 'owner' } } as any);

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(DUPLICATE);
  });

  it('any other failure of the insert still answers 500', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.report.create).mockRejectedValue(Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' }));

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });

    expect(res.status).toBe(500);
    expect(mockEmit).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

// ─── A message deleted between the look and the insert ──────────────────────
// The route reads the message, then inserts the report: a delete in between
// (its author's, a moderator's, the purge of messages nobody can reach) makes
// the report's key to the message refuse the insert. The reporter gets the
// route's own answer for a message that does not exist.

describe('Report Routes — a message deleted between the look and the insert', () => {
  const REASON = 'Harassing other members in the channel';
  const MESSAGE = {
    id: 'msg-1', content: 'hi', encrypted: false, channelId: 'ch-1', conversationId: null, authorId: 'user-2',
    createdAt: new Date('2026-11-11T10:00:00.000Z'), channel: { serverId: 'srv-1', secure: false },
  };
  /** What the pg adapter throws for a refused foreign key of `reports` (the shape of the webhooks tests, copied from a real one). */
  const p2003 = (constraint: string) => Object.assign(new Error(`Foreign key constraint violated on the constraint: \`${constraint}\``), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2003',
    meta: {
      modelName: 'Report',
      driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode: '23503', kind: 'ForeignKeyConstraintViolation', constraint: { index: constraint } } },
    },
  });
  const send = () => request(createApp()).post('/api/v1/reports').send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: REASON });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.count).mockResolvedValue(1 as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-2', username: 'bob' } as any);
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.message.findUnique).mockResolvedValue(MESSAGE as any);
    vi.mocked(hasChannelPermission).mockResolvedValue(true);
  });

  it('the report\'s key to the message refused: the answer of a missing message, word for word, and nothing announced', async () => {
    vi.mocked(prisma.message.findUnique).mockResolvedValueOnce(null as any);
    const missing = await send();
    expect(prisma.report.create).not.toHaveBeenCalled();

    vi.mocked(prisma.report.create).mockRejectedValueOnce(p2003('reports_message_id_fkey'));
    const raced = await send();

    expect(raced.status).toBe(404);
    expect(raced.status).toBe(missing.status);
    expect(raced.body).toEqual(missing.body);
    expect(raced.body.error).toBe('Message not found');
    expect(prisma.report.count).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('the same refusal named only in the error\'s message is answered the same', async () => {
    vi.mocked(prisma.report.create).mockRejectedValueOnce(Object.assign(new Error('Foreign key constraint violated on the constraint: `reports_message_id_fkey`'), { code: 'P2003' }));

    const res = await send();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Message not found');
  });

  it('another key refused (the reported account deleted meanwhile) surfaces as the 500 it is', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(prisma.report.create).mockRejectedValueOnce(p2003('reports_reported_user_id_fkey'));
      const res = await send();

      expect(res.status).toBe(500);
      expect(res.body.error).not.toBe('Message not found');
      expect(mockEmit).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('the pending-report unique violation of a message report is still the duplicate answer', async () => {
    vi.mocked(prisma.report.create).mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { driverAdapterError: { cause: { originalCode: '23505', kind: 'UniqueConstraintViolation', constraint: { index: 'reports_pending_message_key' } } } },
    }));

    const res = await send();

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('You already have a pending report against this target');
  });
});

// ─── The reported username, kept on the report (#48) ────────────────────────
// A report outlives the account it concerns once that account is deleted,
// and is then shown by the username written here when it is filed.

describe('Report Routes — the reported username is written at filing', () => {
  const REASON = 'Harassing other members in the channel';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.report.findFirst).mockResolvedValue(null as any);
    vi.mocked(prisma.report.create).mockResolvedValue({} as any);
    vi.mocked(prisma.report.count).mockResolvedValue(1 as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-2', username: 'bob' } as any);
  });

  it('a user report: the account the look found names it', async () => {
    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });

    expect(res.status).toBe(201);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'user-2' }, select: { id: true, username: true } });
    expect(prisma.report.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reportedUserId: 'user-2', reportedUsername: 'bob' }) });
  });

  it('a message report: the author the look found names it', async () => {
    vi.mocked(prisma.message.findUnique).mockResolvedValue({
      id: 'msg-1', content: 'hi', encrypted: false, channelId: 'ch-1', conversationId: null, authorId: 'user-2',
      createdAt: new Date('2026-11-11T10:00:00.000Z'), channel: { serverId: 'srv-1', secure: false },
    } as any);
    vi.mocked(hasChannelPermission).mockResolvedValue(true);

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'message', reportedUserId: 'user-2', messageId: 'msg-1', reason: REASON });

    expect(res.status).toBe(201);
    expect(prisma.report.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reportedUserId: 'user-2', reportedUsername: 'bob', messageId: 'msg-1' }) });
  });

  it("a space report: the space's owner, read with the listing in the same statement", async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: 'srv-1', name: 'S', description: null, ownerId: 'owner-1', discoveryListed: true, owner: { username: 'the-owner' } } as any);

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'server', serverId: 'srv-1', reason: REASON });

    expect(res.status).toBe(201);
    expect(vi.mocked(prisma.server.findUnique).mock.calls[0][0]).toMatchObject({ select: { ownerId: true, owner: { select: { username: true } } } });
    expect(prisma.report.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reportedUserId: 'owner-1', reportedUsername: 'the-owner' }) });
  });

  it('an account deleted before the look keeps its 404, and nothing is filed', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null as any);

    const res = await request(createApp()).post('/api/v1/reports').send({ type: 'user', reportedUserId: 'user-2', reason: REASON });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('User not found');
    expect(prisma.report.create).not.toHaveBeenCalled();
  });
});
