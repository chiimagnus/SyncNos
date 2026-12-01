import { describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@services/conversations/domain/models';
import { createSiyuanClient } from '@services/sync/siyuan/client';
import { createSiyuanDatabaseWriter, siyuanDatabaseProjection, siyuanStableId } from '@services/sync/siyuan/database';

const conversation: Conversation = {
  id: 1,
  source: 'chatgpt',
  conversationKey: 'test',
  title: 'Title',
  url: 'https://example.org/chat',
  lastActivityAt: 1796126400000,
};
const config = {
  baseUrl: 'http://127.0.0.1:6806',
  token: 'test-token',
  notebookId: '20261130123456-abcdefg',
  parentId: '',
};
const id = '20261130123456-hijklmn';
const itemID = '20261130123456-abcdefh';
const primary = { id: '20261130123456-abcdefi', name: '主键', type: 'block' };
const placeholder = { id: '20261130123456-abcdefj', name: '单选', type: 'select' };
const viewID = '20261130123456-abcdefk';

function kernel() {
  let keys = [primary, placeholder];
  let carrier = '';
  let bound = false;
  const values = new Map<string, object>();
  let name = '';
  const post = vi.fn(async (endpoint: string, body: any) => {
    switch (endpoint) {
      case 'av/renderAttributeView':
        return { id: body.id, name, viewID, view: { rowCount: bound ? 1 : 0 } };
      case 'av/getAttributeViewKeysByAvID':
        return keys;
      case 'av/removeAttributeViewKey':
        keys = keys.filter((k) => k.id !== body.keyID);
        return null;
      case 'av/addAttributeViewKey':
        keys = [...keys, { id: body.keyID, name: body.keyName, type: body.keyType }];
        return null;
      case 'av/setAttrViewSorts':
        return null;
      case 'transactions':
        name = body.transactions[0].doOperations.find((op: any) => op.action === 'setAttrViewName')?.data || name;
        return null;
      case 'av/getAttributeViewItemIDsByBoundIDs':
        return bound ? { [id]: itemID } : {};
      case 'av/addAttributeViewBlocks':
        bound = true;
        return null;
      case 'av/getAttributeViewKeys':
        return [
          {
            avID: body.avID,
            keyValues: keys.map((key) => ({
              key,
              values:
                key.type === 'block'
                  ? [{ blockID: itemID, block: { id } }]
                  : values.has(key.id)
                    ? [{ ...values.get(key.id), blockID: itemID }]
                    : [],
            })),
          },
        ];
      case 'av/batchSetAttributeViewBlockAttrs':
        for (const v of body.values) values.set(v.keyID, v.value);
        return null;
      default:
        throw new Error(endpoint);
    }
  });
  const create = vi.fn(async (_id: string, _title: string, markdown: string) => {
    carrier = markdown;
  });
  const snapshot = vi.fn(async () => (carrier ? { kramdown: carrier } : null));
  const client = { post, create, snapshot } as unknown as ReturnType<typeof createSiyuanClient>;
  return {
    client,
    post,
    create,
    snapshot,
    keys: () => keys,
    setCarrier: (s: string) => {
      carrier = s;
    },
  };
}

describe('SiYuan native database synchronization', () => {
  it('projects three content types into native typed fields without placing metadata in body', () => {
    const chat = siyuanDatabaseProjection(conversation);
    expect(chat.name).toBe('SyncNos-AI Chats');
    expect(chat.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'AI', type: 'select', value: 'ChatGPT' }),
        expect.objectContaining({ name: 'Last Activity', type: 'date', value: conversation.lastActivityAt }),
        expect.objectContaining({ name: 'URL', type: 'url', value: conversation.url }),
      ]),
    );
    const article = siyuanDatabaseProjection({
      ...conversation,
      sourceType: 'article',
      author: 'Author',
      publishedAt: '2026-11-30',
      commentThreadCount: 3,
    });
    expect(article.name).toBe('SyncNos-Web Articles');
    expect(article.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Author', value: 'Author' }),
        expect.objectContaining({ name: 'Published', value: '2026-11-30' }),
        expect.objectContaining({ name: 'Comment Threads', type: 'number', value: 3 }),
      ]),
    );
    const video = siyuanDatabaseProjection({
      ...conversation,
      sourceType: 'video',
      platform: 'youtube',
      durationSeconds: 0,
      thumbnailUrl: 'https://example.org/cover.png',
    });
    expect(video.name).toBe('SyncNos-Videos');
    expect(video.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Platform', type: 'select', value: 'YouTube' }),
        expect.objectContaining({ name: 'Duration (s)', type: 'number', value: 0 }),
        expect.objectContaining({ name: 'Thumbnail', type: 'url' }),
      ]),
    );
  });

  it('leaves unknown dates and durations empty and excludes credential-bearing URLs', () => {
    const data = siyuanDatabaseProjection({
      ...conversation,
      sourceType: 'video',
      url: 'https://user:password@example.org',
      durationSeconds: null,
      lastActivityAt: 0,
    });
    expect(data.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'URL', value: '' }),
        expect.objectContaining({ name: 'Duration (s)', value: null }),
        expect.objectContaining({ name: 'Last Activity', value: null }),
      ]),
    );
  });

  it('creates a native AV carrier, removes the unused default field, and configures typed columns', async () => {
    const k = kernel();
    const writer = createSiyuanDatabaseWriter(k.client, 'target');
    const projection = siyuanDatabaseProjection(conversation);
    const database = await writer.ensure(projection);
    expect(k.create).toHaveBeenCalledWith(
      database.docId,
      projection.name,
      expect.stringContaining('data-type="NodeAttributeView"'),
    );
    expect(k.post).toHaveBeenCalledWith(
      'av/removeAttributeViewKey',
      expect.objectContaining({ keyID: placeholder.id }),
      true,
    );
    expect(k.post).toHaveBeenCalledWith(
      'av/setAttrViewSorts',
      expect.objectContaining({ data: [{ column: database.keys.get('Last Activity')!.id, order: 'DESC' }] }),
      true,
    );
    expect(k.keys().map((key) => key.type)).toEqual(['block', 'select', 'date', 'url']);
    expect(await writer.ensure(projection)).toBe(database);
    expect(k.create).toHaveBeenCalledTimes(1);
  });

  it('binds a document once, reads back all field values, and updates only changed fields', async () => {
    const k = kernel();
    const writer = createSiyuanDatabaseWriter(k.client, 'target');
    const projection = siyuanDatabaseProjection(conversation);
    const database = await writer.ensure(projection);
    expect(await writer.syncRow(database, id, projection)).toBe(true);
    expect(await writer.syncRow(database, id, projection)).toBe(false);
    const next = siyuanDatabaseProjection({ ...conversation, lastActivityAt: conversation.lastActivityAt + 1000 });
    expect(await writer.syncRow(database, id, next)).toBe(true);
    expect(k.post.mock.calls.filter(([endpoint]) => endpoint === 'av/addAttributeViewBlocks')).toHaveLength(1);
    const writes = k.post.mock.calls.filter(([endpoint]) => endpoint === 'av/batchSetAttributeViewBlockAttrs');
    expect(writes).toHaveLength(2);
    expect(writes[1][1].values).toEqual([
      {
        keyID: database.keys.get('Last Activity')!.id,
        itemID,
        value: {
          type: 'date',
          date: { content: next.fields.find((f) => f.name === 'Last Activity')!.value, isNotEmpty: true },
        },
      },
    ]);
  });

  it('does not overwrite an unrelated document with the same carrier ID', async () => {
    const k = kernel();
    k.setCarrier('Unrelated document');
    const writer = createSiyuanDatabaseWriter(k.client, 'target');
    await expect(writer.ensure(siyuanDatabaseProjection(conversation))).rejects.toMatchObject({
      code: 'siyuan_database_conflict',
    });
    expect(k.create).not.toHaveBeenCalled();
    expect(k.post).not.toHaveBeenCalled();
  });

  it('keeps document and database identities deterministic', async () => {
    expect(await siyuanStableId('a')).toMatch(/^\d{14}-[a-z0-9]{7}$/);
    expect(await siyuanStableId('a')).toBe(await siyuanStableId('a'));
    expect(await siyuanStableId('a')).not.toBe(await siyuanStableId('b'));
  });

  it('moves an existing document without recreating its content', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ code: 0, data: null })));
    await createSiyuanClient(config, fetcher).move(id, config.notebookId);
    expect(fetcher).toHaveBeenCalledWith(
      config.baseUrl + '/api/filetree/moveDocsByID',
      expect.objectContaining({ body: JSON.stringify({ fromIDs: [id], toID: config.notebookId }) }),
    );
  });
});
