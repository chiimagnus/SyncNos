import { normalizeSyncConversationId, normalizeSyncConversationIds } from '@services/sync/sync-conversation-ids';

export type AutoSyncSchedulerInfra = {
  now: () => number;
  storage: {
    get: (keys: string[]) => Promise<Record<string, unknown>>;
    set: (patch: Record<string, unknown>) => Promise<void>;
  };
  alarms: {
    isAvailable: () => boolean;
    create: (name: string, info: { when: number; periodInMinutes?: number }) => Promise<boolean>;
    clear: (name: string) => Promise<boolean>;
  };
};

export type AutoSyncScheduler = {
  enqueue: (conversationId: number, reason: string) => Promise<void>;
  flush: () => Promise<void>;
};

type AutoSyncRunResult = { retryConversationIds: number[]; retryDelayMs: number };

type QueueMap = Record<string, number>;

export function normalizeAutoSyncQueue(value: unknown): QueueMap {
  if (!value || typeof value !== 'object') return {};
  const out: QueueMap = {};
  for (const [key, rawDueAt] of Object.entries(value as Record<string, unknown>)) {
    const conversationId = normalizeSyncConversationId(key);
    if (conversationId == null) continue;
    const dueAt = Number(rawDueAt);
    if (!Number.isFinite(dueAt) || dueAt <= 0) continue;
    out[String(conversationId)] = Math.floor(dueAt);
  }
  return out;
}

function pickEarliestDueAt(queue: QueueMap): number | null {
  let earliest: number | null = null;
  for (const dueAt of Object.values(queue)) {
    const value = Number(dueAt);
    if (!Number.isFinite(value) || value <= 0) continue;
    if (earliest == null || value < earliest) earliest = value;
  }
  return earliest;
}

function isAlreadyRunningError(error: unknown): boolean {
  return String((error as any)?.code || '').trim() === 'sync_already_running';
}

