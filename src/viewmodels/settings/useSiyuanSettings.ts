import { useEffect, useState } from 'react';
import { t } from '@i18n';
import {
  getSiyuanConfiguration,
  listSiyuanNotebooks,
  saveSiyuanConfiguration,
  testSiyuanConnection,
  type SiyuanSettings,
} from '@services/sync/repo';
import { isAutoSyncEnabled, setAutoSyncEnabled } from '@services/sync/auto-sync/auto-sync-settings';
import { isSyncProviderEnabled, setSyncProviderEnabled } from '@services/sync/sync-provider-gate';

export function useSiyuanSettings() {
  const [settings, setSettings] = useState<SiyuanSettings | null>(null);
  const [draft, setDraft] = useState({ baseUrl: '', parentId: '', token: '' });
  const [notebooks, setNotebooks] = useState<Awaited<ReturnType<typeof listSiyuanNotebooks>>['notebooks']>([]);
  const [syncEnabled, setEnabled] = useState(false);
  const [autoSyncEnabled, setAutoEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const applySettings = (config: SiyuanSettings) => {
    setSettings(config);
    setDraft({ baseUrl: config.baseUrl, parentId: config.parentId, token: '' });
  };

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [config, enabled, autoEnabled] = await Promise.all([
          getSiyuanConfiguration(),
          isSyncProviderEnabled('siyuan'),
          isAutoSyncEnabled('siyuan'),
        ]);
        if (!active) return;
        applySettings(config);
        setEnabled(enabled);
        setAutoEnabled(autoEnabled);
        if (enabled && config.tokenPresent) {
          const result = await listSiyuanNotebooks();
          if (!active) return;
          setNotebooks(result.notebooks);
          setConnected(true);
        }
      } catch (failure) {
        if (active) setError(failure instanceof Error ? failure.message : t('siyuanSettingsLoadFailed'));
      } finally {
        if (active) setBusy(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setStatus('');
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('statusError'));
    } finally {
      setBusy(false);
    }
  }

  async function discover() {
    setConnected(false);
    const result = await listSiyuanNotebooks();
    setNotebooks(result.notebooks);
    setConnected(true);
    if (!result.notebooks.length) setStatus(t('siyuanNoOpenNotebooks'));
  }

  function save(field: keyof typeof draft) {
    if (!settings) return;
    const value = draft[field].trim();
    if (field === 'token' ? !value : value === settings[field]) return;
    return run(async () => {
      const result = await saveSiyuanConfiguration({ [field]: value });
      applySettings(result);
      if (field === 'baseUrl' || field === 'token') {
        setNotebooks([]);
        setConnected(false);
        if (result.tokenPresent) await discover();
      }
    });
  }

  return {
    settings,
    draft,
    notebooks,
    syncEnabled,
    autoSyncEnabled,
    busy,
    connected,
    status,
    error,
    change: (field: keyof typeof draft, value: string) => {
      setDraft((current) => ({ ...current, [field]: value }));
      setStatus('');
    },
    save,
    selectNotebook: (notebookId: string) =>
      run(async () => {
        if (notebookId === settings?.notebookId) return;
        applySettings(await saveSiyuanConfiguration({ notebookId, parentId: '' }));
      }),
    disconnect: () =>
      run(async () => {
        applySettings(await saveSiyuanConfiguration({ token: '' }));
        setNotebooks([]);
        setConnected(false);
      }),
    test: () =>
      run(async () => {
        if (!settings?.notebookId) {
          await discover();
          return;
        }
        const result = await testSiyuanConnection();
        setNotebooks(result.notebooks);
        setConnected(true);
        setStatus(t('siyuanConnectionVerified'));
      }),
    discover: () => run(discover),
    toggleSync: (enabled: boolean) =>
      run(async () => {
        await setSyncProviderEnabled('siyuan', enabled);
        setEnabled(enabled);
        if (enabled && settings?.tokenPresent) await discover();
      }),
    toggleAutoSync: (enabled: boolean) =>
      run(async () => {
        await setAutoSyncEnabled('siyuan', enabled);
        setAutoEnabled(enabled);
      }),
  };
}
