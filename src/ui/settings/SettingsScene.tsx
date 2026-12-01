import { useEffect, useRef } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import './settings.css';
import { getURL } from '@services/shared/runtime';

import { t } from '@i18n';
import { useIsNarrowScreen } from '@ui/shared/hooks/useIsNarrowScreen';
import { headerButtonClassName } from '@ui/shared/button-styles';

import { useSettingsSceneController } from '@viewmodels/settings/useSettingsSceneController';
import { useKeyboardShortcutsController } from '@viewmodels/settings/useKeyboardShortcutsController';
import { SettingsSidebarNav, settingsSectionLabel } from '@ui/settings/SettingsSidebarNav';
import { type SettingsSectionKey } from '@viewmodels/settings/types';
import { AboutSection } from '@ui/settings/sections/AboutSection';
import { BackupSection } from '@ui/settings/sections/BackupSection';
import { InsightSection } from '@ui/settings/sections/InsightSection';
import { InpageSection } from '@ui/settings/sections/InpageSection';
import { KeyboardShortcutsSection } from '@ui/settings/sections/KeyboardShortcutsSection';
import { CliIntegrationSection } from '@ui/settings/sections/CliIntegrationSection';
import { NotionOAuthSection } from '@ui/settings/sections/NotionOAuthSection';
import { FeishuOAuthSection } from '@ui/settings/sections/FeishuOAuthSection';
import { ObsidianSettingsSection } from '@ui/settings/sections/ObsidianSettingsSection';
import { SiyuanSettingsSection } from '@ui/settings/sections/SiyuanSettingsSection';
import { GitHubSettingsSection } from '@ui/settings/sections/GitHubSettingsSection';

export type SettingsSceneProps = {
  activeSection: SettingsSectionKey;
  focusKey?: string;
  hasExplicitSection: boolean;
  onBackToList: () => void;
  onSelectSection: (key: SettingsSectionKey) => void;
  onClose?: () => void;
};

