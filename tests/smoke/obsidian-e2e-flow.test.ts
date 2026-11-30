import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const backgroundStorageMocks = vi.hoisted(() => ({
  getConversationById: vi.fn(),
  getMessagesByConversationId: vi.fn(),
  recordObsidianRemoteWrite: vi.fn(),
}));

vi.mock('@services/conversations/background/storage', () => ({
  backgroundStorage: {
    getConversationById: backgroundStorageMocks.getConversationById,
    getMessagesByConversationId: backgroundStorageMocks.getMessagesByConversationId,
    recordObsidianRemoteWrite: backgroundStorageMocks.recordObsidianRemoteWrite,
  },
}));

async function load(rel: string) {
  const mod = await import(/* @vite-ignore */ rel);
  return (mod as any).default || mod;
}

function setupChromeStorage() {
  const store: Record<string, unknown> = {};
  // @ts-expect-error test global
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(keys: any, cb: (res: Record<string, unknown>) => void) {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {});
          const out: Record<string, unknown> = {};
          for (const k of list) out[k] = Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
          cb(out);
        },
        set(payload: Record<string, unknown>, cb: () => void) {
          for (const [k, v] of Object.entries(payload || {})) store[k] = v;
          cb && cb();
        },
      },
    },
  };
  return store;
}

beforeEach(() => {
  backgroundStorageMocks.recordObsidianRemoteWrite.mockResolvedValue({ generation: 1 });
});

describe('obsidian local rest api sync e2e flow (mock)', () => {
  it('rebuilds notes on every sync, and handles auth failure', async () => {
    setupChromeStorage();

    const settingsStore = await load('@services/sync/obsidian/settings-store.ts');
    await load('@services/sync/obsidian/obsidian-local-rest-client.ts');
    await load('@services/sync/obsidian/obsidian-note-path.ts');
    await load('@services/sync/shared/remote-markdown-metadata.ts');
    await load('@services/sync/shared/remote-markdown-writer.ts');
    const orch = await load('@services/sync/obsidian/obsidian-sync-orchestrator.ts');

    // Local data
    let messages: any[] = [{ messageKey: 'm1', sequence: 1, role: 'assistant', contentMarkdown: 'a', updatedAt: 1 }];
    let lastActivityAt = 1_000;
    backgroundStorageMocks.getConversationById.mockImplementation(async () => ({
      id: 1,
      sourceType: 'chat',
      source: 'chatgpt',
      conversationKey: 'k1',
      title: 't',
      lastActivityAt,
    }));
    backgroundStorageMocks.getMessagesByConversationId.mockImplementation(async () => messages.slice());

    await settingsStore.saveObsidianSettings({ enabled: true, apiBaseUrl: 'http://127.0.0.1:27123', apiKey: 'k' });

    // Remote state
    let remoteExists = false;
    let remoteFrontmatter: any = null;
    let remoteContent = '';
    let authFail = false;

    // @ts-expect-error test global
    globalThis.fetch = async (_url: any, init: any) => {
      const method = String(init?.method || 'GET').toUpperCase();

      if (authFail) {
        return new Response(JSON.stringify({ errorCode: 40100, message: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'GET') {
        if (!remoteExists) {
          return new Response(JSON.stringify({ errorCode: 40400, message: 'not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ frontmatter: remoteFrontmatter || {}, content: remoteContent || '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'PUT') {
        remoteExists = true;
        remoteFrontmatter = { syncnos: { schemaVersion: 1, source: 'chatgpt', conversationKey: 'k1' } };
        remoteContent = String(init?.body || '');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ errorCode: 40000, message: 'unexpected method' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    // 1) First sync: remote missing -> full rebuild
    const r1 = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(r1.okCount).toBe(1);
    expect(r1.results[0].mode).toBe('full_rebuild');
    expect(remoteContent).toContain('last_activity_at: "1970-01-01T00:00:01.000Z"');

    // 2) Activity-only change -> rebuild again with new top-level metadata.
    lastActivityAt = 2_000;
    const activityOnly = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(activityOnly.okCount).toBe(1);
    expect(activityOnly.results[0].mode).toBe('full_rebuild');
    expect(remoteContent).toContain('last_activity_at: "1970-01-01T00:00:02.000Z"');

    // 3) Add one new message locally -> rebuild again
    messages = [...messages, { messageKey: 'm2', sequence: 2, role: 'assistant', contentMarkdown: 'b', updatedAt: 2 }];
    const r2 = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(r2.okCount).toBe(1);
    expect(r2.results[0].mode).toBe('full_rebuild');
    expect(r2.results[0].appended).toBe(2);

    // 4) Remote deleted -> rebuild again
    remoteExists = false;
    const r3 = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(r3.okCount).toBe(1);
    expect(r3.results[0].mode).toBe('full_rebuild');
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledTimes(4);
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenNthCalledWith(1, {
      source: 'chatgpt',
      conversationKey: 'k1',
    });
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenNthCalledWith(2, {
      source: 'chatgpt',
      conversationKey: 'k1',
    });
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenNthCalledWith(3, {
      source: 'chatgpt',
      conversationKey: 'k1',
    });
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenNthCalledWith(4, {
      source: 'chatgpt',
      conversationKey: 'k1',
    });

    // 5) Auth fails -> failure result
    authFail = true;
    const r4 = await orch.syncConversations({ conversationIds: [1], instanceId: 'x' });
    expect(r4.failCount).toBe(1);
    expect(r4.results[0].mode).toBe('failed');
    expect(backgroundStorageMocks.recordObsidianRemoteWrite).toHaveBeenCalledTimes(4);
  });
});

afterEach(() => {
  backgroundStorageMocks.getConversationById.mockReset();
  backgroundStorageMocks.getMessagesByConversationId.mockReset();
  backgroundStorageMocks.recordObsidianRemoteWrite.mockReset();
  // @ts-expect-error test cleanup
  delete globalThis.fetch;
  // @ts-expect-error test cleanup
  delete globalThis.chrome;
});
