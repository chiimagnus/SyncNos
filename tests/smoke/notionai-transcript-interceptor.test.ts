import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dom: JSDOM;

function installDom(url: string) {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url });
  vi.stubGlobal('window', dom.window as unknown as Window & typeof globalThis);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('location', dom.window.location);
}

async function loadInterceptor() {
  let config: any = null;
  vi.stubGlobal('defineContentScript', (value: any) => {
    config = value;
    return value;
  });
  await import('../../src/entrypoints/notionai-transcript-interceptor.content.ts');
  if (!config) throw new Error('notionai transcript interceptor was not registered');
  return config;
}

function findPosted(spy: ReturnType<typeof vi.spyOn>, type: string) {
  return spy.mock.calls.map((call) => call[0] as any).filter((data) => data?.type === type);
}

function dispatchRequest(threadId: string, mode: 'full' | 'latest', requestId = 'request-1') {
  window.dispatchEvent(
    new (window as any).MessageEvent('message', {
      source: window,
      data: {
        __syncnos: true,
        type: 'SYNCNOS_NOTIONAI_TRANSCRIPT_REQUEST',
        requestId,
        threadId,
        mode,
      },
    }),
  );
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  dom?.window.close();
});

describe('Notion AI transcript main-world interceptor', () => {
  it('runs at document-start in MAIN world on Notion hosts', async () => {
    installDom('https://app.notion.com/chat?t=0123456789abcdef0123456789abcdef');
    vi.stubGlobal('fetch', vi.fn());
    const config = await loadInterceptor();

    expect(config.runAt).toBe('document_start');
    expect(config.world).toBe('MAIN');
    expect(config.matches).toEqual(['https://app.notion.com/*', 'https://notion.so/*', 'https://*.notion.so/*']);
  });

  it('reuses the page-authenticated transcript request to paginate history without posting request headers', async () => {
    const compactThreadId = '0123456789abcdef0123456789abcdef';
    const apiThreadId = '01234567-89ab-cdef-0123-456789abcdef';
    installDom(`https://app.notion.com/chat?t=${compactThreadId}&wfv=chat`);

    const calls: Array<{ body: any; headers: Headers }> = [];
    const fetchStub = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      calls.push({ body, headers: new Headers(init?.headers) });
      const page = body.cursor
        ? {
            patches: [
              {
                op: 'put',
                entity: {
                  id: 'old-user',
                  kind: 'user_message',
                  sequence: 1,
                  text: [['old']],
                  files: [{ url: 'https://signed.example/private?token=must-not-cross-worlds' }],
                },
              },
            ],
            has_more_backward: false,
            backward_cursor: 'oldest',
          }
        : {
            patches: [
              { op: 'put', entity: { id: 'new-assistant', kind: 'assistant_message', sequence: 2, content: [] } },
              {
                op: 'put',
                entity: { id: 'private-thinking', kind: 'thinking', content_text: 'must not cross worlds' },
              },
              { op: 'put', entity: { id: 'private-tool', kind: 'tool', result: { secret: 'must not cross worlds' } } },
            ],
            has_more_backward: true,
            backward_cursor: 'older-cursor',
          };
      return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchStub);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    await (globalThis.fetch as any)('/api/v3/getThreadTranscript', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'x-private-session-header': 'must-stay-in-main-world',
      },
      body: JSON.stringify({ spaceId: 'space-1', threadId: apiThreadId, direction: 'backward', limit: 10 }),
    });

    dispatchRequest(compactThreadId, 'full');
    await vi.waitFor(() => expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(1));

    const response = findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')[0];
    expect(response).toMatchObject({
      threadId: compactThreadId,
      complete: true,
      pages: [
        {
          patches: [
            expect.objectContaining({
              entity: expect.objectContaining({ id: 'old-user', has_files: true }),
            }),
          ],
        },
        { patches: [expect.objectContaining({ entity: expect.objectContaining({ id: 'new-assistant' }) })] },
      ],
    });
    expect(JSON.stringify(response)).not.toContain('must-stay-in-main-world');
    expect(JSON.stringify(response)).not.toContain('must not cross worlds');
    expect(JSON.stringify(response)).not.toContain('must-not-cross-worlds');

    expect(calls).toHaveLength(3);
    expect(calls[1].body).toMatchObject({ threadId: apiThreadId, direction: 'backward', limit: 10 });
    expect(calls[1].body.cursor).toBeUndefined();
    expect(calls[2].body.cursor).toBe('older-cursor');
    expect(calls[1].headers.get('x-private-session-header')).toBe('must-stay-in-main-world');
  });

  it('propagates a native network rejection immediately even while the cloned request body is pending', async () => {
    installDom('https://app.notion.com/chat?t=0123456789abcdef0123456789abcdef');
    const failure = new TypeError('Failed to fetch');
    const fetchStub = vi.fn().mockRejectedValue(failure);
    vi.stubGlobal('fetch', fetchStub);
    const config = await loadInterceptor();
    config.main();

    const request = new Request('https://app.notion.com/api/v3/getThreadTranscript', {
      method: 'POST',
      body: '{}',
    });
    let resolveBody!: (body: string) => void;
    const body = new Promise<string>((resolve) => {
      resolveBody = resolve;
    });
    vi.spyOn(request, 'clone').mockReturnValue({ text: () => body } as Request);
    let rejected: unknown;
    const settled = fetch(request).catch((error) => {
      rejected = error;
    });

    try {
      await vi.waitFor(() => expect(rejected).toBe(failure));
      expect(fetchStub).toHaveBeenCalledOnce();
    } finally {
      resolveBody('{}');
      await settled;
    }
  });

  it('returns the native response without waiting for request-body observation and retains replay readiness', async () => {
    const threadId = '0123456789abcdef0123456789abcdef';
    installDom(`https://app.notion.com/chat?t=${threadId}`);
    const nativeResponse = new Response(JSON.stringify({ patches: [], has_more_backward: false }));
    const nativePromise = Promise.resolve(nativeResponse);
    const fetchStub = vi
      .fn()
      .mockReturnValueOnce(nativePromise)
      .mockImplementation(async () => {
        return new Response(JSON.stringify({ patches: [], has_more_backward: false }));
      });
    vi.stubGlobal('fetch', fetchStub);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    const request = new Request('https://app.notion.com/api/v3/getThreadTranscript', {
      method: 'POST',
      body: JSON.stringify({ threadId }),
    });
    let resolveBody!: (value: string) => void;
    const pendingBody = new Promise<string>((resolve) => {
      resolveBody = resolve;
    });
    vi.spyOn(request, 'clone').mockReturnValue({ text: () => pendingBody } as Request);
    const headers = new Headers({ 'content-type': 'application/json', 'x-request-version': 'original' });
    const result = fetch(request, { headers });
    headers.set('x-request-version', 'mutated');
    try {
      expect(result).toBe(nativePromise);
      expect(await result).toBe(nativeResponse);
      dispatchRequest(threadId, 'full');
      expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(0);
      expect(fetchStub).toHaveBeenCalledOnce();
    } finally {
      resolveBody(JSON.stringify({ threadId }));
      await result;
    }
    await vi.waitFor(() => expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(1));
    expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')[0]).toMatchObject({ complete: true });
    expect(new Headers(fetchStub.mock.calls[1][1].headers).get('x-request-version')).toBe('original');
  });

  it('does not let an older delayed request overwrite the latest request template', async () => {
    const threadId = '0123456789abcdef0123456789abcdef';
    installDom(`https://app.notion.com/chat?t=${threadId}`);
    const fetchStub = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ patches: [], has_more_backward: false })),
    );
    vi.stubGlobal('fetch', fetchStub);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    const oldRequest = new Request('https://app.notion.com/api/v3/getThreadTranscript', {
      method: 'POST',
      body: JSON.stringify({ threadId, spaceId: 'old' }),
    });
    let release!: (value: string) => void;
    vi.spyOn(oldRequest, 'clone').mockReturnValue({
      text: () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    } as Request);
    await fetch(oldRequest);
    await fetch(new URL('https://app.notion.com/api/v3/getThreadTranscript'), {
      method: 'POST',
      body: JSON.stringify({ threadId, spaceId: 'new' }),
    });
    release(JSON.stringify({ threadId, spaceId: 'old' }));
    await Promise.resolve();
    await Promise.resolve();
    dispatchRequest(threadId, 'full');
    await vi.waitFor(() => expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(1));
    expect(JSON.parse(String(fetchStub.mock.calls[2][1]?.body))).toMatchObject({ spaceId: 'new' });
  });

  it.each(['missing', 'repeated', 'limit'])(
    'stops incomplete history pagination at the %s boundary',
    async (boundary) => {
      const threadId = '0123456789abcdef0123456789abcdef';
      installDom(`https://app.notion.com/chat?t=${threadId}`);
      let pages = 0;
      const fetchStub = vi.fn(async () => {
        pages += 1;
        return new Response(
          JSON.stringify({
            patches: [],
            has_more_backward: true,
            ...(boundary === 'missing' ? {} : { backward_cursor: boundary === 'repeated' ? 'same' : String(pages) }),
          }),
        );
      });
      vi.stubGlobal('fetch', fetchStub);
      const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
      const config = await loadInterceptor();
      config.main();
      await fetch('/api/v3/getThreadTranscript', { method: 'POST', body: JSON.stringify({ threadId }) });
      dispatchRequest(threadId, 'full');
      await vi.waitFor(() => expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(1));
      const result = findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')[0];
      expect(result.complete).toBe(false);
      expect(result.pages).toHaveLength(boundary === 'missing' ? 1 : boundary === 'repeated' ? 2 : 200);
      expect(fetchStub).toHaveBeenCalledTimes(result.pages.length + 1);
    },
  );

  it('captures metadata from a consumed Request and reports replay failures without an unhandled rejection', async () => {
    const threadId = '0123456789abcdef0123456789abcdef';
    installDom(`https://app.notion.com/chat?t=${threadId}`);
    const response = new Response('{}');
    const fetchStub = vi
      .fn(async (input: RequestInfo | URL) => {
        if (input instanceof Request) await input.text();
        return response;
      })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchStub);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    const makeRequest = () =>
      new Request('https://app.notion.com/api/v3/getThreadTranscript', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId }),
      });
    await expect(fetch(makeRequest())).rejects.toThrow('Failed to fetch');
    const request = makeRequest();
    expect(await fetch(request)).toBe(response);
    expect(request.bodyUsed).toBe(true);

    fetchStub.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    dispatchRequest(threadId, 'full');
    await vi.waitFor(() => expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(1));
    expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')[0]).toMatchObject({
      complete: false,
      pages: [],
      error: 'Failed to fetch',
    });
    expect(fetchStub).toHaveBeenCalledTimes(3);
  });

  it.each([{}, [], { patches: [] }, { patches: [], has_more_backward: 'false' }, { has_more_backward: false }])(
    'does not mark a malformed history page as complete: %j',
    async (invalidPage) => {
      const threadId = '0123456789abcdef0123456789abcdef';
      installDom(`https://app.notion.com/chat?t=${threadId}`);
      const firstPage = {
        patches: [{ op: 'put', entity: { id: 'visible', kind: 'user_message', text: [['hello']] } }],
        has_more_backward: true,
        backward_cursor: 'older',
      };
      const fetchStub = vi
        .fn()
        .mockImplementationOnce(async () => new Response('{}'))
        .mockImplementationOnce(async () => new Response(JSON.stringify(firstPage)))
        .mockImplementationOnce(async () => new Response(JSON.stringify(invalidPage)));
      vi.stubGlobal('fetch', fetchStub);
      const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
      const config = await loadInterceptor();
      config.main();
      await fetch('/api/v3/getThreadTranscript', { method: 'POST', body: JSON.stringify({ threadId }) });
      dispatchRequest(threadId, 'full');
      await vi.waitFor(() => expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toHaveLength(1));
      const result = findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')[0];
      expect(result.complete).toBe(false);
      expect(result.error).toBe('notionai_transcript_invalid_response');
    },
  );

  it('refuses transcript replay after navigation to another thread', async () => {
    const threadA = '0123456789abcdef0123456789abcdef';
    installDom(`https://app.notion.com/chat?t=${threadA}&wfv=chat`);
    const fetchStub = vi.fn(
      async () =>
        new Response(JSON.stringify({ patches: [], has_more_backward: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchStub);
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const config = await loadInterceptor();
    config.main();

    await (globalThis.fetch as any)('/api/v3/getThreadTranscript', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        spaceId: 'space-1',
        threadId: '01234567-89ab-cdef-0123-456789abcdef',
        direction: 'backward',
        limit: 10,
      }),
    });
    const initialCalls = fetchStub.mock.calls.length;

    dom.reconfigure({ url: 'https://app.notion.com/chat?t=fedcba9876543210fedcba9876543210&wfv=chat' });
    dispatchRequest(threadA, 'full');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchStub).toHaveBeenCalledTimes(initialCalls);
    expect(findPosted(postSpy, 'SYNCNOS_NOTIONAI_TRANSCRIPT_RESPONSE')).toEqual([]);
  });
});
