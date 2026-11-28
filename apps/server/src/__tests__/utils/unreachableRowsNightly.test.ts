import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Prisma } from '../../generated/prisma/client';

// The nightly pass of utils/unreachableRows.ts (the job `unreachable-rows`),
// run against a small in-memory model of the tables it reads: each statement
// is recognised by its text and answered from the model the way the
// database would answer it. The statements' own SQL and the batch's order
// are pinned in unreachableRows.test.ts; here what the pass does with them:
// the walk, the dedupe, the two modes, the caps, the guards and the record.

/** A tagged-template call as the driver gets it: nested Prisma.sql fragments inlined, their values in place. */
function flatten(strings: TemplateStringsArray, values: unknown[]): { sql: string; values: unknown[] } {
  const q = Prisma.sql(strings, ...values);
  return { sql: q.sql.replace(/\s+/g, ' ').trim(), values: q.values };
}

/**
 * The walk's last condition: the OLDEST message of the walked row's
 * conversation at or below its PURGE floor, read by the batch's own
 * sub-select. The model answers a walk only when it carries this; any other
 * walk is refused.
 */
const WALK_BY_PURGE_FLOOR = /AND \( SELECT m\.created_at FROM messages m WHERE m\.conversation_id = r\.conversation_id ORDER BY m\.created_at LIMIT 1 \) <= \( SELECT CASE .* END FROM conversations c .* WHERE c\.id = r\.conversation_id \) ORDER BY/;

interface Read { userId: string; hiddenAt: Date | null; clearedAt: Date | null }
interface Msg { id: string; createdAt: Date; keys: string[] }
interface Conv { user1Id: string | null; user2Id: string | null; reads: Read[]; messages: Msg[]; held?: boolean }
interface Backup { id: string; userId: string; scope: string }

const db = vi.hoisted(() => ({
  convs: new Map<string, Conv>(),
  backups: [] as Backup[],
  secureChannels: new Set<string>(),
  plainChannels: new Set<string>(),
  /** statements in the order they run, by name */
  ran: [] as string[],
  /** the row lock each batch read carried, in the order they ran */
  batchLocks: [] as string[],
  /** a conversation whose lock statement throws */
  failLockOf: null as string | null,
  /** the first existence read of conversations answers nothing (a wrong statement) */
  blindExistence: false,
}));

const at = (iso: string) => new Date(iso);
const FLOOR_1 = at('2026-11-20T10:00:00.000Z');
const FLOOR_2 = at('2026-11-21T10:00:00.000Z');

/** The purge floor as the CASE of the batch statement computes it. */
function purgeFloorOf(conv: Conv): Date | null {
  const floorOf = (id: string | null) => (id === null ? undefined : conv.reads.find((r) => r.userId === id)?.clearedAt ?? null);
  const a = floorOf(conv.user1Id);
  const b = floorOf(conv.user2Id);
  if (a === undefined && b === undefined) return null;
  if (a === null || b === null) return null;
  if (a === undefined) return b!;
  if (b === undefined) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

const byTimeThenId = (x: Msg, y: Msg) => x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);

function txRaw(strings: TemplateStringsArray, ...given: unknown[]): Promise<unknown> {
  const { sql, values } = flatten(strings, given);
  if (/FOR KEY SHARE SKIP LOCKED/.test(sql)) {
    db.ran.push('tx: lock');
    const id = values[0] as string;
    if (db.failLockOf === id) return Promise.reject(Object.assign(new Error('Transaction already closed'), { name: 'PrismaClientKnownRequestError', code: 'P2028' }));
    const conv = db.convs.get(id);
    return Promise.resolve(!conv || conv.held ? [] : [{ id }]);
  }
  if (/FROM messages m/.test(sql)) {
    db.ran.push('tx: batch');
    db.batchLocks.push(/FOR UPDATE OF m$/.test(sql) ? 'FOR UPDATE OF m' : /\bFOR\s+(UPDATE|NO KEY UPDATE|SHARE|KEY SHARE)\b/.test(sql) ? 'another lock' : 'none');
    const [id, , after, , limit] = values as [string, string, string | null, string | null, number];
    const conv = db.convs.get(id)!;
    const floor = purgeFloorOf(conv);
    if (!floor) return Promise.resolve([]);
    let rows = conv.messages.filter((m) => m.createdAt.getTime() <= floor.getTime()).sort(byTimeThenId);
    if (after !== null) {
      const cursor = conv.messages.find((m) => m.id === after);
      if (!cursor) return Promise.resolve([]);
      rows = rows.filter((m) => byTimeThenId(m, cursor) > 0);
    }
    return Promise.resolve(rows.slice(0, limit).map((m) => ({ id: m.id, createdAt: m.createdAt })));
  }
  if (/FROM message_attachments/.test(sql)) {
    db.ran.push('tx: keys');
    const ids = new Set(values[0] as string[]);
    const keys = [...db.convs.values()].flatMap((c) => c.messages).filter((m) => ids.has(m.id)).flatMap((m) => m.keys);
    return Promise.resolve(keys.map((s3Key) => ({ s3Key })));
  }
  if (/DELETE FROM messages/.test(sql)) {
    db.ran.push('tx: delete');
    const [list, id] = values as [string[], string];
    const ids = new Set(list);
    const conv = db.convs.get(id)!;
    const gone = conv.messages.filter((m) => ids.has(m.id));
    conv.messages = conv.messages.filter((m) => !ids.has(m.id));
    return Promise.resolve(gone.map((m) => ({ id: m.id })));
  }
  throw new Error(`unexpected statement in a batch: ${sql}`);
}

