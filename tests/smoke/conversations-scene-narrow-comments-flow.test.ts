import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import ReactDOM from 'react-dom/client';
import { act, createElement } from 'react';

import { ConversationsScene } from '../../src/ui/conversations/ConversationsScene';

vi.mock('../../src/ui/shared/hooks/useIsNarrowScreen', () => ({
  useIsNarrowScreen: () => true,
}));

const setActiveId = vi.fn();
const activateLoadedConversation = vi.fn();
const openConversationExternalById = vi.fn();
const openConversationExternalBySourceKey = vi.fn();
type PendingOpenConversationMockPayload = {
  conversationId: number;
  source: string;
  conversationKey: string;
} | null;
const consumePendingOpenConversation = vi.fn<() => PendingOpenConversationMockPayload>(() => null);
const sidebarOpen = vi.fn(async () => {});
const sidebarRequestClose = vi.fn();

vi.mock('../../src/services/shared/storage', () => ({
  storageGet: vi.fn(async () => ({ in_app_shortcuts_v3: { 'detail-comments': 'Alt+Shift+C' } })),
  storageOnChanged: () => () => {},
}));
const subscribeSidebarClose = vi.fn((listener: () => void) => {
  currentSidebarCloseListener = listener;
  return () => {
    if (currentSidebarCloseListener === listener) currentSidebarCloseListener = null;
  };
});
let currentSidebarCloseListener: (() => void) | null = null;
const panelLeaseDispose = vi.fn();
const attachPanel = vi.fn(() => ({ dispose: panelLeaseDispose }));
const sessionSubscribe = vi.fn(() => () => {});
const setContext = vi.fn();
const getSessionSnapshot = vi.fn(() => ({
  attached: true,
  isOpen: true,
  busy: false,
  openRequested: false,
  focusRequested: false,
  focusComposerSignal: 0,
  quoteText: '',
  commentCount: 0,
  hasHandlers: true,
  lastOpenSource: null,
}));

vi.mock('../../src/ui/conversations/pending-open', () => ({
  consumePendingOpenConversation: () => consumePendingOpenConversation(),
  consumePendingOpenConversationId: () => {
    const pending = consumePendingOpenConversation();
    const id = Number((pending as any)?.conversationId || 0);
    return Number.isFinite(id) && id > 0 ? id : null;
  },
}));

vi.mock('../../src/viewmodels/conversations/conversations-context', () => ({
  useConversationsApp: () => ({
    items: [
      {
        id: 11,
        title: 'First article',
        source: 'web',
        sourceType: 'article',
        conversationKey: 'conv-11',
        lastActivityAt: Date.now(),
        url: 'https://example.com/article/11',
      },
    ],
    activeId: 11,
    selectedIds: [],
    toggleAll: vi.fn(),
    toggleSelected: vi.fn(),
    setActiveId,
    activateLoadedConversation,
    clearSelected: vi.fn(),
    exporting: false,
    listError: null,
    syncFeedback: {
      provider: null,
      phase: 'idle',
      total: 0,
      done: 0,
      failures: [],
      message: '',
      updatedAt: 0,
      summary: null,
    },
    enabledSyncProviders: ['obsidian', 'notion'],
    deleting: false,
    listSourceFilterKey: 'all',
    listSiteFilterKey: 'all',
    listHasMore: false,
    listSummary: { totalCount: 1, todayCount: 1 },
    listFacets: {
      sources: [{ key: 'web', label: 'web', count: 1 }],
      sites: [],
    },
    loadingInitialList: false,
    loadingMoreList: false,
    setListSourceFilterKeyPersistent: vi.fn(),
    setListSiteFilterKeyPersistent: vi.fn(),
    pendingListLocateId: null,
    consumeListLocate: vi.fn(() => null),
    openConversationExternalByLoc: vi.fn(),
    openConversationExternalBySourceKey,
    openConversationExternalById,
    loadMoreList: vi.fn(async () => {}),
    exportSelectedMarkdown: vi.fn(),
    syncSelected: vi.fn(),
    clearSyncFeedback: vi.fn(),
    deleteSelected: vi.fn(),
    loadingDetail: false,
    detailError: null,
    detail: {
      id: 11,
      messages: [{ id: 1, role: 'user', contentMarkdown: 'hello', updatedAt: Date.now() }],
    },
    selectedConversation: {
      id: 11,
      title: 'First article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'conv-11',
      url: 'https://example.com/article/11',
    },
    detailHeaderActions: [],
    refreshList: vi.fn(),
    setDetailSurfaceActive: vi.fn(),
  }),
}));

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
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage });
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: dom.window.getComputedStyle.bind(dom.window),
  });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  });

  return dom;
}

