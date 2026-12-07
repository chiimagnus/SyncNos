import { afterEach, describe, expect, it, vi } from 'vitest';
import { create, clear } from '@platform/alarms/alarms';

const originalChrome = (globalThis as any).chrome;
const originalBrowser = (globalThis as any).browser;

afterEach(() => {
  (globalThis as any).chrome = originalChrome;
  (globalThis as any).browser = originalBrowser;
});

describe('browser alarm lifecycle', () => {
  it('propagates rejected alarm creation instead of reporting success', async () => {
    (globalThis as any).browser = {
      alarms: { create: vi.fn().mockRejectedValue(new Error('alarm quota exceeded')) },
    };
    await expect(create('queue', { when: 1000 })).rejects.toThrow('alarm quota exceeded');
  });

  it('clears a Chromium alarm exactly once and reads the callback error', async () => {
    const chromeClear = vi.fn((_name, callback) => callback(false));
    const browserClear = vi.fn();
    (globalThis as any).chrome = {
      alarms: { clear: chromeClear },
      runtime: { lastError: { message: 'alarm clear failed' } },
    };
    (globalThis as any).browser = { alarms: { clear: browserClear } };
    await expect(clear('queue')).rejects.toThrow('alarm clear failed');
    expect(chromeClear).toHaveBeenCalledTimes(1);
    expect(browserClear).not.toHaveBeenCalled();
  });

  it('clears through a promise-only API once', async () => {
    const browserClear = vi.fn().mockResolvedValue(true);
    (globalThis as any).chrome = undefined;
    (globalThis as any).browser = { alarms: { clear: browserClear } };
    await expect(clear('queue')).resolves.toBe(true);
    expect(browserClear).toHaveBeenCalledTimes(1);
  });
});
