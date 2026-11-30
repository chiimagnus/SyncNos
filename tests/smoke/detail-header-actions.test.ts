import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveObsidianOpenTargetMock = vi.fn();
const openObsidianTargetMock = vi.fn();
const getConversationByIdMock = vi.fn();
const getSyncMappingByConversationMock = vi.fn();
const isSyncProviderEnabledMock = vi.fn();
const writeTextToClipboardMock = vi.fn();
const formatConversationMarkdownMock = vi.fn();
const markdownExportMock = vi.fn();
const jsonExportMock = vi.fn();
const downloadBlobFileMock = vi.fn();
const { storageGetMock, storageSetMock } = vi.hoisted(() => ({
  storageGetMock: vi.fn(),
  storageSetMock: vi.fn(),
}));

vi.mock('@services/integrations/openin/obsidian-open-target', () => ({
  resolveObsidianOpenTarget: (...args: any[]) => resolveObsidianOpenTargetMock(...args),
  openObsidianTarget: (...args: any[]) => openObsidianTargetMock(...args),
  defaultObsidianDetailHeaderServices: {},
  defaultObsidianTargetActionPort: {
    launchProtocolUrl: vi.fn(async () => true),
    wait: vi.fn(async () => {}),
    reportError: vi.fn(),
  },
  waitForDelay: vi.fn(async () => {}),
  reportObsidianOpenError: vi.fn(),
}));

vi.mock('@services/conversations/client/repo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@services/conversations/client/repo')>()),
  getConversationById: (...args: any[]) => getConversationByIdMock(...args),
}));

vi.mock('@services/conversations/data/storage-idb', () => ({
  getConversationById: (...args: any[]) => getConversationByIdMock(...args),
  getSyncMappingByConversation: (...args: any[]) => getSyncMappingByConversationMock(...args),
}));

vi.mock('@services/sync/sync-provider-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@services/sync/sync-provider-gate')>();
  return {
    ...actual,
    isSyncProviderEnabled: (...args: any[]) => isSyncProviderEnabledMock(...args),
  };
});

vi.mock('@services/shared/clipboard', () => ({
  writeTextToClipboard: (...args: any[]) => writeTextToClipboardMock(...args),
}));

vi.mock('@services/shared/webext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@services/shared/webext')>()),
  downloadBlobFile: (...args: any[]) => downloadBlobFileMock(...args),
}));

vi.mock('@services/sync/local/markdown-export', () => ({
  buildConversationsMarkdownExport: (...args: any[]) => markdownExportMock(...args),
}));
vi.mock('@services/sync/local/json-export', () => ({
  buildConversationsJsonExport: (...args: any[]) => jsonExportMock(...args),
}));

vi.mock('@services/conversations/external-markdown', () => ({
  formatConversationMarkdownForExternalOutput: (...args: any[]) => formatConversationMarkdownMock(...args),
}));

vi.mock('@services/shared/storage', () => ({
  storageGet: (...args: any[]) => storageGetMock(...args),
  storageSet: (...args: any[]) => storageSetMock(...args),
}));

import { t } from '@i18n';
import { buildConversationBasename } from '@services/conversations/domain/file-naming';
import { DETAIL_HEADER_COPY_LINK_ACTION_STORAGE_KEY } from '@services/integrations/detail-header-copy-link-preference';
import { resolveDetailHeaderActions } from '@services/integrations/detail-header-actions';
import { hasDetailHeaderActionStorageDependencyChange } from '@services/integrations/detail-header-action-dependencies';
import { buildNotionPageUrl } from '@services/integrations/openin/notion-openin';
import { normalizeNotionId } from '@services/shared/notion-id';
import { OBSIDIAN_STORAGE_KEYS } from '@services/sync/obsidian/settings-store';
import { syncProviderEnabledStorageKey } from '@services/sync/sync-provider-gate';

const NOTION_PAGE_ID = '01234567-89ab-cdef-0123-456789abcdef';
const OTHER_NOTION_PAGE_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function unavailableObsidian() {
  return {
    available: false,
    label: 'Open in Obsidian',
    availabilityState: 'not-synced',
    error: { code: 'note_not_found', message: 'missing' },
  };
}

function readyObsidian(conversationId: number) {
  return {
    available: true,
    label: 'Open in Obsidian',
    availabilityState: 'ready',
    trigger: {
      provider: 'obsidian',
      openMode: 'rest-api',
      conversation: {
        id: conversationId,
        source: 'chatgpt',
        conversationKey: `conv-${conversationId}`,
        title: 'Conversation',
      },
      resolvedNotePath: 'SyncNos-AIChats/chatgpt-Conversation-1234567890.md',
      launchBeforeRetry: false,
      retryPolicy: { maxAttempts: 3, launchDelayMs: 1200, retryDelayMs: 750 },
    },
  };
}

