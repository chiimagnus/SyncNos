import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearFeishuOAuthAttemptAndToken,
  getFeishuOAuthAttemptSummary,
  getFeishuOAuthConfigSummary,
  getFeishuOAuthDefaults,
  handleFeishuOAuthCallbackNavigation,
  refreshFeishuOAuthToken,
  resolveFeishuAccessToken,
  saveFeishuOAuthConfig,
  startFeishuOAuthAttempt,
} from '@services/sync/feishu/auth/oauth';
import type { FeishuOAuthTokenV1 } from '@services/sync/feishu/auth/token-store';

const TOKEN_KEY = 'feishu_oauth_token_v1';
const CLIENT_ID_KEY = 'feishu_oauth_client_id';
const CLIENT_SECRET_KEY = 'feishu_oauth_client_secret';
const PROXY_KEY = 'feishu_oauth_token_exchange_proxy_url';
const PENDING_KEY = 'feishu_oauth_pending_state';
const ERROR_KEY = 'feishu_oauth_last_error';

type ChromeMock = ReturnType<typeof createChromeMock>;

function createChromeMock(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const tabsCreated: any[] = [];
  const tabsRemoved: number[] = [];
  const storeAtCreate: Record<string, unknown>[] = [];
  let failNextTabCreate = false;
  let failNextStorageSet = false;

  const runtime: any = {};
  const withLastError = (message: string, callback: () => void) => {
    runtime.lastError = { message };
    try {
      callback();
    } finally {
      delete runtime.lastError;
    }
  };

  const chromeMock = {
    runtime,
    storage: {
      local: {
        get(keys: string[], callback: (result: Record<string, unknown>) => void) {
          const result: Record<string, unknown> = {};
          for (const key of keys || []) {
            result[key] = Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
          }
          callback(result);
        },
        set(payload: Record<string, unknown>, callback: () => void) {
          if (failNextStorageSet) {
            failNextStorageSet = false;
            withLastError('storage set failed', callback);
            return;
          }
          Object.assign(store, payload || {});
          callback();
        },
        remove(keys: string[], callback: () => void) {
          for (const key of keys || []) delete store[key];
          callback();
        },
      },
    },
    tabs: {
      create(properties: any, callback: (tab: any) => void) {
        storeAtCreate.push(structuredClone(store));
        if (failNextTabCreate) {
          failNextTabCreate = false;
          withLastError('tabs create failed', () => callback(null));
          return;
        }
        tabsCreated.push({ ...properties });
        callback({ id: tabsCreated.length, ...properties });
      },
      remove(tabId: number, callback: () => void) {
        tabsRemoved.push(tabId);
        callback();
      },
    },
    __store: store,
    __tabsCreated: tabsCreated,
    __tabsRemoved: tabsRemoved,
    __storeAtCreate: storeAtCreate,
    failNextTabCreate() {
      failNextTabCreate = true;
    },
    failNextStorageSet() {
      failNextStorageSet = true;
    },
  };
  return chromeMock;
}