function cleanupDom() {
  delete (globalThis as any).window;
  delete (globalThis as any).document;
  delete (globalThis as any).navigator;
  delete (globalThis as any).HTMLElement;
  delete (globalThis as any).Element;
  delete (globalThis as any).Node;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).getComputedStyle;
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
}

function flushImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('ConversationsScene narrow comments flow', () => {
  let root: ReactDOM.Root | null = null;

  beforeEach(() => {
    setupDom();
    setActiveId.mockReset();
    activateLoadedConversation.mockReset();
    openConversationExternalById.mockReset();
    openConversationExternalBySourceKey.mockReset();
    consumePendingOpenConversation.mockReset();
    consumePendingOpenConversation.mockReturnValue(null);
    sidebarOpen.mockReset();
    sidebarRequestClose.mockReset();
    subscribeSidebarClose.mockClear();
    panelLeaseDispose.mockReset();
    attachPanel.mockReset();
    attachPanel.mockImplementation(() => ({ dispose: panelLeaseDispose }));
    sessionSubscribe.mockReset();
    sessionSubscribe.mockImplementation(() => () => {});
    setContext.mockReset();
    getSessionSnapshot.mockReset();
    getSessionSnapshot.mockReturnValue({
      attached: true,
      isOpen: true,
      busy: false,
      openRequested: false,
      focusRequested: false,
      focusComposerSignal: 0,
      quoteText: '',
      commentCount: 0,
      hasHandlers: true,
      lastOpenSource: null,
    });
    currentSidebarCloseListener = null;
    root = ReactDOM.createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await flushImmediate();
    });
    root = null;
    cleanupDom();
  });

  it('goes list -> detail -> comments, ignores Escape there, and returns via close', async () => {
    const commentsSidebarRuntime = {
      sidebarSession: {
        attachPanel,
        subscribe: sessionSubscribe,
        getSnapshot: getSessionSnapshot,
        requestClose: sidebarRequestClose,
      } as any,
      sidebarController: {
        open: sidebarOpen,
        setContext,
      } as any,
      sidebarSnapshot: {} as any,
      subscribeSidebarClose,
    };

    await act(async () => {
      root!.render(
        createElement(ConversationsScene, {
          commentsSidebarRuntime,
          narrowCommentsOpenSource: 'popup',
        }),
      );
    });

    expect(setContext).not.toHaveBeenCalled();
    expect(document.querySelector('[data-conversation-id="11"]')).toBeTruthy();

    const row = document.querySelector('[data-conversation-id="11"]') as HTMLElement | null;
    expect(row).toBeTruthy();
    await act(async () => {
      row!.dispatchEvent(new window.MouseEvent('click', { bubbles: true, button: 0 }));
      await import('../../src/ui/conversations/ConversationDetailPane');
      await flushImmediate();
    });

    const detail = document.querySelector('[aria-label="Conversation detail"]');
    expect(detail).toBeTruthy();

    const commentBtn = document.querySelector('[aria-label="Comment"]') as HTMLButtonElement | null;
    expect(commentBtn).toBeTruthy();
    await act(async () => {
      commentBtn!.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
      commentBtn!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await import('../../src/ui/conversations/ArticleCommentsSection');
      await flushImmediate();
    });

    expect(sidebarOpen).toHaveBeenCalledTimes(1);
    expect(sidebarOpen).toHaveBeenLastCalledWith({
      focusComposer: true,
      source: 'popup',
      ensureContext: false,
    });
    expect(document.querySelector('webclipper-threaded-comments-panel')).toBeTruthy();
    const commentsPanel = document.querySelector('webclipper-threaded-comments-panel') as HTMLElement | null;
    expect(commentsPanel?.getAttribute('data-layout')).toBe('full-width');
    expect(commentsPanel?.getAttribute('data-surface')).toBe('app-narrow');
    expect(commentsPanel?.style.width).toBe('100%');
    expect(commentsPanel?.shadowRoot?.querySelector('.webclipper-inpage-comments-panel__resize-handle')).toBeFalsy();

    const toggleComments = new window.KeyboardEvent('keydown', {
      key: 'c',
      code: 'KeyC',
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document.dispatchEvent(toggleComments);
      await flushImmediate();
    });
    expect(toggleComments.defaultPrevented).toBe(true);
    expect(sidebarRequestClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[aria-label="Conversation detail"]')).toBeTruthy();

    await act(async () => {
      currentSidebarCloseListener?.();
      await flushImmediate();
    });
    expect(document.querySelector('[aria-label="Conversation detail"]')).toBeTruthy();

    const commentBtnAfterClose = document.querySelector('[aria-label="Comment"]') as HTMLButtonElement | null;
    expect(commentBtnAfterClose).toBeTruthy();
    await act(async () => {
      commentBtnAfterClose!.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
      commentBtnAfterClose!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushImmediate();
    });
    expect(sidebarOpen).toHaveBeenCalledTimes(2);
    expect(document.querySelector('webclipper-threaded-comments-panel')).toBeTruthy();

    const commentsEscape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(commentsEscape);
    });
    expect(commentsEscape.defaultPrevented).toBe(false);
    expect(document.querySelector('webclipper-threaded-comments-panel')).toBeTruthy();

    await act(async () => {
      currentSidebarCloseListener?.();
      await flushImmediate();
    });
    expect(document.querySelector('[aria-label="Conversation detail"]')).toBeTruthy();

    const detailEscape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(detailEscape);
    });
    expect(detailEscape.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-conversation-id="11"]')).toBeTruthy();
  });

  it('lets More consume Escape before returning from narrow detail', async () => {
    act(() => {
      root!.render(createElement(ConversationsScene));
    });

    const row = document.querySelector('[data-conversation-id="11"]') as HTMLElement | null;
    expect(row).toBeTruthy();
    await act(async () => {
      row!.dispatchEvent(new window.MouseEvent('click', { bubbles: true, button: 0 }));
      await import('../../src/ui/conversations/ConversationDetailPane');
      await flushImmediate();
    });
    expect(document.querySelector('[aria-label="Conversation detail"]')).toBeTruthy();

    const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreButton).toBeTruthy();
    await act(async () => {
      moreButton!.click();
      await flushImmediate();
    });
    const moreMenu = document.querySelector('[role="menu"]') as HTMLElement | null;
    expect(moreMenu).toBeTruthy();
    expect(moreMenu?.hidden).toBe(false);

    const menuEscape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      moreButton!.dispatchEvent(menuEscape);
      await flushImmediate();
    });
    expect(menuEscape.defaultPrevented).toBe(true);
    expect(moreMenu?.hidden).toBe(true);
    expect(document.querySelector('[aria-label="Conversation detail"]')).toBeTruthy();
  });

  it('opens detail via pending source/key and then enters comments route', async () => {
    consumePendingOpenConversation.mockReturnValueOnce({
      conversationId: 99,
      source: 'chatgpt',
      conversationKey: 'conv-99',
    });

    const commentsSidebarRuntime = {
      sidebarSession: {
        attachPanel,
        subscribe: sessionSubscribe,
        getSnapshot: getSessionSnapshot,
        requestClose: sidebarRequestClose,
      } as any,
      sidebarController: {
        open: sidebarOpen,
        setContext,
      } as any,
      sidebarSnapshot: {} as any,
      subscribeSidebarClose,
    };

    await act(async () => {
      root!.render(
        createElement(ConversationsScene, {
          commentsSidebarRuntime,
          narrowCommentsOpenSource: 'popup',
        }),
      );
      await import('../../src/ui/conversations/ConversationDetailPane');
      await flushImmediate();
    });

    expect(setContext).not.toHaveBeenCalled();
    expect(openConversationExternalBySourceKey).toHaveBeenCalledWith('chatgpt', 'conv-99');
    expect(document.querySelector('[aria-label="Conversation detail"]')).toBeTruthy();

    const commentBtn = document.querySelector('[aria-label="Comment"]') as HTMLButtonElement | null;
    expect(commentBtn).toBeTruthy();
    await act(async () => {
      commentBtn!.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
      commentBtn!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await import('../../src/ui/conversations/ArticleCommentsSection');
      await flushImmediate();
    });

    expect(sidebarOpen).toHaveBeenCalledTimes(1);
    expect(sidebarOpen).toHaveBeenLastCalledWith({
      focusComposer: true,
      source: 'popup',
      ensureContext: false,
    });
    expect(document.querySelector('webclipper-threaded-comments-panel')).toBeTruthy();
    const commentsPanel = document.querySelector('webclipper-threaded-comments-panel') as HTMLElement | null;
    expect(commentsPanel?.getAttribute('data-layout')).toBe('full-width');
    expect(commentsPanel?.getAttribute('data-surface')).toBe('app-narrow');
    expect(commentsPanel?.style.width).toBe('100%');
  });
});
