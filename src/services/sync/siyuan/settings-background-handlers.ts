import { SIYUAN_MESSAGE_TYPES } from '@platform/messaging/message-contracts';
import { getSiyuanSettings, saveSiyuanSettings } from '@services/sync/siyuan/settings-store';

type AnyRouter = {
  ok: (data: unknown) => any;
  err: (message: string, extra?: unknown) => any;
  register: (type: string, handler: (msg: any) => Promise<any> | any) => void;
};

type Deps = {
  getInstanceId: () => string;
  testSiyuanConnection: (input: { instanceId: string }) => Promise<unknown>;
  searchSiyuanDocs: (input: { keyword?: unknown }) => Promise<unknown>;
};

function toErrorResponse(router: AnyRouter, error: unknown) {
  const message = error instanceof Error && error.message ? error.message : String(error || 'request failed');
  const code = String((error as any)?.code || '').trim();
  return code
    ? router.err(message, { code: code || 'invalid_argument' })
    : router.err(message, { code: 'invalid_argument' });
}

export function registerSiyuanSettingsHandlers(router: AnyRouter, deps: Deps) {
  router.register(SIYUAN_MESSAGE_TYPES.GET_SETTINGS, async () => router.ok(await getSiyuanSettings()));

  router.register(SIYUAN_MESSAGE_TYPES.SAVE_SETTINGS, async (msg) => {
    try {
      const has = (key: string) => Boolean(msg && Object.prototype.hasOwnProperty.call(msg, key));
      const data = await saveSiyuanSettings({
        apiBaseUrl: msg?.apiBaseUrl,
        apiToken: msg?.apiToken,
        location: has('location') ? msg.location : undefined,
        notebookId: has('notebookId') ? msg.notebookId : undefined,
        notebookName: has('notebookName') ? msg.notebookName : undefined,
        parentPath: has('parentPath') ? msg.parentPath : undefined,
        parentHPath: has('parentHPath') ? msg.parentHPath : undefined,
      });
      return router.ok(data);
    } catch (error) {
      return toErrorResponse(router, error);
    }
  });

  router.register(SIYUAN_MESSAGE_TYPES.TEST_CONNECTION, async () =>
    router.ok(await deps.testSiyuanConnection({ instanceId: deps.getInstanceId() })),
  );

  router.register(SIYUAN_MESSAGE_TYPES.SEARCH_DOCS, async (msg) => {
    try {
      return router.ok(await deps.searchSiyuanDocs({ keyword: msg?.keyword }));
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : String(error || 'search failed');
      const code = String((error as any)?.code || 'siyuan_error').trim();
      return router.err(message, { code });
    }
  });
}
