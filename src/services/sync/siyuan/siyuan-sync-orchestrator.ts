import { parseArticleCommentDtos, type ArticleCommentDto } from '@services/comments/domain/comment-dto';
import { backgroundStorage as defaultBackgroundStorage } from '@services/conversations/background/storage';
import { getImageCacheAssetsByIds } from '@services/conversations/data/image-cache-read';
import { downloadChatgptImagesForStoredConversation } from '@services/integrations/chatgpt/conversation-image-assets';
import {
  buildChatgptFileCacheKey,
  chatgptFileIdFromUrl,
  hasChatgptFileScheme,
} from '@services/shared/chatgpt-image-identity';
import {
  collectMarkdownImageReferences,
  replaceMarkdownImageReferences,
} from '@services/shared/markdown-image-references';
import { isSyncnosAssetUrl, parseSyncnosAssetId } from '@services/shared/syncnos-asset-uri';
import { sha256Hex } from '@services/sync/shared/content-hash';
import { buildSyncnosObject } from '@services/sync/shared/remote-markdown-metadata';
import { buildFullNoteMarkdown } from '@services/sync/shared/remote-markdown-writer';
import { createSiyuanClient, type SiyuanClient } from '@services/sync/siyuan/siyuan-kernel-client';
import {
  getSiyuanConnectionConfig,
  getSiyuanSaveLocation,
  type SiyuanSaveLocation,
} from '@services/sync/siyuan/settings-store';
import { normalizeSyncConversationIds } from '@services/sync/sync-conversation-ids';
import { createSyncJobId, createSyncJobLifecycle } from '@services/sync/sync-job-lifecycle';
import { createSyncJobStore } from '@services/sync/sync-job-store';
import { createSyncRunOwnership } from '@services/sync/sync-run-ownership';
import type { SyncPerConversationResult } from '@services/sync/models';

const SYNC_PROVIDER = 'siyuan';
export const SIYUAN_SYNC_KEY_ATTR = 'custom-syncnos-key';
const SIYUAN_ASSET_DIR = 'assets/syncnos';
const ATTR_RETRY_DELAYS_MS = [0, 300, 1000];
const PRESERVED_DOC_SYSTEM_ATTRS = new Set(['bookmark', 'name', 'alias', 'memo']);

const siyuanSyncJobStore = createSyncJobStore(SYNC_PROVIDER);
const siyuanSyncOwnership = createSyncRunOwnership();
// SiYuan indexes attributes asynchronously; remember documents created in this session so an
// immediate re-sync updates them instead of creating duplicates before the SQL index catches up.
const recentDocIdByKey = new Map<string, string>();

function safeString(value: unknown) {
  return String(value == null ? '' : value).trim();
}

function sleep(ms: number) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  const message = safeString((error as any)?.message);
  return message || fallback;
}

function buildJobPersistenceError() {
  return Object.assign(new Error('siyuan sync job persistence failed'), { code: 'siyuan_sync_job_persist_failed' });
}

export function stripLeadingFrontmatter(markdown: string) {
  const text = String(markdown || '');
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---\n', 4);
  if (end < 0) return text;
  return text.slice(end + 5).replace(/^\n+/, '');
}

export function buildSiyuanDocTitle(conversation: any) {
  const title = safeString(conversation?.title)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\//g, '／')
    .trim();
  return (title || 'Untitled').slice(0, 120);
}

export function buildSiyuanSyncKey(conversation: any) {
  const source = safeString(conversation?.source);
  const conversationKey = safeString(conversation?.conversationKey);
  if (!source || !conversationKey) throw new Error('missing source or conversationKey');
  return `${source}:${conversationKey}`;
}

function normalizeImageExt(raw: unknown) {
  const text = safeString(raw).toLowerCase();
  if (!text) return 'png';
  if (text === 'jpeg') return 'jpg';
  if (text === 'svg+xml') return 'svg';
  if (text === 'x-icon' || text === 'vnd.microsoft.icon') return 'ico';
  return /^[a-z0-9]+$/.test(text) ? text : 'png';
}

function imageExtFromContentType(contentType: unknown) {
  const type = safeString(contentType).toLowerCase();
  return type.startsWith('image/') ? normalizeImageExt(type.slice('image/'.length)) : 'png';
}

