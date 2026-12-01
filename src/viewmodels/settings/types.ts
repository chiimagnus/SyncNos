export type SettingsSectionKey =
  | 'backup'
  | 'notion'
  | 'feishu'
  | 'aboutyou'
  | 'obsidian'
  | 'github'
  | 'siyuan'
  | 'general'
  | 'shortcuts'
  | 'cli'
  | 'aboutme';

export type SettingsSectionGroup = {
  key: 'preferences' | 'sync' | 'data' | 'about';
  sections: ReadonlyArray<{ key: SettingsSectionKey }>;
};

export const SETTINGS_SECTION_GROUPS: ReadonlyArray<SettingsSectionGroup> = [
  {
    key: 'preferences',
    sections: [{ key: 'general' }, { key: 'shortcuts' }, { key: 'cli' }],
  },
  {
    key: 'sync',
    sections: [{ key: 'notion' }, { key: 'feishu' }, { key: 'obsidian' }, { key: 'github' }, { key: 'siyuan' }],
  },
  {
    key: 'data',
    sections: [{ key: 'backup' }, { key: 'aboutyou' }],
  },
  {
    key: 'about',
    sections: [{ key: 'aboutme' }],
  },
];

export const SETTINGS_SECTIONS: ReadonlyArray<{ key: SettingsSectionKey }> = SETTINGS_SECTION_GROUPS.flatMap(
  (group) => group.sections,
);

export const DEFAULT_SETTINGS_SECTION_KEY: SettingsSectionKey = SETTINGS_SECTIONS[0]?.key ?? 'backup';

export const SETTINGS_ACTIVE_SECTION_STORAGE_KEY = 'webclipper_settings_active_section';

export function isSettingsSectionKey(value: string): value is SettingsSectionKey {
  return SETTINGS_SECTIONS.some((section) => section.key === value);
}

export function coerceSettingsSectionKey(value: string): SettingsSectionKey | null {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (isSettingsSectionKey(raw)) return raw;
  return null;
}

export function readStoredSettingsSection(): SettingsSectionKey {
  try {
    const value = String(globalThis.window?.localStorage?.getItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY) || '')
      .trim()
      .toLowerCase();
    const coerced = coerceSettingsSectionKey(value);
    if (coerced) return coerced;
  } catch (_e) {
    // ignore
  }
  return DEFAULT_SETTINGS_SECTION_KEY;
}

export function writeStoredSettingsSection(value: SettingsSectionKey) {
  try {
    globalThis.window?.localStorage?.setItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY, value);
  } catch (_e) {
    // ignore
  }
}
