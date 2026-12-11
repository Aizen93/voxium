// @vitest-environment node
// Pure filesystem check: the Tauri shell (apps/desktop/src-tauri) is compiled,
// formatted, linted and unit-tested by .github/workflows/desktop-shell.yml on
// every change to it, on Windows (share_bar.rs and dev_console.rs exist only
// there). ci.yml compiles no Rust, so without these steps a shell change is
// green until the release build.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url));
const read = (p: string) => readFileSync(REPO + p, 'utf8').replace(/\r\n/g, '\n');
const workflow = read('.github/workflows/desktop-shell.yml');

/** The YAML block of one job, from its `  <id>:` line to the next job. */
function job(id: string): string {
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));
  const start = jobs.indexOf(`\n  ${id}:\n`);
  expect(start, `job "${id}"`).toBeGreaterThan(-1);
  const next = jobs.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
  return jobs.slice(start, next === -1 ? undefined : start + 1 + next);
}

/** The YAML block of one step of `block`, from its `- name:` line to the next step. */
function step(block: string, name: string): string {
  const start = block.indexOf(`      - name: ${name}\n`);
  expect(start, `step "${name}"`).toBeGreaterThan(-1);
  const next = block.indexOf('\n      - name: ', start + 1);
  return block.slice(start, next === -1 ? undefined : next);
}

describe('desktop shell workflow', () => {
  it('runs on every pull request and develop push that touches the shell', () => {
    const on = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\nconcurrency:'));
    for (const trigger of ['push', 'pull_request']) {
      const block = on.slice(on.indexOf(`\n  ${trigger}:\n`));
      expect(block, trigger).toMatch(/paths:\n(?: {6}- .+\n)*? {6}- 'apps\/desktop\/src-tauri\/\*\*'/);
    }
  });

  it('checks the shell on Windows with formatting, clippy and the unit tests', () => {
    const check = job('check');
    expect(check).toContain('runs-on: windows-latest');
    expect(check).toContain('working-directory: apps/desktop/src-tauri');
    // dtolnay/rust-toolchain installs the minimal profile: no rustfmt, no clippy
    expect(step(check, 'Install Rust stable')).toMatch(/components: .*rustfmt/);
    expect(step(check, 'Install Rust stable')).toMatch(/components: .*clippy/);
    expect(step(check, 'cargo fmt --check')).toContain('run: cargo fmt --check');
    expect(step(check, 'cargo check')).toContain('run: cargo check --locked');
    // Every target (the test modules too), and a warning is a failure
    expect(step(check, 'cargo clippy')).toContain('run: cargo clippy --locked --all-targets -- -D warnings');
    expect(step(check, 'cargo test')).toContain('run: cargo test --locked --lib');
  });

  it('never lets a check pass by failing quietly or hang until the runner limit', () => {
    const check = job('check');
    expect(check).not.toContain('continue-on-error');
    const limit = Number(/\n {4}timeout-minutes: (\d+)\n/.exec(check)?.[1]);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(60);
  });

  describe('the Linux and macOS compile check', () => {
    const unix = job('check-unix');
    const release = read('.github/workflows/release.yml');

    /** The packages a step hands to apt-install.sh, in order. */
    const aptPackages = (block: string): string[] => {
      const m = /apt-install\.sh\n((?: {10}[\w.+-]+\n?)+)/.exec(block);
      expect(m, 'apt-install.sh call').not.toBeNull();
      return m![1].split('\n').map((l) => l.trim()).filter(Boolean);
    };

    it('runs on exactly ubuntu-latest and macos-latest, and skips the weekly advisory schedule like the Windows job', () => {
      expect(unix).toContain('runs-on: ${{ matrix.os }}');
      const os = [...unix.matchAll(/- os: ([\w.-]+)/g)].map((m) => m[1]);
      expect(os).toEqual(['ubuntu-latest', 'macos-latest']);
      // Not run by the weekly advisory schedule, like the Windows job
      expect(unix).toContain("if: github.event_name != 'schedule'");
      expect(unix).toContain('name: cargo check (${{ matrix.label }})');
      expect(unix).toContain('fail-fast: false');
    });

    it('runs cargo check --locked in the shell and nothing heavier', () => {
      expect(unix).toContain('working-directory: apps/desktop/src-tauri');
      expect(step(unix, 'cargo check')).toContain('run: cargo check --locked');
      for (const other of ['cargo fmt', 'cargo clippy', 'cargo test', 'webview2-com']) {
        expect(unix.replace(/#.*$/gm, ''), other).not.toContain(other);
      }
    });

    it('installs the release build\'s Linux packages through apt-install.sh, on the Ubuntu leg only', () => {
      const mine = step(unix, 'Install Linux system dependencies');
      expect(mine).toContain("if: matrix.os == 'ubuntu-latest'");
      expect(mine).toContain('bash .github/scripts/apt-install.sh');
      // The job's default working directory is the shell's folder; the script's path is the repository's
      expect(mine).toContain('working-directory: .');
      const theirs = step(release.slice(release.indexOf('\n    steps:\n')), 'Install Linux system dependencies');
      expect(aptPackages(mine).length).toBeGreaterThan(0);
      expect(aptPackages(mine)).toEqual(aptPackages(theirs));
      // Never a bare apt-get
      expect(unix).not.toMatch(/apt-get/);
    });

    it('pins its actions to the commits the Windows job uses, and keeps the caches apart per OS', () => {
      const pins = (block: string) => [...block.matchAll(/uses: (\S+@[0-9a-f]{40}) # v\S+/g)].map((m) => m[1]);
      const usesCount = (block: string) => [...block.matchAll(/^\s+uses: /gm)].length;
      expect(usesCount(unix)).toBe(3);
      expect(pins(unix)).toHaveLength(3);
      const windows = pins(job('check'));
      for (const pin of pins(unix)) expect(windows).toContain(pin);
      expect(step(unix, 'Install Rust stable')).toContain('toolchain: stable');
      const cache = step(unix, 'Cache Cargo');
      expect(cache).toContain('key: ${{ runner.os }}-cargo-check-');
      for (const path of ['~/.cargo/registry', '~/.cargo/git', 'apps/desktop/src-tauri/target']) expect(cache, path).toContain(path);
    });

    it('has a bounded runtime and asks for no more than the workflow\'s read access', () => {
      const limit = Number(/\n {4}timeout-minutes: (\d+)\n/.exec(unix)?.[1]);
      expect(limit).toBeGreaterThan(0);
      expect(limit).toBeLessThanOrEqual(60);
      expect(unix).not.toContain('continue-on-error');
      expect(unix).not.toContain('permissions:');
      expect(workflow).toMatch(/\npermissions:\n {2}contents: read\n/);
    });
  });
});
