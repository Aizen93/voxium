import { Router, type Request, type Response, type NextFunction } from 'express';
import { authenticate, requireVerifiedEmail, requireConsent } from '../middleware/auth';
import { rateLimitReport } from '../middleware/rateLimiter';
import { prisma } from '../utils/prisma';
import { BadRequestError, NotFoundError, violatesForeignKey, violatesUniqueIndex } from '../utils/errors';
import { sanitizeText } from '../utils/sanitize';
import { isAboveFloor, readConversationView } from '../utils/conversationVisibility';
import { hasChannelPermission } from '../utils/permissionCalculator';
import { getIO } from '../websocket/socketServer';
import { LIMITS, Permissions } from '@voxium/shared';

export const reportsRouter = Router();

const DUPLICATE_REPORT_MESSAGE = 'You already have a pending report against this target';

/** The prefix of the three partial unique indexes that allow one pending report per reporter and target. */
const PENDING_REPORT_INDEX_PREFIX = 'reports_pending_';

/** A unique violation (P2002) of one of the pending-report indexes. */
function violatesPendingReportIndex(err: unknown): boolean {
  return violatesUniqueIndex(err, (name) => name.startsWith(PENDING_REPORT_INDEX_PREFIX));
}

reportsRouter.use(authenticate, requireVerifiedEmail, requireConsent);

// ─── Submit a report ─────────────────────────────────────────────────────────