function jsonResponse(json: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(json),
  } as any;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean) {
  for (let index = 0; index < 30; index += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('timed out waiting for predicate');
}

function authConfig(overrides: Record<string, unknown> = {}) {
  return {
    clientId: 'app-id',
    clientSecret: 'app-secret',
    tokenExchangeProxyUrl: '',
    ...overrides,
  };
}

function seedAuthConfig(overrides: Record<string, unknown> = {}) {
  const config = authConfig(overrides);
  Object.assign(chromeMock.__store, {
    [CLIENT_ID_KEY]: config.clientId,
    [CLIENT_SECRET_KEY]: config.clientSecret,
    [PROXY_KEY]: config.tokenExchangeProxyUrl,
  });
}

function token(accessToken: string, refreshToken = `${accessToken}-refresh`): FeishuOAuthTokenV1 {
  return { accessToken, refreshToken, expiresAt: 1, createdAt: 1 };
}

let chromeMock: ChromeMock;

beforeEach(() => {
  vi.restoreAllMocks();
  chromeMock = createChromeMock();
  // @ts-expect-error test global
  globalThis.browser = undefined;
  // @ts-expect-error test global
  globalThis.chrome = chromeMock;
});

describe('Feishu OAuth owner', () => {
  it('starts from durable config and snapshots the effective config with the pending attempt', async () => {
    seedAuthConfig();
    const getSpy = vi.spyOn(chromeMock.storage.local, 'get');
    const setSpy = vi.spyOn(chromeMock.storage.local, 'set');
    const started = await startFeishuOAuthAttempt();

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0]?.[0]).toMatchObject({
      [CLIENT_ID_KEY]: 'app-id',
      [CLIENT_SECRET_KEY]: 'app-secret',
      [PROXY_KEY]: '',
      [PENDING_KEY]: started.state,
      [ERROR_KEY]: '',
    });
    expect(started.state).toMatch(/^[0-9a-f]{32}$/);
    expect(chromeMock.__store).toMatchObject({
      [CLIENT_ID_KEY]: 'app-id',
      [CLIENT_SECRET_KEY]: 'app-secret',
      [PROXY_KEY]: '',
      [PENDING_KEY]: started.state,
      [ERROR_KEY]: '',
    });
    expect(chromeMock.__tabsCreated).toHaveLength(1);
    expect(chromeMock.__storeAtCreate[0]).toMatchObject({
      [CLIENT_ID_KEY]: 'app-id',
      [CLIENT_SECRET_KEY]: 'app-secret',
      [PENDING_KEY]: started.state,
    });

    const opened = new URL(chromeMock.__tabsCreated[0].url);
    expect(opened.searchParams.get('client_id')).toBe('app-id');
    expect(opened.searchParams.get('app_id')).toBe('app-id');
    expect(opened.searchParams.get('redirect_uri')).toBe(
      'https://chiimagnus.github.io/SyncNos/syncnos-oauth/callback/',
    );
    expect(opened.searchParams.get('state')).toBe(started.state);
    expect(opened.searchParams.get('scope')?.split(' ')).toContain('offline_access');
  });

  it('exposes safe config/attempt summaries without raw secret, state, or error text', async () => {
    seedAuthConfig();
    chromeMock.__store[PENDING_KEY] = 'raw-state';
    chromeMock.__store[ERROR_KEY] = 'raw-error';

    const config = await getFeishuOAuthConfigSummary();
    const attempt = await getFeishuOAuthAttemptSummary();

    expect(config).toEqual({
      clientId: 'app-id',
      clientSecretPresent: true,
      tokenExchangeProxyUrl: '',
    });
    expect(config).not.toHaveProperty('clientSecret');
    expect(attempt).toEqual({ pending: true, errorPresent: true });
    expect(JSON.stringify({ config, attempt })).not.toContain('raw-state');
    expect(JSON.stringify({ config, attempt })).not.toContain('raw-error');
    expect(JSON.stringify({ config, attempt })).not.toContain('app-secret');
  });

  it('requires the exact redirect and current state even for OAuth errors', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();
    const { redirectUri } = getFeishuOAuthDefaults();

    expect(
      await handleFeishuOAuthCallbackNavigation({ url: `${redirectUri}.evil?error=denied&state=${state}`, tabId: 1 }),
    ).toBe(false);
    expect(await handleFeishuOAuthCallbackNavigation({ url: `${redirectUri}?error=denied`, tabId: 1 })).toBe(false);
    expect(
      await handleFeishuOAuthCallbackNavigation({ url: `${redirectUri}?error=denied&state=other-provider`, tabId: 1 }),
    ).toBe(false);
    expect(chromeMock.__store[PENDING_KEY]).toBe(state);
    expect(chromeMock.__store[ERROR_KEY]).toBe('');
  });

  it('atomically records a current OAuth error and terminates only that attempt', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();

    expect(
      await handleFeishuOAuthCallbackNavigation({
        url: `${getFeishuOAuthDefaults().redirectUri}?error=access_denied&state=${state}`,
        tabId: 1,
      }),
    ).toBe(true);

    expect(chromeMock.__store[PENDING_KEY]).toBe('');
    expect(chromeMock.__store[ERROR_KEY]).toBe('access_denied');
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
  });

  it('does not clear a current attempt when its terminal OAuth error snapshot cannot be persisted', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();
    chromeMock.failNextStorageSet();

    await expect(
      handleFeishuOAuthCallbackNavigation({
        url: `${getFeishuOAuthDefaults().redirectUri}?error=access_denied&state=${state}`,
        tabId: 1,
      }),
    ).rejects.toThrow('storage set failed');

    expect(chromeMock.__store[PENDING_KEY]).toBe(state);
    expect(chromeMock.__store[ERROR_KEY]).toBe('');
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
  });

  it('atomically commits a current token, terminates the attempt, and closes the callback tab', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();

    expect(
      await handleFeishuOAuthCallbackNavigation(
        { url: `${getFeishuOAuthDefaults().redirectUri}?code=code-1&state=${state}`, tabId: 9 },
        {
          fetchImpl: vi.fn(async () =>
            jsonResponse({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 60 }),
          ) as any,
          now: () => 1000,
        },
      ),
    ).toBe(true);

    expect(chromeMock.__store[PENDING_KEY]).toBe('');
    expect(chromeMock.__store[ERROR_KEY]).toBe('');
    expect(chromeMock.__store[TOKEN_KEY]).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: 61000,
      createdAt: 1000,
    });
    expect(chromeMock.__tabsRemoved).toEqual([9]);
  });

  it.each([
    ['direct', { clientSecret: 'app-secret', tokenExchangeProxyUrl: '' }],
    ['proxy', { clientSecret: '', tokenExchangeProxyUrl: 'https://worker.example.com/exchange' }],
  ] as const)(
    'rejects a non-refreshable %s authorization without replacing the existing token',
    async (_mode, config) => {
      seedAuthConfig(config);
      const previous = token('previous');
      chromeMock.__store[TOKEN_KEY] = previous;
      const { state } = await startFeishuOAuthAttempt();

      await expect(
        handleFeishuOAuthCallbackNavigation(
          { url: `${getFeishuOAuthDefaults().redirectUri}?code=code-1&state=${state}`, tabId: 9 },
          { fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'short-lived', expires_in: 7200 })) as any },
        ),
      ).resolves.toBe(true);

      expect(chromeMock.__store[TOKEN_KEY]).toEqual(previous);
      expect(chromeMock.__store[PENDING_KEY]).toBe('');
      expect(chromeMock.__store[ERROR_KEY]).toContain('offline_access');
      expect(chromeMock.__tabsRemoved).toEqual([]);
    },
  );

  it('does not persist a token or close the callback tab when the terminal success snapshot fails', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();
    chromeMock.failNextStorageSet();

    await expect(
      handleFeishuOAuthCallbackNavigation(
        { url: `${getFeishuOAuthDefaults().redirectUri}?code=code-1&state=${state}`, tabId: 9 },
        {
          fetchImpl: vi.fn(async () =>
            jsonResponse({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 60 }),
          ) as any,
          now: () => 1000,
        },
      ),
    ).rejects.toThrow('storage set failed');

    expect(chromeMock.__store[PENDING_KEY]).toBe(state);
    expect(chromeMock.__store[ERROR_KEY]).toBe('');
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
    expect(chromeMock.__tabsRemoved).toEqual([]);
  });

  it('keeps pending on a config no-op and invalidates it before a real config change', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();

    await saveFeishuOAuthConfig(authConfig());
    expect(chromeMock.__store[PENDING_KEY]).toBe(state);

    const saved = await saveFeishuOAuthConfig(authConfig({ clientId: 'new-app' }));
    expect(saved).toMatchObject({ clientId: 'new-app', clientSecretPresent: true });
    expect(chromeMock.__store[PENDING_KEY]).toBe('');

    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: 'must-not-write' }));
    const handled = await handleFeishuOAuthCallbackNavigation(
      { url: `${getFeishuOAuthDefaults().redirectUri}?code=old&state=${state}`, tabId: 1 },
      { fetchImpl: fetchImpl as any },
    );
    expect(handled).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
  });

  it('uses one read and one snapshot write per changed config save', async () => {
    Object.assign(chromeMock.__store, authConfig());
    const getSpy = vi.spyOn(chromeMock.storage.local, 'get');
    const setSpy = vi.spyOn(chromeMock.storage.local, 'set');
    const removeSpy = vi.spyOn(chromeMock.storage.local, 'remove');

    await saveFeishuOAuthConfig(authConfig({ clientId: 'new-app' }));

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('uses the callback precheck config snapshot and rejects its result after config changes', async () => {
    seedAuthConfig();
    const { state } = await startFeishuOAuthAttempt();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      expect(body).toMatchObject({
        client_id: 'app-id',
        client_secret: 'app-secret',
        code: 'code-1',
        redirect_uri: 'https://chiimagnus.github.io/SyncNos/syncnos-oauth/callback/',
      });
      await saveFeishuOAuthConfig(authConfig({ clientId: 'new-app', clientSecret: 'new-secret' }));
      return jsonResponse({ access_token: 'stale-token', refresh_token: 'stale-refresh', expires_in: 60 });
    });

    expect(
      await handleFeishuOAuthCallbackNavigation(
        { url: `${getFeishuOAuthDefaults().redirectUri}?code=code-1&state=${state}`, tabId: 9 },
        { fetchImpl: fetchImpl as any, now: () => 100 },
      ),
    ).toBe(true);
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
    expect(chromeMock.__tabsRemoved).toEqual([]);
  });

  it('does not let stale success or stale failure mutate a newer attempt', async () => {
    seedAuthConfig();
    const first = await startFeishuOAuthAttempt();
    let newerState = '';
    const successFetch = vi.fn(async () => {
      newerState = (await startFeishuOAuthAttempt()).state;
      return jsonResponse({ access_token: 'old-success', refresh_token: 'old-refresh', expires_in: 60 });
    });
    await handleFeishuOAuthCallbackNavigation(
      { url: `${getFeishuOAuthDefaults().redirectUri}?code=first&state=${first.state}`, tabId: 3 },
      { fetchImpl: successFetch as any },
    );
    expect(chromeMock.__store[PENDING_KEY]).toBe(newerState);
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();

    const second = newerState;
    let latestState = '';
    const failureFetch = vi.fn(async () => {
      latestState = (await startFeishuOAuthAttempt()).state;
      throw new Error('old exchange failed');
    });
    await handleFeishuOAuthCallbackNavigation(
      { url: `${getFeishuOAuthDefaults().redirectUri}?code=second&state=${second}`, tabId: 4 },
      { fetchImpl: failureFetch as any },
    );
    expect(chromeMock.__store[PENDING_KEY]).toBe(latestState);
    expect(chromeMock.__store[ERROR_KEY]).toBe('');
  });

  it('applies build defaults on read without persisting them', async () => {
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__ = 'default-app-id';
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__ =
      'https://default-worker.example.com/exchange';

    try {
      vi.resetModules();
      const reloaded = await import('@services/sync/feishu/auth/oauth');
      const getSpy = vi.spyOn(chromeMock.storage.local, 'get');
      const setSpy = vi.spyOn(chromeMock.storage.local, 'set');

      await expect(reloaded.getFeishuOAuthConfigSummary()).resolves.toEqual({
        clientId: 'default-app-id',
        clientSecretPresent: false,
        tokenExchangeProxyUrl: 'https://default-worker.example.com/exchange',
      });

      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(setSpy).not.toHaveBeenCalled();
      expect(chromeMock.__store[CLIENT_ID_KEY]).toBeUndefined();
      expect(chromeMock.__store[PROXY_KEY]).toBeUndefined();
    } finally {
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__;
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__;
    }
  });

  it('freezes effective defaults into the pending attempt before opening the authorization tab', async () => {
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__ = 'old-default-app';
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__ = 'https://old-worker.example.com/exchange';

    try {
      vi.resetModules();
      const firstBuild = await import('@services/sync/feishu/auth/oauth');
      const started = await firstBuild.startFeishuOAuthAttempt();

      expect(chromeMock.__storeAtCreate[0]).toMatchObject({
        [CLIENT_ID_KEY]: 'old-default-app',
        [CLIENT_SECRET_KEY]: '',
        [PROXY_KEY]: 'https://old-worker.example.com/exchange',
        [PENDING_KEY]: started.state,
        [ERROR_KEY]: '',
      });

      (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__ = 'new-default-app';
      (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__ = 'https://new-worker.example.com/exchange';
      vi.resetModules();
      const secondBuild = await import('@services/sync/feishu/auth/oauth');
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe('https://old-worker.example.com/exchange');
        expect(JSON.parse(String(init?.body || '{}'))).toMatchObject({
          code: 'code-old-attempt',
          clientId: 'old-default-app',
        });
        return jsonResponse({ access_token: 'old-attempt-token', refresh_token: 'refresh', expires_in: 60 });
      });

      await expect(
        secondBuild.handleFeishuOAuthCallbackNavigation(
          {
            url: `${secondBuild.getFeishuOAuthDefaults().redirectUri}?code=code-old-attempt&state=${started.state}`,
            tabId: 8,
          },
          { fetchImpl: fetchImpl as any, now: () => 100 },
        ),
      ).resolves.toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(chromeMock.__store[TOKEN_KEY]).toMatchObject({ accessToken: 'old-attempt-token' });
    } finally {
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__;
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__;
    }
  });

  it('keeps stored user config ahead of build defaults and allows an empty proxy with a client secret', async () => {
    Object.assign(chromeMock.__store, {
      [CLIENT_ID_KEY]: 'user-app-id',
      [CLIENT_SECRET_KEY]: 'user-secret',
      [PROXY_KEY]: '',
    });
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__ = 'default-app-id';
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__ =
      'https://default-worker.example.com/exchange';

    try {
      vi.resetModules();
      const reloaded = await import('@services/sync/feishu/auth/oauth');
      await expect(reloaded.getFeishuOAuthConfigSummary()).resolves.toEqual({
        clientId: 'user-app-id',
        clientSecretPresent: true,
        tokenExchangeProxyUrl: '',
      });
    } finally {
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__;
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__;
    }
  });

  it('keeps blank/default-equivalent saves consistent with the next effective read', async () => {
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__ = 'default-app-id';
    (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__ =
      'https://default-worker.example.com/exchange';

    try {
      vi.resetModules();
      const reloaded = await import('@services/sync/feishu/auth/oauth');
      const setSpy = vi.spyOn(chromeMock.storage.local, 'set');

      const saved = await reloaded.saveFeishuOAuthConfig({
        clientId: '',
        clientSecret: '',
        tokenExchangeProxyUrl: '',
      });
      const reread = await reloaded.getFeishuOAuthConfigSummary();

      expect(saved).toEqual({
        clientId: 'default-app-id',
        clientSecretPresent: false,
        tokenExchangeProxyUrl: 'https://default-worker.example.com/exchange',
      });
      expect(reread).toEqual(saved);
      expect(setSpy).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_CLIENT_ID__;
      delete (globalThis as any).__SYNCNOS_FEISHU_OAUTH_TOKEN_EXCHANGE_PROXY_URL__;
    }
  });

  it('disconnect cleanup removes only token and attempt state while preserving auth config and folder settings', async () => {
    Object.assign(chromeMock.__store, {
      [TOKEN_KEY]: token('connected'),
      [CLIENT_ID_KEY]: 'app-id',
      [CLIENT_SECRET_KEY]: 'app-secret',
      [PROXY_KEY]: 'https://worker.example.com/exchange',
      [PENDING_KEY]: 'pending',
      [ERROR_KEY]: 'error',
      feishu_chat_folder: 'AIChats',
      feishu_article_folder: 'WebArticles',
      feishu_video_folder: 'Videos',
    });

    await clearFeishuOAuthAttemptAndToken();
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
    expect(chromeMock.__store[PENDING_KEY]).toBeUndefined();
    expect(chromeMock.__store[ERROR_KEY]).toBeUndefined();
    expect(chromeMock.__store).toMatchObject({
      [CLIENT_ID_KEY]: 'app-id',
      [CLIENT_SECRET_KEY]: 'app-secret',
      [PROXY_KEY]: 'https://worker.example.com/exchange',
      feishu_chat_folder: 'AIChats',
      feishu_article_folder: 'WebArticles',
      feishu_video_folder: 'Videos',
    });
  });

  it('rolls back pending state when tab creation fails and the queue remains usable', async () => {
    seedAuthConfig();
    chromeMock.failNextTabCreate();
    await expect(startFeishuOAuthAttempt()).rejects.toThrow('tabs create failed');
    expect(chromeMock.__store[PENDING_KEY]).toBeUndefined();

    const saved = await saveFeishuOAuthConfig(authConfig({ clientId: 'after-failure' }));
    expect(saved.clientId).toBe('after-failure');
    const next = await startFeishuOAuthAttempt();
    expect(chromeMock.__store[PENDING_KEY]).toBe(next.state);
  });
});

