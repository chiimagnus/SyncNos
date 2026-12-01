import { useId } from 'react';
import { t } from '@i18n';
import { SettingsDocsLink } from '@ui/settings/SettingsDocsLink';
import { buttonClassName, settingsTextInputClassName } from '@ui/settings/ui';
import { useSiyuanSettings } from '@viewmodels/settings/useSiyuanSettings';
import { SettingsFormRow } from './SettingsFormRow';
import { SettingsGroup } from './SettingsGroup';
import { SettingsSyncSection } from './SettingsSyncSection';

export function SiyuanSettingsSection() {
  const vm = useSiyuanSettings();
  const notebookOptionsId = useId();
  const canTest = vm.settings?.tokenPresent && !vm.dirty && !vm.busy;
  return (
    <SettingsSyncSection
      provider="siyuan"
      busy={vm.busy || !vm.settings}
      syncEnabled={vm.syncEnabled}
      autoSyncEnabled={vm.autoSyncEnabled}
      onToggleSyncEnabled={vm.toggleSync}
      onToggleAutoSyncEnabled={vm.toggleAutoSync}
    >
      <SettingsGroup title={t('settingsAuthorization')}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (vm.dirty && !vm.busy) void vm.save();
          }}
        >
          {(
            [
              ['baseUrl', t('baseUrl'), 'http://127.0.0.1:6806'],
              ['token', t('siyuanApiToken'), vm.settings?.tokenPresent ? '••••••••' : ''],
              ['notebookId', t('siyuanNotebookId'), ''],
              ['parentId', t('siyuanParentId'), t('siyuanNotebookRoot')],
            ] as const
          ).map(([field, label, placeholder]) => (
            <SettingsFormRow key={field} label={label}>
              <input
                value={vm.draft[field]}
                type={field === 'token' ? 'password' : 'text'}
                onChange={(event) => vm.change(field, event.target.value)}
                className={settingsTextInputClassName}
                placeholder={placeholder}
                aria-label={label}
                autoComplete="off"
                spellCheck={false}
                disabled={vm.busy}
                list={field === 'notebookId' ? notebookOptionsId : undefined}
              />
            </SettingsFormRow>
          ))}
          <datalist id={notebookOptionsId}>
            {vm.notebooks.map(({ id, name }) => (
              <option key={id} value={id} label={name} />
            ))}
          </datalist>
          <div className="tw-flex tw-flex-wrap tw-gap-2">
            <button type="submit" className={buttonClassName} disabled={vm.busy || !vm.dirty}>
              {t('siyuanSave')}
            </button>
            <button type="button" className={buttonClassName} disabled={!canTest} onClick={vm.discover}>
              {t('siyuanDiscover')}
            </button>
            <button
              type="button"
              className={buttonClassName}
              disabled={!canTest || !vm.settings?.notebookId}
              onClick={vm.test}
            >
              {t('test')}
            </button>
            {vm.settings?.tokenPresent ? (
              <button type="button" className={buttonClassName} disabled={vm.busy || vm.dirty} onClick={vm.disconnect}>
                {t('disconnect')}
              </button>
            ) : null}
          </div>
        </form>
        <div className="settings-group-link">
          <SettingsDocsLink path="sync/siyuan" />
        </div>
        {vm.status ? <p role="status">{vm.status}</p> : null}
      </SettingsGroup>
      {vm.error && vm.syncEnabled ? <p role="alert">{vm.error}</p> : null}
    </SettingsSyncSection>
  );
}
