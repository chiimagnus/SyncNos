import {
  CHATGPT_DOM_HISTORY_VERSION,
  type ChatgptApiCheckpoint,
  type Conversation,
  type ConversationMessage,
} from '@services/conversations/domain/models';
import {
  normalizeCanonicalVideoChapters,
  normalizeCanonicalVideoTranscriptCues,
} from '@services/conversations/domain/video-content';
import {
  hasReusableImageCachePayload,
  reusableImageCacheByteSize,
} from '@services/conversations/data/image-cache-record';
import { buildCanonicalWebArticleIdentity, WEB_ARTICLE_SOURCE } from '@services/conversations/domain/article-identity';
import {
  RECOVERED_CONVERSATION_SOURCE,
  recoveredConversationRecord,
} from '@services/conversations/domain/orphaned-messages';
import { canonicalChatIdentityFromUrl, canonicalChatUrlFromUrl } from '@services/conversations/domain/chat-identity';
import { normalizeNotionId } from '@services/shared/notion-id';
import { normalizeText } from '@services/shared/normalize';
import {
  collectMarkdownImageReferences,
  replaceMarkdownImageReferences,
} from '@services/shared/markdown-image-references';
import { canonicalizeArticleUrl, normalizeHttpUrl } from '@services/url-cleaning/http-url';
import { canonicalizeVideoUrl, detectSupportedVideoPagePlatform } from '@services/url-cleaning/video-url';
import {
  LIST_SITE_KEY_ALL,
  LIST_SOURCE_KEY_ALL,
  normalizeConversationListQuery,
  type ConversationListQueryInput,
} from '@services/conversations/domain/list-query';
import type {
  ConversationListCursor,
  ConversationListFacets,
  ConversationListOpenTarget,
  ConversationListPage,
  ConversationListSummary,
} from '@services/conversations/domain/list-pagination';
import {
  buildGithubCleanupOutboxRecord,
  GITHUB_CLEANUP_OUTBOX_STORE,
} from '@platform/idb/github-cleanup-outbox-record';
import {
  normalizeConversationListRecord,
  normalizeConversationListStoredSourceKey,
} from '@platform/idb/conversation-list-record';
import { openDb } from '@platform/idb/schema';
import {
  DATA_REVISION_RECORD_KEY,
  DATA_REVISION_STORE_BY_SCOPE,
  normalizeDataRevisionRecord,
} from '@platform/idb/data-revision-record';
import {
  areSyncMappingsBusinessEquivalent,
  mergeSyncMappingForIdentityMove,
  mergeSyncMappingPatch,
  readGithubContinuity,
} from '@platform/idb/sync-mapping-record';
import { computeArticleCommentThreadCount } from '@services/comments/domain/comment-metrics';
import { runTrackedTransaction } from '@services/data-revisions/transaction';
import { isGithubManagedPathOwnedByConversation } from '@services/sync/github/github-managed-path-ownership';

let conversationListStatsCacheKey: string | null = null;
let conversationListStatsCacheValue: { summary: ConversationListSummary; facets: ConversationListFacets } | null = null;

export type ConversationSearchInput = {
  query: string;
  sourceKey?: string;
  siteKey?: string;
  after?: number | null;
  before?: number | null;
  limit?: number;
};

type ConversationSearchHit = {
  field: 'title' | 'url' | 'source' | 'message';
  snippet: string;
  messageId?: number;
  messageKey?: string;
  sequence?: number;
};

export type ConversationSearchResult = {
  conversation: {
    id: number;
    source: string;
    conversationKey: string;
    sourceType?: string;
    title?: string;
    url?: string;
    lastActivityAt: number;
  };
  hit: ConversationSearchHit;
};

const CONVERSATION_SEARCH_DEFAULT_LIMIT = 20;
const CONVERSATION_SEARCH_MAX_LIMIT = 100;
const CONVERSATION_SEARCH_SNIPPET_MAX_CHARS = 240;

export function __resetConversationStorageStateForTests(): void {
  conversationListStatsCacheKey = null;
  conversationListStatsCacheValue = null;
}

function tx(
  db: IDBDatabase,
  storeNames: string[],
  mode: IDBTransactionMode,
): { t: IDBTransaction; stores: Record<string, IDBObjectStore> } {
  const t = db.transaction(storeNames, mode);
  const stores: Record<string, IDBObjectStore> = {};
  for (const name of storeNames) stores[name] = t.objectStore(name);
  return { t, stores };
}

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB request failed'));
  });
}

function txDone(t: IDBTransaction): Promise<true> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve(true);
    t.onerror = () => reject(t.error || new Error('transaction failed'));
    t.onabort = () => reject(t.error || new Error('transaction aborted'));
  });
}

function withOptionalId<T extends Record<string, any>>(existingId: unknown, payload: T): T & { id?: number } {
  const id = Number(existingId);
  if (Number.isFinite(id) && id > 0) return { id, ...payload };
  return { ...payload };
}

function safeString(value: unknown): string {
  return String(value || '').trim();
}

function normalizeStoredActivityTimestamp(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseRequestedActivityTimestamp(
  value: unknown,
  allowZero: boolean,
  fieldName: 'lastActivityAt' | 'activityAt' = 'lastActivityAt',
): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw new Error(`invalid ${fieldName}`);
  return n;
}

function storedValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => storedValueEqual(value, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    if (leftKeys[index] !== rightKeys[index]) return false;
    const key = leftKeys[index];
    if (!storedValueEqual(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function conversationRecordsEquivalent(left: unknown, right: unknown): boolean {
  const leftRecord = { ...((left && typeof left === 'object' ? left : {}) as Record<string, unknown>) };
  const rightRecord = { ...((right && typeof right === 'object' ? right : {}) as Record<string, unknown>) };
  delete leftRecord.id;
  delete rightRecord.id;
  return storedValueEqual(leftRecord, rightRecord);
}

function conversationSemanticContentChanged(existing: any, next: any): boolean {
  if (!existing) return true;
  const sourceType = safeString(next?.sourceType || existing?.sourceType).toLowerCase();
  const project = (record: any) => {
    if (sourceType === 'article') {
      return {
        title: safeString(record?.title),
        author: safeString(record?.author),
        publishedAt: safeString(record?.publishedAt),
      };
    }
    if (sourceType === 'video') {
      return {
        title: safeString(record?.title),
        author: safeString(record?.author),
        durationSeconds: record?.durationSeconds == null ? null : Number(record.durationSeconds),
        videoDescription: safeString(record?.videoDescription),
      };
    }
    return null;
  };
  if (sourceType === 'chat') return false;
  return !storedValueEqual(project(existing), project(next));
}

type ResolvedMessageTimestamp = { present: false } | { present: true; value: unknown };

function resolveMessageTimestamp(
  existing: Record<string, unknown> | null | undefined,
  incoming: unknown,
  preserveExisting: boolean,
): ResolvedMessageTimestamp {
  const hasExistingTimestamp = !!existing && Object.prototype.hasOwnProperty.call(existing, 'updatedAt');
  if (preserveExisting && existing) {
    return hasExistingTimestamp ? { present: true, value: existing.updatedAt } : { present: false };
  }
  if (typeof incoming === 'number' && Number.isFinite(incoming)) return { present: true, value: incoming };
  if (existing) return hasExistingTimestamp ? { present: true, value: existing.updatedAt } : { present: false };
  return { present: true, value: Date.now() };
}

// Only extend a known message when the body matches and every existing image
// is still represented. Never replace a richer or differently edited snapshot.
function enrichPreservedMessageImages(existing: string, incoming: string): string {
  const existingImages = collectMarkdownImageReferences(existing);
  const incomingImages = collectMarkdownImageReferences(incoming);
  if (!incomingImages.length) return existing;
  const incomingTargets = new Set(incomingImages.map((reference) => reference.target));
  if (existingImages.some((reference) => !incomingTargets.has(reference.target))) return existing;
  const body = (markdown: string, references: ReturnType<typeof collectMarkdownImageReferences>) =>
    normalizeText(replaceMarkdownImageReferences(markdown, references, () => ({ replacement: '' })));
  if (body(existing, existingImages) !== body(incoming, incomingImages)) return existing;
  const existingTargets = new Set(existingImages.map((reference) => reference.target));
  const added: string[] = [];
  for (const reference of incomingImages) {
    if (existingTargets.has(reference.target)) continue;
    existingTargets.add(reference.target);
    added.push(reference.full);
  }
  return added.length ? [existing.trimEnd(), added.join('\n')].filter(Boolean).join('\n\n') : existing;
}

function resolveMessageContentMerge(
  existing: any,
  message: any,
): {
  contentMarkdown: string;
  preserveExistingTimestamp: boolean;
} {
  const policy = message?.captureMergePolicy;
  const incomingMarkdown = String(message?.contentMarkdown ?? '');
  const existingMarkdown = String(existing?.contentMarkdown ?? '');
  const preserveExistingContent =
    policy === 'preserve-existing-content' || policy === 'preserve-existing-content-with-images';
  const preserveExistingMarkdown =
    !!existing && (preserveExistingContent || policy === 'preserve-existing-markdown') && !!existingMarkdown.trim();
  return {
    contentMarkdown: preserveExistingMarkdown
      ? policy === 'preserve-existing-content-with-images' && existing.role === message.role
        ? enrichPreservedMessageImages(existingMarkdown, incomingMarkdown)
        : existingMarkdown
      : incomingMarkdown,
    preserveExistingTimestamp: preserveExistingContent && !!existing,
  };
}

function messageRecordsEquivalent(left: unknown, right: unknown): boolean {
  const leftRecord = { ...((left && typeof left === 'object' ? left : {}) as Record<string, unknown>) };
  const rightRecord = { ...((right && typeof right === 'object' ? right : {}) as Record<string, unknown>) };
  delete leftRecord.id;
  delete rightRecord.id;
  return storedValueEqual(leftRecord, rightRecord);
}

function messageSemanticContentEquivalent(left: unknown, right: unknown): boolean {
  const project = (value: unknown) => {
    const record = { ...((value && typeof value === 'object' ? value : {}) as Record<string, unknown>) };
    delete record.id;
    delete record.conversationId;
    delete record.messageKey;
    delete record.sequence;
    delete record.updatedAt;
    return record;
  };
  return storedValueEqual(project(left), project(right));
}

function preserveEquivalentMessageTimestamp(existing: any, record: any): any {
  if (!existing || !record || !messageSemanticContentEquivalent(existing, record)) return record;
  const next = { ...record };
  if (Object.prototype.hasOwnProperty.call(existing, 'updatedAt')) next.updatedAt = existing.updatedAt;
  else delete next.updatedAt;
  return next;
}

function buildConversationMessageRecord(input: {
  conversationId: number;
  message: any;
  existing?: any;
  contentMarkdown: string;
  authorName: string;
  sequence: number;
  timestamp: ResolvedMessageTimestamp;
}) {
  const { conversationId, message, existing, contentMarkdown, authorName, sequence, timestamp } = input;
  const messageKey = String(message?.messageKey || '');
  const baseRecord: Record<string, unknown> = {
    conversationId,
    messageKey,
    role: message?.role || 'assistant',
    authorName: authorName || (existing ? existing.authorName || '' : ''),
    contentMarkdown,
    sequence,
    ...(timestamp.present ? { updatedAt: timestamp.value } : null),
  };

  if (messageKey === 'video_transcript') {
    const hasIncomingTranscriptCues =
      Object.prototype.hasOwnProperty.call(message, 'transcriptCues') && message.transcriptCues !== undefined;
    if (hasIncomingTranscriptCues) {
      baseRecord.transcriptCues = normalizeCanonicalVideoTranscriptCues(message.transcriptCues);
    } else if (existing) {
      baseRecord.contentMarkdown = String(existing.contentMarkdown || '');
      if (Object.prototype.hasOwnProperty.call(existing, 'transcriptCues')) {
        baseRecord.transcriptCues = normalizeCanonicalVideoTranscriptCues(existing.transcriptCues);
      }
    }
    if (Object.prototype.hasOwnProperty.call(message, 'videoChapters') && message.videoChapters !== undefined) {
      baseRecord.videoChapters = normalizeCanonicalVideoChapters(message.videoChapters);
    } else if (existing && Object.prototype.hasOwnProperty.call(existing, 'videoChapters')) {
      baseRecord.videoChapters = normalizeCanonicalVideoChapters(existing.videoChapters);
    }
  }

  return withOptionalId(existing && existing.id, baseRecord);
}

function buildResolvedConversationMessageRecord(input: {
  conversationId: number;
  message: any;
  existing?: any;
  sequence: number;
}) {
  const { conversationId, message, existing, sequence } = input;
  const merge = resolveMessageContentMerge(existing, message);
  const incomingAuthorName =
    message?.authorName && String(message.authorName).trim() ? String(message.authorName).trim() : '';
  const timestamp = resolveMessageTimestamp(existing, message?.updatedAt, merge.preserveExistingTimestamp);
  const record = buildConversationMessageRecord({
    conversationId,
    message,
    existing,
    contentMarkdown: merge.contentMarkdown,
    authorName: incomingAuthorName,
    sequence,
    timestamp,
  });
  return message?.captureMergePolicy === 'preserve-existing-markdown'
    ? record
    : preserveEquivalentMessageTimestamp(existing, record);
}

function normalizeListKey(value: unknown, fallback: string): string {
  const text = safeString(value).toLowerCase();
  return text || fallback;
}

function toComparableCursor(cursor: ConversationListCursor | null | undefined): ConversationListCursor | null {
  if (!cursor) return null;
  const lastActivityAt = Number(cursor.lastActivityAt);
  const id = Number(cursor.id);
  if (!Number.isFinite(lastActivityAt) || !Number.isFinite(id) || id <= 0) return null;
  return { lastActivityAt, id };
}

function invalidateConversationListStatsCache(): void {
  conversationListStatsCacheKey = null;
  conversationListStatsCacheValue = null;
}

function sortFacetItems(items: Array<{ key: string; label: string; count: number }>): Array<{
  key: string;
  label: string;
  count: number;
}> {
  return items.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return String(a.label || '').localeCompare(String(b.label || ''));
  });
}

async function findExistingConversationForPayload(
  conversationsStore: IDBObjectStore,
  payload: any,
): Promise<any | null> {
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'id')) {
    const explicitId = Number(payload.id);
    if (!Number.isSafeInteger(explicitId) || explicitId <= 0) throw new Error('invalid conversation id');
    const explicit = await reqToPromise<any>(conversationsStore.get(explicitId));
    if (!explicit) throw new Error('conversation not found');
    return explicit;
  }

  const source = safeString(payload?.source);
  const isArticle = safeString(payload?.sourceType).toLowerCase() === 'article';
  let conversationKey = safeString(payload?.conversationKey);
  if (!source) return null;

  if (isArticle && source.toLowerCase() === WEB_ARTICLE_SOURCE) {
    const identity = buildCanonicalWebArticleIdentity(payload?.url);
    conversationKey = identity?.conversationKey || '';
  }

  if (!conversationKey) return null;
  const idx = conversationsStore.index('by_source_conversationKey');
  const existing: any = await reqToPromise(idx.get([source, conversationKey]) as any);
  return existing || null;
}

