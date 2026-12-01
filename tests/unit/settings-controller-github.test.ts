import { getGithubPathConfig } from '@services/sync/github/settings-store';
import { MARKDOWN_PATH_FIELDS } from '@services/sync/shared/markdown-attachment-path';
import { act, createElement, useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FEISHU_MESSAGE_TYPES,
  GITHUB_MESSAGE_TYPES,
  NOTION_MESSAGE_TYPES,
} from '@services/protocols/message-contracts';
import { GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY } from '@services/sync/auto-sync/auto-sync-keys';
import { GITHUB_AUTH_STATE_KEY } from '@services/sync/github/auth/auth-store';
import { useSettingsSceneController } from '@viewmodels/settings/useSettingsSceneController';

const runtimeMocks = vi.hoisted(() => ({ send: vi.fn() }));
const storageMocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
  onChanged: vi.fn(),
}));
const gateMocks = vi.hoisted(() => ({
  setSyncProviderEnabled: vi.fn(),
  syncProviderEnabledStorageKey: vi.fn((id: string) => `webclipper_sync_provider_${id}_enabled`),
}));
const autoSyncMocks = vi.hoisted(() => ({
  setAutoSyncEnabled: vi.fn(),
}));

vi.mock('@services/shared/runtime', () => ({ send: runtimeMocks.send }));
vi.mock('@services/shared/storage', () => ({
  storageGet: storageMocks.get,
  storageSet: storageMocks.set,
  storageRemove: storageMocks.remove,
  storageOnChanged: storageMocks.onChanged,
}));
vi.mock('@services/sync/sync-provider-gate', () => ({
  setSyncProviderEnabled: gateMocks.setSyncProviderEnabled,
  syncProviderEnabledStorageKey: gateMocks.syncProviderEnabledStorageKey,
}));
vi.mock('@services/sync/auto-sync/auto-sync-settings', () => ({
  autoSyncEnabledStorageKey: (id: string) => `${id}_auto_sync_enabled_v1`,
  setAutoSyncEnabled: autoSyncMocks.setAutoSyncEnabled,
}));
vi.mock('@services/integrations/anti-hotlink/anti-hotlink-settings', () => ({
  ANTI_HOTLINK_RULES_SETTINGS_STORAGE_KEY: 'anti_hotlink_rules_v1',
  getDefaultAntiHotlinkRulesForSettings: () => [],
  loadAntiHotlinkRulesForSettings: async () => [],
  resetAntiHotlinkRulesForSettings: async () => [],
  saveAntiHotlinkRulesForSettings: async () => [],
}));
vi.mock('@services/sync/feishu/settings-store', () => ({
  FEISHU_DEFAULTS: { chatFolder: 'Chats', articleFolder: 'Articles', videoFolder: 'Videos' },
  FEISHU_STORAGE_KEYS: {
    chatFolder: 'feishu_chat_folder',
    articleFolder: 'feishu_article_folder',
    videoFolder: 'feishu_video_folder',
  },
  getFeishuPathConfig: async () => ({ chatFolder: 'Chats', articleFolder: 'Articles', videoFolder: 'Videos' }),
  normalizeFeishuFolderPath: (value: unknown, fallback: string) => String(value || fallback),
  saveFeishuPathConfig: async (value: any) => value,
}));
vi.mock('@i18n', () => ({
  getCurrentLocale: () => 'en',
  getLocalePreference: () => 'system',
  saveLocalePreference: async (value: any) => value,
  t: (key: string) => key,
}));

type Snapshot = ReturnType<typeof useSettingsSceneController>;
type SettingsSection = Parameters<typeof useSettingsSceneController>[0]['activeSection'];
type ApiResponse = { ok: boolean; data: any; error: any };
type SettingsResponse = ApiResponse | Promise<ApiResponse> | (() => ApiResponse | Promise<ApiResponse>);
type PollResponse = ApiResponse | Promise<ApiResponse> | (() => ApiResponse | Promise<ApiResponse>);
type RepositoryResponse = ApiResponse | Promise<ApiResponse> | (() => ApiResponse | Promise<ApiResponse>);

const ACCESS_TOKEN = 'sentinel_access_token';
const REFRESH_TOKEN = 'sentinel_refresh_token';
const DEVICE_CODE = 'sentinel_device_code';
const GITHUB_PROVIDER_KEY = 'webclipper_sync_provider_github_enabled';

let latestSnapshot: Snapshot | null = null;
let root: ReactDOM.Root | null = null;
let dom: JSDOM | null = null;
let storageState: Record<string, unknown> = {};
let storageListener: ((changes: any, areaName: string) => void) | null = null;
let githubSettingsData: any;
let githubRepositoryData: any;
let startResponse: ApiResponse;
let cancelResponse: ApiResponse;
let disconnectResponse: ApiResponse;
let testConnectionResponse: ApiResponse;
let initializeRepositoryResponse: ApiResponse;
let saveSettingsResponse: ApiResponse | null;
let settingsResponses: SettingsResponse[] = [];
let pollResponses: PollResponse[] = [];
let repositoryResponses: RepositoryResponse[] = [];

