import { createSyncJobStore } from '@services/sync/sync-job-store';
import { createNotionSyncOrchestrator } from '@services/sync/notion/notion-sync-orchestrator.ts';
import { getNotionConnectionToken } from '@services/sync/notion/auth/token-store';
import { backgroundStorage as notionBackgroundStorage } from '@services/conversations/background/storage';
import * as notionDbManager from '@services/sync/notion/notion-db-manager.ts';
import * as notionSyncService from '@services/sync/notion/notion-sync-service.ts';

import {
  clearSyncStatus as clearObsidianSyncStatus,
  getSyncStatus as getObsidianSyncStatus,
  isRunActive as isObsidianRunActive,
  reconcileStartupSyncJob as reconcileObsidianStartupSyncJob,
  syncConversations as obsidianSyncConversations,
  testConnection as testObsidianConnection,
} from '@services/sync/obsidian/obsidian-sync-orchestrator.ts';

import {
  clearSyncStatus as clearFeishuSyncStatus,
  getSyncStatus as getFeishuSyncStatus,
  isRunActive as isFeishuRunActive,
  reconcileStartupSyncJob as reconcileFeishuStartupSyncJob,
  runExclusiveMaintenance as runFeishuExclusiveMaintenance,
  syncConversations as feishuSyncConversations,
} from '@services/sync/feishu/feishu-sync-orchestrator.ts';
import { createGithubSyncOrchestrator } from '@services/sync/github/github-sync-orchestrator';
import { createSiyuanSyncOrchestrator } from '@services/sync/siyuan/siyuan-sync-orchestrator';
import { createAutoSyncSchedulerCore, type AutoSyncScheduler } from '@services/sync/auto-sync/auto-sync-scheduler-core';
import { isSyncProviderEnabled } from '@services/sync/sync-provider-gate';
import { create, clear, isAlarmsAvailable } from '@platform/alarms/alarms';

import { conversationKinds } from '@services/protocols/conversation-kinds.ts';
import {
  createNotionAutoSyncScheduler,
  type NotionAutoSyncScheduler,
} from '@services/sync/auto-sync/notion-auto-sync-scheduler';
import {
  createObsidianAutoSyncScheduler,
  type ObsidianAutoSyncScheduler,
} from '@services/sync/auto-sync/obsidian-auto-sync-scheduler';
import {
  createFeishuAutoSyncScheduler,
  type FeishuAutoSyncScheduler,
} from '@services/sync/auto-sync/feishu-auto-sync-scheduler';
import {
  createGithubAutoSyncScheduler,
  type GithubAutoSyncScheduler,
} from '@services/sync/auto-sync/github-auto-sync-scheduler';
import {
  FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY,
  FEISHU_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
  GITHUB_AUTO_SYNC_CLEANUP_ALARM_NAME,
  GITHUB_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
  GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY,
  NOTION_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
  NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY,
  OBSIDIAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
  OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
  SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
  SIYUAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
  SIYUAN_AUTO_SYNC_QUEUE_STORAGE_KEY,
  type AutoSyncConversationChangedReason,
} from '@services/sync/auto-sync/auto-sync-keys';
import { storageGet, storageSet } from '@services/shared/storage';
import {
  AI_CHAT_IMAGE_BACKFILL_ALARM_NAME,
  createImageBackfillScheduler,
  type ImageBackfillScheduler,
} from '@services/conversations/background/image-backfill-scheduler';

type ExclusiveMaintenance = <T>(mutation: () => Promise<T>) => Promise<T>;

type SyncOwnershipSurface = {
  isRunActive: () => boolean;
  reconcileStartupSyncJob: () => Promise<unknown>;
};

type SyncMaintenanceSurface = {
  runExclusiveMaintenance: ExclusiveMaintenance;
};

export type NotionSyncOrchestrator = SyncOwnershipSurface &
  SyncMaintenanceSurface & {
    syncConversations: (input: { conversationIds?: unknown[]; instanceId: string; jobId?: string }) => Promise<unknown>;
    getSyncJobStatus: () => Promise<unknown>;
    clearSyncJobStatus: () => Promise<unknown>;
    runExclusiveConfigMutation: ExclusiveMaintenance;
  };

