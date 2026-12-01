export type SiyuanClientError = {
  code: string;
  status: number;
  siyuanCode: number | null;
  message: string;
};

export type SiyuanResult<T> = { ok: true; data: T; error: null } | { ok: false; data: null; error: SiyuanClientError };

export type SiyuanDocLocation = {
  notebookId: string;
  notebookName: string;
  path: string;
  hPath: string;
};

export type SiyuanNotebook = {
  id: string;
  name: string;
  closed: boolean;
};

function safeString(value: unknown) {
  return String(value == null ? '' : value).trim();
}

function stripTrailingSlashes(url: string) {
  return url.replace(/\/+$/, '');
}

function fail<T>(code: string, message: string, status = 0, siyuanCode: number | null = null): SiyuanResult<T> {
  return { ok: false, data: null, error: { code, status, siyuanCode, message } };
}

function classifyStatus(status: number) {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 404) return 'not_found';
  if (status === 400) return 'bad_request';
  return 'http_error';
}

export function escapeSiyuanSqlString(value: string) {
  return String(value || '').replace(/'/g, "''");
}

function normalizeSysPath(raw: unknown): string {
  const value = safeString(raw).replace(/\\/g, '/');
  if (!value || value === '/') return '/';
  return value.startsWith('/') ? value : `/${value}`;
}

export function normalizeNotebookRelativeHPath(rawHPath: unknown, notebookName: string, sysPath: string): string {
  if (sysPath === '/') return '/';
  const value = safeString(rawHPath).replace(/\\/g, '/');
  if (!value || value === '/') return '/';
  const boxName = safeString(notebookName);
  if (boxName) {
    if (value === boxName || value === `${boxName}/`) return '/';
    if (value.startsWith(`${boxName}/`)) {
      const rest = value.slice(boxName.length).replace(/\/+$/, '');
      return rest || '/';
    }
    if (value.startsWith(`/${boxName}/`)) {
      const rest = value.slice(boxName.length + 1).replace(/\/+$/, '');
      return rest || '/';
    }
  }
  const normalized = (value.startsWith('/') ? value : `/${value}`).replace(/\/+$/, '');
  return normalized || '/';
}

function parseBaseUrl(raw: unknown): string | null {
  const candidate = stripTrailingSlashes(safeString(raw));
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return stripTrailingSlashes(`${parsed.origin}${parsed.pathname}`);
  } catch (_error) {
    return null;
  }
}

