import type { KeyboardEvent } from 'react';
import { t } from '@i18n';
import { SettingsDocsLink } from '@ui/settings/SettingsDocsLink';
import { buttonClassName, settingsControlWidthClassName, settingsTextInputClassName } from '@ui/settings/ui';
import { SelectMenu } from '@ui/shared/SelectMenu';
import { buttonMenuItemClassName } from '@ui/shared/button-styles';
import type { SiyuanMode } from '@services/sync/siyuan/settings-store';
import { useSiyuanSettings } from '@viewmodels/settings/useSiyuanSettings';
import { SettingsFormRow } from './SettingsFormRow';
import { SettingsGroup } from './SettingsGroup';
import { SettingsSyncSection } from './SettingsSyncSection';

export function SiyuanSettingsSection({ logoUrl }: { logoUrl: string }) {
  const vm = useSiyuanSettings();
  const saveOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    event.currentTarget.blur();
  };
  const status = vm.error || vm.status || (vm.connected ? t('statusConnected') : t('statusNotConnected'));

  return (
    <SettingsSyncSection
      provider="siyuan"
      busy={vm.busy || !vm.settings}
      syncEnabled={vm.syncEnabled}
      autoSyncEnabled={vm.autoSyncEnabled}
      onToggleSyncEnabled={vm.toggleSync}
      onToggleAutoSyncEnabled={vm.toggleAutoSync}
    >
      <SettingsGroup title={t('settingsAccount')} ariaLabel={t('providerSiyuan')}>
        <SettingsFormRow
          label={
            <span className="settings-account">
              <img src={logoUrl} alt="" />
              <span>
                {t('providerSiyuan')}
                <small role="status">{status}</small>
              </span>
            </span>
          }
        >
          <button
            type="button"
            className={buttonClassName}
            onClick={vm.test}
            disabled={vm.busy || !vm.settings?.tokenPresent}
          >
            {t('test')}
          </button>
        </SettingsFormRow>
        <div className="settings-group-link">
          <SettingsDocsLink path="sync/siyuan" />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t('settingsAuthorization')}>
        <SettingsFormRow label={t('baseUrl')}>
          <input
            value={vm.draft.baseUrl}
            onChange={(event) => vm.change('baseUrl', event.target.value)}
            onBlur={() => void vm.save('baseUrl')}
            onKeyDown={saveOnEnter}
            disabled={vm.busy}
            spellCheck={false}
            placeholder="http://127.0.0.1:6806"
            className={settingsTextInputClassName}
            aria-label={t('baseUrl')}
          />
        </SettingsFormRow>
        <SettingsFormRow label={t('siyuanApiToken')}>
          <input
            type="password"
            value={vm.draft.token}
            onChange={(event) => vm.change('token', event.target.value)}
            onBlur={() => void vm.save('token')}
            onKeyDown={saveOnEnter}
            disabled={vm.busy}
            autoComplete="off"
            placeholder={vm.settings?.tokenPresent ? '••••••••' : ''}
            className={settingsTextInputClassName}
            aria-label={t('siyuanApiToken')}
          />
        </SettingsFormRow>
      </SettingsGroup>

      {vm.settings?.tokenPresent ? (
        <SettingsGroup title={t('settingsDestination')}>
          <SettingsFormRow
            label={t('siyuanSaveLocation')}
            controlId="siyuanLocationSearch"
            description={vm.selectedLocation?.label || t('siyuanNoLocation')}
          >
            <div className="tw-flex tw-min-w-0 tw-items-center tw-gap-2">
              <input
                id="siyuanLocationSearch"
                type="search"
                value={vm.query}
                onChange={(event) => vm.changeQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    vm.discover();
                  }
                }}
                disabled={vm.busy}
                placeholder={t('siyuanSearchLocation')}
                className={settingsTextInputClassName}
                aria-label={t('siyuanSearchLocation')}
              />
              <button
                type="button"
                title={t('refresh')}
                onClick={vm.discover}
                disabled={vm.busy || vm.searching}
                className="webclipper-btn webclipper-btn--icon"
                aria-label={t('siyuanDiscover')}
              >
                ↻
              </button>
            </div>
          </SettingsFormRow>
          {vm.searchError ? (
            <p role="alert" className="settings-group-note">
              {vm.searchError}
            </p>
          ) : null}
          {vm.locations.length > 0 ? (
            <div
              role="group"
              aria-label={t('siyuanSaveLocation')}
              aria-busy={vm.searching}
              className="tw-max-h-[220px] tw-overflow-y-auto tw-rounded-[var(--radius-inline)] tw-border tw-border-[var(--border)] tw-bg-[var(--bg-sunken)] tw-p-1"
            >
              {vm.locations.map((location) => {
                const selected =
                  location.notebookId === vm.settings?.notebookId && location.parentId === vm.settings.parentId;
                return (
                  <button
                    key={`${location.notebookId}:${location.parentId}`}
                    type="button"
                    aria-pressed={selected}
                    disabled={vm.busy || vm.searching}
                    className={`${buttonMenuItemClassName()} tw-w-full tw-justify-start tw-text-left`}
                    onClick={() => vm.selectLocation(location)}
                    title={location.label}
                  >
                    <span className="tw-inline-flex tw-min-w-0 tw-items-center tw-gap-2">
                      <span className="tw-w-3 tw-text-center" aria-hidden="true">
                        {selected ? '✓' : ''}
                      </span>
                      <span className="tw-truncate">{location.label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : !vm.searching && !vm.searchError ? (
            <p role="status" className="settings-group-note">
              {t('siyuanNoMatchingLocations')}
            </p>
          ) : null}
          <SettingsFormRow label={t('siyuanOrganization')} info={t('siyuanOrganizationInfo')}>
            <SelectMenu<SiyuanMode>
              buttonId="siyuanOrganization"
              className={settingsControlWidthClassName}
              buttonClassName={`${buttonClassName} tw-w-full`}
              value={vm.settings.mode}
              options={[
                { value: 'database', label: t('siyuanDatabaseMode') },
                { value: 'document', label: t('siyuanDocumentMode') },
              ]}
              disabled={vm.busy}
              ariaLabel={t('siyuanOrganization')}
              onChange={vm.selectMode}
            />
          </SettingsFormRow>
        </SettingsGroup>
      ) : null}
    </SettingsSyncSection>
  );
}
