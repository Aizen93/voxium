import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma } from '../../generated/prisma/client';
import { lazyStatement } from '../helpers/lazyStatement';

// The messages nobody can reach any more (utils/unreachableRows.ts): the rule
// in JavaScript, and one conversation's purge, batch by batch, on a
// transaction client that records each statement when it RUNS. The
// statements are not run on a database in this file: here their text, their
// order, and what the code does with their answers.

/** A tagged-template call as the driver gets it: nested Prisma.sql fragments inlined, their values in place. */
function flatten(strings: TemplateStringsArray, values: unknown[]): { sql: string; values: unknown[] } {
  const q = Prisma.sql(strings, ...values);
  return { sql: q.sql, values: q.values };
}

const h = vi.hoisted(() => ({
  ran: [] as string[],
  raw: [] as Array<{ sql: string; values: unknown[] }>,
  /** what each named statement answers, per call (the last one repeats) */
  answers: new Map<string, unknown[]>(),
  calls: new Map<string, number>(),
  commits: 0,
  order: [] as string[],
}));

/** A name for a raw statement, from its SQL. */
function rawName(sql: string): string {
  if (/FOR KEY SHARE SKIP LOCKED/.test(sql)) return 'lock: conversation';
  if (/FROM messages m/.test(sql)) return 'read: batch';
  if (/FROM message_attachments/.test(sql)) return 'read: attachment keys';
  if (/DELETE FROM messages/.test(sql)) return 'delete: messages';
  return `raw: ${sql.slice(0, 40)}`;
}

function answer(name: string, fallback: unknown): unknown {
  const n = h.calls.get(name) ?? 0;
  h.calls.set(name, n + 1);
  const list = h.answers.get(name);
  if (!list || list.length === 0) return fallback;
  const value = list[Math.min(n, list.length - 1)];
  return typeof value === 'function' ? (value as () => unknown)() : value;
}

const tx = {
  $queryRaw: vi.fn((strings: TemplateStringsArray, ...given: unknown[]) => {
    const { sql, values } = flatten(strings, given);
    h.raw.push({ sql, values });
    const name = rawName(sql);
    return lazyStatement(h.ran, name, answer(name, []));
  }),
  conversation: {
    findUnique: vi.fn(() => lazyStatement(h.ran, 'read: sides (typed)', answer('read: sides (typed)', null))),
  },
};

// The shared client: nothing of a batch may go through it
const shared = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  conversation: { findUnique: vi.fn() },
  message: { findMany: vi.fn(), deleteMany: vi.fn() },
  messageAttachment: { findMany: vi.fn() },
}));

vi.mock('../../utils/prisma', () => ({
  prisma: { $transaction: vi.fn(), ...shared },
}));

const deleteBlobs = vi.hoisted(() => vi.fn());
vi.mock('../../utils/attachmentBlobs', () => ({
  deleteAttachmentBlobs: (...a: unknown[]) => { h.order.push('files'); return deleteBlobs(...a); },
}));

vi.mock('../../utils/s3', () => ({ VALID_ATTACHMENT_KEY_RE: /^attachments\/(ch|dm)-[\w-]+\/[\w]+-[\w][\w.-]*$/ }));

import { prisma } from '../../utils/prisma';
import {
  liveSideFloors,
  reachableByNobody,
  purgeUnreachableConversation,
  purgeUnreachableAfterEvent,
  unreachableEventsSettled,
  UnreachableRowsGuardError,
  UNREACHABLE_BATCH,
  UNREACHABLE_EVENT_MAX_ROWS,
  UNREACHABLE_EVENT_QUEUE_MAX,
} from '../../utils/unreachableRows';
import { LOCK_WAIT_TRANSACTION_OPTIONS } from '../../utils/transactionRetry';
import { useFakeJobStore, restoreJobStore, type FakeJobStore } from '../helpers/jobStoreFake';

