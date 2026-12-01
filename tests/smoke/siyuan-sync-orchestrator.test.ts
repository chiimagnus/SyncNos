import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackgroundRouter } from '../../src/platform/messaging/background-router';
import { registerSiyuanSettingsHandlers } from '@services/sync/siyuan/settings-background-handlers';
import { registerSyncHandlers } from '@services/sync/background-handlers';
import { saveSiyuanSettings } from '@services/sync/siyuan/settings-store';
import {
  SIYUAN_SYNC_KEY_ATTR,
  resetSiyuanSessionDocCacheForTest,
  searchDocs,
  syncConversations,
  testConnection,
} from '@services/sync/siyuan/siyuan-sync-orchestrator';

const backgroundStorageMocks = vi.hoisted(() => ({
  getConversationById: vi.fn(),
  getMessagesByConversationId: vi.fn(),
  getArticleCommentsByConversationId: vi.fn(),
  attachOrphanArticleCommentsToConversation: vi.fn(),
}));
const imageCacheMocks = vi.hoisted(() => ({ getImageCacheAssetsByIds: vi.fn() }));
const chatgptImageMocks = vi.hoisted(() => ({ downloadChatgptImagesForStoredConversation: vi.fn() }));

vi.mock('@services/conversations/background/storage', () => ({
  backgroundStorage: backgroundStorageMocks,
}));
vi.mock('@services/conversations/data/image-cache-read', () => imageCacheMocks);
vi.mock('@services/integrations/chatgpt/conversation-image-assets', () => chatgptImageMocks);

function setupChromeStorage({ failSyncJobWrites = false }: { failSyncJobWrites?: boolean } = {}) {
  const store: Record<string, unknown> = {};
  const syncJobSetPayloads: unknown[] = [];
  // @ts-expect-error test global
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(keys: any, cb: (res: Record<string, unknown>) => void) {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {});
          const out: Record<string, unknown> = {};
          for (const key of list) out[key] = Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
          cb(out);
        },
        set(payload: Record<string, unknown>, cb: () => void) {
          if (Object.prototype.hasOwnProperty.call(payload || {}, 'siyuan_sync_job_v2')) {
            syncJobSetPayloads.push((payload as any).siyuan_sync_job_v2);
            if (failSyncJobWrites) {
              globalThis.chrome.runtime.lastError = { message: 'forced sync job write failure' };
              cb && cb();
              globalThis.chrome.runtime.lastError = null;
              return;
            }
          }
          for (const [key, value] of Object.entries(payload || {})) store[key] = value;
          cb && cb();
        },
        remove(keys: string | string[], cb: () => void) {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
          cb && cb();
        },
      },
    },
  };
  return { store, syncJobSetPayloads };
}