async function materializeMarkdownAssetsForSiyuan({
  client,
  conversationId,
  assetBaseName,
  markdown,
}: {
  client: SiyuanClient;
  conversationId: number;
  assetBaseName: string;
  markdown: string;
}): Promise<string> {
  const references = collectMarkdownImageReferences(markdown).filter(
    (reference) => isSyncnosAssetUrl(reference.target) || hasChatgptFileScheme(reference.target),
  );
  if (!references.length) return markdown;

  const assetIds: number[] = [];
  const chatgptFileIds: string[] = [];
  const keys: string[] = [];
  for (const reference of references) {
    const assetId = parseSyncnosAssetId(reference.target);
    if (isSyncnosAssetUrl(reference.target)) {
      if (assetId == null) throw new Error('invalid SyncNos asset target');
      if (!assetIds.includes(assetId)) assetIds.push(assetId);
      if (!keys.includes(`asset:${assetId}`)) keys.push(`asset:${assetId}`);
      continue;
    }
    const fileId = chatgptFileIdFromUrl(reference.target);
    if (!fileId) continue;
    if (!chatgptFileIds.includes(fileId)) chatgptFileIds.push(fileId);
    if (!keys.includes(`chatgpt:${fileId}`)) keys.push(`chatgpt:${fileId}`);
  }

  const assetsById = assetIds.length ? await getImageCacheAssetsByIds({ ids: assetIds, conversationId }) : new Map();
  for (const assetId of assetIds) {
    const asset = assetsById.get(assetId);
    if (!asset || !(asset.blob instanceof Blob)) throw new Error(`missing local asset blob: ${assetId}`);
  }
  const chatgptImages = chatgptFileIds.length
    ? await downloadChatgptImagesForStoredConversation({ conversationId, fileIds: chatgptFileIds, concurrency: 4 })
    : [];

  const replacementByTarget = new Map<string, string>();
  const upload = async (key: string, sourceTarget: string, blob: Blob, ext: string) => {
    const filename = `${assetBaseName}-${keys.indexOf(key) + 1}.${ext}`;
    const res = await client.putFile(`/data/${SIYUAN_ASSET_DIR}/${filename}`, blob, filename);
    if (!res.ok) throw new Error(res.error.message || 'attachment upload failed');
    replacementByTarget.set(sourceTarget, `${SIYUAN_ASSET_DIR}/${filename}`);
  };

  for (const assetId of assetIds) {
    const asset = assetsById.get(assetId)!;
    const ext = imageExtFromContentType(asset.contentType || asset.blob.type);
    await upload(`asset:${assetId}`, `syncnos-asset://${assetId}`, asset.blob, ext);
  }
  for (const [index, fileId] of chatgptFileIds.entries()) {
    const image = chatgptImages[index];
    if (!image?.ok) continue;
    try {
      await upload(
        `chatgpt:${fileId}`,
        buildChatgptFileCacheKey(fileId),
        image.blob,
        imageExtFromContentType(image.contentType),
      );
    } catch (_error) {
      // Remote ChatGPT images are optional for text sync; leave a placeholder below.
    }
  }

  return replaceMarkdownImageReferences(markdown, references, (reference) => {
    const target = replacementByTarget.get(reference.target);
    if (target) return { target };
    if (hasChatgptFileScheme(reference.target)) return { replacement: '[Image unavailable]' };
    return null;
  });
}

async function buildClient(): Promise<
  { ok: true; client: SiyuanClient } | { ok: false; error: { code: string; message: string } }
> {
  const conn = await getSiyuanConnectionConfig();
  const client = createSiyuanClient(conn);
  if (!client.ok) return { ok: false, error: client.error };
  return { ok: true, client };
}

async function resolveParentHPath(client: SiyuanClient, location: SiyuanSaveLocation) {
  if (location.parentPath === '/') return '';
  const res = await client.getHPathByPath(location.notebookId, location.parentPath);
  if (!res.ok) throw new Error(`SiYuan save location is unavailable: ${res.error.message}`);
  const hPath = safeString(res.data);
  if (!hPath.startsWith('/')) throw new Error('SiYuan save location is unavailable.');
  return hPath.replace(/\/+$/, '');
}

function extractPreservedDocAttrs(attrs: Record<string, string> | null | undefined): Record<string, string> {
  if (!attrs || typeof attrs !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value !== 'string' || !value) continue;
    if (key.startsWith('custom-') || PRESERVED_DOC_SYSTEM_ATTRS.has(key)) out[key] = value;
  }
  return out;
}

async function setSyncAttrs(client: SiyuanClient, docId: string, attrs: Record<string, string>) {
  let lastMessage = 'set attributes failed';
  for (const delay of ATTR_RETRY_DELAYS_MS) {
    await sleep(delay);
    const res = await client.setBlockAttrs(docId, attrs);
    if (res.ok) return;
    lastMessage = res.error.message || lastMessage;
  }
  throw new Error(lastMessage);
}