export function createAutoSyncSchedulerCore(config: {
  queueStorageKey: string;
  enabledStorageKey: string;
  alarmName: string;
  debounceMs: number;
  maxBatchSize: number;
  infra: AutoSyncSchedulerInfra;
  getInstanceId: () => string;
  isProviderEnabled: () => Promise<boolean>;
  syncConversations: (conversationIds: number[], instanceId: string) => Promise<void | AutoSyncRunResult>;
  getFailureRetryDelayMs?: (error: unknown) => number | null | undefined;
  flushWhenAlarmsUnavailable?: boolean;
}): AutoSyncScheduler {
  const {
    queueStorageKey,
    enabledStorageKey,
    alarmName,
    debounceMs,
    maxBatchSize,
    infra,
    getInstanceId,
    isProviderEnabled,
    syncConversations,
    getFailureRetryDelayMs,
    flushWhenAlarmsUnavailable = true,
  } = config;

  const readQueue = async (): Promise<QueueMap> => {
    const res = await infra.storage.get([queueStorageKey]);
    return normalizeAutoSyncQueue((res as any)?.[queueStorageKey]);
  };

  const writeQueue = async (queue: QueueMap): Promise<void> => {
    await infra.storage.set({ [queueStorageKey]: queue });
  };

  const scheduleNextAlarm = async (queue: QueueMap): Promise<void> => {
    const earliestDueAt = pickEarliestDueAt(queue);
    if (earliestDueAt == null) {
      if (infra.alarms.isAvailable()) await infra.alarms.clear(alarmName);
      return;
    }
    if (!infra.alarms.isAvailable()) return;
    await infra.alarms.create(alarmName, { when: earliestDueAt });
  };

  // Serialize durable queue transitions, not remote sync work.
  let queueTail: Promise<unknown> = Promise.resolve();
  let activeDue: QueueMap = {};
  const mutateQueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queueTail.then(task);
    queueTail = run.catch(() => {});
    return run;
  };

  const enqueue = async (conversationId: number, _reason: string) => {
    const id = normalizeSyncConversationId(conversationId);
    if (id == null) return;

    const local = await infra.storage.get([enabledStorageKey]);
    if (local[enabledStorageKey] !== true || !(await isProviderEnabled())) return;

    await mutateQueue(async () => {
      const queue = await readQueue();
      const key = String(id);
      const prevDueAt = queue[key];
      // A new event must not share the identity of an in-flight event.
      const nextDueAt = Math.max(
        infra.now() + debounceMs,
        prevDueAt != null && prevDueAt === activeDue[key] ? prevDueAt + 1 : 0,
      );
      const nextQueue = prevDueAt != null && prevDueAt >= nextDueAt ? queue : { ...queue, [key]: nextDueAt };
      if (nextQueue !== queue) await writeQueue(nextQueue);
      if (!Object.keys(activeDue).length) await scheduleNextAlarm(nextQueue);
    });

    // Best-effort fallback when `alarms` API is unavailable: we cannot wake the
    // background to flush at `dueAt`, so we opportunistically flush any due
    // items whenever we have an activity signal (enqueue).
    if (!infra.alarms.isAvailable() && flushWhenAlarmsUnavailable) {
      await flush();
    }
  };

  let flushRun: Promise<void> | null = null;

  const flushOnce = async () => {
    const now = infra.now();
    const instanceId = getInstanceId();
    await mutateQueue(async () => {
      const queue = await readQueue();
      activeDue = Object.fromEntries(
        Object.entries(queue)
          .filter(([, dueAt]) => dueAt <= now)
          .sort(([, a], [, b]) => a - b)
          .slice(0, maxBatchSize),
      );
      if (!Object.keys(activeDue).length) {
        await scheduleNextAlarm(queue);
      } else if (infra.alarms.isAvailable()) {
        // Keep a wake-up armed until this batch is durably acknowledged. A
        // one-shot alarm is consumed before a worker can finish remote I/O.
        await infra.alarms.create(alarmName, { when: infra.now() + 60_000, periodInMinutes: 1 });
      }
    });
    const dueConversationIds = normalizeSyncConversationIds(Object.keys(activeDue));
    if (!dueConversationIds.length) return;

    const local = await infra.storage.get([enabledStorageKey]);
    const enabled = local[enabledStorageKey] === true && (await isProviderEnabled());
    const retries: QueueMap = {};
    if (enabled) {
      try {
        const outcome = await syncConversations(dueConversationIds, instanceId);
        for (const conversationId of outcome?.retryConversationIds || []) {
          retries[String(conversationId)] = infra.now() + outcome!.retryDelayMs;
        }
      } catch (error) {
        const alreadyRunning = isAlreadyRunningError(error);
        const retryDelayMs = alreadyRunning ? debounceMs : Number(getFailureRetryDelayMs?.(error));
        if (alreadyRunning || (Number.isFinite(retryDelayMs) && retryDelayMs > 0)) {
          for (const id of dueConversationIds) retries[String(id)] = infra.now() + Math.floor(retryDelayMs);
        }
      }
    }

    // Acknowledgement can consume only the exact events this run captured.
    // Keep newer events and unrelated conversations intact.
    await mutateQueue(async () => {
      const queue = await readQueue();
      for (const [key, dueAt] of Object.entries(activeDue)) {
        if (queue[key] !== dueAt) continue;
        if (key in retries) queue[key] = retries[key];
        else delete queue[key];
      }
      await writeQueue(queue);
      activeDue = {};
      await scheduleNextAlarm(queue);
    });
  };

  const flush = () => {
    if (flushRun) return flushRun;
    const run = flushOnce()
      .catch(async (error) => {
        // Storage and scheduling failures are not provider failures. Keep durable
        // work intact and allow a later alarm to recover it.
        if (infra.alarms.isAvailable()) {
          await mutateQueue(async () => {
            activeDue = {};
            await infra.alarms.create(alarmName, { when: infra.now() + 60_000 });
          }).catch(() => {});
        }
        throw error;
      })
      .finally(() => {
        activeDue = {};
        if (flushRun === run) flushRun = null;
      });
    flushRun = run;
    return run;
  };

  return { enqueue, flush };
}
