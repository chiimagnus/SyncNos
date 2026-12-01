import { useEffect, useState } from 'react';
import { t } from '@i18n';
import {
  getSiyuanConfiguration,
  searchSiyuanLocations,
  saveSiyuanConfiguration,
  testSiyuanConnection,
  type SiyuanSettings,
} from '@services/sync/repo';
import type { SiyuanLocation, SiyuanMode } from '@services/sync/siyuan/settings-store';
import { isAutoSyncEnabled, setAutoSyncEnabled } from '@services/sync/auto-sync/auto-sync-settings';
import { isSyncProviderEnabled, setSyncProviderEnabled } from '@services/sync/sync-provider-gate';

export function useSiyuanSettings() {
  const [settings, setSettings] = useState<SiyuanSettings | null>(null);
  const [draft, setDraft] = useState({ baseUrl: '', token: '' });
  const [locations, setLocations] = useState<SiyuanLocation[]>([]);
  const [selectedLocation, setSelectedLocation] = useState<SiyuanLocation | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [revision, setRevision] = useState(0);
  const [syncEnabled, setEnabled] = useState(false);
  const [autoSyncEnabled, setAutoEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const applySettings = (config: SiyuanSettings) => {
    setSettings(config);
    setDraft({ baseUrl: config.baseUrl, token: '' });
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

  useEffect(() => {
    if (!syncEnabled || !settings?.tokenPresent) return;
    let active = true;
    setSearching(true);
    setSearchError('');
    const timer = setTimeout(
      () => {
        void searchSiyuanLocations(query)
          .then(({ items, selected }) => {
            if (!active) return;
            setLocations(items);
            setSelectedLocation(selected);
            setConnected(true);
          })
          .catch((failure: unknown) => {
            if (!active) return;
            setLocations([]);
            setConnected(false);
            setSearchError(failure instanceof Error ? failure.message : t('statusError'));
          })
          .finally(() => {
            if (active) setSearching(false);
          });
      },
      query ? 250 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [syncEnabled, settings, query, revision]);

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

  function save(field: keyof typeof draft) {
    if (!settings) return;
    const value = draft[field].trim();
    if (field === 'token' ? !value : value === settings[field]) return;
    return run(async () => {
      const result = await saveSiyuanConfiguration({ [field]: value });
      setLocations([]);
      setSelectedLocation(null);
      setConnected(false);
      applySettings(result);
    });
  }

  return {
    settings,
    draft,
    locations,
    selectedLocation,
    query,
    searching,
    searchError,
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
    changeQuery: (value: string) => {
      setQuery(value);
      setSearching(true);
    },
    selectLocation: (location: SiyuanLocation) =>
      run(async () => {
        const { notebookId, parentId } = location;
        if (notebookId === settings?.notebookId && parentId === settings.parentId) return;
        applySettings(await saveSiyuanConfiguration({ notebookId, parentId }));
        setSelectedLocation(location);
        setQuery('');
      }),
    selectMode: (mode: SiyuanMode) =>
      run(async () => {
        if (mode !== settings?.mode) applySettings(await saveSiyuanConfiguration({ mode }));
      }),
    test: () =>
      run(async () => {
        setConnected(false);
        if (!settings?.notebookId) {
          const { items, selected } = await searchSiyuanLocations(query);
          setLocations(items);
          setSelectedLocation(selected);
        } else {
          await testSiyuanConnection();
          setStatus(t('siyuanConnectionVerified'));
        }
        setConnected(true);
        setSearchError('');
      }),
    discover: () => setRevision((current) => current + 1),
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
