import { storageGet, storageSet } from '@platform/storage/local';
import { hasAsciiControlCharacter } from '@platform/validation/ascii-control';
import { sha256Hex } from '@services/sync/shared/content-hash';

export const SIYUAN_DEFAULT_URL = 'http://127.0.0.1:6806';
export const SIYUAN_STORAGE_KEYS = {
  baseUrl: 'siyuan_base_url_v1',
  token: 'siyuan_token_v1',
  notebookId: 'siyuan_notebook_id_v1',
  parentId: 'siyuan_parent_id_v1',
  mode: 'siyuan_mode_v1',
} as const;
export const SIYUAN_ID_PATTERN = /^\d{14}-[a-z0-9]{7}$/;

export class SiyuanError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export function normalizeSiyuanUrl(value: string): string {
  try {
    const input = value.trim() || SIYUAN_DEFAULT_URL;
    const url = new URL(input);
    if (
      !/^https?:\/\//i.test(input) ||
      hasAsciiControlCharacter(input) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /[?#\\]/.test(input)
    )
      throw new Error();
    return url.href.replace(/\/+$/, '');
  } catch {
    throw new SiyuanError('siyuan_invalid_url', 'Enter an HTTP(S) kernel URL without credentials, query or fragment.');
  }
}

export type SiyuanMode = 'database' | 'document';
export type SiyuanConfig = Record<Exclude<keyof typeof SIYUAN_STORAGE_KEYS, 'mode'>, string> & { mode: SiyuanMode };
export type SiyuanLocation = { notebookId: string; parentId: string; label: string };

export function siyuanDestination(config: Pick<SiyuanConfig, 'notebookId' | 'parentId'>) {
  return JSON.stringify([config.notebookId, config.parentId]);
}

export function siyuanTargetKey(config: Omit<SiyuanConfig, 'token'>) {
  return sha256Hex(JSON.stringify([normalizeSiyuanUrl(config.baseUrl), siyuanDestination(config)]));
}

export async function getSiyuanConfig(): Promise<SiyuanConfig> {
  const values = await storageGet(Object.values(SIYUAN_STORAGE_KEYS));
  const read = (key: string) => (typeof values[key] === 'string' ? values[key].trim() : '');
  return {
    baseUrl: read(SIYUAN_STORAGE_KEYS.baseUrl) || SIYUAN_DEFAULT_URL,
    token: read(SIYUAN_STORAGE_KEYS.token),
    notebookId: read(SIYUAN_STORAGE_KEYS.notebookId),
    parentId: read(SIYUAN_STORAGE_KEYS.parentId),
    mode: read(SIYUAN_STORAGE_KEYS.mode) === 'document' ? 'document' : 'database',
  };
}

export async function getSiyuanSettings() {
  const { token, ...settings } = await getSiyuanConfig();
  return { ...settings, tokenPresent: !!token };
}

function normalizeSiyuanSettingsPatch(input: Partial<Record<keyof SiyuanConfig, unknown>>) {
  const patch: Record<string, string> = {};
  for (const field of Object.keys(SIYUAN_STORAGE_KEYS) as (keyof SiyuanConfig)[]) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new SiyuanError('siyuan_invalid_setting', 'Invalid SiYuan setting.');
    const text = value.trim();
    if ((field === 'notebookId' || field === 'parentId') && text && !SIYUAN_ID_PATTERN.test(text)) {
      throw new SiyuanError('siyuan_invalid_target', 'Enter a valid SiYuan notebook or document ID.');
    }
    if (field === 'mode' && text !== 'database' && text !== 'document') {
      throw new SiyuanError('siyuan_invalid_mode', 'Choose database or document mode.');
    }
    if (field === 'token' && text && !/^[!-~]+$/.test(text)) {
      throw new SiyuanError('siyuan_invalid_token', 'Enter a valid SiYuan API token.');
    }
    patch[SIYUAN_STORAGE_KEYS[field]] = field === 'baseUrl' ? normalizeSiyuanUrl(text) : text;
  }
  return patch;
}

export function readSiyuanBackupSettings(values: Record<string, unknown>) {
  const input: Partial<Record<keyof SiyuanConfig, unknown>> = {};
  for (const field of Object.keys(SIYUAN_STORAGE_KEYS) as (keyof SiyuanConfig)[]) {
    const key = SIYUAN_STORAGE_KEYS[field];
    if (Object.prototype.hasOwnProperty.call(values, key)) input[field] = values[key];
  }
  if (input.token && typeof input.baseUrl !== 'string') {
    throw new SiyuanError('siyuan_invalid_backup', 'A SiYuan API token in a backup requires its kernel URL.');
  }
  normalizeSiyuanSettingsPatch(input);
  return input;
}

export async function saveSiyuanSettings(input: Partial<Record<keyof SiyuanConfig, unknown>>) {
  const patch = normalizeSiyuanSettingsPatch(input);
  if (SIYUAN_STORAGE_KEYS.baseUrl in patch || SIYUAN_STORAGE_KEYS.notebookId in patch) {
    const current = await getSiyuanConfig();
    if (SIYUAN_STORAGE_KEYS.baseUrl in patch && current.baseUrl !== patch[SIYUAN_STORAGE_KEYS.baseUrl]) {
      if (!(SIYUAN_STORAGE_KEYS.token in patch)) patch[SIYUAN_STORAGE_KEYS.token] = '';
      if (!(SIYUAN_STORAGE_KEYS.notebookId in patch)) patch[SIYUAN_STORAGE_KEYS.notebookId] = '';
      if (!(SIYUAN_STORAGE_KEYS.parentId in patch)) patch[SIYUAN_STORAGE_KEYS.parentId] = '';
    } else if (
      SIYUAN_STORAGE_KEYS.notebookId in patch &&
      current.notebookId !== patch[SIYUAN_STORAGE_KEYS.notebookId]
    ) {
      if (!(SIYUAN_STORAGE_KEYS.parentId in patch)) patch[SIYUAN_STORAGE_KEYS.parentId] = '';
    }
  }
  if (Object.keys(patch).length) await storageSet(patch);
  return getSiyuanSettings();
}
