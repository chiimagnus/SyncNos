import { OBSIDIAN_MESSAGE_TYPES } from '@platform/messaging/message-contracts';
import { getObsidianSettings, saveObsidianSettings } from '@services/sync/obsidian/settings-store';

type AnyRouter = {
  ok: (data: unknown) => any;
  err: (message: string, extra?: unknown) => any;
  register: (type: string, handler: (msg: any) => Promise<any> | any) => void;
};

type Deps = {
  getInstanceId: () => string;
  testObsidianConnection: (input: { instanceId: string }) => Promise<unknown>;
};

export function registerObsidianSettingsHandlers(router: AnyRouter, deps: Deps) {
  router.register(OBSIDIAN_MESSAGE_TYPES.GET_SETTINGS, async () => {
    const data = await getObsidianSettings();
    return router.ok(data);
  });

  router.register(OBSIDIAN_MESSAGE_TYPES.SAVE_SETTINGS, async (msg) => {
    const data = await saveObsidianSettings({
      apiBaseUrl: msg.apiBaseUrl,
      apiKey: msg.apiKey,
      authHeaderName: msg.authHeaderName,
      groupByDomain: msg.groupByDomain,
      chatFolder: msg.chatFolder,
      articleFolder: msg.articleFolder,
      videoFolder: msg.videoFolder,
      chatAttachmentFolder: msg.chatAttachmentFolder,
      articleAttachmentFolder: msg.articleAttachmentFolder,
      videoAttachmentFolder: msg.videoAttachmentFolder,
    });
    return router.ok(data);
  });

  router.register(OBSIDIAN_MESSAGE_TYPES.TEST_CONNECTION, async () => {
    const data = await deps.testObsidianConnection({ instanceId: deps.getInstanceId() });
    return router.ok(data);
  });
}
