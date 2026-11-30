import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import ReactDOM from 'react-dom/client';
import { JSDOM } from 'jsdom';

const shortcutFixture = vi.hoisted(() => ({ bindings: {} as Record<string, string> }));

const currentState = {
  activeId: 11,
  listError: null,
  loadingDetail: false,
  detailError: null,
  detail: {
    conversationId: 11,
    messages: [],
  },
  selectedConversation: {
    id: 11,
    title: 'Conversation',
    source: 'chatgpt',
    conversationKey: 'conv-11',
    notionPageId: '01234567-89ab-cdef-0123-456789abcdef',
  },
  detailHeaderActions: [
    {
      id: 'open-in-notion',
      label: 'Open in Notion',
      kind: 'external-link' as const,
      provider: 'notion',
      slot: 'open',
      href: 'https://app.notion.com/0123456789abcdef0123456789abcdef',
      onTrigger: vi.fn(async () => {}),
    },
  ] as any[],
  updateSelectedConversationUrl: vi.fn(async () => {}),
};

vi.mock('../../src/ui/shared/ChatMessageBubble', () => ({
  ChatMessageBubble: ({ markdown }: { markdown?: string }) => createElement('div', null, String(markdown || 'message')),
}));

vi.mock('../../src/ui/conversations/ArticleCommentsSection', () => ({
  ArticleCommentsSection: () => createElement('div', null, 'comments-section'),
}));

vi.mock('../../src/services/shared/storage', () => ({
  storageGet: vi.fn(async () => ({ in_app_shortcuts_v3: shortcutFixture.bindings })),
  storageOnChanged: () => () => {},
  storageSet: vi.fn(async () => undefined),
}));

vi.mock('../../src/ui/i18n', () => ({
  t: (key: string) => {
    const labels: Record<string, string> = {
      conversationDetailAria: 'Conversation detail',
      detailTitle: 'Detail',
      selectConversationHint: 'Select a conversation',
      loadingDots: 'Loading...',
      noMessages: 'No messages',
      selectAConversation: 'Select a conversation',
      backButton: 'Back',
      detailHeaderCopyLinkMenuLabel: 'Copy link',
      detailHeaderCopyLinkMenuAria: 'Copy destinations',
      copied: 'Copied',
      messageRoleFallback: 'message',
      openCommentsSidebar: 'Comment',
      closeCommentsSidebar: 'Collapse comments sidebar',
      readerToolbarAria: 'Reader tools',
      saveButton: 'Save',
      cancelButton: 'Cancel',
      detailTextCountLabel: 'Words',
      detailImageCountLabel: 'Images',
      videoDescriptionLabel: 'Description',
      videoChaptersLabel: 'Chapters',
    };
    return labels[key] || key;
  },
  formatConversationTitle: (value?: string) => String(value || 'Untitled'),
}));

vi.mock('../../src/viewmodels/conversations/conversations-context', () => ({
  useConversationsApp: () => currentState,
}));

import { ConversationDetailPane } from '../../src/ui/conversations/ConversationDetailPane';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.com/',
    pretendToBeVisual: true,
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage });
  Object.defineProperty(globalThis, 'getSelection', {
    configurable: true,
    value: dom.window.getSelection.bind(dom.window),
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
  // Keep the JSDOM globals around: React may schedule async work that still
  // references `window` after the test has completed. The next `setupDom()`
  // call will overwrite them.
}

function mockSelectionRange(textNode: Text, start: number, end: number): () => void {
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);

  const quote = String(textNode.textContent || '').slice(start, end);
  const selectionMock = {
    rangeCount: 1,
    anchorNode: textNode,
    focusNode: textNode,
    toString: () => quote,
    getRangeAt: () => range,
    removeAllRanges: () => {},
    addRange: () => {},
  } as any;

  const spy = vi.spyOn(globalThis, 'getSelection').mockImplementation(() => selectionMock as Selection);
  return () => spy.mockRestore();
}

function findTextNodeContaining(root: ParentNode, needle: string): Text | null {
  const walker = document.createTreeWalker(root as Node, window.NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (String(node.textContent || '').includes(needle)) return node;
  }
  return null;
}

async function openMoreAndReadStatRow(selector: string): Promise<string> {
  const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
  expect(moreButton).toBeTruthy();

  await act(async () => {
    moreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });

  const row = document.querySelector(selector) as HTMLElement | null;
  expect(row).toBeTruthy();
  return String(row?.textContent || '').trim();
}

async function openMoreAndReadTextCount(): Promise<string> {
  return await openMoreAndReadStatRow('[data-detail-text-count-row="true"]');
}

