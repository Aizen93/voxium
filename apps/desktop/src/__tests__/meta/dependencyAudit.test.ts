// @vitest-environment node
// Pure filesystem check: a high or critical advisory in a production dependency
// fails CI (it used to be a step that could never fail), the tooling audit stays
// informational, and the update bot never touches the crypto engine, whose
// vodozemac pin is deliberate and watched by crypto-deps-watch.yml. The Tauri
// family (crates, CLI, api, plugins) moves only by hand and at one minor. The
// desktop shell's Cargo.lock is cargo-audited, and every advisory it ignores
// carries its reason beside the entry.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url));
const read = (p: string) => readFileSync(REPO + p, 'utf8').replace(/\r\n/g, '\n');

/** The YAML block of one workflow step, from its `- name:` line to the next step. */
function step(yml: string, name: string): string {
  const start = yml.indexOf(`- name: ${name}\n`);
  expect(start, `step "${name}"`).toBeGreaterThan(-1);
  const next = yml.indexOf('\n      - name:', start + 1);
  return yml.slice(start, next === -1 ? undefined : next);
}

/** The dependabot.yml entry of one ecosystem, from its `- package-ecosystem:` line to the next. */
function ecosystem(bot: string, name: string): string {
  const chunks = bot.split(/^ {2}- package-ecosystem: /m).slice(1);
  const found = chunks.filter((c) => c.startsWith(`${name}\n`));
  expect(found, `ecosystem "${name}"`).toHaveLength(1);
  return found[0];
}

