import { getGithubPathConfig } from '@services/sync/github/settings-store';
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRef } from 'react';
import ReactDOM from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { decodeConversationLoc } from '@services/shared/conversation-loc';
import { conversationJumpLinkClassName } from '@ui/settings/ui';

const backupNavigationMocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@viewmodels/conversations/conversations-context', () => ({
  useConversationsApp: () => ({ openConversationInListScopeByLoc: backupNavigationMocks.open }),
}));

import {
  DEFAULT_SETTINGS_SECTION_KEY,
  SETTINGS_ACTIVE_SECTION_STORAGE_KEY,
  SETTINGS_SECTION_GROUPS,
  SETTINGS_SECTIONS,
  coerceSettingsSectionKey,
  readStoredSettingsSection,
} from '../../src/viewmodels/settings/types';
import { AboutSection } from '../../src/ui/settings/sections/AboutSection';
import { BackupSection } from '../../src/ui/settings/sections/BackupSection';
import { InpageSection } from '../../src/ui/settings/sections/InpageSection';
import { KeyboardShortcutsSection } from '../../src/ui/settings/sections/KeyboardShortcutsSection';
import { CliIntegrationSection } from '../../src/ui/settings/sections/CliIntegrationSection';
import { ObsidianSettingsSection } from '../../src/ui/settings/sections/ObsidianSettingsSection';
import { SiyuanSettingsSection } from '../../src/ui/settings/sections/SiyuanSettingsSection';
import { GitHubSettingsSection } from '../../src/ui/settings/sections/GitHubSettingsSection';
import { SettingsSidebarNav } from '../../src/ui/settings/SettingsSidebarNav';
import { buildSettingsDocsUrl } from '../../src/ui/settings/SettingsDocsLink';
import { navItemClassName } from '../../src/ui/shared/nav-styles';

