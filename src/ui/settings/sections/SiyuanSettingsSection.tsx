import type { KeyboardEvent } from 'react';
import { t } from '@i18n';
import { SettingsDocsLink } from '@ui/settings/SettingsDocsLink';
import {
  buttonClassName,
  dangerButtonClassName,
  settingsControlWidthClassName,
  settingsTextInputClassName,
} from '@ui/settings/ui';
import { SelectMenu } from '@ui/shared/SelectMenu';
import { useSiyuanSettings } from '@viewmodels/settings/useSiyuanSettings';
import { SettingsFormRow } from './SettingsFormRow';
import { SettingsGroup } from './SettingsGroup';
import { SettingsSyncSection } from './SettingsSyncSection';

export function SiyuanSettingsSection({ logoUrl }: { logoUrl: string }) {
  const vm = useSiyuanSettings();
  const notebookId = vm.settings?.notebookId || '';
  const notebookOptions = [
    { value: '', label: t('siyuanNotebookPlaceholder'), disabled: true },
    ...(notebookId && !vm.notebooks.some(({ id }) => id === notebookId)
      ? [{ value: notebookId, label: notebookId, disabled: true }]
      : []),
    ...vm.notebooks.map(({ id, name }) => ({ value: id, label: name, disabled: false })),
  ];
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
          <div className="tw-flex tw-items-center tw-gap-2">
            <button
              type="button"
              className={buttonClassName}
              onClick={vm.test}
              disabled={vm.busy || !vm.settings?.tokenPresent}
            >
              {t('test')}
            </button>
            {vm.settings?.tokenPresent ? (
              <button type="button" className={dangerButtonClassName} onClick={vm.disconnect} disabled={vm.busy}>
                {t('disconnect')}
              </button>
            ) : null}
          </div>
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
          <SettingsFormRow label={t('siyuanNotebookId')}>
            <div className="tw-flex tw-min-w-0 tw-items-center tw-gap-2">
              <SelectMenu<string>
                buttonId="siyuanNotebook"
                className={`${settingsControlWidthClassName} tw-min-w-0`}
                buttonClassName={`${buttonClassName} tw-w-full`}
                value={notebookId}
                options={notebookOptions}
                disabled={vm.busy || !vm.notebooks.length}
                ariaLabel={t('siyuanNotebookId')}
                minWidth={180}
                maxHeight={360}
                onChange={vm.selectNotebook}
              />
              <button
                type="button"
                title={t('refresh')}
                onClick={vm.discover}
                disabled={vm.busy}
                className="webclipper-btn webclipper-btn--icon"
                aria-label={t('siyuanDiscover')}
              >
                ↻
              </button>
            </div>
          </SettingsFormRow>
          <SettingsFormRow label={t('siyuanParentId')} info={t('siyuanParentIdInfo')}>
            <input
              value={vm.draft.parentId}
              onChange={(event) => vm.change('parentId', event.target.value)}
              onBlur={() => void vm.save('parentId')}
              onKeyDown={saveOnEnter}
              disabled={vm.busy || !notebookId}
              spellCheck={false}
              placeholder={t('siyuanNotebookRoot')}
              className={settingsTextInputClassName}
              aria-label={t('siyuanParentId')}
            />
          </SettingsFormRow>
        </SettingsGroup>
      ) : null}
    </SettingsSyncSection>
  );
}
