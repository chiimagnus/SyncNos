import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { exportBackupZip } from '@services/sync/backup/export';
import {
  listOrphanMessageGroups,
  recoverOrphanConversation,
  type OrphanMessageGroup,
} from '@services/conversations/client/repo';
import { LAST_BACKUP_EXPORT_AT_STORAGE_KEY } from '@services/sync/backup/backup-utils';
import { importBackupZipMerge, type ImportProgress, type ImportStats } from '@services/sync/backup/import';
import { extractZipEntries } from '@services/sync/backup/zip-utils';
import {
  FEISHU_DEFAULTS,
  FEISHU_STORAGE_KEYS,
  getFeishuPathConfig,
  normalizeFeishuFolderPath,
  saveFeishuPathConfig,
} from '@services/sync/feishu/settings-store';
import {
  FEISHU_MESSAGE_TYPES,
  GITHUB_MESSAGE_TYPES,
  NOTION_MESSAGE_TYPES,
  OBSIDIAN_MESSAGE_TYPES,
  SIYUAN_MESSAGE_TYPES,
} from '@services/protocols/message-contracts';
import type { SiyuanDocLocation } from '@services/sync/siyuan/siyuan-kernel-client';
import type { SiyuanSaveLocation } from '@services/sync/siyuan/settings-store';
import { MARKDOWN_READING_PROFILE_STORAGE_KEY } from '@services/protocols/markdown-reading-profile-storage';
import { AI_CHAT_INCLUDE_THINKING_STORAGE_KEY } from '@services/shared/thinking-block';
import { send } from '@services/shared/runtime';
import { storageGet, storageOnChanged, storageSet } from '@services/shared/storage';
import { downloadBlobFile, openOrFocusExtensionAppTab } from '@services/shared/webext';
import type { Conversation } from '@services/conversations/domain/models';
import { setSyncProviderEnabled, syncProviderEnabledStorageKey } from '@services/sync/sync-provider-gate';
import { getGithubPathConfig } from '@services/sync/github/settings-store';
import { normalizeObsidianPathConfig } from '@services/sync/obsidian/settings-store';
import type { MarkdownPathConfig } from '@services/sync/shared/markdown-attachment-path';
import { GITHUB_AUTH_STATE_KEY } from '@services/sync/github/auth/auth-store';
import {
  NOTION_INTERNAL_AUTH_ERRORS,
  NOTION_OAUTH_NETWORK_ERROR,
  NOTION_OAUTH_SERVICE_ERROR,
} from '@services/sync/notion/auth/oauth';
import { autoSyncEnabledStorageKey, setAutoSyncEnabled } from '@services/sync/auto-sync/auto-sync-settings';
import {
  ANTI_HOTLINK_RULES_SETTINGS_STORAGE_KEY,
  getDefaultAntiHotlinkRulesForSettings,
  loadAntiHotlinkRulesForSettings,
  resetAntiHotlinkRulesForSettings,
  saveAntiHotlinkRulesForSettings,
  type AntiHotlinkRuleDraft,
} from '@services/integrations/anti-hotlink/anti-hotlink-settings';
import type { AntiHotlinkRuleValidationIssue } from '@services/integrations/anti-hotlink/anti-hotlink-settings';
import { getInsightStatsSourceData, type InsightStatsSourceData } from '@services/insight/insight-stats-source';
import {
  requestDataRevisionRetry,
  subscribeDataRevisionChanges,
  whenDataRevisionObserverReady,
} from '@services/data-revisions/observer';
import {
  buildInsightStats,
  getInsightTimeRangeWindow,
  type InsightStats,
  type InsightTimeRange,
} from '@viewmodels/settings/insight-stats';

import { formatProgress, unwrap, type ApiResponse, type NotionPageOption } from '@viewmodels/settings/utils';
import type { SettingsSectionKey } from '@viewmodels/settings/types';
import { getLocalePreference, saveLocalePreference, type LocalePreference, t } from '@i18n';
import { ABOUT_YOU_USER_NAME_STORAGE_KEY, normalizeUserName } from '@services/shared/user-profile';
import {
  CLI_INTEGRATION_ENABLED_STORAGE_KEY,
  disableCliIntegration,
  enableCliIntegration,
  readCliIntegrationCapability,
  type CliIntegrationCapability,
} from '@services/cli/cli-integration';
import {
  CHATGPT_API_CAPTURE_ENABLED_STORAGE_KEY,
  writeChatgptApiCaptureEnabled,
} from '@services/integrations/chatgpt/api-capture-settings';
import {
  INPAGE_DISPLAY_MODE_STORAGE_KEY,
  normalizeInpageDisplayMode,
  readEffectiveInpageDisplayMode,
  setCanonicalInpageDisplayMode,
  type InpageDisplayMode,
} from '@services/shared/inpage-display-mode';

const NOTION_SYNC_PROVIDER_ENABLED_KEY = syncProviderEnabledStorageKey('notion');
const OBSIDIAN_SYNC_PROVIDER_ENABLED_KEY = syncProviderEnabledStorageKey('obsidian');
const FEISHU_SYNC_PROVIDER_ENABLED_KEY = syncProviderEnabledStorageKey('feishu');
const GITHUB_SYNC_PROVIDER_ENABLED_KEY = syncProviderEnabledStorageKey('github');
const SIYUAN_SYNC_PROVIDER_ENABLED_KEY = syncProviderEnabledStorageKey('siyuan');
const NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY = autoSyncEnabledStorageKey('notion');
const OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY = autoSyncEnabledStorageKey('obsidian');
const FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY = autoSyncEnabledStorageKey('feishu');
const GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY = autoSyncEnabledStorageKey('github');
const SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY = autoSyncEnabledStorageKey('siyuan');
function isFirefoxFamilyBrowser() {
  try {
    const ua = String(globalThis.navigator?.userAgent || '').toLowerCase();
    if (!ua) return false;
    return ua.includes('firefox') || ua.includes('librewolf') || ua.includes('zen');
  } catch (_e) {
    return false;
  }
}

function isPopupUi() {
  try {
    const p = String(globalThis.location?.pathname || '').toLowerCase();
    return p.includes('popup.html');
  } catch (_e) {
    return false;
  }
}

function formatBackupFailureMessage(message: string) {
  if (message.startsWith('Backup count mismatch:')) return t('backupCountMismatch');
  if (message.includes('a conversation has no exportable identity')) return t('backupInvalidConversation');
  if (message.includes('invalid conversationId for message')) return t('backupInvalidMessage');
  return t('backupOperationFailed');
}

function toErrorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error || '').trim();
  return text || fallback;
}

type AntiHotlinkRuleRowError = {
  domain?: string;
  referer?: string;
};

function mapAntiHotlinkValidationIssuesToRowErrors(
  issues: ReadonlyArray<AntiHotlinkRuleValidationIssue>,
): AntiHotlinkRuleRowError[] {
  const rows: AntiHotlinkRuleRowError[] = [];
  for (const issue of issues || []) {
    const index = Number(issue?.index);
    if (!Number.isFinite(index) || index < 0) continue;
    const row = rows[index] || {};
    if (issue.field === 'domain') row.domain = issue.message;
    if (issue.field === 'referer') row.referer = issue.message;
    rows[index] = row;
  }
  return rows;
}

type RunTaskOptions = {
  useBusy?: boolean;
  clearError?: boolean;
  fallbackMessage?: string;
  onError?: (message: string) => void;
};

type RunSettingsTask = (task: () => Promise<void>, options?: RunTaskOptions) => Promise<boolean>;
type PathKey = keyof MarkdownPathConfig;

async function saveGithubMarkdownPaths(patch: Partial<MarkdownPathConfig>) {
  const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.SAVE_SETTINGS, patch));
  return getGithubPathConfig(data?.settings);
}

async function saveObsidianMarkdownPaths(patch: Partial<MarkdownPathConfig>) {
  return normalizeObsidianPathConfig(unwrap(await send<ApiResponse<any>>(OBSIDIAN_MESSAGE_TYPES.SAVE_SETTINGS, patch)));
}

// Field saves share the settings queue without disabling inputs or overwriting other drafts.
function useMarkdownPathDrafts(
  normalize: (value?: Partial<Record<PathKey, unknown>>) => MarkdownPathConfig,
  savePatch: (patch: Partial<MarkdownPathConfig>) => Promise<MarkdownPathConfig>,
  runTask: RunSettingsTask,
  fallbackMessage: string,
) {
  const [paths, setPaths] = useState(() => normalize());
  const draftRef = useRef(paths);
  const persistedRef = useRef(paths);
  const revisionRef = useRef<Partial<Record<PathKey, number>>>({});
  const pendingRef = useRef<Partial<Record<PathKey, number>>>({});

  const apply = useCallback(
    (value: Partial<Record<PathKey, unknown>>) => {
      const next = normalize(value);
      persistedRef.current = next;
      draftRef.current = next;
      setPaths(next);
    },
    [normalize],
  );

  const update = useCallback(<K extends PathKey>(field: K, value: MarkdownPathConfig[K]) => {
    const next = { ...draftRef.current, [field]: value };
    draftRef.current = next;
    setPaths(next);
  }, []);

  const change = useCallback(
    <K extends PathKey>(field: K, value: MarkdownPathConfig[K]) => {
      if (draftRef.current[field] === value) return;
      revisionRef.current[field] = (revisionRef.current[field] ?? 0) + 1;
      update(field, value);
    },
    [update],
  );

  const save = useCallback(
    async (field: PathKey) => {
      const value = draftRef.current[field];
      const revision = revisionRef.current[field] ?? 0;
      const pending = pendingRef.current[field];
      if (pending === revision || (pending === undefined && value === persistedRef.current[field])) return;
      pendingRef.current[field] = revision;
      await runTask(
        async () => {
          try {
            if (value !== persistedRef.current[field]) {
              const saved = await savePatch({ [field]: value });
              persistedRef.current = { ...persistedRef.current, [field]: saved[field] };
            }
          } finally {
            // A response may normalize or reject this value, but must not replace a newer edit.
            if ((revisionRef.current[field] ?? 0) === revision) update(field, persistedRef.current[field]);
            if (pendingRef.current[field] === revision) delete pendingRef.current[field];
          }
        },
        { useBusy: false, fallbackMessage },
      );
    },
    [fallbackMessage, runTask, savePatch, update],
  );

  const toggle = useCallback(
    async (enabled: boolean) => {
      change('groupByDomain', enabled);
      await save('groupByDomain');
    },
    [change, save],
  );

  return { paths, apply, change, save, toggle };
}

type UseSettingsSceneControllerArgs = {
  activeSection: SettingsSectionKey;
  focusKey?: string;
};

export type InsightLoadStatus = 'idle' | 'loading' | 'ready' | 'error';
type InsightRevisionScope = 'conversations' | 'messages' | 'article_comments';
const INSIGHT_REVISION_SCOPES: readonly InsightRevisionScope[] = ['conversations', 'messages', 'article_comments'];

type GithubAuthSummary =
  | { state: 'disconnected' }
  | { state: 'connected' }
  | { state: 'pending'; userCode: string; verificationUri: string; expiresAt: number; nextPollAt: number };

type GithubRepositoryStatus = 'ready' | 'github_app_not_installed' | 'github_no_accessible_repositories' | null;

type GithubRepositoryOption = {
  owner: string;
  repo: string;
  fullName: string;
  private: boolean;
  installationId: number;
  contentWriteCapable: boolean;
};

type GithubSafeAccount = { login: string; avatarUrl: string; url: string };

type GithubConnectionTarget = {
  repository: string;
  branch: string;
  remoteKey: string;
  installationId: number | null;
};

type GithubConnectionTestState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'uninitialized' }
  | { status: 'initializing' }
  | { status: 'success'; target: GithubConnectionTarget }
  | { status: 'error'; error: string };

function normalizeGithubConnectionTarget(value: any): GithubConnectionTarget {
  return {
    repository: String(value?.repository || ''),
    branch: String(value?.branch || ''),
    remoteKey: String(value?.remoteKey || ''),
    installationId:
      Number.isSafeInteger(value?.installationId) && value.installationId > 0 ? value.installationId : null,
  };
}

function normalizeGithubAuthSummary(value: unknown): GithubAuthSummary {
  const raw = value as any;
  if (raw?.state === 'connected') return { state: 'connected' };
  if (raw?.state === 'pending') {
    return {
      state: 'pending',
      userCode: String(raw.userCode || ''),
      verificationUri: String(raw.verificationUri || ''),
      expiresAt: Number(raw.expiresAt) || 0,
      nextPollAt: Number(raw.nextPollAt) || 0,
    };
  }
  return { state: 'disconnected' };
}

function normalizeGithubRepositoryOptions(value: unknown): GithubRepositoryOption[] {
  return (Array.isArray(value) ? value : []).flatMap((row: any) => {
    const fullName = String(row?.fullName || '').trim();
    if (!fullName) return [];
    return [
      {
        owner: String(row?.owner || '').trim(),
        repo: String(row?.repo || '').trim(),
        fullName,
        private: row?.private === true,
        installationId: Number.isSafeInteger(row?.installationId) && row.installationId > 0 ? row.installationId : 0,
        contentWriteCapable: row?.contentWriteCapable === true,
      },
    ];
  });
}

