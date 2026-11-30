import { storageGet, storageSet } from '@platform/storage/local';
import {
  MARKDOWN_PATH_FIELDS,
  normalizeAttachmentFolder,
  type MarkdownPathField,
  type MarkdownPathConfig,
} from '@services/sync/shared/markdown-attachment-path';
import { hasAsciiControlCharacter } from '@platform/validation/ascii-control';

export const GITHUB_STORAGE_KEYS = Object.freeze({
  repository: 'github_repository',
  branch: 'github_branch',
  groupByDomain: 'github_group_by_domain',
  chatFolder: 'github_chat_folder',
  articleFolder: 'github_article_folder',
  videoFolder: 'github_video_folder',
  chatAttachmentFolder: 'github_chat_attachment_folder',
  articleAttachmentFolder: 'github_article_attachment_folder',
  videoAttachmentFolder: 'github_video_attachment_folder',
});

export const GITHUB_DEFAULTS = Object.freeze({
  repository: '',
  branch: '',
  groupByDomain: false,
  chatFolder: 'AIChats',
  articleFolder: 'WebArticles',
  videoFolder: 'VideosScripts',
  chatAttachmentFolder: '.',
  articleAttachmentFolder: '.',
  videoAttachmentFolder: '.',
});

export type GithubSettingsField = keyof typeof GITHUB_STORAGE_KEYS;

export class GithubSettingsValidationError extends Error {
  readonly code = 'github_settings_invalid' as const;

  constructor(readonly field: GithubSettingsField) {
    super(`github_settings_invalid:${field}`);
    this.name = 'GithubSettingsValidationError';
  }
}

function invalid(field: GithubSettingsField): never {
  throw new GithubSettingsValidationError(field);
}

function requireString(value: unknown, field: GithubSettingsField): string {
  if (typeof value !== 'string') invalid(field);
  return value;
}

function isValidOwner(owner: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner);
}

function isValidRepositoryName(repo: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(repo) && repo !== '.' && repo !== '..';
}

export function normalizeGithubRepository(input: unknown): string {
  const raw = requireString(input, 'repository');
  if (raw === '') return '';
  if (hasAsciiControlCharacter(raw) || raw.includes('\\')) invalid('repository');

  const parts = raw.split('/');
  if (parts.length !== 2) invalid('repository');
  const owner = parts[0].trim();
  const repo = parts[1].trim();
  if (!owner || !repo || !isValidOwner(owner) || !isValidRepositoryName(repo)) invalid('repository');
  return `${owner}/${repo}`;
}

export function encodeGithubRepositoryPath(repository: unknown): string {
  const normalized = normalizeGithubRepository(repository);
  if (!normalized) invalid('repository');
  const [owner, repo] = normalized.split('/');
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function isUnsafeGitRef(value: string): boolean {
  if (!value || value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.startsWith('-'))
    return true;
  if (value === '@' || value.includes('..') || value.includes('//') || value.includes('@{')) return true;
  if (hasAsciiControlCharacter(value) || value.includes(' ') || /[~^:?*\[\\]/.test(value)) return true;
  return value
    .split('/')
    .some(
      (segment) =>
        !segment || segment === '.' || segment === '..' || segment.startsWith('.') || segment.endsWith('.lock'),
    );
}

export function normalizeGithubBranch(input: unknown): string {
  const raw = requireString(input, 'branch');
  if (raw === '') return '';
  if (raw !== raw.trim() || isUnsafeGitRef(raw)) invalid('branch');
  return raw;
}

export function encodeGithubBranchPath(branch: unknown): string {
  const normalized = normalizeGithubBranch(branch);
  if (!normalized) invalid('branch');
  return normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export type GithubSettings = MarkdownPathConfig & {
  repository: string;
  branch: string;
  defaults: typeof GITHUB_DEFAULTS;
};

export function normalizeGithubPath(field: MarkdownPathField, input: unknown): string {
  try {
    const folder = normalizeAttachmentFolder(requireString(input, field));
    const normalized = folder === '.' && !field.endsWith('AttachmentFolder') ? GITHUB_DEFAULTS[field] : folder;
    const segments = normalized.toLowerCase().split('/');
    if (segments.includes('.git') || (segments[0] === '.github' && segments[1] === 'workflows')) invalid(field);
    return normalized;
  } catch (_error) {
    return invalid(field);
  }
}

export function getGithubPathConfig(
  value: Partial<Record<MarkdownPathField | 'groupByDomain', unknown>> = {},
): MarkdownPathConfig {
  const paths = Object.fromEntries(
    MARKDOWN_PATH_FIELDS.map((field) => [field, normalizeGithubPath(field, value[field] ?? GITHUB_DEFAULTS[field])]),
  ) as Record<MarkdownPathField, string>;
  return { ...paths, groupByDomain: value.groupByDomain === true };
}

export async function getGithubSettings(): Promise<GithubSettings> {
  const values = await storageGet(Object.values(GITHUB_STORAGE_KEYS));
  const paths = Object.fromEntries(MARKDOWN_PATH_FIELDS.map((field) => [field, values[GITHUB_STORAGE_KEYS[field]]]));
  return {
    repository: normalizeGithubRepository(values[GITHUB_STORAGE_KEYS.repository] ?? GITHUB_DEFAULTS.repository),
    branch: normalizeGithubBranch(values[GITHUB_STORAGE_KEYS.branch] ?? GITHUB_DEFAULTS.branch),
    ...getGithubPathConfig({ ...paths, groupByDomain: values[GITHUB_STORAGE_KEYS.groupByDomain] }),
    defaults: GITHUB_DEFAULTS,
  };
}

export async function saveGithubSettings(
  input: Partial<Record<GithubSettingsField, unknown>> = {},
): Promise<GithubSettings> {
  const payload: Record<string, unknown> = {};
  if (input.repository != null) payload[GITHUB_STORAGE_KEYS.repository] = normalizeGithubRepository(input.repository);
  if (input.branch != null) payload[GITHUB_STORAGE_KEYS.branch] = normalizeGithubBranch(input.branch);
  if (input.groupByDomain != null) {
    if (typeof input.groupByDomain !== 'boolean') invalid('groupByDomain');
    payload[GITHUB_STORAGE_KEYS.groupByDomain] = input.groupByDomain;
  }
  for (const field of MARKDOWN_PATH_FIELDS) {
    if (input[field] != null) payload[GITHUB_STORAGE_KEYS[field]] = normalizeGithubPath(field, input[field]);
  }
  if (Object.keys(payload).length > 0) await storageSet(payload);
  return getGithubSettings();
}
