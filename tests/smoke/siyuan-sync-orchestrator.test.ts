import { describe, expect, it, vi } from 'vitest';
import { createSiyuanSyncOrchestrator } from '@services/sync/siyuan/siyuan-sync-orchestrator';
import { siyuanStableId } from '@services/sync/siyuan/database';
import { readSiyuanContinuity } from '@platform/idb/sync-mapping-record';
import type { SiyuanConfig } from '@services/sync/siyuan/settings-store';

function fixture() {
  const config: SiyuanConfig = {
    baseUrl: 'http://127.0.0.1:6806',
    token: 'test-token',
    notebookId: '20261130123456-abcdefg',
    parentId: '',
    mode: 'document',
  };
  const conversation = {
    id: 1,
    source: 'chatgpt',
    conversationKey: 'qa',
    title: 'Title',
    lastActivityAt: 1796126400000,
    url: 'https://example.com/qa',
  };
  const messages = [{ role: 'user', sequence: 1, contentMarkdown: 'First body' }];
  let mapping: Record<string, unknown> = {};
  const docs = new Map<
    string,
    { attrs: Record<string, string>; location: { notebook: string; path: string }; body: string }
  >();
  const client = {
    checkTarget: vi.fn(async () => []),
    document: vi.fn(async (id: string) => {
      const doc = docs.get(id);
      return doc ? { attrs: { ...doc.attrs }, location: { ...doc.location } } : null;
    }),
    create: vi.fn(async (id: string, title: string, body: string, parent: string) => {
      docs.set(id, {
        attrs: { id, title, type: 'doc' },
        location: { notebook: config.notebookId, path: `/${parent ? parent + '/' : ''}${id}.sy` },
        body,
      });
    }),
    update: vi.fn(async (id: string, body: string) => {
      const doc = docs.get(id)!;
      doc.body = body;
      doc.attrs = { id, title: doc.attrs.title, type: 'doc' };
    }),
    rename: vi.fn(async (id: string, title: string) => {
      docs.get(id)!.attrs.title = title;
    }),
    post: vi.fn(async (endpoint: string, body: { id: string; attrs: Record<string, string> }) => {
      if (endpoint !== 'attr/setBlockAttrs') throw new Error(endpoint);
      Object.assign(docs.get(body.id)!.attrs, body.attrs);
    }),
    snapshot: vi.fn(),
  };
  const orchestrator = createSiyuanSyncOrchestrator({
    getConfig: async () => ({ ...config }),
    createClient: () => client,
    storage: {
      getSyncMappingByConversation: async () => ({ conversation: { ...conversation }, mapping }),
      getMessagesByConversationId: async () => messages,
      patchSyncMapping: async (_id: number, patch: Record<string, unknown>) => {
        mapping = { ...mapping, ...patch };
      },
    },
    jobStore: { setJob: async () => true },
    loadImages: async () => new Map(),
    downloadImages: async () => [],
  } as unknown as Parameters<typeof createSiyuanSyncOrchestrator>[0]);
  const sync = async () => {
    const result = await orchestrator.syncConversations({ conversationIds: [1] });
    expect(result.failCount).toBe(0);
    return result;
  };
  return { config, conversation, messages, docs, client, sync, mapping: () => readSiyuanContinuity(mapping)! };
}

describe('SiYuan document reconciliation', () => {
  it('creates regular documents, skips unchanged bodies, preserves custom attrs and updates in place', async () => {
    const f = fixture();
    await f.sync();
    const id = f.mapping().id;
    const doc = f.docs.get(id)!;
    expect(doc.body).toContain('First body');
    expect(doc.attrs['custom-syncnos-key']).toBe('chatgpt:qa');
    expect(doc.attrs['custom-syncnos-url']).toBe(f.conversation.url);
    expect(f.client.snapshot).not.toHaveBeenCalled();
    doc.body += '\nUser note';
    doc.attrs['custom-user'] = 'keep';
    doc.attrs.alias = 'Alias';
    await f.sync();
    expect(f.client.update).not.toHaveBeenCalled();
    expect(doc.body).toContain('User note');
    f.conversation.title = 'Renamed';
    f.messages[0].contentMarkdown = 'New local body';
    await f.sync();
    expect(f.docs.size).toBe(1);
    expect(doc.body).toContain('New local body');
    expect(doc.body).not.toContain('User note');
    expect(doc.attrs).toMatchObject({ title: 'Renamed', 'custom-user': 'keep', alias: 'Alias' });
    expect(f.mapping()).not.toHaveProperty('remoteHash');
  });

  it('keeps existing placement when mode changes and recreates a deleted document on sync', async () => {
    const f = fixture();
    await f.sync();
    const id = f.mapping().id;
    f.config.mode = 'database';
    await f.sync();
    expect(f.client.snapshot).not.toHaveBeenCalled();
    expect(f.client.create).toHaveBeenCalledTimes(1);
    f.config.mode = 'document';
    f.docs.delete(id);
    await f.sync();
    expect(f.client.create).toHaveBeenCalledTimes(2);
    expect(f.mapping().id).toBe(id);
    expect(f.docs.get(id)?.body).toContain('First body');
  });

  it('does not take over a document with an unrelated identity', async () => {
    const f = fixture();
    const id = await siyuanStableId(
      JSON.stringify(['syncnos-siyuan-v1', JSON.stringify([f.config.notebookId, '']), 'chatgpt', 'qa']),
    );
    f.docs.set(id, {
      attrs: { id, title: 'Unrelated', type: 'doc' },
      location: { notebook: f.config.notebookId, path: `/${id}.sy` },
      body: 'Unrelated text',
    });
    await expect(f.sync()).rejects.toThrow();
    expect(f.client.update).not.toHaveBeenCalled();
    expect(f.docs.get(id)?.body).toBe('Unrelated text');
  });
});
