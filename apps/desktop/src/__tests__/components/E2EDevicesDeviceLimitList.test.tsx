import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import type { User } from '@voxium/shared';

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
import { formatDate } from '../../utils/formatDate';
import { shortDeviceId } from '../../utils/deviceId';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIMIT = 'Device limit reached (5) — revoke a device first';
const E2E_INITIAL = useE2EStore.getState();
const AUTH_INITIAL = useAuthStore.getState();
const ID_A = 'AAAAAAAA11112222';
const ID_B = 'BBBBBBBB-3333_4444';
const CREATED_A = '2026-03-04T10:00:00.000Z';
const CREATED_B = '2026-05-06T10:00:00.000Z';

let container: HTMLDivElement;
let root: Root;
let initialize: Mock<(userId: string) => Promise<void>>;

const text = () => document.body.textContent ?? '';
const q = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;
const rows = () => Array.from(document.body.querySelectorAll('[data-testid="e2e-device-limit-row"]')) as HTMLElement[];
const message = () => q('[data-testid="e2e-device-limit-message"]')?.textContent ?? '';
const heading = () => document.body.querySelector('h3') as HTMLElement;
const revokeOf = (row: HTMLElement) => row.querySelector('button[aria-label="e2e.revokeDevice"]') as HTMLButtonElement | null;
const confirmButton = () => q('[data-testid="e2e-device-limit-confirm"]') as HTMLButtonElement | null;
const confirmBox = () => q('[role="group"]');
const cancelButton = () =>
  Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'common.cancel') ?? null;

function listBody(devices: unknown[]) {
  return { data: { success: true, data: { devices } } };
}
const deviceRow = (deviceId: unknown, createdAt: unknown = CREATED_A) => ({ deviceId, createdAt, curve25519Key: 'k' });

/** A refusal as axios hands it over; `sentPassword`: the error then holds the request's body, as a real one does. */
function httpError(status: number, error?: string, sentPassword?: string) {
  const config = (sentPassword === undefined ? undefined : { data: JSON.stringify({ password: sentPassword }) }) as InternalAxiosRequestConfig | undefined;
  return new AxiosError('failed', 'ERR_BAD_REQUEST', config, undefined, {
    status,
    data: error ? { success: false, error } : {},
    ...(config ? { config } : {}),
  } as AxiosResponse);
}

function render() {
  act(() => {
    root.render(<E2EDevicesSection />);
  });
}
async function renderAndSettle() {
  render();
  await settle();
}
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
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
const limitState = () => setStore({ startFailed: true, startFailureServerMessage: LIMIT });
const getCalls = () => h.get.mock.calls.filter((c) => c[0] === '/e2e/devices/me');

// The revoke confirmation asks for the account password (the route refuses a
// revoke without it)
const PASSWORD = 'the account password';
const passwordField = () => q('[data-testid="e2e-revoke-password"]') as HTMLInputElement | null;
// trimmed: the translator mock leaves a space where it dropped `defaultValue`
const confirmError = () => (q('[data-testid="e2e-revoke-error"]')?.textContent ?? '').trim();
function typePassword(value = PASSWORD) {
  const input = passwordField();
  expect(input, 'the confirmation has no password field').not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function confirmWithPassword(value = PASSWORD) {
  typePassword(value);
  await click(confirmButton());
}

beforeEach(() => {
  initialize = vi.fn<(userId: string) => Promise<void>>(async () => {});
  h.get.mockReset();
  h.del.mockReset();
  h.get.mockResolvedValue(listBody([deviceRow(ID_A, CREATED_A), deviceRow(ID_B, CREATED_B)]));
  h.del.mockResolvedValue({ data: { success: true, data: { revoked: true } } });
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
  useAuthStore.setState({ ...AUTH_INITIAL, user: { id: 'me' } as User }, true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe('Try again while the list shows', () => {
  it('removes the list while the attempt runs, and brings it back with exactly one new request when it fails at the limit again', async () => {
    limitState();
    await renderAndSettle();
    expect(getCalls()).toHaveLength(1);
    initialize.mockImplementationOnce(async () => {
      useE2EStore.setState({ initializing: true, startFailed: false, startFailureServerMessage: null });
      await Promise.resolve();
      useE2EStore.setState({ initializing: false, startFailed: true, startFailureServerMessage: LIMIT });
    });
    await click(q('[data-testid="e2e-start-retry"]'));
    await settle();
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="e2e-device-limit-list"]')).not.toBeNull();
    expect(getCalls()).toHaveLength(2);
  });

  it('shows no list while that attempt is still running', async () => {
    let finish!: () => void;
    initialize.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          useE2EStore.setState({ initializing: true, startFailed: false, startFailureServerMessage: null });
          finish = resolve;
        })
    );
    limitState();
    await renderAndSettle();
    await click(q('[data-testid="e2e-start-retry"]'));
    expect(q('[data-testid="e2e-device-limit-list"]')).toBeNull();
    await act(async () => {
      useE2EStore.setState({ initializing: false, startFailed: true, startFailureServerMessage: LIMIT });
      finish();
    });
    await settle();
    expect(q('[data-testid="e2e-device-limit-list"]')).not.toBeNull();
    expect(getCalls()).toHaveLength(2);
  });
});

