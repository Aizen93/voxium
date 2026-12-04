import { E2E_CHANNEL_SCOPE_PREFIX, isE2EScopeStatesScope } from '@voxium/shared';
import { Prisma } from '../generated/prisma/client';
import { prisma } from './prisma';
import { VALID_ATTACHMENT_KEY_RE } from './s3';
import { deleteAttachmentBlobs } from './attachmentBlobs';
import { LOCK_WAIT_TRANSACTION_OPTIONS, retryOnTransactionConflict } from './transactionRetry';
import { isAboveFloor, SIDE_STATE_SELECT, type ConversationSideState } from './conversationVisibility';
import { msUntilDailySlot, withClusterLock, wasSkipped, type ClusterLockSkip } from './dailySchedule';
import { describeCaughtError, loggableError } from './loggableError';
import { jobModeNow, runJob, resultOf, noteClusterLock, type JobRun, type RunMode } from './jobs';

/**
 * The messages of a direct conversation that nobody can reach any more:
 * every row at or below the floor of EVERY live side (#47's removal with
 * `clearHistory`, utils/conversationLifecycle.ts). Nobody can read, quote,
 * react to, report or download such a row (utils/conversationVisibility.ts),
 * so it is deleted, with its files. ONE implementation of that deletion, for
 * every path that deletes such rows.
 *
 * THE RULE, per conversation. A live side is a side whose user id is not
 * NULL (a NULL side is a deleted account: it reaches nothing and has no read
 * row). Every live side must have a read row with a floor (`cleared_at` not
 * NULL); a live side without a read row, or with one that holds no floor (a
 * hidden mark alone included), means NOTHING of the conversation is
 * purged. A conversation with two NULL sides is not this code's (an account
 * deletion never leaves one). The purge floor is the SMALLER floor of the
 * live sides, the other side's floor when one side is NULL, and a row goes
 * when its `created_at` is at or below it: the complement of the visibility
 * rule, a row is visible strictly above a floor (isAboveFloor). The floor is
 * computed in SQL with an explicit CASE over the two sides, never with
 * PostgreSQL's two functions that pick the smaller of a pair: both ignore a
 * NULL, so one side's floor alone would purge the other person's visible
 * history. That CASE is written ONCE (purgeFloorOf), and both the batch read
 * and the nightly walk use it. `created_at` and `cleared_at` are both
 * `timestamp(3)`, compared column to column inside the statement: no time
 * travels as a parameter.
 *
 * THE GUARD. The rows of each batch are checked again in JavaScript, before
 * anything is deleted, against each live side's floor as an independent read
 * returns it (the typed client, the visibility module's own columns, matched
 * to the sides by user id), through isAboveFloor: one row that any live side
 * could still see refuses the batch (UnreachableRowsGuardError: the
 * transaction rolls back, nothing of the batch is deleted, the caller logs
 * one error line with counts and no id, and a nightly run ends as failed).
 * The delete must then remove exactly the rows read, or the batch is refused
 * the same way.
 *
 * WHAT GOES WITH A MESSAGE ROW, by the foreign keys into `messages`
 * (schema.prisma and its migrations; there are four, and no trigger):
 *  - its reactions (message_reactions.message_id, ON DELETE CASCADE);
 *  - its attachment rows (message_attachments.message_id, CASCADE); their
 *    files are read before the delete (live rows, keys of the attachment
 *    shape only, as utils/attachmentBlobs.ts reads them) and deleted after
 *    the commit through deleteAttachmentBlobs (in the background, a storage
 *    failure logged; the nightly orphan sweep is the backstop);
 *  - a reply to it loses its link (messages.reply_to_id, SET NULL). A reply
 *    lives in the same conversation. Before the purge, a person who can see
 *    the reply is served it with its `replyToId` and no quote
 *    (quoteForViewer: the quoted row is at or below their floor), and the
 *    desktop shows it as a reply whose original message was deleted. After
 *    the purge the link is NULL: the reply is served, and shown, as a plain
 *    message, exactly as after any deletion of a quoted row;
 *  - a report on it loses its link (reports.message_id, SET NULL) and keeps
 *    its copy of the reported text (`message_content`).
 * The conversation row is never written (its `updated_at` orders both
 * lists), nothing is announced on any socket (no client shows these rows)
 * and no unread count moves: the connect-time count counts a row only above
 * GREATEST(last read, floor) of its reader (dmUnreadSinceSql), and every row
 * deleted here is at or below every reader's floor.
 *
 * ONE BATCH (at most UNREACHABLE_BATCH rows) is ONE transaction, under
 * retryOnTransactionConflict and LOCK_WAIT_TRANSACTION_OPTIONS, every read
 * made again on each attempt and only on the transaction's own client:
 *  1. the conversation row FOR KEY SHARE SKIP LOCKED. No row back: it is gone,
 *     or a transaction holds it FOR UPDATE (a removal, an account deletion's
 *     settlement, the hygiene sweep's), and the conversation is left alone
 *     now; the purge queues behind nothing there. A message write, an edit,
 *     a reaction, a delete of one's own message, a reopen and the list-order
 *     bump take weaker locks, which do not make it skip;
 *  2. the sides and their read rows (the typed read the guard uses). Under
 *     that lock they cannot change: the sides change only under FOR UPDATE
 *     (an account deletion), and a floor is written only by a removal, which
 *     takes the row FOR UPDATE first;
 *  3. the batch, oldest first (`created_at`, then `id`), at or below the
 *     purge floor that purgeFloorOf computes in this very statement; in mode
 *     `on` the rows are locked FOR UPDATE in that order as they are read, in
 *     mode `count` it is a plain read that locks no row;
 *  4. the JavaScript check (the guard above);
 *  5. the live attachment keys of those rows;
 *  6. with mode `on`, ONE delete of exactly those ids.
 * The files go after the commit, only for committed batches. A conversation
 * is purged batch after batch until a batch comes back short, the cap of the
 * caller is reached, or the conversation is skipped. In mode `count` the same
 * reads run, without the message rows' lock, the delete and the files, and
 * the next batch starts after the last row read. A count locks no message
 * row and deletes nothing. The conversation row's FOR KEY SHARE SKIP LOCKED
 * stays in both modes: a count waits for no row, and the only transaction
 * that waits for it is a FOR UPDATE of that conversation row (a removal, an
 * account deletion's settlement), until the end of one batch's reads; a
 * conversation such a transaction already holds is counted as left for
 * later. A count walks by the id of the last row it read, so that row,
 * deleted before the next batch, ends that conversation's count early
 * (counting only: nothing is deleted on a count).
 *
 * LOCK ORDER (mode `on`; a count waits for no row, see above). Ours: the
 * conversation row (FOR KEY SHARE), then the batch's message rows (FOR
 * UPDATE, oldest first), then, through the delete's own
 * foreign-key actions at the end of its statement, the reaction and
 * attachment rows of those messages (deleted), the replies to them (updated,
 * reply_to_id NULL) and the reports on them (updated, message_id NULL). It
 * takes no account row: a delete checks no key of the deleted row, and a SET
 * NULL checks none either (the new value is NULL, the row's other keys are
 * unchanged, and no row is written twice in the transaction: a row is
 * deleted once, and a reply or a report has one link to unset). Against each
 * writer of these tables (utils/conversationLifecycle.ts holds their order):
 *  - writeConversationMessage (a send, a call notice): the conversation FOR
 *    KEY SHARE (shared with ours), the newest message (read), then its insert,
 *    which key-shares the author's account row and, for a reply, the quoted
 *    message, then the read rows it unhides. Its new row is above every floor
 *    (newMessageTime), so never ours. Its quote is refused by its own check
 *    when it is one of ours (at or below the author's floor, which never
 *    moves back); a quote that passed waits at the quoted row for our FOR
 *    UPDATE and then fails on its foreign key (the route answers a missing
 *    parent), or we wait for its commit and our SET NULL unlinks the new
 *    reply. It holds nothing we need while it waits, so no cycle.
 *  - changeConversationMessage (an edit, a reaction, the delete of one's own
 *    message): the conversation FOR KEY SHARE, then the one message row (an
 *    edit's or a delete's update or delete), a reaction's insert (key share of
 *    the message) or its toggle-off (the reaction row). It and we meet only
 *    on that message row, its reaction row, or a reply our SET NULL unlinks,
 *    and it takes one of them: whichever comes second waits and holds nothing
 *    the first needs. An edit of a VISIBLE reply to one of our rows: both
 *    take the reply row (FOR NO KEY UPDATE, the strength of an update that
 *    changes no key column). When the edit is first, our SET NULL waits for
 *    its commit; when we are first, the edit waits for ours and then updates
 *    the row as we left it: its content and edit time land on a row whose
 *    link is now NULL, so the edited reply is served as a plain message, as
 *    any reply is once its quoted row is deleted (before the purge it was
 *    served with its link and no quote). The delete of one's own message
 *    unlinks the replies to it, which are newer rows: it takes a parent
 *    before its replies, as we do.
 *  - removeConversationForUser and the real deletion it may run: the
 *    conversation FOR UPDATE FIRST. Held: we skip (step 1). Not yet: it waits
 *    for our batch at its first statement, holding nothing. No cycle.
 *  - reopenConversationForUser: the conversation FOR KEY SHARE (shared), its
 *    sides (read), then the opener's read row, which we never lock. No cycle.
 *  - settleConversationsOfDeletedAccount (an account deletion, and each
 *    hygiene sweep batch): it holds the account's member, secure-channel and
 *    E2E rows and its account row, then locks EVERY conversation row of the
 *    account FOR UPDATE in id order, in one statement, before it touches any
 *    message, read row or report in them. Held: we skip. Not yet: it waits at
 *    our conversation row; what it holds by then (rows of the account, and
 *    conversation rows earlier in id order) are rows we never take.
 *  - settleReportsOfDeletedAccounts (flag account_deletion_keeps_reports): it
 *    runs only after that conversations' lock, and its messages and reports
 *    (FOR NO KEY UPDATE, FOR UPDATE, id order) are those of the account's
 *    reports: a report on a message of a direct conversation names one of
 *    that conversation's two people, whose deletion locks that conversation
 *    first, so the settlement meets our rows only through a conversation it
 *    already holds (we skip) or waits for (it holds no message or report
 *    yet). The rule that no report row is written twice in a deletion's
 *    transaction (on deleteAccountRows, utils/accountDeletion.ts) does not
 *    reach this writer: it is never a statement of a deletion's transaction
 *    (the event path runs after the commit, the nightly pass on its own), so
 *    the report rows it unlinks are each written once in OUR transaction,
 *    with no key check on the accounts.
 *  - a report resolution with deleteMessage (routes/admin.ts): the two
 *    accounts' rows, then the reported message FOR UPDATE, then the report,
 *    then the message's delete, which reaches the replies to it (newer rows)
 *    and the reports on it. When it holds one of our rows, our FOR UPDATE
 *    waits there holding only the rows before it in (created_at, id) order;
 *    the replies the resolution's cascade unlinks are newer than the message
 *    it deletes (a reply is written after its parent: newMessageTime), so not
 *    ours yet, and it commits; our read then passes over the deleted row.
 *    When we hold it first, the resolution waits holding only account rows.
 *    A cycle remains possible only on rows written before newMessageTime
 *    existed, whose reply can be older than its parent by a node's clock: then
 *    PostgreSQL aborts one side (whichever detects it: our read, our delete
 *    or the resolution's delete) and both run again whole (both are under
 *    retryOnTransactionConflict). A dismissal is one update of the report
 *    row: it and our SET NULL queue on that row, and neither holds anything
 *    the other needs.
 *  - POST /reports: one insert that key-shares both accounts and the message.
 *    It is refused first for one of our rows (at or below the reporter's
 *    floor); one that passed waits for our FOR UPDATE and then fails on the
 *    message key, or commits first and is unlinked by our SET NULL.
 *  - the registration hygiene sweep: the same statements as an account
 *    deletion, batched (account rows, then conversation rows, FOR UPDATE in id
 *    order), so the same answer.
 *  - another purge of the same conversation (the event path of another node,
 *    or the nightly pass): the shared FOR KEY SHARE, then the same rows FOR
 *    UPDATE in the same order: one waits for the other at the first row they
 *    share, then passes over what the other deleted. A count of it meets
 *    either without waiting: it locks no message row.
 *  - the attachment expiry (utils/attachmentCleanup.ts): one statement of its
 *    own that marks up to 100 live attachment rows expired, in the order its
 *    plan visits them, while our delete's cascade deletes the attachment rows
 *    message by message. No common order exists between the two (the
 *    expiry's depends on the planner), so when both hold attachment rows of
 *    one batch at once they can close a cycle: PostgreSQL aborts one side.
 *    Ours runs again whole; the expiry's statement fails, its run records the
 *    failure, and its next run marks what is left. Neither holds anything
 *    else the other needs.
 *  - the report retention (utils/reportRetention.ts): it deletes reports
 *    FOR UPDATE SKIP LOCKED, so it never waits for a report row our SET NULL
 *    holds; ours waits for its statement on a row it holds, and it holds
 *    nothing we need.
 * The mark-read upsert writes only a read row, without the conversation's
 * lock; we lock no read row, and a read row it inserts has no floor.
 *
 * THE EVENT PATH (purgeUnreachableAfterEvent): the set of such rows grows only
 * when a floor is raised (a removal with `clearHistory`) or a side becomes
 * NULL (an account deletion, or a hygiene sweep batch, that keeps the
 * conversation for the other person). Right after the COMMIT of each, after
 * its notices, never inside its transaction and never awaited by its
 * request: one event per conversation, queued on one chain per node (events
 * of a node run one after the other; nothing is persisted: what a restart
 * drops, the nightly pass finds). Each event first asks the mode of the job
 * `unreachable-rows` (jobModeNow, utils/jobs.ts): only `on` purges, at most
 * UNREACHABLE_EVENT_MAX_ROWS rows (the rest is the nightly pass's); `count`,
 * `off` and a mode that cannot be read send no statement on messages (the
 * mode read is the only statement such an event sends) and delete nothing.
 * No run is recorded for an event; one that deleted something logs one line
 * with counts only.
 *
 * THE NIGHTLY PASS (runUnreachableRows: the job `unreachable-rows` of the
 * registry, utils/jobs.ts, in its mode, under its own cluster lock):
 *  A1. the conversations that can hold such rows: a keyset walk of
 *      `conversation_reads` over the rows with a floor, in the order of its
 *      primary key (user_id, conversation_id), each conversation taken at the
 *      read row of its smallest user id with a floor only (taken, and
 *      counted, once), and only while the rule's own necessary condition
 *      holds: every live side has a floor, at least one side is live, and
 *      the conversation's OLDEST message lies at or below the PURGE floor,
 *      computed by the same sub-select as the batch read (purgeFloorOf). The
 *      oldest message is read by one ordered probe of the messages index on
 *      (conversation_id, created_at), so what a read row costs the walk does
 *      not grow with the messages of its conversation or of the table. A
 *      conversation of two people that only one of them cleared, or whose
 *      rows all lie between two floors, is never taken. The walk decides
 *      nothing: each
 *      conversation it names is purged
 *      by the rule above (the lock, the reads again, the JavaScript check),
 *      up to UNREACHABLE_NIGHT_MAX_MESSAGES rows a night.
 *  A2. the history-key backups (`e2e_message_key_backups`) whose scope no
 *      longer exists: a direct conversation's id (OPAQUE_ID_RE) that names no
 *      conversation, or `ch:` and a channel id that names no secure channel
 *      (the scope shapes: docs/e2e-dm-spec.md §19). The upload route takes any
 *      non-empty scope: a scope of any other shape is never touched (counted
 *      as `otherShape`). A scope that exists, cleared or not, is never
 *      touched either: a group session can span a floor, and the server
 *      cannot tell which ones do. The pairs (account, scope) are walked by
 *      keyset on the table's own index, decided a page at a time with one
 *      statement per kind of scope, and checked AGAIN through the typed client
 *      before anything of the page is deleted: one scope that exists refuses
 *      the run. They are deleted per pair, in bounded statements, up to
 *      UNREACHABLE_NIGHT_MAX_BACKUPS rows a night. A deleted conversation's or
 *      channel's id never comes back, so these rows open nothing for anyone.
 * In mode `count` both parts read and count exactly what they would delete,
 * the caps included, and delete nothing. A failing step ends the run (the
 * batches before it stay committed) and is recorded as its failure.
 */

