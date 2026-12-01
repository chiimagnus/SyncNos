import { parseArticleCommentDtos } from '@services/comments/domain/comment-dto';
import { readSiyuanContinuity } from '@platform/idb/sync-mapping-record';
import { backgroundStorage } from '@services/conversations/background/storage';
import { getImageCacheAssetsByIds } from '@services/conversations/data/image-cache-read';
import { downloadChatgptImagesForStoredConversation } from '@services/integrations/chatgpt/conversation-image-assets';
import { chatgptFileIdFromUrl } from '@services/shared/chatgpt-image-identity';
import {
  collectMarkdownImageReferences,
  replaceMarkdownImageReferences,
} from '@services/shared/markdown-image-references';
import { parseSyncnosAssetId } from '@services/shared/syncnos-asset-uri';
import { sha256Hex } from '@services/sync/shared/content-hash';
import { buildFullNoteMarkdown } from '@services/sync/shared/remote-markdown-writer';
import { normalizeSyncConversationIds } from '@services/sync/sync-conversation-ids';
import { createSyncJobId, createSyncJobLifecycle } from '@services/sync/sync-job-lifecycle';
import { createSyncJobStore } from '@services/sync/sync-job-store';
import { createSyncRunOwnership } from '@services/sync/sync-run-ownership';
import { createSiyuanClient } from './client';
import { createSiyuanDatabaseWriter, siyuanDatabaseProjection, siyuanStableId } from './database';
import { getSiyuanConfig, SiyuanError, siyuanDestination, siyuanTargetKey, type SiyuanMode } from './settings-store';

const provider = 'siyuan' as const;
const createJobError = () =>
  new SiyuanError('siyuan_sync_job_persist_failed', 'Could not save the SiYuan sync job.', true);
const SIYUAN_SYNC_KEY_ATTR = 'custom-syncnos-key';
const PRESERVED_DOC_SYSTEM_ATTRS = new Set(['bookmark', 'name', 'alias', 'memo']);

type RunInput = { conversationIds?: readonly number[]; instanceId?: string; jobId?: string };
type Client = ReturnType<typeof createSiyuanClient>;
type Document = NonNullable<Awaited<ReturnType<Client['document']>>>;

function extractPreservedDocAttrs(attrs: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(attrs).filter(([key]) => key.startsWith('custom-') || PRESERVED_DOC_SYSTEM_ATTRS.has(key)),
  );
}

function documentTitle(title: string) {
  const cleaned = Array.from(title, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || code === 0x2028 || code === 0x2029 ? ' ' : character;
  })
    .join('')
    .trim();
  const clean = Array.from(cleaned).slice(0, 512).join('').trim();
  return clean && clean !== '.' && clean !== '..' ? clean : 'SyncNos';
}

