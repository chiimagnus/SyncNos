import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyncJobStore } from '@services/sync/sync-job-store';

const backgroundStorageMocks = vi.hoisted(() => ({
  getConversationById: vi.fn(),
  getMessagesByConversationId: vi.fn(),
  getArticleCommentsByConversationId: vi.fn(),
  attachOrphanArticleCommentsToConversation: vi.fn(),
  recordObsidianRemoteWrite: vi.fn(),
}));
const imageCacheMocks = vi.hoisted(() => ({ getImageCacheAssetsByIds: vi.fn() }));
const chatgptImageMocks = vi.hoisted(() => ({ downloadChatgptImagesForStoredConversation: vi.fn() }));

vi.mock('@services/conversations/background/storage', () => ({
  backgroundStorage: {
    getConversationById: backgroundStorageMocks.getConversationById,
    getMessagesByConversationId: backgroundStorageMocks.getMessagesByConversationId,
    getArticleCommentsByConversationId: backgroundStorageMocks.getArticleCommentsByConversationId,
    attachOrphanArticleCommentsToConversation: backgroundStorageMocks.attachOrphanArticleCommentsToConversation,
    recordObsidianRemoteWrite: backgroundStorageMocks.recordObsidianRemoteWrite,
  },
}));
vi.mock('@services/conversations/data/image-cache-read', () => imageCacheMocks);
vi.mock('@services/integrations/chatgpt/conversation-image-assets', () => chatgptImageMocks);

async function loadModule(rel: string) {
  const mod = await import(/* @vite-ignore */ rel);
  return (mod as any).default || mod;
}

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
          for (const k of list) out[k] = Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
          cb(out);
        },
        set(payload: Record<string, unknown>, cb: () => void) {
          if (Object.prototype.hasOwnProperty.call(payload || {}, 'obsidian_sync_job_v2')) {
            syncJobSetPayloads.push((payload as any).obsidian_sync_job_v2);
            if (failSyncJobWrites) {
              globalThis.chrome.runtime.lastError = { message: 'forced sync job write failure' };
              cb && cb();
              globalThis.chrome.runtime.lastError = null;
              return;
            }
          }
          for (const [k, v] of Object.entries(payload || {})) store[k] = v;
          cb && cb();
        },
      },
    },
  };
  return { store, syncJobSetPayloads };
}

beforeEach(() => {
  backgroundStorageMocks.recordObsidianRemoteWrite.mockResolvedValue({ generation: 1 });
  chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockReset();
  chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([]);
});