/** Message rows per batch, and per transaction. */
export const UNREACHABLE_BATCH = 1000;
/** Rows one event deletes at most; the rest waits for the nightly pass. */
export const UNREACHABLE_EVENT_MAX_ROWS = 50_000;
/** Events waiting on this node's chain at most; one more is left to the nightly pass. */
export const UNREACHABLE_EVENT_QUEUE_MAX = 10_000;
/** Message rows the nightly pass deletes (or counts) at most. */
export const UNREACHABLE_NIGHT_MAX_MESSAGES = 50_000;
/** History-key backup rows the nightly pass deletes (or counts) at most. */
export const UNREACHABLE_NIGHT_MAX_BACKUPS = 20_000;
/** Read rows per page of the walk for candidate conversations. */
export const UNREACHABLE_CANDIDATE_PAGE = 500;
/** (account, scope) pairs per page of the walk of the backups. */
export const UNREACHABLE_BACKUP_PAGE = 500;
/** Backup rows per delete statement. */
export const UNREACHABLE_BACKUP_DELETE_BATCH = 1000;

// After the registration hygiene sweep (04:30), whose kept conversations it
// may find, and before the object-store backstop (05:00), which reclaims a
// file whose delete failed here
export const UNREACHABLE_ROWS_HOUR = 4;
export const UNREACHABLE_ROWS_MINUTE = 45;
// Every node fires the slot; the lock is HELD for 20 hours after a run
// (withClusterLock's holdOnSuccess), so one run a night across the cluster
export const UNREACHABLE_ROWS_LOCK_KEY = 'lock:unreachablerows';
export const UNREACHABLE_ROWS_LOCK_TTL_SECONDS = 20 * 60 * 60;
// Redis unreachable at the slot: tried again soon (a peer that ran holds the lock)
export const UNREACHABLE_ROWS_RETRY_MS = 15 * 60 * 1000;

