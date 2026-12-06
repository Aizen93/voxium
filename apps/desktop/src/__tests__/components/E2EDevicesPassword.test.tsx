import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { DEVICE_PASSWORD_REQUIRED_MESSAGE, type User } from '@voxium/shared';

// The account password in the devices panel: the ready panel's revoke
// confirmation, and the not-ready block when the server asks the password to
// set this device up. Everything is read from what is on screen.

// Keys, with their variables kept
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

const h = vi.hoisted(() => ({ get: vi.fn(), del: vi.fn() }));
vi.mock('../../services/api', () => ({ api: { get: h.get, delete: h.del } }));

vi.mock('../../services/e2e/e2eService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/e2e/e2eService')>();
  return { ...actual, getE2EService: () => ({ linkingCode: () => 'WXYZ-2345' }) };
});

import { E2EDevicesSection } from '../../components/settings/E2EDevicesSection';
import { useE2EStore } from '../../stores/e2eStore';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USER_ID = 'me';
const PASSWORD = 'the account password 42';
const LIMIT = 'Device limit reached (5) — revoke a device first';
const E2E_INITIAL = useE2EStore.getState();
const AUTH_INITIAL = useAuthStore.getState();
const THIS_DEVICE = 'THISDEVICE000001';
const OTHER_DEVICE = 'OTHERDEVICE00002';

let container: HTMLDivElement;
let root: Root;
let initialize: Mock<(userId: string, opts?: { password?: string }) => Promise<void>>;
let revokeDevice: Mock<(userId: string, deviceId: string, password: string) => Promise<void>>;

const q = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;
const text = () => document.body.textContent ?? '';
const status = () => q('[data-testid="e2e-start-status"]');
const startButton = () => q('[data-testid="e2e-start-retry"]') as HTMLButtonElement | null;
const startField = () => q('[data-testid="e2e-start-password"]') as HTMLInputElement | null;
const heading = () => document.body.querySelector('h3') as HTMLElement;
const revokeField = () => q('[data-testid="e2e-revoke-password"]') as HTMLInputElement | null;
const revokeConfirm = () => q('[data-testid="e2e-revoke-confirm-button"]') as HTMLButtonElement | null;
const revokeError = () => (q('[data-testid="e2e-revoke-error"]')?.textContent ?? '').trim();
const trashOf = () => q('button[aria-label="e2e.revokeDevice"]') as HTMLButtonElement | null;
const cancelButton = () =>
  Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'common.cancel') ?? null;

