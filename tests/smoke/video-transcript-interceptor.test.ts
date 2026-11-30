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

  function youtubePlayer(videoId: string, language = 'en', kind = '') {
    document.body.innerHTML =
      '<div id="movie_player"><button class="ytp-subtitles-button" aria-pressed="true"></button></div>';
    const player: any = document.querySelector('#movie_player');
    player.getVideoData = () => ({ video_id: videoId, title: 'Video ' + videoId });
    player.getOption = () => ({ languageCode: language, kind });
  }

  function readResponse(postSpy: ReturnType<typeof vi.spyOn>) {
    dispatchMetaRequest();
    return findPosted(postSpy, 'SYNCNOS_VIDEO_META_RESPONSE').at(-1).meta.response;
  }

  const youtubeUrl = (id: string, lang = 'en') => 'https://www.youtube.com/api/timedtext?v=' + id + '&lang=' + lang;

  function response(url: string, bodyText: string) {
    return { url, ok: true, clone: () => ({ text: async () => bodyText }) };
  }

  it('matches prefetched responses by resource identity and replays them to later capture requests', async () => {
    installDom('https://www.youtube.com/watch?v=A');
    youtubePlayer('A');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => response(url, url)),
    );
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();
    await globalThis.fetch(youtubeUrl('B'));
    expect(readResponse(postSpy)).toBeUndefined();
    dom.reconfigure({ url: 'https://www.youtube.com/watch?v=B' });
    youtubePlayer('B');
    const first = readResponse(postSpy);
    expect(first.bodyText).toBe(youtubeUrl('B'));
    // The isolated receiver has no durable cache; a later request receives the same page-owned evidence.
    expect(readResponse(postSpy)).toEqual(first);
    await globalThis.fetch(youtubeUrl('B', 'zh-Hans'));
    youtubePlayer('B', 'zh-Hans');
    expect(readResponse(postSpy).bodyText).toBe(youtubeUrl('B', 'zh-Hans'));
    youtubePlayer('B');
    expect(readResponse(postSpy)).toEqual(first);
  });

  it('never lets an earlier response replace a newer pending, failed or completed request', async () => {
    installDom('https://www.youtube.com/watch?v=A');
    youtubePlayer('A');
    const pending: Array<(value: any) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise((resolve) => pending.push(resolve))),
    );
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (await loadInterceptor()).main();
    const url = youtubeUrl('A');
    const first = globalThis.fetch(url);
    const second = globalThis.fetch(url);
    pending[0]!(response(url, 'old'));
    await first;
    expect(readResponse(postSpy)).toBeUndefined();
    pending[1]!(response(url, 'new'));
    await second;
    expect(readResponse(postSpy).bodyText).toBe('new');
    const failed = globalThis.fetch(url);
    expect(readResponse(postSpy)).toBeUndefined();
    pending[2]!({ ...response(url, 'error page'), ok: false });
    await failed;
    expect(readResponse(postSpy).bodyText).toBe('');
  });

  it.each(['json', 'text'])('captures successful %s XHR with the original endpoint identity', async (format) => {
    installDom('https://www.youtube.com/watch?v=A');
    youtubePlayer('B');
    const body = '<transcript><text start="1">text</text></transcript>';
    class FakeXhr {
      responseType = format;
      status = 200;
      response = { events: [{ tStartMs: 1000, segs: [{ utf8: 'B' }] }] };
      get responseText() {
        if (format === 'json') throw Error('must not read responseText for JSON');
        return body;
      }
      private listeners = new Map<string, () => void>();
      open() {}
      send() {
        this.listeners.get('loadend')?.();
      }
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr as any);
    vi.stubGlobal('fetch', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (await loadInterceptor()).main();
    const xhr = new (globalThis as any).XMLHttpRequest();
    xhr.open('GET', '/api/timedtext?v=B&lang=en');
    xhr.send();
    expect(readResponse(postSpy)).toBeUndefined();
    dom.reconfigure({ url: 'https://www.youtube.com/watch?v=B' });
    expect(readResponse(postSpy).bodyText).toBe(format === 'json' ? JSON.stringify(xhr.response) : body);
    xhr.status = 503;
    xhr.open('GET', '/api/timedtext?v=B&lang=en');
    xhr.send();
    expect(readResponse(postSpy).bodyText).toBe('');
  });

  it('does not intercept substring-spoofed or redirected responses', async () => {
    installDom('https://www.youtube.com/watch?v=A');
    youtubePlayer('A');
    const evil = 'https://evil.example/?next=https://www.youtube.com/api/timedtext';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(evil, 'evil')),
    );
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (await loadInterceptor()).main();
    await globalThis.fetch(evil);
    expect(readResponse(postSpy)).toBeUndefined();
    await globalThis.fetch(youtubeUrl('A'));
    expect(readResponse(postSpy).bodyText).toBe('');
  });

  it('does not reuse a previous result after a rejected fetch or failed body read', async () => {
    installDom('https://www.youtube.com/watch?v=A');
    youtubePlayer('A');
    const url = youtubeUrl('A');
    const failure = new Error('network');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(url, 'old'))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ url, ok: true, clone: () => ({ text: () => Promise.reject(Error('body')) }) })
      .mockResolvedValueOnce(response(url, 'recovered'));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (await loadInterceptor()).main();
    await globalThis.fetch(url);
    expect(readResponse(postSpy).bodyText).toBe('old');
    await expect(globalThis.fetch(url)).rejects.toBe(failure);
    expect(readResponse(postSpy).bodyText).toBe('');
    await globalThis.fetch(url);
    await Promise.resolve();
    expect(readResponse(postSpy).bodyText).toBe('');
    await globalThis.fetch(url);
    expect(readResponse(postSpy).bodyText).toBe('recovered');
  });

  it('matches Bilibili multipart resources even if prefetched before navigation', async () => {
    installDom('https://www.bilibili.com/video/BV1d4411i7KJ/');
    (window as any).__INITIAL_STATE__ = {
      videoData: {
        bvid: 'BV1d4411i7KJ',
        pages: [
          { page: 1, cid: 111, duration: 20 },
          { page: 2, cid: 222, duration: 30 },
        ],
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => response(url, url)),
    );
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (await loadInterceptor()).main();
    const first = 'https://api.bilibili.com/x/player/wbi/v2?cid=111';
    const next = 'https://api.bilibili.com/x/player/wbi/v2?cid=222';
    await globalThis.fetch(first);
    await globalThis.fetch(next);
    expect(readResponse(postSpy).bodyText).toBe(first);
    dom.reconfigure({ url: location.href + '?p=2' });
    expect(readResponse(postSpy).bodyText).toBe(next);
    dom.reconfigure({ url: 'https://www.bilibili.com/video/BV1d4411i7KJ/' });
    expect(readResponse(postSpy).bodyText).toBe(first);
  });

  it('bounds retained responses but preserves a complete oversized selected transcript', async () => {
    installDom('https://www.youtube.com/watch?v=0');
    youtubePlayer('0');
    const large = 'x'.repeat(8 * 1024 * 1024 + 1);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => response(url, url.includes('v=large&') ? large : url)),
    );
    vi.stubGlobal('XMLHttpRequest', undefined);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (await loadInterceptor()).main();
    for (let i = 0; i < 40; i++) await globalThis.fetch(youtubeUrl(String(i)));
    expect(readResponse(postSpy)).toBeUndefined();
    dom.reconfigure({ url: 'https://www.youtube.com/watch?v=39' });
    youtubePlayer('39');
    expect(readResponse(postSpy).bodyText).toBe(youtubeUrl('39'));
    await globalThis.fetch(youtubeUrl('large'));
    dom.reconfigure({ url: 'https://www.youtube.com/watch?v=large' });
    youtubePlayer('large');
    expect(readResponse(postSpy).bodyText.length).toBe(large.length);
    dom.reconfigure({ url: 'https://www.youtube.com/watch?v=39' });
    youtubePlayer('39');
    expect(readResponse(postSpy)).toBeUndefined();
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
    youtubePlayer('current');
    let finishBody!: (value: string) => void;
    const response = {
      url: 'https://www.youtube.com/api/timedtext?v=current&lang=en',
      ok: true,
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
    expect(readResponse(postSpy)).toBeUndefined();
    finishBody('caption');
    await Promise.resolve();
    expect(readResponse(postSpy).bodyText).toBe('caption');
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
