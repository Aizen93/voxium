import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

/**
 * The REAL `api` instance of services/api.ts with only its transport
 * replaced: the bound a request carries is decided by the instance's default,
 * its request interceptor and axios's own merge of those with the caller's
 * config, and what reaches the transport is what the browser is given. The
 * store actions and the panel run for real on top of it.
 */
vi.mock('../../services/socket', () => ({ getSocket: () => null, onSocketReconnect: () => () => {}, connectSocket: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../stores/toastStore', () => ({ toast }));

import { api } from '../../services/api';
import {
  API_READ_TIMEOUT_MS, API_WRITE_TIMEOUT_MS, API_LONG_WORK_TIMEOUT_MS, defaultTimeoutFor, isRequestTimeout,
} from '../../services/apiTimeouts';
import { _resetSessionForTests, setTabSignedInAs } from '../../services/session';
import { setTokens } from '../../services/tokenStorage';
import { useAdminStore } from '../../stores/adminStore';
import { useAuthStore } from '../../stores/authStore';
import { AdminRegistrationPanel } from '../../components/AdminRegistrationPanel';
import { REQUEST_TIMED_OUT_MESSAGE, READ_TIMED_OUT_MESSAGE, apiErrorMessage, failureMessage } from '../../utils/apiError';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let sent: InternalAxiosRequestConfig[];
/** What the transport does with a request; replaced per test. */
let behave: (config: InternalAxiosRequestConfig) => unknown;

const transport: AxiosAdapter = async (config) => {
  sent.push(config);
  const data = await behave(config);
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

/** What axios's own XHR adapter does when a request's bound runs out: the code follows `clarifyTimeoutError`. */
function timeOut(config: InternalAxiosRequestConfig): never {
  throw new AxiosError(
    `timeout of ${config.timeout}ms exceeded`,
    config.transitional?.clarifyTimeoutError ? AxiosError.ETIMEDOUT : AxiosError.ECONNABORTED,
    config,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  _resetSessionForTests();
  setTabSignedInAs('u');
  sent = [];
  behave = () => ({ success: true, data: [], total: 0 });
  api.defaults.adapter = transport;
});

afterEach(() => {
  _resetSessionForTests();
});

const last = () => sent[sent.length - 1];
const lastOf = (url: string) => [...sent].reverse().find((c) => c.url?.startsWith(url));

describe('the figures', () => {
  it('a read is bounded at one minute, anything else at four, work whose length is the data\'s at ten', () => {
    expect(API_READ_TIMEOUT_MS).toBe(60_000);
    expect(API_WRITE_TIMEOUT_MS).toBe(240_000);
    expect(API_LONG_WORK_TIMEOUT_MS).toBe(600_000);
  });

  it('the write bound is above three waits of the longest transaction the server allows (60 s and 10 s for a connection)', () => {
    expect(API_WRITE_TIMEOUT_MS).toBeGreaterThan(3 * (60_000 + 10_000));
  });

  it('by method: GET and HEAD are reads, in any case; no method is a GET; the rest are writes', () => {
    for (const m of ['get', 'GET', 'head', undefined]) expect(defaultTimeoutFor(m)).toBe(API_READ_TIMEOUT_MS);
    for (const m of ['post', 'PUT', 'patch', 'DELETE']) expect(defaultTimeoutFor(m)).toBe(API_WRITE_TIMEOUT_MS);
  });
});

describe('api — every request carries a bound', () => {
  it('a request that names none takes the default of its method', async () => {
    await api.get('/admin/stats');
    expect(last().timeout).toBe(API_READ_TIMEOUT_MS);
    await api.head('/admin/stats');
    expect(last().timeout).toBe(API_READ_TIMEOUT_MS);
    await api.post('/admin/ip-bans', {});
    expect(last().timeout).toBe(API_WRITE_TIMEOUT_MS);
    await api.put('/admin/feature-flags/x', {});
    expect(last().timeout).toBe(API_WRITE_TIMEOUT_MS);
    await api.patch('/admin/users/u/role', {});
    expect(last().timeout).toBe(API_WRITE_TIMEOUT_MS);
    await api.delete('/admin/ip-bans/1');
    expect(last().timeout).toBe(API_WRITE_TIMEOUT_MS);
  });

  it("a caller's own timeout stands, on a read and on a write", async () => {
    await api.get('/admin/stats', { timeout: 1234 });
    expect(last().timeout).toBe(1234);
    await api.post('/admin/ip-bans', {}, { timeout: 4321 });
    expect(last().timeout).toBe(4321);
  });

  it('the sign-in requests keep their own figure and no bearer', async () => {
    setTokens('A1', 'R1', true);
    behave = () => ({ data: { requiresTotp: false } });
    useAuthStore.setState({ isAuthenticated: false });
    // The sign-in steps send exactly this config (stores/authStore.ts SIGN_IN_REQUEST)
    await api.post('/auth/login', {}, { skipAuth: true, timeout: 30_000 });
    expect(last().timeout).toBe(30_000);
    expect(last().headers.Authorization).toBeUndefined();
  });

  it('a request sent again after a 401 keeps the bound it had (a read stays lowered, a long-work one stays long)', async () => {
    setTokens('A1', 'R1', true);
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { success: true, data: { accessToken: 'A2', refreshToken: 'R2' } } });
    try {
      let n = 0;
      behave = (config) => {
        if ((config.headers.Authorization as string) === 'Bearer A1') {
          n += 1;
          throw new AxiosError('401', 'ERR_BAD_REQUEST', config, null, {
            status: 401, statusText: '', headers: {}, config, data: { success: false, error: 'x' },
          });
        }
        return { ok: true };
      };
      await api.get('/admin/stats');
      await api.post('/admin/storage/cleanup-orphans', undefined, { timeout: API_LONG_WORK_TIMEOUT_MS });
      await api.post('/admin/ip-bans', {});
      expect(n).toBe(1); // after the first renewal the stored token is fresh: only the first request went out with A1
      const byUrl = (u: string) => sent.filter((c) => c.url === u).map((c) => c.timeout);
      expect(byUrl('/admin/stats')).toEqual([API_READ_TIMEOUT_MS, API_READ_TIMEOUT_MS]);
      expect(byUrl('/admin/ip-bans')).toEqual([API_WRITE_TIMEOUT_MS]);
      expect(byUrl('/admin/storage/cleanup-orphans')).toEqual([API_LONG_WORK_TIMEOUT_MS]);
    } finally {
      post.mockRestore();
    }
  });

  it('a timeout rejects with the code isRequestTimeout reads; a browser abort does not', async () => {
    behave = timeOut;
    const err = await api.get('/admin/stats').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AxiosError);
    expect((err as AxiosError).code).toBe('ETIMEDOUT');
    expect(isRequestTimeout(err)).toBe(true);
    expect(last().transitional?.clarifyTimeoutError).toBe(true);

    expect(isRequestTimeout(new AxiosError('Request aborted', AxiosError.ECONNABORTED))).toBe(false);
    expect(isRequestTimeout(new AxiosError('Network Error', AxiosError.ERR_NETWORK))).toBe(false);
    const answered = new AxiosError('504', AxiosError.ETIMEDOUT);
    answered.response = { status: 504, statusText: '', data: {}, headers: {}, config: {} as InternalAxiosRequestConfig };
    expect(isRequestTimeout(answered)).toBe(false);
    for (const v of [null, undefined, 'ETIMEDOUT', {}]) expect(isRequestTimeout(v)).toBe(false);
  });
});

describe('long work — each call site sends the long bound', () => {
  const state = () => useAdminStore.getState();

  it.each([
    ['deleteUser', () => state().deleteUser('u1'), 'DELETE', '/admin/users/u1'],
    ['deleteUserWithTransfers', () => state().deleteUserWithTransfers('u1', []), 'DELETE', '/admin/users/u1'],
    ['deleteServer', () => state().deleteServer('s1'), 'DELETE', '/admin/servers/s1'],
    ['deleteServerWebhook (purge)', () => state().deleteServerWebhook('w1', true), 'DELETE', '/admin/webhooks/w1'],
    ['deleteServerWebhook', () => state().deleteServerWebhook('w1', false), 'DELETE', '/admin/webhooks/w1'],
    ['fetchStorageStats', () => state().fetchStorageStats(), 'GET', '/admin/storage/stats'],
    ['fetchTopUploaders', () => state().fetchTopUploaders(), 'GET', '/admin/storage/top-uploaders'],
    ['fetchStorageFiles', () => state().fetchStorageFiles(1), 'GET', '/admin/storage/files'],
    ['cleanupOrphans', () => state().cleanupOrphans(), 'POST', '/admin/storage/cleanup-orphans'],
    ['exportUsers', () => state().exportUsers(), 'GET', '/admin/export/users'],
    ['exportServers', () => state().exportServers(), 'GET', '/admin/export/servers'],
    ['exportBans', () => state().exportBans(), 'GET', '/admin/export/bans'],
    ['exportIpBans', () => state().exportIpBans(), 'GET', '/admin/export/ip-bans'],
  ])('%s', async (_name, run, method, url) => {
    behave = () => ({ success: true, data: { deletedMessages: 0, deleted: 0, found: 0 }, total: 0 });
    await run();
    const c = sent.find((s) => s.url?.startsWith(url) && s.method?.toUpperCase() === method);
    expect(c, `${method} ${url} was sent`).toBeDefined();
    expect(c!.timeout).toBe(API_LONG_WORK_TIMEOUT_MS);
  });

  it('the registration hygiene sweep (a dry run and a real one) sends the long bound', async () => {
    behave = (config) => (config.method === 'post'
      ? { data: { deletedUsers: 0, deletedAvatars: 0, deletedIpRecords: 0 } }
      : { data: { lastRun: null, history: [], pendingDeletions: 0, ttlDays: 7, lastHour: 0, last24h: 0, unverifiedTotal: 0, topRegisterIps: [], topDomains: [] } });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => { root.render(<AdminRegistrationPanel />); });
    const dry = (Array.from(document.body.querySelectorAll('button')) as HTMLButtonElement[]).find((b) => /Dry run/.test(b.textContent ?? ''));
    expect(dry).toBeDefined();
    await act(async () => { dry!.click(); });
    const post = sent.find((c) => c.method === 'post');
    expect(post?.url).toBe('/admin/registration/hygiene?dryRun=1');
    expect(post?.timeout).toBe(API_LONG_WORK_TIMEOUT_MS);
    act(() => root.unmount());
    container.remove();
  });

  it('what is not long work stays on the default of its method (a ban, a list, a role change)', async () => {
    await state().banUser('u1', 'r', false);
    expect(lastOf('/admin/users/u1/ban')?.timeout).toBe(API_WRITE_TIMEOUT_MS);
    await state().fetchServers(1);
    expect(lastOf('/admin/servers')?.timeout).toBe(API_READ_TIMEOUT_MS);
    await state().updateUserRole('u1', 'admin');
    expect(lastOf('/admin/users/u1/role')?.timeout).toBe(API_WRITE_TIMEOUT_MS);
  });
});

