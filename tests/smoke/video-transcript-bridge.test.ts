import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const STORE_KEY = '__SYNCNOS_VIDEO_TRANSCRIPT_BRIDGE__';

let dom: JSDOM;

async function loadBridge() {
  let config: any = null;
  vi.stubGlobal('defineContentScript', (value: any) => {
    config = value;
    return value;
  });
  await import('../../src/entrypoints/video-transcript-bridge.content.ts');
  if (!config) throw new Error('bridge content script was not registered');
  return config;
}

function dispatch(data: any) {
  window.dispatchEvent(new (window as any).MessageEvent('message', { source: window, data }));
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  delete (globalThis as any)[STORE_KEY];
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://www.bilibili.com/video/BV1BBBBBBBBB/',
  });
  vi.stubGlobal('window', dom.window as unknown as Window & typeof globalThis);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('location', dom.window.location);
});

afterEach(() => {
  delete (globalThis as any)[STORE_KEY];
  vi.unstubAllGlobals();
  dom.window.close();
});

describe('video transcript isolated bridge', () => {
  it('is injected on exact video-capable hosts rather than only video paths', async () => {
    const config = await loadBridge();
    expect(config.runAt).toBe('document_start');
    expect(config.matches).toEqual([
      'https://www.youtube.com/*',
      'https://youtu.be/*',
      'https://www.bilibili.com/*',
      'https://bilibili.com/*',
    ]);
  });

  it('stores only video-state endpoints with request-page identity', async () => {
    const config = await loadBridge();
    config.main();

    dispatch({
      __syncnos: true,
      type: 'SYNCNOS_VIDEO_INTERCEPTED',
      url: 'https://api.bilibili.com/x/player/wbi/v2?cid=current',
      pageUrl: location.href,
      bodyText: '{"code":0}',
      requestSequence: 1,
    });
    dispatch({
      __syncnos: true,
      type: 'SYNCNOS_VIDEO_INTERCEPTED',
      url: 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/current.json',
      pageUrl: location.href,
      bodyText: '{"body":[]}',
      requestSequence: 1,
    });
    dispatch({
      __syncnos: true,
      type: 'SYNCNOS_VIDEO_INTERCEPTED',
      url: 'https://evil.example/?next=https://www.youtube.com/api/timedtext',
      pageUrl: location.href,
      bodyText: 'evil',
      requestSequence: 1,
    });
    dispatch({
      __syncnos: true,
      type: 'SYNCNOS_VIDEO_INTERCEPTED',
      url: 'https://api.bilibili.com/x/player/wbi/v2?cid=no-page',
      bodyText: '{"code":0}',
      requestSequence: 1,
    });

    expect((globalThis as any)[STORE_KEY]).toEqual({
      responses: [
        {
          url: 'https://api.bilibili.com/x/player/wbi/v2?cid=current',
          pageUrl: location.href,
          bodyText: '{"code":0}',
          requestSequence: 1,
        },
      ],
    });
  });

  it('keeps the newest request for the current page even when earlier requests finish later', async () => {
    const config = await loadBridge();
    config.main();
    const send = (pageUrl: string, cid: string, requestSequence: number, bodyText: string) =>
      dispatch({
        __syncnos: true,
        type: 'SYNCNOS_VIDEO_INTERCEPTED',
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=' + cid,
        pageUrl,
        requestSequence,
        bodyText,
      });
    const first = location.href;
    const next = 'https://www.bilibili.com/video/BV1CCCCCCCCC/';
    send(first, '1', 1, 'old-player');
    dom.reconfigure({ url: next });
    send(next, '2', 3, 'current');
    send(next, '2', 2, 'late-older');
    send(first, '1', 4, 'wrong-page');
    expect((globalThis as any)[STORE_KEY].responses).toEqual([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: next,
        bodyText: 'current',
        requestSequence: 3,
      },
    ]);
    send(next, '2', 5, '');
    expect((globalThis as any)[STORE_KEY].responses[0]).toMatchObject({ bodyText: '', requestSequence: 5 });
  });
});
