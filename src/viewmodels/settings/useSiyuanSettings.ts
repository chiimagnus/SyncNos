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
  const [draft, setDraft] = useState({ baseUrl: '', notebookId: '', parentId: '', token: '' });
  const [notebooks, setNotebooks] = useState<Awaited<ReturnType<typeof listSiyuanNotebooks>>['notebooks']>([]);
  const [syncEnabled, setEnabled] = useState(false);
  const [autoSyncEnabled, setAutoEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const applySettings = ({ tokenPresent, ...config }: SiyuanSettings) => {
    setSettings({ ...config, tokenPresent });
    setDraft({ ...config, token: '' });
  };

  useEffect(() => {
    let active = true;
    void Promise.all([getSiyuanConfiguration(), isSyncProviderEnabled('siyuan'), isAutoSyncEnabled('siyuan')])
      .then(([config, enabled, autoEnabled]) => {
        if (!active) return;
        applySettings(config);
        setEnabled(enabled);
        setAutoEnabled(autoEnabled);
      })
      .catch(() => {
        if (active) setError(t('siyuanSettingsLoadFailed'));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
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

  const dirty =
    !!settings &&
    (!!draft.token.trim() ||
      draft.baseUrl !== settings.baseUrl ||
      draft.notebookId !== settings.notebookId ||
      draft.parentId !== settings.parentId);
  return {
    settings,
    draft,
    notebooks,
    syncEnabled,
    autoSyncEnabled,
    busy,
    status,
    error,
    dirty,
    change: (field: keyof typeof draft, value: string) => {
      setDraft((current) => ({ ...current, [field]: value }));
      setStatus('');
    },
    save: () =>
      run(async () => {
        const result = await saveSiyuanConfiguration({ ...draft, token: draft.token.trim() || undefined });
        if (result.baseUrl !== settings?.baseUrl || draft.token.trim()) setNotebooks([]);
        applySettings(result);
        setStatus(t('statusSaved'));
      }),
    disconnect: () =>
      run(async () => {
        applySettings(await saveSiyuanConfiguration({ token: '' }));
        setNotebooks([]);
      }),
    test: () =>
      run(async () => {
        await testSiyuanConnection();
        setStatus(t('siyuanConnectionVerified'));
      }),
    discover: () =>
      run(async () => {
        const result = await listSiyuanNotebooks();
        setNotebooks(result.notebooks);
        setStatus(result.notebooks.length ? t('siyuanNotebooksLoaded') : t('siyuanNoOpenNotebooks'));
      }),
    toggleSync: (enabled: boolean) =>
      run(async () => {
        await setSyncProviderEnabled('siyuan', enabled);
        setEnabled(enabled);
      }),
    toggleAutoSync: (enabled: boolean) =>
      run(async () => {
        await setAutoSyncEnabled('siyuan', enabled);
        setAutoEnabled(enabled);
      }),
  };
}
