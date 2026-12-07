import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createAutoSyncSchedulerCore,
  normalizeAutoSyncQueue,
  type AutoSyncSchedulerInfra,
} from '@services/sync/auto-sync/auto-sync-scheduler-core';

function makeInfra(startNow = 1_000_000) {
  let now = startNow;
  const storage: Record<string, any> = {};
  const alarm = {
    name: '',
    when: 0,
    cleared: false,
    periodInMinutes: undefined as number | undefined,
  };

  const infra: AutoSyncSchedulerInfra = {
    now: () => now,
    storage: {
      get: async (keys) => {
        const out: Record<string, any> = {};
        for (const key of keys) out[key] = storage[key];
        return out;
      },
      set: async (patch) => {
        Object.assign(storage, patch);
      },
    },
    alarms: {
      isAvailable: () => true,
      create: async (name, info) => {
        alarm.name = name;
        alarm.when = info.when;
        alarm.periodInMinutes = info.periodInMinutes;
        alarm.cleared = false;
        return true;
      },
      clear: async (name) => {
        if (alarm.name === name) alarm.cleared = true;
        return true;
      },
    },
  };

  return {
    infra,
    storage,
    alarm,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe('auto-sync-scheduler-core', () => {
  const QUEUE_KEY = 'queue_key';
  const ENABLED_KEY = 'enabled_key';
  const ALARM_NAME = 'alarm_name';

  let infraPack: ReturnType<typeof makeInfra>;
  let isProviderEnabled: ReturnType<typeof vi.fn>;
  let syncConversations: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    infraPack = makeInfra();
    isProviderEnabled = vi.fn().mockResolvedValue(true);
    syncConversations = vi.fn().mockResolvedValue(undefined);
  });

  it('keeps a periodic wake-up armed during in-flight remote work and restores a one-shot alarm afterward', async () => {
    const now = infraPack.infra.now();
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': now };
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    syncConversations.mockImplementationOnce(async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 10_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-recovery',
      isProviderEnabled,
      syncConversations,
    });
    const running = scheduler.flush();
    await entered;
    expect(infraPack.alarm).toMatchObject({ when: now + 60_000, periodInMinutes: 1 });
    await scheduler.enqueue(2, 'new-event');
    expect(infraPack.alarm.periodInMinutes).toBe(1);
    expect(scheduler.flush()).toBe(running);
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now, '2': now + 10_000 });
    release();
    await running;
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '2': now + 10_000 });
    expect(infraPack.alarm.periodInMinutes).toBeUndefined();
    expect(infraPack.alarm.when).toBe(now + 10_000);
    infraPack.advance(10_000);
    await scheduler.flush();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
    expect(infraPack.alarm.cleared).toBe(true);
  });

  it('drains 10,000 persisted events after a restart without losing or duplicating IDs', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, i) => [String(i + 1), infraPack.infra.now()]),
    );
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 10_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'restarted',
      isProviderEnabled,
      syncConversations,
    });
    for (let i = 0; i < 50; i++) await scheduler.flush();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
    expect(syncConversations).toHaveBeenCalledTimes(50);
    const ids = syncConversations.mock.calls.flatMap(([batch]) => batch);
    expect(ids).toHaveLength(10_000);
    expect(new Set(ids).size).toBe(10_000);
    expect(infraPack.alarm.cleared).toBe(true);
  });

  it('exports the same queue normalization used by scheduler reads', () => {
    expect(
      normalizeAutoSyncQueue({
        '7': 123.9,
        '1.5': 10,
        invalid: 20,
        '8': -1,
        '9': '250',
      }),
    ).toEqual({ '7': 123, '9': 250 });
  });

  it('does not floor fractional ids into another conversation', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1.5': infraPack.infra.now() - 1 };
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-fractional',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.enqueue(2.5, 'invalid');
    await scheduler.flush();

    expect(syncConversations).not.toHaveBeenCalled();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1.5': infraPack.infra.now() - 1 });
  });

  it('propagates queue persistence failures to the caller', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.infra.storage.set = vi.fn().mockRejectedValue(new Error('storage write failed'));
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-storage-failure',
      isProviderEnabled,
      syncConversations,
    });

    await expect(scheduler.enqueue(1, 'a')).rejects.toThrow('storage write failed');
  });

  it('does not overwrite a durable queue when reading that queue fails', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '9': infraPack.infra.now() + 30_000 };
    const originalGet = infraPack.infra.storage.get;
    infraPack.infra.storage.get = vi.fn(async (keys) => {
      if (keys.includes(QUEUE_KEY)) throw new Error('queue read failed');
      return await originalGet(keys);
    });
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-storage-read-failure',
      isProviderEnabled,
      syncConversations,
    });

    await expect(scheduler.enqueue(1, 'a')).rejects.toThrow('queue read failed');
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '9': infraPack.infra.now() + 30_000 });
  });

  it('updates dueAt on repeated enqueue for same conversation', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-1',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.enqueue(1, 'a');
    const firstDueAt = infraPack.storage[QUEUE_KEY]['1'];
    infraPack.advance(5_000);
    await scheduler.enqueue(1, 'b');
    const secondDueAt = infraPack.storage[QUEUE_KEY]['1'];
    expect(secondDueAt).toBeGreaterThan(firstDueAt);
  });

  it.each([false, true])('preserves concurrent enqueues during flush (retry=%s)', async (retry) => {
    const now = infraPack.infra.now();
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': now };
    let finish!: (value: any) => void;
    syncConversations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 0,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'concurrent',
      isProviderEnabled,
      syncConversations,
    });

    const run = scheduler.flush();
    await vi.waitFor(() => expect(syncConversations).toHaveBeenCalledTimes(1));
    await Promise.all([scheduler.enqueue(1, 'new revision'), scheduler.enqueue(2, 'new conversation')]);
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now + 1, '2': now });
    finish(retry ? { retryConversationIds: [1], retryDelayMs: 60_000 } : undefined);
    await run;
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now + 1, '2': now });
    infraPack.advance(1);
    await scheduler.flush();
    expect(syncConversations).toHaveBeenLastCalledWith([1, 2], 'concurrent');
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
  });

  it('retains queued work when reading provider settings fails', async () => {
    const now = infraPack.infra.now();
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': now };
    isProviderEnabled.mockRejectedValueOnce(new Error('settings read failed'));
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 0,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'settings-failure',
      isProviderEnabled,
      syncConversations,
    });
    await expect(scheduler.flush()).rejects.toThrow('settings read failed');
    expect(syncConversations).not.toHaveBeenCalled();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now });
    expect(infraPack.alarm.when).toBe(now + 60_000);
    await scheduler.flush();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
  });

  it('schedules alarm at earliest dueAt across ids', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-1',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.enqueue(1, 'a'); // due at now+60s
    infraPack.advance(10_000);
    await scheduler.enqueue(2, 'a'); // due at now+60s, later than id1
    expect(infraPack.alarm.name).toBe(ALARM_NAME);
    expect(infraPack.alarm.when).toBe(infraPack.storage[QUEUE_KEY]['1']);
  });

  it('flush rereads the current future queue and rebuilds only its current earliest alarm', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    const now = infraPack.infra.now();
    infraPack.storage[QUEUE_KEY] = { '1': now + 30_000, '2': now + 10_000 };
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-future',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.flush();

    expect(syncConversations).not.toHaveBeenCalled();
    expect(infraPack.alarm).toMatchObject({ name: ALARM_NAME, when: now + 10_000, cleared: false });
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now + 30_000, '2': now + 10_000 });
  });

  it('preserves only failed due ids returned by a partial batch run', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    const now = infraPack.infra.now();
    infraPack.storage[QUEUE_KEY] = { '1': now, '2': now, '3': now + 10_000 };
    syncConversations.mockResolvedValueOnce({ retryConversationIds: [2], retryDelayMs: 60_000 });
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 0,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'partial-batch',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.flush();

    expect(syncConversations).toHaveBeenCalledWith([1, 2], 'partial-batch');
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '2': now + 60_000, '3': now + 10_000 });
    expect(infraPack.alarm.when).toBe(now + 10_000);
  });

  it('flush processes due items and removes them from queue', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1, '2': infraPack.infra.now() + 10_000 };
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-2',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.flush();
    expect(syncConversations).toHaveBeenCalledWith([1], 'i-2');
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '2': infraPack.storage[QUEUE_KEY]['2'] });
  });

  it('flush does not sync when provider is disabled, but clears due items', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };
    isProviderEnabled.mockResolvedValue(false);
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-3',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.flush();
    expect(syncConversations).not.toHaveBeenCalled();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
  });

  it('dedupes concurrent flush calls (non-reentrant)', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };

    let resolveSync: (() => void) | null = null;
    const syncPromise = new Promise<void>((resolve) => {
      resolveSync = resolve;
    });
    let markSyncCalled: (() => void) | null = null;
    const syncCalled = new Promise<void>((resolve) => {
      markSyncCalled = resolve;
    });
    syncConversations.mockImplementation(() => {
      markSyncCalled?.();
      return syncPromise;
    });

    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-6',
      isProviderEnabled,
      syncConversations,
    });

    const p1 = scheduler.flush();
    const p2 = scheduler.flush();
    expect(p2).toBe(p1);
    await syncCalled;
    expect(syncConversations).toHaveBeenCalledTimes(1);

    resolveSync?.();
    await p1;
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
  });

  it('keeps queue when sync_already_running is thrown (reschedules due items)', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };
    const err: any = new Error('sync already in progress');
    err.code = 'sync_already_running';
    syncConversations.mockRejectedValue(err);

    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-4',
      isProviderEnabled,
      syncConversations,
    });

    const before = infraPack.storage[QUEUE_KEY]['1'];
    await scheduler.flush();
    const after = infraPack.storage[QUEUE_KEY]['1'];
    expect(after).toBeGreaterThan(before);
  });

  it('does not classify a message-only error as an ownership conflict', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };
    syncConversations.mockRejectedValue(new Error('sync already in progress'));

    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-message-only',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.flush();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
  });

  it('optionally retains due items with a caller-defined retry delay after sync failure', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1, '2': infraPack.infra.now() + 30_000 };
    const err: any = new Error('temporary failure');
    err.code = 'temporary';
    syncConversations.mockRejectedValue(err);
    const getFailureRetryDelayMs = vi.fn(() => 120_000);
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-retry',
      isProviderEnabled,
      syncConversations,
      getFailureRetryDelayMs,
    });

    const now = infraPack.infra.now();
    await scheduler.flush();

    expect(getFailureRetryDelayMs).toHaveBeenCalledWith(err);
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now + 120_000, '2': now + 30_000 });
    expect(infraPack.alarm.when).toBe(now + 30_000);
  });

  it.each([1, 199, 200, 201, 401, 1000])(
    'retains every one of %i enqueues and drains in bounded batches',
    async (count) => {
      infraPack.storage[ENABLED_KEY] = true;
      const scheduler = createAutoSyncSchedulerCore({
        queueStorageKey: QUEUE_KEY,
        enabledStorageKey: ENABLED_KEY,
        alarmName: ALARM_NAME,
        debounceMs: 0,
        maxBatchSize: 200,
        infra: infraPack.infra,
        getInstanceId: () => 'i-capacity',
        isProviderEnabled,
        syncConversations,
      });
      await Promise.all(Array.from({ length: count }, (_, index) => scheduler.enqueue(index + 1, 'bulk')));
      expect(Object.keys(infraPack.storage[QUEUE_KEY])).toHaveLength(count);
      for (let batch = 0; batch < Math.ceil(count / 200); batch += 1) await scheduler.flush();
      expect(infraPack.storage[QUEUE_KEY]).toEqual({});
      const ids = syncConversations.mock.calls.flatMap(([batch]) => {
        expect(batch.length).toBeLessThanOrEqual(200);
        return batch;
      });
      expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
      expect(infraPack.alarm.cleared).toBe(true);
    },
  );

  it.each(['partial', 'throw', 'busy'])('computes retry deadlines after a slow %s outcome', async (kind) => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };
    syncConversations.mockImplementationOnce(async () => {
      infraPack.advance(900_000);
      if (kind === 'partial') return { retryConversationIds: [1], retryDelayMs: 60_000 };
      throw Object.assign(new Error('failed'), { code: kind === 'busy' ? 'sync_already_running' : 'network' });
    });
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-slow',
      isProviderEnabled,
      syncConversations,
      getFailureRetryDelayMs: () => 60_000,
    });
    await scheduler.flush();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': infraPack.infra.now() + 60_000 });
    expect(infraPack.alarm.when).toBe(infraPack.infra.now() + 60_000);
  });

  it('preserves existing failure removal behavior when no retry policy is configured', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };
    syncConversations.mockRejectedValue(new Error('ordinary provider failure'));
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-default',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.flush();

    expect(infraPack.storage[QUEUE_KEY]).toEqual({});
  });

  it('can persist enqueue without synchronously flushing when alarms are unavailable', async () => {
    infraPack.storage[ENABLED_KEY] = true;
    (infraPack.infra.alarms as any).isAvailable = () => false;
    const now = infraPack.infra.now();
    infraPack.storage[QUEUE_KEY] = { '1': now - 1 };
    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 0,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-no-fallback',
      isProviderEnabled,
      syncConversations,
      flushWhenAlarmsUnavailable: false,
    });

    await scheduler.enqueue(2, 'activity');

    expect(syncConversations).not.toHaveBeenCalled();
    expect(infraPack.storage[QUEUE_KEY]).toEqual({ '1': now - 1, '2': now });
  });

  it('flushes due items on enqueue when alarms are unavailable (best-effort fallback)', async () => {
    infraPack.storage[ENABLED_KEY] = true;

    // Make alarms unavailable.
    (infraPack.infra.alarms as any).isAvailable = () => false;

    // Seed a due item (e.g. queued while background was asleep).
    infraPack.storage[QUEUE_KEY] = { '1': infraPack.infra.now() - 1 };

    const scheduler = createAutoSyncSchedulerCore({
      queueStorageKey: QUEUE_KEY,
      enabledStorageKey: ENABLED_KEY,
      alarmName: ALARM_NAME,
      debounceMs: 60_000,
      maxBatchSize: 200,
      infra: infraPack.infra,
      getInstanceId: () => 'i-5',
      isProviderEnabled,
      syncConversations,
    });

    await scheduler.enqueue(2, 'activity');
    expect(syncConversations).toHaveBeenCalledWith([1], 'i-5');
  });
});
