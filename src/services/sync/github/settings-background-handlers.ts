import { GITHUB_MESSAGE_TYPES } from '@platform/messaging/message-contracts';
import { cancelDeviceFlow, pollDeviceFlowOnce, startDeviceFlow } from '@services/sync/github/auth/device-flow';
import {
  clearGithubAuthState,
  getGithubSafeAuthSummary,
  type GithubSafeAuthSummary,
} from '@services/sync/github/auth/auth-store';
import { GITHUB_APP_CONFIG } from '@services/sync/github/github-app-config';
import {
  discoverGithubRepositories,
  initializeGithubRepository,
  preflightGithubRepository,
  type GithubRepositoryDiscovery,
  type GithubRepositoryPreflight,
} from '@services/sync/github/github-repository-service';
import {
  GITHUB_STORAGE_KEYS,
  getGithubSettings,
  saveGithubSettings,
  type GithubSettings,
  type GithubSettingsField,
} from '@services/sync/github/settings-store';

type AnyRouter = {
  ok: (data: unknown) => any;
  err: (message: string, extra?: unknown) => any;
  register: (type: string, handler: (msg: any) => Promise<any> | any) => void;
};

type GithubSettingsServiceDeps = {
  getSettings: typeof getGithubSettings;
  saveSettings: typeof saveGithubSettings;
  getSafeAuthSummary: typeof getGithubSafeAuthSummary;
  startDeviceFlow: typeof startDeviceFlow;
  pollDeviceFlowOnce: typeof pollDeviceFlowOnce;
  cancelDeviceFlow: typeof cancelDeviceFlow;
  clearAuthState: typeof clearGithubAuthState;
  discoverRepositories: typeof discoverGithubRepositories;
  preflightRepository: typeof preflightGithubRepository;
  initializeRepository: typeof initializeGithubRepository;
};

export type GithubSettingsHandlersDeps = Partial<GithubSettingsServiceDeps> & {
  runExclusiveMaintenance: <T>(mutation: () => Promise<T>) => Promise<T>;
};

const DEFAULT_DEPS: GithubSettingsServiceDeps = {
  getSettings: getGithubSettings,
  saveSettings: saveGithubSettings,
  getSafeAuthSummary: getGithubSafeAuthSummary,
  startDeviceFlow,
  pollDeviceFlowOnce,
  cancelDeviceFlow,
  clearAuthState: clearGithubAuthState,
  discoverRepositories: discoverGithubRepositories,
  preflightRepository: preflightGithubRepository,
  initializeRepository: initializeGithubRepository,
};

const SETTINGS_FIELDS = new Set<GithubSettingsField>(Object.keys(GITHUB_STORAGE_KEYS) as GithubSettingsField[]);

function safeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function safeTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function safeAuthDto(value: GithubSafeAuthSummary | unknown) {
  const state = safeString((value as any)?.state);
  if (state === 'disconnected' || state === 'connected') return { state } as const;
  if (state !== 'pending')
    throw Object.assign(new Error('github_auth_summary_invalid'), { code: 'github_auth_summary_invalid' });

  const userCode = safeString((value as any)?.userCode);
  const verificationUri = safeString((value as any)?.verificationUri);
  const expiresAt = safeTimestamp((value as any)?.expiresAt);
  const nextPollAt = safeTimestamp((value as any)?.nextPollAt);
  if (
    !userCode ||
    verificationUri !== GITHUB_APP_CONFIG.deviceVerificationUrl ||
    expiresAt == null ||
    nextPollAt == null
  ) {
    throw Object.assign(new Error('github_auth_summary_invalid'), { code: 'github_auth_summary_invalid' });
  }
  return { state: 'pending' as const, userCode, verificationUri, expiresAt, nextPollAt };
}

function safeSettingsDto(value: GithubSettings | any) {
  const fields = (source: any) =>
    Object.fromEntries(
      [...SETTINGS_FIELDS].map((field) => [
        field,
        field === 'groupByDomain' ? source?.[field] === true : safeString(source?.[field]),
      ]),
    );
  return { ...fields(value), defaults: fields(value?.defaults) };
}

function safeDiscoveryDto(value: GithubRepositoryDiscovery | any) {
  const status =
    value?.status === 'ready' ||
    value?.status === 'github_app_not_installed' ||
    value?.status === 'github_no_accessible_repositories'
      ? value.status
      : 'github_no_accessible_repositories';
  const account = value?.account
    ? {
        login: safeString(value.account.login),
        avatarUrl: safeString(value.account.avatarUrl),
        url: safeString(value.account.url),
      }
    : null;
  const repositories = (Array.isArray(value?.repositories) ? value.repositories : []).map((repository: any) => ({
    owner: safeString(repository?.owner),
    repo: safeString(repository?.repo),
    fullName: safeString(repository?.fullName),
    private: repository?.private === true,
    installationId:
      typeof repository?.installationId === 'number' &&
      Number.isSafeInteger(repository.installationId) &&
      repository.installationId > 0
        ? repository.installationId
        : 0,
    userPermissions: {
      admin: repository?.userPermissions?.admin === true,
      maintain: repository?.userPermissions?.maintain === true,
      push: repository?.userPermissions?.push === true,
      pull: repository?.userPermissions?.pull === true,
      triage: repository?.userPermissions?.triage === true,
    },
    installationContentsPermission:
      repository?.installationContentsPermission === 'write' || repository?.installationContentsPermission === 'read'
        ? repository.installationContentsPermission
        : 'unknown',
    contentWriteCapable: repository?.contentWriteCapable === true,
  }));
  return {
    status,
    account,
    repositories,
    installUrl: GITHUB_APP_CONFIG.installUrl,
    appUrl: GITHUB_APP_CONFIG.appUrl,
  };
}