async function resolveExistingDoc(
  client: SiyuanClient,
  syncKey: string,
): Promise<{ docId: string; preservedAttrs: Record<string, string> }> {
  const res = await client.findDocIdByAttr(SIYUAN_SYNC_KEY_ATTR, syncKey);
  if (!res.ok) throw new Error(res.error.message || 'SiYuan query failed');
  const sqlDocId = safeString(res.data);
  if (sqlDocId) {
    recentDocIdByKey.set(syncKey, sqlDocId);
    const attrsRes = await client.getBlockAttrs(sqlDocId);
    return { docId: sqlDocId, preservedAttrs: attrsRes.ok ? extractPreservedDocAttrs(attrsRes.data) : {} };
  }

  const cachedDocId = recentDocIdByKey.get(syncKey);
  if (!cachedDocId) return { docId: '', preservedAttrs: {} };

  const attrsRes = await client.getBlockAttrs(cachedDocId);
  if (attrsRes.ok && attrsRes.data && safeString(attrsRes.data.id || cachedDocId)) {
    return { docId: cachedDocId, preservedAttrs: extractPreservedDocAttrs(attrsRes.data) };
  }
  recentDocIdByKey.delete(syncKey);
  return { docId: '', preservedAttrs: {} };
}

async function syncOneConversation({
  conversationId,
  onConversationLoaded,
}: {
  conversationId: number;
  onConversationLoaded: (conversation: any) => Promise<void>;
}): Promise<SyncPerConversationResult> {
  const failed = (title: string, error: string, mode = 'failed'): SyncPerConversationResult => ({
    conversationId,
    conversationTitle: title,
    ok: false,
    mode,
    appended: 0,
    error,
    at: Date.now(),
  });

  let convo: any = await defaultBackgroundStorage.getConversationById(conversationId);
  if (!convo) return failed('', 'conversation not found');
  await onConversationLoaded(convo);
  const title = safeString(convo.title);

  const messages = await defaultBackgroundStorage.getMessagesByConversationId(conversationId);
  if (!Array.isArray(messages) || !messages.length) return failed(title, 'No messages to sync.', 'empty');

  let comments: ArticleCommentDto[] = [];
  if (safeString(convo.sourceType) === 'article') {
    const canonicalUrl = safeString(convo.url);
    if (canonicalUrl) {
      const attached = await defaultBackgroundStorage.attachOrphanArticleCommentsToConversation(
        canonicalUrl,
        conversationId,
      );
      if (Number(attached?.updated) > 0) {
        convo = await defaultBackgroundStorage.getConversationById(conversationId);
        if (!convo) throw new Error('conversation not found after comment attach');
      }
    }
    comments = parseArticleCommentDtos(
      await defaultBackgroundStorage.getArticleCommentsByConversationId(conversationId),
    );
  }

  const location = await getSiyuanSaveLocation();
  if (!location) return failed(title, 'SiYuan save location is not configured.');

  const clientRes = await buildClient();
  if (!clientRes.ok) return failed(title, clientRes.error.message || 'client error');
  const client = clientRes.client;

  const syncKey = buildSiyuanSyncKey(convo);
  const syncedAt = Date.now();
  const rawMarkdown = buildFullNoteMarkdown({
    conversation: convo,
    messages,
    syncnosObject: buildSyncnosObject({ conversation: convo, lastSyncedAt: syncedAt }),
    comments,
  });
  const assetBaseName = `syncnos-${(await sha256Hex(syncKey)).slice(0, 16)}`;
  const markdown = await materializeMarkdownAssetsForSiyuan({
    client,
    conversationId,
    assetBaseName,
    markdown: stripLeadingFrontmatter(rawMarkdown),
  });

  const existing = await resolveExistingDoc(client, syncKey);
  let docId = existing.docId;
  let mode = 'updated';
  if (docId) {
    const updated = await client.updateDocMarkdown(docId, markdown);
    if (!updated.ok) {
      recentDocIdByKey.delete(syncKey);
      return failed(title, updated.error.message || 'update failed');
    }
  } else {
    const parentHPath = await resolveParentHPath(client, location);
    const created = await client.createDocWithMd(
      location.notebookId,
      `${parentHPath}/${buildSiyuanDocTitle(convo)}`,
      markdown,
    );
    if (!created.ok || !safeString(created.data)) {
      return failed(title, (!created.ok && created.error.message) || 'create document failed');
    }
    docId = safeString(created.data);
    recentDocIdByKey.set(syncKey, docId);
    mode = 'created';
  }

  try {
    await setSyncAttrs(client, docId, {
      ...existing.preservedAttrs,
      [SIYUAN_SYNC_KEY_ATTR]: syncKey,
      'custom-syncnos-source': safeString(convo.source),
      'custom-syncnos-url': safeString(convo.url),
      'custom-syncnos-synced-at': new Date(syncedAt).toISOString(),
    });
  } catch (error) {
    return {
      ...failed(title, `Document ${docId} was written but tagging failed: ${errorMessage(error, 'unknown error')}`),
      mode: 'attrs_failed',
      appended: messages.length,
    };
  }

  return {
    conversationId,
    conversationTitle: title,
    ok: true,
    mode,
    appended: messages.length,
    error: '',
    at: Date.now(),
  };
}