function sharedRaw(strings: TemplateStringsArray, ...given: unknown[]): Promise<unknown> {
  const { sql, values } = flatten(strings, given);
  if (/FROM conversation_reads r/.test(sql)) {
    db.ran.push('walk: conversations');
    if (!WALK_BY_PURGE_FLOOR.test(sql)) throw new Error(`a walk the model does not answer: ${sql}`);
    const [afterUser, afterConv, limit] = values as [string, string, number];
    const rows: Array<{ userId: string; conversationId: string }> = [];
    for (const [conversationId, conv] of db.convs) {
      // the sub-select's answer for this conversation: NULL selects nothing
      const floor = purgeFloorOf(conv);
      for (const r of conv.reads) {
        if (!r.clearedAt) continue;
        if (r.userId < afterUser || (r.userId === afterUser && conversationId <= afterConv)) continue;
        if (conv.reads.some((o) => o.clearedAt && o.userId < r.userId)) continue;
        if (!floor || !conv.messages.some((m) => m.createdAt.getTime() <= floor.getTime())) continue;
        rows.push({ userId: r.userId, conversationId });
      }
    }
    rows.sort((x, y) => (x.userId === y.userId ? (x.conversationId < y.conversationId ? -1 : 1) : x.userId < y.userId ? -1 : 1));
    return Promise.resolve(rows.slice(0, limit));
  }
  if (/FROM e2e_message_key_backups\s+WHERE \(user_id/.test(sql)) {
    db.ran.push('walk: backups');
    const [afterUser, afterScope, limit] = values as [string, string, number];
    const pairs = new Map<string, { userId: string; scope: string; rows: number }>();
    for (const b of db.backups) {
      if (b.userId < afterUser || (b.userId === afterUser && b.scope <= afterScope)) continue;
      const key = `${b.userId}\u0000${b.scope}`;
      const pair = pairs.get(key) ?? { userId: b.userId, scope: b.scope, rows: 0 };
      pair.rows++;
      pairs.set(key, pair);
    }
    const sorted = [...pairs.values()].sort((x, y) => (x.userId === y.userId ? (x.scope < y.scope ? -1 : 1) : x.userId < y.userId ? -1 : 1));
    return Promise.resolve(sorted.slice(0, limit));
  }
  if (/SELECT id FROM conversations WHERE id = ANY/.test(sql)) {
    db.ran.push('exists: conversations');
    if (db.blindExistence) return Promise.resolve([]);
    return Promise.resolve((values[0] as string[]).filter((id) => db.convs.has(id)).map((id) => ({ id })));
  }
  if (/SELECT id FROM channels WHERE id = ANY/.test(sql)) {
    db.ran.push('exists: secure channels');
    return Promise.resolve((values[0] as string[]).filter((id) => db.secureChannels.has(id)).map((id) => ({ id })));
  }
  if (/DELETE FROM e2e_message_key_backups/.test(sql)) {
    db.ran.push('delete: backups');
    const [userId, scope, limit] = values as [string, string, number];
    const mine = db.backups.filter((b) => b.userId === userId && b.scope === scope).sort((x, y) => (x.id < y.id ? -1 : 1)).slice(0, limit);
    const taken = new Set(mine);
    db.backups = db.backups.filter((b) => !taken.has(b));
    return Promise.resolve(mine.map((b) => ({ id: b.id })));
  }
  throw new Error(`unexpected statement: ${sql}`);
}

const tx = {
  $queryRaw: vi.fn(txRaw),
  conversation: {
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      db.ran.push('tx: sides');
      const conv = db.convs.get(where.id);
      return conv ? { user1Id: conv.user1Id, user2Id: conv.user2Id, reads: conv.reads } : null;
    }),
  },
};

vi.mock('../../utils/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    $queryRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => sharedRaw(strings, ...values)),
    conversation: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        db.ran.push('recheck: conversations');
        return where.id.in.filter((id) => db.convs.has(id)).map((id) => ({ id }));
      }),
    },
    channel: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] }; secure: boolean } }) => {
        db.ran.push('recheck: secure channels');
        expect(where.secure).toBe(true);
        return where.id.in.filter((id) => db.secureChannels.has(id)).map((id) => ({ id }));
      }),
    },
  },
}));

