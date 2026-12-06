import { describe, it, expect, afterEach, vi } from 'vitest';
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import {
  API_READ_TIMEOUT_MS,
  API_WRITE_TIMEOUT_MS,
  API_LONG_WORK_TIMEOUT_MS,
  NO_REQUEST_TIMEOUT,
  defaultTimeoutFor,
  isRequestTimeout,
} from '../../services/apiTimeouts';

// The REAL axios instance of services/api.ts, with only its transport
// replaced: the bound a request carries is decided by the instance's default,
// its request interceptor and axios's own merge of the two with the caller's
// config, and what reaches the transport is what the browser is given.
vi.mock('../../services/socket', () => ({ connectSocket: vi.fn() }));
vi.mock('../../services/tokenStorage', () => ({
  getAccessToken: vi.fn(() => null),
  getRefreshToken: vi.fn(() => null),
  isTokenOfAnotherAccount: vi.fn(() => false),
  reloadAfterSessionChange: vi.fn(),
}));
vi.mock('../../services/session', () => ({
  API_BASE: 'http://api.test/api/v1',
  isAccessTokenFresh: vi.fn(() => true),
  shouldRenewBeforeSending: vi.fn(() => false),
  refreshAccessToken: vi.fn(),
  currentSessionEpoch: vi.fn(() => 0),
  SessionLostError: class SessionLostError extends Error {},
}));

const originalAdapter = axios.defaults.adapter;

afterEach(() => {
  axios.defaults.adapter = originalAdapter;
  vi.resetModules();
});

/** The api instance over a transport that records what it is handed and answers with `answer`. */
async function apiOver(answer: (config: InternalAxiosRequestConfig) => unknown = () => ({ ok: true })) {
  const sent: InternalAxiosRequestConfig[] = [];
  const transport: AxiosAdapter = (config) => {
    sent.push(config);
    return Promise.resolve({ data: answer(config), status: 200, statusText: 'OK', headers: {}, config });
  };
  axios.defaults.adapter = transport;
  vi.resetModules();
  const { api } = await import('../../services/api');
  return { api, sent };
}

describe('the figures', () => {
  it("a read is bounded at one minute, anything else at four, work whose length is the data's at ten", () => {
    expect(API_READ_TIMEOUT_MS).toBe(60_000);
    expect(API_WRITE_TIMEOUT_MS).toBe(240_000);
    expect(API_LONG_WORK_TIMEOUT_MS).toBe(600_000);
    expect(NO_REQUEST_TIMEOUT).toBe(0);
  });

  it('the write bound is above three waits of the longest transaction the server allows (60 s and 10 s for a connection)', () => {
    expect(API_WRITE_TIMEOUT_MS).toBeGreaterThan(3 * (60_000 + 10_000));
    expect(API_LONG_WORK_TIMEOUT_MS).toBeGreaterThan(API_WRITE_TIMEOUT_MS);
    expect(API_READ_TIMEOUT_MS).toBeLessThan(API_WRITE_TIMEOUT_MS);
  });

  it('by method: GET and HEAD are reads, in any case, and no method at all is a GET', () => {
    for (const method of ['get', 'GET', 'head', 'HEAD', undefined]) expect(defaultTimeoutFor(method), String(method)).toBe(API_READ_TIMEOUT_MS);
    for (const method of ['post', 'PUT', 'patch', 'DELETE', 'options']) expect(defaultTimeoutFor(method), method).toBe(API_WRITE_TIMEOUT_MS);
  });
});

