import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import ReactDOM from 'react-dom/client';
import { act, createElement } from 'react';

import { ConversationListPane } from '../../src/ui/conversations/ConversationListPane';

vi.mock('../../src/ui/i18n', () => ({
  t: (key: string) =>
    (
      ({
        insightRangeToday: 'Today',
        conversationGroupYesterday: 'Yesterday',
        conversationGroupEarlier: 'Earlier',
      }) as Record<string, string>
    )[key] || key,
  formatConversationTitle: (text: string) => text,
  getCurrentLocale: () => 'en',
}));

let currentState: any = null;
vi.mock('../../src/viewmodels/conversations/conversations-context', () => ({
  useConversationsApp: () => currentState,
}));

let observerCallback:
  | ((entries: Array<{ isIntersecting: boolean; target: Element }>, observer: unknown) => void)
  | null = null;
let observedTarget: Element | null = null;

class MockIntersectionObserver {
  root: Element | Document | null = null;
  rootMargin = '';
  thresholds: number[] = [];

  constructor(
    callback: (entries: Array<{ isIntersecting: boolean; target: Element }>, observer: unknown) => void,
    _options?: unknown,
  ) {
    observerCallback = callback;
  }

  observe(target: Element) {
    observedTarget = target;
  }

  unobserve(_target: Element) {}

  disconnect() {}

  takeRecords() {
    return [];
  }
}

function flushMicrotasks() {
  return Promise.resolve().then(() => undefined);
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.com/',
    pretendToBeVisual: true,
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage });
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: dom.window.getComputedStyle.bind(dom.window),
  });
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    value: MockIntersectionObserver,
  });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  });
  Object.defineProperty(globalThis.HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
}

function cleanupDom() {
  delete (globalThis as any).window;
  delete (globalThis as any).document;
  delete (globalThis as any).navigator;
  delete (globalThis as any).HTMLElement;
  delete (globalThis as any).Node;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).getComputedStyle;
  delete (globalThis as any).IntersectionObserver;
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  observerCallback = null;
  observedTarget = null;
}

function baseConversation(id: number, source = 'chatgpt') {
  return {
    id,
    title: `Conversation ${id}`,
    source,
    conversationKey: `conv-${id}`,
    lastActivityAt: Date.now() - id * 1000,
    url: `https://example.com/chat/${id}`,
  };
}

function buildState(overrides: Record<string, unknown> = {}) {
  const items = [baseConversation(11), baseConversation(22)];
  return {
    items,
    activeId: 11,
    selectedIds: [],
    toggleAll: vi.fn(),
    toggleSelected: vi.fn(),
    setActiveId: vi.fn(),
    clearSelected: vi.fn(),
    openConversationExternalByLoc: vi.fn(),
    openConversationExternalBySourceKey: vi.fn(),
    openConversationExternalById: vi.fn(),
    loadMoreList: vi.fn(async () => {}),
    exporting: false,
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
    enabledSyncProviders: ['notion'],
    deleting: false,
    loadingInitialList: false,
    loadingMoreList: false,
    listError: null,
    listHasMore: true,
    listSummary: { totalCount: items.length, todayCount: items.length },
    listFacets: {
      sources: [{ key: 'chatgpt', label: 'chatgpt', count: items.length }],
      sites: [],
    },
    listSourceFilterKey: 'all',
    listSiteFilterKey: 'all',
    setListSourceFilterKeyPersistent: vi.fn(),
    setListSiteFilterKeyPersistent: vi.fn(),
    pendingListLocateId: null,
    consumeListLocate: vi.fn(() => null),
    exportSelectedMarkdown: vi.fn(),
    syncSelected: vi.fn(),
    clearSyncFeedback: vi.fn(),
    deleteSelected: vi.fn(),
    refreshList: vi.fn(async () => {}),
    setDetailSurfaceActive: vi.fn(),
    ...overrides,
  };
}