const redisSet = vi.hoisted(() => vi.fn());
const redisEval = vi.hoisted(() => vi.fn());
vi.mock('../../utils/redis', () => ({
  NODE_ID: () => 'node-under-test',
  getRedis: () => ({ set: redisSet, eval: redisEval }),
}));

const deleteBlobs = vi.hoisted(() => vi.fn());
vi.mock('../../utils/attachmentBlobs', () => ({ deleteAttachmentBlobs: (...a: unknown[]) => deleteBlobs(...a) }));
vi.mock('../../utils/s3', () => ({ VALID_ATTACHMENT_KEY_RE: /^attachments\/(ch|dm)-[\w-]+\/[\w]+-[\w][\w.-]*$/ }));

import {
  runUnreachableRows,
  sweepUnreachableRows,
  startUnreachableRows,
  stopUnreachableRows,
  UNREACHABLE_NIGHT_MAX_MESSAGES,
  UNREACHABLE_NIGHT_MAX_BACKUPS,
  UNREACHABLE_CANDIDATE_PAGE,
  UNREACHABLE_BACKUP_PAGE,
  UNREACHABLE_BATCH,
  UNREACHABLE_ROWS_LOCK_KEY,
  UNREACHABLE_ROWS_LOCK_TTL_SECONDS,
  UNREACHABLE_ROWS_RETRY_MS,
} from '../../utils/unreachableRows';
import { prisma } from '../../utils/prisma';
import { jobDefinition, runJobWith, type JobRun } from '../../utils/jobs';
import { useFakeJobStore, restoreJobStore, type FakeJobStore } from '../helpers/jobStoreFake';

