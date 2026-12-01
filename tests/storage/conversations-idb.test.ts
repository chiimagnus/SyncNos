import { CHATGPT_DOM_HISTORY_VERSION } from '@services/conversations/domain/models';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IDBDatabase, IDBIndex, IDBKeyRange, IDBObjectStore, indexedDB } from 'fake-indexeddb';
import { normalizeConversationListRecord } from '@platform/idb/conversation-list-record';
import { closeDbForTests, openDb } from '../../src/platform/idb/schema';
import { readDataRevision } from '@services/data-revisions/storage-idb';
import { resolveCaptureIntegrity } from '@services/shared/capture-integrity';
import { captureCurrentChatgptConversationViaApi } from '@services/integrations/chatgpt/api-capture';
import { JSDOM } from 'jsdom';
import { installCollectorWindowScroll } from '../helpers/collector-window-scroll';
import { createCollectorEnv } from '@collectors/collector-env';
import { createClaudeCollectorDef } from '@collectors/claude/claude-collector';
import { createZaiCollectorDef } from '@collectors/zai/zai-collector';
import { createDoubaoCollectorDef } from '@collectors/doubao/doubao-collector';
import { createGoogleAiStudioCollectorDef } from '@collectors/googleaistudio/googleaistudio-collector';
import normalizeApi from '@services/shared/normalize';

import {
  attachOrphanCommentsToConversation,
  listArticleCommentsByConversationId,
} from '@services/comments/data/storage-idb';
import { buildConversationBasename, stableConversationId10 } from '@services/conversations/domain/file-naming';
import {
  __resetConversationStorageStateForTests,
  deleteConversationsByIds,
  getConversationById,
  getConversationTailWindowBySourceAndKey,
  listOrphanMessageGroups,
  recoverOrphanConversation,
  getConversationListBootstrap,
  getMessagesByConversationId,
  getSyncMappingByConversation,
  mergeConversationsByIds,
  patchConversationMessageMarkdownBatch,
  patchSyncMapping,
  setConversationNotionPageId,
  setSyncCursor,
  syncConversationMessages,
  updateConversationUrlById,
  upsertConversation,
} from '@services/conversations/data/storage-idb';

function reqToPromise<T = unknown>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB request failed'));
  });
}

function txDone(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error || new Error('tx failed'));
    t.onabort = () => reject(t.error || new Error('tx aborted'));
  });
}

async function deleteDb(name: string) {
  const req = indexedDB.deleteDatabase(name);
  await reqToPromise(req as unknown as IDBRequest<unknown>);
}

describe('conversation list stored-key normalization', () => {
  it('normalizes source/site keys and only falls back to stored keys when source/url cannot derive them', () => {
    expect(
      normalizeConversationListRecord({
        source: ' Web ',
        url: 'HTTPS://Example.COM/path#fragment',
        listSourceKey: 'stale-source',
        listSiteKey: 'stale.example',
      }),
    ).toMatchObject({ listSourceKey: 'web', listSiteKey: 'domain:example.com' });

    expect(
      normalizeConversationListRecord({
        source: ' ',
        url: 'mailto:test@example.com',
        listSourceKey: ' ChatGPT ',
        listSiteKey: ' Example.COM ',
      }),
    ).toMatchObject({ listSourceKey: 'chatgpt', listSiteKey: 'domain:example.com' });

    expect(normalizeConversationListRecord({ source: '', url: 'not a url' })).toMatchObject({
      listSourceKey: 'unknown',
      listSiteKey: 'unknown',
    });
  });

  it('preserves object identity when the stored keys are already canonical', () => {
    const record = {
      source: 'web',
      url: 'https://example.com/post',
      listSourceKey: 'web',
      listSiteKey: 'domain:example.com',
    };
    expect(normalizeConversationListRecord(record)).toBe(record);
  });
});

beforeEach(async () => {
  __resetConversationStorageStateForTests();
  closeDbForTests();

  // @ts-expect-error test global
  globalThis.indexedDB = indexedDB;
  // @ts-expect-error test global
  globalThis.IDBKeyRange = IDBKeyRange;
  await deleteDb('webclipper');
});

afterEach(async () => {
  __resetConversationStorageStateForTests();
  closeDbForTests();
});

async function listAllConversationsForTests() {
  const page = await getConversationListBootstrap({ sourceKey: 'all', siteKey: 'all', limit: 500 }, 500);
  return page.items;
}

async function seedImageCacheRow(input: {
  conversationId: number;
  url: string;
  blob?: Blob;
  byteSize?: number;
  contentType?: string;
  createdAt?: number;
  updatedAt?: number;
}): Promise<number> {
  const db = await openDb();
  const transaction = db.transaction(['image_cache'], 'readwrite');
  const id = await reqToPromise<number>(
    transaction.objectStore('image_cache').add({
      conversationId: input.conversationId,
      url: input.url,
      ...(input.blob ? { blob: input.blob } : {}),
      byteSize: input.byteSize ?? input.blob?.size ?? 0,
      contentType: input.contentType || input.blob?.type || 'image/png',
      createdAt: input.createdAt ?? 1,
      updatedAt: input.updatedAt ?? 1,
    }) as any,
  );
  await txDone(transaction);
  return Number(id);
}

async function readImageCacheRows(): Promise<any[]> {
  const db = await openDb();
  const transaction = db.transaction(['image_cache'], 'readonly');
  const rows = await reqToPromise<any[]>(transaction.objectStore('image_cache').getAll());
  await txDone(transaction);
  return rows;
}

async function createMergePair(suffix: string) {
  const keep = await upsertConversation({
    sourceType: 'chat',
    source: 'debug',
    conversationKey: `merge-keep-${suffix}`,
    title: 'keep',
    lastActivityAt: 1,
  });
  const remove = await upsertConversation({
    sourceType: 'chat',
    source: 'debug',
    conversationKey: `merge-remove-${suffix}`,
    title: 'remove',
    lastActivityAt: 2,
  });
  return { keepId: Number(keep.id), removeId: Number(remove.id) };
}

