import { t } from '@i18n';
import type { MarkdownPathConfig, MarkdownPathField } from '@services/sync/shared/markdown-attachment-path';
import { settingsTextInputClassName } from '@ui/settings/ui';
import { SettingsFormRow, SettingsSwitchRow } from './SettingsFormRow';
import { SettingsGroup } from './SettingsGroup';

export function MarkdownPathSettings({
  busy,
  ariaLabel,
  note,
  paths,
  onChange,
  onSave,
  onToggleDomainGrouping,
}: {
  busy: boolean;
  ariaLabel: string;
  note: string;
  paths: MarkdownPathConfig;
  onChange: (field: MarkdownPathField, value: string) => void;
  onSave: (field: MarkdownPathField) => void;
  onToggleDomainGrouping: (enabled: boolean) => void;
}) {
  return (
    <SettingsGroup title={t('settingsFolders')} ariaLabel={ariaLabel} note={note}>
      {(
        [
          ['aiChatsFolder', 'chatFolder', 'chatAttachmentFolder'],
          ['webClipperFolder', 'articleFolder', 'articleAttachmentFolder'],
          ['videoScriptsFolder', 'videoFolder', 'videoAttachmentFolder'],
        ] as const
      ).map(([labelKey, folder, attachment]) => {
        const label = t(labelKey);
        const fieldInput = (field: MarkdownPathField, fieldLabel: string, placeholder?: string) => (
          <input
            value={field === attachment && paths[field] === '.' ? '' : paths[field]}
            onChange={(e) => onChange(field, e.target.value)}
            onBlur={() => onSave(field)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              onSave(field);
            }}
            disabled={busy}
            spellCheck={false}
            placeholder={placeholder}
            className={settingsTextInputClassName}
            aria-label={fieldLabel}
          />
        );
        return (
          <div className="settings-path-pair" key={folder}>
            <SettingsFormRow label={label}>{fieldInput(folder, label)}</SettingsFormRow>
            <SettingsFormRow label={t('obsidianAttachmentFolder')} dependent>
              {fieldInput(attachment, label + ' · ' + t('obsidianAttachmentFolder'), paths[folder])}
            </SettingsFormRow>
          </div>
        );
      })}
      <SettingsSwitchRow
        label={t('groupByDomain')}
        description={t('groupByDomainHelp')}
        checked={paths.groupByDomain}
        disabled={busy}
        onChange={onToggleDomainGrouping}
      />
    </SettingsGroup>
  );
}
