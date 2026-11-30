import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { createCollectorEnv } from '@collectors/collector-env';
import { createChatgptCollectorDef } from '@collectors/chatgpt/chatgpt-collector';
import { closeDbForTests, openDb, DB_NAME } from '@platform/idb/schema';
import { createBackgroundRouter } from '@platform/messaging/background-router';
import { createCurrentPageCaptureService } from '@services/bootstrap/current-page-capture';
import { registerConversationHandlers } from '@services/conversations/background/handlers';
import { getConversationDetail } from '@services/conversations/data/storage';
import {
  getConversationById,
  syncConversationMessages,
  upsertConversation,
} from '@services/conversations/data/storage-idb';
import { getImageCacheAssetById } from '@services/conversations/data/image-cache-read';
import { CHATGPT_DOM_HISTORY_VERSION } from '@services/conversations/domain/models';
import normalize from '@services/shared/normalize';
import { collectMarkdownImageReferences } from '@services/shared/markdown-image-references';
import { parseSyncnosAssetId } from '@services/shared/syncnos-asset-uri';
import { buildConversationsMarkdownZipExport } from '@services/sync/local/markdown-export';
import { extractZipEntries } from '@services/sync/backup/zip-utils';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const url = 'https://chatgpt.com/c/dom-upload-integration';
const key = 'dom-upload-integration';