const ok = (data: any): ApiResponse => ({ ok: true, data, error: null });
const fail = (message: string, extra: any = null): ApiResponse => ({
  ok: false,
  data: null,
  error: { message, extra },
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function githubSettings(auth: any, repository = 'owner/repo') {
  return {
    provider: 'github',
    settings: {
      repository,
      branch: 'main',
      ...getGithubPathConfig(),
      defaults: {
        repository: '',
        branch: '',
      },
    },
    auth,
    app: {
      verificationUrl: 'https://github.com/login/device',
      appUrl: 'https://github.com/apps/syncnos',
      installUrl: 'https://github.com/apps/syncnos/installations/new',
    },
  };
}

function readyRepositories(fullNames: string[] = ['owner/repo']) {
  return {
    status: 'ready',
    account: {
      login: 'octocat',
      avatarUrl: 'https://avatars.githubusercontent.com/u/1',
      url: 'https://github.com/octocat',
    },
    repositories: fullNames.map((fullName, index) => {
      const [owner, repo] = fullName.split('/');
      return {
        owner,
        repo,
        fullName,
        private: index % 2 === 0,
        installationId: index + 1,
        userPermissions: { push: true },
        installationContentsPermission: 'write',
        contentWriteCapable: true,
      };
    }),
    appUrl: 'https://github.com/apps/syncnos',
    installUrl: 'https://github.com/apps/syncnos/installations/new',
  };
}

function ControllerHarness({ activeSection }: { activeSection: SettingsSection }) {
  const snapshot = useSettingsSceneController({ activeSection });
  useEffect(() => {
    latestSnapshot = snapshot;
  }, [snapshot]);
  return null;
}

function setupDom() {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.com/settings',
    pretendToBeVisual: true,
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: dom.window.location });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
  root = ReactDOM.createRoot(document.getElementById('root')!);
}

function cleanupDom() {
  delete (globalThis as any).window;
  delete (globalThis as any).document;
  delete (globalThis as any).navigator;
  delete (globalThis as any).location;
  delete (globalThis as any).HTMLElement;
  delete (globalThis as any).Node;
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  dom?.window.close();
  dom = null;
}

async function flushReact() {
  await act(async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });
}

async function renderController(activeSection: SettingsSection = 'github') {
  act(() => {
    root!.render(createElement(ControllerHarness, { activeSection }));
  });
  await flushReact();
}

async function rerenderController(activeSection: SettingsSection) {
  act(() => {
    root!.render(createElement(ControllerHarness, { activeSection }));
  });
  await flushReact();
}

async function invoke(action: () => void | Promise<void>) {
  await act(async () => {
    await action();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });
}

function callCount(type: string) {
  return runtimeMocks.send.mock.calls.filter(([messageType]) => messageType === type).length;
}

function setVisibilityState(value: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
}

beforeEach(() => {
  vi.clearAllMocks();
  latestSnapshot = null;
  storageState = {};
  storageListener = null;
  githubSettingsData = githubSettings({ state: 'disconnected' });
  githubRepositoryData = readyRepositories();
  startResponse = ok({
    auth: {
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    },
  });
  cancelResponse = ok({ auth: { state: 'disconnected' } });
  disconnectResponse = ok({ provider: 'github', auth: { state: 'disconnected' }, disconnectedLocal: true });
  testConnectionResponse = ok({
    ok: true,
    target: { repository: 'owner/repo', branch: 'main', remoteKey: 'github.com/owner/repo@main', installationId: 1 },
  });
  initializeRepositoryResponse = ok({
    ok: true,
    initialized: true,
    target: { repository: 'owner/repo', branch: 'main', remoteKey: 'github.com/owner/repo@main', installationId: 1 },
  });
  saveSettingsResponse = null;
  settingsResponses = [];
  pollResponses = [];
  repositoryResponses = [];

  storageMocks.get.mockImplementation(async (keys: string[]) =>
    Object.fromEntries(keys.map((key) => [key, storageState[key]])),
  );
  storageMocks.set.mockImplementation(async (patch: Record<string, unknown>) => {
    Object.assign(storageState, patch);
  });
  storageMocks.remove.mockImplementation(async (keys: string[]) => {
    for (const key of keys) delete storageState[key];
  });
  storageMocks.onChanged.mockImplementation((listener: any) => {
    storageListener = listener;
    return () => {
      if (storageListener === listener) storageListener = null;
    };
  });
  gateMocks.setSyncProviderEnabled.mockResolvedValue(undefined);

  runtimeMocks.send.mockImplementation(async (type: string, payload: Record<string, unknown> = {}) => {
    if (type === NOTION_MESSAGE_TYPES.GET_AUTH_STATUS) return ok({ connected: false, workspaceName: '' });
    if (type === NOTION_MESSAGE_TYPES.GET_CONFIG) {
      return ok({ parentPageId: '', parentPageTitle: '', databaseIds: { chat: '', article: '', video: '' } });
    }
    if (type === FEISHU_MESSAGE_TYPES.GET_AUTH_STATUS) {
      return ok({ connected: false, pending: false, errorPresent: false });
    }
    if (type === FEISHU_MESSAGE_TYPES.GET_AUTH_CONFIG) {
      return ok({ clientId: '', clientSecretPresent: false, tokenExchangeProxyUrl: '' });
    }
    if (type === 'obsidianGetSettings') {
      return ok({
        apiBaseUrl: '',
        authHeaderName: '',
        apiKeyPresent: false,
        apiKeyMasked: '',
        chatFolder: '',
        articleFolder: '',
        videoFolder: '',
      });
    }
    if (type === 'siyuanGetSettings') {
      return ok({ apiBaseUrl: 'http://127.0.0.1:6806', apiTokenPresent: false, apiTokenMasked: '', location: null });
    }
    if (type === GITHUB_MESSAGE_TYPES.GET_SETTINGS) {
      const next = settingsResponses.shift();
      return typeof next === 'function' ? next() : (next ?? ok(githubSettingsData));
    }
    if (type === GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES) {
      const next = repositoryResponses.shift();
      if (next != null) return typeof next === 'function' ? next() : next;
      return ok(githubRepositoryData);
    }
    if (type === GITHUB_MESSAGE_TYPES.START_DEVICE_FLOW) return startResponse;
    if (type === GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW) {
      const next = pollResponses.shift();
      return typeof next === 'function' ? next() : (next ?? ok({ auth: { state: 'disconnected' } }));
    }
    if (type === GITHUB_MESSAGE_TYPES.CANCEL_DEVICE_FLOW) return cancelResponse;
    if (type === GITHUB_MESSAGE_TYPES.DISCONNECT) return disconnectResponse;
    if (type === GITHUB_MESSAGE_TYPES.SAVE_SETTINGS) {
      if (saveSettingsResponse) return saveSettingsResponse;
      const nextSettings = {
        ...githubSettingsData.settings,
        repository:
          payload.repository == null
            ? String(githubSettingsData.settings.repository || '')
            : String(payload.repository),
        branch: payload.branch == null ? String(githubSettingsData.settings.branch || '') : String(payload.branch),
        ...Object.fromEntries(
          [...MARKDOWN_PATH_FIELDS, 'groupByDomain']
            .filter((field) => payload[field] != null)
            .map((field) => [field, payload[field]]),
        ),
      };
      githubSettingsData = { ...githubSettingsData, settings: nextSettings };
      return ok({ settings: nextSettings });
    }
    if (type === GITHUB_MESSAGE_TYPES.TEST_CONNECTION) return testConnectionResponse;
    if (type === GITHUB_MESSAGE_TYPES.INITIALIZE_REPOSITORY) return initializeRepositoryResponse;
    return fail(`unexpected message: ${type}`);
  });

  setupDom();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
  }
  root = null;
  vi.useRealTimers();
  cleanupDom();
});