describe('siyuan sync orchestrator and router handlers', () => {
  beforeEach(() => {
    resetSiyuanSessionDocCacheForTest();
    backgroundStorageMocks.getConversationById.mockReset();
    backgroundStorageMocks.getMessagesByConversationId.mockReset();
    backgroundStorageMocks.getArticleCommentsByConversationId.mockReset();
    backgroundStorageMocks.attachOrphanArticleCommentsToConversation.mockReset();
    imageCacheMocks.getImageCacheAssetsByIds.mockReset();
    chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockReset();
    chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([]);
    vi.restoreAllMocks();
  });

  it('refuses remote writes when durable running job claim fails', async () => {
    setupChromeStorage({ failSyncJobWrites: true });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(syncConversations({ conversationIds: [1], instanceId: 'inst-1' })).rejects.toMatchObject({
      code: 'siyuan_sync_job_persist_failed',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('creates a new SiYuan document with uploaded assets, then updates in place preserving user custom attributes', async () => {
    setupChromeStorage();
    await saveSiyuanSettings({
      apiBaseUrl: 'http://127.0.0.1:6806',
      apiToken: 'tok_abc',
      location: {
        notebookId: '20210817205410-2kvfpfn',
        notebookName: 'Notes',
        parentPath: '/20220101000000-parent1.sy',
        parentHPath: '/Clips',
      },
    });

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 11,
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'conv-11',
      title: 'A/B Test Chat',
      url: 'https://chatgpt.com/c/conv-11',
      lastActivityAt: 1700000000000,
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      {
        id: 1,
        role: 'user',
        contentMarkdown: 'Look at ![diagram](syncnos-asset://42)',
      },
    ]);
    imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
      new Map([[42, { blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), contentType: 'image/png' }]]),
    );

    const apiCalls: Array<{ route: string; body: any }> = [];
    let sqlFoundDocId = '';
    let docAttrs: Record<string, string> = {
      id: '20261201120000-doc0001',
      'custom-user-tag': 'keep-me',
      alias: 'my-alias',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
      const route = new URL(String(input)).pathname;
      const parsedBody =
        init?.body instanceof FormData ? { path: init.body.get('path') } : JSON.parse(String(init?.body || '{}'));
      apiCalls.push({ route, body: parsedBody });

      if (route === '/api/query/sql') {
        return new Response(JSON.stringify({ code: 0, msg: '', data: sqlFoundDocId ? [{ id: sqlFoundDocId }] : [] }), {
          status: 200,
        });
      }
      if (route === '/api/file/putFile') {
        return new Response(JSON.stringify({ code: 0, msg: '', data: null }), { status: 200 });
      }
      if (route === '/api/filetree/getHPathByPath') {
        return new Response(JSON.stringify({ code: 0, msg: '', data: '/RenamedClips' }), { status: 200 });
      }
      if (route === '/api/filetree/createDocWithMd') {
        sqlFoundDocId = '20261201120000-doc0001';
        return new Response(JSON.stringify({ code: 0, msg: '', data: '20261201120000-doc0001' }), { status: 200 });
      }
      if (route === '/api/attr/getBlockAttrs') {
        return new Response(JSON.stringify({ code: 0, msg: '', data: docAttrs }), { status: 200 });
      }
      if (route === '/api/block/updateBlock') {
        return new Response(JSON.stringify({ code: 0, msg: '', data: null }), { status: 200 });
      }
      if (route === '/api/attr/setBlockAttrs') {
        docAttrs = { ...docAttrs, ...(parsedBody.attrs || {}) };
        return new Response(JSON.stringify({ code: 0, msg: '', data: null }), { status: 200 });
      }
      throw new Error(`unexpected route: ${route}`);
    });

    const first = await syncConversations({ conversationIds: [11], instanceId: 'inst-1' });
    expect(first).toMatchObject({ okCount: 1, failCount: 0 });
    expect(first.results[0]).toMatchObject({ conversationId: 11, ok: true, mode: 'created', appended: 1 });

    const createCall = apiCalls.find((call) => call.route === '/api/filetree/createDocWithMd');
    expect(createCall?.body.notebook).toBe('20210817205410-2kvfpfn');
    expect(createCall?.body.path).toBe('/RenamedClips/A／B Test Chat');
    expect(createCall?.body.markdown).not.toMatch(/^---\n/);
    expect(createCall?.body.markdown).toContain('assets/syncnos/syncnos-');

    const firstAttrCall = apiCalls.find((call) => call.route === '/api/attr/setBlockAttrs');
    expect(firstAttrCall?.body).toMatchObject({
      id: '20261201120000-doc0001',
      attrs: {
        [SIYUAN_SYNC_KEY_ATTR]: 'chatgpt:conv-11',
        'custom-syncnos-source': 'chatgpt',
        'custom-syncnos-url': 'https://chatgpt.com/c/conv-11',
      },
    });

    // Change save location and conversation title; re-sync must update existing doc in place without moving or renaming.
    await saveSiyuanSettings({
      location: {
        notebookId: '20230909112233-otherbx',
        notebookName: 'Other',
        parentPath: '/',
        parentHPath: '/',
      },
    });
    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 11,
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'conv-11',
      title: 'Changed Title',
      url: 'https://chatgpt.com/c/conv-11',
      lastActivityAt: 1700000100000,
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { id: 1, role: 'user', contentMarkdown: 'Updated content' },
      { id: 2, role: 'assistant', contentMarkdown: 'Reply' },
    ]);

    apiCalls.length = 0;
    const second = await syncConversations({ conversationIds: [11], instanceId: 'inst-1' });
    expect(second).toMatchObject({ okCount: 1, failCount: 0 });
    expect(second.results[0]).toMatchObject({ conversationId: 11, ok: true, mode: 'updated', appended: 2 });
    expect(apiCalls.some((call) => call.route === '/api/filetree/createDocWithMd')).toBe(false);

    const updateCall = apiCalls.find((call) => call.route === '/api/block/updateBlock');
    expect(updateCall?.body).toMatchObject({ id: '20261201120000-doc0001', dataType: 'markdown' });
    expect(updateCall?.body.data).toContain('Updated content');

    const secondAttrCall = apiCalls.find((call) => call.route === '/api/attr/setBlockAttrs');
    expect(secondAttrCall?.body.attrs).toMatchObject({
      'custom-user-tag': 'keep-me',
      alias: 'my-alias',
      [SIYUAN_SYNC_KEY_ATTR]: 'chatgpt:conv-11',
    });
  });

  it('wires settings and sync preflight routes on the background router', async () => {
    const { store } = setupChromeStorage();
    const router = createBackgroundRouter({
      fallback: (msg: any) => ({ ok: false, data: null, error: { message: `unknown: ${msg?.type}`, extra: null } }),
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const route = new URL(String(input)).pathname;
      if (route === '/api/notebook/lsNotebooks') {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '',
            data: { notebooks: [{ id: '20210817205410-2kvfpfn', name: 'Inbox', closed: false }] },
          }),
          { status: 200 },
        );
      }
      if (route === '/api/filetree/searchDocs') {
        return new Response(JSON.stringify({ code: 0, msg: '', data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, msg: '', data: [] }), { status: 200 });
    });

    let startedPayload: any = null;
    registerSiyuanSettingsHandlers(router as any, {
      getInstanceId: () => 'inst-router',
      testSiyuanConnection: testConnection,
      searchSiyuanDocs: searchDocs,
    });
    registerSyncHandlers(router as any, {
      getInstanceId: () => 'inst-router',
      notionSyncOrchestrator: {
        syncConversations: async () => ({}),
        getSyncJobStatus: async () => ({ job: null }),
        clearSyncJobStatus: async () => ({ job: null }),
        isRunActive: () => false,
      },
      obsidianSyncOrchestrator: {
        testConnection: async () => ({ ok: true }),
        syncConversations: async () => ({}),
        getSyncStatus: async () => ({ job: null }),
        clearSyncStatus: async () => ({ job: null }),
        isRunActive: () => false,
      },
      feishuSyncOrchestrator: {
        syncConversations: async () => ({}),
        getSyncStatus: async () => ({ job: null }),
        clearSyncStatus: async () => ({ job: null }),
        isRunActive: () => false,
      },
      githubSyncOrchestrator: {
        sync: async () => ({}),
        getSyncStatus: async () => ({ job: null }),
        clearSyncStatus: async () => ({ job: null }),
        isRunActive: () => false,
      },
      siyuanSyncOrchestrator: {
        testConnection,
        syncConversations: async (payload: any) => {
          startedPayload = payload;
          return { okCount: 1, failCount: 0, results: [] };
        },
        getSyncStatus: async () => ({ provider: 'siyuan', job: null }),
        clearSyncStatus: async () => ({ provider: 'siyuan', job: null }),
        isRunActive: () => false,
      },
    });

    // Missing save location fails preflight before starting a job.
    const missingLocationRes = await router.dispatch({ type: 'siyuanSyncConversations', conversationIds: [1] });
    expect(missingLocationRes.ok).toBe(false);
    expect(missingLocationRes.error?.extra?.code).toBe('missing_save_location');
    expect(startedPayload).toBeNull();

    // Search docs, save location, and start sync.
    const searchRes = await router.dispatch({ type: 'siyuanSearchDocs', keyword: '' });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.data?.items?.[0]).toMatchObject({ notebookId: '20210817205410-2kvfpfn', path: '/' });

    await router.dispatch({
      type: 'siyuanSaveSettings',
      notebookId: '20210817205410-2kvfpfn',
      notebookName: 'Inbox',
    });

    store['webclipper_sync_provider_siyuan_enabled'] = false;
    const disabledRes = await router.dispatch({ type: 'siyuanSyncConversations', conversationIds: [1] });
    expect(disabledRes.ok).toBe(false);
    expect(disabledRes.error?.extra?.code).toBe('sync_provider_disabled');
    delete store['webclipper_sync_provider_siyuan_enabled'];

    const syncRes = await router.dispatch({ type: 'siyuanSyncConversations', conversationIds: [1, 2] });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.data).toMatchObject({ started: true, provider: 'siyuan' });
    expect(startedPayload).toMatchObject({ conversationIds: [1, 2], instanceId: 'inst-router' });
  });
});
