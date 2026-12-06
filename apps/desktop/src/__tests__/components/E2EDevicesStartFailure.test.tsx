import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { User } from '@voxium/shared';

// Keys, with their variables kept: the number the server picked and the three
// places a device can be removed must be readable from what is on screen.
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, vars?: Record<string, unknown>) =>
        vars
          ? `${key} ${Object.entries(vars)
              .filter(([k]) => k !== 'defaultValue')
              .map(([k, v]) => `${k}=${String(v)}`)
              .join(' ')}`
          : key,
    }),
  };
});

// The device-limit state lists the account's devices over the API client; the
// list itself is covered by E2EDevicesDeviceLimitList.test.tsx.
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

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USER_ID = 'me';
const E2E_INITIAL = useE2EStore.getState();
const AUTH_INITIAL = useAuthStore.getState();
const HTTP_TEXT = 'Request failed with status code 409';
const LIMIT = 'Device limit reached (5) — revoke a device first';

let container: HTMLDivElement;
let root: Root;
let initialize: Mock<(userId: string) => Promise<void>>;

const text = () => document.body.textContent ?? '';
const status = () => document.body.querySelector('[role="status"]');
const retryButton = () =>
  document.body.querySelector('[data-testid="e2e-start-retry"]') as HTMLButtonElement | null;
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