async function findCanonicalChatConversationCandidates(
  conversationsStore: IDBObjectStore,
  payload: any,
  identity: string,
  firstOnly = false,
): Promise<any[]> {
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'id')) return [];
  if (safeString(payload?.sourceType).toLowerCase() !== 'chat') return [];

  const source = safeString(payload?.source);
  if (!source || !identity) return [];

  const listSourceKey = normalizeConversationListStoredSourceKey(source);
  const index = conversationsStore.index('by_listSourceKey_lastActivityAt_id');
  const range = globalThis.IDBKeyRange.bound(
    [listSourceKey, -Infinity, -Infinity] as any,
    [listSourceKey, Infinity, Infinity] as any,
  );
  if (firstOnly) {
    const match = await new Promise<any | null>((resolve, reject) => {
      const request = index.openCursor(range, 'prev');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(null);
        if (canonicalChatIdentityFromUrl(cursor.value?.source, cursor.value?.url) === identity) {
          return resolve(cursor.value);
        }
        cursor.continue();
      };
      request.onerror = () => reject(request.error || new Error('conversation cursor failed'));
    });
    return match ? [match] : [];
  }

  const rows = (await reqToPromise(index.getAll(range) as any)) as any[];
  const currentKey = safeString(payload?.conversationKey);

  return (Array.isArray(rows) ? rows : [])
    .filter((row) => canonicalChatIdentityFromUrl(row?.source, row?.url) === identity)
    .sort((left, right) => {
      const leftExact = currentKey && safeString(left?.conversationKey) === currentKey ? 1 : 0;
      const rightExact = currentKey && safeString(right?.conversationKey) === currentKey ? 1 : 0;
      if (leftExact !== rightExact) return rightExact - leftExact;
      const activity =
        normalizeStoredActivityTimestamp(right?.lastActivityAt) -
        normalizeStoredActivityTimestamp(left?.lastActivityAt);
      if (activity) return activity;
      return Number(right?.id || 0) - Number(left?.id || 0);
    });
}

function pickMaxFiniteNumber(...values: unknown[]): number | null {
  let max: number | null = null;
  for (const value of values) {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue)) continue;
    if (max == null || numberValue > max) max = numberValue;
  }
  return max;
}

function mergeStringFallback(preferred: unknown, fallback: unknown): string {
  const a = safeString(preferred);
  if (a) return a;
  return safeString(fallback);
}

function mergeWarningFlags(preferred: unknown, fallback: unknown): string[] {
  const a = Array.isArray(preferred) ? preferred : [];
  const b = Array.isArray(fallback) ? fallback : [];
  const out: string[] = [];
  for (const item of [...a, ...b]) {
    const text = safeString(item);
    if (!text) continue;
    if (out.includes(text)) continue;
    out.push(text);
  }
  return out;
}

function readOwnedGithubCleanupSnapshot(
  mapping: unknown,
  conversation: unknown,
): { remoteKey: string; paths: string[] } | null {
  const continuity = readGithubContinuity(mapping);
  const remoteKey = safeString(continuity.githubRemoteKey);
  const managedFiles =
    continuity.githubManagedFiles && typeof continuity.githubManagedFiles === 'object'
      ? (continuity.githubManagedFiles as Record<string, any>)
      : {};
  if (!remoteKey || !conversation) return null;
  const paths = Object.entries(managedFiles)
    .filter(([path, metadata]) =>
      isGithubManagedPathOwnedByConversation(path, metadata?.kind, conversation, continuity.githubOutputDirectories),
    )
    .map(([path]) => path);
  return paths.length ? { remoteKey, paths } : null;
}

async function enqueueGithubCleanupSnapshot(
  outboxStore: IDBObjectStore,
  snapshot: { remoteKey: string; paths: string[] } | null,
  input: { reason: 'delete' | 'identity_move'; createdAt: number; replacementConversationId?: number },
): Promise<void> {
  if (!snapshot) return;
  await reqToPromise(
    outboxStore.add(
      buildGithubCleanupOutboxRecord({
        remoteKey: snapshot.remoteKey,
        paths: snapshot.paths,
        reason: input.reason,
        createdAt: input.createdAt,
        ...(input.reason === 'identity_move' ? { replacementConversationId: input.replacementConversationId } : {}),
      }),
    ),
  );
}

async function migrateArticleCommentsForIdentityRewrite(
  commentsStore: IDBObjectStore,
  input: { conversationId: number; fromCanonicalUrl: string; toCanonicalUrl: string; updatedAt: number },
): Promise<number> {
  if (!input.fromCanonicalUrl || !input.toCanonicalUrl || input.fromCanonicalUrl === input.toCanonicalUrl) return 0;
  const index = commentsStore.index('by_canonicalUrl_createdAt');
  const range = globalThis.IDBKeyRange.bound(
    [input.fromCanonicalUrl, -Infinity] as any,
    [input.fromCanonicalUrl, Infinity] as any,
  );
  const rows = (await reqToPromise(index.getAll(range) as any)) as any[];
  let updated = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const currentConversationId = Number(row.conversationId);
    const isOrphan =
      row.conversationId == null || !Number.isFinite(currentConversationId) || currentConversationId <= 0;
    if (!isOrphan && currentConversationId !== input.conversationId) continue;
    await reqToPromise(commentsStore.put({ ...row, canonicalUrl: input.toCanonicalUrl, updatedAt: input.updatedAt }));
    updated += 1;
  }
  return updated;
}

async function migrateSyncMappingKey(
  syncMappingsStore: IDBObjectStore,
  outboxStore: IDBObjectStore,
  input: {
    legacySource: unknown;
    legacyConversationKey: unknown;
    nextSource: unknown;
    nextConversationKey: unknown;
    fallbackNotionPageId?: unknown;
    legacyConversation?: unknown;
    replacementConversationId?: number;
    createdAt: number;
  },
): Promise<{ syncMappingChanged: boolean }> {
  const legacySource = safeString(input.legacySource);
  const legacyConversationKey = safeString(input.legacyConversationKey);
  const nextSource = safeString(input.nextSource);
  const nextConversationKey = safeString(input.nextConversationKey);
  const fallbackNotionPageId = safeString(input.fallbackNotionPageId);

  if (!nextSource || !nextConversationKey) return { syncMappingChanged: false };
  const idx = syncMappingsStore.index('by_source_conversationKey');

  const target = (await reqToPromise(idx.get([nextSource, nextConversationKey]) as any)) as any;
  const identity = { source: nextSource, conversationKey: nextConversationKey, fallbackNotionPageId };
  const persistTargetFallback = async (): Promise<boolean> => {
    if (!target) return false;
    const merged = mergeSyncMappingForIdentityMove(target, null, identity) as any;
    if (areSyncMappingsBusinessEquivalent(merged, target)) return false;
    await reqToPromise(syncMappingsStore.put(merged));
    return true;
  };

  if (legacySource === nextSource && legacyConversationKey === nextConversationKey) {
    return { syncMappingChanged: await persistTargetFallback() };
  }

  if (!legacySource || !legacyConversationKey) {
    return { syncMappingChanged: await persistTargetFallback() };
  }

  const legacy = (await reqToPromise(idx.get([legacySource, legacyConversationKey]) as any)) as any;
  if (!legacy) {
    return { syncMappingChanged: await persistTargetFallback() };
  }

  const replacementConversationId = Number(input.replacementConversationId);
  if (Number.isSafeInteger(replacementConversationId) && replacementConversationId > 0) {
    await enqueueGithubCleanupSnapshot(outboxStore, readOwnedGithubCleanupSnapshot(legacy, input.legacyConversation), {
      reason: 'identity_move',
      replacementConversationId,
      createdAt: input.createdAt,
    });
  }

  if (!target) {
    const moved = mergeSyncMappingForIdentityMove(null, legacy, identity) as any;
    await reqToPromise(syncMappingsStore.put(moved));
    return { syncMappingChanged: true };
  }

  let syncMappingChanged = false;
  const merged = mergeSyncMappingForIdentityMove(target, legacy, identity) as any;
  if (!areSyncMappingsBusinessEquivalent(merged, target)) {
    await reqToPromise(syncMappingsStore.put(merged));
    syncMappingChanged = true;
  }

  const legacyId = Number(legacy.id);
  if (Number.isFinite(legacyId) && legacyId > 0 && legacyId !== Number(target.id)) {
    await reqToPromise(syncMappingsStore.delete(legacyId));
    syncMappingChanged = true;
  }
  return { syncMappingChanged };
}

export async function upsertConversation(
  payload: any,
): Promise<Conversation & { __isNew: boolean; __semanticContentChanged: boolean }> {
  const db = await openDb();
  const incomingChatIdentity =
    safeString(payload?.sourceType).toLowerCase() === 'chat'
      ? canonicalChatIdentityFromUrl(payload?.source, payload?.url)
      : '';
  const outcome = await runTrackedTransaction(
    {
      db,
      stores: [
        'conversations',
        'messages',
        'sync_mappings',
        'image_cache',
        'article_comments',
        GITHUB_CLEANUP_OUTBOX_STORE,
      ],
      revisionScopes: ['conversations', 'messages', 'sync_mappings', 'image_cache', 'article_comments'],
    },
    async (context) => {
      const { stores, markChanged } = context;
      const now = Date.now();
      const exactExisting = await findExistingConversationForPayload(stores.conversations, payload);
      const exactStoredChatIdentity = safeString(exactExisting?.canonicalChatIdentity);
      const normalizedStoredNotionId = exactStoredChatIdentity.startsWith('notionai:')
        ? normalizeNotionId(exactStoredChatIdentity.slice('notionai:'.length))
        : '';
      const normalizedStoredChatIdentity = normalizedStoredNotionId
        ? `notionai:${normalizedStoredNotionId}`
        : exactStoredChatIdentity;
      const exactUrlChatIdentity = canonicalChatIdentityFromUrl(exactExisting?.source, exactExisting?.url);
      if (
        exactExisting &&
        incomingChatIdentity &&
        ((normalizedStoredChatIdentity && normalizedStoredChatIdentity !== incomingChatIdentity) ||
          (exactUrlChatIdentity && exactUrlChatIdentity !== incomingChatIdentity))
      ) {
        throw Object.assign(new Error('conversation durable identity conflicts with existing key'), {
          code: 'conversation_identity_conflict',
        });
      }
      const shouldRepairCanonicalChatIdentity =
        !!incomingChatIdentity && (!exactExisting || exactStoredChatIdentity !== incomingChatIdentity);
      const canonicalMatches = shouldRepairCanonicalChatIdentity
        ? await findCanonicalChatConversationCandidates(stores.conversations, payload, incomingChatIdentity)
        : [];
      const canonicalCandidates = exactExisting
        ? [exactExisting, ...canonicalMatches.filter((candidate) => Number(candidate?.id) !== Number(exactExisting.id))]
        : canonicalMatches;
      let existing = exactExisting || canonicalCandidates[0] || null;

      if (shouldRepairCanonicalChatIdentity && canonicalCandidates.length > 1) {
        let keep = exactExisting || canonicalCandidates[0];
        for (const duplicate of canonicalCandidates) {
          if (Number(duplicate?.id) === Number(keep?.id)) continue;
          const merged = await mergeConversationsInTransaction(context, {
            keepConversationId: Number(keep.id),
            removeConversationId: Number(duplicate.id),
            now,
            dedupeSemanticMessageAliases: true,
          });
          keep = merged.keptConversation;
        }
        existing = keep;
      }

      const nextSource = safeString(payload.source) || (existing ? safeString(existing.source) : '');
      const nextSourceType = payload.sourceType || (existing ? existing.sourceType || 'chat' : 'chat');
      const isArticleSource =
        safeString(nextSourceType).toLowerCase() === 'article' && nextSource.toLowerCase() === WEB_ARTICLE_SOURCE;

      const rawPayloadUrl = payload.url && String(payload.url).trim() ? String(payload.url).trim() : '';
      const payloadUrl =
        safeString(nextSourceType).toLowerCase() === 'chat'
          ? canonicalChatUrlFromUrl(nextSource, rawPayloadUrl) || rawPayloadUrl
          : rawPayloadUrl;
      const existingUrl = existing ? String(existing.url || '').trim() : '';
      const nextUrlCandidate = payloadUrl || existingUrl;
      const articleIdentity = isArticleSource ? buildCanonicalWebArticleIdentity(nextUrlCandidate) : null;
      const nextUrl = articleIdentity?.url || nextUrlCandidate;

      const payloadConversationKey = payload.conversationKey && String(payload.conversationKey).trim();
      const existingConversationKey = existing ? String(existing.conversationKey || '').trim() : '';
      if (isArticleSource && !articleIdentity) {
        throw Object.assign(new Error('invalid article url'), { code: 'invalid_article_url' });
      }
      const nextConversationKey = isArticleSource
        ? String(articleIdentity?.conversationKey || '')
        : String(payloadConversationKey || existingConversationKey || '').trim();

      const nextTitle = payload.title && String(payload.title).trim() ? String(payload.title).trim() : '';
      const hasRequestedActivityAt = Object.prototype.hasOwnProperty.call(payload, 'lastActivityAt');
      const requestedActivityAt = hasRequestedActivityAt
        ? parseRequestedActivityTimestamp(payload.lastActivityAt, true)
        : 0;
      const nextLastActivityAt = existing
        ? Math.max(normalizeStoredActivityTimestamp(existing.lastActivityAt), requestedActivityAt)
        : requestedActivityAt;
      const existingBase = existing && typeof existing === 'object' ? { ...existing } : {};
      delete existingBase.id;
      const baseRecord: any = normalizeConversationListRecord({
        ...existingBase,
        sourceType: nextSourceType,
        source: nextSource,
        conversationKey: nextConversationKey,
        ...(incomingChatIdentity ? { canonicalChatIdentity: incomingChatIdentity } : null),
        title: nextTitle || (existing ? existing.title || '' : ''),
        url: nextUrl || (existing ? existing.url || '' : ''),
        author: payload.author || (existing ? existing.author || '' : ''),
        publishedAt: payload.publishedAt || (existing ? existing.publishedAt || '' : ''),
        warningFlags: Array.isArray(payload.warningFlags)
          ? payload.warningFlags
          : existing
            ? existing.warningFlags || []
            : [],
        notionPageId: payload.notionPageId || (existing ? existing.notionPageId || '' : ''),
        feishuDocId: payload.feishuDocId || (existing ? existing.feishuDocId || '' : ''),
        lastActivityAt: nextLastActivityAt,
      });

      delete baseRecord.transcriptSource;
      delete baseRecord.hasTimestamps;
      if (safeString(nextSourceType).toLowerCase() === 'video') {
        const incomingPlatform = safeString(payload.platform).toLowerCase();
        const existingPlatform = safeString(existing?.platform).toLowerCase();
        const platform =
          incomingPlatform === 'youtube' || incomingPlatform === 'bilibili'
            ? incomingPlatform
            : existingPlatform === 'youtube' || existingPlatform === 'bilibili'
              ? existingPlatform
              : '';
        if (platform) baseRecord.platform = platform;
        else delete baseRecord.platform;

        const incomingDuration = Number(payload.durationSeconds);
        const existingDuration = Number(existing?.durationSeconds);
        const durationSeconds =
          payload.durationSeconds != null && Number.isFinite(incomingDuration) && incomingDuration >= 0
            ? incomingDuration
            : existing?.durationSeconds != null && Number.isFinite(existingDuration) && existingDuration >= 0
              ? existingDuration
              : null;
        baseRecord.durationSeconds = durationSeconds;

        const incomingThumbnail = safeString(payload.thumbnailUrl);
        const existingThumbnail = safeString(existing?.thumbnailUrl);
        baseRecord.thumbnailUrl = incomingThumbnail || existingThumbnail;

        const incomingDescription = safeString(payload.videoDescription);
        const existingDescription = safeString(existing?.videoDescription);
        baseRecord.videoDescription = incomingDescription || existingDescription;
      } else {
        delete baseRecord.platform;
        delete baseRecord.durationSeconds;
        delete baseRecord.thumbnailUrl;
        delete baseRecord.videoDescription;
      }

      const record: any = withOptionalId(existing && existing.id, baseRecord);

      if (existing) {
        const replacementConversationId = Number(existing.id);
        const mappingMutation = await migrateSyncMappingKey(stores.sync_mappings, stores[GITHUB_CLEANUP_OUTBOX_STORE], {
          legacySource: existing.source,
          legacyConversationKey: existing.conversationKey,
          nextSource: record.source,
          nextConversationKey: record.conversationKey,
          fallbackNotionPageId: record.notionPageId,
          legacyConversation: existing,
          replacementConversationId,
          createdAt: now,
        });
        if (mappingMutation.syncMappingChanged) markChanged('sync_mappings');

        if (isArticleSource && Number.isSafeInteger(replacementConversationId) && replacementConversationId > 0) {
          const fromCanonicalUrl = canonicalizeArticleUrl(existingUrl);
          const toCanonicalUrl = canonicalizeArticleUrl(record.url);
          const updatedComments = await migrateArticleCommentsForIdentityRewrite(stores.article_comments, {
            conversationId: replacementConversationId,
            fromCanonicalUrl,
            toCanonicalUrl,
            updatedAt: now,
          });
          if (updatedComments > 0) markChanged('article_comments');
        }

        const conversationChanged = !conversationRecordsEquivalent(existing, record);
        if (conversationChanged) {
          await reqToPromise(stores.conversations.put(record));
          markChanged('conversations');
        }
        return {
          record,
          conversationChanged,
          semanticContentChanged: conversationSemanticContentChanged(existing, record),
          isNew: false,
        };
      }

      const id = await reqToPromise(stores.conversations.add(record));
      record.id = id as any;
      markChanged('conversations');
      return { record, conversationChanged: true, semanticContentChanged: true, isNew: true };
    },
  );

  if (outcome.conversationChanged) invalidateConversationListStatsCache();
  return {
    ...outcome.record,
    __isNew: outcome.isNew,
    __conversationChanged: outcome.conversationChanged,
    __semanticContentChanged: outcome.semanticContentChanged,
  };
}

