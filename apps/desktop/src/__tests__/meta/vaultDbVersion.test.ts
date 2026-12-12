// @vitest-environment node
// Pure source check: the version of the vault's IndexedDB database is what
// keeps an older build away from a vault a newer build wrote (vault.ts,
// VAULT_DB_VERSION and its rules R1 to R3). It holds only while every open of
// the vault names that one constant: an open naming a number of its own, or
// no version at all (which opens whatever version is there), would let a
// build read a vault it cannot understand. And no code may delete a vault by
// anything but its exact name: `voxium-e2e-` (the superseded prefix) is a
// prefix of `voxium-e2e-v2-`, so a delete by prefix would take the current
// vault, or a newer one. So every mention of `indexedDB` in the desktop
// sources is listed here; a new one fails this test until it is classified.
//
// Conservative on purpose: only the comments this test is sure of are left
// out (a line that starts with `//`, and a block comment that starts a line,
// up to its end). Anything else, a string or a comment after code included,
// counts as a use: a false alarm is fixed by a look, a use missed would pass
// silently.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../', import.meta.url));
const PACKAGE = fileURLToPath(new URL('../../../package.json', import.meta.url));
const VAULT = 'services/e2e/vault.ts';
const SERVICE = 'services/e2e/e2eService.ts';
const read = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

/** Every source file of the desktop app, tests excluded. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(`${dir}${e.name}/`);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [`${dir}${e.name}`] : [];
  });
}

/**
 * `text` with the comments this test is sure of blanked, same length so
 * positions hold: a line that starts with `//`, and a block comment that
 * starts a line, up to its `*\/` (what follows it on that line stays).
 */
function masked(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  const lines = text.split('\n');
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let from = 0;
    let search = 0;
    if (!inBlock) {
      const indent = line.length - line.trimStart().length;
      const rest = line.slice(indent);
      if (rest.startsWith('//')) {
        lines[i] = line.slice(0, indent) + blank(rest);
        continue;
      }
      if (!rest.startsWith('/*')) continue;
      inBlock = true;
      from = indent;
      search = indent + 2;
    }
    const end = line.indexOf('*/', search);
    if (end === -1) {
      lines[i] = line.slice(0, from) + blank(line.slice(from));
      continue;
    }
    lines[i] = line.slice(0, from) + blank(line.slice(from, end + 2)) + line.slice(end + 2);
    inBlock = false;
  }
  return lines.join('\n');
}

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function']);

/**
 * The name of the function, method or arrow function declared last before
 * `index` in (masked) `text`: the one a mention sits in, in these files. A
 * guide for the list below; the list's length is what catches a new mention.
 */
function enclosingFunction(text: string, index: number): string | null {
  const before = text.slice(0, index);
  const declarations = [
    ...before.matchAll(
      /function\s*\*?\s*([A-Za-z0-9_]+)|^ {2}(?:private\s+|static\s+|readonly\s+)*(?:async\s+)?\*?([A-Za-z0-9_]+)\s*(?:=\s*(?:async\s*)?)?\([^)]*\)\s*(?::[^{=]+)?(?:=>\s*)?\{|(?:const|let)\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>/gm
    ),
  ]
    .map((m) => m[1] ?? m[2] ?? m[3] ?? null)
    .filter((name) => name !== null && !KEYWORDS.has(name));
  return declarations.at(-1) ?? null;
}

interface Use {
  use: string;
  in: string | null;
}

const MENTION = /\b(?:indexedDB|IDBFactory)\b(?:\s*\.\s*[A-Za-z]+\s*\([^)]*\))?/g;

/** Each mention of `indexedDB` or `IDBFactory` in `text`, outside the comments this test is sure of. */
function usesIn(text: string): Use[] {
  const code = masked(text);
  return [...code.matchAll(MENTION)].map((match) => ({
    use: match[0]
      .replace(/\s+/g, ' ')
      .replace(/ ?\. ?/g, '.')
      .replace(/ ?\( ?/g, '(')
      .replace(/,? ?\)$/, ')')
      .trim(),
    in: enclosingFunction(code, match.index ?? 0),
  }));
}