const LOG_PREFIX = '[Unreachable]';

/**
 * A batch, or a scope, that the guard refused: nothing of it was deleted. Its
 * message holds counts only, never an id (a run's error is shown on the Jobs
 * page).
 */
export class UnreachableRowsGuardError extends Error {
  readonly code = 'UNREACHABLE_GUARD';
  constructor(message: string) {
    super(message);
    this.name = 'UnreachableRowsGuardError';
  }
}

/** A live side of a conversation and its floor. */
export interface LiveSideFloor {
  userId: string;
  floor: Date;
}

/** The sides of a conversation and its read rows, as the guard reads them. */
export interface ConversationSidesRead {
  user1Id: string | null;
  user2Id: string | null;
  reads: ConversationSideState[];
}

/**
 * Every live side with its floor, or null when nothing of the conversation
 * may be purged: no live side at all, or a live side without a read row or
 * without a floor. The JavaScript form of the rule's precondition.
 */
export function liveSideFloors(conversation: ConversationSidesRead): LiveSideFloor[] | null {
  const live = [conversation.user1Id, conversation.user2Id].filter((id): id is string => id !== null);
  if (live.length === 0) return null;
  const floors: LiveSideFloor[] = [];
  for (const userId of live) {
    const floor = conversation.reads.find((r) => r.userId === userId)?.clearedAt ?? null;
    if (floor === null) return null;
    floors.push({ userId, floor });
  }
  return floors;
}