describe('ConversationDetailPane header actions', () => {
  let root: ReactDOM.Root | null = null;

  beforeEach(() => {
    setupDom();
    shortcutFixture.bindings = {};
    currentState.activeId = 11;
    currentState.loadingDetail = false;
    currentState.detailError = null;
    currentState.selectedConversation = {
      id: 11,
      title: 'Conversation',
      source: 'chatgpt',
      conversationKey: 'conv-11',
      notionPageId: '01234567-89ab-cdef-0123-456789abcdef',
    } as any;
    currentState.detail = {
      conversationId: 11,
      messages: [],
    } as any;
    currentState.detailHeaderActions = [
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        provider: 'notion',
        kind: 'external-link',
        slot: 'open',
        href: 'https://app.notion.com/0123456789abcdef0123456789abcdef',
        onTrigger: vi.fn(async () => {}),
      },
    ];
    root = ReactDOM.createRoot(document.getElementById('root')!);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    cleanupDom();
  });

  it('shows loading without also rendering the empty-message state for chat and article detail', async () => {
    currentState.loadingDetail = true;
    currentState.detailError = null;
    currentState.detail = { conversationId: 11, messages: [] } as any;

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });
    expect(document.body.textContent || '').toContain('Loading...');
    expect(document.body.textContent || '').not.toContain('No messages');

    currentState.selectedConversation = {
      ...currentState.selectedConversation,
      source: 'web',
      sourceType: 'article',
      url: 'https://example.com/article',
    } as any;
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent || '').toContain('Loading...');
    expect(document.body.textContent || '').not.toContain('No messages');
  });

  it('renders two floating control islands and keeps title and URL in content metadata', async () => {
    currentState.selectedConversation = {
      id: 11,
      title: 'Chat metadata title',
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'chat-11',
      url: 'https://example.com/chat',
    } as any;
    currentState.detail = {
      conversationId: 11,
      messages: [
        {
          id: 1101,
          messageKey: 'chat-11-user-1',
          role: 'user',
          contentMarkdown: 'Outline entry',
        },
      ],
    } as any;
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        href: 'https://app.notion.com/example',
        afterTriggerLabel: 'Copied',
        onTrigger: vi.fn(async () => {}),
      },
    ];

    await act(async () => {
      root!.render(
        createElement(ConversationDetailPane, {
          onBack: vi.fn(),
        }),
      );
    });

    const detail = document.querySelector('[aria-label="Conversation detail"]') as HTMLElement | null;
    expect(detail).toBeTruthy();
    expect(Array.from(detail!.children).some((child) => child.tagName === 'HEADER')).toBe(false);

    const floatingLayer = detail!.querySelector('[data-detail-floating-layer="true"]') as HTMLElement | null;
    const navIsland = detail!.querySelector('[data-detail-nav-island="true"]') as HTMLElement | null;
    const actionsIsland = detail!.querySelector('[data-detail-actions-island="true"]') as HTMLElement | null;
    const metadata = detail!.querySelector('[data-detail-metadata="true"]') as HTMLElement | null;
    const outlineAnchor = detail!.querySelector('[data-detail-outline-anchor="true"]') as HTMLElement | null;
    const chatOutline = detail!.querySelector('[data-chat-outline-root]') as HTMLElement | null;

    expect(floatingLayer).toBeTruthy();
    expect(floatingLayer?.className || '').toContain('tw-sticky');
    expect(floatingLayer?.className || '').toContain('tw-pointer-events-none');
    expect(navIsland).toBeTruthy();
    expect(actionsIsland).toBeTruthy();
    expect(navIsland?.className || '').toContain('tw-pointer-events-auto');
    expect(actionsIsland?.className || '').toContain('tw-pointer-events-auto');

    expect(metadata).toBeTruthy();
    expect(outlineAnchor).toBeTruthy();
    expect(outlineAnchor?.className || '').toContain('tw-sticky');
    expect(outlineAnchor?.className || '').toContain('tw-top-14');
    expect(outlineAnchor?.className || '').toContain('tw-h-0');
    expect(outlineAnchor?.className || '').toContain('tw-pointer-events-none');
    expect(chatOutline).toBeTruthy();
    expect(chatOutline?.className || '').toContain('tw-pointer-events-auto');
    expect(Boolean(metadata!.compareDocumentPosition(outlineAnchor!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const pageTitle = metadata?.querySelector('h2') as HTMLElement | null;
    expect(pageTitle?.textContent).toBe('Chat metadata title');
    expect(pageTitle?.className || '').toContain('tw-text-[36px]');
    expect(metadata?.querySelector('[aria-label="Edit URL"]')?.textContent).toBe('https://example.com/chat');
    expect(navIsland?.textContent || '').not.toContain('Chat metadata title');
    expect(actionsIsland?.textContent || '').not.toContain('Chat metadata title');
  });

  it('moves Open in Notion into the More menu when the action is available', async () => {
    currentState.detailHeaderActions = [
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        kind: 'external-link',
        provider: 'notion',
        slot: 'open',
        href: 'https://app.notion.com/0123456789abcdef0123456789abcdef',
        onTrigger: vi.fn(async () => {}),
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(document.querySelector('[aria-label="Open in Notion"]')).toBeFalsy();
    const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreButton).toBeTruthy();
    await act(async () => {
      moreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector('[aria-label="Open in Notion"]')).toBeTruthy();
  });

  it('renders a separate single-provider Copy action without replacing Open in', async () => {
    const openTrigger = vi.fn(async () => {});
    const copyTrigger = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        kind: 'external-link',
        provider: 'notion',
        slot: 'open',
        href: 'https://app.notion.com/example',
        onTrigger: openTrigger,
      },
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        href: 'https://app.notion.com/example',
        afterTriggerLabel: 'Copied',
        onTrigger: copyTrigger,
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    const openButton = document.querySelector('[aria-label="Open in Notion"]') as HTMLButtonElement | null;
    const copyButton = document.querySelector('[aria-label="Copy Notion link"]') as HTMLButtonElement | null;
    expect(openButton).toBeFalsy();
    expect(copyButton).toBeTruthy();
    expect(copyButton?.closest('.tw-order-1')).toBeTruthy();
    expect(copyButton?.querySelector('[data-provider-logo="notion"]')?.getAttribute('src')).toBe('/icons/notion.svg');
    expect(copyButton?.querySelector('.lucide-copy')).toBeFalsy();

    await act(async () => {
      copyButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(copyTrigger).toHaveBeenCalledTimes(1);
    expect(openTrigger).not.toHaveBeenCalled();
    expect(copyButton?.querySelector('[data-detail-header-copy-check="copy-notion-link"]')?.textContent).toBe('✓');
    expect(document.querySelector('[role="status"]')).toBeFalsy();
    expect(document.body.textContent || '').not.toContain('Copied Notion link');
  });

  it('executes all eight available detail shortcuts as business actions, not button clicks', async () => {
    const cases = [
      { id: 'copy-notion-link', binding: 'detail-copy-notion', key: 'N', slot: 'copy', provider: 'notion' },
      { id: 'copy-feishu-link', binding: 'detail-copy-feishu', key: 'F', slot: 'copy', provider: 'feishu' },
      { id: 'copy-github-link', binding: 'detail-copy-github', key: 'G', slot: 'copy', provider: 'github' },
      { id: 'open-original', binding: 'detail-open-original', key: 'O', slot: 'tools', provider: 'source' },
      { id: 'open-in-notion', binding: 'detail-open-notion', key: 'P', slot: 'open', provider: 'notion' },
      { id: 'open-in-obsidian', binding: 'detail-open-obsidian', key: 'B', slot: 'open', provider: 'obsidian' },
      { id: 'open-in-feishu', binding: 'detail-open-feishu', key: 'Q', slot: 'open', provider: 'feishu' },
      { id: 'open-in-github', binding: 'detail-open-github', key: 'H', slot: 'open', provider: 'github' },
    ] as const;
    shortcutFixture.bindings = Object.fromEntries(cases.map(({ binding, key }) => [binding, 'Alt+Shift+' + key]));
    const calls = new Map(cases.map(({ id }) => [id, vi.fn(async () => {})]));
    currentState.detailHeaderActions = cases.map(({ id, slot, provider }) => ({
      id,
      label: id,
      provider,
      slot,
      kind: slot === 'copy' ? 'copy-text' : 'external-link',
      onTrigger: calls.get(id)!,
    }));
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });
    const click = vi.fn();
    document.addEventListener('click', click);
    for (const { id, key } of cases) {
      const event = new window.KeyboardEvent('keydown', {
        key: key.toLowerCase(),
        code: 'Key' + key,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        document.dispatchEvent(event);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(event.defaultPrevented, id).toBe(true);
      expect(calls.get(id), id).toHaveBeenCalledTimes(1);
    }
    expect(click).not.toHaveBeenCalled();
    document.removeEventListener('click', click);
  });

  it('ignores disabled/missing detail targets and never executes a stale conversation action', async () => {
    shortcutFixture.bindings = {
      'detail-copy-notion': 'Alt+Shift+N',
      'detail-open-obsidian': 'Alt+Shift+B',
      'detail-copy-feishu': 'Alt+Shift+F',
    };
    const notion = vi.fn(async () => {});
    const obsidian = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Notion',
        slot: 'copy',
        provider: 'notion',
        kind: 'copy-text',
        onTrigger: notion,
      },
      {
        id: 'open-in-obsidian',
        label: 'Obsidian',
        slot: 'open',
        provider: 'obsidian',
        kind: 'open-target',
        disabled: true,
        onTrigger: obsidian,
      },
    ];
    const dispatch = (letter: string) => {
      const event = new window.KeyboardEvent('keydown', {
        key: letter.toLowerCase(),
        code: 'Key' + letter,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => document.dispatchEvent(event));
      return event;
    };
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatch('B').defaultPrevented).toBe(false);
    expect(dispatch('F').defaultPrevented).toBe(false);
    expect(obsidian).not.toHaveBeenCalled();
    expect(dispatch('N').defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(notion).toHaveBeenCalledTimes(1);

    currentState.activeId = 12;
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });
    expect(dispatch('N').defaultPrevented).toBe(false);
    expect(notion).toHaveBeenCalledTimes(1);

    const nextNotion = vi.fn(async () => {});
    currentState.selectedConversation = { ...currentState.selectedConversation, id: 12 } as any;
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Notion for second item',
        slot: 'copy',
        provider: 'notion',
        kind: 'copy-text',
        onTrigger: nextNotion,
      },
    ];
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });
    expect(dispatch('N').defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(nextNotion).toHaveBeenCalledTimes(1);
    expect(notion).toHaveBeenCalledTimes(1);
  });

  it('serializes detail shortcuts, reports failure, and keeps editing focused inputs safe', async () => {
    shortcutFixture.bindings = {
      'detail-copy-notion': 'Alt+Shift+N',
      'detail-copy-feishu': 'Alt+Shift+F',
    };
    let finish!: () => void;
    const notion = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('copy failed'))
      .mockResolvedValue(undefined);
    const feishu = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Notion',
        slot: 'copy',
        provider: 'notion',
        kind: 'copy-text',
        onTrigger: notion,
      },
      {
        id: 'copy-feishu-link',
        label: 'Feishu',
        slot: 'copy',
        provider: 'feishu',
        kind: 'copy-text',
        onTrigger: feishu,
      },
    ];
    const alertSpy = vi.fn();
    Object.defineProperty(window, 'alert', { configurable: true, value: alertSpy });
    const dispatch = (key: string, target: EventTarget = document) => {
      const event = new window.KeyboardEvent('keydown', {
        key: key.toLowerCase(),
        code: 'Key' + key,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => target.dispatchEvent(event));
      return event;
    };
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatch('N').defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(notion).toHaveBeenCalledTimes(1);
    expect(dispatch('F').defaultPrevented).toBe(false);
    expect(feishu).not.toHaveBeenCalled();
    await act(async () => {
      finish();
      await Promise.resolve();
      await Promise.resolve();
    });
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    expect(dispatch('N', input).defaultPrevented).toBe(false);
    expect(notion).toHaveBeenCalledTimes(1);
    input.remove();

    expect(dispatch('N').defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(alertSpy).toHaveBeenCalledWith('copy failed');
    expect(dispatch('F').defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(feishu).toHaveBeenCalledTimes(1);
  });

  it('uses default keys for original-link copy and JSON export in More', async () => {
    shortcutFixture.bindings = { 'detail-export-markdown': 'Alt+Shift+E' };
    const copyOriginal = vi.fn(async () => {});
    const exportJson = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'copy-original-link',
        label: 'Copy original link',
        slot: 'tools',
        provider: 'source',
        kind: 'copy-text',
        onTrigger: copyOriginal,
      },
      {
        id: 'export-markdown',
        label: 'Export as Markdown',
        slot: 'tools',
        provider: 'local',
        kind: 'open-target',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'export-json',
        label: 'Export as JSON',
        slot: 'tools',
        provider: 'local',
        kind: 'open-target',
        onTrigger: exportJson,
      },
    ];

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-detail-header-primary-copy]')).toBeFalsy();
    expect(document.querySelector('[aria-label="Copy original link"]')).toBeFalsy();
    const more = document.querySelector<HTMLButtonElement>('[data-detail-header-more-trigger="true"]')!;
    expect(more).toBeTruthy();
    await act(async () => {
      more.click();
      await Promise.resolve();
    });
    const original = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Copy original link"]')!;
    const markdown = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Export as Markdown"]')!;
    const json = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Export as JSON"]')!;
    expect(original?.querySelector('.lucide-link-2')).toBeTruthy();
    expect(original?.querySelector('.lucide-copy')).toBeFalsy();
    expect(original?.querySelector('span[aria-hidden="true"]')?.className).toContain('tw-w-4');
    expect(original?.querySelector('.webclipper-menu-shortcut')?.textContent).toBe('Alt + Shift + L');
    expect(markdown?.querySelector('.lucide-file-text')).toBeTruthy();
    expect(json?.querySelector('.lucide-file-json')).toBeTruthy();
    expect(markdown?.querySelector('.webclipper-menu-shortcut')?.textContent).toBe('Alt + Shift + E');
    expect(json?.querySelector('.webclipper-menu-shortcut')?.textContent).toBe('Alt + Shift + J');
    expect(document.querySelectorAll('[role="menuitem"] .lucide-image-down')).toHaveLength(0);
    await act(async () => {
      original.click();
      await Promise.resolve();
    });
    expect(copyOriginal).toHaveBeenCalledTimes(1);
    expect(more.getAttribute('aria-expanded')).toBe('false');

    const keyEvent = new window.KeyboardEvent('keydown', {
      key: 'l',
      code: 'KeyL',
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => document.dispatchEvent(keyEvent));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(keyEvent.defaultPrevented).toBe(true);
    expect(copyOriginal).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Copied');

    const jsonShortcut = new window.KeyboardEvent('keydown', {
      key: 'j',
      code: 'KeyJ',
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => document.dispatchEvent(jsonShortcut));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(jsonShortcut.defaultPrevented).toBe(true);
    expect(exportJson).toHaveBeenCalledTimes(1);
  });

  it('keeps provider copy in the top toolbar while moving original copy to More', async () => {
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        slot: 'copy',
        provider: 'notion',
        kind: 'copy-text',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'copy-original-link',
        label: 'Copy original link',
        slot: 'tools',
        provider: 'source',
        kind: 'copy-text',
        onTrigger: vi.fn(async () => {}),
      },
    ];
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-detail-header-primary-copy][aria-label="Copy Notion link"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="Copy destinations"]')).toBeFalsy();
    const more = document.querySelector<HTMLButtonElement>('[data-detail-header-more-trigger="true"]')!;
    await act(async () => {
      more.click();
      await Promise.resolve();
    });
    expect(document.querySelector('[role="menuitem"][aria-label="Copy original link"]')).toBeTruthy();
  });

  it('shows bound keys on the right of the existing Detail More menu, without a More-trigger shortcut', async () => {
    shortcutFixture.bindings = {
      'detail-copy-notion': 'Alt+Shift+N',
      'detail-open-original': 'Alt+Shift+O',
      'detail-open-notion': 'Alt+Shift+P',
      'detail-copy-markdown': 'Alt+Shift+M',
    };
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        slot: 'copy',
        provider: 'notion',
        kind: 'copy-text',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        slot: 'open',
        provider: 'notion',
        kind: 'external-link',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'copy-full-markdown',
        label: 'Copy full Markdown',
        slot: 'tools',
        provider: 'local',
        kind: 'copy-text',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'open-original',
        label: 'Open original',
        slot: 'tools',
        provider: 'source',
        kind: 'external-link',
        onTrigger: vi.fn(async () => {}),
      },
    ];
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-detail-header-primary-copy]')?.getAttribute('data-tooltip-content')).toContain(
      'Alt + Shift + N',
    );
    const more = document.querySelector<HTMLButtonElement>('[data-detail-header-more-trigger="true"]')!;
    expect(more.getAttribute('data-tooltip-content')).toBe('moreButton');
    await act(async () => {
      more.click();
      await Promise.resolve();
    });
    const entries = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    const value = (label: string) => entries.find((el) => el.textContent?.includes(label));
    expect(value('Open in Notion')?.querySelector('.webclipper-menu-shortcut')?.textContent).toBe('Alt + Shift + P');
    expect(value('Copy full Markdown')?.querySelector('.webclipper-menu-shortcut')?.textContent).toBe(
      'Alt + Shift + M',
    );
    expect(value('Open original')?.querySelector('.webclipper-menu-shortcut')?.textContent).toBe('Alt + Shift + O');
    expect(value('Open original')?.querySelector('.webclipper-menu-shortcut')?.className).toContain('tw-ml-auto');
    expect(entries.every((item) => !item.hasAttribute('data-tooltip-content'))).toBe(true);
  });

  it('keeps existing copy and More controls but removes their retired shortcut hints', async () => {
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'open-original',
        label: 'Open original',
        kind: 'external-link',
        provider: 'source',
        slot: 'tools',
        onTrigger: vi.fn(async () => {}),
      },
    ];

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
      await Promise.resolve();
    });

    const copy = document.querySelector('[data-detail-header-primary-copy="true"]');
    expect(copy?.getAttribute('data-tooltip-content')).toBe('Copy Notion link');
    const more = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement;
    expect(more?.getAttribute('data-tooltip-content')).toBe('moreButton');

    await act(async () => {
      more.click();
      await Promise.resolve();
    });
    const original = Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Open original'),
    );
    expect(original?.getAttribute('data-tooltip-content')).toBeNull();
  });

  it('renders one Copy dropdown for multiple providers and routes each item correctly', async () => {
    const notionCopy = vi.fn(async () => {});
    const feishuCopy = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        kind: 'external-link',
        provider: 'notion',
        slot: 'open',
        href: 'https://app.notion.com/example',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        href: 'https://app.notion.com/example',
        afterTriggerLabel: 'Copied',
        onTrigger: notionCopy,
      },
      {
        id: 'copy-feishu-link',
        label: 'Copy Feishu link',
        kind: 'copy-text',
        provider: 'feishu',
        slot: 'copy',
        href: 'https://www.feishu.cn/docx/example',
        afterTriggerLabel: 'Copied',
        onTrigger: feishuCopy,
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    const trigger = document.querySelector('[aria-label="Copy destinations"]') as HTMLButtonElement | null;
    const primaryButton = document.querySelector('[aria-label="Copy Notion link"]') as HTMLButtonElement | null;
    expect(trigger).toBeTruthy();
    expect(primaryButton).toBeTruthy();
    expect(trigger?.getAttribute('data-tooltip-content')).toBe('Copy link');
    expect(primaryButton?.getAttribute('data-tooltip-content')).toContain('Copy Notion link');
    expect(document.querySelectorAll('[aria-label="Copy destinations"][aria-haspopup="menu"]')).toHaveLength(1);
    expect(trigger?.closest('.tw-order-1')).toBeTruthy();

    await act(async () => {
      trigger!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const menu = document.querySelector('[role="menu"][aria-label="Copy destinations"]') as HTMLElement | null;
    expect(menu).toBeTruthy();
    const items = Array.from(menu!.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    expect(items.map((item) => item.textContent)).toEqual(['Copy Notion link', 'Copy Feishu link']);
    expect(primaryButton?.querySelector('[data-provider-logo="notion"]')?.getAttribute('src')).toBe(
      '/icons/notion.svg',
    );
    expect(trigger?.textContent).toContain('▾');
    expect(items[0]?.querySelector('[data-provider-logo="notion"]')?.getAttribute('src')).toBe('/icons/notion.svg');
    expect(items[1]?.querySelector('[data-provider-logo="feishu"]')?.getAttribute('src')).toBe('/icons/feishu.svg');

    await act(async () => {
      items[1]!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(feishuCopy).toHaveBeenCalledTimes(1);
    expect(notionCopy).not.toHaveBeenCalled();

    await act(async () => {
      trigger!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const reopenedItems = Array.from(
      document.querySelectorAll('[role="menu"][aria-label="Copy destinations"] [role="menuitem"]'),
    ) as HTMLButtonElement[];
    await act(async () => {
      reopenedItems[0]!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(notionCopy).toHaveBeenCalledTimes(1);
    expect(feishuCopy).toHaveBeenCalledTimes(1);
  });

  it('reports a failed Copy action without showing stale success feedback', async () => {
    const alertSpy = vi.fn();
    Object.defineProperty(globalThis.window, 'alert', { configurable: true, value: alertSpy });
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        afterTriggerLabel: 'Copied',
        onTrigger: vi.fn(async () => {
          throw new Error('copy failed');
        }),
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });
    const copyButton = document.querySelector('[aria-label="Copy Notion link"]') as HTMLButtonElement;
    await act(async () => {
      copyButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(alertSpy).toHaveBeenCalledWith('copy failed');
    expect(document.querySelector('[role="status"]')).toBeFalsy();
  });

  it('clears copy success feedback when the same copy action id points to a new href', async () => {
    const firstTrigger = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        href: 'https://app.notion.com/old-target',
        afterTriggerLabel: 'Copied',
        onTrigger: firstTrigger,
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });
    const firstButton = document.querySelector('[aria-label="Copy Notion link"]') as HTMLButtonElement;
    await act(async () => {
      firstButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(firstTrigger).toHaveBeenCalledTimes(1);
    expect(firstButton.querySelector('[data-detail-header-copy-check="copy-notion-link"]')?.textContent).toBe('✓');

    const nextTrigger = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text',
        provider: 'notion',
        slot: 'copy',
        href: 'https://app.notion.com/new-target',
        afterTriggerLabel: 'Copied',
        onTrigger: nextTrigger,
      },
    ];
    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(document.querySelector('[data-detail-header-copy-check="copy-notion-link"]')).toBeFalsy();
    expect(document.querySelector('[role="status"]')).toBeFalsy();
    const nextButton = document.querySelector('[aria-label="Copy Notion link"]') as HTMLButtonElement;
    await act(async () => {
      nextButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(nextTrigger).toHaveBeenCalledTimes(1);
    expect(firstTrigger).toHaveBeenCalledTimes(1);
  });

  it('hides the Copy header entry when no copy actions are available', async () => {
    currentState.detailHeaderActions = [
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        kind: 'external-link',
        provider: 'notion',
        slot: 'open',
        href: 'https://app.notion.com/example',
        onTrigger: vi.fn(async () => {}),
      },
    ];

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
    });
    expect(document.querySelector('[aria-label="Open in Notion"]')).toBeFalsy();
    expect(document.querySelector('[data-detail-header-more-trigger="true"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="Copy destinations"]')).toBeFalsy();
    expect(document.querySelector('[aria-label="Copy Notion link"]')).toBeFalsy();
  });

  it('clears copy success feedback when the copy action set or selected conversation changes', async () => {
    vi.useFakeTimers();
    try {
      const copyNotion = {
        id: 'copy-notion-link',
        label: 'Copy Notion link',
        kind: 'copy-text' as const,
        provider: 'notion',
        slot: 'copy',
        afterTriggerLabel: 'Copied',
        onTrigger: vi.fn(async () => {}),
      };
      currentState.detailHeaderActions = [copyNotion];

      act(() => {
        root!.render(createElement(ConversationDetailPane));
      });
      let button = document.querySelector('[aria-label="Copy Notion link"]') as HTMLButtonElement;
      await act(async () => {
        button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(button.querySelector('[data-detail-header-copy-check="copy-notion-link"]')?.textContent).toBe('✓');

      currentState.detailHeaderActions = [
        copyNotion,
        {
          id: 'copy-feishu-link',
          label: 'Copy Feishu link',
          kind: 'copy-text',
          provider: 'feishu',
          slot: 'copy',
          afterTriggerLabel: 'Copied',
          onTrigger: vi.fn(async () => {}),
        },
      ];
      act(() => {
        root!.render(createElement(ConversationDetailPane));
      });
      expect(document.querySelector('[data-detail-header-copy-check]')).toBeFalsy();
      expect(document.querySelector('[role="status"]')).toBeFalsy();

      const multiTrigger = document.querySelector('[aria-label="Copy destinations"]') as HTMLButtonElement;
      await act(async () => {
        multiTrigger.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      const notionItem = Array.from(
        document.querySelectorAll('[role="menu"][aria-label="Copy destinations"] [role="menuitem"]'),
      ).find((item) => item.textContent === 'Copy Notion link') as HTMLButtonElement;
      await act(async () => {
        notionItem.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(document.querySelector('[data-detail-header-copy-check="copy-notion-link"]')?.textContent).toBe('✓');

      currentState.activeId = 12;
      currentState.selectedConversation = {
        ...currentState.selectedConversation,
        id: 12,
        conversationKey: 'conv-12',
      } as any;
      currentState.detail = { conversationId: 12, messages: [] } as any;
      act(() => {
        root!.render(createElement(ConversationDetailPane));
      });
      expect(document.querySelector('[data-detail-header-copy-check]')).toBeFalsy();
      expect(document.querySelector('[role="status"]')).toBeFalsy();
    } finally {
      vi.useRealTimers();
      currentState.activeId = 11;
    }
  });

  it('hides the app detail action area when no header actions are available', async () => {
    currentState.detailHeaderActions = [];

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(document.querySelector('[aria-label="Open in Notion"]')).toBeFalsy();
  });

  it('renders Video description and chapters while keeping the canonical source URL read-only', async () => {
    const updateSelectedConversationUrl = vi.fn(async () => {});
    currentState.activeId = 21;
    currentState.selectedConversation = {
      id: 21,
      title: 'Video',
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video-21',
      url: 'https://www.bilibili.com/video/BV1FwY4zkEef/',
      videoDescription: 'Line one\nLine two',
    } as any;
    currentState.detail = {
      conversationId: 21,
      messages: [
        {
          id: 2101,
          conversationId: 21,
          messageKey: 'video_transcript',
          role: 'transcript',
          contentMarkdown: '[00:01.234] transcript',
          videoChapters: [
            { title: 'Intro', startSeconds: 0, endSeconds: 30 },
            { title: 'Main', startSeconds: 30, endSeconds: null },
          ],
        },
      ],
    } as any;
    currentState.updateSelectedConversationUrl = updateSelectedConversationUrl;

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });

    const sourceUrl = document.querySelector('[data-video-source-url="true"]') as HTMLElement | null;
    expect(sourceUrl?.textContent).toBe('https://www.bilibili.com/video/BV1FwY4zkEef/');
    expect(document.querySelector('[aria-label="Edit URL"]')).toBeNull();
    expect(document.querySelector('input[inputmode="url"]')).toBeNull();
    expect(document.querySelector('[data-video-description="true"]')?.textContent).toContain('Line one');
    expect(document.querySelector('[data-video-description="true"]')?.textContent).toContain('Line two');
    expect(document.querySelector('[data-video-chapters="true"]')?.textContent).toContain('[00:00 → 00:30] Intro');
    expect(document.querySelector('[data-video-chapters="true"]')?.textContent).toContain('[00:30] Main');
    act(() => {
      sourceUrl?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('input[inputmode="url"]')).toBeNull();
    expect(updateSelectedConversationUrl).not.toHaveBeenCalled();

    currentState.selectedConversation = { ...currentState.selectedConversation, videoDescription: '' } as any;
    currentState.detail = {
      conversationId: 21,
      messages: [
        {
          id: 2101,
          conversationId: 21,
          messageKey: 'video_transcript',
          role: 'transcript',
          contentMarkdown: '[00:01.234] transcript',
          videoChapters: [],
        },
      ],
    } as any;
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-video-description="true"]')).toBeNull();
    expect(document.querySelector('[data-video-chapters="true"]')).toBeNull();
  });

  it('saves and cancels URL edits with compact explicit controls', async () => {
    const updateSelectedConversationUrl = vi.fn(async () => {});
    currentState.selectedConversation = {
      id: 11,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-11',
      url: 'https://example.com/article',
    } as any;
    currentState.updateSelectedConversationUrl = updateSelectedConversationUrl;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    const editButton = document.querySelector('[aria-label="Edit URL"]') as HTMLButtonElement | null;
    expect(editButton).toBeTruthy();
    expect(editButton?.className || '').not.toContain('focus-visible:tw-outline-none');
    expect(editButton?.className || '').toContain('focus-visible:tw-outline-[var(--focus-ring)]');

    act(() => {
      editButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });

    let input = document.querySelector('input[inputmode="url"]') as HTMLInputElement | null;
    expect(input).toBeTruthy();
    expect(input?.className).toContain('tw-w-56');

    const saveButton = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Save');
    const cancelButton = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel',
    );
    expect(saveButton).toBeTruthy();
    expect(cancelButton).toBeTruthy();

    act(() => {
      cancelButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('input[inputmode="url"]')).toBeFalsy();
    expect(updateSelectedConversationUrl).not.toHaveBeenCalled();

    const editButtonAfterCancel = document.querySelector('[aria-label="Edit URL"]') as HTMLButtonElement | null;
    expect(editButtonAfterCancel).toBeTruthy();
    act(() => {
      editButtonAfterCancel!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    input = document.querySelector('input[inputmode="url"]') as HTMLInputElement | null;
    expect(input).toBeTruthy();
    const saveButtonAfterCancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save',
    );
    expect(saveButtonAfterCancel).toBeTruthy();

    await act(async () => {
      saveButtonAfterCancel!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(updateSelectedConversationUrl).toHaveBeenCalledWith('https://example.com/article');
    expect(document.querySelector('input[inputmode="url"]')).toBeFalsy();
  });

  it('handles URL edit Enter and Escape without relying on pointer controls', async () => {
    const updateSelectedConversationUrl = vi.fn(async () => {});
    currentState.selectedConversation = {
      id: 11,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-11',
      url: 'https://example.com/article',
    } as any;
    currentState.updateSelectedConversationUrl = updateSelectedConversationUrl;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    const openEditor = () => {
      const editButton = document.querySelector('[aria-label="Edit URL"]') as HTMLButtonElement | null;
      expect(editButton).toBeTruthy();
      act(() => {
        editButton!.click();
      });
      const input = document.querySelector('input[inputmode="url"]') as HTMLInputElement | null;
      expect(input).toBeTruthy();
      (input as any).attachEvent = () => {};
      (input as any).detachEvent = () => {};
      input!.focus();
      return input!;
    };

    let input = openEditor();
    const escape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      input.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(document.querySelector('input[inputmode="url"]')).toBeFalsy();
    expect(updateSelectedConversationUrl).not.toHaveBeenCalled();

    input = openEditor();
    const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => {
      input.dispatchEvent(enter);
      await Promise.resolve();
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(updateSelectedConversationUrl).toHaveBeenCalledWith('https://example.com/article');
    expect(document.querySelector('input[inputmode="url"]')).toBeFalsy();
  });

  it('shows multiple Open in destinations in the More menu', async () => {
    currentState.detailHeaderActions = [
      {
        id: 'open-in-notion',
        label: 'Open in Notion',
        provider: 'notion',
        kind: 'external-link',
        slot: 'open',
        href: 'https://app.notion.com/0123456789abcdef0123456789abcdef',
        onTrigger: vi.fn(async () => {}),
      },
      {
        id: 'open-in-obsidian',
        label: 'Open in Obsidian',
        provider: 'obsidian',
        kind: 'open-target',
        slot: 'open',
        onTrigger: vi.fn(async () => {}),
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(document.querySelector('[aria-label="Open destinations"]')).toBeFalsy();
    const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreButton).toBeTruthy();
    await act(async () => {
      moreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector('[aria-label="Open in Notion"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="Open in Obsidian"]')).toBeTruthy();
  });

  it('shows Cache images for article detail when tools action is provided', async () => {
    const onTrigger = vi.fn(async () => {});
    currentState.selectedConversation = {
      id: 11,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-11',
      url: 'https://example.com/article',
    } as any;
    currentState.detail = {
      conversationId: 11,
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          contentMarkdown: 'One two three.',
        },
      ],
    } as any;
    currentState.detailHeaderActions = [
      {
        id: 'cache-images',
        label: 'Cache images',
        provider: 'local',
        kind: 'open-target',
        slot: 'tools',
        onTrigger,
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreButton).toBeTruthy();

    await act(async () => {
      moreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const cacheButton = document.querySelector('[aria-label="Cache images"]') as HTMLButtonElement | null;
    expect(cacheButton).toBeTruthy();
    const moreMenu = document.querySelector('[role="menu"][aria-label="moreButton"]') as HTMLElement | null;
    expect(moreMenu).toBeTruthy();
    expect(moreMenu?.className || '').toContain('tw-w-[260px]');
    const textCountRow = document.querySelector('[data-detail-text-count-row="true"]') as HTMLElement | null;
    const imageCountRow = document.querySelector('[data-detail-image-count-row="true"]') as HTMLElement | null;
    expect(textCountRow).toBeTruthy();
    expect(imageCountRow?.textContent).toBe('Images 0');
    expect(document.querySelector('[data-detail-storage]')).toBeNull();
    expect(textCountRow?.getAttribute('data-tooltip-id')).toBeNull();
    expect(imageCountRow?.getAttribute('data-tooltip-id')).toBeNull();

    await act(async () => {
      cacheButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it('shows exact Chat text count and refreshes it after switching conversations', async () => {
    currentState.detailHeaderActions = [];
    currentState.selectedConversation = {
      id: 21,
      title: 'Chat one',
      source: 'chatgpt',
      conversationKey: 'chat-21',
    } as any;
    currentState.activeId = 21;
    currentState.detail = {
      conversationId: 21,
      messages: [
        {
          id: 2101,
          conversationId: 21,
          messageKey: 'chat-21-user',
          role: 'user',
          contentMarkdown: '这是一个测试。 Hello world',
        },
      ],
    } as any;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(await openMoreAndReadTextCount()).toBe('Words 8');

    await act(async () => {
      currentState.activeId = 22;
      currentState.selectedConversation = {
        id: 22,
        title: 'Chat two',
        source: 'chatgpt',
        conversationKey: 'chat-22',
      } as any;
      currentState.detail = {
        conversationId: 22,
        messages: [
          {
            id: 2201,
            conversationId: 22,
            messageKey: 'chat-22-user',
            role: 'user',
            contentMarkdown: 'ChatGPT-5.6 works',
          },
        ],
      } as any;
      root!.render(createElement(ConversationDetailPane));
      await Promise.resolve();
    });

    expect(document.querySelector('[data-detail-text-count-row="true"]')).toBeFalsy();
    expect(await openMoreAndReadTextCount()).toBe('Words 2');
  });

  it('does not show storage controls for remote-only images while keeping the image count', async () => {
    currentState.detailHeaderActions = [];
    currentState.activeId = 30;
    currentState.selectedConversation = {
      id: 30,
      title: 'Remote article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-30',
    } as any;
    currentState.detail = {
      conversationId: 30,
      messages: [
        {
          id: 3001,
          conversationId: 30,
          messageKey: 'article_body',
          role: 'article',
          contentMarkdown: '![在线](https://example.com/image.png)\n![临时](chatgpt-file://file_abc123)',
        },
      ],
    } as any;
    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
    });
    expect(await openMoreAndReadStatRow('[data-detail-image-count-row="true"]')).toBe('Images 2');
    expect(document.querySelector('[data-detail-storage]')).toBeNull();
    expect(document.querySelector('[data-detail-stats]')?.textContent).not.toContain('Local refs');
  });

  it('shows one human-readable image count without technical reference types', async () => {
    currentState.detailHeaderActions = [];
    currentState.selectedConversation = {
      id: 31,
      title: 'Image article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-31',
      url: 'https://example.com/article',
    } as any;
    currentState.activeId = 31;
    currentState.detail = {
      conversationId: 31,
      messages: [
        {
          id: 3101,
          conversationId: 31,
          messageKey: 'article_body',
          role: 'article',
          contentMarkdown:
            '![本地](syncnos-asset://31)\n![远程](https://example.com/image.png)\n![ChatGPT](chatgpt-file://file_abc123)',
        },
      ],
    } as any;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(await openMoreAndReadTextCount()).toBe('Words 0');

    await act(async () => {
      const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement;
      moreButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(await openMoreAndReadStatRow('[data-detail-image-count-row="true"]')).toBe('Images 3');
  });

  it('counts the saved Video transcript Markdown on demand', async () => {
    currentState.detailHeaderActions = [];
    currentState.selectedConversation = {
      id: 41,
      title: 'Video transcript',
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video-41',
      url: 'https://example.com/video',
    } as any;
    currentState.activeId = 41;
    currentState.detail = {
      conversationId: 41,
      messages: [
        {
          id: 4101,
          conversationId: 41,
          messageKey: 'video_transcript',
          role: 'transcript',
          contentMarkdown: '[00:01.234 → 00:03.456] 你好 world',
        },
      ],
    } as any;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(await openMoreAndReadTextCount()).toBe('Words 3');
  });

  it('uses semantic Markdown for detail messages', async () => {
    currentState.detailHeaderActions = [];
    currentState.selectedConversation = {
      id: 51,
      title: 'Legacy article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-51',
      url: 'https://example.com/legacy',
    } as any;
    currentState.activeId = 51;
    currentState.detail = {
      conversationId: 51,
      messages: [
        {
          id: 5101,
          conversationId: 51,
          messageKey: 'legacy-body',
          role: 'article',
          contentMarkdown: '**测试** [OpenAI](https://openai.com) ![图片说明](https://example.com/a.png)',
        },
      ],
    } as any;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(await openMoreAndReadTextCount()).toBe('Words 3');
  });

  it('renders multiple More tool actions as first-level menu items and closes after trigger', async () => {
    const cacheTrigger = vi.fn(async () => {});
    const copyTrigger = vi.fn(async () => {});
    const openTrigger = vi.fn(async () => {});
    currentState.detailHeaderActions = [
      {
        id: 'cache-images',
        label: 'Cache images',
        provider: 'local',
        kind: 'open-target',
        slot: 'tools',
        onTrigger: cacheTrigger,
      },
      {
        id: 'copy-full-markdown',
        label: 'Copy full Markdown',
        provider: 'local',
        kind: 'copy-text',
        slot: 'tools',
        onTrigger: copyTrigger,
      },
      {
        id: 'open-original',
        label: 'Open original',
        provider: 'source',
        kind: 'external-link',
        slot: 'tools',
        disabled: true,
        onTrigger: openTrigger,
      },
    ];

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreButton).toBeTruthy();
    await act(async () => {
      moreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const moreMenu = document.querySelector('[role="menu"][aria-label="moreButton"]') as HTMLElement | null;
    expect(moreMenu).toBeTruthy();
    const items = Array.from(moreMenu!.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    expect(items.map((item) => String(item.textContent || '').trim())).toEqual([
      'Cache images',
      'Copy full Markdown',
      'Open original',
    ]);
    expect(moreMenu!.querySelector('[aria-haspopup="menu"]')).toBeFalsy();
    expect(items[2]?.disabled).toBe(true);

    await act(async () => {
      items[1]!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(copyTrigger).toHaveBeenCalledTimes(1);
    expect(cacheTrigger).not.toHaveBeenCalled();
    expect(openTrigger).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"][aria-label="moreButton"]')?.hasAttribute('hidden')).toBe(true);
  });

  it('shows a comments sidebar toggle in article detail mode', async () => {
    shortcutFixture.bindings = { 'detail-comments': 'Alt+Shift+C' };
    currentState.selectedConversation = {
      id: 11,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-11',
      url: 'https://example.com/article',
    } as any;
    currentState.detailHeaderActions = [];

    const onTriggerCommentsSidebar = vi.fn();

    act(() => {
      root!.render(createElement(ConversationDetailPane, { onTriggerCommentsSidebar, commentsSidebarOpen: false }));
    });

    await act(async () => {
      await Promise.resolve();
    });

    const openBtn = document.querySelector('[aria-label="Comment"]') as HTMLButtonElement | null;
    expect(openBtn).toBeTruthy();
    expect(openBtn?.className || '').toContain('tw-order-2');
    const moreBtn = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreBtn).toBeTruthy();
    expect(moreBtn?.closest('.tw-order-3')).toBeTruthy();

    act(() => {
      openBtn!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });

    expect(onTriggerCommentsSidebar).toHaveBeenCalledTimes(1);
    expect(onTriggerCommentsSidebar).toHaveBeenCalledWith();

    const pressShortcut = () => {
      const event = new window.KeyboardEvent('keydown', {
        key: 'c',
        code: 'KeyC',
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => document.dispatchEvent(event));
      return event;
    };
    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(onTriggerCommentsSidebar).toHaveBeenCalledTimes(2);

    act(() => {
      root!.render(createElement(ConversationDetailPane, { onTriggerCommentsSidebar, commentsSidebarOpen: true }));
    });

    const pressedBtn = document.querySelector('[aria-label="Collapse comments sidebar"][aria-pressed="true"]');
    expect(pressedBtn).toBeTruthy();
    expect(pressedBtn?.getAttribute('data-tooltip-shortcut')).toBe('Alt + Shift + C');
    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(onTriggerCommentsSidebar).toHaveBeenCalledTimes(3);
  });

  it('does not pass selected message text or locator when opening comments sidebar', async () => {
    currentState.selectedConversation = {
      id: 13,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-13',
      url: 'https://example.com/article-13',
    } as any;
    currentState.detail = {
      conversationId: 13,
      messages: [{ id: 'm-1', role: 'assistant', contentMarkdown: 'Alpha beta gamma' }],
    } as any;
    currentState.detailHeaderActions = [];

    const onTriggerCommentsSidebar = vi.fn();

    act(() => {
      root!.render(createElement(ConversationDetailPane, { onTriggerCommentsSidebar, commentsSidebarOpen: false }));
    });

    await act(async () => {
      await Promise.resolve();
    });

    const textNode = findTextNodeContaining(document.body, 'Alpha beta gamma');
    expect(textNode).toBeTruthy();

    const full = String(textNode?.textContent || '');
    const start = full.indexOf('beta');
    expect(start).toBeGreaterThanOrEqual(0);
    const restoreSelection = mockSelectionRange(textNode!, start, start + 'beta'.length);

    const openBtn = document.querySelector('[aria-label="Comment"]') as HTMLButtonElement | null;
    expect(openBtn).toBeTruthy();

    act(() => {
      openBtn!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });

    expect(onTriggerCommentsSidebar).toHaveBeenCalledTimes(1);
    const firstCallArgs = onTriggerCommentsSidebar.mock.calls[0] || [];
    expect(firstCallArgs.length).toBe(0);

    restoreSelection();
  });

  it('keeps the comments toggle in the right floating island and title in content metadata', async () => {
    currentState.selectedConversation = {
      id: 12,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-12',
      url: 'https://example.com/article-12',
    } as any;
    currentState.detailHeaderActions = [];

    const onTriggerCommentsSidebar = vi.fn();

    act(() => {
      root!.render(createElement(ConversationDetailPane, { onTriggerCommentsSidebar, commentsSidebarOpen: false }));
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(document.querySelector('header')).toBeFalsy();

    const commentsBtn = document.querySelector('[aria-label="Comment"]') as HTMLButtonElement | null;
    const actionsIsland = document.querySelector('[data-detail-actions-island="true"]') as HTMLElement | null;
    const metadata = document.querySelector('[data-detail-metadata="true"]') as HTMLElement | null;
    const floatingLayer = document.querySelector('[data-detail-floating-layer="true"]') as HTMLElement | null;
    const outlineAnchor = document.querySelector('[data-detail-outline-anchor="true"]') as HTMLElement | null;
    expect(commentsBtn).toBeTruthy();
    expect(actionsIsland).toBeTruthy();
    expect(metadata).toBeTruthy();
    expect(floatingLayer).toBeTruthy();
    expect(actionsIsland?.contains(commentsBtn)).toBe(true);
    expect(metadata?.contains(commentsBtn)).toBe(false);
    expect(metadata?.querySelector('h2')?.textContent).toBe('Article');
    expect(outlineAnchor).toBeTruthy();
    expect(Boolean(metadata!.compareDocumentPosition(outlineAnchor!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(floatingLayer?.className).toContain('tw-z-40');
    expect(outlineAnchor?.className).toContain('tw-z-30');
    expect(actionsIsland?.className).toContain('tw-whitespace-nowrap');
    expect(actionsIsland?.className).not.toContain('tw-flex-wrap');
  });

  it('shows reader toolbar in More for article and video detail modes', async () => {
    currentState.detailHeaderActions = [];

    currentState.selectedConversation = {
      id: 15,
      title: 'Article',
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article-15',
      url: 'https://example.com/article-15',
    } as any;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    await act(async () => {
      await Promise.resolve();
    });

    const moreButton = document.querySelector('[data-detail-header-more-trigger="true"]') as HTMLButtonElement | null;
    expect(moreButton).toBeTruthy();

    await act(async () => {
      moreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(document.querySelector('[data-reader-header-toolbar-slot="true"]')).toBeTruthy();
    expect(document.querySelector('[data-reader-header-toolbar="true"]')).toBeTruthy();
    expect(document.querySelector('[data-reader-shell="article"]')).toBeTruthy();

    currentState.selectedConversation = {
      id: 16,
      title: 'Video',
      source: 'web',
      sourceType: 'video',
      conversationKey: 'video-16',
      url: 'https://example.com/video-16',
    } as any;

    act(() => {
      root!.render(createElement(ConversationDetailPane));
    });

    await act(async () => {
      await Promise.resolve();
    });

    const videoMoreButton = document.querySelector(
      '[data-detail-header-more-trigger="true"]',
    ) as HTMLButtonElement | null;
    expect(videoMoreButton).toBeTruthy();

    await act(async () => {
      videoMoreButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(document.querySelector('[data-reader-header-toolbar="true"]')).toBeTruthy();
  });

  it('does not show comments toggle when selected conversation is chat', async () => {
    currentState.selectedConversation = {
      id: 11,
      title: 'Chat',
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'chat-11',
      url: '',
    } as any;
    currentState.detailHeaderActions = [];

    await act(async () => {
      root!.render(createElement(ConversationDetailPane));
    });

    expect(document.querySelector('[aria-label="Comment"]')).toBeFalsy();
    expect(document.querySelector('[role="toolbar"][aria-label="Reader tools"]')).toBeFalsy();
  });

  it('does not show comments toggle when video reuses the article renderer', async () => {
    currentState.selectedConversation = {
      id: 14,
      title: 'Video',
      source: 'web',
      sourceType: 'video',
      conversationKey: 'video-14',
      url: 'https://example.com/video',
    } as any;
    currentState.detailHeaderActions = [];

    act(() => {
      root!.render(createElement(ConversationDetailPane, { onTriggerCommentsSidebar: vi.fn() }));
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(document.querySelector('[aria-label="Comment"]')).toBeFalsy();
  });
});
