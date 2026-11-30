import { CHATGPT_DOM_HISTORY_VERSION } from '@services/conversations/domain/models';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IDBKeyRange, indexedDB } from 'fake-indexeddb';

import { FEISHU_MESSAGE_TYPES } from '@services/protocols/message-contracts';
import { exportBackupZip } from '@services/sync/backup/export';
import { importBackupZipMerge } from '@services/sync/backup/import';
import { extractZipEntries } from '@services/sync/backup/zip-utils';
import { AI_CHAT_INCLUDE_THINKING_STORAGE_KEY } from '@services/shared/thinking-block';
import { closeDbForTests, openDb } from '../../src/platform/idb/schema';
import {
  getConversationById,
  getMessagesByConversationId,
  syncConversationMessages,
  upsertConversation,
} from '@services/conversations/data/storage-idb';
import { buildCurrentBackupFixtureEntries } from '../helpers/backup-current-fixture';

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB request failed'));
  });
}

async function deleteDb(name: string) {
  const req = indexedDB.deleteDatabase(name);
  await reqToPromise(req as any);
}

const LEGACY_ARTICLE_SOURCE = 'legacy-web-clipper';
const LEGACY_ARTICLE_KEY = 'legacy-article-example-a';
const LEGACY_ARTICLE_URL = 'https://example.com/a#legacy';
const CANONICAL_ARTICLE_URL = 'https://example.com/a';
const CANONICAL_ARTICLE_KEY = `article:${CANONICAL_ARTICLE_URL}`;

function legacyArticleConversationForImport() {
  return {
    id: 901,
    sourceType: 'article',
    source: LEGACY_ARTICLE_SOURCE,
    conversationKey: LEGACY_ARTICLE_KEY,
    title: 'Legacy article',
    url: LEGACY_ARTICLE_URL,
    notionPageId: 'notion-page-legacy',
    warningFlags: ['legacy'],
    lastActivityAt: 10,
    __canonicalUrl: 'https://stale.example/private',
    __canonicalKey: 'article:https://stale.example/private',
  };
}

function legacyArticleMappingForImport() {
  return {
    source: LEGACY_ARTICLE_SOURCE,
    conversationKey: LEGACY_ARTICLE_KEY,
    notionPageId: 'notion-page-legacy',
    notionPageUrl: 'https://www.notion.so/workspace/notion-page-legacy',
    notionWorkspaceSlug: 'workspace',
    feishuDocId: 'feishu-doc-legacy',
    feishuLastContentHash: 'feishu-hash-legacy',
    futureProviderMetadata: { nested: { keep: true } },
    updatedAt: 11,
  };
}

function legacyArticleZipEntriesForImport(): Map<string, Uint8Array> {
  const encoder = new TextEncoder();
  const bundlePath = 'sources/legacy-web-clipper/legacy-article.json';
  const encode = (value: unknown) => encoder.encode(JSON.stringify(value));
  return new Map([
    [
      'manifest.json',
      encode({
        backupSchemaVersion: 3,
        exportedAt: '2026-09-03T00:00:00.000Z',
        db: { name: 'webclipper', version: 13 },
        counts: { conversations: 1, messages: 0, sync_mappings: 1, image_cache: 0, article_comments: 0 },
        config: { storageLocalPath: 'config/storage-local.json' },
        index: { conversationsCsvPath: 'sources/conversations.csv' },
        sources: [{ source: LEGACY_ARTICLE_SOURCE, conversationCount: 1, files: [bundlePath] }],
        assets: {
          imageCacheIndexPath: 'assets/image-cache/index.json',
          articleCommentsIndexPath: 'assets/article-comments/index.json',
        },
      }),
    ],
    ['config/storage-local.json', encode({ schemaVersion: 1, storageLocal: {} })],
    ['sources/conversations.csv', encoder.encode('source,conversationKey\n')],
    ['assets/image-cache/index.json', encode({ schemaVersion: 1, assets: [] })],
    ['assets/article-comments/index.json', encode({ schemaVersion: 2, comments: [] })],
    [
      bundlePath,
      encode({
        schemaVersion: 1,
        conversation: legacyArticleConversationForImport(),
        messages: [],
        syncMapping: legacyArticleMappingForImport(),
      }),
    ],
  ]);
}

function emptyBackupZipEntries(storageLocal: Record<string, unknown> = {}): Map<string, Uint8Array> {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  return new Map([
    [
      'manifest.json',
      encode({
        backupSchemaVersion: 3,
        exportedAt: '2026-09-03T00:00:00.000Z',
        db: { name: 'webclipper', version: 13 },
        counts: { conversations: 0, messages: 0, sync_mappings: 0, image_cache: 0, article_comments: 0 },
        config: { storageLocalPath: 'config/storage-local.json' },
        index: { conversationsCsvPath: 'sources/conversations.csv' },
        sources: [],
        assets: {
          imageCacheIndexPath: 'assets/image-cache/index.json',
          articleCommentsIndexPath: 'assets/article-comments/index.json',
        },
      }),
    ],
    ['config/storage-local.json', encode({ schemaVersion: 1, storageLocal })],
    ['sources/conversations.csv', new TextEncoder().encode('source,conversationKey\n')],
    ['assets/image-cache/index.json', encode({ schemaVersion: 1, assets: [] })],
    ['assets/article-comments/index.json', encode({ schemaVersion: 2, comments: [] })],
  ]);
}

async function assertLegacyArticleImportUsesCanonicalIdentityImmediately(): Promise<void> {
  const importedDb = await openDb();
  const beforeTx = importedDb.transaction(['conversations', 'sync_mappings'], 'readonly');
  const beforeConversations = await reqToPromise<any[]>(beforeTx.objectStore('conversations').getAll() as any);
  const beforeMappings = await reqToPromise<any[]>(beforeTx.objectStore('sync_mappings').getAll() as any);
  await new Promise<void>((resolve, reject) => {
    beforeTx.oncomplete = () => resolve();
    beforeTx.onerror = () => reject(beforeTx.error);
    beforeTx.onabort = () => reject(beforeTx.error);
  });

  expect(beforeConversations).toHaveLength(1);
  const localId = Number(beforeConversations[0]?.id);
  expect(localId).toBeGreaterThan(0);
  expect(beforeConversations[0]).toMatchObject({
    source: 'web',
    conversationKey: CANONICAL_ARTICLE_KEY,
    url: CANONICAL_ARTICLE_URL,
    listSourceKey: 'web',
    listSiteKey: 'domain:example.com',
  });
  expect(Object.prototype.hasOwnProperty.call(beforeConversations[0], '__canonicalUrl')).toBe(false);
  expect(Object.prototype.hasOwnProperty.call(beforeConversations[0], '__canonicalKey')).toBe(false);
  expect(beforeMappings).toHaveLength(1);
  expect(beforeMappings[0]).toMatchObject({
    source: 'web',
    conversationKey: CANONICAL_ARTICLE_KEY,
    notionPageId: 'notion-page-legacy',
    feishuDocId: 'feishu-doc-legacy',
  });

  const converged = await upsertConversation({
    sourceType: 'article',
    source: 'web',
    conversationKey: CANONICAL_ARTICLE_KEY,
    title: 'Canonical article',
    url: CANONICAL_ARTICLE_URL,
    lastActivityAt: 20,
  });
  expect(Number(converged.id)).toBe(localId);
  expect(converged.__isNew).toBe(false);

  const verifyDb = await openDb();
  const verifyTx = verifyDb.transaction(['conversations', 'sync_mappings'], 'readonly');
  const conversations = await reqToPromise<any[]>(verifyTx.objectStore('conversations').getAll() as any);
  const mappings = await reqToPromise<any[]>(verifyTx.objectStore('sync_mappings').getAll() as any);
  await new Promise<void>((resolve, reject) => {
    verifyTx.oncomplete = () => resolve();
    verifyTx.onerror = () => reject(verifyTx.error);
    verifyTx.onabort = () => reject(verifyTx.error);
  });

  expect(conversations).toHaveLength(1);
  expect(conversations[0]).toMatchObject({
    id: localId,
    source: 'web',
    conversationKey: CANONICAL_ARTICLE_KEY,
    url: CANONICAL_ARTICLE_URL,
    notionPageId: 'notion-page-legacy',
    feishuDocId: 'feishu-doc-legacy',
    listSourceKey: 'web',
    listSiteKey: 'domain:example.com',
  });
  expect(mappings).toHaveLength(1);
  expect(mappings[0]).toMatchObject({
    source: 'web',
    conversationKey: CANONICAL_ARTICLE_KEY,
    notionPageId: 'notion-page-legacy',
    notionPageUrl: 'https://www.notion.so/workspace/notion-page-legacy',
    notionWorkspaceSlug: 'workspace',
    feishuDocId: 'feishu-doc-legacy',
    feishuLastContentHash: 'feishu-hash-legacy',
    futureProviderMetadata: { nested: { keep: true } },
  });
}

function mockChromeStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const setPayloads: Record<string, unknown>[] = [];
  const runtimeMessages: any[] = [];

  return {
    runtime: {
      lastError: null as any,
      sendMessage(message: any, callback: (response: any) => void) {
        runtimeMessages.push(structuredClone(message));
        callback({ ok: false, data: null, error: { message: `unexpected message: ${message?.type}`, extra: null } });
      },
    },
    storage: {
      local: {
        get(keys: any, cb: (res: Record<string, unknown>) => void) {
          if (keys == null) {
            cb({ ...store });
            return;
          }
          const list = Array.isArray(keys) ? keys : [];
          const out: Record<string, unknown> = {};
          for (const k of list) out[k] = Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
          cb(out);
        },
        set(payload: Record<string, unknown>, cb: () => void) {
          setPayloads.push({ ...(payload || {}) });
          for (const [k, v] of Object.entries(payload || {})) store[k] = v;
          cb();
        },
        remove(keys: string[], cb: () => void) {
          for (const k of keys || []) delete store[k];
          cb();
        },
      },
    },
    __store: store,
    __setPayloads: setPayloads,
    __runtimeMessages: runtimeMessages,
  };
}

beforeEach(async () => {
  closeDbForTests();
  // @ts-expect-error test global
  globalThis.indexedDB = indexedDB;
  // @ts-expect-error test global
  globalThis.IDBKeyRange = IDBKeyRange;
  await deleteDb('webclipper');
});

afterEach(async () => {
  closeDbForTests();
  await deleteDb('webclipper');
});