const FLOOR_A = new Date('2026-11-20T10:00:00.000Z');
const FLOOR_B = new Date('2026-11-21T10:00:00.000Z');
const read = (userId: string, clearedAt: Date | null, hiddenAt: Date | null = clearedAt) => ({ userId, hiddenAt, clearedAt });
const ms = (d: Date, n: number) => new Date(d.getTime() + n);

/** `n` rows of a batch, oldest first, all at or below FLOOR_A. */
const rowsOf = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `m-${from + i}`, createdAt: ms(FLOOR_A, -(n - i)) }));

const sqlOf = (name: string) => h.raw.filter((r) => rawName(r.sql) === name).map((r) => r.sql.replace(/\s+/g, ' ').trim());

beforeEach(() => {
  vi.clearAllMocks();
  h.ran.length = 0;
  h.raw.length = 0;
  h.answers.clear();
  h.calls.clear();
  h.commits = 0;
  h.order.length = 0;
  vi.mocked(prisma.$transaction).mockImplementation((async (fn: (client: unknown) => Promise<unknown>, options: unknown) => {
    expect(options).toEqual(LOCK_WAIT_TRANSACTION_OPTIONS);
    h.ran.push('BEGIN');
    const result = await fn(tx);
    h.ran.push('COMMIT');
    h.order.push('commit');
    h.commits++;
    return result;
  }) as never);
  // by default: both sides cleared, the conversation held, one short batch
  h.answers.set('lock: conversation', [[{ id: 'conv-1' }]]);
  h.answers.set('read: sides (typed)', [{ user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_A), read('user-2', FLOOR_B)] }]);
  h.answers.set('read: batch', [rowsOf(3)]);
  h.answers.set('read: attachment keys', [[{ s3Key: 'attachments/dm-conv-1/abc-file.png' }]]);
  h.answers.set('delete: messages', [() => rowsOf(3).map((r) => ({ id: r.id }))]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── The rule ───────────────────────────────────────────────────────────────

describe('the rule: who must have a floor, and which floor counts', () => {
  it('both sides with a floor: each live side with its floor, and the smaller one decides', () => {
    const sides = liveSideFloors({ user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-2', FLOOR_B), read('user-1', FLOOR_A)] });
    expect(sides).toEqual([{ userId: 'user-1', floor: FLOOR_A }, { userId: 'user-2', floor: FLOOR_B }]);
    // at or below the smaller floor: nobody sees it
    expect(reachableByNobody(FLOOR_A, sides!)).toBe(true);
    // between the two floors: the side with the smaller floor still sees it
    expect(reachableByNobody(ms(FLOOR_A, 1), sides!)).toBe(false);
    expect(reachableByNobody(FLOOR_B, sides!)).toBe(false);
  });

  it('a live side with no read row: nothing of the conversation is purged', () => {
    expect(liveSideFloors({ user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_A)] })).toBeNull();
  });

  it('a live side with a read row and no floor: nothing is purged', () => {
    expect(liveSideFloors({ user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_A), read('user-2', null, null)] })).toBeNull();
  });

  it('a hidden mark but no floor (a removal without clearHistory): nothing is purged', () => {
    expect(liveSideFloors({ user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_A), read('user-2', null, FLOOR_B)] })).toBeNull();
  });

  it('one NULL side (a deleted account): the other side\'s floor alone decides', () => {
    const sides = liveSideFloors({ user1Id: null, user2Id: 'user-2', reads: [read('user-2', FLOOR_B)] });
    expect(sides).toEqual([{ userId: 'user-2', floor: FLOOR_B }]);
    expect(reachableByNobody(FLOOR_B, sides!)).toBe(true);
    expect(reachableByNobody(ms(FLOOR_B, 1), sides!)).toBe(false);
    // the NULL side's own read row, were one left behind, is no side's
    expect(liveSideFloors({ user1Id: 'user-1', user2Id: null, reads: [read('user-1', null), read('user-2', FLOOR_B)] })).toBeNull();
  });

  it('two NULL sides: not this code\'s, nothing is purged', () => {
    expect(liveSideFloors({ user1Id: null, user2Id: null, reads: [] })).toBeNull();
    expect(reachableByNobody(FLOOR_A, [])).toBe(false);
  });

  it('a row exactly AT the floor goes, one millisecond above it stays: the visibility module\'s own boundary, to the millisecond', () => {
    const sides = [{ userId: 'user-1', floor: FLOOR_A }];
    expect(reachableByNobody(FLOOR_A, sides)).toBe(true);
    expect(reachableByNobody(new Date(FLOOR_A.getTime()), sides)).toBe(true);
    expect(reachableByNobody(ms(FLOOR_A, -1), sides)).toBe(true);
    expect(reachableByNobody(ms(FLOOR_A, 1), sides)).toBe(false);
  });
});

