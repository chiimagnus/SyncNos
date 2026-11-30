import { normalizeHostname } from '@services/url-cleaning/hostname';

export const MARKDOWN_PATH_FIELDS = [
  'chatFolder',
  'articleFolder',
  'videoFolder',
  'chatAttachmentFolder',
  'articleAttachmentFolder',
  'videoAttachmentFolder',
] as const;

export type MarkdownPathField = (typeof MARKDOWN_PATH_FIELDS)[number];
export type MarkdownPathConfig = Record<MarkdownPathField, string> & { groupByDomain: boolean };

export const DEFAULT_MARKDOWN_ATTACHMENT_FOLDER = '.';

export function normalizeAttachmentFolder(input: unknown): string {
  if (input != null && typeof input !== 'string') throw new Error('Attachment folder must be a string.');
  const raw = String(input ?? '')
    .trim()
    .replace(/\\/g, '/');
  if (!raw || raw === '.') return DEFAULT_MARKDOWN_ATTACHMENT_FOLDER;
  if (raw.startsWith('/')) throw new Error('Attachment folder must be relative to the storage root.');

  const segments: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!segments.length) throw new Error('Attachment folder escapes the storage root.');
      segments.pop();
      continue;
    }
    if (/[<>:"|?*\p{Cc}]/u.test(segment)) throw new Error('Attachment folder contains invalid characters.');
    segments.push(segment);
  }
  return segments.join('/') || DEFAULT_MARKDOWN_ATTACHMENT_FOLDER;
}

export function resolveAttachmentTarget(noteFilePath: string, folder: string, attachmentName: string) {
  const noteDirectory = String(noteFilePath ?? '')
    .trim()
    .split('/')
    .slice(0, -1)
    .filter(Boolean);
  const configuredFolder = normalizeAttachmentFolder(folder);
  const targetDirectory = configuredFolder === '.' ? noteDirectory : configuredFolder.split('/');
  let common = 0;
  while (common < noteDirectory.length && noteDirectory[common] === targetDirectory[common]) common += 1;
  const relativePath = [
    ...Array(noteDirectory.length - common).fill('..'),
    ...targetDirectory.slice(common),
    attachmentName,
  ];
  return {
    filePath: [...targetDirectory, attachmentName].join('/'),
    markdownTarget: relativePath
      .map((segment) =>
        segment === '..'
          ? '..'
          : encodeURIComponent(segment).replace(
              /[!'()*]/g,
              (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
            ),
      )
      .join('/'),
  };
}

export function resolveMarkdownFolder(baseFolder: string, sourceUrl: unknown, groupByDomain: boolean): string {
  if (!groupByDomain || typeof sourceUrl !== 'string') return baseFolder;
  try {
    const url = new URL(sourceUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return baseFolder;
    const domain = normalizeHostname(url.hostname).replace(/^www\./, '');
    // A hostname must also be a portable single directory name (including on Windows).
    if (
      domain.length > 253 ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(domain) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(domain)
    )
      return baseFolder;
    return baseFolder + '/' + domain;
  } catch (_error) {
    return baseFolder;
  }
}
