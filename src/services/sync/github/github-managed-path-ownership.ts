import { normalizeGithubOutputDirectories } from '@platform/idb/sync-mapping-record';
import { isSafeGithubCleanupPath } from '@platform/idb/github-cleanup-outbox-record';
import { aiTagForSource, stableConversationId10 } from '@services/conversations/domain/file-naming';
import { sanitizeFilenamePart } from '@services/conversations/domain/markdown';
import { GITHUB_DEFAULTS } from '@services/sync/github/settings-store';
import { resolveMarkdownFolder, type MarkdownPathConfig } from '@services/sync/shared/markdown-attachment-path';

const GITHUB_MANAGED_ASSET_FILE_RE = /^[0-9a-f]{64}\.[a-z0-9]{1,10}$/;

export function githubPathsForConversation(conversation: any, config: MarkdownPathConfig = GITHUB_DEFAULTS) {
  const kind =
    conversation?.sourceType === 'article' ? 'article' : conversation?.sourceType === 'video' ? 'video' : 'chat';
  return {
    folder: resolveMarkdownFolder(config[`${kind}Folder`], conversation?.url, config.groupByDomain),
    attachmentFolder: config[`${kind}AttachmentFolder`],
  };
}

export function githubAssetIdentityPrefix(conversation: any): string {
  return `${sanitizeFilenamePart(aiTagForSource(conversation?.source), 'unknown', 24)}-${stableConversationId10(conversation)}-`;
}

function isOwnedNoteBasename(basename: string, conversation: any): boolean {
  const stableId = stableConversationId10(conversation || {});
  const sourcePrefix = sanitizeFilenamePart(aiTagForSource(conversation?.source), 'unknown', 24);
  const prefix = `${sourcePrefix}-`;
  const suffix = `-${stableId}`;
  if (!basename.startsWith(prefix) || !basename.endsWith(suffix)) return false;

  const titlePart = basename.slice(prefix.length, -suffix.length);
  if (!titlePart || titlePart.length > 80) return false;
  return sanitizeFilenamePart(titlePart, 'Untitled', 80) === titlePart;
}

export function isGithubManagedPathOwnedByConversation(
  path: string,
  kind: 'markdown' | 'asset',
  conversation: any,
  outputDirectories?: unknown,
): boolean {
  if (!isSafeGithubCleanupPath(path)) return false;
  const segments = path.split('/');
  if (segments.some((segment) => segment.toLowerCase() === '.git')) return false;
  const filename = segments.at(-1) || '';
  const directory = segments.slice(0, -1).join('/');
  const directories = normalizeGithubOutputDirectories(outputDirectories);
  if (outputDirectories !== undefined && !directories) return false;
  const defaultFolder = githubPathsForConversation(conversation).folder;

  if (kind === 'markdown') {
    if (directory !== (directories?.markdown ?? defaultFolder)) return false;
    const basename = filename.endsWith('.md') ? filename.slice(0, -3) : '';
    return !!basename && isOwnedNoteBasename(basename, conversation);
  }

  if (directories) {
    const prefix = githubAssetIdentityPrefix(conversation);
    return (
      directory === directories.asset &&
      filename.startsWith(prefix) &&
      GITHUB_MANAGED_ASSET_FILE_RE.test(filename.slice(prefix.length))
    );
  }

  // Existing mappings without recorded directories only own the original fixed layout.
  const namespace = segments[1] || '';
  if (segments.length !== 3 || segments[0] !== defaultFolder || !namespace.endsWith('.assets')) return false;
  return (
    GITHUB_MANAGED_ASSET_FILE_RE.test(filename) &&
    isOwnedNoteBasename(namespace.slice(0, -'.assets'.length), conversation)
  );
}