function createPort() {
  return {
    openExternalUrl: vi.fn(async () => true),
    launchProtocolUrl: vi.fn(async () => true),
    wait: vi.fn(async () => {}),
    reportError: vi.fn(),
  };
}

function githubMapping(conversation: any, overrides: Record<string, unknown> = {}) {
  const markdownPath = `AIChats/${buildConversationBasename(conversation)}.md`;
  return {
    markdownPath,
    mapping: {
      githubRemoteKey: 'github.com/octocat/sync-notes@feature/github-links',
      githubLastSyncedAt: 1_725_000_000_000,
      githubManagedFiles: {
        [markdownPath]: {
          kind: 'markdown',
          contentHash: 'a'.repeat(64),
          sha: 'b'.repeat(40),
        },
      },
      ...overrides,
    },
  };
}

function bySlot(actions: Awaited<ReturnType<typeof resolveDetailHeaderActions>>, slot: string) {
  return actions.filter((action) => action.slot === slot);
}

function byId(actions: Awaited<ReturnType<typeof resolveDetailHeaderActions>>, id: string) {
  return actions.find((action) => action.id === id);
}

describe('detail-header-actions', () => {
  beforeEach(() => {
    resolveObsidianOpenTargetMock.mockReset();
    resolveObsidianOpenTargetMock.mockResolvedValue(unavailableObsidian());
    openObsidianTargetMock.mockReset();
    openObsidianTargetMock.mockResolvedValue({ ok: true });
    getConversationByIdMock.mockReset();
    getConversationByIdMock.mockResolvedValue(null);
    getSyncMappingByConversationMock.mockReset();
    getSyncMappingByConversationMock.mockResolvedValue(null);
    isSyncProviderEnabledMock.mockReset();
    isSyncProviderEnabledMock.mockResolvedValue(true);
    writeTextToClipboardMock.mockReset();
    writeTextToClipboardMock.mockResolvedValue(true);
    formatConversationMarkdownMock.mockReset();
    formatConversationMarkdownMock.mockResolvedValue('# exact markdown\n');
    markdownExportMock
      .mockReset()
      .mockResolvedValue({ blob: new Blob(['# Title'], { type: 'text/markdown' }), filename: 'selected.md' });
    jsonExportMock
      .mockReset()
      .mockResolvedValue({ blob: new Blob(['{}'], { type: 'application/json' }), filename: 'selected.json' });
    downloadBlobFileMock.mockReset();
    storageGetMock.mockReset();
    storageGetMock.mockResolvedValue({});
    storageSetMock.mockReset();
    storageSetMock.mockResolvedValue(undefined);
  });

  it('tracks the storage owners that can change detail header actions', () => {
    expect(
      hasDetailHeaderActionStorageDependencyChange({ [syncProviderEnabledStorageKey('github')]: {} }, 'local'),
    ).toBe(true);
    expect(hasDetailHeaderActionStorageDependencyChange({ [OBSIDIAN_STORAGE_KEYS.videoFolder]: {} }, 'local')).toBe(
      true,
    );
    expect(
      hasDetailHeaderActionStorageDependencyChange({ [DETAIL_HEADER_COPY_LINK_ACTION_STORAGE_KEY]: {} }, 'local'),
    ).toBe(true);
    expect(hasDetailHeaderActionStorageDependencyChange({ unrelated: {} }, 'local')).toBe(false);
    expect(hasDetailHeaderActionStorageDependencyChange({ [OBSIDIAN_STORAGE_KEYS.apiKey]: {} }, 'sync')).toBe(false);
  });

  it('keeps provider-disabled machine targets hidden from UI open/copy actions', async () => {
    isSyncProviderEnabledMock.mockImplementation(async (provider: string) => provider !== 'notion');
    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 7,
        source: 'chatgpt',
        sourceType: 'chat',
        conversationKey: 'conv-7',
        title: 'Conversation',
        url: 'https://chatgpt.com/c/7',
        notionPageId: NOTION_PAGE_ID,
      } as any,
      port: createPort(),
    });

    expect(bySlot(actions, 'open').map((action) => action.provider)).not.toContain('notion');
    expect(bySlot(actions, 'copy').map((action) => action.provider)).not.toContain('notion');
  });

  it('normalizes a hyphenated Notion page id into the canonical URL form', () => {
    expect(normalizeNotionId('01234567-89AB-CDEF-0123-456789ABCDEF')).toBe('0123456789abcdef0123456789abcdef');
    expect(buildNotionPageUrl('01234567-89AB-CDEF-0123-456789ABCDEF')).toBe(
      'https://www.notion.so/0123456789abcdef0123456789abcdef',
    );
  });

  it('builds an app deep-link when workspace slug is available', () => {
    expect(
      buildNotionPageUrl(NOTION_PAGE_ID, {
        workspaceSlug: 'chiimagnus',
      }),
    ).toBe('https://app.notion.com/p/chiimagnus/0123456789abcdef0123456789abcdef');
  });

  it('returns no open/copy provider actions when no synced destination is available', async () => {
    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 1,
        source: 'chatgpt',
        conversationKey: 'conv-1',
        title: 'Conversation',
      },
    });

    expect(bySlot(actions, 'open')).toEqual([]);
    expect(bySlot(actions, 'copy')).toEqual([]);
    expect(bySlot(actions, 'tools').map((action) => action.id)).toEqual([
      'copy-full-markdown',
      'export-markdown',
      'export-json',
      'open-original',
    ]);
    expect(byId(actions, 'copy-full-markdown')?.disabled).toBe(true);
    expect(byId(actions, 'open-original')?.disabled).toBe(true);
    expect(getSyncMappingByConversationMock).toHaveBeenCalledTimes(1);
  });

  it('copies the original URL and exports only the current item using fresh read-back', async () => {
    const conversation = {
      id: 42,
      source: 'web',
      sourceType: 'article',
      conversationKey: 'story-42',
      url: 'https://example.com/story',
      title: 'Story',
    };
    const actions = await resolveDetailHeaderActions({ conversation });
    expect(byId(actions, 'copy-original-link')?.slot).toBe('tools');
    expect(bySlot(actions, 'copy')).toEqual([]);
    expect(byId(actions, 'copy-original-link')?.label).toBe(t('keyboardShortcutsCopyOriginalLink'));
    expect(byId(actions, 'export-markdown')?.label).toBe(t('detailExportAsMarkdown'));
    expect(byId(actions, 'export-json')?.label).toBe(t('detailExportAsJson'));
    await byId(actions, 'copy-original-link')?.onTrigger();
    expect(writeTextToClipboardMock).toHaveBeenCalledWith('https://example.com/story');

    getConversationByIdMock.mockResolvedValue(conversation);
    await byId(actions, 'export-markdown')?.onTrigger();
    expect(markdownExportMock).toHaveBeenCalledWith({ conversations: [conversation] });
    expect(downloadBlobFileMock).toHaveBeenCalledWith(expect.any(Blob), 'selected.md');

    await byId(actions, 'export-json')?.onTrigger();
    expect(jsonExportMock).toHaveBeenCalledWith({ conversations: [conversation] });
    expect(downloadBlobFileMock).toHaveBeenCalledWith(expect.any(Blob), 'selected.json');

    getConversationByIdMock.mockResolvedValue(null);
    await expect(byId(actions, 'export-markdown')?.onTrigger()).rejects.toThrow();
    expect(markdownExportMock).toHaveBeenCalledTimes(1);
    expect(downloadBlobFileMock).toHaveBeenCalledTimes(2);
  });

  it('keeps Open in Notion and derives a copy action with the exact same href', async () => {
    const port = createPort();
    const conversation = {
      id: 2,
      source: 'chatgpt',
      conversationKey: 'conv-2',
      title: 'Conversation',
      notionPageId: NOTION_PAGE_ID,
      notionWorkspaceSlug: 'chiimagnus',
    } as any;
    getConversationByIdMock.mockResolvedValue(conversation);
    const actions = await resolveDetailHeaderActions({ conversation, port });

    const openAction = byId(actions, 'open-in-notion');
    const copyAction = byId(actions, 'copy-notion-link');
    expect(bySlot(actions, 'open')).toHaveLength(1);
    expect(bySlot(actions, 'copy')).toHaveLength(1);
    expect(openAction?.label).toBe(t('detailHeaderOpenInNotion'));
    expect(openAction?.href).toBe('https://app.notion.com/p/chiimagnus/0123456789abcdef0123456789abcdef');
    expect(copyAction?.href).toBe(openAction?.href);
    expect(copyAction?.afterTriggerLabel).toBe('Copied');

    await openAction?.onTrigger();
    expect(port.openExternalUrl).toHaveBeenCalledWith(openAction?.href);

    await copyAction?.onTrigger();
    expect(writeTextToClipboardMock).toHaveBeenCalledTimes(1);
    expect(writeTextToClipboardMock).toHaveBeenCalledWith(openAction?.href);
  });

  it('keeps Open in Feishu and derives a Feishu copy action', async () => {
    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 3,
        source: 'chatgpt',
        conversationKey: 'conv-3',
        title: 'Conversation',
        feishuDocId: 'doc-123',
      },
      port: createPort(),
    });

    const openAction = byId(actions, 'open-in-feishu');
    const copyAction = byId(actions, 'copy-feishu-link');
    expect(openAction?.href).toBe('https://www.feishu.cn/docx/doc-123');
    expect(copyAction?.href).toBe(openAction?.href);
    expect(copyAction?.provider).toBe('feishu');
    expect(copyAction?.kind).toBe('copy-text');
  });

  it('opens and copies the exact GitHub Markdown URL from successful sync continuity', async () => {
    const conversation = {
      id: 31,
      source: 'chatgpt',
      conversationKey: 'conv-31',
      title: 'GitHub 链接 test',
    };
    const { mapping, markdownPath } = githubMapping(conversation);
    getConversationByIdMock.mockResolvedValue(conversation);
    getSyncMappingByConversationMock.mockResolvedValue({ conversation, mapping });
    const port = createPort();

    const actions = await resolveDetailHeaderActions({ conversation, port });
    const openAction = byId(actions, 'open-in-github');
    const copyAction = byId(actions, 'copy-github-link');
    const encodedPath = markdownPath
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const expectedUrl = `https://github.com/octocat/sync-notes/blob/feature/github-links/${encodedPath}`;

    expect(openAction?.label).toBe(t('detailHeaderOpenInGithub'));
    expect(openAction?.provider).toBe('github');
    expect(openAction?.href).toBe(expectedUrl);
    expect(copyAction?.provider).toBe('github');
    expect(copyAction?.href).toBe(expectedUrl);
    expect(copyAction?.afterTriggerLabel).toBe('Copied');

    await openAction?.onTrigger();
    expect(port.openExternalUrl).toHaveBeenCalledWith(expectedUrl);
    await copyAction?.onTrigger();
    expect(writeTextToClipboardMock).toHaveBeenCalledWith(expectedUrl);
  });

  it('keeps the last successfully synced GitHub path available after a local title change', async () => {
    const syncedConversation = {
      id: 32,
      source: 'chatgpt',
      conversationKey: 'conv-32',
      title: 'Old title',
    };
    const currentConversation = { ...syncedConversation, title: 'New title before next sync' };
    const { mapping, markdownPath } = githubMapping(syncedConversation);
    getSyncMappingByConversationMock.mockResolvedValue({ conversation: currentConversation, mapping });

    const actions = await resolveDetailHeaderActions({ conversation: currentConversation, port: createPort() });
    const encodedPath = markdownPath
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const expectedUrl = `https://github.com/octocat/sync-notes/blob/feature/github-links/${encodedPath}`;

    expect(byId(actions, 'open-in-github')?.href).toBe(expectedUrl);
    expect(byId(actions, 'copy-github-link')?.href).toBe(expectedUrl);
  });

  it('does not expose GitHub actions for incomplete or ambiguous continuity', async () => {
    const conversation = {
      id: 33,
      source: 'chatgpt',
      conversationKey: 'conv-33',
      title: 'Conversation',
    };
    const valid = githubMapping(conversation);

    getSyncMappingByConversationMock.mockResolvedValueOnce({
      conversation,
      mapping: { ...valid.mapping, githubLastSyncedAt: undefined },
    });
    const incompleteActions = await resolveDetailHeaderActions({ conversation, port: createPort() });
    expect(byId(incompleteActions, 'open-in-github')).toBeUndefined();
    expect(byId(incompleteActions, 'copy-github-link')).toBeUndefined();

    const secondOwnedMarkdownPath = `AIChats/${buildConversationBasename({ ...conversation, title: 'Previous title' })}.md`;
    getSyncMappingByConversationMock.mockResolvedValueOnce({
      conversation,
      mapping: {
        ...valid.mapping,
        githubManagedFiles: {
          ...(valid.mapping.githubManagedFiles as Record<string, unknown>),
          [secondOwnedMarkdownPath]: {
            kind: 'markdown',
            contentHash: 'c'.repeat(64),
            sha: 'd'.repeat(40),
          },
        },
      },
    });
    const ambiguousActions = await resolveDetailHeaderActions({ conversation, port: createPort() });
    expect(byId(ambiguousActions, 'open-in-github')).toBeUndefined();
    expect(byId(ambiguousActions, 'copy-github-link')).toBeUndefined();
  });

  it('keeps copy provider order stable when Notion and Feishu are both available', async () => {
    storageGetMock.mockResolvedValue({ [DETAIL_HEADER_COPY_LINK_ACTION_STORAGE_KEY]: 'copy-removed-link' });
    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 4,
        source: 'chatgpt',
        conversationKey: 'conv-4',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'chiimagnus',
        notionPageUrl: 'https://app.notion.com/p/chiimagnus/0123456789abcdef0123456789abcdef',
        feishuDocId: 'doc-456',
      },
      port: createPort(),
    });

    expect(bySlot(actions, 'open').map((action) => action.provider)).toEqual(['notion', 'feishu']);
    expect(bySlot(actions, 'copy').map((action) => action.provider)).toEqual(['notion', 'feishu']);
    expect(byId(actions, 'copy-notion-link')?.href).toBe(byId(actions, 'open-in-notion')?.href);
    expect(byId(actions, 'copy-feishu-link')?.href).toBe(byId(actions, 'open-in-feishu')?.href);
  });

  it('promotes and remembers the last selected copy target', async () => {
    storageGetMock.mockResolvedValue({ [DETAIL_HEADER_COPY_LINK_ACTION_STORAGE_KEY]: 'copy-feishu-link' });
    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 40,
        source: 'chatgpt',
        conversationKey: 'conv-40',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'chiimagnus',
        feishuDocId: 'doc-40',
      },
      port: createPort(),
    });

    expect(bySlot(actions, 'copy').map((action) => action.id)).toEqual(['copy-feishu-link', 'copy-notion-link']);
    await byId(actions, 'copy-feishu-link')?.onTrigger();
    expect(storageSetMock).toHaveBeenCalledWith({ [DETAIL_HEADER_COPY_LINK_ACTION_STORAGE_KEY]: 'copy-feishu-link' });
  });

  it('hydrates deep-link Notion and Feishu metadata with a single mapping read', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: {
        id: 5,
        source: 'chatgpt',
        conversationKey: 'conv-5',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        notionPageUrl: 'https://app.notion.com/p/chiimagnus/0123456789abcdef0123456789abcdef',
        notionWorkspaceSlug: 'chiimagnus',
      },
      mapping: {
        notionPageId: NOTION_PAGE_ID,
        notionPageUrl: 'https://app.notion.com/p/chiimagnus/0123456789abcdef0123456789abcdef',
        notionWorkspaceSlug: 'chiimagnus',
        feishuDocId: 'doc-deep-link',
      },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 5,
        source: 'chatgpt',
        conversationKey: 'conv-5',
        title: 'Conversation',
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')?.href).toBe(
      'https://app.notion.com/p/chiimagnus/0123456789abcdef0123456789abcdef',
    );
    expect(byId(actions, 'copy-notion-link')?.href).toBe(byId(actions, 'open-in-notion')?.href);
    expect(byId(actions, 'open-in-feishu')?.href).toBe('https://www.feishu.cn/docx/doc-deep-link');
    expect(byId(actions, 'copy-feishu-link')?.href).toBe(byId(actions, 'open-in-feishu')?.href);
    expect(getSyncMappingByConversationMock).toHaveBeenCalledTimes(1);
    expect(getSyncMappingByConversationMock).toHaveBeenCalledWith(5);
  });

  it('recovers a valid fresh Notion target when the conversation mirror has an invalid page id', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: {
        id: 6,
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'mapping-workspace',
        notionPageUrl: 'https://app.notion.com/p/mapping-workspace/0123456789abcdef0123456789abcdef',
      },
      mapping: {
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'mapping-workspace',
        notionPageUrl: 'https://app.notion.com/p/mapping-workspace/0123456789abcdef0123456789abcdef',
      },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 6,
        source: 'chatgpt',
        conversationKey: 'conv-6',
        title: 'Conversation',
        notionPageId: 'not-a-valid-page-id',
        notionWorkspaceSlug: 'stale-workspace',
        notionPageUrl: 'https://app.notion.com/p/stale-workspace/not-a-valid-page-id',
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')?.href).toBe(
      'https://app.notion.com/p/mapping-workspace/0123456789abcdef0123456789abcdef',
    );
    expect(byId(actions, 'copy-notion-link')?.href).toBe(byId(actions, 'open-in-notion')?.href);
    expect(getSyncMappingByConversationMock).toHaveBeenCalledTimes(1);
  });

  it('does not revive a caller Notion target when fresh mapping data has no target', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: { id: 7, notionPageId: '' },
      mapping: {
        notionWorkspaceSlug: 'stale-workspace',
        notionPageUrl: 'https://app.notion.com/p/stale-workspace/aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb',
      },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 7,
        source: 'chatgpt',
        conversationKey: 'conv-7',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')).toBeUndefined();
    expect(byId(actions, 'copy-notion-link')).toBeUndefined();
  });

  it('uses the fresh mapping target instead of a stale caller Notion mirror', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: { id: 6, notionPageId: OTHER_NOTION_PAGE_ID },
      mapping: {
        notionPageId: OTHER_NOTION_PAGE_ID,
        notionWorkspaceSlug: 'mapping-workspace',
        notionPageUrl: 'https://app.notion.com/p/mapping-workspace/aaaaaaaabbbbccccddddeeeeeeeeeeee',
      },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 6,
        source: 'chatgpt',
        conversationKey: 'conv-6',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')?.href).toBe('https://www.notion.so/aaaaaaaabbbbccccddddeeeeeeeeeeee');
    expect(byId(actions, 'copy-notion-link')?.href).toBe(byId(actions, 'open-in-notion')?.href);
    expect(getSyncMappingByConversationMock).toHaveBeenCalledTimes(1);
  });

  it('uses fresh mapping targets instead of stale Notion and Feishu mirrors', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: {
        id: 61,
        notionPageId: OTHER_NOTION_PAGE_ID,
        notionWorkspaceSlug: 'fresh-workspace',
        notionPageUrl: 'https://app.notion.com/p/fresh-workspace/aaaaaaaabbbbccccddddeeeeeeeeeeee',
        feishuDocId: 'fresh-doc',
      },
      mapping: {
        notionPageId: OTHER_NOTION_PAGE_ID,
        feishuDocId: 'fresh-doc',
      },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 61,
        source: 'chatgpt',
        conversationKey: 'conv-61',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'stale-workspace',
        notionPageUrl: 'https://app.notion.com/p/stale-workspace/0123456789abcdef0123456789abcdef',
        feishuDocId: 'stale-doc',
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')?.href).toBe(
      'https://app.notion.com/p/fresh-workspace/aaaaaaaabbbbccccddddeeeeeeeeeeee',
    );
    expect(byId(actions, 'open-in-feishu')?.href).toBe('https://www.feishu.cn/docx/fresh-doc');
  });

  it('honors explicit mapped target clears over stale caller mirrors', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: { id: 62, notionPageId: NOTION_PAGE_ID, feishuDocId: 'fresh-doc' },
      mapping: { notionPageId: '', feishuDocId: '' },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 62,
        source: 'chatgpt',
        conversationKey: 'conv-62',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        feishuDocId: 'stale-doc',
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')).toBeUndefined();
    expect(byId(actions, 'open-in-feishu')).toBeUndefined();
  });

  it('uses fresh mirrors when mapping omits provider targets', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: {
        id: 625,
        notionPageId: OTHER_NOTION_PAGE_ID,
        notionWorkspaceSlug: 'fresh-workspace',
        feishuDocId: 'fresh-doc',
      },
      mapping: {},
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 625,
        source: 'chatgpt',
        conversationKey: 'conv-625',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        feishuDocId: 'stale-doc',
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')?.href).toBe(
      'https://app.notion.com/p/fresh-workspace/aaaaaaaabbbbccccddddeeeeeeeeeeee',
    );
    expect(byId(actions, 'open-in-feishu')?.href).toBe('https://www.feishu.cn/docx/fresh-doc');
  });

  it('fails closed when fresh mapping cannot be read instead of exposing caller mirrors', async () => {
    getSyncMappingByConversationMock.mockRejectedValue(new Error('IDB unavailable'));

    await expect(
      resolveDetailHeaderActions({
        conversation: {
          id: 626,
          source: 'chatgpt',
          conversationKey: 'conv-626',
          title: 'Conversation',
          notionPageId: NOTION_PAGE_ID,
          notionWorkspaceSlug: 'caller-workspace',
          feishuDocId: 'caller-doc',
        },
        port: createPort(),
      }),
    ).rejects.toThrow('IDB unavailable');
  });

  it('fails closed at action time when fresh mapping revalidation fails', async () => {
    const port = createPort();
    const staleConversation = {
      id: 627,
      source: 'chatgpt',
      conversationKey: 'conv-627',
      title: 'Conversation',
      notionPageId: NOTION_PAGE_ID,
      notionWorkspaceSlug: 'stale-workspace',
    } as any;
    const freshConversation = {
      ...staleConversation,
      notionPageId: OTHER_NOTION_PAGE_ID,
      notionWorkspaceSlug: 'fresh-workspace',
    } as any;
    getSyncMappingByConversationMock
      .mockResolvedValueOnce({ conversation: staleConversation, mapping: { notionPageId: NOTION_PAGE_ID } })
      .mockRejectedValueOnce(new Error('IDB unavailable'));

    const actions = await resolveDetailHeaderActions({ conversation: staleConversation, port });
    const action = byId(actions, 'open-in-notion');
    expect(action?.href).toBe('https://app.notion.com/p/stale-workspace/0123456789abcdef0123456789abcdef');

    getConversationByIdMock.mockResolvedValue(freshConversation);
    await expect(action?.onTrigger()).rejects.toThrow('IDB unavailable');

    expect(getConversationByIdMock).toHaveBeenCalledWith(627);
    expect(port.openExternalUrl).not.toHaveBeenCalled();
  });

  it('does not combine Notion metadata from a fresh conversation with a different mapped target', async () => {
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: {
        id: 63,
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'old-workspace',
        notionPageUrl: 'https://app.notion.com/p/old-workspace/0123456789abcdef0123456789abcdef',
      },
      mapping: {
        notionPageId: OTHER_NOTION_PAGE_ID,
        notionWorkspaceSlug: 'wrong-workspace',
        notionPageUrl: 'https://app.notion.com/p/wrong-workspace/aaaaaaaabbbbccccddddeeeeeeeeeeee',
      },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 63,
        source: 'chatgpt',
        conversationKey: 'conv-63',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'stale-workspace',
      },
      port: createPort(),
    });

    expect(byId(actions, 'open-in-notion')?.href).toBe('https://www.notion.so/aaaaaaaabbbbccccddddeeeeeeeeeeee');
  });

  it('shares one fresh mapping read across Notion, Feishu, and GitHub targets', async () => {
    const conversation = {
      id: 64,
      source: 'chatgpt',
      conversationKey: 'conv-64',
      title: 'Conversation',
    };
    const { mapping } = githubMapping(conversation, {
      notionPageId: NOTION_PAGE_ID,
      feishuDocId: 'fresh-doc',
    });
    getSyncMappingByConversationMock.mockResolvedValue({
      conversation: {
        ...conversation,
        notionPageId: NOTION_PAGE_ID,
        notionWorkspaceSlug: 'fresh-workspace',
        notionPageUrl: 'https://app.notion.com/p/fresh-workspace/0123456789abcdef0123456789abcdef',
        feishuDocId: 'fresh-doc',
      },
      mapping,
    });

    const actions = await resolveDetailHeaderActions({ conversation, port: createPort() });

    expect(byId(actions, 'open-in-notion')).toBeDefined();
    expect(byId(actions, 'open-in-feishu')).toBeDefined();
    expect(byId(actions, 'open-in-github')).toBeDefined();
    expect(getSyncMappingByConversationMock).toHaveBeenCalledTimes(1);
    expect(getSyncMappingByConversationMock).toHaveBeenCalledWith(64);
  });

  it('resolves an Obsidian-only destination without producing a copy action', async () => {
    resolveObsidianOpenTargetMock.mockResolvedValue(readyObsidian(7));

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 7,
        source: 'chatgpt',
        conversationKey: 'conv-7',
        title: 'Conversation',
      },
      port: createPort(),
    });

    expect(bySlot(actions, 'open')).toHaveLength(1);
    expect(bySlot(actions, 'open')[0]?.provider).toBe('obsidian');
    expect(bySlot(actions, 'copy')).toEqual([]);
  });

  it('resolves both Notion and Obsidian without treating Obsidian as copyable', async () => {
    resolveObsidianOpenTargetMock.mockResolvedValue(readyObsidian(8));

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 8,
        source: 'chatgpt',
        conversationKey: 'conv-8',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
      },
      port: createPort(),
    });

    expect(bySlot(actions, 'open').map((action) => action.provider)).toEqual(['notion', 'obsidian']);
    expect(bySlot(actions, 'copy').map((action) => action.provider)).toEqual(['notion']);
  });

  it('keeps Notion open and copy actions when the Obsidian capability probe throws', async () => {
    resolveObsidianOpenTargetMock.mockRejectedValue(new Error('probe failed'));

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 9,
        source: 'chatgpt',
        conversationKey: 'conv-9',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
      },
      port: createPort(),
    });

    expect(bySlot(actions, 'open').map((action) => action.provider)).toEqual(['notion', 'obsidian']);
    expect(byId(actions, 'open-in-obsidian-unavailable')).toMatchObject({
      provider: 'obsidian',
      label: 'Obsidian API not connected',
      disabled: true,
    });
    expect(bySlot(actions, 'copy').map((action) => action.provider)).toEqual(['notion']);
  });

  it('returns a disabled Obsidian API status action without a copy action', async () => {
    resolveObsidianOpenTargetMock.mockResolvedValue({
      available: false,
      label: 'Open in Obsidian',
      availabilityState: 'api-unavailable',
      error: { code: 'network_error', message: 'fetch failed' },
    });

    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 10,
        source: 'chatgpt',
        conversationKey: 'conv-10',
        title: 'Conversation',
      },
    });

    expect(bySlot(actions, 'open')).toHaveLength(1);
    expect(bySlot(actions, 'open')[0]?.provider).toBe('obsidian');
    expect(bySlot(actions, 'open')[0]?.label).toBe('Obsidian API not connected');
    expect(bySlot(actions, 'open')[0]?.disabled).toBe(true);
    expect(bySlot(actions, 'copy')).toEqual([]);
  });

  it('copies full Markdown only from detail matching the active conversation', async () => {
    const conversation = {
      id: 20,
      source: 'chatgpt',
      conversationKey: 'conv-20',
      title: 'Conversation',
      url: 'https://example.com/chat/20',
    };
    const detail = { conversationId: 20, messages: [{ role: 'user', contentMarkdown: 'hello' }] } as any;
    const actions = await resolveDetailHeaderActions({ conversation, detail, port: createPort() });
    const action = byId(actions, 'copy-full-markdown');

    expect(action?.disabled).toBe(false);
    await action?.onTrigger();
    expect(formatConversationMarkdownMock).toHaveBeenCalledTimes(1);
    expect(formatConversationMarkdownMock).toHaveBeenCalledWith(conversation, detail);
    expect(writeTextToClipboardMock).toHaveBeenCalledWith('# exact markdown\n');
  });

  it('disables full Markdown copying for missing or stale detail and never formats stale data', async () => {
    const conversation = {
      id: 21,
      source: 'chatgpt',
      conversationKey: 'conv-21',
      title: 'Conversation',
    };
    const missingActions = await resolveDetailHeaderActions({ conversation, detail: null, port: createPort() });
    const staleActions = await resolveDetailHeaderActions({
      conversation,
      detail: { conversationId: 999, messages: [{ role: 'user', contentMarkdown: 'stale' }] } as any,
      port: createPort(),
    });

    expect(byId(missingActions, 'copy-full-markdown')?.disabled).toBe(true);
    expect(byId(staleActions, 'copy-full-markdown')?.disabled).toBe(true);
    await expect(byId(staleActions, 'copy-full-markdown')?.onTrigger()).rejects.toThrow(t('copyFailed'));
    expect(formatConversationMarkdownMock).not.toHaveBeenCalled();
    expect(writeTextToClipboardMock).not.toHaveBeenCalled();
  });

  it('opens the exact trimmed original HTTP(S) URL without removing query or hash', async () => {
    const port = createPort();
    const conversation = {
      id: 22,
      source: 'chatgpt',
      conversationKey: 'conv-22',
      title: 'Conversation',
      url: '  https://example.com/path?x=1#section  ',
    } as any;
    getConversationByIdMock.mockResolvedValue(conversation);
    const actions = await resolveDetailHeaderActions({ conversation, port });
    const action = byId(actions, 'open-original');

    expect(action?.disabled).toBe(false);
    expect(action?.href).toBe('https://example.com/path?x=1#section');
    await action?.onTrigger();
    expect(port.openExternalUrl).toHaveBeenCalledWith('https://example.com/path?x=1#section');
  });

  it('reloads the current source URL before Open original launch', async () => {
    const port = createPort();
    const staleConversation = {
      id: 225,
      source: 'chatgpt',
      conversationKey: 'conv-225',
      title: 'Conversation',
      url: 'https://example.com/old',
    } as any;
    const freshConversation = { ...staleConversation, url: 'https://example.com/current?x=1#now' } as any;
    getConversationByIdMock.mockResolvedValue(freshConversation);

    const actions = await resolveDetailHeaderActions({ conversation: staleConversation, port });
    const action = byId(actions, 'open-original');
    expect(action?.href).toBe('https://example.com/old');

    await action?.onTrigger();

    expect(getConversationByIdMock).toHaveBeenCalledWith(225);
    expect(port.openExternalUrl).toHaveBeenCalledWith('https://example.com/current?x=1#now');
    expect(port.openExternalUrl).not.toHaveBeenCalledWith('https://example.com/old');
  });

  it.each(['', 'javascript:alert(1)', 'obsidian://open?vault=x'])('disables Open original for %s', async (url) => {
    const port = createPort();
    const actions = await resolveDetailHeaderActions({
      conversation: { id: 23, source: 'chatgpt', conversationKey: 'conv-23', title: 'Conversation', url },
      port,
    });
    const action = byId(actions, 'open-original');

    expect(action?.disabled).toBe(true);
    expect(action?.href).toBeUndefined();
    await expect(action?.onTrigger()).rejects.toThrow(t('actionFailedFallback'));
    expect(port.openExternalUrl).not.toHaveBeenCalled();
  });

  it('propagates utility clipboard and open failures through the action error path', async () => {
    const port = createPort();
    port.openExternalUrl.mockResolvedValue(false);
    writeTextToClipboardMock.mockResolvedValue(false);
    const conversation = {
      id: 24,
      source: 'chatgpt',
      conversationKey: 'conv-24',
      title: 'Conversation',
      url: 'https://example.com/chat/24',
    } as any;
    getConversationByIdMock.mockResolvedValue(conversation);
    const actions = await resolveDetailHeaderActions({
      conversation,
      detail: { conversationId: 24, messages: [] } as any,
      port,
    });

    await expect(byId(actions, 'copy-full-markdown')?.onTrigger()).rejects.toThrow(t('copyFailed'));
    await expect(byId(actions, 'open-original')?.onTrigger()).rejects.toThrow(t('actionFailedFallback'));
  });

  it('rejects a copy trigger when clipboard write fails', async () => {
    writeTextToClipboardMock.mockResolvedValue(false);
    const actions = await resolveDetailHeaderActions({
      conversation: {
        id: 11,
        source: 'chatgpt',
        conversationKey: 'conv-11',
        title: 'Conversation',
        notionPageId: NOTION_PAGE_ID,
      },
      port: createPort(),
    });

    await expect(byId(actions, 'copy-notion-link')?.onTrigger()).rejects.toThrow(t('copyFailed'));
    expect(writeTextToClipboardMock).toHaveBeenCalledWith(byId(actions, 'open-in-notion')?.href);
  });
});
