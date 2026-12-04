import { Router, type Request, type Response, type NextFunction } from 'express';
import net from 'net';
import { authenticate } from '../middleware/auth';
import { requireAdmin, requireSuperAdmin } from '../middleware/requireSuperAdmin';
import { rateLimitAdmin, normalizeIp, getAllRateLimits, clearUserRateLimits, updateRateLimit, resetRateLimit } from '../middleware/rateLimiter';
import { getAllFeatureFlags, updateFeatureFlag, resetFeatureFlag } from '../utils/featureFlags';
import { syncChannelVisibilityRooms } from '../utils/channelVisibilityRooms';
import { prisma } from '../utils/prisma';
import { deleteUserAccount } from '../utils/accountDeletion';
import { revokeUserSessions } from '../utils/sessionRevocation';
import { broadcastProfileUpdate } from '../utils/profileBroadcast';
import { getOnlineUsers } from '../utils/redis';
import { getIO } from '../websocket/socketServer';
import { getVoiceMediaCounts, getTransportCountsByChannel, getActiveVoiceChannelCount, getTotalVoiceUsers, getVoiceDiagnostics } from '../websocket/voiceHandler';
import { deleteServerAndAnnounce } from '../utils/serverDeletion';
import { collectAttachmentKeys, deleteAttachmentBlobs } from '../utils/attachmentBlobs';
import { reportExpiries } from '../utils/reportRetention';
import { readConversationAudience, viewersRoom } from '../utils/conversationAudience';
import { getActiveDMCallCount, getTotalDMVoiceUsers } from '../websocket/dmVoiceHandler';
import { getSfuStats } from '../mediasoup/mediasoupManager';
import { getGlobalLimits } from '../utils/serverLimits';
import { sanitizeText } from '../utils/sanitize';
import { broadcastMemberJoined, broadcastMemberLeft } from '../utils/memberBroadcast';
import { emitToModerators } from '../utils/moderatorAudience';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, prismaErrorCode } from '../utils/errors';
import { LOCK_WAIT_TRANSACTION_OPTIONS, retryOnTransactionConflict } from '../utils/transactionRetry';
import { waitForHeirRows } from '../utils/heirRows';
import { lockAccountRows } from '../utils/accountRowLocks';
import { listAllS3Objects, deleteFromS3, VALID_S3_KEY_RE, VALID_ATTACHMENT_KEY_RE } from '../utils/s3';
import { runOrphanCleanup, runScheduledOrphanCleanup } from '../utils/orphanCleanup';
import { runRegistrationHygieneLocked, getHygieneHistory, UNVERIFIED_ACCOUNT_TTL_DAYS } from '../utils/registrationHygiene';
import type { StorageStats, StorageFile, StorageTopUploader, MemberRole, AuditLogEntry, Announcement, AnnouncementType, AnnouncementScope, AnnouncementLegalDoc, SupportMessageData, ServerJoinMode, Server, AdminWebhook } from '@voxium/shared';
import { WS_EVENTS, LIMITS, ANNOUNCEMENT_LEGAL_DOCS, isAnnouncementLegalDoc } from '@voxium/shared';
import { logAuditEvent, auditLogData } from '../utils/auditLog';
import { recomputeListed, recomputeListedForOwner } from '../utils/discoveryListing';
import { bumpDiscoveryPageCache } from '../utils/discoveryPageCache';
import { serverSelect } from '../utils/serverSelect';
import {
  webhookSelect, toWebhook, isPurgeRequested, emitWebhookChanged, deleteWebhookWithPurge, emitWebhookDeletion, disarmWebhookRowsHeldBy,
} from '../utils/webhookLifecycle';
import { describeCaughtError, describeCaughtErrorWithStack, storeCall } from '../utils/loggableError';
import { JOBS, jobDefinition, runJobByHand } from '../utils/jobs';
import { listAdminJobs, readJobRunsPage, writeJobMode, isJobMode, jobAsWritten, JOB_RUNS_PAGE_DEFAULT, JOB_RUNS_PAGE_MAX } from '../utils/jobStore';

export const adminRouter = Router();

adminRouter.use(authenticate, requireAdmin, rateLimitAdmin);

/** Force-logout and disconnect a user across all nodes. */
function forceLogoutUser(userId: string, reason: string): void {
  revokeUserSessions(userId, { forceLogoutReason: reason });
}

/**
 * Both ban transactions (the ban route, a report resolved with a ban). Right
 * after the account row they disarm the webhook rows the account holds, and a
 * delete-with-purge holds such a row under its own 60 s budget
 * (utils/webhookLifecycle.ts): the 5 s default would fail a ban queued
 * behind it, where the ban used to commit and disarm afterwards.
 */
const BAN_TRANSACTION_OPTIONS = { timeout: 60_000, maxWait: 10_000 };

// lockAccountRows (utils/accountRowLocks.ts): the account rows FIRST, in
// sorted order, before anything a ban or a report resolution writes.

/** A step after a committed ban failed: logged, never thrown (the ban holds). */
function logBanFanOutFailure(userId: string, step: string, err: unknown): void {
  console.error(`[Admin] User ${userId} banned, but ${step} failed:`, describeCaughtError(err));
}

/**
 * What a committed platform ban tells everyone else, shared by the ban route
 * and a report resolved with a ban. Called after the ban's transaction (the
 * ban, the disarmed webhook rows, the withdrawn join requests and the audit
 * row all committed) and after the sessions were revoked. Best effort, each
 * step on its own: one that throws is logged, the next still runs, and none
 * of them can fail the request.
 */
async function announceCommittedBan(
  userId: string,
  disarmedServerIds: string[],
  withdrawnRequests: { serverId: string }[],
): Promise<void> {
  // A banned owner's servers leave the directory (owner.bannedAt is one of
  // the listing column's inputs)
  try {
    await recomputeListedForOwner(userId);
  } catch (err) {
    logBanFanOutFailure(userId, 'the directory recompute', err);
  }

  // A second disarm pass, now that the ban has committed and the sessions are
  // revoked: a webhook the account created or rotated after the transaction's
  // disarm statement (its request had passed authentication before the ban),
  // or a rotate that waited on a disarmed row and cleared its mark on commit,
  // is held again and the first pass could not see it
  let lateServerIds: string[] = [];
  try {
    lateServerIds = await disarmWebhookRowsHeldBy(prisma, userId);
  } catch (err) {
    logBanFanOutFailure(userId, 'the second webhook disarm', err);
  }

  // The servers whose webhooks were disarmed refetch their Integrations tab
  for (const serverId of new Set([...disarmedServerIds, ...lateServerIds])) {
    try {
      emitWebhookChanged(serverId);
    } catch (err) {
      logBanFanOutFailure(userId, `the webhook:changed hint to ${serverId}`, err);
    }
  }

  for (const { serverId } of withdrawnRequests) {
    try {
      await emitToModerators(serverId, WS_EVENTS.SERVER_JOIN_REQUEST_RESOLVED, { serverId, userId, outcome: 'cancelled' });
    } catch (err) {
      logBanFanOutFailure(userId, `the join-request withdrawal notice to ${serverId}`, err);
    }
  }

  // Every server's member list and rooms drop the banned account
  let memberships: { serverId: string }[] = [];
  try {
    memberships = await prisma.serverMember.findMany({ where: { userId }, select: { serverId: true } });
  } catch (err) {
    logBanFanOutFailure(userId, 'the membership read', err);
  }
  for (const { serverId } of memberships) {
    try {
      await broadcastMemberLeft(userId, serverId);
    } catch (err) {
      logBanFanOutFailure(userId, `the member:left broadcast to ${serverId}`, err);
    }
  }
}

// ─── Dashboard Stats ────────────────────────────────────────────────────────


// Registration abuse triage (anti-bot Phase 4): the numbers that make a bot
// wave visible — volume over two windows, the unverified backlog, and which
// registration IPs are pulling the average up. All queries are bounded
// (counts + a groupBy take:10) per the admin-analytics rules.
// ─── Registration hygiene sweep ─────────────────────────────────────────────
// The unverified-account TTL runs itself nightly at 04:30. These two make it
// observable and operable: before, the only evidence it had ever run was a log
// line that only appeared when it deleted something, and there was no way to
// run it on demand.

adminRouter.get('/registration/hygiene', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [{ lastRun, history }, pending] = await Promise.all([
      getHygieneHistory(),
      // What the NEXT run would take, so the panel can show the backlog
      // without an operator having to trigger a dry run to find out.
      prisma.user.count({
        where: {
          emailVerified: false,
          createdAt: { lt: new Date(Date.now() - UNVERIFIED_ACCOUNT_TTL_DAYS * 24 * 60 * 60 * 1000) },
          role: 'user',
          ownedServers: { none: {} },
        },
      }),
    ]);
    res.json({
      success: true,
      data: { lastRun, history, pendingDeletions: pending, ttlDays: UNVERIFIED_ACCOUNT_TTL_DAYS },
    });
  } catch (err) {
    next(err);
  }
});

// requireAdmin, not superadmin: this cannot delete anything the nightly job
// would not delete by itself a few hours later. `?dryRun=1` reports without
// touching a row.
adminRouter.post('/registration/hygiene', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
    // A run that deletes goes through the job registry like a scheduled one
    // (refused while the job is switched off, recorded); a dry run deletes
    // nothing, so an operator can always look
    const actor = { trigger: 'manual', actorId: req.user!.userId } as const;
    const result = dryRun
      ? await runRegistrationHygieneLocked({ ...actor, dryRun })
      : await runJobByHand('registration-hygiene', (run) => runRegistrationHygieneLocked({ ...actor, run }));

    if ('skipped' in result) {
      // A sweep is already running — on this node or a peer. Saying so is more
      // use than silently reporting zero deletions.
      res.status(409).json({ success: false, error: 'A hygiene sweep is already running. Try again shortly.' });
      return;
    }

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/registration-stats', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [lastHour, last24h, unverifiedTotal, topRegisterIps, topDomains] = await Promise.all([
      prisma.user.count({ where: { createdAt: { gte: hourAgo } } }),
      prisma.user.count({ where: { createdAt: { gte: dayAgo } } }),
      prisma.user.count({ where: { emailVerified: false } }),
      // Addresses that REGISTERED accounts this week: the record's kind is
      // fixed at first sight, and the account's creation date says when.
      // (`lastSeenAt` is refreshed by every login, so filtering on it counted
      // returning accounts instead — useless for anti-bot triage.)
      prisma.ipRecord.groupBy({
        by: ['ip'],
        where: { kind: 'register', user: { createdAt: { gte: weekAgo } } },
        _count: { ip: true },
        orderBy: { _count: { ip: 'desc' } },
        take: 10,
      }),
      // Domain is derived, not stored, so raw SQL — bounded by LIMIT, and the
      // only parameter is a server-computed Date (no user input reaches it)
      prisma.$queryRaw<Array<{ domain: string; registrations: bigint }>>`
        SELECT split_part(email, '@', 2) AS domain, COUNT(*) AS registrations
        FROM users WHERE created_at >= ${weekAgo}
        GROUP BY domain ORDER BY registrations DESC LIMIT 10`,
    ]);

    res.json({
      success: true,
      data: {
        lastHour,
        last24h,
        unverifiedTotal,
        topRegisterIps: topRegisterIps.map((r) => ({ ip: r.ip, registrations: r._count.ip })),
        // bigint from raw SQL does not survive JSON.stringify
        topDomains: topDomains.map((r) => ({ domain: r.domain, registrations: Number(r.registrations) })),
      },
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/stats', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [totalUsers, totalServers, totalMessages, bannedUsers, onlineUserIds, pendingReports, openTickets, totalConversations, totalFriendships] = await Promise.all([
      prisma.user.count(),
      prisma.server.count(),
      prisma.message.count(),
      prisma.user.count({ where: { bannedAt: { not: null } } }),
      getOnlineUsers(),
      prisma.report.count({ where: { status: 'pending' } }),
      prisma.supportTicket.count({ where: { status: { in: ['open', 'claimed'] } } }),
      prisma.conversation.count(),
      prisma.friendship.count({ where: { status: 'accepted' } }),
    ]);

    res.json({
      success: true,
      data: { totalUsers, totalServers, totalMessages, onlineUsers: onlineUserIds.length, bannedUsers, pendingReports, openTickets, totalConversations, totalFriendships },
    });
  } catch (err) {
    next(err);
  }
});

// ─── SFU Stats ─────────────────────────────────────────────────────────────