async function testConnection({ instanceId }: { instanceId?: string } = {}) {
  const safeInstanceId = safeString(instanceId);
  const clientRes = await buildClient();
  if (!clientRes.ok) {
    return { ok: false, error: clientRes.error, message: clientRes.error.message, instanceId: safeInstanceId };
  }
  const res = await clientRes.client.listNotebooks();
  if (!res.ok) {
    return {
      ok: false,
      error: res.error,
      message: res.error.message || 'connection failed',
      instanceId: safeInstanceId,
    };
  }
  return {
    ok: true,
    data: { notebooks: res.data.filter((notebook) => !notebook.closed).length },
    message: 'connected',
    instanceId: safeInstanceId,
  };
}

async function searchDocs({ keyword }: { keyword?: unknown } = {}) {
  const clientRes = await buildClient();
  if (!clientRes.ok) throw Object.assign(new Error(clientRes.error.message), { code: clientRes.error.code });
  const res = await clientRes.client.searchDocs(safeString(keyword));
  if (!res.ok) throw Object.assign(new Error(res.error.message || 'search failed'), { code: res.error.code });
  return { items: res.data.slice(0, 50) };
}

async function getSyncStatus() {
  return { provider: SYNC_PROVIDER, job: await siyuanSyncJobStore.getJob() };
}

function clearSyncStatus() {
  return siyuanSyncOwnership.runExclusiveMutation(async () => {
    if (!(await siyuanSyncJobStore.setJob(null))) throw buildJobPersistenceError();
    return { provider: SYNC_PROVIDER, job: null };
  });
}

function reconcileStartupSyncJob() {
  return siyuanSyncOwnership.runExclusiveMutation(() => siyuanSyncJobStore.abortRunningJob());
}

export function resetSiyuanSessionDocCacheForTest() {
  recentDocIdByKey.clear();
}

async function runSyncConversations({
  conversationIds,
  instanceId,
  jobId,
}: {
  conversationIds?: unknown[];
  instanceId?: string;
  jobId?: string;
} = {}) {
  const ids = normalizeSyncConversationIds(conversationIds);
  const safeInstanceId = safeString(instanceId);
  if (!ids.length) {
    return {
      provider: SYNC_PROVIDER,
      okCount: 0,
      failCount: 0,
      failures: [],
      results: [],
      instanceId: safeInstanceId,
    };
  }

  const startedAt = Date.now();
  const lifecycle = createSyncJobLifecycle({
    initialJob: {
      id: safeString(jobId) || createSyncJobId(startedAt),
      provider: SYNC_PROVIDER,
      instanceId: safeInstanceId,
      status: 'running',
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      totalCount: ids.length,
      conversationIds: [],
      currentStage: 'preparing_queue',
      okCount: 0,
      failCount: 0,
      perConversation: [],
    },
    configuredConversationIds: ids,
    persist: (job) => siyuanSyncJobStore.setJob(job),
  });

  if (!(await lifecycle.setRunStage('preparing_queue'))) throw buildJobPersistenceError();

  for (const conversationId of ids) {
    let row: SyncPerConversationResult;
    try {
      row = await syncOneConversation({
        conversationId,
        onConversationLoaded: async (conversation) => {
          await lifecycle.setItem(conversationId, {
            conversationTitle: safeString(conversation?.title),
            currentStage: 'preparing_sync',
          });
        },
      });
    } catch (error) {
      row = {
        conversationId,
        conversationTitle: lifecycle.titleFor(conversationId),
        ok: false,
        mode: 'failed',
        appended: 0,
        error: errorMessage(error, 'sync failed'),
        at: Date.now(),
      };
    }
    await lifecycle.completeItem(row);
  }

  await lifecycle.finish();
  return lifecycle.summary();
}

function syncConversations(input: Parameters<typeof runSyncConversations>[0] = {}) {
  return siyuanSyncOwnership.startRun(() => runSyncConversations(input));
}

const isRunActive = () => siyuanSyncOwnership.isRunActive();

export {
  testConnection,
  searchDocs,
  getSyncStatus,
  clearSyncStatus,
  syncConversations,
  isRunActive,
  reconcileStartupSyncJob,
};