describe('conversations storage-idb', () => {
  it('reuses a Notion thread when its UUID URL formatting changes', async () => {
    const compact = '3eebe9d6386a805483df00a912f6bbf8';
    const payload = {
      sourceType: 'chat',
      source: 'notionai',
      conversationKey: `notionai_t_${compact}`,
      title: 'Thread',
      url: 'https://app.notion.com/chat?t=3EEBE9D6-386A-8054-83DF-00A912F6BBF8',
    };
    const created = await upsertConversation(payload);
    const repeated = await upsertConversation({ ...payload, url: `https://app.notion.com/chat?t=${compact}` });
    expect(repeated.id).toBe(created.id);
    expect(repeated.canonicalChatIdentity).toBe(`notionai:${compact}`);
    expect(repeated.url).toBe(`https://app.notion.com/chat?t=${compact}`);
  });

  it('repairs a previously persisted hyphenated Notion identity marker', async () => {
    const compact = '3eebe9d6386a805483df00a912f6bbf8';
    const payload = {
      sourceType: 'chat',
      source: 'notionai',
      conversationKey: `notionai_t_${compact}`,
      url: `https://app.notion.com/chat?t=${compact}`,
    };
    const created = await upsertConversation(payload);
    const db = await openDb();
    const transaction = db.transaction(['conversations'], 'readwrite');
    const store = transaction.objectStore('conversations');
    const row = await reqToPromise<any>(store.get(created.id));
    row.canonicalChatIdentity = 'notionai:3eebe9d6-386a-8054-83df-00a912f6bbf8';
    row.url = 'https://app.notion.com/chat?t=3eebe9d6-386a-8054-83df-00a912f6bbf8';
    await reqToPromise(store.put(row));
    await txDone(transaction);
    const repaired = await upsertConversation(payload);
    expect(repaired.id).toBe(created.id);
    expect(repaired.canonicalChatIdentity).toBe(`notionai:${compact}`);
  });

  it('bumps conversations for a new row and keeps an identical upsert revision-stable', async () => {
    const payload = {
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'revision-stable',
      title: 'Stable',
      url: 'https://example.com/stable',
      warningFlags: ['keep'],
      lastActivityAt: 10,
    };

    const created = await upsertConversation(payload);
    expect(Number(created.id)).toBeGreaterThan(0);
    expect(created.__isNew).toBe(true);
    expect(await readDataRevision('conversations')).toBe(1);
    expect(await readDataRevision('sync_mappings')).toBe(0);
    expect(await readDataRevision('article_comments')).toBe(0);

    const repeated = await upsertConversation(payload);
    expect(Number(repeated.id)).toBe(Number(created.id));
    expect(repeated.__isNew).toBe(false);
    expect(await readDataRevision('conversations')).toBe(1);
    expect(await readDataRevision('sync_mappings')).toBe(0);
    expect(await readDataRevision('article_comments')).toBe(0);

    const db = await openDb();
    const tx = db.transaction(['conversations'], 'readonly');
    const persisted = await reqToPromise<any>(tx.objectStore('conversations').get(Number(created.id)));
    await txDone(tx);
    expect(Object.prototype.hasOwnProperty.call(persisted, '__isNew')).toBe(false);
  });

  it('keeps canonical article exact hits on the exact index without running the site fallback cursor', async () => {
    const created = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article:https://example.com/exact',
      title: 'Exact',
      url: 'https://example.com/exact',
      lastActivityAt: 1,
    });
    expect(created.__isNew).toBe(true);

    const openCursorSpy = vi.spyOn(IDBIndex.prototype, 'openCursor');
    try {
      const repeated = await upsertConversation({
        sourceType: 'article',
        source: 'web',
        conversationKey: 'article:https://example.com/exact',
        title: 'Exact updated',
        url: 'https://example.com/exact#fragment',
        lastActivityAt: 2,
      });
      expect(Number(repeated.id)).toBe(Number(created.id));
      expect(repeated.__isNew).toBe(false);
      const siteFallbackCursors = openCursorSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_listSiteKey_lastActivityAt_id',
      );
      expect(siteFallbackCursors).toHaveLength(0);
    } finally {
      openCursorSpy.mockRestore();
    }
  });

  it('keeps repeated durable AI chat exact saves on the indexed fast path after identity verification', async () => {
    const created = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: 'fast-path-chat',
      title: 'Fast path',
      url: 'https://www.kimi.com/chat/fast-path-chat?chat_enter_method=home',
      lastActivityAt: 1,
    });
    expect(created.canonicalChatIdentity).toBe('kimi:fast-path-chat');
    expect(created.url).toBe('https://www.kimi.com/chat/fast-path-chat');

    const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
    try {
      const repeated = await upsertConversation({
        sourceType: 'chat',
        source: 'kimi',
        conversationKey: 'fast-path-chat',
        title: 'Fast path updated',
        url: 'https://kimi.com/chat/fast-path-chat?chat_enter_method=sidebar',
        lastActivityAt: 2,
      });
      expect(Number(repeated.id)).toBe(Number(created.id));
      expect(repeated.__isNew).toBe(false);
      expect(repeated.url).toBe('https://www.kimi.com/chat/fast-path-chat');
      const sourceScans = getAllSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_listSourceKey_lastActivityAt_id',
      );
      expect(sourceScans).toHaveLength(0);
    } finally {
      getAllSpy.mockRestore();
    }
  });

  it.each(['claude', 'zai', 'doubao'])(
    'persists %s auto windows without deleting stored history or unfinished replies',
    async (source) => {
      const fixtures = {
        claude:
          '<div role="feed" data-perf-region="transcript"><div data-testid="transcript-row" data-perf-row="human"><div role="article" aria-posinset="3" aria-setsize="4"><div data-testid="user-message">current question</div></div></div><div data-testid="transcript-row" data-perf-row="assistant" data-perf-row-streaming="true"><div role="article" aria-posinset="4" aria-setsize="4"><div data-testid="assistant-message"><div data-cds="Prose">current answer</div></div></div></div></div>',
        zai: '<textarea id="chat-input"></textarea><div id="messages-container"><div id="message-current-user" class="user-message"><div class="chat-user"><div class="whitespace-pre-wrap">current question</div></div></div><div id="message-current-assistant" class="chat-assistant"><div id="response-content-container"><p>current answer</p></div></div></div>',
        doubao:
          '<div aria-label="doc_editor"><div data-message-id="user" class="justify-end"><div data-testid="message_text_content">current question</div></div><div data-message-id="assistant"><div class="flow-markdown-body" data-streaming="true">current answer</div></div></div>',
      };
      const urls = {
        claude: 'https://claude.ai/chat/auto-storage',
        zai: 'https://chat.z.ai/c/auto-storage',
        doubao: 'https://www.doubao.com/chat/auto-storage',
      };
      const html = fixtures[source as keyof typeof fixtures];
      const dom = new JSDOM(html, {
        url: urls[source as keyof typeof urls],
      });
      installCollectorWindowScroll(dom.window);
      const env = createCollectorEnv({
        window: dom.window as any,
        document: dom.window.document as any,
        location: dom.window.location as any,
        normalize: normalizeApi,
      });
      const factories = {
        claude: createClaudeCollectorDef,
        zai: createZaiCollectorDef,
        doubao: createDoubaoCollectorDef,
      };
      const collector = factories[source as keyof typeof factories](env).collector;
      const partial = await collector.capture();
      const conversation = await upsertConversation(partial.conversation);
      await syncConversationMessages(Number(conversation.id), [
        { messageKey: 'stored-history', role: 'user', contentMarkdown: 'older question', sequence: 0 },
      ]);
      const persist = async (snapshot: any) => {
        const integrity = resolveCaptureIntegrity(source, snapshot);
        if (!integrity.ok) throw new Error(integrity.code);
        await syncConversationMessages(Number(conversation.id), integrity.snapshot.messages, integrity.persistence);
      };
      await persist(partial);
      expect(
        (await getMessagesByConversationId(Number(conversation.id))).map((message) => message.contentMarkdown),
      ).toEqual(['older question', 'current question']);
      if (source === 'claude')
        dom.window.document
          .querySelector('[data-perf-row-streaming]')!
          .setAttribute('data-perf-row-streaming', 'false');
      else if (source === 'doubao')
        dom.window.document.querySelector('[data-streaming]')!.setAttribute('data-streaming', 'false');
      else {
        const button = dom.window.document.createElement('button');
        button.id = 'send-message-button';
        dom.window.document.body.append(button);
      }
      await persist(await collector.capture());
      expect(
        (await getMessagesByConversationId(Number(conversation.id))).map((message) => message.contentMarkdown),
      ).toEqual(['older question', 'current question', 'current answer']);
    },
  );

  it.each([
    {
      state: 'model-error UI',
      user: 'question',
      assistant: '<ms-text-chunk></ms-text-chunk><div class="model-error">An internal error has occurred.</div>',
      roles: ['user'],
      expected: ['question', 'previous completed reply $E=mc^2$'],
    },
    {
      state: 'an unrendered user formula',
      user: 'question <ms-katex class="inline"><pre><code></code></pre></ms-katex>',
      assistant: 'answer',
      roles: ['assistant'],
      expected: ['previous completed question $E=mc^2$', 'answer'],
    },
    {
      state: 'an unrendered model formula',
      user: 'question',
      assistant: 'reply <ms-katex class="inline"><pre><code></code></pre></ms-katex>',
      roles: ['user'],
      expected: ['question', 'previous completed reply $E=mc^2$'],
    },
    {
      state: 'author chrome without a rendered model body',
      user: 'question',
      assistant:
        '<div class="author-label">Model <span class="timestamp">10:11</span></div><ms-text-chunk></ms-text-chunk>',
      roles: ['user'],
      expected: ['question', 'previous completed reply $E=mc^2$'],
    },
    {
      state: 'thinking chrome without a final model body',
      user: 'question',
      assistant: '<ms-thought-chunk><p>private reasoning</p></ms-thought-chunk><ms-text-chunk></ms-text-chunk>',
      roles: ['user'],
      expected: ['question', 'previous completed reply $E=mc^2$'],
    },
  ])('preserves saved AI Studio content when exposed to $state', async ({ user, assistant, roles, expected }) => {
    const dom = new JSDOM(
      `<div class="chat-session-content">
      <ms-chat-turn id="turn-user"><div data-turn-role="User"><div class="turn-content">${user}</div></div></ms-chat-turn>
      <ms-chat-turn id="turn-assistant"><div data-turn-role="Model"><div class="turn-content">${assistant}</div></div></ms-chat-turn>
    </div>`,
      { url: 'https://aistudio.google.com/prompts/failed-regeneration' },
    );
    installCollectorWindowScroll(dom.window);
    const collector = createGoogleAiStudioCollectorDef(
      createCollectorEnv({
        window: dom.window as any,
        document: dom.window.document as any,
        location: dom.window.location as any,
        normalize: normalizeApi,
      }),
    ).collector;
    let clock = 0;
    const preparedCapture = await collector.prepareManualCapture!({
      stableSamples: 1,
      stepTimeoutMs: 1,
      pollMs: 0,
      now: () => clock,
      sleep: async () => {
        clock += 1;
      },
    });
    const snapshot = await collector.capture({ manual: true, preparedCapture });
    const integrity = resolveCaptureIntegrity('googleaistudio', snapshot);
    expect(integrity).toMatchObject({ ok: true, persistence: { mode: 'append', diff: { removed: [] } } });
    if (!integrity.ok) throw new Error(integrity.code);
    expect(integrity.snapshot.messages.map((message: any) => message.role)).toEqual(roles);
    const conversation = await upsertConversation(snapshot.conversation);
    await syncConversationMessages(Number(conversation.id), [
      {
        messageKey: 'googleaistudio:0:user',
        role: 'user',
        contentMarkdown: 'previous completed question $E=mc^2$',
        sequence: 0,
      },
      {
        messageKey: 'googleaistudio:1:assistant',
        role: 'assistant',
        contentMarkdown: 'previous completed reply $E=mc^2$',
        sequence: 1,
      },
    ]);
    await syncConversationMessages(Number(conversation.id), integrity.snapshot.messages, integrity.persistence);
    expect(
      (await getMessagesByConversationId(Number(conversation.id))).map((message) => message.contentMarkdown),
    ).toEqual(expected);
  });

  it('rejects legacy exact-key reuse across durable identities before any destructive repair', async () => {
    const existing = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: 'legacy-collision',
      url: 'https://www.kimi.com/chat/original',
      lastActivityAt: 10,
    });
    await syncConversationMessages(Number(existing.id), [
      { messageKey: 'original', role: 'user', contentMarkdown: 'original content', sequence: 0 },
    ]);
    const db = await openDb();
    const transaction = db.transaction(['conversations'], 'readwrite');
    const legacy = await reqToPromise<any>(transaction.objectStore('conversations').get(Number(existing.id)));
    delete legacy.canonicalChatIdentity;
    await reqToPromise(transaction.objectStore('conversations').put(legacy));
    await txDone(transaction);
    const revision = await readDataRevision('conversations');
    await expect(
      upsertConversation({
        sourceType: 'chat',
        source: 'kimi',
        conversationKey: 'legacy-collision',
        url: 'https://www.kimi.com/chat/other',
        lastActivityAt: 20,
      }),
    ).rejects.toMatchObject({ code: 'conversation_identity_conflict' });
    expect(await readDataRevision('conversations')).toBe(revision);
    expect((await getConversationById(Number(existing.id)))?.url).toBe(legacy.url);
    expect((await getMessagesByConversationId(Number(existing.id)))[0]?.contentMarkdown).toBe('original content');
  });

  it('does not delete message aliases with different code whitespace during partial append', async () => {
    const conversation = await upsertConversation({
      source: 'kimi',
      sourceType: 'chat',
      conversationKey: 'code-alias',
      url: 'https://www.kimi.com/chat/code-alias',
    });
    const original = '```py\nif ok:\n    print("a  b")\n```';
    const changed = '```py\nif ok:\n  print("a b")\n```';
    await syncConversationMessages(Number(conversation.id), [
      { messageKey: 'old', role: 'assistant', contentMarkdown: original, sequence: 0 },
    ]);
    await syncConversationMessages(
      Number(conversation.id),
      [
        {
          messageKey: 'new',
          role: 'assistant',
          contentMarkdown: changed,
          sequence: 0,
          captureSequencePolicy: 'reconcile-existing-order',
        },
      ],
      { mode: 'append', diff: { added: ['new'] } },
    );
    expect(
      (await getMessagesByConversationId(Number(conversation.id))).map((message) => message.contentMarkdown),
    ).toEqual([original, changed]);
  });

  it('rejects reuse of one exact key across two different durable AI chat identities', async () => {
    await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: 'collision-key',
      title: 'First',
      url: 'https://www.kimi.com/chat/identity-a',
      lastActivityAt: 1,
    });

    await expect(
      upsertConversation({
        sourceType: 'chat',
        source: 'kimi',
        conversationKey: 'collision-key',
        title: 'Second',
        url: 'https://www.kimi.com/chat/identity-b',
        lastActivityAt: 2,
      }),
    ).rejects.toMatchObject({ code: 'conversation_identity_conflict' });
  });

  it('reuses a durable AI chat when the collector conversation key format changes', async () => {
    const conversationId = '1a102e84-a162-830d-8000-098fcb968d15';
    const legacy = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: `chat_${conversationId}`,
      title: 'Legacy Kimi',
      url: `https://www.kimi.com/chat/${conversationId}?chat_enter_method=home`,
      lastActivityAt: 10,
    });
    await setConversationNotionPageId(Number(legacy.id), 'notion-page-kimi');
    await patchSyncMapping(Number(legacy.id), {
      feishuDocId: 'feishu-doc-kimi',
      unknownMetadata: { preserve: true },
    });
    await syncConversationMessages(Number(legacy.id), [
      { messageKey: 'legacy-user', role: 'user', contentMarkdown: 'legacy', sequence: 0 },
    ]);

    const migrated = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: conversationId,
      title: 'Current Kimi',
      url: `https://kimi.com/chat/${conversationId}?chat_enter_method=history`,
      lastActivityAt: 20,
    });

    expect(migrated.__isNew).toBe(false);
    expect(Number(migrated.id)).toBe(Number(legacy.id));
    expect(migrated.conversationKey).toBe(conversationId);
    expect(migrated.url).toBe(`https://www.kimi.com/chat/${conversationId}`);
    expect(migrated.notionPageId).toBe('notion-page-kimi');
    expect(await listAllConversationsForTests()).toHaveLength(1);
    expect((await getMessagesByConversationId(Number(legacy.id))).map((message) => message.messageKey)).toEqual([
      'legacy-user',
    ]);
    expect((await getSyncMappingByConversation(Number(legacy.id)))?.mapping).toMatchObject({
      notionPageId: 'notion-page-kimi',
      feishuDocId: 'feishu-doc-kimi',
      unknownMetadata: { preserve: true },
    });
  });

  it('serializes overlapping AI chat identity saves into one durable conversation', async () => {
    const id = 'overlap-identity-001';
    const [legacy, current] = await Promise.all([
      upsertConversation({
        sourceType: 'chat',
        source: 'kimi',
        conversationKey: `chat_${id}`,
        title: 'Legacy overlap',
        url: `https://www.kimi.com/chat/${id}?chat_enter_method=home`,
        lastActivityAt: 1,
      }),
      upsertConversation({
        sourceType: 'chat',
        source: 'kimi',
        conversationKey: id,
        title: 'Current overlap',
        url: `https://kimi.com/chat/${id}?chat_enter_method=history`,
        lastActivityAt: 2,
      }),
    ]);

    expect(Number(legacy.id)).toBe(Number(current.id));
    const rows = await listAllConversationsForTests();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.canonicalChatIdentity).toBe(`kimi:${id}`);
  });

  it('self-heals already duplicated AI chat rows and keeps current identity plus legacy sync state', async () => {
    const conversationId = '1a102e84-a162-830d-8000-098fcb968d15';
    const legacy = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: `chat_${conversationId}`,
      title: 'Legacy Kimi',
      url: `https://www.kimi.com/chat/${conversationId}?chat_enter_method=home`,
      lastActivityAt: 10,
    });
    await setConversationNotionPageId(Number(legacy.id), 'notion-page-kimi');
    await patchSyncMapping(Number(legacy.id), {
      feishuDocId: 'feishu-doc-kimi',
      unknownMetadata: { preserve: true },
    });
    await syncConversationMessages(Number(legacy.id), [
      { messageKey: 'fallback-old-user', role: 'user', contentMarkdown: 'same user', sequence: 0 },
      { messageKey: 'legacy-tail', role: 'user', contentMarkdown: 'legacy tail', sequence: 2 },
    ]);

    const db = await openDb();
    const seedTx = db.transaction(['conversations'], 'readwrite');
    const currentId = Number(
      await reqToPromise(
        seedTx.objectStore('conversations').add(
          normalizeConversationListRecord({
            sourceType: 'chat',
            source: 'kimi',
            conversationKey: conversationId,
            title: 'Current Kimi',
            url: `https://www.kimi.com/chat/${conversationId}?chat_enter_method=history`,
            lastActivityAt: 20,
            notionPageId: '',
            feishuDocId: '',
            warningFlags: [],
          }),
        ) as any,
      ),
    );
    await txDone(seedTx);
    await syncConversationMessages(currentId, [
      { messageKey: 'kimi-current-user', role: 'user', contentMarkdown: 'same user', sequence: 0 },
      { messageKey: 'current-assistant', role: 'assistant', contentMarkdown: 'current', sequence: 1 },
    ]);

    const healed = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: conversationId,
      title: 'Current Kimi updated',
      url: `https://kimi.com/chat/${conversationId}?chat_enter_method=sidebar`,
      lastActivityAt: 30,
    });

    expect(healed.__isNew).toBe(false);
    expect(Number(healed.id)).toBe(currentId);
    expect(healed.conversationKey).toBe(conversationId);
    expect(healed.notionPageId).toBe('notion-page-kimi');
    expect(await getConversationById(Number(legacy.id))).toBeNull();
    const rows = await listAllConversationsForTests();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: currentId, conversationKey: conversationId, notionPageId: 'notion-page-kimi' });
    expect((await getMessagesByConversationId(currentId)).map((message) => message.messageKey).sort()).toEqual([
      'current-assistant',
      'kimi-current-user',
      'legacy-tail',
    ]);
    expect((await getSyncMappingByConversation(currentId))?.mapping).toMatchObject({
      notionPageId: 'notion-page-kimi',
      feishuDocId: 'feishu-doc-kimi',
      unknownMetadata: { preserve: true },
    });
    expect((await getConversationById(currentId))?.feishuDocId).toBe('feishu-doc-kimi');
  });

  it('persists paged ChatGPT snapshots newest-first without deleting legacy messages or reversing recovered history', async () => {
    const conversation = await upsertConversation({
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'paged-capture-1',
      url: 'https://chatgpt.com/c/paged-capture-1',
    });
    const conversationId = Number(conversation.id);
    await syncConversationMessages(conversationId, [
      { messageKey: 'legacy', role: 'user', contentMarkdown: 'keep existing history', sequence: 0 },
    ]);
    const writePage = async (ids: string[]) => {
      const snapshot = {
        conversation: { source: 'chatgpt', sourceType: 'chat', conversationKey: 'paged-capture-1' },
        messages: ids.map((key, sequence) => ({ messageKey: key, role: 'assistant', contentMarkdown: key, sequence })),
        captureMeta: { completeness: 'partial' as const, identityVerified: true },
      };
      const plan = resolveCaptureIntegrity('chatgpt', snapshot);
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      expect(plan.persistence.mode).toBe('append');
      await syncConversationMessages(conversationId, plan.snapshot.messages, {
        mode: plan.persistence.mode,
        diff: plan.persistence.diff,
      });
    };

    await writePage(['latest']);
    expect((await getMessagesByConversationId(conversationId)).map((entry) => entry.messageKey)).toEqual([
      'legacy',
      'latest',
    ]);
    await writePage(['older', 'latest']);
    expect((await getMessagesByConversationId(conversationId)).map((entry) => entry.messageKey)).toEqual([
      'legacy',
      'older',
      'latest',
    ]);
    await writePage(['older', 'latest']);
    expect((await getMessagesByConversationId(conversationId)).map((entry) => entry.messageKey)).toEqual([
      'legacy',
      'older',
      'latest',
    ]);
    expect((await getMessagesByConversationId(conversationId))[0]?.contentMarkdown).toBe('keep existing history');
  });

  it('preserves identical messages at different logical positions when a partial window starts at zero', async () => {
    const conversation = await upsertConversation({
      source: 'kimi',
      sourceType: 'chat',
      conversationKey: 'repeated-prompt',
      url: 'https://www.kimi.com/chat/repeated-prompt',
    });
    await syncConversationMessages(Number(conversation.id), [
      { messageKey: 'kimi-first', role: 'user', contentMarkdown: 'repeat', sequence: 0 },
      { messageKey: 'kimi-middle', role: 'assistant', contentMarkdown: 'middle', sequence: 1 },
    ]);
    await syncConversationMessages(
      Number(conversation.id),
      [
        {
          messageKey: 'kimi-later',
          role: 'user',
          contentMarkdown: 'repeat',
          sequence: 0,
          captureSequencePolicy: 'reconcile-existing-order',
        },
      ],
      { mode: 'append', diff: { added: ['kimi-later'] } },
    );
    expect((await getMessagesByConversationId(Number(conversation.id))).map((message) => message.messageKey)).toEqual([
      'kimi-first',
      'kimi-middle',
      'kimi-later',
    ]);
  });

  it('cleans obsolete message keys only after a complete snapshot, not by partial-window guessing', async () => {
    const conversation = await upsertConversation({
      sourceType: 'chat',
      source: 'kimi',
      conversationKey: 'message-alias-repair',
      title: 'Alias repair',
      url: 'https://www.kimi.com/chat/message-alias-repair',
      lastActivityAt: 1,
    });
    const id = Number(conversation.id);
    await syncConversationMessages(id, [
      { messageKey: 'fallback-user', role: 'user', contentMarkdown: 'same user', sequence: 0 },
      { messageKey: 'different-user', role: 'user', contentMarkdown: 'different content', sequence: 0 },
      { messageKey: 'fallback-assistant', role: 'assistant', contentMarkdown: 'same assistant', sequence: 1 },
    ]);

    const repaired = await syncConversationMessages(
      id,
      [
        {
          messageKey: 'kimi-stable-user',
          role: 'user',
          contentMarkdown: 'same user',
          sequence: 0,
          captureSequencePolicy: 'reconcile-existing-order',
        },
        {
          messageKey: 'kimi-stable-assistant',
          role: 'assistant',
          contentMarkdown: 'same assistant',
          sequence: 1,
          captureSequencePolicy: 'reconcile-existing-order',
        },
      ],
      {
        mode: 'append',
        diff: {
          added: ['kimi-stable-user', 'kimi-stable-assistant'],
          updated: [],
          removed: [],
        },
        activityAt: 20,
      },
    );

    expect(repaired.deleted).toBe(0);
    expect((await getConversationById(id))?.lastActivityAt).toBe(20);
    const messages = await getMessagesByConversationId(id);
    expect(messages.map((message) => message.messageKey).sort()).toEqual([
      'different-user',
      'fallback-assistant',
      'fallback-user',
      'kimi-stable-assistant',
      'kimi-stable-user',
    ]);
    await syncConversationMessages(
      id,
      messages.filter((message) => message.messageKey.startsWith('kimi-stable-')),
    );
    expect((await getMessagesByConversationId(id)).map((message) => message.messageKey).sort()).toEqual([
      'kimi-stable-assistant',
      'kimi-stable-user',
    ]);
  });

  it('preserves persisted mapping mirrors and unknown fields across an identical upsert', async () => {
    const payload = {
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'preserve-existing-fields',
      title: 'Preserve',
      notionPageId: 'page-1',
      feishuDocId: 'doc-1',
      lastActivityAt: 20,
    };
    const created = await upsertConversation(payload);
    const id = Number(created.id);

    const db = await openDb();
    const seedTx = db.transaction(['conversations'], 'readwrite');
    const store = seedTx.objectStore('conversations');
    const row = await reqToPromise<any>(store.get(id));
    await reqToPromise(
      store.put({
        ...row,
        notionPageUrl: 'https://notion.so/page-1',
        notionWorkspaceSlug: 'workspace-1',
        futureConversationMetadata: { nested: { a: 1 } },
      }),
    );
    await txDone(seedTx);

    await upsertConversation(payload);
    expect(await readDataRevision('conversations')).toBe(1);

    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['conversations'], 'readonly');
    const persisted = await reqToPromise<any>(verifyTx.objectStore('conversations').get(id));
    await txDone(verifyTx);
    expect(persisted).toMatchObject({
      notionPageUrl: 'https://notion.so/page-1',
      notionWorkspaceSlug: 'workspace-1',
      futureConversationMetadata: { nested: { a: 1 } },
    });
  });

  it('bumps only sync_mappings when upsert repairs a missing mapping mirror', async () => {
    const payload = {
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'mapping-only',
      title: 'Mapping only',
      notionPageId: 'page-mirror',
      lastActivityAt: 30,
    };
    const created = await upsertConversation(payload);
    expect(await readDataRevision('conversations')).toBe(1);

    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings'], 'readwrite');
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'chatgpt',
        conversationKey: 'mapping-only',
        unknownMetadata: { keep: true },
      }),
    );
    await txDone(seedTx);

    await upsertConversation(payload);
    expect(await readDataRevision('conversations')).toBe(1);
    expect(await readDataRevision('sync_mappings')).toBe(1);
    const mapping = await getSyncMappingByConversation(Number(created.id));
    expect(mapping?.mapping).toMatchObject({
      notionPageId: 'page-mirror',
      unknownMetadata: { keep: true },
    });
  });

  it('upserts conversation and lists conversations sorted by lastActivityAt desc', async () => {
    await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'k1',
      title: 'A',
      lastActivityAt: 1,
    });
    await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'k2',
      title: 'B',
      lastActivityAt: 2,
    });

    const items = await listAllConversationsForTests();
    expect(items.length).toBe(2);
    expect(items[0].conversationKey).toBe('k2');
    expect(items[1].conversationKey).toBe('k1');
    expect(items[0].listSourceKey).toBe('debug');
    expect(items[0].listSiteKey).toBe('unknown');
  });

  it('syncs messages and cleans up removed messages', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'k1',
      title: 'A',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'u', sequence: 1, updatedAt: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'a', sequence: 2, updatedAt: 2 },
    ]);

    const before = await getMessagesByConversationId(id);
    expect(before.map((m) => m.messageKey)).toEqual(['m1', 'm2']);

    // Re-sync with only one message; should delete m2.
    const res = await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'u2', sequence: 1, updatedAt: 3 },
    ]);
    expect(res.upserted).toBe(1);
    expect(res.deleted).toBe(1);

    const after = await getMessagesByConversationId(id);
    expect(after.map((m) => m.messageKey)).toEqual(['m1']);
  });

  it('reconciles a ChatGPT partial-page append into the later canonical snapshot without duplicating the assistant', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'live-tail-final-reconcile',
      title: 'Live tail',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    const partialMessages = [
      {
        messageKey: 'user-1',
        role: 'user',
        contentMarkdown: 'question',
        sequence: 0,
        updatedAt: 1,
        captureSequencePolicy: 'reconcile-existing-order',
      },
      {
        messageKey: 'assistant-1',
        role: 'assistant',
        contentMarkdown: 'streaming',
        sequence: 1,
        updatedAt: 2,
        captureSequencePolicy: 'reconcile-existing-order',
      },
    ];

    await syncConversationMessages(id, partialMessages, {
      mode: 'append',
      diff: { added: ['user-1', 'assistant-1'], updated: [], removed: [] },
    });
    expect((await getMessagesByConversationId(id)).map((message) => message.messageKey)).toEqual([
      'user-1',
      'assistant-1',
    ]);

    await syncConversationMessages(id, [
      { messageKey: 'user-1', role: 'user', contentMarkdown: 'question', sequence: 0, updatedAt: 3 },
      {
        messageKey: 'assistant-1',
        role: 'assistant',
        contentMarkdown: 'streaming complete',
        sequence: 1,
        updatedAt: 4,
      },
    ]);

    const finalMessages = await getMessagesByConversationId(id);
    expect(finalMessages).toHaveLength(2);
    expect(finalMessages.map((message) => message.messageKey)).toEqual(['user-1', 'assistant-1']);
    expect(finalMessages[1]?.contentMarkdown).toBe('streaming complete');
  });

  it('merges earlier DOM messages without overwriting stored content', async () => {
    const conversation = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-history-backfill',
      title: 'DOM history backfill',
      lastActivityAt: 5,
    });
    const id = Number(conversation.id);
    const initial = [
      { messageKey: 'u2', role: 'user', contentMarkdown: 'newest question', sequence: 0, updatedAt: 10 },
      { messageKey: 'a2', role: 'assistant', contentMarkdown: 'edited saved answer', sequence: 1, updatedAt: 11 },
    ];
    await syncConversationMessages(id, initial, {
      mode: 'append',
      diff: { added: ['u2', 'a2'] },
    });
    const incoming = [
      { messageKey: 'u0', role: 'user', contentMarkdown: 'oldest question', sequence: 0 },
      { messageKey: 'a0', role: 'assistant', contentMarkdown: 'oldest answer', sequence: 1 },
      { messageKey: 'u1', role: 'user', contentMarkdown: 'older question', sequence: 2 },
      { messageKey: 'a1', role: 'assistant', contentMarkdown: 'older answer', sequence: 3 },
      { messageKey: 'u2', role: 'user', contentMarkdown: 'newest question', sequence: 4 },
      { messageKey: 'a2', role: 'assistant', contentMarkdown: 'outdated scraped answer', sequence: 5 },
    ].map((row) => ({
      ...row,
      captureSequencePolicy: 'reconcile-existing-order',
      captureMergePolicy: 'preserve-existing-content',
    }));
    await syncConversationMessages(id, incoming, {
      mode: 'append',
      diff: { added: incoming.map((row) => row.messageKey) },
    });
    const saved = await getMessagesByConversationId(id);
    expect(saved.map((row) => [row.messageKey, row.sequence])).toEqual(
      incoming.map((row, index) => [row.messageKey, index]),
    );
    expect(saved.find((row) => row.messageKey === 'a2')?.contentMarkdown).toBe('edited saved answer');
    expect(saved.find((row) => row.messageKey === 'a2')?.updatedAt).toBe(11);

    const revisionsBefore = {
      messages: await readDataRevision('messages'),
      conversations: await readDataRevision('conversations'),
    };
    await syncConversationMessages(id, incoming, {
      mode: 'append',
      diff: { added: incoming.map((row) => row.messageKey) },
    });
    expect(await readDataRevision('messages')).toBe(revisionsBefore.messages);
    expect(await readDataRevision('conversations')).toBe(revisionsBefore.conversations);

    await syncConversationMessages(
      id,
      [{ messageKey: 'u3', role: 'user', contentMarkdown: 'changed by another capture', sequence: 6 }],
      {
        mode: 'append',
        diff: { added: ['u3'] },
      },
    );
  });

  it('advances capture activity only when message semantics actually change', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'activity-with-messages',
      title: 'Activity with messages',
      lastActivityAt: 10,
    });
    const id = Number(convo.id);
    const message = { messageKey: 'm1', role: 'user', contentMarkdown: 'same', sequence: 1, updatedAt: 100 };
    await syncConversationMessages(id, [message]);
    const beforeConversations = await readDataRevision('conversations');
    const beforeMessages = await readDataRevision('messages');

    await syncConversationMessages(id, [{ ...message, updatedAt: 200 }], { activityAt: 20 });
    expect((await getConversationById(id))?.lastActivityAt).toBe(10);
    expect(await readDataRevision('conversations')).toBe(beforeConversations);
    expect(await readDataRevision('messages')).toBe(beforeMessages);
    expect((await getMessagesByConversationId(id))[0]?.updatedAt).toBe(100);

    await syncConversationMessages(id, [{ ...message, contentMarkdown: 'changed', updatedAt: 201 }], {
      activityAt: 20,
    });
    expect((await getConversationById(id))?.lastActivityAt).toBe(20);
    expect(await readDataRevision('conversations')).toBe(beforeConversations + 1);
    expect(await readDataRevision('messages')).toBe(beforeMessages + 1);

    await syncConversationMessages(id, [{ ...message, contentMarkdown: 'changed', updatedAt: 300 }], {
      activityAt: 25,
    });
    expect((await getConversationById(id))?.lastActivityAt).toBe(20);
    expect(await readDataRevision('conversations')).toBe(beforeConversations + 1);
    expect(await readDataRevision('messages')).toBe(beforeMessages + 1);
    expect((await getMessagesByConversationId(id))[0]?.updatedAt).toBe(201);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid explicit activityAt=%s before writing messages or conversation activity',
    async (activityAt) => {
      const convo = await upsertConversation({
        sourceType: 'chat',
        source: 'debug',
        conversationKey: `invalid-activity-${String(activityAt)}`,
        title: 'Invalid Activity',
        lastActivityAt: 10,
      });
      const id = Number(convo.id);
      const beforeMessagesRevision = await readDataRevision('messages');
      const beforeConversationsRevision = await readDataRevision('conversations');

      await expect(
        syncConversationMessages(
          id,
          [{ messageKey: 'm1', role: 'user', contentMarkdown: 'must not persist', sequence: 1, updatedAt: 100 }],
          { activityAt },
        ),
      ).rejects.toThrow('invalid activityAt');

      expect(await getMessagesByConversationId(id)).toEqual([]);
      expect((await getConversationById(id))?.lastActivityAt).toBe(10);
      expect(await readDataRevision('messages')).toBe(beforeMessagesRevision);
      expect(await readDataRevision('conversations')).toBe(beforeConversationsRevision);
    },
  );

  it('rolls back capture activity when message persistence fails', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'activity-message-rollback',
      title: 'Activity rollback',
      lastActivityAt: 10,
    });
    const id = Number(convo.id);
    const db = await openDb();
    const probeTx = db.transaction(['messages'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('messages')) as any;
    const originalAdd = prototype.add;
    await txDone(probeTx);
    prototype.add = function add(value: unknown, key?: IDBValidKey) {
      if (this.name === 'messages') throw new DOMException('forced message failure', 'DataError');
      return originalAdd.call(this, value, key);
    };
    try {
      await expect(
        syncConversationMessages(
          id,
          [{ messageKey: 'm1', role: 'user', contentMarkdown: 'new', sequence: 1, updatedAt: 100 }],
          { activityAt: 20 },
        ),
      ).rejects.toThrow();
    } finally {
      prototype.add = originalAdd;
    }

    expect((await getConversationById(id))?.lastActivityAt).toBe(10);
    expect(await getMessagesByConversationId(id)).toEqual([]);
  });

  it('fails closed when explicit capture activity targets a missing conversation', async () => {
    await expect(
      syncConversationMessages(
        999_999,
        [{ messageKey: 'm1', role: 'user', contentMarkdown: 'orphan', sequence: 1, updatedAt: 1 }],
        { activityAt: 20 },
      ),
    ).rejects.toThrow('conversation not found');
  });

  it('never creates orphan messages when a conversation is missing, even without activity metadata', async () => {
    const message = { messageKey: 'm1', role: 'user', contentMarkdown: 'orphan', sequence: 0, updatedAt: 1 };
    const options: Array<Parameters<typeof syncConversationMessages>[2]> = [
      undefined,
      { mode: 'incremental', diff: { added: ['m1'] } },
      { mode: 'append', diff: { added: ['m1'] } },
    ];
    const revisionBefore = await readDataRevision('messages');
    for (const option of options) {
      await expect(syncConversationMessages(999_999, [message], option)).rejects.toThrow('conversation not found');
    }
    expect(await getMessagesByConversationId(999_999)).toEqual([]);
    expect(await readDataRevision('messages')).toBe(revisionBefore);
  });

  it('lists unlinked messages and restores their original conversation ids only on review', async () => {
    const db = await openDb();
    const id = 317;
    const transaction = db.transaction('messages', 'readwrite');
    await reqToPromise(
      transaction.objectStore('messages').add({
        conversationId: id,
        messageKey: 'm1',
        role: 'user',
        contentMarkdown: 'original content',
        sequence: 0,
        updatedAt: 100,
      }),
    );
    await txDone(transaction);

    expect(await listOrphanMessageGroups()).toEqual([
      { conversationId: id, originalConversationId: id, messageCount: 1, recovered: false },
    ]);
    expect(await getConversationById(id)).toBeNull();
    expect(await recoverOrphanConversation(id)).toMatchObject({
      id,
      source: 'recovered',
      conversationKey: 'orphan-317',
      originalConversationId: id,
    });
    expect(await listOrphanMessageGroups()).toEqual([
      { conversationId: id, originalConversationId: id, messageCount: 1, recovered: true },
    ]);
    expect(await recoverOrphanConversation(id)).toMatchObject({ id });
    expect(await getMessagesByConversationId(id)).toEqual([
      expect.objectContaining({ id: 1, messageKey: 'm1', contentMarkdown: 'original content' }),
    ]);
    expect(await getConversationById(id)).toMatchObject({ id, source: 'recovered' });
    await expect(recoverOrphanConversation(318)).rejects.toThrow('no orphan messages');
  });

  it('keeps previously recovered groups reviewable after import remaps their local IDs', async () => {
    const recovered = await upsertConversation({
      sourceType: 'chat',
      source: 'recovered',
      conversationKey: 'orphan-1731',
      originalConversationId: 1731,
      title: '#1731',
      lastActivityAt: 100,
    } as any);
    await syncConversationMessages(recovered.id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'saved text', sequence: 0, updatedAt: 100 },
    ]);
    const ordinary = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'not-recovered',
      lastActivityAt: 100,
    });
    await syncConversationMessages(ordinary.id, [
      { messageKey: 'm2', role: 'user', contentMarkdown: 'ordinary text', sequence: 0, updatedAt: 100 },
    ]);

    const expected = [
      {
        conversationId: recovered.id,
        originalConversationId: 1731,
        messageCount: 1,
        recovered: true,
      },
    ];
    expect(await listOrphanMessageGroups()).toEqual(expected);
    expect(await recoverOrphanConversation(recovered.id)).toMatchObject({
      id: recovered.id,
      source: 'recovered',
      conversationKey: 'orphan-1731',
    });
    expect(await listOrphanMessageGroups()).toEqual(expected);
    expect((await getMessagesByConversationId(recovered.id))[0]?.contentMarkdown).toBe('saved text');
  });

  it('keeps messages linked when deletion races with a message write', async () => {
    const conversation = await upsertConversation({
      sourceType: 'chat',
      source: 'test',
      conversationKey: 'concurrent-delete-and-write',
      lastActivityAt: 1,
    });
    const id = Number(conversation.id);
    const [deletion, writing] = await Promise.allSettled([
      deleteConversationsByIds([id]),
      syncConversationMessages(id, [{ messageKey: 'm1', role: 'user', contentMarkdown: 'racing write', sequence: 0 }]),
    ]);

    expect(deletion.status).toBe('fulfilled');
    if (writing.status === 'rejected') expect(String(writing.reason)).toContain('conversation not found');
    expect(await getConversationById(id)).toBeNull();
    expect(await getMessagesByConversationId(id)).toEqual([]);
  });

  it('keeps semantically equivalent message rows revision-stable regardless of incoming timestamps', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'message_timestamp_noop',
      title: 'Timestamp no-op',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    const stableMessage = {
      messageKey: 'm1',
      role: 'user',
      authorName: 'User',
      contentMarkdown: 'same',
      sequence: 1,
    };

    await syncConversationMessages(id, [{ ...stableMessage, updatedAt: 100 }]);
    expect(await readDataRevision('messages')).toBe(1);

    const db = await openDb();
    const probeTx = db.transaction(['messages'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('messages')) as any;
    const originalPut = prototype.put;
    await txDone(probeTx);
    prototype.put = function put(value: unknown, key?: IDBValidKey) {
      if (this.name === 'messages') throw new DOMException('equivalent message must not be put', 'DataError');
      return originalPut.call(this, value, key);
    };

    try {
      for (const updatedAt of [undefined, '100', Number.NaN, Number.POSITIVE_INFINITY]) {
        const snapshotResult = await syncConversationMessages(id, [{ ...stableMessage, updatedAt }]);
        expect(snapshotResult).toEqual({ upserted: 1, deleted: 0 });
      }
      const incrementalResult = await syncConversationMessages(id, [{ ...stableMessage }], {
        mode: 'incremental',
        diff: { added: [], updated: ['m1'], removed: [] },
      });
      expect(incrementalResult).toEqual({ upserted: 1, deleted: 0 });
      const appendResult = await syncConversationMessages(id, [{ ...stableMessage }], {
        mode: 'append',
        diff: { added: [], updated: ['m1'], removed: [] },
      });
      expect(appendResult).toEqual({ upserted: 1, deleted: 0 });
    } finally {
      prototype.put = originalPut;
    }

    expect(await readDataRevision('messages')).toBe(1);
    const preserved = await getMessagesByConversationId(id);
    expect(preserved[0]?.updatedAt).toBe(100);

    await syncConversationMessages(id, [{ ...stableMessage, updatedAt: 101 }]);
    expect(await readDataRevision('messages')).toBe(1);
    expect((await getMessagesByConversationId(id))[0]?.updatedAt).toBe(100);

    await syncConversationMessages(id, [{ ...stableMessage, contentMarkdown: 'changed', updatedAt: 101 }]);
    expect(await readDataRevision('messages')).toBe(2);
    expect((await getMessagesByConversationId(id))[0]?.updatedAt).toBe(101);
  });

  it('uses a current timestamp only when inserting a new message without a finite timestamp', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'message_timestamp_new',
      title: 'Timestamp new',
      lastActivityAt: 1,
    });
    const before = Date.now();
    await syncConversationMessages(Number(convo.id), [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'new', sequence: 1, updatedAt: 'invalid' },
    ]);
    const stored = await getMessagesByConversationId(Number(convo.id));
    expect(Number(stored[0]?.updatedAt)).toBeGreaterThanOrEqual(before);
    expect(Number(stored[0]?.updatedAt)).toBeLessThanOrEqual(Date.now());
  });

  it('materializes the snapshot working set once without per-key existing lookups', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'snapshot-working-set',
      title: 'Working set',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 0, updatedAt: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 1, updatedAt: 2 },
      { messageKey: 'm3', role: 'user', contentMarkdown: 'remove', sequence: 2, updatedAt: 3 },
    ]);

    const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
    const getSpy = vi.spyOn(IDBIndex.prototype, 'get');
    try {
      const result = await syncConversationMessages(id, [
        { messageKey: 'm1', role: 'user', contentMarkdown: 'one updated', sequence: 0, updatedAt: 4 },
        { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 1, updatedAt: 2 },
        { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 2, updatedAt: 5 },
      ]);
      expect(result).toEqual({ upserted: 3, deleted: 1 });

      const sequenceReads = getAllSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_sequence',
      );
      const perKeyReads = getSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_messageKey',
      );
      expect(sequenceReads).toHaveLength(1);
      expect(perKeyReads).toHaveLength(0);
    } finally {
      getAllSpy.mockRestore();
      getSpy.mockRestore();
    }

    expect(
      (await getMessagesByConversationId(id)).map((message) => [message.messageKey, message.contentMarkdown]),
    ).toEqual([
      ['m1', 'one updated'],
      ['m2', 'two'],
      ['m4', 'four'],
    ]);
  });

  it('keeps duplicate snapshot message keys on one row with the last incoming value', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'snapshot-duplicate-key',
      title: 'Duplicate',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    const result = await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'first', sequence: 0, updatedAt: 1 },
      { messageKey: 'm1', role: 'assistant', contentMarkdown: 'second', sequence: 1, updatedAt: 2 },
    ]);

    expect(result).toEqual({ upserted: 2, deleted: 0 });
    expect(await getMessagesByConversationId(id)).toMatchObject([
      { messageKey: 'm1', role: 'assistant', contentMarkdown: 'second', sequence: 1, updatedAt: 2 },
    ]);
  });

  it('keeps ordinary append deltas on per-key reads without materializing the conversation', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append-delta-read-shape',
      title: 'Delta',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [{ messageKey: 'm1', role: 'user', contentMarkdown: 'old', sequence: 0 }]);

    const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
    const getSpy = vi.spyOn(IDBIndex.prototype, 'get');
    try {
      await syncConversationMessages(id, [{ messageKey: 'm1', role: 'user', contentMarkdown: 'new', sequence: 0 }], {
        mode: 'append',
        diff: { added: [], updated: ['m1'], removed: [] },
      });

      const sequenceReads = getAllSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_sequence',
      );
      const perKeyReads = getSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_messageKey',
      );
      expect(sequenceReads).toHaveLength(0);
      expect(perKeyReads).toHaveLength(1);
    } finally {
      getAllSpy.mockRestore();
      getSpy.mockRestore();
    }
  });

  it('appends protected tail messages using only the latest sequence and exact key reads', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append-tail-read-shape',
      title: 'Tail',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 10 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 20 },
    ]);

    const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
    const getSpy = vi.spyOn(IDBIndex.prototype, 'get');
    const cursorSpy = vi.spyOn(IDBIndex.prototype, 'openCursor');
    try {
      await syncConversationMessages(
        id,
        [
          {
            messageKey: 'm2',
            role: 'assistant',
            contentMarkdown: 'two updated',
            sequence: 0,
            captureSequencePolicy: 'preserve-existing-tail',
          },
          {
            messageKey: 'm3',
            role: 'user',
            contentMarkdown: 'three',
            sequence: 0,
            captureSequencePolicy: 'preserve-existing-tail',
          },
        ],
        { mode: 'append', diff: { added: ['m3'], updated: ['m2'], removed: [] } },
      );

      const sequenceReads = getAllSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_sequence',
      );
      const perKeyReads = getSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_messageKey',
      );
      const tailCursors = cursorSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_sequence',
      );
      expect(sequenceReads).toHaveLength(0);
      expect(perKeyReads).toHaveLength(2);
      expect(tailCursors).toHaveLength(1);
    } finally {
      getAllSpy.mockRestore();
      getSpy.mockRestore();
      cursorSpy.mockRestore();
    }

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 10],
      ['m2', 20],
      ['m3', 21],
    ]);
  });

  it('keeps a 10000-message protected append bounded to a reverse cursor and the changed keys', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'large-protected-tail',
    });
    const id = Number(convo.id);
    await syncConversationMessages(
      id,
      Array.from({ length: 10_000 }, (_, index) => ({
        messageKey: `m${index}`,
        role: index % 2 === 0 ? 'user' : 'assistant',
        contentMarkdown: `history-${index}`,
        sequence: index,
      })),
    );

    const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
    const cursorSpy = vi.spyOn(IDBIndex.prototype, 'openCursor');
    try {
      await syncConversationMessages(
        id,
        [
          {
            messageKey: 'm10000',
            role: 'user',
            contentMarkdown: 'still generating',
            sequence: 0,
            captureSequencePolicy: 'preserve-existing-tail',
          },
        ],
        { mode: 'append', diff: { added: ['m10000'], updated: [], removed: [] } },
      );
      expect(
        getAllSpy.mock.contexts.filter((index) => String((index as IDBIndex)?.name) === 'by_conversationId_sequence'),
      ).toHaveLength(0);
      expect(
        cursorSpy.mock.contexts.filter((index) => String((index as IDBIndex)?.name) === 'by_conversationId_sequence'),
      ).toHaveLength(1);
    } finally {
      getAllSpy.mockRestore();
      cursorSpy.mockRestore();
    }

    const result = await getMessagesByConversationId(id);
    expect(result).toHaveLength(10_001);
    expect(result[0]?.messageKey).toBe('m0');
    expect(result[9999]?.messageKey).toBe('m9999');
    expect(result[10000]?.messageKey).toBe('m10000');
    expect(result[10000]?.sequence).toBe(10_000);

    // Complete certification already owns the entire captured set; use one bulk
    // working set instead of issuing a point read for each of the 10001 rows.
    const completeRead = vi.spyOn(IDBIndex.prototype, 'getAll');
    const pointRead = vi.spyOn(IDBIndex.prototype, 'get');
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    try {
      await syncConversationMessages(
        id,
        result.map((message) => ({
          messageKey: message.messageKey,
          role: message.role,
          contentMarkdown: message.contentMarkdown,
          sequence: message.sequence,
          captureSequencePolicy: 'preserve-existing-tail',
        })),
        {
          mode: 'append',
          diff: { added: result.map((message) => message.messageKey), updated: [], removed: [] },
          domHistoryVerified: true,
        },
      );
      expect(
        completeRead.mock.contexts.filter((index) => (index as IDBIndex).name === 'by_conversationId_sequence'),
      ).toHaveLength(1);
      expect(
        pointRead.mock.contexts.filter((index) => (index as IDBIndex).name === 'by_conversationId_messageKey'),
      ).toHaveLength(0);
      expect(put.mock.contexts.filter((store) => (store as IDBObjectStore).name === 'messages')).toHaveLength(0);
    } finally {
      completeRead.mockRestore();
      pointRead.mockRestore();
      put.mockRestore();
    }
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
    expect((await getMessagesByConversationId(id)).length).toBe(10_001);
  }, 30_000);

  it('keeps exact stored message-key matching when reusing an append working set', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append-exact-key',
      title: 'Exact key',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: ' m1 ', role: 'user', contentMarkdown: 'legacy spaced key', sequence: 0 },
    ]);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'normalized incoming key',
          sequence: 0,
          captureSequencePolicy: 'preserve-existing-tail',
        },
      ],
      { mode: 'append', diff: { added: ['m1'], updated: [], removed: [] } },
    );

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      [' m1 ', 0],
      ['m1', 1],
    ]);
  });

  it('keeps reverse-loaded ChatGPT DOM batches in chronological order without deleting richer existing history', async () => {
    const conversation = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-stream-order',
      title: 'Streaming history',
      lastActivityAt: 1,
    });
    const id = Number(conversation.id);
    await syncConversationMessages(id, [
      { messageKey: 'm5', role: 'assistant', contentMarkdown: 'Complete existing answer with images', sequence: 0 },
    ]);
    const persist = async (keys: string[]) => {
      const integrity = resolveCaptureIntegrity('chatgpt', {
        conversation: { source: 'chatgpt', conversationKey: 'dom-stream-order' },
        messages: keys.map((messageKey, sequence) => ({
          messageKey,
          role: Number(messageKey.slice(1)) % 2 ? 'assistant' : 'user',
          contentMarkdown: messageKey === 'm5' ? 'Short visible excerpt' : `Message ${messageKey}`,
          sequence,
        })),
        captureMeta: { completeness: 'partial', identityVerified: true },
      });
      if (!integrity.ok) throw new Error(integrity.code);
      await syncConversationMessages(id, integrity.snapshot.messages, {
        mode: integrity.persistence.mode,
        diff: integrity.persistence.diff,
        domHistoryVerified: false,
      });
    };
    await persist(['m3', 'm4', 'm5']);
    expect((await getMessagesByConversationId(id)).map((message) => message.messageKey)).toEqual(['m3', 'm4', 'm5']);
    await persist(['m1', 'm2', 'm3']);
    await persist(['m1', 'm2', 'm3']);
    const stored = await getMessagesByConversationId(id);
    expect(stored.map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 0],
      ['m2', 1],
      ['m3', 2],
      ['m4', 3],
      ['m5', 4],
    ]);
    expect(stored.at(-1)?.contentMarkdown).toBe('Complete existing answer with images');
  });

  it('reuses the append reconciliation working set without redundant per-key reads', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'append-reconcile-read-shape',
      title: 'Reconcile',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 0 },
      { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 1 },
    ]);

    const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
    const getSpy = vi.spyOn(IDBIndex.prototype, 'get');
    try {
      await syncConversationMessages(
        id,
        [
          {
            messageKey: 'm1',
            role: 'user',
            contentMarkdown: 'one',
            sequence: 0,
            captureSequencePolicy: 'reconcile-existing-order',
          },
          {
            messageKey: 'm2',
            role: 'assistant',
            contentMarkdown: 'two',
            sequence: 1,
            captureSequencePolicy: 'reconcile-existing-order',
          },
          {
            messageKey: 'm3',
            role: 'user',
            contentMarkdown: 'three',
            sequence: 2,
            captureSequencePolicy: 'reconcile-existing-order',
          },
          {
            messageKey: 'm4',
            role: 'assistant',
            contentMarkdown: 'four',
            sequence: 3,
            captureSequencePolicy: 'reconcile-existing-order',
          },
        ],
        { mode: 'append', diff: { added: ['m1', 'm2'], updated: ['m3', 'm4'], removed: [] } },
      );

      const sequenceReads = getAllSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_sequence',
      );
      const perKeyReads = getSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_conversationId_messageKey',
      );
      expect(sequenceReads).toHaveLength(1);
      expect(perKeyReads).toHaveLength(0);
    } finally {
      getAllSpy.mockRestore();
      getSpy.mockRestore();
    }

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 0],
      ['m2', 1],
      ['m3', 2],
      ['m4', 3],
    ]);
  });

  it('patches multiple message Markdown rows in one tracked transaction while preserving latest non-Markdown fields', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'markdown-patch-batch',
      title: 'Patch batch',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      {
        messageKey: 'm1',
        role: 'user',
        authorName: 'Alice',
        contentMarkdown: 'before one',
        sequence: 7,
        updatedAt: 101,
      },
      {
        messageKey: 'm2',
        role: 'assistant',
        authorName: 'Bot',
        contentMarkdown: 'before two',
        sequence: 8,
        updatedAt: 102,
      },
    ]);
    const beforeRows = await getMessagesByConversationId(id);
    const beforeRevision = await readDataRevision('messages');

    const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const result = await patchConversationMessageMarkdownBatch(id, [
      { messageKey: 'm1', beforeMarkdown: 'before one', afterMarkdown: 'after one' },
      { messageKey: 'm2', beforeMarkdown: 'before two', afterMarkdown: 'after two' },
    ]);
    const messageTransactions = transactionSpy.mock.calls.filter(([storeNames]) => {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      return names.includes('messages');
    });
    transactionSpy.mockRestore();

    expect(result).toEqual({ updated: 2, conflicts: 0 });
    expect(messageTransactions).toHaveLength(1);
    expect(await readDataRevision('messages')).toBe(beforeRevision + 1);

    const afterRows = await getMessagesByConversationId(id);
    expect(afterRows.map((row) => row.contentMarkdown)).toEqual(['after one', 'after two']);
    expect(
      afterRows.map(({ id: rowId, messageKey, role, authorName, sequence, updatedAt }) => ({
        id: rowId,
        messageKey,
        role,
        authorName,
        sequence,
        updatedAt,
      })),
    ).toEqual(
      beforeRows.map(({ id: rowId, messageKey, role, authorName, sequence, updatedAt }) => ({
        id: rowId,
        messageKey,
        role,
        authorName,
        sequence,
        updatedAt,
      })),
    );
  });

  it('skips stale or missing Markdown patches and bumps revision only for durable matches', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'markdown-patch-conflict',
      title: 'Patch conflict',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'latest one', sequence: 0 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'before two', sequence: 1 },
    ]);
    const beforeRevision = await readDataRevision('messages');

    const result = await patchConversationMessageMarkdownBatch(id, [
      { messageKey: 'm1', beforeMarkdown: 'stale one', afterMarkdown: 'must not win' },
      { messageKey: 'm2', beforeMarkdown: 'before two', afterMarkdown: 'after two' },
      { messageKey: 'missing', beforeMarkdown: '', afterMarkdown: 'new' },
    ]);

    expect(result).toEqual({ updated: 1, conflicts: 2 });
    expect(await readDataRevision('messages')).toBe(beforeRevision + 1);
    expect((await getMessagesByConversationId(id)).map((row) => row.contentMarkdown)).toEqual([
      'latest one',
      'after two',
    ]);
  });

  it('keeps no-op/conflict-only patches revision-free and rejects conflicting duplicate definitions before opening IDB', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'markdown-patch-noop',
      title: 'Patch no-op',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [{ messageKey: 'm1', role: 'user', contentMarkdown: 'stable', sequence: 0 }]);
    const beforeRevision = await readDataRevision('messages');

    expect(
      await patchConversationMessageMarkdownBatch(id, [
        { messageKey: 'm1', beforeMarkdown: 'stable', afterMarkdown: 'stable' },
        { messageKey: 'm1', beforeMarkdown: 'stable', afterMarkdown: 'stable' },
      ]),
    ).toEqual({ updated: 0, conflicts: 0 });
    expect(
      await patchConversationMessageMarkdownBatch(id, [
        { messageKey: 'm1', beforeMarkdown: 'stale', afterMarkdown: 'other' },
      ]),
    ).toEqual({ updated: 0, conflicts: 1 });
    expect(await readDataRevision('messages')).toBe(beforeRevision);

    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put');
    expect(
      await patchConversationMessageMarkdownBatch(id, [
        { messageKey: 'm1', beforeMarkdown: 'stable', afterMarkdown: 'patched' },
        { messageKey: 'm1', beforeMarkdown: 'stable', afterMarkdown: 'patched' },
      ]),
    ).toEqual({ updated: 1, conflicts: 0 });
    const messagePuts = putSpy.mock.contexts.filter(
      (context) => String((context as IDBObjectStore)?.name || '') === 'messages',
    );
    expect(messagePuts).toHaveLength(1);
    putSpy.mockRestore();
    expect(await readDataRevision('messages')).toBe(beforeRevision + 1);

    const revisionAfterDuplicate = await readDataRevision('messages');
    const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    await expect(
      patchConversationMessageMarkdownBatch(id, [
        { messageKey: 'm1', beforeMarkdown: 'stable', afterMarkdown: 'first' },
        { messageKey: 'm1', beforeMarkdown: 'stable', afterMarkdown: 'second' },
      ]),
    ).rejects.toThrow('conflicting Markdown patches');
    expect(transactionSpy).not.toHaveBeenCalled();
    transactionSpy.mockRestore();
    expect(await readDataRevision('messages')).toBe(revisionAfterDuplicate);
    expect((await getMessagesByConversationId(id))[0]?.contentMarkdown).toBe('patched');
  });

  it('syncs messages incrementally without snapshot cleanup', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'k1',
      title: 'A',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'u', sequence: 1, updatedAt: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'a', sequence: 2, updatedAt: 2 },
    ]);

    // Incremental update only provides m1 (e.g. partial render) and does not mark m2 as removed:
    // m2 should remain.
    const res1 = await syncConversationMessages(
      id,
      [{ messageKey: 'm1', role: 'user', contentMarkdown: 'u2', sequence: 1, updatedAt: 3 }],
      { mode: 'incremental', diff: { added: [], updated: ['m1'], removed: [] } },
    );
    expect(res1.upserted).toBe(1);
    expect(res1.deleted).toBe(0);
    const after1 = await getMessagesByConversationId(id);
    expect(after1.map((m) => m.messageKey)).toEqual(['m1', 'm2']);
    expect(after1.find((m) => m.messageKey === 'm1')?.contentMarkdown).toBe('u2');

    // Incremental delete removes only explicitly removed keys.
    const res2 = await syncConversationMessages(
      id,
      [{ messageKey: 'm1', role: 'user', contentMarkdown: 'u3', sequence: 1, updatedAt: 4 }],
      { mode: 'incremental', diff: { added: [], updated: ['m1'], removed: ['m2'] } },
    );
    expect(res2.upserted).toBe(1);
    expect(res2.deleted).toBe(1);
    const after2 = await getMessagesByConversationId(id);
    expect(after2.map((m) => m.messageKey)).toEqual(['m1']);
  });

  it('rejects an unknown persistence mode before mutating stored messages', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'unknown_mode',
      title: 'Mode',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [{ messageKey: 'm1', role: 'user', contentMarkdown: 'old', sequence: 0 }]);

    await expect(
      syncConversationMessages(id, [{ messageKey: 'm2', role: 'assistant', contentMarkdown: 'new', sequence: 1 }], {
        mode: 'snapshop' as any,
      }),
    ).rejects.toThrow('Unknown message persistence mode');
    expect((await getMessagesByConversationId(id)).map((message) => message.messageKey)).toEqual(['m1']);
  });

  it('syncs messages in append-only mode and never deletes even when removed is provided', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'k1',
      title: 'A',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'u', sequence: 1, updatedAt: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'a', sequence: 2, updatedAt: 2 },
    ]);

    const res = await syncConversationMessages(
      id,
      [{ messageKey: 'm1', role: 'user', contentMarkdown: 'u2', sequence: 1, updatedAt: 3 }],
      { mode: 'append', diff: { added: [], updated: ['m1'], removed: ['m2'] } },
    );
    expect(res.upserted).toBe(1);
    expect(res.deleted).toBe(0);

    const after = await getMessagesByConversationId(id);
    expect(after.map((m) => m.messageKey)).toEqual(['m1', 'm2']);
    expect(after.find((m) => m.messageKey === 'm1')?.contentMarkdown).toBe('u2');
  });

  it.each([
    ['null diff', null],
    ['empty diff', {}],
    ['malformed diff', { added: 'm1', updated: 12, removed: ['m2'] }],
  ])('keeps append non-destructive with %s', async (_label, diff) => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: `append_${_label}`,
      title: 'Append',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'old', sequence: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'keep', sequence: 2 },
    ]);

    const result = await syncConversationMessages(
      id,
      [{ messageKey: 'm1', role: 'user', contentMarkdown: 'new', sequence: 1 }],
      { mode: 'append', diff: diff as any },
    );

    expect(result).toEqual({ upserted: 0, deleted: 0 });
    const stored = await getMessagesByConversationId(id);
    expect(stored.map((message) => message.messageKey)).toEqual(['m1', 'm2']);
    expect(stored.find((message) => message.messageKey === 'm1')?.contentMarkdown).toBe('old');
  });

  it('treats unkeyed append input as a no-delete no-op', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_unkeyed',
      title: 'Append',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'old', sequence: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'keep', sequence: 2 },
    ]);

    const result = await syncConversationMessages(id, [{ role: 'user', contentMarkdown: 'ignored', sequence: 1 }], {
      mode: 'append',
      diff: null,
    });

    expect(result).toEqual({ upserted: 0, deleted: 0 });
    expect((await getMessagesByConversationId(id)).map((message) => message.messageKey)).toEqual(['m1', 'm2']);
  });

  it('requires an explicit diff for incremental mode', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'incremental_no_diff',
      title: 'Incremental',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'old', sequence: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'keep', sequence: 2 },
    ]);

    const result = await syncConversationMessages(
      id,
      [{ messageKey: 'm1', role: 'user', contentMarkdown: 'ignored', sequence: 1 }],
      { mode: 'incremental', diff: null },
    );

    expect(result).toEqual({ upserted: 0, deleted: 0 });
    expect((await getMessagesByConversationId(id)).map((message) => message.contentMarkdown)).toEqual(['old', 'keep']);
  });

  it('preserves existing order and tail-assigns new virtual partial rows', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_sequence_tail',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 10 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 20 },
      { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 30 },
    ]);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm3',
          role: 'user',
          contentMarkdown: 'three updated',
          sequence: 0,
          captureSequencePolicy: 'preserve-existing-tail',
        },
        {
          messageKey: 'm4',
          role: 'assistant',
          contentMarkdown: 'four',
          sequence: 0,
          captureSequencePolicy: 'preserve-existing-tail',
        },
        {
          messageKey: 'm5',
          role: 'user',
          contentMarkdown: 'five',
          sequence: 0,
          captureSequencePolicy: 'preserve-existing-tail',
        },
      ],
      { mode: 'append', diff: { added: ['m4', 'm5'], updated: ['m3'], removed: [] } },
    );

    const stored = await getMessagesByConversationId(id);
    expect(stored.map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 10],
      ['m2', 20],
      ['m3', 30],
      ['m4', 31],
      ['m5', 32],
    ]);
  });

  it('tail-assigns virtual partial rows in incoming order across added and updated diff groups', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_sequence_incoming_order',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm2',
          role: 'assistant',
          contentMarkdown: 'second',
          sequence: 99,
          captureSequencePolicy: 'preserve-existing-tail',
        },
        {
          messageKey: 'm1',
          role: 'user',
          contentMarkdown: 'first',
          sequence: 99,
          captureSequencePolicy: 'preserve-existing-tail',
        },
      ],
      { mode: 'append', diff: { added: ['m1'], updated: ['m2'], removed: [] } },
    );

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m2', 0],
      ['m1', 1],
    ]);
  });

  it('tail-assigns virtual partial rows from zero in an empty conversation', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_sequence_empty',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'user',
          contentMarkdown: 'one',
          sequence: 999,
          captureSequencePolicy: 'preserve-existing-tail',
        },
        {
          messageKey: 'm2',
          role: 'assistant',
          contentMarkdown: 'two',
          sequence: 999,
          captureSequencePolicy: 'preserve-existing-tail',
        },
      ],
      { mode: 'append', diff: { added: ['m1', 'm2'], updated: [], removed: [] } },
    );

    expect((await getMessagesByConversationId(id)).map((message) => message.sequence)).toEqual([0, 1]);
  });

  it('appends a verified DOM tail without reading or rewriting thousands of stored messages', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-verified-tail',
      title: 'Tail-only DOM',
    });
    const id = Number(convo.id);
    const existing = Array.from({ length: 2000 }, (_, index) => ({
      messageKey: `old-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      contentMarkdown: `historic-${index}`,
      sequence: index,
      updatedAt: 1,
    }));
    await syncConversationMessages(id, existing);
    const integrity = resolveCaptureIntegrity('chatgpt', {
      conversation: { sourceType: 'chat', source: 'chatgpt', conversationKey: 'dom-verified-tail' },
      messages: [
        { messageKey: 'old-1999', role: 'assistant', contentMarkdown: 'partial-looking regression', sequence: 0 },
        { messageKey: 'new-2000', role: 'user', contentMarkdown: 'new question', sequence: 1 },
        { messageKey: 'new-2001', role: 'assistant', contentMarkdown: 'new answer', sequence: 2 },
      ],
      captureMeta: { completeness: 'partial', identityVerified: true, metrics: { stoppedAtKey: true } },
    });
    expect(integrity.ok).toBe(true);
    if (!integrity.ok) return;
    expect(
      integrity.snapshot.messages.every((row: any) => row.captureSequencePolicy === 'preserve-existing-tail'),
    ).toBe(true);
    const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
    try {
      await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);
      expect(getAll).not.toHaveBeenCalled();
    } finally {
      getAll.mockRestore();
    }

    const stored = await getMessagesByConversationId(id);
    expect(stored).toHaveLength(2002);
    expect(stored[1999]).toMatchObject({
      messageKey: 'old-1999',
      contentMarkdown: 'historic-1999',
      sequence: 1999,
      updatedAt: 1,
    });
    expect(stored.at(-2)).toMatchObject({ messageKey: 'new-2000', sequence: 2000 });
    expect(stored.at(-1)).toMatchObject({ messageKey: 'new-2001', sequence: 2001 });

    const revisionAfterFirstCapture = await readDataRevision('messages');
    await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);
    expect(await readDataRevision('messages')).toBe(revisionAfterFirstCapture);
  });

  it('reconciles newly discovered virtual partial prefixes before existing anchored rows', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'partial_prefix_reconcile',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 0 },
      { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 1 },
    ]);

    const integrity = resolveCaptureIntegrity('chatgpt', {
      conversation: { sourceType: 'chat', source: 'chatgpt', conversationKey: 'partial_prefix_reconcile' },
      messages: [
        { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 0 },
        { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 1 },
        { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 2 },
        { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 3 },
      ],
      captureMeta: {
        completeness: 'partial',
        identityVerified: true,
        reasons: ['bottom_not_reached'],
      },
    });
    expect(integrity.ok).toBe(true);
    if (!integrity.ok) return;

    await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 0],
      ['m2', 1],
      ['m3', 2],
      ['m4', 3],
    ]);
  });

  it('repairs legacy tail-polluted order when a trusted partial capture covers every stored key', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'partial_legacy_order_recovery',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 0 },
      { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 1 },
      { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 2 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 3 },
    ]);

    const integrity = resolveCaptureIntegrity('chatgpt', {
      conversation: { sourceType: 'chat', source: 'chatgpt', conversationKey: 'partial_legacy_order_recovery' },
      messages: [
        { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 0 },
        { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 1 },
        { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 2 },
        { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 3 },
      ],
      captureMeta: { completeness: 'partial', identityVerified: true, reasons: ['bottom_not_reached'] },
    });
    expect(integrity.ok).toBe(true);
    if (!integrity.ok) return;

    await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 0],
      ['m2', 1],
      ['m3', 2],
      ['m4', 3],
    ]);
  });

  it('reconciles newly discovered virtual partial rows between stable anchors', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'partial_middle_reconcile',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 10 },
      { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 30 },
    ]);

    const integrity = resolveCaptureIntegrity('chatgpt', {
      conversation: { sourceType: 'chat', source: 'chatgpt', conversationKey: 'partial_middle_reconcile' },
      messages: [
        { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 0 },
        { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 1 },
        { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 2 },
      ],
      captureMeta: { completeness: 'partial', identityVerified: true, reasons: ['bottom_not_reached'] },
    });
    expect(integrity.ok).toBe(true);
    if (!integrity.ok) return;

    await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 0],
      ['m2', 1],
      ['m3', 2],
    ]);
  });

  it('keeps unanchored virtual partial rows at the tail instead of guessing a prefix', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'partial_unanchored_tail',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 10 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 20 },
    ]);

    const integrity = resolveCaptureIntegrity('chatgpt', {
      conversation: { sourceType: 'chat', source: 'chatgpt', conversationKey: 'partial_unanchored_tail' },
      messages: [
        { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 0 },
        { messageKey: 'm4', role: 'assistant', contentMarkdown: 'four', sequence: 1 },
      ],
      captureMeta: { completeness: 'partial', identityVerified: true, reasons: ['order_unanchored'] },
    });
    expect(integrity.ok).toBe(true);
    if (!integrity.ok) return;

    await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 10],
      ['m2', 20],
      ['m3', 21],
      ['m4', 22],
    ]);
  });

  it('keeps unmarked append incoming sequence for autosave prefix reconciliation', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_sequence_unmarked',
      title: 'Order',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'two', sequence: 20 },
      { messageKey: 'm3', role: 'user', contentMarkdown: 'three', sequence: 30 },
    ]);

    await syncConversationMessages(id, [{ messageKey: 'm1', role: 'user', contentMarkdown: 'one', sequence: 10 }], {
      mode: 'append',
      diff: { added: ['m1'], updated: [], removed: [] },
    });

    expect((await getMessagesByConversationId(id)).map(({ messageKey, sequence }) => [messageKey, sequence])).toEqual([
      ['m1', 10],
      ['m2', 20],
      ['m3', 30],
    ]);
  });

  it('lets explicit replace clear stale markdown in append and snapshot modes', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'clear_markdown',
      title: 'Clear',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'assistant', contentMarkdown: '**old**', sequence: 0 },
    ]);

    await syncConversationMessages(id, [{ messageKey: 'm1', role: 'assistant', contentMarkdown: '', sequence: 0 }], {
      mode: 'append',
      diff: { added: [], updated: ['m1'], removed: [] },
    });
    expect((await getMessagesByConversationId(id))[0].contentMarkdown).toBe('');

    await syncConversationMessages(id, [{ messageKey: 'm1', role: 'assistant', contentMarkdown: '', sequence: 0 }]);
    expect((await getMessagesByConversationId(id))[0].contentMarkdown).toBe('');
  });

  it('preserves existing markdown for protective append merge policy', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_preserve_markdown',
      title: 'Merge',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      {
        messageKey: 'm1',
        role: 'assistant',
        contentMarkdown: '![rich](data:image/png;base64,abc)',
        sequence: 5,
        updatedAt: 10,
      },
    ]);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'plain fallback',
          sequence: 0,
          updatedAt: 20,
          captureSequencePolicy: 'preserve-existing-tail',
          captureMergePolicy: 'preserve-existing-markdown',
        },
      ],
      { mode: 'append', diff: { added: [], updated: ['m1'], removed: [] } },
    );

    const [stored] = await getMessagesByConversationId(id);
    expect(stored).toMatchObject({
      contentMarkdown: '![rich](data:image/png;base64,abc)',
      sequence: 5,
      updatedAt: 20,
    });
    expect(stored).not.toHaveProperty('captureMergePolicy');
    expect(stored).not.toHaveProperty('captureSequencePolicy');
  });

  it('applies protective markdown merge in snapshot mode while still deleting stale rows', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'snapshot_preserve_markdown',
      title: 'Snapshot merge',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'assistant', contentMarkdown: 'rich existing image', sequence: 0, updatedAt: 10 },
      {
        messageKey: 'stale',
        role: 'assistant',
        contentMarkdown: 'stale regenerated branch',
        sequence: 1,
        updatedAt: 10,
      },
    ]);

    const result = await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'fallback\n\n[image]',
          sequence: 0,
          updatedAt: 20,
          captureMergePolicy: 'preserve-existing-markdown',
        },
        { messageKey: 'm2', role: 'user', contentMarkdown: 'new current branch row', sequence: 1, updatedAt: 20 },
      ],
      { mode: 'snapshot', diff: null },
    );

    expect(result).toEqual({ upserted: 2, deleted: 1 });
    const stored = await getMessagesByConversationId(id);
    expect(stored.map((message) => message.messageKey)).toEqual(['m1', 'm2']);
    expect(stored[0]).toMatchObject({
      contentMarkdown: 'rich existing image',
      sequence: 0,
      updatedAt: 20,
    });
    expect(stored[0]).not.toHaveProperty('captureMergePolicy');
  });

  it('preserves existing markdown and timestamp for preserve-existing-content in snapshot mode', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'snapshot_preserve_content',
      title: 'Snapshot content merge',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'assistant', contentMarkdown: 'existing', sequence: 0, updatedAt: 10 },
    ]);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'fallback',
          sequence: 0,
          updatedAt: 20,
          captureMergePolicy: 'preserve-existing-content',
        },
      ],
      { mode: 'snapshot', diff: null },
    );

    const [stored] = await getMessagesByConversationId(id);
    expect(stored).toMatchObject({ contentMarkdown: 'existing', updatedAt: 10 });
    expect(stored).not.toHaveProperty('captureMergePolicy');
  });

  it('allows a later complete AI image snapshot to replace an earlier protected fallback', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'googleaistudio',
      conversationKey: 'image_fallback_recovery',
      title: 'Images',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'fallback',
          sequence: 0,
          captureMergePolicy: 'preserve-existing-markdown',
        },
      ],
      { mode: 'append', diff: { added: ['m1'], updated: [], removed: [] } },
    );

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'complete\n\n![](syncnos-asset://asset-1)',
          sequence: 0,
        },
      ],
      { mode: 'snapshot', diff: null },
    );

    const [stored] = await getMessagesByConversationId(id);
    expect(stored).toMatchObject({
      contentMarkdown: 'complete\n\n![](syncnos-asset://asset-1)',
    });
    expect(stored).not.toHaveProperty('captureMergePolicy');
  });

  it('preserves existing content and zero timestamp while allowing first-time protective insert', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'append_preserve_content',
      title: 'Merge',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      {
        messageKey: 'm1',
        role: 'assistant',
        contentMarkdown: '# Hydrated report',
        sequence: 3,
        updatedAt: 0,
      },
    ]);

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'm1',
          role: 'assistant',
          contentMarkdown: 'placeholder',
          sequence: 0,
          updatedAt: 20,
          captureSequencePolicy: 'preserve-existing-tail',
          captureMergePolicy: 'preserve-existing-content',
        },
        {
          messageKey: 'm2',
          role: 'assistant',
          contentMarkdown: 'first placeholder',
          sequence: 0,
          updatedAt: 30,
          captureSequencePolicy: 'preserve-existing-tail',
          captureMergePolicy: 'preserve-existing-content',
        },
      ],
      { mode: 'append', diff: { added: ['m2'], updated: ['m1'], removed: [] } },
    );

    const stored = await getMessagesByConversationId(id);
    expect(stored[0]).toMatchObject({
      messageKey: 'm1',
      contentMarkdown: '# Hydrated report',
      sequence: 3,
      updatedAt: 0,
    });
    expect(stored[1]).toMatchObject({
      messageKey: 'm2',
      contentMarkdown: 'first placeholder',
      sequence: 4,
      updatedAt: 30,
    });
  });

  it('keeps hydrated Deep Research content while inserting a first-time placeholder', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'deep_research_merge',
      title: 'Research',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      {
        messageKey: 'research-1',
        role: 'assistant',
        contentMarkdown: '# Complete report',
        sequence: 0,
        updatedAt: 10,
      },
    ]);
    const placeholder = 'Deep Research (iframe): https://example.web-sandbox.oaiusercontent.com/report';

    await syncConversationMessages(
      id,
      [
        {
          messageKey: 'research-1',
          role: 'assistant',
          contentMarkdown: placeholder,
          captureSequencePolicy: 'preserve-existing-tail',
          captureMergePolicy: 'preserve-existing-content',
        },
        {
          messageKey: 'research-2',
          role: 'assistant',
          contentMarkdown: placeholder,
          captureSequencePolicy: 'preserve-existing-tail',
          captureMergePolicy: 'preserve-existing-content',
        },
      ],
      { mode: 'append', diff: { added: ['research-2'], updated: ['research-1'], removed: [] } },
    );

    const stored = await getMessagesByConversationId(id);
    expect(stored[0]).toMatchObject({ contentMarkdown: '# Complete report' });
    expect(stored[1]).toMatchObject({ contentMarkdown: placeholder });
  });

  it('reads conversation tail window by source and key', async () => {
    const missing = await getConversationTailWindowBySourceAndKey('debug', 'missing', 200);
    expect(missing.conversation).toBeNull();
    expect(missing.messages).toEqual([]);

    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'tail_window_k1',
      title: 'Window',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(
      id,
      Array.from({ length: 300 }, (_, index) => {
        const sequence = index + 1;
        return {
          messageKey: `window_${sequence}`,
          role: sequence % 2 === 0 ? 'assistant' : 'user',
          contentMarkdown: `content_${sequence}`,
          sequence,
          updatedAt: sequence,
        };
      }).reverse(),
    );

    expect((await getMessagesByConversationId(id)).map((message) => message.sequence)).toEqual(
      Array.from({ length: 300 }, (_, index) => index + 1),
    );
    const windowResult = await getConversationTailWindowBySourceAndKey('debug', 'tail_window_k1', 200);
    expect(windowResult.conversation?.id).toBe(id);
    expect(windowResult.messages.map((message) => message.sequence)).toEqual(
      Array.from({ length: 200 }, (_, index) => index + 101),
    );
  });

  it('patches mapping nested state through one writer and keeps mapping identity stable', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'mapping-patch',
      title: 'Mapping patch',
      notionPageId: 'page-1',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);

    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings'], 'readwrite');
    const mappingId = await reqToPromise<number>(
      seedTx.objectStore('sync_mappings').add({
        source: 'debug',
        conversationKey: 'mapping-patch',
        notionPageId: 'page-1',
        notionSections: {
          conversations: { headingBlockId: 'h-old', stable: true },
          comments: { headingBlockId: 'h-comments' },
        },
        notionSectionCursors: {
          conversations: { lastSyncedMessageKey: 'm1', lastSyncedSequence: 1 },
        },
        notionSectionDigests: {
          article: { digest: 'd-old', lastSyncedAt: 10 },
        },
        updatedAt: 10,
      }) as any,
    );
    await txDone(seedTx);

    await patchSyncMapping(conversationId, {
      notionSections: { conversations: { headingBlockId: 'h-new' } },
      notionSectionCursors: { conversations: { lastSyncedSequence: 2 } },
      notionSectionDigests: { comments: { digest: 'd-comments', lastSyncedAt: 20 } },
      feishuDocId: 'doc-1',
      feishuLastContentHash: 'hash-1',
    });

    const afterPatch = await getSyncMappingByConversation(conversationId);
    expect(afterPatch?.mapping).toMatchObject({
      id: mappingId,
      source: 'debug',
      conversationKey: 'mapping-patch',
      notionPageId: 'page-1',
      notionSections: {
        conversations: { headingBlockId: 'h-new', stable: true },
        comments: { headingBlockId: 'h-comments' },
      },
      notionSectionCursors: {
        conversations: { lastSyncedMessageKey: 'm1', lastSyncedSequence: 2 },
      },
      notionSectionDigests: {
        article: { digest: 'd-old', lastSyncedAt: 10 },
        comments: { digest: 'd-comments', lastSyncedAt: 20 },
      },
      feishuDocId: 'doc-1',
      feishuLastContentHash: 'hash-1',
    });
    expect(afterPatch?.conversation.feishuDocId).toBe('doc-1');

    const beforeCursorUpdatedAt = Number(afterPatch?.mapping?.updatedAt) || 0;
    await setSyncCursor(conversationId, {
      lastSyncedMessageKey: 'm2',
      lastSyncedSequence: null,
      lastSyncedAt: null,
      lastSyncedMessageUpdatedAt: null,
      notionSectionCursors: {
        conversations: { lastSyncedMessageKey: 'm2', lastSyncedSequence: 2 },
      },
    });

    const afterCursor = await getSyncMappingByConversation(conversationId);
    expect(afterCursor?.mapping).toMatchObject({
      id: mappingId,
      source: 'debug',
      conversationKey: 'mapping-patch',
      lastSyncedMessageKey: 'm2',
      lastSyncedSequence: null,
      lastSyncedMessageUpdatedAt: null,
      notionSections: {
        conversations: { headingBlockId: 'h-new', stable: true },
        comments: { headingBlockId: 'h-comments' },
      },
      notionSectionCursors: {
        conversations: { lastSyncedMessageKey: 'm2', lastSyncedSequence: 2 },
      },
      notionSectionDigests: {
        article: { digest: 'd-old', lastSyncedAt: 10 },
        comments: { digest: 'd-comments', lastSyncedAt: 20 },
      },
    });
    expect(Number(afterCursor?.mapping?.lastSyncedAt)).toBeGreaterThan(0);
    expect(Number(afterCursor?.mapping?.updatedAt)).toBeGreaterThanOrEqual(beforeCursorUpdatedAt);
  });

  it('keeps audit metadata and absent provider targets stable for business-equivalent mapping patches', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'mapping-business-noop',
      title: 'Mapping business no-op',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);
    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings'], 'readwrite');
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'debug',
        conversationKey: 'mapping-business-noop',
        customMetadata: 'same',
        updatedAt: 123,
      }),
    );
    await txDone(seedTx);

    const conversationsBefore = await readDataRevision('conversations');
    const mappingsBefore = await readDataRevision('sync_mappings');
    await patchSyncMapping(conversationId, { customMetadata: 'same' });

    const unchanged = await getSyncMappingByConversation(conversationId);
    expect(unchanged?.mapping?.updatedAt).toBe(123);
    expect(Object.prototype.hasOwnProperty.call(unchanged?.mapping || {}, 'notionPageId')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(unchanged?.mapping || {}, 'feishuDocId')).toBe(false);
    expect(await readDataRevision('conversations')).toBe(conversationsBefore);
    expect(await readDataRevision('sync_mappings')).toBe(mappingsBefore);

    await patchSyncMapping(conversationId, { customMetadata: 'changed' });
    const changed = await getSyncMappingByConversation(conversationId);
    expect(changed?.mapping?.customMetadata).toBe('changed');
    expect(Object.prototype.hasOwnProperty.call(changed?.mapping || {}, 'notionPageId')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(changed?.mapping || {}, 'feishuDocId')).toBe(false);
    expect(await readDataRevision('conversations')).toBe(conversationsBefore);
    expect(await readDataRevision('sync_mappings')).toBe(mappingsBefore + 1);
  });

  it('repairs a conversation provider mirror without rewriting an equivalent mapping', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'mapping-mirror-only',
      title: 'Mapping mirror only',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);
    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings'], 'readwrite');
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'debug',
        conversationKey: 'mapping-mirror-only',
        feishuDocId: 'doc-existing',
        updatedAt: 321,
      }),
    );
    await txDone(seedTx);

    const conversationsBefore = await readDataRevision('conversations');
    const mappingsBefore = await readDataRevision('sync_mappings');
    await patchSyncMapping(conversationId, { feishuDocId: 'doc-existing' });

    const after = await getSyncMappingByConversation(conversationId);
    expect(after?.mapping?.updatedAt).toBe(321);
    expect(after?.mapping?.feishuDocId).toBe('doc-existing');
    expect(after?.conversation?.feishuDocId).toBe('doc-existing');
    expect(await readDataRevision('conversations')).toBe(conversationsBefore + 1);
    expect(await readDataRevision('sync_mappings')).toBe(mappingsBefore);
  });

  it('generates a strictly newer implicit sync baseline and keeps an explicit identical cursor stable', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'cursor-baseline-monotonic',
      title: 'Cursor baseline',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);
    const previousBaseline = 9_000_000_000_000;
    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings'], 'readwrite');
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'debug',
        conversationKey: 'cursor-baseline-monotonic',
        lastSyncedMessageKey: 'm1',
        lastSyncedSequence: 1,
        lastSyncedAt: previousBaseline,
        lastSyncedMessageUpdatedAt: 2,
        updatedAt: 50,
      }),
    );
    await txDone(seedTx);

    const mappingsBefore = await readDataRevision('sync_mappings');
    await setSyncCursor(conversationId, {
      lastSyncedMessageKey: 'm1',
      lastSyncedSequence: 1,
      lastSyncedMessageUpdatedAt: 2,
    });
    const generated = await getSyncMappingByConversation(conversationId);
    expect(generated?.mapping?.lastSyncedAt).toBe(previousBaseline + 1);
    expect(await readDataRevision('sync_mappings')).toBe(mappingsBefore + 1);

    const generatedUpdatedAt = generated?.mapping?.updatedAt;
    await setSyncCursor(conversationId, {
      lastSyncedMessageKey: 'm1',
      lastSyncedSequence: 1,
      lastSyncedAt: previousBaseline + 1,
      lastSyncedMessageUpdatedAt: 2,
    });
    const explicitNoop = await getSyncMappingByConversation(conversationId);
    expect(explicitNoop?.mapping?.updatedAt).toBe(generatedUpdatedAt);
    expect(await readDataRevision('sync_mappings')).toBe(mappingsBefore + 1);
  });

  it('resets stale Notion continuity when the destination page changes and keeps the same mapping identity', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'page-switch',
      title: 'Page switch',
      notionPageId: 'page-old',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);

    await patchSyncMapping(conversationId, {
      notionPageId: 'page-old',
      notionPageUrl: 'https://notion.so/page-old',
      notionWorkspaceSlug: 'old-workspace',
      lastSyncedMessageKey: 'm5',
      lastSyncedSequence: 5,
      lastSyncedAt: 50,
      lastSyncedMessageUpdatedAt: 55,
      notionSections: { conversations: { headingBlockId: 'h-old' } },
      notionSectionCursors: { conversations: { lastSyncedMessageKey: 'm5', lastSyncedSequence: 5 } },
      notionSectionDigests: { article: { digest: 'd-old' } },
      feishuDocId: 'doc-1',
      unknownMetadata: 'keep-me',
    });
    const before = await getSyncMappingByConversation(conversationId);
    const mappingId = Number(before?.mapping?.id);

    await setConversationNotionPageId(conversationId, 'page-old', {
      notionPageUrl: 'https://notion.so/page-old-refreshed',
      notionWorkspaceSlug: 'old-workspace-refreshed',
    });
    const samePage = await getSyncMappingByConversation(conversationId);
    expect(samePage?.mapping).toMatchObject({
      id: mappingId,
      notionPageId: 'page-old',
      notionPageUrl: 'https://notion.so/page-old-refreshed',
      notionWorkspaceSlug: 'old-workspace-refreshed',
      lastSyncedMessageKey: 'm5',
      lastSyncedSequence: 5,
      notionSections: { conversations: { headingBlockId: 'h-old' } },
    });

    await setConversationNotionPageId(conversationId, 'page-new', {
      notionPageUrl: 'https://notion.so/page-new',
      notionWorkspaceSlug: 'new-workspace',
    });

    const after = await getSyncMappingByConversation(conversationId);
    expect(after?.mapping).toMatchObject({
      id: mappingId,
      source: 'debug',
      conversationKey: 'page-switch',
      notionPageId: 'page-new',
      notionPageUrl: 'https://notion.so/page-new',
      notionWorkspaceSlug: 'new-workspace',
      feishuDocId: 'doc-1',
      unknownMetadata: 'keep-me',
    });
    expect(after?.mapping?.lastSyncedMessageKey).toBeUndefined();
    expect(after?.mapping?.lastSyncedSequence).toBeUndefined();
    expect(after?.mapping?.lastSyncedAt).toBeUndefined();
    expect(after?.mapping?.lastSyncedMessageUpdatedAt).toBeUndefined();
    expect(after?.mapping?.notionSections).toBeUndefined();
    expect(after?.mapping?.notionSectionCursors).toBeUndefined();
    expect(after?.mapping?.notionSectionDigests).toBeUndefined();
    expect(after?.conversation).toMatchObject({
      notionPageId: 'page-new',
      notionPageUrl: 'https://notion.so/page-new',
      notionWorkspaceSlug: 'new-workspace',
    });
  });

  it('uses the conversation Notion mirror as the current target when an old mapping is missing notionPageId', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'page-switch-missing-mapping-page',
      title: 'Page switch legacy state',
      notionPageId: 'page-old',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);

    const db = await openDb();
    const tx = db.transaction(['sync_mappings'], 'readwrite');
    await reqToPromise(
      tx.objectStore('sync_mappings').add({
        source: 'debug',
        conversationKey: 'page-switch-missing-mapping-page',
        lastSyncedMessageKey: 'm5',
        lastSyncedSequence: 5,
        notionSections: { conversations: { headingBlockId: 'h-old' } },
        notionSectionCursors: { conversations: { lastSyncedMessageKey: 'm5', lastSyncedSequence: 5 } },
        unknownMetadata: 'keep-me',
      }),
    );
    await txDone(tx);

    await setConversationNotionPageId(conversationId, 'page-new');

    const after = await getSyncMappingByConversation(conversationId);
    expect(after?.mapping).toMatchObject({
      notionPageId: 'page-new',
      unknownMetadata: 'keep-me',
    });
    expect(after?.mapping?.lastSyncedMessageKey).toBeUndefined();
    expect(after?.mapping?.lastSyncedSequence).toBeUndefined();
    expect(after?.mapping?.notionSections).toBeUndefined();
    expect(after?.mapping?.notionSectionCursors).toBeUndefined();
  });

  it('resets stale Feishu hash when the destination doc changes and mirrors explicit clears', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'feishu-doc-switch',
      title: 'Feishu doc switch',
      feishuDocId: 'doc-old',
      lastActivityAt: 1,
    });
    const conversationId = Number(convo.id);

    await patchSyncMapping(conversationId, {
      feishuDocId: 'doc-old',
      feishuLastContentHash: 'hash-old',
      notionPageId: 'page-1',
      unknownMetadata: 'keep-me',
    });
    const before = await getSyncMappingByConversation(conversationId);
    const mappingId = Number(before?.mapping?.id);

    await patchSyncMapping(conversationId, { feishuDocId: 'doc-new' });
    const changed = await getSyncMappingByConversation(conversationId);
    expect(changed?.mapping).toMatchObject({
      id: mappingId,
      feishuDocId: 'doc-new',
      notionPageId: 'page-1',
      unknownMetadata: 'keep-me',
    });
    expect(changed?.mapping?.feishuLastContentHash).toBeUndefined();
    expect(changed?.conversation?.feishuDocId).toBe('doc-new');

    await patchSyncMapping(conversationId, { feishuDocId: '' });
    const cleared = await getSyncMappingByConversation(conversationId);
    expect(cleared?.mapping?.feishuDocId).toBe('');
    expect(cleared?.mapping?.feishuLastContentHash).toBeUndefined();
    expect(cleared?.conversation?.feishuDocId).toBe('');
  });

  it('deletes conversations, messages, and sync mappings', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'k1',
      title: 'A',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);

    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'u', sequence: 1, updatedAt: 1 },
    ]);

    // Insert a mapping directly.
    const db = await openDb();
    const t = db.transaction(['sync_mappings'], 'readwrite');
    const store = t.objectStore('sync_mappings');
    await reqToPromise(
      store.add({ source: 'debug', conversationKey: 'k1', notionPageId: 'p1', updatedAt: Date.now() }),
    );
    await new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error || new Error('tx failed'));
      t.onabort = () => reject(t.error || new Error('tx aborted'));
    });

    const res = await deleteConversationsByIds([id]);
    expect(res.deletedConversations).toBe(1);
    expect(res.deletedMessages).toBe(1);
    expect(res.deletedMappings).toBe(1);

    const items = await listAllConversationsForTests();
    expect(items.length).toBe(0);

    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['github_cleanup_outbox'], 'readonly');
    expect(await reqToPromise(verifyTx.objectStore('github_cleanup_outbox').count())).toBe(0);
    await txDone(verifyTx);
  });

  it('advances each affected scope once when deleting an article with messages, mapping, image, and comments', async () => {
    const canonicalUrl = 'https://example.com/delete-revisions';
    const convo = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${canonicalUrl}`,
      title: 'Delete revisions',
      url: canonicalUrl,
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'delete me', sequence: 1, updatedAt: 1 },
    ]);
    await seedImageCacheRow({
      conversationId: id,
      url: 'https://example.com/delete.png',
      blob: new Blob(['image'], { type: 'image/png' }),
      byteSize: 5,
    });

    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings', 'article_comments'], 'readwrite');
    await reqToPromise(
      seedTx.objectStore('sync_mappings').add({
        source: 'web',
        conversationKey: `article:${canonicalUrl}`,
        notionPageId: 'page-delete',
      }),
    );
    const commentId = await reqToPromise<number>(
      seedTx.objectStore('article_comments').add({
        parentId: null,
        conversationId: id,
        canonicalUrl,
        quoteText: '',
        commentText: 'detach me',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    await txDone(seedTx);

    const before = {
      conversations: await readDataRevision('conversations'),
      messages: await readDataRevision('messages'),
      sync_mappings: await readDataRevision('sync_mappings'),
      image_cache: await readDataRevision('image_cache'),
      article_comments: await readDataRevision('article_comments'),
    };

    const result = await deleteConversationsByIds([id]);
    expect(result).toEqual({
      deletedConversations: 1,
      deletedMessages: 1,
      deletedMappings: 1,
      deletedImageCache: 1,
    });
    expect(await readDataRevision('conversations')).toBe(before.conversations + 1);
    expect(await readDataRevision('messages')).toBe(before.messages + 1);
    expect(await readDataRevision('sync_mappings')).toBe(before.sync_mappings + 1);
    expect(await readDataRevision('image_cache')).toBe(before.image_cache + 1);
    expect(await readDataRevision('article_comments')).toBe(before.article_comments + 1);

    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['article_comments'], 'readonly');
    const detached = await reqToPromise<any>(verifyTx.objectStore('article_comments').get(commentId));
    await txDone(verifyTx);
    expect(detached).toMatchObject({ id: commentId, conversationId: null, canonicalUrl });
  });

  it('atomically enqueues only identity-owned GitHub managed paths before deleting local facts', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'github-delete',
      title: 'GitHub delete',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    const basename = buildConversationBasename(convo);
    const notePath = `AIChats/${basename}.md`;
    const assetPath = `AIChats/${basename}.assets/${'a'.repeat(64)}.png`;
    const metadata = { sha: 'b'.repeat(40), contentHash: 'c'.repeat(64) };
    await patchSyncMapping(id, {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [notePath]: { ...metadata, kind: 'markdown' },
        [assetPath]: { ...metadata, kind: 'asset' },
        'README.md': { ...metadata, kind: 'markdown' },
        [`OtherFolder/${basename}.md`]: { ...metadata, kind: 'markdown' },
        'AIChats/other-0000000000.md': { ...metadata, kind: 'markdown' },
        [`AIChats/${basename}.assets/not-a-content-hash.png`]: { ...metadata, kind: 'asset' },
      },
      githubProjectionFingerprint: 'd'.repeat(64),
      githubLastSyncedAt: 10,
    });

    await deleteConversationsByIds([id]);

    expect(await getConversationById(id)).toBeNull();
    expect(await getSyncMappingByConversation(id)).toBeNull();
    const db = await openDb();
    const tx = db.transaction(['github_cleanup_outbox'], 'readonly');
    const rows = await reqToPromise<any[]>(tx.objectStore('github_cleanup_outbox').getAll());
    await txDone(tx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      remoteKey: 'github.com/owner/repo@main',
      paths: [assetPath, notePath].sort(),
      reason: 'delete',
    });
    expect(rows[0].nextAttemptAt).toBe(rows[0].createdAt);
  });

  it('keeps article comment trees as orphans on delete and allows canonical-url reattach', async () => {
    const canonicalUrl = 'https://example.com/article';
    const convo = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${canonicalUrl}`,
      title: 'Article',
      url: canonicalUrl,
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    const db = await openDb();
    const tx = db.transaction(['article_comments'], 'readwrite');
    const store = tx.objectStore('article_comments');
    const parentId = await reqToPromise<number>(
      store.add({
        parentId: null,
        conversationId: id,
        canonicalUrl,
        quoteText: 'quote',
        commentText: 'parent',
        locator: { kind: 'text_quote', exact: 'quote' },
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    const replyId = await reqToPromise<number>(
      store.add({
        parentId,
        conversationId: id,
        canonicalUrl,
        quoteText: '',
        commentText: 'reply',
        createdAt: 2,
        updatedAt: 2,
      }) as any,
    );
    await txDone(tx);

    await deleteConversationsByIds([id]);

    const orphanDb = await openDb();
    const orphanTx = orphanDb.transaction(['article_comments'], 'readonly');
    const orphans = await reqToPromise<any[]>(orphanTx.objectStore('article_comments').getAll());
    await txDone(orphanTx);
    expect(orphans).toHaveLength(2);
    expect(orphans.map((row) => row.conversationId)).toEqual([null, null]);
    expect(orphans.find((row) => row.id === replyId)?.parentId).toBe(parentId);
    expect(orphans.find((row) => row.id === parentId)).toMatchObject({
      canonicalUrl,
      quoteText: 'quote',
      commentText: 'parent',
      locator: { kind: 'text_quote', exact: 'quote' },
    });

    const replacement = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${canonicalUrl}`,
      title: 'Article restored',
      url: canonicalUrl,
      lastActivityAt: 2,
    });
    const replacementId = Number(replacement.id);
    await expect(attachOrphanCommentsToConversation(canonicalUrl, replacementId)).resolves.toEqual({ updated: 2 });
    const attached = await listArticleCommentsByConversationId(replacementId);
    expect(attached.map((row) => row.id).sort((a, b) => a - b)).toEqual([parentId, replyId]);
    expect(attached.find((row) => row.id === replyId)?.parentId).toBe(parentId);
  });

  it('does not enqueue corrupt imported GitHub ownership claims', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'corrupt-github-delete',
      title: 'Corrupt',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    const stableId = stableConversationId10(convo);
    const metadata = { sha: 'a'.repeat(40), contentHash: 'b'.repeat(64) };
    await patchSyncMapping(id, {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        'README.md': { ...metadata, kind: 'markdown' },
        'AIChats/another-0000000000.md': { ...metadata, kind: 'markdown' },
        [`AIChats/debug-Corrupt-${stableId}.assets/image.png`]: { ...metadata, kind: 'asset' },
      },
    });

    await deleteConversationsByIds([id]);
    const db = await openDb();
    const tx = db.transaction(['github_cleanup_outbox'], 'readonly');
    expect(await reqToPromise(tx.objectStore('github_cleanup_outbox').count())).toBe(0);
    await txDone(tx);
  });

  it('aborts conversation delete if cleanup enqueue fails, preserving conversation mapping and comments', async () => {
    const canonicalUrl = 'https://example.com/abort';
    const convo = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${canonicalUrl}`,
      title: 'Abort delete',
      url: canonicalUrl,
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    await patchSyncMapping(id, {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [`WebArticles/${buildConversationBasename(convo)}.md`]: {
          kind: 'markdown',
          sha: 'a'.repeat(40),
          contentHash: 'b'.repeat(64),
        },
      },
    });
    const db = await openDb();
    const commentTx = db.transaction(['article_comments'], 'readwrite');
    await reqToPromise(
      commentTx.objectStore('article_comments').add({
        parentId: null,
        conversationId: id,
        canonicalUrl,
        quoteText: '',
        commentText: 'must survive',
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    await txDone(commentTx);
    const revisionsBeforeFailure = {
      conversations: await readDataRevision('conversations'),
      messages: await readDataRevision('messages'),
      sync_mappings: await readDataRevision('sync_mappings'),
      image_cache: await readDataRevision('image_cache'),
      article_comments: await readDataRevision('article_comments'),
    };
    const probeTx = db.transaction(['github_cleanup_outbox'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('github_cleanup_outbox')) as any;
    const originalAdd = prototype.add;
    await txDone(probeTx);

    prototype.add = function add(value: unknown, key?: IDBValidKey) {
      if (this.name === 'github_cleanup_outbox') throw new DOMException('forced outbox failure', 'DataError');
      return originalAdd.call(this, value, key);
    };
    try {
      await expect(deleteConversationsByIds([id])).rejects.toThrow();
    } finally {
      prototype.add = originalAdd;
    }

    expect(await getConversationById(id)).not.toBeNull();
    expect((await getSyncMappingByConversation(id))?.mapping?.githubRemoteKey).toBe('github.com/owner/repo@main');
    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['article_comments', 'github_cleanup_outbox'], 'readonly');
    const comments = await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll());
    expect(comments).toHaveLength(1);
    expect(comments[0]?.conversationId).toBe(id);
    expect(await reqToPromise(verifyTx.objectStore('github_cleanup_outbox').count())).toBe(0);
    await txDone(verifyTx);
    expect(await readDataRevision('conversations')).toBe(revisionsBeforeFailure.conversations);
    expect(await readDataRevision('messages')).toBe(revisionsBeforeFailure.messages);
    expect(await readDataRevision('sync_mappings')).toBe(revisionsBeforeFailure.sync_mappings);
    expect(await readDataRevision('image_cache')).toBe(revisionsBeforeFailure.image_cache);
    expect(await readDataRevision('article_comments')).toBe(revisionsBeforeFailure.article_comments);
  });

  it('rewrites an explicit article identity atomically while migrating owned and orphan comments', async () => {
    const oldUrl = 'https://example.com/old-identity';
    const nextUrl = 'https://example.com/new-identity';
    const existing = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${oldUrl}`,
      title: 'Old identity',
      url: oldUrl,
      lastActivityAt: 1,
    });
    const other = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article:https://example.com/other-owner',
      title: 'Other owner',
      url: 'https://example.com/other-owner',
      lastActivityAt: 1,
    });
    const existingId = Number(existing.id);
    const otherId = Number(other.id);
    const oldPath = `WebArticles/${buildConversationBasename(existing)}.md`;
    await patchSyncMapping(existingId, {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [oldPath]: {
          kind: 'markdown',
          sha: 'a'.repeat(40),
          contentHash: 'b'.repeat(64),
        },
      },
      githubProjectionFingerprint: 'c'.repeat(64),
      githubLastSyncedAt: 10,
    });

    const db = await openDb();
    const commentTx = db.transaction(['article_comments'], 'readwrite');
    const comments = commentTx.objectStore('article_comments');
    const ownedId = await reqToPromise<number>(
      comments.add({
        parentId: null,
        conversationId: existingId,
        canonicalUrl: oldUrl,
        quoteText: 'owned quote',
        commentText: 'owned',
        locator: { kind: 'text_quote', exact: 'owned quote' },
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    const orphanId = await reqToPromise<number>(
      comments.add({
        parentId: null,
        conversationId: null,
        canonicalUrl: oldUrl,
        quoteText: 'orphan quote',
        commentText: 'orphan',
        createdAt: 2,
        updatedAt: 2,
      }) as any,
    );
    const otherIdComment = await reqToPromise<number>(
      comments.add({
        parentId: null,
        conversationId: otherId,
        canonicalUrl: oldUrl,
        quoteText: 'other quote',
        commentText: 'other',
        createdAt: 3,
        updatedAt: 3,
      }) as any,
    );
    await txDone(commentTx);

    const revisionsBeforeRewrite = {
      conversations: await readDataRevision('conversations'),
      syncMappings: await readDataRevision('sync_mappings'),
      articleComments: await readDataRevision('article_comments'),
    };

    const rewritten = await upsertConversation({
      id: existingId,
      sourceType: 'article',
      source: 'web',
      conversationKey: String(existing.conversationKey),
      title: 'New identity',
      url: nextUrl,
      lastActivityAt: 2,
    });

    expect(Number(rewritten.id)).toBe(existingId);
    expect(rewritten.url).toBe(nextUrl);
    expect(rewritten.conversationKey).toBe(`article:${nextUrl}`);
    const movedMapping = await getSyncMappingByConversation(existingId);
    expect(movedMapping?.mapping?.githubRemoteKey).toBeUndefined();
    expect(movedMapping?.mapping?.githubManagedFiles).toBeUndefined();

    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['article_comments', 'github_cleanup_outbox'], 'readonly');
    const commentRows = await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll());
    const cleanupRows = await reqToPromise<any[]>(verifyTx.objectStore('github_cleanup_outbox').getAll());
    await txDone(verifyTx);

    expect(commentRows.find((row) => row.id === ownedId)).toMatchObject({
      conversationId: existingId,
      canonicalUrl: nextUrl,
      quoteText: 'owned quote',
      locator: { kind: 'text_quote', exact: 'owned quote' },
    });
    expect(commentRows.find((row) => row.id === orphanId)).toMatchObject({
      conversationId: null,
      canonicalUrl: nextUrl,
      commentText: 'orphan',
    });
    expect(commentRows.find((row) => row.id === otherIdComment)).toMatchObject({
      conversationId: otherId,
      canonicalUrl: oldUrl,
      commentText: 'other',
    });
    expect(cleanupRows).toHaveLength(1);
    expect(cleanupRows[0]).toMatchObject({
      remoteKey: 'github.com/owner/repo@main',
      paths: [oldPath],
      reason: 'identity_move',
      replacementConversationId: existingId,
    });
    expect(cleanupRows[0].nextAttemptAt).toBe(cleanupRows[0].createdAt);
    expect(await readDataRevision('conversations')).toBe(revisionsBeforeRewrite.conversations + 1);
    expect(await readDataRevision('sync_mappings')).toBe(revisionsBeforeRewrite.syncMappings + 1);
    expect(await readDataRevision('article_comments')).toBe(revisionsBeforeRewrite.articleComments + 1);
  });

  it('skips an equivalent canonical mapping put while still deleting the legacy identity row', async () => {
    const oldUrl = 'https://example.com/equivalent-mapping-old';
    const nextUrl = 'https://example.com/equivalent-mapping-new';
    const existing = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${oldUrl}`,
      title: 'Equivalent mapping',
      url: oldUrl,
      lastActivityAt: 1,
    });
    const existingId = Number(existing.id);

    const db = await openDb();
    const seedTx = db.transaction(['sync_mappings'], 'readwrite');
    const mappings = seedTx.objectStore('sync_mappings');
    const sharedBusinessState = {
      notionPageId: 'page-1',
      notionPageUrl: 'https://notion.so/page-1',
      lastSyncedAt: 20,
      futureProviderMetadata: { nested: { a: 1, b: 2 } },
    };
    const legacyId = await reqToPromise<number>(
      mappings.add({
        source: 'web',
        conversationKey: `article:${oldUrl}`,
        ...sharedBusinessState,
        updatedAt: 1,
      }) as any,
    );
    const targetId = await reqToPromise<number>(
      mappings.add({
        conversationKey: `article:${nextUrl}`,
        source: 'web',
        futureProviderMetadata: { nested: { b: 2, a: 1 } },
        notionPageUrl: 'https://notion.so/page-1',
        notionPageId: 'page-1',
        lastSyncedAt: 20,
        updatedAt: 999,
      }) as any,
    );
    await txDone(seedTx);

    const probeTx = db.transaction(['sync_mappings'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('sync_mappings')) as any;
    const originalPut = prototype.put;
    await txDone(probeTx);

    prototype.put = function put(value: unknown, key?: IDBValidKey) {
      if (this.name === 'sync_mappings') throw new DOMException('equivalent mapping must not be put', 'DataError');
      return originalPut.call(this, value, key);
    };
    try {
      const rewritten = await upsertConversation({
        id: existingId,
        sourceType: 'article',
        source: 'web',
        conversationKey: `article:${oldUrl}`,
        title: 'Equivalent mapping rewritten',
        url: nextUrl,
        lastActivityAt: 2,
      });
      expect(rewritten.conversationKey).toBe(`article:${nextUrl}`);
    } finally {
      prototype.put = originalPut;
    }

    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['sync_mappings'], 'readonly');
    const rows = await reqToPromise<any[]>(verifyTx.objectStore('sync_mappings').getAll());
    await txDone(verifyTx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: targetId,
      source: 'web',
      conversationKey: `article:${nextUrl}`,
      updatedAt: 999,
    });
    expect(rows.some((row) => Number(row.id) === Number(legacyId))).toBe(false);
  });

  it('aborts an article identity rewrite when GitHub cleanup enqueue fails', async () => {
    const oldUrl = 'https://example.com/rewrite-abort-old';
    const nextUrl = 'https://example.com/rewrite-abort-new';
    const existing = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: `article:${oldUrl}`,
      title: 'Rewrite abort',
      url: oldUrl,
      lastActivityAt: 1,
    });
    const existingId = Number(existing.id);
    const oldPath = `WebArticles/${buildConversationBasename(existing)}.md`;
    await patchSyncMapping(existingId, {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [oldPath]: { kind: 'markdown', sha: 'a'.repeat(40), contentHash: 'b'.repeat(64) },
      },
    });
    const db = await openDb();
    const commentTx = db.transaction(['article_comments'], 'readwrite');
    await reqToPromise(
      commentTx.objectStore('article_comments').add({
        parentId: null,
        conversationId: existingId,
        canonicalUrl: oldUrl,
        quoteText: '',
        commentText: 'must stay old',
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    await txDone(commentTx);
    const probeTx = db.transaction(['github_cleanup_outbox'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('github_cleanup_outbox')) as any;
    const originalAdd = prototype.add;
    await txDone(probeTx);

    prototype.add = function add(value: unknown, key?: IDBValidKey) {
      if (this.name === 'github_cleanup_outbox') throw new DOMException('forced identity outbox failure', 'DataError');
      return originalAdd.call(this, value, key);
    };
    try {
      await expect(
        upsertConversation({
          id: existingId,
          sourceType: 'article',
          source: 'web',
          conversationKey: String(existing.conversationKey),
          title: 'Rewrite abort new',
          url: nextUrl,
          lastActivityAt: 2,
        }),
      ).rejects.toThrow();
    } finally {
      prototype.add = originalAdd;
    }

    const preserved = await getConversationById(existingId);
    expect(preserved).toMatchObject({ url: oldUrl, conversationKey: `article:${oldUrl}` });
    expect((await getSyncMappingByConversation(existingId))?.mapping).toMatchObject({
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: { [oldPath]: expect.any(Object) },
    });
    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['article_comments', 'github_cleanup_outbox'], 'readonly');
    const rows = await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ conversationId: existingId, canonicalUrl: oldUrl, commentText: 'must stay old' });
    expect(await reqToPromise(verifyTx.objectStore('github_cleanup_outbox').count())).toBe(0);
    await txDone(verifyTx);
  });

  it('does not run article URL fallback for non-article payloads', async () => {
    const openCursorSpy = vi.spyOn(IDBIndex.prototype, 'openCursor');
    try {
      const conversation = await upsertConversation({
        sourceType: 'chat',
        source: 'web',
        conversationKey: 'chat-no-article-fallback',
        title: 'Chat',
        url: 'https://example.com/preferred',
        lastActivityAt: 1,
      });
      expect(conversation.__isNew).toBe(true);
      const siteFallbackCursors = openCursorSpy.mock.contexts.filter(
        (context) => String((context as IDBIndex)?.name || '') === 'by_listSiteKey_lastActivityAt_id',
      );
      expect(siteFallbackCursors).toHaveLength(0);
    } finally {
      openCursorSpy.mockRestore();
    }
  });

  it('rejects new Web Article writes that only provide a legacy key or an invalid URL', async () => {
    await expect(
      upsertConversation({
        sourceType: 'article',
        source: 'web',
        conversationKey: 'legacy_article_https://example.com/legacy-only',
        title: 'Legacy key only',
        lastActivityAt: 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid_article_url' });

    await expect(
      upsertConversation({
        sourceType: 'article',
        source: 'web',
        conversationKey: 'article:https://example.com/ignored',
        title: 'Invalid URL',
        url: 'mailto:test@example.com',
        lastActivityAt: 1,
      }),
    ).rejects.toMatchObject({ code: 'invalid_article_url' });
  });

  it('updates a Web Article URL atomically and reports canonical conflicts without changing revisions', async () => {
    const keep = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'ignored-keep',
      title: 'Keep',
      url: 'https://example.com/keep#old',
      lastActivityAt: 10,
    });
    const conflict = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'ignored-conflict',
      title: 'Conflict',
      url: 'https://example.com/target',
      lastActivityAt: 20,
    });
    const baseline = {
      conversations: await readDataRevision('conversations'),
      messages: await readDataRevision('messages'),
      sync_mappings: await readDataRevision('sync_mappings'),
      image_cache: await readDataRevision('image_cache'),
      article_comments: await readDataRevision('article_comments'),
    };

    const conflictResult = await updateConversationUrlById({
      conversationId: Number(keep.id),
      url: 'HTTPS://Example.com/target#fragment',
      mergeExisting: false,
    });
    expect(conflictResult).toMatchObject({
      status: 'conflict',
      conversationId: Number(keep.id),
      url: 'https://example.com/target',
      changed: false,
      merged: false,
      conflictConversationId: Number(conflict.id),
      mergeSummary: null,
    });
    expect(await readDataRevision('conversations')).toBe(baseline.conversations);
    expect(await readDataRevision('messages')).toBe(baseline.messages);
    expect(await readDataRevision('sync_mappings')).toBe(baseline.sync_mappings);
    expect(await readDataRevision('image_cache')).toBe(baseline.image_cache);
    expect(await readDataRevision('article_comments')).toBe(baseline.article_comments);
    expect((await getConversationById(Number(keep.id)))?.url).toBe('https://example.com/keep');

    const noOp = await updateConversationUrlById({
      conversationId: Number(keep.id),
      url: 'https://example.com/keep#another-fragment',
    });
    expect(noOp).toMatchObject({ status: 'updated', changed: false, merged: false, url: 'https://example.com/keep' });
    expect(await readDataRevision('conversations')).toBe(baseline.conversations);
  });

  it('merges a URL conflict and rewrites mapping/comments/messages in one tracked transaction', async () => {
    const keep = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'keep-url-update',
      title: 'Keep',
      url: 'https://example.com/old',
      lastActivityAt: 10,
    });
    const remove = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'remove-url-update',
      title: 'Remove',
      url: 'https://example.com/target',
      lastActivityAt: 20,
    });
    const keepId = Number(keep.id);
    const removeId = Number(remove.id);
    await syncConversationMessages(removeId, [
      { messageKey: 'm-url', role: 'assistant', contentMarkdown: 'moved', sequence: 1 },
    ]);
    await patchSyncMapping(removeId, {
      notionPageId: 'page-target',
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [`WebArticles/${buildConversationBasename(remove)}.md`]: {
          kind: 'markdown',
          sha: 'a'.repeat(40),
          contentHash: 'b'.repeat(64),
        },
      },
    });
    const db = await openDb();
    const tx = db.transaction(['article_comments'], 'readwrite');
    const commentId = await reqToPromise<number>(
      tx.objectStore('article_comments').add({
        parentId: null,
        conversationId: removeId,
        canonicalUrl: 'https://example.com/target',
        quoteText: '',
        commentText: 'move me',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    await txDone(tx);
    const baseline = {
      conversations: await readDataRevision('conversations'),
      messages: await readDataRevision('messages'),
      sync_mappings: await readDataRevision('sync_mappings'),
      article_comments: await readDataRevision('article_comments'),
    };

    const result = await updateConversationUrlById({
      conversationId: keepId,
      url: 'https://example.com/target#fragment',
      mergeExisting: true,
    });
    expect(result).toMatchObject({
      status: 'updated',
      conversationId: keepId,
      url: 'https://example.com/target',
      conversationKey: 'article:https://example.com/target',
      changed: true,
      merged: true,
      removedConversationId: removeId,
      conflictConversationId: null,
      mergeSummary: {
        keptConversationId: keepId,
        removedConversationId: removeId,
        merged: true,
      },
    });
    expect(await getConversationById(removeId)).toBeNull();
    expect(await getConversationById(keepId)).toMatchObject({
      id: keepId,
      source: 'web',
      conversationKey: 'article:https://example.com/target',
      url: 'https://example.com/target',
      title: 'Keep',
    });
    expect((await getMessagesByConversationId(keepId)).map((item) => item.messageKey)).toEqual(['m-url']);
    const mapping = await getSyncMappingByConversation(keepId);
    expect(mapping?.mapping).toMatchObject({ notionPageId: 'page-target' });
    expect(mapping?.mapping?.githubRemoteKey).toBeUndefined();
    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['article_comments', 'github_cleanup_outbox'], 'readonly');
    expect(await reqToPromise<any>(verifyTx.objectStore('article_comments').get(commentId))).toMatchObject({
      conversationId: keepId,
      canonicalUrl: 'https://example.com/target',
    });
    expect((await reqToPromise<any[]>(verifyTx.objectStore('github_cleanup_outbox').getAll())).length).toBeGreaterThan(
      0,
    );
    await txDone(verifyTx);
    expect(await readDataRevision('conversations')).toBe(baseline.conversations + 1);
    expect(await readDataRevision('messages')).toBe(baseline.messages + 1);
    expect(await readDataRevision('sync_mappings')).toBe(baseline.sync_mappings + 1);
    expect(await readDataRevision('article_comments')).toBe(baseline.article_comments + 1);
  });

  it('serializes competing URL rewrites into success plus stable conflict instead of leaking ConstraintError', async () => {
    const left = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'left',
      url: 'https://example.com/left',
      lastActivityAt: 1,
    });
    const right = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'right',
      url: 'https://example.com/right',
      lastActivityAt: 2,
    });
    const target = 'https://example.com/race-target';
    const settled = await Promise.all([
      updateConversationUrlById({ conversationId: Number(left.id), url: target }),
      updateConversationUrlById({ conversationId: Number(right.id), url: target }),
    ]);
    expect(settled.filter((item) => item.status === 'updated')).toHaveLength(1);
    expect(settled.filter((item) => item.status === 'conflict')).toHaveLength(1);
    expect(settled.find((item) => item.status === 'conflict')?.conflictConversationId).toBe(
      settled.find((item) => item.status === 'updated')?.conversationId,
    );
    const rows = [await getConversationById(Number(left.id)), await getConversationById(Number(right.id))];
    expect(rows.filter((row) => row?.url === target)).toHaveLength(1);
  });

  it('updates non-Web-Article URLs without changing identity and keeps invalid URL errors stable', async () => {
    const chat = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'chat-url',
      url: 'https://chatgpt.com/c/old',
      lastActivityAt: 1,
    });
    const beforeRevision = await readDataRevision('conversations');
    const updated = await updateConversationUrlById({
      conversationId: Number(chat.id),
      url: 'HTTPS://Example.com/new#fragment',
    });
    expect(updated).toMatchObject({
      status: 'updated',
      conversationId: Number(chat.id),
      url: 'https://example.com/new',
      source: 'chatgpt',
      conversationKey: 'chat-url',
      changed: true,
      merged: false,
    });
    expect(await getConversationById(Number(chat.id))).toMatchObject({
      source: 'chatgpt',
      conversationKey: 'chat-url',
      url: 'https://example.com/new',
    });
    expect(await readDataRevision('conversations')).toBe(beforeRevision + 1);

    await expect(
      updateConversationUrlById({ conversationId: 999999, url: 'https://example.com/new' }),
    ).rejects.toMatchObject({
      code: 'conversation_not_found',
    });
    await expect(
      updateConversationUrlById({ conversationId: Number(chat.id), url: 'mailto:test@example.com' }),
    ).rejects.toMatchObject({
      code: 'invalid_url',
    });

    const article = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'ignored-invalid-url',
      url: 'https://example.com/article',
      lastActivityAt: 1,
    });
    await expect(
      updateConversationUrlById({ conversationId: Number(article.id), url: 'mailto:test@example.com' }),
    ).rejects.toMatchObject({
      code: 'invalid_article_url',
    });
  });

  it('merges conversations by ids and migrates messages + sync mappings', async () => {
    const keep = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'keep',
      title: '',
      url: 'https://example.com/a',
      notionPageId: '',
      warningFlags: ['w1'],
      lastActivityAt: 10,
    });
    const remove = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'remove',
      title: 'From remove',
      url: 'https://example.com/b',
      notionPageId: 'page_remove',
      warningFlags: ['w2'],
      lastActivityAt: 20,
    });
    const keepId = Number(keep.id);
    const removeId = Number(remove.id);
    const keepKey = String(keep.conversationKey || '');
    const removeKey = String(remove.conversationKey || '');

    await syncConversationMessages(removeId, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'u', sequence: 1, updatedAt: 1 },
      { messageKey: 'm2', role: 'assistant', contentMarkdown: 'a', sequence: 2, updatedAt: 2 },
    ]);

    const ownedLegacyPath = `WebArticles/${buildConversationBasename(remove)}.md`;
    const db = await openDb();
    const t = db.transaction(['sync_mappings', 'article_comments'], 'readwrite');
    await reqToPromise(
      t.objectStore('sync_mappings').add({
        source: 'web',
        conversationKey: removeKey,
        notionPageId: 'page_remove',
        notionPageUrl: 'https://notion.so/page_remove',
        lastSyncedMessageKey: 'x',
        lastSyncedSequence: 2,
        notionSections: { conversations: { headingBlockId: 'h-remove' } },
        notionSectionCursors: { conversations: { lastSyncedMessageKey: 'x', lastSyncedSequence: 2 } },
        feishuDocId: 'doc-remove',
        feishuLastContentHash: 'hash-remove',
        githubRemoteKey: 'github.com/owner/repo@main',
        githubManagedFiles: {
          [ownedLegacyPath]: { kind: 'markdown', sha: 'a'.repeat(40), contentHash: 'b'.repeat(64) },
          'README.md': { kind: 'markdown', sha: 'c'.repeat(40), contentHash: 'd'.repeat(64) },
        },
        githubProjectionFingerprint: 'e'.repeat(64),
        githubLastSyncedAt: 30,
        legacyOnly: true,
        updatedAt: 1,
      }),
    );
    const comments = t.objectStore('article_comments');
    const parentId = await reqToPromise<number>(
      comments.add({
        parentId: null,
        conversationId: removeId,
        canonicalUrl: String(remove.url),
        quoteText: 'merge quote',
        commentText: 'merge parent',
        createdAt: 1,
        updatedAt: 1,
      }) as any,
    );
    const replyId = await reqToPromise<number>(
      comments.add({
        parentId,
        conversationId: removeId,
        canonicalUrl: String(remove.url),
        quoteText: '',
        commentText: 'merge reply',
        createdAt: 2,
        updatedAt: 2,
      }) as any,
    );
    await txDone(t);

    const res = await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });
    expect(res.keptConversationId).toBe(keepId);
    expect(res.removedConversationId).toBe(removeId);
    expect(res.merged).toBe(true);

    const items = await listAllConversationsForTests();
    expect(items.map((c) => c.conversationKey)).toEqual([keepKey]);
    expect(items[0]).toMatchObject({
      conversationKey: keepKey,
      title: 'From remove',
      notionPageId: 'page_remove',
    });
    expect(items[0].warningFlags).toEqual(['w1', 'w2']);
    expect(Number(items[0].lastActivityAt)).toBe(20);

    const moved = await getMessagesByConversationId(keepId);
    expect(moved.map((m) => m.messageKey)).toEqual(['m1', 'm2']);

    const reopened = await openDb();
    const verifyTx = reopened.transaction(['sync_mappings', 'article_comments', 'github_cleanup_outbox'], 'readonly');
    const verifyMappings = await reqToPromise<any[]>(verifyTx.objectStore('sync_mappings').getAll());
    const verifyComments = await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll());
    const cleanupRows = await reqToPromise<any[]>(verifyTx.objectStore('github_cleanup_outbox').getAll());
    await txDone(verifyTx);

    expect(verifyMappings).toHaveLength(1);
    expect(verifyMappings[0]).toMatchObject({
      source: 'web',
      conversationKey: keepKey,
      notionPageId: 'page_remove',
      notionPageUrl: 'https://notion.so/page_remove',
      lastSyncedMessageKey: 'x',
      lastSyncedSequence: 2,
      notionSections: { conversations: { headingBlockId: 'h-remove' } },
      feishuDocId: 'doc-remove',
      feishuLastContentHash: 'hash-remove',
      legacyOnly: true,
    });
    expect(verifyMappings[0]?.githubRemoteKey).toBeUndefined();
    expect(verifyMappings[0]?.githubManagedFiles).toBeUndefined();
    expect(verifyComments.find((row) => row.id === parentId)).toMatchObject({
      conversationId: keepId,
      canonicalUrl: String(keep.url),
      commentText: 'merge parent',
    });
    expect(verifyComments.find((row) => row.id === replyId)).toMatchObject({
      parentId,
      conversationId: keepId,
      canonicalUrl: String(keep.url),
      commentText: 'merge reply',
    });
    expect(cleanupRows).toHaveLength(1);
    expect(cleanupRows[0]).toMatchObject({
      remoteKey: 'github.com/owner/repo@main',
      paths: [ownedLegacyPath],
      reason: 'identity_move',
      replacementConversationId: keepId,
    });
  });

  it('deduplicates same-URL valid image assets without overwriting the keep-side payload', async () => {
    const { keepId, removeId } = await createMergePair('image-valid');
    const url = 'https://example.com/shared-valid.png';
    const keepIdAsset = await seedImageCacheRow({
      conversationId: keepId,
      url,
      blob: new Blob(['keep'], { type: 'image/png' }),
      byteSize: 4,
      updatedAt: 10,
    });
    await seedImageCacheRow({
      conversationId: removeId,
      url,
      blob: new Blob(['remove'], { type: 'image/png' }),
      byteSize: 6,
      updatedAt: 20,
    });
    const beforeConversationRevision = await readDataRevision('conversations');

    const result = await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });

    expect(result).toMatchObject({ merged: true, movedImageCache: 0 });
    const rows = await readImageCacheRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: keepIdAsset, conversationId: keepId, url, byteSize: 4 });
    expect(await readDataRevision('image_cache')).toBe(1);
    expect(await readDataRevision('conversations')).toBe(beforeConversationRevision + 1);
    expect(await readDataRevision('messages')).toBe(0);
    expect(await readDataRevision('sync_mappings')).toBe(0);
    expect(await readDataRevision('article_comments')).toBe(0);
  });

  it('repairs an invalid keep-side image with the valid remove-side payload while preserving keep identity', async () => {
    const { keepId, removeId } = await createMergePair('image-repair');
    const url = 'https://example.com/shared-repair.png';
    const keepAssetId = await seedImageCacheRow({
      conversationId: keepId,
      url,
      blob: new Blob([], { type: 'image/png' }),
      byteSize: 0,
      updatedAt: 10,
    });
    await seedImageCacheRow({
      conversationId: removeId,
      url,
      blob: new Blob(['source'], { type: 'image/webp' }),
      byteSize: 6,
      contentType: 'image/webp',
      updatedAt: 20,
    });

    const result = await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });

    expect(result.movedImageCache).toBe(1);
    const rows = await readImageCacheRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: keepAssetId,
      conversationId: keepId,
      url,
      byteSize: 6,
      contentType: 'image/webp',
    });
    expect((rows[0].blob as Blob).size).toBe(6);
    expect(await readDataRevision('image_cache')).toBe(1);
  });

  it('deterministically keeps the keep-side row when both colliding image payloads are invalid', async () => {
    const { keepId, removeId } = await createMergePair('image-invalid');
    const url = 'https://example.com/shared-invalid.png';
    const keepAssetId = await seedImageCacheRow({ conversationId: keepId, url, blob: new Blob([]), byteSize: 0 });
    await seedImageCacheRow({ conversationId: removeId, url, blob: new Blob([]), byteSize: 0 });

    const result = await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });

    expect(result.movedImageCache).toBe(0);
    const rows = await readImageCacheRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: keepAssetId, conversationId: keepId, url, byteSize: 0 });
    expect(await readDataRevision('image_cache')).toBe(1);
  });

  it('reassigns a non-colliding image row without changing its asset id', async () => {
    const { keepId, removeId } = await createMergePair('image-move');
    const url = 'https://example.com/remove-only.png';
    const removeAssetId = await seedImageCacheRow({
      conversationId: removeId,
      url,
      blob: new Blob(['move'], { type: 'image/png' }),
      byteSize: 4,
    });

    const result = await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });

    expect(result.movedImageCache).toBe(1);
    const rows = await readImageCacheRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: removeAssetId, conversationId: keepId, url, byteSize: 4 });
    expect(await readDataRevision('image_cache')).toBe(1);
  });

  it('rolls back earlier merge mutations and all revisions when an image write fails', async () => {
    const { keepId, removeId } = await createMergePair('image-abort');
    await syncConversationMessages(removeId, [
      { messageKey: 'm1', role: 'user', contentMarkdown: 'remove-message', sequence: 1, updatedAt: 1 },
    ]);
    await seedImageCacheRow({
      conversationId: removeId,
      url: 'https://example.com/fail.png',
      blob: new Blob(['fail'], { type: 'image/png' }),
      byteSize: 4,
    });
    const revisionsBefore = {
      conversations: await readDataRevision('conversations'),
      messages: await readDataRevision('messages'),
      sync_mappings: await readDataRevision('sync_mappings'),
      image_cache: await readDataRevision('image_cache'),
      article_comments: await readDataRevision('article_comments'),
    };

    const db = await openDb();
    const probeTx = db.transaction(['image_cache'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('image_cache')) as any;
    const originalPut = prototype.put;
    await txDone(probeTx);
    prototype.put = function put(value: unknown, key?: IDBValidKey) {
      if (this.name === 'image_cache') throw new DOMException('forced image merge failure', 'DataError');
      return originalPut.call(this, value, key);
    };
    try {
      await expect(
        mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId }),
      ).rejects.toThrow();
    } finally {
      prototype.put = originalPut;
    }

    expect(await getConversationById(keepId)).not.toBeNull();
    expect(await getConversationById(removeId)).not.toBeNull();
    expect(await getMessagesByConversationId(keepId)).toEqual([]);
    expect((await getMessagesByConversationId(removeId)).map((row) => row.messageKey)).toEqual(['m1']);
    expect((await readImageCacheRows())[0]).toMatchObject({ conversationId: removeId });
    expect(await readDataRevision('conversations')).toBe(revisionsBefore.conversations);
    expect(await readDataRevision('messages')).toBe(revisionsBefore.messages);
    expect(await readDataRevision('sync_mappings')).toBe(revisionsBefore.sync_mappings);
    expect(await readDataRevision('image_cache')).toBe(revisionsBefore.image_cache);
    expect(await readDataRevision('article_comments')).toBe(revisionsBefore.article_comments);
  });

  it('keeps canonical provider targets atomic when merging conversations with conflicting mappings', async () => {
    const keep = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'keep-conflict',
      title: 'keep',
      url: 'https://example.com/keep',
      notionPageId: '',
      feishuDocId: '',
      lastActivityAt: 10,
    });
    const remove = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'remove-conflict',
      title: 'remove',
      url: 'https://example.com/remove',
      notionPageId: 'page-remove-conversation',
      feishuDocId: 'doc-remove-conversation',
      lastActivityAt: 20,
    });
    const keepId = Number(keep.id);
    const removeId = Number(remove.id);
    const keepKey = String(keep.conversationKey || '');
    const removeKey = String(remove.conversationKey || '');
    const keepGithubPath = `WebArticles/${buildConversationBasename(keep)}.md`;
    const removeGithubPath = `WebArticles/${buildConversationBasename(remove)}.md`;

    const db = await openDb();
    const tx = db.transaction(['sync_mappings'], 'readwrite');
    const store = tx.objectStore('sync_mappings');
    await reqToPromise(
      store.add({
        source: 'web',
        conversationKey: keepKey,
        notionPageId: 'page-keep',
        notionPageUrl: 'https://notion.so/page-keep',
        lastSyncedMessageKey: 'keep-m1',
        lastSyncedSequence: 1,
        notionSections: { conversations: { headingBlockId: 'h-keep' } },
        notionSectionCursors: { conversations: { lastSyncedMessageKey: 'keep-m1', lastSyncedSequence: 1 } },
        feishuDocId: 'doc-keep',
        feishuLastContentHash: 'hash-keep',
        githubRemoteKey: 'github.com/owner/target@main',
        githubManagedFiles: {
          [keepGithubPath]: { kind: 'markdown', sha: 'a'.repeat(40), contentHash: 'b'.repeat(64) },
        },
        githubProjectionFingerprint: 'c'.repeat(64),
        githubLastSyncedAt: 10,
        sharedMetadata: 'target',
        updatedAt: 10,
      }),
    );
    await reqToPromise(
      store.add({
        source: 'web',
        conversationKey: removeKey,
        notionPageId: 'page-remove',
        notionPageUrl: 'https://notion.so/page-remove',
        lastSyncedMessageKey: 'remove-m9',
        lastSyncedSequence: 9,
        notionSections: { conversations: { headingBlockId: 'h-remove' } },
        notionSectionCursors: { conversations: { lastSyncedMessageKey: 'remove-m9', lastSyncedSequence: 9 } },
        feishuDocId: 'doc-remove',
        feishuLastContentHash: 'hash-remove',
        githubRemoteKey: 'github.com/owner/legacy@main',
        githubManagedFiles: {
          [removeGithubPath]: { kind: 'markdown', sha: 'd'.repeat(40), contentHash: 'e'.repeat(64) },
        },
        githubProjectionFingerprint: 'f'.repeat(64),
        githubLastSyncedAt: 99,
        sharedMetadata: 'legacy',
        legacyOnly: true,
        updatedAt: 99,
      }),
    );
    await txDone(tx);

    await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });

    const reopened = await openDb();
    const verifyTx = reopened.transaction(['sync_mappings', 'github_cleanup_outbox'], 'readonly');
    const mappings = await reqToPromise<any[]>(verifyTx.objectStore('sync_mappings').getAll());
    const cleanupRows = await reqToPromise<any[]>(verifyTx.objectStore('github_cleanup_outbox').getAll());
    await txDone(verifyTx);

    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({
      source: 'web',
      conversationKey: keepKey,
      notionPageId: 'page-keep',
      notionPageUrl: 'https://notion.so/page-keep',
      lastSyncedMessageKey: 'keep-m1',
      lastSyncedSequence: 1,
      notionSections: { conversations: { headingBlockId: 'h-keep' } },
      notionSectionCursors: { conversations: { lastSyncedMessageKey: 'keep-m1', lastSyncedSequence: 1 } },
      feishuDocId: 'doc-keep',
      feishuLastContentHash: 'hash-keep',
      githubRemoteKey: 'github.com/owner/target@main',
      githubManagedFiles: {
        [keepGithubPath]: { kind: 'markdown', sha: 'a'.repeat(40), contentHash: 'b'.repeat(64) },
      },
      githubProjectionFingerprint: 'c'.repeat(64),
      githubLastSyncedAt: 10,
      sharedMetadata: 'target',
      legacyOnly: true,
    });
    expect(cleanupRows).toHaveLength(1);
    expect(cleanupRows[0]).toMatchObject({
      remoteKey: 'github.com/owner/legacy@main',
      paths: [removeGithubPath],
      reason: 'identity_move',
      replacementConversationId: keepId,
    });
  });

  it('aborts duplicate merge when GitHub cleanup enqueue fails', async () => {
    const keep = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'merge-abort-keep',
      title: 'keep',
      url: 'https://example.com/merge-abort-keep',
      lastActivityAt: 1,
    });
    const remove = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'merge-abort-remove',
      title: 'remove',
      url: 'https://example.com/merge-abort-remove',
      lastActivityAt: 2,
    });
    const keepId = Number(keep.id);
    const removeId = Number(remove.id);
    const removePath = `WebArticles/${buildConversationBasename(remove)}.md`;
    await patchSyncMapping(removeId, {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [removePath]: { kind: 'markdown', sha: 'a'.repeat(40), contentHash: 'b'.repeat(64) },
      },
    });

    const db = await openDb();
    const commentTx = db.transaction(['article_comments'], 'readwrite');
    await reqToPromise(
      commentTx.objectStore('article_comments').add({
        parentId: null,
        conversationId: removeId,
        canonicalUrl: String(remove.url),
        quoteText: '',
        commentText: 'must remain on remove',
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    await txDone(commentTx);
    const probeTx = db.transaction(['github_cleanup_outbox'], 'readonly');
    const prototype = Object.getPrototypeOf(probeTx.objectStore('github_cleanup_outbox')) as any;
    const originalAdd = prototype.add;
    await txDone(probeTx);

    prototype.add = function add(value: unknown, key?: IDBValidKey) {
      if (this.name === 'github_cleanup_outbox') throw new DOMException('forced merge outbox failure', 'DataError');
      return originalAdd.call(this, value, key);
    };
    try {
      await expect(
        mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId }),
      ).rejects.toThrow();
    } finally {
      prototype.add = originalAdd;
    }

    expect(await getConversationById(keepId)).not.toBeNull();
    expect(await getConversationById(removeId)).not.toBeNull();
    expect((await getSyncMappingByConversation(removeId))?.mapping?.githubRemoteKey).toBe('github.com/owner/repo@main');
    const verifyDb = await openDb();
    const verifyTx = verifyDb.transaction(['article_comments', 'github_cleanup_outbox'], 'readonly');
    const comments = await reqToPromise<any[]>(verifyTx.objectStore('article_comments').getAll());
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      conversationId: removeId,
      canonicalUrl: String(remove.url),
      commentText: 'must remain on remove',
    });
    expect(await reqToPromise(verifyTx.objectStore('github_cleanup_outbox').count())).toBe(0);
    await txDone(verifyTx);
  });

  it('maintains listSourceKey/listSiteKey on upsert and merge writes', async () => {
    const keep = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article:https://example.org/keep',
      title: 'keep',
      url: 'https://example.org/keep',
      lastActivityAt: 1,
    });
    const remove = await upsertConversation({
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article:https://example.com/post',
      title: 'remove',
      url: 'https://example.com/post',
      lastActivityAt: 2,
    });

    expect(keep.listSourceKey).toBe('web');
    expect(keep.listSiteKey).toBe('domain:example.org');
    expect(remove.listSourceKey).toBe('web');
    expect(remove.listSiteKey).toBe('domain:example.com');

    const keepId = Number(keep.id);
    const removeId = Number(remove.id);
    await mergeConversationsByIds({ keepConversationId: keepId, removeConversationId: removeId });

    const merged = await getConversationById(keepId);
    expect(merged).toBeTruthy();
    expect(merged?.listSourceKey).toBe('web');
    expect(merged?.listSiteKey).toBe('domain:example.org');
  });
});

describe('canonical video storage', () => {
  it('persists Video metadata, preserves non-empty context, and clears obsolete diagnostics on recapture', async () => {
    const payload = {
      sourceType: 'video',
      source: 'video',
      conversationKey: 'video:https://www.bilibili.com/video/BV1TEST12345/',
      title: 'Video',
      url: 'https://www.bilibili.com/video/BV1TEST12345/',
      author: 'Author',
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'Full description',
      transcriptSource: 'A',
      hasTimestamps: true,
      lastActivityAt: 10,
    };

    const created = await upsertConversation(payload);
    const id = Number(created.id);
    expect(await getConversationById(id)).toMatchObject({
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'Full description',
    });
    expect(await getConversationById(id)).not.toHaveProperty('transcriptSource');
    expect(await getConversationById(id)).not.toHaveProperty('hasTimestamps');

    const stableRevision = await readDataRevision('conversations');
    await upsertConversation({
      ...payload,
      platform: '',
      durationSeconds: null,
      thumbnailUrl: '',
      videoDescription: '',
      transcriptSource: undefined,
      hasTimestamps: undefined,
    });
    expect(await readDataRevision('conversations')).toBe(stableRevision);
    expect(await getConversationById(id)).toMatchObject({
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'Full description',
    });

    const db = await openDb();
    const tx = db.transaction(['conversations'], 'readwrite');
    const store = tx.objectStore('conversations');
    const raw = await reqToPromise<any>(store.get(id));
    await reqToPromise(store.put({ ...raw, transcriptSource: 'C', hasTimestamps: false }));
    await txDone(tx);

    await upsertConversation({ ...payload, transcriptSource: undefined, hasTimestamps: undefined });
    const cleaned = await getConversationById(id);
    expect(cleaned).not.toHaveProperty('transcriptSource');
    expect(cleaned).not.toHaveProperty('hasTimestamps');
    expect(await readDataRevision('conversations')).toBe(stableRevision + 1);

    await upsertConversation({ ...payload, videoDescription: 'Updated description' });
    expect((await getConversationById(id))?.videoDescription).toBe('Updated description');
    expect(await readDataRevision('conversations')).toBe(stableRevision + 2);
  });

  it('persists canonical transcript cues and applies chapter unknown/replace/clear semantics in every write path', async () => {
    const convo = await upsertConversation({
      sourceType: 'video',
      source: 'video',
      conversationKey: 'video:https://www.youtube.com/watch?v=storage',
      title: 'Video storage',
      url: 'https://www.youtube.com/watch?v=storage',
      platform: 'youtube',
      lastActivityAt: 1,
    });
    const id = Number(convo.id);
    const initial = {
      messageKey: 'video_transcript',
      role: 'transcript',
      contentMarkdown: '[00:01] first',
      sequence: 1,
      updatedAt: 100,
      transcriptCues: [{ startSeconds: 1, endSeconds: 2, text: 'first', raw: true }],
      videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 10, imgUrl: 'raw' }],
    };

    await syncConversationMessages(id, [initial]);
    expect(await getMessagesByConversationId(id)).toEqual([
      expect.objectContaining({
        messageKey: 'video_transcript',
        transcriptCues: [{ startSeconds: 1, endSeconds: 2, text: 'first' }],
        videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 10 }],
      }),
    ]);
    const initialRevision = await readDataRevision('messages');

    await syncConversationMessages(id, [initial]);
    expect(await readDataRevision('messages')).toBe(initialRevision);

    await syncConversationMessages(
      id,
      [
        {
          ...initial,
          contentMarkdown: '[00:03] second',
          updatedAt: 101,
          transcriptCues: [{ startSeconds: 3, endSeconds: null, text: 'second' }],
          videoChapters: undefined,
        },
      ],
      { mode: 'incremental', diff: { added: [], updated: ['video_transcript'], removed: [] } },
    );
    let stored = (await getMessagesByConversationId(id))[0] as any;
    expect(stored.transcriptCues).toEqual([{ startSeconds: 3, endSeconds: null, text: 'second' }]);
    expect(stored.videoChapters).toEqual([{ title: 'Intro', startSeconds: 0, endSeconds: 10 }]);

    await syncConversationMessages(id, [
      {
        messageKey: 'video_transcript',
        role: 'transcript',
        contentMarkdown: '[00:04] no structured cue',
        sequence: 1,
        updatedAt: 102,
        videoChapters: [],
      },
    ]);
    stored = (await getMessagesByConversationId(id))[0] as any;
    expect(stored.contentMarkdown).toBe('[00:03] second');
    expect(stored.transcriptCues).toEqual([{ startSeconds: 3, endSeconds: null, text: 'second' }]);
    expect(stored.videoChapters).toEqual([]);

    await syncConversationMessages(id, [
      {
        messageKey: 'video_transcript',
        role: 'transcript',
        contentMarkdown: '',
        sequence: 1,
        updatedAt: 103,
        transcriptCues: [],
      },
    ]);
    stored = (await getMessagesByConversationId(id))[0] as any;
    expect(stored.contentMarkdown).toBe('');
    expect(stored.transcriptCues).toEqual([]);
    expect(stored.videoChapters).toEqual([]);
  });

  it('does not allow transcript-only structured fields on ordinary messages and keeps unchanged recaptures activity-stable', async () => {
    const convo = await upsertConversation({
      sourceType: 'video',
      source: 'video',
      conversationKey: 'video:https://www.youtube.com/watch?v=activity',
      title: 'Activity',
      url: 'https://www.youtube.com/watch?v=activity',
      platform: 'youtube',
      lastActivityAt: 10,
    });
    const id = Number(convo.id);
    const message = {
      messageKey: 'video_transcript',
      role: 'transcript',
      contentMarkdown: '[00:01] same',
      sequence: 1,
      updatedAt: 100,
      transcriptCues: [{ startSeconds: 1, endSeconds: null, text: 'same' }],
    };
    await syncConversationMessages(id, [message]);
    const messageRevision = await readDataRevision('messages');
    const conversationRevision = await readDataRevision('conversations');

    await syncConversationMessages(id, [{ ...message, updatedAt: 200 }], { activityAt: 20 });
    expect(await readDataRevision('messages')).toBe(messageRevision);
    expect(await readDataRevision('conversations')).toBe(conversationRevision);
    expect((await getConversationById(id))?.lastActivityAt).toBe(10);

    await syncConversationMessages(id, [{ ...message, contentMarkdown: '[00:01] changed', updatedAt: 201 }], {
      activityAt: 20,
    });
    expect(await readDataRevision('messages')).toBe(messageRevision + 1);
    expect(await readDataRevision('conversations')).toBe(conversationRevision + 1);
    expect((await getConversationById(id))?.lastActivityAt).toBe(20);

    await syncConversationMessages(id, [
      {
        messageKey: 'ordinary',
        role: 'assistant',
        contentMarkdown: 'ordinary',
        sequence: 2,
        updatedAt: 101,
        transcriptCues: [{ startSeconds: 9, endSeconds: null, text: 'stray' }],
        videoChapters: [{ title: 'stray', startSeconds: 0, endSeconds: null }],
      },
    ]);
    const ordinary = (await getMessagesByConversationId(id))[0] as any;
    expect(ordinary.messageKey).toBe('ordinary');
    expect(ordinary).not.toHaveProperty('transcriptCues');
    expect(ordinary).not.toHaveProperty('videoChapters');
  });
});

describe('ChatGPT DOM history completeness in IndexedDB', () => {
  const first = { messageKey: 'user-0', role: 'user', contentMarkdown: 'first', sequence: 0, updatedAt: 1 };
  const last = { messageKey: 'assistant-1', role: 'assistant', contentMarkdown: 'last', sequence: 1, updatedAt: 2 };

  it('stores verified full-history status atomically, preserves it through append, and clears it on replacement', async () => {
    const conversation = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-verified-status',
    });
    const id = conversation.id;
    await syncConversationMessages(id, [last], {
      mode: 'append',
      diff: { added: [last.messageKey], updated: [], removed: [] },
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();

    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    const persisted = await getConversationTailWindowBySourceAndKey('chatgpt', 'dom-verified-status', 16);
    expect(persisted.conversation?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
    expect(persisted.messages).toHaveLength(2);
    const revision = await readDataRevision('conversations');
    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect(await readDataRevision('conversations')).toBe(revision);

    await syncConversationMessages(
      id,
      [{ messageKey: 'user-2', role: 'user', contentMarkdown: 'new', sequence: 2, updatedAt: 3 }],
      { mode: 'append', diff: { added: ['user-2'], updated: [], removed: [] } },
    );
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);

    await syncConversationMessages(id, [last], { mode: 'snapshot' });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect((await getMessagesByConversationId(id)).map((m) => m.messageKey)).toEqual([last.messageKey]);
  });

  it('invalidates a previously verified prefix on an interrupted append, even if no new messages were saved', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-gap-after-partial-append',
    });
    const id = convo.id;
    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
    const beforeMessages = await getMessagesByConversationId(id);
    const beforeMessagesRevision = await readDataRevision('messages');
    await syncConversationMessages(id, [last], {
      mode: 'append',
      diff: { added: [], updated: [last.messageKey], removed: [] },
      domHistoryVerified: false,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect(await getMessagesByConversationId(id)).toEqual(beforeMessages);
    expect(await readDataRevision('messages')).toBe(beforeMessagesRevision);
    const reloaded = await getConversationTailWindowBySourceAndKey('chatgpt', 'dom-gap-after-partial-append', 16);
    expect(reloaded.conversation?.chatgptDomHistoryVerified).toBeUndefined();

    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
  });

  it('does not certify history from missing or malformed append diffs', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-untrusted-diff',
    });
    const id = convo.id;
    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
    });
    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: 'user-0' as any, updated: 42 as any, removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    await syncConversationMessages(id, [], {
      mode: 'append',
      diff: { added: [], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect((await getMessagesByConversationId(id)).map((m) => m.messageKey)).toEqual([
      first.messageKey,
      last.messageKey,
    ]);
  });

  it('does not let an older tab re-certify incomplete stored history after a concurrent partial capture', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-cross-tab-stale-certification',
    });
    const id = convo.id;
    const later = [
      { messageKey: 'user-2', role: 'user', contentMarkdown: 'third turn', sequence: 2 },
      { messageKey: 'assistant-3', role: 'assistant', contentMarkdown: 'third reply', sequence: 3 },
    ];
    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);

    await syncConversationMessages(id, later, {
      mode: 'append',
      diff: { added: later.map((m) => m.messageKey), updated: [], removed: [] },
      domHistoryVerified: false,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();

    await syncConversationMessages(id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect((await getMessagesByConversationId(id)).map((m) => m.messageKey)).toEqual([
      first.messageKey,
      last.messageKey,
      ...later.map((m) => m.messageKey),
    ]);

    await syncConversationMessages(id, [first, last, ...later], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey, ...later.map((m) => m.messageKey)], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
  });

  it('revokes historical DOM certification when two conversation records are merged', async () => {
    const kept = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-merge-kept',
    });
    const removed = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'dom-merge-removed',
    });
    await syncConversationMessages(kept.id, [first, last], {
      mode: 'append',
      diff: { added: [first.messageKey, last.messageKey], updated: [], removed: [] },
      domHistoryVerified: true,
    });
    await syncConversationMessages(
      removed.id,
      [{ messageKey: 'other-user', role: 'user', contentMarkdown: 'other branch', sequence: 2 }],
      { mode: 'append', diff: { added: ['other-user'], updated: [], removed: [] } },
    );
    expect((await getConversationById(kept.id))?.chatgptDomHistoryVerified).toBe(CHATGPT_DOM_HISTORY_VERSION);
    await mergeConversationsByIds({ keepConversationId: kept.id, removeConversationId: removed.id });
    expect((await getConversationById(kept.id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect((await getMessagesByConversationId(kept.id)).map((message) => message.messageKey).sort()).toEqual(
      ['user-0', 'assistant-1', 'other-user'].sort(),
    );
  });

  it.each([true, false])('rejects a non-ChatGPT history marker (%s) without mutating data', async (verified) => {
    const conversation = await upsertConversation({
      sourceType: 'chat',
      source: 'claude',
      conversationKey: 'dom-marker-foreign',
    });
    const id = conversation.id;
    const before = await readDataRevision('messages');
    await expect(
      syncConversationMessages(id, [first], {
        mode: 'append',
        diff: { added: [first.messageKey], updated: [], removed: [] },
        domHistoryVerified: verified,
      }),
    ).rejects.toThrow('chatgpt_dom_history_source');
    expect(await getMessagesByConversationId(id)).toEqual([]);
    expect((await getConversationById(id))?.chatgptDomHistoryVerified).toBeUndefined();
    expect(await readDataRevision('messages')).toBe(before);
  });
});

describe('ChatGPT Advanced checkpoint integrity', () => {
  const checkpoint = { lastUserKey: 'u1', userSignature: 'a'.repeat(64), includeThinking: true };
  const initial = [
    { messageKey: 'u1', role: 'user', contentMarkdown: 'question', sequence: 0, updatedAt: 1 },
    { messageKey: 'a1', role: 'assistant', contentMarkdown: 'answer', sequence: 1, updatedAt: 2 },
  ];

  it('establishes a full-history checkpoint atomically and preserves a valid prefix through a partial tail', async () => {
    const convo = await upsertConversation({ sourceType: 'chat', source: 'chatgpt', conversationKey: 'checkpoint-1' });
    const id = Number(convo.id);
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint, activityAt: 100 });
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toEqual(checkpoint);
    const beforeRevision = await readDataRevision('conversations');
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint, activityAt: 100 });
    expect(await readDataRevision('conversations')).toBe(beforeRevision);

    await syncConversationMessages(
      id,
      [{ messageKey: 'a2', role: 'assistant', contentMarkdown: 'streaming', sequence: 2, updatedAt: 3 }],
      {
        mode: 'append',
        diff: { added: ['a2'], updated: [], removed: [] },
        preserveCheckpointTail: true,
      },
    );
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toEqual(checkpoint);

    await syncConversationMessages(
      id,
      [{ messageKey: 'u1', role: 'user', contentMarkdown: 'edited question', sequence: 0, updatedAt: 4 }],
      { mode: 'incremental', diff: { added: [], updated: ['u1'], removed: [] } },
    );
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toBeUndefined();
  });

  it('reads a revision for an as-yet unsaved ChatGPT conversation before a guarded first snapshot', async () => {
    const tail = await getConversationTailWindowBySourceAndKey('chatgpt', 'not-yet-saved', 1, {
      withRevision: true,
    });
    expect(tail).toMatchObject({ conversation: null, messages: [] });
    expect(tail.messagesRevision).toBe(await readDataRevision('messages'));
  });

  it('rejects a stale guarded complete snapshot without deleting a concurrent new message', async () => {
    const convo = await upsertConversation({ sourceType: 'chat', source: 'chatgpt', conversationKey: 'revision-full' });
    const id = Number(convo.id);
    await syncConversationMessages(id, initial, { mode: 'snapshot' });
    const firstRead = await getConversationTailWindowBySourceAndKey('chatgpt', 'revision-full', 1, {
      withRevision: true,
    });
    const newer = [
      ...initial,
      { messageKey: 'u2', role: 'user', contentMarkdown: 'concurrent prompt', sequence: 2, updatedAt: 3 },
    ];
    await syncConversationMessages(id, newer, { mode: 'snapshot', checkpoint });
    const writtenRevision = await readDataRevision('messages');
    await expect(
      syncConversationMessages(id, initial, {
        mode: 'snapshot',
        checkpoint,
        expectedCheckpoint: null,
        expectedMessagesRevision: firstRead.messagesRevision,
      }),
    ).rejects.toThrow('chatgpt_api_storage_conflict');
    expect((await getMessagesByConversationId(id)).map((message) => message.messageKey)).toEqual(['u1', 'a1', 'u2']);
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toEqual(checkpoint);
    expect(await readDataRevision('messages')).toBe(writtenRevision);

    const latest = await getConversationTailWindowBySourceAndKey('chatgpt', 'revision-full', 1, {
      withRevision: true,
    });
    await syncConversationMessages(id, newer, {
      mode: 'snapshot',
      checkpoint,
      expectedCheckpoint: checkpoint,
      expectedMessagesRevision: latest.messagesRevision,
    });
    expect(await readDataRevision('messages')).toBe(writtenRevision);
  });

  it('reads a bounded window and message revision consistently for atomic tail replacement', async () => {
    const convo = await upsertConversation({ sourceType: 'chat', source: 'chatgpt', conversationKey: 'revision-tail' });
    const id = Number(convo.id);
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint });
    const tail = await getConversationTailWindowBySourceAndKey('chatgpt', 'revision-tail', 200, {
      withRevision: true,
    });
    expect(tail.messagesRevision).toBe(await readDataRevision('messages'));
    expect(tail.messages.map((item) => item.messageKey)).toEqual(['u1', 'a1']);

    await syncConversationMessages(
      id,
      [{ messageKey: 'a1', role: 'assistant', contentMarkdown: 'new reply', sequence: 1, updatedAt: 3 }],
      {
        mode: 'incremental',
        diff: { added: [], updated: ['a1'], removed: [] },
        expectedCheckpoint: checkpoint,
        expectedMessagesRevision: tail.messagesRevision,
        checkpoint,
      },
    );
    expect((await getMessagesByConversationId(id))[1]?.contentMarkdown).toBe('new reply');
    await expect(
      syncConversationMessages(id, [], {
        mode: 'incremental',
        diff: { added: [], updated: [], removed: ['a1'] },
        expectedCheckpoint: checkpoint,
        expectedMessagesRevision: tail.messagesRevision,
        checkpoint,
      }),
    ).rejects.toThrow('chatgpt_api_storage_conflict');
    expect((await getMessagesByConversationId(id)).map((item) => item.messageKey)).toEqual(['u1', 'a1']);
  });

  it('never allows an incremental update to overwrite the verified anchor user', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'revision-anchor',
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint });
    const tail = await getConversationTailWindowBySourceAndKey('chatgpt', 'revision-anchor', 200, {
      withRevision: true,
    });
    await expect(
      syncConversationMessages(id, [{ ...initial[0], contentMarkdown: 'mutated anchor' }], {
        mode: 'incremental',
        diff: { added: [], updated: ['u1'], removed: [] },
        expectedCheckpoint: checkpoint,
        expectedMessagesRevision: tail.messagesRevision,
        checkpoint,
      }),
    ).rejects.toThrow('chatgpt_api_storage_conflict');
    expect((await getMessagesByConversationId(id))[0]?.contentMarkdown).toBe('question');
  });

  it('rolls back the entire snapshot when its declared checkpoint user does not exist', async () => {
    const convo = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'checkpoint-rollback',
    });
    const id = Number(convo.id);
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint });
    const original = await getMessagesByConversationId(id);
    await expect(
      syncConversationMessages(id, [{ ...initial[0], contentMarkdown: 'uncommitted edit' }], {
        mode: 'snapshot',
        checkpoint: { ...checkpoint, lastUserKey: 'missing' },
      }),
    ).rejects.toThrow('chatgpt_api_checkpoint_user_missing');
    expect(await getMessagesByConversationId(id)).toEqual(original);
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toEqual(checkpoint);
  });

  it('invalidates an old checkpoint after an untrusted DOM append or branch merge', async () => {
    const original = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'checkpoint-merge',
    });
    const id = Number(original.id);
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint });
    await syncConversationMessages(
      id,
      [{ messageKey: 'a2', role: 'assistant', contentMarkdown: 'DOM reply', sequence: 2 }],
      { mode: 'append', diff: { added: ['a2'], updated: [], removed: [] } },
    );
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toBeUndefined();
    await syncConversationMessages(id, initial, { mode: 'snapshot', checkpoint });
    const duplicate = await upsertConversation({
      sourceType: 'chat',
      source: 'debug',
      conversationKey: 'checkpoint-merge-other',
    });
    await mergeConversationsByIds({ keepConversationId: id, removeConversationId: Number(duplicate.id) });
    expect((await getConversationById(id))?.chatgptApiCheckpoint).toBeUndefined();
  });
});

describe('ChatGPT paged saves through real IndexedDB message ordering', () => {
  it.each([false, true])('keeps stable chronological order if pagination %s', async (interrupted) => {
    const conversationId = 'paging-idb-integration';
    const original = await upsertConversation({
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: conversationId,
      url: `https://chatgpt.com/c/${conversationId}`,
      title: 'Paged History',
    });
    const id = Number(original.id);
    const node = (key: string, role: 'user' | 'assistant') => ({
      id: key,
      author: { role },
      recipient: 'all',
      channel: role === 'assistant' ? 'final' : undefined,
      status: 'finished_successfully',
      content: { content_type: 'text', parts: [key] },
      metadata: {},
    });
    const pages = [3, 2, 1].map((number, index) => {
      const messages = [node(`user-${number}`, 'user'), node(`assistant-${number}`, 'assistant')];
      return {
        ...(index === 0
          ? { conversation_id: conversationId, current_node: 'assistant-3', title: 'Paged History' }
          : {}),
        messages,
        page_info: { start_cursor: messages[0]!.id, end_cursor: messages[1]!.id, has_previous_page: number > 1 },
      };
    });
    const latestMessage = pages[0]!.messages[1]!;
    if (interrupted) pages.pop();
    const staged: string[][] = [];
    const requestPage = async (request: { numTurns: number }) => {
      if (request.numTurns === 1)
        return {
          conversation_id: conversationId,
          current_node: 'assistant-3',
          messages: [latestMessage],
        };
      const page = pages.shift();
      if (!page) throw new Error('simulated older-page transport failure');
      return page;
    };
    const run = captureCurrentChatgptConversationViaApi({
      readCurrentUrl: () => `https://chatgpt.com/c/${conversationId}`,
      requestPage,
      onPage: async ({ snapshot }) => {
        const integrity = resolveCaptureIntegrity('chatgpt', {
          ...snapshot,
          captureMeta: { ...snapshot.captureMeta, completeness: 'partial' },
        });
        if (!integrity.ok) throw new Error(integrity.code);
        expect(integrity.persistence.mode).toBe('append');
        staged.push(integrity.snapshot.messages.map((item: any) => item.messageKey));
        await syncConversationMessages(id, integrity.snapshot.messages, integrity.persistence);
        const current = (await getMessagesByConversationId(id)).map((item) => item.messageKey);
        const stageCount = staged.length;
        const expectedCurrent = Array.from({ length: stageCount }, (_, index) => 4 - stageCount + index).flatMap(
          (number) => [`user-${number}`, `assistant-${number}`],
        );
        expect(current).toEqual(expectedCurrent);
        expect(new Set(current).size).toBe(current.length);
      },
    });
    if (interrupted) {
      // Trigger a recoverable transport error before fetching the last historical page.
      const outcome = await run.catch((error) => error);
      expect(outcome).toBeInstanceOf(Error);
    } else {
      const result = await run;
      expect(result.snapshot.captureMeta.completeness).toBe('complete');
      await syncConversationMessages(id, result.snapshot.messages, { mode: 'snapshot' });
    }
    const expectedIds = interrupted
      ? ['user-2', 'assistant-2', 'user-3', 'assistant-3']
      : ['user-1', 'assistant-1', 'user-2', 'assistant-2', 'user-3', 'assistant-3'];
    expect((await getMessagesByConversationId(id)).map((item) => item.messageKey)).toEqual(expectedIds);
    expect(staged.every((batch) => batch.length <= 3)).toBe(true);
  });
});
