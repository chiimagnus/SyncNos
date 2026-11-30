import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestVideoPageMeta } from '../../src/collectors/video/video-bridge-store';
import { extractVideoTranscriptFromCurrentPage } from '../../src/collectors/video/video-transcript-extract';

import {
  bilibiliPlayerResponseKey,
  youtubeSubtitleResponseKey,
  videoResponseKey,
} from '../../src/services/shared/video-capture';

let observedResponses: any[] = [];

let dom: JSDOM;

function installDom(url: string, html = '<!doctype html><html><head></head><body></body></html>') {
  dom = new JSDOM(html, { url });
  vi.stubGlobal('window', dom.window as unknown as Window & typeof globalThis);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('location', dom.window.location);
}

function setResponses(responses: any[]) {
  observedResponses = responses;
}

function installMetaResponder(meta: any | (() => any)) {
  vi.spyOn(window, 'postMessage').mockImplementation((data: any) => {
    if (data?.type !== 'SYNCNOS_VIDEO_META_REQUEST') return;
    const snapshot = typeof meta === 'function' ? meta() : meta;
    const key = snapshot?.state?.bilibiliCid
      ? bilibiliPlayerResponseKey(snapshot.state.bilibiliCid)
      : snapshot?.subtitleSelection?.state === 'on'
        ? youtubeSubtitleResponseKey(new URL(location.href).searchParams.get('v') || '', snapshot.subtitleSelection)
        : '';
    const response = observedResponses
      .slice()
      .reverse()
      .find((r) => key && videoResponseKey(r.url) === key);
    window.dispatchEvent(
      new (window as any).MessageEvent('message', {
        source: window,
        data: {
          __syncnos: true,
          type: 'SYNCNOS_VIDEO_META_RESPONSE',
          requestId: data.requestId,
          meta: { ...snapshot, ...(response ? { response: { key, bodyText: response.bodyText } } : {}) },
        },
      }),
    );
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  observedResponses = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false, text: async () => '' })),
  );
});

afterEach(() => {
  observedResponses = [];
  vi.unstubAllGlobals();
  dom?.window.close();
});

