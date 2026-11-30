import type { CollectorDefinition } from '@collectors/collector-contract.ts';
import type { CollectorEnv } from '@collectors/collector-env.ts';
import {
  appendImageMarkdown,
  extractImageUrlsFromElement,
  extractBlobImageUrlsFromElement,
  readDomBlobImage,
  firstUserMessageTitle,
  inEditMode as inEditModeUtil,
  renderedElementText,
} from '@collectors/collector-utils.ts';
import doubaoMarkdown from '@collectors/doubao/doubao-markdown.ts';
import {
  addPreparedReason,
  createPreparedAccumulator,
  createPreparedCaptureConsumer,
  createScrollRootRestorer,
  finishPreparedCapture,
  mergePreparedRecords,
  runVirtualizedPass,
  type PreparedAccumulator,
} from '@collectors/virtualized-chat/virtualized-chat-sweep.ts';

export function createDoubaoCollectorDef(env: CollectorEnv): CollectorDefinition {
  const consumePreparedCapture = createPreparedCaptureConsumer<any>('doubao');
  function matches(loc: any): any {
    const hostname = loc && loc.hostname ? loc.hostname : env.location.hostname;
    return /(^|\.)doubao\.com$/.test(hostname);
  }

  function findConversationIdFromUrl(): string {
    try {
      const match = String(env.location.pathname || '').match(/^\/chat\/(?!local(?:\/|$))([^/?#]+)/);
      return match?.[1] ? decodeURIComponent(match[1]) : '';
    } catch (_error) {
      return '';
    }
  }

  function isValidConversationUrl(): any {
    return !!findConversationIdFromUrl();
  }

  function isConversationSurfaceUrl(): boolean {
    try {
      return /^\/chat(?:\/|$)/.test(env.location.pathname || '');
    } catch (_error) {
      return false;
    }
  }

  function findConversationKey(): any {
    return findConversationIdFromUrl();
  }

  function findTitle(messages: any[]): string {
    const currentPath = String(env.location.pathname || '').replace(/\/+$/, '') || '/';
    const current = Array.from(env.document.querySelectorAll("a[aria-current='page'][href]")).find((link) => {
      try {
        const url = new URL(String(link.getAttribute('href') || ''), env.location.href);
        return (url.pathname.replace(/\/+$/, '') || '/') === currentPath;
      } catch (_error) {
        return false;
      }
    });
    const currentText = env.normalize.normalizeText(renderedElementText(current)).trim();
    if (currentText) return currentText;
    return firstUserMessageTitle(messages) || '豆包';
  }

  function getConversationRoot(): any {
    return (
      env.document.querySelector("[aria-label='doc_editor']") ||
      env.document.querySelector("[class*='message-list-']") ||
      env.document.querySelector('main') ||
      env.document.body
    );
  }

  function inEditMode(root: any): any {
    return inEditModeUtil(root);
  }

  type InlineImageContext = {
    blobUrlCache: Map<string, string>;
    streamingAssistantCount: number;
    warningFlags: Set<string>;
  };

  function createInlineImageContext(): InlineImageContext {
    return {
      blobUrlCache: new Map(),
      streamingAssistantCount: 0,
      warningFlags: new Set(),
    };
  }

  async function inlineBlobImageUrl(blobUrl: string, ctx: InlineImageContext): Promise<string | null> {
    const cached = ctx.blobUrlCache.get(blobUrl);
    if (cached) return cached;
    const result = await readDomBlobImage(env.window, blobUrl);
    if (!result.ok) {
      ctx.warningFlags.add(result.warning);
      return null;
    }
    ctx.blobUrlCache.set(blobUrl, result.dataUrl);
    return result.dataUrl;
  }

  async function extractImageUrlsIncludingBlobImages(
    element: ParentNode | null,
    ctx: InlineImageContext,
  ): Promise<string[]> {
    const httpUrls = extractImageUrlsFromElement(element);
    const blobUrls = extractBlobImageUrlsFromElement(element);
    if (!blobUrls.length) return httpUrls;

    const dataUrls: string[] = [];
    for (const blobUrl of blobUrls) {
      const dataUrl = await inlineBlobImageUrl(blobUrl, ctx);
      if (dataUrl) dataUrls.push(dataUrl);
    }

    const merged = httpUrls.concat(dataUrls);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const url of merged) {
      const t = String(url || '').trim();
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  function detectModernRole(messageRow: any): 'user' | 'assistant' | null {
    if (!messageRow) return null;

    const host = messageRow.closest?.('.flex.flex-col.flex-grow') || messageRow.parentElement || messageRow;
    const hasSendActionBar = !!host?.querySelector?.("[data-foundation-type='send-message-action-bar']");
    const hasReceiveActionBar = !!host?.querySelector?.("[data-foundation-type='receive-message-action-bar']");
    if (hasSendActionBar && !hasReceiveActionBar) return 'user';
    if (hasReceiveActionBar && !hasSendActionBar) return 'assistant';

    const classText = String(messageRow.className || '');
    if (/\bjustify-end\b/.test(classText)) return 'user';

    if (messageRow.closest?.("[data-copy-telemetry='right_click_copy']")) return 'assistant';

    const hasUserBubble = !!messageRow.querySelector?.(".bg-g-send-msg-bubble-bg, [class*='send-msg-bubble']");
    if (hasUserBubble) return 'user';

    const hasAssistantMarkdown = !!messageRow.querySelector?.('.flow-markdown-body, [class*="flow-markdown-body"]');
    if (hasAssistantMarkdown) return 'assistant';

    return null;
  }

  function attachmentMarkdown(row: Element): string {
    const names = Array.from(
      row.querySelectorAll("[data-testid='attachment_file_item'] [data-testid='message_nested_content_file_name']"),
    )
      .map((node) => env.normalize.normalizeText(String(node.textContent || '')).trim())
      .filter(Boolean);
    return Array.from(new Set(names))
      .map((name) => `Attachment: ${name}`)
      .join('\n\n');
  }

  async function collectModernMessages(ctx: InlineImageContext): Promise<any[]> {
    ctx.streamingAssistantCount = 0;
    const root = getConversationRoot();
    if (!root) return [];
    if (inEditMode(root)) return [];

    const messageRows: any[] = Array.from(root.querySelectorAll('[data-message-id]')) as any[];
    if (!messageRows.length) return [];

    const out = [];
    const seenMessageIds = new Set<string>();
    let seq = 0;
    for (const row of messageRows) {
      const messageId = String(row.getAttribute?.('data-message-id') || '').trim();
      if (!messageId) continue;
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.add(messageId);

      const role = detectModernRole(row);
      if (!role) continue;
      if (role === 'assistant' && row.querySelector("[data-streaming='true']")) {
        ctx.streamingAssistantCount += 1;
        continue;
      }

      const textEl =
        role === 'user'
          ? row.querySelector(
              "[data-testid='message_text_content'], .bg-g-send-msg-bubble-bg, [class*='send-msg-bubble']",
            ) || row
          : row.querySelector(
              "[data-testid='message_text_content'], .flow-markdown-body, [class*='flow-markdown-body']",
            ) || row;

      const fallbackText = env.normalize.normalizeText((textEl as any).innerText || textEl.textContent || '');
      const text = role === 'assistant' ? doubaoMarkdown.extractAssistantText(textEl) || fallbackText : fallbackText;

      const imageScope = role === 'assistant' ? row.closest?.("[data-copy-telemetry='right_click_copy']") || row : row;
      const imageUrls = await extractImageUrlsIncludingBlobImages(imageScope, ctx);
      const attachments = attachmentMarkdown(row);
      if (!text && !attachments && !imageUrls.length) continue;
      const renderedMarkdown =
        role === 'assistant' ? doubaoMarkdown.extractAssistantMarkdown(textEl) || text || '' : text || '';
      const baseMarkdown = [attachments, renderedMarkdown].filter(Boolean).join('\n\n');
      const contentMarkdown = appendImageMarkdown(baseMarkdown, imageUrls, { allowDataImageUrls: true });

      out.push({
        messageKey: `doubao_${messageId}`,
        role,
        contentMarkdown,
        sequence: seq,
        updatedAt: Date.now(),
      });
      seq += 1;
    }

    return out;
  }

  function currentIdentity(): string {
    const conversationKey = findConversationIdFromUrl();
    return matches(env.location) && conversationKey ? `${env.location.hostname}/chat/${conversationKey}` : '';
  }

  function getScrollSeed(): Element | null {
    const root = getConversationRoot();
    return root?.querySelector('.scroller') || root;
  }

  function readMessageKeys(streamingOnly = false): string[] {
    return Array.from(getConversationRoot()?.querySelectorAll('[data-message-id]') || [])
      .filter(
        (row: any) =>
          !streamingOnly || (detectModernRole(row) === 'assistant' && row.querySelector("[data-streaming='true']")),
      )
      .map((row: any) => String(row.getAttribute('data-message-id') || '').trim())
      .filter(Boolean)
      .map((id) => `doubao_${id}`);
  }

  async function harvestCurrentInto(accumulator: PreparedAccumulator<any>, ctx: InlineImageContext) {
    const messages = await collectModernMessages(ctx);
    return mergePreparedRecords(
      accumulator,
      messages.map((message) => ({
        key: message.messageKey,
        turnKey: message.messageKey,
        withinTurn: 0,
        fingerprint: env.normalize.fnv1a32(`${message.role}\u001f${message.contentMarkdown}`),
        payload: message,
      })),
    );
  }

  async function prepareManualCapture(options: any = {}): Promise<any | null> {
    if (!matches({ hostname: env.location.hostname }) || !isValidConversationUrl()) return null;
    if (inEditMode(getConversationRoot())) return null;
    const identity = currentIdentity();
    const accumulator = createPreparedAccumulator<any>({
      source: 'doubao',
      conversationKey: findConversationKey(),
      identityVerified: !!identity,
      identityGuard: { route: identity, durableId: findConversationKey() },
    });
    addPreparedReason(accumulator, 'top_not_reached');
    const ctx = createInlineImageContext();
    const runtime = { document: env.document, window: env.window };
    const sampleIdentity = () => (currentIdentity() === identity ? identity : null);
    const restorer = createScrollRootRestorer({ ...runtime, getSeed: getScrollSeed, sampleIdentity });
    const now = options.now || Date.now;
    try {
      const pass = await runVirtualizedPass(
        runtime,
        {
          getScrollSeed,
          sampleIdentity,
          readDescriptorKeys: () => readMessageKeys(),
          readUnresolvedKeys: () => readMessageKeys(true),
          harvest: (target) => harvestCurrentInto(target, ctx),
        },
        accumulator,
        { ...options, deadline: now() + Math.min(300_000, Math.max(1, Number(options.totalDeadlineMs) || 300_000)) },
      );
      accumulator.sweepMetrics = { steps: pass.steps, reachedBottom: pass.reachedBottom };
    } finally {
      if (!restorer.restore().restored) addPreparedReason(accumulator, 'restore_failed');
    }
    if (!sampleIdentity()) return null;
    await harvestCurrentInto(accumulator, ctx);
    if (!sampleIdentity()) return null;
    return { ...finishPreparedCapture(accumulator), warningFlags: Array.from(ctx.warningFlags) };
  }

  async function capture(options: any = {}): Promise<any> {
    if (!matches({ hostname: env.location.hostname }) || !isValidConversationUrl()) return null;
    if (inEditMode(getConversationRoot())) return null;
    const identity = currentIdentity();
    const ctx = createInlineImageContext();
    const accumulator = createPreparedAccumulator<any>({
      source: 'doubao',
      conversationKey: findConversationKey(),
      identityVerified: !!identity,
      identityGuard: { route: identity, durableId: findConversationKey() },
    });
    addPreparedReason(accumulator, 'top_not_reached');
    if (options.manual === true) {
      const prepared: any = consumePreparedCapture(options.preparedCapture);
      if (!prepared || prepared.identityGuard.route !== identity) return null;
      for (const reason of prepared.reasons) addPreparedReason(accumulator, reason);
      accumulator.sweepMetrics = prepared.metrics;
      mergePreparedRecords(accumulator, prepared.records);
      for (const flag of prepared.warningFlags || []) ctx.warningFlags.add(flag);
    }
    await harvestCurrentInto(accumulator, ctx);
    if (currentIdentity() !== identity) return null;
    if (ctx.streamingAssistantCount) addPreparedReason(accumulator, 'unresolved_turn');
    const prepared = finishPreparedCapture(accumulator);
    const messages = prepared.records.map((record, sequence) => ({ ...record.payload, sequence }));
    if (!messages.length) return null;
    return {
      conversation: {
        sourceType: 'chat',
        source: 'doubao',
        conversationKey: findConversationKey(),
        title: findTitle(messages),
        url: env.location.href,
        warningFlags: Array.from(ctx.warningFlags),
      },
      messages,
      captureMeta: {
        completeness: 'partial',
        identityVerified: true,
        reasons: prepared.reasons,
        metrics: { ...prepared.metrics, streamingAssistantCount: ctx.streamingAssistantCount },
      },
    };
  }

  const collector = {
    capture,
    isCaptureAvailable: isConversationSurfaceUrl,
    getRoot: getConversationRoot,
    prepareManualCapture,
  };
  return { id: 'doubao', matches, collector };
}