type ConversationMutationContext = {
  stores: Record<string, IDBObjectStore>;
  markChanged: (scope: any) => void;
};

function normalizeMessageAliasContent(value: unknown): string {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

function isSemanticMessageAlias(left: any, right: any): boolean {
  if (!left || !right) return false;
  const leftKey = safeString(left.messageKey);
  const rightKey = safeString(right.messageKey);
  if (!leftKey || !rightKey || leftKey === rightKey) return false;
  const leftSequence = Number(left.sequence);
  const rightSequence = Number(right.sequence);
  if (!Number.isFinite(leftSequence) || !Number.isFinite(rightSequence) || leftSequence !== rightSequence) return false;
  const leftRole = safeString(left.role).toLowerCase();
  const rightRole = safeString(right.role).toLowerCase();
  if (!leftRole || leftRole !== rightRole) return false;
  const leftContent = normalizeMessageAliasContent(left.contentMarkdown);
  const rightContent = normalizeMessageAliasContent(right.contentMarkdown);
  return !!leftContent && leftContent === rightContent;
}

type MergeConversationsResult = {
  keptConversationId: number;
  removedConversationId: number;
  movedMessages: number;
  movedImageCache: number;
  merged: boolean;
};

type MergeConversationsTransactionOutcome = {
  result: MergeConversationsResult;
  conversationChanged: boolean;
  keptConversation: any;
};

function conversationMutationError(code: string, message: string, extra?: Record<string, unknown>) {
  return Object.assign(new Error(message), { code, ...(extra ? { extra } : null) });
}

async function mergeConversationsInTransaction(
  context: ConversationMutationContext,
  input: {
    keepConversationId: number;
    removeConversationId: number;
    now?: number;
    dedupeSemanticMessageAliases?: boolean;
  },
): Promise<MergeConversationsTransactionOutcome> {
  const { stores, markChanged } = context;
  const keepConversationId = Number(input.keepConversationId);
  const removeConversationId = Number(input.removeConversationId);
  const keep: any = await reqToPromise(stores.conversations.get(keepConversationId as any));
  const remove: any = await reqToPromise(stores.conversations.get(removeConversationId as any));
  if (!keep) throw new Error('keep conversation not found');
  if (!remove) {
    return {
      result: {
        keptConversationId: keepConversationId,
        removedConversationId: removeConversationId,
        movedMessages: 0,
        movedImageCache: 0,
        merged: false,
      },
      conversationChanged: false,
      keptConversation: keep,
    };
  }

  const now = Number(input.now) || Date.now();
  const mergedConversation: any = normalizeConversationListRecord({
    ...keep,
    sourceType: mergeStringFallback(keep.sourceType, remove.sourceType) || 'chat',
    title: mergeStringFallback(keep.title, remove.title),
    url: mergeStringFallback(keep.url, remove.url),
    author: mergeStringFallback(keep.author, remove.author),
    publishedAt: mergeStringFallback(keep.publishedAt, remove.publishedAt),
    notionPageId: mergeStringFallback(keep.notionPageId, remove.notionPageId),
    feishuDocId: mergeStringFallback(keep.feishuDocId, remove.feishuDocId),
    warningFlags: mergeWarningFlags(keep.warningFlags, remove.warningFlags),
    lastActivityAt: Math.max(
      normalizeStoredActivityTimestamp(keep.lastActivityAt),
      normalizeStoredActivityTimestamp(remove.lastActivityAt),
    ),
  });

  delete mergedConversation.chatgptApiCheckpoint;
  delete mergedConversation.chatgptDomHistoryVerified;

  const mappingMutation = await migrateSyncMappingKey(stores.sync_mappings, stores[GITHUB_CLEANUP_OUTBOX_STORE], {
    legacySource: remove.source,
    legacyConversationKey: remove.conversationKey,
    nextSource: keep.source,
    nextConversationKey: keep.conversationKey,
    fallbackNotionPageId: mergedConversation.notionPageId,
    legacyConversation: remove,
    replacementConversationId: keepConversationId,
    createdAt: now,
  });
  if (mappingMutation.syncMappingChanged) markChanged('sync_mappings');

  if (!conversationRecordsEquivalent(keep, mergedConversation)) {
    await reqToPromise(stores.conversations.put(mergedConversation));
    markChanged('conversations');
  }

  const msgSeqIdx = stores.messages.index('by_conversationId_sequence');
  const msgKeyIdx = stores.messages.index('by_conversationId_messageKey');
  const msgRange = globalThis.IDBKeyRange.bound(
    [removeConversationId, -Infinity] as any,
    [removeConversationId, Infinity] as any,
  );
  const msgRows = (await reqToPromise(msgSeqIdx.getAll(msgRange) as any)) as any[];
  let movedMessages = 0;
  for (const row of Array.isArray(msgRows) ? msgRows : []) {
    if (!row) continue;
    const rowId = Number(row.id);
    const key = safeString(row.messageKey);
    if (key) {
      const exists = (await reqToPromise(msgKeyIdx.get([keepConversationId, key] as any) as any)) as any;
      if (exists) {
        if (Number.isFinite(rowId) && rowId > 0) {
          await reqToPromise(stores.messages.delete(rowId));
          markChanged('messages');
        }
        continue;
      }
    }
    if (input.dedupeSemanticMessageAliases === true && Number.isFinite(Number(row.sequence))) {
      const keepRowsAtSequence = (await reqToPromise(
        msgSeqIdx.getAll([keepConversationId, Number(row.sequence)] as any) as any,
      )) as any[];
      if (
        (Array.isArray(keepRowsAtSequence) ? keepRowsAtSequence : []).some((candidate) =>
          isSemanticMessageAlias(row, candidate),
        )
      ) {
        if (Number.isFinite(rowId) && rowId > 0) {
          await reqToPromise(stores.messages.delete(rowId));
          markChanged('messages');
        }
        continue;
      }
    }
    row.conversationId = keepConversationId;
    await reqToPromise(stores.messages.put(row));
    markChanged('messages');
    movedMessages += 1;
  }

  const imageByConversation = stores.image_cache.index('by_conversationId');
  const imageByIdentity = stores.image_cache.index('by_conversationId_url');
  const imgRange = globalThis.IDBKeyRange.only(removeConversationId);
  const imgRows = (await reqToPromise(imageByConversation.getAll(imgRange) as any)) as any[];
  let movedImageCache = 0;
  for (const row of Array.isArray(imgRows) ? imgRows : []) {
    if (!row) continue;
    const rowId = Number(row.id);
    const lookupUrl = typeof row.url === 'string' ? row.url : null;
    const keepSide =
      lookupUrl == null
        ? null
        : ((await reqToPromise(imageByIdentity.get([keepConversationId, lookupUrl] as any) as any)) as any);

    if (keepSide && Number(keepSide.id) !== rowId) {
      const keepValid = hasReusableImageCachePayload(keepSide);
      const removeValid = hasReusableImageCachePayload(row);
      if (!keepValid && removeValid) {
        const repaired: any = {
          ...keepSide,
          blob: row.blob,
          byteSize: reusableImageCacheByteSize(row),
          contentType: safeString(row.contentType) || safeString(row.blob?.type) || safeString(keepSide.contentType),
          updatedAt: pickMaxFiniteNumber(keepSide.updatedAt, row.updatedAt) || now,
        };
        if (Object.prototype.hasOwnProperty.call(row, 'dataUrl')) repaired.dataUrl = row.dataUrl;
        else delete repaired.dataUrl;
        await reqToPromise(stores.image_cache.put(repaired));
        markChanged('image_cache');
        movedImageCache += 1;
      }
      if (Number.isFinite(rowId) && rowId > 0) {
        await reqToPromise(stores.image_cache.delete(rowId));
        markChanged('image_cache');
      }
      continue;
    }

    row.conversationId = keepConversationId;
    await reqToPromise(stores.image_cache.put(row));
    markChanged('image_cache');
    movedImageCache += 1;
  }

  const mergedIsArticle = safeString(mergedConversation.sourceType).toLowerCase() === 'article';
  const mergedCanonicalUrl = mergedIsArticle ? canonicalizeArticleUrl(mergedConversation.url) : '';
  const commentsIndex = stores.article_comments.index('by_conversationId_createdAt');
  const commentRange = globalThis.IDBKeyRange.bound(
    [removeConversationId, -Infinity] as any,
    [removeConversationId, Infinity] as any,
  );
  const commentRows = (await reqToPromise(commentsIndex.getAll(commentRange) as any)) as any[];
  for (const row of Array.isArray(commentRows) ? commentRows : []) {
    if (!row) continue;
    await reqToPromise(
      stores.article_comments.put({
        ...row,
        conversationId: keepConversationId,
        ...(mergedCanonicalUrl ? { canonicalUrl: mergedCanonicalUrl } : {}),
        updatedAt: now,
      }),
    );
    markChanged('article_comments');
  }

  await reqToPromise(stores.conversations.delete(removeConversationId));
  markChanged('conversations');

  return {
    result: {
      keptConversationId: keepConversationId,
      removedConversationId: removeConversationId,
      movedMessages,
      movedImageCache,
      merged: true,
    },
    conversationChanged: true,
    keptConversation: mergedConversation,
  };
}

export async function mergeConversationsByIds(input: {
  keepConversationId: number;
  removeConversationId: number;
}): Promise<{
  keptConversationId: number;
  removedConversationId: number;
  movedMessages: number;
  movedImageCache: number;
  merged: boolean;
}> {
  const keepConversationId = Number(input.keepConversationId);
  const removeConversationId = Number(input.removeConversationId);
  if (!Number.isFinite(keepConversationId) || keepConversationId <= 0) throw new Error('invalid keepConversationId');
  if (!Number.isFinite(removeConversationId) || removeConversationId <= 0)
    throw new Error('invalid removeConversationId');
  if (keepConversationId === removeConversationId) {
    return {
      keptConversationId: keepConversationId,
      removedConversationId: removeConversationId,
      movedMessages: 0,
      movedImageCache: 0,
      merged: false,
    };
  }

  const db = await openDb();
  const outcome = await runTrackedTransaction(
    {
      db,
      stores: [
        'conversations',
        'messages',
        'sync_mappings',
        'image_cache',
        'article_comments',
        GITHUB_CLEANUP_OUTBOX_STORE,
      ],
      revisionScopes: ['conversations', 'messages', 'sync_mappings', 'image_cache', 'article_comments'],
    },
    async (context) => await mergeConversationsInTransaction(context, { keepConversationId, removeConversationId }),
  );

  if (outcome.conversationChanged) invalidateConversationListStatsCache();
  return outcome.result;
}

type UpdateConversationUrlResult = {
  status: 'updated' | 'conflict';
  conversationId: number;
  url: string;
  source: string;
  conversationKey: string;
  changed: boolean;
  merged: boolean;
  removedConversationId: number | null;
  conflictConversationId: number | null;
  mergeSummary: MergeConversationsResult | null;
};

export async function updateConversationUrlById(input: {
  conversationId: number;
  url: string;
  mergeExisting?: boolean;
}): Promise<UpdateConversationUrlResult> {
  const conversationId = Number(input.conversationId);
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw conversationMutationError('invalid_conversation_id', 'invalid conversation id');
  }

  const db = await openDb();
  const now = Date.now();
  const outcome = await runTrackedTransaction(
    {
      db,
      stores: [
        'conversations',
        'messages',
        'sync_mappings',
        'image_cache',
        'article_comments',
        GITHUB_CLEANUP_OUTBOX_STORE,
      ],
      revisionScopes: ['conversations', 'messages', 'sync_mappings', 'image_cache', 'article_comments'],
    },
    async (context) => {
      const { stores, markChanged } = context;
      const sourceConversation: any = await reqToPromise(stores.conversations.get(conversationId));
      if (!sourceConversation) throw conversationMutationError('conversation_not_found', 'conversation not found');

      const source = safeString(sourceConversation.source);
      const conversationKey = safeString(sourceConversation.conversationKey);
      const isWebArticle =
        safeString(sourceConversation.sourceType).toLowerCase() === 'article' &&
        source.toLowerCase() === WEB_ARTICLE_SOURCE;

      if (!isWebArticle) {
        const normalizedUrl = normalizeHttpUrl(input.url);
        if (!normalizedUrl) throw conversationMutationError('invalid_url', 'invalid http(s) url');
        const rewritten: any = normalizeConversationListRecord({ ...sourceConversation, url: normalizedUrl });
        const changed = !conversationRecordsEquivalent(sourceConversation, rewritten);
        if (changed) {
          await reqToPromise(stores.conversations.put(rewritten));
          markChanged('conversations');
        }
        return {
          result: {
            status: 'updated' as const,
            conversationId,
            url: normalizedUrl,
            source,
            conversationKey,
            changed,
            merged: false,
            removedConversationId: null,
            conflictConversationId: null,
            mergeSummary: null,
          },
          conversationChanged: changed,
        };
      }

      const identity = buildCanonicalWebArticleIdentity(input.url);
      if (!identity) throw conversationMutationError('invalid_article_url', 'invalid article url');
      if (
        source === identity.source &&
        conversationKey === identity.conversationKey &&
        safeString(sourceConversation.url) === identity.url
      ) {
        return {
          result: {
            status: 'updated' as const,
            conversationId,
            url: identity.url,
            source: identity.source,
            conversationKey: identity.conversationKey,
            changed: false,
            merged: false,
            removedConversationId: null,
            conflictConversationId: null,
            mergeSummary: null,
          },
          conversationChanged: false,
        };
      }

      const identityIndex = stores.conversations.index('by_source_conversationKey');
      const conflict: any = await reqToPromise(identityIndex.get([identity.source, identity.conversationKey]) as any);
      if (conflict && Number(conflict.id) !== conversationId && input.mergeExisting !== true) {
        return {
          result: {
            status: 'conflict' as const,
            conversationId,
            url: identity.url,
            source: identity.source,
            conversationKey: identity.conversationKey,
            changed: false,
            merged: false,
            removedConversationId: null,
            conflictConversationId: Number(conflict.id),
            mergeSummary: null,
          },
          conversationChanged: false,
        };
      }

      let keptConversation = sourceConversation;
      let mergeOutcome: MergeConversationsTransactionOutcome | null = null;
      if (conflict && Number(conflict.id) !== conversationId) {
        mergeOutcome = await mergeConversationsInTransaction(context, {
          keepConversationId: conversationId,
          removeConversationId: Number(conflict.id),
          now,
        });
        keptConversation = mergeOutcome.keptConversation;
      }

      const legacySource = safeString(keptConversation.source);
      const legacyConversationKey = safeString(keptConversation.conversationKey);
      const mappingMutation = await migrateSyncMappingKey(stores.sync_mappings, stores[GITHUB_CLEANUP_OUTBOX_STORE], {
        legacySource,
        legacyConversationKey,
        nextSource: identity.source,
        nextConversationKey: identity.conversationKey,
        fallbackNotionPageId: keptConversation.notionPageId,
        legacyConversation: keptConversation,
        replacementConversationId: conversationId,
        createdAt: now,
      });
      if (mappingMutation.syncMappingChanged) markChanged('sync_mappings');

      const updatedComments = await migrateArticleCommentsForIdentityRewrite(stores.article_comments, {
        conversationId,
        fromCanonicalUrl: canonicalizeArticleUrl(keptConversation.url),
        toCanonicalUrl: identity.url,
        updatedAt: now,
      });
      if (updatedComments > 0) markChanged('article_comments');

      const rewritten: any = normalizeConversationListRecord({
        ...keptConversation,
        id: conversationId,
        source: identity.source,
        sourceType: 'article',
        conversationKey: identity.conversationKey,
        url: identity.url,
        lastActivityAt: Math.max(normalizeStoredActivityTimestamp(keptConversation.lastActivityAt), now),
      });
      const rewriteChanged = !conversationRecordsEquivalent(keptConversation, rewritten);
      if (rewriteChanged) {
        await reqToPromise(stores.conversations.put(rewritten));
        markChanged('conversations');
      }

      const merged = mergeOutcome?.result.merged === true;
      return {
        result: {
          status: 'updated' as const,
          conversationId,
          url: identity.url,
          source: identity.source,
          conversationKey: identity.conversationKey,
          changed: rewriteChanged || merged,
          merged,
          removedConversationId: merged ? (mergeOutcome?.result.removedConversationId ?? null) : null,
          conflictConversationId: null,
          mergeSummary: mergeOutcome?.result ?? null,
        },
        conversationChanged: rewriteChanged || merged,
      };
    },
  );

  if (outcome.conversationChanged) invalidateConversationListStatsCache();
  return outcome.result;
}