/** The purge floor's sub-select, as both statements that use it carry it, up to the conversation it names. */
const PURGE_FLOOR_SQL = '( SELECT CASE '
  + 'WHEN c.user1_id IS NULL AND c.user2_id IS NULL THEN NULL '
  + 'WHEN c.user1_id IS NOT NULL AND r1.cleared_at IS NULL THEN NULL '
  + 'WHEN c.user2_id IS NOT NULL AND r2.cleared_at IS NULL THEN NULL '
  + 'WHEN c.user1_id IS NULL THEN r2.cleared_at '
  + 'WHEN c.user2_id IS NULL THEN r1.cleared_at '
  + 'WHEN r1.cleared_at <= r2.cleared_at THEN r1.cleared_at '
  + 'ELSE r2.cleared_at END '
  + 'FROM conversations c '
  + 'LEFT JOIN conversation_reads r1 ON r1.conversation_id = c.id AND r1.user_id = c.user1_id '
  + 'LEFT JOIN conversation_reads r2 ON r2.conversation_id = c.id AND r2.user_id = c.user2_id '
  + 'WHERE c.id = ';

describe('the batch statement', () => {
  it('computes the floor with an explicit CASE over the two sides, never LEAST or MIN over the pair', async () => {
    await purgeUnreachableConversation('conv-1', 'on', 50_000);
    const [sql] = sqlOf('read: batch');
    // at or below: the complement of the visibility rule's strict "above",
    // against the purge floor of the conversation the batch reads
    expect(sql).toContain(`WHERE m.conversation_id = ? AND m.created_at <= ${PURGE_FLOOR_SQL}? )`);
    expect(sql).not.toMatch(/\bLEAST\s*\(/i);
    expect(sql).not.toMatch(/\bMIN\s*\(/i);
    expect(sql).not.toMatch(/\bGREATEST\s*\(/i);
  });

  it('the CASE is written once in the source, and nowhere a function that skips a NULL', () => {
    const source = readFileSync(resolve(__dirname, '../../utils/unreachableRows.ts'), 'utf8');
    const code = source.split(/\r?\n/).filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
    expect(code.match(/SELECT CASE/g)).toHaveLength(1);
    expect(code.match(/WHEN r1\.cleared_at <= r2\.cleared_at THEN r1\.cleared_at/g)).toHaveLength(1);
    expect(code).not.toMatch(/(?<!Math\.)\b(LEAST|MIN)\s*\(/i);
  });

  it('mode on: the oldest first, locked in that order, the messages only', async () => {
    await purgeUnreachableConversation('conv-1', 'on', 50_000);
    const [sql] = sqlOf('read: batch');
    expect(sql).toMatch(/ORDER BY m\.created_at, m\.id LIMIT \? FOR UPDATE OF m$/);
  });

  it('mode count: the same read with no row lock at all; the conversation row keeps its FOR KEY SHARE SKIP LOCKED', async () => {
    await purgeUnreachableConversation('conv-1', 'count', 50_000);
    const [sql] = sqlOf('read: batch');
    expect(sql).toMatch(/ORDER BY m\.created_at, m\.id LIMIT \?$/);
    expect(sql).not.toMatch(/\bFOR\s+(UPDATE|NO KEY UPDATE|SHARE|KEY SHARE)\b/i);
    expect(sql).toContain(`WHERE m.conversation_id = ? AND m.created_at <= ${PURGE_FLOOR_SQL}? )`);
    expect(sqlOf('lock: conversation')).toEqual(['SELECT id FROM conversations WHERE id = ? FOR KEY SHARE SKIP LOCKED']);
    // and nothing else of a count takes a lock
    for (const name of ['read: attachment keys']) {
      for (const s of sqlOf(name)) expect(s).not.toMatch(/\bFOR\s+(UPDATE|NO KEY UPDATE|SHARE|KEY SHARE)\b/i);
    }
  });

  it('sends no time as a parameter: every comparison is between columns', async () => {
    await purgeUnreachableConversation('conv-1', 'on', 50_000);
    for (const { values } of h.raw) {
      expect(values.some((v) => v instanceof Date)).toBe(false);
    }
  });

  it('takes the conversation row FOR KEY SHARE SKIP LOCKED, and deletes exactly the ids read, in their conversation', async () => {
    await purgeUnreachableConversation('conv-1', 'on', 50_000);
    expect(sqlOf('lock: conversation')).toEqual(['SELECT id FROM conversations WHERE id = ? FOR KEY SHARE SKIP LOCKED']);
    expect(sqlOf('read: attachment keys')).toEqual(['SELECT s3_key AS "s3Key" FROM message_attachments WHERE message_id = ANY(?::text[]) AND expired = false']);
    expect(sqlOf('delete: messages')).toEqual(['DELETE FROM messages WHERE id = ANY(?::text[]) AND conversation_id = ? RETURNING id']);
    const del = h.raw.find((r) => rawName(r.sql) === 'delete: messages')!;
    expect(del.values).toEqual([['m-0', 'm-1', 'm-2'], 'conv-1']);
  });
});

// ─── One conversation ───────────────────────────────────────────────────────

describe('a batch: the statements in the order they RUN', () => {
  it('the conversation lock first, then the sides, the batch, the keys and the delete, all on the transaction\'s client', async () => {
    const result = await purgeUnreachableConversation('conv-1', 'on', 50_000);

    expect(h.ran).toEqual(['BEGIN', 'lock: conversation', 'read: sides (typed)', 'read: batch', 'read: attachment keys', 'delete: messages', 'COMMIT']);
    expect(result).toEqual({ skipped: false, messages: 3, files: 1, capped: false });
    // nothing on the shared client
    for (const fn of [shared.$queryRaw, shared.$executeRaw, shared.conversation.findUnique, shared.message.findMany, shared.message.deleteMany, shared.messageAttachment.findMany]) {
      expect(fn).not.toHaveBeenCalled();
    }
    // the guard's read of the sides is the typed one, with the visibility module's columns
    expect(tx.conversation.findUnique).toHaveBeenCalledWith({
      where: { id: 'conv-1' },
      select: { user1Id: true, user2Id: true, reads: { select: { userId: true, hiddenAt: true, clearedAt: true } } },
    });
  });

  it('a conversation row held FOR UPDATE, or gone (SKIP LOCKED answers no row): nothing read, nothing deleted', async () => {
    h.answers.set('lock: conversation', [[]]);
    const result = await purgeUnreachableConversation('conv-1', 'on', 50_000);

    expect(h.ran).toEqual(['BEGIN', 'lock: conversation', 'COMMIT']);
    expect(result).toEqual({ skipped: true, messages: 0, files: 0, capped: false });
    expect(deleteBlobs).not.toHaveBeenCalled();
  });

  it.each([
    ['a side without a floor', { user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_A), read('user-2', null)] }],
    ['a side without a read row', { user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_A)] }],
    ['two NULL sides', { user1Id: null, user2Id: null, reads: [] }],
    ['the conversation gone after the lock', null],
  ])('%s, read under the lock: no message is read at all', async (_name, sides) => {
    h.answers.set('read: sides (typed)', [sides]);
    const result = await purgeUnreachableConversation('conv-1', 'on', 50_000);

    expect(h.ran).toEqual(['BEGIN', 'lock: conversation', 'read: sides (typed)', 'COMMIT']);
    expect(result).toEqual({ skipped: false, messages: 0, files: 0, capped: false });
  });

  it('a batch that holds a row a participant can still see is refused whole: rolled back, nothing deleted, an error without an id', async () => {
    // one row above the smaller floor: the side with that floor still sees it
    h.answers.set('read: batch', [[{ id: 'm-0', createdAt: ms(FLOOR_A, -5) }, { id: 'm-visible', createdAt: ms(FLOOR_A, 1) }]]);

    const err = await purgeUnreachableConversation('conv-1', 'on', 50_000).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnreachableRowsGuardError);
    expect((err as Error).message).toBe('A batch of 2 message(s) held 1 that a participant can still see; the batch was refused and nothing of it was deleted');
    expect((err as Error).message).not.toMatch(/m-|conv-|user-/);
    expect((err as { code: string }).code).toBe('UNREACHABLE_GUARD');
    expect(h.ran).not.toContain('delete: messages');
    expect(h.ran).not.toContain('read: attachment keys');
    expect(h.ran).not.toContain('COMMIT');
    expect(deleteBlobs).not.toHaveBeenCalled();
  });

  it('the guard reads each side\'s own floor: a row between the two floors is refused even when the batch statement returned it', async () => {
    h.answers.set('read: batch', [[{ id: 'm-between', createdAt: ms(FLOOR_B, -1) }]]);
    await expect(purgeUnreachableConversation('conv-1', 'on', 50_000)).rejects.toBeInstanceOf(UnreachableRowsGuardError);
  });

  it('a delete that removes another number of rows than it read is refused whole too', async () => {
    h.answers.set('delete: messages', [[{ id: 'm-0' }]]);
    const err = await purgeUnreachableConversation('conv-1', 'on', 50_000).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnreachableRowsGuardError);
    expect((err as Error).message).toBe('A batch of 3 message(s) deleted 1; the batch was refused and nothing of it was deleted');
    expect(h.ran).not.toContain('COMMIT');
    expect(deleteBlobs).not.toHaveBeenCalled();
  });

  it('a deadlock runs the whole batch again, every read made again', async () => {
    let attempt = 0;
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (client: unknown) => Promise<unknown>) => {
      h.ran.push('BEGIN');
      const result = await fn(tx);
      if (attempt++ === 0) {
        h.ran.push('ROLLBACK');
        throw Object.assign(new Error('deadlock detected'), { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } });
      }
      h.ran.push('COMMIT');
      h.order.push('commit');
      return result;
    }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await purgeUnreachableConversation('conv-1', 'on', 50_000);

    const attemptOf = ['lock: conversation', 'read: sides (typed)', 'read: batch', 'read: attachment keys', 'delete: messages'];
    expect(h.ran).toEqual(['BEGIN', ...attemptOf, 'ROLLBACK', 'BEGIN', ...attemptOf, 'COMMIT']);
    expect(result.messages).toBe(3);
    // the files once, for the attempt that committed
    expect(deleteBlobs).toHaveBeenCalledTimes(1);
    // the retry's line names no conversation
    expect(String(warn.mock.calls[0][0])).toBe('[Unreachable] A batch of the purge of unreachable messages was aborted by a deadlock or a serialization failure; retrying (1 of 2)');
  });

  it('the files after the commit, and only for committed batches; keys of another shape never reach the store', async () => {
    h.answers.set('read: batch', [rowsOf(UNREACHABLE_BATCH), rowsOf(2, UNREACHABLE_BATCH)]);
    h.answers.set('read: attachment keys', [
      [{ s3Key: 'attachments/dm-conv-1/abc-one.png' }, { s3Key: 'avatars/user-2.webp' }],
      [{ s3Key: 'attachments/dm-conv-1/abc-two.png' }],
    ]);
    h.answers.set('delete: messages', [rowsOf(UNREACHABLE_BATCH).map((r) => ({ id: r.id })), [{ id: `m-${UNREACHABLE_BATCH}` }, { id: `m-${UNREACHABLE_BATCH + 1}` }]]);
    // the second batch fails after its reads: its files are never handed over
    let attempt = 0;
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (client: unknown) => Promise<unknown>) => {
      const result = await fn(tx);
      if (attempt++ === 1) throw Object.assign(new Error('could not obtain lock'), { name: 'PrismaClientKnownRequestError', code: 'P2028' });
      h.order.push('commit');
      return result;
    }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(purgeUnreachableConversation('conv-1', 'on', 50_000)).rejects.toMatchObject({ code: 'P2028' });

    expect(h.order).toEqual(['commit', 'files']);
    expect(deleteBlobs).toHaveBeenCalledTimes(1);
    expect(deleteBlobs).toHaveBeenCalledWith(['attachments/dm-conv-1/abc-one.png'], '[Unreachable]', 'unreachable direct messages');
    expect(warn).toHaveBeenCalledWith('[Attachments] Skipping a stored attachment key of an unexpected shape');
  });

  it('a short batch ends the loop; a full one is followed by another', async () => {
    h.answers.set('read: batch', [rowsOf(UNREACHABLE_BATCH), rowsOf(7, UNREACHABLE_BATCH)]);
    h.answers.set('delete: messages', [rowsOf(UNREACHABLE_BATCH).map((r) => ({ id: r.id })), rowsOf(7).map((r) => ({ id: r.id }))]);
    h.answers.set('read: attachment keys', [[]]);

    const result = await purgeUnreachableConversation('conv-1', 'on', 50_000);

    expect(h.calls.get('read: batch')).toBe(2);
    expect(result).toEqual({ skipped: false, messages: UNREACHABLE_BATCH + 7, files: 0, capped: false });
    // no files to delete: nothing handed to the store
    expect(deleteBlobs).not.toHaveBeenCalled();
    // in mode on every batch starts from the oldest row left: no cursor
    const batches = h.raw.filter((r) => rawName(r.sql) === 'read: batch');
    for (const b of batches) expect(b.values).toEqual(['conv-1', 'conv-1', null, null, UNREACHABLE_BATCH]);
  });

  it('stops at its cap: the last batch asks only for what is left, and a full last batch says capped', async () => {
    h.answers.set('read: batch', [rowsOf(UNREACHABLE_BATCH), rowsOf(500, UNREACHABLE_BATCH)]);
    h.answers.set('delete: messages', [rowsOf(UNREACHABLE_BATCH).map((r) => ({ id: r.id })), rowsOf(500).map((r) => ({ id: r.id }))]);

    const result = await purgeUnreachableConversation('conv-1', 'on', UNREACHABLE_BATCH + 500);

    const limits = h.raw.filter((r) => rawName(r.sql) === 'read: batch').map((r) => r.values[4]);
    expect(limits).toEqual([UNREACHABLE_BATCH, 500]);
    expect(result).toMatchObject({ messages: UNREACHABLE_BATCH + 500, capped: true });
  });

  it('a later batch whose conversation row is held stops the purge: what committed stays counted, the rest is skipped', async () => {
    h.answers.set('lock: conversation', [[{ id: 'conv-1' }], []]);
    h.answers.set('read: batch', [rowsOf(UNREACHABLE_BATCH)]);
    h.answers.set('delete: messages', [rowsOf(UNREACHABLE_BATCH).map((r) => ({ id: r.id }))]);

    const result = await purgeUnreachableConversation('conv-1', 'on', 50_000);

    expect(result).toEqual({ skipped: true, messages: UNREACHABLE_BATCH, files: 1, capped: false });
  });
});

