import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from './helpers/fixtures';
import { testUser, injectAuth } from './helpers/auth';
import { registerUser } from './helpers/api';
import { getE2EDevices } from './helpers/db';
import { dmHeading } from './helpers/selectors';

// A vault a newer version of Voxium wrote (docs/e2e-dm-spec.md §7.5): the
// browser holds the account's vault database at a higher IndexedDB version
// than this build names, as a newer build leaves it. The app still loads and
// works; end-to-end encryption does not start and asks the server nothing;
// a notice and the devices panel say why, in the browser's words, with a
// Reload button and no "Try again"; no device is registered, no pickle key is
// made, and the database is exactly as it was.

/** One version above this build's vault version (VAULT_DB_VERSION in services/e2e/vault.ts). */
const NEWER = 2;
const NEWER_RECORDS = { device_id: 'newer-device', account_pickle: 'pickled-by-a-newer-build' };
const SENTENCE =
  'Encrypted data in this browser was saved by a newer version of Voxium than this page. ' +
  "Encrypted messages and calls don't work here until the page is updated to that version or a later one. " +
  'Reloading loads the newest version available.';

/** Leave the account's vault as a newer build would: one version up, with records of its own. */
async function raiseVault(page: Page, name: string): Promise<void> {
  await page.evaluate(
    ({ name, version, records }) =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(name, version);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
        };
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readwrite');
          for (const [key, value] of Object.entries(records)) tx.objectStore('kv').put(value, key);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    { name, version: NEWER, records: NEWER_RECORDS },
  );
}

/**
 * The vault database as it is now: its version and every record; null when
 * there is no such database. Opened at the version the browser lists, so a
 * read never makes or upgrades anything.
 */
async function readVault(page: Page, name: string): Promise<{ version: number; records: Record<string, unknown> | null } | null> {
  return page.evaluate(async (name) => {
    const listed = (await indexedDB.databases()).find((db) => db.name === name);
    if (!listed?.version) return null;
    return new Promise<{ version: number; records: Record<string, unknown> | null }>((resolve, reject) => {
      const req = indexedDB.open(name, listed.version);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        try {
          if (!db.objectStoreNames.contains('kv')) {
            const version = db.version;
            db.close();
            resolve({ version, records: null });
            return;
          }
          const store = db.transaction('kv', 'readonly').objectStore('kv');
          const keys = store.getAllKeys();
          const values = store.getAll();
          values.onsuccess = () => {
            const records = Object.fromEntries(keys.result.map((key, i) => [String(key), values.result[i]]));
            const version = db.version;
            db.close();
            resolve({ version, records });
          };
          values.onerror = () => {
            db.close();
            reject(values.error);
          };
        } catch (err) {
          db.close();
          reject(err);
        }
      };
    });
  }, name);
}

/** Record, in every page of `context`, the messages the tabs exchange about the vault (VAULT_CHANNEL_NAME). */
async function recordVaultMessages(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const seen: unknown[] = [];
    (window as unknown as { __vaultMessages: unknown[] }).__vaultMessages = seen;
    const channel = new BroadcastChannel('voxium-e2e-vault');
    channel.onmessage = (event) => seen.push(event.data);
  });
}

const vaultMessages = (page: Page) =>
  page.evaluate(() => (window as unknown as { __vaultMessages?: Array<Record<string, unknown>> }).__vaultMessages ?? []);