function mergeAnchoredMessageOrder(
  storedRows: any[],
  incomingKeys: string[],
): { keys: string[]; anchored: boolean; changed: boolean } {
  const storedKeys = (Array.isArray(storedRows) ? storedRows : [])
    .map((row) => safeString(row?.messageKey))
    .filter(Boolean);
  const incoming: string[] = [];
  const incomingSeen = new Set<string>();
  for (const rawKey of incomingKeys) {
    const key = safeString(rawKey);
    if (!key || incomingSeen.has(key)) continue;
    incomingSeen.add(key);
    incoming.push(key);
  }
  if (!storedKeys.length) return { keys: incoming, anchored: true, changed: incoming.length > 0 };

  const storedPositions = new Map(storedKeys.map((key, index) => [key, index]));
  const knownIncoming = incoming.filter((key) => storedPositions.has(key));
  const appendUnknown = () => {
    const keys = storedKeys.slice();
    for (const key of incoming) {
      if (!storedPositions.has(key)) keys.push(key);
    }
    return { keys, anchored: false, changed: keys.length !== storedKeys.length };
  };
  if (!knownIncoming.length) return appendUnknown();

  const incomingKeySet = new Set(incoming);
  if (storedKeys.every((key) => incomingKeySet.has(key))) {
    const changed = incoming.length !== storedKeys.length || incoming.some((key, index) => key !== storedKeys[index]);
    return { keys: incoming, anchored: true, changed };
  }

  const knownPositions = knownIncoming.map((key) => storedPositions.get(key) as number);
  if (knownPositions.some((position, index) => index > 0 && position <= knownPositions[index - 1])) {
    return appendUnknown();
  }

  const merged = storedKeys.slice();
  const knownSet = new Set(storedKeys);
  let cursor = 0;
  while (cursor < incoming.length) {
    if (knownSet.has(incoming[cursor])) {
      cursor += 1;
      continue;
    }
    const start = cursor;
    while (cursor < incoming.length && !knownSet.has(incoming[cursor])) cursor += 1;
    const unknownRun = incoming.slice(start, cursor);
    const previousKnown = start > 0 ? incoming[start - 1] : '';
    const nextKnown = cursor < incoming.length ? incoming[cursor] : '';
    let insertionIndex = merged.length;
    if (nextKnown) insertionIndex = merged.indexOf(nextKnown);
    else if (previousKnown) {
      const previousIndex = merged.indexOf(previousKnown);
      insertionIndex = previousIndex < 0 ? merged.length : previousIndex + 1;
    }
    merged.splice(insertionIndex, 0, ...unknownRun);
    for (const key of unknownRun) knownSet.add(key);
  }

  const changed = merged.length !== storedKeys.length || merged.some((key, index) => key !== storedKeys[index]);
  return { keys: merged, anchored: true, changed };
}

export type ConversationMessageMarkdownPatch = {
  messageKey: string;
  beforeMarkdown: string;
  afterMarkdown: string;
};

export async function patchConversationMessageMarkdownBatch(
  conversationId: number,
  patches: ConversationMessageMarkdownPatch[],
): Promise<{ updated: number; conflicts: number }> {
  const safeConversationId = Number(conversationId);
  if (!Number.isFinite(safeConversationId) || safeConversationId <= 0) throw new Error('invalid conversationId');

  const uniqueByKey = new Map<string, ConversationMessageMarkdownPatch>();
  for (const rawPatch of Array.isArray(patches) ? patches : []) {
    const messageKey = String(rawPatch?.messageKey || '');
    if (!messageKey.trim()) continue;
    const patch: ConversationMessageMarkdownPatch = {
      messageKey,
      beforeMarkdown: String(rawPatch?.beforeMarkdown ?? ''),
      afterMarkdown: String(rawPatch?.afterMarkdown ?? ''),
    };
    const previous = uniqueByKey.get(messageKey);
    if (previous) {
      if (previous.beforeMarkdown !== patch.beforeMarkdown || previous.afterMarkdown !== patch.afterMarkdown) {
        throw new Error(`conflicting Markdown patches for messageKey: ${messageKey}`);
      }
      continue;
    }
    uniqueByKey.set(messageKey, patch);
  }

  const effectivePatches = Array.from(uniqueByKey.values()).filter(
    (patch) => patch.beforeMarkdown !== patch.afterMarkdown,
  );
  if (!effectivePatches.length) return { updated: 0, conflicts: 0 };

  const db = await openDb();
  return runTrackedTransaction(
    { db, stores: ['messages'], revisionScopes: ['messages'] },
    async ({ stores, markChanged }) => {
      const idx = stores.messages.index('by_conversationId_messageKey');
      let updated = 0;
      let conflicts = 0;

      for (const patch of effectivePatches) {
        const latest = (await reqToPromise(idx.get([safeConversationId, patch.messageKey]) as any)) as any;
        if (!latest || String(latest.contentMarkdown || '') !== patch.beforeMarkdown) {
          conflicts += 1;
          continue;
        }
        await reqToPromise(stores.messages.put({ ...latest, contentMarkdown: patch.afterMarkdown }));
        markChanged('messages');
        updated += 1;
      }

      return { updated, conflicts };
    },
  );
}