describe('backup service', () => {
  it('matches historical comments by canonical identity even when IndexedDB stores legacy URL, timestamps, and line endings', async () => {
    const canonicalUrl = 'https://mp.weixin.qq.com/s/legacy-comment';
    const legacyUrl = `${canonicalUrl}#old-fragment`;
    const conversationKey = `article:${canonicalUrl}`;
    const uniqueKey = `web||${conversationKey}`;
    const locator = {
      v: 1,
      env: 'app',
      quote: { type: 'TextQuoteSelector', exact: 'quoted\nline' },
      position: { type: 'TextPositionSelector', start: 0, end: 11 },
    };
    const db = await openDb();
    const seed = db.transaction(['conversations', 'article_comments'], 'readwrite');
    const conversationId = await reqToPromise<number>(
      seed.objectStore('conversations').add({
        sourceType: 'article',
        source: 'web',
        conversationKey,
        title: 'Historical comments',
        url: canonicalUrl,
        lastActivityAt: 200,
      }) as IDBRequest<number>,
    );
    const comments = seed.objectStore('article_comments');
    const rootId = await reqToPromise<number>(
      comments.add({
        parentId: null,
        conversationId,
        canonicalUrl: legacyUrl,
        authorName: 'Reader',
        quoteText: 'quoted\r\nline',
        commentText: '',
        locator,
        createdAt: '100',
        updatedAt: '100',
      }) as IDBRequest<number>,
    );
    const replyId = await reqToPromise<number>(
      comments.add({
        parentId: rootId,
        conversationId,
        canonicalUrl: legacyUrl,
        authorName: 'Reader',
        quoteText: '',
        commentText: 'reply',
        locator: null,
        createdAt: '101',
        updatedAt: '101',
      }) as IDBRequest<number>,
    );
    const legacyRootId = await reqToPromise<number>(
      comments.add({
        parentId: null,
        conversationId,
        canonicalUrl: legacyUrl,
        authorName: 'Reader',
        quoteText: 'unanchored quote',
        commentText: 'legacy note',
        locator: null,
        createdAt: '102',
        updatedAt: '102',
      }) as IDBRequest<number>,
    );
    await new Promise<void>((resolve, reject) => {
      seed.oncomplete = () => resolve();
      seed.onerror = () => reject(seed.error);
      seed.onabort = () => reject(seed.error);
    });

    const entries = emptyBackupZipEntries();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const manifest = JSON.parse(decoder.decode(entries.get('manifest.json')!));
    const path = 'sources/web/legacy-comment.json';
    manifest.counts.conversations = 1;
    manifest.counts.article_comments = 3;
    manifest.sources = [{ source: 'web', conversationCount: 1, files: [path] }];
    entries.set('manifest.json', encoder.encode(JSON.stringify(manifest)));
    entries.set(
      path,
      encoder.encode(
        JSON.stringify({
          schemaVersion: 1,
          conversation: {
            sourceType: 'article',
            source: 'web',
            conversationKey,
            title: 'Historical comments',
            url: canonicalUrl,
            lastActivityAt: 200,
          },
          messages: [],
          syncMapping: null,
        }),
      ),
    );
    entries.set(
      'assets/article-comments/index.json',
      encoder.encode(
        JSON.stringify({
          schemaVersion: 2,
          comments: [
            {
              commentId: 10,
              parentCommentId: null,
              uniqueKey,
              canonicalUrl,
              authorName: 'Reader',
              quoteText: 'quoted\nline',
              commentText: '',
              locator,
              createdAt: 100,
              updatedAt: 100,
            },
            {
              commentId: 11,
              parentCommentId: 10,
              uniqueKey,
              canonicalUrl,
              authorName: 'Reader',
              quoteText: '',
              commentText: 'reply',
              locator: null,
              createdAt: 101,
              updatedAt: 101,
            },
            {
              commentId: 12,
              parentCommentId: null,
              uniqueKey,
              canonicalUrl,
              authorName: 'Reader',
              quoteText: 'unanchored quote',
              commentText: 'legacy note',
              locator: null,
              createdAt: 102,
              updatedAt: 102,
            },
          ],
        }),
      ),
    );

    const first = await importBackupZipMerge(entries);
    expect(first.commentsAdded).toBe(0);
    const second = await importBackupZipMerge(entries);
    expect(second).toMatchObject({ commentsAdded: 0, commentsUpdated: 0, commentsSkipped: 3 });

    const read = db.transaction('article_comments', 'readonly');
    const restored = await reqToPromise<any[]>(read.objectStore('article_comments').getAll());
    expect(restored).toHaveLength(3);
    expect(restored.map((row) => row.id).sort((a, b) => a - b)).toEqual(
      [rootId, replyId, legacyRootId].sort((a, b) => a - b),
    );
    expect(restored.every((row) => row.canonicalUrl === canonicalUrl && typeof row.createdAt === 'number')).toBe(true);
    expect(restored.find((row) => row.id === replyId)?.parentId).toBe(rootId);
    expect(restored.find((row) => row.id === rootId)?.quoteText).toBe('quoted\nline');
    const indexed = await reqToPromise<any[]>(
      read
        .objectStore('article_comments')
        .index('by_canonicalUrl_createdAt')
        .getAll(IDBKeyRange.bound([canonicalUrl, -Infinity], [canonicalUrl, Infinity])),
    );
    expect(indexed).toHaveLength(3);
  });

  it('splits an anchored legacy composite root in place during restore without duplicating it', async () => {
    const url = 'https://example.com/composite-legacy';
    const locator = {
      v: 1,
      env: 'app',
      quote: { type: 'TextQuoteSelector', exact: 'anchored quote' },
      position: { type: 'TextPositionSelector', start: 0, end: 14 },
    };
    const db = await openDb();
    const seed = db.transaction('article_comments', 'readwrite');
    const rootId = await reqToPromise<number>(
      seed.objectStore('article_comments').add({
        parentId: null,
        conversationId: null,
        canonicalUrl: url,
        authorName: 'Reader',
        quoteText: 'anchored quote',
        commentText: 'a comment',
        locator,
        createdAt: 100,
        updatedAt: 100,
      }) as IDBRequest<number>,
    );
    await new Promise<void>((resolve, reject) => {
      seed.oncomplete = () => resolve();
      seed.onerror = () => reject(seed.error);
      seed.onabort = () => reject(seed.error);
    });

    const entries = emptyBackupZipEntries();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const manifest = JSON.parse(decoder.decode(entries.get('manifest.json')!));
    manifest.counts.article_comments = 1;
    entries.set('manifest.json', encoder.encode(JSON.stringify(manifest)));
    entries.set(
      'assets/article-comments/index.json',
      encoder.encode(
        JSON.stringify({
          schemaVersion: 2,
          comments: [
            {
              commentId: 10,
              parentCommentId: null,
              uniqueKey: '',
              canonicalUrl: url,
              authorName: 'Reader',
              quoteText: 'anchored quote',
              commentText: 'a comment',
              locator,
              createdAt: 100,
              updatedAt: 100,
            },
          ],
        }),
      ),
    );

    const first = await importBackupZipMerge(entries);
    expect(first.commentsAdded).toBe(0);
    const second = await importBackupZipMerge(entries);
    expect(second.commentsAdded).toBe(0);
    const read = db.transaction('article_comments', 'readonly');
    const restored = await reqToPromise<any[]>(read.objectStore('article_comments').getAll());
    expect(restored).toHaveLength(2);
    expect(restored.find((row) => row.id === rootId)).toMatchObject({
      parentId: null,
      quoteText: 'anchored quote',
      commentText: '',
    });
    expect(restored.find((row) => row.id !== rootId)).toMatchObject({
      parentId: rootId,
      quoteText: '',
      commentText: 'a comment',
    });
  });

  it('fails closed instead of exporting a ZIP that silently drops an invalid persisted comment', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const tx = db.transaction(['article_comments'], 'readwrite');
    const commentId = await reqToPromise<number>(
      tx.objectStore('article_comments').add({
        parentId: null,
        conversationId: null,
        canonicalUrl: 'https://example.com/invalid-backup-comment',
        authorName: 'Chii',
        quoteText: 'highlight',
        commentText: '',
        locator: {
          v: 1,
          env: 'app',
          quote: { type: 'TextQuoteSelector', exact: 'highlight\n' },
          position: { type: 'TextPositionSelector', start: 0, end: 10 },
        },
        createdAt: 1,
        updatedAt: 1,
      }) as IDBRequest<number>,
    );
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    await expect(exportBackupZip()).rejects.toThrow(
      `article comment backup would lose data: invalid_row (${commentId})`,
    );
  });

  it('canonicalizes legacy article identity inside the current ZIP schema at the import boundary', async () => {
    await importBackupZipMerge(legacyArticleZipEntriesForImport());
    await assertLegacyArticleImportUsesCanonicalIdentityImmediately();
  });

  it('requires the declared conversations CSV entry for the current ZIP schema', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const { entries, expected } = buildCurrentBackupFixtureEntries();
    entries.delete('sources/conversations.csv');

    await expect(importBackupZipMerge(entries)).rejects.toThrow('Missing entry: sources/conversations.csv');
    expect(expected.counts.conversations).toBeGreaterThan(0);
  });

  it('does not restore injected secrets from an ordinary backup without the full-backup manifest flag', async () => {
    const targetReaderPrefs = {
      fontFamily: 'serif',
      fontSize: 18,
      lineHeight: 1.5,
      contentWidth: 900,
      letterSpacing: 0,
      textAlign: 'left',
      tts: {
        engine: 'ai',
        rate: 1,
        webVoiceURI: '',
        aiEndpoint: 'https://target.example/v1',
        aiApiKey: 'TARGET_READER_SECRET',
        aiModel: 'target-model',
        aiVoice: 'target-voice',
        aiFormat: 'opus',
      },
    };
    const targetGithubAuth = {
      version: 1,
      state: 'connected',
      token: { accessToken: 'TARGET_GITHUB_ACCESS', refreshToken: 'TARGET_GITHUB_REFRESH', createdAt: 2 },
    };
    const chromeMock = mockChromeStorage({
      notion_oauth_token_v1: { accessToken: 'TARGET_NOTION_ACCESS' },
      feishu_oauth_token_v1: { accessToken: 'TARGET_FEISHU_ACCESS' },
      feishu_oauth_client_secret: 'TARGET_FEISHU_SECRET',
      obsidian_api_key: 'TARGET_OBSIDIAN_SECRET',
      github_auth_state_v1: targetGithubAuth,
      reader_prefs_v1: targetReaderPrefs,
    });
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const entries = emptyBackupZipEntries({
      notion_oauth_token_v1: { accessToken: 'INJECTED_NOTION_ACCESS' },
      feishu_oauth_token_v1: { accessToken: 'INJECTED_FEISHU_ACCESS' },
      feishu_oauth_client_secret: 'INJECTED_FEISHU_SECRET',
      obsidian_api_key: 'INJECTED_OBSIDIAN_SECRET',
      github_auth_state_v1: {
        version: 1,
        state: 'connected',
        token: { accessToken: 'INJECTED_GITHUB_ACCESS', createdAt: 1 },
      },
      reader_prefs_v1: {
        ...targetReaderPrefs,
        fontSize: 27,
        tts: { ...targetReaderPrefs.tts, aiApiKey: 'INJECTED_READER_SECRET' },
      },
    });

    await importBackupZipMerge(entries);

    expect(chromeMock.__store.notion_oauth_token_v1).toEqual({ accessToken: 'TARGET_NOTION_ACCESS' });
    expect(chromeMock.__store.feishu_oauth_token_v1).toEqual({ accessToken: 'TARGET_FEISHU_ACCESS' });
    expect(chromeMock.__store.feishu_oauth_client_secret).toBe('TARGET_FEISHU_SECRET');
    expect(chromeMock.__store.obsidian_api_key).toBe('TARGET_OBSIDIAN_SECRET');
    expect(chromeMock.__store.github_auth_state_v1).toEqual(targetGithubAuth);
    expect((chromeMock.__store.reader_prefs_v1 as any).tts.aiApiKey).toBe('TARGET_READER_SECRET');
    expect((chromeMock.__store.reader_prefs_v1 as any).fontSize).toBe(27);
  });

  it('restores canonical ZIP display settings as one logical setting', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;
    const entries = emptyBackupZipEntries({ inpage_display_mode: 'all' });
    const stats = await importBackupZipMerge(entries);
    expect(stats.settingsApplied).toBe(1);
    expect(chromeMock.__runtimeMessages).toHaveLength(0);
    expect(chromeMock.__store.inpage_display_mode).toBe('all');
  });

  it('normalizes restored Obsidian attachment paths and rejects invalid values before applying any settings', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const stats = await importBackupZipMerge(
      emptyBackupZipEntries({
        obsidian_chat_attachment_folder: './pictures/../images',
        obsidian_article_attachment_folder: 'Shared/Assets',
        obsidian_video_attachment_folder: '.',
      }),
    );
    expect(stats.settingsApplied).toBe(3);
    expect(chromeMock.__store.obsidian_chat_attachment_folder).toBe('images');
    expect(chromeMock.__store.obsidian_article_attachment_folder).toBe('Shared/Assets');
    expect(chromeMock.__store.obsidian_video_attachment_folder).toBe('.');

    await expect(
      importBackupZipMerge(
        emptyBackupZipEntries({ obsidian_video_attachment_folder: '../outside', other_setting: 'bad' }),
      ),
    ).rejects.toThrow('escapes the storage root');
    expect(chromeMock.__store.obsidian_chat_attachment_folder).toBe('images');
    expect(chromeMock.__store.other_setting).toBeUndefined();
  });

  it('restores GitHub Markdown paths and rejects unsafe paths before applying settings', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;
    const stats = await importBackupZipMerge(
      emptyBackupZipEntries({
        github_chat_folder: './Notes/AI chats',
        github_chat_attachment_folder: 'Shared/../Shared assets',
        github_article_attachment_folder: 'Shared assets',
      }),
    );
    expect(stats.settingsApplied).toBe(3);
    expect(chromeMock.__store.github_chat_folder).toBe('Notes/AI chats');
    expect(chromeMock.__store.github_chat_attachment_folder).toBe('Shared assets');
    expect(chromeMock.__store.github_article_attachment_folder).toBe('Shared assets');
    await expect(
      importBackupZipMerge(
        emptyBackupZipEntries({
          github_video_folder: '.github/workflows',
          other_setting: 'bad',
        }),
      ),
    ).rejects.toThrow('github_settings_invalid:videoFolder');
    expect(chromeMock.__store.other_setting).toBeUndefined();
    expect(chromeMock.__store.github_chat_folder).toBe('Notes/AI chats');
  });

  it('restores independent domain grouping switches and rejects non-boolean values before writes', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;
    const stats = await importBackupZipMerge(
      emptyBackupZipEntries({ github_group_by_domain: true, obsidian_group_by_domain: false }),
    );
    expect(stats.settingsApplied).toBe(2);
    expect(chromeMock.__store.github_group_by_domain).toBe(true);
    expect(chromeMock.__store.obsidian_group_by_domain).toBe(false);
    await expect(
      importBackupZipMerge(emptyBackupZipEntries({ github_group_by_domain: 'false', obsidian_group_by_domain: true })),
    ).rejects.toThrow('Invalid boolean setting');
    expect(chromeMock.__store.github_group_by_domain).toBe(true);
    expect(chromeMock.__store.obsidian_group_by_domain).toBe(false);
  });

  it('restores the portable ChatGPT Advanced API capture setting', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const stats = await importBackupZipMerge(emptyBackupZipEntries({ chatgpt_api_capture_enabled: true }));

    expect(stats.settingsApplied).toBe(1);
    expect(chromeMock.__store.chatgpt_api_capture_enabled).toBe(true);
    expect(chromeMock.__runtimeMessages).toHaveLength(0);
  });

  it('restores the portable AI thinking capture preference', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const stats = await importBackupZipMerge(emptyBackupZipEntries({ [AI_CHAT_INCLUDE_THINKING_STORAGE_KEY]: false }));

    expect(stats.settingsApplied).toBe(1);
    expect(chromeMock.__store[AI_CHAT_INCLUDE_THINKING_STORAGE_KEY]).toBe(false);
    expect(chromeMock.__runtimeMessages).toHaveLength(0);
  });

  it('rejects restore when canonical display storage fails', async () => {
    const chromeMock = mockChromeStorage();
    chromeMock.storage.local.set = (_payload: Record<string, unknown>, callback: () => void) => {
      chromeMock.runtime.lastError = { message: 'display owner failed' };
      callback();
      chromeMock.runtime.lastError = null;
    };
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    await expect(importBackupZipMerge(emptyBackupZipEntries({ inpage_display_mode: 'off' }))).rejects.toThrow(
      'display owner failed',
    );
    expect(chromeMock.__setPayloads.some((payload) => 'inpage_display_mode' in payload)).toBe(false);
  });

  it('never exports or trusts local ChatGPT completeness proofs during Backup merge', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;
    const checkpoint = { lastUserKey: 'u1', userSignature: 'd'.repeat(64), includeThinking: true };
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'checkpoint-backup',
      title: 'Backup checkpoint',
      url: 'https://chatgpt.com/c/checkpoint-backup',
    });
    const id = Number(convo.id);
    await syncConversationMessages(
      id,
      [{ messageKey: 'u1', role: 'user', contentMarkdown: 'test', sequence: 0, updatedAt: 1 }],
      { mode: 'snapshot', checkpoint },
    );
    await syncConversationMessages(
      id,
      [{ messageKey: 'u1', role: 'user', contentMarkdown: 'test', sequence: 0, updatedAt: 1 }],
      {
        mode: 'append',
        diff: { added: ['u1'], updated: [], removed: [] },
        domHistoryVerified: true,
      },
    );
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const group = manifest.sources.find((source: any) => source.source === 'chatgpt');
    expect(group?.files).toHaveLength(1);
    const bundlePath = group.files[0];
    const bundle = JSON.parse(new TextDecoder().decode(entries.get(bundlePath)!));
    expect(bundle.conversation).not.toHaveProperty('chatgptApiCheckpoint');
    expect(bundle.conversation).not.toHaveProperty('chatgptDomHistoryVerified');

    bundle.conversation.chatgptApiCheckpoint = checkpoint;
    bundle.conversation.chatgptDomHistoryVerified = true;
    entries.set(bundlePath, new TextEncoder().encode(JSON.stringify(bundle)));
    await importBackupZipMerge(entries);
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toBeUndefined();
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect((await getMessagesByConversationId(id)).map((row) => row.messageKey)).toEqual(['u1']);
  });

  it('round-trips canonical Video metadata, cues and chapters through the ZIP backup without duplication', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const conversation = await upsertConversation({
      sourceType: 'video',
      source: 'video',
      conversationKey: 'video:https://www.bilibili.com/video/BV1BACKUP123/',
      title: 'Backup Video',
      url: 'https://www.bilibili.com/video/BV1BACKUP123/',
      author: 'Author',
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'Full description',
      lastActivityAt: 100,
    });
    const conversationId = Number(conversation.id);
    await syncConversationMessages(conversationId, [
      {
        messageKey: 'video_transcript',
        role: 'transcript',
        contentMarkdown: '[00:01.234 → 00:03.456] hello',
        transcriptCues: [{ startSeconds: 1.234, endSeconds: 3.456, text: 'hello' }],
        videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 30 }],
        sequence: 1,
        updatedAt: 100,
      },
    ]);

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const videoGroup = manifest.sources.find((group: any) => group.source === 'video');
    expect(videoGroup?.files).toHaveLength(1);
    const bundle = JSON.parse(new TextDecoder().decode(entries.get(videoGroup.files[0])!));
    expect(bundle.conversation).toMatchObject({
      sourceType: 'video',
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'Full description',
    });
    expect(bundle.messages).toEqual([
      expect.objectContaining({
        messageKey: 'video_transcript',
        contentMarkdown: '[00:01.234 → 00:03.456] hello',
        transcriptCues: [{ startSeconds: 1.234, endSeconds: 3.456, text: 'hello' }],
        videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 30 }],
      }),
    ]);

    closeDbForTests();
    await deleteDb('webclipper');

    const first = await importBackupZipMerge(entries);
    expect(first.conversationsAdded).toBe(1);
    expect(first.messagesAdded).toBe(1);

    const restoredDb = await openDb();
    const tx = restoredDb.transaction(['conversations'], 'readonly');
    const restoredRows = await reqToPromise<any[]>(tx.objectStore('conversations').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    expect(restoredRows).toHaveLength(1);
    const restoredId = Number(restoredRows[0].id);
    expect(await getConversationById(restoredId)).toMatchObject({
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'Full description',
    });
    expect(await getMessagesByConversationId(restoredId)).toEqual([
      expect.objectContaining({
        messageKey: 'video_transcript',
        contentMarkdown: '[00:01.234 → 00:03.456] hello',
        transcriptCues: [{ startSeconds: 1.234, endSeconds: 3.456, text: 'hello' }],
        videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 30 }],
      }),
    ]);

    const repeated = await importBackupZipMerge(entries);
    expect(repeated.conversationsAdded).toBe(0);
    expect(repeated.messagesAdded).toBe(0);
    expect(
      (await getMessagesByConversationId(restoredId)).filter((row) => row.messageKey === 'video_transcript'),
    ).toHaveLength(1);
  });

  it('preserves two orphan groups totaling 85 messages in one full backup', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const transaction = db.transaction('messages', 'readwrite');
    const done = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    for (const [conversationId, count] of [
      [1730, 10],
      [1731, 75],
    ] as const) {
      for (let sequence = 0; sequence < count; sequence += 1) {
        await reqToPromise(
          transaction.objectStore('messages').add({
            conversationId,
            messageKey: `m-${conversationId}-${sequence}`,
            role: 'user',
            contentMarkdown: `stored message ${sequence}`,
            sequence,
            updatedAt: 1_788_765_000_000 + sequence,
          }),
        );
      }
    }
    await done;

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const group = manifest.sources.find((item: any) => item.source === 'recovered');
    expect(manifest.counts).toMatchObject({ conversations: 2, messages: 85 });
    expect(group.conversationCount).toBe(2);
    const recoveredBundles = group.files.map((path: string) =>
      JSON.parse(new TextDecoder().decode(entries.get(path)!)),
    );
    expect(recoveredBundles.map((bundle: any) => bundle.messages.length)).toEqual([10, 75]);
    expect(recoveredBundles.map((bundle: any) => bundle.conversation.originalConversationId)).toEqual([1730, 1731]);

    closeDbForTests();
    await deleteDb('webclipper');
    const result = await importBackupZipMerge(entries);
    expect(result.conversationsAdded).toBe(2);
    expect(result.messagesAdded).toBe(85);
    const importedDb = await openDb();
    const imported = importedDb.transaction('conversations', 'readonly');
    const conversations = await reqToPromise<any[]>(imported.objectStore('conversations').getAll());
    const counts = await Promise.all(
      conversations.map(async (row) => (await getMessagesByConversationId(row.id)).length),
    );
    expect(counts.sort((a, b) => a - b)).toEqual([10, 75]);
  });

  it('exports and restores every orphan message as a reviewable recovered conversation without changing the source', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const transaction = db.transaction(['conversations', 'messages'], 'readwrite');
    const done = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    const conversationId = await reqToPromise<number>(
      transaction.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'backup-integrity',
        title: 'Backup integrity',
        lastActivityAt: 1,
      }) as any,
    );
    await reqToPromise(
      transaction.objectStore('messages').add({
        conversationId,
        messageKey: 'attached',
        role: 'user',
        contentMarkdown: 'included',
        sequence: 0,
      }),
    );
    await reqToPromise(
      transaction.objectStore('messages').add({
        conversationId: 999_999,
        messageKey: 'unlinked',
        role: 'assistant',
        contentMarkdown: 'must not be silently omitted',
        sequence: 0,
      }),
    );
    await done;

    const exported = await exportBackupZip();
    expect(exported.counts).toMatchObject({ conversations: 2, messages: 2 });
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const recovered = manifest.sources.find((source: any) => source.source === 'recovered');
    expect(recovered?.files).toHaveLength(1);
    const recoveredBundle = JSON.parse(new TextDecoder().decode(entries.get(recovered.files[0])!));
    expect(recoveredBundle.conversation).toMatchObject({
      originalConversationId: 999_999,
      source: 'recovered',
      conversationKey: 'orphan-999999',
    });
    expect(recoveredBundle.messages).toEqual([
      expect.objectContaining({ messageKey: 'unlinked', contentMarkdown: 'must not be silently omitted' }),
    ]);

    const verify = db.transaction(['messages', 'conversations'], 'readonly');
    const verifyDone = new Promise<void>((resolve, reject) => {
      verify.oncomplete = () => resolve();
      verify.onerror = () => reject(verify.error);
      verify.onabort = () => reject(verify.error);
    });
    expect(await reqToPromise(verify.objectStore('messages').count())).toBe(2);
    expect(await reqToPromise(verify.objectStore('conversations').count())).toBe(1);
    await verifyDone;

    closeDbForTests();
    await deleteDb('webclipper');
    const first = await importBackupZipMerge(entries);
    expect(first.conversationsAdded).toBe(2);
    expect(first.messagesAdded).toBe(2);
    const restored = await openDb();
    const lookup = restored.transaction('conversations', 'readonly');
    const restoredConversations = await reqToPromise<any[]>(lookup.objectStore('conversations').getAll());
    const restoredRecovered = restoredConversations.find((row) => row.source === 'recovered');
    expect(restoredRecovered).toMatchObject({ originalConversationId: 999_999 });
    expect((await getMessagesByConversationId(restoredRecovered.id)).map((row) => row.messageKey)).toEqual([
      'unlinked',
    ]);
    const second = await importBackupZipMerge(entries);
    expect(second.conversationsAdded).toBe(0);
    expect(second.messagesAdded).toBe(0);
  });

  it.each([
    ['messages', false, 'conversation disappeared before restoring messages'],
    ['assets', true, 'conversation disappeared before restoring assets'],
  ])(
    'does not recreate orphan %s after a concurrent conversation deletion',
    async (_kind, withAsset, expectedError) => {
      const entries = emptyBackupZipEntries();
      const encoder = new TextEncoder();
      const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
      const filePath = 'sources/chatgpt/restore-race.json';
      manifest.counts.conversations = 1;
      manifest.counts.messages = 1;
      if (withAsset) manifest.counts.image_cache = 1;
      manifest.sources = [{ source: 'chatgpt', conversationCount: 1, files: [filePath] }];
      entries.set('manifest.json', encoder.encode(JSON.stringify(manifest)));
      entries.set(
        filePath,
        encoder.encode(
          JSON.stringify({
            schemaVersion: 1,
            conversation: {
              sourceType: 'chat',
              source: 'chatgpt',
              conversationKey: 'restore-race',
              title: 'Restore race',
              lastActivityAt: 1,
            },
            messages: [{ messageKey: 'm1', role: 'user', contentMarkdown: 'preserve', sequence: 0 }],
            syncMapping: null,
          }),
        ),
      );
      if (withAsset) {
        const blobPath = 'assets/image-cache/blobs/1.png';
        entries.set(
          'assets/image-cache/index.json',
          encoder.encode(
            JSON.stringify({
              schemaVersion: 1,
              assets: [
                {
                  assetId: 1,
                  uniqueKey: 'chatgpt||restore-race',
                  url: 'https://example.com/recovery.png',
                  contentType: 'image/png',
                  byteSize: 3,
                  blobPath,
                },
              ],
            }),
          ),
        );
        entries.set(blobPath, Uint8Array.from([1, 2, 3]));
      }

      const db = await openDb();
      let deletionDone: Promise<void> | null = null;
      await expect(
        importBackupZipMerge(entries, (progress) => {
          if (progress.stage !== 'Conversations' || progress.done !== 1 || deletionDone) return;
          const deletion = db.transaction('conversations', 'readwrite');
          deletionDone = new Promise<void>((resolve, reject) => {
            deletion.oncomplete = () => resolve();
            deletion.onerror = () => reject(deletion.error);
            deletion.onabort = () => reject(deletion.error);
          });
          const cursorRequest = deletion.objectStore('conversations').openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            cursor.delete();
            cursor.continue();
          };
        }),
      ).rejects.toThrow(expectedError);
      expect(deletionDone).not.toBeNull();
      await deletionDone;

      const check = db.transaction(['conversations', 'messages', 'image_cache'], 'readonly');
      const checkDone = new Promise<void>((resolve, reject) => {
        check.oncomplete = () => resolve();
        check.onerror = () => reject(check.error);
        check.onabort = () => reject(check.error);
      });
      expect(await reqToPromise(check.objectStore('conversations').count())).toBe(0);
      expect(await reqToPromise(check.objectStore('messages').count())).toBe(0);
      expect(await reqToPromise(check.objectStore('image_cache').count())).toBe(0);
      await checkDone;
    },
  );

  it('exportBackupZip emits manifest + bundles and filters storage.local', async () => {
    const chromeMock = mockChromeStorage({
      notion_oauth_client_id: 'client_id',
      notion_oauth_pending_state: 'pending-a',
      notion_oauth_last_error: 'old-error',
      notion_parent_page_id: 'page',
      notion_oauth_token_v1: { accessToken: 'secret' },
      feishu_oauth_token_v1: { accessToken: 'feishu-secret' },
      feishu_oauth_client_id: 'feishu-app-id',
      feishu_oauth_client_secret: 'feishu-client-secret',
      feishu_oauth_token_exchange_proxy_url: 'https://worker.example.com/exchange',
      feishu_oauth_pending_state: 'feishu-pending-a',
      feishu_oauth_last_error: 'feishu-error-a',
      feishu_chat_folder: 'AIChats',
      github_repository: 'owner/repo',
      github_branch: 'main',
      github_auth_state_v1: {
        version: 1,
        state: 'pending',
        pending: {
          deviceCode: 'DEVICE_SENTINEL_SECRET',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://github.com/login/device',
          createdAt: 1,
          expiresAt: 901_000,
          intervalMs: 5_000,
          nextPollAt: 6_000,
        },
      },
      reader_prefs_v1: {
        fontFamily: 'mono',
        fontSize: 26,
        lineHeight: 1.8,
        contentWidth: 1200,
        letterSpacing: 0.02,
        textAlign: 'justify',
        tts: {
          engine: 'ai',
          rate: 1.3,
          webVoiceURI: 'voice://portable',
          aiEndpoint: 'https://tts.example/v1',
          aiApiKey: 'EXPORT_READER_SECRET',
          aiModel: 'portable-model',
          aiVoice: 'portable-voice',
          aiFormat: 'mp3',
        },
      },
      syncnos_cli_instance_id_v1: 'browser-a-instance',
      syncnos_cli_integration_enabled_v1: true,
    });
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const t = db.transaction(
      ['conversations', 'messages', 'sync_mappings', 'image_cache', 'github_cleanup_outbox'],
      'readwrite',
    );
    const convId = await reqToPromise<number>(
      t.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'c1',
        title: 'Hello',
        url: 'https://x',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    const imgId = await reqToPromise<number>(
      t.objectStore('image_cache').add({
        conversationId: convId,
        url: 'https://img.example/x.png',
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      t.objectStore('messages').add({
        conversationId: convId,
        messageKey: 'm1',
        role: 'user',
        contentMarkdown: `hi\n\n![x](syncnos-asset://${imgId})`,
        sequence: 1,
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      t.objectStore('sync_mappings').add({
        source: 'chatgpt',
        conversationKey: 'c1',
        notionPageId: 'np1',
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      t.objectStore('github_cleanup_outbox').add({
        remoteKey: 'github.com/owner/repo@main',
        paths: ['Chats/chatgpt-Hello-0123456789.md'],
        reason: 'delete',
        createdAt: 1,
        nextAttemptAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });

    const out = await exportBackupZip();
    expect(out.filename.endsWith('.zip')).toBe(true);

    const entries = await extractZipEntries(out.blob);
    expect(entries.has('manifest.json')).toBe(true);
    expect(entries.has('config/storage-local.json')).toBe(true);

    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    expect(manifest.backupSchemaVersion).toBe(3);
    expect(manifest.config.includesSensitiveData).toBe(false);
    expect(manifest.counts.conversations).toBe(1);
    expect(manifest.counts.github_cleanup_outbox).toBeUndefined();
    expect(manifest.assets.imageCacheIndexPath).toBe('assets/image-cache/index.json');
    expect(
      [...entries.keys()].some((name) => name.includes('github_cleanup_outbox') || name.includes('cleanup-outbox')),
    ).toBe(false);

    const config = JSON.parse(new TextDecoder().decode(entries.get('config/storage-local.json')!));
    expect(config.schemaVersion).toBe(1);
    expect(config.storageLocal.notion_oauth_client_id).toBeUndefined();
    expect(config.storageLocal.notion_oauth_pending_state).toBeUndefined();
    expect(config.storageLocal.notion_oauth_last_error).toBeUndefined();
    expect(config.storageLocal.notion_parent_page_id).toBe('page');
    expect(config.storageLocal.notion_oauth_token_v1).toBeUndefined();
    expect(config.storageLocal.feishu_oauth_token_v1).toBeUndefined();
    expect(config.storageLocal.feishu_oauth_client_secret).toBeUndefined();
    expect(config.storageLocal.feishu_oauth_pending_state).toBeUndefined();
    expect(config.storageLocal.feishu_oauth_last_error).toBeUndefined();
    expect(config.storageLocal).toMatchObject({
      feishu_oauth_client_id: 'feishu-app-id',
      feishu_oauth_token_exchange_proxy_url: 'https://worker.example.com/exchange',
      feishu_chat_folder: 'AIChats',
    });
    expect(config.storageLocal.notion_oauth_client_id).toBeUndefined();
    expect(config.storageLocal.notion_oauth_pending_state).toBeUndefined();
    expect(config.storageLocal.notion_oauth_last_error).toBeUndefined();
    expect(config.storageLocal).toMatchObject({
      github_repository: 'owner/repo',
      github_branch: 'main',
    });
    expect(config.storageLocal.github_auth_state_v1).toBeUndefined();
    expect(config.storageLocal.syncnos_cli_instance_id_v1).toBeUndefined();
    expect(config.storageLocal.syncnos_cli_integration_enabled_v1).toBeUndefined();
    expect(config.storageLocal.reader_prefs_v1).toMatchObject({
      fontFamily: 'mono',
      fontSize: 26,
      tts: { engine: 'ai', rate: 1.3, aiModel: 'portable-model', aiVoice: 'portable-voice', aiFormat: 'mp3' },
    });
    expect(config.storageLocal.reader_prefs_v1.tts.aiApiKey).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain('DEVICE_SENTINEL_SECRET');
    expect(JSON.stringify(config)).not.toContain('EXPORT_READER_SECRET');

    const bundlePath = manifest.sources[0].files[0];
    const bundle = JSON.parse(new TextDecoder().decode(entries.get(bundlePath)!));
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.conversation.source).toBe('chatgpt');
    expect(bundle.messages.length).toBe(1);
    expect(bundle.syncMapping.notionPageId).toBe('np1');
    expect(bundle.syncMapping.id).toBeUndefined();

    expect(entries.has('assets/image-cache/index.json')).toBe(true);
    const imageIndex = JSON.parse(new TextDecoder().decode(entries.get('assets/image-cache/index.json')!));
    expect(imageIndex.schemaVersion).toBe(1);
    expect(Array.isArray(imageIndex.assets)).toBe(true);
    expect(imageIndex.assets.length).toBe(1);
    expect(imageIndex.assets[0].assetId).toBe(imgId);
    expect(typeof imageIndex.assets[0].blobPath).toBe('string');
    expect(entries.has(imageIndex.assets[0].blobPath)).toBe(true);

    chromeMock.__store.github_auth_state_v1 = {
      version: 1,
      state: 'connected',
      token: { accessToken: 'BROWSER_B_ACCESS_SECRET', refreshToken: 'BROWSER_B_REFRESH_SECRET', createdAt: 2 },
    };
    chromeMock.__store.feishu_oauth_token_v1 = { accessToken: 'browser-b-feishu-token' };
    chromeMock.__store.feishu_oauth_client_secret = 'browser-b-feishu-secret';
    chromeMock.__store.feishu_oauth_pending_state = 'browser-b-feishu-pending';
    chromeMock.__store.feishu_oauth_last_error = 'browser-b-feishu-error';
    chromeMock.__store.reader_prefs_v1 = {
      fontFamily: 'serif',
      fontSize: 18,
      lineHeight: 1.5,
      contentWidth: 900,
      letterSpacing: 0,
      textAlign: 'left',
      tts: {
        engine: 'web',
        rate: 1,
        webVoiceURI: 'voice://target',
        aiEndpoint: 'http://localhost:8880/v1',
        aiApiKey: 'TARGET_READER_SECRET',
        aiModel: 'target-model',
        aiVoice: 'target-voice',
        aiFormat: 'opus',
      },
    };
    delete chromeMock.__store.feishu_oauth_client_id;
    delete chromeMock.__store.feishu_oauth_token_exchange_proxy_url;
    delete chromeMock.__store.feishu_chat_folder;
    delete chromeMock.__store.github_repository;
    delete chromeMock.__store.github_branch;

    closeDbForTests();
    await deleteDb('webclipper');
    await importBackupZipMerge(entries);
    const restoredDb = await openDb();
    const restoredTx = restoredDb.transaction(['conversations', 'sync_mappings', 'github_cleanup_outbox'], 'readonly');
    const restoredConversations = await reqToPromise<any[]>(restoredTx.objectStore('conversations').getAll());
    expect(restoredConversations).toHaveLength(1);
    expect(restoredConversations[0]).toMatchObject({
      listSourceKey: 'chatgpt',
      listSiteKey: 'domain:x',
    });
    expect(await reqToPromise(restoredTx.objectStore('sync_mappings').count())).toBe(1);
    expect(await reqToPromise(restoredTx.objectStore('github_cleanup_outbox').count())).toBe(0);
    await new Promise<void>((resolve, reject) => {
      restoredTx.oncomplete = () => resolve();
      restoredTx.onerror = () => reject(restoredTx.error);
      restoredTx.onabort = () => reject(restoredTx.error);
    });
    expect(chromeMock.__store.github_auth_state_v1).toEqual({
      version: 1,
      state: 'connected',
      token: { accessToken: 'BROWSER_B_ACCESS_SECRET', refreshToken: 'BROWSER_B_REFRESH_SECRET', createdAt: 2 },
    });
    expect(chromeMock.__store).toMatchObject({
      github_repository: 'owner/repo',
      github_branch: 'main',
      feishu_oauth_token_v1: { accessToken: 'browser-b-feishu-token' },
      feishu_oauth_client_secret: 'browser-b-feishu-secret',
      feishu_oauth_last_error: 'browser-b-feishu-error',
      feishu_oauth_client_id: 'feishu-app-id',
      feishu_oauth_token_exchange_proxy_url: 'https://worker.example.com/exchange',
      feishu_chat_folder: 'AIChats',
    });
    expect(chromeMock.__store.feishu_oauth_pending_state).toBe('');
    expect(chromeMock.__store.reader_prefs_v1).toMatchObject({
      fontFamily: 'mono',
      fontSize: 26,
      contentWidth: 1200,
      tts: {
        engine: 'ai',
        rate: 1.3,
        aiApiKey: 'TARGET_READER_SECRET',
        aiModel: 'portable-model',
        aiVoice: 'portable-voice',
        aiFormat: 'mp3',
      },
    });
    expect(
      chromeMock.__runtimeMessages.some((message: any) => message?.type === FEISHU_MESSAGE_TYPES.SAVE_AUTH_CONFIG),
    ).toBe(false);
  });

  it('full backup round-trips portable credentials while excluding transient and profile-local state', async () => {
    const sourceReaderPrefs = {
      fontFamily: 'mono',
      fontSize: 24,
      lineHeight: 1.7,
      contentWidth: 1100,
      letterSpacing: 0.01,
      textAlign: 'justify',
      tts: {
        engine: 'ai',
        rate: 1.2,
        webVoiceURI: '',
        aiEndpoint: 'https://tts.example/v1',
        aiApiKey: 'SOURCE_READER_SECRET',
        aiModel: 'model-a',
        aiVoice: 'voice-a',
        aiFormat: 'mp3',
      },
    };
    const sourceGithubAuth = {
      version: 1,
      state: 'connected',
      token: {
        accessToken: 'SOURCE_GITHUB_ACCESS',
        refreshToken: 'SOURCE_GITHUB_REFRESH',
        createdAt: 1,
      },
    };
    const chromeMock = mockChromeStorage({
      notion_oauth_token_v1: {
        accessToken: 'SOURCE_NOTION_ACCESS',
        workspaceId: 'workspace-1',
        workspaceName: 'Workspace',
        createdAt: 1,
        connectionMethod: 'internal',
      },
      feishu_oauth_token_v1: {
        accessToken: 'SOURCE_FEISHU_ACCESS',
        refreshToken: 'SOURCE_FEISHU_REFRESH',
        expiresAt: 99_999,
        createdAt: 1,
      },
      feishu_oauth_client_id: 'feishu-app',
      feishu_oauth_client_secret: 'SOURCE_FEISHU_CLIENT_SECRET',
      feishu_oauth_token_exchange_proxy_url: 'https://worker.example.com/exchange',
      obsidian_api_key: 'SOURCE_OBSIDIAN_SECRET',
      github_auth_state_v1: sourceGithubAuth,
      reader_prefs_v1: sourceReaderPrefs,
      notion_oauth_pending_state: 'SOURCE_NOTION_PENDING',
      feishu_oauth_pending_state: 'SOURCE_FEISHU_PENDING',
      syncnos_cli_instance_id_v1: 'source-profile',
      syncnos_cli_integration_enabled_v1: true,
    });
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const exported = await exportBackupZip({ includeSensitiveData: true });
    expect(exported.filename).toMatch(/^SyncNos-Full-Backup-/);

    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const config = JSON.parse(new TextDecoder().decode(entries.get('config/storage-local.json')!));
    expect(manifest.config.includesSensitiveData).toBe(true);
    expect(config.storageLocal).toMatchObject({
      notion_oauth_token_v1: { accessToken: 'SOURCE_NOTION_ACCESS', connectionMethod: 'internal' },
      feishu_oauth_token_v1: {
        accessToken: 'SOURCE_FEISHU_ACCESS',
        refreshToken: 'SOURCE_FEISHU_REFRESH',
      },
      feishu_oauth_client_secret: 'SOURCE_FEISHU_CLIENT_SECRET',
      obsidian_api_key: 'SOURCE_OBSIDIAN_SECRET',
      github_auth_state_v1: sourceGithubAuth,
      reader_prefs_v1: sourceReaderPrefs,
    });
    expect(config.storageLocal.notion_oauth_pending_state).toBeUndefined();
    expect(config.storageLocal.feishu_oauth_pending_state).toBeUndefined();
    expect(config.storageLocal.syncnos_cli_instance_id_v1).toBeUndefined();
    expect(config.storageLocal.syncnos_cli_integration_enabled_v1).toBeUndefined();

    chromeMock.__store.notion_oauth_token_v1 = { accessToken: 'TARGET_NOTION_ACCESS' };
    chromeMock.__store.notion_oauth_pending_state = 'TARGET_PENDING';
    chromeMock.__store.notion_oauth_last_error = 'TARGET_ERROR';
    chromeMock.__store.feishu_oauth_token_v1 = { accessToken: 'TARGET_FEISHU_ACCESS' };
    chromeMock.__store.feishu_oauth_client_secret = 'TARGET_FEISHU_CLIENT_SECRET';
    chromeMock.__store.obsidian_api_key = 'TARGET_OBSIDIAN_SECRET';
    chromeMock.__store.github_auth_state_v1 = {
      version: 1,
      state: 'connected',
      token: { accessToken: 'TARGET_GITHUB_ACCESS', createdAt: 2 },
    };
    chromeMock.__store.reader_prefs_v1 = {
      ...sourceReaderPrefs,
      tts: { ...sourceReaderPrefs.tts, aiApiKey: 'TARGET_READER_SECRET' },
    };

    await importBackupZipMerge(entries);

    expect(chromeMock.__store.notion_oauth_token_v1).toMatchObject({
      accessToken: 'SOURCE_NOTION_ACCESS',
      connectionMethod: 'internal',
    });
    expect(chromeMock.__store.notion_oauth_pending_state).toBe('');
    expect(chromeMock.__store.notion_oauth_last_error).toBe('');
    expect(chromeMock.__store.feishu_oauth_token_v1).toMatchObject({
      accessToken: 'SOURCE_FEISHU_ACCESS',
      refreshToken: 'SOURCE_FEISHU_REFRESH',
    });
    expect(chromeMock.__store.feishu_oauth_client_secret).toBe('SOURCE_FEISHU_CLIENT_SECRET');
    expect(chromeMock.__store.obsidian_api_key).toBe('SOURCE_OBSIDIAN_SECRET');
    expect(chromeMock.__store.github_auth_state_v1).toEqual(sourceGithubAuth);
    expect((chromeMock.__store.reader_prefs_v1 as any).tts.aiApiKey).toBe('SOURCE_READER_SECRET');
  });

  it('round-trips complete provider continuity through a real ZIP transfer into an empty database', async () => {
    const chromeMock = mockChromeStorage({
      notion_oauth_client_id: 'client-a',
      notion_oauth_pending_state: 'pending-a',
      notion_oauth_last_error: 'error-a',
      notion_parent_page_id: 'parent-a',
      notion_oauth_token_v1: { accessToken: 'secret-a' },
    });
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const dbA = await openDb();
    const txA = dbA.transaction(['conversations', 'messages', 'sync_mappings'], 'readwrite');
    const conversationIdA = await reqToPromise<number>(
      txA.objectStore('conversations').add({
        id: 100,
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'continuity-round-trip',
        title: 'Continuity',
        url: 'https://chatgpt.com/c/continuity-round-trip',
        notionPageId: 'page-1',
        notionPageUrl: 'https://www.notion.so/workspace/page-1',
        notionWorkspaceSlug: 'workspace',
        feishuDocId: 'doc-1',
        warningFlags: [],
        lastActivityAt: 10,
      }) as any,
    );
    await reqToPromise(
      txA.objectStore('messages').add({
        id: 300,
        conversationId: conversationIdA,
        messageKey: 'm1',
        role: 'assistant',
        contentMarkdown: 'already synced',
        sequence: 1,
        updatedAt: 20,
      }) as any,
    );
    const mappingIdA = await reqToPromise<number>(
      txA.objectStore('sync_mappings').add({
        id: 200,
        source: 'chatgpt',
        conversationKey: 'continuity-round-trip',
        notionPageId: 'page-1',
        notionPageUrl: 'https://www.notion.so/workspace/page-1',
        notionWorkspaceSlug: 'workspace',
        lastSyncedMessageKey: 'm1',
        lastSyncedSequence: 1,
        lastSyncedAt: 100,
        lastSyncedMessageUpdatedAt: 20,
        notionSections: {
          conversations: { headingBlockId: 'heading-conversations', recoveredAt: 90 },
          comments: { headingBlockId: 'heading-comments' },
        },
        notionSectionCursors: {
          conversations: {
            lastSyncedMessageKey: 'm1',
            lastSyncedSequence: 1,
            lastSyncedMessageUpdatedAt: 20,
          },
        },
        notionSectionDigests: {
          article: { digest: 'article-digest', lastSyncedAt: 100 },
          comments: { digest: 'comments-digest', lastSyncedAt: 100 },
        },
        feishuDocId: 'doc-1',
        feishuLastContentHash: 'content-hash-1',
        futureProviderMetadata: { version: 3, nested: { keep: true } },
        updatedAt: 101,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      txA.oncomplete = () => resolve();
      txA.onerror = () => reject(txA.error);
      txA.onabort = () => reject(txA.error);
    });

    expect(conversationIdA).toBe(100);
    expect(mappingIdA).toBe(200);

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const bundlePath = String(manifest.sources?.[0]?.files?.[0] || '');
    const bundle = JSON.parse(new TextDecoder().decode(entries.get(bundlePath)!));
    const config = JSON.parse(new TextDecoder().decode(entries.get('config/storage-local.json')!));

    expect(bundle.syncMapping.id).toBeUndefined();
    expect(bundle.messages[0]).toMatchObject({ messageKey: 'm1', contentMarkdown: 'already synced' });
    expect(bundle.messages[0]).not.toHaveProperty('contentText');
    expect(bundle.syncMapping.futureProviderMetadata).toEqual({ version: 3, nested: { keep: true } });
    expect(config.storageLocal.notion_oauth_token_v1).toBeUndefined();

    // Browser B keeps its own secret while restoring A's portable, non-secret settings.
    chromeMock.__store.notion_oauth_token_v1 = { accessToken: 'secret-b' };
    chromeMock.__store.notion_oauth_pending_state = 'pending-b';
    chromeMock.__store.notion_oauth_last_error = 'error-b';
    delete chromeMock.__store.notion_oauth_client_id;
    delete chromeMock.__store.notion_parent_page_id;

    closeDbForTests();
    await deleteDb('webclipper');

    const stats = await importBackupZipMerge(entries);
    expect(stats.conversationsAdded).toBe(1);
    expect(stats.messagesAdded).toBe(1);
    expect(stats.mappingsAdded).toBe(1);

    const dbB = await openDb();
    const txB = dbB.transaction(['conversations', 'messages', 'sync_mappings'], 'readonly');
    const conversations = await reqToPromise<any[]>(txB.objectStore('conversations').getAll() as any);
    const messages = await reqToPromise<any[]>(txB.objectStore('messages').getAll() as any);
    const mappings = await reqToPromise<any[]>(txB.objectStore('sync_mappings').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      txB.oncomplete = () => resolve();
      txB.onerror = () => reject(txB.error);
      txB.onabort = () => reject(txB.error);
    });

    expect(conversations).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect(mappings).toHaveLength(1);
    expect(mappings[0].id).not.toBe(mappingIdA);
    expect(mappings[0]).toMatchObject({
      source: 'chatgpt',
      conversationKey: 'continuity-round-trip',
      notionPageId: 'page-1',
      notionPageUrl: 'https://www.notion.so/workspace/page-1',
      notionWorkspaceSlug: 'workspace',
      lastSyncedMessageKey: 'm1',
      lastSyncedSequence: 1,
      lastSyncedAt: 100,
      lastSyncedMessageUpdatedAt: 20,
      notionSections: {
        conversations: { headingBlockId: 'heading-conversations', recoveredAt: 90 },
        comments: { headingBlockId: 'heading-comments' },
      },
      notionSectionCursors: {
        conversations: {
          lastSyncedMessageKey: 'm1',
          lastSyncedSequence: 1,
          lastSyncedMessageUpdatedAt: 20,
        },
      },
      notionSectionDigests: {
        article: { digest: 'article-digest', lastSyncedAt: 100 },
        comments: { digest: 'comments-digest', lastSyncedAt: 100 },
      },
      feishuDocId: 'doc-1',
      feishuLastContentHash: 'content-hash-1',
      futureProviderMetadata: { version: 3, nested: { keep: true } },
    });
    expect(conversations[0]).toMatchObject({
      notionPageId: mappings[0].notionPageId,
      notionPageUrl: mappings[0].notionPageUrl,
      notionWorkspaceSlug: mappings[0].notionWorkspaceSlug,
      feishuDocId: mappings[0].feishuDocId,
    });
    expect(messages[0]).toMatchObject({
      conversationId: conversations[0].id,
      messageKey: 'm1',
      contentMarkdown: 'already synced',
    });
    expect(messages[0]).not.toHaveProperty('contentText');
    expect(chromeMock.__store.notion_oauth_token_v1).toEqual({ accessToken: 'secret-b' });
    expect(chromeMock.__store.notion_oauth_client_id).toBeUndefined();
    expect(chromeMock.__store.notion_oauth_pending_state).toBe('pending-b');
    expect(chromeMock.__store.notion_oauth_last_error).toBe('error-b');
    expect(chromeMock.__store.notion_parent_page_id).toBe('parent-a');

    const repeated = await importBackupZipMerge(entries);
    expect(repeated).toMatchObject({
      conversationsAdded: 0,
      conversationsUpdated: 0,
      messagesAdded: 0,
      messagesUpdated: 0,
      mappingsAdded: 0,
      mappingsUpdated: 0,
    });
  });

  it('restores historical comment activity without inventing zero timestamps and stays idempotent on re-import', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const seedTx = db.transaction(['conversations', 'article_comments'], 'readwrite');
    const conversationId = await reqToPromise<number>(
      seedTx.objectStore('conversations').add({
        sourceType: 'article',
        source: 'web',
        conversationKey: 'article:https://example.com/comment-activity-backup',
        title: 'Comment activity backup',
        url: 'https://example.com/comment-activity-backup',
        warningFlags: [],
        lastActivityAt: 10,
        listSourceKey: 'web',
        listSiteKey: 'domain:example.com',
      }) as IDBRequest<number>,
    );
    await reqToPromise(
      seedTx.objectStore('article_comments').add({
        parentId: null,
        conversationId,
        canonicalUrl: 'https://example.com/comment-activity-backup',
        authorName: '',
        quoteText: '',
        commentText: 'historical activity',
        locator: null,
        createdAt: 20,
        updatedAt: 20,
      }),
    );
    await reqToPromise(
      seedTx.objectStore('article_comments').add({
        parentId: null,
        conversationId,
        canonicalUrl: 'https://example.com/comment-activity-backup',
        authorName: '',
        quoteText: '',
        commentText: 'unknown historical activity',
        locator: null,
        createdAt: 0,
        updatedAt: 0,
      }),
    );
    await reqToPromise(
      seedTx.objectStore('article_comments').add({
        parentId: null,
        conversationId,
        canonicalUrl: 'https://example.com/comment-activity-backup',
        authorName: '',
        quoteText: 'highlight only',
        commentText: '',
        locator: {
          v: 1,
          env: 'app',
          quote: { type: 'TextQuoteSelector', exact: 'highlight only' },
          position: { type: 'TextPositionSelector', start: 0, end: 14 },
        },
        createdAt: 15,
        updatedAt: 15,
      }),
    );
    await new Promise<void>((resolve, reject) => {
      seedTx.oncomplete = () => resolve();
      seedTx.onerror = () => reject(seedTx.error);
      seedTx.onabort = () => reject(seedTx.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);

    closeDbForTests();
    await deleteDb('webclipper');

    const first = await importBackupZipMerge(entries);
    expect(first).toMatchObject({ commentsAdded: 3, commentsUpdated: 0 });

    const restoredDb = await openDb();
    const verifyTx = restoredDb.transaction(['conversations', 'article_comments'], 'readonly');
    const [restoredConversation] = await reqToPromise<any[]>(verifyTx.objectStore('conversations').getAll());
    const restoredComments = await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll());
    await new Promise<void>((resolve, reject) => {
      verifyTx.oncomplete = () => resolve();
      verifyTx.onerror = () => reject(verifyTx.error);
      verifyTx.onabort = () => reject(verifyTx.error);
    });

    expect(restoredConversation.lastActivityAt).toBe(20);
    expect(restoredComments.map((row) => row.createdAt).sort((left, right) => left - right)).toEqual([0, 15, 20]);

    const repeated = await importBackupZipMerge(entries);
    expect(repeated).toMatchObject({
      conversationsAdded: 0,
      conversationsUpdated: 0,
      commentsAdded: 0,
      commentsUpdated: 0,
      commentsSkipped: 3,
    });
    const [afterRepeat] = await reqToPromise<any[]>(
      (await openDb()).transaction(['conversations'], 'readonly').objectStore('conversations').getAll(),
    );
    expect(afterRepeat.lastActivityAt).toBe(20);
  });

  it('merges imported highlights by source identity when legacy and current representations differ', async () => {
    const { entries: fixtureEntries } = buildCurrentBackupFixtureEntries();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const buildEntries = (
      commentText: string,
      updatedAt = 100,
      uniqueKey = 'web||article:https://example.com/reload-free-article',
      imported = true,
      locator: unknown = null,
    ) => {
      const entries = new Map(fixtureEntries);
      const manifest = JSON.parse(decoder.decode(entries.get('manifest.json')!));
      manifest.counts.article_comments = 1;
      entries.set('manifest.json', encoder.encode(JSON.stringify(manifest)));
      entries.set(
        'assets/article-comments/index.json',
        encoder.encode(
          JSON.stringify({
            schemaVersion: 2,
            comments: [
              {
                commentId: 801,
                parentCommentId: null,
                uniqueKey,
                canonicalUrl: 'https://example.com/reload-free-article',
                authorName: 'Comment Author',
                ...(imported ? { importSource: 'dedao', importKey: 'line-1' } : {}),
                quoteText: 'Imported highlight',
                commentText,
                locator,
                createdAt: 100,
                updatedAt,
              },
            ],
          }),
        ),
      );
      return entries;
    };

    const current = await importBackupZipMerge(buildEntries(''));
    expect(current).toMatchObject({ commentsAdded: 1, commentsUpdated: 0 });

    const legacy = await importBackupZipMerge(buildEntries('划线', 100, 'legacy-web||legacy-article-key'));
    expect(legacy).toMatchObject({ commentsAdded: 0, commentsUpdated: 0, commentsSkipped: 1 });

    const db = await openDb();
    const transaction = db.transaction(['article_comments'], 'readonly');
    const rows = await reqToPromise<any[]>(transaction.objectStore('article_comments').getAll());
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      importSource: 'dedao',
      importKey: 'line-1',
      quoteText: 'Imported highlight',
      commentText: '',
    });

    const newer = await importBackupZipMerge(buildEntries('Source note added later', 101));
    expect(newer).toMatchObject({ commentsAdded: 0, commentsUpdated: 1 });
    const verifyUpdate = db.transaction(['article_comments'], 'readonly');
    const updatedRows = await reqToPromise<any[]>(verifyUpdate.objectStore('article_comments').getAll());
    await new Promise<void>((resolve, reject) => {
      verifyUpdate.oncomplete = () => resolve();
      verifyUpdate.onerror = () => reject(verifyUpdate.error);
      verifyUpdate.onabort = () => reject(verifyUpdate.error);
    });
    expect(updatedRows).toHaveLength(2);
    const importedRoot = updatedRows.find((row) => row.parentId == null && row.importSource === 'dedao');
    const importedComment = updatedRows.find((row) => Number(row.parentId) === Number(importedRoot?.id));
    expect(importedRoot).toMatchObject({ quoteText: 'Imported highlight', commentText: '' });
    expect(importedComment).toMatchObject({ quoteText: '', commentText: 'Source note added later' });

    const ordinary = await importBackupZipMerge(
      buildEntries('Source note added later', 101, 'web||article:https://example.com/reload-free-article', false),
    );
    expect(ordinary).toMatchObject({ commentsAdded: 1, commentsUpdated: 0 });
    const verifyNamespaces = db.transaction(['article_comments'], 'readonly');
    const separateRows = await reqToPromise<any[]>(verifyNamespaces.objectStore('article_comments').getAll());
    await new Promise<void>((resolve, reject) => {
      verifyNamespaces.oncomplete = () => resolve();
      verifyNamespaces.onerror = () => reject(verifyNamespaces.error);
      verifyNamespaces.onabort = () => reject(verifyNamespaces.error);
    });
    expect(separateRows).toHaveLength(3);
    expect(separateRows.filter((row) => row.importSource === 'dedao' && row.importKey === 'line-1')).toHaveLength(2);

    const anchoredLocator = {
      v: 1,
      env: 'app',
      quote: { type: 'TextQuoteSelector', exact: 'Imported highlight' },
      position: { type: 'TextPositionSelector', start: 0, end: 18 },
    };
    const anchored = buildEntries(
      'Anchored ordinary note',
      102,
      'web||article:https://example.com/reload-free-article',
      false,
      anchoredLocator,
    );
    expect(await importBackupZipMerge(anchored)).toMatchObject({ commentsAdded: 1, commentsUpdated: 0 });
    expect(await importBackupZipMerge(anchored)).toMatchObject({
      commentsAdded: 0,
      commentsUpdated: 0,
      commentsSkipped: 1,
    });
    const verifyAnchoredRepeat = db.transaction(['article_comments'], 'readonly');
    const anchoredRows = await reqToPromise<any[]>(verifyAnchoredRepeat.objectStore('article_comments').getAll());
    await new Promise<void>((resolve, reject) => {
      verifyAnchoredRepeat.oncomplete = () => resolve();
      verifyAnchoredRepeat.onerror = () => reject(verifyAnchoredRepeat.error);
      verifyAnchoredRepeat.onabort = () => reject(verifyAnchoredRepeat.error);
    });
    expect(anchoredRows).toHaveLength(5);
    const anchoredRoot = anchoredRows.find(
      (row) => row.parentId == null && row.locator?.quote?.exact === 'Imported highlight',
    );
    expect(anchoredRoot).toMatchObject({ quoteText: 'Imported highlight', commentText: '' });
    expect(
      anchoredRows.find(
        (row) => Number(row.parentId) === Number(anchoredRoot?.id) && row.commentText === 'Anchored ordinary note',
      ),
    ).toMatchObject({ quoteText: '', locator: null });
  });

  it('importBackupZipMerge restores image cache and rewrites only real Markdown asset images', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const t = db.transaction(['conversations', 'messages', 'sync_mappings', 'image_cache'], 'readwrite');
    const convId = await reqToPromise<number>(
      t.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'c1',
        title: 'Hello',
        url: 'https://x',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    const oldImgId = await reqToPromise<number>(
      t.objectStore('image_cache').add({
        conversationId: convId,
        url: 'https://img.example/x.png',
        blob: new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'image/png' }),
        byteSize: 4,
        contentType: 'image/png',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      t.objectStore('messages').add({
        conversationId: convId,
        messageKey: 'm1',
        role: 'user',
        contentMarkdown: [
          'hi',
          '',
          `![x](syncnos-asset://${oldImgId})`,
          `literal syncnos-asset://${oldImgId}`,
          `\`syncnos-asset://${oldImgId}\``,
          `\`![inline](syncnos-asset://${oldImgId})\``,
          '```md',
          `![fenced](syncnos-asset://${oldImgId})`,
          '```',
          `    ![indented](syncnos-asset://${oldImgId})`,
          '![malformed](syncnos-asset://nope)',
          '![zero](syncnos-asset://0)',
          '![unsafe](syncnos-asset://9007199254740992)',
        ].join('\n'),
        sequence: 1,
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      t.objectStore('messages').add({
        conversationId: convId,
        messageKey: 'm-newer-local',
        role: 'assistant',
        contentMarkdown: `backup body\n\n![x](syncnos-asset://${oldImgId})`,
        sequence: 2,
        updatedAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);

    closeDbForTests();
    await deleteDb('webclipper');

    const stats = await importBackupZipMerge(entries);
    expect(stats.conversationsAdded + stats.conversationsUpdated).toBeGreaterThanOrEqual(1);

    const db2 = await openDb();
    const t2 = db2.transaction(['messages', 'image_cache'], 'readonly');
    const msgs = await reqToPromise<any[]>(t2.objectStore('messages').getAll() as any);
    const assets = await reqToPromise<any[]>(t2.objectStore('image_cache').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      t2.oncomplete = () => resolve();
      t2.onerror = () => reject(t2.error);
      t2.onabort = () => reject(t2.error);
    });

    expect(msgs.length).toBe(2);
    expect(assets.length).toBe(1);
    const primaryMessage = msgs.find((message) => message.messageKey === 'm1');
    const md = String(primaryMessage?.contentMarkdown || '');
    const match = /syncnos-asset:\/\/(\d+)/.exec(md);
    expect(match).not.toBeNull();
    const referencedId = Number(match?.[1]);
    expect(assets.some((a) => Number(a.id) === referencedId)).toBe(true);
    expect(md).toContain(`literal syncnos-asset://${oldImgId}`);
    expect(md).toContain(`\`syncnos-asset://${oldImgId}\``);
    expect(md).toContain(`\`![inline](syncnos-asset://${oldImgId})\``);
    expect(md).toContain(`![fenced](syncnos-asset://${oldImgId})`);
    expect(md).toContain(`    ![indented](syncnos-asset://${oldImgId})`);
    expect(md).not.toContain('![malformed](syncnos-asset://nope)');
    expect(md).not.toContain('![zero](syncnos-asset://0)');
    expect(md).not.toContain('![unsafe](syncnos-asset://9007199254740992)');

    const newerLocal = msgs.find((message) => message.messageKey === 'm-newer-local');
    const localEditTx = db2.transaction(['messages', 'image_cache'], 'readwrite');
    const manualAssetId = Number(
      await reqToPromise(
        localEditTx.objectStore('image_cache').add({
          conversationId: convId,
          url: 'https://img.example/user-selected.png',
          blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
          byteSize: 4,
          contentType: 'image/png',
          createdAt: 2,
          updatedAt: 2,
        }) as any,
      ),
    );
    const localMarkdown = `backup body\n\n![x](syncnos-asset://${manualAssetId})`;
    await reqToPromise(
      localEditTx.objectStore('messages').put({
        ...newerLocal,
        contentMarkdown: localMarkdown,
        updatedAt: 999,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      localEditTx.oncomplete = () => resolve();
      localEditTx.onerror = () => reject(localEditTx.error);
      localEditTx.onabort = () => reject(localEditTx.error);
    });

    const olderBackupStats = await importBackupZipMerge(entries);
    expect(olderBackupStats.messagesUpdated).toBe(0);
    const preservedLocalTx = db2.transaction(['messages'], 'readonly');
    const preservedLocal = await reqToPromise<any>(
      preservedLocalTx
        .objectStore('messages')
        .index('by_conversationId_messageKey')
        .get([convId, 'm-newer-local']) as any,
    );
    await new Promise<void>((resolve, reject) => {
      preservedLocalTx.oncomplete = () => resolve();
      preservedLocalTx.onerror = () => reject(preservedLocalTx.error);
      preservedLocalTx.onabort = () => reject(preservedLocalTx.error);
    });
    expect(preservedLocal).toMatchObject({
      contentMarkdown: localMarkdown,
      updatedAt: 999,
    });
    expect(preservedLocal).not.toHaveProperty('contentText');

    const deleteAssetTx = db2.transaction(['image_cache'], 'readwrite');
    deleteAssetTx.objectStore('image_cache').delete(referencedId);
    deleteAssetTx.objectStore('image_cache').delete(manualAssetId);
    await new Promise<void>((resolve, reject) => {
      deleteAssetTx.oncomplete = () => resolve();
      deleteAssetTx.onerror = () => reject(deleteAssetTx.error);
      deleteAssetTx.onabort = () => reject(deleteAssetTx.error);
    });

    const repeatedStats = await importBackupZipMerge(entries);
    expect(repeatedStats.messagesUpdated).toBe(1);

    const restoredAgainTx = db2.transaction(['messages', 'image_cache'], 'readonly');
    const restoredAgainMessages = await reqToPromise<any[]>(restoredAgainTx.objectStore('messages').getAll() as any);
    const restoredAgainAssets = await reqToPromise<any[]>(restoredAgainTx.objectStore('image_cache').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      restoredAgainTx.oncomplete = () => resolve();
      restoredAgainTx.onerror = () => reject(restoredAgainTx.error);
      restoredAgainTx.onabort = () => reject(restoredAgainTx.error);
    });

    expect(restoredAgainAssets).toHaveLength(1);
    expect(Number(restoredAgainAssets[0]?.id)).not.toBe(referencedId);
    const restoredAgainPrimary = restoredAgainMessages.find((message) => message.messageKey === 'm1');
    const restoredAgainMarkdown = String(restoredAgainPrimary?.contentMarkdown || '');
    const remapped = /syncnos-asset:\/\/(\d+)/.exec(restoredAgainMarkdown);
    expect(Number(remapped?.[1])).toBe(Number(restoredAgainAssets[0]?.id));
    expect(restoredAgainMarkdown).toContain(`literal syncnos-asset://${oldImgId}`);
    expect(restoredAgainMarkdown).toContain(`\`syncnos-asset://${oldImgId}\``);
    expect(restoredAgainMarkdown).toContain(`\`![inline](syncnos-asset://${oldImgId})\``);
    expect(restoredAgainMarkdown).toContain(`![fenced](syncnos-asset://${oldImgId})`);
    expect(restoredAgainMarkdown).toContain(`    ![indented](syncnos-asset://${oldImgId})`);
  });

  it('importBackupZipMerge rejects a missing current manifest-declared conversations index', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const tx = db.transaction(['conversations'], 'readwrite');
    await reqToPromise(
      tx.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'missing-conversations-index',
        title: 'Missing conversations index',
        url: 'https://example.com/missing-conversations-index',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const indexPath = String(manifest.index?.conversationsCsvPath || '');
    entries.delete(indexPath);

    await expect(importBackupZipMerge(entries)).rejects.toThrow(`Missing entry: ${indexPath}`);
  });

  it('importBackupZipMerge rejects a missing manifest-declared image index', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const tx = db.transaction(['conversations'], 'readwrite');
    await reqToPromise(
      tx.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'missing-index',
        title: 'Missing index',
        url: 'https://example.com/missing-index',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const indexPath = String(manifest.assets?.imageCacheIndexPath || '');
    entries.delete(indexPath);

    await expect(importBackupZipMerge(entries)).rejects.toThrow(`Missing entry: ${indexPath}`);
  });

  it('importBackupZipMerge tolerates missing image blob and falls back to https url', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const t = db.transaction(['conversations', 'messages', 'image_cache'], 'readwrite');
    const convId = await reqToPromise<number>(
      t.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'c1',
        title: 'Hello',
        url: 'https://x',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    const oldImgId = await reqToPromise<number>(
      t.objectStore('image_cache').add({
        conversationId: convId,
        url: 'https://img.example/x.png',
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      t.objectStore('messages').add({
        conversationId: convId,
        messageKey: 'm1',
        role: 'user',
        contentMarkdown: `hi\n\n![x](syncnos-asset://${oldImgId})`,
        sequence: 1,
        updatedAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);

    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const indexPath = String(manifest.assets?.imageCacheIndexPath || '');
    const indexDoc = JSON.parse(new TextDecoder().decode(entries.get(indexPath)!));
    const blobPath = String(indexDoc.assets?.[0]?.blobPath || '');
    if (blobPath) entries.delete(blobPath);

    closeDbForTests();
    await deleteDb('webclipper');

    await importBackupZipMerge(entries);

    const db2 = await openDb();
    const t2 = db2.transaction(['messages', 'image_cache'], 'readonly');
    const msgs = await reqToPromise<any[]>(t2.objectStore('messages').getAll() as any);
    const assets = await reqToPromise<any[]>(t2.objectStore('image_cache').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      t2.oncomplete = () => resolve();
      t2.onerror = () => reject(t2.error);
      t2.onabort = () => reject(t2.error);
    });

    expect(assets.length).toBe(0);
    expect(String(msgs[0].contentMarkdown || '')).toContain('https://img.example/x.png');
  });

  it('scopes asset remap and fallback by backup conversation uniqueKey', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const tx = db.transaction(['conversations', 'messages', 'image_cache'], 'readwrite');
    const conversationA = await reqToPromise<number>(
      tx.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'asset-scope-a',
        title: 'A',
        url: 'https://example.com/a',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    const conversationB = await reqToPromise<number>(
      tx.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'asset-scope-b',
        title: 'B',
        url: 'https://example.com/b',
        warningFlags: [],
        lastActivityAt: 2,
      }) as any,
    );
    const assetA = await reqToPromise<number>(
      tx.objectStore('image_cache').add({
        conversationId: conversationA,
        url: 'https://img.example/a.png',
        blob: new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    const assetB = await reqToPromise<number>(
      tx.objectStore('image_cache').add({
        conversationId: conversationB,
        url: 'https://img.example/b.png',
        blob: new Blob([Uint8Array.from([4, 5, 6])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
        createdAt: 2,
        updatedAt: 2,
      }) as any,
    );
    await reqToPromise(
      tx.objectStore('messages').add({
        conversationId: conversationA,
        messageKey: 'a1',
        role: 'assistant',
        contentMarkdown: `A\n\n![own-a](syncnos-asset://${assetA})`,
        sequence: 1,
        updatedAt: 1,
      }) as any,
    );
    await reqToPromise(
      tx.objectStore('messages').add({
        conversationId: conversationB,
        messageKey: 'b1',
        role: 'assistant',
        contentMarkdown: `B\n\n![own-b](syncnos-asset://${assetB})`,
        sequence: 1,
        updatedAt: 2,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const bundlePaths = (manifest.sources || []).flatMap((group: any) => group.files || []);
    let bundlePathA = '';
    for (const path of bundlePaths) {
      const bundle = JSON.parse(new TextDecoder().decode(entries.get(String(path))!));
      if (bundle?.conversation?.conversationKey === 'asset-scope-a') {
        bundlePathA = String(path);
        bundle.messages[0].contentMarkdown = [
          `![own-a](syncnos-asset://${assetA})`,
          `![cross-b](syncnos-asset://${assetB})`,
          `literal syncnos-asset://${assetB}`,
        ].join('\n');
        entries.set(bundlePathA, new TextEncoder().encode(JSON.stringify(bundle)));
      }
    }
    expect(bundlePathA).not.toBe('');

    const imageIndexPath = String(manifest.assets?.imageCacheIndexPath || '');
    const imageIndex = JSON.parse(new TextDecoder().decode(entries.get(imageIndexPath)!));
    const assetBIndex = imageIndex.assets.find((asset: any) => Number(asset.assetId) === Number(assetB));
    expect(assetBIndex).toBeTruthy();
    const assetBBlobPath = String(assetBIndex?.blobPath || '');
    if (assetBBlobPath) entries.delete(assetBBlobPath);

    closeDbForTests();
    await deleteDb('webclipper');
    await importBackupZipMerge(entries);

    const restoredDb = await openDb();
    const readTx = restoredDb.transaction(['conversations', 'messages', 'image_cache'], 'readonly');
    const conversations = await reqToPromise<any[]>(readTx.objectStore('conversations').getAll() as any);
    const messages = await reqToPromise<any[]>(readTx.objectStore('messages').getAll() as any);
    const assets = await reqToPromise<any[]>(readTx.objectStore('image_cache').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      readTx.oncomplete = () => resolve();
      readTx.onerror = () => reject(readTx.error);
      readTx.onabort = () => reject(readTx.error);
    });

    const restoredA = conversations.find((conversation) => conversation.conversationKey === 'asset-scope-a');
    const restoredB = conversations.find((conversation) => conversation.conversationKey === 'asset-scope-b');
    const messageA = messages.find((message) => Number(message.conversationId) === Number(restoredA?.id));
    const messageB = messages.find((message) => Number(message.conversationId) === Number(restoredB?.id));
    const markdownA = String(messageA?.contentMarkdown || '');
    const markdownB = String(messageB?.contentMarkdown || '');
    const ownARef = /!\[own-a\]\(syncnos-asset:\/\/(\d+)\)/.exec(markdownA);
    const restoredAssetAId = Number(ownARef?.[1]);

    expect(restoredAssetAId).toBeGreaterThan(0);
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({
      id: restoredAssetAId,
      conversationId: restoredA.id,
      url: 'https://img.example/a.png',
    });
    expect(markdownA).toContain('![cross-b](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)');
    expect(markdownA).not.toContain('https://img.example/b.png');
    expect(markdownA).toContain(`literal syncnos-asset://${assetB}`);
    expect(markdownB).toContain('![own-b](https://img.example/b.png)');
  });

  it('importBackupZipMerge rejects a missing manifest-declared conversation bundle', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const tx = db.transaction(['conversations'], 'readwrite');
    await reqToPromise(
      tx.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'missing-bundle',
        title: 'Missing bundle',
        url: 'https://example.com/missing-bundle',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const bundlePath = String(manifest.sources?.[0]?.files?.[0] || '');
    entries.delete(bundlePath);

    await expect(importBackupZipMerge(entries)).rejects.toThrow(`Missing entry: ${bundlePath}`);
  });

  it('importBackupZipMerge does not scan undeclared bundle paths when the manifest path is wrong', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const tx = db.transaction(['conversations'], 'readwrite');
    await reqToPromise(
      tx.objectStore('conversations').add({
        sourceType: 'chat',
        source: 'notionai',
        conversationKey: 'wrong-manifest-path',
        title: 'Wrong manifest path',
        url: 'https://example.com/wrong-manifest-path',
        warningFlags: [],
        lastActivityAt: 1,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    const exported = await exportBackupZip();
    const entries = await extractZipEntries(exported.blob);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    const declaredPath = String(manifest.sources?.[0]?.files?.[0] || '');
    const actual = entries.get(declaredPath)!;
    entries.delete(declaredPath);
    entries.set('sources/notionai/mojibake-fallback.json', actual);

    await expect(importBackupZipMerge(entries)).rejects.toThrow(`Missing entry: ${declaredPath}`);
  });

  it('coalesces legacy duplicate article bundles before attaching URL-only legacy comments', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const enc = new TextEncoder();
    const files = ['sources/web/a.json', 'sources/web/b.json'];
    const manifest = {
      backupSchemaVersion: 3,
      exportedAt: '2026-07-14T00:00:00.000Z',
      db: { name: 'webclipper', version: 13 },
      counts: { conversations: 2, messages: 0, sync_mappings: 0, image_cache: 0, article_comments: 1 },
      config: { storageLocalPath: 'config/storage-local.json' },
      index: { conversationsCsvPath: 'sources/conversations.csv' },
      sources: [{ source: 'web', conversationCount: 2, files }],
      assets: {
        imageCacheIndexPath: 'assets/image-cache/index.json',
        articleCommentsIndexPath: 'assets/article-comments/index.json',
      },
    };
    const conversation = (conversationKey: string) => ({
      schemaVersion: 1,
      conversation: {
        sourceType: 'article',
        source: 'web',
        conversationKey,
        title: conversationKey,
        url: 'https://example.com/shared',
        warningFlags: [],
        lastActivityAt: 1,
      },
      messages: [],
      syncMapping: null,
    });
    const comments = {
      schemaVersion: 2,
      comments: [
        {
          commentId: 1,
          parentCommentId: null,
          uniqueKey: '',
          canonicalUrl: 'https://example.com/shared',
          quoteText: 'quote',
          commentText: 'legacy',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };
    const entries = new Map<string, Uint8Array>([
      ['manifest.json', enc.encode(JSON.stringify(manifest))],
      ['config/storage-local.json', enc.encode(JSON.stringify({ schemaVersion: 1, storageLocal: {} }))],
      ['sources/conversations.csv', enc.encode('source,conversationKey\n')],
      ['assets/image-cache/index.json', enc.encode(JSON.stringify({ schemaVersion: 1, assets: [] }))],
      [files[0]!, enc.encode(JSON.stringify(conversation('a')))],
      [files[1]!, enc.encode(JSON.stringify(conversation('b')))],
      ['assets/article-comments/index.json', enc.encode(JSON.stringify(comments))],
    ]);

    const stats = await importBackupZipMerge(entries);
    expect(stats.commentsAdded).toBe(1);
    const db = await openDb();
    const tx = db.transaction(['conversations', 'article_comments'], 'readonly');
    const conversations = await reqToPromise<any[]>(tx.objectStore('conversations').getAll());
    const rows = await reqToPromise<any[]>(tx.objectStore('article_comments').getAll());
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({
      source: 'web',
      conversationKey: 'article:https://example.com/shared',
      url: 'https://example.com/shared',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.conversationId).toBe(conversations[0]?.id);

    const repeated = await importBackupZipMerge(entries);
    expect(repeated.commentsAdded).toBe(0);
    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['conversations', 'article_comments'], 'readonly');
    expect(await reqToPromise<any[]>(verifyTx.objectStore('conversations').getAll())).toHaveLength(1);
    expect(await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll())).toHaveLength(1);
  });

  it('keeps committed ZIP conversations when progress listeners fail', async () => {
    const encoder = new TextEncoder();
    const entryPath = 'sources/chatgpt/progress.json';
    const entries = new Map<string, Uint8Array>([
      [
        'manifest.json',
        encoder.encode(
          JSON.stringify({
            backupSchemaVersion: 3,
            exportedAt: '2026-08-29T00:00:00.000Z',
            db: { name: 'webclipper', version: 13 },
            counts: { conversations: 1, messages: 0, sync_mappings: 0, image_cache: 0, article_comments: 0 },
            config: { storageLocalPath: 'config/storage-local.json' },
            index: { conversationsCsvPath: 'sources/conversations.csv' },
            sources: [{ source: 'chatgpt', conversationCount: 1, files: [entryPath] }],
            assets: {
              imageCacheIndexPath: 'assets/image-cache/index.json',
              articleCommentsIndexPath: 'assets/article-comments/index.json',
            },
          }),
        ),
      ],
      ['config/storage-local.json', encoder.encode(JSON.stringify({ schemaVersion: 1, storageLocal: {} }))],
      ['sources/conversations.csv', encoder.encode('source,conversationKey\n')],
      ['assets/image-cache/index.json', encoder.encode(JSON.stringify({ schemaVersion: 1, assets: [] }))],
      ['assets/article-comments/index.json', encoder.encode(JSON.stringify({ schemaVersion: 2, comments: [] }))],
      [
        entryPath,
        encoder.encode(
          JSON.stringify({
            schemaVersion: 1,
            conversation: {
              id: 99,
              sourceType: 'chat',
              source: 'chatgpt',
              conversationKey: 'zip-progress',
              title: 'Progress',
              url: 'https://chatgpt.com/c/zip-progress',
              lastActivityAt: 10,
            },
            messages: [],
            syncMapping: null,
          }),
        ),
      ],
    ]);

    await expect(
      importBackupZipMerge(entries, () => {
        throw new Error('sync listener failure');
      }),
    ).resolves.toMatchObject({ conversationsAdded: 1 });
    await expect(
      importBackupZipMerge(entries, (() => Promise.reject(new Error('async listener failure'))) as any),
    ).resolves.toMatchObject({
      conversationsAdded: 0,
      conversationsUpdated: 0,
    });
  });

  it('rejects legacy text-only message bodies without partially importing the conversation', async () => {
    const encoder = new TextEncoder();
    const entryPath = 'sources/chatgpt/legacy-text-only.json';
    const buildEntries = (body: string, updatedAt: number) =>
      new Map<string, Uint8Array>([
        [
          'manifest.json',
          encoder.encode(
            JSON.stringify({
              backupSchemaVersion: 3,
              exportedAt: '2026-08-29T00:00:00.000Z',
              db: { name: 'webclipper', version: 13 },
              counts: { conversations: 1, messages: 1, sync_mappings: 0, image_cache: 0, article_comments: 0 },
              config: { storageLocalPath: 'config/storage-local.json' },
              index: { conversationsCsvPath: 'sources/conversations.csv' },
              sources: [{ source: 'chatgpt', conversationCount: 1, files: [entryPath] }],
              assets: {
                imageCacheIndexPath: 'assets/image-cache/index.json',
                articleCommentsIndexPath: 'assets/article-comments/index.json',
              },
            }),
          ),
        ],
        ['config/storage-local.json', encoder.encode(JSON.stringify({ schemaVersion: 1, storageLocal: {} }))],
        ['sources/conversations.csv', encoder.encode('source,conversationKey\n')],
        ['assets/image-cache/index.json', encoder.encode(JSON.stringify({ schemaVersion: 1, assets: [] }))],
        ['assets/article-comments/index.json', encoder.encode(JSON.stringify({ schemaVersion: 2, comments: [] }))],
        [
          entryPath,
          encoder.encode(
            JSON.stringify({
              schemaVersion: 1,
              conversation: {
                sourceType: 'chat',
                source: 'chatgpt',
                conversationKey: 'zip-legacy-text-only',
                title: 'Legacy text-only ZIP',
                url: 'https://chatgpt.com/c/zip-legacy-text-only',
                lastActivityAt: 10,
              },
              messages: [
                {
                  messageKey: 'm1',
                  role: 'user',
                  contentText: body,
                  contentMarkdown: '',
                  sequence: 1,
                  updatedAt,
                },
              ],
              syncMapping: null,
            }),
          ),
        ],
      ]);

    await expect(importBackupZipMerge(buildEntries('stable', 10))).rejects.toThrow(
      'Legacy message contentText is unsupported',
    );

    const db = await openDb();
    const tx = db.transaction(['conversations', 'messages'], 'readonly');
    const conversations = await reqToPromise<any[]>(tx.objectStore('conversations').getAll() as any);
    const messages = await reqToPromise<any[]>(tx.objectStore('messages').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    expect(conversations).toEqual([]);
    expect(messages).toEqual([]);
  });

  it('importBackupZipMerge keeps provider states atomic and mirrors the final targets', async () => {
    const chromeMock = mockChromeStorage();
    // @ts-expect-error test global
    globalThis.chrome = chromeMock;
    // @ts-expect-error test global
    globalThis.browser = undefined;

    const db = await openDb();
    const seedTx = db.transaction(['conversations', 'sync_mappings'], 'readwrite');
    for (const key of ['same', 'different']) {
      await reqToPromise(
        seedTx.objectStore('conversations').add({
          sourceType: 'chat',
          source: 'chatgpt',
          conversationKey: key,
          title: key,
          url: `https://example.com/${key}`,
          notionPageId: key === 'same' ? 'page-same' : 'page-local',
          notionPageUrl: key === 'same' ? 'https://notion.so/old-same' : 'https://notion.so/page-local',
          notionWorkspaceSlug: 'local-ws',
          feishuDocId: key === 'same' ? 'doc-same' : 'doc-local',
          lastActivityAt: 1,
        }) as any,
      );
    }
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'chatgpt',
        conversationKey: 'same',
        notionPageId: 'page-same',
        notionPageUrl: 'https://notion.so/old-same',
        notionWorkspaceSlug: 'old-ws',
        lastSyncedMessageKey: 'local-m1',
        lastSyncedSequence: 1,
        lastSyncedAt: 10,
        notionSections: { conversations: { headingBlockId: 'local-heading' } },
        notionSectionCursors: { conversations: { lastSyncedMessageKey: 'local-m1', lastSyncedSequence: 1 } },
        feishuDocId: 'doc-same',
        feishuLastContentHash: 'local-hash',
        localOnly: 'keep',
        updatedAt: 500,
      }) as any,
    );
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'chatgpt',
        conversationKey: 'different',
        notionPageId: 'page-local',
        notionPageUrl: 'https://notion.so/page-local',
        notionWorkspaceSlug: 'local-ws',
        lastSyncedMessageKey: 'local-m2',
        lastSyncedSequence: 2,
        lastSyncedAt: 20,
        notionSections: { conversations: { headingBlockId: 'local-heading-2' } },
        feishuDocId: 'doc-local',
        feishuLastContentHash: 'local-hash-2',
        updatedAt: 20,
      }) as any,
    );
    await new Promise<void>((resolve, reject) => {
      seedTx.oncomplete = () => resolve();
      seedTx.onerror = () => reject(seedTx.error);
      seedTx.onabort = () => reject(seedTx.error);
    });

    const bundles = [
      {
        key: 'same',
        mapping: {
          source: 'chatgpt',
          conversationKey: 'same',
          notionPageId: 'page-same',
          notionPageUrl: 'https://notion.so/new-same',
          notionWorkspaceSlug: 'new-ws',
          lastSyncedMessageKey: 'incoming-m9',
          lastSyncedSequence: 9,
          lastSyncedAt: 100,
          notionSections: { conversations: { headingBlockId: 'incoming-heading' } },
          notionSectionCursors: { conversations: { lastSyncedMessageKey: 'incoming-m9', lastSyncedSequence: 9 } },
          feishuDocId: 'doc-same',
          feishuLastContentHash: 'incoming-hash',
          incomingOnly: 'filled',
          updatedAt: 100,
        },
      },
      {
        key: 'different',
        mapping: {
          source: 'chatgpt',
          conversationKey: 'different',
          notionPageId: 'page-other',
          notionPageUrl: 'https://notion.so/page-other',
          notionWorkspaceSlug: 'other-ws',
          lastSyncedMessageKey: 'incoming-other',
          lastSyncedSequence: 99,
          lastSyncedAt: 999,
          notionSections: { conversations: { headingBlockId: 'other-heading' } },
          feishuDocId: 'doc-other',
          feishuLastContentHash: 'other-hash',
          incomingOnly: 'filled-different',
          updatedAt: 999,
        },
      },
    ];
    const files = bundles.map((item) => `sources/chatgpt/${item.key}.json`);
    const manifest = {
      backupSchemaVersion: 3,
      exportedAt: '2026-08-21T00:00:00.000Z',
      db: { name: 'webclipper', version: 13 },
      counts: { conversations: 2, messages: 0, sync_mappings: 2, image_cache: 0, article_comments: 0 },
      config: { storageLocalPath: 'config/storage-local.json' },
      index: { conversationsCsvPath: 'sources/conversations.csv' },
      sources: [{ source: 'chatgpt', conversationCount: 2, files }],
      assets: {
        imageCacheIndexPath: 'assets/image-cache/index.json',
        articleCommentsIndexPath: 'assets/article-comments/index.json',
      },
    };
    const enc = new TextEncoder();
    const entries = new Map<string, Uint8Array>([
      ['manifest.json', enc.encode(JSON.stringify(manifest))],
      ['config/storage-local.json', enc.encode(JSON.stringify({ schemaVersion: 1, storageLocal: {} }))],
      ['sources/conversations.csv', enc.encode('source,conversationKey\n')],
      ['assets/image-cache/index.json', enc.encode(JSON.stringify({ schemaVersion: 1, assets: [] }))],
      ['assets/article-comments/index.json', enc.encode(JSON.stringify({ schemaVersion: 2, comments: [] }))],
    ]);
    bundles.forEach((item, index) => {
      entries.set(
        files[index]!,
        enc.encode(
          JSON.stringify({
            schemaVersion: 1,
            conversation: {
              sourceType: 'chat',
              source: 'chatgpt',
              conversationKey: item.key,
              title: item.key,
              url: `https://example.com/${item.key}`,
              lastActivityAt: 2,
            },
            messages: [],
            syncMapping: item.mapping,
          }),
        ),
      );
    });

    await importBackupZipMerge(entries);

    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['conversations', 'sync_mappings'], 'readonly');
    const conversations = await reqToPromise<any[]>(verifyTx.objectStore('conversations').getAll() as any);
    const mappings = await reqToPromise<any[]>(verifyTx.objectStore('sync_mappings').getAll() as any);
    await new Promise<void>((resolve, reject) => {
      verifyTx.oncomplete = () => resolve();
      verifyTx.onerror = () => reject(verifyTx.error);
      verifyTx.onabort = () => reject(verifyTx.error);
    });

    const sameMapping = mappings.find((row) => row.conversationKey === 'same');
    expect(sameMapping).toMatchObject({
      notionPageId: 'page-same',
      notionPageUrl: 'https://notion.so/new-same',
      notionWorkspaceSlug: 'new-ws',
      lastSyncedMessageKey: 'incoming-m9',
      notionSections: { conversations: { headingBlockId: 'incoming-heading' } },
      feishuDocId: 'doc-same',
      feishuLastContentHash: 'local-hash',
      localOnly: 'keep',
      incomingOnly: 'filled',
      updatedAt: 500,
    });
    const sameConversation = conversations.find((row) => row.conversationKey === 'same');
    expect(sameConversation).toMatchObject({
      notionPageId: 'page-same',
      notionPageUrl: 'https://notion.so/new-same',
      notionWorkspaceSlug: 'new-ws',
      feishuDocId: 'doc-same',
    });

    const differentMapping = mappings.find((row) => row.conversationKey === 'different');
    expect(differentMapping).toMatchObject({
      notionPageId: 'page-local',
      notionPageUrl: 'https://notion.so/page-local',
      notionWorkspaceSlug: 'local-ws',
      lastSyncedMessageKey: 'local-m2',
      notionSections: { conversations: { headingBlockId: 'local-heading-2' } },
      feishuDocId: 'doc-local',
      feishuLastContentHash: 'local-hash-2',
      incomingOnly: 'filled-different',
      updatedAt: 999,
    });
    const differentConversation = conversations.find((row) => row.conversationKey === 'different');
    expect(differentConversation).toMatchObject({
      notionPageId: 'page-local',
      notionPageUrl: 'https://notion.so/page-local',
      notionWorkspaceSlug: 'local-ws',
      feishuDocId: 'doc-local',
    });
  });
});