test.describe('a vault a newer version of Voxium wrote', () => {
  test('the app works, encryption does not start or ask anything, the notice and the panel say why, and the vault is untouched', async ({ page, request }) => {
    test.setTimeout(120_000);
    const user = testUser('vnewer');
    const registered = await registerUser(request, user);
    const userId = registered.user.id;
    const vaultName = `voxium-e2e-v2-${userId}`;

    const e2eRequests: string[] = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.includes('/api/v1/e2e')) e2eRequests.push(`${req.method()} ${req.url()}`);
    });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    // every text a status region showed, kept after a toast has gone (it lives a few seconds)
    await page.addInitScript(() => {
      const texts: string[] = [];
      (window as unknown as { __statusTexts: string[] }).__statusTexts = texts;
      new MutationObserver(() => {
        for (const el of document.querySelectorAll('[role="status"]')) {
          const shown = el.textContent ?? '';
          if (shown && !texts.includes(shown)) texts.push(shown);
        }
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const statusShown = (sentence: string) =>
      page.evaluate((s) => ((window as unknown as { __statusTexts?: string[] }).__statusTexts ?? []).some((t) => t.includes(s)), sentence);

    // the origin is loaded before the session is: the vault is raised before the app signs in
    await page.goto('/login');
    await raiseVault(page, vaultName);

    await injectAuth(page, registered);
    await expect(dmHeading(page)).toBeVisible({ timeout: 20_000 });
    // the one notice of this page load, outside the panel (shown before the panel is opened)
    await expect.poll(() => statusShown(SENTENCE), { timeout: 20_000 }).toBe(true);

    // Settings → Security → Your devices: the browser's sentence, a Reload button, no Try again
    await page.locator('button[title="Settings"]').last().click();
    await page.getByRole('button', { name: 'Security', exact: true }).click();
    await expect(page.getByTestId('e2e-start-status')).toHaveText(SENTENCE, { timeout: 20_000 });
    await expect(page.getByTestId('e2e-vault-newer-reload')).toBeVisible();
    await expect(page.getByTestId('e2e-start-retry')).toHaveCount(0);
    await expect(page.getByTestId('e2e-start-password')).toHaveCount(0);

    // nothing asked of the server, nothing registered, no pickle key made, nothing in the vault moved
    expect(e2eRequests).toEqual([]);
    expect(await getE2EDevices(userId)).toEqual([]);
    expect(await page.evaluate((id) => localStorage.getItem(`voxium_e2e_pk_${id}`), userId)).toBeNull();
    expect(await readVault(page, vaultName)).toEqual({ version: NEWER, records: NEWER_RECORDS });
    expect(errors).toEqual([]);
  });

  test('a second tab of the same browser: "Use it here" says why, and leaves the vault to the first tab', async ({ browser, request }) => {
    test.setTimeout(120_000);
    const user = testUser('vnewer2');
    const registered = await registerUser(request, user);
    const vaultName = `voxium-e2e-v2-${registered.user.id}`;
    const context = await browser.newContext();
    await recordVaultMessages(context);
    try {
      // the first tab owns the vault (it holds its lock), though it cannot use it either
      const first = await context.newPage();
      await first.goto('/login');
      await raiseVault(first, vaultName);
      await injectAuth(first, registered);
      await expect(dmHeading(first)).toBeVisible({ timeout: 20_000 });

      // a second tab: the screen of a tab that waits, then "Use it here"
      const second = await context.newPage();
      await second.goto('/');
      await expect(second.getByRole('heading', { name: 'Voxium is open in another tab', exact: true })).toBeVisible({ timeout: 20_000 });
      await second.getByRole('button', { name: 'Use it here', exact: true }).click();

      // it reads the vault's version first: why it stops, Reload, and the first tab never asked to let go
      await expect(second.getByText(SENTENCE)).toBeVisible({ timeout: 20_000 });
      await expect(second.getByRole('button', { name: 'Reload Page', exact: true })).toBeVisible();
      await expect(second.getByRole('button', { name: 'Use it here', exact: true })).toHaveCount(0);
      await expect(second.getByRole('heading', { name: 'Direct Messages' })).toHaveCount(0);
      // the first tab keeps the vault: never the screen of a tab that gave it up
      await expect(dmHeading(first)).toBeVisible();
      await expect(first.getByRole('heading', { name: 'Voxium is now open in another tab', exact: true })).toHaveCount(0);
      // it was asked which call runs, and answered; never asked to let go, and nobody took the vault
      const seen = await vaultMessages(first);
      expect(seen.map((m) => m.type)).toEqual(expect.arrayContaining(['query', 'status']));
      expect(seen.filter((m) => m.type === 'release' || m.type === 'taken')).toEqual([]);
      expect(await readVault(first, vaultName)).toEqual({ version: NEWER, records: NEWER_RECORDS });
    } finally {
      await context.close();
    }
  });
});
