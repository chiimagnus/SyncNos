import { CORE_MESSAGE_TYPES } from '@platform/messaging/message-contracts';
import { CHATGPT_DOM_HISTORY_VERSION } from '@services/conversations/domain/models';
import { storageGet } from '@platform/storage/local';
import {
  deleteConversationsByIds,
  findConversationBySourceAndKey,
  getConversationById,
  getConversationListBootstrap,
  getConversationListPage,
  getConversationDetail,
  getConversationTailWindowBySourceAndKey,
  mergeConversationsByIds,
  listOrphanMessageGroups,
  recoverOrphanConversation,
  searchConversations,
  syncConversationMessages,
  updateConversationUrlById,
  upsertConversation,
} from '@services/conversations/data/storage';
import { hasCacheableChatImageReference, inlineChatImagesInMessages } from '@services/conversations/data/image-inline';
import { backfillConversationImages } from '@services/conversations/background/image-backfill-job';
import {
  ABOUT_YOU_USER_NAME_STORAGE_KEY,
  DEFAULT_ABOUT_YOU_USER_NAME,
  normalizeUserName,
} from '@services/shared/user-profile';
import {
  AUTO_SYNC_CONVERSATION_CHANGED_REASONS,
  type AutoSyncConversationChangedReason,
} from '@services/sync/auto-sync/auto-sync-keys';

type AnyRouter = {
  ok: (data: unknown) => any;
  err: (message: string, extra?: unknown) => any;
  register: (type: string, handler: (msg: any) => Promise<any> | any) => void;
};

type ConversationHandlersDeps = {
  onConversationChanged: (conversationId: number, reason: AutoSyncConversationChangedReason) => void | Promise<void>;
  onRemoteCleanupPending: () => void | Promise<void>;
  scheduleImageBackfill: (conversationId: number, messageKeys?: string[]) => Promise<void>;
};

function fireAndForget(task: void | Promise<void>) {
  Promise.resolve(task).catch(() => {});
}

type ListQueryPayload = {
  sourceKey: string;
  siteKey: string;
  limit?: number;
};

type ListCursorPayload = {
  lastActivityAt: number;
  id: number;
};

function normalizeListFilterKey(value: unknown, fallback: string): string {
  const text = String(value || '')
    .trim()
    .toLowerCase();
  return text || fallback;
}

function normalizeListLimit(value: unknown): number | null {
  if (value == null || value === '') return null;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return Math.min(Math.floor(limit), 200);
}

function normalizeTailWindowLimit(value: unknown): number | null {
  if (value == null || value === '') return 200;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return Math.min(Math.floor(limit), 200);
}

function normalizeSearchLimit(value: unknown): number | null {
  if (value == null || value === '') return 20;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return Math.min(Math.floor(limit), 100);
}

function normalizeSearchBoundary(value: unknown): number | null | 'invalid' {
  if (value == null || value === '') return null;
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp < 0) return 'invalid';
  return timestamp;
}

function parseListQueryPayload(msg: any): { query: ListQueryPayload; errorField?: string } {
  const rawQuery = msg?.query;
  if (rawQuery != null && typeof rawQuery !== 'object') {
    return {
      query: { sourceKey: 'all', siteKey: 'all' },
      errorField: 'query',
    };
  }
  const sourceKey = normalizeListFilterKey(rawQuery?.sourceKey, 'all');
  const siteKey = normalizeListFilterKey(rawQuery?.siteKey, 'all');
  const rawLimit = msg?.limit ?? rawQuery?.limit;
  const limit = normalizeListLimit(rawLimit);
  if (rawLimit != null && rawLimit !== '' && limit == null) {
    return {
      query: { sourceKey, siteKey },
      errorField: 'limit',
    };
  }
  return {
    query: limit == null ? { sourceKey, siteKey } : { sourceKey, siteKey, limit },
  };
}

function parseListCursorPayload(value: unknown): ListCursorPayload | null {
  if (!value || typeof value !== 'object') return null;
  const lastActivityAt = Number((value as any).lastActivityAt);
  const id = Number((value as any).id);
  if (!Number.isFinite(lastActivityAt) || lastActivityAt < 0 || !Number.isSafeInteger(id) || id <= 0) return null;
  return { lastActivityAt, id };
}