/** A refusal as axios hands it over: the error holds the request it answers, body included. */
function httpError(status: number, error: string) {
  const config = { data: JSON.stringify({ password: PASSWORD }) } as InternalAxiosRequestConfig;
  return new AxiosError('failed', 'ERR_BAD_REQUEST', config, undefined, {
    status,
    data: { success: false, error },
    config,
  } as AxiosResponse);
}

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
function type(input: HTMLInputElement | null, value: string) {
  expect(input, 'no field to type in').not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit(input: HTMLInputElement | null) {
  await act(async () => {
    input!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

const askingPassword = (serverMessage: string | null = DEVICE_PASSWORD_REQUIRED_MESSAGE) =>
  setStore({ startFailed: true, startNeedsPassword: true, startFailureServerMessage: serverMessage });

beforeEach(() => {
  initialize = vi.fn(async () => {});
  revokeDevice = vi.fn(async () => {});
  h.get.mockReset();
  h.del.mockReset();
  h.get.mockResolvedValue({ data: { success: true, data: { devices: [] } } });
  useE2EStore.setState(
    {
      ...E2E_INITIAL,
      ready: false,
      initializing: false,
      error: null,
      startFailed: false,
      startFailureServerMessage: null,
      startNeedsPassword: false,
      ownDevices: null,
      initialize,
      revokeDevice,
      loadOwnDevices: vi.fn<(userId: string) => Promise<void>>(async () => {}),
      loadKeyBackup: vi.fn<(userId: string) => Promise<void>>(async () => {}),
    },
    true
  );
  useAuthStore.setState({ ...AUTH_INITIAL, user: { id: USER_ID } as User }, true);
  useToastStore.setState({ toasts: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe('the not-ready block when the server asks the account password', () => {
  it('says what is true, asks for the password in a current-password field, and offers one button', () => {
    askingPassword();
    render();
    const shown = status()?.textContent ?? '';
    expect(shown).toContain('e2e.startNeedsPassword');
    // the block's own sentence, not the general failure nor the server's sentence again
    expect(shown).not.toContain('e2e.startFailed');
    expect(shown).not.toContain('serverErrors.devicePasswordRequired');
    expect(status()?.getAttribute('role')).toBe('status');
    expect(startField()?.type).toBe('password');
    expect(startField()?.getAttribute('autocomplete')).toBe('current-password');
    expect(startField()?.value).toBe('');
    expect(text()).toContain('e2e.accountPassword');
    expect(startButton()?.textContent).toBe('e2e.startWithPassword');
  });

  it('starts nothing by itself', () => {
    askingPassword();
    render();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('an empty field starts nothing', async () => {
    askingPassword();
    render();
    expect(startButton()?.getAttribute('aria-disabled')).toBe('true');
    await click(startButton());
    await submit(startField());
    expect(initialize).not.toHaveBeenCalled();
  });

  it('one click is one start with that password, for the signed-in account, and the field is emptied', async () => {
    askingPassword();
    render();
    type(startField(), PASSWORD);
    expect(startButton()?.getAttribute('aria-disabled')).toBeNull();
    await click(startButton());
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledWith(USER_ID, { password: PASSWORD, fromPanel: true });
    expect(startField()?.value ?? '').toBe('');
  });

  it('Enter in the field is the same one start', async () => {
    askingPassword();
    render();
    type(startField(), PASSWORD);
    await submit(startField());
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledWith(USER_ID, { password: PASSWORD, fromPanel: true });
  });

  it('keeps the field and the button mounted during its attempt, says it is setting up, and a second click sends nothing', async () => {
    let finish!: () => void;
    initialize.mockImplementationOnce(() => {
      useE2EStore.setState({ initializing: true, startFailed: false, startFailureServerMessage: null });
      return new Promise<void>((resolve) => (finish = resolve));
    });
    askingPassword();
    render();
    const field = startField()!;
    const button = startButton()!;
    const region = status();
    type(field, PASSWORD);
    button.focus();
    await click(button);

    expect(status()).toBe(region);
    expect(status()?.textContent).toContain('e2e.devicesNotReady');
    expect(startField()).toBe(field);
    expect(field.value).toBe('');
    expect(field.readOnly).toBe(true);
    expect(startButton()).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);

    type(field, 'typed meanwhile');
    await click(button);
    expect(initialize).toHaveBeenCalledTimes(1);
    await act(async () => {
      useE2EStore.setState({ initializing: false, startFailed: true, startFailureServerMessage: DEVICE_PASSWORD_REQUIRED_MESSAGE });
      finish();
    });
  });

  it('after a wrong password: its own sentence and the server’s, an empty field, focus kept, and nothing retried', async () => {
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({
        initializing: false,
        startFailed: true,
        startFailureServerMessage: 'Password is incorrect',
        startNeedsPassword: true,
      });
    });
    askingPassword();
    render();
    type(startField(), 'wrong one');
    const button = startButton()!;
    button.focus();
    await click(button);

    const shown = status()?.textContent ?? '';
    expect(shown).toContain('e2e.startNeedsPassword');
    expect(shown).toContain('serverErrors.passwordIncorrect');
    expect(startField()?.value).toBe('');
    expect(startButton()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain('wrong one');
  });

  it('after an attempt that got no answer, says it failed and still asks', () => {
    askingPassword(null);
    render();
    const shown = status()?.textContent ?? '';
    expect(shown).toContain('e2e.startFailed');
    expect(shown).toContain('e2e.startNeedsPassword');
    expect(startField()).not.toBeNull();
  });

  it('the device limit wins over the password', () => {
    askingPassword(LIMIT);
    render();
    expect(status()?.textContent).toContain('e2e.startFailedDeviceLimitWhere');
    expect(status()?.textContent).not.toContain('e2e.startNeedsPassword');
    expect(startField()).toBeNull();
    expect(startButton()?.textContent).toBe('errorBoundary.tryAgain');
  });

  it('a Try again with no password that is refused for want of it turns into this block, the button and its focus kept', async () => {
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({
        initializing: false,
        startFailed: true,
        startFailureServerMessage: DEVICE_PASSWORD_REQUIRED_MESSAGE,
        startNeedsPassword: true,
      });
    });
    setStore({ startFailed: true, startFailureServerMessage: LIMIT });
    render();
    const button = startButton()!;
    button.focus();
    await click(button);

    // a Try again sends no password at all: the account, and that the panel asked
    expect(initialize.mock.calls).toEqual([[USER_ID, { fromPanel: true }]]);
    expect(status()?.textContent).toContain('e2e.startNeedsPassword');
    expect(startField()).not.toBeNull();
    expect(startButton()).toBe(button);
    expect(button.textContent).toBe('e2e.startWithPassword');
    expect(document.activeElement).toBe(button);
  });

  it('a start that succeeds with the password moves focus to the heading and leaves no field', async () => {
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({ ready: true, initializing: false, startFailed: false, startNeedsPassword: false });
    });
    askingPassword();
    render();
    type(startField(), PASSWORD);
    startButton()!.focus();
    await click(startButton());
    expect(startField()).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it('a password typed and not sent is gone once the block stops asking', () => {
    askingPassword();
    render();
    type(startField(), PASSWORD);
    setStore({ startNeedsPassword: false, startFailureServerMessage: null });
    setStore({ startNeedsPassword: true, startFailureServerMessage: DEVICE_PASSWORD_REQUIRED_MESSAGE });
    expect(startField()?.value).toBe('');
  });
});

describe('the ready panel’s revoke confirmation', () => {
  function readyWithTwoDevices() {
    setStore({
      ready: true,
      ownDevices: {
        currentDeviceId: THIS_DEVICE,
        devices: [
          { deviceId: THIS_DEVICE, createdAt: '2026-01-01T00:00:00.000Z', crossSigned: true },
          { deviceId: OTHER_DEVICE, createdAt: '2026-02-01T00:00:00.000Z', crossSigned: true },
        ],
      } as unknown as ReturnType<typeof useE2EStore.getState>['ownDevices'],
    });
  }

  it('asks for the password in the confirmation and sends nothing until confirmed; cancelling sends nothing', async () => {
    readyWithTwoDevices();
    render();
    await click(trashOf());
    expect(text()).toContain('e2e.revokeConfirm');
    expect(revokeField()?.type).toBe('password');
    expect(revokeField()?.getAttribute('autocomplete')).toBe('current-password');
    expect(document.activeElement).toBe(revokeField());
    type(revokeField(), PASSWORD);
    await click(cancelButton());
    expect(revokeField()).toBeNull();
    expect(revokeDevice).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trashOf());
  });

  it('the password is gone when the confirmation is opened again', async () => {
    readyWithTwoDevices();
    render();
    await click(trashOf());
    type(revokeField(), PASSWORD);
    await click(cancelButton());
    await click(trashOf());
    expect(revokeField()?.value).toBe('');
  });

  it('an empty password sends nothing', async () => {
    readyWithTwoDevices();
    render();
    await click(trashOf());
    expect(revokeConfirm()?.getAttribute('aria-disabled')).toBe('true');
    await click(revokeConfirm());
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it('one confirm is one revoke with the password, then the confirmation closes', async () => {
    let finish!: () => void;
    revokeDevice.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    readyWithTwoDevices();
    render();
    await click(trashOf());
    type(revokeField(), PASSWORD);
    await click(revokeConfirm());
    // while it runs: the field is emptied and read-only, a second confirm sends nothing
    expect(revokeField()?.value).toBe('');
    expect(revokeField()?.readOnly).toBe(true);
    expect(revokeConfirm()?.getAttribute('aria-disabled')).toBe('true');
    await click(revokeConfirm());
    expect(revokeDevice).toHaveBeenCalledTimes(1);
    expect(revokeDevice).toHaveBeenCalledWith(USER_ID, OTHER_DEVICE, PASSWORD);
    await act(async () => {
      finish();
    });
    expect(revokeField()).toBeNull();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain('e2e.revoked');
  });

  it.each([
    ['a wrong password', httpError(400, 'Password is incorrect'), 'serverErrors.passwordIncorrect'],
    ['a 429', httpError(429, 'Too many requests. Please try again later.'), 'serverErrors.tooManyRequests'],
    ['a client error with no answer', new Error('Cannot revoke the device you are using'), 'e2e.revokeFailed'],
  ])('%s keeps the confirmation open with the translated sentence and an empty, focused field', async (_n, err, shown) => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    revokeDevice.mockRejectedValueOnce(err);
    readyWithTwoDevices();
    render();
    await click(trashOf());
    type(revokeField(), PASSWORD);
    await click(revokeConfirm());
    // the refusal holds the request's body: nothing of it reaches the console
    const logged = JSON.stringify(spies.map((spy) => spy.mock.calls));
    for (const spy of spies) spy.mockRestore();
    expect(logged).not.toContain(PASSWORD);
    expect(revokeError()).toBe(shown);
    expect(q('[data-testid="e2e-revoke-error"]')?.getAttribute('role')).toBe('alert');
    expect(revokeField()?.value).toBe('');
    expect(document.activeElement).toBe(revokeField());
    expect(text()).not.toContain(PASSWORD);
    // a failure is said in the confirmation, never as a toast that hides it
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