/** Whether a row written at `createdAt` is seen by none of these sides: at or below every floor (isAboveFloor, the visibility rule). */
export function reachableByNobody(createdAt: Date, sides: readonly LiveSideFloor[]): boolean {
  return sides.length > 0 && sides.every((side) => !isAboveFloor(createdAt, side.floor));
}

/** What one conversation's purge came to. */
export interface ConversationPurge {
  /** The conversation row was gone or held FOR UPDATE when a batch asked for it: left for later. */
  skipped: boolean;
  /** Rows deleted (mode `on`) or counted (mode `count`). */
  messages: number;
  /** Live attachment files of those rows, deleted after each commit (mode `on`) or counted. */
  files: number;
  /** Stopped at its cap with a full last batch: more rows may be left. */
  capped: boolean;
}

type BatchOutcome =
  | { kind: 'skipped' }
  | { kind: 'nothing' }
  | { kind: 'batch'; rows: number; lastId: string | null; keys: string[] };

/**
 * One batch of one conversation, in ONE transaction (see the header for the
 * order and the reasons), run again whole after a deadlock. `after`: in mode
 * `count`, the id of the last row the previous batch read (nothing is
 * deleted, so the next batch starts after it); always null in mode `on`.
 */
function purgeBatch(conversationId: string, mode: 'on' | 'count', limit: number, after: string | null): Promise<BatchOutcome> {
  return retryOnTransactionConflict(() => prisma.$transaction(async (tx): Promise<BatchOutcome> => {
    // 1. the conversation row, never waited for
    const held = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations WHERE id = ${conversationId} FOR KEY SHARE SKIP LOCKED`;
    if (held.length === 0) return { kind: 'skipped' };

    // 2. the sides and their read rows, for the guard: a read of its own,
    // through the typed client
    const sides = await tx.conversation.findUnique({
      where: { id: conversationId },
      select: { user1Id: true, user2Id: true, reads: { select: SIDE_STATE_SELECT } },
    });
    const floors = sides ? liveSideFloors(sides) : null;
    if (!floors) return { kind: 'nothing' };

    // 3. the batch, the floor computed by the CASE, the rows locked oldest
    // first when they are to be deleted
    const rows = await readBatch(tx, conversationId, mode, limit, after);
    if (rows.length === 0) return { kind: 'nothing' };

    // 4. every row again, in JavaScript, against every live side's floor
    const visible = rows.filter((row) => !reachableByNobody(row.createdAt, floors)).length;
    if (visible > 0) {
      throw new UnreachableRowsGuardError(`A batch of ${rows.length} message(s) held ${visible} that a participant can still see; the batch was refused and nothing of it was deleted`);
    }

    // 5. the live files of those rows, keys of the attachment shape only
    const ids = rows.map((row) => row.id);
    const keys = await readLiveAttachmentKeys(tx, ids);

    // 6. exactly those rows
    if (mode === 'on') {
      const deleted = await tx.$queryRaw<Array<{ id: string }>>`
        DELETE FROM messages WHERE id = ANY(${ids}::text[]) AND conversation_id = ${conversationId} RETURNING id`;
      if (deleted.length !== ids.length) {
        throw new UnreachableRowsGuardError(`A batch of ${ids.length} message(s) deleted ${deleted.length}; the batch was refused and nothing of it was deleted`);
      }
    }
    return { kind: 'batch', rows: rows.length, lastId: rows[rows.length - 1].id, keys };
  }, LOCK_WAIT_TRANSACTION_OPTIONS), `${LOG_PREFIX} A batch of the purge of unreachable messages`);
}

/**
 * The purge floor of ONE conversation, as a scalar sub-select: the one copy
 * of the rule's CASE in the source, which the batch read and the nightly
 * walk both use. `conversation` names the conversation: a parameter (the
 * batch) or a column of the statement around it (the walk). The explicit
 * CASE over the two sides (see the header): NULL, which compares true with
 * nothing and so selects nothing, whenever a live side has no floor (no read
 * row, or one without `cleared_at`) or both sides are NULL; the other side's
 * floor when one side is NULL; otherwise the smaller of the two. NULL too
 * when the conversation is gone (the sub-select returns no row).
 */
function purgeFloorOf(conversation: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(
      SELECT CASE
        WHEN c.user1_id IS NULL AND c.user2_id IS NULL THEN NULL
        WHEN c.user1_id IS NOT NULL AND r1.cleared_at IS NULL THEN NULL
        WHEN c.user2_id IS NOT NULL AND r2.cleared_at IS NULL THEN NULL
        WHEN c.user1_id IS NULL THEN r2.cleared_at
        WHEN c.user2_id IS NULL THEN r1.cleared_at
        WHEN r1.cleared_at <= r2.cleared_at THEN r1.cleared_at
        ELSE r2.cleared_at
      END
      FROM conversations c
      LEFT JOIN conversation_reads r1 ON r1.conversation_id = c.id AND r1.user_id = c.user1_id
      LEFT JOIN conversation_reads r2 ON r2.conversation_id = c.id AND r2.user_id = c.user2_id
      WHERE c.id = ${conversation}
    )`;
}

/** The lock of a batch that is to be deleted (mode `on` only): the message rows, in the order they are read. */
const LOCK_BATCH_ROWS = Prisma.sql`FOR UPDATE OF m`;

/**
 * The oldest rows of the conversation at or below the purge floor
 * (purgeFloorOf), after the row `after` when one is given. Mode `on` locks
 * them FOR UPDATE in the order they are read; mode `count` reads them
 * without any lock.
 */
function readBatch(tx: Prisma.TransactionClient, conversationId: string, mode: 'on' | 'count', limit: number, after: string | null) {
  return tx.$queryRaw<Array<{ id: string; createdAt: Date }>>`
    SELECT m.id, m.created_at AS "createdAt"
    FROM messages m
    WHERE m.conversation_id = ${conversationId}
      AND m.created_at <= ${purgeFloorOf(Prisma.sql`${conversationId}`)}
      AND (${after}::text IS NULL OR (m.created_at, m.id) > (SELECT a.created_at, a.id FROM messages a WHERE a.id = ${after}))
    ORDER BY m.created_at, m.id
    LIMIT ${limit}
    ${mode === 'on' ? LOCK_BATCH_ROWS : Prisma.empty}`;
}

/** The live attachment files of `messageIds`: expired rows hold no file, and only keys of the attachment shape ever reach the store. */
async function readLiveAttachmentKeys(tx: Prisma.TransactionClient, messageIds: string[]): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ s3Key: string }>>`
    SELECT s3_key AS "s3Key" FROM message_attachments
    WHERE message_id = ANY(${messageIds}::text[]) AND expired = false`;
  const keys: string[] = [];
  for (const row of rows) {
    if (VALID_ATTACHMENT_KEY_RE.test(row.s3Key)) keys.push(row.s3Key);
    else console.warn('[Attachments] Skipping a stored attachment key of an unexpected shape');
  }
  return keys;
}

/**
 * Purge (mode `on`) or count (mode `count`) the unreachable rows of ONE
 * conversation, batch after batch, at most `maxRows`. A batch that fails
 * (the guard included) rejects: the batches before it stay committed, their
 * files already handed to the store.
 */
export async function purgeUnreachableConversation(conversationId: string, mode: 'on' | 'count', maxRows: number): Promise<ConversationPurge> {
  const result: ConversationPurge = { skipped: false, messages: 0, files: 0, capped: false };
  let after: string | null = null;
  for (;;) {
    const limit = Math.min(UNREACHABLE_BATCH, maxRows - result.messages);
    if (limit <= 0) {
      result.capped = true;
      return result;
    }
    const batch = await purgeBatch(conversationId, mode, limit, after);
    if (batch.kind === 'skipped') {
      result.skipped = true;
      return result;
    }
    if (batch.kind === 'nothing') return result;
    result.messages += batch.rows;
    result.files += batch.keys.length;
    // After the commit, and only for a committed batch
    if (mode === 'on' && batch.keys.length > 0) deleteAttachmentBlobs(batch.keys, LOG_PREFIX, 'unreachable direct messages');
    if (batch.rows < limit) return result;
    if (mode === 'count') after = batch.lastId;
  }
}

// ─── The event path ─────────────────────────────────────────────────────────

/** This node's events, one after the other: never rejects. */
let eventChain: Promise<void> = Promise.resolve();
let eventsWaiting = 0;
/** One warning per stretch of a full queue. */
let queueFullWarned = false;

/**
 * After a committed removal that cleared (and kept) a conversation, or an
 * account deletion or hygiene sweep batch that kept conversations for the
 * other person: queue one purge per conversation on this node's chain (see
 * the header). Returns at once; never throws, never waits, and sends no
 * statement on messages unless the job `unreachable-rows` is `on` when the
 * event's turn comes (the mode read is the one statement it sends otherwise).
 */
export function purgeUnreachableAfterEvent(conversationIds: readonly string[]): void {
  for (const conversationId of conversationIds) {
    if (eventsWaiting >= UNREACHABLE_EVENT_QUEUE_MAX) {
      if (!queueFullWarned) {
        queueFullWarned = true;
        console.warn(`${LOG_PREFIX} ${UNREACHABLE_EVENT_QUEUE_MAX} purges are already waiting on this node; the conversations of further removals are left to the nightly pass`);
      }
      continue;
    }
    eventsWaiting++;
    eventChain = eventChain
      .then(() => purgeAtEvent(conversationId))
      .catch((err: unknown) => {
        console.error(`${LOG_PREFIX} A purge after a removal or an account deletion failed:`, describeCaughtError(err));
      })
      .finally(() => {
        eventsWaiting--;
        if (eventsWaiting === 0) queueFullWarned = false;
      });
  }
}

/** The events queued so far on this node, settled. For tests: nothing in the server waits on it. */
export function unreachableEventsSettled(): Promise<void> {
  return eventChain;
}

async function purgeAtEvent(conversationId: string): Promise<void> {
  try {
    // The job's mode, read now from the database: anything but `on` reads no message
    if ((await jobModeNow('unreachable-rows')) !== 'on') return;
    const purge = await purgeUnreachableConversation(conversationId, 'on', UNREACHABLE_EVENT_MAX_ROWS);
    if (purge.messages > 0) {
      console.log(`${LOG_PREFIX} Deleted ${purge.messages} message(s) nobody can reach any more, with ${purge.files} attachment file(s), after a removal or an account deletion${purge.capped ? '; the rest is left to the nightly pass' : ''}`);
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} The purge of messages nobody can reach failed after a removal or an account deletion; the nightly pass takes what is left:`, describeCaughtError(err));
  }
}

// ─── The nightly pass ───────────────────────────────────────────────────────

/** What one nightly run did (or, in mode `count`, would do): numbers only. */
export interface UnreachableRowsResult {
  mode: RunMode;
  /** Conversations with at least one row deleted (counted). */
  conversations: number;
  messages: number;
  files: number;
  /** Conversations left for later: their row was gone or held FOR UPDATE when a batch asked. */
  skippedLocked: number;
  /** History-key backup rows deleted (counted). */
  backups: number;
  /** (account, scope) pairs whose backups were deleted (counted). */
  backupScopes: number;
  /** Backup rows of a scope of another shape, left alone. */
  otherShape: number;
  /** 1 when a cap stopped the run with more rows possibly left. */
  capped: 0 | 1;
  /** The step that failed and ended the run, by the error's name and code only. */
  failedStep: { name: string; code: string | null } | null;
}

let timeoutId: ReturnType<typeof setTimeout> | null = null;
let stopped = true;

export function startUnreachableRows(): void {
  if (!stopped) return;
  stopped = false;
  scheduleNext(false);
}

export function stopUnreachableRows(): void {
  stopped = true;
  if (timeoutId) {
    clearTimeout(timeoutId);
    timeoutId = null;
  }
}

function scheduleNext(afterRun: boolean): void {
  if (stopped) return;
  const delay = msUntilDailySlot(UNREACHABLE_ROWS_HOUR, UNREACHABLE_ROWS_MINUTE, afterRun);
  console.log(`${LOG_PREFIX} Next nightly pass in ${Math.round(delay / 60000)} minutes`);
  timeoutId = setTimeout(runScheduled, delay);
  // Never hold the process open just for this timer
  timeoutId.unref?.();
}

function scheduleRetry(): void {
  if (stopped) return;
  console.error(`${LOG_PREFIX} Redis unavailable at the nightly slot — retrying in ${UNREACHABLE_ROWS_RETRY_MS / 60000} minutes`);
  timeoutId = setTimeout(runScheduled, UNREACHABLE_ROWS_RETRY_MS);
  timeoutId.unref?.();
}

async function runScheduled(): Promise<void> {
  if (stopped) return;
  let retrySoon = false;
  try {
    // Through the job registry's wrapper: switched off, nothing runs and the
    // next slot is taken as after a run
    const result = resultOf(await runJob('unreachable-rows', (run) => runUnreachableRows(run)));
    retrySoon = result !== undefined && wasSkipped(result) && result.skipped === 'unavailable';
  } catch (err) {
    // The pass logs its own failures; this only catches the lock plumbing
    console.error(`${LOG_PREFIX} Nightly pass failed:`, describeCaughtError(err));
  } finally {
    if (retrySoon) scheduleRetry(); else scheduleNext(true);
  }
}

/**
 * One nightly run under the cluster lock, in the mode of `run` (the job
 * registry's handle; without one, as a test or a script calls it, mode
 * `count`). Resolves `{ skipped: 'locked' }` when another node holds the lock
 * and `{ skipped: 'unavailable' }` when Redis could not be reached (fail
 * closed; the scheduler retries soon).
 */
export async function runUnreachableRows(run?: JobRun): Promise<UnreachableRowsResult | ClusterLockSkip> {
  const result = await withClusterLock(
    { key: UNREACHABLE_ROWS_LOCK_KEY, ttlSeconds: UNREACHABLE_ROWS_LOCK_TTL_SECONDS, tag: LOG_PREFIX, holdOnSuccess: true },
    () => sweepUnreachableRows(run),
  );
  noteClusterLock(run, result);
  return result;
}

const SUMMARY_KEYS = ['conversations', 'messages', 'files', 'skippedLocked', 'backups', 'backupScopes', 'otherShape', 'capped'] as const;

/** The nightly pass itself, A1 then A2 (see the header). Records its counts and a failure on `run`. */
export async function sweepUnreachableRows(run?: JobRun): Promise<UnreachableRowsResult> {
  const result: UnreachableRowsResult = {
    mode: run?.mode ?? 'count',
    conversations: 0, messages: 0, files: 0, skippedLocked: 0,
    backups: 0, backupScopes: 0, otherShape: 0, capped: 0, failedStep: null,
  };
  try {
    await sweepMessages(result);
    await sweepBackups(result);
  } catch (err) {
    const { name, code } = loggableError(err);
    result.failedStep = { name: name ?? 'Error', code: code ?? null };
    console.error(`${LOG_PREFIX} The nightly pass stopped at a failed step; what it deleted before stays deleted, the rest waits for the next run:`, describeCaughtError(err));
    run?.fail(err);
  }
  for (const key of SUMMARY_KEYS) run?.count(key, result[key]);
  const verb = result.mode === 'on' ? 'deleted' : 'would delete (count only)';
  console.log(
    `${LOG_PREFIX} Nightly pass ${verb}: ${result.messages} message(s) of ${result.conversations} conversation(s) with ${result.files} file(s), `
    + `${result.backups} history-key backup row(s) of ${result.backupScopes} scope(s); ${result.skippedLocked} conversation(s) left for later, `
    + `${result.otherShape} backup row(s) of another scope shape left alone${result.capped ? '; stopped at a cap' : ''}`,
  );
  return result;
}

/** A1: the conversations that can hold unreachable rows, each purged by the rule (see the header). */
async function sweepMessages(result: UnreachableRowsResult): Promise<void> {
  let after = { userId: '', conversationId: '' };
  for (;;) {
    const page = await prisma.$queryRaw<Array<{ userId: string; conversationId: string }>>`
      SELECT r.user_id AS "userId", r.conversation_id AS "conversationId"
      FROM conversation_reads r
      WHERE r.cleared_at IS NOT NULL
        AND (r.user_id, r.conversation_id) > (${after.userId}, ${after.conversationId})
        AND NOT EXISTS (
          SELECT 1 FROM conversation_reads o
          WHERE o.conversation_id = r.conversation_id AND o.cleared_at IS NOT NULL AND o.user_id < r.user_id
        )
        AND (
          SELECT m.created_at FROM messages m
          WHERE m.conversation_id = r.conversation_id
          ORDER BY m.created_at
          LIMIT 1
        ) <= ${purgeFloorOf(Prisma.sql`r.conversation_id`)}
      ORDER BY r.user_id, r.conversation_id
      LIMIT ${UNREACHABLE_CANDIDATE_PAGE}`;
    for (const candidate of page) {
      const left = UNREACHABLE_NIGHT_MAX_MESSAGES - result.messages;
      if (left <= 0) {
        result.capped = 1;
        return;
      }
      const purge = await purgeUnreachableConversation(candidate.conversationId, result.mode, left);
      if (purge.messages > 0) result.conversations++;
      result.messages += purge.messages;
      result.files += purge.files;
      if (purge.skipped) result.skippedLocked++;
      if (purge.capped) {
        result.capped = 1;
        return;
      }
    }
    if (page.length < UNREACHABLE_CANDIDATE_PAGE) return;
    after = page[page.length - 1];
  }
}

interface BackupPair {
  userId: string;
  scope: string;
  rows: number;
}

/** A2: the history-key backups of scopes that no longer exist (see the header). */
async function sweepBackups(result: UnreachableRowsResult): Promise<void> {
  let after = { userId: '', scope: '' };
  for (;;) {
    const page = await prisma.$queryRaw<BackupPair[]>`
      SELECT user_id AS "userId", conversation_id AS "scope", count(*)::int AS "rows"
      FROM e2e_message_key_backups
      WHERE (user_id, conversation_id) > (${after.userId}, ${after.scope})
      GROUP BY user_id, conversation_id
      ORDER BY user_id, conversation_id
      LIMIT ${UNREACHABLE_BACKUP_PAGE}`;

    // The shape whitelist: a conversation id, or `ch:` and a channel id
    const candidates: Array<BackupPair & { kind: 'conversation' | 'channel'; id: string }> = [];
    for (const pair of page) {
      if (!isE2EScopeStatesScope(pair.scope)) {
        result.otherShape += pair.rows;
      } else if (pair.scope.startsWith(E2E_CHANNEL_SCOPE_PREFIX)) {
        candidates.push({ ...pair, kind: 'channel', id: pair.scope.slice(E2E_CHANNEL_SCOPE_PREFIX.length) });
      } else {
        candidates.push({ ...pair, kind: 'conversation', id: pair.scope });
      }
    }

    // One statement per kind: which of them exist
    const conversationIds = [...new Set(candidates.filter((c) => c.kind === 'conversation').map((c) => c.id))];
    const channelIds = [...new Set(candidates.filter((c) => c.kind === 'channel').map((c) => c.id))];
    const existingConversations = conversationIds.length === 0 ? [] : await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations WHERE id = ANY(${conversationIds}::text[])`;
    const existingChannels = channelIds.length === 0 ? [] : await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM channels WHERE id = ANY(${channelIds}::text[]) AND secure = true`;
    const live = {
      conversation: new Set(existingConversations.map((r) => r.id)),
      channel: new Set(existingChannels.map((r) => r.id)),
    };
    const gone = candidates.filter((c) => !live[c.kind].has(c.id));

    // A second, independent read of every scope found gone, before anything
    // of the page is deleted: one that exists refuses the run
    if (gone.length > 0) await refuseUnlessGone(gone);

    for (const pair of gone) {
      const left = UNREACHABLE_NIGHT_MAX_BACKUPS - result.backups;
      if (left <= 0) {
        result.capped = 1;
        return;
      }
      const taken = result.mode === 'on' ? await deleteBackupsOfPair(pair.userId, pair.scope, left) : Math.min(pair.rows, left);
      result.backups += taken;
      if (taken > 0) result.backupScopes++;
      if (pair.rows > left) {
        result.capped = 1;
        return;
      }
    }

    if (page.length < UNREACHABLE_BACKUP_PAGE) return;
    after = page[page.length - 1];
  }
}

/** The typed client's answer on the scopes found gone: none of them may exist (a conversation, or a SECURE channel). */
async function refuseUnlessGone(gone: Array<{ kind: 'conversation' | 'channel'; id: string }>): Promise<void> {
  const conversationIds = [...new Set(gone.filter((g) => g.kind === 'conversation').map((g) => g.id))];
  const channelIds = [...new Set(gone.filter((g) => g.kind === 'channel').map((g) => g.id))];
  const conversations = conversationIds.length === 0 ? [] : await prisma.conversation.findMany({ where: { id: { in: conversationIds } }, select: { id: true } });
  const channels = channelIds.length === 0 ? [] : await prisma.channel.findMany({ where: { id: { in: channelIds }, secure: true }, select: { id: true } });
  const existing = conversations.length + channels.length;
  if (existing > 0) {
    throw new UnreachableRowsGuardError(`${existing} of ${conversationIds.length + channelIds.length} history-key backup scope(s) found gone exist on a second read; the run was refused and nothing more was deleted`);
  }
}

/** The backups of one (account, scope) pair, at most `max` rows, in statements of UNREACHABLE_BACKUP_DELETE_BATCH. */
async function deleteBackupsOfPair(userId: string, scope: string, max: number): Promise<number> {
  let deleted = 0;
  for (;;) {
    const limit = Math.min(UNREACHABLE_BACKUP_DELETE_BATCH, max - deleted);
    if (limit <= 0) return deleted;
    const rows = await retryOnTransactionConflict(() => prisma.$queryRaw<Array<{ id: string }>>`
      DELETE FROM e2e_message_key_backups
      WHERE id IN (
        SELECT id FROM e2e_message_key_backups
        WHERE user_id = ${userId} AND conversation_id = ${scope}
        ORDER BY id
        LIMIT ${limit}
      )
      RETURNING id`, `${LOG_PREFIX} A delete of history-key backups`);
    deleted += rows.length;
    if (rows.length < limit) return deleted;
  }
}