describe('dependency audit policy', () => {
  const ci = read('.github/workflows/ci.yml');

  it('the production audit blocks on high and critical advisories, and on a registry error', () => {
    const prod = step(ci, 'Security audit (production dependencies)');
    expect(prod).toContain('pnpm audit --prod --audit-level=high');
    expect(prod).not.toContain('continue-on-error');
    expect(prod).not.toContain('--ignore-registry-errors');
  });

  it('the full audit (build and test tooling) is reported without blocking', () => {
    const all = step(ci, 'Security audit (all dependencies, informational)');
    expect(all).toContain('pnpm audit --audit-level=high');
    expect(all).toContain('continue-on-error: true');
  });

  it('dependabot proposes npm, cargo and actions updates into develop, never for the crypto engine', () => {
    const bot = read('.github/dependabot.yml');
    expect(bot).toContain('package-ecosystem: npm');
    expect(bot).toContain('directory: /apps/desktop/src-tauri');
    expect(bot).toContain('package-ecosystem: github-actions');
    expect(bot).not.toMatch(/^\s*directory: \/packages\/crypto-engine/m);
    const ecosystems = bot.match(/package-ecosystem:/g) ?? [];
    const targets = bot.match(/target-branch: develop/g) ?? [];
    expect(targets.length).toBe(ecosystems.length);
  });

  it('dependabot waits the same three days as the install guard before proposing a release', () => {
    const bot = read('.github/dependabot.yml');
    const minutes = /^minimumReleaseAge: (\d+)$/m.exec(read('pnpm-workspace.yaml'))?.[1];
    expect(minutes, 'minimumReleaseAge').toBeDefined();
    const days = Number(minutes) / (24 * 60);
    expect(days).toBe(3);
    for (const name of ['npm', 'cargo', 'github-actions']) {
      expect(ecosystem(bot, name), name).toContain(`    cooldown:\n      default-days: ${days}\n`);
    }
    const ecosystems = bot.match(/package-ecosystem:/g) ?? [];
    expect(bot.match(/^ {4}cooldown:$/gm) ?? []).toHaveLength(ecosystems.length);
  });

  it('dependabot never proposes a Tauri minor on its own, for the crates or the packages', () => {
    const bot = read('.github/dependabot.yml');
    const ignoreMinor = (dep: string) =>
      `    ignore:\n      - dependency-name: "${dep}"\n        update-types: ["version-update:semver-minor"]\n`;
    expect(ecosystem(bot, 'cargo')).toContain(ignoreMinor('tauri*'));
    expect(ecosystem(bot, 'npm')).toContain(ignoreMinor('@tauri-apps/*'));
    expect(ecosystem(bot, 'cargo')).not.toContain('@tauri-apps/*');
    expect(ecosystem(bot, 'npm')).not.toContain('"tauri*"');
  });

  // Bumps the bot cannot get right on its own are left to a human, each with
  // its reason beside it in dependabot.yml.
  it('dependabot never proposes the crates wry links, nor a TypeScript major', () => {
    const bot = read('.github/dependabot.yml');
    // share_bar.rs hands WebView2's controller to these two crates: a second
    // copy of either in the graph does not compile, so no version is proposed
    for (const crate of ['windows-core', 'webview2-com']) {
      const entry = new RegExp(`^      - dependency-name: "${crate}"\\n(?!        update-types)`, 'm');
      expect(ecosystem(bot, 'cargo'), crate).toMatch(entry);
    }
    const cargo = read('apps/desktop/src-tauri/Cargo.toml');
    expect(cargo).toMatch(/^webview2-com = "/m);
    expect(cargo).toMatch(/^windows-core = "/m);
    // a TypeScript major moves the tsconfig options and typescript-eslint's range with it
    expect(ecosystem(bot, 'npm')).toContain(
      '      - dependency-name: "typescript"\n        update-types: ["version-update:semver-major"]\n',
    );
    expect(ecosystem(bot, 'cargo')).not.toContain('"typescript"');
    expect(ecosystem(bot, 'npm')).not.toContain('"windows-core"');
  });

  it('the Tauri CLI and @tauri-apps/api are both held to one minor, the same one', () => {
    const desktop = JSON.parse(read('apps/desktop/package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const api = desktop.dependencies['@tauri-apps/api'];
    const cli = desktop.devDependencies['@tauri-apps/cli'];
    expect(api).toMatch(/^~\d+\.\d+\.\d+$/);
    expect(cli).toMatch(/^~\d+\.\d+\.\d+$/);
    const minor = (spec: string) => spec.slice(1).split('.').slice(0, 2).join('.');
    expect(minor(cli)).toBe(minor(api));
  });
});

describe('the minimatch override', () => {
  const overrides = (JSON.parse(read('package.json')) as { pnpm: { overrides: Record<string, string> } }).pnpm
    .overrides;

  it('moves only the vulnerable range, so a minimatch 3 dependent keeps its own major', () => {
    // GHSA-g3hv-75wg-m249: >=7.0.0 <11.0.1. Unscoped, the override would hand
    // minimatch 11 to anything asking for 3 (whose export is a bare function)
    expect(overrides).not.toHaveProperty('minimatch');
    expect(overrides['minimatch@>=7 <11.0.1']).toBe('>=11.0.1 <12');
  });

  it('the lockfile records the same override', () => {
    expect(read('pnpm-lock.yaml')).toContain("  minimatch@>=7 <11.0.1: '>=11.0.1 <12'\n");
  });
});

describe('the effect override', () => {
  const overrides = (JSON.parse(read('package.json')) as { pnpm: { overrides: Record<string, string> } }).pnpm
    .overrides;
  const lock = read('pnpm-lock.yaml');

  it('moves only the vulnerable range and stays inside major 3', () => {
    // GHSA-7589-6fvf-x4pw: <=3.22.0, patched in 3.22.1. The package reaches the
    // tree only through the Prisma command-line tool (@prisma/config), which
    // asks for a 3.x release: unscoped and unbounded, the override would hand
    // it major 4 at the next resolution
    expect(overrides).not.toHaveProperty('effect');
    expect(overrides['effect@<3.22.1']).toBe('>=3.22.1 <4');
  });

  it('the lockfile records the same override', () => {
    expect(lock).toContain("  effect@<3.22.1: '>=3.22.1 <4'\n");
  });

  it('the lockfile resolves one effect, a 3.x at or above the patched release', () => {
    const resolved = [...new Set([...lock.matchAll(/^ {2}effect@(\d+)\.(\d+)\.(\d+):$/gm)].map((m) => m.slice(1, 4).join('.')))];
    expect(resolved).toHaveLength(1);
    const [major, minor, patch] = resolved[0].split('.').map(Number);
    expect(major).toBe(3);
    expect(minor > 22 || (minor === 22 && patch >= 1), resolved[0]).toBe(true);
  });
});

/** Every version the lockfile resolves for one package, each once. */
function lockedVersions(lock: string, name: string): string[] {
  const entry = new RegExp(`^ {2}${name.replace(/[.]/g, '\\.')}@(\\d+\\.\\d+\\.\\d+):`, 'gm');
  return [...new Set([...lock.matchAll(entry)].map((m) => m[1]))];
}

/** True when `version` is `floor` or a later release of the same major. */
function atOrAboveInMajor(version: string, floor: string): boolean {
  const [a, b] = [version, floor].map((v) => v.split('.').map(Number));
  if (a[0] !== b[0]) return false;
  return a[1] > b[1] || (a[1] === b[1] && a[2] >= b[2]);
}

describe('the ws, engine.io and cross-spawn overrides', () => {
  const overrides = (JSON.parse(read('package.json')) as { pnpm: { overrides: Record<string, string> } }).pnpm
    .overrides;
  const lock = read('pnpm-lock.yaml');

  // Each moves only the affected releases of ONE major and stays inside it, so
  // a dependent that asks for another major keeps its own:
  // GHSA-37g9-w4hg-h9qr (ws >=8.0.0 <8.23.0), GHSA-v775-f652-7rv6 (engine.io
  // <6.6.12, of which major 6 is the one in the tree), GHSA-ghv9-86vm-4v8m
  // (cross-spawn >=7.0.0 <7.1.0) and GHSA-m6qr-m48x-3xhh (>=7.0.4 <7.1.0)
  const cases = [
    { name: 'ws', key: 'ws@>=8.0.0 <8.23.0', value: '>=8.23.0 <9', floor: '8.23.0' },
    { name: 'engine.io', key: 'engine.io@>=6.0.0 <6.6.12', value: '>=6.6.12 <7', floor: '6.6.12' },
    { name: 'cross-spawn', key: 'cross-spawn@>=7.0.0 <7.1.0', value: '>=7.1.0 <8', floor: '7.1.0' },
  ];

  it.each(cases)('$name: the override is scoped to the affected range and bounded below the next major', (c) => {
    // Compared as names: a matcher that reads a dot as a path would look for
    // overrides.engine.io
    expect(Object.keys(overrides)).not.toContain(c.name);
    expect(Object.keys(overrides).filter((k) => k.startsWith(`${c.name}@`))).toEqual([c.key]);
    expect(overrides[c.key]).toBe(c.value);
  });

  it.each(cases)('$name: the lockfile records the same override', (c) => {
    expect(lock).toContain(`  ${c.key}: '${c.value}'\n`);
  });

  it.each(cases)('$name: the lockfile resolves one version, at or above the patched release', (c) => {
    const resolved = lockedVersions(lock, c.name);
    expect(resolved).toHaveLength(1);
    expect(atOrAboveInMajor(resolved[0], c.floor), resolved[0]).toBe(true);
  });
});

describe('the tar override and the advisories the audit accepts', () => {
  const pkg = JSON.parse(read('package.json')) as { pnpm: Record<string, unknown> & { overrides: Record<string, string> } };
  const lock = read('pnpm-lock.yaml');
  const workspace = read('pnpm-workspace.yaml');

  /** The `auditConfig.ignoreGhsas` entries of pnpm-workspace.yaml, in file order. */
  function accepted(): string[] {
    const start = workspace.indexOf('\nauditConfig:\n  ignoreGhsas:\n');
    if (start === -1) return [];
    const ids: string[] = [];
    for (const line of workspace.slice(start + '\nauditConfig:\n  ignoreGhsas:\n'.length).split('\n')) {
      const entry = /^ {4}- (\S+)$/.exec(line);
      if (!entry) break;
      ids.push(entry[1]);
    }
    return ids;
  }

  it('holds tar inside major 7, at the last release that fixes anything there', () => {
    // mediasoup 3.32's install script pipes its download into tar.extract(),
    // which major 8 no longer returns as a stream. A bare, unbounded key hands
    // that script major 8 at the next resolution; a bare bounded one would hold
    // a later mediasoup, which asks for major 8, on major 7
    expect(Object.keys(pkg.pnpm.overrides).filter((k) => k === 'tar' || k.startsWith('tar@'))).toEqual([
      'tar@>=7.0.0 <7.5.24',
    ]);
    expect(pkg.pnpm.overrides['tar@>=7.0.0 <7.5.24']).toBe('>=7.5.24 <8');
    expect(lock).toContain("  tar@>=7.0.0 <7.5.24: '>=7.5.24 <8'\n");
    const resolved = lockedVersions(lock, 'tar');
    expect(resolved).toHaveLength(1);
    expect(atOrAboveInMajor(resolved[0], '7.5.24'), resolved[0]).toBe(true);
  });

  it('the accepted advisories are exactly the listed ones of tar 7, in one place', () => {
    // The high advisories pnpm audit reports for tar 7.5.24 (2026-12-05), none
    // of which a release of major 7 fixes. A new one fails the audit until it
    // is read and added here and in pnpm-workspace.yaml
    expect(accepted()).toEqual([
      'GHSA-25mm-r35j-6hgm',
      'GHSA-3wwj-8j6r-q339',
      'GHSA-4pf9-5fpx-xmr6',
      'GHSA-6wwr-g865-f46r',
      'GHSA-72fp-85cc-g945',
      'GHSA-7c32-79xj-j3jp',
      'GHSA-9239-v992-p74f',
      'GHSA-98v3-7xjr-fg83',
      'GHSA-9hmx-4f52-v64x',
      'GHSA-ffhw-4r4q-5cwv',
      'GHSA-gvrf-jx37-rjv5',
      'GHSA-hqgx-p3r3-2cfg',
      'GHSA-jmj2-9c5q-vw73',
      'GHSA-mhqm-9wj8-w7r4',
      'GHSA-mpg7-vg3p-wc3m',
      'GHSA-qv2w-fc3h-pm27',
      'GHSA-rgjp-p5j7-w36x',
      'GHSA-wpwg-r92p-fjjh',
      'GHSA-xm6h-2993-3ch9',
    ]);
    // One list: the workspace file. No second one in the manifest, no switch on
    // the audit command, no other audit setting in the workspace file
    expect(pkg.pnpm).not.toHaveProperty('auditConfig');
    expect(workspace.match(/^auditConfig:$/gm) ?? []).toHaveLength(accepted().length > 0 ? 1 : 0);
    expect(workspace).not.toMatch(/^ {2}ignoreCves:/m);
    expect(workspace).not.toMatch(/^auditLevel:/m);
    expect(read('.github/workflows/ci.yml')).not.toMatch(/pnpm audit[^\n]*--ignore/);
  });

  it('the reason stands right above the list', () => {
    const start = workspace.indexOf('\nauditConfig:\n');
    expect(start, 'auditConfig').toBeGreaterThan(-1);
    const above = workspace.slice(0, start).split('\n');
    const comment: string[] = [];
    while (above.length > 0 && above[above.length - 1].startsWith('#')) comment.unshift(above.pop()!.replace(/^#\s?/, ''));
    const reason = comment.join(' ');
    expect(reason).toContain('tar is in the tree only for mediasoup');
    expect(reason).toContain('its install script (npm-scripts.mjs)');
    expect(reason).toContain('this project sets none');
    expect(reason).toContain('Nothing loads tar while the server runs');
    expect(reason).toContain('mediasoup 3.33 asks for tar 8');
  });

  it('the list lasts only as long as tar 7 does, and tar 7 only as long as mediasoup asks for it', () => {
    const tar7 = lockedVersions(lock, 'tar').some((v) => v.startsWith('7.'));
    // Once no tar 7 is resolved, every entry is an advisory accepted for nothing
    if (!tar7) expect(accepted()).toEqual([]);
    // The reason names one dependent. While tar 7 is resolved, that dependent
    // is the only package of the lockfile that depends on tar
    if (tar7) {
      const dependents = [...lock.matchAll(/^ {2}'?(\S+?)@\d[^\n]*:\n(?: {4}[^\n]*\n)*? {6}tar: 7\./gm)].map((m) => m[1]);
      expect([...new Set(dependents)]).toEqual(['mediasoup']);
      // And this project names no other source for the worker that script unpacks
      for (const file of ['Dockerfile', '.github/workflows/ci.yml', '.github/workflows/server-image.yml', 'package.json']) {
        expect(read(file), file).not.toContain('MEDIASOUP_WORKER_PREBUILT_DOWNLOAD_BASE_URL');
      }
    }
  });
});

describe('desktop shell Cargo.lock audit', () => {
  const workflow = read('.github/workflows/desktop-shell.yml');
  const config = read('apps/desktop/src-tauri/.cargo/audit.toml');

  /** The `ignore = [ ... ]` entries of audit.toml, each with the comment lines right above it. */
  function ignores(): { id: string; comment: string }[] {
    const start = config.indexOf('\nignore = [\n');
    expect(start, 'ignore list').toBeGreaterThan(-1);
    const lines = config.slice(start + '\nignore = [\n'.length, config.indexOf('\n]', start)).split('\n');
    const found: { id: string; comment: string }[] = [];
    let comment: string[] = [];
    for (const line of lines) {
      const entry = /^\s*"([^"]+)",?\s*$/.exec(line);
      if (entry) {
        found.push({ id: entry[1], comment: comment.join(' ') });
        comment = [];
      } else if (/^\s*#/.test(line)) {
        comment.push(line.replace(/^\s*#\s?/, ''));
      } else {
        expect(line.trim(), `unexpected line in the ignore list: ${line}`).toBe('');
        comment = [];
      }
    }
    return found;
  }

  it('runs cargo audit in the shell directory on its changes and weekly, and its failure fails the job', () => {
    expect(workflow).toMatch(/\n {2}schedule:\n {4}- cron: '[^']+'/);
    const audit = step(workflow, 'RustSec advisory audit');
    expect(audit).toContain('cargo install cargo-audit --locked');
    expect(audit).toMatch(/\n {10}cargo audit\n?$/);
    expect(audit).not.toContain('continue-on-error');
    // The config file is the one place an advisory is ignored
    expect(audit).not.toContain('--ignore');
    const job = workflow.slice(workflow.indexOf('\n  audit:\n'));
    expect(job).toContain('working-directory: apps/desktop/src-tauri');
    expect(job).toMatch(/\n {4}timeout-minutes: \d+\n/);
  });

  it('fails on an unsound advisory, not only on a vulnerability', () => {
    expect(config).toMatch(/^\[output\]\ndeny = \["unsound"\]$/m);
  });

  it('documents every ignored advisory right above its entry', () => {
    const list = ignores();
    expect(list.length).toBeGreaterThan(0);
    for (const { id, comment } of list) {
      expect(id, 'a RustSec id').toMatch(/^RUSTSEC-\d{4}-\d{4}$/);
      // The id itself, and a reason long enough to say why and what lifts it
      expect(comment, id).toContain(id);
      expect(comment.length, `${id}: the reason`).toBeGreaterThan(120);
    }
  });

  it('ignores glib 0.18 as upstream-blocked by the GTK3 bindings', () => {
    const glib = ignores().find((i) => i.id === 'RUSTSEC-2024-0429');
    expect(glib).toBeDefined();
    expect(glib!.comment).toContain('GHSA-wrw7-89jp-8q8g');
    expect(glib!.comment).toContain('glib 0.18.5');
    expect(glib!.comment).toMatch(/Upstream-blocked until Tauri's Linux backend leaves the GTK3 bindings/);
  });
});
