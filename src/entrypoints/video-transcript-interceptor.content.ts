import { canonicalizeVideoUrl, detectSupportedVideoPagePlatform } from '@services/url-cleaning/video-url';
import {
  classifyVideoResponseUrl,
  type VideoPageMetaCandidate,
  type VideoPageMetaCandidates,
  type VideoSubtitleSelection,
} from '@services/shared/video-capture';

type InterceptedResponsePayload = {
  __syncnos: true;
  type: 'SYNCNOS_VIDEO_INTERCEPTED';
  url: string;
  pageUrl: string;
  bodyText: string;
  requestSequence: number;
};

type MetaRequestPayload = {
  __syncnos: true;
  type: 'SYNCNOS_VIDEO_META_REQUEST';
  requestId: string;
};

type MetaResponsePayload = {
  __syncnos: true;
  type: 'SYNCNOS_VIDEO_META_RESPONSE';
  requestId: string;
  meta: VideoPageMetaCandidates;
};

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function normalizeDuration(value: unknown): number | null {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const duration = Number(value);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function resolveAbsoluteUrl(raw: unknown): string {
  const source = typeof raw === 'object' && raw && 'url' in raw ? (raw as { url?: unknown }).url : raw;
  const text = String(source ?? '').trim();
  if (!text) return '';
  try {
    return new URL(text, document.baseURI || location.href).toString();
  } catch (_error) {
    return '';
  }
}

function postIntercept(payload: Omit<InterceptedResponsePayload, '__syncnos' | 'type'>) {
  try {
    const current = canonicalizeVideoUrl(location.href);
    if (canonicalizeVideoUrl(payload.pageUrl) !== current) return;
    const params = new URL(payload.url).searchParams;
    const kind = classifyVideoResponseUrl(payload.url);
    if (kind === 'youtube-timedtext' && params.get('v') !== new URL(current).searchParams.get('v')) return;
    if (kind === 'bilibili-player') {
      const state = collectBilibiliStateCandidate();
      if (state?.identityUrl === current && state.bilibiliCid && params.get('cid') !== state.bilibiliCid) return;
    }
    window.postMessage(
      {
        __syncnos: true,
        type: 'SYNCNOS_VIDEO_INTERCEPTED',
        ...payload,
      } satisfies InterceptedResponsePayload,
      '*',
    );
  } catch (_e) {
    // ignore
  }
}

function collectYoutubeStateCandidate(): VideoPageMetaCandidate | null {
  try {
    const details: any = (window as any).ytInitialPlayerResponse?.videoDetails || null;
    const videoId = normalizeText(details?.videoId);
    const identityUrl = videoId
      ? canonicalizeVideoUrl(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`)
      : '';
    if (identityUrl !== canonicalizeVideoUrl(location.href)) {
      const player: any = document.querySelector('#movie_player');
      const current = player?.getVideoData?.();
      const currentId = normalizeText(current?.video_id);
      if (!currentId) return null;
      const currentIdentity = canonicalizeVideoUrl(`https://www.youtube.com/watch?v=${encodeURIComponent(currentId)}`);
      if (currentIdentity !== canonicalizeVideoUrl(location.href)) return null;
      return {
        identityUrl: currentIdentity,
        title: normalizeText(current?.title),
        author: normalizeText(current?.author),
        durationSeconds: normalizeDuration(player.getDuration?.()),
      };
    }
    if (!identityUrl) return null;

    const thumbs = Array.isArray(details?.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [];
    const bestThumb = thumbs.length ? thumbs[thumbs.length - 1] : null;
    return {
      identityUrl,
      title: normalizeText(details?.title),
      author: normalizeText(details?.author),
      description: normalizeText(details?.shortDescription),
      durationSeconds: normalizeDuration(details?.lengthSeconds),
      thumbnailUrl: normalizeText(bestThumb?.url),
    };
  } catch (_error) {
    return null;
  }
}

function bilibiliIdentityFromState(bvid: string): string {
  try {
    const candidate = new URL(`https://www.bilibili.com/video/${bvid}/`);
    const current = new URL(location.href);
    const p = String(current.searchParams.get('p') || '').trim();
    if (p) candidate.searchParams.set('p', p);
    return canonicalizeVideoUrl(candidate.toString());
  } catch (_error) {
    return '';
  }
}

function collectBilibiliStateCandidate(): VideoPageMetaCandidate | null {
  try {
    const videoData: any = (window as any).__INITIAL_STATE__?.videoData || null;
    const bvid = normalizeText(videoData?.bvid);
    if (!bvid) return null;
    const identityUrl = bilibiliIdentityFromState(bvid);
    if (!identityUrl) return null;

    const partNumber = Number(new URL(identityUrl).searchParams.get('p') || '1');
    const pages = Array.isArray(videoData?.pages) ? videoData.pages : [];
    const part = pages.find((item: any) => Number(item?.page) === partNumber);
    const cid = normalizeText(part?.cid ?? (partNumber === 1 && pages.length === 0 ? videoData?.cid : null));

    const desc = normalizeText(videoData?.desc);
    const descV2 = Array.isArray(videoData?.desc_v2)
      ? videoData.desc_v2
          .map((item: any) => normalizeText(item?.raw_text))
          .filter(Boolean)
          .join('\n')
      : '';

    return {
      identityUrl,
      ...(/^\d+$/.test(cid) ? { bilibiliCid: cid } : {}),
      title: normalizeText(videoData?.title),
      author: normalizeText(videoData?.owner?.name),
      description: desc || descV2,
      durationSeconds: normalizeDuration(part?.duration ?? (pages.length <= 1 ? videoData?.duration : null)),
      thumbnailUrl: normalizeText(videoData?.pic),
    };
  } catch (_error) {
    return null;
  }
}

function collectBilibiliDomCandidate(): VideoPageMetaCandidate | null {
  try {
    const identityUrl = canonicalizeVideoUrl(document.querySelector('link[rel="canonical"]')?.getAttribute('href'));
    if (!identityUrl) return null;
    return {
      identityUrl,
      title: normalizeText((document.querySelector('h1.video-title') as HTMLElement | null)?.innerText),
      author: normalizeText((document.querySelector('a.up-name') as HTMLElement | null)?.innerText),
      description: normalizeText((document.querySelector('.desc-info-text') as HTMLElement | null)?.innerText),
    };
  } catch (_error) {
    return null;
  }
}

function collectBilibiliSubtitleSelection(candidate: VideoPageMetaCandidate | null): VideoSubtitleSelection {
  try {
    const player = (window as any).player;
    const manifest = player?.getManifest?.();
    if (
      !candidate?.bilibiliCid ||
      candidate.identityUrl !== canonicalizeVideoUrl(location.href) ||
      player?.isInitialized?.() !== true ||
      normalizeText(manifest?.cid) !== candidate.bilibiliCid ||
      bilibiliIdentityFromState(normalizeText(manifest?.bvid)) !== candidate.identityUrl ||
      Number(manifest?.p) !== Number(new URL(candidate.identityUrl).searchParams.get('p') || '1')
    )
      return null;
    const control = document.querySelector('.bpx-player-ctrl-subtitle');
    if (!control) return null;
    const languages = Array.from(control.querySelectorAll('.bpx-player-ctrl-subtitle-language-item.bpx-state-active'))
      .map((item) => normalizeText(item.getAttribute('data-lan')))
      .filter(Boolean);
    const off = !!control.querySelector('.bpx-player-ctrl-subtitle-close-switch.bpx-state-active');
    if (off && languages.length === 0) return { state: 'off' };
    if (!off && languages.length === 1) return { state: 'on', language: languages[0]! };
    return null;
  } catch (_error) {
    return null;
  }
}

function collectYoutubeSubtitleSelection(): VideoSubtitleSelection {
  try {
    const player: any = document.querySelector('#movie_player');
    const id = normalizeText(player?.getVideoData?.()?.video_id);
    if (
      !id ||
      canonicalizeVideoUrl(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`) !==
        canonicalizeVideoUrl(location.href)
    )
      return null;
    const button = player.querySelector('.ytp-subtitles-button');
    const pressed = button?.getAttribute('aria-pressed');
    if (pressed === 'false') return { state: 'off' };
    if (pressed !== 'true') return null;
    const track = player.getOption?.('captions', 'track');
    const language = normalizeText(track?.languageCode);
    if (!language) return null;
    return {
      state: 'on',
      language,
      automatic: track?.kind === 'asr',
      translatedLanguage: normalizeText(track?.translationLanguage?.languageCode),
      name: normalizeText(track?.name),
    };
  } catch (_error) {
    return null;
  }
}

function collectMetaForPage(): VideoPageMetaCandidates {
  const platform = detectSupportedVideoPagePlatform(location.href);
  if (platform === 'youtube') {
    return { state: collectYoutubeStateCandidate(), dom: null, subtitleSelection: collectYoutubeSubtitleSelection() };
  }
  if (platform === 'bilibili') {
    const state = collectBilibiliStateCandidate();
    return {
      state,
      dom: collectBilibiliDomCandidate(),
      subtitleSelection: collectBilibiliSubtitleSelection(state),
    };
  }
  return { state: null, dom: null, subtitleSelection: null };
}

let requestSequence = 0;

function wrapFetch() {
  const original = (globalThis as any).fetch;
  if (typeof original !== 'function') return;

  (globalThis as any).fetch = async function (...args: any[]) {
    const pageUrl = String(location.href || '');
    const sequence = ++requestSequence;
    const response = await original.apply(this, args);
    try {
      const url = resolveAbsoluteUrl(response?.url || args?.[0]);
      if (!classifyVideoResponseUrl(url)) return response;
      const cloned = response?.clone?.();
      if (!cloned || typeof cloned.text !== 'function') return response;
      void Promise.resolve(cloned.text())
        .then((body) => {
          postIntercept({ url, pageUrl, bodyText: String(body), requestSequence: sequence });
        })
        .catch(() => undefined);
    } catch (_error) {
      // Observing responses must not change the site's fetch result.
    }
    return response;
  };
}

function readXhrBody(xhr: any): string {
  const responseType = String(xhr?.responseType || '');
  if (!responseType || responseType === 'text') return String(xhr?.responseText || '');
  if (responseType === 'json') {
    if (xhr?.response == null) return '';
    try {
      return JSON.stringify(xhr.response);
    } catch (_error) {
      return '';
    }
  }
  return '';
}

function wrapXhr() {
  const Xhr = (globalThis as any).XMLHttpRequest;
  if (!Xhr?.prototype) return;

  const originalOpen = Xhr.prototype.open;
  const originalSend = Xhr.prototype.send;
  if (typeof originalOpen !== 'function' || typeof originalSend !== 'function') return;

  Xhr.prototype.open = function (...args: any[]) {
    try {
      (this as any).__syncnos_url = resolveAbsoluteUrl(args?.[1]);
    } catch (_error) {
      // ignore
    }
    return originalOpen.apply(this, args);
  };

  Xhr.prototype.send = function (...args: any[]) {
    try {
      const url = String((this as any).__syncnos_url || '');
      if (classifyVideoResponseUrl(url)) {
        const pageUrl = String(location.href || '');
        const sequence = ++requestSequence;
        this.addEventListener(
          'load',
          () => {
            try {
              const bodyText = readXhrBody(this);
              postIntercept({ url, pageUrl, bodyText, requestSequence: sequence });
            } catch (_error) {
              // ignore
            }
          },
          { once: true } as any,
        );
      }
    } catch (_error) {
      // ignore
    }
    return originalSend.apply(this, args);
  };
}

export default defineContentScript({
  matches: ['https://www.youtube.com/*', 'https://youtu.be/*', 'https://www.bilibili.com/*', 'https://bilibili.com/*'],
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    wrapFetch();
    wrapXhr();

    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window) return;
      const data: any = event.data;
      if (!data || data.__syncnos !== true || data.type !== 'SYNCNOS_VIDEO_META_REQUEST') return;
      const requestId = String((data as MetaRequestPayload).requestId || '').trim();
      if (!requestId) return;

      try {
        window.postMessage(
          {
            __syncnos: true,
            type: 'SYNCNOS_VIDEO_META_RESPONSE',
            requestId,
            meta: collectMetaForPage(),
          } satisfies MetaResponsePayload,
          '*',
        );
      } catch (_error) {
        // ignore
      }
    });
  },
});