export type ObsidianSyncOrchestrator = SyncOwnershipSurface & {
  syncConversations: (input: {
    conversationIds?: unknown[];
    forceFullConversationIds?: unknown[];
    instanceId: string;
    jobId?: string;
  }) => Promise<unknown>;
  getSyncStatus: () => Promise<unknown>;
  clearSyncStatus: () => Promise<unknown>;
  testConnection: (input: { instanceId: string }) => Promise<unknown>;
};

export type FeishuSyncOrchestrator = SyncOwnershipSurface &
  SyncMaintenanceSurface & {
    syncConversations: (input: { conversationIds?: unknown[]; instanceId: string; jobId?: string }) => Promise<unknown>;
    getSyncStatus: () => Promise<unknown>;
    clearSyncStatus: () => Promise<unknown>;
  };

export type GithubSyncOrchestrator = ReturnType<typeof createGithubSyncOrchestrator>;

type BackgroundServices = {
  notionSyncOrchestrator: NotionSyncOrchestrator;
  obsidianSyncOrchestrator: ObsidianSyncOrchestrator;
  feishuSyncOrchestrator: FeishuSyncOrchestrator;
  githubSyncOrchestrator: GithubSyncOrchestrator;
  siyuanSyncOrchestrator: ReturnType<typeof createSiyuanSyncOrchestrator>;
  autoSync: {
    notionScheduler: NotionAutoSyncScheduler;
    obsidianScheduler: ObsidianAutoSyncScheduler;
    feishuScheduler: FeishuAutoSyncScheduler;
    githubScheduler: GithubAutoSyncScheduler;
    siyuanScheduler: AutoSyncScheduler;
    imageBackfillScheduler: ImageBackfillScheduler;
    onConversationChanged: (conversationId: number, reason: AutoSyncConversationChangedReason) => Promise<void>;
    onRemoteCleanupPending: () => Promise<void>;
    handleAlarm: (name: string) => Promise<void>;
  };
};