async function click(el: Element | null) {
  expect(el, 'tried to click something that is not rendered').not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  initialize = vi.fn<(userId: string) => Promise<void>>(async () => {});
  useE2EStore.setState(
    {
      ...E2E_INITIAL,
      ready: false,
      initializing: false,
      error: null,
      startFailed: false,
      startFailureServerMessage: null,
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
  vi.clearAllMocks();
});

describe('the devices panel before encryption is ready', () => {
  it('says encryption is still setting up while a start is running', () => {
    setStore({ initializing: true });
    render();
    expect(text()).toContain('e2e.devicesNotReady');
    expect(text()).not.toContain('e2e.startFailed');
    expect(retryButton()).toBeNull();
  });

  it('keeps the "still setting up" sentence when nothing has started or failed', () => {
    render();
    expect(text()).toContain('e2e.devicesNotReady');
    expect(retryButton()).toBeNull();
  });

  it('shows the server’s device limit with its own number, where to remove a device, and Try again', () => {
    setStore({ startFailed: true, error: HTTP_TEXT, startFailureServerMessage: LIMIT });
    render();
    const shown = status()?.textContent ?? '';
    expect(shown).toContain('serverErrors.deviceLimit max=5');
    expect(shown).toContain(
      'e2e.startFailedDeviceLimitWhere settings=settings.title security=settings.tabs.security ' +
        'devices=e2e.deviceManagerTitle revoke=e2e.revokeDevice'
    );
    expect(text()).not.toContain('e2e.devicesNotReady');
    expect(text()).not.toContain(HTTP_TEXT);
    expect(retryButton()?.textContent).toBe('errorBoundary.tryAgain');
  });

  it('says it could not be set up for any other failure, and never shows the HTTP client’s text', () => {
    setStore({ startFailed: true, error: HTTP_TEXT, startFailureServerMessage: null });
    render();
    expect(status()?.textContent).toContain('e2e.startFailed');
    expect(text()).not.toContain('e2e.startFailedDeviceLimitWhere');
    expect(text()).not.toContain('e2e.devicesNotReady');
    expect(text()).not.toContain(HTTP_TEXT);
    expect(retryButton()).not.toBeNull();
  });

  it('adds the server’s sentence, translated, under the general sentence when it answered one', () => {
    setStore({ startFailed: true, error: HTTP_TEXT, startFailureServerMessage: 'Too many requests. Please try again later.' });
    render();
    const shown = status()?.textContent ?? '';
    expect(shown).toContain('e2e.startFailed');
    expect(shown).toContain('serverErrors.tooManyRequests');
    expect(shown).not.toContain('e2e.startFailedDeviceLimitWhere');
  });

  it('keeps the status region mounted across the states', () => {
    setStore({ initializing: true });
    render();
    const region = status();
    expect(region).not.toBeNull();
    setStore({ initializing: false, startFailed: true, startFailureServerMessage: LIMIT });
    expect(status()).toBe(region);
  });

  it('starts nothing by itself', () => {
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('one click starts one retry with the signed-in user’s id', async () => {
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    await click(retryButton());
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledWith(USER_ID, { fromPanel: true });
  });

  it('says encryption is setting up, not the old failure, while a retry runs, and keeps the button', async () => {
    let finish!: () => void;
    initialize.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    const button = retryButton()!;
    button.focus();
    await click(button);
    // the store, as the real start does, drops the failure and is initializing
    setStore({ initializing: true, startFailed: false, startFailureServerMessage: null });

    const shown = status()?.textContent ?? '';
    expect(shown).toContain('e2e.devicesNotReady');
    expect(shown).not.toContain('e2e.startFailed');
    expect(shown).not.toContain('serverErrors.deviceLimit');
    expect(shown).not.toContain('e2e.startFailedDeviceLimitWhere');
    expect(retryButton()).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);

    await click(button);
    expect(initialize).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
    });
  });

  it('shows the same failure again after a retry that fails with it, the setting-up sentence in between, focus kept', async () => {
    let fail!: () => void;
    initialize.mockImplementationOnce(() => {
      useE2EStore.setState({ initializing: true, startFailed: false, startFailureServerMessage: null });
      return new Promise<void>((resolve) => {
        fail = () => {
          useE2EStore.setState({ initializing: false, startFailed: true, startFailureServerMessage: LIMIT });
          resolve();
        };
      });
    });
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    const seen: string[] = [status()?.textContent ?? ''];
    const button = retryButton()!;
    button.focus();
    await click(button);
    seen.push(status()?.textContent ?? '');
    await act(async () => {
      fail();
    });
    seen.push(status()?.textContent ?? '');

    expect(seen[0]).toContain('serverErrors.deviceLimit max=5');
    expect(seen[1]).toContain('e2e.devicesNotReady');
    expect(seen[1]).not.toContain('serverErrors.deviceLimit');
    expect(seen[2]).toBe(seen[0]);
    expect(retryButton()).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  describe('a retry that succeeds', () => {
    it.each([
      ['the store ready before the promise resolves', true],
      ['the promise resolving in the same tick as the set', false],
    ])('moves focus from the button to the heading: %s', async (_name, readyFirst) => {
      let finish!: () => void;
      initialize.mockImplementationOnce(() => {
        if (readyFirst) {
          useE2EStore.setState({ ready: true, initializing: false, startFailed: false });
          return new Promise<void>((resolve) => (finish = resolve));
        }
        return new Promise<void>((resolve) => {
          finish = () => {
            useE2EStore.setState({ ready: true, initializing: false, startFailed: false });
            resolve();
          };
        });
      });
      setStore({ startFailed: true, startFailureServerMessage: LIMIT });
      render();
      const button = retryButton()!;
      button.focus();
      await click(button);
      await act(async () => {
        finish();
      });

      expect(retryButton()).toBeNull();
      expect(text()).toContain('e2e.deviceManagerExplainer');
      expect(heading().getAttribute('tabindex')).toBe('-1');
      expect(document.activeElement).toBe(heading());
    });

    it('leaves focus where the person moved it during the retry', async () => {
      const other = document.createElement('input');
      document.body.appendChild(other);
      let finish!: () => void;
      initialize.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = () => {
              useE2EStore.setState({ ready: true, initializing: false, startFailed: false });
              resolve();
            };
          })
      );
      setStore({ startFailed: true, startFailureServerMessage: LIMIT });
      render();
      retryButton()!.focus();
      await click(retryButton());
      other.focus();
      await act(async () => {
        finish();
      });

      expect(retryButton()).toBeNull();
      expect(document.activeElement).toBe(other);
      other.remove();
    });
  });

  it('shows the setting-up sentence, no button and the heading focused when a retry ends with no failure and not ready', async () => {
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({ initializing: false, startFailed: false, startFailureServerMessage: null });
    });
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    retryButton()!.focus();
    await click(retryButton());

    expect(status()?.textContent).toContain('e2e.devicesNotReady');
    expect(retryButton()).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it('never moves focus on a later change of ready that no retry caused', async () => {
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({ ready: true, initializing: false, startFailed: false });
    });
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    retryButton()!.focus();
    await click(retryButton());
    expect(document.activeElement).toBe(heading());

    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    setStore({ ready: false, startFailed: true, startFailureServerMessage: LIMIT });
    setStore({ ready: true, startFailed: false });
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('does not steal focus when ready flips without any retry', () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    other.focus();
    setStore({ ready: true, startFailed: false });
    expect(document.activeElement).toBe(other);
    other.remove();
  });
});