function assetExtension(blob: Blob) {
  const subtype =
    blob.type
      .toLowerCase()
      .split(';')[0]
      ?.replace(/^image\//, '') || '';
  if (subtype === 'jpeg') return 'jpg';
  if (subtype === 'svg+xml') return 'svg';
  return /^[a-z0-9]{1,10}$/.test(subtype) ? subtype : 'png';
}

export function createSiyuanSyncOrchestrator(
  deps = {
    getConfig: getSiyuanConfig,
    createClient: createSiyuanClient,
    storage: backgroundStorage,
    jobStore: createSyncJobStore(provider),
    loadImages: getImageCacheAssetsByIds,
    downloadImages: downloadChatgptImagesForStoredConversation,
  },
) {
  const ownership = createSyncRunOwnership();

  async function syncOne(
    client: Client,
    target: string,
    destination: string,
    parentId: string,
    databaseWriter: ReturnType<typeof createSiyuanDatabaseWriter>,
    mode: SiyuanMode,
    conversationId: number,
    lifecycle: ReturnType<typeof createSyncJobLifecycle>,
  ) {
    let row = await deps.storage.getSyncMappingByConversation(conversationId);
    if (!row?.conversation) throw new SiyuanError('siyuan_missing_conversation', 'Conversation not found.');
    const { source, conversationKey } = row.conversation;
    if (!source || !conversationKey)
      throw new SiyuanError('siyuan_missing_identity', 'Conversation identity is missing.');
    const id = await siyuanStableId(JSON.stringify(['syncnos-siyuan-v1', destination, source, conversationKey]));
    const baseline = readSiyuanContinuity(row.mapping);
    const previous = baseline?.target === target && baseline?.id === id ? baseline : null;
    await lifecycle.setItem(conversationId, {
      conversationTitle: row.conversation.title,
      currentStage: 'preparing_sync',
    });

    const messages = await deps.storage.getMessagesByConversationId(conversationId);
    if (!messages.length) throw new SiyuanError('siyuan_empty_conversation', 'No messages to sync.');
    let comments = undefined;
    if (row.conversation.sourceType === 'article') {
      if (row.conversation.url) {
        const attached = await deps.storage.attachOrphanArticleCommentsToConversation(
          row.conversation.url,
          conversationId,
        );
        if (attached.updated > 0) {
          row = await deps.storage.getSyncMappingByConversation(conversationId);
          if (!row || row.conversation.source !== source || row.conversation.conversationKey !== conversationKey)
            throw new SiyuanError('siyuan_missing_identity', 'Conversation identity changed during sync.', true);
        }
      }
      comments = parseArticleCommentDtos(await deps.storage.getArticleCommentsByConversationId(conversationId));
    }
    const title = documentTitle(row.conversation.title || '');
    const projection = siyuanDatabaseProjection(row.conversation);
    const databaseId = await databaseWriter.documentId(projection);
    const before = await client.document(id);
    const syncKey = `${source}:${conversationKey}`;
    if (before && !previous && before.attrs[SIYUAN_SYNC_KEY_ATTR] !== syncKey) {
      throw new SiyuanError('siyuan_document_id_unavailable', 'The document ID is not owned by this sync.');
    }
    // Keep the original placement, including user moves, when the organization preference changes.
    const inDatabase = before ? before.location.path.split('/').at(-2) === databaseId : mode === 'database';
    const database = inDatabase ? await databaseWriter.ensure(projection) : null;
    const documentParent = database?.docId ?? parentId;
    const metadata = {
      [SIYUAN_SYNC_KEY_ATTR]: syncKey,
      ...(database
        ? {}
        : {
            'custom-syncnos-source': source,
            ...Object.fromEntries(
              projection.fields.map((field) => [
                `custom-syncnos-${field.name
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, '-')
                  .replace(/-$/, '')}`,
                field.value == null
                  ? ''
                  : field.type === 'date'
                    ? new Date(Number(field.value)).toISOString()
                    : String(field.value),
              ]),
            ),
          }),
    };
    const verify = async () => {
      const current = await client.document(id);
      if (!current) throw new SiyuanError('siyuan_readback_failed', 'SiYuan did not confirm the document write.', true);
      return current;
    };
    async function syncMetadata(current: Document, preserved: Record<string, string> = {}) {
      const attrs = { ...preserved, ...metadata };
      const patch = Object.fromEntries(
        Object.entries(attrs).filter(([key, value]) => (current.attrs[key] || '') !== value),
      );
      if (!Object.keys(patch).length) return false;
      await client.post('attr/setBlockAttrs', { id, attrs: patch }, true);
      const confirmed = await verify();
      if (Object.entries(patch).some(([key, value]) => (confirmed.attrs[key] || '') !== value)) {
        throw new SiyuanError('siyuan_readback_failed', 'SiYuan did not confirm the document properties.', true);
      }
      return true;
    }
    const markdown = buildFullNoteMarkdown({
      conversation: row.conversation,
      messages,
      comments,
      commentTimeZone: 'utc',
      includeFrontmatter: false,
    });
    const references = collectMarkdownImageReferences(markdown);
    const targets = [...new Set(references.map((ref) => ref.target))];
    const fileIds = [...new Set(targets.map(chatgptFileIdFromUrl).filter(Boolean))];
    const assetIds = [...new Set(targets.map(parseSyncnosAssetId).filter((id) => id != null))];
    const cached = assetIds.length ? await deps.loadImages({ ids: assetIds, conversationId }) : new Map();
    const downloaded = fileIds.length ? await deps.downloadImages({ conversationId, fileIds, concurrency: 4 }) : [];
    const blobs = new Map<string, { blob: Blob; name: string }>();
    const slots = new Map<string, string>();
    const missing = new Set<string>();
    for (const assetTarget of targets) {
      const assetId = parseSyncnosAssetId(assetTarget);
      const fileId = chatgptFileIdFromUrl(assetTarget);
      if (assetId == null && !fileId) continue;
      const image = fileId ? downloaded[fileIds.indexOf(fileId)] : undefined;
      const blob = assetId != null ? cached.get(assetId)?.blob : image?.ok ? image.blob : null;
      if (!(blob instanceof Blob)) {
        missing.add(assetTarget);
        continue;
      }
      const hash = await sha256Hex(await blob.arrayBuffer());
      const name = `syncnos-${hash}.${assetExtension(blob)}`;
      slots.set(assetTarget, name);
      blobs.set(name, { blob, name });
    }
    const warnings = missing.size ? [{ code: 'image_missing', message: 'Some images were unavailable.' }] : [];
    const contentHash = await sha256Hex(JSON.stringify([title, markdown, [...slots]]));
    if (before && previous?.contentHash === contentHash) {
      const changed = await syncMetadata(before);
      const rowChanged = database ? await databaseWriter.syncRow(database, id, projection) : false;
      return { mode: changed || rowChanged ? 'synced' : 'no_changes', warnings };
    }

    await lifecycle.setItem(conversationId, { currentStage: 'writing_remote' });
    const paths = new Map<string, string>();
    for (const { blob, name } of blobs.values()) paths.set(name, await client.upload(blob, name));
    const body = replaceMarkdownImageReferences(markdown, references, ({ target: assetTarget }) => {
      const path = paths.get(slots.get(assetTarget) || '');
      if (path) return { target: path };
      return missing.has(assetTarget) ? { replacement: '[Image unavailable]' } : null;
    });
    if (before) {
      await client.update(id, body);
      if (before.attrs.title !== title) await client.rename(id, title);
    } else {
      await client.create(id, title, body, documentParent);
    }
    const confirmed = await verify();
    if (confirmed.attrs.title !== title)
      throw new SiyuanError('siyuan_readback_failed', 'SiYuan did not confirm the document title.');
    // Record the completed body before updating independently recoverable properties.
    await deps.storage.patchSyncMapping(conversationId, { siyuan: { target, id, contentHash } });
    await syncMetadata(confirmed, before ? extractPreservedDocAttrs(before.attrs) : {});
    if (database) await databaseWriter.syncRow(database, id, projection);
    return { mode: 'synced', warnings };
  }

  async function run(input: RunInput, accepted?: (jobId: string) => void) {
    const ids = normalizeSyncConversationIds(input.conversationIds);
    const now = Date.now();
    const jobId = input.jobId || createSyncJobId(now);
    const lifecycle = createSyncJobLifecycle({
      initialJob: {
        id: jobId,
        provider,
        instanceId: input.instanceId || '',
        status: 'running',
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
        totalCount: ids.length,
        conversationIds: [],
        okCount: 0,
        failCount: 0,
        perConversation: [],
      },
      configuredConversationIds: ids,
      persist: (job) => deps.jobStore.setJob(job),
    });
    if (!(await lifecycle.setRunStage('preparing_queue'))) throw createJobError();
    accepted?.(jobId);
    const retryConversationIds: number[] = [];
    try {
      const config = await deps.getConfig();
      const client = deps.createClient(config);
      await client.checkTarget();
      const destination = siyuanDestination(config);
      const target = await siyuanTargetKey(config);
      const databaseWriter = createSiyuanDatabaseWriter(client, destination);
      for (const conversationId of ids) {
        let result;
        try {
          const { mode, warnings } = await syncOne(
            client,
            target,
            destination,
            config.parentId,
            databaseWriter,
            config.mode,
            conversationId,
            lifecycle,
          );
          result = { ok: true, mode, warnings, error: '' };
        } catch (error) {
          if (error instanceof SiyuanError && error.retryable) retryConversationIds.push(conversationId);
          result = {
            ok: false,
            mode: 'failed',
            error: error instanceof SiyuanError ? error.message : 'SiYuan sync could not be saved locally.',
          };
        }
        await lifecycle.completeItem({ ...result, conversationId, appended: 0, at: Date.now() });
      }
    } catch (error) {
      if (error instanceof SiyuanError && error.retryable) retryConversationIds.push(...ids);
      if (!(await lifecycle.failPending(error instanceof SiyuanError ? error.message : 'SiYuan setup failed.')))
        throw createJobError();
      return { ...lifecycle.summary(), retryConversationIds };
    }
    if (!(await lifecycle.finish())) throw createJobError();
    return { ...lifecycle.summary(), retryConversationIds };
  }

  return {
    async testConnection() {
      return deps.createClient(await deps.getConfig()).checkTarget();
    },
    async listNotebooks() {
      return deps.createClient(await deps.getConfig()).listNotebooks();
    },
    async searchLocations(keyword: string) {
      return deps.createClient(await deps.getConfig()).searchLocations(keyword);
    },
    syncConversations: (input: RunInput) => ownership.startRun(() => run(input)),
    startSync: (input: RunInput) =>
      new Promise<string>((resolve, reject) => {
        void ownership.startRun(() => run(input, resolve)).catch(reject);
      }),
    isRunActive: ownership.isRunActive,
    runExclusiveMaintenance: ownership.runExclusiveMutation,
    reconcileStartupSyncJob: () => ownership.runExclusiveMutation(() => deps.jobStore.abortRunningJob()),
    getSyncStatus: async () => ({ provider, job: await deps.jobStore.getJob(), active: ownership.isRunActive() }),
    clearSyncStatus: () =>
      ownership.runExclusiveMutation(async () => {
        if (!(await deps.jobStore.setJob(null))) throw createJobError();
        return { provider, job: null, active: false };
      }),
  };
}
