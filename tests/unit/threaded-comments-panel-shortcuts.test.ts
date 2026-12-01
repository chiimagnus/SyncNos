import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('../../src/ui/i18n', () => ({
  t: (key: string) => key,
}));

import { act } from 'react';
import { getCommentSidebarPanelTestDriver, mountCommentsPanelForTest } from '../helpers/comment-sidebar-panel-driver';

function setupDom() {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://example.com/',
    pretendToBeVisual: true,
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });
  Object.defineProperty(globalThis, 'MutationObserver', { configurable: true, value: dom.window.MutationObserver });
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: dom.window.getComputedStyle.bind(dom.window),
  });

  (dom.window.HTMLElement.prototype as any).attachEvent ||= () => {};
  (dom.window.HTMLElement.prototype as any).detachEvent ||= () => {};
}

function cleanupDom() {
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  delete (globalThis as any).window;
  delete (globalThis as any).document;
  delete (globalThis as any).navigator;
  delete (globalThis as any).HTMLElement;
  delete (globalThis as any).Node;
  delete (globalThis as any).MutationObserver;
  delete (globalThis as any).getComputedStyle;
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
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

describe('Threaded comments panel shortcuts', () => {
  beforeEach(() => {
    setupDom();
  });

  afterEach(async () => {
    await flushReactScheduler();
    cleanupDom();
  });

  it('sends composer comment on Cmd+Enter', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onSave = vi.fn().mockResolvedValue(undefined);
    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).replaceActionCallbacks({ onSave });
    });

    const panel = host.querySelector('webclipper-threaded-comments-panel') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const shadow = panel!.shadowRoot!;

    const textarea = shadow.querySelector(
      '.webclipper-inpage-comments-panel__composer-textarea',
    ) as HTMLTextAreaElement | null;
    expect(textarea).toBeTruthy();
    await act(async () => {
      textarea!.focus();
    });
    textarea!.value = 'hello';
    await act(async () => {
      textarea!.dispatchEvent(new window.Event('input', { bubbles: true, cancelable: true }));
      await flushReactScheduler();

      textarea!.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushPromises();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith('hello');

    await act(async () => {
      mounted.cleanup();
    });
  });

  it('submits a long multi-line highlight-only root while rendering only a preview', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const quoteText = `first line\n${'x'.repeat(240)}`;

    const onSave = vi.fn().mockResolvedValue({ ok: true, createdRootId: 2 });
    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    const driver = getCommentSidebarPanelTestDriver(mounted.api);
    await act(async () => {
      driver.replaceActionCallbacks({ onSave });
      driver.session.setComposerAttachment({
        quoteText,
        locator: {
          v: 1,
          env: 'app',
          quote: { type: 'TextQuoteSelector', exact: quoteText },
          position: { type: 'TextPositionSelector', start: 0, end: quoteText.length },
        },
      });
      await flushReactScheduler();
    });

    const panel = host.querySelector('webclipper-threaded-comments-panel') as HTMLElement;
    const shadow = panel.shadowRoot!;
    const preview = shadow.querySelector('.webclipper-inpage-comments-panel__quote-text')?.textContent || '';
    expect(preview).toMatch(/…$/);
    expect(preview.length).toBeLessThan(quoteText.length);

    const textarea = shadow.querySelector(
      '.webclipper-inpage-comments-panel__composer-textarea',
    ) as HTMLTextAreaElement;
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushPromises();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith('');
    expect(driver.session.getSnapshot().composerAttachment.quoteText).toBe(quoteText);
    await act(async () => {
      mounted.cleanup();
    });
  });

  it('sends reply on Cmd+Enter', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onReply = vi.fn().mockResolvedValue(undefined);
    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).replaceActionCallbacks({ onReply });
      getCommentSidebarPanelTestDriver(mounted.api).replaceComments([
        { id: 1, parentId: null, createdAt: 1000, commentText: 'root' },
      ]);
    });

    const panel = host.querySelector('webclipper-threaded-comments-panel') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const shadow = panel!.shadowRoot!;
    await act(async () => {
      (shadow.querySelector('.webclipper-inpage-comments-panel__comment') as HTMLElement).click();
      await flushReactScheduler();
    });

    const textarea = shadow.querySelector(
      '.webclipper-inpage-comments-panel__reply-textarea',
    ) as HTMLTextAreaElement | null;
    expect(textarea).toBeTruthy();
    await act(async () => {
      textarea!.focus();
    });
    textarea!.value = 'reply';
    await act(async () => {
      textarea!.dispatchEvent(new window.Event('input', { bubbles: true, cancelable: true }));
      await flushReactScheduler();

      textarea!.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushPromises();
    });

    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply).toHaveBeenCalledWith(1, 'reply');

    await act(async () => {
      mounted.cleanup();
    });
  });

  it('renders replies at the root level and deletes a quoted thread through the existing two-step delete action', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onDelete = vi.fn().mockResolvedValue(undefined);
    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    const driver = getCommentSidebarPanelTestDriver(mounted.api);
    await act(async () => {
      driver.replaceActionCallbacks({ onDelete });
      driver.replaceComments([
        {
          id: 1,
          parentId: null,
          createdAt: 1000,
          quoteText: 'quoted root',
          commentText: '',
          locator: {
            v: 1,
            env: 'app',
            quote: { type: 'TextQuoteSelector', exact: 'quoted root' },
            position: { type: 'TextPositionSelector', start: 0, end: 11 },
          },
        },
        { id: 2, parentId: 1, createdAt: 1100, commentText: 'reply' },
      ]);
      await flushReactScheduler();
    });

    const shadow = (host.querySelector('webclipper-threaded-comments-panel') as HTMLElement).shadowRoot!;
    const reply = shadow.querySelector('.webclipper-inpage-comments-panel__reply') as HTMLElement;
    expect(reply).toBeTruthy();
    expect(reply.querySelector('.webclipper-inpage-comments-panel__reply-connector')).toBeNull();
    expect(reply.querySelector('.webclipper-inpage-comments-panel__avatar')?.classList.contains('is-small')).toBe(
      false,
    );

    let deleteButton = shadow.querySelector(
      '[data-thread-root-id="1"] .webclipper-inpage-comments-panel__quote-delete',
    ) as HTMLButtonElement;
    expect(deleteButton).toBeTruthy();
    expect(deleteButton.dataset.confirm).toBeUndefined();

    await act(async () => {
      deleteButton.click();
      await flushReactScheduler();
    });
    expect(onDelete).not.toHaveBeenCalled();

    deleteButton = shadow.querySelector(
      '[data-thread-root-id="1"] .webclipper-inpage-comments-panel__quote-delete',
    ) as HTMLButtonElement;
    expect(deleteButton.dataset.confirm).toBe('1');
    expect(deleteButton.getAttribute('aria-label')).toBe('Confirm delete comment note');

    await act(async () => {
      deleteButton.click();
      await flushReactScheduler();
    });
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith(1);

    await act(async () => {
      mounted.cleanup();
    });
  });

  it('preserves the root draft when the host reports a no-op save', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onSave = vi.fn().mockResolvedValue(false);
    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).replaceActionCallbacks({ onSave });
    });
    const shadow = (host.querySelector('webclipper-threaded-comments-panel') as HTMLElement).shadowRoot!;
    const textarea = shadow.querySelector(
      '.webclipper-inpage-comments-panel__composer-textarea',
    ) as HTMLTextAreaElement;
    textarea.value = 'keep root draft';
    await act(async () => {
      textarea.dispatchEvent(new window.Event('input', { bubbles: true, cancelable: true }));
      await flushReactScheduler();

      (
        shadow.querySelector(
          '.webclipper-inpage-comments-panel__reply-composer.is-root .webclipper-inpage-comments-panel__send',
        ) as HTMLButtonElement
      ).click();
      await flushReactScheduler();
    });

    expect(onSave).toHaveBeenCalledWith('keep root draft');
    expect(textarea.value).toBe('keep root draft');
    expect((shadow.querySelector('.webclipper-inpage-comments-panel__notice') as HTMLElement).textContent).toContain(
      'Comment was not saved.',
    );
    await act(async () => {
      mounted.cleanup();
    });
  });

  it('preserves the reply draft when the host reports a no-op reply', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onReply = vi.fn().mockResolvedValue(false);
    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    const driver = getCommentSidebarPanelTestDriver(mounted.api);
    await act(async () => {
      driver.replaceActionCallbacks({ onReply });
      driver.replaceComments([{ id: 1, parentId: null, createdAt: 1000, commentText: 'root' }]);
    });
    const shadow = (host.querySelector('webclipper-threaded-comments-panel') as HTMLElement).shadowRoot!;
    await act(async () => {
      (shadow.querySelector('.webclipper-inpage-comments-panel__comment') as HTMLElement).click();
      await flushReactScheduler();
    });
    const textarea = shadow.querySelector('.webclipper-inpage-comments-panel__reply-textarea') as HTMLTextAreaElement;
    textarea.value = 'keep reply draft';
    await act(async () => {
      textarea.dispatchEvent(new window.Event('input', { bubbles: true, cancelable: true }));
      await flushReactScheduler();

      (
        shadow.querySelector(
          '[data-reply-composer-root-id="1"] .webclipper-inpage-comments-panel__send',
        ) as HTMLButtonElement
      ).click();
      await flushReactScheduler();
    });

    expect(onReply).toHaveBeenCalledWith(1, 'keep reply draft');
    expect(textarea.value).toBe('keep reply draft');
    expect((shadow.querySelector('.webclipper-inpage-comments-panel__notice') as HTMLElement).textContent).toContain(
      'Reply was not saved.',
    );
    await act(async () => {
      mounted.cleanup();
    });
  });
});
