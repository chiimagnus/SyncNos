import { canonicalizeVideoUrl, detectSupportedVideoPagePlatform } from '@services/url-cleaning/video-url';
import {
  bilibiliPlayerResponseKey,
  videoResponseKey,
  youtubeSubtitleResponseKey,
  type VideoPageMetaCandidate,
  type VideoPageMetaCandidates,
  type VideoSubtitleSelection,
} from '@services/shared/video-capture';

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

// The page owns network evidence for its lifetime. A reloaded extension can ask for it again.
const responses = new Map<string, { sequence: number; bodyText: string | null }>();
let requestSequence = 0;
let cachedCharacters = 0;
const RESPONSE_CACHE_CHARACTERS = 8 * 1024 * 1024;
const RESPONSE_CACHE_KEYS = 32;

function startResponse(key: string): number {
  if (!key) return 0;
  const previous = responses.get(key);
  cachedCharacters -= previous?.bodyText?.length ?? 0;
  responses.delete(key);
  const sequence = ++requestSequence;
  responses.set(key, { sequence, bodyText: null });
  while (responses.size > RESPONSE_CACHE_KEYS) {
    const oldest = responses.keys().next().value!;
    cachedCharacters -= responses.get(oldest)?.bodyText?.length ?? 0;
    responses.delete(oldest);
  }
  return sequence;
}

function finishResponse(key: string, sequence: number, bodyText: string) {
  const entry = responses.get(key);
  if (!entry || entry.sequence !== sequence || entry.bodyText !== null) return;
  entry.bodyText = bodyText;
  cachedCharacters += bodyText.length;
  // Keep a complete oversized response intact, rather than truncating subtitles.
  while (cachedCharacters > RESPONSE_CACHE_CHARACTERS && responses.size > 1) {
    const oldest = Array.from(responses.keys()).find((item) => item !== key)!;
    cachedCharacters -= responses.get(oldest)?.bodyText?.length ?? 0;
    responses.delete(oldest);
  }
}

function currentResponse(meta: VideoPageMetaCandidates): VideoPageMetaCandidates['response'] {
  const candidate = meta.state;
  if (!candidate || candidate.identityUrl !== canonicalizeVideoUrl(location.href)) return undefined;
  const platform = detectSupportedVideoPagePlatform(location.href);
  const key =
    platform === 'bilibili'
      ? bilibiliPlayerResponseKey(candidate.bilibiliCid || '')
      : platform === 'youtube' && meta.subtitleSelection?.state === 'on'
        ? youtubeSubtitleResponseKey(new URL(candidate.identityUrl).searchParams.get('v') || '', meta.subtitleSelection)
        : '';
  const entry = responses.get(key);
  if (entry?.bodyText == null) return undefined;
  // Touch only the selected resource, not unrelated prefetches.
  responses.delete(key);
  responses.set(key, entry);
  return { key, bodyText: entry.bodyText };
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

function wrapFetch() {
  const original = (globalThis as any).fetch;
  if (typeof original !== 'function') return;

  (globalThis as any).fetch = async function (...args: any[]) {
    const key = videoResponseKey(resolveAbsoluteUrl(args[0]));
    const sequence = startResponse(key);
    let response: Response;
    try {
      response = await original.apply(this, args);
    } catch (error) {
      finishResponse(key, sequence, '');
      throw error;
    }
    if (!key) return response;
    try {
      if (!response.ok || videoResponseKey(resolveAbsoluteUrl(response.url || args[0])) !== key) {
        finishResponse(key, sequence, '');
        return response;
      }
      const cloned = response.clone();
      void cloned.text().then(
        (body) => finishResponse(key, sequence, body),
        () => finishResponse(key, sequence, ''),
      );
    } catch (_error) {
      finishResponse(key, sequence, '');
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

  const requests = new WeakMap<object, string>();
  Xhr.prototype.open = function (...args: any[]) {
    const result = originalOpen.apply(this, args);
    requests.set(this, videoResponseKey(resolveAbsoluteUrl(args[1])));
    return result;
  };

  Xhr.prototype.send = function (...args: any[]) {
    const key = requests.get(this) || '';
    const sequence = startResponse(key);
    const onLoadEnd = () => {
      let body = '';
      try {
        const responseKey = this.responseURL ? videoResponseKey(this.responseURL) : key;
        if (this.status >= 200 && this.status < 300 && responseKey === key) body = readXhrBody(this);
      } catch (_error) {
        // Invalid/failed response is evidence of failure, not an older successful result.
      }
      finishResponse(key, sequence, body);
    };
    if (key) this.addEventListener('loadend', onLoadEnd, { once: true });
    try {
      return originalSend.apply(this, args);
    } catch (error) {
      if (key) this.removeEventListener('loadend', onLoadEnd);
      finishResponse(key, sequence, '');
      throw error;
    }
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
        const meta = collectMetaForPage();
        const response = currentResponse(meta);
        window.postMessage(
          {
            __syncnos: true,
            type: 'SYNCNOS_VIDEO_META_RESPONSE',
            requestId,
            meta: { ...meta, ...(response ? { response } : {}) },
          } satisfies MetaResponsePayload,
          '*',
        );
      } catch (_error) {
        // ignore
      }
    });
  },
});
