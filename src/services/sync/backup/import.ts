import { GITHUB_STORAGE_KEYS, normalizeGithubPath } from '@services/sync/github/settings-store';
import { MARKDOWN_PATH_FIELDS } from '@services/sync/shared/markdown-attachment-path';
import { normalizeConversationListRecord } from '@platform/idb/conversation-list-record';
import { buildCanonicalWebArticleIdentity } from '@services/conversations/domain/article-identity';
import { mergeSyncMappingForImport } from '@platform/idb/sync-mapping-record';
import { storageGet, storageSet } from '@platform/storage/local';
import { saveFeishuOAuthConfig } from '@services/sync/feishu/auth/oauth';
import { FEISHU_OAUTH_TOKEN_KEY, replaceFeishuOAuthToken } from '@services/sync/feishu/auth/token-store';
import { NOTION_TOKEN_KEY, replaceNotionConnectionToken } from '@services/sync/notion/auth/token-store';
import { OBSIDIAN_STORAGE_KEYS, saveObsidianSettings } from '@services/sync/obsidian/settings-store';
import {
  readSiyuanBackupSettings,
  saveSiyuanSettings,
  SIYUAN_STORAGE_KEYS,
} from '@services/sync/siyuan/settings-store';
import { normalizeAttachmentFolder } from '@services/sync/shared/markdown-attachment-path';
import {
  GITHUB_AUTH_STATE_KEY,
  replaceGithubAuthState,
  type GithubAuthState,
} from '@services/sync/github/auth/auth-store';
import {
  areBackupValuesEqual,
  filterStorageForBackup,
  validateImageCacheIndexDocument,
  mergeConversationRecord,
  mergeMessageRecord,
  uniqueConversationKey,
  validateBackupManifest,
  validateConversationBundle,
  validateStorageLocalDocument,
  validateSensitiveBackupStorage,
} from '@services/sync/backup/backup-utils';
import { openDb } from '@platform/idb/schema';
import { reqToPromise } from '@services/sync/backup/idb';
import { runTrackedTransaction } from '@services/data-revisions/transaction';
import { INPAGE_DISPLAY_MODE_STORAGE_KEY, setCanonicalInpageDisplayMode } from '@services/shared/inpage-display-mode';
import {
  collectMarkdownImageReferences,
  replaceMarkdownImageReferences,
} from '@services/shared/markdown-image-references';
import { formatSyncnosAssetUrl, isSyncnosAssetUrl, parseSyncnosAssetId } from '@services/shared/syncnos-asset-uri';
import { hasValidArticleCommentContent } from '@services/comments/domain/comment-content';
import { parseArticleCommentDto } from '@services/comments/domain/comment-dto';
import {
  buildArticleCommentArchiveBaseKey,
  buildArticleCommentArchiveFingerprint,
  prepareArticleCommentArchiveImport,
} from '@services/comments/domain/comment-archive';
import {
  READER_PREFS_STORAGE_KEY,
  applyReaderPrefsPatch,
  buildReaderPrefsStoragePatch,
  resolveReaderPrefsFromStorage,
  type ReaderPrefsPatch,
} from '@services/protocols/reader-prefs';

type AnyRecord = Record<string, any>;

function parseContentType(value: unknown): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.split(';')[0]!.trim().toLowerCase();
}

const SYNCNOS_ASSET_MISSING_PLACEHOLDER_SRC = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

function isHttpUrl(url: unknown): boolean {
  const text = String(url || '').trim();
  return /^https?:\/\//i.test(text);
}

function isDataImageUrl(url: unknown): boolean {
  const text = String(url || '').trim();
  if (!text) return false;
  return /^data:image\/[a-z0-9.+-]+(?:;charset=[a-z0-9._-]+)?(?:;base64)?,/i.test(text);
}

function normalizeFallbackImageUrl(url: unknown): string {
  const text = String(url || '').trim();
  if (!text) return SYNCNOS_ASSET_MISSING_PLACEHOLDER_SRC;
  if (isHttpUrl(text) || isDataImageUrl(text)) return text;
  return SYNCNOS_ASSET_MISSING_PLACEHOLDER_SRC;
}

function rewriteSyncnosAssetUrlsInMarkdown(
  markdown: string,
  input: {
    remap: ReadonlyMap<number, number>;
    fallbackUrlByOldId: ReadonlyMap<number, string>;
    defaultUrl?: string;
  },
): string {
  const source = String(markdown || '');
  if (!source) return source;
  const references = collectMarkdownImageReferences(source);
  if (!references.length) return source;

  const defaultUrl = normalizeFallbackImageUrl(input.defaultUrl || SYNCNOS_ASSET_MISSING_PLACEHOLDER_SRC);
  return replaceMarkdownImageReferences(source, references, (reference) => {
    if (!isSyncnosAssetUrl(reference.target)) return null;
    const oldId = parseSyncnosAssetId(reference.target);
    if (oldId == null) return { target: defaultUrl };

    const nextId = input.remap.get(oldId);
    if (nextId != null) return { target: formatSyncnosAssetUrl(nextId) };
    return { target: normalizeFallbackImageUrl(input.fallbackUrlByOldId.get(oldId) || defaultUrl) };
  });
}

function getOrCreateScopedMap<V>(outer: Map<string, Map<number, V>>, uniqueKey: string): Map<number, V> {
  const existing = outer.get(uniqueKey);
  if (existing) return existing;
  const created = new Map<number, V>();
  outer.set(uniqueKey, created);
  return created;
}

export type ImportProgress = { done: number; total: number; stage: string };