describe('mode count: the same reads, no message row locked, nothing deleted', () => {
  it('reads batch after batch from the last row read, deletes nothing and hands no file to the store', async () => {
    h.answers.set('read: batch', [rowsOf(UNREACHABLE_BATCH), rowsOf(4, UNREACHABLE_BATCH)]);
    h.answers.set('read: attachment keys', [[{ s3Key: 'attachments/dm-conv-1/abc-one.png' }], []]);

    const result = await purgeUnreachableConversation('conv-1', 'count', 50_000);

    expect(h.ran.filter((s) => s === 'delete: messages')).toHaveLength(0);
    expect(deleteBlobs).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: false, messages: UNREACHABLE_BATCH + 4, files: 1, capped: false });
    const batches = h.raw.filter((r) => rawName(r.sql) === 'read: batch');
    expect(batches[0].values).toEqual(['conv-1', 'conv-1', null, null, UNREACHABLE_BATCH]);
    expect(batches[1].values).toEqual(['conv-1', 'conv-1', `m-${UNREACHABLE_BATCH - 1}`, `m-${UNREACHABLE_BATCH - 1}`, UNREACHABLE_BATCH]);
    // the cursor is read in SQL, column to column, from the row it names
    expect(sqlOf('read: batch')[0]).toContain('AND (?::text IS NULL OR (m.created_at, m.id) > (SELECT a.created_at, a.id FROM messages a WHERE a.id = ?))');
  });

  it('the guard runs in count mode too: a count never passes a row a participant can see', async () => {
    h.answers.set('read: batch', [[{ id: 'm-visible', createdAt: ms(FLOOR_A, 1) }]]);
    await expect(purgeUnreachableConversation('conv-1', 'count', 50_000)).rejects.toBeInstanceOf(UnreachableRowsGuardError);
  });
});

