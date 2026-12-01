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

describe('Threaded comments panel focus regression', () => {
  beforeEach(() => {
    setupDom();
  });

  afterEach(async () => {
    await flushReactScheduler();
    cleanupDom();
  });

  it('focuses reply textarea after comment save even if focus briefly moves outside', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).replaceComments([]);
    });

    let nextId = 1;
    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).replaceActionCallbacks({
        onSave: async (text) => {
          const id = nextId++;
          getCommentSidebarPanelTestDriver(mounted.api).replaceComments([
            {
              id,
              parentId: null,
              createdAt: Date.now(),
              commentText: String(text),
            },
          ]);
          return { ok: true, createdRootId: id };
        },
      });
    });

    const panel = host.querySelector('webclipper-threaded-comments-panel') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const shadow = panel!.shadowRoot!;

    const composer = shadow.querySelector(
      '.webclipper-inpage-comments-panel__composer-textarea',
    ) as HTMLTextAreaElement | null;
    expect(composer).toBeTruthy();

    await act(async () => {
      composer!.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    });
    composer!.value = 'hello comment';
    await act(async () => {
      composer!.dispatchEvent(new window.Event('input', { bubbles: true }));
    });

    const send = shadow.querySelector(
      '.webclipper-inpage-comments-panel__reply-composer.is-root .webclipper-inpage-comments-panel__send',
    ) as HTMLButtonElement | null;
    expect(send).toBeTruthy();
    await act(async () => {
      send!.click();

      composer!.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
      await flushPromises();
    });

    const replyTextarea = shadow.querySelector(
      '.webclipper-inpage-comments-panel__thread .webclipper-inpage-comments-panel__reply-textarea',
    ) as HTMLTextAreaElement | null;
    expect(replyTextarea).toBeTruthy();
    expect(shadow.activeElement).toBe(replyTextarea);

    await act(async () => {
      mounted.cleanup();
    });
  });

  it('keeps the reply composer interactive while comments refresh in the background', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    const driver = getCommentSidebarPanelTestDriver(mounted.api);
    await act(async () => {
      driver.replaceComments([{ id: 1, parentId: null, createdAt: 1, commentText: 'root' }]);
      await flushReactScheduler();
    });

    const panel = host.querySelector('webclipper-threaded-comments-panel') as HTMLElement;
    const shadow = panel.shadowRoot!;
    await act(async () => {
      (shadow.querySelector('.webclipper-inpage-comments-panel__comment') as HTMLElement).click();
      await flushReactScheduler();
    });

    const replyTextarea = shadow.querySelector(
      '.webclipper-inpage-comments-panel__reply-textarea',
    ) as HTMLTextAreaElement;
    expect(replyTextarea).toBeTruthy();
    expect(shadow.activeElement).toBe(replyTextarea);

    await act(async () => {
      driver.session.updateHost({ loadStatus: 'loading' });
      await flushReactScheduler();
    });

    expect(replyTextarea.disabled).toBe(false);
    expect(shadow.activeElement).toBe(replyTextarea);

    await act(async () => {
      driver.session.updateHost({ loadStatus: 'ready' });
      mounted.cleanup();
    });
  });

  it('focuses the composer after quote text is applied', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const mounted = await mountCommentsPanelForTest(host, { surface: 'inpage' });
    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).replaceComments([]);
    });

    const panel = host.querySelector('webclipper-threaded-comments-panel') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const shadow = panel!.shadowRoot!;

    const composer = shadow.querySelector(
      '.webclipper-inpage-comments-panel__composer-textarea',
    ) as HTMLTextAreaElement | null;
    expect(composer).toBeTruthy();
    expect(shadow.activeElement).not.toBe(composer);

    await act(async () => {
      getCommentSidebarPanelTestDriver(mounted.api).updateComposerQuote('Quoted passage');
      await flushReactScheduler();
    });

    expect(shadow.activeElement).toBe(composer);

    await act(async () => {
      mounted.cleanup();
    });
  });
});