adminRouter.get('/stats/sfu', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const channelTransports = getTransportCountsByChannel();
    const [sfuStats, mediaCounts] = await Promise.all([
      getSfuStats(channelTransports),
      Promise.resolve(getVoiceMediaCounts()),
    ]);

    res.json({
      success: true,
      data: {
        ...sfuStats,
        totalTransports: mediaCounts.transports,
        totalProducers: mediaCounts.producers,
        totalConsumers: mediaCounts.consumers,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Voice Diagnostics (for testing optimizations) ────────────────────────

adminRouter.get('/stats/voice-diag', (_req: Request, res: Response) => {
  res.json({ success: true, data: getVoiceDiagnostics() });
});

// ─── Live Metrics ─────────────────────────────────────────────────────────

adminRouter.get('/stats/live', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    const [onlineUserIds, messagesLastHour, dmCalls, dmVoiceUsers, voiceChannels, voiceUsers] = await Promise.all([
      getOnlineUsers(),
      prisma.message.count({ where: { createdAt: { gte: oneHourAgo } } }),
      getActiveDMCallCount(),
      getTotalDMVoiceUsers(),
      getActiveVoiceChannelCount(),
      getTotalVoiceUsers(),
    ]);

    res.json({
      success: true,
      data: {
        onlineUsers: onlineUserIds.length,
        voiceChannels,
        voiceUsers,
        dmCalls,
        dmVoiceUsers,
        messagesLastHour,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Geo Stats ─────────────────────────────────────────────────────────────

adminRouter.get('/stats/geo', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await prisma.ipRecord.groupBy({
      by: ['countryCode', 'country'],
      where: { countryCode: { not: null } },
      _count: { userId: true },
    });

    const data = rows
      .filter((r) => r.countryCode)
      .map((r) => ({
        countryCode: r.countryCode!,
        country: r.country || r.countryCode!,
        count: r._count.userId,
      }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// ─── User Management ────────────────────────────────────────────────────────

adminRouter.get('/users', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const search = (req.query.search as string)?.trim() || '';
    const filter = (req.query.filter as string) || 'all';
    const sort = (req.query.sort as string) || 'newest';

    const where: Record<string, unknown> = {};
    if (search) {
      where.OR = [
        { username: { contains: search, mode: 'insensitive' } },
        { displayName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (filter === 'banned') where.bannedAt = { not: null };
    else if (filter === 'admin') where.role = { in: ['admin', 'superadmin'] };

    let onlineIds: string[] | null = null;
    if (filter === 'online') {
      onlineIds = await getOnlineUsers();
      where.id = { in: onlineIds };
    }

    const orderBy: Record<string, string> =
      sort === 'oldest' ? { createdAt: 'asc' } :
      sort === 'username' ? { username: 'asc' } :
      { createdAt: 'desc' };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true, username: true, displayName: true, email: true, avatarUrl: true,
          role: true, status: true, isSupporter: true, supporterTier: true, bannedAt: true, banReason: true, createdAt: true,
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    res.json({
      success: true,
      data: users,
      total,
      page,
      limit,
      hasMore: page * limit < total,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/users/:userId', async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.userId },
      select: {
        id: true, username: true, displayName: true, email: true, avatarUrl: true,
        bio: true, role: true, status: true, isSupporter: true, supporterTier: true, bannedAt: true, banReason: true, createdAt: true,
        emailVerified: true, emailVerifiedAt: true,
        ipRecords: { select: { ip: true, kind: true, country: true, lastSeenAt: true }, orderBy: { lastSeenAt: 'desc' } },
        _count: { select: { messages: true, memberships: true, ownedServers: true } },
      },
    });

    if (!user) throw new NotFoundError('User');

    res.json({ success: true, data: user });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/users/:userId/owned-servers', async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.userId },
      select: { id: true },
    });
    if (!user) throw new NotFoundError('User');

    const servers = await prisma.server.findMany({
      where: { ownerId: user.id },
      select: {
        id: true,
        name: true,
        iconUrl: true,
        // Directory state (server discovery): what this owner shows the
        // world, and whether it is currently in Explore
        description: true, tags: true, discoverable: true, discoveryListed: true, joinMode: true,
        featuredAt: true, discoveryBlockedAt: true, invitesLocked: true,
        owner: { select: { bannedAt: true } },
        _count: { select: { members: true } },
        members: {
          where: { userId: { not: user.id } },
          select: {
            userId: true,
            role: true,
            user: { select: { username: true, displayName: true } },
          },
          orderBy: [{ role: 'asc' }, { user: { username: 'asc' } }],
          take: 50,
        },
      },
    });

    const data = servers.map((s) => ({
      id: s.id,
      name: s.name,
      iconUrl: s.iconUrl,
      memberCount: s._count.members,
      description: s.description,
      tags: s.tags,
      discoverable: s.discoverable,
      discoveryListed: s.discoveryListed,
      joinMode: s.joinMode,
      featuredAt: s.featuredAt,
      discoveryBlockedAt: s.discoveryBlockedAt,
      invitesLocked: s.invitesLocked,
      ownerBannedAt: s.owner.bannedAt,
      members: s.members.map((m) => ({
        userId: m.userId,
        username: m.user.username,
        displayName: m.user.displayName,
        role: m.role,
      })),
    }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/users/:userId/ban', async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const { userId: targetId } = req.params;
    const { reason, banIps } = req.body;

    // Self-protection
    if (targetId === req.user!.userId) throw new ForbiddenError('Cannot ban yourself');

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, role: true },
    });
    if (!target) throw new NotFoundError('User');
    if (target.role === 'superadmin') throw new ForbiddenError('Cannot ban a super admin');
    if (target.role === 'admin' && req.user!.role !== 'superadmin') throw new ForbiddenError('Only super admins can ban other admins');

    const sanitizedReason = reason ? sanitizeText(reason) : null;

    const ipRecords = banIps
      ? await prisma.ipRecord.findMany({ where: { userId: targetId }, select: { ip: true } })
      : [];

    // A banned account's pending join requests go with the ban: approving
    // one later would admit an account that cannot sign in. Read first so
    // the moderators of each server can be told after the commit.
    const pendingRequests = await prisma.serverJoinRequest.findMany({
      where: { userId: targetId, status: 'pending' },
      select: { serverId: true },
    });

    // ONE transaction holds everything the ban is (MED-13: a half-banned
    // state is worse than none): the webhook URLs the account holds disarmed,
    // the account banned and its tokens invalidated, its known IPs banned, its
    // join requests withdrawn, and the audit row. The audit row commits with
    // the ban, so no later step's failure can leave a ban nobody recorded.
    const { ipsBanned, disarmedServerIds } = await prisma.$transaction(async (tx) => {
      // The account row FIRST (lockAccountRows): an account deletion takes it
      // first too, then reaches the webhooks and reports through its foreign
      // keys, so taking the webhook rows before it formed a cycle
      // An account deleted since the read above locks nothing: the same 404
      // as an unknown id, never the 500 its update's P2025 used to answer
      const locked = await lockAccountRows(tx, [{ id: targetId, mode: 'update' }]);
      if (!locked.has(targetId)) throw new NotFoundError('User');
      const disarmed = await disarmWebhookRowsHeldBy(tx, targetId);
      await tx.user.update({
        where: { id: targetId },
        data: {
          bannedAt: new Date(),
          banReason: sanitizedReason,
          tokenVersion: { increment: 1 }, // Invalidate all tokens
        },
      });
      const ipBanResult = await tx.ipBan.createMany({
        data: ipRecords.map((r) => ({ ip: r.ip, reason: sanitizedReason, bannedBy: req.user!.userId })),
        skipDuplicates: true, // already-banned IPs are fine
      });
      await tx.serverJoinRequest.deleteMany({ where: { userId: targetId } });
      await tx.auditLog.create({
        data: auditLogData({
          actorId: req.user!.userId,
          action: 'user.ban',
          targetType: 'user',
          targetId,
          // knownIps distinguishes "user had no IPs" from "all IPs already banned"
          // (createMany with skipDuplicates only counts NEWLY inserted bans)
          metadata: {
            reason: sanitizedReason, banIps: !!banIps, ipsBanned: ipBanResult.count,
            knownIps: ipRecords.length, webhooksDisarmed: disarmed.length,
          },
        }),
      });
      return { ipsBanned: ipBanResult.count, disarmedServerIds: disarmed };
    }, BAN_TRANSACTION_OPTIONS);

    // The ban is committed: sign the account out everywhere NOW (force:logout,
    // then a room-filtered disconnect on every node; never throws), then the
    // fan-out, best effort and each step on its own (logBanFanOutFailure): a
    // step that throws is logged and never answers 500 for a ban that holds.
    forceLogoutUser(targetId, 'Your account has been banned');
    await announceCommittedBan(targetId, disarmedServerIds, pendingRequests);

    const message = !banIps
      ? 'User banned'
      : ipsBanned > 0
        ? `User banned (${ipsBanned} IP(s) also banned)`
        : ipRecords.length > 0
          ? 'User banned (all known IPs were already banned)'
          : 'User banned (no known IPs to ban)';
    res.json({ success: true, message });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/users/:userId/unban', async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { id: true, bannedAt: true, role: true } });
    if (!user) throw new NotFoundError('User');
    if (!user.bannedAt) throw new BadRequestError('User is not banned');
    // The same hierarchy the ban applies: an admin's ban is a superadmin's to lift
    if (user.role === 'admin' && req.user!.role !== 'superadmin') throw new ForbiddenError('Only super admins can unban other admins');

    // Remove IP bans for this user's IPs — but only if no other banned user
    // shares that IP. Resolved in ONE query instead of a findFirst per IP
    // (MED-13: the old loop was N+1 for users seen from many IPs).
    const ipRecords = await prisma.ipRecord.findMany({
      where: { userId: req.params.userId },
      select: { ip: true },
    });
    const ips = ipRecords.map((r) => r.ip);
    const sharedWithOtherBanned = ips.length > 0
      ? await prisma.ipRecord.findMany({
          where: {
            ip: { in: ips },
            userId: { not: req.params.userId },
            user: { bannedAt: { not: null } },
          },
          select: { ip: true },
          distinct: ['ip'],
        })
      : [];
    const stillBannedIps = new Set(sharedWithOtherBanned.map((r) => r.ip));
    const ipsToRelease = ips.filter((ip) => !stillBannedIps.has(ip));

    // Unban + IP release atomically — no half-unbanned state on failure. The
    // long budget (LOCK_WAIT_TRANSACTION_OPTIONS): an account deletion of
    // this account holds its row through the cascade, and the batch expired
    // under Prisma's 5 s default while it waited. An account deleted since
    // the read above (P2025, the update found no row) answers as an unknown
    // one, never a 500; nothing is released then.
    try {
      await prisma.$transaction([
        prisma.user.update({
          where: { id: req.params.userId },
          data: { bannedAt: null, banReason: null },
        }),
        ...(ipsToRelease.length > 0
          ? [prisma.ipBan.deleteMany({ where: { ip: { in: ipsToRelease } } })]
          : []),
      ], LOCK_WAIT_TRANSACTION_OPTIONS);
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') throw new NotFoundError('User');
      throw err;
    }

    // Their servers come back to the directory where the per-server inputs
    // (discoverable, invites unlocked, not admin-blocked) still allow it.
    await recomputeListedForOwner(req.params.userId);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'user.unban',
      targetType: 'user',
      targetId: req.params.userId,
      metadata: { ipsReleased: ipsToRelease.length },
    });

    res.json({ success: true, message: 'User unbanned' });
  } catch (err) {
    next(err);
  }
});

type OwnedServerAction =
  | { serverId: string; action: 'transfer'; newOwnerId: string }
  | { serverId: string; action: 'delete' };

/**
 * The `serverActions` of DELETE /users/:userId, checked whole BEFORE anything
 * runs: absent means none; otherwise an array with one entry per space, each
 * `{ serverId, action: 'transfer' | 'delete' }`, a transfer naming an heir who
 * is not the account being deleted. TypeScript is erased: any action but
 * 'transfer' used to take the branch that deletes the space, and a bad
 * transfer was refused only after the entries before it had run.
 */
function parseOwnedServerActions(raw: unknown, targetId: string): OwnedServerAction[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new BadRequestError('serverActions must be an array');
  const seen = new Set<string>();
  return raw.map((entry: unknown): OwnedServerAction => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BadRequestError('Each serverAction must be an object');
    }
    const { serverId, action, newOwnerId } = entry as Record<string, unknown>;
    if (typeof serverId !== 'string' || serverId.length === 0) {
      throw new BadRequestError('Each serverAction needs a serverId');
    }
    if (seen.has(serverId)) throw new BadRequestError(`Duplicate serverAction for server "${serverId}"`);
    seen.add(serverId);
    if (action === 'delete') return { serverId, action };
    if (action !== 'transfer') {
      throw new BadRequestError(`serverAction for server "${serverId}" must be "transfer" or "delete"`);
    }
    if (typeof newOwnerId !== 'string' || newOwnerId.length === 0) {
      throw new BadRequestError(`newOwnerId required for transfer of server "${serverId}"`);
    }
    if (newOwnerId === targetId) throw new BadRequestError('Cannot transfer to the user being deleted');
    return { serverId, action, newOwnerId };
  });
}

/** Whether a statement of a batch changed or removed at least one row (the demotion of the departing owner's row, the lift of the heir's ban). */
function changedARow(result: unknown): boolean {
  const count = (result as { count?: unknown } | null | undefined)?.count;
  return typeof count === 'number' && count > 0;
}

/**
 * Hand a space the account being deleted owns to its heir: the heir becomes a
 * member first when they are not one, or their row turns owner. Its batch
 * takes the space row and member rows in the order a space delete and the
 * owner's transfer do (for an heir who is a member: the space row, then the
 * heir's member row, then the owner update that key-shares the heir's
 * account row), after a wait, holding nothing, for the heir's rows it takes
 * after the space row (waitForHeirRows). The two cycles the owner's transfer
 * keeps are this batch's too (routes/servers.ts: a removal of the heir that
 * locks the heir's member row between the wait and the batch, an account
 * deletion of the heir for a membership gained during it). PostgreSQL aborts
 * one side; the WHOLE attempt then runs again
 * (retryOnTransactionConflict), the heir's membership read included, so each
 * attempt picks its branch from what is true now. The statements carry the
 * checks, so a retry cannot outlive them: the space row is updated only while
 * the departing account still owns it, the heir's row only while it exists.
 * A batch that finds a check no longer true answers what the route answers
 * for it (the space gone, no longer this account's, the heir's account gone,
 * the heir joining meanwhile). Both batches carry the long budget
 * (LOCK_WAIT_TRANSACTION_OPTIONS): the heir's member and account rows are
 * held by an account deletion of the heir through its cascade, and the space
 * row by a space delete through its own; the batch form is bound by Prisma's
 * default budget as an interactive transaction is.
 *
 * Both batches also demote the departing account's own member row from
 * owner to admin: the account deletion that follows can still fail (the
 * account came to own a space, its retries ran out, its timeout), and an
 * account surviving with role owner beside the heir would outrank them (the
 * heir could not kick it, it could not leave) and keep an owner's powers.
 * `fromDemoted` says whether that row was demoted, for the caller to announce
 * after the commit.
 */
export async function transferOwnedSpaceToHeir(
  serverId: string,
  fromId: string,
  heirId: string,
): Promise<{ joined: boolean; heirRequestPending: boolean; fromDemoted: boolean; banLifted: boolean }> {
  try {
    return await retryOnTransactionConflict(async () => {
      // The heir's rows the batch takes after the space row, waited for
      // holding nothing (waitForHeirRows), then the heir's membership read:
      // the branch is picked once a transaction holding the heir's member row
      // (a removal or an account deletion of the heir) has ended
      await waitForHeirRows(heirId, serverId);
      const existingMembership = await prisma.serverMember.findUnique({
        where: { userId_serverId: { userId: heirId, serverId } },
        select: { userId: true },
      });

      if (existingMembership) {
        // Already a member: their row turns owner with the space row. The
        // space row, then the heir's member row, both FOR NO KEY UPDATE,
        // before the owner update key-shares the heir's account row: the
        // order of the owner's transfer route (routes/servers.ts), so an
        // account deletion of the heir queues with this batch on the member
        // row, except for a membership the heir gained during that deletion
        // (the cycle deleteAccountRows names, retried on both sides)
        const [, , , , demotion] = await prisma.$transaction([
          prisma.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR NO KEY UPDATE`,
          prisma.$queryRaw`SELECT user_id FROM server_members WHERE user_id = ${heirId} AND server_id = ${serverId} FOR NO KEY UPDATE`,
          prisma.server.update({ where: { id: serverId, ownerId: fromId }, data: { ownerId: heirId } }),
          prisma.serverMember.update({
            where: { userId_serverId: { userId: heirId, serverId } },
            data: { role: 'owner' },
          }),
          prisma.serverMember.updateMany({ where: { userId: fromId, serverId, role: 'owner' }, data: { role: 'admin' } }),
        ], LOCK_WAIT_TRANSACTION_OPTIONS);
        return { joined: false, heirRequestPending: false, fromDemoted: changedARow(demotion), banLifted: false };
      }

      // Add them as a member first, seed ChannelRead records (secure
      // channels excluded — ownership grants no secure-channel access)
      const textChannels = await prisma.channel.findMany({
        where: { serverId, type: 'text', secure: false },
        select: { id: true },
      });
      // A request the heir had open on this very server is settled by the
      // membership, the way joinServerMember settles one.
      const heirRequest = await prisma.serverJoinRequest.findUnique({
        where: { serverId_userId: { serverId, userId: heirId } },
        select: { status: true },
      });

      const results = await prisma.$transaction([
        // This is the one path besides server creation that makes a member
        // without joinServerMember's ban check: an admin-chosen heir is an
        // explicit unban, so the row (if any) goes with it. Nor does it
        // apply the member limit (maxMembersPerServer), deliberately: an
        // administrator handing a space to its heir may take it past the
        // limit, which only refuses joins. What must hold, and does, is the
        // inline member count: it moves with the row, in this batch (below).
        prisma.serverBan.deleteMany({ where: { serverId, userId: heirId } }),
        prisma.serverJoinRequest.deleteMany({ where: { serverId, userId: heirId } }),
        // The heir's membership starts with no secure-channel row, as every
        // join's does (utils/serverJoin.ts): one left from an earlier
        // membership of this space is never honoured again
        prisma.channelMember.deleteMany({ where: { userId: heirId, channel: { serverId } } }),
        prisma.serverMember.create({ data: { userId: heirId, serverId, role: 'owner' } }),
        ...textChannels.map((ch) =>
          prisma.channelRead.upsert({
            where: { userId_channelId: { userId: heirId, channelId: ch.id } },
            update: {},
            create: { userId: heirId, channelId: ch.id, lastReadAt: new Date() },
          })
        ),
        // The heir becomes a member here, so the inline member count (server
        // discovery) moves in the same transaction; only while the departing
        // account still owns the space.
        prisma.server.update({
          where: { id: serverId, ownerId: fromId },
          data: { ownerId: heirId, memberCount: { increment: 1 } },
        }),
        // LAST: its result is the batch's last
        prisma.serverMember.updateMany({ where: { userId: fromId, serverId, role: 'owner' }, data: { role: 'admin' } }),
      ], LOCK_WAIT_TRANSACTION_OPTIONS);
      return {
        joined: true,
        heirRequestPending: heirRequest?.status === 'pending',
        fromDemoted: changedARow(results[results.length - 1]),
        // results[0] is the heir's ban delete: a ban was lifted when it removed a row
        banLifted: changedARow(results[0]),
      };
    }, `[Admin] The transfer of space ${serverId}`);
  } catch (err) {
    const code = prismaErrorCode(err);
    if (code !== 'P2025' && code !== 'P2003' && code !== 'P2002') throw err;
    // A check the batch carries no longer held: answer what it is now
    const space = await prisma.server.findUnique({ where: { id: serverId }, select: { ownerId: true } });
    if (!space) throw new NotFoundError('Server');
    if (space.ownerId !== fromId) throw new BadRequestError(`Server "${serverId}" is not owned by this user`);
    if (code === 'P2003') throw new NotFoundError('Transfer target user');
    if (code === 'P2002') throw new ConflictError('The heir joined the space while it was being transferred; send the request again');
    // P2025 with the space still this account's: the heir's row the batch
    // updates is gone (they left between the membership read and the batch)
    throw new NotFoundError('Transfer target user');
  }
}

adminRouter.delete('/users/:userId', async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const { userId: targetId } = req.params;
    // Express 5 leaves req.body undefined for a request without a body, and the
    // dashboard sends none when the account owns no space.
    const serverActions = parseOwnedServerActions(
      ((req.body ?? {}) as { serverActions?: unknown }).serverActions, targetId);

    if (targetId === req.user!.userId) throw new ForbiddenError('Cannot delete yourself');

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, role: true },
    });
    if (!target) throw new NotFoundError('User');
    if (target.role === 'superadmin') throw new ForbiddenError('Cannot delete a super admin');
    if (target.role === 'admin' && req.user!.role !== 'superadmin') throw new ForbiddenError('Only super admins can delete other admins');

    const ownedServers = await prisma.server.findMany({ where: { ownerId: targetId }, select: { id: true, name: true } });

    // If user owns servers, require serverActions
    if (ownedServers.length > 0) {
      if (!serverActions || serverActions.length === 0) {
        throw new BadRequestError(
          `User owns ${ownedServers.length} server(s). Provide serverActions for each owned server.`
        );
      }

      const ownedServerIds = new Set(ownedServers.map((s) => s.id));
      const actionMap = new Map(serverActions.map((a) => [a.serverId, a]));

      // Validate every owned server is accounted for
      for (const serverId of ownedServerIds) {
        if (!actionMap.has(serverId)) {
          throw new BadRequestError(`Missing serverAction for server "${serverId}"`);
        }
      }

      // Validate no actions for non-owned servers
      for (const action of serverActions) {
        if (!ownedServerIds.has(action.serverId)) {
          throw new BadRequestError(`Server "${action.serverId}" is not owned by this user`);
        }
      }

      // Every heir, before the loop's first action: a `delete` action has already
      // removed its space when a later heir fails, and the account survives that
      // answer. Bounded by the servers one account can own.
      for (const action of serverActions) {
        if (action.action !== 'transfer') continue;
        const newOwner = await prisma.user.findUnique({
          where: { id: action.newOwnerId },
          select: { id: true, bannedAt: true },
        });
        if (!newOwner) throw new NotFoundError('Transfer target user');
        if (newOwner.bannedAt) throw new BadRequestError('Cannot transfer ownership to a banned user');
      }

      const io = getIO();

      // Process each server action
      for (const action of serverActions) {
        // Each space's action is audited the moment it commits, on its own:
        // the account deletion after the loop can still fail, and what was
        // transferred or deleted by then stays done
        const serverName = ownedServers.find((s) => s.id === action.serverId)?.name;
        if (action.action === 'transfer') {
          const outcome = await transferOwnedSpaceToHeir(action.serverId, targetId, action.newOwnerId);
          logAuditEvent({
            actorId: req.user!.userId,
            action: 'server.transfer',
            targetType: 'server',
            targetId: action.serverId,
            metadata: { serverName, fromUserId: targetId, newOwnerId: action.newOwnerId, via: 'user.delete' },
          });

          if (outcome.joined) {
            await broadcastMemberJoined(action.newOwnerId, action.serverId);
            // The heir's ban was lifted in the batch: the moderators' open
            // Banned sections fetch the list again (no ban data on the socket)
            if (outcome.banLifted) {
              await emitToModerators(action.serverId, WS_EVENTS.SERVER_BANS_CHANGED, { serverId: action.serverId });
            }
            if (outcome.heirRequestPending) {
              await emitToModerators(action.serverId, WS_EVENTS.SERVER_JOIN_REQUEST_RESOLVED, {
                serverId: action.serverId, userId: action.newOwnerId, outcome: 'joined',
              });
            }
          } else {
            // Owner status changes VIEW_CHANNEL for the new owner; their
            // channel:{id} rooms were computed at connect against the old
            // ownerId. (The new-member branch above gets this for free from
            // broadcastMemberJoined, which joins rooms after the transaction.)
            void syncChannelVisibilityRooms(action.serverId, { userId: action.newOwnerId });
          }

          // ownerId decides whose ban state feeds the listing column: the
          // deleted (often banned) owner's servers were hidden by
          // recomputeListedForOwner, and the unbanned heir's take their place.
          await recomputeListed(action.serverId);

          // Emit role + server update events
          io.to(`server:${action.serverId}`).emit(WS_EVENTS.MEMBER_ROLE_UPDATED, {
            serverId: action.serverId,
            userId: action.newOwnerId,
            role: 'owner' as MemberRole,
          });

          // The departing account's own row went from owner to admin in the
          // same batch: announced as the owner's own transfer announces the
          // outgoing owner, after the commit and outside the batch's retry.
          // It loses the owner fast path, so its channel:{id} rooms are
          // recomputed too; until the account deletion below commits (it can
          // still fail), it is an admin like any other.
          if (outcome.fromDemoted) {
            void syncChannelVisibilityRooms(action.serverId, { userId: targetId });
            io.to(`server:${action.serverId}`).emit(WS_EVENTS.MEMBER_ROLE_UPDATED, {
              serverId: action.serverId,
              userId: targetId,
              role: 'admin' as MemberRole,
            });
          }

          const updatedServer = await prisma.server.findUnique({
            where: { id: action.serverId },
            select: {
              id: true, name: true, iconUrl: true, ownerId: true, invitesLocked: true, createdAt: true,
              description: true, tags: true, discoverable: true, joinMode: true,
            },
          });
          if (updatedServer) {
            io.to(`server:${action.serverId}`).emit(WS_EVENTS.SERVER_UPDATED, {
              ...updatedServer,
              joinMode: updatedServer.joinMode as ServerJoinMode,
              createdAt: updatedServer.createdAt.toISOString(),
            });
          }

          // (member:left for the transferred server is broadcast by
          // deleteUserAccount, which re-reads the surviving memberships.)
        } else {
          // action === 'delete' — the owner route's sequence
          // (utils/serverDeletion.ts): the row first, then voice on every
          // node, the notice, the room leaves and the icon blob, each best
          // effort. A failed fan-out step no longer stops this loop with the
          // space announced as gone, the space still there and the account
          // half processed; a failed row delete still does, before any notice.
          // The icon key is read BEFORE the row goes, its blob deleted after.
          // Only while the account being deleted still owns the space, a check
          // the delete itself carries (`ownedBy`, as the owner's own delete):
          // the account can still hand the space to someone else after the
          // owned-spaces read above, and a space that changed owner is not
          // the one the administrator chose to delete. The request then stops
          // here with the 400 the validation above gives, before any room,
          // state or file of that space is touched; the actions before it
          // stay done (each audited) and the account is not deleted.
          const doomed = await prisma.server.findUnique({ where: { id: action.serverId }, select: { iconUrl: true } });
          await deleteServerAndAnnounce(
            { id: action.serverId, iconUrl: doomed?.iconUrl ?? null },
            {
              cacheReason: 'admin server delete',
              logPrefix: '[Admin]',
              ownedBy: { userId: targetId, refusal: () => new BadRequestError(`Server "${action.serverId}" is not owned by this user`) },
            },
          );
          logAuditEvent({
            actorId: req.user!.userId,
            action: 'server.delete',
            targetType: 'server',
            targetId: action.serverId,
            metadata: { serverName, ownerId: targetId, via: 'user.delete' },
          });
        }
      }

      // Every owned server is now transferred or gone — the shared core takes
      // it from here (member:left for the rest, sessions, secure channels,
      // E2E purge + delete in one transaction, avatar blob after the row).
      await deleteUserAccount(targetId, { reason: 'Your account has been deleted', logPrefix: '[Admin]' });

      logAuditEvent({
        actorId: req.user!.userId,
        action: 'user.delete',
        targetType: 'user',
        targetId,
        metadata: { serverActions: serverActions.map((a) => ({ serverId: a.serverId, action: a.action })) },
      });

      res.json({ success: true, message: 'User deleted' });
    } else {
      // User owns no servers — the shared core is the whole deletion
      await deleteUserAccount(targetId, { reason: 'Your account has been deleted', logPrefix: '[Admin]' });

      logAuditEvent({
        actorId: req.user!.userId,
        action: 'user.delete',
        targetType: 'user',
        targetId,
      });

      res.json({ success: true, message: 'User deleted' });
    }
  } catch (err) {
    next(err);
  }
});

// ─── Role Management (superadmin only) ───────────────────────────────────────

adminRouter.patch('/users/:userId/role', requireSuperAdmin, async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const { userId: targetId } = req.params;
    const { role } = req.body as { role?: string };

    if (!role || !['user', 'admin'].includes(role)) {
      throw new BadRequestError('Role must be "user" or "admin"');
    }

    if (targetId === req.user!.userId) throw new ForbiddenError('Cannot change your own role');

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, role: true, username: true },
    });
    if (!target) throw new NotFoundError('User');
    if (target.role === 'superadmin') throw new ForbiddenError('Cannot modify a super admin\'s role');
    if (target.role === role) throw new BadRequestError(`User already has role "${role}"`);

    await prisma.user.update({
      where: { id: targetId },
      data: { role },
    });

    // Staff rooms are for staff only. On a demotion to user the account's
    // sockets are ended on every node (a disconnect leaves every room, the
    // staff rooms and the support ticket rooms included), so a reconnect
    // joins only the rooms a user joins: the subscribe handlers read the role
    // from the database. The tokens stay valid: no force:logout. An account
    // that is still staff keeps its subscriptions.
    if (role === 'user') {
      revokeUserSessions(targetId);
    }

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'user.role_change',
      targetType: 'user',
      targetId,
      metadata: { oldRole: target.role, newRole: role, username: target.username },
    });

    // Broadcast badge change to all servers the user is in + DM conversations
    try {
      const io = getIO();
      const payload = { userId: targetId, role };
      const [memberships, conversations] = await Promise.all([
        prisma.serverMember.findMany({ where: { userId: targetId }, select: { serverId: true } }),
        prisma.conversation.findMany({ where: { OR: [{ user1Id: targetId }, { user2Id: targetId }] }, select: { id: true } }),
      ]);
      for (const { serverId } of memberships) {
        io.to(`server:${serverId}`).emit(WS_EVENTS.USER_UPDATED, payload);
      }
      for (const { id } of conversations) {
        io.to(`dm:${id}`).emit(WS_EVENTS.USER_UPDATED, payload);
      }
    } catch (broadcastErr) {
      console.error('[Admin] Failed to broadcast role change:', describeCaughtErrorWithStack(broadcastErr));
    }

    res.json({ success: true, message: `User "${target.username}" role changed to ${role}` });
  } catch (err) {
    next(err);
  }
});

// ─── Supporter Badge ────────────────────────────────────────────────────────

adminRouter.patch('/users/:userId/supporter', async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  try {
    const { userId: targetId } = req.params;
    const { isSupporter, supporterTier } = req.body as { isSupporter?: boolean; supporterTier?: string | null };

    if (typeof isSupporter !== 'boolean') {
      throw new BadRequestError('isSupporter must be a boolean');
    }

    // Validate supporterTier if provided
    const validTiers = ['first', 'top', null];
    if (supporterTier !== undefined && !validTiers.includes(supporterTier)) {
      throw new BadRequestError('supporterTier must be "first", "top", or null');
    }

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, username: true, isSupporter: true, supporterTier: true },
    });
    if (!target) throw new NotFoundError('User');

    await prisma.user.update({
      where: { id: targetId },
      data: {
        isSupporter,
        supporterTier: isSupporter ? (supporterTier !== undefined ? supporterTier : target.supporterTier) : null,
        supporterSince: isSupporter ? (target.isSupporter ? undefined : new Date()) : null,
      },
    });

    // Broadcast badge change to all servers the user is in + DM conversations
    try {
      const io = getIO();
      const finalTier = isSupporter ? (supporterTier !== undefined ? supporterTier : target.supporterTier) : null;
      const payload = { userId: targetId, isSupporter, supporterTier: finalTier };
      const [memberships, conversations] = await Promise.all([
        prisma.serverMember.findMany({ where: { userId: targetId }, select: { serverId: true } }),
        prisma.conversation.findMany({ where: { OR: [{ user1Id: targetId }, { user2Id: targetId }] }, select: { id: true } }),
      ]);
      for (const { serverId } of memberships) {
        io.to(`server:${serverId}`).emit(WS_EVENTS.USER_UPDATED, payload);
      }
      for (const { id } of conversations) {
        io.to(`dm:${id}`).emit(WS_EVENTS.USER_UPDATED, payload);
      }
    } catch (broadcastErr) {
      console.error('[Admin] Failed to broadcast supporter change:', describeCaughtErrorWithStack(broadcastErr));
    }

    res.json({ success: true, message: `Supporter badge ${isSupporter ? 'granted to' : 'removed from'} "${target.username}"` });
  } catch (err) {
    next(err);
  }
});

// ─── Server Management ──────────────────────────────────────────────────────

adminRouter.get('/servers', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const search = (req.query.search as string)?.trim() || '';

    const where: Record<string, unknown> = {};
    if (search) {
      where.name = { contains: search, mode: 'insensitive' };
    }
    // Directory view: only servers that currently appear in Explore
    if (req.query.listed === '1') where.discoveryListed = true;

    const [servers, total] = await Promise.all([
      prisma.server.findMany({
        where,
        select: {
          id: true, name: true, iconUrl: true, ownerId: true, createdAt: true,
          description: true, tags: true, discoverable: true, discoveryListed: true, joinMode: true,
          featuredAt: true, discoveryBlockedAt: true, invitesLocked: true,
          owner: { select: { username: true, bannedAt: true } },
          _count: { select: { members: true, channels: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.server.count({ where }),
    ]);

    // Get message counts per server
    const serverIds = servers.map((s) => s.id);
    const messageCounts = serverIds.length > 0
      ? await prisma.message.groupBy({
          by: ['channelId'],
          where: { channel: { serverId: { in: serverIds } } },
          _count: true,
        })
      : [];

    // Map channelId -> serverId for aggregation
    const channelToServer = new Map<string, string>();
    if (serverIds.length > 0) {
      const channels = await prisma.channel.findMany({
        where: { serverId: { in: serverIds } },
        select: { id: true, serverId: true },
      });
      for (const ch of channels) channelToServer.set(ch.id, ch.serverId);
    }

    const serverMessageCounts = new Map<string, number>();
    for (const mc of messageCounts) {
      if (mc.channelId) {
        const sid = channelToServer.get(mc.channelId);
        if (sid) serverMessageCounts.set(sid, (serverMessageCounts.get(sid) || 0) + mc._count);
      }
    }

    const data = servers.map((s) => ({
      id: s.id,
      name: s.name,
      iconUrl: s.iconUrl,
      ownerId: s.ownerId,
      ownerUsername: s.owner.username,
      memberCount: s._count.members,
      channelCount: s._count.channels,
      messageCount: serverMessageCounts.get(s.id) || 0,
      createdAt: s.createdAt,
      description: s.description,
      tags: s.tags,
      discoverable: s.discoverable,
      discoveryListed: s.discoveryListed,
      joinMode: s.joinMode,
      featuredAt: s.featuredAt,
      discoveryBlockedAt: s.discoveryBlockedAt,
      invitesLocked: s.invitesLocked,
      ownerBannedAt: s.owner.bannedAt,
    }));

    res.json({ success: true, data, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

// Directory curation: feature / unfeature, block / unblock. Curated means a
// person chose it; Featured never jumps the ranked list. Block hides the
// server and the owner cannot relist until unblocked (hiding alone invites a
// relist war). Every change is audited.
adminRouter.patch('/servers/:serverId/discovery', async (req: Request<{ serverId: string }>, res: Response, next: NextFunction) => {
  try {
    const { serverId } = req.params;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.featured !== undefined && typeof body.featured !== 'boolean') throw new BadRequestError('featured must be a boolean');
    if (body.blocked !== undefined && typeof body.blocked !== 'boolean') throw new BadRequestError('blocked must be a boolean');
    if (body.featured === undefined && body.blocked === undefined) throw new BadRequestError('Provide featured and/or blocked');

    const server = await prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, discoveryListed: true, featuredAt: true, discoveryBlockedAt: true },
    });
    if (!server) throw new NotFoundError('Server');

    const data: { featuredAt?: Date | null; discoveryBlockedAt?: Date | null; discoverable?: boolean } = {};
    const actions: Array<'server.discovery_feature' | 'server.discovery_unfeature' | 'server.discovery_block' | 'server.discovery_unblock'> = [];

    if (body.blocked === true) {
      data.discoverable = false;
      data.featuredAt = null;
      data.discoveryBlockedAt = server.discoveryBlockedAt ?? new Date();
      if (!server.discoveryBlockedAt) actions.push('server.discovery_block');
      if (server.featuredAt) actions.push('server.discovery_unfeature');
    } else if (body.blocked === false) {
      data.discoveryBlockedAt = null;
      if (server.discoveryBlockedAt) actions.push('server.discovery_unblock');
    }

    if (body.featured === true) {
      if (body.blocked === true) throw new BadRequestError('A blocked server cannot be featured');
      // Only listed servers can be featured — a Featured row of hidden
      // servers would be a list of 404s
      if (!server.discoveryListed) throw new BadRequestError('Only listed servers can be featured');
      if (!server.featuredAt) {
        data.featuredAt = new Date();
        actions.push('server.discovery_feature');
      }
    } else if (body.featured === false && body.blocked !== true) {
      data.featuredAt = null;
      if (server.featuredAt) actions.push('server.discovery_unfeature');
    }

    const updated = await prisma.server.update({
      where: { id: serverId },
      data,
      select: { ...serverSelect, discoveryListed: true, featuredAt: true, discoveryBlockedAt: true },
    });

    // discoveryBlockedAt / discoverable are inputs of the listing column (never
    // throws); Featured is a row of its own on the first page, so the cached
    // pages are bumped whether or not the listing flipped (never throws either)
    const discoveryListed = (await recomputeListed(serverId)) ?? updated.discoveryListed;
    await bumpDiscoveryPageCache('admin discovery curation');

    const { discoveryListed: _ignored, featuredAt, discoveryBlockedAt, ...serverShape } = updated;
    getIO().to(`server:${serverId}`).emit(WS_EVENTS.SERVER_UPDATED, serverShape as unknown as Server);

    for (const action of actions) {
      logAuditEvent({ actorId: req.user!.userId, action, targetType: 'server', targetId: serverId });
    }

    res.json({
      success: true,
      data: { id: serverId, discoverable: updated.discoverable, discoveryListed, featuredAt, discoveryBlockedAt },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Webhooks (moderation) ──────────────────────────────────────────────────
// A platform admin's view of a server's incoming webhooks: EVERY one of them
// (no VIEW_CHANNEL filter: an admin holds no server role here), with disable /
// enable and delete (+ purge). The shapes are the owner's
// (utils/webhookLifecycle.ts): never the token hash nor the sealed secret, and
// the token itself exists nowhere server-side to send. Every mutation is
// audited and announces itself to open Integrations tabs exactly like an
// owner's (the delete runs the owner's transaction, row lock first).

// Bounded by the per-server cap (admin maximum 100), like the owner's list:
// unpaginated, so `total` is its length.
adminRouter.get('/servers/:serverId/webhooks', async (req: Request<{ serverId: string }>, res: Response, next: NextFunction) => {
  try {
    const { serverId } = req.params;
    const [server, rows] = await Promise.all([
      prisma.server.findUnique({ where: { id: serverId }, select: { id: true } }),
      prisma.webhook.findMany({
        where: { serverId },
        orderBy: { createdAt: 'asc' },
        select: { ...webhookSelect, channel: { select: { name: true, secure: true } } },
      }),
    ]);
    if (!server) throw new NotFoundError('Server');

    const data: AdminWebhook[] = rows.map((row) => ({
      ...toWebhook(row),
      // A webhook never targets a secure channel (the create and move checks
      // refuse one); should a row ever, its name stays off the dashboard
      channelName: row.channel.secure ? null : row.channel.name,
    }));
    res.json({ success: true, data, total: rows.length });
  } catch (err) {
    next(err);
  }
});

// Disable / enable. The execute route answers a disabled webhook 403
// `Webhook is disabled`; its messages stay.
//
// An admin's disable is STICKY: `adminDisabledAt` makes the owner's
// PATCH { enabled: true } answer 403 (routes/webhooks.ts), so an incident
// response cannot be undone by the server it targets. Only an admin's enable
// clears it. A repeated disable refreshes the timestamp (the latest decision).
//
// An enable also clears `creatorRemovedAt`, exactly like the owner's: any
// enable means the row was reviewed, and an enabled webhook must never carry
// a "disabled because its creator was removed" note.
adminRouter.patch('/webhooks/:webhookId', async (req: Request<{ webhookId: string }>, res: Response, next: NextFunction) => {
  try {
    const { webhookId } = req.params;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.enabled === undefined) throw new BadRequestError('Provide enabled');
    if (typeof body.enabled !== 'boolean') throw new BadRequestError('enabled must be a boolean');
    const enabled = body.enabled;

    let row;
    try {
      row = await prisma.webhook.update({
        where: { id: webhookId },
        data: enabled
          ? { enabled: true, adminDisabledAt: null, creatorRemovedAt: null }
          : { enabled: false, adminDisabledAt: new Date() },
        select: webhookSelect,
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') throw new NotFoundError('Webhook');
      throw err;
    }

    logAuditEvent({
      actorId: req.user!.userId,
      action: enabled ? 'webhook.enable' : 'webhook.disable',
      targetType: 'webhook',
      targetId: row.id,
      metadata: { serverId: row.serverId, channelId: row.channelId, name: row.name },
    });
    emitWebhookChanged(row.serverId);

    res.json({ success: true, data: toWebhook(row) });
  } catch (err) {
    next(err);
  }
});

// Delete; `?purge=1` (or `true`) also deletes every message it posted.
adminRouter.delete('/webhooks/:webhookId', async (req: Request<{ webhookId: string }>, res: Response, next: NextFunction) => {
  try {
    const purge = isPurgeRequested(req.query.purge);
    const result = await deleteWebhookWithPurge(req.params.webhookId, purge);
    // No locked row: no such webhook, or a concurrent delete already committed
    if (!result) throw new NotFoundError('Webhook');

    emitWebhookDeletion(result, purge);
    logAuditEvent({
      actorId: req.user!.userId,
      action: 'webhook.delete',
      targetType: 'webhook',
      targetId: result.webhookId,
      metadata: {
        serverId: result.serverId,
        channelId: result.channelId,
        name: result.name,
        purge,
        deletedMessages: result.deletedMessages,
      },
    });

    res.json({ success: true, data: { deletedMessages: result.deletedMessages } });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/servers/:serverId', async (req: Request<{ serverId: string }>, res: Response, next: NextFunction) => {
  try {
    // The icon key is read BEFORE the row goes, its blob deleted after
    const server = await prisma.server.findUnique({
      where: { id: req.params.serverId },
      select: { id: true, name: true, iconUrl: true },
    });
    if (!server) throw new NotFoundError('Server');

    // The owner route's sequence (utils/serverDeletion.ts): the row first,
    // then voice on every node, the notice, the room leaves and the icon blob
    // (after the row, never awaited), each best effort, so a fan-out step that
    // throws cannot leave a space announced as deleted but still present.
    await deleteServerAndAnnounce(server, { cacheReason: 'admin server delete', logPrefix: '[Admin]' });

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'server.delete',
      targetType: 'server',
      targetId: server.id,
      metadata: { serverName: server.name },
    });

    res.json({ success: true, message: 'Server deleted' });
  } catch (err) {
    next(err);
  }
});

// ─── Resource Limits ────────────────────────────────────────────────────────
// Every write is audited with the six limit fields before and after it, and
// nothing else in the metadata: a limit is a platform-wide lever (0 webhooks
// freezes creation, a low member cap closes every server's door), so who
// moved it and from what must be on the record.

interface ServerLimitOverrides {
  maxChannelsPerServer: number | null;
  maxVoiceUsersPerChannel: number | null;
  maxCategoriesPerServer: number | null;
  maxMembersPerServer: number | null;
  maxWebhooksPerServer: number | null;
  maxSecureChannelsPerServer: number | null;
}

/** The six override fields of a ServerLimits row; no row is all null (every
 *  limit falls back to the global value). */
function serverLimitOverrides(row: ServerLimitOverrides | null): ServerLimitOverrides {
  return {
    maxChannelsPerServer: row ? row.maxChannelsPerServer : null,
    maxVoiceUsersPerChannel: row ? row.maxVoiceUsersPerChannel : null,
    maxCategoriesPerServer: row ? row.maxCategoriesPerServer : null,
    maxMembersPerServer: row ? row.maxMembersPerServer : null,
    maxWebhooksPerServer: row ? row.maxWebhooksPerServer : null,
    maxSecureChannelsPerServer: row ? row.maxSecureChannelsPerServer : null,
  };
}

// Get global resource limits
adminRouter.get('/limits/global', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const limits = await getGlobalLimits();
    res.json({ success: true, data: limits });
  } catch (err) { next(err); }
});

// Update global resource limits
adminRouter.put('/limits/global', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { maxChannelsPerServer, maxVoiceUsersPerChannel, maxCategoriesPerServer, maxMembersPerServer, maxWebhooksPerServer, maxSecureChannelsPerServer } = req.body;
    const data: Record<string, number> = {};
    // Every field is a whole number or a 400. A bare Number() turned null, ''
    // or text into 0 or NaN: the floor of 1 masked it for four fields, and for
    // webhooks (where 0 is a real value: it freezes creation) it was a
    // platform-wide freeze by accident; a fraction is refused rather than
    // handed to Prisma (a 500 with a stack)
    const limit = (name: string, value: unknown, min: number, max: number): number => {
      const n = typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      if (!Number.isInteger(n)) throw new BadRequestError(`${name} must be an integer`);
      return Math.max(min, Math.min(max, n));
    };
    if (maxChannelsPerServer !== undefined) data.maxChannelsPerServer = limit('maxChannelsPerServer', maxChannelsPerServer, 1, 500);
    if (maxVoiceUsersPerChannel !== undefined) data.maxVoiceUsersPerChannel = limit('maxVoiceUsersPerChannel', maxVoiceUsersPerChannel, 1, LIMITS.MAX_VOICE_USERS_PER_CHANNEL_ADMIN_MAX);
    if (maxCategoriesPerServer !== undefined) data.maxCategoriesPerServer = limit('maxCategoriesPerServer', maxCategoriesPerServer, 1, 200);
    if (maxMembersPerServer !== undefined) data.maxMembersPerServer = limit('maxMembersPerServer', maxMembersPerServer, 0, 100000);
    if (maxWebhooksPerServer !== undefined) data.maxWebhooksPerServer = limit('maxWebhooksPerServer', maxWebhooksPerServer, 0, 100);
    // 0 freezes secure-channel creation platform-wide (existing ones stay)
    if (maxSecureChannelsPerServer !== undefined) data.maxSecureChannelsPerServer = limit('maxSecureChannelsPerServer', maxSecureChannelsPerServer, 0, 100);

    // The values in force before this write (a missing row is created with
    // the defaults, which is what was in force), read after the validation
    // so a refused body touches nothing
    const before = await getGlobalLimits();
    const config = await prisma.globalConfig.upsert({
      where: { id: 'global' },
      create: { id: 'global', ...data },
      update: data,
    });
    const after = {
      maxChannelsPerServer: config.maxChannelsPerServer,
      maxVoiceUsersPerChannel: config.maxVoiceUsersPerChannel,
      maxCategoriesPerServer: config.maxCategoriesPerServer,
      maxMembersPerServer: config.maxMembersPerServer,
      maxWebhooksPerServer: config.maxWebhooksPerServer,
      maxSecureChannelsPerServer: config.maxSecureChannelsPerServer,
    };

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'limits.update_global',
      targetType: 'global_config',
      targetId: 'global',
      metadata: { before, after },
    });

    res.json({ success: true, data: after });
  } catch (err) { next(err); }
});

// Get per-server limits (returns null fields for "use global")
adminRouter.get('/limits/servers/:serverId', async (req: Request<{ serverId: string }>, res: Response, next: NextFunction) => {
  try {
    const limits = await prisma.serverLimits.findUnique({ where: { serverId: req.params.serverId } });
    res.json({ success: true, data: limits ? {
      maxChannelsPerServer: limits.maxChannelsPerServer,
      maxVoiceUsersPerChannel: limits.maxVoiceUsersPerChannel,
      maxCategoriesPerServer: limits.maxCategoriesPerServer,
      maxMembersPerServer: limits.maxMembersPerServer,
      maxWebhooksPerServer: limits.maxWebhooksPerServer,
      maxSecureChannelsPerServer: limits.maxSecureChannelsPerServer,
    } : {
      maxChannelsPerServer: null,
      maxVoiceUsersPerChannel: null,
      maxCategoriesPerServer: null,
      maxMembersPerServer: null,
      maxWebhooksPerServer: null,
      maxSecureChannelsPerServer: null,
    }});
  } catch (err) { next(err); }
});

// Update per-server limits (null = use global default)
adminRouter.put('/limits/servers/:serverId', async (req: Request<{ serverId: string }>, res: Response, next: NextFunction) => {
  try {
    const server = await prisma.server.findUnique({ where: { id: req.params.serverId }, select: { id: true } });
    if (!server) throw new NotFoundError('Server');

    const { maxChannelsPerServer, maxVoiceUsersPerChannel, maxCategoriesPerServer, maxMembersPerServer, maxWebhooksPerServer, maxSecureChannelsPerServer } = req.body;
    // null, '' or text means "use the global value"; a fraction is refused
    // rather than handed to Prisma (a 500 with a stack)
    const toInt = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      if (isNaN(n)) return null;
      if (!Number.isInteger(n)) throw new BadRequestError('Limits must be whole numbers');
      return n;
    };

    const data = {
      maxChannelsPerServer: maxChannelsPerServer !== undefined ? (toInt(maxChannelsPerServer) !== null ? Math.max(1, Math.min(500, toInt(maxChannelsPerServer)!)) : null) : undefined,
      maxVoiceUsersPerChannel: maxVoiceUsersPerChannel !== undefined ? (toInt(maxVoiceUsersPerChannel) !== null ? Math.max(1, Math.min(LIMITS.MAX_VOICE_USERS_PER_CHANNEL_ADMIN_MAX, toInt(maxVoiceUsersPerChannel)!)) : null) : undefined,
      maxCategoriesPerServer: maxCategoriesPerServer !== undefined ? (toInt(maxCategoriesPerServer) !== null ? Math.max(1, Math.min(200, toInt(maxCategoriesPerServer)!)) : null) : undefined,
      maxMembersPerServer: maxMembersPerServer !== undefined ? (toInt(maxMembersPerServer) !== null ? Math.max(0, Math.min(100000, toInt(maxMembersPerServer)!)) : null) : undefined,
      // 0 freezes webhook creation on this one server; null falls back to global
      maxWebhooksPerServer: maxWebhooksPerServer !== undefined ? (toInt(maxWebhooksPerServer) !== null ? Math.max(0, Math.min(100, toInt(maxWebhooksPerServer)!)) : null) : undefined,
      // 0 freezes secure-channel creation on this one space; null falls back to global
      maxSecureChannelsPerServer: maxSecureChannelsPerServer !== undefined ? (toInt(maxSecureChannelsPerServer) !== null ? Math.max(0, Math.min(100, toInt(maxSecureChannelsPerServer)!)) : null) : undefined,
    };

    // Remove undefined keys
    const cleanData = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));

    const before = serverLimitOverrides(
      await prisma.serverLimits.findUnique({ where: { serverId: req.params.serverId } }),
    );
    const limits = await prisma.serverLimits.upsert({
      where: { serverId: req.params.serverId },
      create: { serverId: req.params.serverId, ...cleanData },
      update: cleanData,
    });
    const after = serverLimitOverrides(limits);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'limits.update_server',
      targetType: 'server',
      targetId: req.params.serverId,
      metadata: { before, after },
    });

    res.json({ success: true, data: after });
  } catch (err) { next(err); }
});

// Reset per-server limits (remove all overrides)
adminRouter.delete('/limits/servers/:serverId', async (req: Request<{ serverId: string }>, res: Response, next: NextFunction) => {
  try {
    const { serverId } = req.params;
    const before = serverLimitOverrides(await prisma.serverLimits.findUnique({ where: { serverId } }));
    await prisma.serverLimits.deleteMany({ where: { serverId } });

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'limits.reset_server',
      targetType: 'server',
      targetId: serverId,
      metadata: { before },
    });

    res.json({ success: true, message: 'Server limits reset to global defaults' });
  } catch (err) { next(err); }
});

// ─── Infrastructure Server Locations ──────────────────────────────────────────

// GET /admin/infra-servers — list all
adminRouter.get('/infra-servers', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const servers = await prisma.infraServer.findMany({ orderBy: { createdAt: 'asc' } });
    res.json({ success: true, data: servers });
  } catch (err) { next(err); }
});

// POST /admin/infra-servers — create (superadmin only)
adminRouter.post('/infra-servers', requireSuperAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { name, country, city, provider, latitude, longitude } = req.body;
    if (!name || typeof name !== 'string') throw new BadRequestError('name is required');
    if (!country || typeof country !== 'string') throw new BadRequestError('country is required');
    if (!city || typeof city !== 'string') throw new BadRequestError('city is required');
    if (!provider || typeof provider !== 'string') throw new BadRequestError('provider is required');
    if (name.length > 100) throw new BadRequestError('name must be at most 100 characters');
    if (country.length > 100) throw new BadRequestError('country must be at most 100 characters');
    if (city.length > 100) throw new BadRequestError('city must be at most 100 characters');
    if (provider.length > 100) throw new BadRequestError('provider must be at most 100 characters');
    if (typeof latitude !== 'number' || latitude < -90 || latitude > 90) throw new BadRequestError('latitude must be between -90 and 90');
    if (typeof longitude !== 'number' || longitude < -180 || longitude > 180) throw new BadRequestError('longitude must be between -180 and 180');
    if (!isFinite(latitude) || !isFinite(longitude)) throw new BadRequestError('latitude and longitude must be finite numbers');

    const server = await prisma.infraServer.create({
      data: { name: sanitizeText(name), country: sanitizeText(country), city: sanitizeText(city), provider: sanitizeText(provider), latitude, longitude },
    });
    res.status(201).json({ success: true, data: server });
  } catch (err) { next(err); }
});

// PATCH /admin/infra-servers/:id — update (superadmin only)
adminRouter.patch('/infra-servers/:id', requireSuperAdmin, async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const existing = await prisma.infraServer.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Infrastructure server');

    const updateData: Record<string, unknown> = {};
    if (req.body.name !== undefined) { if (typeof req.body.name !== 'string' || req.body.name.length > 100) throw new BadRequestError('name must be a string (max 100 chars)'); updateData.name = sanitizeText(req.body.name); }
    if (req.body.country !== undefined) { if (typeof req.body.country !== 'string' || req.body.country.length > 100) throw new BadRequestError('country must be a string (max 100 chars)'); updateData.country = sanitizeText(req.body.country); }
    if (req.body.city !== undefined) { if (typeof req.body.city !== 'string' || req.body.city.length > 100) throw new BadRequestError('city must be a string (max 100 chars)'); updateData.city = sanitizeText(req.body.city); }
    if (req.body.provider !== undefined) { if (typeof req.body.provider !== 'string' || req.body.provider.length > 100) throw new BadRequestError('provider must be a string (max 100 chars)'); updateData.provider = sanitizeText(req.body.provider); }
    if (req.body.latitude !== undefined) { if (typeof req.body.latitude !== 'number' || !isFinite(req.body.latitude) || req.body.latitude < -90 || req.body.latitude > 90) throw new BadRequestError('latitude must be a finite number between -90 and 90'); updateData.latitude = req.body.latitude; }
    if (req.body.longitude !== undefined) { if (typeof req.body.longitude !== 'number' || !isFinite(req.body.longitude) || req.body.longitude < -180 || req.body.longitude > 180) throw new BadRequestError('longitude must be a finite number between -180 and 180'); updateData.longitude = req.body.longitude; }

    if (Object.keys(updateData).length === 0) throw new BadRequestError('No fields to update');

    const updated = await prisma.infraServer.update({ where: { id }, data: updateData });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
});

// DELETE /admin/infra-servers/:id — delete (superadmin only)
adminRouter.delete('/infra-servers/:id', requireSuperAdmin, async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const existing = await prisma.infraServer.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Infrastructure server');
    await prisma.infraServer.delete({ where: { id } });
    res.json({ success: true, message: 'Infrastructure server deleted' });
  } catch (err) { next(err); }
});

// ─── Ban Management ─────────────────────────────────────────────────────────

adminRouter.get('/bans', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));

    const [bans, total] = await Promise.all([
      prisma.user.findMany({
        where: { bannedAt: { not: null } },
        select: { id: true, username: true, displayName: true, email: true, bannedAt: true, banReason: true },
        orderBy: { bannedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where: { bannedAt: { not: null } } }),
    ]);

    res.json({ success: true, data: bans, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/ip-bans', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));

    const [ipBans, total] = await Promise.all([
      prisma.ipBan.findMany({
        select: { id: true, ip: true, reason: true, bannedBy: true, createdAt: true, creator: { select: { username: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.ipBan.count(),
    ]);

    const data = ipBans.map((b) => ({
      id: b.id,
      ip: b.ip,
      reason: b.reason,
      bannedBy: b.bannedBy,
      bannedByUsername: b.creator?.username ?? 'Deleted admin',
      createdAt: b.createdAt,
    }));

    res.json({ success: true, data, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/ip-bans', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { ip, reason } = req.body;
    if (!ip || typeof ip !== 'string') throw new BadRequestError('IP address is required');

    const trimmedIp = ip.trim();
    if (net.isIP(trimmedIp) === 0) {
      throw new BadRequestError('Invalid IP address format');
    }
    // Every reader (login, register, the socket handshake) looks a ban up by
    // normalizeIp() of the caller's address and IpBan.ip is an exact-match
    // unique column, so a ban stored in the operator's spelling — uppercase
    // hextets, an IPv4-mapped form, an expanded IPv6, a zone id — was a row
    // nothing ever hit: a silently dead ban. Store the canonical form.
    const banIp = normalizeIp(trimmedIp);

    const sanitizedReason = reason ? sanitizeText(reason) : null;

    const ipBan = await prisma.ipBan.upsert({
      where: { ip: banIp },
      create: { ip: banIp, reason: sanitizedReason, bannedBy: req.user!.userId },
      update: { reason: sanitizedReason, bannedBy: req.user!.userId },
    });

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'ip_ban.create',
      targetType: 'ip',
      targetId: banIp,
      metadata: { reason: sanitizedReason },
    });

    res.status(201).json({ success: true, data: ipBan });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/ip-bans/:id', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const ipBan = await prisma.ipBan.findUnique({ where: { id: req.params.id } });
    if (!ipBan) throw new NotFoundError('IP ban');

    await prisma.ipBan.delete({ where: { id: req.params.id } });

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'ip_ban.delete',
      targetType: 'ip',
      targetId: ipBan.ip,
    });

    res.json({ success: true, message: 'IP ban removed' });
  } catch (err) {
    next(err);
  }
});

// ─── Chart Data ─────────────────────────────────────────────────────────────

adminRouter.get('/signups', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days as string, 10) || 30));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const signups = await prisma.$queryRawUnsafe<Array<{ day: string; count: bigint }>>(
      `SELECT DATE(created_at) AS day, COUNT(*) AS count
       FROM users
       WHERE created_at >= $1
       GROUP BY DATE(created_at)
       ORDER BY day ASC`,
      since
    );

    res.json({
      success: true,
      data: signups.map((r) => ({ day: r.day, count: Number(r.count) })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/messages-per-hour', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const hours = Math.min(168, Math.max(1, parseInt(req.query.hours as string, 10) || 24));
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);

    const messages = await prisma.$queryRawUnsafe<Array<{ hour: string; count: bigint }>>(
      `SELECT DATE_TRUNC('hour', created_at) AS hour, COUNT(*) AS count
       FROM messages
       WHERE created_at >= $1
       GROUP BY DATE_TRUNC('hour', created_at)
       ORDER BY hour ASC`,
      since
    );

    res.json({
      success: true,
      data: messages.map((r) => ({ hour: r.hour, count: Number(r.count) })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/server-growth', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days as string, 10) || 30));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const rows = await prisma.$queryRawUnsafe<Array<{ day: string; count: bigint }>>(
      `SELECT DATE(created_at) AS day, COUNT(*) AS count
       FROM servers
       WHERE created_at >= $1
       GROUP BY DATE(created_at)
       ORDER BY day ASC`,
      since
    );

    res.json({
      success: true,
      data: rows.map((r) => ({ day: r.day, count: Number(r.count) })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/top-servers', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit as string, 10) || 10));

    // Aggregate messages and members in separate subqueries. The old double
    // LEFT JOIN produced a cartesian rowset (messages × members per server) that
    // COUNT(DISTINCT) then had to deduplicate — one dashboard load could scan
    // millions of intermediate rows and pin Postgres (MED-12).
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; name: string; message_count: bigint; member_count: bigint }>>(
      `SELECT s.id, s.name,
              COALESCE(mc.message_count, 0) AS message_count,
              COALESCE(smc.member_count, 0) AS member_count
       FROM servers s
       LEFT JOIN (
         SELECT c.server_id, COUNT(m.id) AS message_count
         FROM channels c
         JOIN messages m ON m.channel_id = c.id
         GROUP BY c.server_id
       ) mc ON mc.server_id = s.id
       LEFT JOIN (
         SELECT server_id, COUNT(*) AS member_count
         FROM server_members
         GROUP BY server_id
       ) smc ON smc.server_id = s.id
       ORDER BY COALESCE(mc.message_count, 0) DESC
       LIMIT $1`,
      limit
    );

    res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        messageCount: Number(r.message_count),
        memberCount: Number(r.member_count),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// ─── Storage Management ──────────────────────────────────────────────────────

function classifyKey(key: string): 'avatar' | 'server-icon' | 'attachment' {
  if (key.startsWith('server-icons/')) return 'server-icon';
  if (key.startsWith('attachments/')) return 'attachment';
  return 'avatar';
}

adminRouter.get('/storage/stats', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [objects, usersWithAvatar, serversWithIcon, attachmentKeys] = await Promise.all([
      storeCall(() => listAllS3Objects()),
      prisma.user.findMany({ where: { avatarUrl: { not: null } }, select: { avatarUrl: true } }),
      prisma.server.findMany({ where: { iconUrl: { not: null } }, select: { iconUrl: true } }),
      prisma.messageAttachment.findMany({ where: { expired: false }, select: { s3Key: true } }),
    ]);

    const referencedKeys = new Set<string>();
    for (const u of usersWithAvatar) if (u.avatarUrl) referencedKeys.add(u.avatarUrl);
    for (const s of serversWithIcon) if (s.iconUrl) referencedKeys.add(s.iconUrl);
    for (const a of attachmentKeys) referencedKeys.add(a.s3Key);

    const stats: StorageStats = {
      totalFiles: 0, totalSize: 0,
      avatarCount: 0, avatarSize: 0,
      serverIconCount: 0, serverIconSize: 0,
      attachmentCount: 0, attachmentSize: 0,
      orphanCount: 0, orphanSize: 0,
    };

    for (const obj of objects) {
      stats.totalFiles++;
      stats.totalSize += obj.size;

      const type = classifyKey(obj.key);
      if (type === 'avatar') {
        stats.avatarCount++;
        stats.avatarSize += obj.size;
      } else if (type === 'server-icon') {
        stats.serverIconCount++;
        stats.serverIconSize += obj.size;
      } else {
        stats.attachmentCount++;
        stats.attachmentSize += obj.size;
      }

      if (!referencedKeys.has(obj.key)) {
        stats.orphanCount++;
        stats.orphanSize += obj.size;
      }
    }

    res.json({ success: true, data: stats });
  } catch (err) {
    next(err);
  }
});

let topUploadersCache: { data: StorageTopUploader[]; expiresAt: number } | null = null;
const TOP_UPLOADERS_TTL_MS = 60_000; // 60 seconds

adminRouter.get('/storage/top-uploaders', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    if (topUploadersCache && Date.now() < topUploadersCache.expiresAt) {
      return res.json({ success: true, data: topUploadersCache.data });
    }

    // ── 1. S3-based aggregation for avatars & server-icons ──
    const objects = await storeCall(() => listAllS3Objects());
    const s3EntityMap = new Map<string, { type: 'user' | 'server'; fileCount: number; totalSize: number }>();

    for (const obj of objects) {
      let type: 'user' | 'server';
      let filename: string;

      if (obj.key.startsWith('avatars/')) {
        filename = obj.key.slice('avatars/'.length);
        type = 'user';
      } else if (obj.key.startsWith('server-icons/')) {
        filename = obj.key.slice('server-icons/'.length);
        type = 'server';
      } else {
        continue; // attachments handled via DB below
      }

      // `{id}-{ts}.webp` (an uploaded key) or `{id}-{ts}-{hex}.webp` (an
      // adopted copy): the owner id is everything before the FIRST dash (a
      // cuid holds none)
      const firstDash = filename.indexOf('-');
      if (firstDash <= 0) continue;
      const entityId = filename.slice(0, firstDash);

      const existing = s3EntityMap.get(entityId);
      if (existing) {
        existing.fileCount++;
        existing.totalSize += obj.size;
      } else {
        s3EntityMap.set(entityId, { type, fileCount: 1, totalSize: obj.size });
      }
    }

    // ── 2. DB-based aggregation for attachments ──
    // Aggregated in SQL. The old code grouped by messageId then fetched every
    // message with attachments through an UNBOUNDED `id IN (...)` list — at
    // scale that's a multi-megabyte query that errors out or pins Postgres
    // (MED-12). Two grouped queries return at most one row per user/server.
    const [userRows, serverRows] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{ entity_id: string; file_count: bigint; total_size: bigint }>>(
        `SELECT m.author_id AS entity_id, COUNT(a.id) AS file_count, COALESCE(SUM(a.file_size), 0) AS total_size
         FROM message_attachments a
         JOIN messages m ON m.id = a.message_id
         WHERE a.expired = false
         GROUP BY m.author_id`,
      ),
      prisma.$queryRawUnsafe<Array<{ entity_id: string; file_count: bigint; total_size: bigint }>>(
        `SELECT c.server_id AS entity_id, COUNT(a.id) AS file_count, COALESCE(SUM(a.file_size), 0) AS total_size
         FROM message_attachments a
         JOIN messages m ON m.id = a.message_id
         JOIN channels c ON c.id = m.channel_id
         WHERE a.expired = false
         GROUP BY c.server_id`,
      ),
    ]);

    const userAttachmentMap = new Map<string, { fileCount: number; totalSize: number }>(
      userRows.map((r) => [r.entity_id, { fileCount: Number(r.file_count), totalSize: Number(r.total_size) }]),
    );
    const serverAttachmentMap = new Map<string, { fileCount: number; totalSize: number }>(
      serverRows.map((r) => [r.entity_id, { fileCount: Number(r.file_count), totalSize: Number(r.total_size) }]),
    );

    // ── 3. Merge S3 + attachment data ──
    const mergedUsers = new Map<string, { fileCount: number; totalSize: number }>();
    const mergedServers = new Map<string, { fileCount: number; totalSize: number }>();

    // S3 avatars → users, S3 server-icons → servers
    for (const [entityId, info] of s3EntityMap) {
      const target = info.type === 'user' ? mergedUsers : mergedServers;
      const existing = target.get(entityId);
      if (existing) {
        existing.fileCount += info.fileCount;
        existing.totalSize += info.totalSize;
      } else {
        target.set(entityId, { fileCount: info.fileCount, totalSize: info.totalSize });
      }
    }

    // Attachment data → users
    for (const [userId, info] of userAttachmentMap) {
      const existing = mergedUsers.get(userId);
      if (existing) {
        existing.fileCount += info.fileCount;
        existing.totalSize += info.totalSize;
      } else {
        mergedUsers.set(userId, { fileCount: info.fileCount, totalSize: info.totalSize });
      }
    }

    // Attachment data → servers
    for (const [serverId, info] of serverAttachmentMap) {
      const existing = mergedServers.get(serverId);
      if (existing) {
        existing.fileCount += info.fileCount;
        existing.totalSize += info.totalSize;
      } else {
        mergedServers.set(serverId, { fileCount: info.fileCount, totalSize: info.totalSize });
      }
    }

    // ── 4. Rank first, then resolve names for ONLY the top 10 ──
    // (the old code looked up names for every uploader in the instance)
    const unnamed: Array<Omit<StorageTopUploader, 'entityName'>> = [];
    for (const [entityId, info] of mergedUsers) {
      unnamed.push({ entityId, type: 'user', fileCount: info.fileCount, totalSize: info.totalSize });
    }
    for (const [entityId, info] of mergedServers) {
      unnamed.push({ entityId, type: 'server', fileCount: info.fileCount, totalSize: info.totalSize });
    }
    unnamed.sort((a, b) => b.totalSize - a.totalSize);
    const top = unnamed.slice(0, 10);

    const topUserIds = top.filter((e) => e.type === 'user').map((e) => e.entityId);
    const topServerIds = top.filter((e) => e.type === 'server').map((e) => e.entityId);
    const [users, servers] = await Promise.all([
      topUserIds.length > 0
        ? prisma.user.findMany({ where: { id: { in: topUserIds } }, select: { id: true, username: true } })
        : [],
      topServerIds.length > 0
        ? prisma.server.findMany({ where: { id: { in: topServerIds } }, select: { id: true, name: true } })
        : [],
    ]);
    const nameMap = new Map<string, string>();
    for (const u of users) nameMap.set(u.id, u.username);
    for (const s of servers) nameMap.set(s.id, s.name);

    const data: StorageTopUploader[] = top.map((e) => ({
      ...e,
      entityName: nameMap.get(e.entityId) ?? 'Deleted',
    }));
    topUploadersCache = { data, expiresAt: Date.now() + TOP_UPLOADERS_TTL_MS };

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/storage/files', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const filter = (req.query.filter as string) || 'all';

    const prefix = filter === 'avatars' ? 'avatars/'
      : filter === 'server-icons' ? 'server-icons/'
      : filter === 'attachments' ? 'attachments/'
      : undefined;
    const objects = await storeCall(() => listAllS3Objects(prefix));

    const [usersWithAvatar, serversWithIcon, attachmentRecords] = await Promise.all([
      prisma.user.findMany({ where: { avatarUrl: { not: null } }, select: { id: true, username: true, avatarUrl: true } }),
      prisma.server.findMany({ where: { iconUrl: { not: null } }, select: { id: true, name: true, iconUrl: true } }),
      prisma.messageAttachment.findMany({ select: { s3Key: true, fileName: true, messageId: true, expired: true } }),
    ]);

    const keyToUser = new Map<string, { id: string; name: string }>();
    for (const u of usersWithAvatar) if (u.avatarUrl) keyToUser.set(u.avatarUrl, { id: u.id, name: u.username });
    const keyToServer = new Map<string, { id: string; name: string }>();
    for (const s of serversWithIcon) if (s.iconUrl) keyToServer.set(s.iconUrl, { id: s.id, name: s.name });
    const keyToAttachment = new Map<string, { id: string; name: string; expired: boolean }>();
    for (const a of attachmentRecords) keyToAttachment.set(a.s3Key, { id: a.messageId, name: a.fileName, expired: a.expired });

    let files: StorageFile[] = objects.map((obj) => {
      const type = classifyKey(obj.key);
      const userRef = keyToUser.get(obj.key);
      const serverRef = keyToServer.get(obj.key);
      const attachRef = keyToAttachment.get(obj.key);
      const linked = userRef ?? serverRef ?? (attachRef ? { id: attachRef.id, name: attachRef.name } : null);

      return {
        key: obj.key,
        type,
        size: obj.size,
        lastModified: obj.lastModified,
        linkedEntity: linked?.name ?? null,
        linkedEntityId: linked?.id ?? null,
        isOrphan: !linked,
        isExpired: attachRef?.expired ?? false,
      };
    });

    if (filter === 'orphaned') {
      files = files.filter((f) => f.isOrphan);
    }

    // Sort by lastModified desc (nulls last)
    files.sort((a, b) => {
      const ta = a.lastModified ? new Date(a.lastModified).getTime() : 0;
      const tb = b.lastModified ? new Date(b.lastModified).getTime() : 0;
      return tb - ta;
    });

    const total = files.length;
    const paginated = files.slice((page - 1) * limit, page * limit);

    res.json({ success: true, data: paginated, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/storage/files/*path', async (req: Request<{ path: string[] }>, res: Response, next: NextFunction) => {
  try {
    const pathSegments = req.params.path;
    const key = Array.isArray(pathSegments) ? pathSegments.join('/') : pathSegments as string;
    if (!key || (!VALID_S3_KEY_RE.test(key) && !VALID_ATTACHMENT_KEY_RE.test(key))) {
      throw new BadRequestError('Invalid file key');
    }

    // Nullify or expire DB reference. Who held the key is read first: the
    // update commits, and then connected clients are told (below).
    let formerOwnerIds: string[] = [];
    let formerSpaceIds: string[] = [];
    if (key.startsWith('avatars/')) {
      formerOwnerIds = (await prisma.user.findMany({ where: { avatarUrl: key }, select: { id: true } })).map((u) => u.id);
      await prisma.user.updateMany({ where: { avatarUrl: key }, data: { avatarUrl: null } });
    } else if (key.startsWith('server-icons/')) {
      formerSpaceIds = (await prisma.server.findMany({ where: { iconUrl: key }, select: { id: true } })).map((s) => s.id);
      const cleared = await prisma.server.updateMany({ where: { iconUrl: key }, data: { iconUrl: null } });
      // A space lost its icon: its Explore card changed (never throws)
      if (cleared.count > 0) await bumpDiscoveryPageCache('admin storage delete (space icon)');
    } else if (key.startsWith('attachments/')) {
      await prisma.messageAttachment.updateMany({ where: { s3Key: key }, data: { expired: true } });
    }

    // Connected clients drop the dead key live, like after a profile or space
    // edit. Each step is best effort: the delete has committed. Each former
    // owner is announced as their row reads AFTER the write, so a rename or a
    // new avatar that landed meanwhile is what clients are told.
    if (formerOwnerIds.length > 0) {
      let owners: Array<{ id: string; displayName: string; avatarUrl: string | null }> = [];
      try {
        owners = await prisma.user.findMany({ where: { id: { in: formerOwnerIds } }, select: { id: true, displayName: true, avatarUrl: true } });
      } catch (readErr) {
        console.error('[Admin] Failed to read the profiles to announce after an avatar removal:', describeCaughtError(readErr));
      }
      for (const owner of owners) {
        try {
          await broadcastProfileUpdate(owner.id, { displayName: owner.displayName, avatarUrl: owner.avatarUrl });
        } catch (broadcastErr) {
          console.error('[Admin] Failed to broadcast avatar removal:', describeCaughtError(broadcastErr));
        }
      }
    }
    if (formerSpaceIds.length > 0) {
      try {
        const spaces = await prisma.server.findMany({ where: { id: { in: formerSpaceIds } }, select: serverSelect });
        const io = getIO();
        for (const space of spaces) {
          io.to(`server:${space.id}`).emit(WS_EVENTS.SERVER_UPDATED, space as unknown as Server);
        }
      } catch (broadcastErr) {
        console.error('[Admin] Failed to broadcast space icon removal:', describeCaughtError(broadcastErr));
      }
    }

    await deleteFromS3(key);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'storage.file_delete',
      targetType: 'file',
      targetId: key,
    });

    res.json({ success: true, message: 'File deleted' });
  } catch (err) {
    next(err);
  }
});

// ─── Audit Log ──────────────────────────────────────────────────────────

adminRouter.get('/audit-logs', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const action = (req.query.action as string)?.trim() || '';
    const search = (req.query.search as string)?.trim() || '';

    const where: Record<string, unknown> = {};
    if (action) where.action = action;
    if (search) {
      where.OR = [
        { actor: { username: { contains: search, mode: 'insensitive' } } },
        { targetId: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: { actor: { select: { username: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.auditLog.count({ where }),
    ]);

    const data: AuditLogEntry[] = logs.map((log) => ({
      id: log.id,
      actorId: log.actorId,
      actorUsername: log.actor?.username ?? null,
      action: log.action as AuditLogEntry['action'],
      targetType: log.targetType,
      targetId: log.targetId,
      metadata: log.metadata as Record<string, unknown> | null,
      createdAt: log.createdAt.toISOString(),
    }));

    res.json({ success: true, data, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

// ─── Rate Limit Controls ─────────────────────────────────────────────────────

adminRouter.get('/rate-limits', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: getAllRateLimits() });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/rate-limits/clear-user', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { key } = req.body;
    if (!key || typeof key !== 'string' || key.trim().length === 0) {
      throw new BadRequestError('Provide a user ID or IP address');
    }

    const cleared = await clearUserRateLimits(key.trim());

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'ratelimit.clear_user',
      targetType: 'rate_limit',
      targetId: key.trim(),
      metadata: { keysCleared: cleared },
    });

    res.json({ success: true, data: { cleared }, message: `Cleared ${cleared} rate limit key(s)` });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/rate-limits/:name', async (req: Request<{ name: string }>, res: Response, next: NextFunction) => {
  try {
    const { name } = req.params;
    const { points, duration, blockDuration } = req.body;

    if (points === undefined && duration === undefined && blockDuration === undefined) {
      throw new BadRequestError('Provide at least one of: points, duration, blockDuration');
    }

    await updateRateLimit(name, { points, duration, blockDuration });

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'ratelimit.update',
      targetType: 'rate_limit',
      targetId: name,
      metadata: { points, duration, blockDuration },
    });

    res.json({ success: true, message: `Rate limit "${name}" updated` });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/rate-limits/:name/reset', async (req: Request<{ name: string }>, res: Response, next: NextFunction) => {
  try {
    const { name } = req.params;
    await resetRateLimit(name);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'ratelimit.reset',
      targetType: 'rate_limit',
      targetId: name,
    });

    res.json({ success: true, message: `Rate limit "${name}" reset to default` });
  } catch (err) {
    next(err);
  }
});

// ─── Feature Flags ──────────────────────────────────────────────────────────

adminRouter.get('/feature-flags', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: getAllFeatureFlags() });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/feature-flags/:name', async (req: Request<{ name: string }>, res: Response, next: NextFunction) => {
  try {
    const { name } = req.params;
    const { enabled } = req.body;

    if (typeof enabled !== 'boolean') {
      throw new BadRequestError('Provide a boolean "enabled" value');
    }

    await updateFeatureFlag(name, enabled);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'feature_flag.update',
      targetType: 'feature_flag',
      targetId: name,
      metadata: { enabled },
    });

    res.json({ success: true, message: `Feature "${name}" ${enabled ? 'enabled' : 'disabled'}` });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/feature-flags/:name/reset', async (req: Request<{ name: string }>, res: Response, next: NextFunction) => {
  try {
    const { name } = req.params;
    await resetFeatureFlag(name);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'feature_flag.reset',
      targetType: 'feature_flag',
      targetId: name,
    });

    res.json({ success: true, message: `Feature "${name}" reset to default` });
  } catch (err) {
    next(err);
  }
});

// ─── Scheduled jobs ─────────────────────────────────────────────────────────
// The registry's jobs (utils/jobs.ts), their runs and their switch (the
// statements: utils/jobStore.ts). Every administrator may read; switching a
// job changes what the platform keeps (the session sweep, the hygiene sweep,
// the retention jobs), so only a superadmin may switch one.

/** The largest id a run can have (job_runs.id is an INTEGER). */
const JOB_RUN_ID_MAX = 2_147_483_647;

/** `limit`: absent is the default; otherwise a whole number from 1 to JOB_RUNS_PAGE_MAX. */
function readJobRunsLimit(raw: unknown): number {
  if (raw === undefined) return JOB_RUNS_PAGE_DEFAULT;
  const n = typeof raw === 'string' && /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= JOB_RUNS_PAGE_MAX)) throw new BadRequestError(`limit must be a whole number from 1 to ${JOB_RUNS_PAGE_MAX}`);
  return n;
}

/** `before`: absent for the first page; otherwise the id of a run (the `nextCursor` of the page before). */
function readJobRunsBefore(raw: unknown): number | null {
  if (raw === undefined) return null;
  const n = typeof raw === 'string' && /^\d{1,10}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= JOB_RUN_ID_MAX)) throw new BadRequestError('before must be a run id');
  return n;
}

adminRouter.get('/jobs', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await listAdminJobs(JOBS) });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/jobs/:name/runs', async (req: Request<{ name: string }>, res: Response, next: NextFunction) => {
  try {
    const definition = jobDefinition(req.params.name);
    if (!definition) throw new NotFoundError('Job');
    const limit = readJobRunsLimit(req.query.limit);
    const before = readJobRunsBefore(req.query.before);
    res.json({ success: true, data: await readJobRunsPage(definition, limit, before) });
  } catch (err) {
    next(err);
  }
});

// Every refusal is a 400 here, an unknown job's too: the write names its job in the path
adminRouter.put('/jobs/:name', requireSuperAdmin, async (req: Request<{ name: string }>, res: Response, next: NextFunction) => {
  try {
    const definition = jobDefinition(req.params.name);
    if (!definition) throw new BadRequestError('Unknown job');
    if (!definition.switchable) throw new BadRequestError('This job cannot be switched');
    const { mode } = (req.body ?? {}) as { mode?: unknown };
    if (!isJobMode(mode)) throw new BadRequestError('Provide a mode: "off", "count" or "on"');
    if (mode === 'count' && !definition.supportsCountOnly) throw new BadRequestError('This job has no count mode');

    const actorId = req.user!.userId;
    const before = await prisma.jobSetting.findUnique({ where: { job: definition.name }, select: { mode: true } });
    // The RAW stored value (a job with no row was in its default mode)
    const oldMode = before ? before.mode : definition.defaultMode;
    const setAt = new Date();
    await writeJobMode(definition.name, mode, actorId, setAt);

    logAuditEvent({
      actorId,
      action: 'job.update',
      targetType: 'job',
      targetId: definition.name,
      metadata: { oldMode, newMode: mode },
    });

    // The switch is written and audited: a re-read that fails never reports it as failed
    let job;
    try {
      [job] = await listAdminJobs([definition]);
    } catch (err) {
      console.warn(`[Admin] The job ${definition.name} was switched, but the list could not be read again: ${describeCaughtError(err)}`);
      job = jobAsWritten(definition, mode, { id: actorId, username: req.user!.username }, setAt);
    }
    res.json({ success: true, data: job });
  } catch (err) {
    next(err);
  }
});

// ─── Data Export ─────────────────────────────────────────────────────────────

// Exports read whole tables. Fetching them as one statement pins Postgres and
// can exceed statement timeouts at scale (MED-12) — page through by id in
// fixed-size batches instead. A page is the rows whose id is GREATER than the
// last id of the page before (a keyset: the helper hands each caller that
// `where` fragment, never a cursor row), so a row deleted at a page boundary
// cannot end the export early. The response still contains the full dataset
// (that's what an export is), but each query stays bounded.
const EXPORT_BATCH_SIZE = 1000;

async function collectInBatches<T extends { id: string }>(
  fetchPage: (after: { id?: { gt: string } }, take: number) => Promise<T[]>,
): Promise<T[]> {
  const all: T[] = [];
  let after: { id?: { gt: string } } = {};
  for (;;) {
    const page = await fetchPage(after, EXPORT_BATCH_SIZE);
    all.push(...page);
    if (page.length < EXPORT_BATCH_SIZE) return all;
    after = { id: { gt: page[page.length - 1].id } };
  }
}

adminRouter.get('/export/users', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const users = await collectInBatches((after, take) => prisma.user.findMany({
      where: after,
      select: {
        id: true, username: true, displayName: true, email: true, avatarUrl: true,
        role: true, status: true, isSupporter: true, supporterTier: true, bannedAt: true, banReason: true, createdAt: true,
      },
      orderBy: { id: 'asc' },
      take,
    }));
    res.json({ success: true, data: users });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/export/servers', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const servers = await collectInBatches((after, take) => prisma.server.findMany({
      where: after,
      select: {
        id: true, name: true, iconUrl: true, ownerId: true, createdAt: true,
        owner: { select: { username: true } },
        _count: { select: { members: true, channels: true } },
      },
      orderBy: { id: 'asc' },
      take,
    }));

    // Per-server message counts in ONE grouped query. The old code grouped ALL
    // messages by channel and fetched every channel row to remap channel → server.
    const messageCountRows = await prisma.$queryRawUnsafe<Array<{ server_id: string; message_count: bigint }>>(
      `SELECT c.server_id, COUNT(m.id) AS message_count
       FROM channels c
       JOIN messages m ON m.channel_id = c.id
       GROUP BY c.server_id`,
    );
    const serverMessageCounts = new Map(messageCountRows.map((r) => [r.server_id, Number(r.message_count)]));

    const data = servers.map((s) => ({
      id: s.id,
      name: s.name,
      iconUrl: s.iconUrl,
      ownerId: s.ownerId,
      ownerUsername: s.owner.username,
      memberCount: s._count.members,
      channelCount: s._count.channels,
      messageCount: serverMessageCounts.get(s.id) || 0,
      createdAt: s.createdAt,
    }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/export/bans', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const bans = await collectInBatches((after, take) => prisma.user.findMany({
      where: { bannedAt: { not: null }, ...after },
      select: { id: true, username: true, displayName: true, email: true, bannedAt: true, banReason: true },
      orderBy: { id: 'asc' },
      take,
    }));
    res.json({ success: true, data: bans });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/export/ip-bans', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const ipBans = await collectInBatches((after, take) => prisma.ipBan.findMany({
      where: after,
      select: { id: true, ip: true, reason: true, bannedBy: true, createdAt: true, creator: { select: { username: true } } },
      orderBy: { id: 'asc' },
      take,
    }));

    const data = ipBans.map((b) => ({
      id: b.id,
      ip: b.ip,
      reason: b.reason,
      bannedBy: b.bannedBy,
      bannedByUsername: b.creator?.username ?? 'Deleted admin',
      createdAt: b.createdAt,
    }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// ─── Announcements ──────────────────────────────────────────────────────────

interface AnnouncementRow {
  id: string;
  title: string;
  content: string;
  type: string;
  scope: string;
  serverIds: string[];
  createdById: string;
  createdBy?: { username: string };
  publishedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  legalDoc?: string | null;
}

function mapAnnouncement(a: AnnouncementRow): Announcement {
  return {
    id: a.id,
    title: a.title,
    content: a.content,
    type: a.type as AnnouncementType,
    scope: a.scope as AnnouncementScope,
    serverIds: a.serverIds,
    createdById: a.createdById,
    createdByUsername: a.createdBy?.username ?? 'Deleted',
    publishedAt: a.publishedAt ? a.publishedAt.toISOString() : null,
    expiresAt: a.expiresAt ? a.expiresAt.toISOString() : null,
    createdAt: a.createdAt.toISOString(),
    legalDoc: isAnnouncementLegalDoc(a.legalDoc) ? a.legalDoc : null,
  };
}

function broadcastAnnouncement(announcement: Announcement) {
  const io = getIO();
  if (announcement.scope === 'global') {
    io.emit(WS_EVENTS.ANNOUNCEMENT_NEW, announcement);
  } else {
    for (const serverId of announcement.serverIds) {
      io.to(`server:${serverId}`).emit(WS_EVENTS.ANNOUNCEMENT_NEW, announcement);
    }
  }
}

adminRouter.get('/announcements', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const filter = (req.query.filter as string) || 'all';

    const now = new Date();
    const where: Record<string, unknown> = {};

    if (filter === 'active') {
      where.publishedAt = { not: null };
      where.OR = [{ expiresAt: null }, { expiresAt: { gt: now } }];
    } else if (filter === 'draft') {
      where.publishedAt = null;
    } else if (filter === 'expired') {
      where.publishedAt = { not: null };
      where.expiresAt = { lte: now };
    }

    const [announcements, total] = await Promise.all([
      prisma.announcement.findMany({
        where,
        include: { createdBy: { select: { username: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.announcement.count({ where }),
    ]);

    const data = announcements.map(mapAnnouncement);

    res.json({ success: true, data, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/announcements', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { title, content, type, scope, serverIds, expiresAt, publish, legalDoc } = req.body;

    // Validate
    if (!title || typeof title !== 'string') throw new BadRequestError('Title is required');
    const sanitizedTitle = sanitizeText(title);
    if (sanitizedTitle.length < LIMITS.ANNOUNCEMENT_TITLE_MIN || sanitizedTitle.length > LIMITS.ANNOUNCEMENT_TITLE_MAX) {
      throw new BadRequestError(`Title must be ${LIMITS.ANNOUNCEMENT_TITLE_MIN}-${LIMITS.ANNOUNCEMENT_TITLE_MAX} characters`);
    }

    if (!content || typeof content !== 'string') throw new BadRequestError('Content is required');
    const sanitizedContent = sanitizeText(content);
    if (sanitizedContent.length < 1 || sanitizedContent.length > LIMITS.ANNOUNCEMENT_CONTENT_MAX) {
      throw new BadRequestError(`Content must be 1-${LIMITS.ANNOUNCEMENT_CONTENT_MAX} characters`);
    }

    const validTypes = ['info', 'warning', 'maintenance'];
    if (type && !validTypes.includes(type)) throw new BadRequestError('Type must be info, warning, or maintenance');

    const validScopes = ['global', 'servers'];
    if (scope && !validScopes.includes(scope)) throw new BadRequestError('Scope must be global or servers');

    // undefined, null and '' mean no document; anything else must be on the shared list.
    let annLegalDoc: AnnouncementLegalDoc | null = null;
    if (legalDoc !== undefined && legalDoc !== null && legalDoc !== '') {
      if (!isAnnouncementLegalDoc(legalDoc)) {
        throw new BadRequestError(`legalDoc must be one of: ${ANNOUNCEMENT_LEGAL_DOCS.join(', ')}`);
      }
      annLegalDoc = legalDoc;
    }

    const annScope = scope || 'global';
    let annServerIds: string[] = [];

    if (annScope === 'servers') {
      if (!Array.isArray(serverIds) || serverIds.length === 0) {
        throw new BadRequestError('serverIds required when scope is "servers"');
      }
      const existingServers = await prisma.server.findMany({
        where: { id: { in: serverIds } },
        select: { id: true },
      });
      if (existingServers.length !== serverIds.length) {
        throw new BadRequestError('One or more server IDs are invalid');
      }
      annServerIds = serverIds;
    }

    let parsedExpiry: Date | undefined;
    if (expiresAt) {
      parsedExpiry = new Date(expiresAt);
      if (isNaN(parsedExpiry.getTime()) || parsedExpiry <= new Date()) {
        throw new BadRequestError('expiresAt must be a valid future date');
      }
    }

    const announcement = await prisma.announcement.create({
      data: {
        title: sanitizedTitle,
        content: sanitizedContent,
        type: type || 'info',
        scope: annScope,
        serverIds: annServerIds,
        createdById: req.user!.userId,
        publishedAt: publish ? new Date() : undefined,
        expiresAt: parsedExpiry,
        legalDoc: annLegalDoc,
      },
      include: { createdBy: { select: { username: true } } },
    });

    const mapped = mapAnnouncement(announcement);

    if (publish) {
      broadcastAnnouncement(mapped);
      logAuditEvent({
        actorId: req.user!.userId,
        action: 'announcement.publish',
        targetType: 'announcement',
        targetId: announcement.id,
        metadata: { title: sanitizedTitle, scope: annScope, legalDoc: annLegalDoc },
      });
    } else {
      logAuditEvent({
        actorId: req.user!.userId,
        action: 'announcement.create',
        targetType: 'announcement',
        targetId: announcement.id,
        metadata: { title: sanitizedTitle, scope: annScope, legalDoc: annLegalDoc },
      });
    }

    res.status(201).json({ success: true, data: mapped });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/announcements/:id/publish', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const announcement = await prisma.announcement.findUnique({
      where: { id: req.params.id },
      include: { createdBy: { select: { username: true } } },
    });
    if (!announcement) throw new NotFoundError('Announcement');
    if (announcement.publishedAt) throw new BadRequestError('Announcement is already published');

    const updated = await prisma.announcement.update({
      where: { id: req.params.id },
      data: { publishedAt: new Date() },
      include: { createdBy: { select: { username: true } } },
    });

    const mapped = mapAnnouncement(updated);
    broadcastAnnouncement(mapped);

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'announcement.publish',
      targetType: 'announcement',
      targetId: announcement.id,
      metadata: { title: announcement.title, scope: announcement.scope },
    });

    res.json({ success: true, data: mapped });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/announcements/:id', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const announcement = await prisma.announcement.findUnique({ where: { id: req.params.id } });
    if (!announcement) throw new NotFoundError('Announcement');

    await prisma.announcement.delete({ where: { id: req.params.id } });

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'announcement.delete',
      targetType: 'announcement',
      targetId: announcement.id,
      metadata: { title: announcement.title },
    });

    res.json({ success: true, message: 'Announcement deleted' });
  } catch (err) {
    next(err);
  }
});

// Manual trigger for the same sweep the scheduler runs nightly. Deliberately
// shares the same functions rather than reimplementing them: the age gate, the
// list-before-DB ordering and the cluster lock are what stop it deleting an
// upload whose message has not been sent yet or racing the nightly run, and an
// operator-initiated sweep must not skip any of them.
// `?dryRun=1` reports what would go without deleting anything. `?force=1`
// lifts the proportional bound (never the absolute ceiling) for a bucket that
// genuinely is mostly orphans — a first-ever sweep — and exists ONLY here: the
// nightly path cannot pass it.
adminRouter.post('/storage/cleanup-orphans', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
    const force = req.query.force === '1' || req.query.force === 'true';
    // A destructive run takes the SAME cluster lock the nightly one does, and
    // answers 409 rather than starting a second full-bucket scan from a second
    // snapshot. Without it an operator clicking through nginx's 60s read
    // timeout adds a concurrent scan per retry, and each run's audit row claims
    // the full orphan count as its own. Dry runs stay unlocked — they delete
    // nothing, so there is no concurrency to guard, and an operator must always
    // be able to look.
    const result = dryRun
      ? await runOrphanCleanup({ dryRun: true })
      : await runJobByHand('orphan-cleanup', (run) => runScheduledOrphanCleanup({ force, run }));
    if (result.skipped === 'not-leader') {
      res.status(409).json({ success: false, error: 'An orphan sweep is already running. Try again once it finishes.' });
      return;
    }

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'storage.cleanup_orphans',
      targetType: 'storage',
      metadata: { found: result.orphaned, deleted: result.deleted, withinGrace: result.tooYoung, dryRun, force, skipped: result.skipped ?? null },
    });

    res.json({ success: true, data: { found: result.orphaned, deleted: result.deleted, scanned: result.scanned, withinGrace: result.tooYoung, notOurs: result.foreign, dryRun, force, skipped: result.skipped ?? null } });
  } catch (err) {
    next(err);
  }
});

// ─── Reports / Moderation Queue ──────────────────────────────────────────────

/** A ban asked of a report whose reported account was deleted: the report outlives it, nobody is left to ban. */
const REPORTED_ACCOUNT_DELETED_MESSAGE = 'The reported account has been deleted and cannot be banned';

adminRouter.get('/reports', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const filter = (req.query.filter as string) || 'all';

    const where: Record<string, unknown> = {};
    if (filter === 'pending' || filter === 'resolved' || filter === 'dismissed') {
      where.status = filter;
    }

    const [reports, total] = await Promise.all([
      prisma.report.findMany({
        where,
        include: {
          reporter: { select: { id: true, username: true } },
          reportedUser: { select: { id: true, username: true } },
          resolvedBy: { select: { id: true, username: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.report.count({ where }),
    ]);

    // When each report kept after an account's deletion will be deleted, by
    // the retention job's own arithmetic, from the marks read above
    const expiries = await reportExpiries(reports);

    const data = reports.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      reason: r.reason,
      // A side whose account was deleted is NULL (#48): the reporter is then
      // shown as a deleted account, the reported account by the username the
      // report keeps. A report filed by a server older than that column has
      // no username yet, while its account lives: the account names it.
      reporterId: r.reporterId,
      reporterUsername: r.reporter?.username ?? null,
      reportedUserId: r.reportedUserId,
      reportedUsername: r.reportedUser?.username ?? r.reportedUsername ?? '',
      reporterDeletedAt: r.reporterDeletedAt?.toISOString() ?? null,
      reportedUserDeletedAt: r.reportedUserDeletedAt?.toISOString() ?? null,
      expiresAt: expiries.get(r.id)?.toISOString() ?? null,
      messageId: r.messageId,
      messageContent: r.messageContent,
      contentSource: r.contentSource,
      channelId: r.channelId,
      conversationId: r.conversationId,
      serverId: r.serverId,
      resolvedById: r.resolvedById,
      resolvedByUsername: r.resolvedBy?.username ?? null,
      resolution: r.resolution,
      createdAt: r.createdAt.toISOString(),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
    }));

    res.json({ success: true, data, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/reports/:id/resolve', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { resolution, action, deleteMessage } = req.body;

    const report = await prisma.report.findUnique({ where: { id } });
    if (!report) throw new NotFoundError('Report');
    if (report.status !== 'pending') throw new BadRequestError('Report is already processed');

    const sanitizedResolution = resolution ? sanitizeText(resolution) : 'Resolved';

    // Pre-validate the optional ban action BEFORE mutating anything, applying the
    // same self/hierarchy rules as the canonical POST /users/:userId/ban route.
    // Throwing here (rather than silently skipping) means a disallowed ban leaves
    // the report untouched and gives the admin explicit feedback.
    let banTarget: { id: string; role: string } | null = null;
    if (action === 'ban') {
      // A report kept after its reported account was deleted names nobody to
      // ban (#48)
      if (report.reportedUserId === null) throw new BadRequestError(REPORTED_ACCOUNT_DELETED_MESSAGE);
      if (report.reportedUserId === req.user!.userId) throw new ForbiddenError('Cannot ban yourself');
      banTarget = await prisma.user.findUnique({
        where: { id: report.reportedUserId },
        select: { id: true, role: true },
      });
      if (banTarget) {
        if (banTarget.role === 'superadmin') throw new ForbiddenError('Cannot ban a super admin');
        if (banTarget.role === 'admin' && req.user!.role !== 'superadmin') throw new ForbiddenError('Only super admins can ban other admins');
      }
    }

    // Read before the transaction what its writes take away: the reported
    // message (its rooms are told after the commit) and the keys of its
    // attachment files (deleted after it), the banned account's pending join
    // requests (their moderators are told after it)
    const message = deleteMessage && report.messageId
      ? await prisma.message.findUnique({ where: { id: report.messageId }, select: { id: true, channelId: true, conversationId: true, createdAt: true } })
      : null;
    const attachmentKeys = message ? await collectAttachmentKeys({ id: message.id }) : [];
    const bannedPending = banTarget
      ? await prisma.serverJoinRequest.findMany({ where: { userId: banTarget.id, status: 'pending' }, select: { serverId: true } })
      : [];

    // ONE transaction holds the whole resolution: the report resolved, the
    // optional message delete, the optional ban (the canonical ban route's
    // writes: webhook URLs disarmed, account banned, join requests withdrawn)
    // and both audit rows. Before, each was its own write and the audit rows
    // came last, after awaits that could throw: a failing step answered 500
    // with the ban committed and neither `user.ban` nor `report.resolve`
    // recorded. Run again whole when PostgreSQL aborts it to break a
    // deadlock (an account deletion that keeps reports holds the reported
    // messages of its reports: utils/accountDeletion.ts names the cycles);
    // every decision a concurrent write can change is made inside, on each
    // attempt (the report read again, the message to delete, the transition
    // out of pending), and nothing outside it runs before it commits.
    const { messageDeleted, disarmedServerIds } = await retryOnTransactionConflict(() => prisma.$transaction(async (tx) => {
      // The account rows FIRST (lockAccountRows), as on the ban route: the
      // reported account's (the one banned, and the author whose deletion
      // cascades to the message and the report) and the reporter's (whose
      // deletion cascades to the report and, for a DM, to the message). An
      // account deletion takes its row first, then reaches these rows through
      // its foreign keys; taking them before the account row formed a cycle.
      // Only the account being banned is written ('update'); the reporter,
      // and a reported account this resolution does not ban, only have to
      // outlive it ('keep'), so their own writes (presence) never wait here.
      const locked = await lockAccountRows(tx, [
        { id: report.reportedUserId, mode: banTarget ? 'update' : 'keep' },
        { id: report.reporterId, mode: 'keep' },
      ]);
      // The report again, now that both accounts are held: from here on
      // neither side can change (an account deletion turns a side NULL, or
      // takes the report with it, only after it holds that account's row), so
      // what follows is decided from this read, never from the one above. A
      // plain read: a lock on the report row here, before the message row,
      // would close the cycle the message lock below avoids.
      const current = await tx.report.findUnique({
        where: { id },
        select: { reporterId: true, reportedUserId: true, messageId: true },
      });
      // Gone with an account deleted since the read above (unless a deletion
      // keeps it, a report goes with its accounts), or still naming an
      // account that is gone: the route's not-found, never a 500 from the
      // writes below
      if (!current || [current.reportedUserId, current.reporterId].some((uid) => uid && !locked.has(uid))) throw new NotFoundError('Report');
      // Kept after its reported account was deleted since the read above
      // (#48): nobody is left to ban, and nothing is written
      if (action === 'ban' && current.reportedUserId === null) throw new BadRequestError(REPORTED_ACCOUNT_DELETED_MESSAGE);
      // The message to delete is the one the report names NOW: one a
      // deletion unlinked from it (its author's account deleted: the message
      // went with it, or stays as a placeholder in a direct conversation kept
      // for the other person) is not this resolution's to delete
      const target = message && current.messageId === message.id ? message : null;
      const disarmed = banTarget ? await disarmWebhookRowsHeldBy(tx, banTarget.id) : [];
      // The reported message's row BEFORE the report's, in the order its
      // author's own delete takes them (the message row, then the report
      // through the foreign key's SET NULL): taking the report first and the
      // message second closed a cycle with that delete. Only locked here, the
      // same lock its DELETE takes: the pending check below still decides
      // before anything is deleted.
      if (target) await tx.$queryRaw`SELECT id FROM messages WHERE id = ${target.id} FOR UPDATE`;
      // Only from pending, re-checked by the write itself: a second resolve or
      // a dismiss that committed since the read above leaves nothing to
      // transition, and this whole resolution rolls back (ban included) with
      // the answer the read gives
      const transitioned = await tx.report.updateMany({
        where: { id, status: 'pending' },
        data: {
          status: 'resolved',
          resolvedById: req.user!.userId,
          resolvedAt: new Date(),
          resolution: sanitizedResolution,
        },
      });
      if (transitioned.count === 0) throw new BadRequestError('Report is already processed');
      // deleteMany: a message its author deleted meanwhile is not an error
      const deleted = target ? (await tx.message.deleteMany({ where: { id: target.id } })).count > 0 : false;
      if (banTarget) {
        await tx.user.update({
          where: { id: banTarget.id },
          data: { bannedAt: new Date(), banReason: `Report resolved: ${sanitizedResolution}`, tokenVersion: { increment: 1 } },
        });
        await tx.serverJoinRequest.deleteMany({ where: { userId: banTarget.id } });
        await tx.auditLog.create({
          data: auditLogData({
            actorId: req.user!.userId,
            action: 'user.ban',
            targetType: 'user',
            targetId: banTarget.id,
            metadata: { reason: `Report resolved: ${sanitizedResolution}`, webhooksDisarmed: disarmed.length },
          }),
        });
      }
      await tx.auditLog.create({
        data: auditLogData({
          actorId: req.user!.userId,
          action: 'report.resolve',
          targetType: 'report',
          targetId: id,
          // What this resolution deleted, not what it asked for: a message its
          // author deleted meanwhile, or one the report no longer names, was
          // not deleted here
          metadata: { resolution: sanitizedResolution, action: action ?? null, messageDeleted: deleted },
        }),
      });
      return { messageDeleted: deleted, disarmedServerIds: disarmed };
    }, BAN_TRANSACTION_OPTIONS), `[Admin] The resolution of report ${id}`);

    // Committed. A ban signs the account out everywhere FIRST, right after
    // the commit (never throws). Everything after is best effort, each step
    // on its own: one that throws is logged and never answers 500 for a
    // resolution that holds.
    if (banTarget) forceLogoutUser(banTarget.id, 'Your account has been banned');

    if (message && messageDeleted) {
      // The files after the row, as on the author's own delete
      deleteAttachmentBlobs(attachmentKeys, '[Admin]', `reported message ${message.id}`);
      try {
        const io = getIO();
        if (message.channelId) {
          io.to(`channel:${message.channelId}`).emit(WS_EVENTS.MESSAGE_DELETE, { messageId: message.id, channelId: message.channelId });
        } else if (message.conversationId) {
          // not to a side that cleared the row from their history (#47): the
          // audience as it stands now (utils/conversationAudience.ts)
          const audience = await readConversationAudience(message.conversationId);
          viewersRoom(io, message.conversationId, audience, message.createdAt)
            .emit(WS_EVENTS.DM_MESSAGE_DELETE, { messageId: message.id, conversationId: message.conversationId });
        }
      } catch (err) {
        console.error(`[Admin] Report ${id} resolved, but the message delete notice failed:`, describeCaughtError(err));
      }
    }

    // The same fan-out as the canonical ban route
    if (banTarget) await announceCommittedBan(banTarget.id, disarmedServerIds, bannedPending);

    try {
      const pendingCount = await prisma.report.count({ where: { status: 'pending' } });
      getIO().to('admin:reports').emit('report:new', { total: pendingCount });
    } catch (err) {
      console.error(`[Admin] Report ${id} resolved, but the pending-report count update failed:`, describeCaughtError(err));
    }

    res.json({ success: true, message: 'Report resolved' });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/reports/:id/dismiss', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;

    const report = await prisma.report.findUnique({ where: { id } });
    if (!report) throw new NotFoundError('Report');
    if (report.status !== 'pending') throw new BadRequestError('Report is already processed');

    // Only from pending, as a resolve: a resolve or another dismiss that
    // committed since the read above must not be overwritten. The update is
    // the decision, on the row as it stands under its own lock, and nothing
    // in it depends on the report's accounts: one kept after an account's
    // deletion (#48) is dismissed like any other.
    const transitioned = await prisma.report.updateMany({
      where: { id, status: 'pending' },
      data: {
        status: 'dismissed',
        resolvedById: req.user!.userId,
        resolvedAt: new Date(),
      },
    });
    if (transitioned.count === 0) throw new BadRequestError('Report is already processed');

    logAuditEvent({
      actorId: req.user!.userId,
      action: 'report.dismiss',
      targetType: 'report',
      targetId: id,
    });

    const pendingCount = await prisma.report.count({ where: { status: 'pending' } });
    getIO().to('admin:reports').emit('report:new', { total: pendingCount });

    res.json({ success: true, message: 'Report dismissed' });
  } catch (err) {
    next(err);
  }
});

// ─── Support Tickets ────────────────────────────────────────────────────────

const supportAuthorSelect = {
  select: { id: true, username: true, displayName: true, avatarUrl: true, role: true, isSupporter: true, supporterTier: true },
};

interface SupportMessageRow {
  id: string;
  ticketId: string;
  authorId: string;
  content: string;
  type: string;
  createdAt: Date;
  author: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    role: string;
    isSupporter: boolean;
    supporterTier: string | null;
  };
}

function mapSupportMessage(m: SupportMessageRow): SupportMessageData {
  return {
    id: m.id,
    ticketId: m.ticketId,
    authorId: m.authorId,
    content: m.content,
    type: m.type as SupportMessageData['type'],
    createdAt: m.createdAt.toISOString(),
    author: { ...m.author, role: m.author.role as SupportMessageData['author']['role'] },
  };
}

/**
 * The room support:{id} is for the requester and the claiming admin only. When a claim takes a
 * ticket over, the previous claimer's sockets leave it: this node's now, then every node's, through
 * the user room (never fetchSockets). Best effort: the claim has already been written. A previous
 * claimer who is also the ticket's requester (an admin who opened their own ticket) stays: they
 * are still the requester.
 */
function removePreviousClaimerFromRoom(previousClaimerId: string | null, newClaimerId: string, requesterId: string, ticketId: string): void {
  if (!previousClaimerId || previousClaimerId === newClaimerId || previousClaimerId === requesterId) return;
  try {
    const io = getIO();
    io.local.in(`user:${previousClaimerId}`).socketsLeave(`support:${ticketId}`);
    io.in(`user:${previousClaimerId}`).socketsLeave(`support:${ticketId}`);
  } catch (err) {
    console.error('[Admin] Failed to remove the previous claimer from the support room:', describeCaughtError(err));
  }
}

async function emitSupportTicketCount() {
  const total = await prisma.supportTicket.count({ where: { status: { in: ['open', 'claimed'] } } });
  getIO().to('admin:support').emit(WS_EVENTS.SUPPORT_TICKET_NEW, { total });
}

adminRouter.get('/support/tickets', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const status = (req.query.status as string) || 'all';

    const where: Record<string, unknown> = {};
    if (status === 'open' || status === 'claimed' || status === 'closed') {
      where.status = status;
    }

    const [tickets, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        include: {
          user: { select: { id: true, username: true, displayName: true, avatarUrl: true } },
          claimedBy: { select: { id: true, username: true } },
          messages: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { content: true, createdAt: true },
          },
        },
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.supportTicket.count({ where }),
    ]);

    const data = tickets.map((t) => ({
      id: t.id,
      userId: t.userId,
      username: t.user.username,
      displayName: t.user.displayName,
      avatarUrl: t.user.avatarUrl,
      status: t.status,
      claimedById: t.claimedById,
      claimedByUsername: t.claimedBy?.username ?? null,
      lastMessage: t.messages[0]?.content ?? null,
      lastMessageAt: t.messages[0]?.createdAt?.toISOString() ?? null,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    }));

    res.json({ success: true, data, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/support/tickets/:id/claim', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const adminUserId = req.user!.userId;

    const ticket = await prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundError('Ticket');
    if (ticket.status === 'closed') throw new BadRequestError('Ticket is closed');

    const updated = await prisma.supportTicket.update({
      where: { id },
      data: { status: 'claimed', claimedById: adminUserId, claimedAt: new Date() },
    });

    removePreviousClaimerFromRoom(ticket.claimedById, adminUserId, ticket.userId, id);

    const adminUser = await prisma.user.findUnique({ where: { id: adminUserId }, select: { username: true } });

    // System message
    const sysMsg = await prisma.supportMessage.create({
      data: { ticketId: id, authorId: adminUserId, content: `Staff member ${adminUser?.username} has joined the conversation`, type: 'system' },
      include: { author: supportAuthorSelect },
    });

    // Join admin socket to support room BEFORE emitting events
    const io = getIO();
    io.in(`user:${adminUserId}`).socketsJoin(`support:${id}`);

    const claimPayload = mapSupportMessage(sysMsg);
    io.to(`support:${id}`).emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, claimPayload);
    io.to('admin:support').emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, claimPayload);
    const statusPayload = { ticketId: id, status: 'claimed' as const, claimedById: adminUserId, claimedByUsername: adminUser?.username };
    io.to(`support:${id}`).emit(WS_EVENTS.SUPPORT_STATUS_CHANGE, statusPayload);
    io.to('admin:support').emit(WS_EVENTS.SUPPORT_STATUS_CHANGE, statusPayload);

    await emitSupportTicketCount();

    logAuditEvent({
      actorId: adminUserId,
      action: 'support.claim',
      targetType: 'support_ticket',
      targetId: id,
      metadata: { userId: ticket.userId },
    });

    res.json({ success: true, data: { id: updated.id, status: updated.status } });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/support/tickets/:id/messages', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const before = req.query.before as string | undefined;
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 50, 100);

    const ticket = await prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundError('Ticket');

    // Join admin socket to the ticket room so they receive real-time messages
    const adminUserId = req.user!.userId;
    getIO().in(`user:${adminUserId}`).socketsJoin(`support:${id}`);

    const where: Record<string, unknown> = { ticketId: id };
    if (before) {
      const beforeDate = new Date(before);
      if (isNaN(beforeDate.getTime())) throw new BadRequestError('Invalid before date');
      where.createdAt = { lt: beforeDate };
    }

    const messages = await prisma.supportMessage.findMany({
      where,
      include: { author: supportAuthorSelect },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
    });

    const hasMore = messages.length > limit;
    if (hasMore) messages.pop();

    res.json({
      success: true,
      data: messages.reverse().map(mapSupportMessage),
      hasMore,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/support/tickets/:id/messages', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const adminUserId = req.user!.userId;

    const ticket = await prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundError('Ticket');
    if (ticket.status === 'closed') throw new BadRequestError('Ticket is closed');

    // Validate the reply BEFORE anything is written or announced: a refused reply must not claim the ticket
    const content = sanitizeText(req.body.content ?? '');
    if (content.length < LIMITS.SUPPORT_MESSAGE_MIN || content.length > LIMITS.SUPPORT_MESSAGE_MAX) {
      throw new BadRequestError(`Message must be ${LIMITS.SUPPORT_MESSAGE_MIN}-${LIMITS.SUPPORT_MESSAGE_MAX} characters`);
    }

    // Auto-claim if open
    if (ticket.status === 'open') {
      await prisma.supportTicket.update({
        where: { id },
        data: { status: 'claimed', claimedById: adminUserId, claimedAt: new Date() },
      });

      const adminUser = await prisma.user.findUnique({ where: { id: adminUserId }, select: { username: true } });
      const claimMsg = await prisma.supportMessage.create({
        data: { ticketId: id, authorId: adminUserId, content: `Staff member ${adminUser?.username} has joined the conversation`, type: 'system' },
        include: { author: supportAuthorSelect },
      });
      const io = getIO();
      // Join the admin's sockets BEFORE announcing, as the claim route does
      io.in(`user:${adminUserId}`).socketsJoin(`support:${id}`);
      const autoClaimPayload = mapSupportMessage(claimMsg);
      io.to(`support:${id}`).emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, autoClaimPayload);
      io.to('admin:support').emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, autoClaimPayload);
      const autoStatusPayload = { ticketId: id, status: 'claimed' as const, claimedById: adminUserId, claimedByUsername: adminUser?.username };
      io.to(`support:${id}`).emit(WS_EVENTS.SUPPORT_STATUS_CHANGE, autoStatusPayload);
      io.to('admin:support').emit(WS_EVENTS.SUPPORT_STATUS_CHANGE, autoStatusPayload);

      logAuditEvent({
        actorId: adminUserId,
        action: 'support.claim',
        targetType: 'support_ticket',
        targetId: id,
        metadata: { userId: ticket.userId },
      });
    }

    const message = await prisma.supportMessage.create({
      data: { ticketId: id, authorId: adminUserId, content },
      include: { author: supportAuthorSelect },
    });

    await prisma.supportTicket.update({ where: { id }, data: { updatedAt: new Date() } });

    const payload = mapSupportMessage(message);
    getIO().to(`support:${id}`).emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, payload);
    getIO().to('admin:support').emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, payload);
    await emitSupportTicketCount();

    res.status(201).json({ success: true, data: payload });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/support/tickets/:id/close', async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const adminUserId = req.user!.userId;

    const ticket = await prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new NotFoundError('Ticket');
    if (ticket.status === 'closed') throw new BadRequestError('Ticket is already closed');

    await prisma.supportTicket.update({
      where: { id },
      data: { status: 'closed', closedAt: new Date() },
    });

    const adminUser = await prisma.user.findUnique({ where: { id: adminUserId }, select: { username: true } });

    const sysMsg = await prisma.supportMessage.create({
      data: { ticketId: id, authorId: adminUserId, content: `Ticket closed by ${adminUser?.username}`, type: 'system' },
      include: { author: supportAuthorSelect },
    });

    const io = getIO();
    const closePayload = mapSupportMessage(sysMsg);
    io.to(`support:${id}`).emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, closePayload);
    io.to('admin:support').emit(WS_EVENTS.SUPPORT_MESSAGE_NEW, closePayload);
    const closeStatusPayload = { ticketId: id, status: 'closed' as const };
    io.to(`support:${id}`).emit(WS_EVENTS.SUPPORT_STATUS_CHANGE, closeStatusPayload);
    io.to('admin:support').emit(WS_EVENTS.SUPPORT_STATUS_CHANGE, closeStatusPayload);

    await emitSupportTicketCount();

    logAuditEvent({
      actorId: adminUserId,
      action: 'support.close',
      targetType: 'support_ticket',
      targetId: id,
      metadata: { userId: ticket.userId },
    });

    res.json({ success: true, message: 'Ticket closed' });
  } catch (err) {
    next(err);
  }
});
