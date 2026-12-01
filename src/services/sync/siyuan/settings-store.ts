import { storageGet, storageSet } from '@platform/storage/local';

export const SIYUAN_STORAGE_KEYS = Object.freeze({
  apiBaseUrl: 'siyuan_api_base_url',
  apiToken: 'siyuan_api_token',
  notebookId: 'siyuan_notebook_id',
  notebookName: 'siyuan_notebook_name',
  parentPath: 'siyuan_parent_path',
  parentHPath: 'siyuan_parent_hpath',
});

export const SIYUAN_DEFAULTS = Object.freeze({
  apiBaseUrl: 'http://127.0.0.1:6806',
});

export type SiyuanSaveLocation = {
  notebookId: string;
  notebookName: string;
  parentPath: string;
  parentHPath: string;
};

type SaveSettingsInput = {
  apiBaseUrl?: unknown;
  apiToken?: unknown;
  location?: unknown;
  notebookId?: unknown;
  notebookName?: unknown;
  parentPath?: unknown;
  parentHPath?: unknown;
};

function safeString(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function normalizeBaseUrl(input: unknown): string {
  return safeString(input).replace(/\/+$/, '') || SIYUAN_DEFAULTS.apiBaseUrl;
}

function normalizeParentPath(input: unknown): string {
  const value = safeString(input);
  if (!value || value === '/') return '/';
  if (!value.startsWith('/') || value.includes('..') || !value.endsWith('.sy')) {
    throw new Error('invalid SiYuan parent document path');
  }
  return value;
}

export function normalizeSiyuanSaveLocation(input: unknown): SiyuanSaveLocation | null {
  if (input === null) return null;
  if (!input || typeof input !== 'object') throw new Error('invalid SiYuan save location');
  const record = input as Record<string, unknown>;
  const notebookId = safeString(record.notebookId);
  if (!/^[0-9]{14}-[0-9a-z]{7}$/.test(notebookId)) throw new Error('invalid SiYuan notebook id');
  const parentPath = normalizeParentPath(record.parentPath);
  const rawHPath = safeString(record.parentHPath);
  return {
    notebookId,
    notebookName: safeString(record.notebookName),
    parentPath,
    parentHPath: parentPath === '/' ? '/' : rawHPath || '/',
  };
}

export function formatSiyuanSaveLocationLabel(location: SiyuanSaveLocation | null | undefined): string {
  if (!location?.notebookId) return '';
  const boxLabel = safeString(location.notebookName) || location.notebookId;
  if (location.parentPath === '/') return `${boxLabel} /`;
  const hPath = safeString(location.parentHPath);
  if (!hPath || hPath === '/') return `${boxLabel} (${location.parentPath})`;
  return hPath.startsWith('/') ? `${boxLabel}${hPath}` : `${boxLabel}/${hPath}`;
}

function locationFromStorage(values: Record<string, unknown>): SiyuanSaveLocation | null {
  const notebookId = safeString(values[SIYUAN_STORAGE_KEYS.notebookId]);
  if (!notebookId) return null;
  try {
    return normalizeSiyuanSaveLocation({
      notebookId,
      notebookName: values[SIYUAN_STORAGE_KEYS.notebookName],
      parentPath: values[SIYUAN_STORAGE_KEYS.parentPath],
      parentHPath: values[SIYUAN_STORAGE_KEYS.parentHPath],
    });
  } catch (_error) {
    return null;
  }
}

const ALL_KEYS = Object.values(SIYUAN_STORAGE_KEYS);

export async function getSiyuanSettings() {
  const values = await storageGet(ALL_KEYS);
  const apiToken = safeString(values[SIYUAN_STORAGE_KEYS.apiToken]);
  return {
    apiBaseUrl: normalizeBaseUrl(values[SIYUAN_STORAGE_KEYS.apiBaseUrl]),
    apiTokenPresent: !!apiToken,
    apiTokenMasked: apiToken ? '********************************' : '',
    location: locationFromStorage(values),
  };
}

export async function getSiyuanConnectionConfig() {
  const values = await storageGet([SIYUAN_STORAGE_KEYS.apiBaseUrl, SIYUAN_STORAGE_KEYS.apiToken]);
  return {
    apiBaseUrl: normalizeBaseUrl(values[SIYUAN_STORAGE_KEYS.apiBaseUrl]),
    apiToken: safeString(values[SIYUAN_STORAGE_KEYS.apiToken]),
  };
}

export async function getSiyuanSaveLocation(): Promise<SiyuanSaveLocation | null> {
  return locationFromStorage(await storageGet(ALL_KEYS));
}

function applyLocationToPayload(payload: Record<string, unknown>, location: SiyuanSaveLocation | null) {
  payload[SIYUAN_STORAGE_KEYS.notebookId] = location?.notebookId ?? '';
  payload[SIYUAN_STORAGE_KEYS.notebookName] = location?.notebookName ?? '';
  payload[SIYUAN_STORAGE_KEYS.parentPath] = location?.parentPath ?? '';
  payload[SIYUAN_STORAGE_KEYS.parentHPath] = location?.parentHPath ?? '';
}

export async function saveSiyuanSettings(input: SaveSettingsInput = {}) {
  const payload: Record<string, unknown> = {};
  if (input.apiBaseUrl != null) payload[SIYUAN_STORAGE_KEYS.apiBaseUrl] = normalizeBaseUrl(input.apiBaseUrl);
  if (input.apiToken != null) payload[SIYUAN_STORAGE_KEYS.apiToken] = safeString(input.apiToken);

  if (input.location !== undefined) {
    applyLocationToPayload(payload, normalizeSiyuanSaveLocation(input.location));
  } else if (
    input.notebookId !== undefined ||
    input.notebookName !== undefined ||
    input.parentPath !== undefined ||
    input.parentHPath !== undefined
  ) {
    const existing = await getSiyuanSaveLocation();
    const nextNotebookId = input.notebookId !== undefined ? safeString(input.notebookId) : (existing?.notebookId ?? '');
    if (!nextNotebookId) {
      if (input.notebookId !== undefined) applyLocationToPayload(payload, null);
      else throw new Error('SiYuan notebook id is required before setting save path');
    } else {
      const switchedNotebook = !!existing && existing.notebookId !== nextNotebookId;
      const merged = normalizeSiyuanSaveLocation({
        notebookId: nextNotebookId,
        notebookName:
          input.notebookName !== undefined
            ? input.notebookName
            : switchedNotebook
              ? ''
              : (existing?.notebookName ?? ''),
        parentPath:
          input.parentPath !== undefined ? input.parentPath : switchedNotebook ? '/' : (existing?.parentPath ?? '/'),
        parentHPath:
          input.parentHPath !== undefined
            ? input.parentHPath
            : input.parentPath !== undefined || switchedNotebook
              ? '/'
              : (existing?.parentHPath ?? '/'),
      });
      applyLocationToPayload(payload, merged);
    }
  }

  if (Object.keys(payload).length > 0) await storageSet(payload);
  return getSiyuanSettings();
}
