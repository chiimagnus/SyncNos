import { markdownToSemanticText } from '@services/shared/markdown-semantic-text';

export function inEditMode(root: ParentNode | null): boolean {
  if (!root) return false;
  const ownerDocument =
    (root as any).ownerDocument || ((root as any).nodeType === 9 ? (root as any) : null) || globalThis.document;
  const activeElement = ownerDocument?.activeElement || null;
  return !!activeElement && activeElement.tagName === 'TEXTAREA' && root.contains(activeElement);
}

export function renderedElementText(element: Element | null | undefined): string {
  if (!element) return '';
  const innerText = typeof (element as any).innerText === 'string' ? String((element as any).innerText) : '';
  const raw = innerText.trim() ? innerText : String(element.textContent || '');
  return raw.replace(/\s+/g, ' ').trim();
}

export function compactConversationTitle(value: unknown, maxLength = 56): string {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  const max = Number.isFinite(Number(maxLength)) ? Math.max(8, Math.floor(Number(maxLength))) : 56;
  if (!text || text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

export function firstUserMessageTitle(messages: unknown, maxLength = 56): string {
  const list = Array.isArray(messages) ? messages : [];
  const firstUser = list.find((message) => message && String(message.role || '').toLowerCase() === 'user');
  if (!firstUser) return '';
  const text = String(firstUser.contentText || '').trim();
  const markdown = String(firstUser.contentMarkdown || '').trim();
  const semantic = text || (markdown ? markdownToSemanticText(markdown, { includeImageAlt: true }) : '');
  return compactConversationTitle(semantic, maxLength);
}

function isHttpUrl(url: unknown): boolean {
  const text = String(url || '').trim();
  return /^https?:\/\//i.test(text);
}

function isDataImageUrl(url: unknown): boolean {
  const text = String(url || '').trim();
  if (!text) return false;
  return /^data:image\/[a-z0-9.+-]+(?:;charset=[a-z0-9._-]+)?(?:;base64)?,/i.test(text);
}

function parseSrcset(srcset: unknown, allowBlob = false): Array<{ url: string; score: number }> {
  const raw = String(srcset || '').trim();
  if (!raw) return [];
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const output: Array<{ url: string; score: number }> = [];
  for (const item of items) {
    const parts = item.split(/\s+/).filter(Boolean);
    const url = parts[0] ? String(parts[0]).trim() : '';
    if (!isHttpUrl(url) && !(allowBlob && isBlobUrl(url))) continue;

    const descriptor = parts[1] ? String(parts[1]).trim() : '';
    let score = 0;
    const descriptorMatch = descriptor.match(/^(\d+(?:\.\d+)?)(w|x)$/i);
    if (descriptorMatch) {
      score = Number(descriptorMatch[1]) || 0;
      if (String(descriptorMatch[2]).toLowerCase() === 'x') score *= 10_000;
    }
    output.push({ url, score });
  }
  output.sort((left, right) => (right.score || 0) - (left.score || 0));
  return output;
}

function isBlobUrl(url: unknown): boolean {
  return /^blob:/i.test(String(url || '').trim());
}

function bestImageUrl(image: HTMLImageElement, allowLocalImages = false): string {
  if (!image) return '';
  const current = image.currentSrc ? String(image.currentSrc).trim() : '';
  const accepted = (url: string) => isHttpUrl(url) || (allowLocalImages && (isBlobUrl(url) || isDataImageUrl(url)));
  if (accepted(current)) return current;

  const srcset = image.getAttribute ? image.getAttribute('srcset') : '';
  const fromSrcset = parseSrcset(srcset, allowLocalImages);
  if (fromSrcset.length) return fromSrcset[0].url;

  const src = image.src
    ? String(image.src).trim()
    : image.getAttribute
      ? String(image.getAttribute('src') || '').trim()
      : '';
  if (accepted(src)) return src;
  return '';
}

export function extractImageUrlsFromElement(
  element: ParentNode | null,
  options: { allowLocalImages?: boolean; filter?: (image: HTMLImageElement) => boolean } = {},
): string[] {
  if (!element || typeof (element as any).querySelectorAll !== 'function') return [];
  const images = Array.from(element.querySelectorAll('img'));
  const seen = new Set<string>();
  const output: string[] = [];
  for (const image of images) {
    if (options.filter && !options.filter(image)) continue;
    const url = bestImageUrl(image, options.allowLocalImages);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    output.push(url);
  }
  return output;
}

export function extractBlobImageUrlsFromElement(element: ParentNode | null): string[] {
  if (!element?.querySelectorAll) return [];
  const urls = new Set<string>();
  for (const image of element.querySelectorAll('img')) {
    const candidates = [
      image.currentSrc,
      image.src,
      ...String(image.getAttribute('srcset') || '')
        .split(',')
        .map((item) => item.trim().split(/\s+/)[0]),
    ];
    const url = candidates.find(isBlobUrl);
    if (url) urls.add(url);
  }
  return Array.from(urls);
}

type BlobImageReadResult =
  | { ok: true; dataUrl: string; bytes: number }
  | {
      ok: false;
      warning:
        | 'inline_images_fetch_unavailable'
        | 'inline_images_fetch_failed'
        | 'inline_images_non_image_blob'
        | 'inline_images_empty_blob'
        | 'inline_images_encode_failed';
    };

export async function readDomBlobImage(
  window: Window & typeof globalThis,
  blobUrl: string,
): Promise<BlobImageReadResult> {
  const fetchFn = window.fetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, warning: 'inline_images_fetch_unavailable' };
  if (!isBlobUrl(blobUrl)) return { ok: false, warning: 'inline_images_fetch_failed' };
  try {
    const response = await fetchFn(blobUrl);
    if (!response || response.ok === false) return { ok: false, warning: 'inline_images_fetch_failed' };
    const blob = await response.blob();
    if (!/^image\//i.test(blob.type)) return { ok: false, warning: 'inline_images_non_image_blob' };
    if (!blob.size) return { ok: false, warning: 'inline_images_empty_blob' };
    const FileReaderCtor = window.FileReader || globalThis.FileReader;
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReaderCtor();
      reader.onerror = reader.onabort = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result || ''));
      reader.readAsDataURL(blob);
    });
    if (!isDataImageUrl(dataUrl)) return { ok: false, warning: 'inline_images_encode_failed' };
    return { ok: true, dataUrl, bytes: blob.size };
  } catch {
    return { ok: false, warning: 'inline_images_fetch_failed' };
  }
}

export function appendImageMarkdown(
  markdown: unknown,
  imageUrls: unknown[],
  options?: { allowDataImageUrls?: boolean },
): string {
  const base = String(markdown || '').trimEnd();
  const urls = Array.isArray(imageUrls) ? imageUrls.map((url) => String(url || '').trim()).filter(Boolean) : [];
  const normalized = urls.filter(
    (url) => isHttpUrl(url) || (options?.allowDataImageUrls ? isDataImageUrl(url) : false),
  );
  if (!normalized.length) return base;

  const lines: string[] = [];
  for (const url of normalized) {
    if (base && base.includes(url)) continue;
    lines.push(`![](${url})`);
  }
  if (!lines.length) return base;
  if (!base) return lines.join('\n');

  const parts = base.split('\n');
  let lastNonEmpty = '';
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const line = String(parts[index] || '').trim();
    if (!line) continue;
    lastNonEmpty = line;
    break;
  }
  const endsWithImageLine = /^!\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)\s*$/.test(lastNonEmpty);
  const separator = endsWithImageLine ? '\n' : '\n\n';
  return `${base}${separator}${lines.join('\n')}`;
}