// ─── The event path ─────────────────────────────────────────────────────────

describe('the event path: one purge per conversation, after the commit, never awaited', () => {
  let jobs: FakeJobStore;
  let log: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    jobs = useFakeJobStore();
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    await unreachableEventsSettled();
    restoreJobStore();
  });

  it('mode count, the default with nothing stored: the mode is read and no statement on messages runs', async () => {
    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();

    expect(jobs.readMode).toHaveBeenCalledWith('unreachable-rows');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(h.ran).toEqual([]);
    expect(jobs.insertRun).not.toHaveBeenCalled();
  });

  it.each(['off', 'count'])('mode %s stored: nothing runs', async (mode) => {
    jobs.modes.set('unreachable-rows', mode);
    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(h.ran).toEqual([]);
  });

  it('a mode that cannot be read: nothing runs, one error line, never the default', async () => {
    jobs.readMode.mockRejectedValue(new Error('connection terminated'));
    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('[Jobs] The mode of unreachable-rows could not be read');
  });

  it('mode on: the conversation is purged by the rule, and one line says so with counts only; no run is recorded', async () => {
    jobs.modes.set('unreachable-rows', 'on');
    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();

    expect(h.ran).toEqual(['BEGIN', 'lock: conversation', 'read: sides (typed)', 'read: batch', 'read: attachment keys', 'delete: messages', 'COMMIT']);
    expect(deleteBlobs).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[Unreachable] Deleted 3 message(s) nobody can reach any more, with 1 attachment file(s), after a removal or an account deletion');
    expect(jobs.insertRun).not.toHaveBeenCalled();
  });

  it('nothing to delete: no line', async () => {
    jobs.modes.set('unreachable-rows', 'on');
    h.answers.set('read: batch', [[]]);
    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();
    expect(log).not.toHaveBeenCalled();
  });

  it('returns at once: nothing, not even the mode read, has run when it returns', () => {
    jobs.modes.set('unreachable-rows', 'on');
    expect(purgeUnreachableAfterEvent(['conv-1', 'conv-2'])).toBeUndefined();
    expect(jobs.readMode).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('events of one node run one after the other', async () => {
    jobs.modes.set('unreachable-rows', 'on');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const began: string[] = [];
    let transactions = 0;
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (client: unknown) => Promise<unknown>) => {
      const n = transactions++;
      began.push(`begin ${n}`);
      if (n === 0) await held;
      const result = await fn(tx);
      began.push(`end ${n}`);
      return result;
    }) as never);

    purgeUnreachableAfterEvent(['conv-1']);
    purgeUnreachableAfterEvent(['conv-2']);
    await vi.waitFor(() => expect(began).toEqual(['begin 0']));
    // the second waits for the first, however long it takes
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(began).toEqual(['begin 0']);
    release();
    await unreachableEventsSettled();
    expect(began).toEqual(['begin 0', 'end 0', 'begin 1', 'end 1']);
    expect(tx.$queryRaw.mock.calls.map((c) => c[1])[0]).toBe('conv-1');
  });

  it('a purge that fails is logged by its description and the next event still runs', async () => {
    jobs.modes.set('unreachable-rows', 'on');
    let calls = 0;
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (client: unknown) => Promise<unknown>) => {
      if (calls++ === 0) throw Object.assign(new Error('Transaction API error: Transaction already closed'), { name: 'PrismaClientKnownRequestError', code: 'P2028' });
      return fn(tx);
    }) as never);

    purgeUnreachableAfterEvent(['conv-1', 'conv-2']);
    await unreachableEventsSettled();

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe('[Unreachable] The purge of messages nobody can reach failed after a removal or an account deletion; the nightly pass takes what is left:');
    expect(typeof error.mock.calls[0][1]).toBe('string');
    expect(calls).toBe(2);
    expect(h.ran).toContain('delete: messages');
  });

  it('a batch the guard refuses: one error line with counts and no id, nothing of it deleted', async () => {
    jobs.modes.set('unreachable-rows', 'on');
    h.answers.set('read: batch', [[{ id: 'm-visible', createdAt: ms(FLOOR_A, 1) }]]);
    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();

    expect(h.ran).not.toContain('delete: messages');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][1]).toBe('A batch of 1 message(s) held 1 that a participant can still see; the batch was refused and nothing of it was deleted');
  });

  it('one event deletes at most UNREACHABLE_EVENT_MAX_ROWS rows; the rest is left to the nightly pass', async () => {
    jobs.modes.set('unreachable-rows', 'on');
    // more full batches than the cap allows, then none: without the cap the
    // purge would take all 60
    let served = 0;
    h.answers.set('read: batch', [() => (served++ < 60 ? rowsOf(UNREACHABLE_BATCH) : [])]);
    h.answers.set('delete: messages', [() => rowsOf(UNREACHABLE_BATCH).map((r) => ({ id: r.id }))]);
    h.answers.set('read: attachment keys', [[]]);

    purgeUnreachableAfterEvent(['conv-1']);
    await unreachableEventsSettled();

    expect(UNREACHABLE_EVENT_MAX_ROWS).toBe(50_000);
    expect(prisma.$transaction).toHaveBeenCalledTimes(UNREACHABLE_EVENT_MAX_ROWS / UNREACHABLE_BATCH);
    expect(log).toHaveBeenCalledWith(`[Unreachable] Deleted ${UNREACHABLE_EVENT_MAX_ROWS} message(s) nobody can reach any more, with 0 attachment file(s), after a removal or an account deletion; the rest is left to the nightly pass`);
  });

  it('a full queue leaves further conversations to the nightly pass, with one warning', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    jobs.readMode.mockImplementationOnce(async () => { await held; return 'off'; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    purgeUnreachableAfterEvent(Array.from({ length: UNREACHABLE_EVENT_QUEUE_MAX + 3 }, (_, i) => `conv-${i}`));
    purgeUnreachableAfterEvent(['conv-late']);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(`[Unreachable] ${UNREACHABLE_EVENT_QUEUE_MAX} purges are already waiting on this node; the conversations of further removals are left to the nightly pass`);
    release();
    await unreachableEventsSettled();
    // each queued event read the mode once (off for the first, the default
    // count for the others: nothing ran), and the ones left out never ran
    expect(jobs.readMode).toHaveBeenCalledTimes(UNREACHABLE_EVENT_QUEUE_MAX);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    // the queue drained: a new event is taken again
    purgeUnreachableAfterEvent(['conv-after']);
    await unreachableEventsSettled();
    expect(jobs.readMode).toHaveBeenCalledTimes(UNREACHABLE_EVENT_QUEUE_MAX + 1);
  });
});
