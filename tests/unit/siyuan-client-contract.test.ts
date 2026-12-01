import { describe, expect, it, vi } from 'vitest';
import { createSiyuanClient } from '@services/sync/siyuan/client';
import { normalizeSiyuanUrl } from '@services/sync/siyuan/settings-store';

const notebookId = '20261130123456-abcdefg';
const id = '20261130123456-hijklmn';
const config = { baseUrl: 'http://127.0.0.1:6806', token: 'test-token', notebookId, parentId: '' };
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, msg: '', data }));

describe('SiYuan kernel client contract', () => {
  it('normalizes endpoints and rejects credential-bearing URLs', () => {
    expect(normalizeSiyuanUrl(' http://127.0.0.1:6806/ ')).toBe(config.baseUrl);
    for (const url of ['file:///tmp/test', 'https://user:password@example.org', 'https://example.org/?token=secret']) {
      expect(() => normalizeSiyuanUrl(url)).toThrow();
    }
  });

  it('lists only open notebooks and sends the token without following redirects', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      ok({
        notebooks: [
          { id: notebookId, name: 'Open', closed: false },
          { id, name: 'Closed', closed: true },
        ],
      }),
    );
    const client = createSiyuanClient(config, fetcher);
    expect(await client.checkTarget()).toEqual([{ id: notebookId, name: 'Open' }]);
    expect(fetcher).toHaveBeenCalledWith(
      config.baseUrl + '/api/notebook/lsNotebooks',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Token test-token' }),
        redirect: 'error',
        credentials: 'omit',
      }),
    );
  });

  it('searches open notebooks and documents by name, deduplicates results, and resolves the selected path', async () => {
    const closedId = '20261130123456-abcdefh';
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      const path = String(url).split('/api/')[1];
      if (path === 'notebook/lsNotebooks')
        return ok({
          notebooks: [
            { id: notebookId, name: 'Research', closed: false },
            { id: closedId, name: 'Research closed', closed: true },
          ],
        });
      if (path === 'filetree/searchDocs')
        return ok([
          { box: notebookId, path: `/${id}.sy`, hPath: 'Research/Child' },
          { box: notebookId, path: `/${id}.sy`, hPath: 'Research/Child' },
          { box: closedId, path: `/${id}.sy`, hPath: 'Closed/Child' },
          { box: notebookId, path: '/', hPath: 'Research/' },
        ]);
      if (path === 'sqlite/flushTransaction') return ok(null);
      if (path === 'query/sql') return ok([{ id, type: 'd', box: notebookId, path: `/${id}.sy` }]);
      if (path === 'filetree/getHPathByID') return ok('/Child');
      throw new Error(path);
    });
    const client = createSiyuanClient({ ...config, parentId: id }, fetcher);
    const root = { notebookId, parentId: '', label: 'Research /' };
    const child = { notebookId, parentId: id, label: 'Research/Child' };
    expect(await client.searchLocations('Research')).toEqual({ items: [root, child], selected: child });
    expect(await client.searchLocations('')).toEqual({ items: [root], selected: child });
  });

  it('uses a fixed ID and an explicit parent when creating a document', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok({ id }));
    await createSiyuanClient(config, fetcher).create(id, 'A / B', '# Content');
    expect(fetcher).toHaveBeenCalledWith(
      config.baseUrl + '/api/filetree/createDocByParent',
      expect.objectContaining({
        body: JSON.stringify({
          notebook: notebookId,
          parentID: null,
          id,
          title: { format: 'plain', text: 'A / B' },
          markdown: '# Content',
          withMath: true,
        }),
      }),
    );
  });

  it('renames the document by ID without changing its identity', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok(null));
    await createSiyuanClient(config, fetcher).rename(id, 'A / B');
    expect(fetcher).toHaveBeenCalledWith(
      config.baseUrl + '/api/filetree/renameDocByID',
      expect.objectContaining({ body: JSON.stringify({ id, title: 'A / B' }) }),
    );
  });

  it('distinguishes an uncertain write from a retryable read failure', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('network down'));
    const client = createSiyuanClient(config, fetcher);
    await expect(client.listNotebooks()).rejects.toMatchObject({ code: 'siyuan_unreachable', retryable: true });
    await expect(client.create(id, 'Title', 'Content')).rejects.toMatchObject({
      code: 'siyuan_outcome_unknown',
      retryable: false,
    });
  });

  it('rejects authentication failures and duplicate document IDs', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: -1, data: { reason: 'documentIDConflict' } })));
    const client = createSiyuanClient(config, fetcher);
    await expect(client.listNotebooks()).rejects.toMatchObject({ code: 'siyuan_unauthorized' });
    await expect(client.create(id, 'Title', 'Content')).rejects.toMatchObject({
      code: 'siyuan_document_id_unavailable',
    });
  });
});