async function triggerIntersection(isIntersecting: boolean) {
  expect(observerCallback).toBeTruthy();
  expect(observedTarget).toBeTruthy();
  await act(async () => {
    observerCallback?.([{ isIntersecting, target: observedTarget as Element }], {});
    await flushMicrotasks();
  });
}

describe('ConversationListPane pagination behaviors', () => {
  let root: ReactDOM.Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 18, 12, 0, 0, 0));
    setupDom();
    currentState = buildState();
    root = ReactDOM.createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
    root = null;
    cleanupDom();
    vi.useRealTimers();
  });

  async function renderPane() {
    await act(async () => {
      root!.render(createElement(ConversationListPane));
      await flushMicrotasks();
    });
  }

  it('distinguishes initial loading, failure, and authoritative empty states', async () => {
    currentState = buildState({
      items: [],
      loadingInitialList: true,
      listError: null,
      listHasMore: false,
      listSummary: { totalCount: 0, todayCount: 0 },
      listFacets: { sources: [], sites: [] },
    });
    await renderPane();
    expect(document.body.textContent).toContain('fetchingDots');
    expect(document.body.textContent).not.toContain('noConversations');

    const refreshList = vi.fn(async () => {});
    currentState = buildState({
      items: [],
      loadingInitialList: false,
      listError: 'initial read failed',
      listHasMore: false,
      listSummary: { totalCount: 0, todayCount: 0 },
      listFacets: { sources: [], sites: [] },
      refreshList,
    });
    await renderPane();
    expect(document.body.textContent).toContain('actionFailedFallback');
    expect(document.body.textContent).toContain('initial read failed');
    expect(document.body.textContent).not.toContain('noConversations');

    const retryButton = document.querySelector(
      'button[aria-label="paginationRetryLoadMore"]',
    ) as HTMLButtonElement | null;
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton!.click();
      await flushMicrotasks();
    });
    expect(refreshList).toHaveBeenCalledTimes(1);

    currentState = buildState({
      items: [],
      loadingInitialList: false,
      listError: null,
      listHasMore: false,
      listSummary: { totalCount: 0, todayCount: 0 },
      listFacets: { sources: [], sites: [] },
    });
    await renderPane();
    expect(document.body.textContent).toContain('noConversations');
    expect(document.body.textContent).not.toContain('fetchingDots');
  });

  it('triggers auto pagination near bottom and respects gate conditions', async () => {
    const loadMoreList = vi.fn(async () => {});
    currentState = buildState({ listHasMore: true, loadingMoreList: false, loadMoreList });

    await renderPane();
    await triggerIntersection(true);
    expect(loadMoreList).toHaveBeenCalledTimes(1);

    currentState = { ...currentState, loadingMoreList: true };
    await renderPane();
    await triggerIntersection(true);
    expect(loadMoreList).toHaveBeenCalledTimes(1);

    currentState = { ...currentState, loadingMoreList: false, listHasMore: false };
    await renderPane();
    await triggerIntersection(true);
    expect(loadMoreList).toHaveBeenCalledTimes(1);
  });

  it('does not rewrite a selected web domain from a transient empty facet snapshot', async () => {
    const setListSiteFilterKeyPersistent = vi.fn();
    currentState = buildState({
      listSourceFilterKey: 'web',
      listSiteFilterKey: 'domain:example.com',
      listFacets: {
        sources: [{ key: 'web', label: 'web', count: 2 }],
        sites: [],
      },
      loadingInitialList: true,
      setListSiteFilterKeyPersistent,
    });

    await renderPane();
    await act(async () => {
      await flushMicrotasks();
    });

    expect(setListSiteFilterKeyPersistent).not.toHaveBeenCalled();
  });

  it('does not attach selection or batch tooltips when nothing is selected', async () => {
    currentState = buildState({ selectedIds: [] });
    await renderPane();

    const selectAllLabel = document.querySelector('label[aria-label="selectAll"]') as HTMLLabelElement | null;
    expect(selectAllLabel?.hasAttribute('data-tooltip-content')).toBe(false);
    for (const buttonId of ['btnDelete', 'btnExport', 'btnSyncProvider']) {
      expect(document.getElementById(buttonId)?.closest('[data-tooltip-content]')).toBeNull();
    }
  });

  it('keeps loaded-item selection and batch tooltip semantics scoped to loaded visible items', async () => {
    const toggleAll = vi.fn();
    currentState = buildState({
      selectedIds: [11, 22, 999],
      toggleAll,
    });

    await renderPane();
    await act(async () => {
      await flushMicrotasks();
    });

    const loadedSelectionLabel = document.querySelector('label[aria-label="selectAll"]') as HTMLLabelElement | null;
    expect(loadedSelectionLabel).toBeTruthy();
    expect(String(loadedSelectionLabel?.getAttribute('data-tooltip-content') || '')).toBe('deselectLoadedItems (2)');

    const selectAllCheckbox = document.getElementById('chkSelectAll') as HTMLInputElement | null;
    expect(selectAllCheckbox).toBeTruthy();
    await act(async () => {
      selectAllCheckbox!.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    expect(toggleAll).toHaveBeenCalledWith([11, 22]);

    const deleteBtn = document.getElementById('btnDelete') as HTMLButtonElement | null;
    const exportBtn = document.getElementById('btnExport') as HTMLButtonElement | null;
    const syncBtn = document.getElementById('btnSyncProvider') as HTMLButtonElement | null;
    expect(deleteBtn).toBeTruthy();
    expect(exportBtn).toBeTruthy();
    expect(syncBtn).toBeTruthy();

    const deleteTooltip = deleteBtn?.closest('[data-tooltip-content]')?.getAttribute('data-tooltip-content') || '';
    const exportTooltip = exportBtn?.closest('[data-tooltip-content]')?.getAttribute('data-tooltip-content') || '';
    const syncTooltip = syncBtn?.closest('[data-tooltip-content]')?.getAttribute('data-tooltip-content') || '';
    expect(deleteTooltip).toContain('tooltipLoadedVisibleSelectionScope');
    expect(exportTooltip).toContain('tooltipLoadedVisibleSelectionScope');
    expect(syncTooltip).toContain('tooltipLoadedVisibleSelectionScope');
  });

  it('renders time group headers without breaking row rendering', async () => {
    currentState = buildState({
      items: [
        baseConversation(11),
        {
          ...baseConversation(22),
          lastActivityAt: new Date(2026, 5, 17, 9, 0, 0, 0).getTime(),
        },
        {
          ...baseConversation(33),
          lastActivityAt: new Date(2026, 5, 14, 9, 0, 0, 0).getTime(),
        },
        {
          ...baseConversation(44),
          lastActivityAt: new Date(2026, 4, 20, 9, 0, 0, 0).getTime(),
        },
      ],
    });

    await renderPane();

    const text = document.body.textContent || '';
    expect(text).toContain('Today');
    expect(text).toContain('Yesterday');
    expect(text).toContain('6/14');
    expect(text).toContain('May');
    expect(document.querySelector('[data-conversation-id="11"]')).toBeTruthy();
    expect(document.querySelector('[data-conversation-id="22"]')).toBeTruthy();
    expect(document.querySelector('[data-conversation-id="33"]')).toBeTruthy();
    expect(document.querySelector('[data-conversation-id="44"]')).toBeTruthy();
    const row = document.querySelector('[data-conversation-id="11"]');
    const list = row?.parentElement;
    expect(list?.classList.contains('tw-flex')).toBe(true);
    expect(list?.classList.contains('tw-flex-col')).toBe(true);
    expect(list?.classList.contains('tw-grid')).toBe(false);
  });

  it('does not render warning badge even when warningFlags exist', async () => {
    currentState = buildState({
      items: [
        {
          ...baseConversation(11, 'googleaistudio'),
          warningFlags: ['inline_images_fetch_failed', 'inline_images_encode_failed', 'custom_warning_code'],
        },
      ],
      listSummary: { totalCount: 1, todayCount: 1 },
      listFacets: {
        sources: [{ key: 'googleaistudio', label: 'googleaistudio', count: 1 }],
        sites: [],
      },
    });

    await renderPane();

    const badge = Array.from(document.querySelectorAll('span')).find(
      (el) => String(el.textContent || '').trim() === 'warningBadge',
    ) as HTMLSpanElement | undefined;
    expect(badge).toBeFalsy();
  });

  it('shows select-all as indeterminate until all conversations are selected', async () => {
    currentState = buildState({
      items: [baseConversation(11), baseConversation(22)],
      selectedIds: [11, 22],
      listSummary: { totalCount: 693, todayCount: 2 },
      listHasMore: true,
    });

    await renderPane();
    await act(async () => {
      await flushMicrotasks();
    });

    const selectAllCheckbox = document.getElementById('chkSelectAll') as HTMLInputElement | null;
    expect(selectAllCheckbox).toBeTruthy();
    expect(selectAllCheckbox!.checked).toBe(false);
    expect(selectAllCheckbox!.indeterminate).toBe(true);
  });

  it('re-applies indeterminate state even when it stays true across renders', async () => {
    currentState = buildState({
      items: [baseConversation(11), baseConversation(22)],
      selectedIds: [11, 22],
      listSummary: { totalCount: 693, todayCount: 2 },
      listHasMore: true,
    });

    await renderPane();
    await act(async () => {
      await flushMicrotasks();
    });

    const selectAllCheckbox = document.getElementById('chkSelectAll') as HTMLInputElement | null;
    expect(selectAllCheckbox).toBeTruthy();
    expect(selectAllCheckbox!.indeterminate).toBe(true);

    // Simulate browser clearing the indeterminate UI on click; the component should re-apply it.
    selectAllCheckbox!.indeterminate = false;
    expect(selectAllCheckbox!.indeterminate).toBe(false);

    currentState = buildState({
      items: [baseConversation(11), baseConversation(22), baseConversation(33), baseConversation(44)],
      selectedIds: [11, 22, 33, 44],
      listSummary: { totalCount: 693, todayCount: 4 },
      listHasMore: true,
    });
    await renderPane();
    await act(async () => {
      await flushMicrotasks();
    });

    const nextCheckbox = document.getElementById('chkSelectAll') as HTMLInputElement | null;
    expect(nextCheckbox).toBeTruthy();
    expect(nextCheckbox!.checked).toBe(false);
    expect(nextCheckbox!.indeterminate).toBe(true);
  });

  it('converges pending locate by loading more when target is not in first batch', async () => {
    const consumeListLocate = vi.fn(() => {
      currentState = { ...currentState, pendingListLocateId: null };
      return 33;
    });
    const loadMoreList = vi.fn(async () => {
      currentState = {
        ...currentState,
        items: [...currentState.items, baseConversation(33)],
        listHasMore: false,
      };
    });
    currentState = buildState({
      items: [baseConversation(11), baseConversation(22)],
      pendingListLocateId: 33,
      listHasMore: true,
      loadingInitialList: false,
      loadingMoreList: false,
      loadMoreList,
      consumeListLocate,
    });

    await renderPane();
    expect(loadMoreList).toHaveBeenCalledTimes(1);

    // The mocked ViewModel mutates out-of-band; render the committed next snapshot explicitly.
    await renderPane();
    expect(consumeListLocate).toHaveBeenCalledTimes(1);
    expect(loadMoreList.mock.invocationCallOrder[0]).toBeLessThan(consumeListLocate.mock.invocationCallOrder[0]);
  });
});