describe('what the administrator reads when a request times out', () => {
  it('one sentence: it took too long, may or may not have been applied, check before repeating', () => {
    expect(REQUEST_TIMED_OUT_MESSAGE).toBe('The request took too long and may or may not have been applied. Check before repeating it.');
  });

  it('the two sentences, word for word', () => {
    expect(READ_TIMED_OUT_MESSAGE).toBe('The request took too long. Try again.');
  });

  it('a timed-out GET through the real client reads "try again", via apiErrorMessage and failureMessage', async () => {
    behave = timeOut;
    for (const method of ['get', 'head'] as const) {
      const err = await api.request({ url: '/admin/stats', method }).catch((e: unknown) => e);
      expect(apiErrorMessage(err, 'Failed')).toBe(READ_TIMED_OUT_MESSAGE);
      expect(failureMessage(err, 'Failed')).toBe(READ_TIMED_OUT_MESSAGE);
    }
  });

  it('a timed-out POST, PUT, PATCH and DELETE read the write sentence', async () => {
    behave = timeOut;
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const err = await api.request({ url: '/admin/x', method }).catch((e: unknown) => e);
      expect(apiErrorMessage(err, 'Failed')).toBe(REQUEST_TIMED_OUT_MESSAGE);
      expect(failureMessage(err, 'Failed')).toBe(REQUEST_TIMED_OUT_MESSAGE);
    }
  });

  it('the method is read case-insensitively; an error with no config, or a config with no method, is judged by the careful rule or as a GET', () => {
    const upper = new AxiosError('t', AxiosError.ETIMEDOUT, { method: 'GET' } as InternalAxiosRequestConfig);
    expect(failureMessage(upper, 'F')).toBe(READ_TIMED_OUT_MESSAGE);
    expect(failureMessage(new AxiosError('t', AxiosError.ETIMEDOUT), 'F')).toBe(REQUEST_TIMED_OUT_MESSAGE);
    expect(apiErrorMessage(new AxiosError('t', AxiosError.ETIMEDOUT), 'F')).toBe(REQUEST_TIMED_OUT_MESSAGE);
    expect(failureMessage(new AxiosError('t', AxiosError.ETIMEDOUT, {} as InternalAxiosRequestConfig), 'F')).toBe(READ_TIMED_OUT_MESSAGE);
  });

  it('every other failure keeps its own wording', () => {
    expect(failureMessage(new AxiosError('x', AxiosError.ECONNABORTED), 'Failed to ban user')).toBe('Failed to ban user');
    expect(failureMessage(new Error('boom'), 'Failed to ban user')).toBe('Failed to ban user');
  });

  it('a read store action shows the read sentence as its toast (the webhook list times out)', async () => {
    behave = timeOut;
    await useAdminStore.getState().fetchServerWebhooks('s1');
    expect(toast.error).toHaveBeenCalledWith(READ_TIMED_OUT_MESSAGE);
  });

  it('a store action that catches shows it through the real client (the webhook delete times out)', async () => {
    behave = timeOut;
    await useAdminStore.getState().deleteServerWebhook('w1', true);
    expect(toast.error).toHaveBeenCalledWith(REQUEST_TIMED_OUT_MESSAGE);
  });
});