describe('obsidian-sync-orchestrator', () => {
  it('ignores fractional conversation ids without creating a running job', async () => {
    const { syncJobSetPayloads } = setupChromeStorage();
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const result = await orch.syncConversations({
      conversationIds: [1.5],
      forceFullConversationIds: [1.5],
      instanceId: 'fractional',
    });

    expect(result).toMatchObject({ okCount: 0, failCount: 0, results: [] });
    expect(syncJobSetPayloads).toEqual([]);
    expect(backgroundStorageMocks.getConversationById).not.toHaveBeenCalled();
  });

  it('reports missing_api_key when api key is not configured', async () => {
    setupChromeStorage();
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const res = await orch.testConnection({ instanceId: 'x' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('missing_api_key');
  });

  it('reports auth_error when server responds authenticated=false', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    // @ts-expect-error test global
    globalThis.fetch = async () => {
      return new Response(JSON.stringify({ authenticated: false, message: 'unauthorized' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'bad' });
    const res = await orch.testConnection({ instanceId: 'x' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('auth_error');
    expect(String(res.error?.message || '')).toContain('unauthorized');
  });

  it('decides full rebuild when remote note is missing (404)', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
    await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
    await loadModule('@services/sync/shared/remote-markdown-writer.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'k1',
      title: 't',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'hi', updatedAt: Date.now() },
    ]);

    let _call = 0;
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      _call += 1;
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].mode).toBe('full_rebuild');
    expect(syncRes.results[0].ok).toBe(true);
  });

  it('writes Video notes into the Video folder with semantic description chapters and transcript body', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'video',
      source: 'video',
      conversationKey: 'video:https://example.com/watch/1',
      title: 'Video',
      url: 'https://example.com/watch/1',
      platform: 'bilibili',
      author: 'Creator',
      durationSeconds: 90,
      videoDescription: 'Description body',
      lastActivityAt: 10,
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      {
        messageKey: 'video_transcript',
        sequence: 1,
        role: 'transcript',
        contentMarkdown: '[00:01.234] hello',
        videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 30 }],
        updatedAt: 10,
      },
    ]);

    let putBody = '';
    let putUrl = '';
    // @ts-expect-error test global
    globalThis.fetch = async (url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        putUrl = String(url || '');
        putBody = String(init?.body || '');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'video' });

    expect(syncRes.results[0]).toMatchObject({ ok: true, mode: 'full_rebuild' });
    expect(decodeURIComponent(putUrl)).toContain('SyncNos-Videos');
    expect(putBody).toContain('platform: "bilibili"');
    expect(putBody).toContain('## Description\n\nDescription body');
    expect(putBody).toContain('## Chapters\n\n- [00:00 → 00:30] Intro');
    expect(putBody).toContain('## Transcript\n\n[00:01.234] hello');
    expect(putBody).not.toContain('# Conversations');
    expect(putBody).not.toContain('## 1 transcript');
  });

  it('fails before remote work when the initial running snapshot cannot be persisted', async () => {
    const { syncJobSetPayloads } = setupChromeStorage({ failSyncJobWrites: true });
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');
    const fetchMock = vi.fn(async () => {
      throw new Error('remote work must not start');
    });
    // @ts-expect-error test global
    globalThis.fetch = fetchMock;

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });

    await expect(
      orch.syncConversations({
        conversationIds: [1],
        instanceId: 'first',
        jobId: 'obsidian-accepted-job',
      }),
    ).rejects.toMatchObject({ code: 'obsidian_sync_job_persist_failed' });

    expect(syncJobSetPayloads[0]).toMatchObject({
      id: 'obsidian-accepted-job',
      provider: 'obsidian',
      status: 'running',
      totalCount: 1,
      conversationIds: [],
      perConversation: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backgroundStorageMocks.getConversationById).not.toHaveBeenCalled();
    expect(orch.isRunActive()).toBe(false);
    expect((await orch.getSyncStatus()).job).toBeNull();
  });

  it('persists separate vault-relative folders and rejects invalid updates atomically', async () => {
    const { store } = setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const defaults = await settingsStore.getObsidianSettings();
    expect([defaults.chatAttachmentFolder, defaults.articleAttachmentFolder, defaults.videoAttachmentFolder]).toEqual([
      '.',
      '.',
      '.',
    ]);

    const saved = await settingsStore.saveObsidianSettings({
      chatAttachmentFolder: './images/../photos',
      articleAttachmentFolder: 'Assets',
      videoAttachmentFolder: 'Clips',
    });
    expect([saved.chatAttachmentFolder, saved.articleAttachmentFolder, saved.videoAttachmentFolder]).toEqual([
      'photos',
      'Assets',
      'Clips',
    ]);
    expect((await settingsStore.getObsidianPathConfig()).articleAttachmentFolder).toBe('Assets');
    expect(store.obsidian_chat_attachment_folder).toBe('photos');
    expect(store.obsidian_article_attachment_folder).toBe('Assets');
    expect(store.obsidian_video_attachment_folder).toBe('Clips');

    await expect(
      settingsStore.saveObsidianSettings({
        apiBaseUrl: 'http://example.com',
        chatAttachmentFolder: 'Other',
        videoAttachmentFolder: '../outside',
      }),
    ).rejects.toThrow('escapes the storage root');
    expect(store.obsidian_api_base_url).toBeUndefined();
    expect(store.obsidian_chat_attachment_folder).toBe('photos');
  });

  it.each([
    ['chat', 'Shared assets', 'Shared assets', '../../Shared%20assets'],
    ['article', 'Shared assets', 'Shared assets', '../../Shared%20assets'],
    ['video', 'Shared assets', 'Shared assets', '../../Shared%20assets'],
    ['chat', 'Notebook/Chats/images (2026)', 'Notebook/Chats/images (2026)', 'images%20%282026%29'],
    ['article', '.', 'Notebook/Articles', ''],
  ] as const)(
    'uploads %s attachments to configured vault folder %s with valid Markdown references',
    async (kind, folder, expectedDir, expectedLink) => {
      setupChromeStorage();
      const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
      const naming = await loadModule('@services/conversations/domain/file-naming.ts');
      const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');
      const convo = {
        id: 1,
        sourceType: kind,
        source: kind === 'article' ? 'web' : 'chatgpt',
        conversationKey: `relative-attachments-${kind}`,
        title: 'Attachments',
      };
      const basename = naming.buildConversationBasename(convo);
      backgroundStorageMocks.getConversationById.mockResolvedValue(convo);
      backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
        {
          messageKey: kind === 'article' ? 'article_body' : kind === 'video' ? 'video_transcript' : 'm1',
          sequence: 1,
          contentMarkdown: '![local](syncnos-asset://7)',
          updatedAt: 1,
        },
      ]);
      imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
        new Map([
          [
            7,
            {
              id: 7,
              conversationId: 1,
              blob: new Blob([Uint8Array.from([1, 2])], { type: 'image/png' }),
              contentType: 'image/png',
            },
          ],
        ]),
      );

      const seen: Array<{ method: string; path: string; body: unknown }> = [];
      // @ts-expect-error test global
      globalThis.fetch = async (url: string, init: RequestInit) => {
        const method = String(init?.method || 'GET').toUpperCase();
        const path = decodeURIComponent(new URL(url).pathname.slice('/vault/'.length));
        seen.push({ method, path, body: init?.body });
        if (method === 'GET') return new Response('not found', { status: 404 });
        if (method === 'PUT')
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        throw new Error(`unexpected ${method}`);
      };

      const noteFolders = { chat: 'Notebook/Chats', article: 'Notebook/Articles', video: 'Notebook/Videos' };
      await settingsStore.saveObsidianSettings({
        apiKey: 'k',
        chatFolder: noteFolders.chat,
        articleFolder: noteFolders.article,
        videoFolder: noteFolders.video,
        chatAttachmentFolder: kind === 'chat' ? folder : 'Other/Chats',
        articleAttachmentFolder: kind === 'article' ? folder : 'Other/Articles',
        videoAttachmentFolder: kind === 'video' ? folder : 'Other/Videos',
      });
      const result = await orch.syncConversations({ conversationIds: [1] });
      expect(result.results[0].ok).toBe(true);
      const assetName = `${basename}-1.png`;
      const binaryPut = seen.find((call) => call.method === 'PUT' && call.body instanceof Uint8Array);
      expect(binaryPut?.path).toBe(`${expectedDir}/${assetName}`);
      expect(Array.from((binaryPut?.body as Uint8Array) || [])).toEqual([1, 2]);
      const notePut = seen.find((call) => call.method === 'PUT' && typeof call.body === 'string');
      expect(notePut?.path).toBe(`${noteFolders[kind]}/${basename}.md`);
      expect(notePut?.body).toContain(`![local](${expectedLink ? `${expectedLink}/` : ''}${assetName})`);
      expect(seen.filter((call) => call.method === 'PUT')).toHaveLength(2);
      expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['![local](syncnos-asset://7)', 'article'],
    ['![generated](chatgpt-file://file_1)', 'chat'],
    ['plain text', 'chat'],
  ])('rejects out-of-vault folder before any remote write (%s)', async (contentMarkdown, sourceType) => {
    const { store } = setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');
    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType,
      source: 'chatgpt',
      conversationKey: 'out-of-vault',
      title: 'Path traversal',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: sourceType === 'article' ? 'article_body' : 'm1', sequence: 1, contentMarkdown, updatedAt: 1 },
    ]);
    const methods: string[] = [];
    // @ts-expect-error test global
    globalThis.fetch = async (_url: string, init: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      return new Response('not found', { status: 404 });
    };
    await settingsStore.saveObsidianSettings({ apiKey: 'k' });
    store[`obsidian_${sourceType === 'article' ? 'article' : 'chat'}_attachment_folder`] = '../../outside';
    const result = await orch.syncConversations({ conversationIds: [1] });
    expect(result.results[0].ok).toBe(false);
    expect(result.results[0].error).toContain('escapes the storage root');
    expect(methods).not.toContain('PUT');
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).not.toHaveBeenCalled();
    expect(imageCacheMocks.getImageCacheAssetsByIds).not.toHaveBeenCalled();
    expect(chatgptImageMocks.downloadChatgptImagesForStoredConversation).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'updates attachment references only for owned notes (valid remote metadata: %s)',
    async (validMetadata) => {
      setupChromeStorage();
      const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
      const naming = await loadModule('@services/conversations/domain/file-naming.ts');
      const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');
      const convo = {
        id: 1,
        sourceType: 'article',
        source: 'web',
        conversationKey: 'moving-assets',
        title: 'Move assets',
      };
      const basename = naming.buildConversationBasename(convo);
      backgroundStorageMocks.getConversationById.mockResolvedValue(convo);
      backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
        { messageKey: 'article_body', sequence: 1, contentMarkdown: '![image](syncnos-asset://7)', updatedAt: 1 },
      ]);
      imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
        new Map([
          [
            7,
            {
              id: 7,
              conversationId: 1,
              blob: new Blob([Uint8Array.from([5])], { type: 'image/png' }),
              contentType: 'image/png',
            },
          ],
        ]),
      );
      const vault = new Map<string, unknown>();
      const methods: string[] = [];
      // @ts-expect-error test global
      globalThis.fetch = async (url: string, init: RequestInit) => {
        const method = String(init?.method || 'GET').toUpperCase();
        const path = decodeURIComponent(new URL(url).pathname.slice('/vault/'.length));
        methods.push(method);
        if (method === 'GET') {
          if (vault.has(path))
            return new Response(
              JSON.stringify({
                frontmatter: validMetadata
                  ? { syncnos: { schemaVersion: 1, source: convo.source, conversationKey: convo.conversationKey } }
                  : {},
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          return new Response('missing', { status: 404 });
        }
        if (method === 'PUT') {
          vault.set(path, init?.body);
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected ${method}`);
      };
      await settingsStore.saveObsidianSettings({ apiKey: 'k' });
      expect((await orch.syncConversations({ conversationIds: [1] })).okCount).toBe(1);
      expect(vault.has(`SyncNos-WebArticles/${basename}-1.png`)).toBe(true);

      await settingsStore.saveObsidianSettings({ articleAttachmentFolder: 'images' });
      const res = await orch.syncConversations({ conversationIds: [1] });
      if (!validMetadata) {
        expect(res.results[0]).toMatchObject({
          ok: false,
          error: 'Obsidian destination is not owned by this SyncNos record.',
        });
        expect(vault.has(`images/${basename}-1.png`)).toBe(false);
        expect(methods.filter((method) => method === 'PUT')).toHaveLength(2);
        return;
      }
      expect(res.okCount).toBe(1);
      expect(vault.has(`images/${basename}-1.png`)).toBe(true);
      expect(vault.has(`SyncNos-WebArticles/${basename}-1.png`)).toBe(true);
      expect(vault.get(`SyncNos-WebArticles/${basename}.md`)).toContain(`![image](../images/${basename}-1.png)`);
      expect(methods).not.toContain('DELETE');
    },
  );

  it('materializes SyncNos image refs through the shared Markdown helper without changing Obsidian naming', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const naming = await loadModule('@services/conversations/domain/file-naming.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const convo = { id: 1, sourceType: 'chat', source: 'chatgpt', conversationKey: 'k1', title: 'Image Note' };
    const noteBasename = naming.buildConversationBasename(convo);
    backgroundStorageMocks.getConversationById.mockResolvedValue(convo);
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      {
        messageKey: 'm1',
        sequence: 1,
        contentMarkdown: [
          'before',
          '`![inline](syncnos-asset://9)`',
          '```md',
          '![fenced](syncnos-asset://10)',
          '```',
          '    ![indented](syncnos-asset://11)',
          '![diagram](<syncnos-asset://7> "caption")',
          '![again](syncnos-asset://7)',
          '![photo](syncnos-asset://8)',
          '![generated](chatgpt-file://file_generated_1)',
          'after',
        ].join('\n\n'),
        updatedAt: 1,
      },
    ]);
    imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
      new Map([
        [
          7,
          {
            id: 7,
            conversationId: 1,
            url: 'https://example.com/diagram.png',
            blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
            byteSize: 3,
            contentType: 'image/png',
          },
        ],
        [
          8,
          {
            id: 8,
            conversationId: 1,
            url: 'https://example.com/photo.webp',
            blob: new Blob([new Uint8Array([4, 5])], { type: 'image/webp' }),
            byteSize: 2,
            contentType: 'image/webp',
          },
        ],
      ]),
    );
    chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([
      {
        cacheKey: 'chatgpt-file://file_generated_1',
        ok: true,
        blob: new Blob([new Uint8Array([6, 7, 8])], { type: 'image/jpeg' }),
        byteSize: 3,
        contentType: 'image/jpeg',
      },
    ]);

    const seen: Array<{ method: string; url: string; body: unknown }> = [];
    // @ts-expect-error test global
    globalThis.fetch = async (url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      seen.push({ method, url: String(url), body: init?.body });
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].ok).toBe(true);
    expect(imageCacheMocks.getImageCacheAssetsByIds).toHaveBeenCalledTimes(1);
    expect(imageCacheMocks.getImageCacheAssetsByIds).toHaveBeenCalledWith({ ids: [7, 8], conversationId: 1 });
    expect(chatgptImageMocks.downloadChatgptImagesForStoredConversation).toHaveBeenCalledWith({
      conversationId: 1,
      fileIds: ['file_generated_1'],
      concurrency: 4,
    });

    const encodedAttachmentNames = [
      encodeURIComponent(`${noteBasename}-1.png`),
      encodeURIComponent(`${noteBasename}-2.webp`),
      encodeURIComponent(`${noteBasename}-3.jpg`),
    ];
    const binaryPuts = seen.filter(
      (call) => call.method === 'PUT' && encodedAttachmentNames.some((name) => call.url.endsWith(name)),
    );
    expect(binaryPuts.map((call) => call.url.split('/').at(-1))).toEqual(encodedAttachmentNames);
    const encodedNoteName = encodeURIComponent(`${noteBasename}.md`);
    const markdownPut = seen.find((call) => call.method === 'PUT' && call.url.endsWith(encodedNoteName));
    expect(String(markdownPut?.body || '')).toContain(`![diagram](<${noteBasename}-1.png> "caption")`);
    expect(String(markdownPut?.body || '')).toContain(`![again](${noteBasename}-1.png)`);
    expect(String(markdownPut?.body || '')).toContain(`![photo](${noteBasename}-2.webp)`);
    expect(String(markdownPut?.body || '')).toContain(`![generated](${noteBasename}-3.jpg)`);
    expect(String(markdownPut?.body || '')).toContain('`![inline](syncnos-asset://9)`');
    expect(String(markdownPut?.body || '')).toContain('![fenced](syncnos-asset://10)');
    expect(String(markdownPut?.body || '')).toContain('    ![indented](syncnos-asset://11)');
    expect(String(markdownPut?.body || '')).not.toContain('![diagram](<syncnos-asset://7>');
    expect(String(markdownPut?.body || '')).not.toContain('![photo](syncnos-asset://8)');
    expect(String(markdownPut?.body || '')).not.toContain('chatgpt-file://');
  });

  it('keeps Obsidian text sync usable when remote ChatGPT images are unavailable or malformed', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'chatgpt-image-failure',
      title: 'Remote image failure',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      {
        messageKey: 'm1',
        sequence: 1,
        contentMarkdown: [
          'before',
          '![missing](chatgpt-file://file_missing_1)',
          '![malformed](chatgpt-file://bad)',
          'after',
        ].join('\n\n'),
        updatedAt: 1,
      },
    ]);
    chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([
      { cacheKey: 'chatgpt-file://file_missing_1', ok: false, reason: 'resolver' },
    ]);

    const seen: Array<{ method: string; url: string; body: unknown }> = [];
    // @ts-expect-error test global
    globalThis.fetch = async (url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      seen.push({ method, url: String(url), body: init?.body });
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });

    expect(syncRes.results[0].ok).toBe(true);
    expect(chatgptImageMocks.downloadChatgptImagesForStoredConversation).toHaveBeenCalledWith({
      conversationId: 1,
      fileIds: ['file_missing_1'],
      concurrency: 4,
    });
    const puts = seen.filter((call) => call.method === 'PUT');
    expect(puts).toHaveLength(1);
    const markdown = String(puts[0]?.body || '');
    expect(markdown.match(/\[Image unavailable\]/g)).toHaveLength(2);
    expect(markdown).not.toContain('chatgpt-file://');
    expect(markdown).toContain('before');
    expect(markdown).toContain('after');
  });

  it('keeps Obsidian text sync usable when a ChatGPT attachment upload fails', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'chatgpt-upload-failure',
      title: 'Remote upload failure',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      {
        messageKey: 'm1',
        sequence: 1,
        contentMarkdown: 'before\n\n![generated](chatgpt-file://file_generated_1)\n\nafter',
        updatedAt: 1,
      },
    ]);
    chatgptImageMocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([
      {
        cacheKey: 'chatgpt-file://file_generated_1',
        ok: true,
        blob: new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
      },
    ]);

    const markdownPuts: string[] = [];
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        if (typeof init?.body !== 'string') {
          return new Response(JSON.stringify({ message: 'attachment failed' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        markdownPuts.push(init.body);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });

    expect(syncRes.results[0].ok).toBe(true);
    expect(markdownPuts).toHaveLength(1);
    expect(markdownPuts[0]).toContain('[Image unavailable]');
    expect(markdownPuts[0]).not.toContain('chatgpt-file://');
  });

  it.each([
    ['missing asset', 'missing'],
    ['bulk read rejection', 'reject'],
  ] as const)('fails sync when an Obsidian local asset is unavailable: %s', async (_label, mode) => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: `asset-${mode}`,
      title: 'Asset failure',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: '![asset](syncnos-asset://7)', updatedAt: 1 },
    ]);
    if (mode === 'reject') imageCacheMocks.getImageCacheAssetsByIds.mockRejectedValue(new Error('idb unavailable'));
    else imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(new Map());

    let putCount = 0;
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        putCount += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });

    expect(imageCacheMocks.getImageCacheAssetsByIds).toHaveBeenCalledWith({ ids: [7], conversationId: 1 });
    expect(syncRes.results[0]).toMatchObject({ ok: false, mode: 'failed' });
    expect(putCount).toBe(0);
  });

  it.each([
    ['cross-conversation asset', '![valid](syncnos-asset://7)\n\n![cross](syncnos-asset://8)', 'cross'],
    ['malformed asset', '![valid](syncnos-asset://7)\n\n![bad](syncnos-asset://nope)', 'malformed'],
  ] as const)('preflights every internal image before any Obsidian PUT: %s', async (_label, markdown, mode) => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: `asset-preflight-${mode}`,
      title: 'Asset preflight',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: markdown, updatedAt: 1 },
    ]);
    imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
      new Map([
        [
          7,
          {
            id: 7,
            conversationId: 1,
            url: 'https://example.com/valid.png',
            blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
            byteSize: 3,
            contentType: 'image/png',
          },
        ],
      ]),
    );

    let binaryPutCount = 0;
    let notePutCount = 0;
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT' && typeof init?.body !== 'string') binaryPutCount += 1;
      else if (method === 'PUT') notePutCount += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });

    expect(syncRes.results[0]).toMatchObject({ ok: false, mode: 'failed' });
    if (mode === 'cross') {
      expect(imageCacheMocks.getImageCacheAssetsByIds).toHaveBeenCalledWith({ ids: [7, 8], conversationId: 1 });
    } else {
      expect(imageCacheMocks.getImageCacheAssetsByIds).not.toHaveBeenCalled();
    }
    expect(binaryPutCount).toBe(0);
    expect(notePutCount).toBe(0);
  });

  it('does not record generation when only attachments succeed and the main note PUT fails', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'attachment-only-failure',
      title: 'Attachment only failure',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      {
        messageKey: 'm1',
        sequence: 1,
        contentMarkdown: '![asset](syncnos-asset://7)',
        updatedAt: 1,
      },
    ]);
    imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
      new Map([
        [
          7,
          {
            id: 7,
            conversationId: 1,
            url: 'https://example.com/a.png',
            blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
            byteSize: 3,
            contentType: 'image/png',
          },
        ],
      ]),
    );

    let binaryPutCount = 0;
    let notePutCount = 0;
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT' && typeof init?.body !== 'string') {
        binaryPutCount += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        notePutCount += 1;
        return new Response(JSON.stringify({ errorCode: 50000, message: 'main put failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });

    expect(binaryPutCount).toBe(1);
    expect(notePutCount).toBe(1);
    expect(syncRes.results[0].ok).toBe(false);
    expect(syncRes.results[0].mode).toBe('failed');
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).not.toHaveBeenCalled();
  });

  it('rebuilds chat note when remote exists', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
    await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
    await loadModule('@services/sync/shared/remote-markdown-writer.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'k1',
      title: 't',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'a', updatedAt: 1 },
      { messageKey: 'm2', sequence: 2, contentMarkdown: 'b', updatedAt: 2 },
    ]);

    let putBody = '';
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            frontmatter: {
              syncnos: {
                source: 'chatgpt',
                conversationKey: 'k1',
                schemaVersion: 1,
                lastSyncedSequence: 1,
                lastSyncedMessageKey: 'm1',
              },
            },
            content: '# Conversations\n\n## 1 assistant\n\nhi\n',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PUT') {
        putBody = String(init?.body || '');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].mode).toBe('full_rebuild');
    expect(syncRes.results[0].appended).toBe(2);
    expect(syncRes.results[0].ok).toBe(true);
    expect(putBody).toContain('# Conversations');
    expect(putBody).toContain('## 02 · Assistant — a');

    const status = await orch.getSyncStatus();
    expect(status.job?.status).toBe('done');
  });

  it('keeps status reads side-effect free and reconciles orphan running state only through startup maintenance', async () => {
    setupChromeStorage();
    const jobStore = createSyncJobStore('obsidian');
    await jobStore.setJob({
      id: 'job_running',
      provider: 'obsidian',
      instanceId: 'background-old',
      status: 'running',
      startedAt: Date.now() - 4_000,
      updatedAt: Date.now() - 1_000,
      finishedAt: null,
      totalCount: 1,
      conversationIds: [],
      currentConversationId: 1,
      currentStage: 'preparing_sync',
      okCount: 0,
      failCount: 0,
      perConversation: [],
    });
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const status = await orch.getSyncStatus();
    expect(status.job?.status).toBe('running');
    expect((await jobStore.getJob())?.status).toBe('running');

    const reconciled = await orch.reconcileStartupSyncJob();
    expect(reconciled?.status).toBe('aborted');
    expect(reconciled?.abortedReason).toBe('extension reloaded');
    expect((await jobStore.getJob())?.status).toBe('aborted');
  });

  it('rebuilds article note when remote exists', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
    await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const convo = {
      id: 1,
      sourceType: 'article',
      source: 'goodlinks',
      conversationKey: 'k1',
      title: 't',
      url: 'https://example.com',
    };
    backgroundStorageMocks.getConversationById.mockResolvedValue(convo);
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'article_body', sequence: 1, contentMarkdown: 'Body', updatedAt: 1 },
    ]);
    backgroundStorageMocks.attachOrphanArticleCommentsToConversation.mockResolvedValue({ updated: 0 });
    backgroundStorageMocks.getArticleCommentsByConversationId.mockResolvedValue([
      {
        id: 1,
        parentId: null,
        conversationId: 1,
        canonicalUrl: 'https://example.com',
        quoteText: 'Quoted',
        commentText:
          'Root\n\n![Comment image](syncnos-asset://7)\n\n![Remote](https://example.com/comment.png)\n\n`![Code](syncnos-asset://8)`',
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    let putCount = 0;
    let putBody = '';
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (
        method === 'GET' &&
        decodeURIComponent(new URL(String(_url)).pathname).includes('/SyncNos-WebArticles/example.com/')
      ) {
        return new Response(null, { status: 404 });
      }
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            frontmatter: {
              syncnos: {
                source: 'goodlinks',
                conversationKey: 'k1',
                schemaVersion: 1,
                lastSyncedSequence: 1,
                lastSyncedMessageKey: 'article_body',
              },
            },
            content: 'x',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PUT') {
        putCount += 1;
        putBody = String(init?.body || '');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].ok).toBe(true);
    expect(syncRes.results[0].mode).toBe('full_rebuild');
    expect(putCount).toBe(1);
    expect(putBody).toContain('## Article');
    expect(putBody).toContain('## Comments');
    expect(putBody).toContain('  Comment image');
    expect(putBody).toContain('  [Remote](https://example.com/comment.png)');
    expect(putBody).toContain('  `![Code](syncnos-asset://8)`');
    expect(putBody).not.toContain('![Comment image](syncnos-asset://7)');
    expect(imageCacheMocks.getImageCacheAssetsByIds).not.toHaveBeenCalled();
    expect(backgroundStorageMocks.getConversationById).toHaveBeenCalledTimes(1);
  });

  it('uses refreshed article Activity in the same run when orphan attach changes canonical state', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const stale = {
      id: 1,
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article:https://example.com/activity-refresh',
      title: 'Activity refresh',
      url: 'https://example.com/activity-refresh',
      lastActivityAt: 1_000,
    };
    const refreshed = { ...stale, lastActivityAt: 5_000 };
    backgroundStorageMocks.getConversationById.mockResolvedValueOnce(stale).mockResolvedValueOnce(refreshed);
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'article_body', sequence: 1, contentMarkdown: 'Body', updatedAt: 1 },
    ]);
    backgroundStorageMocks.attachOrphanArticleCommentsToConversation.mockResolvedValue({ updated: 1 });
    backgroundStorageMocks.getArticleCommentsByConversationId.mockResolvedValue([]);

    let putBody = '';
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        putBody = String(init?.body || '');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'activity-refresh' });

    expect(syncRes.results[0]).toMatchObject({ ok: true, mode: 'full_rebuild' });
    expect(backgroundStorageMocks.getConversationById).toHaveBeenCalledTimes(2);
    expect(putBody).toContain('last_activity_at: "1970-01-01T00:00:05.000Z"');
    expect(putBody).not.toContain('last_activity_at: "1970-01-01T00:00:01.000Z"');
  });

  it('rebuilds chat note even when remote cursor mismatches', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
    await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
    await loadModule('@services/sync/shared/remote-markdown-writer.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'k1',
      title: 't',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'a', updatedAt: 1 },
      { messageKey: 'm2', sequence: 2, contentMarkdown: 'b', updatedAt: 2 },
    ]);

    // Remote syncnos cursor is stale/mismatched.
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            frontmatter: {
              syncnos: {
                source: 'chatgpt',
                conversationKey: 'k1',
                schemaVersion: 1,
                lastSyncedSequence: 1,
                lastSyncedMessageKey: 'm1',
                lastSyncedMessageUpdatedAt: 999,
              },
            },
            content: 'x',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].ok).toBe(true);
    expect(syncRes.results[0].mode).toBe('full_rebuild');
  });

  it('forces full rebuild when remote chat note uses legacy SyncNos::Messages heading', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
    await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
    await loadModule('@services/sync/shared/remote-markdown-writer.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockResolvedValue({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'k1',
      title: 't',
    });
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'a', updatedAt: 1 },
      { messageKey: 'm2', sequence: 2, contentMarkdown: 'b', updatedAt: 2 },
    ]);

    let patchCount = 0;
    let putBody = '';
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            frontmatter: {
              syncnos: {
                source: 'chatgpt',
                conversationKey: 'k1',
                schemaVersion: 1,
                lastSyncedSequence: 1,
                lastSyncedMessageKey: 'm1',
                lastSyncedMessageUpdatedAt: 1,
              },
            },
            content: '# t\n\n## SyncNos::Messages\n\n#### 1 assistant m1\n\nhi\n',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH') {
        patchCount += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        putBody = String(init?.body || '');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].ok).toBe(true);
    expect(syncRes.results[0].mode).toBe('full_rebuild');
    expect(patchCount).toBe(0);
    expect(putBody).toContain('# Conversations');
    expect(putBody).toContain('## 02 · Assistant — a');
  });

  it.each([
    ['generation persistence failure blocks old-path delete', 'record_fail'],
    ['old-path delete throw keeps generation committed', 'delete_throw'],
  ] as const)('%s', async (_label, failureMode) => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const naming = await loadModule('@services/conversations/domain/file-naming.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const convo = {
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'rename-failure',
      title: 'New Title',
    };
    const stableId10 = naming.stableConversationId10(convo);
    const oldFilename = `chatgpt-Old Title-${stableId10}.md`;
    const oldFilenameEncoded = oldFilename.replace(/ /g, '%20');
    backgroundStorageMocks.getConversationById.mockResolvedValue(convo);
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'hi', updatedAt: 1 },
    ]);
    if (failureMode === 'record_fail') {
      backgroundStorageMocks.recordObsidianRemoteWrite.mockRejectedValue(new Error('generation persist failed'));
    }

    let deleteCalls = 0;
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const url = String(_url || '');
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET' && url.endsWith('/vault/SyncNos-AIChats/')) {
        return new Response(JSON.stringify({ files: [oldFilename] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET' && url.includes(`/vault/SyncNos-AIChats/${oldFilenameEncoded}`)) {
        return new Response(
          JSON.stringify({
            frontmatter: {
              syncnos: {
                source: 'chatgpt',
                conversationKey: 'rename-failure',
                schemaVersion: 1,
                lastSyncedSequence: 1,
                lastSyncedMessageKey: 'm1',
                lastSyncedMessageUpdatedAt: 1,
              },
            },
            content: 'old',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        deleteCalls += 1;
        if (failureMode === 'delete_throw') throw new Error('forced old path delete throw');
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const result = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });

    if (failureMode === 'record_fail') {
      expect(result.results[0]).toMatchObject({ ok: false, mode: 'failed' });
      expect(String(result.results[0].error)).toContain('generation persist failed');
      expect(deleteCalls).toBe(0);
      expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledTimes(1);
    } else {
      expect(result.results[0]).toMatchObject({ ok: false, mode: 'rename_delete_failed' });
      expect(String(result.results[0].error)).toContain('forced old path delete throw');
      expect(deleteCalls).toBe(1);
      expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['.', 'Shared assets/图片'])(
    'moves domain notes in both directions and retries interrupted cleanup (%s)',
    async (attachmentFolder) => {
      setupChromeStorage();
      const settings = await loadModule('@services/sync/obsidian/settings-store.ts');
      const paths = await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
      const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');
      const metadata = await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
      const conversation = {
        id: 1,
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'domain-e2e',
        title: '中文 Test',
        url: 'https://www.chatgpt.com/c/domain-e2e',
      };
      const opts = { folderByKindId: { chat: 'Notes/AI chats' } };
      const flat = paths.buildStableNotePath(conversation, opts);
      const grouped = paths.buildStableNotePath(conversation, { ...opts, groupByDomain: true });
      const noteMeta = metadata.buildSyncnosObject({ conversation });
      const markdown = new Map<string, string>();
      const images = new Map<string, Uint8Array>();
      const ownedNotes = new Set<string>();
      const fileEvents: string[] = [];
      const unrelated = 'Notes/AI chats/unrelated.md';
      markdown.set(unrelated, 'User note');
      let failPut = false;
      let failDelete = false;
      backgroundStorageMocks.getConversationById.mockResolvedValue(conversation);
      backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
        { messageKey: 'm1', sequence: 1, role: 'assistant', contentMarkdown: 'Hello ![image](syncnos-asset://9)' },
      ]);
      imageCacheMocks.getImageCacheAssetsByIds.mockResolvedValue(
        new Map([
          [9, { blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), contentType: 'image/png' }],
        ]),
      );
      vi.stubGlobal('fetch', async (raw: string, init: RequestInit) => {
        const path = decodeURIComponent(new URL(raw).pathname).replace(/^\/vault\//, '');
        const method = String(init?.method || 'GET');
        const json = (data: unknown) =>
          new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
        if (method === 'GET') {
          if (path.endsWith('/')) {
            const files = [...markdown.keys(), ...images.keys()]
              .filter((key) => key.startsWith(path) && !key.slice(path.length).includes('/'))
              .map((key) => key.slice(path.length));
            return files.length ? json({ files }) : new Response(null, { status: 404 });
          }
          return markdown.has(path)
            ? json({ frontmatter: ownedNotes.has(path) ? { syncnos: noteMeta } : {}, content: markdown.get(path) })
            : new Response(null, { status: 404 });
        }
        if (method === 'PUT') {
          fileEvents.push('PUT ' + path);
          if (path.endsWith('.md')) {
            if (failPut) return new Response(null, { status: 503 });
            markdown.set(path, String(init.body));
            ownedNotes.add(path);
          } else {
            images.set(path, new Uint8Array(init.body as Uint8Array));
          }
          return new Response(null, { status: 204 });
        }
        if (method === 'DELETE') {
          fileEvents.push('DELETE ' + path);
          if (failDelete) return new Response(null, { status: 503 });
          markdown.delete(path);
          ownedNotes.delete(path);
          return new Response(null, { status: 204 });
        }
        throw Error(method);
      });
      const sync = () => orch.syncConversations({ conversationIds: [1] });
      await settings.saveObsidianSettings({
        apiBaseUrl: 'http://127.0.0.1:27123',
        apiKey: 'k',
        chatFolder: 'Notes/AI chats',
        chatAttachmentFolder: attachmentFolder,
      });
      expect((await settings.getObsidianSettings()).groupByDomain).toBe(false);
      expect((await sync()).okCount).toBe(1);
      expect(markdown.has(flat)).toBe(true);
      await settings.saveObsidianSettings({ groupByDomain: true });
      expect((await settings.getObsidianPathConfig()).groupByDomain).toBe(true);
      expect(markdown.has(grouped)).toBe(false);
      failPut = true;
      expect((await sync()).failCount).toBe(1);
      expect(markdown.has(flat)).toBe(true);
      expect(markdown.has(grouped)).toBe(false);
      expect(fileEvents.filter((e) => e.startsWith('DELETE'))).toEqual([]);
      failPut = false;
      failDelete = true;
      expect((await sync()).results[0]).toMatchObject({ ok: false, mode: 'rename_delete_failed' });
      expect(markdown.has(flat)).toBe(true);
      expect(markdown.has(grouped)).toBe(true);
      failDelete = false;
      expect((await sync()).okCount).toBe(1);
      expect(markdown.has(flat)).toBe(false);
      expect(markdown.has(grouped)).toBe(true);
      const reference = markdown.get(grouped)!.match(/!\[image\]\(([^)]+)\)/)![1]!;
      const target = decodeURIComponent(new URL(reference, 'https://vault.invalid/' + grouped).pathname.slice(1));
      expect(images.get(target)).toEqual(new Uint8Array([1, 2, 3]));
      expect(target.startsWith(attachmentFolder === '.' ? 'Notes/AI chats/chatgpt.com/' : attachmentFolder + '/')).toBe(
        true,
      );
      expect(fileEvents.lastIndexOf('PUT ' + grouped)).toBeLessThan(fileEvents.lastIndexOf('DELETE ' + flat));
      await settings.saveObsidianSettings({ groupByDomain: false });
      expect((await sync()).okCount).toBe(1);
      expect([...markdown.keys()].sort()).toEqual([flat, unrelated].sort());
      expect(markdown.get(unrelated)).toBe('User note');
      await expect(settings.saveObsidianSettings({ groupByDomain: 'false' })).rejects.toThrow('must be a boolean');
      expect((await settings.getObsidianSettings()).groupByDomain).toBe(false);
    },
  );

  it('keeps per-item isolation when one generation commit fails after a successful main note PUT', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    backgroundStorageMocks.getConversationById.mockImplementation(async (id: number) => ({
      id,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: `isolation-${id}`,
      title: `Isolation ${id}`,
    }));
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'hi', updatedAt: 1 },
    ]);
    backgroundStorageMocks.recordObsidianRemoteWrite
      .mockRejectedValueOnce(new Error('first generation failed'))
      .mockResolvedValueOnce({ generation: 1 });
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected:${method}`);
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const result = await orch.syncConversations({ conversationIds: [1, 2], instanceId: 'x' });

    expect(result.results[0]).toMatchObject({
      conversationId: 1,
      conversationTitle: 'Isolation 1',
      ok: false,
      mode: 'failed',
    });
    expect(String(result.results[0].error)).toContain('first generation failed');
    expect(result.results[1]).toMatchObject({
      conversationId: 2,
      conversationTitle: 'Isolation 2',
      ok: true,
      mode: 'full_rebuild',
    });
    const status = await orch.getSyncStatus();
    expect(status.job?.perConversation?.[0]).toMatchObject({
      conversationId: 1,
      conversationTitle: 'Isolation 1',
      ok: false,
      mode: 'failed',
    });
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledTimes(2);
  });

  it('renames note when title changes by rebuilding new file and deleting old file', async () => {
    setupChromeStorage();
    const settingsStore = await loadModule('@services/sync/obsidian/settings-store.ts');
    await loadModule('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await loadModule('@services/sync/obsidian/obsidian-note-path.ts');
    await loadModule('@services/sync/shared/remote-markdown-metadata.ts');
    await loadModule('@services/sync/shared/remote-markdown-writer.ts');
    const naming = await loadModule('@services/conversations/domain/file-naming.ts');
    const orch = await loadModule('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    const convo = { id: 1, sourceType: 'chat', source: 'chatgpt', conversationKey: 'k1', title: 'New Title' };
    const stableId10 = naming.stableConversationId10(convo);
    const oldFilename = `chatgpt-Old Title-${stableId10}.md`;
    const oldFilenameEncoded = oldFilename.replace(/ /g, '%20');
    const order: string[] = [];
    backgroundStorageMocks.recordObsidianRemoteWrite.mockImplementation(async () => {
      order.push('record');
      return { generation: 1 };
    });

    backgroundStorageMocks.getConversationById.mockResolvedValue(convo);
    backgroundStorageMocks.getMessagesByConversationId.mockResolvedValue([
      { messageKey: 'm1', sequence: 1, contentMarkdown: 'hi', updatedAt: 1 },
    ]);

    const seen: any[] = [];
    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const url = String(_url || '');
      const method = String(init?.method || 'GET').toUpperCase();
      seen.push({ method, url });

      if (method === 'GET' && url.endsWith('/vault/SyncNos-AIChats/')) {
        return new Response(JSON.stringify({ files: [oldFilename] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'GET' && url.includes(`/vault/SyncNos-AIChats/${oldFilenameEncoded}`)) {
        return new Response(
          JSON.stringify({
            frontmatter: {
              syncnos: {
                source: 'chatgpt',
                conversationKey: 'k1',
                schemaVersion: 1,
                lastSyncedSequence: 1,
                lastSyncedMessageKey: 'm1',
                lastSyncedMessageUpdatedAt: 1,
              },
            },
            content: 'x',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'GET') {
        return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'PUT') {
        order.push('put');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'DELETE') {
        order.push('delete');
        return new Response(null, { status: 204 });
      }

      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    await settingsStore.saveObsidianSettings({ apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });
    const syncRes = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(syncRes.results[0].ok).toBe(true);
    expect(syncRes.results[0].mode).toBe('full_rebuild_rename');

    const didPut = seen.some((c) => c.method === 'PUT');
    const didDelete = seen.some((c) => c.method === 'DELETE');
    expect(didPut).toBe(true);
    expect(didDelete).toBe(true);
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledWith({
      source: 'chatgpt',
      conversationKey: 'k1',
    });
    expect(order).toEqual(['put', 'record', 'delete']);
  });
});

afterEach(() => {
  backgroundStorageMocks.getConversationById.mockReset();
  backgroundStorageMocks.getMessagesByConversationId.mockReset();
  backgroundStorageMocks.getArticleCommentsByConversationId.mockReset();
  backgroundStorageMocks.attachOrphanArticleCommentsToConversation.mockReset();
  backgroundStorageMocks.recordObsidianRemoteWrite.mockReset();
  imageCacheMocks.getImageCacheAssetsByIds.mockReset();
  // @ts-expect-error test cleanup
  delete globalThis.fetch;
  // @ts-expect-error test cleanup
  delete globalThis.chrome;
});
