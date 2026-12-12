// @vitest-environment node
// React's rules of hooks are lint errors in the desktop and admin apps
// (scripts/lib/eslintReactHooks.mjs, added by each app's eslint.config.js).
// Each source string below is linted by ESLint with the app's own config, as
// `pnpm lint` runs it, under the path given; the files need not exist. `pnpm
// lint` itself is what holds the real sources to the rules; here, that each
// line excused from them is one line and says why.
import { describe, it, expect } from 'vitest';
import { ESLint } from 'eslint';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url));
const APPS = ['desktop', 'admin'] as const;
type App = (typeof APPS)[number];
const dirOf = (app: App) => join(REPO, 'apps', app);

const linters = new Map<App, ESLint>();
async function hookMessages(app: App, path: string, code: string) {
  const eslint = linters.get(app) ?? new ESLint({ cwd: dirOf(app) });
  linters.set(app, eslint);
  const [result] = await eslint.lintText(`${code}\ndebugger;\n`, { filePath: join(dirOf(app), path) });
  expect(result.messages.filter((m) => m.fatal)).toEqual([]);
  // `debugger` is refused by the recommended rules: without that message the
  // path was never linted, and an empty answer would prove nothing
  expect(result.messages.some((m) => m.ruleId === 'no-debugger')).toBe(true);
  return result.messages
    .filter((m) => m.ruleId?.startsWith('react-hooks/'))
    .map((m) => ({ rule: m.ruleId, line: m.line, severity: m.severity }));
}

const PATHS = ['src/components/Probe.tsx', 'src/hooks/useProbe.ts', 'src/__tests__/components/Probe.test.tsx'];

describe.each(APPS)('the %s app: React hooks', (app) => {
  it.each(PATHS)('%s: refuses a hook called in a condition', async (path) => {
    const code = [
      "import { useState } from 'react';",
      'export function useProbe(on: boolean) {',
      '  if (on) return useState(0);',
      '  return null;',
      '}',
    ].join('\n');
    expect(await hookMessages(app, path, code)).toEqual([{ rule: 'react-hooks/rules-of-hooks', line: 3, severity: 2 }]);
  }, 60_000);

  it.each(PATHS)('%s: refuses a value an effect or a callback reads and does not list', async (path) => {
    const code = [
      "import { useCallback, useEffect } from 'react';",
      'export function useProbe(id: string, send: (id: string) => void) {',
      '  useEffect(() => { send(id); }, [send]);',
      '  return useCallback(() => send(id), [id]);',
      '}',
    ].join('\n');
    expect(await hookMessages(app, path, code)).toEqual([
      { rule: 'react-hooks/exhaustive-deps', line: 3, severity: 2 },
      { rule: 'react-hooks/exhaustive-deps', line: 4, severity: 2 },
    ]);
  }, 60_000);

  it('accepts a value read through useEffectEvent', async () => {
    const code = [
      "import { useEffect, useEffectEvent } from 'react';",
      'export function useProbe(id: string, say: (id: string) => void) {',
      '  const report = useEffectEvent(() => say(id));',
      '  useEffect(() => { report(); }, []);',
      '}',
    ].join('\n');
    expect(await hookMessages(app, PATHS[0], code)).toEqual([]);
  }, 60_000);
});

// A comment can switch a rule off, or down to a warning, in many spellings. So
// the sources are linted here with every such comment ignored: each report that
// appears then must have the one accepted excuse right above its line.
const EXCUSE = /^\/\/ eslint-disable-next-line react-hooks\/exhaustive-deps -- \S.{20,}/;
const ignoringComments = (app: App) => new ESLint({
  cwd: dirOf(app),
  allowInlineConfig: false,
  ruleFilter: ({ ruleId }) => ruleId.startsWith('react-hooks/'),
});

/** What the hook rules report in `results` without the accepted excuse above it. */
function notExcused(results: ESLint.LintResult[]): string[] {
  return results.flatMap((result) => {
    const lines = (result.source ?? '').split(/\r?\n/);
    return result.messages
      .filter((m) => !(m.ruleId === 'react-hooks/exhaustive-deps' && EXCUSE.test((lines[m.line - 2] ?? '').trim())))
      .map((m) => `${relative(REPO, result.filePath).replace(/\\/g, '/')}:${m.line} ${m.ruleId ?? m.message}`);
  });
}

describe('the lines excused from the hook rules', () => {
  const eslint = ignoringComments('desktop');
  const withComment = async (comment: string, before = '') => notExcused(await eslint.lintText([
    before,
    "import { useEffect } from 'react';",
    'export function useProbe(id: string, send: (id: string) => void) {',
    '  useEffect(() => { send(id);',
    `  ${comment}`,
    '  }, [send]);',
    '}',
  ].join('\n'), { filePath: join(dirOf('desktop'), PATHS[0]) }));

  it('accepts the dependency rule switched off for one line, with a reason', async () => {
    expect(await withComment('// eslint-disable-next-line react-hooks/exhaustive-deps -- the id of the first render is the one to send')).toEqual([]);
  }, 60_000);

  it.each([
    ['no reason', '// eslint-disable-next-line react-hooks/exhaustive-deps', ''],
    ['a reason that says nothing', '// eslint-disable-next-line react-hooks/exhaustive-deps -- later', ''],
    ['no rule named', '// eslint-disable-next-line', ''],
    ['another rule with it', '// eslint-disable-next-line no-console, react-hooks/exhaustive-deps -- a reason that is long enough', ''],
    ['the whole file', '', '/* eslint-disable */'],
    ['the whole file, over two lines', '', '/* eslint-disable no-console,\n   react-hooks/exhaustive-deps */'],
    ['switched off by a configuration comment', '', '/* eslint react-hooks/exhaustive-deps: ["off"] */'],
    ['turned into a warning', '', '/* eslint react-hooks/exhaustive-deps: warn */'],
  ])('refuses %s', async (_, comment, before) => {
    expect(await withComment(comment, before)).toEqual([expect.stringMatching(/Probe\.tsx:\d+ react-hooks\/exhaustive-deps$/)]);
  }, 60_000);

  it.each(APPS)('the %s app has no other', async (app) => {
    const results = await ignoringComments(app).lintFiles(['src/']);
    expect(results.length).toBeGreaterThan(20);
    expect(notExcused(results)).toEqual([]);
  }, 120_000);
});