describe('where the device list shows', () => {
  it('shows it, and asks once, in the device-limit state', async () => {
    limitState();
    await renderAndSettle();
    expect(q('[data-testid="e2e-device-limit-list"]')).not.toBeNull();
    expect(rows()).toHaveLength(2);
    expect(getCalls()).toHaveLength(1);
  });

  it.each([
    ['a start running', { initializing: true }],
    ['a general failure', { startFailed: true, startFailureServerMessage: null }],
    ['a failure with another server sentence', { startFailed: true, startFailureServerMessage: 'Too many requests. Please try again later.' }],
    ['no failure', {}],
  ])('shows no list and asks nothing during %s', async (_n, patch) => {
    setStore(patch);
    await renderAndSettle();
    expect(q('[data-testid="e2e-device-limit-list"]')).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('shows no list in the ready panel', async () => {
    h.get.mockResolvedValue({ data: { success: true, data: {} } });
    setStore({ ready: true, startFailed: false });
    await renderAndSettle();
    expect(q('[data-testid="e2e-device-limit-list"]')).toBeNull();
    expect(getCalls()).toHaveLength(0);
  });

  it('goes away when a retry starts, and asks again only when the limit comes back', async () => {
    limitState();
    await renderAndSettle();
    setStore({ initializing: true, startFailed: false, startFailureServerMessage: null });
    expect(q('[data-testid="e2e-device-limit-list"]')).toBeNull();
    expect(getCalls()).toHaveLength(1);
    setStore({ initializing: false, startFailed: true, startFailureServerMessage: LIMIT });
    await settle();
    expect(getCalls()).toHaveLength(2);
  });

  it('says it is the server’s list, never claims anything is verified, and keeps Try again after it', async () => {
    limitState();
    await renderAndSettle();
    expect(text()).toContain('e2e.deviceLimitListNote');
    expect(text()).toContain('e2e.startFailedDeviceLimitBelow');
    expect(text()).not.toMatch(/crossSigned|verified|trusted|ChipOwn/i);
    expect(q('[data-testid="e2e-device-limit-list"] svg:not(button svg)')).toBeNull();
    const retry = q('[data-testid="e2e-start-retry"]')!;
    const list = q('[data-testid="e2e-device-limit-list"]')!;
    expect(list.compareDocumentPosition(retry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('loading the list', () => {
  it('shows a loading line while the request runs', async () => {
    let finish!: (v: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    render();
    expect(text()).toContain('e2e.deviceLimitListLoading');
    await act(async () => {
      finish(listBody([deviceRow(ID_A)]));
    });
    expect(text()).not.toContain('e2e.deviceLimitListLoading');
    expect(rows()).toHaveLength(1);
  });

  it('shows one sentence and one control after a failure, and loads again only on a click', async () => {
    h.get.mockRejectedValueOnce(httpError(500));
    limitState();
    await renderAndSettle();
    expect(text()).toContain('e2e.deviceLimitListFailed');
    expect(rows()).toHaveLength(0);
    expect(getCalls()).toHaveLength(1);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(getCalls()).toHaveLength(1);

    await click(q('[data-testid="e2e-device-limit-reload"]'));
    await settle();
    expect(getCalls()).toHaveLength(2);
    expect(text()).not.toContain('e2e.deviceLimitListFailed');
    expect(rows()).toHaveLength(2);
  });
});

describe('Load again', () => {
  it('stays mounted, focused and aria-disabled while it runs; a second click sends nothing; success moves focus to the heading', async () => {
    let finish!: (v: unknown) => void;
    h.get.mockRejectedValueOnce(httpError(500)).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    await renderAndSettle();
    const button = q('[data-testid="e2e-device-limit-reload"]') as HTMLButtonElement;
    button.focus();
    await click(button);
    expect(q('[data-testid="e2e-device-limit-reload"]')).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(text()).toContain('e2e.deviceLimitListLoading');
    await click(button);
    expect(getCalls()).toHaveLength(2);
    await act(async () => {
      finish(listBody([deviceRow(ID_A)]));
    });
    expect(q('[data-testid="e2e-device-limit-reload"]')).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(document.activeElement).toBe(heading());
  });

  it('after a second failure is usable again and still focused', async () => {
    h.get.mockRejectedValueOnce(httpError(500)).mockRejectedValueOnce(httpError(500));
    limitState();
    await renderAndSettle();
    const button = q('[data-testid="e2e-device-limit-reload"]') as HTMLButtonElement;
    button.focus();
    await click(button);
    await settle();
    expect(q('[data-testid="e2e-device-limit-reload"]')).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(text()).toContain('e2e.deviceLimitListFailed');
  });
});

describe('the rows', () => {
  it('show the short id and the formatted date, and no mark of trust', async () => {
    limitState();
    await renderAndSettle();
    const [a, b] = rows();
    expect(a.textContent).toContain(shortDeviceId(ID_A));
    expect(a.textContent).toContain(`date=${formatDate('date', new Date(CREATED_A))}`);
    expect(a.textContent).not.toContain(CREATED_A);
    expect(b.textContent).toContain(shortDeviceId(ID_B));
    expect(b.textContent).toContain(`date=${formatDate('date', new Date(CREATED_B))}`);
    expect(rows().some((r) => /crossSigned|unsigned|unrecognised|thisDevice/.test(r.textContent ?? ''))).toBe(false);
  });

  it('leave out a row without a usable device id, and never print a value that is not a date', async () => {
    h.get.mockResolvedValue(
      listBody([
        deviceRow(ID_A, 'not a date'),
        { createdAt: CREATED_A },
        deviceRow(42),
        deviceRow(null),
        deviceRow({ x: 1 }),
        deviceRow('short'),
        deviceRow('has spaces in it!!'),
        null,
        'text',
        deviceRow(ID_B, { when: 1 }),
      ])
    );
    limitState();
    await renderAndSettle();
    expect(rows().map((r) => r.dataset.deviceId)).toEqual([ID_A, ID_B]);
    expect(text()).not.toContain('not a date');
    expect(text()).not.toContain('Invalid');
    expect(text()).not.toContain('[object');
  });

  it('say the server lists no devices only for an answer that really holds an empty list', async () => {
    h.get.mockResolvedValue(listBody([]));
    limitState();
    await renderAndSettle();
    expect(text()).toContain('e2e.deviceLimitListEmpty');
    expect(text()).not.toContain('e2e.deviceLimitListFailed');
    expect(rows()).toHaveLength(0);
  });

  it.each([
    ['devices is not a list', { data: { success: true, data: { devices: 'nope' } } }],
    ['there is no data', { data: null }],
    ['the list is not empty but holds no usable row', listBody([deviceRow(42), { createdAt: CREATED_A }, null])],
  ])('count it as a failed load when %s', async (_n, answer) => {
    h.get.mockResolvedValue(answer);
    limitState();
    await renderAndSettle();
    expect(text()).toContain('e2e.deviceLimitListFailed');
    expect(text()).not.toContain('e2e.deviceLimitListEmpty');
    expect(q('[data-testid="e2e-device-limit-reload"]')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });
});

describe('removing a device', () => {
  it('opens the confirmation with the ready panel’s sentence and sends nothing until it is confirmed', async () => {
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    expect(confirmBox()?.textContent).toContain('e2e.revokeConfirm');
    expect(h.del).not.toHaveBeenCalled();
  });

  it('cancelling sends nothing and puts focus back on the row’s control', async () => {
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    // opening it puts focus in the one field it needs
    expect(document.activeElement).toBe(passwordField());
    expect(confirmBox()?.contains(passwordField())).toBe(true);
    typePassword();
    await click(cancelButton());
    expect(confirmBox()).toBeNull();
    expect(h.del).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(revokeOf(rows()[1]));
  });

  it('the password field is a current-password field, and it is empty again when the confirmation is opened again', async () => {
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    expect(passwordField()?.type).toBe('password');
    expect(passwordField()?.getAttribute('autocomplete')).toBe('current-password');
    typePassword();
    expect(passwordField()?.value).toBe(PASSWORD);
    await click(cancelButton());
    await click(revokeOf(rows()[1]));
    expect(passwordField()?.value).toBe('');
    expect(text()).not.toContain(PASSWORD);
  });

  it('an empty password sends nothing', async () => {
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    expect(confirmButton()?.getAttribute('aria-disabled')).toBe('true');
    await click(confirmButton());
    expect(h.del).not.toHaveBeenCalled();
    expect(confirmBox()).not.toBeNull();
  });

  it('confirming sends ONE delete to the encoded id with the password in its body, and two fast confirms still send one', async () => {
    let finish!: (v: unknown) => void;
    h.del.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    const button = confirmButton()!;
    typePassword();
    await click(button);
    await click(button);
    expect(h.del).toHaveBeenCalledTimes(1);
    expect(h.del).toHaveBeenCalledWith(`/e2e/devices/me/${encodeURIComponent(ID_B)}`, { data: { password: PASSWORD } });
    // the field is emptied as the request goes
    expect(passwordField()?.value).toBe('');
    expect(confirmButton()).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    await act(async () => {
      finish({ data: {} });
    });
    expect(h.del).toHaveBeenCalledTimes(1);
  });

  it('after a success loads the list again, says so politely, starts nothing, and focuses the heading', async () => {
    h.get
      .mockResolvedValueOnce(listBody([deviceRow(ID_A), deviceRow(ID_B)]))
      .mockResolvedValueOnce(listBody([deviceRow(ID_A)]));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    await confirmWithPassword();
    await settle();

    expect(getCalls()).toHaveLength(2);
    expect(rows().map((r) => r.dataset.deviceId)).toEqual([ID_A]);
    expect(message()).toBe('e2e.deviceLimitRemoved');
    expect(q('[data-testid="e2e-device-limit-message"]')?.getAttribute('role')).toBe('status');
    expect(initialize).not.toHaveBeenCalled();
    expect(q('[data-testid="e2e-start-retry"]')).not.toBeNull();
    expect(confirmBox()).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it('treats a 404 as removed: same message, list loaded again', async () => {
    h.del.mockRejectedValueOnce(httpError(404, 'E2E device not found'));
    h.get.mockResolvedValueOnce(listBody([deviceRow(ID_A), deviceRow(ID_B)])).mockResolvedValueOnce(listBody([deviceRow(ID_A)]));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    await confirmWithPassword();
    await settle();
    expect(message()).toBe('e2e.deviceLimitRemoved');
    expect(getCalls()).toHaveLength(2);
    expect(rows()).toHaveLength(1);
  });

  it('treats a 404 that is not the route’s own sentence as a failure: the row stays, nothing is loaded again', async () => {
    h.del.mockRejectedValueOnce(httpError(404, 'Not found'));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    await confirmWithPassword();
    await settle();
    expect(message()).toBe('');
    expect(confirmError()).not.toBe('');
    expect(confirmError()).not.toBe('e2e.deviceLimitRemoved');
    expect(rows()).toHaveLength(2);
    expect(confirmBox()).not.toBeNull();
    expect(getCalls()).toHaveLength(1);
  });

  it('takes the removed row out at once, while the list is still loading again', async () => {
    let finish!: (v: unknown) => void;
    h.get
      .mockResolvedValueOnce(listBody([deviceRow(ID_A), deviceRow(ID_B)]))
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    await confirmWithPassword();
    await settle();
    expect(rows().map((r) => r.dataset.deviceId)).toEqual([ID_A]);
    expect(message()).toBe('e2e.deviceLimitRemoved');
    expect(text()).toContain('e2e.deviceLimitListLoading');
    await act(async () => {
      finish(listBody([deviceRow(ID_A)]));
    });
  });

  it('keeps the message and shows the load failure, with no row, when the list after a removal fails', async () => {
    h.get.mockResolvedValueOnce(listBody([deviceRow(ID_A), deviceRow(ID_B)])).mockRejectedValueOnce(httpError(500));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[1]));
    await confirmWithPassword();
    await settle();
    expect(message()).toBe('e2e.deviceLimitRemoved');
    expect(text()).toContain('e2e.deviceLimitListFailed');
    expect(q('[data-testid="e2e-device-limit-reload"]')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('while a revoke runs no other row can open a confirmation, and its control works again afterwards', async () => {
    let finish!: (v: unknown) => void;
    h.del.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    h.get.mockResolvedValue(listBody([deviceRow(ID_A), deviceRow(ID_B), deviceRow('CCCCCCCC9999')]));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    await confirmWithPassword();
    const other = revokeOf(rows()[1])!;
    expect(other.getAttribute('aria-disabled')).toBe('true');
    await click(other);
    expect(confirmBox()?.closest('li')).toBe(rows()[0]);
    expect(rows()[1].querySelector('[role="group"]')).toBeNull();
    h.get.mockResolvedValue(listBody([deviceRow(ID_B), deviceRow('CCCCCCCC9999')]));
    await act(async () => {
      finish({ data: {} });
    });
    await settle();
    const next = revokeOf(rows()[0])!;
    expect(next.getAttribute('aria-disabled')).toBeNull();
    await click(next);
    expect(confirmBox()).not.toBeNull();
  });

  it('an older reload answered after a newer one does not win', async () => {
    const ID_C = 'CCCCCCCC9999';
    const reloads: Array<(v: unknown) => void> = [];
    h.get
      .mockResolvedValueOnce(listBody([deviceRow(ID_A), deviceRow(ID_B), deviceRow(ID_C)]))
      .mockImplementation(() => new Promise((resolve) => reloads.push(resolve)));
    limitState();
    await renderAndSettle();

    await click(revokeOf(rows()[0]));
    await confirmWithPassword();
    await settle();
    expect(reloads).toHaveLength(1);
    expect(rows().map((r) => r.dataset.deviceId)).toEqual([ID_B, ID_C]);

    await click(revokeOf(rows()[0]));
    await confirmWithPassword();
    await settle();
    expect(reloads).toHaveLength(2);
    expect(h.del).toHaveBeenCalledTimes(2);

    await act(async () => {
      reloads[1](listBody([deviceRow(ID_C)]));
    });
    await act(async () => {
      reloads[0](listBody([deviceRow(ID_B), deviceRow(ID_C)]));
    });
    expect(rows().map((r) => r.dataset.deviceId)).toEqual([ID_C]);
    expect(text()).not.toContain('e2e.deviceLimitListLoading');
  });

  it('clears the busy state when the account changed during a revoke, applying nothing for the old account', async () => {
    let finish!: (v: unknown) => void;
    h.del.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    await confirmWithPassword();
    act(() => {
      useAuthStore.setState({ user: { id: 'someone-else' } as User });
    });
    await act(async () => {
      finish({ data: {} });
    });
    await settle();
    expect(message()).toBe('');
    expect(getCalls()).toHaveLength(1);
    expect(rows()).toHaveLength(2);
    expect(revokeOf(rows()[1])?.getAttribute('aria-disabled')).toBeNull();
    // not busy any more: a password typed again makes it usable
    typePassword();
    expect(confirmButton()?.getAttribute('aria-disabled')).toBeNull();
  });

  it('describes the confirmation by its warning sentence', async () => {
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    const id = confirmBox()!.getAttribute('aria-describedby')!;
    expect(document.getElementById(id)?.textContent).toBe('e2e.revokeConfirm');
  });

  it('shows the server’s reason for a 429 in the confirmation, keeps the row and the confirmation, and loads nothing again', async () => {
    h.del.mockRejectedValueOnce(httpError(429, 'Too many requests. Please try again later.'));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    await confirmWithPassword();
    await settle();
    expect(confirmError()).toBe('serverErrors.tooManyRequests');
    expect(q('[data-testid="e2e-revoke-error"]')?.getAttribute('role')).toBe('alert');
    // said once, in the confirmation, not again in the list's status line
    expect(message()).toBe('');
    expect(rows()).toHaveLength(2);
    expect(confirmBox()).not.toBeNull();
    expect(getCalls()).toHaveLength(1);
    expect(initialize).not.toHaveBeenCalled();
    // the field is empty and has focus; a password typed again sends again
    expect(passwordField()?.value).toBe('');
    expect(document.activeElement).toBe(passwordField());
    expect(confirmButton()?.getAttribute('aria-disabled')).toBe('true');
    await confirmWithPassword('second try');
    expect(h.del).toHaveBeenCalledTimes(2);
    expect(h.del).toHaveBeenLastCalledWith(`/e2e/devices/me/${encodeURIComponent(ID_A)}`, { data: { password: 'second try' } });
  });

  it('a wrong password keeps the confirmation open with the server’s sentence translated, and removes nothing', async () => {
    h.del.mockRejectedValueOnce(httpError(400, 'Password is incorrect'));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    await confirmWithPassword('wrong');
    await settle();
    expect(confirmError()).toBe('serverErrors.passwordIncorrect');
    expect(passwordField()?.getAttribute('aria-invalid')).toBe('true');
    expect(rows()).toHaveLength(2);
    expect(confirmBox()).not.toBeNull();
    expect(message()).toBe('');
    expect(getCalls()).toHaveLength(1);
    expect(text()).not.toContain('wrong');
  });

  it('never writes the password to the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.del.mockRejectedValueOnce(httpError(400, 'Password is incorrect', 'do-not-log-me'));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    await confirmWithPassword('do-not-log-me');
    await settle();
    const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
    expect(warn).toHaveBeenCalled();
    expect(logged).not.toContain('do-not-log-me');
    warn.mockRestore();
    error.mockRestore();
  });
});

describe('an answer that comes too late', () => {
  it('an old request answered after the state was left and entered again changes nothing on screen', async () => {
    const finishers: Array<(v: unknown) => void> = [];
    h.get.mockImplementation(() => new Promise((resolve) => finishers.push(resolve)));
    limitState();
    render();
    expect(finishers).toHaveLength(1);
    setStore({ initializing: true, startFailed: false, startFailureServerMessage: null });
    expect(q('[data-testid="e2e-device-limit-list"]')).toBeNull();
    setStore({ initializing: false, startFailed: true, startFailureServerMessage: LIMIT });
    expect(finishers).toHaveLength(2);

    await act(async () => {
      finishers[0](listBody([deviceRow(ID_A)]));
    });
    expect(rows()).toHaveLength(0);
    expect(text()).toContain('e2e.deviceLimitListLoading');

    await act(async () => {
      finishers[1](listBody([deviceRow(ID_B)]));
    });
    expect(rows().map((r) => r.dataset.deviceId)).toEqual([ID_B]);
    expect(text()).not.toContain('e2e.deviceLimitListLoading');
  });

  it('an answer after unmount shows nothing when the component comes back', async () => {
    let finish!: (v: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    render();
    act(() => root.render(<div />));
    await act(async () => {
      finish(listBody([deviceRow(ID_A)]));
    });
    expect(text()).not.toContain(shortDeviceId(ID_A));
    expect(q('[data-testid="e2e-device-limit-list"]')).toBeNull();
  });

  it('is not applied when another account is signed in by then', async () => {
    let finish!: (v: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    render();
    act(() => {
      useAuthStore.setState({ user: { id: 'someone-else' } as User });
    });
    await act(async () => {
      finish(listBody([deviceRow(ID_A)]));
    });
    expect(rows()).toHaveLength(0);
    expect(text()).toContain('e2e.deviceLimitListLoading');
  });

  it('a revoke answered for another account changes nothing on screen and loads nothing', async () => {
    let finish!: (v: unknown) => void;
    h.del.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    limitState();
    await renderAndSettle();
    await click(revokeOf(rows()[0]));
    await confirmWithPassword();
    act(() => {
      useAuthStore.setState({ user: { id: 'someone-else' } as User });
    });
    await act(async () => {
      finish({ data: {} });
    });
    await settle();
    expect(message()).toBe('');
    expect(getCalls()).toHaveLength(1);
  });
});