function reportImportProgressBestEffort(
  onProgress: ((p: ImportProgress) => void) | undefined,
  progress: ImportProgress,
): void {
  try {
    void Promise.resolve(onProgress?.({ ...progress })).catch(() => undefined);
  } catch (_error) {
    // Progress reporting is best-effort and must never fail an import whose durable stage already committed.
  }
}

export type ImportStats = {
  conversationsAdded: number;
  conversationsUpdated: number;
  messagesAdded: number;
  messagesUpdated: number;
  messagesSkipped: number;
  mappingsAdded: number;
  mappingsUpdated: number;
  commentsAdded: number;
  commentsUpdated: number;
  commentsSkipped: number;
  commentWarnings: string[];
  settingsApplied: number;
};

function decodeUtf8(bytes: Uint8Array) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  return new TextDecoder('utf-8').decode(arr);
}

function readJsonEntry(entries: Map<string, Uint8Array>, name: string) {
  const bytes = entries.get(name);
  if (!bytes) throw new Error(`Missing entry: ${name}`);
  const text = decodeUtf8(bytes);
  return JSON.parse(text);
}

function makeStats(): ImportStats {
  return {
    conversationsAdded: 0,
    conversationsUpdated: 0,
    messagesAdded: 0,
    messagesUpdated: 0,
    messagesSkipped: 0,
    mappingsAdded: 0,
    mappingsUpdated: 0,
    commentsAdded: 0,
    commentsUpdated: 0,
    commentsSkipped: 0,
    commentWarnings: [],
    settingsApplied: 0,
  };
}

function safeString(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function canonicalizeImportedConversationIdentity(conversation: AnyRecord): {
  conversation: AnyRecord;
  canonicalizedArticleIdentity: boolean;
} {
  const next = { ...(conversation || {}) };
  if (safeString(next.sourceType).toLowerCase() !== 'article') {
    return { conversation: next, canonicalizedArticleIdentity: false };
  }

  const identity = buildCanonicalWebArticleIdentity(next.url);
  if (!identity) return { conversation: next, canonicalizedArticleIdentity: false };
  next.source = identity.source;
  next.conversationKey = identity.conversationKey;
  next.url = identity.url;
  delete next.__canonicalUrl;
  delete next.__canonicalKey;
  return { conversation: next, canonicalizedArticleIdentity: true };
}

const FEISHU_PORTABLE_AUTH_CONFIG_KEYS = {
  clientId: 'feishu_oauth_client_id',
  tokenExchangeProxyUrl: 'feishu_oauth_token_exchange_proxy_url',
} as const;

async function applyImportedStorageSettings(filteredSettings: Record<string, unknown>): Promise<void> {
  const directSettings = { ...filteredSettings };
  const siyuanSettings = readSiyuanBackupSettings(directSettings);
  for (const key of Object.values(SIYUAN_STORAGE_KEYS)) delete directSettings[key];
  const githubAuthState = Object.prototype.hasOwnProperty.call(directSettings, GITHUB_AUTH_STATE_KEY)
    ? (directSettings[GITHUB_AUTH_STATE_KEY] as GithubAuthState)
    : null;
  delete directSettings[GITHUB_AUTH_STATE_KEY];
  const notionToken = Object.prototype.hasOwnProperty.call(directSettings, NOTION_TOKEN_KEY)
    ? directSettings[NOTION_TOKEN_KEY]
    : null;
  delete directSettings[NOTION_TOKEN_KEY];
  const feishuToken = Object.prototype.hasOwnProperty.call(directSettings, FEISHU_OAUTH_TOKEN_KEY)
    ? directSettings[FEISHU_OAUTH_TOKEN_KEY]
    : null;
  delete directSettings[FEISHU_OAUTH_TOKEN_KEY];
  const obsidianApiKey = Object.prototype.hasOwnProperty.call(directSettings, OBSIDIAN_STORAGE_KEYS.apiKey)
    ? directSettings[OBSIDIAN_STORAGE_KEYS.apiKey]
    : null;
  delete directSettings[OBSIDIAN_STORAGE_KEYS.apiKey];
  const hasDisplayMode = Object.prototype.hasOwnProperty.call(directSettings, INPAGE_DISPLAY_MODE_STORAGE_KEY);
  const displayMode = directSettings[INPAGE_DISPLAY_MODE_STORAGE_KEY];
  delete directSettings[INPAGE_DISPLAY_MODE_STORAGE_KEY];
  const hasReaderPrefs = Object.prototype.hasOwnProperty.call(directSettings, READER_PREFS_STORAGE_KEY);
  const readerPrefsPatch = directSettings[READER_PREFS_STORAGE_KEY];
  delete directSettings[READER_PREFS_STORAGE_KEY];
  const feishuConfig: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(directSettings, FEISHU_PORTABLE_AUTH_CONFIG_KEYS.clientId)) {
    feishuConfig.clientId = directSettings[FEISHU_PORTABLE_AUTH_CONFIG_KEYS.clientId];
    delete directSettings[FEISHU_PORTABLE_AUTH_CONFIG_KEYS.clientId];
  }
  if (Object.prototype.hasOwnProperty.call(directSettings, FEISHU_PORTABLE_AUTH_CONFIG_KEYS.tokenExchangeProxyUrl)) {
    feishuConfig.tokenExchangeProxyUrl = directSettings[FEISHU_PORTABLE_AUTH_CONFIG_KEYS.tokenExchangeProxyUrl];
    delete directSettings[FEISHU_PORTABLE_AUTH_CONFIG_KEYS.tokenExchangeProxyUrl];
  }
  if (Object.prototype.hasOwnProperty.call(directSettings, 'feishu_oauth_client_secret')) {
    feishuConfig.clientSecret = directSettings.feishu_oauth_client_secret;
    delete directSettings.feishu_oauth_client_secret;
  }

  if (Object.keys(directSettings).length) await storageSet(directSettings);

  if (hasDisplayMode) await setCanonicalInpageDisplayMode(displayMode);

  if (hasReaderPrefs) {
    const currentStorage = await storageGet([READER_PREFS_STORAGE_KEY]);
    const current = resolveReaderPrefsFromStorage(currentStorage);
    const patch =
      readerPrefsPatch && typeof readerPrefsPatch === 'object' ? (readerPrefsPatch as ReaderPrefsPatch) : {};
    const next = applyReaderPrefsPatch(current, patch);
    await storageSet(buildReaderPrefsStoragePatch(next));
  }

  if (Object.keys(feishuConfig).length) await saveFeishuOAuthConfig(feishuConfig);
  if (notionToken) await replaceNotionConnectionToken(notionToken);
  if (feishuToken) await replaceFeishuOAuthToken(feishuToken);
  if (obsidianApiKey != null) await saveObsidianSettings({ apiKey: obsidianApiKey });
  if (Object.keys(siyuanSettings).length) await saveSiyuanSettings(siyuanSettings);
  if (githubAuthState) await replaceGithubAuthState(githubAuthState);
}