export function SettingsScene(props: SettingsSceneProps) {
  const { activeSection, focusKey = '', hasExplicitSection, onSelectSection, onBackToList, onClose } = props;

  const isNarrow = useIsNarrowScreen();
  const showList = isNarrow && !hasExplicitSection;
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const navigationFocus = useRef<SettingsSectionKey | 'detail' | null>(null);

  useEffect(() => {
    if (detailScrollRef.current && focusKey !== 'import') detailScrollRef.current.scrollTop = 0;
  }, [activeSection, focusKey]);

  useEffect(() => {
    const target = navigationFocus.current;
    if (!target || !isNarrow) return;
    navigationFocus.current = null;
    if (showList && target !== 'detail') {
      const selected = document.querySelector<HTMLButtonElement>('[data-settings-section="' + target + '"]');
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView?.({ block: 'nearest' });
    } else if (!showList && target === 'detail') {
      titleRef.current?.focus({ preventScroll: true });
    }
  }, [activeSection, isNarrow, showList]);

  const setActiveSection = (key: SettingsSectionKey) => {
    navigationFocus.current = isNarrow ? 'detail' : null;
    onSelectSection(key);
  };

  const backToList = () => {
    navigationFocus.current = activeSection;
    onBackToList();
  };

  const {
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
    notionParentPageId,
    notionChatDatabaseId,
    setNotionChatDatabaseId,
    notionArticleDatabaseId,
    setNotionArticleDatabaseId,
    notionVideoDatabaseId,
    setNotionVideoDatabaseId,
    notionPageOptions,
    notionPageSearchEmpty,
    notionStatusText,
    notionAuthErrorText,
    onToggleNotionAdvancedOpen,
    onSaveNotionDatabaseId,
    onResetNotionDatabaseId,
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
  } = useSettingsSceneController({ activeSection, focusKey });
  const keyboardShortcuts = useKeyboardShortcutsController({ active: activeSection === 'shortcuts' });

  const renderDetailContent = () => (
    <section className="settings-detail-content">
      {error ? (
        <section
          className={[
            'tw-rounded-[var(--radius-card)] tw-border tw-border-[var(--error)] tw-bg-[var(--bg-card)] tw-p-3',
            'tw-text-[var(--text-primary)]',
          ].join(' ')}
          aria-label="settings-error"
        >
          <div className="tw-flex tw-items-start tw-gap-3">
            <div className="tw-min-w-0 tw-flex-1">
              <div className="tw-text-sm tw-font-black tw-text-[var(--error)]">{error}</div>
            </div>
            <button type="button" className={headerButtonClassName()} onClick={clearError} aria-label="dismiss error">
              <X size={16} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
        </section>
      ) : null}
      {activeSection === 'notion' ? (
        <>
          <NotionOAuthSection
            busy={busy}
            syncEnabled={notionSyncEnabled}
            autoSyncEnabled={notionAutoSyncEnabled}
            notionStatusText={notionStatusText}
            notionAuthErrorText={notionAuthErrorText}
            notionConnected={!!notionConnected}
            pollingNotion={pollingNotion}
            loadingNotionPages={loadingNotionPages}
            notionAdvancedOpen={notionAdvancedOpen}
            notionParentPageId={notionParentPageId}
            notionChatDatabaseId={notionChatDatabaseId}
            notionArticleDatabaseId={notionArticleDatabaseId}
            notionVideoDatabaseId={notionVideoDatabaseId}
            notionPageOptions={notionPageOptions}
            notionPageSearchEmpty={notionPageSearchEmpty}
            notionLogoUrl={getURL('icons/notion.svg' as any)}
            onToggleSyncEnabled={(enabled) => {
              void onToggleNotionSyncEnabled(enabled);
            }}
            onToggleAutoSyncEnabled={(enabled) => {
              void onToggleNotionAutoSyncEnabled(enabled);
            }}
            onToggleAdvancedOpen={() => {
              onToggleNotionAdvancedOpen();
            }}
            onConnectOrDisconnect={() => {
              void onNotionConnectOrDisconnect();
            }}
            onConnectInternal={onConnectNotionInternal}
            onClearError={clearError}
            onSaveNotionParentPage={onSaveNotionParentPage}
            onChangeNotionChatDatabaseId={setNotionChatDatabaseId}
            onChangeNotionArticleDatabaseId={setNotionArticleDatabaseId}
            onChangeNotionVideoDatabaseId={setNotionVideoDatabaseId}
            onSaveNotionDatabaseId={(kind) => {
              void onSaveNotionDatabaseId(kind);
            }}
            onResetNotionDatabaseId={(kind) => {
              void onResetNotionDatabaseId(kind);
            }}
            onLoadNotionPages={() => {
              void onLoadNotionPages();
            }}
          />
        </>
      ) : null}

      {activeSection === 'feishu' ? (
        <FeishuOAuthSection
          busy={busy}
          syncEnabled={feishuSyncEnabled}
          autoSyncEnabled={feishuAutoSyncEnabled}
          feishuStatusText={feishuStatusText}
          feishuConnected={!!feishuConnected}
          pollingFeishu={pollingFeishu}
          feishuPendingState={feishuPendingState}
          feishuLastError={feishuLastError}
          feishuClientId={feishuClientId}
          feishuClientSecret={feishuClientSecret}
          feishuClientSecretPresent={feishuClientSecretPresent}
          feishuTokenExchangeProxyUrl={feishuTokenExchangeProxyUrl}
          feishuChatFolder={feishuChatFolder}
          feishuArticleFolder={feishuArticleFolder}
          feishuVideoFolder={feishuVideoFolder}
          feishuLogoUrl={getURL('icons/feishu.svg' as any)}
          onToggleSyncEnabled={(enabled) => {
            void onToggleFeishuSyncEnabled(enabled);
          }}
          onToggleAutoSyncEnabled={(enabled) => {
            void onToggleFeishuAutoSyncEnabled(enabled);
          }}
          onChangeClientId={setFeishuClientId}
          onChangeClientSecret={onChangeFeishuClientSecret}
          onResetClientSecret={() => {
            void onResetFeishuClientSecret();
          }}
          onChangeTokenExchangeProxyUrl={setFeishuTokenExchangeProxyUrl}
          onChangeChatFolder={setFeishuChatFolder}
          onChangeArticleFolder={setFeishuArticleFolder}
          onChangeVideoFolder={setFeishuVideoFolder}
          onSavePaths={() => {
            void onSaveFeishuPaths();
          }}
          onSaveAdvanced={() => {
            void onSaveFeishuAdvancedSettings();
          }}
          onConnectOrDisconnect={() => {
            void onFeishuConnectOrDisconnect();
          }}
        />
      ) : null}

      {activeSection === 'obsidian' ? (
        <ObsidianSettingsSection
          busy={busy}
          syncEnabled={obsidianSyncEnabled}
          autoSyncEnabled={obsidianAutoSyncEnabled}
          apiBaseUrl={obsidianApiBaseUrl}
          authHeaderName={obsidianAuthHeaderName}
          apiKeyDraft={obsidianApiKeyDraft}
          apiKeyPresent={obsidianApiKeyPresent}
          apiKeyMasked={obsidianApiKeyMasked}
          paths={obsidianPaths}
          onToggleDomainGrouping={onToggleObsidianDomainGrouping}
          onChangePath={onChangeObsidianPath}
          onSavePath={onSaveObsidianPath}
          statusText={obsidianStatus}
          obsidianLogoUrl={getURL('icons/obsidian.svg' as any)}
          onChangeApiBaseUrl={setObsidianApiBaseUrl}
          onChangeAuthHeaderName={setObsidianAuthHeaderName}
          onChangeApiKeyDraft={setObsidianApiKeyDraft}
          onToggleSyncEnabled={(enabled) => {
            void onToggleObsidianSyncEnabled(enabled);
          }}
          onToggleAutoSyncEnabled={(enabled) => {
            void onToggleObsidianAutoSyncEnabled(enabled);
          }}
          onSave={() => {
            void onSaveObsidianSettings();
          }}
          onSaveApiKey={() => {
            void onSaveObsidianSettings({ includeApiKey: true });
          }}
          onTest={() => {
            void onTestObsidianConnection();
          }}
        />
      ) : null}

      {activeSection === 'siyuan' ? (
        <SiyuanSettingsSection
          busy={busy}
          syncEnabled={siyuanSyncEnabled}
          autoSyncEnabled={siyuanAutoSyncEnabled}
          apiBaseUrl={siyuanApiBaseUrl}
          apiTokenDraft={siyuanApiTokenDraft}
          apiTokenPresent={siyuanApiTokenPresent}
          apiTokenMasked={siyuanApiTokenMasked}
          location={siyuanLocation}
          searchQuery={siyuanSearchQuery}
          locationCandidates={siyuanLocationCandidates}
          searchingLocations={siyuanSearchingLocations}
          searchError={siyuanSearchError}
          statusText={siyuanStatus}
          siyuanLogoUrl={getURL('icons/siyuan.svg' as any)}
          onChangeApiBaseUrl={setSiyuanApiBaseUrl}
          onChangeApiTokenDraft={setSiyuanApiTokenDraft}
          onChangeSearchQuery={setSiyuanSearchQuery}
          onSearchLocations={(keyword) => {
            void onSearchSiyuanLocations(keyword);
          }}
          onSelectLocation={(candidate) => {
            void onSelectSiyuanLocation(candidate);
          }}
          onToggleSyncEnabled={(enabled) => {
            void onToggleSiyuanSyncEnabled(enabled);
          }}
          onToggleAutoSyncEnabled={(enabled) => {
            void onToggleSiyuanAutoSyncEnabled(enabled);
          }}
          onSave={() => {
            void onSaveSiyuanSettings();
          }}
          onSaveApiToken={() => {
            void onSaveSiyuanSettings({ includeApiToken: true });
          }}
          onTest={() => {
            void onTestSiyuanConnection();
          }}
        />
      ) : null}

      {activeSection === 'github' ? (
        <GitHubSettingsSection
          busy={busy}
          syncEnabled={githubSyncEnabled}
          autoSyncEnabled={githubAutoSyncEnabled}
          auth={githubAuth}
          account={githubAccount}
          repositoryStatus={githubRepositoryStatus}
          repositories={githubRepositories}
          repositoriesLoading={githubRepositoriesLoading}
          repositoryDiscoveryError={githubRepositoryDiscoveryError}
          targetUnavailable={githubTargetUnavailable}
          repository={githubRepository}
          branch={githubBranch}
          paths={githubPaths}
          onToggleDomainGrouping={onToggleGithubDomainGrouping}
          onChangePath={onChangeGithubPath}
          onSavePath={(field) => {
            void onSaveGithubPath(field);
          }}
          verificationUrl={githubVerificationUrl}
          appUrl={githubAppUrl}
          installUrl={githubInstallUrl}
          connectionTest={githubConnectionTest}
          githubLogoUrl={getURL('icons/github.svg' as any)}
          onToggleSyncEnabled={(enabled) => {
            void onToggleGithubSyncEnabled(enabled);
          }}
          onToggleAutoSyncEnabled={(enabled) => {
            void onToggleGithubAutoSyncEnabled(enabled);
          }}
          onConnect={() => {
            void onGithubConnect();
          }}
          onCancelDeviceFlow={() => {
            void onCancelGithubDeviceFlow();
          }}
          onDisconnect={() => {
            void onDisconnectGithub();
          }}
          onRefreshRepositories={() => {
            void onRefreshGithubRepositories();
          }}
          onChangeRepository={(repository) => {
            void onChangeGithubRepository(repository);
          }}
          onChangeBranch={onChangeGithubBranch}
          onSaveBranch={() => {
            void onSaveGithubBranch();
          }}
          onTestConnection={() => {
            void onTestGithubConnection();
          }}
          onInitializeRepository={() => {
            void onInitializeGithubRepository();
          }}
        />
      ) : null}

      {activeSection === 'backup' ? (
        <BackupSection
          busy={busy}
          exportStatus={exportStatus}
          importStatus={importStatus}
          exportErrorDetail={exportErrorDetail}
          importErrorDetail={importErrorDetail}
          orphanMessageGroups={orphanMessageGroups}
          orphanLoadError={orphanLoadError}
          onRecoverOrphanConversation={handleRecoverOrphanConversation}
          importStats={importStats}
          lastBackupExportAt={lastBackupExportAt}
          includeSensitiveData={includeSensitiveBackupData}
          onChangeIncludeSensitiveData={setIncludeSensitiveBackupData}
          backupImportRef={backupImportRef}
          fileInputRef={fileInputRef}
          importLabel={useAppImport ? t('importInApp') : undefined}
          onImportClick={
            useAppImport
              ? () => {
                  void handleBackupImportClick();
                }
              : undefined
          }
          onExport={() => {
            void handleBackupExport();
          }}
          onImportFile={(file) => {
            void importFromFile(file);
          }}
        />
      ) : null}

      {activeSection === 'aboutyou' ? (
        <InsightSection
          status={insightLoadStatus}
          error={insightError}
          stats={insightStats}
          range={insightRange}
          onChangeRange={setInsightRange}
        />
      ) : null}

      {activeSection === 'general' ? (
        <InpageSection
          busy={busy}
          userName={aboutYouUserName}
          onChangeUserName={onChangeAboutYouUserName}
          onSaveUserName={() => {
            void onSaveAboutYouUserName();
          }}
          displayMode={inpageDisplayMode}
          onChangeDisplayMode={(next) => {
            void onChangeInpageDisplayMode(next);
          }}
          localePreference={localePreference}
          onChangeLocalePreference={(next) => {
            void onChangeLocalePreference(next);
          }}
          aiChatAutoSaveEnabled={aiChatAutoSaveEnabled}
          onToggleAiChatAutoSaveEnabled={(next) => {
            void onToggleAiChatAutoSaveEnabled(next);
          }}
          chatgptApiCaptureEnabled={chatgptApiCaptureEnabled}
          onToggleChatgptApiCaptureEnabled={(next) => {
            void onToggleChatgptApiCaptureEnabled(next);
          }}
          aiChatIncludeThinkingEnabled={aiChatIncludeThinkingEnabled}
          onToggleAiChatIncludeThinkingEnabled={(next) => {
            void onToggleAiChatIncludeThinkingEnabled(next);
          }}
          aiChatCacheImagesEnabled={aiChatCacheImagesEnabled}
          onToggleAiChatCacheImagesEnabled={(next) => {
            void onToggleAiChatCacheImagesEnabled(next);
          }}
          webArticleCacheImagesEnabled={webArticleCacheImagesEnabled}
          onToggleWebArticleCacheImagesEnabled={(next) => {
            void onToggleWebArticleCacheImagesEnabled(next);
          }}
          antiHotlinkAdvancedOpen={antiHotlinkAdvancedOpen}
          onToggleAntiHotlinkAdvancedOpen={onToggleAntiHotlinkAdvancedOpen}
          antiHotlinkRules={antiHotlinkRules}
          antiHotlinkRuleErrors={antiHotlinkRuleErrors}
          onChangeAntiHotlinkRule={onChangeAntiHotlinkRule}
          onAddAntiHotlinkRule={onAddAntiHotlinkRule}
          onRemoveAntiHotlinkRule={onRemoveAntiHotlinkRule}
          onApplyAntiHotlinkRules={() => {
            void onApplyAntiHotlinkRules();
          }}
          onResetAntiHotlinkRules={() => {
            void onResetAntiHotlinkRules();
          }}
          aiChatDollarMentionEnabled={aiChatDollarMentionEnabled}
          onToggleAiChatDollarMentionEnabled={(next) => {
            void onToggleAiChatDollarMentionEnabled(next);
          }}
        />
      ) : null}

      {activeSection === 'shortcuts' ? (
        <KeyboardShortcutsSection
          status={keyboardShortcuts.status}
          items={keyboardShortcuts.items}
          managerAccess={keyboardShortcuts.managerAccess}
          onOpenManager={() => {
            void keyboardShortcuts.openManager();
          }}
        />
      ) : null}

      {activeSection === 'cli' ? (
        <CliIntegrationSection
          busy={busy}
          cliIntegrationAvailable={cliIntegrationAvailable}
          cliIntegrationEnabled={cliIntegrationEnabled}
          onToggleCliIntegration={(next) => {
            void onToggleCliIntegration(next);
          }}
        />
      ) : null}

      {activeSection === 'aboutme' ? <AboutSection /> : null}
    </section>
  );

  return (
    <div
      className="settings-scene tw-flex tw-h-full tw-min-h-0 tw-w-full tw-min-w-0 tw-bg-[var(--bg-primary)] tw-text-[var(--text-primary)]"
      data-narrow={isNarrow}
    >
      {!isNarrow || showList ? (
        <SettingsSidebarNav
          activeSection={activeSection}
          onSelectSection={setActiveSection}
          narrow={isNarrow}
          onClose={onClose}
        />
      ) : null}
      {!isNarrow || !showList ? (
        <section className="settings-detail" aria-label={settingsSectionLabel(activeSection)}>
          {isNarrow ? (
            <header className="settings-detail-header">
              <button type="button" className="settings-info" aria-label={t('settingsBack')} onClick={backToList}>
                <ChevronLeft size={21} aria-hidden="true" />
              </button>
              <h1 ref={titleRef} tabIndex={-1}>
                {settingsSectionLabel(activeSection)}
              </h1>
              {onClose ? (
                <button
                  type="button"
                  className={headerButtonClassName()}
                  aria-label={t('closeSettings')}
                  onClick={onClose}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              ) : null}
            </header>
          ) : null}
          <div ref={detailScrollRef} className="settings-detail-scroll route-scroll">
            {renderDetailContent()}
          </div>
        </section>
      ) : null}
    </div>
  );
}
