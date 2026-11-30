import { readSyncnosObject as readDefaultSyncnosObject } from '@services/sync/shared/remote-markdown-metadata';
import { resolveMarkdownFolder } from '@services/sync/shared/markdown-attachment-path';
import { conversationKinds as builtInConversationKinds } from '@services/protocols/conversation-kinds.ts';
import {
  buildConversationBasename,
  stableConversationHash16,
  stableConversationId10,
} from '@services/conversations/domain/file-naming';

const DEFAULT_OBSIDIAN_FOLDER = 'SyncNos-AIChats';

function safeString(v: unknown) {
  return String(v == null ? '' : v).trim();
}

function normalizeFolderPath(input: unknown) {
  const value = safeString(input);
  if (!value) return '';
  return value
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => String(segment || '').trim())
    .filter((segment) => !!segment && segment !== '.' && segment !== '..')
    .join('/');
}

type NoteFolderOptions = { folderByKindId?: Record<string, unknown>; defaultFolder?: string; groupByDomain?: boolean };

function folderForConversation(
  conversation: any,
  { folderByKindId, defaultFolder, groupByDomain = false }: NoteFolderOptions = {},
) {
  const kind = builtInConversationKinds.pick(conversation);
  const kindId = safeString(kind?.id);
  const baseFolder =
    normalizeFolderPath(folderByKindId?.[kindId]) ||
    normalizeFolderPath(kind?.obsidian?.folder) ||
    normalizeFolderPath(defaultFolder) ||
    DEFAULT_OBSIDIAN_FOLDER;
  return resolveMarkdownFolder(baseFolder, conversation?.url, groupByDomain);
}

function buildStableNotePath(conversation: any, opts?: NoteFolderOptions) {
  const c = conversation || {};
  const folder = folderForConversation(c, opts || {});
  const filename = `${buildConversationBasename(c)}.md`;
  return folder ? `${folder}/${filename}` : filename;
}

function buildLegacyHashNotePath(conversation: any, opts?: NoteFolderOptions) {
  const c = conversation || {};
  const source = safeString(c.source) || 'unknown';
  const folder = folderForConversation(c, opts || {});
  const id = stableConversationHash16(c);
  const filename = `${source}-${id}.md`;
  return folder ? `${folder}/${filename}` : filename;
}

type ResolveExistingNotePathInput = NoteFolderOptions & {
  conversation: any;
  client: any;
  noteJsonAccept?: string;
  findObsolete?: boolean;
  readSyncnosObject?: (frontmatter: unknown) => any;
};

async function findExistingNoteInFolder({
  conversation,
  client,
  noteJsonAccept,
  folderByKindId,
  defaultFolder,
  groupByDomain,
  readSyncnosObject = readDefaultSyncnosObject,
  findObsolete = false,
  isDestination = true,
}: ResolveExistingNotePathInput & { isDestination?: boolean }) {
  const convo = conversation || {};
  const opts = { folderByKindId, defaultFolder, groupByDomain };
  const desiredFilePath = buildStableNotePath(convo, opts);
  const folder = folderForConversation(convo, opts);
  const legacyPath = buildLegacyHashNotePath(convo, opts);
  const stableId = stableConversationId10(convo);
  const accept = safeString(noteJsonAccept) || 'application/vnd.olrapi.note+json';
  const matches: { path: string; note: any; matchedBy: 'stable' | 'legacy' | 'candidate' }[] = [];

  const failed = (error: any) => ({ ok: false as const, desiredFilePath, resolvedFilePath: '', found: false, error });
  const found = () => {
    const first = matches[0];
    return {
      ok: true as const,
      desiredFilePath,
      resolvedFilePath: first?.path || desiredFilePath,
      found: !!first,
      matchedBy: first?.matchedBy || 'missing',
      note: first?.note || null,
      obsoleteFilePaths: matches.slice(1).map((match) => match.path),
    };
  };

  if (!client || typeof client.getVaultFile !== 'function') {
    return failed({ code: 'invalid_client', message: 'Obsidian client is unavailable.' });
  }

  const checked = new Set<string>();
  async function inspect(path: string, matchedBy: 'stable' | 'legacy' | 'candidate') {
    if (checked.has(path)) return null;
    checked.add(path);
    const res = await client.getVaultFile(path, { accept });
    if (!res?.ok) {
      if (res?.status === 404 || safeString(res?.error?.code) === 'not_found') return null;
      return (
        res?.error || { code: 'http_error', status: Number(res?.status) || 0, message: 'Obsidian request failed.' }
      );
    }
    const parsed = readSyncnosObject(res.data?.frontmatter);
    const owned =
      parsed?.ok === true &&
      safeString(parsed.data?.source) === safeString(convo.source) &&
      safeString(parsed.data?.conversationKey) === safeString(convo.conversationKey);
    if (owned) matches.push({ path, note: res.data, matchedBy });
    else if (isDestination && path === desiredFilePath) {
      return { code: 'note_path_conflict', message: 'Obsidian destination is not owned by this SyncNos record.' };
    }
    return null;
  }

  const destinationError = await inspect(desiredFilePath, 'stable');
  if (destinationError) return failed(destinationError);
  if (matches.length && !findObsolete) return found();
  if (!matches.length) {
    const legacyError = await inspect(legacyPath, 'legacy');
    if (legacyError) return failed(legacyError);
    if (matches.length && !findObsolete) return found();
  }

  if (typeof client.listVaultDir !== 'function') return found();
  const list = await client.listVaultDir(folder);
  if (!list?.ok && Number(list?.status) !== 404 && safeString(list?.error?.code) !== 'not_found') {
    return failed(
      list?.error || {
        code: 'http_error',
        status: Number(list?.status) || 0,
        message: 'Failed to list Obsidian folder.',
      },
    );
  }
  const files = list?.ok && Array.isArray(list.data?.files) ? list.data.files : [];
  const suffix = `-${stableId}.md`.toLowerCase();
  for (const entry of files) {
    const value = safeString(entry);
    const filename = value.startsWith(folder + '/') ? value.slice(folder.length + 1) : value;
    if (filename.includes('/') || filename.includes('\\')) continue;
    const path = `${folder}/${filename}`;
    if (path !== legacyPath && !filename.toLowerCase().endsWith(suffix)) continue;
    const error = await inspect(path, path === legacyPath ? 'legacy' : 'candidate');
    if (error) return failed(error);
    if (matches.length && !findObsolete) return found();
  }
  return found();
}

async function resolveExistingNotePath(input: ResolveExistingNotePathInput) {
  const current = await findExistingNoteInFolder(input);
  if (!current.ok || (current.found && !input.findObsolete)) return current;
  const otherOptions = { ...input, groupByDomain: !input.groupByDomain };
  if (buildStableNotePath(input.conversation, otherOptions) === current.desiredFilePath) return current;

  const other = await findExistingNoteInFolder({ ...otherOptions, isDestination: false });
  if (!other.ok) return { ...other, desiredFilePath: current.desiredFilePath };
  if (!other.found) return current;
  if (!current.found) return { ...other, desiredFilePath: current.desiredFilePath };
  return {
    ...current,
    obsoleteFilePaths: [...current.obsoleteFilePaths, other.resolvedFilePath, ...other.obsoleteFilePaths],
  };
}

export {
  DEFAULT_OBSIDIAN_FOLDER,
  folderForConversation,
  normalizeFolderPath,
  buildStableNotePath,
  buildLegacyHashNotePath,
  resolveExistingNotePath,
  stableConversationId10,
};
