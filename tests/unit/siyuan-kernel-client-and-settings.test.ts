import { beforeEach, describe, expect, it, vi } from 'vitest';

let store: Record<string, unknown> = {};

vi.mock('@platform/storage/local', () => ({
  storageGet: async (keys: string[]) => Object.fromEntries((keys || []).map((key) => [key, store[key]])),
  storageGetAll: async () => ({ ...store }),
  storageSet: async (patch: Record<string, unknown>) => {
    Object.assign(store, patch || {});
  },
  storageRemove: async (keys: string[]) => {
    for (const key of keys || []) delete store[key];
  },
  storageOnChanged: () => () => {},
}));

import {
  createSiyuanClient,
  escapeSiyuanSqlString,
  normalizeNotebookRelativeHPath,
} from '@services/sync/siyuan/siyuan-kernel-client';
import {
  SIYUAN_STORAGE_KEYS,
  formatSiyuanSaveLocationLabel,
  getSiyuanSettings,
  saveSiyuanSettings,
} from '@services/sync/siyuan/settings-store';
import { filterStorageForBackup, validateSensitiveBackupStorage } from '@services/sync/backup/backup-utils';

describe('siyuan kernel client and settings', () => {
  beforeEach(() => {
    store = {};
    vi.restoreAllMocks();
  });

  it('validates base URL and formats Authorization Token header', async () => {
    expect(createSiyuanClient({ apiBaseUrl: 'ftp://127.0.0.1:6806' }).ok).toBe(false);
    expect(createSiyuanClient({ apiBaseUrl: 'http://user:pass@127.0.0.1:6806' }).ok).toBe(false);

    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get('Authorization'),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(
        JSON.stringify({
          code: 0,
          msg: '',
          data: {
            notebooks: [
              { id: '20210817205410-2kvfpfn', name: 'Inbox', closed: false },
              { id: '20210817205410-closed1', name: 'Archive', closed: true },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = createSiyuanClient({ apiBaseUrl: 'http://127.0.0.1:6806///', apiToken: 'secret-token' });
    expect(client.ok).toBe(true);
    if (!client.ok) return;

    const notebooks = await client.listNotebooks();
    expect(notebooks.ok).toBe(true);
    if (notebooks.ok) {
      expect(notebooks.data).toEqual([
        { id: '20210817205410-2kvfpfn', name: 'Inbox', closed: false },
        { id: '20210817205410-closed1', name: 'Archive', closed: true },
      ]);
    }
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:6806/api/notebook/lsNotebooks',
      auth: 'Token secret-token',
      body: {},
    });
  });

  it('normalizes searchDocs notebook roots and relative hPaths without duplicating notebook names', async () => {
    expect(normalizeNotebookRelativeHPath('Inbox/Reading/AI', 'Inbox', '/20220101000000-abcdefg.sy')).toBe(
      '/Reading/AI',
    );
    expect(normalizeNotebookRelativeHPath('Inbox/', 'Inbox', '/')).toBe('/');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/api/notebook/lsNotebooks')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '',
            data: {
              notebooks: [
                { id: '20210817205410-2kvfpfn', name: 'Inbox', closed: false },
                { id: '20210817205410-closed1', name: 'ClosedBox', closed: true },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          msg: '',
          data: [
            { box: '20210817205410-2kvfpfn', path: '20220101000000-abcdefg.sy', hPath: 'Inbox/Clips/AI' },
            { box: '20210817205410-closed1', path: '/20220101000000-zzzzzzz.sy', hPath: 'ClosedBox/Note' },
          ],
        }),
        { status: 200 },
      );
    });

    const client = createSiyuanClient({ apiBaseUrl: 'http://127.0.0.1:6806' });
    expect(client.ok).toBe(true);
    if (!client.ok) return;

    const result = await client.searchDocs('');
    expect(result).toEqual({
      ok: true,
      error: null,
      data: [
        { notebookId: '20210817205410-2kvfpfn', notebookName: 'Inbox', path: '/', hPath: '/' },
        {
          notebookId: '20210817205410-2kvfpfn',
          notebookName: 'Inbox',
          path: '/20220101000000-abcdefg.sy',
          hPath: '/Clips/AI',
        },
      ],
    });
  });

  it('escapes SQL string literals safely when querying custom attributes', async () => {
    expect(escapeSiyuanSqlString("chat:o'reilly")).toBe("chat:o''reilly");

    let sqlStmt = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input: any, init: any) => {
      sqlStmt = JSON.parse(String(init?.body || '{}')).stmt || '';
      return new Response(JSON.stringify({ code: 0, msg: '', data: [{ id: '20230101000000-doc1234' }] }), {
        status: 200,
      });
    });

    const client = createSiyuanClient({ apiBaseUrl: 'http://127.0.0.1:6806' });
    if (!client.ok) throw new Error('expected ok client');
    const found = await client.findDocIdByAttr('custom-syncnos-key', "chatgpt:it's-a-key");
    expect(found).toEqual({ ok: true, data: '20230101000000-doc1234', error: null });
    expect(sqlStmt).toContain("a.value = 'chatgpt:it''s-a-key'");
  });

  it('persists masked settings, validates save locations, and protects apiToken in portable backups', async () => {
    const initial = await getSiyuanSettings();
    expect(initial).toEqual({
      apiBaseUrl: 'http://127.0.0.1:6806',
      apiTokenPresent: false,
      apiTokenMasked: '',
      location: null,
    });

    const saved = await saveSiyuanSettings({
      apiBaseUrl: 'http://127.0.0.1:6808/',
      apiToken: 'tok_123',
      location: {
        notebookId: '20210817205410-2kvfpfn',
        notebookName: 'Inbox',
        parentPath: '/20220101000000-abcdefg.sy',
        parentHPath: '/Clips',
      },
    });
    expect(saved).toEqual({
      apiBaseUrl: 'http://127.0.0.1:6808',
      apiTokenPresent: true,
      apiTokenMasked: '********************************',
      location: {
        notebookId: '20210817205410-2kvfpfn',
        notebookName: 'Inbox',
        parentPath: '/20220101000000-abcdefg.sy',
        parentHPath: '/Clips',
      },
    });
    expect(saved).not.toHaveProperty('apiToken');
    expect(formatSiyuanSaveLocationLabel(saved.location)).toBe('Inbox/Clips');

    const switched = await saveSiyuanSettings({ notebookId: '20230909112233-xyz9876', notebookName: 'Work' });
    expect(switched.location).toEqual({
      notebookId: '20230909112233-xyz9876',
      notebookName: 'Work',
      parentPath: '/',
      parentHPath: '/',
    });
    expect(formatSiyuanSaveLocationLabel(switched.location)).toBe('Work /');

    await expect(
      saveSiyuanSettings({
        location: { notebookId: 'bad-id', notebookName: 'X', parentPath: '/', parentHPath: '/' },
      }),
    ).rejects.toThrow('invalid SiYuan notebook id');

    await expect(
      saveSiyuanSettings({
        location: {
          notebookId: '20230909112233-xyz9876',
          notebookName: 'X',
          parentPath: '/../escape.sy',
          parentHPath: '/X',
        },
      }),
    ).rejects.toThrow('invalid SiYuan parent document path');

    const portableBackup = filterStorageForBackup(store, { includeSensitiveData: false });
    expect(portableBackup).not.toHaveProperty(SIYUAN_STORAGE_KEYS.apiToken);
    expect(portableBackup[SIYUAN_STORAGE_KEYS.notebookId]).toBe('20230909112233-xyz9876');

    const fullBackup = filterStorageForBackup(store, { includeSensitiveData: true });
    expect(fullBackup[SIYUAN_STORAGE_KEYS.apiToken]).toBe('tok_123');
    expect(validateSensitiveBackupStorage(fullBackup)).toEqual({ ok: true, error: '' });
    expect(validateSensitiveBackupStorage({ [SIYUAN_STORAGE_KEYS.apiToken]: 123 })).toEqual({
      ok: false,
      error: 'Invalid SiYuan API token in Full Backup',
    });
  });
});
