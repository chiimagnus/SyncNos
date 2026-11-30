import type { CollectorDefinition } from '@collectors/collector-contract.ts';
import type { CollectorEnv } from '@collectors/collector-env.ts';
import {
  appendImageMarkdown,
  extractImageUrlsFromElement,
  readDomBlobImage,
  firstUserMessageTitle,
  renderedElementText,
} from '@collectors/collector-utils.ts';
import chatgptMarkdown, { isChatgptNonContentImageUrl } from '@collectors/chatgpt/chatgpt-markdown.ts';
import { isCanonicalChatgptHostname, parseChatgptDurableConversationRoute } from '@services/shared/chatgpt-route';
import { composeThinkingMarkdown } from '@services/shared/thinking-block';
import {
  addPreparedReason,
  createPreparedAccumulator,
  finishPreparedCapture,
  mergePreparedRecords,
  createPreparedCaptureConsumer,
  runVirtualizedSweep,
  type PreparedAccumulator,
  type VirtualizedBoundary,
  type VirtualizedBoundaryState,
  type PreparedIdentityGuard,
  type PreparedMessageRecord,
} from '@collectors/virtualized-chat/virtualized-chat-sweep.ts';

const CHATGPT_TURN_SELECTOR = '[data-turn-key], [data-turn-id][data-turn]';
const CHATGPT_MESSAGE_UNIT_SELECTOR = '[data-chatgpt-search-unit-key][data-chatgpt-search-message-ids]';
const CHATGPT_ASSISTANT_PRIMARY_SELECTOR =
  "[data-markdown-text-style='assistant-message'][data-markdown-text-tone='primary']";

function turnKeyOf(el: any): string {
  const turn = el?.closest?.(CHATGPT_TURN_SELECTOR);
  return String(turn?.getAttribute?.('data-turn-key') || turn?.getAttribute?.('data-turn-id') || '').trim();
}

