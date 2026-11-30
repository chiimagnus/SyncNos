import type { VideoPageMetaCandidates, VideoSubtitleSelection } from '@services/shared/video-capture';

const DEFAULT_META_TIMEOUT_MS = 1200;

function randomId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof (crypto as any).randomUUID === 'function') {
      return (crypto as any).randomUUID();
    }
  } catch (_e) {
    // ignore
  }
  return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function readSubtitleSelection(value: unknown): VideoSubtitleSelection {
  if (!value || typeof value !== 'object') return null;
  const selection = value as Record<string, unknown>;
  if (selection.state === 'off') return { state: 'off' };
  if (selection.state !== 'on' || typeof selection.language !== 'string' || !selection.language.trim()) return null;
  return {
    state: 'on',
    language: selection.language.trim(),
    ...(typeof selection.automatic === 'boolean' ? { automatic: selection.automatic } : {}),
    ...(typeof selection.translatedLanguage === 'string' ? { translatedLanguage: selection.translatedLanguage } : {}),
    ...(typeof selection.name === 'string' ? { name: selection.name } : {}),
  };
}

export function requestVideoPageMeta(): Promise<VideoPageMetaCandidates | null> {
  const requestId = randomId();

  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (value: VideoPageMetaCandidates | null) => {
      window.removeEventListener('message', onMessage);
      if (timer != null) clearTimeout(timer);
      resolve(value);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data: any = event.data;
      if (!data || data.__syncnos !== true || data.type !== 'SYNCNOS_VIDEO_META_RESPONSE') return;
      if (String(data.requestId || '') !== requestId) return;
      const meta = data.meta;
      if (!meta || typeof meta !== 'object') {
        finish(null);
        return;
      }
      finish({
        state: meta.state && typeof meta.state === 'object' ? meta.state : null,
        dom: meta.dom && typeof meta.dom === 'object' ? meta.dom : null,
        subtitleSelection: readSubtitleSelection(meta.subtitleSelection),
        ...(typeof meta.response?.key === 'string' && typeof meta.response.bodyText === 'string'
          ? { response: { key: meta.response.key, bodyText: meta.response.bodyText } }
          : {}),
      });
    };

    window.addEventListener('message', onMessage);
    timer = setTimeout(() => finish(null), DEFAULT_META_TIMEOUT_MS);

    try {
      window.postMessage({ __syncnos: true, type: 'SYNCNOS_VIDEO_META_REQUEST', requestId }, '*');
    } catch (_error) {
      finish(null);
    }
  });
}