export function registerConversationHandlers(router: AnyRouter, deps: ConversationHandlersDeps) {
  const invalidArgument = (field: string, message: string, received: unknown) => {
    return router.err(message, {
      code: 'INVALID_ARGUMENT',
      field,
      received,
    });
  };

  router.register(CORE_MESSAGE_TYPES.GET_CONVERSATION_LIST_BOOTSTRAP, async (msg) => {
    const parsed = parseListQueryPayload(msg);
    if (parsed.errorField === 'query') return invalidArgument('query', 'invalid query', msg?.query);
    if (parsed.errorField === 'limit')
      return invalidArgument('limit', 'invalid limit', msg?.limit ?? msg?.query?.limit);
    const page = await getConversationListBootstrap(parsed.query, parsed.query.limit);
    return router.ok(page);
  });

  router.register(CORE_MESSAGE_TYPES.GET_CONVERSATION_LIST_PAGE, async (msg) => {
    const parsed = parseListQueryPayload(msg);
    if (parsed.errorField === 'query') return invalidArgument('query', 'invalid query', msg?.query);
    if (parsed.errorField === 'limit')
      return invalidArgument('limit', 'invalid limit', msg?.limit ?? msg?.query?.limit);
    const cursor = parseListCursorPayload(msg?.cursor);
    if (!cursor) return invalidArgument('cursor', 'invalid cursor', msg?.cursor);
    const page = await getConversationListPage(parsed.query, cursor, parsed.query.limit);
    return router.ok(page);
  });

  router.register(CORE_MESSAGE_TYPES.FIND_CONVERSATION_BY_SOURCE_AND_KEY, async (msg) => {
    const source = String(msg?.source || '').trim();
    const conversationKey = String(msg?.conversationKey || '').trim();
    if (!source) return invalidArgument('source', 'invalid source', msg?.source);
    if (!conversationKey) return invalidArgument('conversationKey', 'invalid conversationKey', msg?.conversationKey);
    const target = await findConversationBySourceAndKey(source, conversationKey);
    return router.ok(target);
  });

  router.register(CORE_MESSAGE_TYPES.LIST_ORPHAN_MESSAGE_GROUPS, async () => {
    return router.ok(await listOrphanMessageGroups());
  });

  router.register(CORE_MESSAGE_TYPES.RECOVER_ORPHAN_CONVERSATION, async (msg) => {
    const id = Number(msg?.conversationId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return invalidArgument('conversationId', 'invalid conversationId', msg?.conversationId);
    }
    return router.ok(await recoverOrphanConversation(id));
  });

  router.register(CORE_MESSAGE_TYPES.FIND_CONVERSATION_BY_ID, async (msg) => {
    const conversationId = Number(msg?.conversationId);
    if (!Number.isFinite(conversationId) || conversationId <= 0) {
      return invalidArgument('conversationId', 'invalid conversationId', msg?.conversationId);
    }
    const conversation = await getConversationById(conversationId);
    return router.ok(conversation);
  });

  router.register(CORE_MESSAGE_TYPES.GET_CONVERSATION_DETAIL, async (msg) => {
    const conversationId = Number(msg.conversationId);
    if (!Number.isFinite(conversationId) || conversationId <= 0) return router.err('invalid conversationId');
    const detail = await getConversationDetail(conversationId);
    return router.ok(detail);
  });

  router.register(CORE_MESSAGE_TYPES.SEARCH_CONVERSATIONS, async (msg) => {
    const query = String(msg?.query || '').trim();
    if (!query) return invalidArgument('query', 'invalid query', msg?.query);
    const limit = normalizeSearchLimit(msg?.limit);
    if (limit == null) return invalidArgument('limit', 'invalid limit', msg?.limit);
    const after = normalizeSearchBoundary(msg?.after);
    if (after === 'invalid') return invalidArgument('after', 'invalid after', msg?.after);
    const before = normalizeSearchBoundary(msg?.before);
    if (before === 'invalid') return invalidArgument('before', 'invalid before', msg?.before);
    if (after != null && before != null && after >= before) {
      return invalidArgument('range', 'after must be earlier than before', { after, before });
    }
    const results = await searchConversations({
      query,
      sourceKey: normalizeListFilterKey(msg?.sourceKey, 'all'),
      siteKey: normalizeListFilterKey(msg?.siteKey, 'all'),
      after,
      before,
      limit,
    });
    return router.ok(results);
  });

  router.register(CORE_MESSAGE_TYPES.GET_CONVERSATION_TAIL_WINDOW_BY_SOURCE_AND_KEY, async (msg) => {
    const source = String(msg?.source || '').trim();
    const conversationKey = String(msg?.conversationKey || '').trim();
    if (!source) return invalidArgument('source', 'invalid source', msg?.source);
    if (!conversationKey) return invalidArgument('conversationKey', 'invalid conversationKey', msg?.conversationKey);
    const limit = normalizeTailWindowLimit(msg?.limit);
    if (limit == null) return invalidArgument('limit', 'invalid limit', msg?.limit);

    const compact = source === 'chatgpt' && msg?.compact === true;
    const result = compact
      ? await getConversationTailWindowBySourceAndKey(source, conversationKey, limit, { withRevision: true })
      : await getConversationTailWindowBySourceAndKey(source, conversationKey, limit);
    const conversationId = Number(result.conversation?.id);
    return router.ok({
      conversationId: Number.isFinite(conversationId) && conversationId > 0 ? conversationId : null,
      messages: compact
        ? result.messages.map((message) => ({
            messageKey: message.messageKey,
            role: message.role,
            sequence: message.sequence,
          }))
        : result.messages,
      ...(compact
        ? {
            checkpoint: result.conversation?.chatgptApiCheckpoint ?? null,
            domHistoryVerified: result.conversation?.chatgptDomHistoryVerified === CHATGPT_DOM_HISTORY_VERSION,
            messagesRevision: result.messagesRevision,
          }
        : null),
    });
  });

  router.register(CORE_MESSAGE_TYPES.UPSERT_CONVERSATION, async (msg) => {
    const payload = msg.payload || {};
    if (!payload.source) return router.err('missing conversation source');
    if (!payload.conversationKey) return router.err('missing conversationKey');
    const convo = await upsertConversation(payload);
    const requestedActivityAt = Number(payload.lastActivityAt);
    if (Number.isFinite(requestedActivityAt) && requestedActivityAt > 0) {
      fireAndForget(
        deps.onConversationChanged(
          convo.id,
          convo.__isNew
            ? AUTO_SYNC_CONVERSATION_CHANGED_REASONS.createConversation
            : AUTO_SYNC_CONVERSATION_CHANGED_REASONS.upsertConversation,
        ),
      );
    }
    return router.ok(convo);
  });

  router.register(CORE_MESSAGE_TYPES.UPDATE_CONVERSATION_URL, async (msg) => {
    const conversationId = Number(msg?.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      return invalidArgument('conversationId', 'invalid conversationId', msg?.conversationId);
    }
    const url = String(msg?.url || '').trim();
    if (!url) return invalidArgument('url', 'invalid url', msg?.url);
    try {
      const result = await updateConversationUrlById({
        conversationId,
        url,
        mergeExisting: msg?.mergeExisting === true,
      });
      if (result.status === 'updated' && result.changed) {
        fireAndForget(
          deps.onConversationChanged(
            result.conversationId,
            result.merged
              ? AUTO_SYNC_CONVERSATION_CHANGED_REASONS.mergeConversation
              : AUTO_SYNC_CONVERSATION_CHANGED_REASONS.upsertConversation,
          ),
        );
        fireAndForget(deps.onRemoteCleanupPending());
      }
      return router.ok(result);
    } catch (error: any) {
      const code = String(error?.code || '').trim();
      if (!code) throw error;
      return router.err(String(error?.message || code), {
        code,
        ...(error?.extra && typeof error.extra === 'object' ? error.extra : null),
      });
    }
  });

  router.register(CORE_MESSAGE_TYPES.MERGE_CONVERSATIONS, async (msg) => {
    const keepConversationId = Number(msg?.keepConversationId);
    const removeConversationId = Number(msg?.removeConversationId);
    if (!Number.isFinite(keepConversationId) || keepConversationId <= 0)
      return router.err('invalid keepConversationId');
    if (!Number.isFinite(removeConversationId) || removeConversationId <= 0)
      return router.err('invalid removeConversationId');
    if (keepConversationId === removeConversationId) {
      return router.ok({
        keptConversationId: keepConversationId,
        removedConversationId: removeConversationId,
        movedMessages: 0,
        movedImageCache: 0,
        merged: false,
      });
    }

    const res = await mergeConversationsByIds({ keepConversationId, removeConversationId });
    if (res?.merged === true) {
      fireAndForget(
        deps.onConversationChanged(keepConversationId, AUTO_SYNC_CONVERSATION_CHANGED_REASONS.mergeConversation),
      );
      fireAndForget(deps.onRemoteCleanupPending());
    }
    return router.ok(res);
  });

  router.register(CORE_MESSAGE_TYPES.SYNC_CONVERSATION_MESSAGES, async (msg) => {
    const conversationId = Number(msg.conversationId);
    if (!Number.isFinite(conversationId) || conversationId <= 0) return router.err('invalid conversationId');
    const rawMode = String(msg?.mode || '')
      .trim()
      .toLowerCase();
    if (rawMode && rawMode !== 'snapshot' && rawMode !== 'incremental' && rawMode !== 'append') {
      return router.err('invalid mode');
    }
    const mode = rawMode === 'incremental' ? 'incremental' : rawMode === 'append' ? 'append' : 'snapshot';
    const diff = msg?.diff && typeof msg.diff === 'object' ? msg.diff : null;
    const hasActivityAt = Object.prototype.hasOwnProperty.call(msg || {}, 'activityAt');
    const activityAt = hasActivityAt ? Number(msg?.activityAt) : undefined;
    if (hasActivityAt && (!Number.isFinite(activityAt) || Number(activityAt) <= 0)) {
      return router.err('invalid activityAt');
    }
    const sourceType =
      String(msg?.conversationSourceType || '')
        .trim()
        .toLowerCase() || 'chat';
    const conversationContentChanged = msg?.conversationContentChanged === true;

    let messages = Array.isArray(msg.messages) ? msg.messages : [];
    const needsDefaultUserAuthor = messages.some((message: any) => {
      if (!message || typeof message !== 'object') return false;
      const role = String(message.role || '')
        .trim()
        .toLowerCase();
      return role === 'user' && !String(message.authorName || '').trim();
    });
    if (needsDefaultUserAuthor) {
      try {
        const local = await storageGet([ABOUT_YOU_USER_NAME_STORAGE_KEY]);
        const aboutYouUserName =
          normalizeUserName(local?.[ABOUT_YOU_USER_NAME_STORAGE_KEY]) || DEFAULT_ABOUT_YOU_USER_NAME;

        messages = messages.map((message: any) => {
          if (!message || typeof message !== 'object') return message;
          const role = String(message.role || '')
            .trim()
            .toLowerCase();
          if (role !== 'user' || String(message.authorName || '').trim()) return message;
          return { ...message, authorName: aboutYouUserName };
        });
      } catch (_e) {
        // ignore: authorName is optional and will fallback during rendering
      }
    }
    let imageWarningFlags: string[] = [];
    let shouldScheduleChatImageBackfill = false;
    let chatImageMessageKeys: string[] = [];
    if (sourceType === 'article') {
      try {
        const local = await storageGet(['web_article_cache_images_enabled']);
        const keys =
          (mode === 'incremental' || mode === 'append') && diff
            ? new Set(
                [...(Array.isArray(diff.added) ? diff.added : []), ...(Array.isArray(diff.updated) ? diff.updated : [])]
                  .map((x) => String(x || '').trim())
                  .filter(Boolean),
              )
            : null;
        const inlined = await inlineChatImagesInMessages({
          conversationId,
          messages,
          onlyMessageKeys: keys,
          enableHttpImages: local?.web_article_cache_images_enabled === true,
        });
        messages = inlined.messages;
        imageWarningFlags = Array.isArray(inlined.warningFlags) ? inlined.warningFlags.slice() : [];
        if (
          inlined.inlinedCount > 0 ||
          inlined.downloadedCount > 0 ||
          inlined.fromCacheCount > 0 ||
          imageWarningFlags.length
        ) {
          console.info('[ImageInline]', {
            conversationId,
            mode,
            inlinedCount: inlined.inlinedCount,
            downloadedCount: inlined.downloadedCount,
            fromCacheCount: inlined.fromCacheCount,
            inlinedBytes: inlined.inlinedBytes,
            warningFlags: imageWarningFlags,
          });
        }
      } catch (error) {
        console.warn('[ImageInline] failed but capture continues', {
          conversationId,
          mode,
          error: error instanceof Error ? error.message : String(error || ''),
        });
      }
    } else if (sourceType === 'chat') {
      const restoreCachedChatgptImages = msg.deferRemoteSync !== true;
      const inlineKeys = new Set<string>();
      for (const message of messages) {
        const markdown = String(message?.contentMarkdown || '');
        if (
          message?.messageKey &&
          (/\]\(data:image\//i.test(markdown) || (restoreCachedChatgptImages && markdown.includes('chatgpt-file://')))
        ) {
          inlineKeys.add(String(message.messageKey));
        }
      }
      if (inlineKeys.size) {
        try {
          // Rasterized UI graphics are local data URLs; cache them even when remote image downloads are disabled.
          const inlined = await inlineChatImagesInMessages({
            conversationId,
            messages,
            onlyMessageKeys: inlineKeys,
            enableHttpImages: false,
            enableChatgptImages: restoreCachedChatgptImages,
          });
          messages = inlined.messages;
          imageWarningFlags = inlined.warningFlags.filter((flag) => flag !== 'chatgpt_images_cache_incomplete');
        } catch (_error) {
          // Keep the original image data in the message if local caching fails.
        }
      }
      chatImageMessageKeys = messages
        .filter((message: any) => message?.messageKey && hasCacheableChatImageReference(message.contentMarkdown))
        .map((message: any) => String(message.messageKey));
      shouldScheduleChatImageBackfill = msg.deferRemoteSync !== true && chatImageMessageKeys.length > 0;
    }

    const res = await syncConversationMessages(conversationId, messages, {
      mode,
      diff,
      ...(hasActivityAt ? { activityAt: Number(activityAt) } : null),
      ...(conversationContentChanged ? { conversationContentChanged: true } : null),
      ...(msg?.chatgptApiCheckpoint ? { checkpoint: msg.chatgptApiCheckpoint } : null),
      ...(typeof msg?.chatgptDomHistoryVerified === 'boolean'
        ? { domHistoryVerified: msg.chatgptDomHistoryVerified }
        : null),
      ...(msg?.trustedChatgptApiPartial === true ? { preserveCheckpointTail: true } : null),
      ...(msg?.verifiedChatgptApiTail === true
        ? {
            expectedCheckpoint: msg?.expectedCheckpoint,
            expectedMessagesRevision: msg?.expectedMessagesRevision,
          }
        : null),
      ...(msg?.verifiedChatgptApiTail === true || msg?.trustedChatgptApiPartial === true || msg?.chatgptApiCheckpoint
        ? { reportChanged: true }
        : null),
    });
    if (msg.deferRemoteSync !== true && (res.changed !== false || msg?.conversationMetadataChanged === true)) {
      fireAndForget(
        deps.onConversationChanged(conversationId, AUTO_SYNC_CONVERSATION_CHANGED_REASONS.syncConversationMessages),
      );
    }
    if (shouldScheduleChatImageBackfill && res.changed !== false) {
      try {
        await deps.scheduleImageBackfill(conversationId, chatImageMessageKeys);
      } catch (error) {
        console.warn('[ImageBackfill] enqueue failed but message persistence already succeeded', {
          conversationId,
          error: error instanceof Error ? error.message : String(error || ''),
        });
      }
    }
    return router.ok(imageWarningFlags.length ? { ...res, imageWarningFlags } : res);
  });

  router.register(CORE_MESSAGE_TYPES.ENQUEUE_CONVERSATION_IMAGE_BACKFILL, async (msg) => {
    const conversationId = Number(msg?.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return router.err('invalid conversationId');
    await deps.scheduleImageBackfill(conversationId);
    return router.ok({ conversationId });
  });

  router.register(CORE_MESSAGE_TYPES.BACKFILL_CONVERSATION_IMAGES, async (msg) => {
    const conversationId = Number(msg.conversationId);
    if (!Number.isFinite(conversationId) || conversationId <= 0) return router.err('invalid conversationId');
    const res = await backfillConversationImages({ conversationId });
    if (Number(res?.updatedMessages) > 0) {
      fireAndForget(deps.onConversationChanged(conversationId, AUTO_SYNC_CONVERSATION_CHANGED_REASONS.backfillImages));
    }
    return router.ok(res);
  });

  router.register(CORE_MESSAGE_TYPES.DELETE_CONVERSATIONS, async (msg) => {
    const ids = Array.isArray(msg.conversationIds) ? msg.conversationIds : [];
    const res = await deleteConversationsByIds(ids);
    if (Number((res as any)?.deletedConversations) > 0) fireAndForget(deps.onRemoteCleanupPending());
    return router.ok(res);
  });
}
