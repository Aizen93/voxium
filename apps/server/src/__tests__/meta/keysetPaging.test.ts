import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * A walk over a table by id is a keyset: each page is the rows whose id is
 * GREATER than the last id of the page before. Prisma's `cursor` option
 * (with `skip: 1`) names a ROW, and when that row was deleted since the
 * previous page it returns nothing, so a walk that pages that way ends early
 * and silently. No server source passes a `cursor` option to a Prisma read.
 *
 * The scan looks inside the argument of every `findMany`, `findFirst` and
 * `findFirstOrThrow` call (balanced parentheses, comments and string contents
 * blanked), so a `cursor` variable, a query parameter or a comment that
 * merely mentions the option never matches.
 *
 * What it does not see: a raw query, a read of another kind, a read called
 * through another name or with a type argument, options built in a variable
 * and handed over whole, and a `skip` of anything but the literal 1.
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

/** Text with comments and the contents of string literals blanked out. */
function withoutCommentsAndStrings(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
    .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (m) => `'${' '.repeat(m.length - 2)}'`);
}

/** The argument text of every Prisma read call. */
function prismaCallArguments(text: string): string[] {
  const clean = withoutCommentsAndStrings(text);
  const out: string[] = [];
  const re = /\.(?:findMany|findFirst|findFirstOrThrow)\s*\(/g;
  for (let m = re.exec(clean); m; m = re.exec(clean)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < clean.length && depth > 0; i++) {
      if (clean[i] === '(') depth++;
      else if (clean[i] === ')') depth--;
    }
    out.push(clean.slice(start, i - 1));
  }
  return out;
}

/** A `cursor` KEY of the literal (`cursor:` or the shorthand), at any depth. */
const CURSOR_OPTION = /[{,]\s*cursor\s*(?::|,|\})/;
const SKIP_ONE = /\bskip\s*:\s*1\b/;
const pagesByRow = (args: string) => CURSOR_OPTION.test(args) || SKIP_ONE.test(args);

const files = sourceFiles(SRC).map((path) => ({
  rel: relative(SRC, path).replace(/\\/g, '/'),
  text: readFileSync(path, 'utf8'),
}));

describe('no server source pages by a Prisma cursor row', () => {
  it('scans the sources it is meant to', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((f) => f.rel === 'utils/orphanCleanup.ts')).toBe(true);
    expect(files.some((f) => f.rel === 'routes/admin.ts')).toBe(true);
  });

  it('passes no cursor option and no skip: 1 to a Prisma read', () => {
    const hits: string[] = [];
    for (const f of files) {
      for (const args of prismaCallArguments(f.text)) {
        if (pagesByRow(args)) hits.push(f.rel);
      }
    }
    expect(hits).toEqual([]);
  });

  describe('the scan itself', () => {
    it('matches the old paging in each of its spellings', () => {
      const old = [
        'prisma.x.findMany({ where: {}, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) })',
        'prisma.x.findMany({ take: 5, cursor, skip: 1 })',
        'prisma.x.findMany({ skip: 1, take: 5 })',
        'collect((c, take) => prisma.user.findMany({\n  orderBy: { id: "asc" },\n  cursor: { id: c },\n}))',
      ];
      for (const src of old) {
        expect(prismaCallArguments(src).some(pagesByRow)).toBe(true);
      }
    });

    it('does not match a comment, a string, a variable or a keyset', () => {
      const fine = [
        "// Prisma's `cursor` + `skip: 1` keys on the id\nprisma.x.findMany({ where: { id: { gt: cursor } } })",
        'prisma.x.findMany({ where: { id: { gt: cursor } }, take: 1 })',
        "prisma.x.findMany({ where: { name: 'cursor: 1' } })",
        'const cursor = req.query.cursor; prisma.x.findMany({ take: 2 })',
        'prisma.x.findMany({ where: { key: { lt: nextCursor } } })',
      ];
      for (const src of fine) {
        expect(prismaCallArguments(src).some(pagesByRow)).toBe(false);
      }
    });
  });
});