function normalizeHttpUrl(raw: unknown): string {
  const text = safeString(raw);
  if (!text) return '';
  try {
    const url = new URL(text);
    const protocol = safeString(url.protocol).toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return '';
    url.hash = '';
    return url.toString();
  } catch (_e) {
    return '';
  }
}

function buildImportedArticleCommentMergeKey(input: {
  canonicalUrl: string;
  importSource: unknown;
  importKey: unknown;
  isRoot: boolean;
}): string {
  const importSource = safeString(input.importSource);
  const importKey = safeString(input.importKey);
  return importSource && importKey
    ? [input.canonicalUrl, importSource, importKey, input.isRoot ? 'root' : 'child'].join('\u0000')
    : '';
}

const CONVERSATION_MAPPING_MIRROR_FIELDS = [
  'notionPageId',
  'notionPageUrl',
  'notionWorkspaceSlug',
  'feishuDocId',
] as const;

async function applyImportedSyncMappings(input: {
  stores: { sync_mappings: IDBObjectStore; conversations: IDBObjectStore };
  mappings: AnyRecord[];
  stats: ImportStats;
}): Promise<{ processed: number; syncMappingsChanged: boolean; conversationRowsChanged: boolean }> {
  const mappingIndex = input.stores.sync_mappings.index('by_source_conversationKey');
  const conversationIndex = input.stores.conversations.index('by_source_conversationKey');
  let processed = 0;
  let syncMappingsChanged = false;
  let conversationRowsChanged = false;

  for (const incoming of input.mappings) {
    processed += 1;
    const source = safeString(incoming?.source);
    const conversationKey = safeString(incoming?.conversationKey);
    if (!source || !conversationKey) continue;

    const existing = (await reqToPromise(mappingIndex.get([source, conversationKey]) as any)) as AnyRecord;
    const merged = mergeSyncMappingForImport(existing, incoming) as AnyRecord;
    merged.source = source;
    merged.conversationKey = conversationKey;

    if (existing?.id) {
      merged.id = existing.id;
      if (!areBackupValuesEqual(merged, existing)) {
        await reqToPromise(input.stores.sync_mappings.put(merged as any));
        input.stats.mappingsUpdated += 1;
        syncMappingsChanged = true;
      }
    } else {
      delete merged.id;
      await reqToPromise(input.stores.sync_mappings.add(merged as any));
      input.stats.mappingsAdded += 1;
      syncMappingsChanged = true;
    }

    const conversation = (await reqToPromise(conversationIndex.get([source, conversationKey]) as any)) as AnyRecord;
    if (conversation?.id) {
      let changed = false;
      const mirrorFields = Object.prototype.hasOwnProperty.call(merged, 'notionPageId')
        ? CONVERSATION_MAPPING_MIRROR_FIELDS
        : CONVERSATION_MAPPING_MIRROR_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(merged, field));
      for (const field of mirrorFields) {
        const value = safeString(merged[field]);
        if (safeString(conversation[field]) === value) continue;
        conversation[field] = value;
        changed = true;
      }
      if (changed) {
        await reqToPromise(input.stores.conversations.put(conversation));
        conversationRowsChanged = true;
      }
    }
  }

  return { processed, syncMappingsChanged, conversationRowsChanged };
}

