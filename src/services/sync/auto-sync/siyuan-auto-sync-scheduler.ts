import { create, clear, isAlarmsAvailable } from '@platform/alarms/alarms';
import { storageGet, storageSet } from '@services/shared/storage';
import { isSyncProviderEnabled } from '@services/sync/sync-provider-gate';

import type { SiyuanSyncOrchestrator } from '@services/bootstrap/background-services';
import {
  SIYUAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
  SIYUAN_AUTO_SYNC_DEBOUNCE_MS,
  SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
  SIYUAN_AUTO_SYNC_QUEUE_MAX_ITEMS,
  SIYUAN_AUTO_SYNC_QUEUE_STORAGE_KEY,
} from '@services/sync/auto-sync/auto-sync-keys';
import {
  createAutoSyncSchedulerCore,
  type AutoSyncScheduler,
  type AutoSyncSchedulerInfra,
} from '@services/sync/auto-sync/auto-sync-scheduler-core';

export type SiyuanAutoSyncScheduler = AutoSyncScheduler;

export function createSiyuanAutoSyncScheduler(
  deps: {
    getInstanceId: () => string;
    siyuanSyncOrchestrator: SiyuanSyncOrchestrator;
  },
  infraOverrides?: Partial<AutoSyncSchedulerInfra>,
): SiyuanAutoSyncScheduler {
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

  return createAutoSyncSchedulerCore({
    queueStorageKey: SIYUAN_AUTO_SYNC_QUEUE_STORAGE_KEY,
    enabledStorageKey: SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
    alarmName: SIYUAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
    debounceMs: SIYUAN_AUTO_SYNC_DEBOUNCE_MS,
    maxItems: SIYUAN_AUTO_SYNC_QUEUE_MAX_ITEMS,
    infra,
    getInstanceId: deps.getInstanceId,
    isProviderEnabled: () => isSyncProviderEnabled('siyuan'),
    syncConversations: (conversationIds, instanceId) =>
      deps.siyuanSyncOrchestrator.syncConversations({ conversationIds, instanceId }) as any,
    getFailureRetryDelayMs: (error) =>
      String((error as any)?.code || '').trim() === 'siyuan_sync_job_persist_failed'
        ? SIYUAN_AUTO_SYNC_DEBOUNCE_MS
        : null,
  });
}