describe('settings section definitions', () => {
  it('keeps shared selectable nav items discrete instead of cross-fading accent state', () => {
    for (const active of [false, true]) {
      const classes = navItemClassName(active);
      expect(classes).not.toContain('tw-transition-colors');
      expect(classes).not.toContain('tw-duration-150');
      expect(classes).toContain('focus-visible:tw-outline');
    }
  });

  it('builds localized website docs URLs for settings links', () => {
    expect(buildSettingsDocsUrl(undefined, 'en')).toBe('https://chiimagnus.github.io/SyncNos/docs/en/');
    expect(buildSettingsDocsUrl(undefined, 'zh')).toBe('https://chiimagnus.github.io/SyncNos/docs/');
    expect(buildSettingsDocsUrl('cli', 'en')).toBe('https://chiimagnus.github.io/SyncNos/docs/en/cli/');
    expect(buildSettingsDocsUrl('cli', 'zh')).toBe('https://chiimagnus.github.io/SyncNos/docs/cli/');
    expect(buildSettingsDocsUrl('dollar-mention', 'en')).toBe(
      'https://chiimagnus.github.io/SyncNos/docs/en/dollar-mention/',
    );
    expect(buildSettingsDocsUrl('dollar-mention', 'zh')).toBe(
      'https://chiimagnus.github.io/SyncNos/docs/dollar-mention/',
    );
    expect(buildSettingsDocsUrl('sync/github', 'en')).toBe('https://chiimagnus.github.io/SyncNos/docs/en/sync/github/');
    expect(buildSettingsDocsUrl('sync/github', 'zh')).toBe('https://chiimagnus.github.io/SyncNos/docs/sync/github/');
    expect(buildSettingsDocsUrl('sync/siyuan', 'en')).toBe('https://chiimagnus.github.io/SyncNos/docs/en/sync/siyuan/');
    expect(buildSettingsDocsUrl('sync/siyuan', 'zh')).toBe('https://chiimagnus.github.io/SyncNos/docs/sync/siyuan/');
  });

  it('keeps the flattened settings navigation order stable', () => {
    expect(SETTINGS_SECTIONS.map((section) => section.key)).toEqual([
      'general',
      'shortcuts',
      'cli',
      'notion',
      'feishu',
      'obsidian',
      'siyuan',
      'github',
      'backup',
      'aboutyou',
      'aboutme',
    ]);
  });

  it('accepts only current settings section keys and drops retired deep-link aliases', () => {
    expect(coerceSettingsSectionKey('shortcuts')).toBe('shortcuts');
    expect(coerceSettingsSectionKey('cli')).toBe('cli');
    expect(coerceSettingsSectionKey('aboutyou')).toBe('aboutyou');
    expect(coerceSettingsSectionKey('aboutme')).toBe('aboutme');
    expect(coerceSettingsSectionKey('videos')).toBeNull();
    expect(coerceSettingsSectionKey('articles')).toBeNull();
    expect(coerceSettingsSectionKey('ai_chats')).toBeNull();
    expect(coerceSettingsSectionKey('insight')).toBeNull();
    expect(coerceSettingsSectionKey('about')).toBeNull();
  });

  it('falls back to the current default for retired stored section aliases', () => {
    setupDom();
    try {
      window.localStorage.setItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY, 'insight');
      expect(readStoredSettingsSection()).toBe(DEFAULT_SETTINGS_SECTION_KEY);
      window.localStorage.setItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY, 'about');
      expect(readStoredSettingsSection()).toBe(DEFAULT_SETTINGS_SECTION_KEY);
      window.localStorage.setItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY, 'videos');
      expect(readStoredSettingsSection()).toBe(DEFAULT_SETTINGS_SECTION_KEY);
      window.localStorage.setItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY, 'articles');
      expect(readStoredSettingsSection()).toBe(DEFAULT_SETTINGS_SECTION_KEY);
      window.localStorage.setItem(SETTINGS_ACTIVE_SECTION_STORAGE_KEY, 'ai_chats');
      expect(readStoredSettingsSection()).toBe(DEFAULT_SETTINGS_SECTION_KEY);
    } finally {
      cleanupDom();
    }
  });

  it('groups sections into preferences, integrations, data, and about', () => {
    expect(SETTINGS_SECTION_GROUPS.map((group) => group.sections.map((section) => section.key))).toEqual([
      ['general', 'shortcuts', 'cli'],
      ['notion', 'feishu', 'obsidian', 'siyuan', 'github'],
      ['backup', 'aboutyou'],
      ['aboutme'],
    ]);
  });

  it('shows all sidebar groups and selected section without a search field', async () => {
    setupDom();
    const root = ReactDOM.createRoot(document.getElementById('root')!);
    const onSelectSection = vi.fn();
    act(() => {
      root.render(createElement(SettingsSidebarNav, { activeSection: 'general', onSelectSection }));
    });

    const groups = Array.from(document.querySelectorAll('nav .settings-nav-group'));
    expect(groups).toHaveLength(4);
    expect(document.querySelector('.settings-sidebar')?.firstElementChild?.tagName).toBe('NAV');
    expect(document.querySelectorAll('.settings-sidebar img')).toHaveLength(5);
    expect(document.querySelector('.settings-sidebar__close')).toBeNull();
    expect(groups.map((group) => group.querySelectorAll('button').length)).toEqual([3, 5, 2, 1]);
    expect(groups.slice(0, 3).map((group) => group.querySelector('h2')?.textContent)).toEqual([
      'Preferences',
      'Sync services',
      'Data',
    ]);
    expect(document.querySelector('[aria-current="page"]')?.textContent).toBe('General');
    expect(document.querySelectorAll('nav button svg, nav button img')).toHaveLength(11);
    const icons = Array.from(document.querySelectorAll<HTMLElement>('.settings-nav-icon'));
    expect(icons).toHaveLength(11);
    expect(icons.every((icon) => !icon.hasAttribute('style'))).toBe(true);
    expect(icons.filter((icon) => icon.querySelector('svg')).length).toBe(6);
    for (const icon of icons) {
      const glyph = icon.querySelector('svg');
      if (glyph) {
        expect(glyph.getAttribute('stroke')).toBe('currentColor');
        expect(glyph.getAttribute('fill')).toBe('none');
        expect(glyph.getAttribute('width')).toBe('18');
      }
    }
    for (const provider of ['notion', 'github'] as const) {
      const logo = document.querySelector(`[data-settings-section="${provider}"] img`);
      expect(logo?.classList.contains('webclipper-provider-logo--invert-in-dark')).toBe(true);
      act(() => root.render(createElement(SettingsSidebarNav, { activeSection: provider, onSelectSection })));
      expect(
        document
          .querySelector(`[data-settings-section="${provider}"] img`)
          ?.classList.contains('webclipper-provider-logo--invert-in-dark'),
      ).toBe(false);
    }
    act(() => root.render(createElement(SettingsSidebarNav, { activeSection: 'general', onSelectSection })));
    expect(document.querySelector('img[src=""]')).toBeNull();
    expect(document.querySelector('input[type="search"]')).toBeNull();
    const notion = document.querySelector<HTMLButtonElement>('[data-settings-section="notion"]')!;
    act(() => notion.click());
    expect(onSelectSection).toHaveBeenCalledWith('notion');

    act(() => root.unmount());
    cleanupDom();
  });

  it('renders About destinations as real links and exposes the help docs', () => {
    setupDom();
    const root = ReactDOM.createRoot(document.getElementById('root')!);

    act(() => {
      root.render(createElement(AboutSection));
    });

    const product = document.querySelector('section[aria-label="About SyncNos"]');
    expect(product).toBeTruthy();
    expect(product?.querySelector('h2')).toBeNull();
    expect(product?.querySelector('#aboutVersion')?.parentElement?.firstChild?.textContent?.trim()).toBe('SyncNos');
    expect(document.querySelector('section[aria-label="Support SyncNos"]')).toBeTruthy();
    expect(document.body.textContent).not.toContain('SyncNos WebClipper');
    expect(document.querySelector('section[aria-label="Author"] .settings-account small')).toBeNull();

    const help = document.querySelector('a[href="https://chiimagnus.github.io/SyncNos/docs/en/"]');
    expect(help?.getAttribute('aria-label')).toBe('Help docs');
    expect(help?.querySelector('svg.lucide-arrow-up-right')).toBeTruthy();
    expect(help?.textContent).toBe('');
    const externalLinks = document.querySelectorAll(
      '#linkAboutSource, #linkAboutChangelog, #linkAboutGitHub, #linkAboutAngels',
    );
    expect(externalLinks).toHaveLength(4);
    expect(document.querySelector('#linkAboutAngels')?.getAttribute('href')).toBe(
      'https://chiimagnus.notion.site/syncnos-angels',
    );
    expect(Array.from(externalLinks).every((link) => link.tagName === 'A')).toBe(true);
    expect(Array.from(externalLinks).every((link) => link.getAttribute('target') === '_blank')).toBe(true);
    for (const link of [help!, ...externalLinks]) {
      expect(link.getAttribute('aria-label')).toBeTruthy();
      expect(link.querySelector('svg.lucide-arrow-up-right[aria-hidden="true"]')?.classList).toContain(
        'tw-text-[var(--accent)]',
      );
      expect(link.textContent).toBe('');
      expect(link.hasAttribute('data-tooltip-id')).toBe(false);
      expect(link.hasAttribute('data-tooltip-content')).toBe(false);
      expect(link.hasAttribute('title')).toBe(false);
    }
    expect(document.querySelector('[id^="btnAbout"]')).toBeNull();
    expect(document.querySelector('img[src=""]')).toBeNull();

    act(() => root.unmount());
    cleanupDom();
  });

  it('wires GitHub connect, pending Device Flow, and connected repository actions without a token input', () => {
    setupDom();
    const root = ReactDOM.createRoot(document.getElementById('root')!);
    const callbacks = {
      onConnect: vi.fn(),
      onCancelDeviceFlow: vi.fn(),
      onDisconnect: vi.fn(),
      onRefreshRepositories: vi.fn(),
      onChangeRepository: vi.fn(),
      onSaveBranch: vi.fn(),
      onTestConnection: vi.fn(),
      onInitializeRepository: vi.fn(),
    };
    const baseProps: Parameters<typeof GitHubSettingsSection>[0] = {
      busy: false,
      syncEnabled: true,
      autoSyncEnabled: false,
      auth: { state: 'disconnected' },
      account: null,
      repositoryStatus: null,
      repositories: [],
      repositoriesLoading: false,
      repositoryDiscoveryError: '',
      targetUnavailable: false,
      repository: '',
      branch: 'main',
      verificationUrl: 'https://github.com/login/device',
      appUrl: 'https://github.com/apps/syncnos',
      installUrl: 'https://github.com/apps/syncnos/installations/new',
      connectionTest: { status: 'idle' },
      paths: getGithubPathConfig(),
      onToggleDomainGrouping: vi.fn(),
      onChangePath: vi.fn(),
      onSavePath: vi.fn(),
      githubLogoUrl: '/icons/github.svg',
      onToggleSyncEnabled: () => {},
      onToggleAutoSyncEnabled: () => {},
      onConnect: callbacks.onConnect,
      onCancelDeviceFlow: callbacks.onCancelDeviceFlow,
      onDisconnect: callbacks.onDisconnect,
      onRefreshRepositories: callbacks.onRefreshRepositories,
      onChangeRepository: callbacks.onChangeRepository,
      onChangeBranch: () => {},
      onSaveBranch: callbacks.onSaveBranch,
      onTestConnection: callbacks.onTestConnection,
      onInitializeRepository: callbacks.onInitializeRepository,
    };

    act(() => {
      root.render(createElement(GitHubSettingsSection, baseProps));
    });
    const connectButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Connect GitHub',
    ) as HTMLButtonElement | undefined;
    expect(connectButton).toBeTruthy();
    act(() => connectButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(callbacks.onConnect).toHaveBeenCalledTimes(1);
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(document.body.textContent || '').not.toContain('Personal Access Token');
    expect(document.body.textContent || '').not.toContain('PAT');

    act(() => {
      root.render(
        createElement(GitHubSettingsSection, {
          ...baseProps,
          auth: {
            state: 'pending',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device',
            expiresAt: Date.now() + 60_000,
            nextPollAt: Date.now() + 5_000,
          },
        }),
      );
    });
    expect(document.querySelector('[data-github-device-user-code="true"]')?.textContent).toContain('ABCD-EFGH');
    const openGithubLink = document.querySelector('[data-github-device-link="true"]') as HTMLAnchorElement | null;
    expect(openGithubLink?.getAttribute('href')).toBe('https://github.com/login/device');
    const openClick = vi.fn((event: Event) => event.preventDefault());
    openGithubLink?.addEventListener('click', openClick);
    act(() => openGithubLink!.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(openClick).toHaveBeenCalledTimes(1);
    const cancelButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement | undefined;
    act(() => cancelButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(callbacks.onCancelDeviceFlow).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        createElement(GitHubSettingsSection, {
          ...baseProps,
          auth: { state: 'connected' },
          account: { login: 'octocat', avatarUrl: '', url: 'https://github.com/octocat' },
          repositoryStatus: 'ready',
          repositories: [
            { fullName: 'owner/repo', contentWriteCapable: true },
            { fullName: 'owner/other', contentWriteCapable: true },
            { fullName: 'owner/read-only', contentWriteCapable: false },
          ],
          repository: 'owner/repo',
        }),
      );
    });
    expect(document.body.textContent || '').toContain('Connected as octocat');
    expect(document.querySelector('input[aria-label="Repository"]')).toBeNull();
    const branchInput = document.querySelector('input[aria-label="Branch"]') as HTMLInputElement | null;
    expect(branchInput).toBeTruthy();
    expect(branchInput?.className || '').toContain('webclipper-field');
    expect(branchInput?.className || '').toContain('tw-max-w-[180px]');
    for (const [label, folder] of [
      ['AI Chats Folder', 'AIChats'],
      ['Web Clipper Folder', 'WebArticles'],
      ['Video Scripts Folder', 'VideosScripts'],
    ]) {
      const note = document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
      const attachment = document.querySelector(`input[aria-label="${label} · Attachment folder"]`) as HTMLInputElement;
      expect(note.value).toBe(folder);
      expect(attachment.value).toBe('');
      expect(attachment.placeholder).toBe(folder);
    }
    const githubNote = document.querySelector('input[aria-label="AI Chats Folder"]')!;
    act(() => githubNote.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(baseProps.onSavePath).toHaveBeenCalledWith('chatFolder');
    expect(document.body.textContent || '').not.toContain('Disconnect removes GitHub credentials');
    expect(document.body.textContent || '').not.toContain('To revoke authorization completely');
    expect(document.body.textContent || '').not.toContain('One-way output');
    expect(document.body.textContent || '').not.toContain('Save target');
    expect(document.querySelector('a[href="https://github.com/apps/syncnos"]')).toBeTruthy();

    const repositoryTrigger = document.querySelector('button#githubRepository') as HTMLButtonElement | null;
    expect(repositoryTrigger?.parentElement?.className || '').toContain('tw-max-w-[180px]');
    act(() => repositoryTrigger!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    const repositoryOptions = Array.from(document.querySelectorAll('button[role="menuitemradio"]'));
    expect(repositoryOptions.some((button) => button.textContent?.includes('owner/not-authorized'))).toBe(false);
    const otherRepository = repositoryOptions.find((button) => button.textContent?.includes('owner/other')) as
      | HTMLButtonElement
      | undefined;
    act(() => otherRepository!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(callbacks.onChangeRepository).toHaveBeenCalledWith('owner/other');

    const refreshButton = document.querySelector(
      'button[aria-label="Refresh repositories"]',
    ) as HTMLButtonElement | null;
    expect(refreshButton).toBeTruthy();
    expect(repositoryTrigger?.parentElement?.parentElement?.contains(refreshButton)).toBe(true);
    act(() => refreshButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(callbacks.onRefreshRepositories).toHaveBeenCalledTimes(1);

    act(() =>
      branchInput!.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      ),
    );
    expect(callbacks.onSaveBranch).toHaveBeenCalledTimes(1);
    act(() => branchInput!.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })));
    expect(callbacks.onSaveBranch).toHaveBeenCalledTimes(2);

    for (const [label, callback] of [
      ['Disconnect', callbacks.onDisconnect],
      ['Test connection', callbacks.onTestConnection],
    ] as const) {
      const button = Array.from(document.querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.trim() === label,
      ) as HTMLButtonElement | undefined;
      expect(button).toBeTruthy();
      act(() => button!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
      expect(callback).toHaveBeenCalledTimes(1);
    }

    act(() => {
      root.render(
        createElement(GitHubSettingsSection, {
          ...baseProps,
          auth: { state: 'connected' },
          account: { login: 'octocat', avatarUrl: '', url: 'https://github.com/octocat' },
          repositoryStatus: 'ready',
          repositories: [{ fullName: 'owner/repo', contentWriteCapable: true }],
          repository: 'owner/repo',
          connectionTest: { status: 'uninitialized' },
        }),
      );
    });
    expect(document.body.textContent || '').toContain(
      'This repository is empty. Initialize it to create README.md and the first commit.',
    );
    const initializeButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Initialize repository',
    ) as HTMLButtonElement | undefined;
    expect(initializeButton).toBeTruthy();
    act(() => initializeButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(callbacks.onInitializeRepository).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    cleanupDom();
  });

  it('scopes GitHub repository discovery loading and errors to repository controls', () => {
    setupDom();
    const root = ReactDOM.createRoot(document.getElementById('root')!);
    const baseProps: Parameters<typeof GitHubSettingsSection>[0] = {
      busy: false,
      syncEnabled: true,
      autoSyncEnabled: true,
      auth: { state: 'connected' },
      account: { login: 'octocat', avatarUrl: '', url: 'https://github.com/octocat' },
      repositoryStatus: 'ready',
      repositories: [{ fullName: 'owner/repo', contentWriteCapable: true }],
      repositoriesLoading: true,
      repositoryDiscoveryError: '',
      targetUnavailable: false,
      repository: 'owner/repo',
      branch: 'main',
      verificationUrl: 'https://github.com/login/device',
      appUrl: 'https://github.com/apps/syncnos',
      installUrl: 'https://github.com/apps/syncnos/installations/new',
      connectionTest: { status: 'uninitialized' },
      paths: getGithubPathConfig(),
      onToggleDomainGrouping: vi.fn(),
      onChangePath: vi.fn(),
      onSavePath: vi.fn(),
      githubLogoUrl: '/icons/github.svg',
      onToggleSyncEnabled: () => {},
      onToggleAutoSyncEnabled: () => {},
      onConnect: () => {},
      onCancelDeviceFlow: () => {},
      onDisconnect: () => {},
      onRefreshRepositories: () => {},
      onChangeRepository: () => {},
      onChangeBranch: () => {},
      onSaveBranch: () => {},
      onTestConnection: () => {},
      onInitializeRepository: () => {},
    };

    act(() => {
      root.render(createElement(GitHubSettingsSection, baseProps));
    });

    const repositoryTrigger = document.querySelector('button#githubRepository') as HTMLButtonElement | null;
    const refreshButton = document.querySelector(
      'button[aria-label="Refresh repositories"]',
    ) as HTMLButtonElement | null;
    const disconnectButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disconnect',
    ) as HTMLButtonElement | undefined;
    const syncToggle = document.querySelector('#githubSyncEnabledToggle') as HTMLInputElement | null;
    const autoSyncToggle = document.querySelector('#githubAutoSyncEnabledToggle') as HTMLInputElement | null;
    const branchInput = document.querySelector('input[aria-label="Branch"]') as HTMLInputElement | null;
    const testButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Test connection',
    ) as HTMLButtonElement | undefined;
    const initializeButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Initialize repository',
    ) as HTMLButtonElement | undefined;
    const appLink = document.querySelector('a[href="https://github.com/apps/syncnos"]') as HTMLAnchorElement | null;

    expect(repositoryTrigger?.disabled).toBe(true);
    expect(refreshButton?.disabled).toBe(true);
    expect(refreshButton?.getAttribute('aria-busy')).toBe('true');
    expect(refreshButton?.textContent).toContain('⏳');
    expect(disconnectButton?.disabled).toBe(false);
    expect(syncToggle?.closest('.settings-group')?.getAttribute('aria-label')).toBe('Sync');
    expect(syncToggle?.closest('.settings-group')?.querySelector('h2')).toBeNull();
    expect(syncToggle?.closest('.settings-group')?.querySelector('.settings-info')).toBeNull();
    expect(repositoryTrigger?.closest('.settings-form-row')?.querySelector('.settings-info')).toBeNull();
    expect(syncToggle?.getAttribute('role')).toBe('switch');
    expect(autoSyncToggle?.getAttribute('role')).toBe('switch');
    expect(syncToggle?.classList.contains('webclipper-switch')).toBe(true);
    expect(autoSyncToggle?.classList.contains('webclipper-switch')).toBe(true);
    expect(syncToggle?.disabled).toBe(false);
    expect(autoSyncToggle?.disabled).toBe(false);
    expect(branchInput?.disabled).toBe(false);
    expect(testButton?.disabled).toBe(false);
    expect(initializeButton?.disabled).toBe(false);
    expect(appLink).toBeTruthy();

    act(() => {
      root.render(
        createElement(GitHubSettingsSection, {
          ...baseProps,
          repositoriesLoading: false,
          repositoryDiscoveryError: 'github_repository_list_failed',
        }),
      );
    });

    const repositoryCard = document.querySelector('section[aria-label="Repository"]');
    const discoveryError = document.querySelector('[data-github-repository-discovery-error="true"]');
    expect(discoveryError?.textContent || '').toContain('github_repository_list_failed');
    expect(repositoryCard?.contains(discoveryError)).toBe(true);
    expect(document.querySelector('[aria-label="settings-error"]')).toBeNull();

    expect(document.querySelector('.settings-group .settings-form-row input')).toBe(syncToggle);
    act(() => root.render(createElement(GitHubSettingsSection, { ...baseProps, syncEnabled: false })));
    expect(document.querySelectorAll('.settings-group')).toHaveLength(1);
    expect(Array.from(document.querySelectorAll('input'))).toEqual([syncToggle]);
    expect(syncToggle?.checked).toBe(false);
    expect(document.querySelector('#githubRepository')).toBeNull();
    act(() => root.render(createElement(GitHubSettingsSection, baseProps)));
    expect(document.querySelector('#githubSyncEnabledToggle')).toBe(syncToggle);
    expect(document.querySelector<HTMLInputElement>('#githubAutoSyncEnabledToggle')?.checked).toBe(true);
    expect(document.querySelector('input[aria-label="Branch"]')?.getAttribute('value')).toBe('main');
    expect(document.querySelector('#githubRepository')).toBeTruthy();

    act(() => root.unmount());
    cleanupDom();
  });

  it('uses the unified Obsidian help docs link', () => {
    setupDom();
    const root = ReactDOM.createRoot(document.getElementById('root')!);
    const onTest = vi.fn();
    const onChangePath = vi.fn();
    const onSavePath = vi.fn();

    const baseProps: Parameters<typeof ObsidianSettingsSection>[0] = {
      busy: false,
      onToggleDomainGrouping: vi.fn(),
      syncEnabled: true,
      autoSyncEnabled: false,
      apiBaseUrl: 'http://127.0.0.1:27123',
      authHeaderName: 'Authorization',
      apiKeyDraft: '',
      apiKeyPresent: false,
      apiKeyMasked: '',
      paths: {
        groupByDomain: false,
        chatFolder: 'SyncNos-AIChats',
        articleFolder: 'SyncNos-WebArticles',
        videoFolder: 'SyncNos-Videos',
        chatAttachmentFolder: 'Assets',
        articleAttachmentFolder: 'Assets',
        videoAttachmentFolder: '.',
      },
      statusText: '',
      obsidianLogoUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
      onChangeApiBaseUrl: () => {},
      onChangeAuthHeaderName: () => {},
      onChangeApiKeyDraft: () => {},
      onChangePath,
      onSavePath,
      onToggleSyncEnabled: () => {},
      onToggleAutoSyncEnabled: () => {},
      onSave: () => {},
      onSaveApiKey: () => {},
      onTest,
    };
    act(() => root.render(createElement(ObsidianSettingsSection, baseProps)));

    expect(document.querySelectorAll('input.webclipper-switch[role="switch"]')).toHaveLength(3);
    const syncGroup = document.querySelector('#obsidianSyncEnabledToggle')?.closest('.settings-group');
    expect(syncGroup?.getAttribute('aria-label')).toBe('Sync');
    expect(syncGroup?.querySelector('h2')).toBeNull();
    expect(syncGroup?.querySelector('.settings-info')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('#obsidianSyncEnabledToggle')?.checked).toBe(true);
    expect(document.querySelector<HTMLInputElement>('#obsidianAutoSyncEnabledToggle')?.checked).toBe(false);
    const helpLink = document.querySelector('a[href="https://chiimagnus.github.io/SyncNos/docs/en/sync/obsidian/"]');
    expect(helpLink?.textContent).toContain('Help docs');
    const baseUrlInput = document.querySelector('input[aria-label="Base URL"]') as HTMLInputElement | null;
    expect(baseUrlInput?.className || '').toContain('tw-max-w-[180px]');
    const chatAttachmentInput = document.querySelector(
      'input[aria-label="AI Chats Folder · Attachment folder"]',
    ) as HTMLInputElement | null;
    const articleAttachmentInput = document.querySelector(
      'input[aria-label="Web Clipper Folder · Attachment folder"]',
    ) as HTMLInputElement | null;
    const videoAttachmentInput = document.querySelector(
      'input[aria-label="Video Scripts Folder · Attachment folder"]',
    ) as HTMLInputElement | null;
    expect([chatAttachmentInput?.value, articleAttachmentInput?.value, videoAttachmentInput?.value]).toEqual([
      'Assets',
      'Assets',
      '',
    ]);
    expect(videoAttachmentInput?.placeholder).toBe('SyncNos-Videos');
    expect(chatAttachmentInput?.closest('section')?.textContent).toContain('vault root');
    expect(document.querySelectorAll('input[aria-label$="Attachment folder"]')).toHaveLength(3);
    const groupToggle = document.querySelector<HTMLInputElement>('input[aria-label="Group by domain"]')!;
    expect(groupToggle.checked).toBe(false);
    act(() => groupToggle.click());
    expect(baseProps.onToggleDomainGrouping).toHaveBeenCalledWith(true);
    act(() => chatAttachmentInput!.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })));
    expect(onChangePath).not.toHaveBeenCalled();
    expect(onSavePath).toHaveBeenCalledWith('chatAttachmentFolder');
    const section = document.querySelector('section[aria-label="Obsidian"]');
    const header = section?.querySelector('.settings-form-row');
    const testButton = Array.from(header?.querySelectorAll('button') || []).find(
      (button) => button.textContent?.trim() === 'Test',
    ) as HTMLButtonElement | undefined;
    expect(testButton).toBeTruthy();
    expect(header?.contains(testButton!)).toBe(true);

    act(() => {
      testButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(onTest).toHaveBeenCalledTimes(1);

    const syncToggle = document.querySelector<HTMLInputElement>('#obsidianSyncEnabledToggle')!;
    expect(document.querySelector('.settings-group .settings-form-row input')).toBe(syncToggle);
    act(() =>
      root.render(createElement(ObsidianSettingsSection, { ...baseProps, syncEnabled: false, autoSyncEnabled: true })),
    );
    expect(document.querySelectorAll('.settings-group')).toHaveLength(1);
    expect(Array.from(document.querySelectorAll('input'))).toEqual([syncToggle]);
    expect(syncToggle.checked).toBe(false);
    act(() => root.render(createElement(ObsidianSettingsSection, { ...baseProps, autoSyncEnabled: true })));
    expect(document.querySelector('#obsidianSyncEnabledToggle')).toBe(syncToggle);
    expect(document.querySelector<HTMLInputElement>('#obsidianAutoSyncEnabledToggle')?.checked).toBe(true);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Base URL"]')?.value).toBe(baseProps.apiBaseUrl);
    expect(
      document.querySelector<HTMLInputElement>('input[aria-label="AI Chats Folder · Attachment folder"]')?.value,
    ).toBe('Assets');
    expect(onTest).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    cleanupDom();
  });

  it('wires SiYuan connection test and searchable save location selection', () => {
    setupDom();
    const root = ReactDOM.createRoot(document.getElementById('root')!);
    const onTest = vi.fn();
    const onSearchLocations = vi.fn();
    const onSelectLocation = vi.fn();

    const baseProps: Parameters<typeof SiyuanSettingsSection>[0] = {
      busy: false,
      syncEnabled: true,
      autoSyncEnabled: false,
      apiBaseUrl: 'http://127.0.0.1:6806',
      apiTokenDraft: '',
      apiTokenPresent: true,
      apiTokenMasked: '********************************',
      location: {
        notebookId: '20210817205410-2kvfpfn',
        notebookName: 'Inbox',
        parentPath: '/',
        parentHPath: '/',
      },
      searchQuery: '',
      locationCandidates: [
        { notebookId: '20210817205410-2kvfpfn', notebookName: 'Inbox', path: '/', hPath: '/' },
        {
          notebookId: '20210817205410-2kvfpfn',
          notebookName: 'Inbox',
          path: '/20220101000000-abcdefg.sy',
          hPath: '/Clips/Reading',
        },
      ],
      searchingLocations: false,
      searchError: '',
      statusText: 'Idle',
      siyuanLogoUrl: '/icons/siyuan.svg',
      onChangeApiBaseUrl: () => {},
      onChangeApiTokenDraft: () => {},
      onChangeSearchQuery: () => {},
      onSearchLocations,
      onSelectLocation,
      onToggleSyncEnabled: () => {},
      onToggleAutoSyncEnabled: () => {},
      onSave: () => {},
      onSaveApiToken: () => {},
      onTest,
    };

    act(() => root.render(createElement(SiyuanSettingsSection, baseProps)));
    const helpLink = document.querySelector('a[href="https://chiimagnus.github.io/SyncNos/docs/en/sync/siyuan/"]');
    expect(helpLink?.textContent).toContain('Help docs');
    expect(document.body.textContent || '').toContain('Selected: Inbox /');
    expect(document.body.textContent || '').toContain('keeping its ID and block references intact');

    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="option"]'));
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');
    act(() => options[1]!.click());
    expect(onSelectLocation).toHaveBeenCalledWith({
      notebookId: '20210817205410-2kvfpfn',
      notebookName: 'Inbox',
      path: '/20220101000000-abcdefg.sy',
      hPath: '/Clips/Reading',
    });

    act(() => root.unmount());
    cleanupDom();
  });
});

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.com/',
    pretendToBeVisual: true,
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element });
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });
  Object.defineProperty(globalThis, 'MutationObserver', {
    configurable: true,
    value: dom.window.MutationObserver,
  });
  Object.defineProperty(globalThis, 'Event', { configurable: true, value: dom.window.Event });
  Object.defineProperty(globalThis, 'CustomEvent', {
    configurable: true,
    value: dom.window.CustomEvent,
  });
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: dom.window.getComputedStyle.bind(dom.window),
  });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  });
}

