import { canonicalizeVideoUrl } from '@services/url-cleaning/video-url';
import { classifyVideoResponseUrl } from '@services/shared/video-capture';

type StoreResponse = {
  url: string;
  pageUrl: string;
  bodyText: string;
  requestSequence: number;
};

type VideoTranscriptBridgeStore = {
  responses: StoreResponse[];
};

const STORE_KEY = '__SYNCNOS_VIDEO_TRANSCRIPT_BRIDGE__';

function getStore(): VideoTranscriptBridgeStore {
  const anyGlobal = globalThis as any;
  const existing = anyGlobal[STORE_KEY] as VideoTranscriptBridgeStore | undefined;
  if (existing && Array.isArray(existing.responses)) return existing;
  const created: VideoTranscriptBridgeStore = { responses: [] };
  anyGlobal[STORE_KEY] = created;
  return created;
}

function pushResponse(store: VideoTranscriptBridgeStore, next: unknown) {
  const input = next && typeof next === 'object' ? (next as Record<string, unknown>) : {};
  const url = String(input.url || '').trim();
  const pageUrl = String(input.pageUrl || '').trim();
  const bodyText = String(input.bodyText || '');
  const kind = classifyVideoResponseUrl(url);
  const requestSequence = Number(input.requestSequence);
  const current = canonicalizeVideoUrl(location.href);
  if (
    !kind ||
    !pageUrl ||
    !current ||
    canonicalizeVideoUrl(pageUrl) !== current ||
    !Number.isSafeInteger(requestSequence) ||
    requestSequence <= 0
  )
    return;
  // Keep only responses from the current video, and do not let late completions overwrite a newer request.
  store.responses = store.responses.filter((item) => canonicalizeVideoUrl(item.pageUrl) === current);
  const response = { url, pageUrl, bodyText, requestSequence };
  const index = store.responses.findIndex((item) => classifyVideoResponseUrl(item.url) === kind);
  if (index < 0) store.responses.push(response);
  else if (store.responses[index]!.requestSequence < requestSequence) store.responses[index] = response;
}

export default defineContentScript({
  matches: ['https://www.youtube.com/*', 'https://youtu.be/*', 'https://www.bilibili.com/*', 'https://bilibili.com/*'],
  runAt: 'document_start',
  main() {
    const store = getStore();

    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window) return;
      const data: any = event.data;
      if (!data || data.__syncnos !== true || data.type !== 'SYNCNOS_VIDEO_INTERCEPTED') return;
      pushResponse(store, data);
    });
  },
});