export function useSettingsSceneController(args: UseSettingsSceneControllerArgs) {
  const { activeSection, focusKey = '' } = args;

  const [busyCount, setBusyCount] = useState(0);
  const busy = busyCount > 0;
  const [error, setError] = useState<string | null>(null);
  const taskQueueRef = useRef<Promise<void>>(Promise.resolve());

  // Notion
  const [notionConnected, setNotionConnected] = useState<boolean | null>(null);
  const [notionWorkspaceName, setNotionWorkspaceName] = useState<string>('');
  const [notionInternalConnection, setNotionInternalConnection] = useState(false);
  const [notionPendingState, setNotionPendingState] = useState<string>('');
  const [notionLastError, setNotionLastError] = useState<string>('');
  const [notionParentPageId, setNotionParentPageId] = useState<string>('');
  const [notionParentPageTitle, setNotionParentPageTitle] = useState<string>('');
  const [notionPages, setNotionPages] = useState<NotionPageOption[] | null>(null);
  const [loadingNotionPages, setLoadingNotionPages] = useState(false);
  const [pollingNotion, setPollingNotion] = useState(false);
  const notionConnectedRef = useRef<boolean | null>(null);
  const notionPendingStateRef = useRef('');
  const notionLastErrorRef = useRef('');
  const notionPollingRef = useRef(false);
  const notionAuthRequestSeqRef = useRef(0);
  const notionAuthAppliedSeqRef = useRef(0);
  const notionStartGenerationRef = useRef(0);
  const notionAuthObservationRevisionRef = useRef(0);
  const notionPendingObservationRevisionRef = useRef(0);
  const notionPagesAutoLoadRef = useRef(false);
  const [notionSyncEnabled, setNotionSyncEnabled] = useState(true);
  const [notionAutoSyncEnabled, setNotionAutoSyncEnabled] = useState(false);

  // Feishu
  const [feishuConnected, setFeishuConnected] = useState<boolean | null>(null);
  const [feishuPendingState, setFeishuPendingState] = useState<string>('');
  const [feishuLastError, setFeishuLastError] = useState<string>('');
  const [feishuClientId, setFeishuClientId] = useState<string>('');
  const [feishuClientSecret, setFeishuClientSecret] = useState<string>('');
  const [feishuClientSecretPresent, setFeishuClientSecretPresent] = useState(false);
  const [feishuClientSecretDirty, setFeishuClientSecretDirty] = useState(false);
  const [feishuTokenExchangeProxyUrl, setFeishuTokenExchangeProxyUrl] = useState<string>('');
  const [pollingFeishu, setPollingFeishu] = useState(false);
  const feishuConnectedRef = useRef<boolean | null>(null);
  const feishuPendingStateRef = useRef('');
  const feishuLastErrorRef = useRef('');
  const feishuPollingRef = useRef(false);
  const feishuAuthRequestSeqRef = useRef(0);
  const feishuAuthAppliedSeqRef = useRef(0);
  const feishuStartGenerationRef = useRef(0);
  const feishuAuthObservationRevisionRef = useRef(0);
  const feishuPendingObservationRevisionRef = useRef(0);
  const [feishuSyncEnabled, setFeishuSyncEnabled] = useState(true);
  const [feishuAutoSyncEnabled, setFeishuAutoSyncEnabled] = useState(false);
  const [feishuChatFolder, setFeishuChatFolder] = useState<string>('');
  const [feishuArticleFolder, setFeishuArticleFolder] = useState<string>('');
  const [feishuVideoFolder, setFeishuVideoFolder] = useState<string>('');

  // Obsidian
  const [obsidianApiBaseUrl, setObsidianApiBaseUrl] = useState<string>('');
  const [obsidianAuthHeaderName, setObsidianAuthHeaderName] = useState<string>('');
  const [obsidianApiKeyDraft, setObsidianApiKeyDraft] = useState<string>('');
  const [obsidianApiKeyPresent, setObsidianApiKeyPresent] = useState<boolean>(false);
  const [obsidianApiKeyMasked, setObsidianApiKeyMasked] = useState<string>('');
  const obsidianPersistedConnectionRef = useRef({ apiBaseUrl: '', authHeaderName: '' });
  const [obsidianStatus, setObsidianStatus] = useState<string>(t('statusIdle'));
  const [obsidianSyncEnabled, setObsidianSyncEnabled] = useState(true);
  const [obsidianAutoSyncEnabled, setObsidianAutoSyncEnabled] = useState(false);

  // SiYuan
  const [siyuanApiBaseUrl, setSiyuanApiBaseUrl] = useState<string>('');
  const [siyuanApiTokenDraft, setSiyuanApiTokenDraft] = useState<string>('');
  const [siyuanApiTokenPresent, setSiyuanApiTokenPresent] = useState<boolean>(false);
  const [siyuanApiTokenMasked, setSiyuanApiTokenMasked] = useState<string>('');
  const [siyuanLocation, setSiyuanLocation] = useState<SiyuanSaveLocation | null>(null);
  const [siyuanSearchQuery, setSiyuanSearchQuery] = useState<string>('');
  const [siyuanLocationCandidates, setSiyuanLocationCandidates] = useState<SiyuanDocLocation[] | null>(null);
  const [siyuanSearchingLocations, setSiyuanSearchingLocations] = useState<boolean>(false);
  const [siyuanSearchError, setSiyuanSearchError] = useState<string>('');
  const siyuanSearchGenerationRef = useRef(0);
  const siyuanPersistedBaseUrlRef = useRef('');
  const [siyuanStatus, setSiyuanStatus] = useState<string>(t('statusIdle'));
  const [siyuanSyncEnabled, setSiyuanSyncEnabled] = useState(true);
  const [siyuanAutoSyncEnabled, setSiyuanAutoSyncEnabled] = useState(false);

  // GitHub
  const [githubAuth, setGithubAuth] = useState<GithubAuthSummary>({ state: 'disconnected' });
  const [githubAccount, setGithubAccount] = useState<GithubSafeAccount | null>(null);
  const [githubRepositoryStatus, setGithubRepositoryStatus] = useState<GithubRepositoryStatus>(null);
  const [githubRepositories, setGithubRepositories] = useState<GithubRepositoryOption[]>([]);
  const [githubRepositoriesLoading, setGithubRepositoriesLoading] = useState(false);
  const [githubRepositoryDiscoveryError, setGithubRepositoryDiscoveryError] = useState('');
  const githubRepositoryDiscoveryGenerationRef = useRef(0);
  // GET_SETTINGS auth reads can overlap: reject responses older than the latest successful/direct auth update,
  // but let an older successful read become last-good when a newer read failed.
  const githubAuthRequestSeqRef = useRef(0);
  const githubAuthAppliedSeqRef = useRef(0);
  // ponytail: 这里只合并同一时刻的 Device Flow poll；poll interval 与跨调用并发仍由 service 层持久化状态最终门禁。
  const githubDevicePollInFlightRef = useRef<Promise<void> | null>(null);
  const [githubRepository, setGithubRepository] = useState('');
  const [githubBranch, setGithubBranch] = useState('');
  const githubPersistedBranchRef = useRef('');
  const [githubVerificationUrl, setGithubVerificationUrl] = useState('');
  const [githubAppUrl, setGithubAppUrl] = useState('');
  const [githubInstallUrl, setGithubInstallUrl] = useState('');
  const [githubSyncEnabled, setGithubSyncEnabled] = useState(true);
  const [githubAutoSyncEnabled, setGithubAutoSyncEnabled] = useState(false);
  const [githubConnectionTest, setGithubConnectionTest] = useState<GithubConnectionTestState>({ status: 'idle' });

  // Backup
  const [exportStatus, setExportStatus] = useState<string>('');
  const [importStatus, setImportStatus] = useState<string>('');
  const [exportErrorDetail, setExportErrorDetail] = useState('');
  const [importErrorDetail, setImportErrorDetail] = useState('');
  const [orphanMessageGroups, setOrphanMessageGroups] = useState<OrphanMessageGroup[]>([]);
  const [orphanLoadError, setOrphanLoadError] = useState('');
  const [importStats, setImportStats] = useState<ImportStats | null>(null);
  const [lastBackupExportAt, setLastBackupExportAt] = useState<number>(0);
  const [includeSensitiveBackupData, setIncludeSensitiveBackupData] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const backupImportRef = useRef<HTMLDivElement | null>(null);
  const [notionAdvancedOpen, setNotionAdvancedOpen] = useState(false);
  const [notionChatDatabaseId, setNotionChatDatabaseId] = useState<string>('');
  const [notionArticleDatabaseId, setNotionArticleDatabaseId] = useState<string>('');
  const [notionVideoDatabaseId, setNotionVideoDatabaseId] = useState<string>('');
  const savedNotionDatabaseIds = useRef({ chat: '', article: '', video: '' });

  // Inpage
  const [inpageDisplayMode, setInpageDisplayMode] = useState<InpageDisplayMode>('all');
  const inpageDisplayObservationRevisionRef = useRef(0);
  const [aiChatAutoSaveEnabled, setAiChatAutoSaveEnabled] = useState<boolean>(true);
  const aiChatAutoSaveObservationRevisionRef = useRef(0);
  const [chatgptApiCaptureEnabled, setChatgptApiCaptureEnabled] = useState<boolean>(false);
  const [aiChatIncludeThinkingEnabled, setAiChatIncludeThinkingEnabled] = useState(true);
  const aiChatIncludeThinkingObservationRevisionRef = useRef(0);
  const [aiChatCacheImagesEnabled, setAiChatCacheImagesEnabled] = useState<boolean>(false);
  const [webArticleCacheImagesEnabled, setWebArticleCacheImagesEnabled] = useState<boolean>(false);
  const [antiHotlinkAdvancedOpen, setAntiHotlinkAdvancedOpen] = useState<boolean>(false);
  const [antiHotlinkRules, setAntiHotlinkRules] = useState<AntiHotlinkRuleDraft[]>(() =>
    getDefaultAntiHotlinkRulesForSettings(),
  );
  const [antiHotlinkRuleErrors, setAntiHotlinkRuleErrors] = useState<AntiHotlinkRuleRowError[]>([]);
  const [aiChatDollarMentionEnabled, setAiChatDollarMentionEnabled] = useState<boolean>(true);
  const aiChatDollarMentionObservationRevisionRef = useRef(0);
  const [localePreference, setLocalePreference] = useState<LocalePreference>(() => getLocalePreference());
  const [cliIntegrationAvailable, setCliIntegrationAvailable] = useState(false);
  const [cliIntegrationEnabled, setCliIntegrationEnabled] = useState(false);

  // Insight
  const [insightStats, setInsightStats] = useState<InsightStats | null>(null);
  const [insightLoadStatus, setInsightLoadStatus] = useState<InsightLoadStatus>('idle');
  const [insightError, setInsightError] = useState('');
  const [insightRange, setInsightRange] = useState<InsightTimeRange>('7d');
  const insightSourceDataRef = useRef<InsightStatsSourceData | null>(null);
  const insightSourceRevisionGenerationRef = useRef(0);
  const insightActivationGenerationRef = useRef(0);
  const insightObservedSectionRef = useRef(activeSection);
  const insightReadinessSettledRef = useRef(false);
  const insightSourceStaleRef = useRef(true);
  const insightStaleScopesRef = useRef(new Set<InsightRevisionScope>(INSIGHT_REVISION_SCOPES));
  const insightSourceReadInFlightRef = useRef(false);
  const insightDisposedRef = useRef(false);
  const activeSectionRef = useRef(activeSection);
  activeSectionRef.current = activeSection;
  const insightRangeRef = useRef(insightRange);
  insightRangeRef.current = insightRange;
  const startInsightSourceReadRef = useRef<() => void>(() => {});
  const [aboutYouUserName, setAboutYouUserName] = useState<string>('');

  const applyCliIntegrationStatus = useCallback((enabled: boolean, capability: CliIntegrationCapability) => {
    setCliIntegrationAvailable(capability.available === true);
    setCliIntegrationEnabled(enabled === true && capability.permissionGranted === true);
  }, []);

  const isPopup = useMemo(() => isPopupUi(), []);
  const useAppImport = useMemo(() => isPopup && isFirefoxFamilyBrowser(), [isPopup]);

  const runTask = useCallback(async (task: () => Promise<void>, options: RunTaskOptions = {}) => {
    const run = taskQueueRef.current.then(async () => {
      const { useBusy = true, clearError = true, fallbackMessage = 'failed', onError } = options;

      if (clearError) setError(null);
      if (useBusy) setBusyCount((count) => count + 1);

      try {
        await task();
        return true;
      } catch (e) {
        const message = toErrorMessage(e, fallbackMessage);
        setError(message);
        if (onError) onError(message);
        return false;
      } finally {
        if (useBusy) {
          setBusyCount((count) => (count <= 0 ? 0 : count - 1));
        }
      }
    });

    taskQueueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const {
    paths: obsidianPaths,
    apply: applyObsidianPaths,
    change: onChangeObsidianPath,
    save: onSaveObsidianPath,
    toggle: onToggleObsidianDomainGrouping,
  } = useMarkdownPathDrafts(
    normalizeObsidianPathConfig,
    saveObsidianMarkdownPaths,
    runTask,
    'save obsidian settings failed',
  );
  const {
    paths: githubPaths,
    apply: applyGithubPaths,
    change: onChangeGithubPath,
    save: onSaveGithubPath,
    toggle: onToggleGithubDomainGrouping,
  } = useMarkdownPathDrafts(getGithubPathConfig, saveGithubMarkdownPaths, runTask, 'github_settings_save_failed');

  const setNotionPollingState = useCallback((next: boolean) => {
    notionPollingRef.current = next;
    setPollingNotion(next);
  }, []);

  const setFeishuPollingState = useCallback((next: boolean) => {
    feishuPollingRef.current = next;
    setPollingFeishu(next);
  }, []);

  const applyNotionAuthStatus = useCallback(
    (value: unknown, snapshotRequestSeq?: number): boolean => {
      if (snapshotRequestSeq == null) {
        const directSeq = notionAuthRequestSeqRef.current + 1;
        notionAuthRequestSeqRef.current = directSeq;
        notionAuthAppliedSeqRef.current = directSeq;
      } else {
        if (snapshotRequestSeq <= notionAuthAppliedSeqRef.current) return false;
        notionAuthAppliedSeqRef.current = snapshotRequestSeq;
      }

      const raw = value as any;
      const connected = raw?.connected === true;
      notionConnectedRef.current = connected;
      setNotionConnected(connected);
      setNotionWorkspaceName(String(raw?.workspaceName || ''));
      setNotionInternalConnection(connected && raw?.connectionMethod === 'internal');
      if (connected) {
        notionStartGenerationRef.current += 1;
        setNotionPollingState(false);
      } else {
        setLoadingNotionPages(false);
        setNotionPages(null);
      }
      return true;
    },
    [setNotionPollingState],
  );

  const applyFeishuAuthStatus = useCallback(
    (value: unknown, snapshotRequestSeq?: number): boolean => {
      if (snapshotRequestSeq == null) {
        const directSeq = feishuAuthRequestSeqRef.current + 1;
        feishuAuthRequestSeqRef.current = directSeq;
        feishuAuthAppliedSeqRef.current = directSeq;
      } else {
        if (snapshotRequestSeq <= feishuAuthAppliedSeqRef.current) return false;
        feishuAuthAppliedSeqRef.current = snapshotRequestSeq;
      }

      const connected = (value as any)?.connected === true;
      feishuConnectedRef.current = connected;
      setFeishuConnected(connected);
      if (connected) {
        feishuStartGenerationRef.current += 1;
        setFeishuPollingState(false);
      }
      return true;
    },
    [setFeishuPollingState],
  );

  const readNotionAuthStatus = useCallback(async () => {
    const requestSeq = notionAuthRequestSeqRef.current + 1;
    notionAuthRequestSeqRef.current = requestSeq;
    const status = unwrap(await send<ApiResponse<any>>(NOTION_MESSAGE_TYPES.GET_AUTH_STATUS, {}));
    return applyNotionAuthStatus(status, requestSeq) ? status : null;
  }, [applyNotionAuthStatus]);

  const readFeishuAuthStatus = useCallback(async () => {
    const requestSeq = feishuAuthRequestSeqRef.current + 1;
    feishuAuthRequestSeqRef.current = requestSeq;
    const status = unwrap(await send<ApiResponse<any>>(FEISHU_MESSAGE_TYPES.GET_AUTH_STATUS, {}));
    return applyFeishuAuthStatus(status, requestSeq) ? status : null;
  }, [applyFeishuAuthStatus]);

  const applyNotionPendingStorageObservation = useCallback(
    (value: unknown) => {
      const next = String(value || '');
      notionAuthObservationRevisionRef.current += 1;
      notionPendingObservationRevisionRef.current += 1;
      notionPendingStateRef.current = next;
      setNotionPendingState(next);
      if (!next) {
        notionStartGenerationRef.current += 1;
        setNotionPollingState(false);
      }
    },
    [setNotionPollingState],
  );

  const applyNotionErrorStorageObservation = useCallback(
    (value: unknown) => {
      const next = String(value || '');
      notionAuthObservationRevisionRef.current += 1;
      notionLastErrorRef.current = next;
      setNotionLastError(next);
      if (next) {
        notionStartGenerationRef.current += 1;
        setNotionPollingState(false);
      }
    },
    [setNotionPollingState],
  );

  const applyFeishuPendingStorageObservation = useCallback(
    (value: unknown) => {
      const next = String(value || '');
      feishuAuthObservationRevisionRef.current += 1;
      feishuPendingObservationRevisionRef.current += 1;
      feishuPendingStateRef.current = next;
      setFeishuPendingState(next);
      if (!next) {
        feishuStartGenerationRef.current += 1;
        setFeishuPollingState(false);
      }
    },
    [setFeishuPollingState],
  );

  const applyFeishuErrorStorageObservation = useCallback(
    (value: unknown) => {
      const next = String(value || '');
      feishuAuthObservationRevisionRef.current += 1;
      feishuLastErrorRef.current = next;
      setFeishuLastError(next);
      if (next) {
        feishuStartGenerationRef.current += 1;
        setFeishuPollingState(false);
      }
    },
    [setFeishuPollingState],
  );

  const refreshNotionAuthFromStorageSignal = useCallback(async () => {
    try {
      await readNotionAuthStatus();
    } catch (_error) {
      // A token storage change is only a wake signal. Preserve the last-good safe status on read failure.
    }
  }, [readNotionAuthStatus]);

  const refreshFeishuAuthFromStorageSignal = useCallback(async () => {
    try {
      await readFeishuAuthStatus();
    } catch (_error) {
      // A token storage change is only a wake signal. Preserve the last-good safe status on read failure.
    }
  }, [readFeishuAuthStatus]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const clearGithubRepositoryDiscovery = useCallback(() => {
    githubRepositoryDiscoveryGenerationRef.current += 1;
    setGithubAccount(null);
    setGithubRepositoryStatus(null);
    setGithubRepositories([]);
    setGithubRepositoriesLoading(false);
    setGithubRepositoryDiscoveryError('');
  }, []);

  const applyGithubAuth = useCallback(
    (value: unknown, snapshotRequestSeq?: number) => {
      if (snapshotRequestSeq == null) {
        const directSeq = githubAuthRequestSeqRef.current + 1;
        githubAuthRequestSeqRef.current = directSeq;
        githubAuthAppliedSeqRef.current = directSeq;
      } else {
        if (snapshotRequestSeq <= githubAuthAppliedSeqRef.current) return;
        githubAuthAppliedSeqRef.current = snapshotRequestSeq;
      }

      const next = normalizeGithubAuthSummary(value);
      setGithubAuth(next);
      if (next.state !== 'connected') {
        setGithubConnectionTest({ status: 'idle' });
        clearGithubRepositoryDiscovery();
      }
    },
    [clearGithubRepositoryDiscovery],
  );

  const applyGithubTargetSettings = useCallback((value: any) => {
    const repository = String(value?.repository || '');
    const branch = String(value?.branch || '');
    setGithubRepository(repository);
    githubPersistedBranchRef.current = branch;
    setGithubBranch(branch);
  }, []);

  const applyGithubSettingsResponse = useCallback(
    (value: any, authSnapshotRequestSeq?: number) => {
      const settings = value?.settings || {};
      const app = value?.app || {};
      applyGithubTargetSettings(settings);
      applyGithubPaths(settings);
      setGithubVerificationUrl(String(app.verificationUrl || ''));
      setGithubAppUrl(String(app.appUrl || ''));
      setGithubInstallUrl(String(app.installUrl || ''));
      setGithubConnectionTest({ status: 'idle' });
      applyGithubAuth(value?.auth, authSnapshotRequestSeq);
    },
    [applyGithubAuth, applyGithubTargetSettings, applyGithubPaths],
  );

  const runGithubRepositoryDiscovery = useCallback(async () => {
    const requestGeneration = githubRepositoryDiscoveryGenerationRef.current + 1;
    githubRepositoryDiscoveryGenerationRef.current = requestGeneration;
    setGithubConnectionTest({ status: 'idle' });
    setGithubRepositoryDiscoveryError('');
    setGithubRepositoriesLoading(true);

    try {
      const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES, {}));
      if (githubRepositoryDiscoveryGenerationRef.current !== requestGeneration) return;

      const status: GithubRepositoryStatus =
        data?.status === 'ready' ||
        data?.status === 'github_app_not_installed' ||
        data?.status === 'github_no_accessible_repositories'
          ? data.status
          : null;
      if (status == null) throw new Error('github_repository_response_invalid');

      const login = String(data?.account?.login || '').trim();
      setGithubAccount(
        login
          ? {
              login,
              avatarUrl: String(data?.account?.avatarUrl || ''),
              url: String(data?.account?.url || ''),
            }
          : null,
      );
      setGithubRepositoryStatus(status);
      setGithubRepositories(normalizeGithubRepositoryOptions(data?.repositories));
      if (data?.appUrl) setGithubAppUrl(String(data.appUrl));
      if (data?.installUrl) setGithubInstallUrl(String(data.installUrl));
    } catch (error) {
      if (githubRepositoryDiscoveryGenerationRef.current !== requestGeneration) return;
      const message = toErrorMessage(error, 'github_repository_list_failed');
      if (message === 'github_auth_required') {
        applyGithubAuth({ state: 'disconnected' });
        return;
      }
      setGithubRepositoryDiscoveryError(message);
    } finally {
      if (githubRepositoryDiscoveryGenerationRef.current === requestGeneration) {
        setGithubRepositoriesLoading(false);
      }
    }
  }, [applyGithubAuth]);

  useEffect(() => {
    return () => {
      githubRepositoryDiscoveryGenerationRef.current += 1;
    };
  }, []);

  const refreshGithubAuthFromStorageSignal = useCallback(async () => {
    const requestSeq = githubAuthRequestSeqRef.current + 1;
    githubAuthRequestSeqRef.current = requestSeq;
    try {
      const snapshot = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.GET_SETTINGS, {}));
      applyGithubAuth(snapshot?.auth, requestSeq);
    } catch (_error) {
      // Storage changes are only a wake signal. Keep the current safe UI snapshot if rehydration fails.
    }
  }, [applyGithubAuth]);

  const refreshInternal = useCallback(async () => {
    const githubAuthRequestSeq = githubAuthRequestSeqRef.current + 1;
    githubAuthRequestSeqRef.current = githubAuthRequestSeq;
    const notionAuthObservationAtStart = notionAuthObservationRevisionRef.current;
    const feishuAuthObservationAtStart = feishuAuthObservationRevisionRef.current;
    const inpageDisplayObservationAtStart = inpageDisplayObservationRevisionRef.current;
    const aiChatAutoSaveObservationAtStart = aiChatAutoSaveObservationRevisionRef.current;
    const aiChatIncludeThinkingObservationAtStart = aiChatIncludeThinkingObservationRevisionRef.current;
    const aiChatDollarMentionObservationAtStart = aiChatDollarMentionObservationRevisionRef.current;
    const [
      ,
      feishuAuthStatus,
      notionConfigRes,
      feishuConfigRes,
      local,
      obsidianRes,
      siyuanRes,
      githubRes,
      antiHotlinkRulesDraft,
      effectiveInpageDisplayMode,
      cliIntegrationCapability,
    ] = await Promise.all([
      readNotionAuthStatus(),
      readFeishuAuthStatus(),
      send<ApiResponse<any>>(NOTION_MESSAGE_TYPES.GET_CONFIG, {}),
      send<ApiResponse<any>>(FEISHU_MESSAGE_TYPES.GET_AUTH_CONFIG, {}),
      storageGet([
        'notion_oauth_pending_state',
        'notion_oauth_last_error',
        NOTION_SYNC_PROVIDER_ENABLED_KEY,
        FEISHU_SYNC_PROVIDER_ENABLED_KEY,
        OBSIDIAN_SYNC_PROVIDER_ENABLED_KEY,
        GITHUB_SYNC_PROVIDER_ENABLED_KEY,
        SIYUAN_SYNC_PROVIDER_ENABLED_KEY,
        NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY,
        OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
        FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY,
        GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY,
        SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY,
        'ai_chat_auto_save_enabled',
        CHATGPT_API_CAPTURE_ENABLED_STORAGE_KEY,
        AI_CHAT_INCLUDE_THINKING_STORAGE_KEY,
        'ai_chat_cache_images_enabled',
        'web_article_cache_images_enabled',
        'ai_chat_dollar_mention_enabled',
        MARKDOWN_READING_PROFILE_STORAGE_KEY,
        LAST_BACKUP_EXPORT_AT_STORAGE_KEY,
        ABOUT_YOU_USER_NAME_STORAGE_KEY,
        CLI_INTEGRATION_ENABLED_STORAGE_KEY,
      ]),
      send<ApiResponse<any>>(OBSIDIAN_MESSAGE_TYPES.GET_SETTINGS, {}),
      send<ApiResponse<any>>(SIYUAN_MESSAGE_TYPES.GET_SETTINGS, {}),
      send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.GET_SETTINGS, {}),
      loadAntiHotlinkRulesForSettings({ forceRefresh: true }),
      readEffectiveInpageDisplayMode(),
      readCliIntegrationCapability(),
    ]);

    if (notionAuthObservationRevisionRef.current === notionAuthObservationAtStart) {
      const pending = String(local?.notion_oauth_pending_state || '');
      const lastError = String(local?.notion_oauth_last_error || '');
      notionPendingStateRef.current = pending;
      notionLastErrorRef.current = lastError;
      setNotionPendingState(pending);
      setNotionLastError(lastError);
      if (notionConnectedRef.current === true || lastError || !pending) setNotionPollingState(false);
    }
    const notionConfig = unwrap(notionConfigRes);
    setNotionParentPageId(String(notionConfig?.parentPageId || ''));
    setNotionParentPageTitle(String(notionConfig?.parentPageTitle || ''));
    savedNotionDatabaseIds.current = {
      chat: String(notionConfig?.databaseIds?.chat || ''),
      article: String(notionConfig?.databaseIds?.article || ''),
      video: String(notionConfig?.databaseIds?.video || ''),
    };
    setNotionChatDatabaseId(savedNotionDatabaseIds.current.chat);
    setNotionArticleDatabaseId(savedNotionDatabaseIds.current.article);
    setNotionVideoDatabaseId(savedNotionDatabaseIds.current.video);
    setNotionSyncEnabled(local?.[NOTION_SYNC_PROVIDER_ENABLED_KEY] !== false);
    setNotionAutoSyncEnabled(local?.[NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY] === true);
    setFeishuSyncEnabled(local?.[FEISHU_SYNC_PROVIDER_ENABLED_KEY] !== false);
    setFeishuAutoSyncEnabled(local?.[FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY] === true);
    setObsidianSyncEnabled(local?.[OBSIDIAN_SYNC_PROVIDER_ENABLED_KEY] !== false);
    setObsidianAutoSyncEnabled(local?.[OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY] === true);
    setGithubSyncEnabled(local?.[GITHUB_SYNC_PROVIDER_ENABLED_KEY] !== false);
    setGithubAutoSyncEnabled(local?.[GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY] === true);
    setSiyuanSyncEnabled(local?.[SIYUAN_SYNC_PROVIDER_ENABLED_KEY] !== false);
    setSiyuanAutoSyncEnabled(local?.[SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY] === true);
    applyCliIntegrationStatus(local?.[CLI_INTEGRATION_ENABLED_STORAGE_KEY] === true, cliIntegrationCapability);

    const feishuConfig = unwrap(feishuConfigRes);
    setFeishuClientId(String(feishuConfig?.clientId || ''));
    setFeishuClientSecret('');
    setFeishuClientSecretPresent(feishuConfig?.clientSecretPresent === true);
    setFeishuClientSecretDirty(false);
    if (feishuAuthObservationRevisionRef.current === feishuAuthObservationAtStart) {
      const pending = feishuAuthStatus?.pending === true ? 'pending' : '';
      const lastError = feishuAuthStatus?.errorPresent === true ? 'error' : '';
      feishuPendingStateRef.current = pending;
      feishuLastErrorRef.current = lastError;
      setFeishuPendingState(pending);
      setFeishuLastError(lastError);
      if (feishuConnectedRef.current === true || lastError || !pending) setFeishuPollingState(false);
    }
    setFeishuTokenExchangeProxyUrl(String(feishuConfig?.tokenExchangeProxyUrl || ''));
    const feishuPathConfig = await getFeishuPathConfig().catch(() => null);
    setFeishuChatFolder(String(feishuPathConfig?.chatFolder || FEISHU_DEFAULTS.chatFolder));
    setFeishuArticleFolder(String(feishuPathConfig?.articleFolder || FEISHU_DEFAULTS.articleFolder));
    setFeishuVideoFolder(String(feishuPathConfig?.videoFolder || FEISHU_DEFAULTS.videoFolder));

    if (inpageDisplayObservationRevisionRef.current === inpageDisplayObservationAtStart) {
      setInpageDisplayMode(effectiveInpageDisplayMode);
    }
    if (aiChatAutoSaveObservationRevisionRef.current === aiChatAutoSaveObservationAtStart) {
      setAiChatAutoSaveEnabled(local?.ai_chat_auto_save_enabled !== false);
    }
    setChatgptApiCaptureEnabled(local?.[CHATGPT_API_CAPTURE_ENABLED_STORAGE_KEY] === true);
    if (aiChatIncludeThinkingObservationRevisionRef.current === aiChatIncludeThinkingObservationAtStart) {
      setAiChatIncludeThinkingEnabled(local?.[AI_CHAT_INCLUDE_THINKING_STORAGE_KEY] !== false);
    }
    setAiChatCacheImagesEnabled(local?.ai_chat_cache_images_enabled === true);
    setWebArticleCacheImagesEnabled(local?.web_article_cache_images_enabled === true);
    setAntiHotlinkRules(Array.isArray(antiHotlinkRulesDraft) ? antiHotlinkRulesDraft : []);
    setAntiHotlinkRuleErrors([]);
    if (aiChatDollarMentionObservationRevisionRef.current === aiChatDollarMentionObservationAtStart) {
      setAiChatDollarMentionEnabled(local?.ai_chat_dollar_mention_enabled !== false);
    }
    setLastBackupExportAt(Number(local?.[LAST_BACKUP_EXPORT_AT_STORAGE_KEY] || 0) || 0);
    setAboutYouUserName(normalizeUserName(local?.[ABOUT_YOU_USER_NAME_STORAGE_KEY]));

    const obsidianSettings = unwrap(obsidianRes);
    setObsidianApiBaseUrl(String(obsidianSettings?.apiBaseUrl || ''));
    setObsidianAuthHeaderName(String(obsidianSettings?.authHeaderName || ''));
    setObsidianApiKeyPresent(!!obsidianSettings?.apiKeyPresent);
    setObsidianApiKeyMasked(String(obsidianSettings?.apiKeyMasked || ''));
    obsidianPersistedConnectionRef.current = {
      apiBaseUrl: String(obsidianSettings?.apiBaseUrl || ''),
      authHeaderName: String(obsidianSettings?.authHeaderName || ''),
    };
    applyObsidianPaths(obsidianSettings || {});
    setObsidianApiKeyDraft('');
    setObsidianStatus(t('statusIdle'));

    const siyuanSettings = unwrap(siyuanRes);
    const persistedSiyuanUrl = String(siyuanSettings?.apiBaseUrl || '');
    siyuanPersistedBaseUrlRef.current = persistedSiyuanUrl;
    setSiyuanApiBaseUrl(persistedSiyuanUrl);
    setSiyuanApiTokenPresent(!!siyuanSettings?.apiTokenPresent);
    setSiyuanApiTokenMasked(String(siyuanSettings?.apiTokenMasked || ''));
    setSiyuanLocation(siyuanSettings?.location ?? null);
    setSiyuanApiTokenDraft('');
    setSiyuanStatus(t('statusIdle'));

    const githubSettings = unwrap(githubRes);
    applyGithubSettingsResponse(githubSettings, githubAuthRequestSeq);
  }, [
    applyCliIntegrationStatus,
    applyGithubSettingsResponse,
    applyObsidianPaths,
    readFeishuAuthStatus,
    readNotionAuthStatus,
    setFeishuPollingState,
    setNotionPollingState,
  ]);

  useEffect(() => {
    if (activeSection !== 'github') return;
    if (githubAuth.state !== 'connected') return;
    if (githubRepositoryStatus != null) return;
    if (githubRepositoriesLoading) return;
    if (githubRepositoryDiscoveryError) return;
    void runGithubRepositoryDiscovery();
  }, [
    activeSection,
    githubAuth.state,
    githubRepositoriesLoading,
    githubRepositoryDiscoveryError,
    githubRepositoryStatus,
    runGithubRepositoryDiscovery,
  ]);

  useEffect(() => {
    return storageOnChanged((changes: any, areaName: string) => {
      if (areaName !== 'local') return;
      if (!changes || typeof changes !== 'object') return;

      if (Object.prototype.hasOwnProperty.call(changes, NOTION_SYNC_PROVIDER_ENABLED_KEY)) {
        const nextValue = changes[NOTION_SYNC_PROVIDER_ENABLED_KEY]?.newValue;
        setNotionSyncEnabled(nextValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY)) {
        const nextValue = changes[NOTION_AUTO_SYNC_ENABLED_STORAGE_KEY]?.newValue;
        setNotionAutoSyncEnabled(nextValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, OBSIDIAN_SYNC_PROVIDER_ENABLED_KEY)) {
        const nextValue = changes[OBSIDIAN_SYNC_PROVIDER_ENABLED_KEY]?.newValue;
        setObsidianSyncEnabled(nextValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY)) {
        const nextValue = changes[OBSIDIAN_AUTO_SYNC_ENABLED_STORAGE_KEY]?.newValue;
        setObsidianAutoSyncEnabled(nextValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, FEISHU_SYNC_PROVIDER_ENABLED_KEY)) {
        const nextValue = changes[FEISHU_SYNC_PROVIDER_ENABLED_KEY]?.newValue;
        setFeishuSyncEnabled(nextValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY)) {
        const nextValue = changes[FEISHU_AUTO_SYNC_ENABLED_STORAGE_KEY]?.newValue;
        setFeishuAutoSyncEnabled(nextValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, GITHUB_SYNC_PROVIDER_ENABLED_KEY)) {
        const nextValue = changes[GITHUB_SYNC_PROVIDER_ENABLED_KEY]?.newValue;
        setGithubSyncEnabled(nextValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY)) {
        const nextValue = changes[GITHUB_AUTO_SYNC_ENABLED_STORAGE_KEY]?.newValue;
        setGithubAutoSyncEnabled(nextValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, SIYUAN_SYNC_PROVIDER_ENABLED_KEY)) {
        const nextValue = changes[SIYUAN_SYNC_PROVIDER_ENABLED_KEY]?.newValue;
        setSiyuanSyncEnabled(nextValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY)) {
        const nextValue = changes[SIYUAN_AUTO_SYNC_ENABLED_STORAGE_KEY]?.newValue;
        setSiyuanAutoSyncEnabled(nextValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, GITHUB_AUTH_STATE_KEY)) {
        void refreshGithubAuthFromStorageSignal();
      }
      if (Object.prototype.hasOwnProperty.call(changes, CLI_INTEGRATION_ENABLED_STORAGE_KEY)) {
        const enabled = changes[CLI_INTEGRATION_ENABLED_STORAGE_KEY]?.newValue === true;
        if (!enabled) {
          setCliIntegrationEnabled(false);
        } else {
          void readCliIntegrationCapability()
            .then((capability) => applyCliIntegrationStatus(true, capability))
            .catch(() => setCliIntegrationEnabled(false));
        }
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'ai_chat_auto_save_enabled')) {
        aiChatAutoSaveObservationRevisionRef.current += 1;
        setAiChatAutoSaveEnabled(changes.ai_chat_auto_save_enabled?.newValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, CHATGPT_API_CAPTURE_ENABLED_STORAGE_KEY)) {
        setChatgptApiCaptureEnabled(changes[CHATGPT_API_CAPTURE_ENABLED_STORAGE_KEY]?.newValue === true);
      }
      if (Object.prototype.hasOwnProperty.call(changes, AI_CHAT_INCLUDE_THINKING_STORAGE_KEY)) {
        aiChatIncludeThinkingObservationRevisionRef.current += 1;
        setAiChatIncludeThinkingEnabled(changes[AI_CHAT_INCLUDE_THINKING_STORAGE_KEY]?.newValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'ai_chat_dollar_mention_enabled')) {
        aiChatDollarMentionObservationRevisionRef.current += 1;
        setAiChatDollarMentionEnabled(changes.ai_chat_dollar_mention_enabled?.newValue !== false);
      }
      if (Object.prototype.hasOwnProperty.call(changes, INPAGE_DISPLAY_MODE_STORAGE_KEY)) {
        const revision = ++inpageDisplayObservationRevisionRef.current;
        const normalized = normalizeInpageDisplayMode(changes[INPAGE_DISPLAY_MODE_STORAGE_KEY]?.newValue);
        if (normalized) {
          setInpageDisplayMode(normalized);
        } else {
          void readEffectiveInpageDisplayMode()
            .then((mode) => {
              if (inpageDisplayObservationRevisionRef.current === revision) setInpageDisplayMode(mode);
            })
            .catch(() => {
              if (inpageDisplayObservationRevisionRef.current === revision) setInpageDisplayMode('all');
            });
        }
      }
      if (Object.prototype.hasOwnProperty.call(changes, ANTI_HOTLINK_RULES_SETTINGS_STORAGE_KEY)) {
        void loadAntiHotlinkRulesForSettings({ forceRefresh: true })
          .then((rules) => {
            setAntiHotlinkRules(Array.isArray(rules) ? rules : []);
            setAntiHotlinkRuleErrors([]);
          })
          .catch(() => {});
      }

      if (Object.prototype.hasOwnProperty.call(changes, 'notion_oauth_pending_state')) {
        applyNotionPendingStorageObservation(changes.notion_oauth_pending_state?.newValue);
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'notion_oauth_last_error')) {
        applyNotionErrorStorageObservation(changes.notion_oauth_last_error?.newValue);
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'notion_oauth_token_v1')) {
        void refreshNotionAuthFromStorageSignal();
      }

      if (Object.prototype.hasOwnProperty.call(changes, 'feishu_oauth_pending_state')) {
        applyFeishuPendingStorageObservation(changes.feishu_oauth_pending_state?.newValue);
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'feishu_oauth_last_error')) {
        applyFeishuErrorStorageObservation(changes.feishu_oauth_last_error?.newValue);
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'feishu_oauth_token_v1')) {
        void refreshFeishuAuthFromStorageSignal();
      }

      if (Object.prototype.hasOwnProperty.call(changes, FEISHU_STORAGE_KEYS.chatFolder)) {
        const nextValue = changes[FEISHU_STORAGE_KEYS.chatFolder]?.newValue;
        setFeishuChatFolder(normalizeFeishuFolderPath(nextValue, FEISHU_DEFAULTS.chatFolder));
      }
      if (Object.prototype.hasOwnProperty.call(changes, FEISHU_STORAGE_KEYS.articleFolder)) {
        const nextValue = changes[FEISHU_STORAGE_KEYS.articleFolder]?.newValue;
        setFeishuArticleFolder(normalizeFeishuFolderPath(nextValue, FEISHU_DEFAULTS.articleFolder));
      }
      if (Object.prototype.hasOwnProperty.call(changes, FEISHU_STORAGE_KEYS.videoFolder)) {
        const nextValue = changes[FEISHU_STORAGE_KEYS.videoFolder]?.newValue;
        setFeishuVideoFolder(normalizeFeishuFolderPath(nextValue, FEISHU_DEFAULTS.videoFolder));
      }
    });
  }, [
    applyFeishuErrorStorageObservation,
    applyFeishuPendingStorageObservation,
    applyNotionErrorStorageObservation,
    applyNotionPendingStorageObservation,
    refreshFeishuAuthFromStorageSignal,
    applyCliIntegrationStatus,
    refreshGithubAuthFromStorageSignal,
    refreshNotionAuthFromStorageSignal,
  ]);

  useEffect(() => {
    void runTask(refreshInternal);
  }, [refreshInternal, runTask]);

  const onSaveFeishuPaths = useCallback(async () => {
    if (busy) return;

    await runTask(
      async () => {
        const next = await saveFeishuPathConfig({
          chatFolder: feishuChatFolder,
          articleFolder: feishuArticleFolder,
          videoFolder: feishuVideoFolder,
        });
        setFeishuChatFolder(String(next.chatFolder || FEISHU_DEFAULTS.chatFolder));
        setFeishuArticleFolder(String(next.articleFolder || FEISHU_DEFAULTS.articleFolder));
        setFeishuVideoFolder(String(next.videoFolder || FEISHU_DEFAULTS.videoFolder));
      },
      { fallbackMessage: 'save feishu paths failed' },
    );
  }, [busy, feishuArticleFolder, feishuChatFolder, feishuVideoFolder, runTask]);

  useEffect(() => {
    if (!pollingNotion) return;
    if (notionConnected || notionLastError || !notionPendingState) {
      setNotionPollingState(false);
      return;
    }
    const timer = setTimeout(() => setNotionPollingState(false), 60_000);
    return () => clearTimeout(timer);
  }, [notionConnected, notionLastError, notionPendingState, pollingNotion, setNotionPollingState]);

  useEffect(() => {
    if (!pollingFeishu) return;
    if (feishuConnected || feishuLastError || !feishuPendingState) {
      setFeishuPollingState(false);
      return;
    }
    const timer = setTimeout(() => setFeishuPollingState(false), 60_000);
    return () => clearTimeout(timer);
  }, [feishuConnected, feishuLastError, feishuPendingState, pollingFeishu, setFeishuPollingState]);

  const notionPageOptions = useMemo(() => {
    const list = Array.isArray(notionPages) ? notionPages.slice() : [];
    const selectedId = String(notionParentPageId || '').trim();

    if (selectedId && !list.some((page) => String(page?.id || '').trim() === selectedId)) {
      const title = String(notionParentPageTitle || '').trim();
      list.unshift({ id: selectedId, title: title || selectedId });
    }

    const seen = new Set<string>();
    return list.filter((page) => {
      const id = page && page.id ? String(page.id).trim() : '';
      if (!id) return false;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }, [notionPages, notionParentPageId, notionParentPageTitle]);

  const onNotionConnectOrDisconnect = useCallback(async () => {
    if (notionConnectedRef.current !== true && notionPollingRef.current) return;

    await runTask(async () => {
      if (notionConnectedRef.current !== true && notionPollingRef.current) return;
      const status = await readNotionAuthStatus();
      if (!status) return;

      if (status.connected === true) {
        unwrap(await send<ApiResponse<{ disconnected: boolean }>>(NOTION_MESSAGE_TYPES.DISCONNECT, {}));
        notionAuthObservationRevisionRef.current += 1;
        notionStartGenerationRef.current += 1;
        applyNotionAuthStatus({ connected: false, workspaceName: '' });
        notionPendingStateRef.current = '';
        notionLastErrorRef.current = '';
        setNotionPendingState('');
        setNotionLastError('');
        setNotionPages(null);
        setNotionPollingState(false);
        setLoadingNotionPages(false);
        return;
      }
      if (notionPollingRef.current) return;

      const requestGeneration = notionStartGenerationRef.current + 1;
      notionStartGenerationRef.current = requestGeneration;
      const pendingObservationRevisionAtStart = notionPendingObservationRevisionRef.current;
      const response = await send<ApiResponse<{ state: string }>>(NOTION_MESSAGE_TYPES.START_AUTH, {});
      const authError = response?.error?.message;
      if (!response?.ok && (authError === NOTION_OAUTH_NETWORK_ERROR || authError === NOTION_OAUTH_SERVICE_ERROR)) {
        if (notionStartGenerationRef.current === requestGeneration) {
          applyNotionPendingStorageObservation('');
          applyNotionErrorStorageObservation(authError);
        }
        return;
      }
      const started = unwrap(response);
      const state = String(started?.state || '').trim();
      if (!state) throw new Error('notion oauth start returned invalid state');
      if (notionStartGenerationRef.current !== requestGeneration) return;
      if (
        notionPendingObservationRevisionRef.current !== pendingObservationRevisionAtStart &&
        notionPendingStateRef.current !== state
      ) {
        return;
      }

      notionAuthObservationRevisionRef.current += 1;
      notionPendingStateRef.current = state;
      notionLastErrorRef.current = '';
      setNotionPendingState(state);
      setNotionLastError('');
      setNotionPollingState(true);
    });
  }, [
    applyNotionAuthStatus,
    applyNotionErrorStorageObservation,
    applyNotionPendingStorageObservation,
    readNotionAuthStatus,
    runTask,
    setNotionPollingState,
  ]);

  const onConnectNotionInternal = useCallback(
    async (token: string) =>
      runTask(async () => {
        let response: ApiResponse<unknown>;
        try {
          response = await send<ApiResponse<unknown>>(NOTION_MESSAGE_TYPES.CONNECT_INTERNAL, { token });
        } catch {
          throw new Error(t('notionInternalConnectFailed'));
        }
        if (!response?.ok) {
          const code = response?.error?.message;
          const messages: Record<string, string> = {
            [NOTION_INTERNAL_AUTH_ERRORS.alreadyConnected]: t('notionAlreadyConnected'),
            [NOTION_INTERNAL_AUTH_ERRORS.invalidToken]: t('notionInternalTokenInvalid'),
            [NOTION_INTERNAL_AUTH_ERRORS.wrongTokenType]: t('notionInternalTokenRequired'),
            [NOTION_INTERNAL_AUTH_ERRORS.network]: t('notionApiUnreachable'),
            [NOTION_INTERNAL_AUTH_ERRORS.permission]: t('notionInternalTokenPermission'),
            [NOTION_INTERNAL_AUTH_ERRORS.rateLimited]: t('notionApiRateLimited'),
            [NOTION_INTERNAL_AUTH_ERRORS.service]: t('notionApiUnavailable'),
          };
          throw new Error(messages[String(code)] || t('notionInternalConnectFailed'));
        }
        const status = await readNotionAuthStatus();
        if (!status?.connected || status.connectionMethod !== 'internal') {
          throw new Error(t('notionInternalConnectFailed'));
        }
        applyNotionPendingStorageObservation('');
        applyNotionErrorStorageObservation('');
      }),
    [runTask, readNotionAuthStatus, applyNotionPendingStorageObservation, applyNotionErrorStorageObservation],
  );

  const onToggleNotionSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setSyncProviderEnabled('notion', enabled);
          setNotionSyncEnabled(enabled);
        },
        { fallbackMessage: 'save notion sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleNotionAutoSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setAutoSyncEnabled('notion', enabled);
          setNotionAutoSyncEnabled(enabled);
        },
        { fallbackMessage: 'save notion auto sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleObsidianSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setSyncProviderEnabled('obsidian', enabled);
          setObsidianSyncEnabled(enabled);
        },
        { fallbackMessage: 'save obsidian sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleObsidianAutoSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setAutoSyncEnabled('obsidian', enabled);
          setObsidianAutoSyncEnabled(enabled);
        },
        { fallbackMessage: 'save obsidian auto sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleSiyuanSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setSyncProviderEnabled('siyuan', enabled);
          setSiyuanSyncEnabled(enabled);
        },
        { fallbackMessage: 'save siyuan sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleSiyuanAutoSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setAutoSyncEnabled('siyuan', enabled);
          setSiyuanAutoSyncEnabled(enabled);
        },
        { fallbackMessage: 'save siyuan auto sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleFeishuSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setSyncProviderEnabled('feishu', enabled);
          setFeishuSyncEnabled(enabled);
        },
        { fallbackMessage: 'save feishu sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleFeishuAutoSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setAutoSyncEnabled('feishu', enabled);
          setFeishuAutoSyncEnabled(enabled);
        },
        { fallbackMessage: 'save feishu auto sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleGithubSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setSyncProviderEnabled('github', enabled);
          setGithubSyncEnabled(enabled);
        },
        { fallbackMessage: 'save github sync enabled failed' },
      );
    },
    [runTask],
  );

  const onToggleGithubAutoSyncEnabled = useCallback(
    async (enabled: boolean) => {
      await runTask(
        async () => {
          await setAutoSyncEnabled('github', enabled);
          setGithubAutoSyncEnabled(enabled);
        },
        { fallbackMessage: 'save github auto sync enabled failed' },
      );
    },
    [runTask],
  );

  const onGithubConnect = useCallback(async () => {
    await runTask(
      async () => {
        const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.START_DEVICE_FLOW, {}));
        applyGithubAuth(data?.auth);
      },
      { fallbackMessage: 'github_device_start_failed' },
    );
  }, [applyGithubAuth, runTask]);

  const pollGithubDeviceFlow = useCallback(() => {
    if (githubDevicePollInFlightRef.current) return githubDevicePollInFlightRef.current;

    const poll = (async () => {
      try {
        const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW, {}));
        applyGithubAuth(data?.auth);
      } catch (error) {
        // A failed poll may still advance nextPollAt or clear a terminal flow. Rehydrate the safe durable state
        // before surfacing the original error so every later timer/lifecycle reconcile follows canonical timing.
        try {
          const requestSeq = githubAuthRequestSeqRef.current + 1;
          githubAuthRequestSeqRef.current = requestSeq;
          const snapshot = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.GET_SETTINGS, {}));
          applyGithubAuth(snapshot?.auth, requestSeq);
        } catch (_refreshError) {
          // GET_SETTINGS is recovery only; do not replace the original poll failure.
        }
        setError(toErrorMessage(error, 'github_device_poll_failed'));
      }
    })().finally(() => {
      if (githubDevicePollInFlightRef.current === poll) githubDevicePollInFlightRef.current = null;
    });

    githubDevicePollInFlightRef.current = poll;
    return poll;
  }, [applyGithubAuth]);

  useEffect(() => {
    if (githubAuth.state !== 'pending') return;
    const delay = Math.max(0, githubAuth.nextPollAt - Date.now());
    const timer = setTimeout(() => {
      void pollGithubDeviceFlow();
    }, delay);
    return () => clearTimeout(timer);
  }, [githubAuth, pollGithubDeviceFlow]);

  useEffect(() => {
    if (githubAuth.state !== 'pending') return;

    const reconcileIfDue = () => {
      if (globalThis.document?.visibilityState === 'hidden') return;
      if (Date.now() < githubAuth.nextPollAt) return;
      void pollGithubDeviceFlow();
    };
    const onVisibilityChange = () => {
      if (globalThis.document?.visibilityState !== 'hidden') reconcileIfDue();
    };

    const documentLike = globalThis.document;
    const windowLike = globalThis.window;
    documentLike?.addEventListener('visibilitychange', onVisibilityChange);
    windowLike?.addEventListener('focus', reconcileIfDue);
    windowLike?.addEventListener('pageshow', reconcileIfDue);
    return () => {
      documentLike?.removeEventListener('visibilitychange', onVisibilityChange);
      windowLike?.removeEventListener('focus', reconcileIfDue);
      windowLike?.removeEventListener('pageshow', reconcileIfDue);
    };
  }, [githubAuth, pollGithubDeviceFlow]);

  const onCancelGithubDeviceFlow = useCallback(async () => {
    await runTask(
      async () => {
        const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.CANCEL_DEVICE_FLOW, {}));
        applyGithubAuth(data?.auth);
      },
      { fallbackMessage: 'github_device_cancel_failed' },
    );
  }, [applyGithubAuth, runTask]);

  const onDisconnectGithub = useCallback(async () => {
    await runTask(
      async () => {
        const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.DISCONNECT, {}));
        applyGithubAuth(data?.auth ?? { state: 'disconnected' });
        setGithubConnectionTest({ status: 'idle' });
      },
      { fallbackMessage: 'github_disconnect_failed' },
    );
  }, [applyGithubAuth, runTask]);

  const onRefreshGithubRepositories = useCallback(async () => {
    await runGithubRepositoryDiscovery();
  }, [runGithubRepositoryDiscovery]);

  const onChangeGithubRepository = useCallback(
    async (value: string) => {
      const next = String(value || '').trim();
      const current = String(githubRepository || '').trim();
      const allowed = githubRepositories.some(
        (repository) => repository.fullName === next && repository.contentWriteCapable,
      );
      if (!next || (next !== current && !allowed)) return;

      await runTask(
        async () => {
          const data = unwrap(
            await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.SAVE_SETTINGS, {
              repository: next,
            }),
          );
          const settings = data?.settings || {};
          applyGithubTargetSettings(settings);
          setGithubConnectionTest({ status: 'idle' });
        },
        { fallbackMessage: 'github_settings_save_failed' },
      );
    },
    [applyGithubTargetSettings, githubRepositories, githubRepository, runTask],
  );

  const onChangeGithubBranch = useCallback((value: string) => {
    setGithubBranch(value);
    setGithubConnectionTest({ status: 'idle' });
  }, []);

  const onSaveGithubBranch = useCallback(async () => {
    const saved = await runTask(
      async () => {
        const data = unwrap(
          await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.SAVE_SETTINGS, {
            branch: githubBranch,
          }),
        );
        applyGithubTargetSettings(data?.settings || {});
        setGithubConnectionTest({ status: 'idle' });
      },
      { fallbackMessage: 'github_settings_save_failed' },
    );
    if (saved) return;

    try {
      const snapshot = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.GET_SETTINGS, {}));
      applyGithubTargetSettings(snapshot?.settings || {});
    } catch (_error) {
      setGithubBranch(githubPersistedBranchRef.current);
    }
    setGithubConnectionTest({ status: 'idle' });
  }, [applyGithubTargetSettings, githubBranch, runTask]);

  const onTestGithubConnection = useCallback(async () => {
    setGithubConnectionTest({ status: 'testing' });
    await runTask(
      async () => {
        const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.TEST_CONNECTION, {}));
        setGithubConnectionTest({ status: 'success', target: normalizeGithubConnectionTarget(data?.target) });
      },
      {
        fallbackMessage: 'github_connection_test_failed',
        onError: (message) => {
          if (message === 'github_repository_uninitialized') {
            setError(null);
            setGithubConnectionTest({ status: 'uninitialized' });
            return;
          }
          setGithubConnectionTest({ status: 'error', error: message });
        },
      },
    );
  }, [runTask]);

  const onInitializeGithubRepository = useCallback(async () => {
    setGithubConnectionTest({ status: 'initializing' });
    await runTask(
      async () => {
        const data = unwrap(await send<ApiResponse<any>>(GITHUB_MESSAGE_TYPES.INITIALIZE_REPOSITORY, {}));
        setGithubConnectionTest({ status: 'success', target: normalizeGithubConnectionTarget(data?.target) });
      },
      {
        fallbackMessage: 'github_repository_initialize_failed',
        onError: (message) => setGithubConnectionTest({ status: 'error', error: message }),
      },
    );
  }, [runTask]);

  const githubTargetUnavailable = useMemo(() => {
    const selected = String(githubRepository || '')
      .trim()
      .toLowerCase();
    if (!selected || githubAuth.state !== 'connected' || githubRepositoryStatus == null) return false;
    if (githubRepositoryStatus !== 'ready') return true;
    const target = githubRepositories.find((repository) => repository.fullName.toLowerCase() === selected);
    return !target?.contentWriteCapable;
  }, [githubAuth.state, githubRepositories, githubRepository, githubRepositoryStatus]);

  const persistFeishuAuthConfig = useCallback(async () => {
    const payload: Record<string, unknown> = {
      clientId: feishuClientId,
      tokenExchangeProxyUrl: feishuTokenExchangeProxyUrl,
    };
    if (feishuClientSecretDirty) payload.clientSecret = feishuClientSecret;
    const saved = unwrap(await send<ApiResponse<any>>(FEISHU_MESSAGE_TYPES.SAVE_AUTH_CONFIG, payload));
    setFeishuTokenExchangeProxyUrl(String(saved?.tokenExchangeProxyUrl || ''));
    setFeishuClientId(String(saved?.clientId || ''));
    setFeishuClientSecretPresent(saved?.clientSecretPresent === true);
    setFeishuClientSecret('');
    setFeishuClientSecretDirty(false);
    return saved;
  }, [feishuClientId, feishuClientSecret, feishuClientSecretDirty, feishuTokenExchangeProxyUrl]);

  const onChangeFeishuClientSecret = useCallback((value: string) => {
    setFeishuClientSecret(value);
    setFeishuClientSecretDirty(true);
  }, []);

  const onResetFeishuClientSecret = useCallback(async () => {
    await runTask(
      async () => {
        const saved = unwrap(
          await send<ApiResponse<any>>(FEISHU_MESSAGE_TYPES.SAVE_AUTH_CONFIG, {
            clientSecret: '',
          }),
        );
        setFeishuClientSecret('');
        setFeishuClientSecretDirty(false);
        setFeishuClientSecretPresent(saved?.clientSecretPresent === true);
      },
      { fallbackMessage: 'reset feishu client secret failed' },
    );
  }, [runTask]);

  const onSaveFeishuAdvancedSettings = useCallback(async () => {
    await runTask(persistFeishuAuthConfig, { fallbackMessage: 'save feishu settings failed' });
  }, [persistFeishuAuthConfig, runTask]);

  const onFeishuConnectOrDisconnect = useCallback(async () => {
    if (feishuConnectedRef.current !== true && feishuPollingRef.current) return;

    await runTask(async () => {
      if (feishuConnectedRef.current !== true && feishuPollingRef.current) return;
      const status = await readFeishuAuthStatus();
      if (!status) return;

      if (status.connected === true) {
        unwrap(await send<ApiResponse<{ disconnected: boolean }>>(FEISHU_MESSAGE_TYPES.DISCONNECT, {}));
        feishuAuthObservationRevisionRef.current += 1;
        feishuStartGenerationRef.current += 1;
        applyFeishuAuthStatus({ connected: false });
        feishuPendingStateRef.current = '';
        feishuLastErrorRef.current = '';
        setFeishuPendingState('');
        setFeishuLastError('');
        setFeishuPollingState(false);
        return;
      }
      if (feishuPollingRef.current) return;

      const requestGeneration = feishuStartGenerationRef.current + 1;
      feishuStartGenerationRef.current = requestGeneration;
      const pendingObservationRevisionAtStart = feishuPendingObservationRevisionRef.current;
      await persistFeishuAuthConfig();
      const started = unwrap(await send<ApiResponse<{ state: string }>>(FEISHU_MESSAGE_TYPES.START_AUTH, {}));
      const state = String(started?.state || '').trim();
      if (!state) throw new Error('feishu oauth start returned invalid state');
      if (feishuStartGenerationRef.current !== requestGeneration) return;
      if (
        feishuPendingObservationRevisionRef.current !== pendingObservationRevisionAtStart &&
        feishuPendingStateRef.current !== state
      ) {
        return;
      }

      feishuAuthObservationRevisionRef.current += 1;
      feishuPendingStateRef.current = state;
      feishuLastErrorRef.current = '';
      setFeishuPendingState(state);
      setFeishuLastError('');
      setFeishuPollingState(true);
    });
  }, [applyFeishuAuthStatus, persistFeishuAuthConfig, readFeishuAuthStatus, runTask, setFeishuPollingState]);

  const feishuStatusText = useMemo(() => {
    if (feishuConnected == null) return t('statusUnknown');
    if (feishuConnected) return `${t('statusConnected')} ✅`;
    if (feishuLastError) return t('statusError');
    if (feishuPendingState) return t('statusWaiting');
    return t('statusNotConnected');
  }, [feishuConnected, feishuLastError, feishuPendingState]);

  const applyNotionConfig = useCallback((config: any) => {
    setNotionParentPageId(String(config?.parentPageId || ''));
    setNotionParentPageTitle(String(config?.parentPageTitle || ''));
    savedNotionDatabaseIds.current = {
      chat: String(config?.databaseIds?.chat || ''),
      article: String(config?.databaseIds?.article || ''),
      video: String(config?.databaseIds?.video || ''),
    };
    setNotionChatDatabaseId(savedNotionDatabaseIds.current.chat);
    setNotionArticleDatabaseId(savedNotionDatabaseIds.current.article);
    setNotionVideoDatabaseId(savedNotionDatabaseIds.current.video);
  }, []);

  const onLoadNotionPages = useCallback(async () => {
    setLoadingNotionPages(true);
    setNotionPages(null);
    await runTask(
      async () => {
        const res = unwrap(await send<ApiResponse<any>>(NOTION_MESSAGE_TYPES.LIST_PARENT_PAGES, {}));
        const pages = Array.isArray(res?.pages) ? (res.pages as NotionPageOption[]) : [];
        setNotionPages(pages);
      },
      { useBusy: false, fallbackMessage: 'failed to load pages' },
    );
    setLoadingNotionPages(false);
  }, [runTask]);

  useEffect(() => {
    if (!notionConnected) {
      notionPagesAutoLoadRef.current = false;
      return;
    }

    if (notionPagesAutoLoadRef.current) return;
    notionPagesAutoLoadRef.current = true;
    void onLoadNotionPages();
  }, [notionConnected, onLoadNotionPages]);

  const onSaveNotionParentPage = useCallback(
    async (id: string) => {
      const next = String(id || '').trim();
      if (!next) return false;
      return runTask(async () => {
        const response = await send<ApiResponse<any>>(NOTION_MESSAGE_TYPES.SAVE_CONFIG, {
          parentPageId: next,
        });
        const extra = response?.error?.extra;
        const code = extra && typeof extra === 'object' && 'code' in extra ? extra.code : '';
        if (code === 'invalid_notion_parent_page') throw new Error(t('notionParentPageInvalid'));
        if (code === 'notion_parent_page_unavailable') throw new Error(t('notionParentPageUnavailable'));
        applyNotionConfig(unwrap(response));
      });
    },
    [applyNotionConfig, runTask],
  );

  const onToggleNotionAdvancedOpen = useCallback(() => {
    setNotionAdvancedOpen((prev) => !prev);
  }, []);

  const onSaveNotionDatabaseId = useCallback(
    async (kind: 'chat' | 'article' | 'video') => {
      const raw =
        kind === 'chat' ? notionChatDatabaseId : kind === 'article' ? notionArticleDatabaseId : notionVideoDatabaseId;

      // A blur without edits must not overwrite a binding created by a background sync.
      if (raw === savedNotionDatabaseIds.current[kind]) return;
      await runTask(
        async () => {
          if (raw === savedNotionDatabaseIds.current[kind]) return;
          const response = await send<ApiResponse<any>>(NOTION_MESSAGE_TYPES.SAVE_CONFIG, {
            databaseIds: { [kind]: String(raw || '') },
          });
          const extra = response?.error?.extra;
          const code = extra && typeof extra === 'object' && 'code' in extra ? extra.code : '';
          if (code === 'invalid_notion_database_id') throw new Error(t('notionDatabaseInvalid'));
          if (code === 'notion_database_unavailable') throw new Error(t('notionDatabaseUnavailable'));
          if (code === 'notion_database_wrong_parent') throw new Error(t('notionDatabaseWrongParent'));
          if (code === 'notion_parent_page_required') throw new Error(t('notionDatabaseChooseDestination'));
          applyNotionConfig(unwrap(response));
        },
        { fallbackMessage: 'save notion database id failed' },
      );
    },
    [applyNotionConfig, notionArticleDatabaseId, notionChatDatabaseId, notionVideoDatabaseId, runTask],
  );

  const onResetNotionDatabaseId = useCallback(
    async (kind: 'chat' | 'article' | 'video') => {
      await runTask(
        async () => {
          const config = unwrap(
            await send<ApiResponse<any>>(NOTION_MESSAGE_TYPES.RESET_DATABASE_ID, {
              kindId: kind,
            }),
          );
          applyNotionConfig(config);
        },
        { fallbackMessage: 'reset notion database id failed' },
      );
    },
    [applyNotionConfig, runTask],
  );

  const onSaveObsidianSettings = useCallback(
    async ({ includeApiKey }: { includeApiKey?: boolean } = {}) => {
      const connection = { apiBaseUrl: obsidianApiBaseUrl, authHeaderName: obsidianAuthHeaderName };
      const apiKey = includeApiKey && obsidianApiKeyDraft.trim() ? obsidianApiKeyDraft : undefined;
      await runTask(
        async () => {
          if (
            !apiKey &&
            connection.apiBaseUrl === obsidianPersistedConnectionRef.current.apiBaseUrl &&
            connection.authHeaderName === obsidianPersistedConnectionRef.current.authHeaderName
          )
            return;
          setError(null);
          setObsidianStatus(t('statusSaving'));
          const data = unwrap(
            await send<ApiResponse<any>>(OBSIDIAN_MESSAGE_TYPES.SAVE_SETTINGS, {
              ...connection,
              ...(apiKey === undefined ? {} : { apiKey }),
            }),
          );
          const persisted = {
            apiBaseUrl: String(data?.apiBaseUrl || ''),
            authHeaderName: String(data?.authHeaderName || ''),
          };
          obsidianPersistedConnectionRef.current = persisted;
          setObsidianApiBaseUrl((current) => (current === connection.apiBaseUrl ? persisted.apiBaseUrl : current));
          setObsidianAuthHeaderName((current) =>
            current === connection.authHeaderName ? persisted.authHeaderName : current,
          );
          setObsidianApiKeyPresent(!!data?.apiKeyPresent);
          setObsidianApiKeyMasked(String(data?.apiKeyMasked || ''));
          if (apiKey !== undefined) setObsidianApiKeyDraft((current) => (current === apiKey ? '' : current));
          setObsidianStatus(t('statusSaved'));
        },
        {
          useBusy: false,
          clearError: false,
          fallbackMessage: 'failed',
          onError: () => setObsidianStatus(t('statusError')),
        },
      );
    },
    [obsidianApiBaseUrl, obsidianApiKeyDraft, obsidianAuthHeaderName, runTask],
  );

  const onTestObsidianConnection = useCallback(async () => {
    setObsidianStatus(t('statusTesting'));

    await runTask(
      async () => {
        const response = await send<ApiResponse<any>>(OBSIDIAN_MESSAGE_TYPES.TEST_CONNECTION, {});
        const data = unwrap(response);
        const ok = data && data.ok === true;
        const message = data && data.message ? String(data.message) : '';
        setObsidianStatus(
          ok ? `${t('statusOk')} ✓ ${message}`.trim() : `${t('statusError')}: ${message || t('phaseFailed')}`,
        );
      },
      {
        fallbackMessage: 'failed',
        onError: (message) => {
          setObsidianStatus(`${t('statusError')}: ${message}`);
        },
      },
    );
  }, [runTask]);

  const onSearchSiyuanLocations = useCallback(
    async (keyword?: string) => {
      const generation = siyuanSearchGenerationRef.current + 1;
      siyuanSearchGenerationRef.current = generation;
      setSiyuanSearchingLocations(true);
      setSiyuanSearchError('');
      try {
        const data = unwrap(
          await send<ApiResponse<{ items?: SiyuanDocLocation[] }>>(SIYUAN_MESSAGE_TYPES.SEARCH_DOCS, {
            keyword: keyword ?? siyuanSearchQuery,
          }),
        );
        if (siyuanSearchGenerationRef.current !== generation) return;
        setSiyuanLocationCandidates(Array.isArray(data?.items) ? data.items : []);
      } catch (error) {
        if (siyuanSearchGenerationRef.current !== generation) return;
        setSiyuanSearchError(toErrorMessage(error, 'failed'));
      } finally {
        if (siyuanSearchGenerationRef.current === generation) {
          setSiyuanSearchingLocations(false);
        }
      }
    },
    [siyuanSearchQuery],
  );

  const onSaveSiyuanSettings = useCallback(
    async ({ includeApiToken }: { includeApiToken?: boolean } = {}) => {
      const apiBaseUrl = siyuanApiBaseUrl;
      const apiToken = includeApiToken && siyuanApiTokenDraft.trim() ? siyuanApiTokenDraft : undefined;
      await runTask(
        async () => {
          if (!apiToken && apiBaseUrl === siyuanPersistedBaseUrlRef.current) return;
          setError(null);
          setSiyuanStatus(t('statusSaving'));
          const data = unwrap(
            await send<ApiResponse<any>>(SIYUAN_MESSAGE_TYPES.SAVE_SETTINGS, {
              apiBaseUrl,
              ...(apiToken === undefined ? {} : { apiToken }),
            }),
          );
          const persistedUrl = String(data?.apiBaseUrl || '');
          siyuanPersistedBaseUrlRef.current = persistedUrl;
          setSiyuanApiBaseUrl((current) => (current === apiBaseUrl ? persistedUrl : current));
          setSiyuanApiTokenPresent(!!data?.apiTokenPresent);
          setSiyuanApiTokenMasked(String(data?.apiTokenMasked || ''));
          if (apiToken !== undefined) setSiyuanApiTokenDraft((current) => (current === apiToken ? '' : current));
          setSiyuanStatus(t('statusSaved'));
        },
        {
          useBusy: false,
          clearError: false,
          fallbackMessage: 'failed',
          onError: () => setSiyuanStatus(t('statusError')),
        },
      );
    },
    [runTask, siyuanApiBaseUrl, siyuanApiTokenDraft],
  );

  const onSelectSiyuanLocation = useCallback(
    async (candidate: SiyuanDocLocation) => {
      await runTask(
        async () => {
          setSiyuanStatus(t('statusSaving'));
          const data = unwrap(
            await send<ApiResponse<any>>(SIYUAN_MESSAGE_TYPES.SAVE_SETTINGS, {
              location: {
                notebookId: candidate.notebookId,
                notebookName: candidate.notebookName,
                parentPath: candidate.path,
                parentHPath: candidate.hPath,
              },
            }),
          );
          setSiyuanLocation(data?.location ?? null);
          setSiyuanStatus(t('statusSaved'));
        },
        {
          fallbackMessage: 'save siyuan location failed',
          onError: () => setSiyuanStatus(t('statusError')),
        },
      );
    },
    [runTask],
  );

  const onTestSiyuanConnection = useCallback(async () => {
    setSiyuanStatus(t('statusTesting'));
    const apiBaseUrl = siyuanApiBaseUrl;
    const apiToken = siyuanApiTokenDraft.trim() ? siyuanApiTokenDraft : undefined;

    await runTask(
      async () => {
        if (apiToken !== undefined || apiBaseUrl !== siyuanPersistedBaseUrlRef.current) {
          const saved = unwrap(
            await send<ApiResponse<any>>(SIYUAN_MESSAGE_TYPES.SAVE_SETTINGS, {
              apiBaseUrl,
              ...(apiToken === undefined ? {} : { apiToken }),
            }),
          );
          const persistedUrl = String(saved?.apiBaseUrl || '');
          siyuanPersistedBaseUrlRef.current = persistedUrl;
          setSiyuanApiBaseUrl((current) => (current === apiBaseUrl ? persistedUrl : current));
          setSiyuanApiTokenPresent(!!saved?.apiTokenPresent);
          setSiyuanApiTokenMasked(String(saved?.apiTokenMasked || ''));
          if (apiToken !== undefined) setSiyuanApiTokenDraft((current) => (current === apiToken ? '' : current));
        }
        const response = await send<ApiResponse<any>>(SIYUAN_MESSAGE_TYPES.TEST_CONNECTION, {});
        const data = unwrap(response);
        const ok = data && data.ok === true;
        const message = data && data.message ? String(data.message) : '';
        setSiyuanStatus(
          ok ? `${t('statusOk')} ✓ ${message}`.trim() : `${t('statusError')}: ${message || t('phaseFailed')}`,
        );
        if (ok) void onSearchSiyuanLocations(siyuanSearchQuery);
      },
      {
        fallbackMessage: 'failed',
        onError: (message) => {
          setSiyuanStatus(`${t('statusError')}: ${message}`);
        },
      },
    );
  }, [onSearchSiyuanLocations, runTask, siyuanApiBaseUrl, siyuanApiTokenDraft, siyuanSearchQuery]);

  const onChangeInpageDisplayMode = useCallback(
    async (next: InpageDisplayMode) => {
      await runTask(async () => {
        const revision = inpageDisplayObservationRevisionRef.current;
        const mode = await setCanonicalInpageDisplayMode(next);
        if (inpageDisplayObservationRevisionRef.current !== revision) return;
        inpageDisplayObservationRevisionRef.current += 1;
        setInpageDisplayMode(mode);
      });
    },
    [runTask],
  );

  const onToggleCliIntegration = useCallback(
    async (next: boolean) => {
      if (next) {
        // Start permissions.request before entering runTask's queued promise chain so the browser still sees the click gesture.
        const permissionOperation = enableCliIntegration().then(
          (enabled) => ({ enabled, error: null as unknown }),
          (error) => ({ enabled: false, error }),
        );
        await runTask(
          async () => {
            const result = await permissionOperation;
            if (result.error) throw result.error;
            const capability = await readCliIntegrationCapability();
            applyCliIntegrationStatus(result.enabled, capability);
          },
          { fallbackMessage: 'enable local CLI integration failed' },
        );
        return;
      }

      await runTask(
        async () => {
          await disableCliIntegration();
          const capability = await readCliIntegrationCapability();
          applyCliIntegrationStatus(false, capability);
        },
        { fallbackMessage: 'disable local CLI integration failed' },
      );
    },
    [applyCliIntegrationStatus, runTask],
  );

  const onChangeLocalePreference = useCallback(
    async (next: LocalePreference) => {
      await runTask(async () => {
        const preference = await saveLocalePreference(next);
        setLocalePreference(preference);
        globalThis.location?.reload();
      });
    },
    [runTask],
  );

  const onToggleAiChatAutoSaveEnabled = useCallback(
    async (next: boolean) => {
      await runTask(async () => {
        const revision = aiChatAutoSaveObservationRevisionRef.current;
        const normalized = next === true;
        await storageSet({ ai_chat_auto_save_enabled: normalized });
        if (aiChatAutoSaveObservationRevisionRef.current !== revision) return;
        aiChatAutoSaveObservationRevisionRef.current += 1;
        setAiChatAutoSaveEnabled(normalized);
      });
    },
    [runTask],
  );

  const onToggleChatgptApiCaptureEnabled = useCallback(
    async (next: boolean) => {
      await runTask(async () => {
        const enabled = await writeChatgptApiCaptureEnabled(next);
        setChatgptApiCaptureEnabled(enabled);
      });
    },
    [runTask],
  );

  const onToggleAiChatIncludeThinkingEnabled = useCallback(
    async (next: boolean) => {
      await runTask(async () => {
        const revision = aiChatIncludeThinkingObservationRevisionRef.current;
        await storageSet({ [AI_CHAT_INCLUDE_THINKING_STORAGE_KEY]: next });
        if (aiChatIncludeThinkingObservationRevisionRef.current !== revision) return;
        aiChatIncludeThinkingObservationRevisionRef.current += 1;
        setAiChatIncludeThinkingEnabled(next);
      });
    },
    [runTask],
  );

  const onToggleAiChatCacheImagesEnabled = useCallback(
    async (next: boolean) => {
      await runTask(async () => {
        await storageSet({ ai_chat_cache_images_enabled: next === true });
        setAiChatCacheImagesEnabled(next === true);
      });
    },
    [runTask],
  );

  const onToggleWebArticleCacheImagesEnabled = useCallback(
    async (next: boolean) => {
      await runTask(async () => {
        await storageSet({ web_article_cache_images_enabled: next === true });
        setWebArticleCacheImagesEnabled(next === true);
      });
    },
    [runTask],
  );

  const onToggleAntiHotlinkAdvancedOpen = useCallback(() => {
    setAntiHotlinkAdvancedOpen((open) => !open);
  }, []);

  const onChangeAntiHotlinkRule = useCallback((index: number, patch: Partial<AntiHotlinkRuleDraft>) => {
    setAntiHotlinkRules((prev) => {
      const list = Array.isArray(prev) ? prev : [];
      if (index < 0 || index >= list.length) return list;
      return list.map((row, rowIndex) => {
        if (rowIndex !== index) return row;
        return {
          domain: patch.domain == null ? String(row.domain || '') : String(patch.domain),
          referer: patch.referer == null ? String(row.referer || '') : String(patch.referer),
        };
      });
    });
    setAntiHotlinkRuleErrors((prev) => {
      const next = Array.isArray(prev) ? prev.slice() : [];
      if (index < 0 || index >= next.length) return next;
      const row = { ...(next[index] || {}) };
      if (Object.prototype.hasOwnProperty.call(patch, 'domain')) delete row.domain;
      if (Object.prototype.hasOwnProperty.call(patch, 'referer')) delete row.referer;
      next[index] = row;
      return next;
    });
  }, []);

  const onAddAntiHotlinkRule = useCallback(() => {
    setAntiHotlinkRules((prev) => {
      const list = Array.isArray(prev) ? prev : [];
      return list.concat([{ domain: '', referer: 'https://' }]);
    });
    setAntiHotlinkRuleErrors((prev) => {
      const list = Array.isArray(prev) ? prev.slice() : [];
      list.push({});
      return list;
    });
  }, []);

  const onRemoveAntiHotlinkRule = useCallback((index: number) => {
    setAntiHotlinkRules((prev) => {
      const list = Array.isArray(prev) ? prev : [];
      if (index < 0 || index >= list.length) return list;
      return list.filter((_, rowIndex) => rowIndex !== index);
    });
    setAntiHotlinkRuleErrors((prev) => {
      const list = Array.isArray(prev) ? prev : [];
      if (index < 0 || index >= list.length) return list;
      return list.filter((_, rowIndex) => rowIndex !== index);
    });
  }, []);

  const onApplyAntiHotlinkRules = useCallback(async () => {
    await runTask(
      async () => {
        const result = await saveAntiHotlinkRulesForSettings(antiHotlinkRules);
        if (!result.ok) {
          setAntiHotlinkRuleErrors(mapAntiHotlinkValidationIssuesToRowErrors(result.issues));
          return;
        }
        setAntiHotlinkRules(
          result.rules.map((rule) => ({
            domain: String(rule.domain || ''),
            referer: String(rule.referer || ''),
          })),
        );
        setAntiHotlinkRuleErrors([]);
      },
      {
        useBusy: false,
        clearError: false,
        fallbackMessage: 'save anti-hotlink rules failed',
      },
    );
  }, [antiHotlinkRules, runTask]);

  const onResetAntiHotlinkRules = useCallback(async () => {
    await runTask(
      async () => {
        const resetRules = await resetAntiHotlinkRulesForSettings();
        setAntiHotlinkRules(resetRules);
        setAntiHotlinkRuleErrors([]);
      },
      {
        useBusy: false,
        clearError: false,
        fallbackMessage: 'reset anti-hotlink rules failed',
      },
    );
  }, [runTask]);

  const onToggleAiChatDollarMentionEnabled = useCallback(
    async (next: boolean) => {
      await runTask(async () => {
        const revision = aiChatDollarMentionObservationRevisionRef.current;
        const normalized = next === true;
        await storageSet({ ai_chat_dollar_mention_enabled: normalized });
        if (aiChatDollarMentionObservationRevisionRef.current !== revision) return;
        aiChatDollarMentionObservationRevisionRef.current += 1;
        setAiChatDollarMentionEnabled(normalized);
      });
    },
    [runTask],
  );

  const startInsightSourceRead = useCallback(() => {
    if (
      insightDisposedRef.current ||
      activeSectionRef.current !== 'aboutyou' ||
      !insightReadinessSettledRef.current ||
      !insightSourceStaleRef.current ||
      insightSourceReadInFlightRef.current
    ) {
      return;
    }

    const sourceGeneration = insightSourceRevisionGenerationRef.current;
    const activationGeneration = insightActivationGenerationRef.current;
    const retryScopes = insightStaleScopesRef.current.size
      ? Array.from(insightStaleScopesRef.current)
      : [...INSIGHT_REVISION_SCOPES];
    insightSourceReadInFlightRef.current = true;
    setInsightLoadStatus('loading');
    setInsightError('');

    void getInsightStatsSourceData()
      .then((data) => {
        if (
          insightDisposedRef.current ||
          activeSectionRef.current !== 'aboutyou' ||
          sourceGeneration !== insightSourceRevisionGenerationRef.current ||
          activationGeneration !== insightActivationGenerationRef.current
        ) {
          return;
        }

        const rangeWindow = getInsightTimeRangeWindow(insightRangeRef.current);
        const nextStats = buildInsightStats(data, rangeWindow);
        insightSourceDataRef.current = data;
        insightSourceStaleRef.current = false;
        insightStaleScopesRef.current.clear();
        setInsightStats(nextStats);
        setInsightError('');
        setInsightLoadStatus('ready');
      })
      .catch((error) => {
        if (
          insightDisposedRef.current ||
          activeSectionRef.current !== 'aboutyou' ||
          sourceGeneration !== insightSourceRevisionGenerationRef.current ||
          activationGeneration !== insightActivationGenerationRef.current
        ) {
          return;
        }

        setInsightError(toErrorMessage(error, t('insightLoadFailed')));
        setInsightLoadStatus('error');
        requestDataRevisionRetry(retryScopes);
      })
      .finally(() => {
        insightSourceReadInFlightRef.current = false;
        if (insightDisposedRef.current) return;
        const becameStaleDuringRead = sourceGeneration !== insightSourceRevisionGenerationRef.current;
        const activationChangedDuringRead = activationGeneration !== insightActivationGenerationRef.current;
        if (
          (becameStaleDuringRead || activationChangedDuringRead) &&
          activeSectionRef.current === 'aboutyou' &&
          insightReadinessSettledRef.current &&
          insightSourceStaleRef.current
        ) {
          void Promise.resolve().then(() => startInsightSourceReadRef.current());
        }
      });
  }, []);
  startInsightSourceReadRef.current = startInsightSourceRead;

  useEffect(() => {
    insightDisposedRef.current = false;
    const unsubscribe = subscribeDataRevisionChanges((scopes) => {
      const relevantScopes = INSIGHT_REVISION_SCOPES.filter((scope) => scopes.includes(scope));
      if (!relevantScopes.length || insightDisposedRef.current) return;

      insightSourceRevisionGenerationRef.current += 1;
      insightSourceStaleRef.current = true;
      for (const scope of relevantScopes) insightStaleScopesRef.current.add(scope);
      startInsightSourceReadRef.current();
    });

    void whenDataRevisionObserverReady().then(() => {
      if (insightDisposedRef.current) return;
      insightReadinessSettledRef.current = true;
      startInsightSourceReadRef.current();
    });

    return () => {
      insightDisposedRef.current = true;
      insightActivationGenerationRef.current += 1;
      insightSourceRevisionGenerationRef.current += 1;
      insightReadinessSettledRef.current = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (insightObservedSectionRef.current !== activeSection) {
      insightObservedSectionRef.current = activeSection;
      insightActivationGenerationRef.current += 1;
    }
    if (activeSection !== 'aboutyou') return;
    startInsightSourceReadRef.current();
  }, [activeSection]);

  useEffect(() => {
    if (activeSection !== 'aboutyou') return;
    const data = insightSourceDataRef.current;
    if (!data || insightSourceStaleRef.current) return;

    const rangeWindow = getInsightTimeRangeWindow(insightRange);
    setInsightStats(buildInsightStats(data, rangeWindow));
  }, [activeSection, insightRange]);

  useEffect(() => {
    if (activeSection !== 'backup') return;
    let disposed = false;
    void listOrphanMessageGroups()
      .then((groups) => {
        if (disposed) return;
        setOrphanMessageGroups(groups);
        setOrphanLoadError('');
      })
      .catch((err) => {
        if (disposed) return;
        setOrphanLoadError(toErrorMessage(err, t('backupOrphanedLoadFailed')));
      });
    return () => {
      disposed = true;
    };
  }, [activeSection]);

  const handleRecoverOrphanConversation = useCallback(
    async (conversationId: number): Promise<Conversation | null> => {
      let recovered: Conversation | null = null;
      const success = await runTask(
        async () => {
          recovered = await recoverOrphanConversation(conversationId);
          setOrphanMessageGroups((groups) =>
            groups.map((group) => (group.conversationId === conversationId ? { ...group, recovered: true } : group)),
          );
        },
        { fallbackMessage: t('backupOrphanedLoadFailed') },
      );
      return success ? recovered : null;
    },
    [runTask],
  );

  const handleBackupExport = useCallback(async () => {
    if (busy) return;

    setExportStatus(t('backupExporting'));
    setExportErrorDetail('');
    await runTask(
      async () => {
        // Show coarse-grained progress. Export uses `zipSync()` (CSP-safe on Firefox),
        // so the UI cannot update continuously while the synchronous zip step is running.
        const stageLabel = (stage: string) => {
          switch (stage) {
            case 'open_db':
              return '1/6';
            case 'read_db':
              return '2/6';
            case 'read_storage':
              return '3/6';
            case 'assemble_files':
              return '4/6';
            case 'zip':
              return '5/6';
            case 'finalize':
              return '6/6';
            default:
              return '';
          }
        };

        // Ensure status paint happens before the potentially long synchronous zip step.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        const result = await exportBackupZip({
          includeSensitiveData: includeSensitiveBackupData,
          onProgress: ({ stage }) => {
            const label = stageLabel(stage);
            if (label) setExportStatus(`${t('backupExporting')} (${label})`);
          },
        });
        downloadBlobFile(result.blob, result.filename);

        setExportStatus(
          `${t('backupExported')} (${t('statsConversations')} ${result.counts.conversations}, ${t('statsMessages')} ${result.counts.messages}, ${t('statsComments')} ${result.counts.article_comments})`,
        );
        setLastBackupExportAt(Date.parse(result.exportedAt) || Date.now());
      },
      {
        fallbackMessage: t('backupOperationFailed'),
        onError: (message) => {
          setExportErrorDetail(message);
          const description = formatBackupFailureMessage(message);
          setError(null);
          setExportStatus(`${t('statusError')}: ${description}`);
        },
      },
    );
  }, [busy, includeSensitiveBackupData, runTask]);

  const importFromFile = useCallback(
    async (file: File) => {
      if (busy) return;

      setImportStats(null);
      setImportErrorDetail('');
      setImportStatus(`${t('backupImportingFile')}: ${file.name}`);

      await runTask(
        async () => {
          const entries = await extractZipEntries(file);
          const stats: ImportStats = await importBackupZipMerge(entries, (progress: ImportProgress) => {
            const view = formatProgress(progress);
            setImportStatus(view.text);
          });

          setImportStats(stats);
          setImportStatus(t('backupImported'));
        },
        {
          fallbackMessage: t('backupOperationFailed'),
          onError: (message) => {
            setImportErrorDetail(message);
            const description = formatBackupFailureMessage(message);
            setError(null);
            setImportStatus(`${t('statusError')}: ${description}`);
          },
        },
      );

      try {
        if (fileInputRef.current) fileInputRef.current.value = '';
      } catch (_e) {
        // ignore
      }
    },
    [busy, runTask],
  );

  const openExtensionAppSettings = useCallback(async () => {
    await openOrFocusExtensionAppTab({ route: '/settings' });
  }, []);

  const handleBackupImportClick = useCallback(async () => {
    if (busy) return;

    if (!useAppImport) {
      fileInputRef.current?.click();
      return;
    }

    setImportStatus(t('backupImportInAppFirefox'));
    await openExtensionAppSettings();

    try {
      window.close();
    } catch (_e) {
      // ignore
    }
  }, [busy, openExtensionAppSettings, useAppImport]);

  const notionStatusText = useMemo(() => {
    if (notionConnected == null) return t('statusUnknown');
    if (notionConnected) {
      const workspace = String(notionWorkspaceName || '').trim();
      const status = notionInternalConnection ? t('notionInternalConnected') : `${t('statusConnected')} ✅`;
      return workspace ? `${status} (${workspace})` : status;
    }
    if (notionLastError) return t('statusError');
    if (notionPendingState) return t('statusWaiting');
    return t('statusNotConnected');
  }, [notionConnected, notionInternalConnection, notionLastError, notionPendingState, notionWorkspaceName]);
  const notionAuthErrorText = !notionConnected
    ? notionLastError === NOTION_OAUTH_NETWORK_ERROR
      ? t('notionOAuthNetworkUnavailable')
      : notionLastError === NOTION_OAUTH_SERVICE_ERROR
        ? t('notionOAuthServiceUnavailable')
        : ''
    : '';

  useEffect(() => {
    if (activeSection !== 'backup') return;
    if (focusKey !== 'import') return;
    backupImportRef.current?.scrollIntoView({ block: 'start' });
  }, [activeSection, focusKey]);

  const onChangeAboutYouUserName = useCallback((next: string) => {
    setAboutYouUserName(normalizeUserName(next));
  }, []);

  const onSaveAboutYouUserName = useCallback(async () => {
    const value = normalizeUserName(aboutYouUserName);
    await runTask(
      async () => {
        await storageSet({ [ABOUT_YOU_USER_NAME_STORAGE_KEY]: value });
        setAboutYouUserName(value);
      },
      { useBusy: false, clearError: false, fallbackMessage: 'save user name failed' },
    );
  }, [aboutYouUserName, runTask]);

  return {
    busy,
    error,
    clearError,

    notionSyncEnabled,
    onToggleNotionSyncEnabled,
    notionAutoSyncEnabled,
    onToggleNotionAutoSyncEnabled,

    notionConnected,
    pollingNotion,
    loadingNotionPages,
    notionAdvancedOpen,
    onToggleNotionAdvancedOpen,
    notionChatDatabaseId,
    setNotionChatDatabaseId,
    notionArticleDatabaseId,
    setNotionArticleDatabaseId,
    notionVideoDatabaseId,
    setNotionVideoDatabaseId,
    onSaveNotionDatabaseId,
    onResetNotionDatabaseId,
    notionParentPageId,
    notionPageOptions,
    notionPageSearchEmpty: notionPages?.length === 0,
    notionStatusText,
    notionAuthErrorText,
    onNotionConnectOrDisconnect,
    onConnectNotionInternal,
    onSaveNotionParentPage,
    onLoadNotionPages,

    feishuSyncEnabled,
    onToggleFeishuSyncEnabled,
    feishuAutoSyncEnabled,
    onToggleFeishuAutoSyncEnabled,

    feishuConnected,
    pollingFeishu,
    feishuPendingState,
    feishuLastError,
    feishuClientId,
    setFeishuClientId,
    feishuClientSecret,
    feishuClientSecretPresent,
    onChangeFeishuClientSecret,
    onResetFeishuClientSecret,
    feishuTokenExchangeProxyUrl,
    setFeishuTokenExchangeProxyUrl,
    feishuChatFolder,
    setFeishuChatFolder,
    feishuArticleFolder,
    setFeishuArticleFolder,
    feishuVideoFolder,
    setFeishuVideoFolder,
    feishuStatusText,
    onSaveFeishuPaths,
    onSaveFeishuAdvancedSettings,
    onFeishuConnectOrDisconnect,

    obsidianSyncEnabled,
    onToggleObsidianSyncEnabled,
    obsidianAutoSyncEnabled,
    onToggleObsidianAutoSyncEnabled,

    obsidianApiBaseUrl,
    setObsidianApiBaseUrl,
    obsidianAuthHeaderName,
    setObsidianAuthHeaderName,
    obsidianApiKeyDraft,
    setObsidianApiKeyDraft,
    obsidianApiKeyPresent,
    obsidianApiKeyMasked,
    obsidianPaths,
    onToggleObsidianDomainGrouping,
    onChangeObsidianPath,
    onSaveObsidianPath,
    obsidianStatus,
    onSaveObsidianSettings,
    onTestObsidianConnection,

    siyuanSyncEnabled,
    onToggleSiyuanSyncEnabled,
    siyuanAutoSyncEnabled,
    onToggleSiyuanAutoSyncEnabled,
    siyuanApiBaseUrl,
    setSiyuanApiBaseUrl,
    siyuanApiTokenDraft,
    setSiyuanApiTokenDraft,
    siyuanApiTokenPresent,
    siyuanApiTokenMasked,
    siyuanLocation,
    siyuanSearchQuery,
    setSiyuanSearchQuery,
    siyuanLocationCandidates,
    siyuanSearchingLocations,
    siyuanSearchError,
    siyuanStatus,
    onSaveSiyuanSettings,
    onSearchSiyuanLocations,
    onSelectSiyuanLocation,
    onTestSiyuanConnection,

    githubAuth,
    githubAccount,
    githubRepositoryStatus,
    githubRepositories,
    githubRepositoriesLoading,
    githubRepositoryDiscoveryError,
    githubTargetUnavailable,
    githubRepository,
    onChangeGithubRepository,
    githubBranch,
    githubPaths,
    onToggleGithubDomainGrouping,
    onChangeGithubPath,
    onSaveGithubPath,
    onChangeGithubBranch,
    githubVerificationUrl,
    githubAppUrl,
    githubInstallUrl,
    githubSyncEnabled,
    onToggleGithubSyncEnabled,
    githubAutoSyncEnabled,
    onToggleGithubAutoSyncEnabled,
    githubConnectionTest,
    onGithubConnect,
    onCancelGithubDeviceFlow,
    onDisconnectGithub,
    onRefreshGithubRepositories,
    onSaveGithubBranch,
    onTestGithubConnection,
    onInitializeGithubRepository,

    exportStatus,
    importStatus,
    exportErrorDetail,
    importErrorDetail,
    orphanMessageGroups,
    orphanLoadError,
    handleRecoverOrphanConversation,
    importStats,
    lastBackupExportAt,
    includeSensitiveBackupData,
    setIncludeSensitiveBackupData,
    backupImportRef,
    fileInputRef,
    useAppImport,
    handleBackupExport,
    importFromFile,
    handleBackupImportClick,

    inpageDisplayMode,
    onChangeInpageDisplayMode,
    cliIntegrationAvailable,
    cliIntegrationEnabled,
    onToggleCliIntegration,
    localePreference,
    onChangeLocalePreference,
    aiChatAutoSaveEnabled,
    onToggleAiChatAutoSaveEnabled,
    chatgptApiCaptureEnabled,
    onToggleChatgptApiCaptureEnabled,
    aiChatIncludeThinkingEnabled,
    onToggleAiChatIncludeThinkingEnabled,
    aiChatCacheImagesEnabled,
    onToggleAiChatCacheImagesEnabled,
    webArticleCacheImagesEnabled,
    onToggleWebArticleCacheImagesEnabled,
    antiHotlinkAdvancedOpen,
    onToggleAntiHotlinkAdvancedOpen,
    antiHotlinkRules,
    antiHotlinkRuleErrors,
    onChangeAntiHotlinkRule,
    onAddAntiHotlinkRule,
    onRemoveAntiHotlinkRule,
    onApplyAntiHotlinkRules,
    onResetAntiHotlinkRules,
    aiChatDollarMentionEnabled,
    onToggleAiChatDollarMentionEnabled,
    insightStats,
    insightLoadStatus,
    insightError,
    insightRange,
    setInsightRange,
    aboutYouUserName,
    onChangeAboutYouUserName,
    onSaveAboutYouUserName,
  };
}