/** Every mention in the desktop sources, with its file. */
function uses(): Array<Use & { file: string }> {
  return sources(SRC).flatMap((file) => usesIn(read(file)).map((use) => ({ file: file.slice(SRC.length), ...use })));
}

const LIBRARY = /idb|dexie|localforage|indexeddb|keyval/i;

/** The package a module specifier names (`@scope/name` or `name`); null for a relative or absolute path. */
function packageOf(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** The module specifiers of `text` (static, side-effect, dynamic and require) that name an IndexedDB library. */
function librariesIn(text: string): string[] {
  return [...masked(text).matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"`])([^'"`]+)\1/g)]
    .map((m) => m[2])
    .filter((specifier) => {
      const pkg = packageOf(specifier);
      return pkg !== null && LIBRARY.test(pkg);
    });
}

describe('every use of IndexedDB in the desktop sources is a known one', () => {
  it('opens the vault in three places, each at VAULT_DB_VERSION, and deletes only by exact name in two', () => {
    expect(uses()).toEqual([
      { file: SERVICE, use: 'indexedDB.deleteDatabase(name)', in: 'deleteVaultDatabase' },
      { file: VAULT, use: 'indexedDB.deleteDatabase(name)', in: 'dropSupersededVaults' },
      { file: VAULT, use: 'indexedDB.open(name, VAULT_DB_VERSION)', in: 'claimVaultOwner' },
      { file: VAULT, use: 'indexedDB.open(name, VAULT_DB_VERSION)', in: 'checkVaultOwner' },
      { file: VAULT, use: 'indexedDB.open(name, VAULT_DB_VERSION)', in: 'open' },
    ]);
  });

  it('counts every mention outside a comment it is sure of, and none inside one', () => {
    const sample = [
      'function first() {',
      '  return indexedDB.open(name);',
      '}',
      'const second = async (name: string) => {',
      '  const req = indexedDB.open(name, 1);',
      '  const factory = indexedDB;',
      "  indexedDB['open'](name);",
      '  void indexedDB.databases();',
      "  const route = '/*'; indexedDB.open(name, VAULT_DB_VERSION); // */",
      '  /* istanbul ignore next */ indexedDB.deleteDatabase(name);',
      '  /** @type {IDBFactory} */ const typed = indexedDB;',
      '  // indexedDB.open(name) in a comment line is no use',
      '  /*',
      '   * indexedDB.open(name) inside a block comment is no use',
      '   */',
      '  run(); // indexedDB.open(name) after code counts',
      '};',
      'class Store {',
      '  *walk() { yield indexedDB.open(name, VAULT_DB_VERSION); }',
      '  reopen() {',
      '    return indexedDB.open(',
      '      name,',
      '      VAULT_DB_VERSION,',
      '    );',
      '  }',
      '}',
    ].join('\n');
    expect(usesIn(sample)).toEqual([
      { use: 'indexedDB.open(name)', in: 'first' },
      { use: 'indexedDB.open(name, 1)', in: 'second' },
      { use: 'indexedDB', in: 'second' },
      { use: 'indexedDB', in: 'second' },
      { use: 'indexedDB.databases()', in: 'second' },
      { use: 'indexedDB.open(name, VAULT_DB_VERSION)', in: 'second' },
      { use: 'indexedDB.deleteDatabase(name)', in: 'second' },
      { use: 'indexedDB', in: 'second' },
      { use: 'indexedDB.open(name)', in: 'second' },
      { use: 'indexedDB.open(name, VAULT_DB_VERSION)', in: 'walk' },
      { use: 'indexedDB.open(name, VAULT_DB_VERSION)', in: 'reopen' },
    ]);
  });

  it('deletes a vault of the current prefix only by the name vaultDbName gives (account deletion)', () => {
    const service = read(`${SRC}${SERVICE}`);
    const code = masked(service);
    // its declaration and its one call, nothing else
    expect([...code.matchAll(/\bdeleteVaultDatabase\b/g)]).toHaveLength(2);
    expect(code).toContain('function deleteVaultDatabase(name: string): Promise<void>');
    const call = code.indexOf('await deleteVaultDatabase(vaultDbName(userId));');
    expect(call).toBeGreaterThan(-1);
    expect(enclosingFunction(code, call)).toBe('forgetLocalE2EState');
  });

  it('reads an IndexedDB library in every kind of import, and leaves paths of the app alone', () => {
    const sample = [
      "import 'fake-indexeddb/auto';",
      'const lazy = await import(`idb`);',
      "import { openDB } from '@scope/idb-wrapper';",
      "const db = require('dexie-cloud-addon');",
      "export { set } from 'idb-keyval';",
      "import { y } from 'y-indexeddb';",
      "import { local } from './idbHelpers';",
      "import { React } from 'react';",
      "// import 'idb' in a comment is no import",
    ].join('\n');
    expect(librariesIn(sample)).toEqual(['fake-indexeddb/auto', 'idb', '@scope/idb-wrapper', 'dexie-cloud-addon', 'idb-keyval', 'y-indexeddb']);
  });

  it('uses no IndexedDB library that could open the vault outside these calls', () => {
    const imported = sources(SRC).flatMap((file) => librariesIn(read(file)).map((specifier) => `${file.slice(SRC.length)}: ${specifier}`));
    expect(imported).toEqual([]);
    const pkg = JSON.parse(read(PACKAGE)) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {}).filter((name) => LIBRARY.test(name))).toEqual([]);
  });
});

describe('the rules for later builds stay where every build reads them', () => {
  const vault = read(`${SRC}${VAULT}`);

  it('keeps VAULT_DB_VERSION at 1 until a release raises it under R1 (never lowered)', () => {
    // A raise updates this pin in the release that first writes what older
    // builds cannot read, together with its own test that the raise happened
    expect(vault).toMatch(/^export const VAULT_DB_VERSION = 1;$/m);
  });

  it('an open may refuse to make a vault, never to upgrade one: only the owner check abandons both', () => {
    // No test can run the upgrade of an existing vault while the version is
    // 1, and an open that abandoned one would lock every vault out at the
    // first raise: so what each open abandons is read here
    const code = masked(vault);
    const abandoned = [...code.matchAll(/^ +abandonOpen\(req\);$/gm)].map((match) => {
      const index = match.index ?? 0;
      const handler = code.slice(code.lastIndexOf('req.onupgradeneeded', index), index);
      return { in: enclosingFunction(code.slice(0, code.lastIndexOf('req.onupgradeneeded', index)), index), only: handler.match(/if \((.*)\) \{/)?.[1] ?? 'every upgrade' };
    });
    expect(abandoned).toEqual([
      { in: 'claimVaultOwner', only: 'event.oldVersion === 0 && !mayMake()' },
      { in: 'checkVaultOwner', only: 'every upgrade' },
      { in: 'open', only: 'this.fence && event.oldVersion === 0' },
    ]);
  });

  it('states R1, R2 and R3 beside the constant', () => {
    const doc = vault.slice(0, vault.indexOf('export const VAULT_DB_VERSION'));
    for (const rule of ['R1.', 'R2.', 'R3.']) expect(doc).toContain(rule);
  });

  it('keeps the vault prefix, names every vault with it, and never lists it as superseded (R3)', () => {
    // Renaming the prefix would make an older build find no vault and
    // register a new device beside the newer one: read R3 before changing it
    const prefix = vault.match(/^const VAULT_DB_PREFIX = '([^']+)';$/m)?.[1];
    expect(prefix).toBe('voxium-e2e-v2-');
    expect(vault).toMatch(
      /export function vaultDbName\([^)]*\): string \{\n\s*return `\$\{VAULT_DB_PREFIX\}\$\{userId\}\$\{namespace \? `-\$\{namespace\}` : ''\}`;\n\}/
    );
    const superseded = vault.match(/^const SUPERSEDED_DB_PREFIXES = \[([^\]]*)\];$/m)?.[1];
    expect(superseded).toBeDefined();
    const listed = [...superseded!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(listed).not.toContain(prefix);
    // and the drop of a superseded vault skips the current name, whatever the list holds
    expect(vault).toContain('if (name === `${VAULT_DB_PREFIX}${suffix}`) continue;');
  });
});