export async function syncConversationMessages(
  conversationId: number,
  messages: any[],
  options?: {
    mode?: 'snapshot' | 'incremental' | 'append';
    diff?: { added?: string[]; updated?: string[]; removed?: string[] } | null;
    activityAt?: number;
    conversationContentChanged?: boolean;
    checkpoint?: ChatgptApiCheckpoint;
    domHistoryVerified?: boolean;
    preserveCheckpointTail?: boolean;
    expectedCheckpoint?: ChatgptApiCheckpoint | null;
    expectedMessagesRevision?: number;
    reportChanged?: boolean;
  },
): Promise<{ upserted: number; deleted: number; changed?: boolean }> {
  const requestedMode = options?.mode;
  if (requestedMode !== undefined && !['snapshot', 'incremental', 'append'].includes(String(requestedMode))) {
    throw new Error(`Unknown message persistence mode: ${String(requestedMode)}`);
  }
  const mode = requestedMode || 'snapshot';
  const activityAtProvided = !!options && Object.prototype.hasOwnProperty.call(options, 'activityAt');
  const activityAt = activityAtProvided ? parseRequestedActivityTimestamp(options?.activityAt, false, 'activityAt') : 0;
  const checkpoint = options?.checkpoint;
  if (
    checkpoint &&
    ((mode !== 'snapshot' && mode !== 'incremental') ||
      !safeString(checkpoint.lastUserKey) ||
      !/^[0-9a-f]{64}$/.test(checkpoint.userSignature) ||
      typeof checkpoint.includeThinking !== 'boolean')
  ) {
    throw new Error('chatgpt_api_checkpoint_invalid');
  }
  if (
    options?.expectedMessagesRevision !== undefined &&
    (!Number.isSafeInteger(options.expectedMessagesRevision) ||
      options.expectedMessagesRevision < 0 ||
      (mode !== 'incremental' && mode !== 'snapshot') ||
      (mode === 'incremental' && !options.expectedCheckpoint))
  )
    throw new Error('chatgpt_api_storage_conflict');
  const revisionStore = DATA_REVISION_STORE_BY_SCOPE.messages;
  const db = await openDb();
  let conversationActivityChanged = false;
  let messagesChanged = false;

  const result = await runTrackedTransaction(
    {
      db,
      stores: [
        'messages',
        'conversations',
        ...(options?.expectedMessagesRevision !== undefined ? [revisionStore] : []),
      ],
      revisionScopes: ['messages', 'conversations'],
    },
    async ({ stores, markChanged }) => {
      let activityConversation: any = await reqToPromise(stores.conversations.get(conversationId as any));
      if (!activityConversation) throw new Error('conversation not found');
      if (checkpoint && activityConversation.source !== 'chatgpt') throw new Error('chatgpt_api_checkpoint_source');
      if (typeof options?.domHistoryVerified === 'boolean' && activityConversation.source !== 'chatgpt')
        throw new Error('chatgpt_dom_history_source');
      if (options?.expectedMessagesRevision !== undefined && activityConversation.source !== 'chatgpt')
        throw new Error('chatgpt_api_storage_conflict');
      if (options?.expectedMessagesRevision !== undefined) {
        const storedRevision = normalizeDataRevisionRecord(
          await reqToPromise(stores[revisionStore].get(DATA_REVISION_RECORD_KEY)),
        ).revision;
        if (
          storedRevision !== options.expectedMessagesRevision ||
          !storedValueEqual(activityConversation.chatgptApiCheckpoint ?? null, options.expectedCheckpoint ?? null)
        )
          throw new Error('chatgpt_api_storage_conflict');
      }
      let semanticContentChanged = options?.conversationContentChanged === true;
      let changedPrefix = false;
      const committedCheckpoint: ChatgptApiCheckpoint | undefined = activityConversation.chatgptApiCheckpoint;
      const markMessagesChanged = () => {
        messagesChanged = true;
        markChanged('messages');
      };
      const commitActivity = async () => {
        const next = { ...activityConversation };
        if (options?.domHistoryVerified === true) {
          const capturedKeys = new Set((messages || []).map((message) => safeString(message?.messageKey)));
          const writtenKeys = new Set(
            [
              ...(Array.isArray(options?.diff?.added) ? options.diff.added : []),
              ...(Array.isArray(options?.diff?.updated) ? options.diff.updated : []),
            ].map(safeString),
          );
          const allCapturedKeysWritten =
            capturedKeys.size > 0 &&
            !capturedKeys.has('') &&
            (mode === 'snapshot' || Array.from(capturedKeys).every((key) => writtenKeys.has(key)));
          const range = IDBKeyRange.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any);
          const storedCount = await reqToPromise(stores.messages.index('by_conversationId_sequence').count(range));
          // Full writes + matching cardinality prove set equality without reading every stored message.
          if (allCapturedKeysWritten && storedCount === capturedKeys.size)
            next.chatgptDomHistoryVerified = CHATGPT_DOM_HISTORY_VERSION;
          else delete next.chatgptDomHistoryVerified;
        } else if (options?.domHistoryVerified === false || (mode !== 'append' && messagesChanged)) {
          delete next.chatgptDomHistoryVerified;
        }
        if (checkpoint) {
          const user: any = await reqToPromise(
            stores.messages.index('by_conversationId_messageKey').get([conversationId, checkpoint.lastUserKey] as any),
          );
          if (!user || user.role !== 'user') throw new Error('chatgpt_api_checkpoint_user_missing');
          next.chatgptApiCheckpoint = checkpoint;
        } else if (messagesChanged && (!options?.preserveCheckpointTail || changedPrefix))
          delete next.chatgptApiCheckpoint;
        if (activityAtProvided && semanticContentChanged) {
          const current = normalizeStoredActivityTimestamp(next.lastActivityAt);
          if (activityAt > current) {
            next.lastActivityAt = activityAt;
            conversationActivityChanged = true;
          }
        }
        if (conversationRecordsEquivalent(activityConversation, next)) return;
        await reqToPromise(stores.conversations.put(next));
        markChanged('conversations');
        activityConversation = next;
      };
      const idx = stores.messages.index('by_conversationId_messageKey');
      const anchorRow: any = committedCheckpoint
        ? await reqToPromise(idx.get([conversationId, committedCheckpoint.lastUserKey] as any))
        : null;
      const anchorSequence =
        anchorRow?.role === 'user' && Number.isFinite(anchorRow.sequence) ? anchorRow.sequence : -Infinity;
      if (committedCheckpoint && anchorSequence === -Infinity) changedPrefix = true;
      const affectsPrefix = (existing: any, nextSequence: number) => {
        if (committedCheckpoint && (Number(existing?.sequence) <= anchorSequence || nextSequence <= anchorSequence)) {
          if (options?.expectedMessagesRevision !== undefined) throw new Error('chatgpt_api_storage_conflict');
          changedPrefix = true;
        }
      };

      const diff = options?.diff || null;
      const normalizeKeys = (value: unknown): string[] => {
        if (!Array.isArray(value)) return [];
        return value.map((x) => String(x || '').trim()).filter(Boolean);
      };

      if (mode !== 'snapshot') {
        const byKey = new Map<string, any>();
        for (const m of messages || []) {
          const key = m && m.messageKey ? String(m.messageKey).trim() : '';
          if (!key) continue;
          byKey.set(key, m);
        }

        const requestedKeys = Array.from(new Set([...normalizeKeys(diff?.added), ...normalizeKeys(diff?.updated)]));
        const requestedKeySet = new Set(requestedKeys);
        const removedKeys = mode === 'incremental' ? normalizeKeys(diff?.removed) : [];
        const hasEffectiveDiff =
          !!diff && (mode === 'append' ? requestedKeys.length > 0 : requestedKeys.length > 0 || removedKeys.length > 0);
        if (!hasEffectiveDiff) {
          await commitActivity();
          return { upserted: 0, deleted: 0 };
        }
        const upsertKeys = Array.from(byKey.keys()).filter((key) => requestedKeySet.has(key));

        const hasTailPolicy =
          mode === 'append' &&
          upsertKeys.some((key) => byKey.get(key)?.captureSequencePolicy === 'preserve-existing-tail');
        const reconcileKeys =
          mode === 'append'
            ? upsertKeys.filter((key) => byKey.get(key)?.captureSequencePolicy === 'reconcile-existing-order')
            : [];
        const sequenceOverrides = new Map<string, number>();
        let existingByKey: Map<unknown, any> | null = null;
        let nextTailSequence = 0;
        if (reconcileKeys.length || options?.domHistoryVerified === true) {
          const seqIdx = stores.messages.index('by_conversationId_sequence');
          const range = IDBKeyRange.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any);
          const storedRows = (await reqToPromise(seqIdx.getAll(range) as any)) as any[];
          existingByKey = new Map<unknown, any>();
          let maxSequence = -Infinity;
          for (const row of storedRows) {
            if (!row || !Object.prototype.hasOwnProperty.call(row, 'messageKey')) continue;
            existingByKey.set(row.messageKey, row);
            const sequence = Number(row.sequence);
            if (Number.isFinite(sequence)) maxSequence = Math.max(maxSequence, sequence);
          }
          nextTailSequence = Number.isFinite(maxSequence) ? maxSequence + 1 : 0;

          const reconciled = reconcileKeys.length ? mergeAnchoredMessageOrder(storedRows, reconcileKeys) : null;
          if (reconciled?.anchored && reconciled.changed) {
            const sequenceByKey = new Map(reconciled.keys.map((key, index) => [key, index]));
            for (const key of reconcileKeys) {
              const sequence = sequenceByKey.get(key);
              if (sequence !== undefined) sequenceOverrides.set(key, sequence);
            }
            for (const row of storedRows) {
              const key = safeString(row?.messageKey);
              const sequence = sequenceByKey.get(key);
              if (sequence === undefined || Number(row?.sequence) === sequence) continue;
              const nextRow = { ...row, sequence };
              affectsPrefix(row, sequence);
              await reqToPromise(stores.messages.put(nextRow));
              existingByKey.set(row?.messageKey, nextRow);
              markMessagesChanged();
            }
            nextTailSequence = reconciled.keys.length;
          }
        } else if (hasTailPolicy) {
          const seqIdx = stores.messages.index('by_conversationId_sequence');
          const range = IDBKeyRange.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any);
          const latest = await reqToPromise(seqIdx.openCursor(range, 'prev'));
          nextTailSequence = latest && Number.isFinite(latest.value?.sequence) ? latest.value.sequence + 1 : 0;
        }

        let upserted = 0;
        let deleted = 0;
        for (const key of upsertKeys) {
          const m = byKey.get(key);
          if (!m) continue;

          const existing: any = existingByKey
            ? existingByKey.get(key)
            : await reqToPromise(idx.get([conversationId, key]) as any);
          const reconcileSequence =
            mode === 'append' && m.captureSequencePolicy === 'reconcile-existing-order'
              ? sequenceOverrides.get(key)
              : undefined;
          const preserveSequence =
            mode === 'append' &&
            (m.captureSequencePolicy === 'preserve-existing-tail' ||
              m.captureSequencePolicy === 'reconcile-existing-order');
          const sequence =
            reconcileSequence !== undefined
              ? reconcileSequence
              : preserveSequence
                ? existing && Number.isFinite(existing.sequence)
                  ? existing.sequence
                  : nextTailSequence++
                : Number.isFinite(m.sequence)
                  ? m.sequence
                  : 0;
          const record: any = buildResolvedConversationMessageRecord({
            conversationId,
            message: { ...m, messageKey: key },
            existing,
            sequence,
          });
          if (!existing || !messageSemanticContentEquivalent(existing, record)) {
            semanticContentChanged = true;
          }
          if (existing) {
            if (!messageRecordsEquivalent(existing, record)) {
              affectsPrefix(existing, sequence);
              await reqToPromise(stores.messages.put(record));
              markMessagesChanged();
            }
          } else {
            affectsPrefix(null, sequence);
            const id = await reqToPromise(stores.messages.add(record));
            record.id = id as any;
            markMessagesChanged();
          }
          existingByKey?.set(key, record);
          upserted += 1;
        }

        for (const key of removedKeys) {
          const existing: any = await reqToPromise(idx.get([conversationId, key]) as any);
          const id = Number(existing && existing.id);
          if (!Number.isFinite(id) || id <= 0) continue;
          affectsPrefix(existing, Number(existing.sequence));
          await reqToPromise(stores.messages.delete(id));
          markMessagesChanged();
          deleted += 1;
          semanticContentChanged = true;
        }

        await commitActivity();
        return { upserted, deleted };
      }

      const seqIdx = stores.messages.index('by_conversationId_sequence');
      const range = IDBKeyRange.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any);
      const storedRows = (await reqToPromise(seqIdx.getAll(range) as any)) as any[];
      const existingByKey = new Map<unknown, any>();
      const existingBySequence = new Map<number, any[]>();
      for (const row of storedRows) {
        if (!row || !Object.prototype.hasOwnProperty.call(row, 'messageKey')) continue;
        existingByKey.set(row.messageKey, row);
        const sequence = Number(row.sequence);
        if (!Number.isFinite(sequence)) continue;
        const candidates = existingBySequence.get(sequence);
        if (candidates) candidates.push(row);
        else existingBySequence.set(sequence, [row]);
      }

      const presentKeys = new Set<string>();
      const structuralAliasKeys = new Set<string>();
      let upserted = 0;

      for (const m of messages || []) {
        if (!m || !m.messageKey) continue;
        presentKeys.add(String(m.messageKey));

        const existing: any = existingByKey.get(m.messageKey);
        const sequence = Number.isFinite(m.sequence) ? m.sequence : 0;
        const aliasProbe = { ...m, sequence };
        const semanticAlias = existing
          ? null
          : existingBySequence.get(sequence)?.find((candidate) => isSemanticMessageAlias(candidate, aliasProbe)) ||
            null;
        if (semanticAlias?.messageKey) structuralAliasKeys.add(String(semanticAlias.messageKey));
        const semanticBaseline = existing || semanticAlias;
        const existingForResolution = semanticAlias ? { ...semanticAlias, id: undefined } : existing;
        const record: any = buildResolvedConversationMessageRecord({
          conversationId,
          message: m,
          existing: existingForResolution,
          sequence,
        });
        if (!semanticBaseline || (!semanticAlias && !messageSemanticContentEquivalent(semanticBaseline, record))) {
          semanticContentChanged = true;
        }
        if (existing) {
          if (!messageRecordsEquivalent(existing, record)) {
            await reqToPromise(stores.messages.put(record));
            markMessagesChanged();
          }
        } else {
          const id = await reqToPromise(stores.messages.add(record));
          record.id = id as any;
          markMessagesChanged();
        }
        existingByKey.set(m.messageKey, record);
        upserted += 1;
      }

      let deleted = 0;
      for (const row of Array.isArray(storedRows) ? storedRows : []) {
        if (!row?.messageKey || presentKeys.has(String(row.messageKey))) continue;
        const id = Number(row.id);
        if (!Number.isFinite(id) || id <= 0) continue;
        await reqToPromise(stores.messages.delete(id));
        markMessagesChanged();
        deleted += 1;
        if (!structuralAliasKeys.has(String(row.messageKey))) semanticContentChanged = true;
      }

      await commitActivity();
      return { upserted, deleted };
    },
  );
  if (conversationActivityChanged) invalidateConversationListStatsCache();
  return options?.reportChanged ? { ...result, changed: messagesChanged } : result;
}

function normalizeConversationListSiteFilterKey(value: unknown): string {
  const key = normalizeListKey(value, LIST_SITE_KEY_ALL);
  if (key === LIST_SITE_KEY_ALL || key === 'unknown') return key;
  return key.startsWith('domain:') ? key : `domain:${key}`;
}

function resolveConversationListQuery(
  queryInput?: ConversationListQueryInput | null,
  limit?: number | null,
): ReturnType<typeof normalizeConversationListQuery> {
  const fallbackLimit = Number(limit);
  const query = normalizeConversationListQuery({
    ...(queryInput || {}),
    ...(Number.isFinite(fallbackLimit) && fallbackLimit > 0 ? { limit: fallbackLimit } : null),
  });
  return {
    ...query,
    siteKey: normalizeConversationListSiteFilterKey(query.siteKey),
  };
}

function buildListPageRange(
  query: ReturnType<typeof normalizeConversationListQuery>,
  cursor: ConversationListCursor | null,
): {
  indexName:
    | 'by_lastActivityAt_id'
    | 'by_listSourceKey_lastActivityAt_id'
    | 'by_listSourceKey_listSiteKey_lastActivityAt_id'
    | 'by_listSiteKey_lastActivityAt_id';
  range: IDBKeyRange | null;
} {
  const sourceKey = normalizeListKey(query.sourceKey, LIST_SOURCE_KEY_ALL);
  const siteKey = normalizeConversationListSiteFilterKey(query.siteKey);
  const hasSourceFilter = sourceKey !== LIST_SOURCE_KEY_ALL;
  const hasSiteFilter = siteKey !== LIST_SITE_KEY_ALL;
  const MIN_KEY = 0;
  const MAX_KEY = Number.MAX_SAFE_INTEGER;

  const keyRangeApi = globalThis.IDBKeyRange;

  if (hasSourceFilter && hasSiteFilter) {
    if (!cursor) {
      return {
        indexName: 'by_listSourceKey_listSiteKey_lastActivityAt_id',
        range: keyRangeApi.bound(
          [sourceKey, siteKey, MIN_KEY, MIN_KEY] as any,
          [sourceKey, siteKey, MAX_KEY, MAX_KEY] as any,
        ),
      };
    }
    return {
      indexName: 'by_listSourceKey_listSiteKey_lastActivityAt_id',
      range: keyRangeApi.bound(
        [sourceKey, siteKey, MIN_KEY, MIN_KEY] as any,
        [sourceKey, siteKey, cursor.lastActivityAt, cursor.id] as any,
        false,
        true,
      ),
    };
  }

  if (hasSourceFilter) {
    if (!cursor) {
      return {
        indexName: 'by_listSourceKey_lastActivityAt_id',
        range: keyRangeApi.bound([sourceKey, MIN_KEY, MIN_KEY] as any, [sourceKey, MAX_KEY, MAX_KEY] as any),
      };
    }
    return {
      indexName: 'by_listSourceKey_lastActivityAt_id',
      range: keyRangeApi.bound(
        [sourceKey, MIN_KEY, MIN_KEY] as any,
        [sourceKey, cursor.lastActivityAt, cursor.id] as any,
        false,
        true,
      ),
    };
  }

  if (hasSiteFilter) {
    if (!cursor) {
      return {
        indexName: 'by_listSiteKey_lastActivityAt_id',
        range: keyRangeApi.bound([siteKey, MIN_KEY, MIN_KEY] as any, [siteKey, MAX_KEY, MAX_KEY] as any),
      };
    }
    return {
      indexName: 'by_listSiteKey_lastActivityAt_id',
      range: keyRangeApi.bound(
        [siteKey, MIN_KEY, MIN_KEY] as any,
        [siteKey, cursor.lastActivityAt, cursor.id] as any,
        false,
        true,
      ),
    };
  }

  if (!cursor) {
    return { indexName: 'by_lastActivityAt_id', range: null };
  }
  return {
    indexName: 'by_lastActivityAt_id',
    range: keyRangeApi.upperBound([cursor.lastActivityAt, cursor.id] as any, true),
  };
}

