import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  connectNativeHost,
  detectNativeMessagingBrowserFamily,
  readExtensionRuntimeMetadata,
} from '@platform/native-messaging/native-port';

const originalChrome = (globalThis as any).chrome;
const originalBrowser = (globalThis as any).browser;
const originalNavigator = globalThis.navigator;

function setUserAgent(userAgent: string) {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent },
  });
}

afterEach(() => {
  (globalThis as any).chrome = originalChrome;
  (globalThis as any).browser = originalBrowser;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: originalNavigator,
  });
});

describe('Native Messaging browser metadata', () => {
  it.each([
    ['Mozilla/5.0 Chrome/152.0 Safari/537.36', 'chromium'],
    ['Mozilla/5.0 Helium/1.0 Chrome/152.0 Safari/537.36', 'chromium'],
    ['Mozilla/5.0 Firefox/145.0', 'firefox'],
    ['Mozilla/5.0 Zen/1.0 Firefox/145.0', 'firefox'],
    ['Mozilla/5.0 Version/18.6 Safari/605.1.15', 'unknown'],
  ])('classifies %s without treating Safari as Chromium', (userAgent, expected) => {
    setUserAgent(userAgent);
    expect(detectNativeMessagingBrowserFamily()).toBe(expected);
  });

  it('reads Chromium lastError synchronously during native disconnection', () => {
    let onDisconnect!: () => void;
    const lastError = vi.fn(() => ({ message: 'Specified native messaging host not found.' }));
    const port = { onDisconnect: { addListener: (listener: () => void) => (onDisconnect = listener) } };
    (globalThis as any).browser = undefined;
    (globalThis as any).chrome = {
      runtime: {
        connectNative: () => port,
        get lastError() {
          return lastError();
        },
      },
    };
    const listener = vi.fn();
    connectNativeHost('app.syncnos.cli').onDisconnect.addListener(listener);
    expect(lastError).not.toHaveBeenCalled();
    onDisconnect();
    expect(lastError).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('Specified native messaging host not found.');
  });

  it('reads Firefox Port.error on disconnection', () => {
    let onDisconnect!: () => void;
    (globalThis as any).chrome = undefined;
    (globalThis as any).browser = {
      runtime: {
        connectNative: () => ({
          error: { message: 'native application exited' },
          onDisconnect: { addListener: (listener: () => void) => (onDisconnect = listener) },
        }),
      },
    };
    const listener = vi.fn();
    connectNativeHost('app.syncnos.cli').onDisconnect.addListener(listener);
    onDisconnect();
    expect(listener).toHaveBeenCalledWith('native application exited');
  });

  it('returns extension metadata for a supported Chromium runtime', () => {
    setUserAgent('Mozilla/5.0 Chrome/152.0 Safari/537.36');
    (globalThis as any).browser = undefined;
    (globalThis as any).chrome = {
      runtime: {
        id: 'extension-id',
        connectNative() {},
        getManifest: () => ({ version: '1.2.3' }),
      },
    };
    expect(readExtensionRuntimeMetadata()).toEqual({
      runtimeId: 'extension-id',
      extensionVersion: '1.2.3',
      browserFamily: 'chromium',
    });
  });

  it('does not hide a broken runtime manifest read behind empty metadata', () => {
    setUserAgent('Mozilla/5.0 Chrome/152.0 Safari/537.36');
    (globalThis as any).browser = undefined;
    (globalThis as any).chrome = {
      runtime: {
        id: 'extension-id',
        getManifest: () => {
          throw new Error('extension context invalidated');
        },
      },
    };
    expect(() => readExtensionRuntimeMetadata()).toThrow('extension context invalidated');
  });
});
