import { createServer } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { contract } from '../../cli/contract.mjs';
import {
  ensureRuntimeDir,
  registryPathForInstance,
  socketPathForInstance,
  writeRegistryEntry,
} from '../../cli/runtime-registry.mjs';
import { runCli } from '../../cli/syncnos.mjs';
import { startCliNativeBridge } from '@services/cli/native-bridge';
import { SIYUAN_MESSAGE_TYPES } from '@services/protocols/message-contracts';

function captureStream() {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString('utf8');
      callback();
    },
  });
  return { stream, text: () => output };
}

describe('siyuan CLI and native bridge contract', () => {
  it('routes siyuan RPC methods and sync provider through native-bridge', async () => {
    const dispatched: any[] = [];
    const posted: any[] = [];
    let onPortMessage: ((frame: any) => void) | null = null;
    let testOk = true;

    const router = {
      dispatch: async (msg: any) => {
        dispatched.push(msg);
        if (msg.type === SIYUAN_MESSAGE_TYPES.GET_SETTINGS) {
          return {
            ok: true,
            data: {
              apiBaseUrl: 'http://127.0.0.1:6806',
              apiTokenPresent: true,
              apiTokenMasked: '****',
              location: null,
            },
          };
        }
        if (msg.type === SIYUAN_MESSAGE_TYPES.SAVE_SETTINGS) {
          return { ok: true, data: { apiBaseUrl: msg.apiBaseUrl || 'http://127.0.0.1:6806', location: null } };
        }
        if (msg.type === SIYUAN_MESSAGE_TYPES.SEARCH_DOCS) {
          return {
            ok: true,
            data: { items: [{ notebookId: '20210817205410-2kvfpfn', notebookName: 'Inbox', path: '/', hPath: '/' }] },
          };
        }
        if (msg.type === SIYUAN_MESSAGE_TYPES.TEST_CONNECTION) {
          return testOk
            ? { ok: true, data: { ok: true, message: 'connected', data: { notebooks: 1 } } }
            : { ok: true, data: { ok: false, error: { code: 'auth_error', message: 'invalid token' } } };
        }
        if (msg.type === SIYUAN_MESSAGE_TYPES.SYNC_CONVERSATIONS) {
          return { ok: true, data: { started: true, provider: 'siyuan', jobId: 'job-sy-1' } };
        }
        if (msg.type === SIYUAN_MESSAGE_TYPES.GET_SYNC_STATUS) {
          return { ok: true, data: { provider: 'siyuan', active: false, job: null } };
        }
        return { ok: false, error: { message: 'unexpected' } };
      },
    };

    const bridge = startCliNativeBridge(router, {
      connectNativeHost: () => ({
        postMessage: (frame) => posted.push(frame),
        onMessage: {
          addListener: (listener) => {
            onPortMessage = listener;
          },
          removeListener: () => {},
        },
        onDisconnect: {
          addListener: () => {},
          removeListener: () => {},
        },
        disconnect: () => {},
      }),
      readExtensionRuntimeMetadata: async () => ({
        runtimeId: 'ext-id',
        extensionVersion: '1.0.0',
        browserFamily: 'chromium',
      }),
      readCliIntegrationEnabled: async () => true,
      readCliIntegrationCapability: async () => ({ available: true, permissionGranted: true }),
      getCliInstanceId: async () => 'inst-sy',
      disableCliIntegrationAfterPermissionRemoval: async () => {},
      storageOnChanged: () => () => {},
      permissionsOnRemoved: () => () => {},
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onPortMessage).toBeTypeOf('function');
    posted.length = 0;

    const sendRpc = async (requestId: string, method: string, params: Record<string, unknown> = {}) => {
      onPortMessage!({
        kind: contract.frames.rpcRequest,
        protocolVersion: contract.protocolVersion,
        requestId,
        method,
        params,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      return posted.find((frame) => frame.requestId === requestId);
    };

    const getRes = await sendRpc('r1', 'siyuan.config.get');
    expect(getRes).toMatchObject({ ok: true, data: { apiBaseUrl: 'http://127.0.0.1:6806', apiTokenPresent: true } });

    const setRes = await sendRpc('r2', 'siyuan.config.set', {
      apiBaseUrl: 'http://127.0.0.1:6808',
      notebookId: '20210817205410-2kvfpfn',
    });
    expect(setRes).toMatchObject({ ok: true, data: { apiBaseUrl: 'http://127.0.0.1:6808' } });
    expect(dispatched).toContainEqual({
      type: SIYUAN_MESSAGE_TYPES.SAVE_SETTINGS,
      apiBaseUrl: 'http://127.0.0.1:6808',
      notebookId: '20210817205410-2kvfpfn',
    });

    const searchRes = await sendRpc('r3', 'siyuan.docs.search', { keyword: 'Inbox' });
    expect(searchRes).toMatchObject({ ok: true, data: { items: [{ notebookName: 'Inbox' }] } });

    const testPassRes = await sendRpc('r4', 'siyuan.test');
    expect(testPassRes).toMatchObject({ ok: true, data: { ok: true, message: 'connected' } });

    testOk = false;
    const testFailRes = await sendRpc('r5', 'siyuan.test');
    expect(testFailRes).toMatchObject({ ok: false, error: { code: 'auth_error', message: 'invalid token' } });

    const syncRes = await sendRpc('r6', 'sync.start', { provider: 'siyuan', conversationIds: [9] });
    expect(syncRes).toMatchObject({ ok: true, data: { started: true, provider: 'siyuan', jobId: 'job-sy-1' } });

    const statusRes = await sendRpc('r7', 'sync.status', { provider: 'siyuan' });
    expect(statusRes).toMatchObject({ ok: true, data: { provider: 'siyuan', active: false } });

    bridge.stop();
  });

  it('dispatches siyuan CLI subcommands and --to siyuan over local IPC', async () => {
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'snc-'));
    const homeDir = await mkdtemp(join(tmpdir(), 'syncnos-sy-home-'));
    const instanceId = `sy-cli-${Date.now()}`;
    const runtimeDir = await ensureRuntimeDir({ root: runtimeRoot });
    const endpoint = socketPathForInstance(runtimeDir, instanceId);
    const registryPath = registryPathForInstance(runtimeDir, instanceId);
    const seenRequests: any[] = [];

    const server = createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\n')) return;
        const req = JSON.parse(buf.trim());
        seenRequests.push(req);
        const method = String(req.method || '');
        const data =
          method === 'system.ping'
            ? {
                alive: true,
                cliInstanceId: instanceId,
                protocolVersion: contract.protocolVersion,
                runtimeId: 'ext',
                extensionVersion: '1.0.0',
                browserFamily: 'chromium',
              }
            : method === 'siyuan.docs.search'
              ? { items: [{ notebookId: '20210817205410-2kvfpfn', notebookName: 'Inbox', path: '/', hPath: '/' }] }
              : method === 'siyuan.config.set'
                ? { apiBaseUrl: 'http://127.0.0.1:6806', location: { notebookId: req.params?.notebookId } }
                : method === 'siyuan.test'
                  ? { ok: true, message: 'connected' }
                  : method === 'sync.start'
                    ? { started: true, provider: 'siyuan', jobId: 'job-1' }
                    : method === 'sync.status'
                      ? { provider: 'siyuan', active: false, job: null }
                      : null;
        socket.end(
          `${JSON.stringify({
            kind: contract.frames.rpcResponse,
            protocolVersion: contract.protocolVersion,
            requestId: req.requestId || 'r',
            ok: data !== null,
            data,
            error: data === null ? { code: 'not_found', message: 'not found' } : null,
          })}\n`,
        );
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, () => resolve());
    });
    await writeRegistryEntry(registryPath, {
      cliInstanceId: instanceId,
      endpoint,
      pid: process.pid,
      processNonce: 'nonce',
      protocolVersion: contract.protocolVersion,
      startedAt: Date.now(),
    });

    try {
      const run = async (argv: string[]) => {
        const out = captureStream();
        const code = await runCli(argv, { stdout: out.stream, runtimeRoot, homeDir, localAppDataDir: homeDir });
        return { code, body: JSON.parse(out.text().trim()) };
      };

      const searchOut = await run(['siyuan', 'docs', 'search', 'Reading', 'Notes']);
      expect(searchOut.code).toBe(0);
      expect(seenRequests.find((r) => r.method === 'siyuan.docs.search')?.params).toEqual({
        keyword: 'Reading Notes',
      });

      const setOut = await run(['siyuan', 'config', 'set', 'notebook-id', '20210817205410-2kvfpfn']);
      expect(setOut.code).toBe(0);
      expect(seenRequests.find((r) => r.method === 'siyuan.config.set')?.params).toEqual({
        notebookId: '20210817205410-2kvfpfn',
      });

      const testOut = await run(['siyuan', 'test']);
      expect(testOut.code).toBe(0);
      expect(testOut.body).toMatchObject({ ok: true, data: { ok: true, message: 'connected' } });

      const syncOut = await run(['sync', '7', '--to', 'siyuan', '--no-wait']);
      expect(syncOut.code).toBe(0);
      expect(syncOut.body).toMatchObject({ ok: true, data: { provider: 'siyuan', jobId: 'job-1' } });

      const statusOut = await run(['sync', 'status', '--provider', 'siyuan']);
      expect(statusOut.code).toBe(0);
      expect(statusOut.body).toMatchObject({ ok: true, data: { provider: 'siyuan', active: false } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