function buildListTimestampRange(
  query: ReturnType<typeof normalizeConversationListQuery>,
  indexName: ReturnType<typeof buildListPageRange>['indexName'],
  startInclusive: number,
  endExclusive: number,
): IDBKeyRange {
  const keyRangeApi = globalThis.IDBKeyRange;

  const sourceKey = normalizeListKey(query.sourceKey, LIST_SOURCE_KEY_ALL);
  const siteKey = normalizeConversationListSiteFilterKey(query.siteKey);
  const MIN_ID = 0;

  if (indexName === 'by_listSourceKey_listSiteKey_lastActivityAt_id') {
    return keyRangeApi.bound(
      [sourceKey, siteKey, startInclusive, MIN_ID] as any,
      [sourceKey, siteKey, endExclusive, MIN_ID] as any,
      false,
      true,
    );
  }
  if (indexName === 'by_listSourceKey_lastActivityAt_id') {
    return keyRangeApi.bound(
      [sourceKey, startInclusive, MIN_ID] as any,
      [sourceKey, endExclusive, MIN_ID] as any,
      false,
      true,
    );
  }
  if (indexName === 'by_listSiteKey_lastActivityAt_id') {
    return keyRangeApi.bound(
      [siteKey, startInclusive, MIN_ID] as any,
      [siteKey, endExclusive, MIN_ID] as any,
      false,
      true,
    );
  }
  return keyRangeApi.bound([startInclusive, MIN_ID] as any, [endExclusive, MIN_ID] as any, false, true);
}

async function hydrateConversationListArticleCommentThreadCounts(
  items: Conversation[],
  articleCommentsStore: IDBObjectStore,
): Promise<void> {
  const keyRangeApi = globalThis.IDBKeyRange;
  const byConversation = articleCommentsStore.index('by_conversationId_createdAt');
  const byCanonicalUrl = articleCommentsStore.index('by_canonicalUrl_createdAt');
  const emptyRows = Promise.resolve<any[]>([]);
  const orphanRowsByCanonicalUrl = new Map<string, Promise<any[]>>();
  const reads: Array<{
    item: Conversation;
    linkedRows: Promise<any[]>;
    orphanRows: Promise<any[]>;
  }> = [];

  for (const item of items) {
    if (safeString((item as any).sourceType).toLowerCase() !== 'article') continue;

    const conversationId = Number((item as any).id);
    const canonicalUrl = canonicalizeArticleUrl((item as any).url);
    const linkedRows =
      Number.isSafeInteger(conversationId) && conversationId > 0
        ? reqToPromise<any[]>(
            byConversation.getAll(
              keyRangeApi.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any),
            ) as any,
          )
        : emptyRows;

    let orphanRows = emptyRows;
    if (canonicalUrl) {
      orphanRows = orphanRowsByCanonicalUrl.get(canonicalUrl) || emptyRows;
      if (!orphanRowsByCanonicalUrl.has(canonicalUrl)) {
        orphanRows = reqToPromise<any[]>(
          byCanonicalUrl.getAll(
            keyRangeApi.bound([canonicalUrl, -Infinity] as any, [canonicalUrl, Infinity] as any),
          ) as any,
        );
        orphanRowsByCanonicalUrl.set(canonicalUrl, orphanRows);
      }
    }

    reads.push({ item, linkedRows, orphanRows });
  }

  await Promise.all(
    reads.map(async ({ item, linkedRows, orphanRows }) => {
      const [linked, byUrl] = await Promise.all([linkedRows, orphanRows]);
      const comments = [...(Array.isArray(linked) ? linked : [])];
      comments.push(...(Array.isArray(byUrl) ? byUrl.filter((row) => row?.conversationId == null) : []));
      (item as any).commentThreadCount = computeArticleCommentThreadCount(comments);
    }),
  );
}

async function readConversationListPageItems(input: {
  store: IDBObjectStore;
  articleCommentsStore: IDBObjectStore;
  query: ReturnType<typeof normalizeConversationListQuery>;
  cursor: ConversationListCursor | null;
}): Promise<{ items: Conversation[]; cursor: ConversationListCursor | null; hasMore: boolean }> {
  const { store, articleCommentsStore, query, cursor } = input;
  const safeLimit = Number.isFinite(query.limit) && query.limit > 0 ? Math.floor(query.limit) : 1;
  const rangeInput = buildListPageRange(query, cursor);
  const idx = store.index(rangeInput.indexName);
  const request = idx.openCursor((rangeInput.range || null) as any, 'prev');

  const page = await new Promise<{ pageItems: Conversation[]; hasMore: boolean; hydration: Promise<void> }>(
    (resolve, reject) => {
      const out: any[] = [];
      const finishPage = () => {
        const hasMore = out.length > safeLimit;
        const pageItems = (hasMore ? out.slice(0, safeLimit) : out) as Conversation[];
        const hydration = hydrateConversationListArticleCommentThreadCounts(pageItems, articleCommentsStore);
        resolve({ pageItems, hasMore, hydration });
      };

      request.onerror = () => reject(request.error || new Error('cursor failed'));
      request.onsuccess = () => {
        const c = request.result;
        if (!c) return finishPage();
        out.push(normalizeConversationListRecord(c.value || {}));
        if (out.length >= safeLimit + 1) return finishPage();
        c.continue();
      };
    },
  );

  await page.hydration;
  const { pageItems, hasMore } = page;

  const tail = pageItems.length ? pageItems[pageItems.length - 1] : null;
  const nextCursor =
    hasMore && tail
      ? toComparableCursor({
          lastActivityAt: Number(tail.lastActivityAt) || 0,
          id: Number(tail.id) || 0,
        })
      : null;
  return {
    items: pageItems as Conversation[],
    cursor: nextCursor,
    hasMore,
  };
}

function buildListCompoundPrefixRange(prefix: readonly IDBValidKey[]): IDBKeyRange {
  if (!prefix.length) throw new Error('list compound prefix is required');
  return globalThis.IDBKeyRange.bound(prefix as any, [...prefix, []] as any, false, true);
}

async function readConversationListSummaryAndFacets(input: {
  store: IDBObjectStore;
  query: ReturnType<typeof normalizeConversationListQuery>;
}): Promise<{ summary: ConversationListSummary; facets: ConversationListFacets }> {
  const { store, query } = input;
  const sourceFilter = normalizeListKey(query.sourceKey, LIST_SOURCE_KEY_ALL);
  const siteFacetSourceScope = sourceFilter === LIST_SOURCE_KEY_ALL ? 'web' : sourceFilter;
  const sourceFacetMap = new Map<string, { key: string; label: string; count: number }>();
  const siteFacetMap = new Map<string, { key: string; label: string; count: number }>();

  const summaryRange = buildListPageRange(query, null);
  const summaryIndex = store.index(summaryRange.indexName);
  const totalCountPromise = reqToPromise<number>(summaryIndex.count((summaryRange.range || undefined) as any));

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const tomorrowStart = new Date(todayStart);
  tomorrowStart.setDate(tomorrowStart.getDate() + 1);
  const todayRange = buildListTimestampRange(
    query,
    summaryRange.indexName,
    todayStart.getTime(),
    tomorrowStart.getTime(),
  );
  const todayCountPromise = reqToPromise<number>(summaryIndex.count(todayRange as any));

  const sourceFacetIndex = store.index('by_listSourceKey_lastActivityAt_id');
  const sourceFacetCounts: Array<Promise<{ key: string; label: string; count: number }>> = [];
  const sourceFacetRequest = sourceFacetIndex.openKeyCursor();
  const sourceFacetsPromise = new Promise<void>((resolve, reject) => {
    sourceFacetRequest.onerror = () => reject(sourceFacetRequest.error || new Error('source facet cursor failed'));
    sourceFacetRequest.onsuccess = () => {
      const cursor = sourceFacetRequest.result;
      if (!cursor) return resolve();

      const key = Array.isArray(cursor.key) ? cursor.key : [];
      const rowSourceKey = typeof key[0] === 'string' ? key[0] : '';
      const validNumericTail =
        typeof key[1] === 'number' && Number.isFinite(key[1]) && typeof key[2] === 'number' && Number.isFinite(key[2]);
      if (!rowSourceKey || !validNumericTail) {
        cursor.continue();
        return;
      }

      const countPromise = reqToPromise<number>(
        sourceFacetIndex.count(buildListCompoundPrefixRange([rowSourceKey]) as any),
      ).then((count) => ({ key: rowSourceKey, label: rowSourceKey, count: Number(count) || 0 }));
      sourceFacetCounts.push(countPromise);
      cursor.continue([rowSourceKey, []] as any);
    };
  }).then(async () => {
    for (const facet of await Promise.all(sourceFacetCounts)) sourceFacetMap.set(facet.key, facet);
  });

  const siteFacetIndex = store.index('by_listSourceKey_listSiteKey_lastActivityAt_id');
  const siteFacetCounts: Array<Promise<{ key: string; label: string; count: number }>> = [];
  const siteFacetRange = buildListCompoundPrefixRange([siteFacetSourceScope]);
  const siteFacetRequest = siteFacetIndex.openKeyCursor(siteFacetRange as any);
  const siteFacetsPromise = new Promise<void>((resolve, reject) => {
    siteFacetRequest.onerror = () => reject(siteFacetRequest.error || new Error('site facet cursor failed'));
    siteFacetRequest.onsuccess = () => {
      const cursor = siteFacetRequest.result;
      if (!cursor) return resolve();

      const key = Array.isArray(cursor.key) ? cursor.key : [];
      const rowSourceKey = typeof key[0] === 'string' ? key[0] : '';
      const rowSiteKey = typeof key[1] === 'string' ? key[1] : '';
      const validNumericTail =
        typeof key[2] === 'number' && Number.isFinite(key[2]) && typeof key[3] === 'number' && Number.isFinite(key[3]);
      if (rowSourceKey !== siteFacetSourceScope || !rowSiteKey || !validNumericTail) {
        cursor.continue();
        return;
      }

      const rowSiteLabel = rowSiteKey.startsWith('domain:') ? rowSiteKey.slice('domain:'.length) : rowSiteKey;
      const countPromise = reqToPromise<number>(
        siteFacetIndex.count(buildListCompoundPrefixRange([siteFacetSourceScope, rowSiteKey]) as any),
      ).then((count) => ({ key: rowSiteKey, label: rowSiteLabel, count: Number(count) || 0 }));
      siteFacetCounts.push(countPromise);
      cursor.continue([siteFacetSourceScope, rowSiteKey, []] as any);
    };
  }).then(async () => {
    for (const facet of await Promise.all(siteFacetCounts)) siteFacetMap.set(facet.key, facet);
  });

  const [totalCount, todayCount] = await Promise.all([
    totalCountPromise,
    todayCountPromise,
    sourceFacetsPromise,
    siteFacetsPromise,
  ]);

  return {
    summary: {
      totalCount: Number(totalCount) || 0,
      todayCount: Number(todayCount) || 0,
    },
    facets: {
      sources: sortFacetItems(Array.from(sourceFacetMap.values())),
      sites: sortFacetItems(Array.from(siteFacetMap.values())),
    },
  };
}

async function readConversationListPage(input: {
  queryInput?: ConversationListQueryInput | null;
  cursor?: ConversationListCursor | null;
  limit?: number | null;
}): Promise<ConversationListPage<Conversation>> {
  const query = resolveConversationListQuery(input.queryInput, input.limit);
  const cursor = toComparableCursor(input.cursor);
  const statsKey = `${normalizeListKey(query.sourceKey, LIST_SOURCE_KEY_ALL)}::${normalizeConversationListSiteFilterKey(query.siteKey)}`;

  const db = await openDb();
  const { t, stores } = tx(db, ['conversations', 'article_comments'], 'readonly');
  const pagePromise = readConversationListPageItems({
    store: stores.conversations,
    articleCommentsStore: stores.article_comments,
    query,
    cursor,
  });
  const summaryPromise = (async () => {
    // A bootstrap starts a fresh list snapshot and must observe IndexedDB writes from other extension contexts
    // (for example backup import). Reuse cached stats only while continuing the same paginated snapshot.
    if (cursor && conversationListStatsCacheKey === statsKey && conversationListStatsCacheValue) {
      return conversationListStatsCacheValue;
    }
    const computed = await readConversationListSummaryAndFacets({ store: stores.conversations, query });
    conversationListStatsCacheKey = statsKey;
    conversationListStatsCacheValue = computed;
    return computed;
  })();
  const [page, summaryData] = await Promise.all([pagePromise, summaryPromise]);
  await txDone(t);
  return {
    items: page.items,
    cursor: page.cursor,
    hasMore: page.hasMore,
    summary: summaryData.summary,
    facets: summaryData.facets,
  };
}

export async function getConversationListBootstrap(
  queryInput?: ConversationListQueryInput | null,
  limit?: number | null,
): Promise<ConversationListPage<Conversation>> {
  return readConversationListPage({ queryInput, cursor: null, limit });
}

export async function getConversationListPage(
  queryInput: ConversationListQueryInput | null | undefined,
  cursor: ConversationListCursor,
  limit?: number | null,
): Promise<ConversationListPage<Conversation>> {
  return readConversationListPage({ queryInput, cursor, limit });
}

function normalizeConversationSearchLimit(value: unknown): number {
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return CONVERSATION_SEARCH_DEFAULT_LIMIT;
  return Math.min(Math.floor(limit), CONVERSATION_SEARCH_MAX_LIMIT);
}

function normalizeConversationSearchBoundary(value: unknown): number | null {
  if (value == null || value === '') return null;
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : null;
}

function buildConversationSearchSnippet(text: string, needle: string): string {
  const normalizedText = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalizedText) return '';
  if (normalizedText.length <= CONVERSATION_SEARCH_SNIPPET_MAX_CHARS) return normalizedText;
  const lower = normalizedText.toLowerCase();
  const hitIndex = Math.max(0, lower.indexOf(needle));
  const half = Math.floor(CONVERSATION_SEARCH_SNIPPET_MAX_CHARS / 2);
  let start = Math.max(0, hitIndex - half);
  let end = Math.min(normalizedText.length, start + CONVERSATION_SEARCH_SNIPPET_MAX_CHARS);
  if (end - start < CONVERSATION_SEARCH_SNIPPET_MAX_CHARS) {
    start = Math.max(0, end - CONVERSATION_SEARCH_SNIPPET_MAX_CHARS);
  }
  return normalizedText.slice(start, end);
}

