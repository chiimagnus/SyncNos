import { useEffect, useRef, type KeyboardEvent } from 'react';
import { formatSiyuanSaveLocationLabel, type SiyuanSaveLocation } from '@services/sync/siyuan/settings-store';
import type { SiyuanDocLocation } from '@services/sync/siyuan/siyuan-kernel-client';

import { t } from '@i18n';
import { SettingsDocsLink } from '@ui/settings/SettingsDocsLink';
import { buttonClassName, settingsTextInputClassName } from '@ui/settings/ui';
import { buttonMenuItemClassName } from '@ui/shared/button-styles';
import { SettingsFormRow } from './SettingsFormRow';
import { SettingsSyncSection } from './SettingsSyncSection';
import { SettingsGroup } from './SettingsGroup';

export function SiyuanSettingsSection(props: {
  busy: boolean;
  syncEnabled: boolean;
  autoSyncEnabled: boolean;
  apiBaseUrl: string;
  apiTokenDraft: string;
  apiTokenPresent: boolean;
  apiTokenMasked: string;
  location: SiyuanSaveLocation | null;
  searchQuery: string;
  locationCandidates: SiyuanDocLocation[] | null;
  searchingLocations: boolean;
  searchError: string;
  statusText: string;
  siyuanLogoUrl: string;
  onChangeApiBaseUrl: (value: string) => void;
  onChangeApiTokenDraft: (value: string) => void;
  onChangeSearchQuery: (value: string) => void;
  onSearchLocations: (keyword?: string) => void;
  onSelectLocation: (candidate: SiyuanDocLocation) => void;
  onToggleSyncEnabled: (enabled: boolean) => void;
  onToggleAutoSyncEnabled: (enabled: boolean) => void;
  onSave: () => void;
  onSaveApiToken: () => void;
  onTest: () => void;
}) {
  const {
    busy,
    syncEnabled,
    autoSyncEnabled,
    apiBaseUrl,
    apiTokenDraft,
    apiTokenPresent,
    apiTokenMasked,
    location,
    searchQuery,
    locationCandidates,
    searchingLocations,
    searchError,
    statusText,
    siyuanLogoUrl,
    onChangeApiBaseUrl,
    onChangeApiTokenDraft,
    onChangeSearchQuery,
    onSearchLocations,
    onSelectLocation,
    onToggleSyncEnabled,
    onToggleAutoSyncEnabled,
    onSave,
    onSaveApiToken,
    onTest,
  } = props;

  const hasLoadedLocationsRef = useRef(false);
  if (locationCandidates !== null) hasLoadedLocationsRef.current = true;

  useEffect(() => {
    if (!hasLoadedLocationsRef.current) return;
    const timer = window.setTimeout(() => {
      onSearchLocations(searchQuery);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [onSearchLocations, searchQuery]);

  const onEnterToSave = (event: KeyboardEvent<HTMLInputElement>, mode: 'default' | 'apiToken' = 'default') => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (mode === 'apiToken') {
      if (!String(apiTokenDraft || '').trim()) return;
      onSaveApiToken();
      return;
    }
    onSave();
  };

  const selectedLabel = formatSiyuanSaveLocationLabel(location);
  const menuItemClassName = buttonMenuItemClassName();

  return (
    <SettingsSyncSection
      provider="siyuan"
      busy={busy}
      syncEnabled={syncEnabled}
      autoSyncEnabled={autoSyncEnabled}
      onToggleSyncEnabled={onToggleSyncEnabled}
      onToggleAutoSyncEnabled={onToggleAutoSyncEnabled}
    >
      <SettingsGroup title={t('settingsAccount')} ariaLabel={t('siyuanKernelApi')}>
        <SettingsFormRow
          label={
            <span className="settings-account">
              <img src={siyuanLogoUrl} alt="" />
              <span>
                {t('siyuanKernelApi')}
                <small>{statusText}</small>
              </span>
            </span>
          }
        >
          <button className={buttonClassName} onClick={onTest} disabled={busy} type="button">
            {t('test')}
          </button>
        </SettingsFormRow>
        <div className="settings-group-link">
          <SettingsDocsLink path="sync/siyuan" />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t('settingsAuthorization')}>
        <SettingsFormRow label={t('baseUrl')} info={t('settingsSiyuanUrlInfo')}>
          <input
            value={apiBaseUrl}
            onChange={(event) => onChangeApiBaseUrl(event.target.value)}
            onBlur={onSave}
            onKeyDown={(event) => onEnterToSave(event)}
            disabled={busy}
            spellCheck={false}
            placeholder="http://127.0.0.1:6806"
            className={settingsTextInputClassName}
            aria-label={t('baseUrl')}
          />
        </SettingsFormRow>

        <SettingsFormRow label={t('siyuanApiToken')} info={t('settingsSiyuanTokenInfo')}>
          <input
            type="password"
            value={apiTokenDraft}
            onChange={(event) => onChangeApiTokenDraft(event.target.value)}
            onBlur={() => {
              if (!String(apiTokenDraft || '').trim()) return;
              onSaveApiToken();
            }}
            onKeyDown={(event) => onEnterToSave(event, 'apiToken')}
            disabled={busy}
            placeholder={apiTokenPresent ? apiTokenMasked : ''}
            className={settingsTextInputClassName}
            aria-label={t('siyuanApiToken')}
          />
        </SettingsFormRow>
      </SettingsGroup>

      <SettingsGroup
        title={t('settingsDestination')}
        ariaLabel={t('siyuanSaveLocation')}
        note={t('siyuanOverwriteHint')}
      >
        <SettingsFormRow
          label={t('siyuanSaveLocation')}
          controlId="siyuanSaveLocationSearch"
          description={
            selectedLabel ? `${t('siyuanCurrentLocationPrefix')} ${selectedLabel}` : t('siyuanNoLocationSelected')
          }
        >
          <div className="tw-flex tw-min-w-0 tw-items-center tw-gap-2">
            <input
              id="siyuanSaveLocationSearch"
              value={searchQuery}
              onChange={(event) => onChangeSearchQuery(event.target.value)}
              onFocus={() => {
                if (locationCandidates === null && !searchingLocations && !searchError) {
                  onSearchLocations(searchQuery);
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                onSearchLocations(searchQuery);
              }}
              disabled={busy}
              spellCheck={false}
              placeholder={t('siyuanSearchSaveLocationPlaceholder')}
              className={settingsTextInputClassName}
              aria-label={t('siyuanSearchSaveLocationAria')}
            />
            <button
              type="button"
              title={t('refresh')}
              onClick={() => onSearchLocations(searchQuery)}
              disabled={busy || searchingLocations}
              className="webclipper-btn webclipper-btn--icon"
              aria-label={t('refresh')}
              aria-busy={searchingLocations}
            >
              {searchingLocations ? '⏳' : '↻'}
            </button>
          </div>
        </SettingsFormRow>

        {searchError ? (
          <div
            className="tw-text-xs tw-font-semibold tw-text-[var(--error)]"
            role="status"
            data-siyuan-search-error="true"
          >
            {t('statusError')}: {searchError}
          </div>
        ) : null}

        {locationCandidates !== null ? (
          locationCandidates.length > 0 ? (
            <div
              role="listbox"
              aria-label={t('siyuanSaveLocationResultsAria')}
              className="tw-max-h-[220px] tw-overflow-y-auto tw-rounded-[var(--radius-inline)] tw-border tw-border-[var(--border)] tw-bg-[var(--bg-sunken)] tw-p-1"
            >
              {locationCandidates.map((candidate) => {
                const selected =
                  location?.notebookId === candidate.notebookId && location?.parentPath === candidate.path;
                const label = formatSiyuanSaveLocationLabel({
                  notebookId: candidate.notebookId,
                  notebookName: candidate.notebookName,
                  parentPath: candidate.path,
                  parentHPath: candidate.hPath,
                });
                return (
                  <button
                    key={`${candidate.notebookId}::${candidate.path}`}
                    type="button"
                    role="option"
                    aria-selected={selected ? 'true' : 'false'}
                    disabled={busy}
                    className={menuItemClassName}
                    onClick={() => onSelectLocation(candidate)}
                  >
                    <span className="tw-inline-flex tw-min-w-0 tw-items-center tw-gap-2">
                      <span
                        className="tw-w-3 tw-text-center tw-text-[12px] tw-font-black tw-leading-none tw-text-[var(--text-secondary)]"
                        aria-hidden="true"
                      >
                        {selected ? '✓' : ''}
                      </span>
                      <span className="tw-min-w-0 tw-flex-1 tw-truncate">{label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : !searchingLocations ? (
            <div className="tw-text-xs tw-font-semibold tw-text-[var(--text-secondary)]" role="status">
              {t('siyuanNoMatchingLocations')}
            </div>
          ) : null
        ) : null}
      </SettingsGroup>
    </SettingsSyncSection>
  );
}