describe('api — every request carries a bound', () => {
  it('a request that names none takes the default of its method', async () => {
    const { api, sent } = await apiOver();

    await api.get('/servers');
    await api.head('/servers');
    await api.post('/dm', { userId: 'u1' });
    await api.put('/servers/s1/channels/reorder', []);
    await api.patch('/users/me', { displayName: 'A' });
    await api.delete('/dm/c1');

    expect(sent.map((c) => [c.method, c.timeout])).toEqual([
      ['get', API_READ_TIMEOUT_MS],
      ['head', API_READ_TIMEOUT_MS],
      ['post', API_WRITE_TIMEOUT_MS],
      ['put', API_WRITE_TIMEOUT_MS],
      ['patch', API_WRITE_TIMEOUT_MS],
      ['delete', API_WRITE_TIMEOUT_MS],
    ]);
  });

  it('a request that names its own keeps it: shorter, longer, and none at all', async () => {
    const { api, sent } = await apiOver();

    // the session restore and the key-share calls: a shorter one of their own
    await api.get('/auth/me', { timeout: 15_000 });
    await api.post('/e2e/keyshares/ack', { deviceId: 'd', ids: [] }, { timeout: 15_000 });
    // a credential change and work whose length is the data's: a longer one
    await api.post('/auth/change-password', {}, { timeout: 75_000 });
    await api.delete('/auth/account', { data: { password: 'x' }, timeout: API_LONG_WORK_TIMEOUT_MS });
    // a download: none
    await api.get('/uploads/attachments/a', { responseType: 'blob', timeout: NO_REQUEST_TIMEOUT });

    expect(sent.map((c) => c.timeout)).toEqual([15_000, 15_000, 75_000, API_LONG_WORK_TIMEOUT_MS, 0]);
  });

  it('naming none explicitly is naming none, and a read that names exactly the default is read the same way', async () => {
    const { api, sent } = await apiOver();

    await api.get('/servers', { timeout: undefined });
    await api.post('/dm', { userId: 'u1' }, { timeout: undefined });
    // the one value the interceptor cannot tell from the default
    await api.get('/servers', { timeout: API_WRITE_TIMEOUT_MS });

    expect(sent.map((c) => c.timeout)).toEqual([API_READ_TIMEOUT_MS, API_WRITE_TIMEOUT_MS, API_READ_TIMEOUT_MS]);
  });

  it('a request sent again after a 401 keeps the bound it had: a read, a write and a download', async () => {
    const seen: Array<[string, number | undefined]> = [];
    const refused = new Set<string>();
    const transport: AxiosAdapter = (config) => {
      const request = `${config.method} ${config.url}`;
      seen.push([request, config.timeout]);
      if (!refused.has(request)) {
        // the first trip of each request: the access token is no longer taken
        refused.add(request);
        const response = { data: { success: false, error: 'Token expired' }, status: 401, statusText: 'Unauthorized', headers: {}, config };
        return Promise.reject(new AxiosError('Request failed with status code 401', AxiosError.ERR_BAD_REQUEST, config, null, response));
      }
      return Promise.resolve({ data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config });
    };
    axios.defaults.adapter = transport;
    vi.resetModules();
    const { api } = await import('../../services/api');
    const storage = await import('../../services/tokenStorage');
    const session = await import('../../services/session');
    vi.mocked(storage.getAccessToken).mockReturnValue('tok-1');
    vi.mocked(storage.getRefreshToken).mockReturnValue('refresh-1');
    vi.mocked(session.refreshAccessToken).mockResolvedValue('tok-2');

    await api.get('/servers');
    await api.post('/dm', { userId: 'u1' });
    await api.get('/uploads/attachments/a', { responseType: 'blob', timeout: NO_REQUEST_TIMEOUT });

    expect(session.refreshAccessToken).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([
      ['get /servers', API_READ_TIMEOUT_MS],
      ['get /servers', API_READ_TIMEOUT_MS],
      ['post /dm', API_WRITE_TIMEOUT_MS],
      ['post /dm', API_WRITE_TIMEOUT_MS],
      ['get /uploads/attachments/a', 0],
      ['get /uploads/attachments/a', 0],
    ]);
  });

  it('the instance itself holds the longer bound, so no request is without one whatever reaches the transport', async () => {
    const { api } = await apiOver();
    expect(api.defaults.timeout).toBe(API_WRITE_TIMEOUT_MS);
  });

  it('a timeout is reported with a code of its own, and the other response defaults of axios stand', async () => {
    // the transport answers TEXT: axios parses it only while its forced JSON
    // parsing default is still in force, which a replaced `transitional`
    // object would have switched off
    const { api, sent } = await apiOver(() => '{"success":true,"data":{"n":1}}');

    const res = await api.get('/servers');

    expect(sent[0].transitional?.clarifyTimeoutError).toBe(true);
    expect(sent[0].transitional?.forcedJSONParsing).toBe(true);
    expect(sent[0].transitional?.silentJSONParsing).toBe(true);
    expect(res.data).toEqual({ success: true, data: { n: 1 } });
  });
});

describe('isRequestTimeout', () => {
  it('is true only for the client\'s own timeout: no answer and the code a timeout alone carries', () => {
    expect(isRequestTimeout(new AxiosError('timeout of 60000ms exceeded', AxiosError.ETIMEDOUT))).toBe(true);
  });

  it('is false for a request the browser ended by itself, a network error, an answered request and anything that is not an axios error', () => {
    expect(isRequestTimeout(new AxiosError('Request aborted', AxiosError.ECONNABORTED))).toBe(false);
    expect(isRequestTimeout(new AxiosError('Network Error', AxiosError.ERR_NETWORK))).toBe(false);
    const answered = new AxiosError('Request failed with status code 504', AxiosError.ETIMEDOUT);
    answered.response = { status: 504, statusText: 'Gateway Timeout', data: {}, headers: {}, config: {} as InternalAxiosRequestConfig };
    expect(isRequestTimeout(answered)).toBe(false);
    expect(isRequestTimeout(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toBe(false);
    for (const value of [null, undefined, 'ETIMEDOUT', 0, {}]) expect(isRequestTimeout(value)).toBe(false);
  });
});