export async function importBackupZipMerge(
  entries: Map<string, Uint8Array>,
  onProgress?: (p: ImportProgress) => void,
): Promise<ImportStats> {
  const manifest = readJsonEntry(entries, 'manifest.json');
  const manifestValidation = validateBackupManifest(manifest);
  if (!manifestValidation.ok) throw new Error(manifestValidation.error || 'Invalid manifest.json');
  const conversationsCsvPath =
    manifest && (manifest as any).index ? String((manifest as any).index.conversationsCsvPath || '').trim() : '';
  if (!entries.has(conversationsCsvPath)) throw new Error(`Missing entry: ${conversationsCsvPath}`);

  const configPath = manifest && manifest.config ? String(manifest.config.storageLocalPath || '') : '';
  const configDoc = configPath ? readJsonEntry(entries, configPath) : null;
  if (!configDoc) throw new Error('Missing config/storage-local.json');
  const configValidation = validateStorageLocalDocument(configDoc);
  if (!configValidation.ok) throw new Error(configValidation.error || 'Invalid storage-local.json');

  const includesSensitiveData = (manifest as any)?.config?.includesSensitiveData === true;
  const filteredSettings = filterStorageForBackup((configDoc as any).storageLocal || {}, {
    includeSensitiveData: includesSensitiveData,
  });
  readSiyuanBackupSettings(filteredSettings);
  for (const field of ['chatAttachmentFolder', 'articleAttachmentFolder', 'videoAttachmentFolder'] as const) {
    const key = OBSIDIAN_STORAGE_KEYS[field];
    if (Object.prototype.hasOwnProperty.call(filteredSettings, key)) {
      filteredSettings[key] = normalizeAttachmentFolder(filteredSettings[key]);
    }
  }
  for (const field of MARKDOWN_PATH_FIELDS) {
    const key = GITHUB_STORAGE_KEYS[field];
    if (Object.prototype.hasOwnProperty.call(filteredSettings, key)) {
      filteredSettings[key] = normalizeGithubPath(field, filteredSettings[key]);
    }
  }
  for (const key of [OBSIDIAN_STORAGE_KEYS.groupByDomain, GITHUB_STORAGE_KEYS.groupByDomain]) {
    if (Object.prototype.hasOwnProperty.call(filteredSettings, key) && typeof filteredSettings[key] !== 'boolean') {
      throw new Error(`Invalid boolean setting: ${key}`);
    }
  }
  if (includesSensitiveData) {
    const sensitiveStorageValidation = validateSensitiveBackupStorage(filteredSettings);
    if (!sensitiveStorageValidation.ok) throw new Error(sensitiveStorageValidation.error);
  }
  const settingsKeys = Object.keys(filteredSettings);

  const convoFiles: string[] = [];
  const sources = Array.isArray((manifest as any).sources) ? (manifest as any).sources : [];
  for (const group of sources) {
    const files = group && Array.isArray(group.files) ? group.files : [];
    for (const p of files) convoFiles.push(String(p || '').trim());
  }

  const imageCacheIndexPath = String((manifest as any).assets.imageCacheIndexPath || '').trim();
  if (!entries.has(imageCacheIndexPath)) throw new Error(`Missing entry: ${imageCacheIndexPath}`);
  const imageCacheIndexDoc = readJsonEntry(entries, imageCacheIndexPath);
  const imageValidation = validateImageCacheIndexDocument(imageCacheIndexDoc);
  if (!imageValidation.ok) throw new Error(imageValidation.error || 'Invalid image cache index');
  const imageCacheAssets: AnyRecord[] = Array.isArray((imageCacheIndexDoc as any).assets)
    ? (imageCacheIndexDoc as any).assets
    : [];

  const articleCommentsIndexPath = String((manifest as any).assets.articleCommentsIndexPath || '').trim();
  if (!entries.has(articleCommentsIndexPath)) throw new Error(`Missing entry: ${articleCommentsIndexPath}`);
  const articleCommentsIndexDoc = readJsonEntry(entries, articleCommentsIndexPath);
  const preparedArticleComments = prepareArticleCommentArchiveImport(articleCommentsIndexDoc);
  const articleCommentItems = preparedArticleComments.items;

  const incomingConversations: AnyRecord[] = [];
  const messagesByUniqueKey = new Map<string, AnyRecord[]>();
  const incomingMappings: AnyRecord[] = [];
  const seenUnique = new Set<string>();
  let totalMessages = 0;

  for (const filePath of convoFiles) {
    if (!filePath) continue;
    const bundleBytes = entries.get(filePath);
    if (!bundleBytes) throw new Error(`Missing entry: ${filePath}`);
    const bundle = JSON.parse(decodeUtf8(bundleBytes));
    const bundleValidation = validateConversationBundle(bundle);
    if (!bundleValidation.ok) {
      throw new Error(bundleValidation.error || `Invalid conversation bundle: ${filePath}`);
    }

    const convo = (bundle as any).conversation as AnyRecord;
    const uk = uniqueConversationKey(convo);
    if (!uk) throw new Error(`Invalid conversation key: ${filePath}`);
    if (seenUnique.has(uk)) throw new Error('Duplicate conversation key in zip');
    seenUnique.add(uk);

    const msgs = Array.isArray((bundle as any).messages) ? (bundle as any).messages : [];
    messagesByUniqueKey.set(uk, msgs);
    totalMessages += msgs.length;

    incomingConversations.push(convo);
    if ((bundle as any).syncMapping) {
      const mapping = { ...((bundle as any).syncMapping as AnyRecord) };
      const { conversation: canonicalConversation, canonicalizedArticleIdentity } =
        canonicalizeImportedConversationIdentity(convo);
      if (canonicalizedArticleIdentity) {
        mapping.source = canonicalConversation.source;
        mapping.conversationKey = canonicalConversation.conversationKey;
      }
      incomingMappings.push(mapping);
    }
  }

  const expectedCounts = (manifest as any).counts || {};
  const actualCounts: Record<string, number> = {
    conversations: incomingConversations.length,
    messages: totalMessages,
    sync_mappings: incomingMappings.length,
    image_cache: imageCacheAssets.length,
    article_comments: articleCommentItems.length,
  };
  for (const [key, actual] of Object.entries(actualCounts)) {
    if (Number(expectedCounts[key]) !== actual) throw new Error(`Backup count mismatch: ${key}`);
  }

  const stats = makeStats();
  stats.commentWarnings.push(
    ...preparedArticleComments.warnings.map((warning) => `${warning.code}:${warning.commentId ?? ''}`),
  );
  const progress: ImportProgress = {
    done: 0,
    total:
      incomingConversations.length +
      totalMessages +
      incomingMappings.length +
      settingsKeys.length +
      imageCacheAssets.length +
      articleCommentItems.length,
    stage: '',
  };
  const report = () => reportImportProgressBestEffort(onProgress, progress);
  const bump = (delta: number, stage?: string) => {
    progress.done += delta;
    if (stage) progress.stage = stage;
  };
  const reportCommittedStage = (delta: number, stage: string) => {
    bump(delta, stage);
    report();
  };

  const db = await openDb();
  const uniqueToLocalId = new Map<string, number>();

  // 1) Upsert conversations by (source, conversationKey).
  {
    progress.stage = 'Conversations';
    report();
    await runTrackedTransaction(
      { db, stores: ['conversations'], revisionScopes: ['conversations'] },
      async ({ stores: s, markChanged }) => {
        const idx = s.conversations.index('by_source_conversationKey');
        let stageChanged = false;

        for (const rawIncoming of incomingConversations) {
          const importUniqueKey = uniqueConversationKey(rawIncoming);
          const { conversation: incoming } = canonicalizeImportedConversationIdentity(rawIncoming);
          const source = incoming?.source ? String(incoming.source) : '';
          const conversationKey = incoming?.conversationKey ? String(incoming.conversationKey) : '';
          if (!source || !conversationKey || !importUniqueKey) continue;

          const existing: AnyRecord = await reqToPromise(idx.get([source, conversationKey]) as any);
          const normalizedMerged = normalizeConversationListRecord(mergeConversationRecord(existing, incoming));
          delete normalizedMerged.chatgptApiCheckpoint;
          delete normalizedMerged.chatgptDomHistoryVerified;
          normalizedMerged.source = source;
          normalizedMerged.conversationKey = conversationKey;
          const rememberLocalId = (localId: number) => {
            uniqueToLocalId.set(importUniqueKey, localId);
          };

          if (existing?.id) {
            const localId = Number(existing.id);
            normalizedMerged.id = localId;
            rememberLocalId(localId);
            if (areBackupValuesEqual(normalizedMerged, existing)) continue;

            await reqToPromise(s.conversations.put(normalizedMerged as any));
            stats.conversationsUpdated += 1;
            stageChanged = true;
            continue;
          }

          delete normalizedMerged.id;
          const localId = Number(await reqToPromise(s.conversations.add(normalizedMerged as any) as any));
          rememberLocalId(localId);
          stats.conversationsAdded += 1;
          stageChanged = true;
        }

        if (stageChanged) markChanged('conversations');
      },
    );
    reportCommittedStage(incomingConversations.length, 'Conversations');
  }

  // 1.25) Restore article comments (validated graph, roots before replies, idempotent merge).
  if (articleCommentItems.length) {
    const canonicalUrls = new Set(articleCommentItems.map((item) => item.canonicalUrl));
    const localConversationIdByCanonicalUrl = new Map<string, number | null>();
    const uniqueKeysByLocalConversationId = new Map<number, Set<string>>();
    for (const [uniqueKey, localId] of uniqueToLocalId) {
      const keys = uniqueKeysByLocalConversationId.get(localId) ?? new Set<string>();
      keys.add(uniqueKey);
      uniqueKeysByLocalConversationId.set(localId, keys);
    }
    for (const convo of incomingConversations) {
      const uk = uniqueConversationKey(convo);
      const localId = uk ? uniqueToLocalId.get(uk) : null;
      if (!localId) continue;
      const url = normalizeHttpUrl(convo && (convo as any).url);
      if (!url) continue;
      if (!localConversationIdByCanonicalUrl.has(url)) {
        localConversationIdByCanonicalUrl.set(url, localId);
      } else if (localConversationIdByCanonicalUrl.get(url) !== localId) {
        localConversationIdByCanonicalUrl.set(url, null);
      }
    }

    progress.stage = 'Comments';
    report();
    await runTrackedTransaction(
      { db, stores: ['article_comments', 'conversations'], revisionScopes: ['article_comments', 'conversations'] },
      async ({ stores: s, markChanged }) => {
        const store = s.article_comments;
        const activityByConversationId = new Map<number, number>();
        const noteHistoricalActivity = (conversationId: number | null, createdAt: number) => {
          if (!Number.isSafeInteger(conversationId) || Number(conversationId) <= 0) return;
          const timestamp = Number(createdAt);
          if (!Number.isFinite(timestamp) || timestamp <= 0) return;
          const id = Number(conversationId);
          activityByConversationId.set(id, Math.max(activityByConversationId.get(id) || 0, timestamp));
        };
        const existingByFingerprint = new Map<string, AnyRecord>();
        const existingByImportIdentity = new Map<string, AnyRecord>();
        const existingBaseKeysById = new Map<number, Map<string, string>>();
        const existingRows: { row: AnyRecord; comment: NonNullable<ReturnType<typeof parseArticleCommentDto>> }[] = [];

        // A backup uses canonical DTO values, but legacy IndexedDB indexes may still contain raw URLs or timestamps.
        for (const row of (await reqToPromise<AnyRecord[]>(store.getAll() as any)) || []) {
          const comment = parseArticleCommentDto(row);
          if (!comment || !canonicalUrls.has(comment.canonicalUrl)) continue;
          const uniqueKeys = new Set<string>(uniqueKeysByLocalConversationId.get(Number(comment.conversationId)) ?? []);
          uniqueKeys.add('');
          const baseKeys = new Map<string, string>();
          for (const uniqueKey of uniqueKeys) {
            baseKeys.set(uniqueKey, buildArticleCommentArchiveBaseKey({ ...comment, uniqueKey }));
          }
          existingBaseKeysById.set(comment.id, baseKeys);
          const importedMergeKey = buildImportedArticleCommentMergeKey({
            canonicalUrl: comment.canonicalUrl,
            importSource: comment.importSource,
            importKey: comment.importKey,
            isRoot: comment.parentId == null,
          });
          if (importedMergeKey && !existingByImportIdentity.has(importedMergeKey)) {
            existingByImportIdentity.set(importedMergeKey, row);
          }
          existingRows.push({ row, comment });
        }
        for (const { row, comment } of existingRows) {
          if (comment.importSource && comment.importKey) continue;
          const baseKeys = existingBaseKeysById.get(comment.id) ?? new Map<string, string>();
          const parentBaseKeys = comment.parentId == null ? null : existingBaseKeysById.get(comment.parentId);
          for (const [uniqueKey, baseKey] of baseKeys) {
            const parentBaseKey = parentBaseKeys?.get(uniqueKey) ?? '';
            const fingerprint = buildArticleCommentArchiveFingerprint(baseKey, parentBaseKey);
            if (!existingByFingerprint.has(fingerprint)) existingByFingerprint.set(fingerprint, row);
          }
        }

        const upsertCommentNode = async (input: {
          item: AnyRecord;
          parentId: number | null;
          conversationId: number | null;
          fingerprint: string;
          legacyFingerprint?: string;
          isRoot: boolean;
        }): Promise<{ id: number; created: boolean; changed: boolean; incomingContentWins: boolean }> => {
          const item = input.item;
          const importedMergeKey = buildImportedArticleCommentMergeKey({
            canonicalUrl: item.canonicalUrl,
            importSource: item.importSource,
            importKey: item.importKey,
            isRoot: input.isRoot,
          });
          const existing = importedMergeKey
            ? (existingByImportIdentity.get(importedMergeKey) ?? null)
            : (existingByFingerprint.get(input.fingerprint) ??
              (input.legacyFingerprint ? existingByFingerprint.get(input.legacyFingerprint) : null) ??
              null);
          const incomingUpdatedAt = Number(item.updatedAt) || 0;

          if (existing?.id) {
            const id = Number(existing.id);
            const existingUpdatedAt = Number(existing.updatedAt) || 0;
            const incomingContentWins = importedMergeKey
              ? incomingUpdatedAt > existingUpdatedAt
              : incomingUpdatedAt >= existingUpdatedAt;
            const next: AnyRecord = {
              ...existing,
              parentId: existing.parentId == null && input.parentId != null ? input.parentId : existing.parentId,
              conversationId:
                existing.conversationId == null && input.conversationId != null
                  ? input.conversationId
                  : existing.conversationId,
              canonicalUrl: item.canonicalUrl,
              authorName: incomingContentWins ? (item.authorName ?? '') : existing.authorName,
              quoteText: incomingContentWins ? item.quoteText : String(existing.quoteText || ''),
              commentText: incomingContentWins ? item.commentText : String(existing.commentText || ''),
              locator: incomingContentWins ? item.locator : existing.locator,
              ...(item.importSource && item.importKey
                ? { importSource: item.importSource, importKey: item.importKey }
                : {}),
              createdAt:
                Number.isFinite(Number(existing.createdAt)) && Number(existing.createdAt) >= 0
                  ? Number(existing.createdAt)
                  : item.createdAt,
              updatedAt: Math.max(existingUpdatedAt, incomingUpdatedAt),
            };
            if (areBackupValuesEqual(next, existing)) {
              return { id, created: false, changed: false, incomingContentWins };
            }
            await reqToPromise(store.put(next as any));
            if (importedMergeKey) existingByImportIdentity.set(importedMergeKey, next);
            else existingByFingerprint.set(input.fingerprint, next);
            return { id, created: false, changed: true, incomingContentWins };
          }

          const record: AnyRecord = {
            parentId: input.parentId,
            conversationId: input.conversationId,
            canonicalUrl: item.canonicalUrl,
            authorName: item.authorName ?? '',
            quoteText: item.quoteText,
            commentText: item.commentText,
            locator: item.locator,
            ...(item.importSource && item.importKey
              ? { importSource: item.importSource, importKey: item.importKey }
              : {}),
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          };
          const id = Number(await reqToPromise(store.add(record as any) as any));
          const saved = { ...record, id };
          if (importedMergeKey) existingByImportIdentity.set(importedMergeKey, saved);
          else existingByFingerprint.set(input.fingerprint, saved);
          return { id, created: true, changed: true, incomingContentWins: true };
        };

        const incomingIdToLocalId = new Map<number, number>();
        let commentsChanged = false;
        for (const item of articleCommentItems) {
          const parentId =
            item.parentCommentId == null ? null : (incomingIdToLocalId.get(item.parentCommentId) ?? null);
          const mappedConversationId =
            item.uniqueKey && uniqueToLocalId.has(item.uniqueKey)
              ? uniqueToLocalId.get(item.uniqueKey)!
              : (localConversationIdByCanonicalUrl.get(item.canonicalUrl) ?? null);
          noteHistoricalActivity(mappedConversationId, item.createdAt);

          const splitCompositeRoot =
            item.parentCommentId == null &&
            !!item.quoteText.trim() &&
            !!item.commentText.trim() &&
            hasValidArticleCommentContent({
              parentId: null,
              quoteText: item.quoteText,
              commentText: '',
              locator: item.locator,
              importSource: item.importSource,
              importKey: item.importKey,
            });
          const primaryItem: AnyRecord = splitCompositeRoot ? { ...item, commentText: '' } : item;
          const primaryBaseKey = splitCompositeRoot
            ? buildArticleCommentArchiveBaseKey(primaryItem as any)
            : item.baseKey;
          const primaryFingerprint = splitCompositeRoot
            ? buildArticleCommentArchiveFingerprint(primaryBaseKey, '')
            : item.fingerprint;
          const primary = await upsertCommentNode({
            item: primaryItem,
            parentId,
            conversationId: mappedConversationId,
            fingerprint: primaryFingerprint,
            legacyFingerprint: splitCompositeRoot ? item.fingerprint : undefined,
            isRoot: item.parentCommentId == null,
          });
          incomingIdToLocalId.set(item.commentId, primary.id);

          let sourceChanged = primary.changed;
          if (splitCompositeRoot && primary.incomingContentWins) {
            const childItem: AnyRecord = {
              ...item,
              quoteText: '',
              locator: null,
            };
            const childBaseKey = buildArticleCommentArchiveBaseKey(childItem as any);
            const child = await upsertCommentNode({
              item: childItem,
              parentId: primary.id,
              conversationId: mappedConversationId,
              fingerprint: buildArticleCommentArchiveFingerprint(childBaseKey, primaryBaseKey),
              isRoot: false,
            });
            sourceChanged = sourceChanged || child.changed;
          }

          if (primary.created) stats.commentsAdded += 1;
          else if (sourceChanged) stats.commentsUpdated += 1;
          else stats.commentsSkipped += 1;
          commentsChanged = commentsChanged || sourceChanged;
        }
        if (commentsChanged) markChanged('article_comments');

        for (const [conversationId, historicalActivityAt] of activityByConversationId) {
          const conversation = await reqToPromise<any>(s.conversations.get(conversationId as any));
          if (!conversation) continue;
          const currentActivityAt = Number(conversation.lastActivityAt);
          const current = Number.isFinite(currentActivityAt) && currentActivityAt > 0 ? currentActivityAt : 0;
          if (historicalActivityAt <= current) continue;
          await reqToPromise(s.conversations.put({ ...conversation, lastActivityAt: historicalActivityAt }));
          markChanged('conversations');
        }
      },
    );
    reportCommittedStage(articleCommentItems.length, 'Comments');
  }

  // 1.5) Restore image cache assets. Backup asset ids are conversation-local identities: every remap/fallback
  // is scoped by the bundle uniqueKey and may only be consumed by that same conversation during message rewrite.
  const assetIdRemapByUniqueKey = new Map<string, Map<number, number>>();
  const fallbackUrlByOldIdByUniqueKey = new Map<string, Map<number, string>>();

  if (imageCacheAssets.length) {
    progress.stage = 'Assets';
    report();
    await runTrackedTransaction(
      { db, stores: ['image_cache', 'conversations'], revisionScopes: ['image_cache'] },
      async ({ stores: s, markChanged }) => {
        const idx = s.image_cache.index('by_conversationId_url');
        const now = Date.now();

        for (const asset of imageCacheAssets) {
          const assetId = Number(asset?.assetId);
          if (!Number.isSafeInteger(assetId) || assetId <= 0) continue;
          const uniqueKey = safeString(asset?.uniqueKey);
          if (!uniqueKey) continue;
          const localConversationId = uniqueToLocalId.get(uniqueKey);
          if (!localConversationId) continue;
          if (!(await reqToPromise(s.conversations.get(localConversationId)))) {
            throw new Error('Backup import aborted: conversation disappeared before restoring assets');
          }

          const safeUrl = asset?.url ? String(asset.url).trim() : '';
          if (!safeUrl) continue;
          const contentType = parseContentType(asset?.contentType);
          if (!contentType.startsWith('image/')) continue;

          const blobPath = asset?.blobPath ? String(asset.blobPath) : '';
          const bytes = blobPath ? entries.get(blobPath) : null;
          const remap = getOrCreateScopedMap(assetIdRemapByUniqueKey, uniqueKey);
          const fallbacks = getOrCreateScopedMap(fallbackUrlByOldIdByUniqueKey, uniqueKey);
          if (!bytes) {
            fallbacks.set(assetId, normalizeFallbackImageUrl(safeUrl));
            continue;
          }
          const blob = new Blob([new Uint8Array(bytes)], { type: contentType });
          const byteSize = Number(asset.byteSize) || blob.size || 0;
          if (byteSize <= 0) {
            fallbacks.set(assetId, normalizeFallbackImageUrl(safeUrl));
            continue;
          }

          const existing: AnyRecord = await reqToPromise(idx.get([localConversationId, safeUrl]) as any);
          if (existing?.id) {
            const existingId = Number(existing.id);
            if (Number.isSafeInteger(existingId) && existingId > 0) remap.set(assetId, existingId);

            const existingBlob = existing.blob as unknown;
            const existingSize =
              Number(existing.byteSize) || (existingBlob instanceof Blob ? existingBlob.size : 0) || 0;
            if (existingBlob instanceof Blob && existingSize > 0) continue;

            await reqToPromise(
              s.image_cache.put({
                ...existing,
                conversationId: localConversationId,
                url: safeUrl,
                blob,
                byteSize,
                contentType,
                createdAt: Number(existing.createdAt) || Number(asset.createdAt) || now,
                updatedAt: now,
              } as any),
            );
            markChanged('image_cache');
            continue;
          }

          const nextId = Number(
            await reqToPromise(
              s.image_cache.add({
                conversationId: localConversationId,
                url: safeUrl,
                blob,
                byteSize,
                contentType,
                createdAt: Number(asset.createdAt) || now,
                updatedAt: now,
              } as any) as any,
            ),
          );
          if (Number.isSafeInteger(nextId) && nextId > 0) remap.set(assetId, nextId);
          markChanged('image_cache');
        }
      },
    );
    reportCommittedStage(imageCacheAssets.length, 'Assets');
  }

  // 2) Upsert messages by (localConversationId, messageKey).
  // Asset targets are rewritten on the incoming candidate before merge. If an existing row is newer than the backup,
  // its Markdown remains authoritative; equal/older restore rows may refresh a stale local asset id after asset recovery.
  {
    progress.stage = 'Messages';
    report();
    const stageNow = Date.now();
    await runTrackedTransaction(
      { db, stores: ['messages', 'conversations'], revisionScopes: ['messages'] },
      async ({ stores: s, markChanged }) => {
        const idx = s.messages.index('by_conversationId_messageKey');

        for (const [uk, list] of messagesByUniqueKey.entries()) {
          const localConversationId = uniqueToLocalId.get(uk);
          if (!localConversationId) {
            stats.messagesSkipped += Array.isArray(list) ? list.length : 0;
            continue;
          }
          if (list.length && !(await reqToPromise(s.conversations.get(localConversationId)))) {
            throw new Error('Backup import aborted: conversation disappeared before restoring messages');
          }
          const remap = assetIdRemapByUniqueKey.get(uk) || new Map<number, number>();
          const fallbacks = fallbackUrlByOldIdByUniqueKey.get(uk) || new Map<number, string>();

          for (const incoming of Array.isArray(list) ? list : []) {
            const messageKey = incoming?.messageKey ? String(incoming.messageKey) : '';
            if (!messageKey) {
              stats.messagesSkipped += 1;
              continue;
            }

            const existing: AnyRecord = await reqToPromise(idx.get([localConversationId, messageKey]) as any);
            const incomingMarkdown = String(incoming?.contentMarkdown || '');
            const rewrittenIncomingMarkdown = rewriteSyncnosAssetUrlsInMarkdown(incomingMarkdown, {
              remap,
              fallbackUrlByOldId: fallbacks,
              defaultUrl: SYNCNOS_ASSET_MISSING_PLACEHOLDER_SRC,
            });
            const base = {
              ...(incoming || {}),
              contentMarkdown: rewrittenIncomingMarkdown,
              conversationId: localConversationId,
              messageKey,
              ...(existing?.id ? { id: existing.id } : {}),
            };
            const merged = mergeMessageRecord(existing, base);
            const existingMarkdown = String(existing?.contentMarkdown || '');
            const existingUpdatedAt = Number(existing?.updatedAt);
            const incomingUpdatedAt = Number(incoming?.updatedAt);
            const existingIsNewer =
              Number.isFinite(existingUpdatedAt) &&
              existingUpdatedAt > 0 &&
              (!Number.isFinite(incomingUpdatedAt) || incomingUpdatedAt <= 0 || existingUpdatedAt > incomingUpdatedAt);
            if (
              existing?.id &&
              !existingIsNewer &&
              rewrittenIncomingMarkdown !== incomingMarkdown &&
              String(merged.contentMarkdown || '') === existingMarkdown
            ) {
              merged.contentMarkdown = rewrittenIncomingMarkdown;
            }
            merged.conversationId = localConversationId;
            merged.messageKey = messageKey;

            if (existing?.id) {
              merged.id = existing.id;
              if (areBackupValuesEqual(merged, existing)) continue;
              if (!(Number.isFinite(Number(merged.updatedAt)) && Number(merged.updatedAt) > 0))
                merged.updatedAt = stageNow;

              await reqToPromise(s.messages.put(merged as any));
              stats.messagesUpdated += 1;
              markChanged('messages');
              continue;
            }

            delete merged.id;
            if (!(Number.isFinite(Number(merged.updatedAt)) && Number(merged.updatedAt) > 0))
              merged.updatedAt = stageNow;
            await reqToPromise(s.messages.add(merged as any));
            stats.messagesAdded += 1;
            markChanged('messages');
          }
        }
      },
    );
    reportCommittedStage(totalMessages, 'Messages');
  }

  progress.stage = 'Mappings';
  report();
  const mappingResult = await runTrackedTransaction(
    { db, stores: ['sync_mappings', 'conversations'], revisionScopes: ['sync_mappings', 'conversations'] },
    async ({ stores: s, markChanged }) => {
      const result = await applyImportedSyncMappings({
        stores: { sync_mappings: s.sync_mappings, conversations: s.conversations },
        mappings: incomingMappings,
        stats,
      });
      if (result.syncMappingsChanged) markChanged('sync_mappings');
      if (result.conversationRowsChanged) markChanged('conversations');
      return result;
    },
  );
  reportCommittedStage(mappingResult.processed, 'Mappings');

  // 4) Apply non-sensitive chrome.storage.local settings (merge-only).
  progress.stage = 'Settings';
  report();
  if (settingsKeys.length) {
    await applyImportedStorageSettings(filteredSettings);
    stats.settingsApplied = settingsKeys.length;
    bump(settingsKeys.length, 'Settings');
  }

  return stats;
}