describe('Feishu token refresh owner', () => {
  it('skips old refresh HTTP when the durable token was already replaced or disconnected', async () => {
    const expected = token('old');
    const current = token('new');
    chromeMock.__store[TOKEN_KEY] = current;
    chromeMock.__store[CLIENT_ID_KEY] = 'app-id';
    chromeMock.__store[CLIENT_SECRET_KEY] = 'app-secret';
    const fetchImpl = vi.fn();

    await expect(refreshFeishuOAuthToken(expected, { fetchImpl: fetchImpl as any })).resolves.toEqual(current);
    expect(fetchImpl).not.toHaveBeenCalled();

    delete chromeMock.__store[TOKEN_KEY];
    await expect(refreshFeishuOAuthToken(expected, { fetchImpl: fetchImpl as any })).rejects.toThrow(
      'Feishu is not connected',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not resurrect a token when Disconnect wins during an in-flight refresh', async () => {
    const expected = token('old');
    chromeMock.__store[TOKEN_KEY] = expected;
    chromeMock.__store[CLIENT_ID_KEY] = 'app-id';
    chromeMock.__store[CLIENT_SECRET_KEY] = 'app-secret';
    const network = deferred<any>();
    const fetchImpl = vi.fn(() => network.promise);

    const refresh = refreshFeishuOAuthToken(expected, { fetchImpl: fetchImpl as any, now: () => 1000 });
    await waitFor(() => fetchImpl.mock.calls.length === 1);
    await clearFeishuOAuthAttemptAndToken();
    network.resolve(jsonResponse({ access_token: 'stale-refreshed', refresh_token: 'stale-refresh', expires_in: 60 }));

    await expect(refresh).rejects.toThrow('Feishu is not connected');
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
  });

  it('returns a newer durable token instead of overwriting it after an old refresh finishes', async () => {
    const expected = token('old');
    const newer = token('newer');
    chromeMock.__store[TOKEN_KEY] = expected;
    chromeMock.__store[CLIENT_ID_KEY] = 'app-id';
    chromeMock.__store[CLIENT_SECRET_KEY] = 'app-secret';
    const network = deferred<any>();
    const fetchImpl = vi.fn(() => network.promise);

    const refresh = refreshFeishuOAuthToken(expected, { fetchImpl: fetchImpl as any, now: () => 1000 });
    await waitFor(() => fetchImpl.mock.calls.length === 1);
    chromeMock.__store[TOKEN_KEY] = newer;
    network.resolve(jsonResponse({ access_token: 'old-result', refresh_token: 'old-result-refresh', expires_in: 60 }));

    await expect(refresh).resolves.toEqual(newer);
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(newer);
  });

  it('rejects an in-flight result after auth config changes, then refreshes with the new config', async () => {
    const expected = token('old');
    chromeMock.__store[TOKEN_KEY] = expected;
    chromeMock.__store[CLIENT_ID_KEY] = 'app-id';
    chromeMock.__store[CLIENT_SECRET_KEY] = 'app-secret';
    chromeMock.__store[PROXY_KEY] = '';
    const firstNetwork = deferred<any>();
    const firstFetch = vi.fn(() => firstNetwork.promise);

    const firstRefresh = refreshFeishuOAuthToken(expected, { fetchImpl: firstFetch as any, now: () => 1000 });
    await waitFor(() => firstFetch.mock.calls.length === 1);
    await saveFeishuOAuthConfig(authConfig({ clientId: 'new-app', clientSecret: 'new-secret' }));
    firstNetwork.resolve(
      jsonResponse({ access_token: 'stale-result', refresh_token: 'stale-refresh', expires_in: 60 }),
    );

    await expect(firstRefresh).rejects.toThrow('feishu_oauth_refresh_stale_config');
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(expected);

    const secondFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      expect(body).toMatchObject({
        client_id: 'new-app',
        client_secret: 'new-secret',
        refresh_token: expected.refreshToken,
      });
      return jsonResponse({ access_token: 'fresh-result', refresh_token: 'fresh-refresh', expires_in: 120 });
    });
    const refreshed = await refreshFeishuOAuthToken(expected, { fetchImpl: secondFetch as any, now: () => 2000 });
    expect(refreshed).toMatchObject({ accessToken: 'fresh-result', refreshToken: 'fresh-refresh', expiresAt: 122000 });
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(refreshed);
  });

  it('rejects a legacy access-only token before even its access token expires', async () => {
    chromeMock.__store[TOKEN_KEY] = { ...token('legacy', ''), expiresAt: 120000 };
    const fetchImpl = vi.fn();
    await expect(resolveFeishuAccessToken({ fetchImpl: fetchImpl as any, now: () => 1000 })).rejects.toThrow(
      'offline_access',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(chromeMock.__store[TOKEN_KEY]).toMatchObject({ accessToken: 'legacy' });
  });

  it('never silently reuses a consumed refresh token if the response omits its replacement', async () => {
    seedAuthConfig();
    const previous = token('old');
    chromeMock.__store[TOKEN_KEY] = previous;
    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: 'new-access', expires_in: 7200 }));

    await expect(refreshFeishuOAuthToken(previous, { fetchImpl: fetchImpl as any })).rejects.toThrow('offline_access');
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(previous);
  });

  it.each([
    ['direct', { clientSecret: 'app-secret', tokenExchangeProxyUrl: '' }],
    ['proxy', { clientSecret: '', tokenExchangeProxyUrl: 'https://worker.example.com/exchange' }],
  ] as const)('persists successive rotated refresh tokens via %s', async (_mode, config) => {
    seedAuthConfig(config);
    const { state } = await startFeishuOAuthAttempt();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 60 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 60 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 60 }));

    await handleFeishuOAuthCallbackNavigation(
      { url: `${getFeishuOAuthDefaults().redirectUri}?code=code-1&state=${state}`, tabId: 9 },
      { fetchImpl: fetchImpl as any, now: () => 1000 },
    );
    await expect(resolveFeishuAccessToken({ fetchImpl: fetchImpl as any, now: () => 1001 })).resolves.toBe('access-1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(resolveFeishuAccessToken({ fetchImpl: fetchImpl as any, now: () => 61000 })).resolves.toBe('access-2');
    await expect(resolveFeishuAccessToken({ fetchImpl: fetchImpl as any, now: () => 121000 })).resolves.toBe(
      'access-3',
    );
    for (const [index, expected] of [
      [1, 'refresh-1'],
      [2, 'refresh-2'],
    ] as const) {
      const [url, init] = fetchImpl.mock.calls[index];
      const body = JSON.parse(init.body);
      if (_mode === 'direct') {
        expect(url).toBe('https://open.feishu.cn/open-apis/authen/v2/oauth/token');
        expect(body).toMatchObject({ grant_type: 'refresh_token', refresh_token: expected });
      } else {
        expect(url).toBe('https://worker.example.com/refresh');
        expect(body).toMatchObject({ refreshToken: expected });
      }
    }
    expect(chromeMock.__store[TOKEN_KEY]).toMatchObject({ accessToken: 'access-3', refreshToken: 'refresh-3' });
  });

  it.each([
    ['direct', 20026],
    ['direct', 20037],
    ['proxy', 20064],
    ['proxy', 20073],
  ] as const)('requires reauthorization after a definitive %s refresh rejection (%s)', async (mode, code) => {
    const config =
      mode === 'direct' ? {} : { clientSecret: '', tokenExchangeProxyUrl: 'https://worker.example.com/exchange' };
    seedAuthConfig(config);
    const previous = token('old');
    chromeMock.__store[TOKEN_KEY] = previous;
    chromeMock.__store.feishu_chat_folder = 'AIChats';
    const fetchImpl = vi.fn(async () => jsonResponse({ code, error: 'invalid_grant' }, 400));

    await expect(refreshFeishuOAuthToken(previous, { fetchImpl: fetchImpl as any })).rejects.toThrow('connect again');
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
    expect(chromeMock.__store[CLIENT_ID_KEY]).toBe('app-id');
    expect(chromeMock.__store.feishu_chat_folder).toBe('AIChats');
    expect(await getFeishuOAuthAttemptSummary()).toMatchObject({
      pending: false,
      errorPresent: true,
      errorMessage: expect.stringContaining('connect again'),
    });
  });

  it('does not invalidate credentials after a transient refresh failure', async () => {
    seedAuthConfig();
    const previous = token('old');
    chromeMock.__store[TOKEN_KEY] = previous;
    const fetchImpl = vi.fn(async () => jsonResponse({ code: 20050, error: 'server_error' }, 500));
    await expect(refreshFeishuOAuthToken(previous, { fetchImpl: fetchImpl as any })).rejects.toThrow('HTTP 500');
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(previous);
    expect(chromeMock.__store[ERROR_KEY]).toBeUndefined();
  });

  it('cannot invalidate a newer token when a stale refresh is rejected', async () => {
    seedAuthConfig();
    const previous = token('old');
    const newer = token('newer');
    chromeMock.__store[TOKEN_KEY] = previous;
    const network = deferred<any>();
    const fetchImpl = vi.fn(() => network.promise);
    const refresh = refreshFeishuOAuthToken(previous, { fetchImpl: fetchImpl as any });
    await waitFor(() => fetchImpl.mock.calls.length === 1);
    chromeMock.__store[TOKEN_KEY] = newer;
    network.resolve(jsonResponse({ code: 20037, error: 'invalid_grant' }, 400));
    await expect(refresh).resolves.toEqual(newer);
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(newer);
    expect(chromeMock.__store[ERROR_KEY]).toBeUndefined();
  });

  it('does not terminate a pending reauthorization when its old refresh is rejected', async () => {
    seedAuthConfig();
    const previous = token('old');
    chromeMock.__store[TOKEN_KEY] = previous;
    const network = deferred<any>();
    const fetchImpl = vi.fn(() => network.promise);
    const refresh = refreshFeishuOAuthToken(previous, { fetchImpl: fetchImpl as any });
    await waitFor(() => fetchImpl.mock.calls.length === 1);
    const attempt = await startFeishuOAuthAttempt();
    network.resolve(jsonResponse({ code: 20037, error: 'invalid_grant' }, 400));
    await expect(refresh).rejects.toThrow('connect again');
    expect(chromeMock.__store[TOKEN_KEY]).toBeUndefined();
    expect(chromeMock.__store[PENDING_KEY]).toBe(attempt.state);
    expect(chromeMock.__store[ERROR_KEY]).toBe('');
  });

  it('commits a normal current-token refresh', async () => {
    const expected = token('old');
    chromeMock.__store[TOKEN_KEY] = expected;
    chromeMock.__store[CLIENT_ID_KEY] = 'app-id';
    chromeMock.__store[CLIENT_SECRET_KEY] = 'app-secret';
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 30 }),
    );

    const refreshed = await refreshFeishuOAuthToken(expected, { fetchImpl: fetchImpl as any, now: () => 5000 });
    expect(refreshed).toEqual({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: 35000,
      createdAt: 5000,
    });
    expect(chromeMock.__store[TOKEN_KEY]).toEqual(refreshed);
  });
});