const read = (userId: string, clearedAt: Date | null) => ({ userId, hiddenAt: clearedAt, clearedAt });
const ms = (d: Date, n: number) => new Date(d.getTime() + n);
/** `n` messages ending `gapMs` before `end`, one millisecond apart. */
function messages(prefix: string, n: number, end: Date, keys: (i: number) => string[] = () => []): Msg[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${String(i).padStart(6, '0')}`, createdAt: ms(end, -(n - i)), keys: keys(i) }));
}

let store: FakeJobStore;
const definition = jobDefinition('unreachable-rows')!;
const runIn = (mode: 'on' | 'count' | null) => {
  if (mode) store.modes.set('unreachable-rows', mode);
  return runJobWith(definition, (run: JobRun) => runUnreachableRows(run));
};

beforeEach(() => {
  vi.clearAllMocks();
  db.convs.clear();
  db.backups = [];
  db.secureChannels.clear();
  db.plainChannels.clear();
  db.ran.length = 0;
  db.batchLocks.length = 0;
  db.failLockOf = null;
  db.blindExistence = false;
  redisSet.mockResolvedValue('OK');
  redisEval.mockResolvedValue(1);
  store = useFakeJobStore();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  stopUnreachableRows();
  restoreJobStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Both cleared: 5 rows below the smaller floor (2 with a file), 3 between the floors, 2 above both. */
function seedBothCleared(id = 'conv-a') {
  db.convs.set(id, {
    user1Id: 'user-1', user2Id: 'user-2',
    reads: [read('user-1', FLOOR_1), read('user-2', FLOOR_2)],
    messages: [
      ...messages(`${id}-below`, 5, ms(FLOOR_1, 1), (i) => (i < 2 ? [`attachments/dm-${id}/abc-${i}.png`] : [])),
      ...messages(`${id}-between`, 3, ms(FLOOR_2, 1)).map((m, i) => ({ ...m, createdAt: ms(FLOOR_1, 1 + i) })),
      ...messages(`${id}-above`, 2, ms(FLOOR_2, 10)),
    ],
  });
}

describe('the nightly statements, as sent', () => {
  const sent = () => vi.mocked(prisma.$queryRaw).mock.calls.map((c) => flatten(c[0] as unknown as TemplateStringsArray, c.slice(1)));
  const batchReads = () => vi.mocked(tx.$queryRaw).mock.calls
    .map((c) => flatten(c[0] as unknown as TemplateStringsArray, c.slice(1)))
    .filter((s) => s.sql.includes('FROM messages m'));
  /** The purge floor's sub-select of a statement, from its CASE to its closing parenthesis. */
  const floorSubSelect = (sql: string) => sql.match(/\( SELECT CASE .*? WHERE c\.id = (\?|r\.conversation_id) \)/)?.[0] ?? null;

  it('the candidate walk: the read rows with a floor, by primary key, each conversation once (at its smallest user id with a floor), only with its oldest message at or below the purge floor', async () => {
    seedBothCleared();
    await runIn('on');
    const [walk] = sent();
    expect(walk.sql).toBe(
      'SELECT r.user_id AS "userId", r.conversation_id AS "conversationId" FROM conversation_reads r '
      + 'WHERE r.cleared_at IS NOT NULL AND (r.user_id, r.conversation_id) > (?, ?) '
      + 'AND NOT EXISTS ( SELECT 1 FROM conversation_reads o WHERE o.conversation_id = r.conversation_id AND o.cleared_at IS NOT NULL AND o.user_id < r.user_id ) '
      + 'AND ( SELECT m.created_at FROM messages m WHERE m.conversation_id = r.conversation_id ORDER BY m.created_at LIMIT 1 ) <= '
      + '( SELECT CASE '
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
      + 'WHERE c.id = r.conversation_id ) '
      + 'ORDER BY r.user_id, r.conversation_id LIMIT ?',
    );
    // the conversation is named by the walked row, never by a parameter
    expect(walk.values).toEqual(['', '', UNREACHABLE_CANDIDATE_PAGE]);
    expect(walk.sql).not.toMatch(/\b(LEAST|MIN|GREATEST)\s*\(/i);
  });

  it('the walk and the batch read carry the same purge floor, word for word, up to the conversation it names', async () => {
    seedBothCleared();
    await runIn('on');
    const walkFloor = floorSubSelect(sent()[0].sql);
    const batchFloor = floorSubSelect(batchReads()[0].sql);
    expect(walkFloor).not.toBeNull();
    expect(batchFloor).not.toBeNull();
    expect(walkFloor!.replace('WHERE c.id = r.conversation_id )', 'WHERE c.id = ? )')).toBe(batchFloor);
  });

  it('the backups: the (account, scope) pairs walked by keyset in (user_id, conversation_id) order, one existence read per kind, the secure channels only, and deletes per pair in bounded statements', async () => {
    db.backups = [{ id: 'k-1', userId: 'user-1', scope: 'conv-deleted' }, { id: 'k-2', userId: 'user-1', scope: 'ch:chan-gone' }];
    await runIn('on');
    const statements = sent();
    expect(statements.map((s) => s.sql)).toEqual([
      expect.stringContaining('FROM conversation_reads r'),
      'SELECT user_id AS "userId", conversation_id AS "scope", count(*)::int AS "rows" FROM e2e_message_key_backups '
        + 'WHERE (user_id, conversation_id) > (?, ?) GROUP BY user_id, conversation_id ORDER BY user_id, conversation_id LIMIT ?',
      'SELECT id FROM conversations WHERE id = ANY(?::text[])',
      'SELECT id FROM channels WHERE id = ANY(?::text[]) AND secure = true',
      'DELETE FROM e2e_message_key_backups WHERE id IN ( SELECT id FROM e2e_message_key_backups WHERE user_id = ? AND conversation_id = ? ORDER BY id LIMIT ? ) RETURNING id',
      expect.stringContaining('DELETE FROM e2e_message_key_backups'),
    ]);
    expect(statements[2].values).toEqual([['conv-deleted']]);
    expect(statements[3].values).toEqual([['chan-gone']]);
    expect(statements[4].values).toEqual(['user-1', 'ch:chan-gone', 1000]);
    expect(statements[5].values).toEqual(['user-1', 'conv-deleted', 1000]);
    // the second, independent read, through the typed client, before any delete
    expect(db.ran.indexOf('recheck: conversations')).toBeLessThan(db.ran.indexOf('delete: backups'));
    expect(db.ran.indexOf('recheck: secure channels')).toBeLessThan(db.ran.indexOf('delete: backups'));
  });
});

describe('the nightly pass: mode count, the default', () => {
  it('runs in count mode when no mode is stored, counts what it would delete, deletes nothing, and records the counts', async () => {
    seedBothCleared();
    db.backups = [{ id: 'b-1', userId: 'user-1', scope: 'conv-gone' }, { id: 'b-2', userId: 'user-1', scope: 'conv-gone' }];

    const tick = await runIn(null);

    expect(tick).toMatchObject({ ran: true, ok: true });
    expect(db.ran).not.toContain('tx: delete');
    expect(db.ran).not.toContain('delete: backups');
    expect(db.convs.get('conv-a')!.messages).toHaveLength(10);
    expect(db.backups).toHaveLength(2);
    expect(deleteBlobs).not.toHaveBeenCalled();
    expect(store.runs).toHaveLength(1);
    expect(store.runs[0]).toMatchObject({
      job: 'unreachable-rows', mode: 'count', outcome: 'success',
      summary: { conversations: 1, messages: 5, files: 2, skippedLocked: 0, backups: 2, backupScopes: 1, otherShape: 0, capped: 0 },
    });
  });

  it('a conversation both people cleared is counted once', async () => {
    seedBothCleared();
    const result = await sweepUnreachableRows();
    expect(result).toMatchObject({ mode: 'count', conversations: 1, messages: 5 });
    expect(db.ran.filter((s) => s === 'tx: lock')).toHaveLength(1);
  });

  it('a conversation only one person cleared, or one whose other side never read it: never taken, no transaction opened', async () => {
    db.convs.set('conv-one', { user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_1), read('user-2', null)], messages: messages('one', 4, FLOOR_1) });
    db.convs.set('conv-noread', { user1Id: 'user-1', user2Id: 'user-3', reads: [read('user-1', FLOOR_1)], messages: messages('noread', 4, FLOOR_1) });

    const result = await sweepUnreachableRows();

    expect(result).toMatchObject({ conversations: 0, messages: 0, failedStep: null });
    expect(db.ran).toEqual(['walk: conversations', 'walk: backups']);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('reads its batches without a lock on the message rows; mode on locks them FOR UPDATE OF m', async () => {
    seedBothCleared();
    await runIn('count');
    expect(db.batchLocks).toEqual(['none']);
    db.batchLocks.length = 0;
    await runIn('on');
    expect(db.batchLocks).toEqual(['FOR UPDATE OF m']);
  });
});

// ─── The walk: a conversation only while it can hold a row to purge ─────────

/** Both cleared, the SMALLER user id holding the LARGER floor: 5 rows at or below FLOOR_1 (the purge floor), 3 between the floors, 2 above both. */
function seedCrossed(id = 'conv-x', below = 5) {
  db.convs.set(id, {
    user1Id: 'user-1', user2Id: 'user-2',
    reads: [read('user-1', FLOOR_2), read('user-2', FLOOR_1)],
    messages: [
      ...messages(`${id}-below`, below, ms(FLOOR_1, 1)),
      ...messages(`${id}-between`, 3, ms(FLOOR_1, 4)),
      ...messages(`${id}-above`, 2, ms(FLOOR_2, 10)),
    ],
  });
}

const lockCount = () => db.ran.filter((s) => s === 'tx: lock').length;

describe('the nightly walk takes a conversation only while it can hold a row to purge', () => {
  it('a one-sided clear is never taken: no transaction, nothing counted', async () => {
    db.convs.set('conv-one', { user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_2), read('user-2', null)], messages: messages('one', 4, FLOOR_1) });
    db.convs.set('conv-none', { user1Id: 'user-1', user2Id: 'user-2', reads: [read('user-1', FLOOR_2)], messages: messages('none', 4, FLOOR_1) });

    await runIn('on');

    expect(lockCount()).toBe(0);
    expect(store.runs[0]).toMatchObject({ outcome: 'success', summary: { conversations: 0, messages: 0, skippedLocked: 0 } });
  });

  it('two floors with rows only between them is never taken (the smaller user id holds the larger floor)', async () => {
    seedCrossed('conv-x', 0);

    await runIn('on');

    expect(lockCount()).toBe(0);
    expect(db.convs.get('conv-x')!.messages).toHaveLength(5);
    expect(store.runs[0]).toMatchObject({ outcome: 'success', summary: { conversations: 0, messages: 0 } });
  });

  it('two floors with a row exactly at the smaller floor: taken once, and only what lies at or below the smaller floor goes', async () => {
    seedCrossed('conv-x', 0);
    db.convs.get('conv-x')!.messages.push({ id: 'conv-x-at', createdAt: FLOOR_1, keys: [] });

    await runIn('on');

    expect(lockCount()).toBe(1);
    expect(db.convs.get('conv-x')!.messages.map((m) => m.id)).not.toContain('conv-x-at');
    expect(db.convs.get('conv-x')!.messages).toHaveLength(5);
    expect(store.runs[0]).toMatchObject({ outcome: 'success', summary: { conversations: 1, messages: 1 } });
  });

  it('one NULL side, the other with a floor: taken, by that floor alone', async () => {
    db.convs.set('conv-n', { user1Id: null, user2Id: 'user-2', reads: [read('user-2', FLOOR_1)], messages: [...messages('n-below', 3, ms(FLOOR_1, 1)), ...messages('n-above', 2, ms(FLOOR_1, 5))] });

    await runIn('on');

    expect(lockCount()).toBe(1);
    expect(db.convs.get('conv-n')!.messages.map((m) => m.id)).toEqual(['n-above-000000', 'n-above-000001']);
    expect(store.runs[0].summary).toMatchObject({ conversations: 1, messages: 3 });
  });

  it('two NULL sides is never taken, even with a read row left behind', async () => {
    db.convs.set('conv-gone', { user1Id: null, user2Id: null, reads: [read('user-1', FLOOR_1)], messages: messages('gone', 3, FLOOR_1) });

    await runIn('on');

    expect(lockCount()).toBe(0);
    expect(store.runs[0]).toMatchObject({ outcome: 'success', summary: { conversations: 0, messages: 0 } });
  });

  it('after a purge in mode on, the conversation is no longer taken the next night', async () => {
    seedCrossed();
    await runIn('on');
    expect(store.runs[0].summary).toMatchObject({ conversations: 1, messages: 5 });
    expect(lockCount()).toBe(1);

    db.ran.length = 0;
    await runIn('on');

    expect(lockCount()).toBe(0);
    expect(db.convs.get('conv-x')!.messages).toHaveLength(5);
    expect(store.runs[1]).toMatchObject({ outcome: 'success', summary: { conversations: 0, messages: 0 } });
  });

  it('in mode count it is taken again the next night (nothing was deleted), and counted once each night', async () => {
    seedCrossed();
    await runIn('count');
    db.ran.length = 0;
    await runIn('count');

    expect(lockCount()).toBe(1);
    expect(db.convs.get('conv-x')!.messages).toHaveLength(10);
    for (const r of store.runs) expect(r).toMatchObject({ mode: 'count', outcome: 'success', summary: { conversations: 1, messages: 5 } });
  });
});

describe('the nightly pass: mode on', () => {
  it('deletes exactly the rows at or below every live side\'s floor, hands their files over after the commit, and reclaims the backups of gone scopes', async () => {
    seedBothCleared();
    // a deleted account's conversation: the remaining side's floor alone decides
    db.convs.set('conv-b', { user1Id: null, user2Id: 'user-2', reads: [read('user-2', FLOOR_2)], messages: [...messages('b-below', 4, ms(FLOOR_2, 1)), ...messages('b-above', 1, ms(FLOOR_2, 5))] });
    db.secureChannels.add('chan-live');
    db.plainChannels.add('chan-plain');
    db.backups = [
      { id: 'k-1', userId: 'user-1', scope: 'conv-a' },          // exists, cleared: kept
      { id: 'k-2', userId: 'user-1', scope: 'conv-deleted' },    // gone: reclaimed
      { id: 'k-3', userId: 'user-2', scope: 'conv-deleted' },
      { id: 'k-4', userId: 'user-2', scope: 'ch:chan-live' },    // a secure channel that exists: kept
      { id: 'k-5', userId: 'user-2', scope: 'ch:chan-gone' },    // gone: reclaimed
      { id: 'k-6', userId: 'user-2', scope: 'ch:chan-plain' },   // names no SECURE channel: reclaimed
      { id: 'k-7', userId: 'user-2', scope: 'chv:chan-gone' },   // another shape: never touched
      { id: 'k-8', userId: 'user-3', scope: 'not an id at all' },
    ];

    const tick = await runIn('on');

    expect(tick).toMatchObject({ ran: true, ok: true });
    expect(db.convs.get('conv-a')!.messages.map((m) => m.id)).toEqual([
      ...messages('conv-a-between', 3, FLOOR_1).map((m) => m.id),
      ...messages('conv-a-above', 2, FLOOR_2).map((m) => m.id),
    ]);
    expect(db.convs.get('conv-b')!.messages.map((m) => m.id)).toEqual(['b-above-000000']);
    expect(deleteBlobs).toHaveBeenCalledTimes(1);
    expect(deleteBlobs).toHaveBeenCalledWith(['attachments/dm-conv-a/abc-0.png', 'attachments/dm-conv-a/abc-1.png'], '[Unreachable]', 'unreachable direct messages');
    expect(db.backups.map((b) => b.id).sort()).toEqual(['k-1', 'k-4', 'k-7', 'k-8']);
    expect(store.runs[0]).toMatchObject({
      mode: 'on', outcome: 'success',
      summary: { conversations: 2, messages: 9, files: 2, skippedLocked: 0, backups: 4, backupScopes: 4, otherShape: 2, capped: 0 },
    });
  });

  it('a second night finds nothing more: what is left is visible to someone', async () => {
    seedBothCleared();
    await runIn('on');
    db.ran.length = 0;
    const second = await sweepUnreachableRows({ mode: 'on', count: () => {}, note: () => {}, skip: () => {}, fail: () => {}, lockHeld: () => {}, job: 'unreachable-rows' });
    expect(second).toMatchObject({ conversations: 0, messages: 0 });
    // the walk's necessary condition leaves it out: no transaction at all
    expect(db.ran).not.toContain('tx: lock');
  });

  it('a conversation held FOR UPDATE by another transaction is left for later and counted as such', async () => {
    seedBothCleared('conv-a');
    seedBothCleared('conv-c');
    db.convs.get('conv-a')!.held = true;

    await runIn('on');

    expect(db.convs.get('conv-a')!.messages).toHaveLength(10);
    expect(db.convs.get('conv-c')!.messages).toHaveLength(5);
    expect(store.runs[0].summary).toMatchObject({ conversations: 1, messages: 5, skippedLocked: 1 });
  });

  it('walks the candidates page after page by the primary key', async () => {
    for (let i = 0; i < UNREACHABLE_CANDIDATE_PAGE + 3; i++) {
      const id = `conv-${String(i).padStart(4, '0')}`;
      db.convs.set(id, { user1Id: `user-${String(i).padStart(4, '0')}`, user2Id: null, reads: [read(`user-${String(i).padStart(4, '0')}`, FLOOR_1)], messages: messages(id, 1, FLOOR_1) });
    }
    await runIn('on');
    expect(db.ran.filter((s) => s === 'walk: conversations')).toHaveLength(2);
    expect(store.runs[0].summary).toMatchObject({ conversations: UNREACHABLE_CANDIDATE_PAGE + 3, messages: UNREACHABLE_CANDIDATE_PAGE + 3 });
  });
});

describe('the nightly caps', () => {
  it('messages: stops at the cap, says capped, and the backups still get their own cap', async () => {
    const big = UNREACHABLE_NIGHT_MAX_MESSAGES + 2 * UNREACHABLE_BATCH;
    db.convs.set('conv-big', { user1Id: 'user-1', user2Id: null, reads: [read('user-1', FLOOR_1)], messages: messages('big', big, ms(FLOOR_1, 1)) });
    db.backups = [{ id: 'k-1', userId: 'user-1', scope: 'conv-deleted' }];

    await runIn('on');

    expect(db.convs.get('conv-big')!.messages).toHaveLength(big - UNREACHABLE_NIGHT_MAX_MESSAGES);
    expect(store.runs[0].summary).toMatchObject({ messages: UNREACHABLE_NIGHT_MAX_MESSAGES, capped: 1, backups: 1 });
  });

  it('the cap bounds counting too', async () => {
    const big = UNREACHABLE_NIGHT_MAX_MESSAGES + 10;
    db.convs.set('conv-big', { user1Id: 'user-1', user2Id: null, reads: [read('user-1', FLOOR_1)], messages: messages('big', big, ms(FLOOR_1, 1)) });

    await runIn('count');

    expect(db.convs.get('conv-big')!.messages).toHaveLength(big);
    expect(store.runs[0].summary).toMatchObject({ messages: UNREACHABLE_NIGHT_MAX_MESSAGES, capped: 1 });
  });

  it('backups: stops at their cap in both modes, and says capped', async () => {
    db.backups = Array.from({ length: UNREACHABLE_NIGHT_MAX_BACKUPS + 5 }, (_, i) => ({ id: `k-${String(i).padStart(6, '0')}`, userId: 'user-1', scope: 'conv-deleted' }));

    await runIn('count');
    expect(store.runs[0].summary).toMatchObject({ backups: UNREACHABLE_NIGHT_MAX_BACKUPS, capped: 1 });
    expect(db.backups).toHaveLength(UNREACHABLE_NIGHT_MAX_BACKUPS + 5);

    await runIn('on');
    expect(db.backups).toHaveLength(5);
    expect(store.runs[1].summary).toMatchObject({ backups: UNREACHABLE_NIGHT_MAX_BACKUPS, backupScopes: 1, capped: 1 });
  });

  it('walks the backup pairs page after page', async () => {
    db.backups = Array.from({ length: UNREACHABLE_BACKUP_PAGE + 2 }, (_, i) => ({ id: `k-${i}`, userId: `user-${String(i).padStart(4, '0')}`, scope: 'conv-deleted' }));
    await runIn('on');
    expect(db.ran.filter((s) => s === 'walk: backups')).toHaveLength(2);
    expect(db.backups).toHaveLength(0);
  });
});

describe('the nightly guards', () => {
  it('a scope of another shape is never decided, never re-read, never deleted: counted as otherShape', async () => {
    db.backups = [
      { id: 'k-1', userId: 'user-1', scope: 'chv:voice-1' },
      { id: 'k-2', userId: 'user-1', scope: 'ch:' },
      { id: 'k-3', userId: 'user-1', scope: 'conv with spaces' },
      { id: 'k-4', userId: 'user-1', scope: 'x'.repeat(65) },
    ];
    await runIn('on');
    expect(db.backups).toHaveLength(4);
    expect(db.ran).not.toContain('exists: conversations');
    expect(db.ran).not.toContain('exists: secure channels');
    expect(db.ran).not.toContain('delete: backups');
    expect(store.runs[0].summary).toMatchObject({ otherShape: 4, backups: 0 });
  });

  it('a scope that the first read calls gone but the typed client finds is refused: nothing of the page is deleted, the run fails without an id', async () => {
    db.convs.set('conv-live', { user1Id: 'user-1', user2Id: 'user-2', reads: [], messages: [] });
    db.backups = [{ id: 'k-1', userId: 'user-1', scope: 'conv-deleted' }, { id: 'k-2', userId: 'user-1', scope: 'conv-live' }];
    db.blindExistence = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const tick = await runIn('on');

    expect(tick).toMatchObject({ ran: true, ok: true });
    expect(db.backups).toHaveLength(2);
    expect(db.ran).not.toContain('delete: backups');
    expect(store.runs[0]).toMatchObject({ outcome: 'failed', summary: { backups: 0 } });
    expect(store.runs[0].error).toBe('UnreachableRowsGuardError [UNREACHABLE_GUARD]: 1 of 2 history-key backup scope(s) found gone exist on a second read; the run was refused and nothing more was deleted');
    expect(String(store.runs[0].error)).not.toMatch(/conv-|user-/);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][1])).not.toMatch(/conv-|user-/);
  });

  it('a batch that fails ends the run as failed: what committed before stays deleted, nothing after it runs', async () => {
    seedBothCleared('conv-a');
    seedBothCleared('conv-b');
    db.failLockOf = 'conv-b';
    db.backups = [{ id: 'k-1', userId: 'user-1', scope: 'conv-deleted' }];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runIn('on');

    expect(db.convs.get('conv-a')!.messages).toHaveLength(5);
    expect(db.convs.get('conv-b')!.messages).toHaveLength(10);
    expect(db.backups).toHaveLength(1);
    expect(store.runs[0]).toMatchObject({ outcome: 'failed', summary: { conversations: 1, messages: 5 } });
    expect(error.mock.calls[0][0]).toBe('[Unreachable] The nightly pass stopped at a failed step; what it deleted before stays deleted, the rest waits for the next run:');
    expect(typeof error.mock.calls[0][1]).toBe('string');
  });

  it('a mode stored as off runs nothing at all', async () => {
    seedBothCleared();
    store.modes.set('unreachable-rows', 'off');
    expect(await runIn(null)).toEqual({ ran: false });
    expect(db.ran).toEqual([]);
    expect(store.runs).toHaveLength(0);
  });
});

describe('the nightly cluster lock and schedule', () => {
  it('claims its own lock for 20 hours and holds it after the run', async () => {
    const result = await runUnreachableRows();
    expect(result).toMatchObject({ mode: 'count', messages: 0 });
    expect(UNREACHABLE_ROWS_LOCK_KEY).toBe('lock:unreachablerows');
    expect(UNREACHABLE_ROWS_LOCK_TTL_SECONDS).toBe(20 * 60 * 60);
    expect(redisSet).toHaveBeenCalledWith(UNREACHABLE_ROWS_LOCK_KEY, expect.stringMatching(/^node-under-test:/), { NX: true, EX: UNREACHABLE_ROWS_LOCK_TTL_SECONDS });
    expect(redisEval).not.toHaveBeenCalled();
  });

  it('a peer holds the lock: no statement, no record', async () => {
    redisSet.mockResolvedValue(null);
    seedBothCleared();
    await runIn('on');
    expect(db.ran).toEqual([]);
    expect(store.runs).toHaveLength(0);
  });

  it('Redis unreachable: no statement, a skip recorded', async () => {
    redisSet.mockRejectedValue(new Error('ECONNREFUSED'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runIn('on');
    expect(db.ran).toEqual([]);
    expect(store.runs[0]).toMatchObject({ outcome: 'skipped', skipReason: 'store-unavailable' });
  });

  it('runs nightly at 04:45, and again after the retry delay when Redis was unreachable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 4, 44, 0, 0));
    redisSet.mockRejectedValue(new Error('ECONNREFUSED'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    startUnreachableRows();
    startUnreachableRows();
    await vi.advanceTimersByTimeAsync(60 * 1000);

    const delays = setTimeoutSpy.mock.calls.map((c) => c[1]).filter((d) => d === 60 * 1000 || d === UNREACHABLE_ROWS_RETRY_MS || (typeof d === 'number' && d > 60 * 60 * 1000));
    expect(delays).toEqual([60 * 1000, UNREACHABLE_ROWS_RETRY_MS]);
    expect(UNREACHABLE_ROWS_RETRY_MS).toBe(15 * 60 * 1000);
  });

  it('after a run, the next one is the next night\'s slot', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 4, 44, 0, 0));
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    startUnreachableRows();
    await vi.advanceTimersByTimeAsync(60 * 1000);

    expect(setTimeoutSpy.mock.calls.map((c) => c[1]).filter((d) => typeof d === 'number' && d >= 60 * 1000)).toEqual([60 * 1000, 24 * 60 * 60 * 1000]);
    expect(store.runs).toHaveLength(1);
  });
});
