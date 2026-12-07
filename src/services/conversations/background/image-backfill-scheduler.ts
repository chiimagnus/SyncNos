import { create, clear, isAlarmsAvailable } from '@platform/alarms/alarms';
import { backfillConversationImages } from '@services/conversations/background/image-backfill-job';
import { storageGet, storageSet } from '@services/shared/storage';
import {
  AUTO_SYNC_CONVERSATION_CHANGED_REASONS,
  type AutoSyncConversationChangedReason,
} from '@services/sync/auto-sync/auto-sync-keys';
import {
  createAutoSyncSchedulerCore,
  normalizeAutoSyncQueue,
  type AutoSyncScheduler,
  type AutoSyncSchedulerInfra,
} from '@services/sync/auto-sync/auto-sync-scheduler-core';

export const AI_CHAT_IMAGE_BACKFILL_QUEUE_STORAGE_KEY = 'ai_chat_image_backfill_queue_v1';
export const AI_CHAT_IMAGE_BACKFILL_ALARM_NAME = 'syncnos_ai_chat_image_backfill';
const AI_CHAT_IMAGE_CACHE_ENABLED_STORAGE_KEY = 'ai_chat_cache_images_enabled';
const AI_CHAT_IMAGE_BACKFILL_MAX_BATCH_SIZE = 200;
const AI_CHAT_IMAGE_BACKFILL_RETRY_DELAY_MS = 60_000;

export type ImageBackfillScheduler = AutoSyncScheduler & {
  enqueueWithKeys: (conversationId: number, messageKeys: string[]) => Promise<void>;
};

export function createImageBackfillScheduler(
  deps: {
    onConversationChanged: (conversationId: number, reason: AutoSyncConversationChangedReason) => void | Promise<void>;
  },
  infraOverrides?: Partial<AutoSyncSchedulerInfra>,
): ImageBackfillScheduler {
  const infra: AutoSyncSchedulerInfra = {
    now: () => Date.now(),
    storage: { get: storageGet as any, set: storageSet as any },
    alarms: {
      isAvailable: () => isAlarmsAvailable(),
      create: (name, info) => create(name, info),
      clear: (name) => clear(name),
    },
    ...infraOverrides,
  };

  const pendingKeysByConversation = new Map<number, Set<string>>();
  let enqueueTail: Promise<void> = Promise.resolve();
  const scheduler = createAutoSyncSchedulerCore({
    queueStorageKey: AI_CHAT_IMAGE_BACKFILL_QUEUE_STORAGE_KEY,
    enabledStorageKey: AI_CHAT_IMAGE_CACHE_ENABLED_STORAGE_KEY,
    alarmName: AI_CHAT_IMAGE_BACKFILL_ALARM_NAME,
    debounceMs: 0,
    maxBatchSize: AI_CHAT_IMAGE_BACKFILL_MAX_BATCH_SIZE,
    infra,
    getInstanceId: () => 'image-backfill',
    isProviderEnabled: async () => true,
    flushWhenAlarmsUnavailable: false,
    syncConversations: async (conversationIds) => {
      const retryConversationIds: number[] = [];
      for (const conversationId of conversationIds) {
        const pending = pendingKeysByConversation.get(conversationId);
        const messageKeys = pending?.size ? Array.from(pending) : undefined;
        try {
          const result = await backfillConversationImages({
            conversationId,
            ...(messageKeys ? { messageKeys } : null),
          });
          if (result.warningFlags.includes('chatgpt_images_cache_incomplete')) {
            retryConversationIds.push(conversationId);
          } else if (pendingKeysByConversation.get(conversationId) === pending) {
            pendingKeysByConversation.delete(conversationId);
          }
          if (Number(result.updatedMessages) > 0) {
            await deps.onConversationChanged(conversationId, AUTO_SYNC_CONVERSATION_CHANGED_REASONS.backfillImages);
          }
        } catch (_error) {
          retryConversationIds.push(conversationId);
        }
      }
      return { retryConversationIds, retryDelayMs: AI_CHAT_IMAGE_BACKFILL_RETRY_DELAY_MS };
    },
  });
  const enqueue = (conversationId: number, reason: string, messageKeys: string[] = []) => {
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return Promise.resolve();
    const keys = messageKeys.map((key) => String(key || '').trim()).filter(Boolean);
    // Serialize hint ownership with the durable enqueue. Missing hints always
    // mean full recovery; a later scoped event must never narrow a full job.
    const run = enqueueTail.then(async () => {
      const persisted = await infra.storage.get([
        AI_CHAT_IMAGE_CACHE_ENABLED_STORAGE_KEY,
        AI_CHAT_IMAGE_BACKFILL_QUEUE_STORAGE_KEY,
      ]);
      if (persisted[AI_CHAT_IMAGE_CACHE_ENABLED_STORAGE_KEY] !== true) {
        pendingKeysByConversation.delete(conversationId);
        return;
      }
      const queue = normalizeAutoSyncQueue(persisted[AI_CHAT_IMAGE_BACKFILL_QUEUE_STORAGE_KEY]);
      const pending = pendingKeysByConversation.get(conversationId);
      if (!keys.length || (!pending && Object.hasOwn(queue, String(conversationId)))) {
        pendingKeysByConversation.delete(conversationId);
      } else {
        // Replace rather than mutate the hint: completion of an older run
        // cannot consume keys enqueued during that run, including equal keys.
        pendingKeysByConversation.set(conversationId, new Set([...(pending || []), ...keys]));
      }
      try {
        await scheduler.enqueue(conversationId, reason);
      } catch (error) {
        pendingKeysByConversation.delete(conversationId);
        throw error;
      }
    });
    enqueueTail = run.catch(() => {});
    return run;
  };

  return {
    enqueue: (conversationId, reason) => enqueue(conversationId, reason),
    flush: scheduler.flush,
    enqueueWithKeys: (conversationId, messageKeys) => enqueue(conversationId, 'chat_image', messageKeys),
  };
}
