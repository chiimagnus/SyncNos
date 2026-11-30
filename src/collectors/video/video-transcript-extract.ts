import { requestVideoPageMeta } from '@collectors/video/video-bridge-store';
import {
  parseBilibiliPlayerStateJson,
  parseBilibiliSubtitleJson,
  parseWebVtt,
  parseYoutubeJson3,
  parseYoutubeTimedtextXml,
  type BilibiliPlayerState,
  type BilibiliSubtitleTrack,
  type TranscriptCue,
} from '@collectors/video/video-transcript-parse';
import { canonicalizeVideoUrl, detectSupportedVideoPagePlatform } from '@services/url-cleaning/video-url';
import {
  bilibiliPlayerResponseKey,
  youtubeSubtitleResponseKey,
  type VideoChapter,
  type VideoPageMetaCandidate,
  type VideoPageMetaCandidates,
  type VideoPlatform,
  type VideoSubtitleStatus,
} from '@services/shared/video-capture';

type VideoTranscriptMeta = {
  platform: VideoPlatform;
  url: string;
  title: string;
  author: string;
  description: string;
  durationSeconds: number | null;
  thumbnailUrl: string;
};

type VideoTranscriptExtraction = {
  meta: VideoTranscriptMeta;
  cues: TranscriptCue[];
  chapters: VideoChapter[] | null;
  subtitleStatus: VideoSubtitleStatus;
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

function selectMetaCandidate(
  candidates: VideoPageMetaCandidates | null,
  currentUrl: string,
): VideoPageMetaCandidate | null {
  if (!candidates) return null;
  for (const candidate of [candidates.state, candidates.dom]) {
    if (!candidate) continue;
    if (canonicalizeVideoUrl(candidate.identityUrl) === currentUrl) return candidate;
  }
  return null;
}

const PLAYER_READY_TIMEOUT_MS = 5_000;
const PLAYER_READY_POLL_MS = 150;

function assertCurrentVideo(url: string) {
  if (canonicalizeVideoUrl(location.href) !== url) {
    throw Object.assign(new Error('Capture target changed'), { code: 'CAPTURE_TARGET_CHANGED' });
  }
}

async function collectPageContext(platform: VideoPlatform, url: string) {
  const candidates = await requestVideoPageMeta();
  assertCurrentVideo(url);
  const candidate = selectMetaCandidate(candidates, url);
  const meta: VideoTranscriptMeta = {
    platform,
    url,
    title: normalizeText(candidate?.title),
    author: normalizeText(candidate?.author),
    description: normalizeText(candidate?.description),
    durationSeconds: normalizeDuration(candidate?.durationSeconds),
    thumbnailUrl: normalizeText(candidate?.thumbnailUrl),
  };
  return {
    meta,
    candidate,
    selection: candidate ? (candidates?.subtitleSelection ?? null) : null,
    response: candidates?.response,
  };
}

function parseYoutubeBody(bodyText: string): TranscriptCue[] {
  const body = normalizeText(bodyText);
  if (!body) return [];
  if (body.startsWith('WEBVTT')) return parseWebVtt(body);
  if (body.startsWith('{')) return parseYoutubeJson3(body);
  if (body.includes('<transcript') || body.includes('<text')) return parseYoutubeTimedtextXml(body);
  return [];
}

async function readBilibiliPlayerState(url: string, cid: string): Promise<BilibiliPlayerState | null> {
  const bvid = new URL(url).pathname.match(/^\/video\/(BV[0-9A-Za-z]+)\/$/)?.[1];
  if (!bvid || !bilibiliPlayerResponseKey(cid)) return null;
  const endpoint = new URL('https://api.bilibili.com/x/player/wbi/v2');
  endpoint.searchParams.set('bvid', bvid);
  endpoint.searchParams.set('cid', cid);
  try {
    const response = await fetch(endpoint.toString(), {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    return response.ok ? parseBilibiliPlayerStateJson(await response.text()) : null;
  } catch (_error) {
    return null;
  }
}

function resolveBilibiliSubtitleUrl(raw: string): string {
  try {
    const url = new URL(raw, 'https://www.bilibili.com/');
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();
    if (host !== 'hdslb.com' && !host.endsWith('.hdslb.com')) return '';
    if (!path.startsWith('/bfs/subtitle/') && !path.startsWith('/bfs/ai_subtitle/')) return '';
    return url.toString();
  } catch (_error) {
    return '';
  }
}

async function fetchBilibiliSubtitle(track: BilibiliSubtitleTrack): Promise<TranscriptCue[]> {
  const url = resolveBilibiliSubtitleUrl(track.url);
  if (!url) return [];
  try {
    const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return [];
    return parseBilibiliSubtitleJson(await response.text());
  } catch (_error) {
    return [];
  }
}

export async function extractVideoTranscriptFromCurrentPage(): Promise<VideoTranscriptExtraction> {
  const href = String(location.href || '');
  const platform = detectSupportedVideoPagePlatform(href);
  if (!platform) throw new Error('unsupported video page');
  const url = canonicalizeVideoUrl(href);
  const deadline = Date.now() + PLAYER_READY_TIMEOUT_MS;
  let refreshed: { cid: string; state: BilibiliPlayerState | null } | undefined;

  // Wait only for missing player evidence, never for an arbitrary delay on a ready video.
  for (;;) {
    const { meta, candidate, selection, response } = await collectPageContext(platform, url);
    const expired = Date.now() >= deadline;
    const cid = candidate?.bilibiliCid || '';
    const observed =
      platform === 'bilibili' && response?.key === bilibiliPlayerResponseKey(cid)
        ? parseBilibiliPlayerStateJson(response.bodyText)
        : null;
    const playerState = refreshed?.cid === cid ? (refreshed.state ?? observed) : observed;
    const chapters = playerState?.chapters ?? null;
    const result = (subtitleStatus: VideoSubtitleStatus, cues: TranscriptCue[] = []): VideoTranscriptExtraction => ({
      meta,
      cues,
      chapters,
      subtitleStatus,
    });

    if (candidate) {
      if (platform === 'youtube') {
        if (selection?.state === 'off') return result('off');
        if (selection?.state === 'on') {
          const key = youtubeSubtitleResponseKey(new URL(url).searchParams.get('v') || '', selection);
          if (response?.key === key) {
            const cues = parseYoutubeBody(response.bodyText);
            return result(cues.length ? 'ok' : 'unavailable', cues);
          }
        }
      } else {
        const tracks = playerState?.subtitleTracks;
        if (tracks?.length === 0 && selection?.state !== 'on') return result('empty');
        if (selection?.state === 'off' && playerState) return result('off');
        if (selection?.state === 'on') {
          const track = tracks?.find((item) => item.language === selection.language);
          if (track) {
            const cues = await fetchBilibiliSubtitle(track);
            const latest = await collectPageContext(platform, url);
            if (
              latest.candidate?.bilibiliCid !== cid ||
              latest.selection?.state !== 'on' ||
              latest.selection.language !== selection.language
            ) {
              return { ...result('unavailable'), meta: latest.meta, chapters: null };
            }
            if (cues.length) return result('ok', cues);
            // A signed subtitle URL can expire while a page remains open. Read the current index once.
            if (refreshed || !resolveBilibiliSubtitleUrl(track.url)) return result('unavailable');
          }
        }
        if (cid && !refreshed && (selection?.state === 'on' || (!playerState && (selection || expired)))) {
          refreshed = { cid, state: await readBilibiliPlayerState(url, cid) };
          assertCurrentVideo(url);
          continue;
        }
        if (selection?.state === 'off' && (refreshed?.cid === cid || expired)) return result('off');
        if (selection?.state === 'on' && refreshed) return result('unavailable');
      }
      if (expired) return result('unavailable');
    } else if (expired) {
      throw new Error('Video metadata unavailable');
    }

    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(PLAYER_READY_POLL_MS, Math.max(0, deadline - Date.now()))),
    );
    assertCurrentVideo(url);
  }
}