function toConversationSearchSummary(row: Conversation): ConversationSearchResult['conversation'] {
  return {
    id: Number(row.id),
    source: safeString(row.source),
    conversationKey: safeString(row.conversationKey),
    ...(safeString(row.sourceType) ? { sourceType: safeString(row.sourceType) } : null),
    ...(safeString(row.title) ? { title: safeString(row.title) } : null),
    ...(safeString(row.url) ? { url: safeString(row.url) } : null),
    lastActivityAt: Number(row.lastActivityAt) || 0,
  };
}

function findConversationMetadataSearchHit(row: Conversation, needle: string): ConversationSearchHit | null {
  const fields: Array<{ field: 'title' | 'url' | 'source'; value: string }> = [
    { field: 'title', value: safeString(row.title) },
    { field: 'url', value: safeString(row.url) },
    { field: 'source', value: safeString(row.source) },
  ];
  for (const item of fields) {
    if (!item.value || !item.value.toLowerCase().includes(needle)) continue;
    return {
      field: item.field,
      snippet: buildConversationSearchSnippet(item.value, needle),
    };
  }
  return null;
}

export async function searchConversations(input: ConversationSearchInput): Promise<ConversationSearchResult[]> {
  const rawQuery = safeString(input?.query);
  if (!rawQuery) return [];
  const needle = rawQuery.toLowerCase();
  const limit = normalizeConversationSearchLimit(input?.limit);
  const after = normalizeConversationSearchBoundary(input?.after);
  const before = normalizeConversationSearchBoundary(input?.before);
  if (after != null && before != null && after >= before) return [];

  const query = resolveConversationListQuery(
    {
      sourceKey: input?.sourceKey,
      siteKey: input?.siteKey,
      limit: 1,
    },
    1,
  );
  const rangeInput = buildListPageRange(query, null);
  const db = await openDb();
  const { t, stores } = tx(db, ['conversations', 'messages'], 'readonly');
  const conversationIndex = stores.conversations.index(rangeInput.indexName);
  const messagesIndex = stores.messages.index('by_conversationId_sequence');
  const conversationRequest = conversationIndex.openCursor((rangeInput.range || null) as any, 'prev');
  const results: ConversationSearchResult[] = [];

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const continueConversation = (cursor: IDBCursorWithValue) => {
      if (results.length >= limit) {
        finish();
        return;
      }
      cursor.continue();
    };

    conversationRequest.onerror = () =>
      fail(conversationRequest.error || new Error('conversation search cursor failed'));
    conversationRequest.onsuccess = () => {
      if (settled) return;
      const cursor = conversationRequest.result as IDBCursorWithValue | null;
      if (!cursor) return finish();
      const row = normalizeConversationListRecord(cursor.value || {}) as Conversation;
      const lastActivityAt = Number(row.lastActivityAt) || 0;

      if (after != null && lastActivityAt <= after) return finish();
      if (before != null && lastActivityAt >= before) {
        cursor.continue();
        return;
      }

      const metadataHit = findConversationMetadataSearchHit(row, needle);
      if (metadataHit) {
        results.push({ conversation: toConversationSearchSummary(row), hit: metadataHit });
        continueConversation(cursor);
        return;
      }

      const conversationId = Number(row.id);
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        cursor.continue();
        return;
      }
      const messageRange = globalThis.IDBKeyRange.bound(
        [conversationId, -Infinity] as any,
        [conversationId, Infinity] as any,
      );
      const messageRequest = messagesIndex.openCursor(messageRange, 'next');
      messageRequest.onerror = () =>
        fail(messageRequest.error || new Error('conversation message search cursor failed'));
      messageRequest.onsuccess = () => {
        if (settled) return;
        const messageCursor = messageRequest.result as IDBCursorWithValue | null;
        if (!messageCursor) {
          continueConversation(cursor);
          return;
        }
        const message = messageCursor.value as ConversationMessage;
        const content = String(message?.contentMarkdown || '');
        if (content && content.toLowerCase().includes(needle)) {
          results.push({
            conversation: toConversationSearchSummary(row),
            hit: {
              field: 'message',
              snippet: buildConversationSearchSnippet(content, needle),
              ...(Number.isSafeInteger(Number(message?.id)) && Number(message?.id) > 0
                ? { messageId: Number(message.id) }
                : null),
              ...(safeString(message?.messageKey) ? { messageKey: safeString(message.messageKey) } : null),
              ...(Number.isFinite(Number(message?.sequence)) ? { sequence: Number(message.sequence) } : null),
            },
          });
          continueConversation(cursor);
          return;
        }
        messageCursor.continue();
      };
    };
  });

  await txDone(t);
  return results;
}

export async function getConversationBySourceConversationKey(
  source: string,
  conversationKey: string,
): Promise<Conversation | null> {
  const normalizedSource = safeString(source);
  const normalizedKey = safeString(conversationKey);
  if (!normalizedSource || !normalizedKey) return null;

  const db = await openDb();
  const { t, stores } = tx(db, ['conversations'], 'readonly');
  const idx = stores.conversations.index('by_source_conversationKey');
  const item = (await reqToPromise(idx.get([normalizedSource, normalizedKey]) as any)) as any;
  await txDone(t);
  return item ? normalizeConversationListRecord(item) : null;
}

export async function getConversationMessagesByKeys(
  conversationId: number,
  messageKeys: readonly string[],
): Promise<ConversationMessage[]> {
  const keys = Array.from(new Set(messageKeys.map((key) => safeString(key)).filter(Boolean)));
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0 || !keys.length) return [];
  const db = await openDb();
  const { t, stores } = tx(db, ['messages'], 'readonly');
  const done = txDone(t);
  const index = stores.messages.index('by_conversationId_messageKey');
  const rows = await Promise.all(keys.map((key) => reqToPromise(index.get([conversationId, key] as any))));
  await done;
  return rows
    .filter(Boolean)
    .sort((a: any, b: any) => Number(a.sequence) - Number(b.sequence)) as ConversationMessage[];
}

export async function getConversationTailWindowBySourceAndKey(
  source: string,
  conversationKey: string,
  limit: number,
  options?: { withRevision?: boolean },
): Promise<{ conversation: Conversation | null; messages: ConversationMessage[]; messagesRevision?: number }> {
  const normalizedSource = safeString(source);
  const normalizedKey = safeString(conversationKey);
  if (!normalizedSource || !normalizedKey) return { conversation: null, messages: [] };
  const revisionStore = DATA_REVISION_STORE_BY_SCOPE.messages;
  const db = await openDb();
  const { t, stores } = tx(
    db,
    options?.withRevision ? ['conversations', 'messages', revisionStore] : ['conversations', 'messages'],
    'readonly',
  );
  const done = txDone(t);
  const row = await reqToPromise(
    stores.conversations.index('by_source_conversationKey').get([normalizedSource, normalizedKey] as any),
  );
  const revisionRequest = options?.withRevision
    ? reqToPromise(stores[revisionStore].get(DATA_REVISION_RECORD_KEY))
    : Promise.resolve(null);
  if (!row) {
    const revision = await revisionRequest;
    await done;
    return {
      conversation: null,
      messages: [],
      ...(options?.withRevision ? { messagesRevision: normalizeDataRevisionRecord(revision).revision } : null),
    };
  }
  const conversation = normalizeConversationListRecord(row as Conversation);
  const conversationId = Number(conversation.id);
  const cursor = stores.messages
    .index('by_conversationId_sequence')
    .openCursor(IDBKeyRange.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any), 'prev');
  const messages: ConversationMessage[] = [];
  await new Promise<void>((resolve, reject) => {
    cursor.onerror = () => reject(cursor.error || new Error('cursor failed'));
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) return resolve();
      messages.push(item.value);
      if (messages.length >= Math.floor(limit)) return resolve();
      item.continue();
    };
  });
  const revision = await revisionRequest;
  await done;
  messages.reverse();
  return {
    conversation,
    messages,
    ...(options?.withRevision ? { messagesRevision: normalizeDataRevisionRecord(revision).revision } : null),
  };
}

function toConversationListOpenTarget(input: any): ConversationListOpenTarget | null {
  if (!input || typeof input !== 'object') return null;
  const id = Number(input.id);
  const source = safeString(input.source);
  const conversationKey = safeString(input.conversationKey);
  if (!Number.isFinite(id) || id <= 0 || !source || !conversationKey) return null;
  return {
    id,
    source,
    conversationKey,
    title: safeString(input.title) || undefined,
    url: safeString(input.url) || undefined,
    sourceType: safeString(input.sourceType) || undefined,
    lastActivityAt: Number(input.lastActivityAt) || 0,
  };
}

export async function findConversationBySourceAndKey(
  source: string,
  conversationKey: string,
): Promise<ConversationListOpenTarget | null> {
  const row = await getConversationBySourceConversationKey(source, conversationKey);
  return toConversationListOpenTarget(row);
}

export async function findSavedConversationForPage(
  source: string,
  pageUrl: string,
): Promise<ConversationListOpenTarget | null> {
  const normalizedSource = safeString(source).toLowerCase();
  const article = normalizedSource === WEB_ARTICLE_SOURCE ? buildCanonicalWebArticleIdentity(pageUrl) : null;
  const videoUrl =
    normalizedSource === 'video' && detectSupportedVideoPagePlatform(pageUrl) ? canonicalizeVideoUrl(pageUrl) : '';
  const chatIdentity = !article && !videoUrl ? canonicalChatIdentityFromUrl(normalizedSource, pageUrl) : '';
  if (!article && !videoUrl && !chatIdentity) return null;

  const db = await openDb();
  const { t, stores } = tx(db, ['conversations'], 'readonly');
  let row: any = null;
  if (article || videoUrl) {
    const key = article?.conversationKey || `video:${videoUrl}`;
    row = await reqToPromise(stores.conversations.index('by_source_conversationKey').get([normalizedSource, key]));
  } else {
    const candidates = await findCanonicalChatConversationCandidates(
      stores.conversations,
      { sourceType: 'chat', source: normalizedSource },
      chatIdentity,
      true,
    );
    row = candidates[0] || null;
  }
  await txDone(t);
  return toConversationListOpenTarget(row);
}

export async function getMessagesByConversationId(conversationId: number): Promise<ConversationMessage[]> {
  const db = await openDb();
  const { t, stores } = tx(db, ['messages'], 'readonly');
  const idx = stores.messages.index('by_conversationId_sequence');
  const items = (await reqToPromise(
    idx.getAll(IDBKeyRange.bound([conversationId, -Infinity] as any, [conversationId, Infinity] as any)) as any,
  )) as any[];
  await txDone(t);
  return items as any;
}

export async function deleteConversationsByIds(conversationIds: any[]): Promise<{
  deletedConversations: number;
  deletedMessages: number;
  deletedMappings: number;
  deletedImageCache: number;
}> {
  const ids = Array.isArray(conversationIds)
    ? conversationIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
    : [];
  if (!ids.length) {
    return { deletedConversations: 0, deletedMessages: 0, deletedMappings: 0, deletedImageCache: 0 };
  }

  const db = await openDb();
  const outcome = await runTrackedTransaction(
    {
      db,
      stores: [
        'conversations',
        'messages',
        'sync_mappings',
        'image_cache',
        'article_comments',
        GITHUB_CLEANUP_OUTBOX_STORE,
      ],
      revisionScopes: ['conversations', 'messages', 'sync_mappings', 'image_cache', 'article_comments'],
    },
    async ({ stores, markChanged }) => {
      let deletedConversations = 0;
      let deletedMessages = 0;
      let deletedMappings = 0;
      let deletedImageCache = 0;

      const msgIdx = stores.messages.index('by_conversationId_sequence');
      const mappingIdx = stores.sync_mappings.index('by_source_conversationKey');
      const imageCacheIdx = stores.image_cache.index('by_conversationId');
      const articleCommentsIdx = stores.article_comments.index('by_conversationId_createdAt');
      const now = Date.now();

      for (const id of ids) {
        const convo: any = await reqToPromise(stores.conversations.get(id));
        if (!convo) continue;

        const source = safeString(convo.source);
        const conversationKey = safeString(convo.conversationKey);
        if (source && conversationKey) {
          const mapping: any = await reqToPromise(mappingIdx.get([source, conversationKey]) as any);
          if (mapping && mapping.id) {
            await enqueueGithubCleanupSnapshot(
              stores[GITHUB_CLEANUP_OUTBOX_STORE],
              readOwnedGithubCleanupSnapshot(mapping, convo),
              { reason: 'delete', createdAt: now },
            );
            await reqToPromise(stores.sync_mappings.delete(mapping.id));
            markChanged('sync_mappings');
            deletedMappings += 1;
          }
        }

        if (safeString(convo.sourceType).toLowerCase() === 'article') {
          const commentRange = globalThis.IDBKeyRange.bound([id, -Infinity] as any, [id, Infinity] as any);
          const commentRows = (await reqToPromise(articleCommentsIdx.getAll(commentRange) as any)) as any[];
          for (const row of Array.isArray(commentRows) ? commentRows : []) {
            if (!row || row.conversationId == null) continue;
            await reqToPromise(stores.article_comments.put({ ...row, conversationId: null }));
            markChanged('article_comments');
          }
        }

        const range = globalThis.IDBKeyRange.bound([id, -Infinity] as any, [id, Infinity] as any);
        const messageRows = (await reqToPromise(msgIdx.getAll(range) as any)) as any[];
        for (const row of Array.isArray(messageRows) ? messageRows : []) {
          const rowId = Number(row?.id);
          if (!Number.isFinite(rowId) || rowId <= 0) continue;
          await reqToPromise(stores.messages.delete(rowId));
          markChanged('messages');
          deletedMessages += 1;
        }

        const imgRange = globalThis.IDBKeyRange.only(id);
        const imageRows = (await reqToPromise(imageCacheIdx.getAll(imgRange) as any)) as any[];
        for (const row of Array.isArray(imageRows) ? imageRows : []) {
          const rowId = Number(row?.id);
          if (!Number.isFinite(rowId) || rowId <= 0) continue;
          await reqToPromise(stores.image_cache.delete(rowId));
          markChanged('image_cache');
          deletedImageCache += 1;
        }

        await reqToPromise(stores.conversations.delete(id));
        markChanged('conversations');
        deletedConversations += 1;
      }

      return {
        result: { deletedConversations, deletedMessages, deletedMappings, deletedImageCache },
        conversationChanged: deletedConversations > 0,
      };
    },
  );

  if (outcome.conversationChanged) invalidateConversationListStatsCache();
  return outcome.result;
}

export type OrphanMessageGroup = {
  conversationId: number;
  originalConversationId: number;
  messageCount: number;
  recovered: boolean;
};