function safePreflightDto(value: GithubRepositoryPreflight | any) {
  return {
    repository: safeString(value?.repository),
    branch: safeString(value?.branch),
    remoteKey: safeString(value?.remoteKey),
    installationId:
      typeof value?.installationId === 'number' &&
      Number.isSafeInteger(value.installationId) &&
      value.installationId > 0
        ? value.installationId
        : null,
  };
}

function hasOnlySettingsPayloadFields(message: any): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  return Object.keys(message).every((key) => key === 'type' || SETTINGS_FIELDS.has(key as GithubSettingsField));
}

function safeErrorResponse(router: AnyRouter, error: unknown, fallbackCode: string) {
  const rawCode = safeString((error as any)?.code);
  const code = rawCode === 'sync_already_running' || /^github_[a-z0-9_]+$/.test(rawCode) ? rawCode : fallbackCode;
  const statusValue = Number((error as any)?.status);
  const requestIdValue = safeString((error as any)?.requestId);
  const fieldValue = safeString((error as any)?.field);
  const requestId = /^[A-Za-z0-9_.:-]{1,128}$/.test(requestIdValue) ? requestIdValue : '';
  const field = SETTINGS_FIELDS.has(fieldValue as GithubSettingsField) ? fieldValue : '';
  return router.err(code, {
    code,
    ...(Number.isSafeInteger(statusValue) && statusValue >= 0 ? { status: statusValue } : {}),
    ...(requestId ? { requestId } : {}),
    ...(field ? { field } : {}),
  });
}

export function registerGithubSettingsHandlers(router: AnyRouter, deps: GithubSettingsHandlersDeps) {
  const resolved = { ...DEFAULT_DEPS, ...deps };

  router.register(GITHUB_MESSAGE_TYPES.GET_SETTINGS, async () => {
    try {
      const [settings, auth] = await Promise.all([resolved.getSettings(), resolved.getSafeAuthSummary()]);
      return router.ok({
        provider: 'github',
        settings: safeSettingsDto(settings),
        auth: safeAuthDto(auth),
        app: {
          verificationUrl: GITHUB_APP_CONFIG.deviceVerificationUrl,
          appUrl: GITHUB_APP_CONFIG.appUrl,
          installUrl: GITHUB_APP_CONFIG.installUrl,
        },
      });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_settings_load_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.START_DEVICE_FLOW, async () => {
    try {
      return router.ok({ auth: safeAuthDto(await resolved.startDeviceFlow()) });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_device_start_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.POLL_DEVICE_FLOW, async () => {
    try {
      return router.ok({ auth: safeAuthDto(await resolved.pollDeviceFlowOnce()) });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_device_poll_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.CANCEL_DEVICE_FLOW, async () => {
    try {
      return router.ok({ auth: safeAuthDto(await resolved.cancelDeviceFlow()) });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_device_cancel_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.DISCONNECT, async () => {
    try {
      await resolved.runExclusiveMaintenance(() => resolved.clearAuthState());
      return router.ok({
        provider: 'github',
        auth: { state: 'disconnected' },
        disconnectedLocal: true,
      });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_disconnect_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.LIST_REPOSITORIES, async () => {
    try {
      return router.ok(safeDiscoveryDto(await resolved.discoverRepositories()));
    } catch (error) {
      return safeErrorResponse(router, error, 'github_repository_list_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.SAVE_SETTINGS, async (message) => {
    if (!hasOnlySettingsPayloadFields(message)) {
      return router.err('github_settings_payload_invalid', { code: 'github_settings_payload_invalid' });
    }
    try {
      const settings = await resolved.saveSettings(
        Object.fromEntries(
          [...SETTINGS_FIELDS].filter((field) => message[field] != null).map((field) => [field, message[field]]),
        ),
      );
      return router.ok({ settings: safeSettingsDto(settings) });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_settings_save_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.TEST_CONNECTION, async () => {
    try {
      const settings = await resolved.getSettings();
      const preflight = await resolved.preflightRepository({
        repository: settings.repository,
        branch: settings.branch,
      });
      return router.ok({ ok: true, target: safePreflightDto(preflight) });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_connection_test_failed');
    }
  });

  router.register(GITHUB_MESSAGE_TYPES.INITIALIZE_REPOSITORY, async () => {
    try {
      const settings = await resolved.getSettings();
      const preflight = await resolved.initializeRepository({
        repository: settings.repository,
        branch: settings.branch,
      });
      return router.ok({ ok: true, initialized: true, target: safePreflightDto(preflight) });
    } catch (error) {
      return safeErrorResponse(router, error, 'github_repository_initialize_failed');
    }
  });
}
