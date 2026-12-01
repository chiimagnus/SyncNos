import { SIYUAN_ID_PATTERN, SiyuanError, normalizeSiyuanUrl, type getSiyuanConfig } from './settings-store';

type SiyuanConfig = Omit<Awaited<ReturnType<typeof getSiyuanConfig>>, 'mode'>;
type Location = { notebook: string; path: string };
type Document = { attrs: Record<string, string>; location: Location };

export function createSiyuanClient(config: SiyuanConfig, fetcher = fetch) {
  const baseUrl = normalizeSiyuanUrl(config.baseUrl);
  if (!/^[!-~]+$/.test(config.token)) throw new SiyuanError('siyuan_invalid_token', 'Set the SiYuan API token.');
  const { notebookId, parentId } = config;
  const invalidTarget = () =>
    new SiyuanError('siyuan_invalid_target', 'Select an open notebook and a parent document in that notebook.');
  const invalidResponse = () =>
    new SiyuanError('siyuan_invalid_response', 'Unexpected response from the SiYuan kernel.');
  const unavailableId = () =>
    new SiyuanError('siyuan_document_id_unavailable', 'The document ID is unavailable or belongs to another block.');

  async function post<Result>(endpoint: string, body: object = {}, mutation = false): Promise<Result> {
    const form = body instanceof FormData;
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}/api/${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Token ${config.token}`, ...(form ? {} : { 'Content-Type': 'application/json' }) },
        body: form ? body : JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      if (mutation)
        throw new SiyuanError(
          'siyuan_outcome_unknown',
          'The write could not be confirmed. Inspect the document before retrying.',
        );
      throw new SiyuanError(
        'siyuan_unreachable',
        'Could not reach the SiYuan kernel. Check the URL and whether SiYuan is running.',
        true,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new SiyuanError('siyuan_unauthorized', 'SiYuan denied access. Check the token and notebook permissions.');
    }
    if (response.status === 429 || response.status >= 500) {
      if (mutation && response.status !== 429) {
        throw new SiyuanError(
          'siyuan_outcome_unknown',
          'The write could not be confirmed. Inspect the document before retrying.',
        );
      }
      throw new SiyuanError('siyuan_temporarily_unavailable', 'The SiYuan kernel is temporarily unavailable.', true);
    }
    if (!response.ok) throw invalidResponse();
    const envelope = await response.json().catch(() => null);
    if (!envelope || typeof envelope.code !== 'number') throw invalidResponse();
    if (envelope.code !== 0) {
      if (envelope.data?.reason === 'documentIDConflict') throw unavailableId();
      if (envelope.data?.reason === 'indexUnavailable' && envelope.data?.commitState === 'none') {
        throw new SiyuanError(
          'siyuan_index_unavailable',
          'SiYuan is still preparing the notebook. Try again shortly.',
          true,
        );
      }
      throw new SiyuanError(
        'siyuan_api_rejected',
        'The SiYuan kernel rejected the request. Check the target and kernel version.',
      );
    }
    return envelope.data;
  }

  async function listNotebooks() {
    const data = await post<{ notebooks: { id: string; name: string; closed: boolean }[] }>('notebook/lsNotebooks');
    if (!Array.isArray(data?.notebooks)) throw invalidResponse();
    return data.notebooks
      .filter(
        (row) =>
          typeof row?.id === 'string' &&
          SIYUAN_ID_PATTERN.test(row.id) &&
          typeof row.name === 'string' &&
          row.closed === false,
      )
      .map(({ id, name }) => ({ id, name }));
  }

  async function locate(id: string): Promise<Location | null> {
    if (!SIYUAN_ID_PATTERN.test(id)) throw invalidTarget();
    await post('sqlite/flushTransaction');
    const rows = await post<{ id: string; type: string; box: string; path: string }[]>('query/sql', {
      mode: 'readonly',
      stmt: `SELECT id, type, box, path FROM blocks WHERE id = '${id}' LIMIT 2`,
    });
    if (!Array.isArray(rows)) throw invalidResponse();
    if (!rows.length) return null;
    const [row] = rows;
    if (rows.length !== 1 || row?.id !== id || row.type !== 'd') throw unavailableId();
    if (typeof row.box !== 'string' || typeof row.path !== 'string' || !row.path.endsWith(`/${id}.sy`)) {
      throw invalidResponse();
    }
    return { notebook: row.box, path: row.path };
  }

  async function searchLocations(keyword: string) {
    const notebooks = await listNotebooks();
    const names = new Map(notebooks.map(({ id, name }) => [id, name]));
    const query = keyword.trim();
    const items = notebooks
      .filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()))
      .map(({ id, name }) => ({ notebookId: id, parentId: '', label: `${name} /` }));
    if (query) {
      const docs = await post<{ box: string; path: string; hPath: string }[]>('filetree/searchDocs', { k: query });
      if (!Array.isArray(docs)) throw invalidResponse();
      for (const doc of docs) {
        const parent = typeof doc?.path === 'string' ? doc.path.split('/').at(-1)?.replace(/\.sy$/, '') : '';
        if (!parent || !SIYUAN_ID_PATTERN.test(parent) || !names.has(doc.box) || typeof doc.hPath !== 'string')
          continue;
        if (items.some((item) => item.notebookId === doc.box && item.parentId === parent)) continue;
        items.push({ notebookId: doc.box, parentId: parent, label: doc.hPath });
      }
    }
    let selected = items.find((item) => item.notebookId === notebookId && item.parentId === parentId) ?? null;
    if (!selected && names.has(notebookId)) {
      if (!parentId) selected = { notebookId, parentId, label: `${names.get(notebookId)} /` };
      else if ((await locate(parentId))?.notebook === notebookId) {
        const path = await post<string>('filetree/getHPathByID', { id: parentId });
        if (typeof path !== 'string' || !path.startsWith('/')) throw invalidResponse();
        selected = { notebookId, parentId, label: `${names.get(notebookId)}${path}` };
      }
    }
    return { items, selected };
  }

  async function checkTarget() {
    if (!SIYUAN_ID_PATTERN.test(notebookId) || (parentId && !SIYUAN_ID_PATTERN.test(parentId))) throw invalidTarget();
    const notebooks = await listNotebooks();
    if (!notebooks.some(({ id }) => id === notebookId)) throw invalidTarget();
    if (parentId && (await locate(parentId))?.notebook !== notebookId) throw invalidTarget();
    return notebooks;
  }

  async function document(id: string): Promise<Document | null> {
    const location = await locate(id);
    if (!location) return null;
    const attrs = await post<Record<string, string>>('attr/getBlockAttrs', { id });
    if (attrs?.id !== id || attrs.type !== 'doc' || Object.values(attrs).some((value) => typeof value !== 'string')) {
      throw invalidResponse();
    }
    return { attrs, location };
  }

  async function snapshot(id: string) {
    const current = await document(id);
    if (!current) return null;
    const segments = current.location.path.split('/').filter(Boolean);
    if (current.location.notebook !== notebookId || (segments.at(-2) || '') !== parentId) throw unavailableId();
    const block = await post<{ id: string; kramdown: string }>('block/getBlockKramdown', { id });
    if (block?.id !== id || typeof block.kramdown !== 'string') throw invalidResponse();
    return { ...current, kramdown: block.kramdown };
  }

  return {
    baseUrl,
    listNotebooks,
    searchLocations,
    checkTarget,
    document,
    snapshot,
    post,
    async create(id: string, title: string, markdown: string, documentParent = parentId) {
      const result = await post<{ id: string }>(
        'filetree/createDocByParent',
        {
          notebook: notebookId,
          parentID: documentParent || null,
          id,
          title: { format: 'plain', text: title },
          markdown,
          withMath: true,
        },
        true,
      );
      if (result?.id !== id) throw invalidResponse();
    },
    async update(id: string, markdown: string) {
      await post('block/updateBlock', { id, dataType: 'markdown', data: markdown, lockType: true }, true);
    },
    async rename(id: string, title: string) {
      await post('filetree/renameDocByID', { id, title }, true);
    },
    async upload(blob: Blob, name: string) {
      const form = new FormData();
      form.set('assetsDirPath', '/assets/');
      form.append('file[]', blob, name);
      const result = await post<{ succFiles?: { index: number; name: string; path: string }[] }>(
        'asset/upload',
        form,
        true,
      );
      const asset = result?.succFiles?.[0];
      if (asset?.index !== 0 || asset.name !== name || !/^assets\/[\w.-]+$/.test(asset.path)) {
        throw new SiyuanError('siyuan_asset_upload_failed', 'SiYuan did not confirm the image upload.');
      }
      return asset.path;
    },
  };
}