export async function listOrphanMessageGroups(): Promise<OrphanMessageGroup[]> {
  const db = await openDb();
  const { t, stores } = tx(db, ['conversations', 'messages'], 'readonly');
  const conversationIds = new Set<number>((await reqToPromise(stores.conversations.getAllKeys())).map(Number));
  const recoveredRows = (await reqToPromise(
    stores.conversations
      .index('by_source_conversationKey')
      .getAll(
        IDBKeyRange.bound([RECOVERED_CONVERSATION_SOURCE, 'orphan-'], [RECOVERED_CONVERSATION_SOURCE, 'orphan-\uffff']),
      ),
  )) as any[];
  const recoveredOriginalIds = new Map<number, number>();
  for (const row of recoveredRows) {
    const conversationId = Number(row.id);
    const originalConversationId = Number(/^orphan-([1-9]\d*)$/.exec(String(row.conversationKey || ''))?.[1]);
    if (Number.isSafeInteger(conversationId) && conversationId > 0 && Number.isSafeInteger(originalConversationId)) {
      recoveredOriginalIds.set(conversationId, originalConversationId);
    }
  }

  const groups = new Map<number, number>();
  await new Promise<void>((resolve, reject) => {
    const request = stores.messages.index('by_conversationId_sequence').openKeyCursor();
    request.onerror = () => reject(request.error || new Error('message index scan failed'));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve();
      const id = Number((cursor.key as [number, number])[0]);
      if (Number.isSafeInteger(id) && id > 0 && (!conversationIds.has(id) || recoveredOriginalIds.has(id))) {
        groups.set(id, (groups.get(id) || 0) + 1);
      }
      cursor.continue();
    };
  });
  await txDone(t);
  return Array.from(groups, ([conversationId, messageCount]) => ({
    conversationId,
    originalConversationId: recoveredOriginalIds.get(conversationId) ?? conversationId,
    messageCount,
    recovered: recoveredOriginalIds.has(conversationId),
  })).sort((a, b) => a.originalConversationId - b.originalConversationId);
}

export async function recoverOrphanConversation(conversationId: number): Promise<Conversation> {
  const id = Number(conversationId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('invalid orphan conversation id');
  const db = await openDb();
  const outcome = await runTrackedTransaction(
    { db, stores: ['conversations', 'messages'], revisionScopes: ['conversations'] },
    async ({ stores, markChanged }) => {
      const existing: any = await reqToPromise(stores.conversations.get(id));
      if (existing) return { conversation: existing, changed: false };
      const messages = (await reqToPromise(
        stores.messages
          .index('by_conversationId_sequence')
          .getAll(IDBKeyRange.bound([id, -Infinity] as any, [id, Infinity] as any)),
      )) as any[];
      if (!messages.length) throw new Error('no orphan messages for conversation');
      const conversation = normalizeConversationListRecord({ ...recoveredConversationRecord(id, messages), id });
      await reqToPromise(stores.conversations.add(conversation));
      markChanged('conversations');
      return { conversation, changed: true };
    },
  );
  if (outcome.changed) invalidateConversationListStatsCache();
  return outcome.conversation as Conversation;
}

export async function getConversationById(conversationId: number): Promise<Conversation | null> {
  const id = Number(conversationId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const db = await openDb();
  const { t, stores } = tx(db, ['conversations'], 'readonly');
  const row = (await reqToPromise(stores.conversations.get(id as any))) as any;
  await txDone(t);
  return row ? (normalizeConversationListRecord(row) as Conversation) : null;
}

type ConversationMentionCandidate = {
  conversationId: number;
  title: string;
  source: string;
  domain: string;
  lastActivityAt: number;
};

function readConversationMentionCandidatesFromStore(
  conversationsStore: IDBObjectStore,
  input: { maxScan: number; maxDurationMs: number },
): Promise<ConversationMentionCandidate[]> {
  const { maxScan, maxDurationMs } = input;
  const candidates: ConversationMentionCandidate[] = [];
  let scannedCount = 0;
  const startedAt = Date.now();
  const cursorReq = conversationsStore.index('by_lastActivityAt_id').openCursor(null, 'prev');

  return new Promise((resolve, reject) => {
    cursorReq.onerror = () => reject(cursorReq.error || new Error('cursor failed'));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result as IDBCursorWithValue | null;
      if (!cursor) return resolve(candidates);

      scannedCount += 1;
      const record = cursor.value as any;
      const conversationId = Number(record?.id);
      if (Number.isFinite(conversationId) && conversationId > 0) {
        const listSiteKey = safeString(record?.listSiteKey).toLowerCase();
        candidates.push({
          conversationId,
          title: safeString(record?.title),
          source: safeString(record?.source),
          domain: listSiteKey.startsWith('domain:') ? listSiteKey.slice('domain:'.length) : '',
          lastActivityAt: Number(record?.lastActivityAt) || 0,
        });
      }

      if (scannedCount >= maxScan || Date.now() - startedAt >= maxDurationMs) return resolve(candidates);
      cursor.continue();
    };
  });
}

export async function readRecentConversationMentionCandidates(input: {
  maxScan: number;
  maxDurationMs: number;
}): Promise<ConversationMentionCandidate[]> {
  const db = await openDb();
  const { t, stores } = tx(db, ['conversations'], 'readonly');
  const done = txDone(t);
  try {
    const candidates = await readConversationMentionCandidatesFromStore(stores.conversations, input);
    await done;
    return candidates;
  } catch (error) {
    await done.catch(() => undefined);
    throw error;
  }
}

export async function readConversationMentionCandidatePool(input: {
  maxScan: number;
  maxDurationMs: number;
}): Promise<{ candidates: ConversationMentionCandidate[]; revision: number }> {
  // ponytail: Item Mention intentionally searches only a bounded recent pool; FTS/global indexing stays out of scope.
  const db = await openDb();
  const revisionStoreName = DATA_REVISION_STORE_BY_SCOPE.conversations;
  const { t, stores } = tx(db, ['conversations', revisionStoreName], 'readonly');
  const done = txDone(t);
  const revisionPromise = reqToPromise(stores[revisionStoreName].get(DATA_REVISION_RECORD_KEY));
  try {
    const candidates = await readConversationMentionCandidatesFromStore(stores.conversations, input);
    const revision = normalizeDataRevisionRecord(await revisionPromise).revision;
    await done;
    return { candidates, revision };
  } catch (error) {
    await done.catch(() => undefined);
    throw error;
  }
}

export async function getSyncMappingByConversation(
  conversationId: number,
): Promise<{ conversation: Conversation; mapping: any | null } | null> {
  const conversation = await getConversationById(conversationId);
  if (!conversation) return null;

  const source = String((conversation as any).source || '').trim();
  const conversationKey = String((conversation as any).conversationKey || '').trim();
  if (!source || !conversationKey) {
    return { conversation, mapping: null };
  }

  const db = await openDb();
  const { t, stores } = tx(db, ['sync_mappings'], 'readonly');
  const idx = stores.sync_mappings.index('by_source_conversationKey');
  const mapping = (await reqToPromise(idx.get([source, conversationKey]) as any)) as any;
  await txDone(t);
  return { conversation, mapping: mapping || null };
}

async function patchSyncMappingInternal(
  conversationId: number,
  patch: Record<string, unknown>,
  options: { generateNotionBaseline?: boolean } = {},
): Promise<true> {
  const id = Number(conversationId);
  if (!Number.isFinite(id) || id <= 0) throw new Error('invalid conversationId');
  if (!patch || typeof patch !== 'object') throw new Error('invalid patch');

  const db = await openDb();
  return runTrackedTransaction(
    { db, stores: ['conversations', 'sync_mappings'], revisionScopes: ['conversations', 'sync_mappings'] },
    async ({ stores, markChanged }) => {
      const conversation = (await reqToPromise(stores.conversations.get(id as any))) as any;
      if (!conversation) throw new Error('conversation not found');

      const source = safeString(conversation.source);
      const conversationKey = safeString(conversation.conversationKey);
      if (!source || !conversationKey) throw new Error('missing source or conversationKey');

      const idx = stores.sync_mappings.index('by_source_conversationKey');
      const existing = (await reqToPromise(idx.get([source, conversationKey]) as any)) as any;
      const existingForPatch = { ...(existing && typeof existing === 'object' ? existing : {}) } as any;
      const conversationNotionPageId = safeString(conversation.notionPageId);
      const conversationFeishuDocId = safeString(conversation.feishuDocId);
      if (!Object.prototype.hasOwnProperty.call(existingForPatch, 'notionPageId') && conversationNotionPageId) {
        existingForPatch.notionPageId = conversationNotionPageId;
      }
      if (!Object.prototype.hasOwnProperty.call(existingForPatch, 'feishuDocId') && conversationFeishuDocId) {
        existingForPatch.feishuDocId = conversationFeishuDocId;
      }

      const effectivePatch = { ...patch } as Record<string, unknown>;
      if (options.generateNotionBaseline) {
        const previous = Number(existingForPatch.lastSyncedAt);
        effectivePatch.lastSyncedAt = Math.max(
          Date.now(),
          Number.isFinite(previous) && previous >= 0 ? previous + 1 : 0,
        );
      }

      const merged = mergeSyncMappingPatch(existingForPatch, effectivePatch) as any;
      const hasNotionPagePatch = Object.prototype.hasOwnProperty.call(patch, 'notionPageId');
      const hasFeishuDocPatch = Object.prototype.hasOwnProperty.call(patch, 'feishuDocId');
      const previousNotionPageId = safeString(existingForPatch.notionPageId);
      const nextNotionPageId = safeString(merged.notionPageId);
      const nextFeishuDocId = safeString(merged.feishuDocId);
      const notionTargetChanged = hasNotionPagePatch && previousNotionPageId !== nextNotionPageId;
      const conversationNotionTargetChanged =
        (hasNotionPagePatch || !!nextNotionPageId) && conversationNotionPageId !== nextNotionPageId;
      const candidate = { ...merged, source, conversationKey } as any;

      if (!areSyncMappingsBusinessEquivalent(candidate, existing)) {
        const payload: any = withOptionalId(existing && existing.id, { ...candidate, updatedAt: Date.now() });
        if (existing) await reqToPromise(stores.sync_mappings.put(payload));
        else await reqToPromise(stores.sync_mappings.add(payload));
        markChanged('sync_mappings');
      }

      let conversationChanged = false;
      if (conversationNotionTargetChanged) {
        conversation.notionPageId = nextNotionPageId;
        conversationChanged = true;
      }
      for (const field of ['notionPageUrl', 'notionWorkspaceSlug'] as const) {
        if (
          !notionTargetChanged &&
          !conversationNotionTargetChanged &&
          !Object.prototype.hasOwnProperty.call(patch, field)
        ) {
          continue;
        }
        const value = safeString(candidate[field]);
        if (safeString(conversation[field]) === value) continue;
        conversation[field] = value;
        conversationChanged = true;
      }

      if ((hasFeishuDocPatch || !!nextFeishuDocId) && conversationFeishuDocId !== nextFeishuDocId) {
        conversation.feishuDocId = nextFeishuDocId;
        conversationChanged = true;
      }
      if (conversationChanged) {
        await reqToPromise(stores.conversations.put(conversation));
        markChanged('conversations');
      }

      return true as const;
    },
  );
}

export async function recordObsidianRemoteWrite(input: {
  source: unknown;
  conversationKey: unknown;
}): Promise<{ generation: number }> {
  const source = safeString(input?.source);
  const conversationKey = safeString(input?.conversationKey);
  if (!source || !conversationKey) throw new Error('invalid obsidian remote write identity');

  const db = await openDb();
  return runTrackedTransaction(
    { db, stores: ['sync_mappings'], revisionScopes: ['sync_mappings'] },
    async ({ stores, markChanged }) => {
      const idx = stores.sync_mappings.index('by_source_conversationKey');
      const existing = (await reqToPromise(idx.get([source, conversationKey]) as any)) as any;
      const rawGeneration = existing?.obsidianRemoteWriteGeneration;
      const currentGeneration =
        typeof rawGeneration === 'number' && Number.isSafeInteger(rawGeneration) && rawGeneration >= 0
          ? rawGeneration
          : 0;
      if (currentGeneration >= Number.MAX_SAFE_INTEGER) {
        throw Object.assign(new Error('obsidian_remote_write_generation_overflow'), {
          code: 'obsidian_remote_write_generation_overflow',
        });
      }

      const generation = currentGeneration + 1;
      const next = {
        ...(existing && typeof existing === 'object' ? existing : {}),
        source,
        conversationKey,
        obsidianRemoteWriteGeneration: generation,
        updatedAt: Date.now(),
      };
      if (existing) await reqToPromise(stores.sync_mappings.put(next));
      else await reqToPromise(stores.sync_mappings.add(next));
      markChanged('sync_mappings');
      return { generation };
    },
  );
}

export async function patchSyncMapping(conversationId: number, patch: Record<string, unknown>): Promise<true> {
  return patchSyncMappingInternal(conversationId, patch);
}

export async function setConversationNotionPageId(
  conversationId: number,
  notionPageId: string,
  meta?: { notionPageUrl?: string; notionWorkspaceSlug?: string },
): Promise<true> {
  const notionPageUrl = meta && typeof meta === 'object' ? safeString(meta.notionPageUrl) : '';
  const notionWorkspaceSlug = meta && typeof meta === 'object' ? safeString(meta.notionWorkspaceSlug) : '';
  return patchSyncMapping(conversationId, {
    notionPageId: safeString(notionPageId),
    ...(notionPageUrl ? { notionPageUrl } : null),
    ...(notionWorkspaceSlug ? { notionWorkspaceSlug } : null),
  });
}

export async function setSyncCursor(
  conversationId: number,
  input: {
    lastSyncedMessageKey?: string;
    lastSyncedSequence?: number | null;
    lastSyncedAt?: number | null;
    lastSyncedMessageUpdatedAt?: number | null;
    notionSectionCursors?: Record<string, unknown>;
    notionSectionDigests?: Record<string, unknown>;
    notionSections?: Record<string, unknown>;
  },
): Promise<true> {
  const finiteOrNull = (value: unknown): number | null => {
    if (value == null) return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const numberValue = Number(value);
    return Number.isFinite(numberValue) ? numberValue : null;
  };
  const lastSyncedAt = finiteOrNull(input?.lastSyncedAt);

  return patchSyncMappingInternal(
    conversationId,
    {
      lastSyncedMessageKey: safeString(input?.lastSyncedMessageKey),
      lastSyncedSequence: finiteOrNull(input?.lastSyncedSequence),
      ...(lastSyncedAt != null ? { lastSyncedAt } : null),
      lastSyncedMessageUpdatedAt: finiteOrNull(input?.lastSyncedMessageUpdatedAt),
      ...(input?.notionSectionCursors !== undefined ? { notionSectionCursors: input.notionSectionCursors } : null),
      ...(input?.notionSectionDigests !== undefined ? { notionSectionDigests: input.notionSectionDigests } : null),
      ...(input?.notionSections !== undefined ? { notionSections: input.notionSections } : null),
    },
    { generateNotionBaseline: lastSyncedAt == null },
  );
}