export function createChatgptCollectorDef(env: CollectorEnv): CollectorDefinition {
  const consumePreparedCapture = createPreparedCaptureConsumer<any>('chatgpt');

  function findDeepResearchIframe(wrapper: any): any | null {
    if (!wrapper || !wrapper.querySelector) return null;
    const nodes = Array.from(wrapper.querySelectorAll("iframe[title='internal://deep-research']")) as any[];
    if (!nodes.length) return null;
    if (nodes.length === 1) return nodes[0];

    // Some turns keep multiple deep-research iframes in the DOM (stale duplicates). Prefer the most visible one.
    let best: any | null = null;
    let bestArea = -1;
    for (const node of nodes) {
      if (!node || typeof node.getBoundingClientRect !== 'function') continue;
      let rect: any = null;
      try {
        rect = node.getBoundingClientRect();
      } catch (_e) {
        rect = null;
      }
      const width = Number(rect?.width) || 0;
      const height = Number(rect?.height) || 0;
      const area = width * height;
      if (!area) continue;
      try {
        const style = env.window?.getComputedStyle ? env.window.getComputedStyle(node) : null;
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue;
      } catch (_e) {
        // ignore
      }
      if (area > bestArea) {
        bestArea = area;
        best = node;
      }
    }

    return best || nodes[0] || null;
  }

  function matches(loc: any): any {
    const hostname = loc && loc.hostname ? loc.hostname : env.location.hostname;
    return isCanonicalChatgptHostname(hostname);
  }

  function findConversationIdFromUrl(): any {
    return parseChatgptDurableConversationRoute(env.location.href)?.conversationId || '';
  }

  function findShareIdFromUrl(): string {
    const match = env.location.pathname.match(/^\/share\/([^/?#]+)/);
    return match?.[1] ? String(match[1]) : '';
  }

  function isConversationSurfaceUrl(): boolean {
    const pathname = String(env.location.pathname || '/').replace(/\/+$/, '') || '/';
    return (
      pathname === '/' ||
      !!parseChatgptDurableConversationRoute(env.location.href) ||
      /^\/share\/[^/]+$/.test(pathname) ||
      /^\/g\/[^/]+$/.test(pathname)
    );
  }

  function normalizedRoute(): string {
    const pathname = String(env.location.pathname || '/').replace(/\/+$/, '') || '/';
    const hostPath = `${String(env.location.hostname || '').toLowerCase()}${pathname}`;
    if (findConversationIdFromUrl() || findShareIdFromUrl()) return hostPath;
    const search = String(env.location.search || '');
    return `${hostPath}${search}`;
  }

  function hashStableIdentity(value: string): string {
    return String(env.normalize.fnv1a32(value));
  }

  function directMessageId(element: any): string {
    const messageId = String(
      element?.getAttribute?.('data-message-id') || element?.getAttribute?.('data-chatgpt-selection-message-id') || '',
    ).trim();
    if (messageId) return messageId;
    const ids = searchMessageIds(element);
    return ids.length === 1 ? ids[0] : '';
  }

  function searchMessageIds(element: any): string[] {
    return Array.from(
      new Set(
        String(element?.getAttribute?.('data-chatgpt-search-message-ids') || '')
          .trim()
          .split(/\s+/)
          .filter(Boolean),
      ),
    );
  }

  function stableManualMessageKey(element: any, role: string): string {
    const directId = directMessageId(element);
    if (directId) return directId;
    if (role === 'assistant' && element?.matches?.('[data-turn-key]')) {
      const turnKey = turnKeyOf(element);
      if (turnKey) return `chatgpt_turn_${turnKey}_assistant`;
    }
    return '';
  }

  function readTurnShells(root: any): any[] {
    if (!root?.querySelectorAll) return [];
    return (Array.from(root.querySelectorAll(CHATGPT_TURN_SELECTOR)) as any[]).filter(
      (turn) => !turn.parentElement?.closest?.(CHATGPT_TURN_SELECTOR),
    );
  }

  function sampleIdentityGuard(root: any): PreparedIdentityGuard {
    const durableId = findConversationIdFromUrl() || findShareIdFromUrl();
    const route = normalizedRoute();
    if (durableId) return { route, durableId, anchors: [], topAnchor: '' };
    const anchors: string[] = [];
    const seen = new Set<string>();
    const push = (value: unknown) => {
      const anchor = String(value || '').trim();
      if (!anchor || seen.has(anchor)) return;
      seen.add(anchor);
      anchors.push(anchor);
    };
    for (const turn of readTurnShells(root)) {
      if (!turn.hasAttribute?.('data-turn-key') || !turn.querySelector?.(CHATGPT_MESSAGE_UNIT_SELECTOR)) continue;
      const turnId = turnKeyOf(turn);
      if (turnId) push(`turn:${turnId}`);
    }
    for (const wrapper of getTurnWrappers(root).wrappers) {
      const role = roleFromWrapper(wrapper);
      push(stableManualMessageKey(wrapper, role));
    }
    const topAnchor = anchors[0] || '';
    return { route, durableId, anchors, topAnchor };
  }

  function identityConversationKey(guard: PreparedIdentityGuard): string {
    if (guard.durableId) return guard.durableId;
    return guard.topAnchor ? `chatgpt_${hashStableIdentity(guard.topAnchor)}` : '';
  }

  function mergeIdentityAnchors(target: PreparedIdentityGuard, current: PreparedIdentityGuard): void {
    const seen = new Set(target.anchors);
    for (const anchor of current.anchors) {
      if (!anchor || seen.has(anchor)) continue;
      seen.add(anchor);
      target.anchors.push(anchor);
    }
  }

  function createIdentitySampler(expected: PreparedIdentityGuard): () => string | null {
    const stableIdentity = expected.route
      ? `${expected.route}|${expected.durableId ? `durable:${expected.durableId}` : 'temporary-session'}`
      : '';
    return () => {
      if (!stableIdentity || normalizedRoute() !== expected.route) return null;
      const currentDurableId = findConversationIdFromUrl() || findShareIdFromUrl();
      if (expected.durableId || currentDurableId) {
        return expected.durableId && currentDurableId === expected.durableId ? stableIdentity : null;
      }
      return stableIdentity;
    };
  }

  function identityGuardsMatch(expected: PreparedIdentityGuard, actual: PreparedIdentityGuard): boolean {
    if (!expected || !actual || expected.route !== actual.route) return false;
    if (expected.durableId || actual.durableId) {
      return !!expected.durableId && expected.durableId === actual.durableId;
    }
    if (!expected.anchors.length || !actual.anchors.length) return false;
    const actualAnchors = new Set(actual.anchors);
    return expected.anchors.some((anchor) => actualAnchors.has(anchor));
  }

  function findTitle(messages?: any): any {
    const conversationId = findConversationIdFromUrl();
    if (conversationId) {
      const routeMatchesConversation = (link: Element) => {
        try {
          const href = String(link.getAttribute('href') || '').trim();
          if (!/^\/(?:c\/|g\/[^/]+\/c\/)/.test(href) && !/^https?:\/\/[^/]+\/(?:c\/|g\/[^/]+\/c\/)/i.test(href)) {
            return false;
          }
          const url = new URL(href, env.location.href);
          return parseChatgptDurableConversationRoute(url)?.conversationId === conversationId;
        } catch (_error) {
          return false;
        }
      };
      const links = Array.from(env.document.querySelectorAll('a[href]'));
      const active = links.find(
        (link) => link.getAttribute('aria-current') === 'page' && routeMatchesConversation(link),
      );
      const activeText = env.normalize.normalizeText(renderedElementText(active)).trim();
      if (activeText) return activeText;

      const byRoute = links.find(routeMatchesConversation);
      const routeText = env.normalize.normalizeText(renderedElementText(byRoute)).trim();
      if (routeText) return routeText;

      const pageTitle = env.normalize.normalizeText(env.document.title).trim();
      if (pageTitle && !/^(?:chatgpt|new chat)$/i.test(pageTitle)) return pageTitle;
    }

    return firstUserMessageTitle(messages) || 'ChatGPT';
  }

  function getConversationRoot(): any {
    const roots = Array.from(env.document.querySelectorAll('main')) as HTMLElement[];
    if (roots.length <= 1) return roots[0] || null;
    const rendered = (root: HTMLElement) => {
      const rect = root.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && env.window.getComputedStyle(root).visibility !== 'hidden';
    };
    const transcripts = roots.filter((root) => root.querySelector('[data-rail-chat-transcript]'));
    const conversations = roots.filter((root) => root.querySelector(CHATGPT_TURN_SELECTOR));
    return transcripts.find(rendered) || conversations.find(rendered) || transcripts[0] || conversations[0] || roots[0];
  }

  function getConversationScrollSeed(): any {
    const root = getConversationRoot();
    return root?.querySelector?.('[data-app-action-timeline-scroll]') || readTurnShells(root)[0] || root;
  }

  function userContentNode(element: any): any {
    return (
      element.querySelector('[data-user-message-bubble] .whitespace-pre-wrap') ||
      element.querySelector('[data-user-message-bubble]') ||
      (element.matches?.('[data-message-author-role="user"]') && element.querySelector('.whitespace-pre-wrap')) ||
      element
    );
  }

  function aggregateNodes(nodes: any[]): any | null {
    if (!nodes.length) return null;
    if (nodes.length === 1) return nodes[0];
    const holder = env.document.createElement('div');
    for (const node of nodes) holder.appendChild(chatgptMarkdown.cloneWithControlState(node, true));
    return holder;
  }

  function assistantContentNode(element: any): any {
    if (element?.matches?.('[data-chatgpt-selection-message-id]')) return element;
    const selection = element?.querySelector?.('[data-chatgpt-selection-message-id]');
    if (selection) return selection;
    if (element?.matches?.('[data-message-author-role="assistant"]')) return element;
    const cotBodies = element?.matches?.(CHATGPT_TURN_SELECTOR) ? currentCotBodies(element) : [];
    const primary = (Array.from(element?.querySelectorAll?.(CHATGPT_ASSISTANT_PRIMARY_SELECTOR) || []) as any[]).filter(
      (node) => !cotBodies.some((body) => body?.contains?.(node)),
    );
    const aggregated = aggregateNodes(primary);
    if (aggregated) return aggregated;
    if (element?.matches?.(CHATGPT_TURN_SELECTOR))
      return element.querySelector('[data-response-body]') || element.querySelector('[data-dil-response]');
    return element?.querySelector?.("[data-markdown-text-style='assistant-message']") || element;
  }

  function extractChatgptImageUrlsForRole(element: any, role: 'user' | 'assistant'): string[] {
    const content = role === 'assistant' ? assistantContentNode(element) : element;
    return extractImageUrlsFromElement(content, {
      allowLocalImages: true,
      filter: (image) => !isExplicitlyHiddenWithin(image, content) && !image.closest('[data-markdown-copy="exclude"]'),
    }).filter((url) => !isChatgptNonContentImageUrl(url));
  }

  function hasActiveAssistantStatus(element: any): boolean {
    const turn = element?.matches?.(CHATGPT_TURN_SELECTOR) ? element : element?.closest?.(CHATGPT_TURN_SELECTOR);
    if (!turn?.querySelector) return false;
    const status = turn.querySelector("[role='status'][aria-live='polite']");
    return !!status && !isExplicitlyHiddenWithin(status, turn);
  }

  function hasFallbackAssistantActivity(turn: any): boolean {
    if (!turn?.querySelector) return false;
    if (turn.querySelector("[data-markdown-text-style='assistant-message'], [data-dil-response]")) return true;
    if (findDeepResearchIframe(turn)) return true;
    if (hasActiveAssistantStatus(turn)) return true;
    return extractChatgptImageUrlsForRole(turn, 'assistant').length > 0;
  }

  type ChatgptDescriptor = {
    key: string;
    turnKey: string;
    withinTurn: number;
    role: 'user' | 'assistant';
    fingerprint: string;
    hasDeepResearch: boolean;
    rendered: boolean;
    visible: boolean;
  };

  type ChatgptExtractionInput = ChatgptDescriptor & {
    outerHtml: string;
    imageUrls: string[];
    iframeUrl: string;
    cotOuterHtml: string;
    liveRoot: any;
  };

  function getTurnWrappers(root: any): { wrappers: any[]; unresolvedIdentity: boolean } {
    const wrappers: any[] = [];
    let unresolvedIdentity = false;
    if (!root?.querySelectorAll) return { wrappers, unresolvedIdentity };
    for (const turn of readTurnShells(root)) {
      if (turn.hasAttribute?.('data-turn-id') && !turn.hasAttribute?.('data-turn-key')) {
        const role = String(turn.getAttribute('data-turn') || '');
        if (role !== 'user' && role !== 'assistant') continue;
        const messages = (Array.from(turn.querySelectorAll(`[data-message-author-role="${role}"]`)) as any[]).filter(
          (message) => message.closest?.(CHATGPT_TURN_SELECTOR) === turn && !isExplicitlyHiddenWithin(message, turn),
        );
        wrappers.push(...(messages.length ? messages : [turn]));
        continue;
      }
      const units = (Array.from(turn.querySelectorAll(CHATGPT_MESSAGE_UNIT_SELECTOR)) as any[]).filter((unit) =>
        /:(?:user|assistant)$/.test(String(unit?.getAttribute?.('data-chatgpt-search-unit-key') || '')),
      );
      const assistantUnits = units.filter((unit) => roleFromWrapper(unit) === 'assistant');
      // A search unit can aggregate several visible replies; its list of IDs is not a message identity.
      const groupedUnits = assistantUnits.filter((unit) => !directMessageId(unit) && searchMessageIds(unit).length > 1);
      const independentUnits = units.filter((unit) => !groupedUnits.includes(unit));
      const independentAssistants = independentUnits.filter((unit) => roleFromWrapper(unit) === 'assistant');
      const coveredIds = new Set(independentAssistants.map(directMessageId).filter(Boolean));
      const selectedIds = new Set<string>();
      const selected = (Array.from(turn.querySelectorAll('[data-chatgpt-selection-message-id]')) as any[]).filter(
        (node) => {
          const id = directMessageId(node);
          if (
            !id ||
            node.closest?.(CHATGPT_TURN_SELECTOR) !== turn ||
            node.parentElement?.closest?.('[data-chatgpt-selection-message-id]') ||
            isExplicitlyHiddenWithin(node, turn) ||
            (!node.closest?.('[data-response-body]') && !groupedUnits.some((unit) => unit.contains(node))) ||
            independentAssistants.some((unit) => unit.contains(node)) ||
            coveredIds.has(id) ||
            selectedIds.has(id)
          )
            return false;
          selectedIds.add(id);
          return true;
        },
      );
      if (groupedUnits.some((unit) => searchMessageIds(unit).some((id) => !selectedIds.has(id) && !coveredIds.has(id))))
        unresolvedIdentity = true;
      if (selected.length) wrappers.push(...[...independentUnits, ...selected].sort(compareDocumentOrder));
      else {
        wrappers.push(...independentUnits);
        if (!assistantUnits.length && hasFallbackAssistantActivity(turn)) wrappers.push(turn);
      }
    }
    return { wrappers, unresolvedIdentity };
  }

  function roleFromWrapper(wrapper: any): 'user' | 'assistant' {
    const role = String(
      wrapper?.getAttribute?.('data-message-author-role') || wrapper?.getAttribute?.('data-turn') || '',
    );
    return role === 'user' || /:user$/.test(String(wrapper?.getAttribute?.('data-chatgpt-search-unit-key') || ''))
      ? 'user'
      : 'assistant';
  }

  const COT_REASONING_SELECTOR = "[data-markdown-text-style='assistant-message']";

  type CotContent = {
    text: string;
    markdown: string;
  };

  type CotAssociation = {
    semanticText: string;
    semanticMarkdown: string;
    outerHtml: string;
  };

  function compareDocumentOrder(left: any, right: any): number {
    if (left === right) return 0;
    const position = left.compareDocumentPosition(right);
    if (position & env.window.Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & env.window.Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  }

  function joinContentBlocks(values: unknown[]): string {
    return values
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .join('\n\n');
  }

  function isExplicitlyHiddenWithin(node: any, root: any): boolean {
    let current = node;
    while (current) {
      if (current.hasAttribute?.('hidden') || String(current.getAttribute?.('aria-hidden') || '') === 'true') {
        return true;
      }
      if (current === root) break;
      current = current.parentElement;
    }
    return false;
  }

  function collectCotContentBlocks(root: any): any[] {
    if (!root?.querySelectorAll) return [];
    const nodes = [
      ...(root.matches?.(COT_REASONING_SELECTOR) ? [root] : []),
      ...(Array.from(root.querySelectorAll(COT_REASONING_SELECTOR)) as any[]),
    ].filter((node) => !isExplicitlyHiddenWithin(node, root));
    return nodes.filter(
      (node, index) => !nodes.some((other, otherIndex) => otherIndex < index && other.contains?.(node)),
    );
  }

  function extractCotContent(root: any): CotContent {
    const blocks = collectCotContentBlocks(root);
    if (!blocks.length) return { text: '', markdown: '' };

    const textBlocks: string[] = [];
    const markdownBlocks: string[] = [];
    for (const block of blocks) {
      const text = String(chatgptMarkdown.extractRenderedText(block) || '').trim();
      const markdown = String(chatgptMarkdown.extractRenderedMarkdown(block) || text).trim();
      if (text) textBlocks.push(text);
      if (markdown) markdownBlocks.push(markdown);
    }
    return {
      text: joinContentBlocks(textBlocks),
      markdown: joinContentBlocks(markdownBlocks),
    };
  }

  function currentCotBodies(group: any): any[] {
    if (!group?.querySelectorAll) return [];
    const bodies: any[] = [];
    for (const start of Array.from(group.querySelectorAll('[data-chatgpt-agent-turn-start]')) as any[]) {
      const block = start?.parentElement;
      if (!block?.querySelector) continue;
      const expanded = block.querySelector("button[aria-expanded='true']");
      if (!expanded) continue;
      const body = expanded.parentElement?.nextElementSibling;
      if (!body) continue;
      bodies.push(body);
    }
    return bodies;
  }

  function buildCotAssociations(wrappers: any[], includeOuterHtml: boolean): Map<any, CotAssociation> {
    const result = new Map<any, CotAssociation>();
    const lastAssistantByTurn = new Map<any, any>();
    for (const owner of wrappers) {
      if (roleFromWrapper(owner) === 'assistant') lastAssistantByTurn.set(owner.closest(CHATGPT_TURN_SELECTOR), owner);
    }
    for (const owner of wrappers) {
      if (roleFromWrapper(owner) !== 'assistant') continue;
      const group = owner.closest(CHATGPT_TURN_SELECTOR);
      if (!group) continue;
      const responseBody = owner.closest?.('[data-response-body]');
      const bodies = [
        ...(responseBody ? currentCotBodies(responseBody) : []),
        ...(lastAssistantByTurn.get(group) === owner
          ? currentCotBodies(group).filter((body) => !body.closest?.('[data-response-body]'))
          : []),
      ];
      if (!bodies.length) continue;
      const parts = bodies.map((body) => ({ content: extractCotContent(body), body }));
      result.set(owner, {
        semanticText: joinContentBlocks(parts.map(({ content }) => content.text)),
        semanticMarkdown: joinContentBlocks(parts.map(({ content }) => content.markdown)),
        outerHtml: includeOuterHtml ? parts.map(({ body }) => String(body.outerHTML || '')).join('\n') : '',
      });
    }
    return result;
  }

  function extractCotContentFromHtml(html: string): CotContent {
    const holder = env.document.createElement('div');
    holder.innerHTML = String(html || '');
    const roots = Array.from(holder.children) as any[];
    if (!roots.length) return { text: '', markdown: '' };
    const parts = roots.map((root) => extractCotContent(root));
    return {
      text: joinContentBlocks(parts.map((part) => part.text)),
      markdown: joinContentBlocks(parts.map((part) => part.markdown)),
    };
  }

  function compactFingerprintPart(value: string): string {
    return String(env.normalize.fnv1a32(String(value || '')));
  }

  function descriptorFingerprint(input: {
    role: string;
    key: string;
    text: string;
    cotText: string;
    cotMarkdown: string;
    imageUrls: string[];
    iframeUrl: string;
  }): string {
    const imageRefs = input.imageUrls.join('|');
    const source = `${input.role}|${input.key}|${input.text.length}|${compactFingerprintPart(input.text)}|${
      input.cotText.length
    }|${compactFingerprintPart(input.cotText)}|${input.cotMarkdown.length}|${compactFingerprintPart(
      input.cotMarkdown,
    )}|${input.imageUrls.length}|${compactFingerprintPart(imageRefs)}|${compactFingerprintPart(input.iframeUrl)}`;
    return compactFingerprintPart(source);
  }

  function isVisibleWindow(wrapper: any): boolean {
    try {
      const virtualizer = wrapper?.closest?.('[data-is-intersecting]');
      const intersecting = String(virtualizer?.getAttribute?.('data-is-intersecting') || '').trim();
      if (intersecting === 'true') return true;
      if (intersecting === 'false') return false;
      const rect = wrapper?.getBoundingClientRect?.();
      const top = Number(rect?.top);
      const bottom = Number(rect?.bottom);
      const height = Number(rect?.height);
      const viewportHeight = Number(env.window?.innerHeight);
      return height > 0 && viewportHeight > 0 && bottom >= 0 && top <= viewportHeight;
    } catch (_error) {
      return false;
    }
  }

  function createCurrentExtractionInput(input: {
    wrapper: any;
    role: 'user' | 'assistant';
    key: string;
    turnKey: string;
    withinTurn: number;
    cot: CotAssociation | null;
    imageUrls: string[];
    includeInputs: boolean;
  }): ChatgptExtractionInput {
    const { wrapper, role, key, turnKey, withinTurn, cot, imageUrls, includeInputs } = input;
    const node = role === 'user' ? userContentNode(wrapper) : assistantContentNode(wrapper);
    const text = env.normalize.normalizeText(node?.innerText || node?.textContent || '');
    const hasRichGraphic = role === 'assistant' && chatgptMarkdown.hasRichGraphic(node);
    const graphicSignature = hasRichGraphic
      ? compactFingerprintPart(
          Array.from(node?.querySelectorAll?.('svg, canvas, img[data-syncnos-graphic="true"]') || [])
            .map((el: any) => String(el.outerHTML || ''))
            .join('|'),
        )
      : '';
    const iframe = role === 'assistant' ? findDeepResearchIframe(wrapper) : null;
    const iframeUrl = String(iframe?.getAttribute?.('src') || '').trim();
    const effectiveCot = role === 'assistant' && !iframe ? cot : null;
    const cotText = String(effectiveCot?.semanticText || '');
    const cotMarkdown = String(effectiveCot?.semanticMarkdown || '');
    const fallbackAssistantTurn = role === 'assistant' && wrapper?.matches?.(CHATGPT_TURN_SELECTOR);
    const hasFinalAssistantSurface = !fallbackAssistantTurn || !!node || imageUrls.length > 0 || !!iframe;
    const streaming = role === 'assistant' && hasActiveAssistantStatus(wrapper);
    const serializedRoot = fallbackAssistantTurn ? node || iframe || wrapper : wrapper;
    return {
      key,
      turnKey,
      withinTurn,
      role,
      fingerprint: descriptorFingerprint({
        role,
        key,
        text: hasRichGraphic ? `${text}|${graphicSignature}` : text,
        cotText,
        cotMarkdown,
        imageUrls,
        iframeUrl,
      }),
      hasDeepResearch: !!iframe,
      rendered:
        !streaming &&
        hasFinalAssistantSurface &&
        (!!text || !!cotText || !!cotMarkdown || imageUrls.length > 0 || !!iframe || hasRichGraphic),
      visible: isVisibleWindow(wrapper),
      outerHtml: !includeInputs
        ? ''
        : role === 'assistant' &&
            serializedRoot?.querySelector?.('input[type="checkbox"], input[type="radio"], input[type="range"], option')
          ? String(chatgptMarkdown.cloneWithControlState(serializedRoot)?.outerHTML || serializedRoot?.outerHTML || '')
          : String(serializedRoot?.outerHTML || ''),
      imageUrls,
      iframeUrl,
      cotOuterHtml: effectiveCot?.outerHtml || '',
      liveRoot: role === 'assistant' ? serializedRoot : null,
    };
  }

  function readCurrentManualWindow(
    includeInputs = false,
    sourceRoot?: any,
  ): {
    descriptors: ChatgptDescriptor[];
    inputsByKey: Map<string, ChatgptExtractionInput>;
    unresolvedIdentity: boolean;
  } {
    const root = sourceRoot ?? getConversationRoot();
    const descriptors: ChatgptDescriptor[] = [];
    const inputsByKey = new Map<string, ChatgptExtractionInput>();
    if (!root) return { descriptors, inputsByKey, unresolvedIdentity: false };
    const { wrappers, unresolvedIdentity: groupedIdentityIncomplete } = getTurnWrappers(root);
    let unresolvedIdentity = groupedIdentityIncomplete;
    const cotByOwner = buildCotAssociations(wrappers, includeInputs);
    const perTurn = new Map<string, number>();
    for (const wrapper of wrappers) {
      const role = roleFromWrapper(wrapper);
      const turnKey = turnKeyOf(wrapper);
      const withinTurn = perTurn.get(turnKey) || 0;
      perTurn.set(turnKey, withinTurn + 1);
      const imageUrls = extractChatgptImageUrlsForRole(wrapper, role);
      const key = stableManualMessageKey(wrapper, role);
      if (!directMessageId(wrapper)) unresolvedIdentity = true;
      if (!key) continue;
      const extractionInput = createCurrentExtractionInput({
        wrapper,
        role,
        key,
        turnKey,
        withinTurn,
        cot: cotByOwner.get(wrapper) || null,
        imageUrls,
        includeInputs,
      });
      const {
        outerHtml: _outerHtml,
        imageUrls: _imageUrls,
        iframeUrl: _iframeUrl,
        cotOuterHtml: _cotOuterHtml,
        liveRoot: _liveRoot,
        ...descriptor
      } = extractionInput;
      descriptors.push(descriptor);
      if (includeInputs) inputsByKey.set(key, extractionInput);
    }
    return { descriptors, inputsByKey, unresolvedIdentity };
  }

  function readCurrentDescriptors(): ChatgptDescriptor[] {
    return readCurrentManualWindow().descriptors;
  }

  function extractManualMessage(input: ChatgptExtractionInput, sequence: number): any | null {
    const holder = env.document.createElement('div');
    holder.innerHTML = input.outerHtml;
    const wrapper = holder.firstElementChild as any;
    if (!wrapper) return null;
    const node = input.role === 'user' ? userContentNode(wrapper) : assistantContentNode(wrapper);
    const raw = node?.innerText || node?.textContent || '';
    const fallbackText = env.normalize.normalizeText(raw);
    let baseMarkdown =
      input.role === 'assistant'
        ? chatgptMarkdown.extractRenderedMarkdown(node) || chatgptMarkdown.extractRenderedText(node) || fallbackText
        : fallbackText;
    if (input.hasDeepResearch) {
      baseMarkdown = input.iframeUrl ? `Deep Research (iframe): ${input.iframeUrl}` : 'Deep Research (iframe)';
    } else if (input.role === 'assistant' && input.cotOuterHtml) {
      const cot = extractCotContentFromHtml(input.cotOuterHtml);
      baseMarkdown = composeThinkingMarkdown(cot.markdown || cot.text, baseMarkdown);
    }
    if (!baseMarkdown.trim() && !input.imageUrls.length) return null;
    return {
      messageKey: input.key,
      role: input.role,
      contentMarkdown: appendImageMarkdown(baseMarkdown, input.imageUrls, { allowDataImageUrls: true }),
      ...(input.imageUrls.some((url) => /^data:image\//i.test(url))
        ? { captureMergePolicy: 'preserve-existing-content-with-images' }
        : null),
      sequence,
      updatedAt: Date.now(),
    };
  }

  function structuralTurnOrdinal(turn: any): number | null {
    const searchTurnKey = String(
      turn?.getAttribute?.('data-content-search-turn-key') ||
        turn?.querySelector?.('[data-content-search-turn-key]')?.getAttribute?.('data-content-search-turn-key') ||
        (turn?.hasAttribute?.('data-turn-id') ? turn.getAttribute('data-testid') : '') ||
        '',
    ).trim();
    const currentMatch = searchTurnKey.match(/^(?:fallback-turn-|conversation-turn-)(\d+)$/);
    if (currentMatch) {
      const index = Number(currentMatch[1]);
      return Number.isSafeInteger(index) && index >= 0 ? index : null;
    }
    return null;
  }

  const BOUNDARY_LOADING_SELECTOR =
    '[data-chatgpt-conversation-selection-target] [role="status"] [data-loading-indicator]';

  function hasBoundaryLoadingSignal(boundary: VirtualizedBoundary, root = getConversationRoot()): boolean {
    if (!root?.querySelectorAll) return false;
    const turns = readTurnShells(root);
    const edgeTurn = boundary === 'top' ? turns[0] : turns[turns.length - 1];
    const candidates: any[] = [];
    if (root.matches?.(BOUNDARY_LOADING_SELECTOR)) candidates.push(root);
    candidates.push(...(Array.from(root.querySelectorAll(BOUNDARY_LOADING_SELECTOR)) as any[]));
    for (const candidate of candidates) {
      if (!candidate || candidate.closest?.(CHATGPT_TURN_SELECTOR)) continue;
      if (isExplicitlyHiddenWithin(candidate, root)) continue;
      if (!edgeTurn) return true;
      if (candidate === root || candidate.contains?.(edgeTurn)) return true;
      const order = compareDocumentOrder(candidate, edgeTurn);
      if (boundary === 'top' ? order < 0 : order > 0) return true;
    }
    return false;
  }

  function readManualBoundaryState(boundary: VirtualizedBoundary): VirtualizedBoundaryState {
    const root = getConversationRoot();
    if (!root || env.document.visibilityState === 'hidden') return 'unverified';
    if (hasBoundaryLoadingSignal(boundary, root)) return 'pending';
    if (boundary === 'top') {
      const firstTurn = readTurnShells(root)[0];
      if (!firstTurn) return 'unverified';
      const firstTurnUnits = firstTurn
        ? (Array.from(firstTurn.querySelectorAll?.(CHATGPT_MESSAGE_UNIT_SELECTOR) || []) as any[])
        : [];
      const currentOneBasedLayout =
        !!firstTurn?.hasAttribute?.('data-turn-key') &&
        !firstTurnUnits.some((unit) => roleFromWrapper(unit) === 'assistant') &&
        hasFallbackAssistantActivity(firstTurn);
      const expectedTopOrdinal = currentOneBasedLayout ? 1 : 0;
      if (structuralTurnOrdinal(firstTurn) !== expectedTopOrdinal) return 'unverified';
    }
    return 'confirmed';
  }

  const manualAdapter = {
    readRoot: () => getConversationRoot(),
    readIdentity: () => sampleIdentityGuard(getConversationRoot()),
    readScrollSeed: () => getConversationScrollSeed(),
    readDescriptors: readCurrentDescriptors,
    readUnresolvedKeys: (descriptors = readCurrentDescriptors()) =>
      descriptors
        .filter((descriptor) => descriptor.visible && !descriptor.rendered)
        .map((descriptor) => descriptor.key),
    readBoundaryState: readManualBoundaryState,
    readWindow: () => readCurrentManualWindow(true),
  };

  async function harvestRenderedInto(
    accumulator: PreparedAccumulator<any>,
    sourceRoot: any,
    options: { newestFirst?: boolean } = {},
  ): Promise<{ added: number; updated: number }> {
    if (!accumulator.identityGuard.durableId)
      mergeIdentityAnchors(accumulator.identityGuard, manualAdapter.readIdentity());
    const detachedSnapshot = !!sourceRoot && sourceRoot !== getConversationRoot();
    const { descriptors, inputsByKey, unresolvedIdentity } = sourceRoot
      ? readCurrentManualWindow(true, sourceRoot)
      : manualAdapter.readWindow();
    if (unresolvedIdentity) addPreparedReason(accumulator, 'unstable_identity');
    const existingByKey = new Map(accumulator.records.map((record) => [record.key, record]));
    const records: PreparedMessageRecord<any>[] = [];
    const localImages = new Map<string, string>();
    for (let i = 0; i < descriptors.length; i += 1) {
      const descriptor = descriptors[i];
      if (detachedSnapshot && !descriptor.rendered) continue;
      const existing = existingByKey.get(descriptor.key);
      if (existing && existing.fingerprint === descriptor.fingerprint) {
        records.push(existing);
        continue;
      }
      const input = inputsByKey.get(descriptor.key);
      if (!input) continue;
      if (
        input.role === 'assistant' &&
        input.liveRoot &&
        !detachedSnapshot &&
        chatgptMarkdown.hasRichGraphic(input.liveRoot)
      ) {
        input.outerHtml = (await chatgptMarkdown.snapshotRichGraphics(input.liveRoot, env.window)) || input.outerHtml;
      }
      const resolvedUrls: string[] = [];
      let imageIncomplete = false;
      for (const url of input.imageUrls) {
        if (!/^blob:/i.test(url)) {
          resolvedUrls.push(url);
          continue;
        }
        const cached = localImages.get(url);
        if (cached) {
          resolvedUrls.push(cached);
          continue;
        }
        const result = await readDomBlobImage(env.window, url);
        if (result.ok) {
          localImages.set(url, result.dataUrl);
          resolvedUrls.push(result.dataUrl);
        } else {
          imageIncomplete = true;
        }
      }
      if (imageIncomplete) {
        accumulator.completeness = 'partial';
        addPreparedReason(accumulator, 'inline_images_incomplete');
        // Keep the existing record as an ordering anchor when a local image cannot be read.
        if (existing) {
          records.push(existing);
          continue;
        }
      }
      const message = extractManualMessage({ ...input, imageUrls: resolvedUrls }, i);
      if (!message) continue;
      records.push({
        key: descriptor.key,
        turnKey: descriptor.turnKey,
        withinTurn: descriptor.withinTurn,
        // A failed read must not prevent another attempt at the same DOM fingerprint.
        fingerprint: imageIncomplete ? `${input.fingerprint}:inline_images_incomplete` : input.fingerprint,
        payload: message,
      });
    }
    return mergePreparedRecords(accumulator, records, options);
  }

  async function enrichApiSnapshotWithRenderedGraphics(snapshot: any): Promise<any> {
    const expectedConversationId = String(snapshot?.conversation?.conversationKey || '').trim();
    if (!expectedConversationId || expectedConversationId !== findConversationIdFromUrl()) return snapshot;
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const originalByKey = new Map<string, string>(
      messages
        .filter((m: any) => m?.role === 'assistant')
        .map((m: any) => [String(m.messageKey), String(m.contentMarkdown || '')]),
    );
    if (!originalByKey.size || !chatgptMarkdown.hasRichGraphic(getConversationRoot())) return snapshot;
    const { inputsByKey } = readCurrentManualWindow(true);
    const updates = new Map<string, string>();
    for (const [key, input] of inputsByKey) {
      if (input.role !== 'assistant' || !input.rendered || !input.liveRoot || !originalByKey.has(key)) continue;
      if (!chatgptMarkdown.hasRichGraphic(input.liveRoot)) continue;
      const rendered = extractManualMessage(
        { ...input, outerHtml: await chatgptMarkdown.snapshotRichGraphics(input.liveRoot, env.window) },
        0,
      );
      const images = String(rendered?.contentMarkdown || '').match(
        /^!\[[^\]\n]+\]\(data:image\/png;base64,[A-Za-z0-9+/=]+\)$/gm,
      );
      if (!images?.length) continue;
      const original = originalByKey.get(key)!;
      updates.set(key, [original, ...images.filter((image) => !original.includes(image))].join('\n\n'));
    }
    if (!updates.size) return snapshot;
    if (findConversationIdFromUrl() !== expectedConversationId) {
      throw Object.assign(new Error('chatgpt_api_navigation_changed'), { code: 'chatgpt_api_navigation_changed' });
    }
    return {
      ...snapshot,
      messages: messages.map((message: any) =>
        updates.has(message.messageKey) ? { ...message, contentMarkdown: updates.get(message.messageKey) } : message,
      ),
    };
  }

  // Manual-only upward sweep. The provider re-queries after every wait; no turn/message node
  // survives across an await. Leave the user's viewport at the oldest reached position.
  async function prepareManualCapture(options: any = {}): Promise<any | null> {
    if (!matches({ hostname: env.location.hostname })) return null;
    const root = manualAdapter.readRoot();
    if (!root) return null;

    const scrollRuntime = { document: env.document, window: env.window };
    const initialIdentityGuard = manualAdapter.readIdentity();
    const sampleIdentity = createIdentitySampler(initialIdentityGuard);
    const durableConversationKey = initialIdentityGuard.durableId ? identityConversationKey(initialIdentityGuard) : '';
    const accumulator = createPreparedAccumulator<any>({
      source: 'chatgpt',
      conversationKey: durableConversationKey,
      identityVerified: !!durableConversationKey,
      identityGuard: initialIdentityGuard,
    });
    const savedTailMessageKey =
      durableConversationKey && typeof options.savedTailMessageKey === 'string'
        ? options.savedTailMessageKey.trim()
        : '';

    const mountedWindows: Element[] = [];
    const seenTurnKeys = new Set(readTurnShells(root).map(turnKeyOf));
    const collectMounted = (records: MutationRecord[]) => {
      const detached: Element[] = [];
      let discovered = false;
      for (const record of records) {
        for (const added of Array.from(record.addedNodes)) {
          if (added.nodeType !== 1 && added.nodeType !== 11) continue;
          const element = added as Element;
          const turns = [
            ...(element.matches?.(CHATGPT_TURN_SELECTOR) ? [element] : []),
            ...Array.from(element.querySelectorAll?.(CHATGPT_TURN_SELECTOR) || []),
          ] as Element[];
          for (const turn of turns) {
            if (turn.parentElement?.closest(CHATGPT_TURN_SELECTOR) || isExplicitlyHiddenWithin(turn, root)) continue;
            const key = turnKeyOf(turn);
            if (!key || seenTurnKeys.has(key)) continue;
            seenTurnKeys.add(key);
            discovered = true;
            if (!turn.isConnected) detached.push(turn);
          }
        }
      }
      if (!discovered) return;
      const snapshot = env.document.createElement('div');
      const capturedKeys = new Set<string>();
      for (const turn of [...readTurnShells(root), ...detached]) {
        if (isExplicitlyHiddenWithin(turn, root)) continue;
        const key = turnKeyOf(turn);
        if (!key || capturedKeys.has(key)) continue;
        capturedKeys.add(key);
        snapshot.appendChild(chatgptMarkdown.cloneWithControlState(turn, true));
      }
      if (snapshot.childElementCount) mountedWindows.push(snapshot);
    };
    const Observer = env.window?.MutationObserver;
    const observer = typeof Observer === 'function' ? new Observer(collectMounted) : null;
    let unstagedChanges = 0;
    const stagedFingerprints = new Map<string, string>();
    let stagingFailure: unknown;
    let windowDescriptors: ChatgptDescriptor[] = [];
    const adapter = {
      getScrollSeed: manualAdapter.readScrollSeed,
      sampleIdentity,
      readDescriptorKeys: () => {
        windowDescriptors = manualAdapter.readDescriptors();
        return windowDescriptors.map((descriptor) => descriptor.key);
      },
      readScrollAnchors: (scrollRoot: Element) => {
        const transcript = getConversationRoot();
        const viewport =
          scrollRoot === env.document.scrollingElement
            ? { top: 0, bottom: scrollRoot.clientHeight }
            : scrollRoot.getBoundingClientRect();
        const anchors = new Map<string, { top: number; bottom: number }>();
        for (const turn of readTurnShells(transcript)) {
          const key = turnKeyOf(turn);
          if (!key || isExplicitlyHiddenWithin(turn, transcript)) continue;
          const rect = turn.getBoundingClientRect();
          if (rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom) {
            anchors.set(key, { top: rect.top - viewport.top, bottom: rect.bottom - viewport.top });
          }
        }
        return anchors;
      },
      onUpwardScroll: (scrollRoot: Element) => {
        if (typeof env.window.WheelEvent === 'function') {
          scrollRoot.dispatchEvent(
            new env.window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -500, deltaMode: 0 }),
          );
        }
      },
      readUnresolvedKeys: () => manualAdapter.readUnresolvedKeys(windowDescriptors),
      readBoundaryState: manualAdapter.readBoundaryState,
      onTopConfirmed: (target: PreparedAccumulator<any>) => {
        const canonicalGuard = manualAdapter.readIdentity();
        target.identityGuard = { ...canonicalGuard, anchors: canonicalGuard.anchors.slice() };
        if (!target.conversationKey) {
          target.conversationKey = identityConversationKey(canonicalGuard);
          target.identityVerified = !!target.conversationKey;
        }
        if (!target.conversationKey) addPreparedReason(target, 'unstable_identity');
      },
      harvest: async (target: PreparedAccumulator<any>) => {
        let changed = 0;
        for (const snapshot of mountedWindows.splice(0)) {
          const changes = await harvestRenderedInto(target, snapshot, { newestFirst: true });
          changed += changes.added + changes.updated;
        }
        const changes = await harvestRenderedInto(target, null, { newestFirst: true });
        changed += changes.added + changes.updated;
        unstagedChanges += changed;
        if (
          unstagedChanges > 0 &&
          (!stagedFingerprints.size || unstagedChanges >= 16) &&
          typeof options.onBatch === 'function'
        ) {
          const guard = manualAdapter.readIdentity();
          if (!identityGuardsMatch(target.identityGuard, guard)) throw new Error('identity_changed');
          const first = target.records.findIndex((record) => stagedFingerprints.get(record.key) !== record.fingerprint);
          const last = target.records.findLastIndex(
            (record) => stagedFingerprints.get(record.key) !== record.fingerprint,
          );
          if (first >= 0) {
            const stagedRecords = target.records.slice(first, Math.min(target.records.length, last + 2));
            const snapshot = domSnapshotFromPrepared(finishPreparedCapture(target), stagedRecords);
            if (snapshot) {
              try {
                await options.onBatch(snapshot);
              } catch (error) {
                stagingFailure = error;
                throw error;
              }
              for (const record of stagedRecords) stagedFingerprints.set(record.key, record.fingerprint);
            }
          }
          unstagedChanges = 0;
        }
        return { added: changed, updated: 0 };
      },
    };
    observer?.observe(root, { subtree: true, childList: true });
    let sweep;
    let lateWindowChanged = false;
    try {
      sweep = await runVirtualizedSweep(scrollRuntime, adapter, accumulator, {
        totalDeadlineMs: options.totalDeadlineMs,
        maxSteps: options.maxSteps,
        stableSamples: options.stableSamples,
        pollMs: options.pollMs,
        stepTimeoutMs: options.stepTimeoutMs,
        boundaryTimeoutMs: options.boundaryTimeoutMs ?? 45_000,
        overlapRatio: options.overlapRatio,
        sleep: options.sleep,
        now: options.now,
        scanUpwards: true,
        ...(savedTailMessageKey ? { stopAtKey: savedTailMessageKey } : null),
      });
      if (observer) collectMounted(observer.takeRecords());
      if (mountedWindows.length && !stagingFailure && sampleIdentity()) {
        const changes = await adapter.harvest(accumulator);
        lateWindowChanged = changes.added > 0 || changes.updated > 0;
      }
    } finally {
      observer?.disconnect();
    }
    if (stagingFailure) throw stagingFailure;
    if (sweep.stoppedAtKey) {
      const index = accumulator.records.findIndex((record) => record.key === savedTailMessageKey);
      accumulator.records = accumulator.records.slice(index);
    }
    if (lateWindowChanged && accumulator.completeness === 'complete') {
      accumulator.completeness = 'partial';
      addPreparedReason(accumulator, 'final_live_changed');
    }

    if (!accumulator.conversationKey) addPreparedReason(accumulator, 'unstable_identity');
    const finalGuard = manualAdapter.readIdentity();
    if (!identityGuardsMatch(accumulator.identityGuard, finalGuard)) {
      accumulator.identityVerified = false;
      accumulator.conversationKey = '';
      accumulator.records = [];
      accumulator.completeness = 'partial';
      addPreparedReason(accumulator, 'identity_changed');
    }
    return finishPreparedCapture(accumulator);
  }

  function domSnapshotFromPrepared(prepared: any, batchRecords = prepared.records): any | null {
    const messages = batchRecords.map((record: any, index: number) => ({ ...record.payload, sequence: index }));
    if (!messages.length || !prepared.identityVerified || !prepared.conversationKey) return null;
    return {
      conversation: {
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: prepared.conversationKey,
        title: findTitle(
          batchRecords === prepared.records ? messages : prepared.records.map((record: any) => record.payload),
        ),
        url: env.location.href,
        warningFlags: [],
      },
      messages,
      ...(prepared.completeness === 'complete' && !prepared.reasons.length
        ? { domHistoryVerified: true }
        : prepared.metrics.stoppedAtKey && prepared.metrics.reachedBottom && !prepared.reasons.length
          ? null
          : { domHistoryVerified: false }),
      captureMeta: {
        completeness: 'partial',
        identityVerified: true,
        reasons: Array.from(new Set([...prepared.reasons, 'chatgpt_dom_history_unverified'])),
        metrics: prepared.metrics,
      },
    };
  }

  async function capture(options: any): Promise<any | null> {
    if (!matches({ hostname: env.location.hostname }) || options?.manual !== true) return null;
    const prepared = consumePreparedCapture(options?.preparedCapture);
    if (!prepared) return null;
    const currentGuard = manualAdapter.readIdentity();
    if (!identityGuardsMatch(prepared.identityGuard, currentGuard)) return null;

    const accumulator = createPreparedAccumulator<any>({
      source: 'chatgpt',
      conversationKey: prepared.conversationKey,
      identityVerified: prepared.identityVerified === true,
      identityGuard: prepared.identityGuard,
    });
    accumulator.completeness = prepared.completeness;
    accumulator.reasons.push(...prepared.reasons.filter((reason) => !accumulator.reasons.includes(reason)));
    accumulator.sweepMetrics = { ...prepared.metrics };
    mergePreparedRecords(accumulator, prepared.records);
    const root = getConversationRoot();
    const finalLive =
      root && prepared.metrics.stoppedAtKey !== true
        ? await harvestRenderedInto(accumulator, root)
        : { added: 0, updated: 0 };
    if (accumulator.completeness === 'complete' && (finalLive.added > 0 || finalLive.updated > 0)) {
      accumulator.completeness = 'partial';
      addPreparedReason(accumulator, 'final_live_changed');
    }
    const finalGuard = manualAdapter.readIdentity();
    if (!identityGuardsMatch(accumulator.identityGuard, finalGuard)) return null;

    return domSnapshotFromPrepared(finishPreparedCapture(accumulator));
  }

  const collector = {
    capture,
    isCaptureAvailable: isConversationSurfaceUrl,
    getRoot: getConversationRoot,
    prepareManualCapture,
    enrichApiSnapshotWithRenderedGraphics,
    __test: {
      sampleIdentityGuard,
      identityConversationKey,
      manualAdapter,
    },
  };

  return {
    id: 'chatgpt',
    matches,
    collector,
  };
}