async function extractAfterWait() {
  vi.useFakeTimers();
  try {
    const pending = extractVideoTranscriptFromCurrentPage();
    await vi.advanceTimersByTimeAsync(7_000);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

describe('video transcript extraction', () => {
  it('uses only Bilibili player state bound to the current canonical page', async () => {
    const pageA = 'https://www.bilibili.com/video/BV1AAAAAAAAA/';
    const pageB = 'https://www.bilibili.com/video/BV1BBBBBBBBB/';
    installDom(pageB, '<div class="bpx-player-subtitle-panel-text"><span>stale DOM subtitle</span></div>');
    installMetaResponder({
      state: {
        identityUrl: pageB,
        bilibiliCid: '2',
        title: 'B title',
        author: 'B author',
        description: 'B description',
        durationSeconds: 123.5,
        thumbnailUrl: 'https://example.com/b.jpg',
      },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=1',
        pageUrl: pageA,
        bodyText: JSON.stringify({ code: 0, data: { view_points: [{ content: 'A chapter', from: 0, to: 10 }] } }),
      },
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: pageB,
        bodyText: JSON.stringify({ code: 0, data: { view_points: [{ content: 'B chapter', from: 0, to: 30 }] } }),
      },
    ]);

    const extracted = await extractVideoTranscriptFromCurrentPage();

    expect(extracted).toEqual({
      meta: {
        platform: 'bilibili',
        url: pageB,
        title: 'B title',
        author: 'B author',
        description: 'B description',
        durationSeconds: 123.5,
        thumbnailUrl: 'https://example.com/b.jpg',
      },
      cues: [],
      chapters: [{ title: 'B chapter', startSeconds: 0, endSeconds: 30 }],
      subtitleStatus: 'off',
    });
  });

  it('waits for the Bilibili player, then reads the current index if the site has not sent one', async () => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
    installDom(page);
    let ready = false;
    let observed = 0;
    installMetaResponder(() => {
      observed++;
      return {
        state: { identityUrl: page, title: 'Video', bilibiliCid: '90389713' },
        dom: null,
        subtitleSelection: ready ? { state: 'on', language: 'ai-zh' } : null,
      };
    });
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      text: async () =>
        url.includes('/x/player/wbi/v2')
          ? JSON.stringify({
              code: 0,
              data: {
                subtitle: {
                  subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/fixture' }],
                },
              },
            })
          : JSON.stringify({ body: [{ from: 5.94, to: 6.71, content: '字幕' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    try {
      const pending = extractVideoTranscriptFromCurrentPage();
      await vi.advanceTimersByTimeAsync(150);
      expect(fetchMock).not.toHaveBeenCalled();
      ready = true;
      await vi.advanceTimersByTimeAsync(150);
      expect(await pending).toMatchObject({ subtitleStatus: 'ok', cues: [{ start: 5.94, end: 6.71, text: '字幕' }] });
      expect(observed).toBeGreaterThan(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'https://api.bilibili.com/x/player/wbi/v2?bvid=BV1d4411i7KJ&cid=90389713',
      );
      expect(fetchMock.mock.calls[1]?.[0]).toBe('https://aisubtitle.hdslb.com/bfs/ai_subtitle/fixture');
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns unavailable after bounded readiness wait, not off, when the Bilibili control is unknown', async () => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
    installDom(page);
    installMetaResponder({ state: { identityUrl: page, bilibiliCid: '90389713' }, dom: null, subtitleSelection: null });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=90389713',
        pageUrl: page,
        bodyText: JSON.stringify({
          code: 0,
          data: {
            subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/fixture' }] },
          },
        }),
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await extractAfterWait()).toMatchObject({ subtitleStatus: 'unavailable', cues: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not associate another part response with the current Bilibili part', async () => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/?p=2';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '222' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'ai-zh' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=111',
        pageUrl: page,
        bodyText: JSON.stringify({
          code: 0,
          data: {
            view_points: [{ content: 'Wrong part', from: 0 }],
            subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/old' }] },
          },
        }),
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await extractAfterWait()).toMatchObject({ subtitleStatus: 'unavailable', chapters: null, cues: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.bilibili.com/x/player/wbi/v2?bvid=BV1d4411i7KJ&cid=222',
      expect.objectContaining({ credentials: 'include', cache: 'no-store' }),
    );
  });

  it('rejects a navigation during the readiness wait instead of saving under the old URL', async () => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
    installDom(page);
    installMetaResponder({ state: { identityUrl: page, bilibiliCid: '90389713' }, dom: null, subtitleSelection: null });
    vi.useFakeTimers();
    try {
      const pending = extractVideoTranscriptFromCurrentPage();
      const rejected = expect(pending).rejects.toMatchObject({ code: 'CAPTURE_TARGET_CHANGED' });
      await vi.advanceTimersByTimeAsync(50);
      dom.reconfigure({ url: page + '?p=2' });
      await vi.advanceTimersByTimeAsync(150);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['off', 'changed', 'navigation'] as const)(
    'does not persist a stale Bilibili subtitle fetch after %s',
    async (change) => {
      const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
      installDom(page);
      let selection: any = { state: 'on', language: 'ai-zh' };
      installMetaResponder(() => ({
        state: { identityUrl: page, bilibiliCid: '90389713' },
        dom: null,
        subtitleSelection: selection,
      }));
      setResponses([
        {
          url: 'https://api.bilibili.com/x/player/wbi/v2?cid=90389713',
          pageUrl: page,
          bodyText: JSON.stringify({
            code: 0,
            data: {
              subtitle: {
                subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/fixture' }],
              },
            },
          }),
        },
      ]);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          if (change === 'navigation') dom.reconfigure({ url: page + '?p=2' });
          else selection = change === 'off' ? { state: 'off' } : { state: 'on', language: 'en' };
          return { ok: true, text: async () => JSON.stringify({ body: [{ from: 0, to: 2, content: 'old' }] }) };
        }),
      );
      const pending = extractVideoTranscriptFromCurrentPage();
      if (change === 'navigation') await expect(pending).rejects.toMatchObject({ code: 'CAPTURE_TARGET_CHANGED' });
      else expect(await pending).toMatchObject({ subtitleStatus: 'unavailable', cues: [] });
    },
  );

  it.each([
    'https://example.com/bfs/ai_subtitle/fixture',
    'http://aisubtitle.hdslb.com/bfs/ai_subtitle/fixture',
    'https://aisubtitle.hdslb.com:444/bfs/ai_subtitle/fixture',
    'https://aisubtitle.hdslb.com/other',
  ])('does not request an untrusted subtitle URL: %s', async (subtitleUrl) => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '90389713' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'ai-zh' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=90389713',
        pageUrl: page,
        bodyText: JSON.stringify({
          code: 0,
          data: { subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: subtitleUrl }] } },
        }),
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await extractVideoTranscriptFromCurrentPage()).toMatchObject({ subtitleStatus: 'unavailable', cues: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('honors an explicitly closed YouTube caption control even if a previously fetched subtitle remains cached', async () => {
    const page = 'https://www.youtube.com/watch?v=current';
    installDom(page);
    installMetaResponder({ state: { identityUrl: page }, dom: null, subtitleSelection: { state: 'off' } });
    setResponses([
      {
        url: 'https://www.youtube.com/api/timedtext?v=current&lang=en',
        pageUrl: page,
        bodyText: '<transcript><text start="1">old</text></transcript>',
      },
    ]);
    expect(await extractVideoTranscriptFromCurrentPage()).toMatchObject({ subtitleStatus: 'off', cues: [] });
  });

  it('waits for the actual selected YouTube video, language, ASR kind and translation', async () => {
    const page = 'https://www.youtube.com/watch?v=current';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page },
      dom: null,
      subtitleSelection: { state: 'on', language: 'en', automatic: true, translatedLanguage: 'zh-Hans' },
    });
    setResponses([
      {
        url: 'https://www.youtube.com/api/timedtext?v=wrong&lang=en&kind=asr&tlang=zh-Hans',
        pageUrl: page,
        bodyText: '<transcript><text start="1">wrong video</text></transcript>',
      },
      {
        url: 'https://www.youtube.com/api/timedtext?v=current&lang=en&tlang=zh-Hans',
        pageUrl: page,
        bodyText: '<transcript><text start="1">wrong kind</text></transcript>',
      },
    ]);
    vi.useFakeTimers();
    try {
      const pending = extractVideoTranscriptFromCurrentPage();
      await vi.advanceTimersByTimeAsync(300);
      setResponses([
        {
          url: 'https://www.youtube.com/api/timedtext?v=current&lang=en&kind=asr&tlang=zh-Hans',
          pageUrl: page,
          bodyText: '<transcript><text start="1">正确字幕</text></transcript>',
        },
      ]);
      await vi.advanceTimersByTimeAsync(150);
      expect(await pending).toMatchObject({ subtitleStatus: 'ok', cues: [{ start: 1, text: '正确字幕' }] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects direct extraction on unsupported pages instead of constructing an unknown Video', async () => {
    installDom('https://www.bilibili.com/opus/123456');
    setResponses([]);

    await expect(extractVideoTranscriptFromCurrentPage()).rejects.toThrow('unsupported video page');
  });

  it('canonicalizes a Bilibili watch-later container to the same BV identity for metadata, subtitles, and chapters', async () => {
    const watchLater = 'https://www.bilibili.com/list/watchlater?bvid=BV1FwY4zkEef&oid=115049943269792';
    const canonical = 'https://www.bilibili.com/video/BV1FwY4zkEef/';
    installDom(watchLater);
    installMetaResponder({
      state: {
        identityUrl: canonical,
        bilibiliCid: '3',
        title: 'Watch later title',
        description: 'Watch later description',
      },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=3',
        pageUrl: watchLater,
        bodyText: JSON.stringify({ code: 0, data: { view_points: [{ content: 'Chapter', from: 0, to: 30 }] } }),
      },
    ]);

    const extracted = await extractVideoTranscriptFromCurrentPage();
    expect(extracted.meta.url).toBe(canonical);
    expect(extracted.cues).toEqual([]);
    expect(extracted.chapters).toEqual([{ title: 'Chapter', startSeconds: 0, endSeconds: 30 }]);
  });

  it('does not use a response for another Bilibili CID', async () => {
    const pageB = 'https://www.bilibili.com/video/BV1BBBBBBBBB/';
    installDom(pageB, '<div class="bpx-player-subtitle-panel-text"><span>must not be used</span></div>');
    installMetaResponder({
      state: { identityUrl: pageB, title: 'B', bilibiliCid: '2' },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=1',
        bodyText: JSON.stringify({ code: 0, data: { view_points: [{ content: 'old', from: 0, to: 10 }] } }),
      },
    ]);

    const extracted = await extractAfterWait();
    expect(extracted.cues).toEqual([]);
    expect(extracted.chapters).toBeNull();
  });

  it('uses only the latest Bilibili player response instead of reviving older state', async () => {
    const page = 'https://www.bilibili.com/video/BV1BBBBBBBBB/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '2' },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: page,
        bodyText: JSON.stringify({ code: 0, data: { view_points: [{ content: 'Valid', from: 0, to: 20 }] } }),
      },
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: page,
        bodyText: JSON.stringify({ code: 0, data: {} }),
      },
    ]);

    expect((await extractVideoTranscriptFromCurrentPage()).chapters).toBeNull();
  });

  it('treats the latest current-page explicit empty view_points array as a chapter clear', async () => {
    const page = 'https://www.bilibili.com/video/BV1BBBBBBBBB/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '2' },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: page,
        bodyText: JSON.stringify({ code: 0, data: { view_points: [] } }),
      },
    ]);

    expect((await extractVideoTranscriptFromCurrentPage()).chapters).toEqual([]);
  });

  it('fetches only the Bilibili subtitle language currently active in the player', async () => {
    const page = 'https://www.bilibili.com/video/BV1ECaq6nEJn/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, title: 'FSD', bilibiliCid: '42263383076' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'ai-en' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=42263383076',
        pageUrl: page,
        bodyText: JSON.stringify({
          code: 0,
          data: {
            view_points: [{ content: 'Cybercab', from: 0, to: 509 }],
            subtitle: {
              subtitles: [
                { lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/zh' },
                { lan: 'ai-en', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/en' },
              ],
            },
          },
        }),
      },
    ]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ body: [{ from: 0.08, to: 2.56, content: 'English subtitle' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const extracted = await extractVideoTranscriptFromCurrentPage();

    expect(fetchMock).toHaveBeenCalledWith('https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/en', {
      credentials: 'omit',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(extracted.cues).toEqual([{ start: 0.08, end: 2.56, text: 'English subtitle' }]);
    expect(extracted.subtitleStatus).toBe('ok');
  });

  it('refreshes an expired Bilibili subtitle URL once for the same video and language', async () => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '90389713' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'ai-zh' },
    });
    const player = (path: string) =>
      JSON.stringify({
        code: 0,
        data: {
          view_points: [{ content: 'Chapter', from: 0, to: 30 }],
          subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/' + path }] },
        },
      });
    setResponses([{ url: 'https://api.bilibili.com/x/player/wbi/v2?cid=90389713', bodyText: player('expired') }]);
    const fetchMock = vi.fn(async (url: string) => ({
      ok: !url.endsWith('/expired'),
      text: async () =>
        url.includes('/x/player/wbi/v2')
          ? player('fresh')
          : JSON.stringify({ body: [{ from: 1, to: 2, content: 'fresh' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await extractVideoTranscriptFromCurrentPage()).toMatchObject({
      subtitleStatus: 'ok',
      cues: [{ start: 1, end: 2, text: 'fresh' }],
      chapters: [{ title: 'Chapter', startSeconds: 0, endSeconds: 30 }],
    });
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/bfs/ai_subtitle/expired',
      '/x/player/wbi/v2',
      '/bfs/ai_subtitle/fresh',
    ]);
  });

  it('bounds failed index recovery and does not clear chapters on invalid response', async () => {
    const page = 'https://www.bilibili.com/video/BV1d4411i7KJ/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '90389713' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'ai-zh' },
    });
    const fetchMock = vi.fn(async () => ({ ok: true, text: async () => '{"code":-352}' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await extractVideoTranscriptFromCurrentPage()).toMatchObject({
      subtitleStatus: 'unavailable',
      chapters: null,
      cues: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fetch Bilibili subtitles when none is active', async () => {
    const page = 'https://www.bilibili.com/video/BV1OFFSUBTITLE/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '2' },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: page,
        bodyText: JSON.stringify({
          code: 0,
          data: {
            subtitle: {
              subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/x' }],
            },
          },
        }),
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const extracted = await extractVideoTranscriptFromCurrentPage();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(extracted.subtitleStatus).toBe('off');
  });

  it('uses empty only when Bilibili explicitly reports no subtitle tracks', async () => {
    const page = 'https://www.bilibili.com/video/BV1NOSUBTITLE/';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, bilibiliCid: '2' },
      dom: null,
      subtitleSelection: { state: 'off' },
    });
    setResponses([
      {
        url: 'https://api.bilibili.com/x/player/wbi/v2?cid=2',
        pageUrl: page,
        bodyText: JSON.stringify({ code: 0, data: { subtitle: { subtitles: [] } } }),
      },
    ]);

    expect((await extractVideoTranscriptFromCurrentPage()).subtitleStatus).toBe('empty');
  });

  it('rejects stale state metadata as a whole and selects an identity-matched Bilibili DOM candidate', async () => {
    const pageA = 'https://www.bilibili.com/video/BV1AAAAAAAAA/';
    const pageB = 'https://www.bilibili.com/video/BV1BBBBBBBBB/';
    installDom(pageB);
    installMetaResponder({
      state: {
        identityUrl: pageA,
        title: 'A title',
        author: 'A author',
        description: 'A description',
        durationSeconds: 999,
        thumbnailUrl: 'https://example.com/a.jpg',
      },
      dom: {
        identityUrl: pageB,
        title: 'B title',
        author: 'B author',
        description: 'B description',
      },
    });
    setResponses([]);

    const { meta } = await extractAfterWait();
    expect(meta).toEqual({
      platform: 'bilibili',
      url: pageB,
      title: 'B title',
      author: 'B author',
      description: 'B description',
      durationSeconds: null,
      thumbnailUrl: '',
    });
  });

  it('does not revive an older YouTube subtitle when the latest timedtext response is invalid', async () => {
    const page = 'https://www.youtube.com/watch?v=current';
    installDom(page);
    installMetaResponder({
      state: { identityUrl: page, title: 'Current video' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'en', automatic: false },
    });
    setResponses([
      {
        url: 'https://www.youtube.com/api/timedtext?v=current&lang=en',
        pageUrl: page,
        bodyText: '<transcript><text start="1.25" dur="1.5">valid</text></transcript>',
      },
      {
        url: 'https://www.youtube.com/api/timedtext?v=current&lang=en&fmt=invalid',
        pageUrl: page,
        bodyText: '{not valid json',
      },
    ]);

    const extracted = await extractVideoTranscriptFromCurrentPage();
    expect(extracted.cues).toEqual([]);
    expect(extracted.subtitleStatus).toBe('unavailable');
  });

  it('does not use stale YouTube transcript DOM when no current timedtext response exists', async () => {
    const page = 'https://www.youtube.com/watch?v=current';
    installDom(
      page,
      '<ytd-transcript-segment-renderer><span class="segment-timestamp">0:01</span><span class="segment-text">stale</span></ytd-transcript-segment-renderer>',
    );
    installMetaResponder({
      state: { identityUrl: page, title: 'Current video' },
      dom: null,
      subtitleSelection: { state: 'on', language: 'en' },
    });
    setResponses([
      {
        url: 'https://www.youtube.com/api/timedtext?v=old',
        pageUrl: 'https://www.youtube.com/watch?v=old',
        bodyText: '<transcript><text start="1" dur="1">old</text></transcript>',
      },
    ]);

    const extracted = await extractAfterWait();
    expect(extracted.cues).toEqual([]);
    expect(extracted.chapters).toBeNull();
    expect(extracted.subtitleStatus).toBe('unavailable');
  });
});

describe('video page metadata request', () => {
  it('resolves only the matching request id and removes its one-shot listener', async () => {
    installDom('https://www.bilibili.com/video/BV1BBBBBBBBB/');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    let requestId = '';
    vi.spyOn(window, 'postMessage').mockImplementation((data: any) => {
      if (data?.type !== 'SYNCNOS_VIDEO_META_REQUEST') return;
      requestId = data.requestId;
      window.dispatchEvent(
        new (window as any).MessageEvent('message', {
          source: window,
          data: {
            __syncnos: true,
            type: 'SYNCNOS_VIDEO_META_RESPONSE',
            requestId: 'wrong-id',
            meta: { state: { identityUrl: 'wrong' }, dom: null },
          },
        }),
      );
      window.dispatchEvent(
        new (window as any).MessageEvent('message', {
          source: window,
          data: {
            __syncnos: true,
            type: 'SYNCNOS_VIDEO_META_RESPONSE',
            requestId,
            meta: { state: { identityUrl: location.href }, dom: null },
          },
        }),
      );
    });

    await expect(requestVideoPageMeta()).resolves.toEqual({
      state: { identityUrl: location.href },
      dom: null,
      subtitleSelection: null,
    });
    expect(removeSpy).toHaveBeenCalledWith('message', expect.any(Function));
  });

  it('times out without polling or retaining a pending request', async () => {
    vi.useFakeTimers();
    try {
      installDom('https://www.youtube.com/watch?v=current');
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);

      const pending = requestVideoPageMeta();
      await vi.advanceTimersByTimeAsync(1_200);
      await expect(pending).resolves.toBeNull();
      expect(removeSpy).toHaveBeenCalledWith('message', expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });
});