reportsRouter.post('/', rateLimitReport, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const { type, messageId, reason: rawReason } = req.body;

    // Validate type
    if (type !== 'message' && type !== 'user' && type !== 'server') {
      throw new BadRequestError('Invalid report type');
    }

    // Who the report is against. For a server report the owner is resolved
    // below from the listing itself; the client never names them.
    let reportedUserId: string;
    // The reported account's username, kept on the report: a report outlives
    // the account it concerns once that account is deleted (#48), and is then
    // shown by this name
    let reportedUsername: string;
    if (type === 'server') {
      if (!req.body.serverId || typeof req.body.serverId !== 'string') {
        throw new BadRequestError('serverId is required for server reports');
      }
      reportedUserId = '';
    } else {
      if (!req.body.reportedUserId || typeof req.body.reportedUserId !== 'string') {
        throw new BadRequestError('reportedUserId is required');
      }
      reportedUserId = req.body.reportedUserId;
    }
    // A message report names its message as a string, checked before any
    // statement is given the value
    if (type === 'message' && (!messageId || typeof messageId !== 'string')) {
      throw new BadRequestError('messageId is required for message reports');
    }

    // Validate reason
    const reason = sanitizeText(rawReason ?? '');
    if (reason.length < LIMITS.REPORT_REASON_MIN) {
      throw new BadRequestError(`Reason must be at least ${LIMITS.REPORT_REASON_MIN} characters`);
    }
    if (reason.length > LIMITS.REPORT_REASON_MAX) {
      throw new BadRequestError(`Reason must be at most ${LIMITS.REPORT_REASON_MAX} characters`);
    }

    let messageContent: string | null = null;
    let contentSource = 'server';
    let channelId: string | null = null;
    let conversationId: string | null = null;
    let serverId: string | null = null;

    if (type === 'server') {
      // A public listing is content; this is its path into the queue. A
      // hidden server answers exactly like a nonexistent one (opacity) —
      // the reports endpoint must not become the oracle that tells a prober
      // a hidden server exists.
      const server = await prisma.server.findUnique({
        where: { id: req.body.serverId as string },
        select: { id: true, name: true, description: true, ownerId: true, discoveryListed: true, owner: { select: { username: true } } },
      });
      if (!server || !server.discoveryListed) throw new NotFoundError('Server');
      if (server.ownerId === userId) throw new BadRequestError('You cannot report your own server');

      const existingReport = await prisma.report.findFirst({
        where: { reporterId: userId, serverId: server.id, type: 'server', status: 'pending' },
        select: { id: true },
      });
      if (existingReport) {
        throw new BadRequestError(DUPLICATE_REPORT_MESSAGE);
      }

      reportedUserId = server.ownerId;
      reportedUsername = server.owner.username;
      serverId = server.id;
      // The listing as the reporter saw it — name and description snapshot,
      // so an edit after the report does not erase what was reported.
      messageContent = server.description ? `${server.name}\n\n${server.description}` : server.name;
    } else {
      // Can't report yourself
      if (reportedUserId === userId) {
        throw new BadRequestError('You cannot report yourself');
      }

      // Validate reported user exists
      const reportedUser = await prisma.user.findUnique({
        where: { id: reportedUserId },
        select: { id: true, username: true },
      });
      if (!reportedUser) throw new NotFoundError('User');
      reportedUsername = reportedUser.username;

      // One pending report per reporter and account. A message report makes
      // its own look further down, once its reporter is known to see the
      // message: a report keeps its link to a message only while the message
      // exists, so that answer says the message is there.
      if (type === 'user') {
        const existingReport = await prisma.report.findFirst({
          where: { reporterId: userId, reportedUserId, status: 'pending', type: 'user' },
          select: { id: true },
        });
        if (existingReport) {
          throw new BadRequestError(DUPLICATE_REPORT_MESSAGE);
        }
      }
    }

    if (type === 'message') {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
        select: {
          id: true,
          content: true,
          encrypted: true,
          channelId: true,
          conversationId: true,
          authorId: true,
          createdAt: true,
          channel: { select: { serverId: true, secure: true } },
        },
      });
      if (!message) throw new NotFoundError('Message');

      // Messages in a SECURE channel cannot be reported, by anyone. Their
      // content is not the server's to read, so a report could only ever carry
      // reporter-provided text nobody can verify — and moderation of a secure
      // channel is not content moderation: the members deal with each other,
      // and a member who wants the channel gone hands its id to a server
      // admin, whose only lever is delete-by-id (§19). Answered exactly like a
      // nonexistent message, for members and non-members alike, BEFORE any
      // membership lookup: the reports endpoint must not become the oracle
      // that tells a prober a secure channel exists (same cost, same body).
      if (message.channel?.secure) throw new NotFoundError('Message');

      // Only a message its reporter can see is reported, and one they cannot
      // see answers like a missing message, before anything else about it is
      // said (its author, and whether a report of theirs on it is pending,
      // both below): a channel's message needs VIEW_CHANNEL
      // there, which a member of the space can lack and which nobody outside
      // the space holds (the calculator answers no permission for a
      // non-member); a conversation's message needs its reporter to be a
      // participant, and the message to be above their floor (one they
      // cleared from their history, utils/conversationVisibility.ts). A row
      // that belongs to neither is nobody's to report.
      if (message.channelId && message.channel) {
        const canView = await hasChannelPermission(userId, message.channelId, message.channel.serverId, Permissions.VIEW_CHANNEL);
        if (!canView) throw new NotFoundError('Message');
      } else if (message.conversationId) {
        const view = await readConversationView(message.conversationId, userId);
        if (!view || !isAboveFloor(message.createdAt, view.floor)) throw new NotFoundError('Message');
      } else {
        throw new NotFoundError('Message');
      }

      // The reported user is the message's author. Checked only once the
      // reporter is known to see the message: the answer says who wrote it.
      if (message.authorId !== reportedUserId) {
        throw new BadRequestError('Reported user does not match message author');
      }

      // One pending report per reporter and message, looked for only now (the
      // reason is beside the user report's look, above)
      const existingReport = await prisma.report.findFirst({
        where: { reporterId: userId, reportedUserId, messageId, status: 'pending' },
        select: { id: true },
      });
      if (existingReport) {
        throw new BadRequestError(DUPLICATE_REPORT_MESSAGE);
      }

      if (message.encrypted) {
        // The server only holds ciphertext for E2E messages. The reporter's
        // client attaches its locally-decrypted plaintext; admins see it
        // flagged as reporter-provided (unverifiable against the ciphertext).
        const provided = sanitizeText(req.body.reportedContent ?? '');
        if (provided.length > LIMITS.MESSAGE_MAX) {
          throw new BadRequestError(`reportedContent must be at most ${LIMITS.MESSAGE_MAX} characters`);
        }
        messageContent = provided.length > 0 ? provided : null;
        contentSource = 'reporter';
      } else {
        messageContent = message.content;
      }
      channelId = message.channelId;
      conversationId = message.conversationId;
      if (message.channel) {
        serverId = message.channel.serverId;
      }
    }

    try {
      await prisma.report.create({
        data: {
          type,
          reason,
          reporterId: userId,
          reportedUserId,
          reportedUsername,
          messageId: type === 'message' ? messageId : null,
          messageContent,
          contentSource,
          channelId,
          conversationId,
          serverId,
        },
      });
    } catch (err) {
      // The look above and this insert are two statements: an identical
      // report sent at the same time passes the look too. The database
      // refuses the second one (one pending report per reporter and target:
      // the partial unique indexes of migration
      // 20261111150000_reports_one_pending_per_target), and it gets the
      // look's answer. Only those indexes: any other unique violation (the
      // primary key, an index added later) is not a duplicate report and
      // surfaces as the error it is.
      if (violatesPendingReportIndex(err)) throw new BadRequestError(DUPLICATE_REPORT_MESSAGE);
      // The message read above can be deleted before this insert (its
      // author's delete, a moderator's, the purge of messages nobody can
      // reach): the report's key to it refuses the insert, and the reporter
      // gets the answer of a message that does not exist. Only that key: any
      // other refused key surfaces as the error it is.
      if (violatesForeignKey(err, 'reports_message_id_fkey')) throw new NotFoundError('Message');
      throw err;
    }

    // Notify admin report subscribers
    const pendingCount = await prisma.report.count({ where: { status: 'pending' } });
    getIO().to('admin:reports').emit('report:new', { total: pendingCount });

    res.status(201).json({ success: true, message: 'Report submitted' });
  } catch (err) {
    next(err);
  }
});