function cleanupDom() {
  delete (globalThis as any).window;
  delete (globalThis as any).document;
  delete (globalThis as any).navigator;
  delete (globalThis as any).HTMLElement;
  delete (globalThis as any).Element;
  delete (globalThis as any).Node;
  delete (globalThis as any).MutationObserver;
  delete (globalThis as any).Event;
  delete (globalThis as any).CustomEvent;
  delete (globalThis as any).getComputedStyle;
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
}

async function flushReactScheduler() {
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
      return;
    }
    setTimeout(resolve, 0);
  });
  await Promise.resolve();
}

describe('inpage anti-hotlink advanced editor', () => {
  let root: ReactDOM.Root | null = null;

  beforeEach(() => {
    setupDom();
    root = ReactDOM.createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    act(() => {
      root?.unmount();
    });
    root = null;
    await flushReactScheduler();
    cleanupDom();
  });

  function renderInpage(props: Partial<Parameters<typeof InpageSection>[0]> = {}) {
    const baseProps: Parameters<typeof InpageSection>[0] = {
      busy: false,
      userName: '',
      onChangeUserName: () => {},
      onSaveUserName: () => {},
      displayMode: 'supported',
      onChangeDisplayMode: () => {},
      localePreference: 'system',
      onChangeLocalePreference: () => {},
      aiChatAutoSaveEnabled: true,
      onToggleAiChatAutoSaveEnabled: () => {},
      chatgptApiCaptureEnabled: false,
      onToggleChatgptApiCaptureEnabled: () => {},
      aiChatIncludeThinkingEnabled: true,
      onToggleAiChatIncludeThinkingEnabled: () => {},
      aiChatCacheImagesEnabled: true,
      onToggleAiChatCacheImagesEnabled: () => {},
      webArticleCacheImagesEnabled: true,
      onToggleWebArticleCacheImagesEnabled: () => {},
      antiHotlinkAdvancedOpen: false,
      onToggleAntiHotlinkAdvancedOpen: () => {},
      antiHotlinkRules: [],
      antiHotlinkRuleErrors: [],
      onChangeAntiHotlinkRule: () => {},
      onAddAntiHotlinkRule: () => {},
      onRemoveAntiHotlinkRule: () => {},
      onApplyAntiHotlinkRules: () => {},
      onResetAntiHotlinkRules: () => {},
      aiChatDollarMentionEnabled: true,
      onToggleAiChatDollarMentionEnabled: () => {},
    };

    act(() => {
      root!.render(createElement(InpageSection, { ...baseProps, ...props }));
    });
  }

  function renderCli(props: Partial<Parameters<typeof CliIntegrationSection>[0]> = {}) {
    const baseProps: Parameters<typeof CliIntegrationSection>[0] = {
      busy: false,
      cliIntegrationAvailable: true,
      cliIntegrationEnabled: false,
      onToggleCliIntegration: () => {},
    };

    act(() => {
      root!.render(createElement(CliIntegrationSection, { ...baseProps, ...props }));
    });
  }

  async function renderShortcuts(props: Partial<Parameters<typeof KeyboardShortcutsSection>[0]> = {}) {
    const baseProps: Parameters<typeof KeyboardShortcutsSection>[0] = {
      status: 'ready',
      items: [
        { action: 'open-popup', shortcut: 'Ctrl+Shift+P' },
        { action: 'capture-current-page', shortcut: '' },
        { action: 'open-tab', shortcut: '' },
      ],
      managerAccess: 'openable',
      onOpenManager: () => {},
    };

    await act(async () => {
      root!.render(createElement(KeyboardShortcutsSection, { ...baseProps, ...props }));
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('keeps keyboard shortcuts out of General settings', () => {
    renderInpage();

    expect(document.querySelector('section[aria-label="Keyboard shortcuts"]')).toBeNull();
    expect(document.querySelector('#interface-locale')?.closest('.settings-group')).toBeTruthy();
    expect(document.querySelectorAll('.settings-group')).toHaveLength(3);
    expect(document.querySelector('section[aria-label="Local access"]')).toBeNull();
  });

  it('uses switches for all persistent General preferences without changing their values or callbacks', () => {
    const onToggleAiChatDollarMentionEnabled = vi.fn();
    const onToggleChatgptApiCaptureEnabled = vi.fn();
    const onToggleAiChatIncludeThinkingEnabled = vi.fn();
    const onToggleAiChatAutoSaveEnabled = vi.fn();
    const onToggleAiChatCacheImagesEnabled = vi.fn();
    const onToggleWebArticleCacheImagesEnabled = vi.fn();
    const callbacks = {
      onToggleAiChatAutoSaveEnabled,
      onToggleAiChatIncludeThinkingEnabled,
      onToggleAiChatDollarMentionEnabled,
      onToggleChatgptApiCaptureEnabled,
      onToggleAiChatCacheImagesEnabled,
      onToggleWebArticleCacheImagesEnabled,
    };
    renderInpage(callbacks);
    const switches = Array.from(document.querySelectorAll<HTMLInputElement>('input[role="switch"]'));
    expect(switches).toHaveLength(6);
    expect(switches[5].closest('.settings-form-row')?.querySelector('.settings-info')).toBeNull();
    expect(switches[4].closest('.settings-form-row')?.querySelector('.settings-info')).toBeTruthy();
    expect(switches.map((control) => control.checked)).toEqual([true, true, true, false, true, true]);
    switches.forEach((control, index) => {
      expect(control.type).toBe('checkbox');
      expect(control.classList.contains('webclipper-switch')).toBe(true);
      expect(control.closest('.settings-form-row__control')).toBeTruthy();
      expect(Array.from(control.labels || []).find((label) => label.htmlFor === control.id)?.textContent).toBe(
        control.getAttribute('aria-label'),
      );
      const next = !control.checked;
      act(() => control.click());
      expect(Object.values(callbacks)[index]).toHaveBeenCalledWith(next);
    });
    renderInpage({ ...callbacks, busy: true });
    switches.forEach((control, index) => {
      expect(control.disabled).toBe(true);
      act(() => control.click());
      expect(Object.values(callbacks)[index]).toHaveBeenCalledTimes(1);
    });
  });

  const openInfo = (label: string) => {
    const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>('.settings-info')).find(
      (button) => button.getAttribute('aria-label') === 'Learn more: ' + label,
    )!;
    expect(trigger).toBeTruthy();
    act(() => trigger.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    return document.querySelector('[data-settings-info-panel]');
  };

  it('links the $ mention setting to its help docs', async () => {
    renderInpage();

    const panel = openInfo('Insert saved items with $');
    const help = panel?.querySelector('a[href="https://chiimagnus.github.io/SyncNos/docs/en/dollar-mention/"]');
    expect(help?.textContent).toContain('Help docs');
    expect(help?.querySelector('svg.lucide-arrow-up-right')?.classList).toContain('tw-text-[var(--accent)]');
    expect(help?.hasAttribute('data-tooltip-id')).toBe(false);
    expect(help?.hasAttribute('title')).toBe(false);
    expect(panel?.textContent).toContain('Tab or Enter');
    act(() =>
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    );
    expect(document.querySelector('[data-settings-info-panel]')).toBeNull();
    await flushReactScheduler();
  });

  it('keeps the AI thinking capture preference in General settings', async () => {
    const onToggleAiChatIncludeThinkingEnabled = vi.fn();
    renderInpage({ onToggleAiChatIncludeThinkingEnabled });

    const toggle = document.querySelector<HTMLInputElement>('input[aria-label="Save thinking content"]');
    expect(toggle?.checked).toBe(true);
    expect(openInfo('Save thinking content')?.textContent).toContain('future saves');
    act(() => toggle!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(onToggleAiChatIncludeThinkingEnabled).toHaveBeenCalledWith(false);
    await flushReactScheduler();
  });

  it('keeps ChatGPT Advanced capture in General settings', async () => {
    const onToggleChatgptApiCaptureEnabled = vi.fn();
    renderInpage({ onToggleChatgptApiCaptureEnabled });

    const toggle = document.querySelector<HTMLInputElement>('input[aria-label="Use ChatGPT API"]');
    expect(toggle).toBeTruthy();
    expect(toggle?.checked).toBe(false);
    expect(toggle?.closest('.settings-form-row')?.textContent).toContain('Manual capture only');
    const panel = openInfo('Use ChatGPT API');
    expect(panel?.textContent).toContain('Off by default');
    expect(panel?.textContent).toContain('will not retry using the page during the same capture');
    expect(
      panel?.querySelector('a[href="https://chiimagnus.github.io/SyncNos/docs/en/capture-ai-chats/"]')?.textContent,
    ).toContain('Help docs');

    act(() => toggle!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(onToggleChatgptApiCaptureEnabled).toHaveBeenCalledWith(true);
    await flushReactScheduler();
  });

  it('renders browser-managed keyboard shortcuts in the dedicated section', async () => {
    await renderShortcuts();

    const shortcutSection = document.querySelector('section[aria-label="Keyboard shortcuts"]');
    expect(shortcutSection?.textContent).toContain('Open SyncNos popup');
    expect(shortcutSection?.textContent).toContain('Save current page');
    expect(shortcutSection?.textContent).toContain('Open SyncNos tab');
    expect(shortcutSection?.querySelector('kbd')?.textContent).toBe('Ctrl+Shift+P');
    expect(shortcutSection?.textContent).toContain('Unassigned');
  });

  it('opens the native shortcut manager only from the dedicated section callback', async () => {
    const onOpenManager = vi.fn();
    await renderShortcuts({ onOpenManager });

    const button = document.querySelector('button[aria-label="Manage shortcuts"]') as HTMLButtonElement | null;
    expect(button).toBeTruthy();
    act(() => button!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(onOpenManager).toHaveBeenCalledTimes(1);
  });

  it('shows manual shortcut guidance without a dead manage button', async () => {
    await renderShortcuts({ managerAccess: 'manual' });

    expect(document.body.textContent || '').toContain(
      'Configure these actions in your browser’s extension keyboard shortcut settings.',
    );
    expect(document.querySelector('button[aria-label="Manage shortcuts"]')).toBeNull();
  });

  it('shows unsupported shortcut discovery inside the dedicated page only', async () => {
    await renderShortcuts({ status: 'unsupported', managerAccess: 'unsupported' });

    expect(document.body.textContent || '').toContain('This browser cannot read extension keyboard shortcuts.');
    expect(document.querySelector('section[aria-label="Local access"]')).toBeNull();
  });

  it('renders Local CLI Integration in its dedicated section with Skill install guidance', async () => {
    const onToggleCliIntegration = vi.fn();
    renderCli({ onToggleCliIntegration });

    const section = document.querySelector('section[aria-label="Local access"]');
    const checkbox = section?.querySelector('input[role="switch"]') as HTMLInputElement | null;
    expect(checkbox?.classList.contains('webclipper-switch')).toBe(true);
    expect(section?.textContent).toContain('Enable SyncNos CLI');
    expect(
      openInfo('Enable SyncNos CLI')?.querySelector('a[href="https://chiimagnus.github.io/SyncNos/docs/en/cli/"]'),
    ).toBeTruthy();
    expect(checkbox).toBeTruthy();
    expect(checkbox?.disabled).toBe(false);
    expect(document.body.textContent || '').toContain('Skills directory used by your AI agent');
    expect(document.body.textContent || '').not.toContain('Codex');
    expect(document.body.textContent || '').not.toContain('~/.codex');
    for (const name of ['syncnos', 'syncnos-zh']) {
      const link = document.querySelector(
        'a[href="https://github.com/chiimagnus/SyncNos/tree/main/skills/' + name + '"]',
      );
      expect(link?.getAttribute('aria-label')).toBeTruthy();
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.querySelector('svg.lucide-arrow-up-right')?.classList).toContain('tw-text-[var(--accent)]');
      expect(link?.hasAttribute('data-tooltip-id')).toBe(false);
      expect(link?.hasAttribute('data-tooltip-content')).toBe(false);
      expect(link?.hasAttribute('title')).toBe(false);
    }

    act(() => {
      checkbox!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(onToggleCliIntegration).toHaveBeenCalledWith(true);
    await flushReactScheduler();
  });

  it('disables Local CLI Integration when Native Messaging is unavailable', () => {
    renderCli({ cliIntegrationAvailable: false });
    const section = document.querySelector('section[aria-label="Local access"]');
    const checkbox = section?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    expect(checkbox?.disabled).toBe(true);
    expect(section?.textContent).toContain('Native Messaging is unavailable');
  });

  it('renders advanced toggle button and triggers callback', () => {
    const onToggleAdvanced = vi.fn();
    renderInpage({ onToggleAntiHotlinkAdvancedOpen: onToggleAdvanced });

    const button = document.querySelector(
      'button[aria-controls="anti-hotlink-domains-editor"]',
    ) as HTMLButtonElement | null;
    expect(button).toBeTruthy();
    expect(document.querySelector('#anti-hotlink-domains-editor')).toBeFalsy();

    act(() => {
      button!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(onToggleAdvanced).toHaveBeenCalledTimes(1);
  });

  it('uses the shared select menu for interface language', () => {
    const onChangeLocalePreference = vi.fn();
    renderInpage({ onChangeLocalePreference });

    const trigger = document.querySelector('button#interface-locale') as HTMLButtonElement | null;
    expect(trigger).toBeTruthy();
    expect(trigger?.textContent).toContain('Follow system');
    expect(trigger?.parentElement?.className || '').toContain('tw-max-w-[180px]');

    act(() => {
      trigger!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    const chinese = Array.from(document.querySelectorAll('button[role="menuitemradio"]')).find((button) =>
      button.textContent?.includes('Chinese'),
    ) as HTMLButtonElement | undefined;
    expect(chinese).toBeTruthy();
    act(() => {
      chinese!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(onChangeLocalePreference).toHaveBeenCalledWith('zh');
  });

  it('keeps the username save behavior in general settings', () => {
    const onSaveUserName = vi.fn();
    renderInpage({ userName: 'Ada', onSaveUserName });

    const input = document.querySelector('input[autocomplete="off"]') as HTMLInputElement | null;
    expect(input).toBeTruthy();
    expect(input?.value).toBe('Ada');
    expect(input?.className || '').toContain('webclipper-field');
    expect(input?.className || '').toContain('tw-max-w-[180px]');

    act(() => {
      input!.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
    });

    expect(onSaveUserName).toHaveBeenCalledTimes(1);
  });

  it('renders editor rows and validation errors when expanded', () => {
    renderInpage({
      antiHotlinkAdvancedOpen: true,
      antiHotlinkRules: [{ domain: 'https://bad-domain', referer: 'notaurl' }],
      antiHotlinkRuleErrors: [
        { domain: 'Domain must be a valid hostname.', referer: 'Referer must be a valid http(s) URL.' },
      ],
    });

    expect(document.querySelector('#anti-hotlink-domains-editor')).toBeTruthy();
    expect(document.querySelector('input[aria-label="Domain 1"]')).toBeTruthy();
    expect(document.querySelector('input[aria-label="Referer 1"]')).toBeTruthy();
    expect(document.body.textContent || '').toContain('Domain must be a valid hostname.');
    expect(document.body.textContent || '').toContain('Referer must be a valid http(s) URL.');
  });

  it('wires editor add/remove/reset callbacks', () => {
    const onAddRule = vi.fn();
    const onRemoveRule = vi.fn();
    const onResetRules = vi.fn();

    renderInpage({
      antiHotlinkAdvancedOpen: true,
      antiHotlinkRules: [{ domain: 'cdnfile.sspai.com', referer: 'https://sspai.com/' }],
      onAddAntiHotlinkRule: onAddRule,
      onRemoveAntiHotlinkRule: onRemoveRule,
      onResetAntiHotlinkRules: onResetRules,
    });

    expect(document.querySelector('input[aria-label="Domain 1"]')).toBeTruthy();
    expect(document.querySelector('input[aria-label="Referer 1"]')).toBeTruthy();

    const buttons = Array.from(document.querySelectorAll('button'));
    const addButton = buttons.find((button) => button.textContent?.trim() === 'Add domain') as
      | HTMLButtonElement
      | undefined;
    const deleteButton = buttons.find((button) => button.textContent?.trim() === 'Delete') as
      | HTMLButtonElement
      | undefined;
    const resetButton = buttons.find((button) => button.textContent?.trim() === 'Reset') as
      | HTMLButtonElement
      | undefined;

    expect(addButton).toBeTruthy();
    expect(deleteButton).toBeTruthy();
    expect(resetButton).toBeTruthy();

    act(() => {
      addButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      deleteButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      resetButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });

    expect(onAddRule).toHaveBeenCalledTimes(1);
    expect(onRemoveRule).toHaveBeenCalledWith(0);
    expect(onResetRules).toHaveBeenCalledTimes(1);
  });
});

describe('backup feedback', () => {
  let root: ReactDOM.Root | null = null;

  function BackupLocationProbe() {
    const location = useLocation();
    return createElement('output', { 'data-testid': 'backup-route' }, `${location.pathname}${location.search}`);
  }

  function currentRoute() {
    return document.querySelector('[data-testid="backup-route"]')?.textContent || '';
  }

  beforeEach(() => {
    setupDom();
    backupNavigationMocks.open.mockReset();
    backupNavigationMocks.open.mockResolvedValue(undefined);
    root = ReactDOM.createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    act(() => {
      root?.unmount();
    });
    root = null;
    await flushReactScheduler();
    cleanupDom();
  });

  function renderBackup(props: Partial<Parameters<typeof BackupSection>[0]> = {}) {
    const baseProps: Parameters<typeof BackupSection>[0] = {
      busy: false,
      exportStatus: '',
      importStatus: '',
      importStats: null,
      lastBackupExportAt: 0,
      includeSensitiveData: false,
      onChangeIncludeSensitiveData: () => {},
      backupImportRef: createRef<HTMLDivElement>(),
      fileInputRef: createRef<HTMLInputElement>(),
      onExport: () => {},
      onImportFile: () => {},
    };

    act(() => {
      root!.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/settings?section=backup'] },
          createElement(BackupSection, { ...baseProps, ...props }),
          createElement(BackupLocationProbe),
        ),
      );
    });
  }

  it('keeps full migration backup opt-in off by default and forwards explicit changes', () => {
    const onChangeIncludeSensitiveData = vi.fn();
    renderBackup({ onChangeIncludeSensitiveData });

    const checkbox = document.querySelector(
      'input[aria-label="Include private data (for migration)"]',
    ) as HTMLInputElement | null;
    expect(checkbox).toBeTruthy();
    expect(checkbox?.checked).toBe(false);
    expect(checkbox?.getAttribute('role')).toBeNull();
    expect(checkbox?.className || '').toContain('tw-accent-[var(--accent)]');
    expect(document.body.textContent || '').toContain('OAuth tokens');

    act(() => checkbox!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    expect(onChangeIncludeSensitiveData).toHaveBeenCalledWith(true);
  });

  it('matches Insight title-link layout and opens recovered conversations without a right-hand action button', () => {
    const onRecoverOrphanConversation = vi.fn();
    renderBackup({
      orphanMessageGroups: [
        { conversationId: 1730, originalConversationId: 1730, messageCount: 10, recovered: false },
        { conversationId: 2200, originalConversationId: 1731, messageCount: 75, recovered: true },
      ],
      onRecoverOrphanConversation,
    });

    const pending = document.querySelector('button[aria-label="Restore and view #1730"]') as HTMLButtonElement | null;
    const recovered = document.querySelector('a[aria-label="View #1731"]') as HTMLAnchorElement | null;
    expect(pending).toBeTruthy();
    expect(recovered).toBeTruthy();
    expect(pending?.className).toBe(conversationJumpLinkClassName);
    expect(recovered?.className).toBe(conversationJumpLinkClassName);
    expect(pending?.querySelector('svg')).toBeNull();
    expect(recovered?.querySelector('svg')).toBeNull();
    expect(document.body.textContent).toContain('#1730');
    expect(document.body.textContent).toContain('10 messages');
    expect(document.body.textContent).toContain('Not yet recovered');
    expect(document.body.textContent).toContain('#1731');
    expect(document.body.textContent).toContain('75 messages');
    expect(document.body.textContent).toContain('Recovered');
    expect(document.querySelector('button[aria-label="View #1731"]')).toBeNull();

    const url = new URL(recovered!.href);
    const encoded = new URLSearchParams(url.search).get('loc');
    expect(decodeConversationLoc(encoded)).toEqual({ source: 'recovered', conversationKey: 'orphan-1731' });
    expect(currentRoute()).toBe('/settings?section=backup');

    act(() => recovered!.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(backupNavigationMocks.open).toHaveBeenCalledWith({ source: 'recovered', conversationKey: 'orphan-1731' });
    expect(currentRoute()).toBe(`/?loc=${encoded}`);
    expect(onRecoverOrphanConversation).not.toHaveBeenCalled();
  });

  it('recovers a pending conversation before navigating, and stays in settings if recovery fails', async () => {
    const onRecoverOrphanConversation = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 1730,
      source: 'recovered',
      conversationKey: 'orphan-1730',
    });
    renderBackup({
      orphanMessageGroups: [{ conversationId: 1730, originalConversationId: 1730, messageCount: 10, recovered: false }],
      onRecoverOrphanConversation,
    });
    const pending = document.querySelector('button[aria-label="Restore and view #1730"]') as HTMLButtonElement;

    await act(async () => {
      pending.click();
      await flushReactScheduler();
    });
    expect(currentRoute()).toBe('/settings?section=backup');
    expect(backupNavigationMocks.open).not.toHaveBeenCalled();

    await act(async () => {
      pending.click();
      await flushReactScheduler();
    });
    expect(onRecoverOrphanConversation).toHaveBeenCalledTimes(2);
    expect(backupNavigationMocks.open).toHaveBeenCalledWith({ source: 'recovered', conversationKey: 'orphan-1730' });
    expect(decodeConversationLoc(new URLSearchParams(currentRoute().split('?')[1]).get('loc'))).toEqual({
      source: 'recovered',
      conversationKey: 'orphan-1730',
    });
  });

  it('does not mutate local selection on modifier-click or while pending recovery is disabled', () => {
    const onRecoverOrphanConversation = vi.fn();
    renderBackup({
      busy: true,
      orphanMessageGroups: [
        { conversationId: 1730, originalConversationId: 1730, messageCount: 10, recovered: false },
        { conversationId: 2200, originalConversationId: 1731, messageCount: 75, recovered: true },
      ],
      onRecoverOrphanConversation,
    });
    const pending = document.querySelector('button[aria-label="Restore and view #1730"]') as HTMLButtonElement;
    const recovered = document.querySelector('a[aria-label="View #1731"]') as HTMLAnchorElement;
    expect(pending.disabled).toBe(true);
    act(() => pending.click());
    expect(onRecoverOrphanConversation).not.toHaveBeenCalled();

    // React handles the click before it reaches Window. JSDOM cannot open a new document.
    const observeNativeClick = vi.fn((event: Event) => {
      expect(event.defaultPrevented).toBe(false);
      event.preventDefault();
    });
    window.addEventListener('click', observeNativeClick, { once: true });
    act(() =>
      recovered.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })),
    );
    expect(observeNativeClick).toHaveBeenCalledTimes(1);
    expect(currentRoute()).toBe('/settings?section=backup');
    expect(backupNavigationMocks.open).not.toHaveBeenCalled();
  });

  it('shows localized backup errors with the exact technical details visibly attached', () => {
    renderBackup({
      exportStatus: 'Error: The backup counts do not match its contents.',
      importStatus: 'Error: The backup operation failed.',
      exportErrorDetail: 'Backup count mismatch: messages',
      importErrorDetail: 'Missing entry: manifest.json',
    });
    const alerts = document.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(2);
    expect(alerts[0].textContent).toContain('Backup count mismatch: messages');
    expect(alerts[1].textContent).toContain('Missing entry: manifest.json');
    expect(document.body.textContent).toContain('Details:');
  });

  it('hides empty feedback and shows completed backup feedback', () => {
    renderBackup();
    expect(document.body.textContent || '').not.toContain('Idle');
    expect(document.body.textContent || '').not.toContain('Ready');
    expect(document.body.textContent || '').not.toContain('last export:');

    renderBackup({ exportStatus: 'Exported', importStatus: 'Imported', lastBackupExportAt: 1 });
    expect(document.body.textContent || '').toContain('Exported');
    expect(document.body.textContent || '').toContain('Imported');
    expect(document.body.textContent || '').toContain('last export:');
  });
});
