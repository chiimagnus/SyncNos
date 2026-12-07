import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRuntimeClient } from '@platform/runtime/client';
import { sendMessage } from '@platform/runtime/runtime';

beforeEach(() => {
  // @ts-expect-error test global
  delete globalThis.browser;
  // @ts-expect-error test global
  delete globalThis.chrome;
});

afterEach(() => {
  vi.restoreAllMocks();
  // @ts-expect-error test global
  delete globalThis.browser;
  // @ts-expect-error test global
  delete globalThis.chrome;
});

describe('runtime message transport', () => {
  it('sends exactly once when both runtime APIs are exposed', async () => {
    const browserSend = vi.fn();
    const chromeSend = vi.fn((_message, callback) => callback({ ok: true }));
    (globalThis as any).browser = { runtime: { sendMessage: browserSend } };
    (globalThis as any).chrome = { runtime: { sendMessage: chromeSend } };
    await expect(sendMessage({ type: 'mutation' })).resolves.toEqual({ ok: true });
    expect(chromeSend).toHaveBeenCalledTimes(1);
    expect(browserSend).not.toHaveBeenCalled();
  });

  it('propagates transport errors without dispatching through another API', async () => {
    const browserSend = vi.fn();
    const chromeSend = vi.fn((_message, callback) => callback(undefined));
    (globalThis as any).browser = { runtime: { sendMessage: browserSend } };
    (globalThis as any).chrome = { runtime: { sendMessage: chromeSend, lastError: { message: 'connection closed' } } };
    await expect(sendMessage({ type: 'mutation' })).rejects.toThrow('connection closed');
    expect(chromeSend).toHaveBeenCalledTimes(1);
    expect(browserSend).not.toHaveBeenCalled();
  });

  it.each(['callback', 'promise'])('times out exactly once and consumes a late %s failure', async (transport) => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const browserSend = vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            finish = () => reject(new Error('late'));
          }),
      );
      const chromeSend = vi.fn((_message, callback) => {
        finish = () => {
          Object.defineProperty((globalThis as any).chrome.runtime, 'lastError', {
            get: vi.fn(() => ({ message: 'late' })),
          });
          callback(undefined);
          expect(
            Object.getOwnPropertyDescriptor((globalThis as any).chrome.runtime, 'lastError')?.get,
          ).toHaveBeenCalledTimes(1);
        };
      });
      (globalThis as any).browser = { runtime: { sendMessage: browserSend } };
      if (transport === 'callback') (globalThis as any).chrome = { runtime: { sendMessage: chromeSend } };
      const pending = sendMessage({ type: 'mutation' }, { timeoutMs: 100 });
      const rejection = expect(pending).rejects.toThrow('runtime.sendMessage timed out after 100ms');
      await vi.advanceTimersByTimeAsync(100);
      await rejection;
      finish();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(transport === 'callback' ? chromeSend : browserSend).toHaveBeenCalledTimes(1);
      expect(transport === 'callback' ? browserSend : chromeSend).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports a promise-only runtime without a second dispatch', async () => {
    const browserSend = vi.fn().mockResolvedValue({ ok: true });
    (globalThis as any).browser = { runtime: { sendMessage: browserSend } };
    await expect(sendMessage({ type: 'read' })).resolves.toEqual({ ok: true });
    expect(browserSend).toHaveBeenCalledTimes(1);
  });
});

describe('runtime client invalidation', () => {
  it('notifies current subscribers once when runtime disappears', async () => {
    // @ts-expect-error test global
    globalThis.chrome = { runtime: { id: 'ext', sendMessage: vi.fn() } };
    const client = createRuntimeClient();
    const listener = vi.fn();
    client.onInvalidated(listener);
    delete (globalThis.chrome as any).runtime.id;
    await expect(client.send('x')).rejects.toThrow('Extension context invalidated');
    await expect(client.send('x')).rejects.toThrow('Extension context invalidated');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('treats swallowed invalid getURL failure as invalidation only when getURL exists', async () => {
    const listener = vi.fn();
    // @ts-expect-error test global
    globalThis.chrome = {
      runtime: {
        id: 'ext',
        getURL: vi.fn(() => {
          throw new Error('Extension context invalidated');
        }),
      },
    };
    const client = createRuntimeClient();
    client.onInvalidated(listener);
    expect(client.getURL('icon.png')).toBe('');
    expect(listener).toHaveBeenCalledTimes(1);

    // Missing capability is not evidence that a live extension context was invalidated.
    // @ts-expect-error test global
    globalThis.chrome = { runtime: { id: 'ext' } };
    const second = createRuntimeClient();
    const secondListener = vi.fn();
    second.onInvalidated(secondListener);
    expect(second.getURL('icon.png')).toBe('');
    expect(secondListener).not.toHaveBeenCalled();
  });
});
