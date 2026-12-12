import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { User } from '@voxium/shared';

// The devices panel when this device's vault was written by a newer version of
// Voxium (e2eStore startFailureKind 'vault-newer'): its own sentence by
// platform, no "Try again" (no start of this build can open the vault), and in
// a browser a button that reloads the page.

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});

vi.mock('../../services/api', () => ({
  api: { get: vi.fn(async () => ({ data: { data: { devices: [] } } })), delete: vi.fn() },
}));

vi.mock('../../services/e2e/e2eService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/e2e/e2eService')>();
  return { ...actual, getE2EService: () => ({ linkingCode: () => 'WXYZ-2345' }) };
});

import { E2EDevicesSection } from '../../components/settings/E2EDevicesSection';
import { useE2EStore } from '../../stores/e2eStore';
import { useAuthStore } from '../../stores/authStore';
import { _resetVaultOwnershipForTests, _setVaultOwnershipEnvironmentForTests } from '../../services/e2e/vaultOwnership';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type TauriWindow = { __TAURI_INTERNALS__?: unknown };

const USER_ID = 'me';
const E2E_INITIAL = useE2EStore.getState();
const AUTH_INITIAL = useAuthStore.getState();
const VERSION_TEXT = 'The requested version (1) is less than the existing version (2).';

let container: HTMLDivElement;
let root: Root;
let initialize: Mock<(userId: string) => Promise<void>>;
let reload: Mock<() => void>;

const text = () => document.body.textContent ?? '';
const status = () => document.body.querySelector('[data-testid="e2e-start-status"]');
const retryButton = () => document.body.querySelector('[data-testid="e2e-start-retry"]') as HTMLButtonElement | null;
const reloadButton = () => document.body.querySelector('[data-testid="e2e-vault-newer-reload"]') as HTMLButtonElement | null;
const passwordField = () => document.body.querySelector('[data-testid="e2e-start-password"]');
const heading = () => document.body.querySelector('h3') as HTMLElement;

function render() {
  act(() => {
    root.render(<E2EDevicesSection />);
  });
}

function setStore(patch: Partial<ReturnType<typeof useE2EStore.getState>>) {
  act(() => {
    useE2EStore.setState(patch);
  });
}

const vaultNewer = { startFailed: true, error: VERSION_TEXT, startFailureServerMessage: null, startFailureKind: 'vault-newer' as const };

async function click(el: Element | null) {
  expect(el, 'tried to click something that is not rendered').not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  initialize = vi.fn<(userId: string) => Promise<void>>(async () => {});
  reload = vi.fn();
  _setVaultOwnershipEnvironmentForTests({ reload });
  useE2EStore.setState(
    {
      ...E2E_INITIAL,
      ready: false,
      initializing: false,
      error: null,
      startFailed: false,
      startFailureServerMessage: null,
      startFailureKind: null,
      ownDevices: null,
      initialize,
      loadOwnDevices: vi.fn<(userId: string) => Promise<void>>(async () => {}),
      loadKeyBackup: vi.fn<(userId: string) => Promise<void>>(async () => {}),
    },
    true
  );
  useAuthStore.setState({ ...AUTH_INITIAL, user: { id: USER_ID } as User }, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as TauriWindow).__TAURI_INTERNALS__;
  _resetVaultOwnershipForTests();
  vi.clearAllMocks();
});

describe('the devices panel on a vault a newer version wrote', () => {
  it('in a browser: the browser’s sentence in the status region, a Reload button, no Try again', async () => {
    setStore(vaultNewer);
    render();
    expect(status()?.getAttribute('role')).toBe('status');
    expect(status()?.textContent).toBe('e2e.vaultNewerBrowser');
    expect(text()).not.toContain('e2e.startFailed');
    expect(text()).not.toContain('e2e.devicesNotReady');
    expect(text()).not.toContain(VERSION_TEXT);
    expect(retryButton()).toBeNull();
    expect(passwordField()).toBeNull();
    expect(reloadButton()?.textContent).toBe('errorBoundary.reloadPage');

    await click(reloadButton());
    expect(reload).toHaveBeenCalledTimes(1);
    // the reload is the only way on: no start of this build is asked for
    expect(initialize).not.toHaveBeenCalled();
  });

  it('in the desktop app: the desktop app’s sentence, and no button at all', () => {
    (window as TauriWindow).__TAURI_INTERNALS__ = {};
    setStore(vaultNewer);
    render();
    expect(status()?.textContent).toBe('e2e.vaultNewerDesktop');
    expect(retryButton()).toBeNull();
    expect(reloadButton()).toBeNull();
    expect(passwordField()).toBeNull();
  });

  it('asks no password even when the last start had asked it', () => {
    setStore({ ...vaultNewer, startNeedsPassword: true });
    render();
    expect(status()?.textContent).toBe('e2e.vaultNewerBrowser');
    expect(text()).not.toContain('e2e.startNeedsPassword');
    expect(passwordField()).toBeNull();
    expect(retryButton()).toBeNull();
  });

  it('a retry from another failure that finds the vault newer: the sentence, no Try again, focus on the heading', async () => {
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({ ...vaultNewer, initializing: false });
    });
    setStore({ startFailed: true, startFailureServerMessage: null });
    render();
    expect(status()?.textContent).toContain('e2e.startFailed');
    const button = retryButton()!;
    button.focus();
    await click(button);

    expect(status()?.textContent).toBe('e2e.vaultNewerBrowser');
    expect(retryButton()).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it('keeps the status region mounted from the setting-up sentence to this one', () => {
    setStore({ initializing: true });
    render();
    const region = status();
    expect(region?.textContent).toContain('e2e.devicesNotReady');
    setStore({ ...vaultNewer, initializing: false });
    expect(status()).toBe(region);
    expect(region?.textContent).toBe('e2e.vaultNewerBrowser');
  });
});