export function createBackgroundServices(deps: { getInstanceId: () => string }): BackgroundServices {
  const notionSyncJobStore = createSyncJobStore('notion');
  const notionSyncOrchestrator = createNotionSyncOrchestrator({
    tokenStore: { getToken: getNotionConnectionToken },
    storage: notionBackgroundStorage,
    conversationKinds,
    dbManager: notionDbManager,
    syncService: notionSyncService,
    jobStore: notionSyncJobStore,
  });

  const obsidianSyncOrchestrator: ObsidianSyncOrchestrator = {
    syncConversations: obsidianSyncConversations,
    getSyncStatus: getObsidianSyncStatus,
    clearSyncStatus: clearObsidianSyncStatus,
    testConnection: testObsidianConnection,
    isRunActive: isObsidianRunActive,
    reconcileStartupSyncJob: reconcileObsidianStartupSyncJob,
  };
  const feishuSyncOrchestrator: FeishuSyncOrchestrator = {
    syncConversations: feishuSyncConversations,
    getSyncStatus: getFeishuSyncStatus,
    clearSyncStatus: clearFeishuSyncStatus,
    isRunActive: isFeishuRunActive,
    runExclusiveMaintenance: runFeishuExclusiveMaintenance,
    reconcileStartupSyncJob: reconcileFeishuStartupSyncJob,
  };
  const githubSyncOrchestrator = createGithubSyncOrchestrator();
  const siyuanSyncOrchestrator = createSiyuanSyncOrchestrator();
  const siyuanScheduler = createAutoSyncSchedulerCore({
    queueStorageKey: SIYUAN_AUTO_SYNC_QUEUE_STORAGE_KEY,
    enabledStorageKey: SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
    alarmName: SIYUAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME,
    debounceMs: 60_000,
    maxBatchSize: 200,
    infra: {
      now: Date.now,
      storage: { get: storageGet, set: storageSet },
      alarms: { isAvailable: isAlarmsAvailable, create, clear },
    },
    getInstanceId: deps.getInstanceId,
    isProviderEnabled: () => isSyncProviderEnabled('siyuan'),
    syncConversations: async (conversationIds, instanceId) => {
      const { retryConversationIds } = await siyuanSyncOrchestrator.syncConversations({ conversationIds, instanceId });
      return { retryConversationIds, retryDelayMs: 300_000 };
    },
    getFailureRetryDelayMs: (error) =>
      (error as { code?: string })?.code === 'siyuan_sync_job_persist_failed' ? 60_000 : null,
  });

  const notionScheduler = createNotionAutoSyncScheduler({
    getInstanceId: deps.getInstanceId,
    notionSyncOrchestrator,
  });
  const obsidianScheduler = createObsidianAutoSyncScheduler({
    getInstanceId: deps.getInstanceId,
    obsidianSyncOrchestrator,
  });
  const feishuScheduler = createFeishuAutoSyncScheduler({
    getInstanceId: deps.getInstanceId,
    feishuSyncOrchestrator,
  });
  const githubScheduler = createGithubAutoSyncScheduler({ getInstanceId: deps.getInstanceId, githubSyncOrchestrator });
  const onConversationChanged = async (conversationId: number, reason: AutoSyncConversationChangedReason) => {
    const local = await storageGet([
      NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY,
      OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
      FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY,
      GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY,
      SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
    ]).catch(() => ({}));
    if ((local as any)?.[NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY] === true) {
      void notionScheduler.enqueue(conversationId, reason).catch(() => {});
    }
    if ((local as any)?.[OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY] === true) {
      void obsidianScheduler.enqueue(conversationId, reason).catch(() => {});
    }
    if ((local as any)?.[FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY] === true) {
      void feishuScheduler.enqueue(conversationId, reason).catch(() => {});
    }
    if ((local as any)?.[GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY] === true) {
      void githubScheduler.enqueue(conversationId, reason).catch(() => {});
    }
    if ((local as any)?.[SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY] === true) {
      void siyuanScheduler.enqueue(conversationId, reason).catch(() => {});
    }
  };
  const imageBackfillScheduler = createImageBackfillScheduler({ onConversationChanged });

  return {
    notionSyncOrchestrator,
    githubSyncOrchestrator,
    siyuanSyncOrchestrator,
    autoSync: {
      notionScheduler,
      obsidianScheduler,
      feishuScheduler,
      githubScheduler,
      siyuanScheduler,
      imageBackfillScheduler,
      onConversationChanged,
      onRemoteCleanupPending: async () => {
        await githubScheduler.scheduleCleanup();
      },
      handleAlarm: async (name: string) => {
        const alarmName = String(name || '').trim();
        if (alarmName === SIYUAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME) {
          await siyuanScheduler.flush();
          return;
        }
        if (alarmName === NOTION_AUTO_SYNC_DEBOUNCE_ALARM_NAME) {
          await notionScheduler.flush();
          return;
        }
        if (alarmName === OBSIDIAN_AUTO_SYNC_DEBOUNCE_ALARM_NAME) {
          await obsidianScheduler.flush();
          return;
        }
        if (alarmName === FEISHU_AUTO_SYNC_DEBOUNCE_ALARM_NAME) {
          await feishuScheduler.flush();
          return;
        }
        if (alarmName === GITHUB_AUTO_SYNC_DEBOUNCE_ALARM_NAME) {
          await githubScheduler.flush();
          return;
        }
        if (alarmName === GITHUB_AUTO_SYNC_CLEANUP_ALARM_NAME) {
          await githubScheduler.flushCleanup();
          return;
        }
        if (alarmName === AI_CHAT_IMAGE_BACKFILL_ALARM_NAME) {
          await imageBackfillScheduler.flush();
        }
      },
    },
    obsidianSyncOrchestrator,
    feishuSyncOrchestrator,
  };
}
