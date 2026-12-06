import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * A device registration takes a session as proof when that session was
 * opened by a sign-in with the account's credentials minutes ago
 * (isRecentCredentialSession, utils/sessionStore.ts): the statement reads
 * `created_at`, which insertSession writes for EVERY session it opens. So
 * every place that opens a session is listed here with whether the person
 * proved the account's credentials right before it. One that did not must be
 * left out by the statement itself (today: the upgrade of a refresh token
 * issued before sessions, whose redemption record the statement reads). A
 * new caller fails this test until it is classified here.
 */

const SRC = resolve(__dirname, '../..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'generated' || name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (/\.ts$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

const files = sourceFiles(SRC).map((path) => ({
  rel: relative(SRC, path).replace(/\\/g, '/'),
  // the working copy may hold CRLF line ends
  text: readFileSync(path, 'utf8').replace(/\r\n/g, '\n'),
}));

interface Opener { file: string; fn: string; call: string }

/** Every call of `name(` outside its own definition, with the function it is written in. */
function callsOf(name: string): Opener[] {
  const out: Opener[] = [];
  const call = new RegExp(`\\b${name}\\(`, 'g');
  for (const { rel, text } of files) {
    for (const m of text.matchAll(call)) {
      const before = text.slice(0, m.index);
      // the definition itself
      if (/function\s+$/.test(before)) continue;
      const fns = [...before.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)];
      out.push({ file: rel, fn: fns.length ? fns[fns.length - 1][1] : '(module)', call: name });
    }
  }
  return out;
}

/** Every opener, and whether the account's credentials were proved right before it. */
const CLASSIFIED: Array<Opener & { provesCredentials: boolean; why: string }> = [
  {
    file: 'services/authService.ts', fn: 'loginUser', call: 'createSession', provesCredentials: true,
    why: 'the e-mail and the account password were checked (and the second factor skipped only for a trusted-device token)',
  },
  {
    file: 'services/authService.ts', fn: 'verifyLoginTOTP', call: 'createSession', provesCredentials: true,
    why: 'the second step of a password sign-in: its challenge token is signed only after the password was checked',
  },
  {
    file: 'services/authService.ts', fn: 'changePassword', call: 'openSession', provesCredentials: true,
    why: 'the current password was checked (a caller whose token names no session gets a new one)',
  },
  {
    file: 'services/authService.ts', fn: 'revokeOtherSessions', call: 'openSession', provesCredentials: true,
    why: 'the account password was checked (requireAccountPassword) before the transaction',
  },
  {
    file: 'services/signupService.ts', fn: 'completeRegistration', call: 'openSession', provesCredentials: true,
    why: 'the account is created in this transaction from the password and the e-mail code the person just gave',
  },
  {
    file: 'services/sessionService.ts', fn: 'createSession', call: 'openSession', provesCredentials: true,
    why: 'the wrapper the sign-in paths above call: it opens what they ask, nothing of its own',
  },
  {
    file: 'services/sessionService.ts', fn: 'refreshLegacy', call: 'openSession', provesCredentials: false,
    why: 'the upgrade of a refresh token issued before sessions: no password; its redemption record names the session',
  },
];

describe('every place that opens a session is classified for the device registration\'s proof', () => {
  it('the callers of openSession, createSession and insertSession are exactly the classified ones', () => {
    const found = [...callsOf('openSession'), ...callsOf('createSession'), ...callsOf('insertSession')]
      .map((o) => `${o.file} ${o.fn} ${o.call}`).sort();
    const listed = [
      ...CLASSIFIED.map((o) => `${o.file} ${o.fn} ${o.call}`),
      // the one statement that writes a session row, called by openSession alone
      'services/sessionService.ts openSession insertSession',
    ].sort();
    expect(found).toEqual(listed);
  });

  it('the count per file, read from the sources', () => {
    const count = (name: string, file: string) => callsOf(name).filter((o) => o.file === file).length;
    expect(count('createSession', 'services/authService.ts')).toBe(2);
    expect(count('openSession', 'services/authService.ts')).toBe(2);
    expect(count('openSession', 'services/signupService.ts')).toBe(1);
    expect(count('openSession', 'services/sessionService.ts')).toBe(2);
    expect(count('insertSession', 'services/sessionService.ts')).toBe(1);
  });

  it('an opener that proves nothing is left out by the statement: the upgrade links its redemption record in the same transaction, and the statement reads that record', () => {
    expect(CLASSIFIED.filter((o) => !o.provesCredentials).map((o) => o.fn)).toEqual(['refreshLegacy']);
    const service = files.find((f) => f.rel === 'services/sessionService.ts')!.text;
    const upgrade = service.slice(service.indexOf('async function refreshLegacy('));
    const body = upgrade.slice(0, upgrade.indexOf('\n}\n'));
    const opened = body.indexOf('openSession(tx');
    const linked = body.indexOf('store.linkLegacyRedemption(tx, digest, opened.sessionId)');
    expect(opened).toBeGreaterThan(-1);
    expect(linked).toBeGreaterThan(opened);

    const statements = files.find((f) => f.rel === 'utils/sessionStore.ts')!.text;
    const proof = statements.slice(statements.indexOf('export async function isRecentCredentialSession('));
    expect(proof).toMatch(/NOT EXISTS \(SELECT 1 FROM legacy_refresh_redemptions r WHERE r\.session_id = s\.id\)/);
  });

  // The proof reads `created_at`. The list above pins who CALLS the opener;
  // these pin that nothing else can write that column: one statement inserts
  // a session row, no statement sets `created_at` afterwards, and no code
  // writes the table through the typed client. (What a raw statement built
  // from pieces at run time would do is not seen by a scan of the sources.)
  it('one statement inserts a session row, in utils/sessionStore.ts, and no statement moves created_at', () => {
    const inserts = files.flatMap((f) => [...f.text.matchAll(/INSERT\s+INTO\s+"?sessions"?\b/gi)].map(() => f.rel));
    expect(inserts).toEqual(['utils/sessionStore.ts']);

    for (const f of files) {
      for (const m of f.text.matchAll(/UPDATE\s+"?sessions"?\b[\s\S]*?(?:`|;)/gi)) {
        // the SET list of each UPDATE of the table: created_at is only ever READ there
        const set = m[0].slice(m[0].search(/\bSET\b/i), m[0].search(/\bWHERE\b/i) === -1 ? undefined : m[0].search(/\bWHERE\b/i));
        expect(set, `${f.rel}: ${m[0].slice(0, 60)}`).not.toMatch(/\bcreated_at\s*=/i);
      }
    }
  });

  it('nothing writes the sessions table through the typed client', () => {
    const typed = files.flatMap((f) =>
      [...f.text.matchAll(/\.session\.(create|createMany|update|updateMany|upsert)\(/g)].map((m) => `${f.rel} ${m[1]}`));
    expect(typed).toEqual([]);
  });
});