export function createSiyuanClient({ apiBaseUrl, apiToken }: { apiBaseUrl?: unknown; apiToken?: unknown } = {}) {
  const baseUrl = parseBaseUrl(apiBaseUrl);
  if (!baseUrl) {
    return {
      ok: false as const,
      error: {
        code: 'invalid_base_url',
        status: 0,
        siyuanCode: null,
        message: 'Invalid API Base URL. Expected http://127.0.0.1:6806.',
      },
    };
  }
  const token = safeString(apiToken);

  async function request<T>(route: string, body: BodyInit | null, contentType?: string): Promise<SiyuanResult<T>> {
    const headers = new Headers();
    if (token) headers.set('Authorization', `Token ${token}`);
    if (contentType) headers.set('Content-Type', contentType);
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${route}`, { method: 'POST', headers, body });
    } catch (error) {
      return fail('network_error', error instanceof Error && error.message ? error.message : 'network error');
    }
    const status = Number(res.status);
    let payload: any = null;
    try {
      payload = await res.json();
    } catch (_error) {
      payload = null;
    }
    if (!res.ok) {
      const message = safeString(payload?.msg) || `HTTP ${status}`;
      return fail(classifyStatus(status), message, status, Number.isFinite(payload?.code) ? payload.code : null);
    }
    if (!payload || typeof payload !== 'object' || !Number.isFinite(payload.code)) {
      return fail('invalid_response', 'Unexpected SiYuan API response.', status);
    }
    if (payload.code !== 0) {
      const code =
        payload.code === -1 && /auth|token|unauthori/i.test(safeString(payload.msg)) ? 'auth_error' : 'siyuan_error';
      return fail(code, safeString(payload.msg) || `SiYuan error ${payload.code}`, status, payload.code);
    }
    return { ok: true, data: payload.data as T, error: null };
  }

  function post<T>(route: string, body: Record<string, unknown>) {
    return request<T>(route, JSON.stringify(body), 'application/json');
  }

  async function listNotebooks(): Promise<SiyuanResult<SiyuanNotebook[]>> {
    const res = await post<{ notebooks?: unknown[] }>('/api/notebook/lsNotebooks', {});
    if (!res.ok) return res;
    const notebooks = (Array.isArray(res.data?.notebooks) ? res.data.notebooks : [])
      .map((item: any) => ({ id: safeString(item?.id), name: safeString(item?.name), closed: item?.closed === true }))
      .filter((item) => item.id);
    return { ok: true, data: notebooks, error: null };
  }

  async function searchDocs(keyword: string): Promise<SiyuanResult<SiyuanDocLocation[]>> {
    const query = safeString(keyword);
    const lowered = query.toLowerCase();
    const [notebooksRes, docsRes] = await Promise.all([
      listNotebooks(),
      post<unknown[]>('/api/filetree/searchDocs', { k: query }),
    ]);
    if (!notebooksRes.ok) return notebooksRes;
    if (!docsRes.ok) return docsRes;

    const openNotebooks = notebooksRes.data.filter((notebook) => !notebook.closed);
    const nameById = new Map(openNotebooks.map((notebook) => [notebook.id, notebook.name]));
    const seen = new Set<string>();
    const locations: SiyuanDocLocation[] = [];

    const pushLocation = (loc: SiyuanDocLocation) => {
      if (!loc.notebookId || !nameById.has(loc.notebookId)) return;
      if (loc.path !== '/' && !loc.path.endsWith('.sy')) return;
      const key = `${loc.notebookId}::${loc.path}`;
      if (seen.has(key)) return;
      seen.add(key);
      locations.push(loc);
    };

    for (const notebook of openNotebooks) {
      if (!lowered || notebook.name.toLowerCase().includes(lowered)) {
        pushLocation({
          notebookId: notebook.id,
          notebookName: notebook.name,
          path: '/',
          hPath: '/',
        });
      }
    }

    for (const item of Array.isArray(docsRes.data) ? docsRes.data : []) {
      const notebookId = safeString((item as any)?.box);
      const notebookName = nameById.get(notebookId) || '';
      const path = normalizeSysPath((item as any)?.path);
      const hPath = normalizeNotebookRelativeHPath((item as any)?.hPath, notebookName, path);
      pushLocation({ notebookId, notebookName, path, hPath });
    }

    return { ok: true, data: locations, error: null };
  }

  function getHPathByPath(notebookId: string, path: string) {
    return post<string>('/api/filetree/getHPathByPath', { notebook: notebookId, path });
  }

  function createDocWithMd(notebookId: string, hPath: string, markdown: string) {
    return post<string>('/api/filetree/createDocWithMd', { notebook: notebookId, path: hPath, markdown });
  }

  function updateDocMarkdown(docId: string, markdown: string) {
    return post<unknown>('/api/block/updateBlock', { id: docId, dataType: 'markdown', data: markdown });
  }

  function getBlockAttrs(blockId: string) {
    return post<Record<string, string> | null>('/api/attr/getBlockAttrs', { id: blockId });
  }

  function setBlockAttrs(blockId: string, attrs: Record<string, string>) {
    return post<unknown>('/api/attr/setBlockAttrs', { id: blockId, attrs });
  }

  function sql<T = Record<string, unknown>>(stmt: string) {
    return post<T[]>('/api/query/sql', { stmt });
  }

  async function findDocIdByAttr(name: string, value: string): Promise<SiyuanResult<string>> {
    const stmt =
      "SELECT b.id AS id FROM blocks b JOIN attributes a ON a.block_id = b.id WHERE b.type = 'd' " +
      `AND a.name = '${escapeSiyuanSqlString(name)}' AND a.value = '${escapeSiyuanSqlString(value)}' ` +
      'ORDER BY b.created ASC LIMIT 1';
    const res = await sql<{ id?: unknown }>(stmt);
    if (!res.ok) return res;
    const row = Array.isArray(res.data) ? res.data[0] : null;
    return { ok: true, data: safeString(row?.id), error: null };
  }

  function putFile(path: string, blob: Blob, filename: string) {
    const form = new FormData();
    form.append('path', path);
    form.append('isDir', 'false');
    form.append('modTime', String(Date.now()));
    form.append('file', blob, filename);
    return request<unknown>('/api/file/putFile', form);
  }

  return {
    ok: true as const,
    error: null,
    listNotebooks,
    searchDocs,
    getHPathByPath,
    createDocWithMd,
    updateDocMarkdown,
    getBlockAttrs,
    setBlockAttrs,
    findDocIdByAttr,
    putFile,
  };
}

export type SiyuanClient = Extract<ReturnType<typeof createSiyuanClient>, { ok: true }>;
