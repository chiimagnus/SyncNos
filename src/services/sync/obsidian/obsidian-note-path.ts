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
  readSyncnosObject,
  requireOwnership = false,
}: ResolveExistingNotePathInput & { requireOwnership?: boolean }) {
  const convo = conversation || {};
  const desiredFilePath = buildStableNotePath(convo, { folderByKindId, defaultFolder, groupByDomain });
  const desiredFolder = (() => {
    const p = safeString(desiredFilePath);
    const idx = p.lastIndexOf('/');
    return idx > 0 ? p.slice(0, idx) : '';
  })();
  const legacyHashFilePath = buildLegacyHashNotePath(convo, { folderByKindId, defaultFolder, groupByDomain });
  const stableId = stableConversationId10(convo);
  const accept = safeString(noteJsonAccept) || 'application/vnd.olrapi.note+json';

  if (!client || typeof client.getVaultFile !== 'function') {
    return {
      ok: false,
      desiredFilePath,
      resolvedFilePath: '',
      found: false,
      error: {
        code: 'invalid_client',
        message: 'Obsidian client is unavailable.',
      },
    };
  }

  async function tryGetNote(path: string) {
    const filePath = safeString(path);
    if (!filePath) return { ok: true, found: false, path: '' };

    const res = await client.getVaultFile(filePath, { accept });
    if (res && res.ok) {
      return {
        ok: true,
        found: true,
        path: filePath,
        data: res.data,
      };
    }
    if (res && (res.status === 404 || safeString(res?.error?.code) === 'not_found')) {
      return { ok: true, found: false, path: filePath };
    }
    return {
      ok: false,
      found: false,
      path: filePath,
      error: res?.error || {
        code: 'http_error',
        status: Number(res?.status) || 0,
        message: 'Obsidian request failed.',
      },
    };
  }

  function ownsNote(note: any) {
    const parsed = readSyncnosObject?.(note?.frontmatter);
    return (
      parsed?.ok === true &&
      safeString(parsed.data?.source) === safeString(convo.source) &&
      safeString(parsed.data?.conversationKey) === safeString(convo.conversationKey)
    );
  }

  const desiredResult = await tryGetNote(desiredFilePath);
  if (!desiredResult.ok) {
    return {
      ok: false,
      desiredFilePath,
      resolvedFilePath: '',
      found: false,
      error: desiredResult.error,
    };
  }
  if (desiredResult.found && (!requireOwnership || ownsNote(desiredResult.data))) {
    return {
      ok: true,
      desiredFilePath,
      resolvedFilePath: desiredFilePath,
      found: true,
      matchedBy: 'stable',
      note: desiredResult.data || null,
    };
  }

  if (legacyHashFilePath && legacyHashFilePath !== desiredFilePath) {
    const legacyResult = await tryGetNote(legacyHashFilePath);
    if (!legacyResult.ok) {
      return {
        ok: false,
        desiredFilePath,
        resolvedFilePath: '',
        found: false,
        error: legacyResult.error,
      };
    }
    if (legacyResult.found && (!requireOwnership || ownsNote(legacyResult.data))) {
      return {
        ok: true,
        desiredFilePath,
        resolvedFilePath: legacyHashFilePath,
        found: true,
        matchedBy: 'legacy',
        note: legacyResult.data || null,
      };
    }
  }

  if (
    desiredFolder &&
    stableId &&
    typeof client.listVaultDir === 'function' &&
    typeof readSyncnosObject === 'function'
  ) {
    const listRes = await client.listVaultDir(desiredFolder);
    if (!listRes?.ok && Number(listRes?.status) !== 404 && safeString(listRes?.error?.code) !== 'not_found') {
      return {
        ok: false,
        desiredFilePath,
        resolvedFilePath: '',
        found: false,
        error: listRes?.error || {
          code: 'http_error',
          status: Number(listRes?.status) || 0,
          message: 'Failed to list Obsidian folder.',
        },
      };
    }

    const files = listRes?.ok && Array.isArray((listRes.data as any)?.files) ? (listRes.data as any).files : [];
    const suffix = `-${stableId}.md`.toLowerCase();
    const candidates = files
      .map((entry: unknown) => safeString(entry))
      .filter((entry: string) => !!entry && !entry.endsWith('/') && entry.toLowerCase().endsWith(suffix));

    for (const entry of candidates) {
      const filename = entry.startsWith(desiredFolder + '/') ? entry.slice(desiredFolder.length + 1) : entry;
      if (filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') continue;
      const fullPath = `${desiredFolder}/${filename}`;
      if (!fullPath || fullPath === desiredFilePath) continue;
      const candidateResult = await tryGetNote(fullPath);
      if (!candidateResult.ok) {
        return {
          ok: false,
          desiredFilePath,
          resolvedFilePath: '',
          found: false,
          error: candidateResult.error,
        };
      }
      if (!candidateResult.found) continue;

      if (ownsNote(candidateResult.data)) {
        return {
          ok: true,
          desiredFilePath,
          resolvedFilePath: fullPath,
          found: true,
          matchedBy: 'candidate',
          note: candidateResult.data || null,
        };
      }
    }
  }

  return {
    ok: true,
    desiredFilePath,
    resolvedFilePath: desiredFilePath,
    found: false,
    matchedBy: 'missing',
    note: null,
  };
}

async function resolveExistingNotePath(input: ResolveExistingNotePathInput) {
  const current = await findExistingNoteInFolder(input);
  if (!current.ok || (current.found && !input.findObsolete)) return current;
  const otherOptions = { ...input, groupByDomain: !input.groupByDomain };
  if (buildStableNotePath(input.conversation, otherOptions) === current.desiredFilePath) return current;

  const other = await findExistingNoteInFolder({ ...otherOptions, requireOwnership: true });
  if (!other.ok) return { ...other, desiredFilePath: current.desiredFilePath };
  if (!other.found) return current;
  if (!current.found) return { ...other, desiredFilePath: current.desiredFilePath };

  const metadata = input.readSyncnosObject?.(current.note?.frontmatter);
  if (
    metadata?.ok !== true ||
    safeString(metadata.data?.source) !== safeString(input.conversation?.source) ||
    safeString(metadata.data?.conversationKey) !== safeString(input.conversation?.conversationKey)
  ) {
    return {
      ok: false,
      found: false,
      desiredFilePath: current.desiredFilePath,
      resolvedFilePath: '',
      error: { code: 'note_path_conflict', message: 'Obsidian destination is not owned by this SyncNos record.' },
    };
  }
  return { ...current, obsoleteFilePaths: [other.resolvedFilePath] };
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
