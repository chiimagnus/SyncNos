export type AlarmCreateInfo = {
  when?: number;
  delayInMinutes?: number;
  periodInMinutes?: number;
};

export type Alarm = {
  name: string;
  scheduledTime?: number;
};

function getAlarmsApi(): any | null {
  const anyGlobal = globalThis as any;
  return anyGlobal.browser?.alarms ?? anyGlobal.chrome?.alarms ?? null;
}

export function isAlarmsAvailable(): boolean {
  const api = getAlarmsApi();
  return !!api?.create && !!api?.onAlarm?.addListener;
}

export async function create(name: string, info: AlarmCreateInfo): Promise<boolean> {
  const api = getAlarmsApi();
  if (!api?.create) return false;
  await api.create(name, info);
  return true;
}

export async function clear(name: string): Promise<boolean> {
  const anyGlobal = globalThis as any;
  const chrome = anyGlobal.chrome;
  if (chrome?.alarms?.clear) {
    return new Promise<boolean>((resolve, reject) => {
      chrome.alarms.clear(name, (wasCleared: boolean) => {
        const error = chrome.runtime?.lastError;
        if (error) reject(new Error(String(error.message || error)));
        else resolve(wasCleared === true);
      });
    });
  }
  const api = anyGlobal.browser?.alarms;
  return api?.clear ? (await api.clear(name)) === true : false;
}

export function onAlarm(listener: (alarm: Alarm) => void): () => void {
  const api = getAlarmsApi();
  if (!api?.onAlarm?.addListener || !api?.onAlarm?.removeListener) return () => {};
  try {
    api.onAlarm.addListener(listener);
  } catch (_e) {
    return () => {};
  }
  return () => {
    try {
      api.onAlarm.removeListener(listener);
    } catch (_e) {
      // ignore
    }
  };
}
