import type { KeyboardEvent } from 'react';
import type { MarkdownPathConfig, MarkdownPathField } from '@services/sync/shared/markdown-attachment-path';

import { t } from '@i18n';
import { SettingsDocsLink } from '@ui/settings/SettingsDocsLink';
import { buttonClassName, settingsTextInputClassName } from '@ui/settings/ui';
import { SettingsFormRow } from './SettingsFormRow';
import { SettingsSyncSection } from './SettingsSyncSection';
import { SettingsGroup } from './SettingsGroup';
import { MarkdownPathSettings } from './MarkdownPathSettings';

export function ObsidianSettingsSection(props: {
  busy: boolean;
  syncEnabled: boolean;
  autoSyncEnabled: boolean;
  apiBaseUrl: string;
  authHeaderName: string;
  apiKeyDraft: string;
  apiKeyPresent: boolean;
  apiKeyMasked: string;
  paths: MarkdownPathConfig;
  onToggleDomainGrouping: (enabled: boolean) => void;
  onChangePath: (field: MarkdownPathField, value: string) => void;
  onSavePath: (field: MarkdownPathField) => void;
  statusText: string;
  obsidianLogoUrl: string;
  onChangeApiBaseUrl: (v: string) => void;
  onChangeAuthHeaderName: (v: string) => void;
  onChangeApiKeyDraft: (v: string) => void;
  onToggleSyncEnabled: (enabled: boolean) => void;
  onToggleAutoSyncEnabled: (enabled: boolean) => void;
  onSave: () => void;
  onSaveApiKey: () => void;
  onTest: () => void;
}) {
  const {
    busy,
    syncEnabled,
    autoSyncEnabled,
    apiBaseUrl,
    authHeaderName,
    apiKeyDraft,
    apiKeyPresent,
    apiKeyMasked,
    paths,
    onToggleDomainGrouping,
    onChangePath,
    onSavePath,
    statusText,
    obsidianLogoUrl,
    onChangeApiBaseUrl,
    onChangeAuthHeaderName,
    onChangeApiKeyDraft,
    onToggleSyncEnabled,
    onToggleAutoSyncEnabled,
    onSave,
    onSaveApiKey,
    onTest,
  } = props;

  const onEnterToSave = (e: KeyboardEvent<HTMLInputElement>, mode: 'default' | 'apiKey' = 'default') => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (mode === 'apiKey') {
      if (!String(apiKeyDraft || '').trim()) return;
      onSaveApiKey();
      return;
    }
    onSave();
  };

  return (
    <SettingsSyncSection
      provider="obsidian"
      busy={busy}
      syncEnabled={syncEnabled}
      autoSyncEnabled={autoSyncEnabled}
      onToggleSyncEnabled={onToggleSyncEnabled}
      onToggleAutoSyncEnabled={onToggleAutoSyncEnabled}
    >
      <SettingsGroup title={t('settingsAccount')} ariaLabel={t('obsidianLocalRestApi')}>
        <SettingsFormRow
          label={
            <span className="settings-account">
              <img src={obsidianLogoUrl} alt="" />
              <span>
                {t('obsidianLocalRestApi')}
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
          <SettingsDocsLink path="sync/obsidian" />
        </div>
      </SettingsGroup>
      <SettingsGroup title={t('settingsAuthorization')}>
        <SettingsFormRow label={t('baseUrl')} info={t('settingsObsidianUrlInfo')}>
          <input
            value={apiBaseUrl}
            onChange={(e) => onChangeApiBaseUrl(e.target.value)}
            onBlur={onSave}
            onKeyDown={(e) => onEnterToSave(e)}
            disabled={busy}
            spellCheck={false}
            placeholder="http://127.0.0.1:27123"
            className={settingsTextInputClassName}
            aria-label={t('baseUrl')}
          />
        </SettingsFormRow>

        <SettingsFormRow label={t('apiKey')}>
          <input
            type="password"
            value={apiKeyDraft}
            onChange={(e) => onChangeApiKeyDraft(e.target.value)}
            onBlur={() => {
              if (!String(apiKeyDraft || '').trim()) return;
              onSaveApiKey();
            }}
            onKeyDown={(e) => onEnterToSave(e, 'apiKey')}
            disabled={busy}
            placeholder={apiKeyPresent ? apiKeyMasked : ''}
            className={settingsTextInputClassName}
            aria-label={t('apiKey')}
          />
        </SettingsFormRow>

        <SettingsFormRow label={t('authHeader')}>
          <input
            value={authHeaderName}
            onChange={(e) => onChangeAuthHeaderName(e.target.value)}
            onBlur={onSave}
            onKeyDown={(e) => onEnterToSave(e)}
            disabled={busy}
            spellCheck={false}
            placeholder="Authorization"
            className={settingsTextInputClassName}
            aria-label={t('authHeader')}
          />
        </SettingsFormRow>
      </SettingsGroup>
      <MarkdownPathSettings
        busy={busy}
        ariaLabel={t('obsidianPaths')}
        note={t('obsidianAttachmentFolderHelp')}
        paths={paths}
        onChange={onChangePath}
        onSave={onSavePath}
        onToggleDomainGrouping={onToggleDomainGrouping}
      />
    </SettingsSyncSection>
  );
}