async function deleteDb() {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

beforeEach(async () => {
  closeDbForTests();
  vi.stubGlobal('indexedDB', indexedDB);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  await deleteDb();
  vi.stubGlobal('location', new URL(url));
  vi.stubGlobal('chrome', {
    runtime: { lastError: null },
    storage: { local: { get: (_keys: string[], callback: (values: object) => void) => callback({}) } },
  });
});

afterEach(async () => {
  closeDbForTests();
  await deleteDb();
  vi.unstubAllGlobals();
});

function turn(index: number, question: string, attachment = '') {
  return `<div data-turn-key="turn-${index}">
    <div data-content-search-turn-key="fallback-turn-${index}">
      <div data-chatgpt-search-unit-key="turn-${index}:0:user" data-chatgpt-search-message-ids="u${index}">
        ${attachment}<div data-user-message-bubble><div class="whitespace-pre-wrap">${question}</div></div>
      </div>
      <div data-chatgpt-search-unit-key="turn-${index}:1:assistant" data-chatgpt-search-message-ids="a${index}">
        <div data-chatgpt-selection-message-id="a${index}">
          <div data-markdown-text-style="assistant-message" data-markdown-text-tone="primary"><p>Answer ${index}</p></div>
        </div>
      </div>
    </div>
  </div>`;
}

describe('ChatGPT DOM attachment capture and local export', () => {
  it('repairs an already saved conversation, caches exact source bytes, and exports an actual PNG', async () => {
    const dom = new JSDOM(
      `<main>${turn(0, 'What is this?', '<button aria-label="User attachment"><img src="blob:https://chatgpt.com/upload"></button>')}${turn(1, 'Another question')}</main>`,
      { url },
    );
    dom.window.scrollTo = vi.fn();
    const fetch = vi.fn(async () => ({
      ok: true,
      blob: async () => new dom.window.Blob([png], { type: 'image/png' }),
    }));
    (dom.window as any).fetch = fetch;
    const def = createChatgptCollectorDef(
      createCollectorEnv({
        window: dom.window as any,
        document: dom.window.document,
        location: dom.window.location,
        normalize,
      }),
    );
    const prepare = vi.fn((options: any) =>
      def.collector.prepareManualCapture({
        ...options,
        stableSamples: 1,
        pollMs: 0,
      }),
    );
    const router = createBackgroundRouter({
      fallback: (message: any) => ({ ok: false, error: { message: `unknown: ${message.type}` } }),
    });
    registerConversationHandlers(router as any, {
      onConversationChanged: async () => {},
      onRemoteCleanupPending: async () => {},
      scheduleImageBackfill: async () => {},
    });
    const capture = createCurrentPageCaptureService({
      runtime: { send: (type, payload) => router.dispatch({ type, ...payload }) },
      collectorsRegistry: {
        pickActive: () => ({ ...def, collector: { ...def.collector, prepareManualCapture: prepare } }),
      },
      videoCapture: { captureVideoTranscript: vi.fn() as any },
    });

    const conversation = await upsertConversation({ source: 'chatgpt', sourceType: 'chat', conversationKey: key, url });
    await syncConversationMessages(
      conversation.id,
      [
        { messageKey: 'u0', role: 'user', contentMarkdown: 'What is this?', sequence: 0, updatedAt: 1 },
        { messageKey: 'a0', role: 'assistant', contentMarkdown: 'Richer **API** answer', sequence: 1, updatedAt: 2 },
        { messageKey: 'u1', role: 'user', contentMarkdown: 'Another question', sequence: 2, updatedAt: 3 },
        { messageKey: 'a1', role: 'assistant', contentMarkdown: 'Answer 1', sequence: 3, updatedAt: 4 },
      ],
      { domHistoryVerified: true },
    );
    // Model an existing installation's pre-attachment history certification.
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('conversations', 'readwrite');
      const store = tx.objectStore('conversations');
      const read = store.get(conversation.id);
      read.onsuccess = () => store.put({ ...read.result, chatgptDomHistoryVerified: true });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const result = await capture.captureCurrentPage();
    expect(result.conversationId).toBe(conversation.id);
    expect(prepare.mock.calls[0][0]).not.toHaveProperty('savedTailMessageKey');
    const detail = await getConversationDetail(conversation.id);
    expect(detail.messages.map((message) => message.messageKey)).toEqual(['u0', 'a0', 'u1', 'a1']);
    expect(detail.messages[1].contentMarkdown).toBe('Richer **API** answer');
    const markdown = detail.messages[0].contentMarkdown!;
    const refs = collectMarkdownImageReferences(markdown);
    expect(refs).toHaveLength(1);
    const assetId = parseSyncnosAssetId(refs[0].target)!;
    expect(assetId).toBeGreaterThan(0);
    expect(markdown).not.toContain('blob:');
    expect(detail.messages[0].updatedAt).toBe(1);
    const asset = await getImageCacheAssetById({ id: assetId, conversationId: conversation.id });
    expect(asset?.contentType).toBe('image/png');
    expect(Buffer.from(await asset!.blob.arrayBuffer())).toEqual(png);
    const savedConversation = (await getConversationById(conversation.id))!;
    expect(savedConversation.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);

    const exported = await buildConversationsMarkdownZipExport({
      conversations: [savedConversation],
      loadConversationDetail: getConversationDetail,
    });
    const entries = await extractZipEntries(exported.zipBlob);
    const pngPath = [...entries.keys()].find((name) => name.endsWith('.png'))!;
    const mdPath = [...entries.keys()].find((name) => name.endsWith('.md'))!;
    expect(Buffer.from(entries.get(pngPath)!)).toEqual(png);
    expect(new TextDecoder().decode(entries.get(mdPath))).toContain(`![](${pngPath})`);
    expect([...entries.keys()].filter((name) => name.endsWith('.png'))).toHaveLength(1);

    await capture.captureCurrentPage();
    expect(prepare.mock.calls[1][0]).toMatchObject({ savedTailMessageKey: 'u1' });
    expect((await getConversationDetail(conversation.id)).messages).toEqual(detail.messages);
    dom.window.close();
  });

  it('enriches only identical message bodies with compatible image identities', async () => {
    const conversation = await upsertConversation({ source: 'chatgpt', sourceType: 'chat', conversationKey: key, url });
    const previous = [
      { messageKey: 'missing', role: 'user', contentMarkdown: 'Question', sequence: 0, updatedAt: 1 },
      {
        messageKey: 'subset',
        role: 'user',
        contentMarkdown: 'Question\n\n![](syncnos-asset://1)',
        sequence: 1,
        updatedAt: 2,
      },
      { messageKey: 'different', role: 'user', contentMarkdown: 'Different body', sequence: 2, updatedAt: 3 },
      {
        messageKey: 'other-image',
        role: 'user',
        contentMarkdown: 'Question\n\n![](syncnos-asset://3)',
        sequence: 3,
        updatedAt: 4,
      },
    ];
    await syncConversationMessages(conversation.id, previous);
    const incoming = previous.map((message) => ({
      ...message,
      contentMarkdown: 'Question\n\n![](syncnos-asset://1)\n![](syncnos-asset://2)',
      captureMergePolicy: 'preserve-existing-content-with-images',
      updatedAt: 99,
    }));
    const options = {
      mode: 'append' as const,
      diff: { added: incoming.map((message) => message.messageKey), updated: [], removed: [] },
    };
    await syncConversationMessages(conversation.id, incoming, options);
    const result = (await getConversationDetail(conversation.id)).messages;
    expect(
      result.map((message) => collectMarkdownImageReferences(message.contentMarkdown).map((ref) => ref.target)),
    ).toEqual([
      ['syncnos-asset://1', 'syncnos-asset://2'],
      ['syncnos-asset://1', 'syncnos-asset://2'],
      [],
      ['syncnos-asset://3'],
    ]);
    expect(result.map((message) => message.updatedAt)).toEqual([1, 2, 3, 4]);
    expect(result[2].contentMarkdown).toBe('Different body');
    expect(result.every((message) => !('captureMergePolicy' in message))).toBe(true);
    await syncConversationMessages(conversation.id, incoming, options);
    expect((await getConversationDetail(conversation.id)).messages).toEqual(result);
  });
});