describe('Settings controller GitHub Device Flow', () => {
  it('resumes a pending flow after reload, never polls early, and replans from returned nextPollAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    pollResponses = [
      ok({
        auth: {
          state: 'pending',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://github.com/login/device',
          expiresAt: 60_000,
          nextPollAt: 25_000,
        },
      }),
      ok({ auth: { state: 'connected' } }),
    ];

    await renderController();

    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', nextPollAt: 15_000 });
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(0);
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(0);

    await advance(4_999);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(0);
    await advance(1);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', nextPollAt: 25_000 });

    await advance(9_999);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    const discovery = deferred<ApiResponse>();
    repositoryResponses = [discovery.promise];
    await advance(1);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(2);
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
    expect(latestSnapshot?.githubAccount).toBeNull();

    await act(async () => {
      discovery.resolve(ok(readyRepositories()));
      await discovery.promise;
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    });
    expect(latestSnapshot?.githubAccount?.login).toBe('octocat');
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/repo']);
  });

  it('reconciles a due pending flow when the settings page becomes visible again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    pollResponses = [ok({ auth: { state: 'connected' } })];
    setVisibilityState('hidden');

    await renderController();
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(0);

    setVisibilityState('visible');
    act(() => document.dispatchEvent(new window.Event('visibilitychange')));
    await flushReact();

    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
  });

  it.each(['focus', 'pageshow'] as const)('reconciles a due pending flow on window %s', async (eventType) => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    pollResponses = [
      ok({
        auth: {
          state: 'pending',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://github.com/login/device',
          expiresAt: 60_000,
          nextPollAt: 30_000,
        },
      }),
    ];

    await renderController();
    act(() => window.dispatchEvent(new window.Event(eventType)));
    await flushReact();

    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', nextPollAt: 30_000 });
  });

  it('does not poll early when lifecycle signals arrive before nextPollAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    pollResponses = [
      ok({
        auth: {
          state: 'pending',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://github.com/login/device',
          expiresAt: 60_000,
          nextPollAt: 25_000,
        },
      }),
    ];
    setVisibilityState('hidden');

    await renderController();
    setVisibilityState('visible');
    act(() => {
      document.dispatchEvent(new window.Event('visibilitychange'));
      window.dispatchEvent(new window.Event('focus'));
      window.dispatchEvent(new window.Event('pageshow'));
    });
    await flushReact();
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(0);

    await advance(4_999);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(0);
    await advance(1);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
  });

  it('coalesces reactivation signals and polls outside the global settings task queue', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    setVisibilityState('hidden');

    const blockedSettingsTask = deferred<void>();
    gateMocks.setSyncProviderEnabled.mockImplementation(() => blockedSettingsTask.promise);
    const pendingPoll = deferred<ApiResponse>();
    pollResponses = [pendingPoll.promise];

    await renderController();

    let blockedAction!: Promise<unknown>;
    act(() => {
      blockedAction = latestSnapshot!.onToggleGithubSyncEnabled(false);
    });
    await flushReact();
    expect(gateMocks.setSyncProviderEnabled).toHaveBeenCalledWith('github', false);
    expect(latestSnapshot?.busy).toBe(true);

    setVisibilityState('visible');
    act(() => {
      document.dispatchEvent(new window.Event('visibilitychange'));
      window.dispatchEvent(new window.Event('focus'));
      window.dispatchEvent(new window.Event('pageshow'));
    });
    await flushReact();

    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);

    await act(async () => {
      pendingPoll.resolve(
        ok({
          auth: {
            state: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device',
            expiresAt: 60_000,
            nextPollAt: 30_000,
          },
        }),
      );
      await pendingPoll.promise;
      blockedSettingsTask.resolve();
      await blockedAction;
    });
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', nextPollAt: 30_000 });
  });

  it('rehydrates persisted pending state after a poll error instead of retrying from stale timing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    pollResponses = [
      () => {
        githubSettingsData = githubSettings({
          state: 'pending',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://github.com/login/device',
          expiresAt: 60_000,
          nextPollAt: 30_000,
        });
        return fail('github_device_poll_failed', { code: 'github_device_poll_failed' });
      },
      ok({
        auth: {
          state: 'pending',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://github.com/login/device',
          expiresAt: 60_000,
          nextPollAt: 40_000,
        },
      }),
    ];

    await renderController();
    expect(callCount(GITHUB_MESSAGE_TYPES.GET_SETTINGS)).toBe(1);

    await advance(5_000);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    expect(callCount(GITHUB_MESSAGE_TYPES.GET_SETTINGS)).toBe(2);
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', nextPollAt: 30_000 });

    await advance(14_999);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);
    await advance(1);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(2);
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', nextPollAt: 40_000 });
  });

  it('connects, cancels, and disconnects locally while preserving target settings', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    await renderController();
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });

    await invoke(() => latestSnapshot!.onGithubConnect());
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending', userCode: 'ABCD-EFGH' });
    expect(callCount(GITHUB_MESSAGE_TYPES.START_DEVICE_FLOW)).toBe(1);

    await invoke(() => latestSnapshot!.onCancelGithubDeviceFlow());
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });
    expect(callCount(GITHUB_MESSAGE_TYPES.CANCEL_DEVICE_FLOW)).toBe(1);

    githubSettingsData = githubSettings({ state: 'connected' });
    await invoke(() => latestSnapshot!.onGithubConnect());
    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    const repositoryBeforeDisconnect = latestSnapshot?.githubRepository;
    await invoke(() => latestSnapshot!.onDisconnectGithub());
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });
    expect(latestSnapshot?.githubRepository).toBe(repositoryBeforeDisconnect);
    expect(latestSnapshot?.githubAccount).toBeNull();
    expect(latestSnapshot?.githubRepositories).toEqual([]);
    expect(callCount(GITHUB_MESSAGE_TYPES.DISCONNECT)).toBe(1);
  });

  it('does not discover GitHub repositories outside the GitHub settings section and loads once on entry', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });

    await renderController('general');
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(0);

    await rerenderController('github');
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/repo']);

    await rerenderController('github');
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
    await rerenderController('general');
    await rerenderController('github');
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
  });

  it('finishes base hydration and unrelated settings actions while automatic GitHub discovery is pending', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    const discovery = deferred<ApiResponse>();
    repositoryResponses = [discovery.promise];

    await renderController('github');

    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
    expect(latestSnapshot?.busy).toBe(false);
    expect(latestSnapshot?.error).toBeNull();

    await invoke(() => latestSnapshot!.onToggleGithubSyncEnabled(false));
    expect(gateMocks.setSyncProviderEnabled).toHaveBeenCalledWith('github', false);
    expect(latestSnapshot?.githubSyncEnabled).toBe(false);

    await act(async () => {
      discovery.resolve(ok(readyRepositories(['owner/deferred'])));
      await discovery.promise;
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    });
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/deferred']);
  });

  it('does not loop automatic discovery after an ordinary failure and retries only on explicit refresh', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    repositoryResponses = [fail('github_repository_list_failed')];

    await renderController('github');
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
    expect(latestSnapshot?.error).toBeNull();
    await flushReact();
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);

    repositoryResponses = [ok(readyRepositories(['owner/retry']))];
    await invoke(() => latestSnapshot!.onRefreshGithubRepositories());
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(2);
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/retry']);
  });

  it('treats an unknown discovery status as a scoped failure instead of auto-retrying forever', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    repositoryResponses = [ok({ ...readyRepositories(), status: 'unexpected_status' })];

    await renderController('github');
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
    expect(latestSnapshot?.githubRepositories).toEqual([]);
    expect(latestSnapshot?.error).toBeNull();

    await flushReact();
    expect(callCount(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES)).toBe(1);
  });

  it('preserves the previous successful catalog when the current manual refresh fails', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories(['owner/previous']);
    await renderController();
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/previous']);

    repositoryResponses = [fail('github_repository_list_failed')];
    await invoke(() => latestSnapshot!.onRefreshGithubRepositories());

    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/previous']);
    expect(latestSnapshot?.error).toBeNull();
  });

  it('keeps manual repository refresh outside global busy and the settings task queue', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    await renderController();

    const refresh = deferred<ApiResponse>();
    repositoryResponses = [refresh.promise];
    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = latestSnapshot!.onRefreshGithubRepositories();
    });
    await flushReact();

    expect(latestSnapshot?.busy).toBe(false);
    await invoke(() => latestSnapshot!.onToggleGithubSyncEnabled(false));
    expect(gateMocks.setSyncProviderEnabled).toHaveBeenCalledWith('github', false);
    expect(latestSnapshot?.githubSyncEnabled).toBe(false);

    await act(async () => {
      refresh.resolve(ok(readyRepositories(['owner/refreshed'])));
      await refreshPromise;
    });
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/refreshed']);
  });

  it('keeps only the latest overlapping repository discovery result and ignores stale errors', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    await renderController();

    const first = deferred<ApiResponse>();
    const second = deferred<ApiResponse>();
    repositoryResponses = [first.promise, second.promise];
    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    act(() => {
      firstPromise = latestSnapshot!.onRefreshGithubRepositories();
      secondPromise = latestSnapshot!.onRefreshGithubRepositories();
    });
    await flushReact();

    await act(async () => {
      second.resolve(ok(readyRepositories(['owner/latest'])));
      await secondPromise;
    });
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/latest']);

    await act(async () => {
      first.resolve(fail('github_repository_list_failed'));
      await firstPromise;
    });
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/latest']);
    expect(latestSnapshot?.error).toBeNull();
  });

  it('invalidates a pending repository discovery when the controller unmounts', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    await renderController();

    const refresh = deferred<ApiResponse>();
    repositoryResponses = [refresh.promise];
    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = latestSnapshot!.onRefreshGithubRepositories();
    });
    await flushReact();

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    root = null;

    await act(async () => {
      refresh.resolve(ok(readyRepositories(['owner/late-after-unmount'])));
      await refreshPromise;
    });

    const errors = consoleError.mock.calls.flat().map(String).join(' ');
    expect(errors.toLowerCase()).not.toContain('unmounted');
    consoleError.mockRestore();
  });

  it('invalidates pending repository discovery when GitHub disconnects', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    await renderController();

    const refresh = deferred<ApiResponse>();
    repositoryResponses = [refresh.promise];
    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = latestSnapshot!.onRefreshGithubRepositories();
    });
    await flushReact();

    await invoke(() => latestSnapshot!.onDisconnectGithub());
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });
    expect(latestSnapshot?.githubAccount).toBeNull();
    expect(latestSnapshot?.githubRepositories).toEqual([]);

    await act(async () => {
      refresh.resolve(ok(readyRepositories(['owner/stale'])));
      await refreshPromise;
    });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });
    expect(latestSnapshot?.githubAccount).toBeNull();
    expect(latestSnapshot?.githubRepositories).toEqual([]);
  });

  it('fails closed on current repository auth failure but ignores stale auth failure', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    await renderController();

    repositoryResponses = [fail('github_auth_required')];
    await invoke(() => latestSnapshot!.onRefreshGithubRepositories());
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });
    expect(latestSnapshot?.githubRepositories).toEqual([]);

    githubSettingsData = githubSettings({ state: 'connected' });
    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    const stale = deferred<ApiResponse>();
    const latest = deferred<ApiResponse>();
    repositoryResponses = [stale.promise, latest.promise];
    let stalePromise!: Promise<void>;
    let latestPromise!: Promise<void>;
    act(() => {
      stalePromise = latestSnapshot!.onRefreshGithubRepositories();
      latestPromise = latestSnapshot!.onRefreshGithubRepositories();
    });
    await flushReact();

    await act(async () => {
      latest.resolve(ok(readyRepositories(['owner/current'])));
      await latestPromise;
    });
    await act(async () => {
      stale.resolve(fail('github_auth_required'));
      await stalePromise;
    });

    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/current']);
  });

  it('keeps a lost stored repository visible and never silently selects or accepts an unauthorized replacement', async () => {
    githubSettingsData = githubSettings({ state: 'connected' }, 'owner/lost');
    githubRepositoryData = readyRepositories(['owner/other']);

    await renderController();

    expect(latestSnapshot?.githubRepository).toBe('owner/lost');
    expect(latestSnapshot?.githubTargetUnavailable).toBe(true);
    expect(latestSnapshot?.githubRepositories.map((item) => item.fullName)).toEqual(['owner/other']);

    await invoke(() => latestSnapshot!.onChangeGithubRepository('owner/not-authorized'));
    expect(latestSnapshot?.githubRepository).toBe('owner/lost');

    githubRepositoryData = readyRepositories(['owner/other', 'owner/read-only']);
    githubRepositoryData.repositories[1].contentWriteCapable = false;
    await invoke(() => latestSnapshot!.onRefreshGithubRepositories());
    await invoke(() => latestSnapshot!.onChangeGithubRepository('owner/read-only'));
    expect(latestSnapshot?.githubRepository).toBe('owner/lost');

    await invoke(() => latestSnapshot!.onChangeGithubRepository('owner/other'));
    expect(latestSnapshot?.githubRepository).toBe('owner/other');
    expect(latestSnapshot?.githubTargetUnavailable).toBe(false);

    githubRepositoryData = {
      status: 'github_app_not_installed',
      account: { login: 'octocat', avatarUrl: '', url: 'https://github.com/octocat' },
      repositories: [],
      appUrl: 'https://github.com/apps/syncnos',
      installUrl: 'https://github.com/apps/syncnos/installations/new',
    };
    await invoke(() => latestSnapshot!.onRefreshGithubRepositories());
    expect(latestSnapshot?.githubRepositoryStatus).toBe('github_app_not_installed');
    expect(latestSnapshot?.githubRepository).toBe('owner/other');
    expect(latestSnapshot?.githubTargetUnavailable).toBe(true);
  });

  it('treats a stored read-only repository as unavailable instead of a valid sync target', async () => {
    githubSettingsData = githubSettings({ state: 'connected' }, 'owner/read-only');
    githubRepositoryData = readyRepositories(['owner/read-only']);
    githubRepositoryData.repositories[0].contentWriteCapable = false;

    await renderController();

    expect(latestSnapshot?.githubRepository).toBe('owner/read-only');
    expect(latestSnapshot?.githubRepositories).toEqual([
      expect.objectContaining({ fullName: 'owner/read-only', contentWriteCapable: false }),
    ]);
    expect(latestSnapshot?.githubTargetUnavailable).toBe(true);
  });

  it('auto-saves repository and branch, tests the target, and emits provider/auto-sync storage changes', async () => {
    storageState[GITHUB_PROVIDER_KEY] = false;
    storageState[GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY] = false;
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories(['owner/repo', 'owner/other']);
    await renderController();

    expect(latestSnapshot?.githubSyncEnabled).toBe(false);
    expect(latestSnapshot?.githubAutoSyncEnabled).toBe(false);

    await invoke(() => latestSnapshot!.onToggleGithubSyncEnabled(true));
    expect(gateMocks.setSyncProviderEnabled).toHaveBeenCalledWith('github', true);
    expect(latestSnapshot?.githubSyncEnabled).toBe(true);

    await invoke(() => latestSnapshot!.onToggleGithubAutoSyncEnabled(true));
    expect(autoSyncMocks.setAutoSyncEnabled).toHaveBeenCalledWith('github', true);
    expect(latestSnapshot?.githubAutoSyncEnabled).toBe(true);

    await invoke(() => latestSnapshot!.onChangeGithubRepository('owner/other'));
    expect(
      runtimeMocks.send.mock.calls.filter(([type]) => type === GITHUB_MESSAGE_TYPES.SAVE_SETTINGS).at(-1)?.[1],
    ).toEqual({
      repository: 'owner/other',
    });
    expect(latestSnapshot?.githubRepository).toBe('owner/other');

    act(() => latestSnapshot?.onChangeGithubBranch('release/v1'));
    await flushReact();
    await invoke(() => latestSnapshot!.onSaveGithubBranch());
    expect(
      runtimeMocks.send.mock.calls.filter(([type]) => type === GITHUB_MESSAGE_TYPES.SAVE_SETTINGS).at(-1)?.[1],
    ).toEqual({
      branch: 'release/v1',
    });
    expect(latestSnapshot?.githubBranch).toBe('release/v1');
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    testConnectionResponse = ok({
      ok: true,
      target: {
        repository: 'owner/other',
        branch: 'release/v1',
        remoteKey: 'github.com/owner/other@release/v1',
        installationId: 2,
        accessToken: ACCESS_TOKEN,
      },
    });
    await invoke(() => latestSnapshot!.onTestGithubConnection());
    expect(latestSnapshot?.githubConnectionTest).toEqual({
      status: 'success',
      target: {
        repository: 'owner/other',
        branch: 'release/v1',
        remoteKey: 'github.com/owner/other@release/v1',
        installationId: 2,
      },
    });

    act(() => {
      storageListener?.({ [GITHUB_PROVIDER_KEY]: { oldValue: false, newValue: false } }, 'local');
      storageListener?.({ [GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY]: { oldValue: true, newValue: false } }, 'local');
    });
    expect(latestSnapshot?.githubSyncEnabled).toBe(false);
    expect(latestSnapshot?.githubAutoSyncEnabled).toBe(false);
  });

  it('turns an empty-repository preflight into an explicit initialize action and clears the expected error banner', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories();
    testConnectionResponse = fail('github_repository_uninitialized', { code: 'github_repository_uninitialized' });
    await renderController();

    await invoke(() => latestSnapshot!.onTestGithubConnection());
    expect(latestSnapshot?.githubConnectionTest).toEqual({ status: 'uninitialized' });
    expect(latestSnapshot?.error).toBeNull();

    await invoke(() => latestSnapshot!.onInitializeGithubRepository());
    expect(callCount(GITHUB_MESSAGE_TYPES.INITIALIZE_REPOSITORY)).toBe(1);
    expect(latestSnapshot?.githubConnectionTest).toEqual({
      status: 'success',
      target: {
        repository: 'owner/repo',
        branch: 'main',
        remoteKey: 'github.com/owner/repo@main',
        installationId: 1,
      },
    });
    expect(latestSnapshot?.error).toBeNull();
  });

  it('persists an individual GitHub path and restores a rejected path draft', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories();
    await renderController();
    act(() => latestSnapshot?.onChangeGithubPath('chatFolder', 'Notes/AI chats'));
    await flushReact();
    await invoke(() => latestSnapshot!.onSaveGithubPath('chatFolder'));
    expect(latestSnapshot?.githubPaths.chatFolder).toBe('Notes/AI chats');
    expect(githubSettingsData.settings.chatFolder).toBe('Notes/AI chats');
    act(() => latestSnapshot?.onChangeGithubPath('chatAttachmentFolder', '../outside'));
    await flushReact();
    saveSettingsResponse = fail('github_settings_invalid:chatAttachmentFolder', { code: 'github_settings_invalid' });
    await invoke(() => latestSnapshot!.onSaveGithubPath('chatAttachmentFolder'));
    expect(latestSnapshot?.githubPaths.chatAttachmentFolder).toBe('.');
    expect(latestSnapshot?.githubPaths.chatFolder).toBe('Notes/AI chats');
    expect(latestSnapshot?.error).toBe('github_settings_invalid:chatAttachmentFolder');
  });

  it('saves the GitHub domain grouping toggle without rewriting directory drafts', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories();
    await renderController();
    expect(latestSnapshot?.githubPaths.groupByDomain).toBe(false);
    act(() => latestSnapshot?.onChangeGithubPath('chatFolder', 'Draft'));
    await flushReact();
    await invoke(() => latestSnapshot!.onToggleGithubDomainGrouping(true));
    expect(latestSnapshot?.githubPaths).toMatchObject({ groupByDomain: true, chatFolder: 'Draft' });
    expect(githubSettingsData.settings.groupByDomain).toBe(true);
    expect(
      runtimeMocks.send.mock.calls.filter(([type]) => type === GITHUB_MESSAGE_TYPES.SAVE_SETTINGS).at(-1)?.[1],
    ).toEqual({ groupByDomain: true });
    saveSettingsResponse = fail('github_settings_save_failed');
    await invoke(() => latestSnapshot!.onToggleGithubDomainGrouping(false));
    expect(latestSnapshot?.githubPaths.groupByDomain).toBe(true);
  });

  it('reverts a rejected branch draft to the persisted target before later target actions can run', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories();
    await renderController();

    await invoke(() => latestSnapshot!.onTestGithubConnection());
    expect(latestSnapshot?.githubConnectionTest.status).toBe('success');

    act(() => latestSnapshot?.onChangeGithubBranch('../main'));
    await flushReact();
    expect(latestSnapshot?.githubConnectionTest).toEqual({ status: 'idle' });
    saveSettingsResponse = fail('github_settings_invalid:branch', { code: 'github_settings_invalid' });

    await invoke(() => latestSnapshot!.onSaveGithubBranch());

    const saveCalls = runtimeMocks.send.mock.calls.filter(([type]) => type === GITHUB_MESSAGE_TYPES.SAVE_SETTINGS);
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]?.[1]).toEqual({ branch: '../main' });
    expect(latestSnapshot?.error).toBe('github_settings_invalid:branch');
    expect(latestSnapshot?.githubBranch).toBe('main');
    expect(latestSnapshot?.githubConnectionTest).toEqual({ status: 'idle' });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
    expect(githubSettingsData.settings.branch).toBe('main');

    await invoke(() => latestSnapshot!.onTestGithubConnection());
    expect(latestSnapshot?.githubConnectionTest).toEqual({
      status: 'success',
      target: {
        repository: 'owner/repo',
        branch: 'main',
        remoteKey: 'github.com/owner/repo@main',
        installationId: 1,
      },
    });
  });

  it('invalidates a successful connection test when repository access is refreshed', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories();
    await renderController();

    await invoke(() => latestSnapshot!.onTestGithubConnection());
    expect(latestSnapshot?.githubConnectionTest.status).toBe('success');

    githubRepositoryData = {
      status: 'github_no_accessible_repositories',
      account: { login: 'octocat', avatarUrl: '', url: 'https://github.com/octocat' },
      repositories: [],
      appUrl: 'https://github.com/apps/syncnos',
      installUrl: 'https://github.com/apps/syncnos/installations/new',
    };
    await invoke(() => latestSnapshot!.onRefreshGithubRepositories());

    expect(latestSnapshot?.githubConnectionTest).toEqual({ status: 'idle' });
    expect(latestSnapshot?.githubTargetUnavailable).toBe(true);
  });

  it('does not let stale poll-error recovery overwrite a newer GitHub auth wake', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    await renderController();

    const staleRecovery = deferred<ApiResponse>();
    const latestWake = deferred<ApiResponse>();
    settingsResponses = [staleRecovery.promise, latestWake.promise];
    pollResponses = [fail('github_device_poll_failed', { code: 'github_device_poll_failed' })];

    await advance(5_000);
    expect(callCount(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW)).toBe(1);

    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();

    await act(async () => {
      latestWake.resolve(ok(githubSettings({ state: 'connected' })));
      await latestWake.promise;
    });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    await act(async () => {
      staleRecovery.resolve(
        ok(
          githubSettings({
            state: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device',
            expiresAt: 60_000,
            nextPollAt: 30_000,
          }),
        ),
      );
      await staleRecovery.promise;
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    });

    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
  });

  it('does not let stale initial GitHub hydration overwrite a newer auth wake', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const staleHydration = deferred<ApiResponse>();
    const latestWake = deferred<ApiResponse>();
    settingsResponses = [staleHydration.promise, latestWake.promise];

    await renderController();
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });

    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();

    await act(async () => {
      latestWake.resolve(ok(githubSettings({ state: 'connected' })));
      await latestWake.promise;
    });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    await act(async () => {
      staleHydration.resolve(
        ok(
          githubSettings({
            state: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device',
            expiresAt: 60_000,
            nextPollAt: 30_000,
          }),
        ),
      );
      await staleHydration.promise;
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    });

    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
  });

  it('keeps the latest auth snapshot when overlapping GitHub storage wakes resolve out of order', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    await renderController();
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending' });

    const stale = deferred<ApiResponse>();
    const latest = deferred<ApiResponse>();
    settingsResponses = [stale.promise, latest.promise];

    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();

    await act(async () => {
      latest.resolve(ok(githubSettings({ state: 'connected' })));
      await latest.promise;
    });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    await act(async () => {
      stale.resolve(
        ok(
          githubSettings({
            state: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device',
            expiresAt: 60_000,
            nextPollAt: 30_000,
          }),
        ),
      );
      await stale.promise;
    });

    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
  });

  it('keeps an older successful auth snapshot when a newer overlapping wake fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    await renderController();

    const olderSuccess = deferred<ApiResponse>();
    const newerFailure = deferred<ApiResponse>();
    settingsResponses = [olderSuccess.promise, newerFailure.promise];
    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();

    await act(async () => {
      newerFailure.resolve(fail('github_settings_load_failed'));
      await newerFailure.promise;
    });
    expect(latestSnapshot?.githubAuth).toMatchObject({ state: 'pending' });

    await act(async () => {
      olderSuccess.resolve(ok(githubSettings({ state: 'connected' })));
      await olderSuccess.promise;
    });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
  });

  it('does not let a stale storage snapshot overwrite a later successful Device Flow poll', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    githubSettingsData = githubSettings({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://github.com/login/device',
      expiresAt: 60_000,
      nextPollAt: 15_000,
    });
    await renderController();

    const staleWake = deferred<ApiResponse>();
    settingsResponses = [staleWake.promise];
    act(() => {
      storageListener?.({ [GITHUB_AUTH_STATE_KEY]: { oldValue: {}, newValue: {} } }, 'local');
    });
    await flushReact();

    pollResponses = [ok({ auth: { state: 'connected' } })];
    await advance(5_000);
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });

    await act(async () => {
      staleWake.resolve(
        ok(
          githubSettings({
            state: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device',
            expiresAt: 60_000,
            nextPollAt: 30_000,
          }),
        ),
      );
      await staleWake.promise;
    });
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
  });

  it('rehydrates a safe disconnected auth summary when GitHub secret storage changes externally', async () => {
    githubSettingsData = githubSettings({ state: 'connected' });
    githubRepositoryData = readyRepositories();
    await renderController();
    await invoke(() => latestSnapshot!.onTestGithubConnection());
    expect(latestSnapshot?.githubConnectionTest.status).toBe('success');

    const settingsReadsBefore = callCount(GITHUB_MESSAGE_TYPES.GET_SETTINGS);
    githubSettingsData = githubSettings({ state: 'disconnected' });
    act(() => {
      storageListener?.(
        {
          [GITHUB_AUTH_STATE_KEY]: {
            oldValue: {
              state: 'connected',
              token: { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN },
            },
            newValue: { state: 'disconnected', deviceCode: DEVICE_CODE },
          },
        },
        'local',
      );
    });
    await flushReact();

    expect(callCount(GITHUB_MESSAGE_TYPES.GET_SETTINGS)).toBe(settingsReadsBefore + 1);
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'disconnected' });
    expect(latestSnapshot?.githubAccount).toBeNull();
    expect(latestSnapshot?.githubRepositories).toEqual([]);
    expect(latestSnapshot?.githubConnectionTest).toEqual({ status: 'idle' });
    const serialized = JSON.stringify(latestSnapshot);
    expect(serialized).not.toContain(ACCESS_TOKEN);
    expect(serialized).not.toContain(REFRESH_TOKEN);
    expect(serialized).not.toContain(DEVICE_CODE);
  });

  it('never hydrates access, refresh, or device secrets into controller state', async () => {
    githubSettingsData = {
      ...githubSettings(
        {
          state: 'connected',
          accessToken: ACCESS_TOKEN,
          refreshToken: REFRESH_TOKEN,
          deviceCode: DEVICE_CODE,
        },
        'owner/repo',
      ),
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      deviceCode: DEVICE_CODE,
    };
    githubSettingsData.settings = { ...githubSettingsData.settings, accessToken: ACCESS_TOKEN };
    githubRepositoryData = {
      ...readyRepositories(),
      account: { ...readyRepositories().account, refreshToken: REFRESH_TOKEN },
      repositories: readyRepositories().repositories.map((repository) => ({
        ...repository,
        deviceCode: DEVICE_CODE,
        accessToken: ACCESS_TOKEN,
      })),
    };

    await renderController();

    const serialized = JSON.stringify(latestSnapshot);
    expect(serialized).not.toContain(ACCESS_TOKEN);
    expect(serialized).not.toContain(REFRESH_TOKEN);
    expect(serialized).not.toContain(DEVICE_CODE);
    expect(latestSnapshot?.githubAuth).toEqual({ state: 'connected' });
    expect(latestSnapshot?.githubAccount).toEqual({
      login: 'octocat',
      avatarUrl: 'https://avatars.githubusercontent.com/u/1',
      url: 'https://github.com/octocat',
    });
  });
});
