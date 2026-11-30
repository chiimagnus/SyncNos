import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dom: JSDOM;

function installDom(url: string, html = '<!doctype html><html><head></head><body></body></html>') {
  dom = new JSDOM(html, { url });
  vi.stubGlobal('window', dom.window as unknown as Window & typeof globalThis);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('location', dom.window.location);
}

async function loadInterceptor() {
  let config: any = null;
  vi.stubGlobal('defineContentScript', (value: any) => {
    config = value;
    return value;
  });
  await import('../../src/entrypoints/video-transcript-interceptor.content.ts');
  if (!config) throw new Error('interceptor content script was not registered');
  return config;
}

function dispatchMetaRequest(requestId = 'meta-request') {
  window.dispatchEvent(
    new (window as any).MessageEvent('message', {
      source: window,
      data: { __syncnos: true, type: 'SYNCNOS_VIDEO_META_REQUEST', requestId },
    }),
  );
}

function findPosted(spy: ReturnType<typeof vi.spyOn>, type: string) {
  return spy.mock.calls.map((call) => call[0] as any).filter((data) => data?.type === type);
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  dom?.window.close();
});

describe('video transcript main-world interceptor', () => {
  it('is injected at document-start on exact video-capable hosts', async () => {
    installDom('https://www.youtube.com/');
    const config = await loadInterceptor();
    expect(config.runAt).toBe('document_start');
    expect(config.world).toBe('MAIN');
    expect(config.matches).toEqual([
      'https://www.youtube.com/*',
      'https://youtu.be/*',
      'https://www.bilibili.com/*',
      'https://bilibili.com/*',
    ]);
  });

  it('discards a late fetch response after navigation', async () => {
    const pageA = 'https://www.youtube.com/watch?v=A';
    const pageB = 'https://www.youtube.com/watch?v=B';
    installDom(pageA);

    let resolveFetch!: (value: any) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    const pending = (globalThis.fetch as any)('https://www.youtube.com/api/timedtext?v=A');
    dom.reconfigure({ url: pageB });
    resolveFetch({
      url: 'https://www.youtube.com/api/timedtext?v=A',
      clone: () => ({
        headers: { get: () => 'text/xml' },
        text: async () => '<transcript><text start="1" dur="1">A</text></transcript>',
      }),
    });
    await pending;

    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_INTERCEPTED')).toEqual([]);
  });

  it('keeps XHR endpoint identity from open time and page identity from send time', async () => {
    const pageA = 'https://www.youtube.com/watch?v=A';
    const pageB = 'https://www.youtube.com/watch?v=B';
    installDom(pageA);

    class FakeXhr {
      responseType = 'json';
      response: any = { events: [{ tStartMs: 1000, dDurationMs: 500, segs: [{ utf8: 'B' }] }] };
      private listeners = new Map<string, () => void>();

      get responseText() {
        throw new Error('responseText must not be read for responseType=json');
      }

      open() {}
      send() {
        this.listeners.get('load')?.();
      }
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
      }
      getResponseHeader() {
        return 'application/json';
      }
    }

    vi.stubGlobal('XMLHttpRequest', FakeXhr as any);
    vi.stubGlobal('fetch', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    const xhr = new (globalThis as any).XMLHttpRequest();
    xhr.open('GET', '/api/timedtext?v=B');
    dom.reconfigure({ url: pageB });
    xhr.send();

    const posted = findPosted(postSpy, 'SYNCNOS_VIDEO_INTERCEPTED');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      url: 'https://www.youtube.com/api/timedtext?v=B',
      pageUrl: pageB,
      bodyText: JSON.stringify(xhr.response),
    });
  });

  it('reads text XHR bodies', async () => {
    installDom('https://www.youtube.com/watch?v=current');

    class FakeXhr {
      responseType = 'text';
      responseText = '<transcript><text start="1">text</text></transcript>';
      private listeners = new Map<string, () => void>();
      open() {}
      send() {
        this.listeners.get('load')?.();
      }
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
      }
    }

    vi.stubGlobal('XMLHttpRequest', FakeXhr as any);
    vi.stubGlobal('fetch', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    const xhr = new (globalThis as any).XMLHttpRequest();
    xhr.open('GET', 'https://www.youtube.com/api/timedtext?v=current');
    xhr.send();

    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_INTERCEPTED')[0]?.bodyText).toBe(xhr.responseText);
  });

  it('does not intercept substring-spoofed response URLs', async () => {
    installDom('https://www.youtube.com/watch?v=current');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        url: 'https://evil.example/?next=https://www.youtube.com/api/timedtext',
        clone: () => ({ headers: { get: () => 'text/plain' }, text: async () => 'evil' }),
      })),
    );
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    await (globalThis.fetch as any)('https://evil.example/?next=https://www.youtube.com/api/timedtext');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_INTERCEPTED')).toEqual([]);
  });

  it('returns identity-bound YouTube state metadata including the full description', async () => {
    installDom('https://www.youtube.com/watch?v=abc');
    (window as any).ytInitialPlayerResponse = {
      videoDetails: {
        videoId: 'abc',
        title: 'Title',
        author: 'Author',
        shortDescription: 'line 1\nline 2',
        lengthSeconds: '123',
        thumbnail: { thumbnails: [{ url: 'small' }, { url: 'large' }] },
      },
    };
    vi.stubGlobal('fetch', undefined);
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    dispatchMetaRequest('youtube-meta');
    const response = findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE')[0];
    expect(response).toEqual({
      __syncnos: true,
      type: 'SYNCNOS_VIDEO_META_RESPONSE',
      requestId: 'youtube-meta',
      meta: {
        state: {
          identityUrl: 'https://www.youtube.com/watch?v=abc',
          title: 'Title',
          author: 'Author',
          description: 'line 1\nline 2',
          durationSeconds: 123,
          thumbnailUrl: 'large',
        },
        dom: null,
        subtitleSelection: null,
      },
    });
  });

  it('returns separate Bilibili state and DOM metadata candidates without mixing them', async () => {
    installDom(
      'https://www.bilibili.com/video/BV1STATE1234/?p=2&utm_source=test',
      '<!doctype html><html><head><link rel="canonical" href="https://www.bilibili.com/video/BV1DOM123456/?p=2"></head><body><h1 class="video-title"></h1><a class="up-name"></a><div class="desc-info-text"></div><div class="bpx-player-ctrl-subtitle"><div class="bpx-player-ctrl-subtitle-language-item bpx-state-active" data-lan="ai-en">English</div></div></body></html>',
    );
    (window as any).__INITIAL_STATE__ = {
      videoData: {
        bvid: 'BV1STATE1234',
        title: 'State title',
        owner: { name: 'State author' },
        desc: '',
        desc_v2: [{ raw_text: 'State line 1' }, { raw_text: 'State line 2' }],
        duration: 456,
        pages: [
          { page: 1, cid: 111, duration: 100 },
          { page: 2, cid: 222, duration: 356 },
        ],
        pic: 'https://example.com/state.jpg',
      },
    };
    (window as any).player = {
      isInitialized: () => true,
      getManifest: () => ({ bvid: 'BV1STATE1234', cid: 222, p: 2 }),
    };
    const title = document.querySelector('h1.video-title') as HTMLElement;
    const author = document.querySelector('a.up-name') as HTMLElement;
    const description = document.querySelector('.desc-info-text') as HTMLElement;
    title.innerText = 'DOM title';
    author.innerText = 'DOM author';
    description.innerText = 'DOM full description';

    vi.stubGlobal('fetch', undefined);
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    dispatchMetaRequest('bilibili-meta');
    const response = findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE')[0];
    expect(response.meta.state).toEqual({
      identityUrl: 'https://www.bilibili.com/video/BV1STATE1234/?p=2',
      title: 'State title',
      author: 'State author',
      description: 'State line 1\nState line 2',
      bilibiliCid: '222',
      durationSeconds: 356,
      thumbnailUrl: 'https://example.com/state.jpg',
    });
    expect(response.meta.dom).toEqual({
      identityUrl: 'https://www.bilibili.com/video/BV1DOM123456/?p=2',
      title: 'DOM title',
      author: 'DOM author',
      description: 'DOM full description',
    });
    expect(response.meta.subtitleSelection).toEqual({ state: 'on', language: 'ai-en' });
  });
  it('distinguishes the Bilibili not-ready menu from the original-subtitles off switch', async () => {
    installDom(
      'https://www.bilibili.com/video/BV1d4411i7KJ/',
      '<div class="bpx-player-ctrl-subtitle"><div class="bpx-player-ctrl-translation-close-switch bpx-state-active">关闭</div></div>',
    );
    (window as any).__INITIAL_STATE__ = { videoData: { bvid: 'BV1d4411i7KJ', cid: 90389713 } };
    let initialized = true;
    let manifestCid = 90389713;
    (window as any).player = {
      isInitialized: () => initialized,
      getManifest: () => ({ bvid: 'BV1d4411i7KJ', cid: manifestCid, p: 1 }),
    };
    vi.stubGlobal('fetch', undefined);
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();
    dispatchMetaRequest('pending');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toBeNull();
    const control = document.querySelector('.bpx-player-ctrl-subtitle')!;
    control.innerHTML += '<div class="bpx-player-ctrl-subtitle-close-switch bpx-state-active">关闭</div>';
    dispatchMetaRequest('off');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toEqual({ state: 'off' });
    control.innerHTML +=
      '<div class="bpx-player-ctrl-subtitle-language-item bpx-state-active" data-lan="ai-zh">中文</div>';
    dispatchMetaRequest('ambiguous');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toBeNull();
    control.querySelector('.bpx-player-ctrl-subtitle-close-switch')!.classList.remove('bpx-state-active');
    initialized = false;
    dispatchMetaRequest('initializing');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toBeNull();
    initialized = true;
    manifestCid = 111;
    dispatchMetaRequest('wrong-part');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toBeNull();
    manifestCid = 90389713;
    dispatchMetaRequest('on');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toEqual({
      state: 'on',
      language: 'ai-zh',
    });
  });

  it('does not block the site fetch while reading a cloned response', async () => {
    installDom('https://www.youtube.com/watch?v=current');
    let finishBody!: (value: string) => void;
    const response = {
      url: 'https://www.youtube.com/api/timedtext?v=current&lang=en',
      clone: () => ({
        text: () =>
          new Promise<string>((resolve) => {
            finishBody = resolve;
          }),
      }),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();
    expect(await globalThis.fetch(response.url)).toBe(response);
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_INTERCEPTED')).toEqual([]);
    finishBody('caption');
    await Promise.resolve();
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_INTERCEPTED')[0]).toMatchObject({
      bodyText: 'caption',
      requestSequence: 1,
    });
  });

  it('reads the YouTube current player identity and selected track after SPA navigation', async () => {
    installDom(
      'https://www.youtube.com/watch?v=new',
      '<div id="movie_player"><button class="ytp-subtitles-button" aria-pressed="true"></button></div>',
    );
    (window as any).ytInitialPlayerResponse = { videoDetails: { videoId: 'old', title: 'Old title' } };
    const player: any = document.querySelector('#movie_player');
    player.getVideoData = () => ({ video_id: 'new', title: 'New title', author: 'Author' });
    player.getDuration = () => 12;
    player.getOption = () => ({ languageCode: 'en', kind: 'asr', translationLanguage: { languageCode: 'zh-Hans' } });
    vi.stubGlobal('fetch', undefined);
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();
    dispatchMetaRequest('current');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta).toEqual({
      state: { identityUrl: location.href, title: 'New title', author: 'Author', durationSeconds: 12 },
      dom: null,
      subtitleSelection: { state: 'on', language: 'en', automatic: true, translatedLanguage: 'zh-Hans', name: '' },
    });
    player.querySelector('button').setAttribute('aria-pressed', 'false');
    dispatchMetaRequest('off');
    expect(findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.subtitleSelection).toEqual({ state: 'off' });
  });
});
