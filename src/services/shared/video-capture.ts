export type VideoPlatform = 'youtube' | 'bilibili';

export type VideoChapter = {
  title: string;
  startSeconds: number;
  endSeconds: number | null;
};

export type VideoPageMetaCandidate = {
  identityUrl: string;
  bilibiliCid?: string;
  title?: string;
  author?: string;
  description?: string;
  durationSeconds?: number | null;
  thumbnailUrl?: string;
};

export type VideoSubtitleSelection =
  | { state: 'off' }
  | { state: 'on'; language: string; automatic?: boolean; translatedLanguage?: string; name?: string }
  | null;

export type VideoPageMetaCandidates = {
  state: VideoPageMetaCandidate | null;
  dom: VideoPageMetaCandidate | null;
  subtitleSelection: VideoSubtitleSelection;
  response?: { key: string; bodyText: string };
};

export type VideoSubtitleStatus = 'ok' | 'empty' | 'off' | 'unavailable';

export function bilibiliPlayerResponseKey(cid: string): string {
  return /^\d+$/.test(cid) ? JSON.stringify(['bilibili-player', cid]) : '';
}

export function youtubeSubtitleResponseKey(
  videoId: string,
  selection: Extract<VideoSubtitleSelection, { state: 'on' }>,
): string {
  if (!videoId || !selection.language) return '';
  return JSON.stringify([
    'youtube-timedtext',
    videoId,
    selection.language,
    selection.automatic === true,
    selection.translatedLanguage || '',
    selection.name || '',
  ]);
}

export function videoResponseKey(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (_error) {
    return '';
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
  const params = url.searchParams;
  if (url.hostname === 'api.bilibili.com' && url.pathname === '/x/player/wbi/v2') {
    return bilibiliPlayerResponseKey(params.get('cid') || '');
  }
  if ((url.hostname !== 'youtube.com' && url.hostname !== 'www.youtube.com') || url.pathname !== '/api/timedtext')
    return '';
  return youtubeSubtitleResponseKey(params.get('v') || '', {
    state: 'on',
    language: params.get('lang') || '',
    automatic: params.get('kind') === 'asr',
    translatedLanguage: params.get('tlang') || '',
    name: params.get('name') || '',
  });
}
