#!/usr/bin/env node

import { Buffer } from 'node:buffer';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL, URL, URLSearchParams } from 'node:url';
import { parseArgs as parseNodeArgs } from 'node:util';

import { discoverInstalledBrowsers, listBrowserTargets } from './browser-targets.mjs';
import { contract } from './contract.mjs';
import {
  inspectCliInstallation,
  installNativeHost,
  installNativeHosts,
  isCliInstallPlatformSupported,
  uninstallNativeHost,
} from './install.mjs';
import { requestEndpoint } from './ipc.mjs';
import {
  isRegistryPathForInstance,
  isWindowsNamedPipeEndpoint,
  listRegistryRecords,
  removeFileIfExists,
  removeRegistryEntryIfOwned,
  socketPathForInstance,
} from './runtime-registry.mjs';
import { clearPreferredInstance, readUserConfig, setPreferredInstance } from './user-config.mjs';

const EXIT = Object.freeze({ success: 0, usage: 2, instance: 3, transport: 4, business: 5 });
const DEFAULT_PING_TIMEOUT_MS = 750;
const SYNCNOS_LINK_BASE = 'https://chiimagnus.github.io/SyncNos/';

function envelopeOk(data) {
  return { ok: true, data, error: null };
}

function envelopeError(code, message, extra = null) {
  return { ok: false, data: null, error: { code, message, extra } };
}

function codedError(code, message, exitCode = EXIT.transport, extra = null) {
  const error = new Error(message || code);
  error.code = code;
  error.exitCode = exitCode;
  error.extra = extra;
  return error;
}

// Flag names and types are shared by the parser and command help.
const FLAGS = {
  instance: ['instance', 'string', '<id>', 'Select an exact online CLI instance.'],
  human: ['human', 'boolean', '', 'Pretty-print for human inspection instead of the JSON envelope.'],
  'set-default': ['setDefault', 'string', '<id>', 'Persist the selected online instance as default.'],
  'clear-default': ['clearDefault', 'boolean', '', 'Remove the persistent default.'],
  source: ['sourceKey', 'string', '<key>', 'Source filter (default: all).'],
  site: ['siteKey', 'string', '<key>', 'Site filter (default: all).'],
  limit: ['limit', 'string', '<n>', 'Positive integer; see command-specific bounds.'],
  cursor: ['cursor', 'string', '<cursor>', 'Pass the previous returned cursor unchanged.'],
  after: ['after', 'string', '<iso>', 'Activity at or after the ISO timestamp.'],
  before: ['before', 'string', '<iso>', 'Activity before the ISO timestamp.'],
  'merge-existing': ['mergeExisting', 'boolean', '', 'Allow merging with the existing URL identity.'],
  keep: ['keep', 'string', '<id>', 'Required conversation ID to keep.'],
  remove: ['remove', 'string', '<id>', 'Required conversation ID to remove.'],
  text: ['text', 'string', '<text>', 'Required nonempty comment text; shell-quote as one value.'],
  to: ['to', 'string', '<provider>', 'Required destination provider.'],
  provider: ['provider', 'string', '<provider>', 'Required sync provider to inspect.'],
  target: ['target', 'string', '<target>', 'Resolve the requested destination.'],
  'message-key': ['messageKey', 'string', '<key>', 'Exact message key returned by get.'],
  launch: ['launch', 'boolean', '', 'Open the destination in the browser; requires --target.'],
  'no-wait': ['noWait', 'boolean', '', 'Return the accepted job ID without waiting.'],
  timeout: ['timeout', 'string', '<seconds>', 'Wait timeout in positive integer seconds.'],
  output: ['output', 'string', '<path>', 'Required host output path.'],
  url: ['url', 'string', '<url>', 'Exact open HTTP(S) page URL, without credentials.'],
  force: ['force', 'boolean', '', 'Allow replacing the specified output.'],
  browser: ['browser', 'string', '<id>', 'Explicit browser product ID; see platform-specific choices.'],
  'extension-id': ['extensionId', 'string', '<id>', 'Development extension ID; requires --browser.'],
};

function parseArgs(argv, platform) {
  const args = Array.from(argv || []);
  if (!args.length) return { help: usage([], platform) };
  if (args[0] === 'help') return { help: usage(args.slice(1), platform) };
  if (args.length === 1 && args[0] === '--version') {
    return { help: JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version };
  }
  const { values, positionals, tokens } = parseNodeArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      ...Object.fromEntries(Object.entries(FLAGS).map(([name, [, type]]) => [name, { type }])),
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    if (
      tokens.length !== positionals.length + 1 ||
      tokens.at(-1)?.name !== 'help' ||
      !['--help', '-h'].includes(args.at(-1))
    ) {
      throw codedError('usage_error', 'Help must follow a command path without other arguments', EXIT.usage);
    }
    return { help: usage(positionals, platform) };
  }
  const [command, ...rest] = positionals;
  if (command === 'backup' || command === 'export') {
    if (rest.length) rest[0] = rest[0].trim().toLowerCase();
  }
  const path = [command, ...rest];
  const definition = commandDefinitions()
    .filter((item) => item.words.every((word, index) => path[index] === word))
    .sort((a, b) => b.words.length - a.words.length)[0];
  if (!definition)
    throw codedError(
      'usage_error',
      'Unknown or incomplete command: ' + (command || '(missing)') + '; see syncnos --help',
      EXIT.usage,
    );
  const options = { command, positionals: rest };
  for (const [name, [key, type]] of Object.entries(FLAGS)) {
    const value = values[name];
    if (value !== undefined && !definition.flags.includes(name)) {
      throw codedError(
        'usage_error',
        'Option is not valid for ' + definition.words.join(' ') + ': --' + name,
        EXIT.usage,
      );
    }
    if (type === 'string' && value !== undefined && !String(value).trim()) {
      throw codedError('usage_error', '--' + name + ' requires a value', EXIT.usage);
    }
    options[key] = type === 'boolean' ? value === true : value === undefined ? null : String(value).trim();
  }
  return options;
}

function parsePositiveInteger(value, label, { max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw codedError('usage_error', `${label} must be a positive integer`, EXIT.usage);
  }
  return Math.min(number, max);
}

export function parseConversationCursorToken(value) {
  const text = String(value || '').trim();
  const parts = text.split(',');
  if (parts.length !== 2) throw codedError('usage_error', 'cursor must be <lastActivityAt>,<id>', EXIT.usage);
  const lastActivityAt = Number(parts[0]);
  const id = Number(parts[1]);
  if (!Number.isFinite(lastActivityAt) || lastActivityAt < 0 || !Number.isSafeInteger(id) || id <= 0) {
    throw codedError('usage_error', 'cursor must contain a finite timestamp and positive integer id', EXIT.usage);
  }
  return { lastActivityAt, id };
}

function parseConversationReference(value) {
  const raw = String(value || '').trim();
  if (!raw.includes('://')) return { conversationId: parsePositiveInteger(raw, 'conversation id'), messageKey: null };

  const invalid = () => codedError('usage_error', 'Expected a conversation id or valid SyncNos link', EXIT.usage);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (
    /\p{Cc}/u.test(raw) ||
    url.origin !== 'https://chiimagnus.github.io' ||
    url.pathname !== '/SyncNos/' ||
    url.username ||
    url.password ||
    !url.hash.startsWith('#/open?')
  )
    throw invalid();

  const fragmentQuery = url.hash.slice('#/open?'.length);
  const params = new URLSearchParams(fragmentQuery);
  if (params.toString() !== fragmentQuery) throw invalid();
  const locs = params.getAll('loc');
  const messages = params.getAll('message');
  if (
    locs.length !== 1 ||
    locs[0].length > 4096 ||
    !/^[A-Za-z0-9_-]+$/.test(locs[0]) ||
    messages.length > 1 ||
    [...params.keys()].some((key) => key !== 'loc' && key !== 'message')
  )
    throw invalid();

  const bytes = Buffer.from(locs[0], 'base64url');
  const decoded = bytes.toString('utf8');
  if (bytes.toString('base64url') !== locs[0] || Buffer.from(decoded).toString('base64url') !== locs[0])
    throw invalid();
  const delimiter = decoded.indexOf('||');
  if (delimiter <= 0) throw invalid();
  const source = decoded.slice(0, delimiter).trim().toLowerCase();
  const conversationKey = decoded.slice(delimiter + 2).trim();
  if (!source || !conversationKey || decoded !== `${source}||${conversationKey}` || /\p{Cc}/u.test(decoded))
    throw invalid();
  const messageKey = messages[0] ?? null;
  if (messageKey !== null && (!messageKey || messageKey.length > 512 || /\p{Cc}/u.test(messageKey))) throw invalid();
  return { source, conversationKey, messageKey };
}

function selectedMessageKey(reference, override) {
  const messageKey = override || reference.messageKey || null;
  if (reference.messageKey && override && reference.messageKey !== override)
    throw codedError('usage_error', '--message-key conflicts with the link', EXIT.usage);
  if (messageKey && (messageKey.length > 512 || /\p{Cc}/u.test(messageKey)))
    throw codedError('usage_error', '--message-key is invalid', EXIT.usage);
  return messageKey;
}

function verifyConversationReference(reference, detail) {
  if (
    'source' in reference &&
    (detail?.conversation?.source !== reference.source ||
      detail?.conversation?.conversationKey !== reference.conversationKey)
  )
    throw codedError('not_found', 'Conversation identity changed', EXIT.business);
}

async function resolveConversationId(selected, reference) {
  if ('conversationId' in reference) return reference.conversationId;
  const target = await requestSelected(selected, 'conversation.find', {
    source: reference.source,
    conversationKey: reference.conversationKey,
  });
  if (
    !Number.isSafeInteger(target?.id) ||
    target.id <= 0 ||
    target.source !== reference.source ||
    target.conversationKey !== reference.conversationKey
  )
    throw codedError('not_found', 'Conversation not found', EXIT.business);
  return target.id;
}

function formatConversationCursorToken(cursor) {
  if (!cursor) return null;
  const lastActivityAt = Number(cursor.lastActivityAt);
  const id = Number(cursor.id);
  if (!Number.isFinite(lastActivityAt) || !Number.isSafeInteger(id) || id <= 0) return null;
  return `${lastActivityAt},${id}`;
}

function parseIsoTimestamp(value, label) {
  if (value == null) return null;
  const text = String(value || '').trim();
  const timestamp = Date.parse(text);
  if (!/^\d{4}-\d{2}-\d{2}T/i.test(text) || !Number.isFinite(timestamp)) {
    throw codedError('usage_error', `${label} must be an ISO date-time`, EXIT.usage);
  }
  return timestamp;
}

function isConfirmedStaleEndpointError(error) {
  return ['ENOENT', 'ECONNREFUSED'].includes(String(error?.code || ''));
}

async function cleanupStaleRecord(record, runtimeDir) {
  if (!record?.entry) {
    await removeFileIfExists(record?.path || '').catch(() => false);
    return;
  }
  const entry = record.entry;
  if (!isRegistryPathForInstance(record.path, entry.cliInstanceId)) return;
  const removed = await removeRegistryEntryIfOwned(record.path, entry.processNonce).catch(() => false);
  if (!removed) return;
  try {
    const expectedEndpoint = socketPathForInstance(runtimeDir, entry.cliInstanceId);
    if (String(entry.endpoint || '') === expectedEndpoint && !isWindowsNamedPipeEndpoint(expectedEndpoint)) {
      await removeFileIfExists(expectedEndpoint).catch(() => false);
    }
  } catch {
    // Registry is already removed; never unlink an unverified endpoint path.
  }
}

export async function discoverInstances({
  runtimeRoot,
  cleanupStale = true,
  pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
} = {}) {
  const { runtimeDir, records } = await listRegistryRecords({ root: runtimeRoot });
  const online = [];
  const offline = [];
  const invalid = [];

  for (const record of records) {
    if (!record.entry) {
      invalid.push({ path: record.path, error: record.error || 'invalid registry' });
      if (cleanupStale) await cleanupStaleRecord(record, runtimeDir);
      continue;
    }
    const entry = record.entry;
    try {
      const ping = await requestEndpoint(
        entry.endpoint,
        { method: 'system.ping', params: {} },
        { timeoutMs: pingTimeoutMs, maxResponseBytes: contract.nativeMessaging.extensionToHostMaxBytes },
      );
      if (Number(ping?.protocolVersion) !== Number(contract.protocolVersion)) {
        offline.push({ entry, reason: 'protocol_mismatch', response: ping });
        continue;
      }
      if (ping?.ok !== true) {
        offline.push({ entry, reason: String(ping?.error?.code || 'extension_ping_failed'), response: ping });
        continue;
      }
      if (String(ping?.data?.cliInstanceId || '') !== String(entry.cliInstanceId || '')) {
        offline.push({ entry, reason: 'instance_identity_mismatch', response: ping });
        continue;
      }
      online.push({ entry, ping: ping.data });
    } catch (error) {
      offline.push({
        entry,
        reason: String(error?.code || 'endpoint_unreachable'),
        error: String(error?.message || error),
      });
      if (cleanupStale && isConfirmedStaleEndpointError(error)) await cleanupStaleRecord(record, runtimeDir);
    }
  }

  return { runtimeDir, online, offline, invalid };
}

export function selectInstance(online, { explicitId = null, preferredId = null } = {}) {
  const instances = Array.isArray(online) ? online : [];
  const byId = new Map(instances.map((item) => [String(item?.entry?.cliInstanceId || ''), item]));
  const explicit = String(explicitId || '').trim();
  if (explicit) {
    const selected = byId.get(explicit);
    if (!selected)
      throw codedError('instance_offline', `Requested SyncNos instance is not online: ${explicit}`, EXIT.instance);
    return selected;
  }

  const preferred = String(preferredId || '').trim();
  if (preferred && byId.has(preferred)) return byId.get(preferred);
  if (instances.length === 1) return instances[0];
  if (instances.length === 0) {
    throw codedError('extension_unreachable', 'No online SyncNos browser instance is available', EXIT.transport);
  }
  throw codedError(
    'instance_ambiguous',
    'Multiple SyncNos instances are online; choose one or set a default',
    EXIT.instance,
    { candidates: instances.map((item) => item.entry.cliInstanceId) },
  );
}

async function selectedInstance(options, context) {
  const [discovery, config] = await Promise.all([
    discoverInstances({ runtimeRoot: context.runtimeRoot, cleanupStale: true }),
    readUserConfig(context.configOptions),
  ]);
  const selected = selectInstance(discovery.online, {
    explicitId: options.instance,
    preferredId: config.preferredCliInstanceId,
  });
  return { selected, discovery, config };
}

const TRANSPORT_RESPONSE_CODES = new Set([
  'transport_error',
  'protocol_mismatch',
  'native_host_closed',
  'native_host_not_ready',
  'native_host_client_disconnected',
  'native_host_request_cancelled',
  'request_too_large',
  'response_too_large',
  'ipc_error',
  'ipc_timeout',
  'ipc_truncated',
  'ipc_message_too_large',
  'file_transfer_timeout',
  'file_transfer_closed',
  'file_transfer_sequence',
  'file_transfer_hash_mismatch',
  'file_transfer_size_mismatch',
  'file_chunk_invalid_base64',
]);

async function requestSelected(selected, method, params = {}) {
  if (!contract.publicMethods.includes(method)) {
    throw codedError('cli_contract_method_missing', `RPC method is not declared public: ${method}`, EXIT.business);
  }
  const response = await requestEndpoint(
    selected.entry.endpoint,
    { method, params },
    { timeoutMs: 0, maxResponseBytes: contract.nativeMessaging.extensionToHostMaxBytes },
  );
  if (Number(response?.protocolVersion) !== Number(contract.protocolVersion)) {
    throw codedError('protocol_mismatch', 'CLI protocol version mismatch', EXIT.transport);
  }
  if (response?.ok !== true) {
    const code = String(response?.error?.code || 'business_error');
    throw codedError(
      code,
      String(response?.error?.message || 'SyncNos request failed'),
      TRANSPORT_RESPONSE_CODES.has(code) ? EXIT.transport : EXIT.business,
      response?.error?.extra ?? null,
    );
  }
  return response.data;
}

const SYNC_PROVIDERS = new Set(['notion', 'obsidian', 'feishu', 'github', 'siyuan']);
const OPEN_TARGETS = new Set(['source', ...SYNC_PROVIDERS]);

function parseOpenTarget(value) {
  const target = String(value || '')
    .trim()
    .toLowerCase();
  if (!OPEN_TARGETS.has(target)) {
    throw codedError('usage_error', `target must be one of: ${[...OPEN_TARGETS].join(', ')}`, EXIT.usage);
  }
  return target;
}

function parseSyncProvider(value, label = 'provider') {
  const provider = String(value || '')
    .trim()
    .toLowerCase();
  if (!SYNC_PROVIDERS.has(provider)) {
    throw codedError('usage_error', `${label} must be one of: ${[...SYNC_PROVIDERS].join(', ')}`, EXIT.usage);
  }
  return provider;
}

const PROVIDER_CONFIG_KEYS = {
  notion: {
    'parent-page-id': 'parentPageId',
    'parent-page-title': 'parentPageTitle',
    'chat-database-id': ['databaseIds', 'chat'],
    'article-database-id': ['databaseIds', 'article'],
    'video-database-id': ['databaseIds', 'video'],
  },
  feishu: {
    'client-id': 'clientId',
    'client-secret': 'clientSecret',
    'token-exchange-proxy-url': 'tokenExchangeProxyUrl',
    'chat-folder': 'chatFolder',
    'article-folder': 'articleFolder',
    'video-folder': 'videoFolder',
  },
  obsidian: {
    'api-base-url': 'apiBaseUrl',
    'api-key': 'apiKey',
    'auth-header-name': 'authHeaderName',
    'chat-folder': 'chatFolder',
    'article-folder': 'articleFolder',
    'video-folder': 'videoFolder',
    'group-by-domain': 'groupByDomain',
  },
  github: {
    repository: 'repository',
    branch: 'branch',
    'chat-folder': 'chatFolder',
    'article-folder': 'articleFolder',
    'video-folder': 'videoFolder',
    'group-by-domain': 'groupByDomain',
    'chat-attachment-folder': 'chatAttachmentFolder',
    'article-attachment-folder': 'articleAttachmentFolder',
    'video-attachment-folder': 'videoAttachmentFolder',
  },
  siyuan: { 'base-url': 'baseUrl', 'notebook-id': 'notebookId', 'parent-id': 'parentId', mode: 'mode' },
};

function providerConfigPatch(provider, keyInput, value) {
  const key = String(keyInput || '')
    .trim()
    .toLowerCase();
  const target = PROVIDER_CONFIG_KEYS[provider]?.[key];
  if (!target) throw codedError('usage_error', `Unknown ${provider} config key: ${key}`, EXIT.usage);
  if (Array.isArray(target)) return { [target[0]]: { [target[1]]: value } };
  if (target === 'groupByDomain') {
    if (value !== 'true' && value !== 'false')
      throw codedError('usage_error', 'group-by-domain must be true or false', EXIT.usage);
    return { groupByDomain: value === 'true' };
  }
  return { [target]: value };
}

async function waitForSyncJob(selected, provider, jobId, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let observedExpectedJob = false;
  let lastObservedStatus = null;
  while (true) {
    const status = await requestSelected(selected, 'sync.status', { provider });
    lastObservedStatus = status;
    const job = status?.job && typeof status.job === 'object' ? status.job : null;
    const isExpectedJob = String(job?.id || '') === jobId;
    if (isExpectedJob) observedExpectedJob = true;

    if (isExpectedJob && status?.active === false) {
      if (job?.status === 'done') return status;
      if (job?.status === 'aborted') {
        throw codedError('sync_aborted', 'Sync job was aborted', EXIT.business, { provider, jobId, status });
      }
    }

    if (status?.active === false && !observedExpectedJob) {
      throw codedError('sync_start_failed', 'Accepted sync job never became durable', EXIT.business, {
        provider,
        jobId,
        lastObservedStatus,
      });
    }

    if (Date.now() >= deadline) {
      throw codedError('sync_wait_timeout', 'Timed out waiting for sync job', EXIT.business, {
        provider,
        jobId,
        lastObservedStatus,
      });
    }
    await sleep(250);
  }
}

function publicInstance(item, preferredId) {
  const entry = item.entry;
  return {
    cliInstanceId: entry.cliInstanceId,
    browserFamily: entry.browserFamily,
    extensionVersion: entry.extensionVersion,
    runtimeId: entry.runtimeId,
    protocolVersion: entry.protocolVersion,
    startedAt: entry.startedAt,
    preferred: String(preferredId || '') === String(entry.cliInstanceId || ''),
  };
}

export function diagnoseDoctorState({ installation, discovery, selection, selectionError }) {
  if (selection) {
    return { code: 'ok', message: 'A SyncNos browser instance is online.', candidateReasons: [] };
  }
  if (selectionError?.code === 'instance_ambiguous') {
    return {
      code: 'instance_ambiguous',
      message: 'Multiple SyncNos instances are online; choose one or set a default.',
      candidateReasons: [],
    };
  }
  const protocolMismatch = discovery?.offline?.find((item) => item?.reason === 'protocol_mismatch');
  if (protocolMismatch) {
    return {
      code: 'protocol_mismatch',
      message: 'A SyncNos endpoint is present but uses a different CLI protocol version.',
      candidateReasons: [],
    };
  }
  if (!installation?.platformSupported) {
    return {
      code: 'unsupported_platform',
      message: 'SyncNos CLI Native Messaging installation is supported on macOS, Windows, and Linux.',
      candidateReasons: [],
    };
  }
  const packageReady =
    installation?.package?.packagePresent === true &&
    installation?.package?.nodeExecutable === true &&
    installation?.package?.nativeHostPresent === true;
  if (!packageReady) {
    return {
      code: 'package_invalid',
      message: 'The installed SyncNos CLI package or Node/native-host runtime is incomplete.',
      candidateReasons: [],
    };
  }
  const validRegistrations = (installation?.registrations || []).filter((item) => item.present && item.valid);
  const anyRegistrationPresent = (installation?.registrations || []).some((item) => item.present);
  if (validRegistrations.length === 0) {
    if (anyRegistrationPresent || installation?.launcher?.present) {
      return {
        code: 'native_host_install_invalid',
        message: 'SyncNos Native Messaging launcher or registration is present but invalid or stale.',
        candidateReasons: [],
      };
    }
    return {
      code: 'native_host_not_installed',
      message: 'SyncNos Native Messaging host is not installed for any supported browser.',
      candidateReasons: [],
    };
  }
  if (
    !installation?.launcher?.matchesCurrentPackage ||
    installation?.launcher?.executable !== true ||
    installation?.launcher?.modeValid !== true
  ) {
    return {
      code: 'native_host_install_invalid',
      message: 'SyncNos Native Messaging launcher is stale or not executable.',
      candidateReasons: [],
    };
  }
  return {
    code: 'extension_unreachable',
    message: 'Native Messaging is installed, but no SyncNos browser instance is currently reachable.',
    candidateReasons: [
      'browser_not_running',
      'local_cli_integration_disabled',
      'native_messaging_permission_not_granted_or_revoked',
    ],
  };
}

function formatHuman(result) {
  if (!result?.ok) return `ERROR ${result?.error?.code || 'unknown'}: ${result?.error?.message || 'failed'}\n`;
  return `${JSON.stringify(result.data, null, 2)}\n`;
}

function writeResult(stream, result, human = false) {
  stream.write(human ? formatHuman(result) : `${JSON.stringify(result)}\n`);
}

// Leaf definitions own command discovery, permitted flags, usage and detailed help.
const GROUPS = {
  conversation: 'Edit, merge, delete or repair saved conversations',
  comments: 'Manage conversation comments',
  mention: 'Find and build saved-item mentions',
  notion: 'Configure Notion synchronization',
  feishu: 'Configure Feishu synchronization',
  obsidian: 'Configure Obsidian synchronization',
  github: 'Configure GitHub synchronization',
  siyuan: 'Configure SiYuan synchronization',
  settings: 'Inspect and change public extension settings',
  export: 'Export saved conversations to files',
  backup: 'Back up or restore the local library',
};

function commandDefinitions() {
  const commands = [];
  const add = (path, summary, operands = '', flags = [], notes = '', offline = false) => {
    commands.push({
      words: path.split(' '),
      summary,
      operands,
      flags: [...(offline ? [] : ['instance']), ...flags, 'human'],
      notes,
    });
  };
  const reference = '<conversation-id|SyncNos-URL>';
  const ids = '<conversation-id> [...]';
  const providerChoices = [...SYNC_PROVIDERS].join('|');
  add(
    'install',
    'Register the CLI native host for the current user',
    '',
    ['browser', 'extension-id'],
    'Without --browser, detect supported installed browsers and deduplicate registration targets. ' +
      'Only user-level registrations are written. Use an explicit browser and --extension-id only for a confirmed dev extension. ' +
      'Do not edit browser profiles or manually patch native-host registration. Verify both installationHealthy and reachability using doctor.',
    true,
  );
  add(
    'uninstall',
    'Remove SyncNos-owned native-host registrations',
    '',
    ['browser'],
    'Without --browser, removes only declared SyncNos registration targets; removes the launcher after the last target is gone. ' +
      'Inspect the returned affected targets. Does not remove the browser or its saved library.',
    true,
  );
  add(
    'instances',
    'List online instances or change the persistent default',
    '',
    ['set-default', 'clear-default'],
    '--set-default and --clear-default are mutually exclusive. Set a default only when requested; the target must be online. ' +
      'Returns preferredCliInstanceId and instances.',
    true,
  );
  add('status', 'Inspect the selected browser instance', '', [], 'Returns instance identity and ping data.');
  add('revision', 'Read the selected library revision', '', [], 'Returns the selected instance and current revision.');
  add(
    'list',
    'List a bounded page of saved conversations',
    '',
    ['source', 'site', 'limit', 'cursor'],
    'Limit is capped at 200; omitted limit uses the extension default. Return cursor unchanged for the next page. Use export for complete file delivery.',
  );
  add(
    'get',
    'Read a saved conversation and its messages',
    reference,
    ['message-key'],
    'Accepts a numeric ID or exact SyncNos citation URL. A message link or --message-key returns the conversation plus targetMessage. Conflicting keys fail.',
  );
  add(
    'search',
    'Search saved conversations',
    '<query...>',
    ['source', 'site', 'after', 'before', 'limit'],
    'Nonempty query; default limit 20, capped at 100. ISO after must precede before when both are supplied.',
  );
  add('stats', 'Read library statistics');
  add(
    'conversation update-url',
    'Change a conversation source URL',
    '<conversation-id> <url>',
    ['merge-existing'],
    'May merge with an existing conversation only when --merge-existing is supplied; verify the retained identity.',
  );
  add(
    'conversation merge',
    'Merge two saved conversations',
    '',
    ['keep', 'remove'],
    'Both --keep and --remove are required. Changes library contents; read back the retained item.',
  );
  add(
    'conversation delete',
    'Delete saved conversations',
    ids,
    [],
    'Deletes the specified IDs from the local library.',
  );
  add(
    'conversation backfill-images',
    'Recover missing content images',
    '<conversation-id>',
    [],
    'Uses the extension collector and saved source identity.',
  );
  add(
    'capture',
    'Collect an open webpage, AI conversation or video',
    '',
    ['url'],
    'Without --url uses the active tab in the last-focused browser window. Prefer an exact known open URL; no match or multiple matches fails. ' +
      'ChatGPT Advanced failure may retain earlier pages. Verify saved content before retrying. For video, inspect subtitleStatus; a saved item does not prove subtitle capture.',
  );
  const commentNotes =
    'Text accepts Markdown and math source. Author is assigned by the extension; no caller override. Markdown images do not attach files. ' +
    'Selection-anchored root comments require exact browser selection; never fabricate a locator.';
  add('comments list', 'Read comment threads', '<conversation-id>');
  add('comments add', 'Add a root comment', '<conversation-id>', ['text'], commentNotes);
  add('comments reply', 'Reply to a comment', '<conversation-id> <parent-id>', ['text'], commentNotes);
  add(
    'comments delete',
    'Delete a comment',
    '<comment-id>',
    [],
    'Deleting a root removes its thread; deleting a reply removes that reply.',
  );
  add(
    'mention search',
    'Find mention candidates',
    '[query...]',
    ['limit'],
    'Limit is capped at 50; omitted limit uses the extension default.',
  );
  add(
    'mention build',
    'Build mention insertion text',
    '<conversation-id>',
    [],
    'Returns insertion text; does not edit the webpage composer.',
  );
  add(
    'open',
    'Resolve or open a saved item destination',
    reference,
    ['target', 'launch'],
    'Targets: ' +
      [...OPEN_TARGETS].join('|') +
      '. Without --launch, only resolves the destination. --launch requires an explicit --target.',
  );
  add(
    'link',
    'Create a verified SyncNos-local citation',
    reference,
    ['message-key'],
    'Returns a clickable url; does not open it.',
  );
  add(
    'capabilities',
    'Inspect the CLI protocol and browser-required capabilities',
    '',
    [],
    'Offline JSON includes protocolVersion, publicMethods and browserRequired. RPC names are not a second command syntax.',
    true,
  );

  for (const provider of SYNC_PROVIDERS) {
    if (['notion', 'feishu', 'github'].includes(provider)) {
      const actions =
        provider === 'github' ? ['status', 'start', 'poll', 'cancel', 'disconnect'] : ['status', 'start', 'disconnect'];
      for (const action of actions) {
        const notes =
          action === 'start'
            ? 'Starts authentication; complete user approval in the browser and verify auth status. ' +
              (provider === 'github'
                ? 'Use returned verificationUri and userCode; poll as needed. Do not expose deviceCode.'
                : provider === 'notion'
                  ? 'Manual token connection is a browser settings flow, not a CLI auth command.'
                  : '')
            : action === 'disconnect'
              ? 'Disconnects the existing provider authorization; use only when requested.'
              : '';
        add(provider + ' auth ' + action, action + ' ' + provider + ' authentication', '', [], notes);
      }
    }
    add(provider + ' config get', 'Read public ' + provider + ' configuration');
    const keys = Object.keys(PROVIDER_CONFIG_KEYS[provider]).join('|');
    add(
      provider + ' config set',
      'Change public ' + provider + ' configuration',
      '<key> <value>',
      [],
      'Keys: ' +
        keys +
        '. group-by-domain (where supported) accepts true or false. ' +
        'Do not disclose credentials. Folder changes for GitHub or Obsidian can move managed notes on the next sync.',
    );
  }
  add('notion pages list', 'List accessible Notion destination pages');
  add(
    'notion config reset-database',
    'Reset the managed database binding',
    '<chat|article|video>',
    [],
    'Changes the binding; does not prove successful subsequent sync.',
  );
  add('github repos list', 'List accessible GitHub repositories');
  add('github test', 'Test the configured GitHub connection');
  add(
    'github init',
    'Initialize the configured GitHub destination',
    '',
    [],
    'May write to the configured remote destination.',
  );
  add('obsidian test', 'Test the configured Obsidian connection');
  add('siyuan notebooks list', 'List SiYuan notebooks');
  add('siyuan docs search', 'Search SiYuan documents', '[keyword...]');
  add('siyuan test', 'Test the configured SiYuan connection', '', [], 'Set the API token in extension settings.');
  add(
    'sync',
    'Synchronize saved items to a provider',
    ids,
    ['to', 'no-wait', 'timeout'],
    'Required --to: ' +
      providerChoices +
      '. Default waits for the exact accepted job ID to reach its terminal state. ' +
      'Timeout defaults to 600 seconds, capped at 86400. sync_wait_timeout does not cancel the job; check sync status before retrying. Use --no-wait only for requested asynchronous work.',
  );
  add(
    'sync status',
    'Inspect a provider sync job',
    '',
    ['provider'],
    'Required --provider: ' + providerChoices + '. Verify the expected job ID, not an older terminal result.',
  );
  add('settings schema', 'Read public setting keys, types and constraints');
  add('settings get', 'Read public settings', '[public-key]');
  add(
    'settings set',
    'Change a public setting',
    '<public-key> <value>',
    [],
    'Read settings schema first. Boolean values are true/false; object values are JSON. No private keys.',
  );
  for (const format of ['markdown', 'json']) {
    add(
      'export ' + format,
      'Export conversations as ' + format,
      ids,
      ['output', 'force'],
      'Requires --output. Writes a file at the resolved host path and returns metadata, not the entire file in stdout.',
    );
  }
  add(
    'backup export',
    'Write a complete local library backup',
    '',
    ['output', 'force'],
    'Requires --output. Returns file metadata; verify the resulting backup.',
  );
  add(
    'backup import',
    'Restore a local library backup',
    '<path>',
    [],
    'Mutates the selected library; confirm the target and requested restore. Verify actual restored state.',
  );
  add(
    'doctor',
    'Diagnose CLI installation and browser reachability',
    '',
    [],
    'Offline diagnosis returns healthy, installationHealthy, diagnosis.code and candidateReasons. Candidates are hypotheses, not proven causes. ' +
      'package_invalid: repair the actual CLI package (preserve a linked dev build). native_host_install_invalid or native_host_not_installed: use install. ' +
      'protocol_mismatch: align CLI, host and extension versions. extension_unreachable with unhealthy installation: repair registration first. ' +
      'If healthy but unreachable, inspect the target browser and Local CLI Integration permission. Verify doctor and status after repair.',
    true,
  );
  return commands;
}

function usage(path, platform) {
  const commands = commandDefinitions();
  const exact = commands.find(
    (item) => item.words.length === path.length && path.every((word, index) => item.words[index] === word),
  );
  const descendants = commands.filter(
    (item) => item.words.length > path.length && path.every((word, index) => item.words[index] === word),
  );
  if (path.length && !exact && !descendants.length) {
    throw codedError('usage_error', 'Unknown help path: ' + path.join(' '), EXIT.usage);
  }
  const prefix = ['syncnos', ...path].join(' ');
  const lines = [
    exact?.summary ||
      GROUPS[path.join(' ')] ||
      (path.length ? 'Manage ' + path.join(' ') : 'SyncNos — access saved browser content from the command line'),
  ];
  lines.push(
    '',
    'Usage: ' + prefix + (exact ? (exact.operands ? ' ' + exact.operands : '') + ' [options]' : ' <command> [options]'),
  );
  if (descendants.length) {
    const names = [...new Set(descendants.map((item) => item.words[path.length]))];
    lines.push(
      '',
      'Commands:',
      ...names.map((name) => {
        const full = [...path, name].join(' ');
        const item = commands.find((entry) => entry.words.join(' ') === full);
        return '  ' + name.padEnd(18) + (item?.summary || GROUPS[full] || 'Manage ' + full);
      }),
    );
  }
  lines.push('', 'Options:', '  -h, --help    Show help without performing an operation.');
  if (!path.length) lines.push('  --version     Print the actual CLI package version.');
  if (exact) {
    for (const name of exact.flags) {
      const [, , value, description] = FLAGS[name];
      lines.push('  ' + ('--' + name + (value ? ' ' + value : '')).padEnd(25) + description);
    }
    if (exact.flags.includes('browser')) lines.push('  Browser IDs: ' + listBrowserTargets({ platform }).join('|'));
    if (exact.notes) lines.push('', 'Notes:', '  ' + exact.notes);
    const examples = {
      list: ['syncnos list --limit 20'],
      search: ['syncnos search "example query" --limit 10'],
      get: ['syncnos get 123'],
      capture: ['syncnos capture --url https://example.com/article'],
      'comments add': ['syncnos comments add 123 --text "Example note"'],
      sync: ['syncnos sync 123 --to notion'],
      'export markdown': ['syncnos export markdown 123 --output ./article.md'],
      'backup export': ['syncnos backup export --output ./library.zip'],
      'settings set': ['syncnos settings schema'],
      install: ['syncnos install', 'syncnos doctor'],
    }[path.join(' ')];
    if (examples) lines.push('', 'Examples:', ...examples.map((line) => '  ' + line));
  }
  lines.push(
    '',
    'Output:',
    '  Operational commands return JSON {ok,data,error}; --human is secondary. Errors use error.code and error.extra.',
    '  Exit codes: 0 success, 2 usage, 3 instance selection, 4 transport, 5 business failure.',
  );
  if (!path.length || exact?.flags.includes('instance')) {
    lines.push(
      '',
      'Scope:',
      '  Browser operations require an online extension with Local CLI Integration enabled.',
      '  Select explicit --instance, then online preferred instance, then sole online instance. Ambiguity fails; use instances.',
      '  Verify the final business state before retrying an uncertain mutation. Never read private browser storage directly.',
    );
  }
  if (!path.length)
    lines.push(
      '',
      'Examples:',
      '  syncnos list --help',
      '  syncnos notion auth --help',
      '  syncnos help sync status',
      '  syncnos doctor',
      '',
      'Notes:',
      '  Use the selected executable help and capabilities. Use -- to end options; for literal dash-prefixed option values use --flag=value.',
    );
  return lines.join('\n');
}

export async function runCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    runtimeRoot,
    homeDir,
    localAppDataDir,
    xdgDataHome,
    env = process.env,
    platform = process.platform,
    nodePath = process.execPath,
    nativeHostPath,
    registryRunner,
    browserPathExists,
  } = {},
) {
  void stderr;
  let options;
  try {
    options = parseArgs(argv, platform);
  } catch (error) {
    writeResult(stdout, envelopeError(error.exitCode ? error.code : 'usage_error', error.message), false);
    return error.exitCode || EXIT.usage;
  }
  if (options.help !== undefined) {
    stdout.write(`${options.help}\n`);
    return EXIT.success;
  }

  const configOptions = { homeDir, localAppDataDir, xdgDataHome, env, platform };
  const context = { runtimeRoot, homeDir, platform, nodePath, nativeHostPath, configOptions };
  try {
    if (options.command === 'capabilities') {
      if (options.positionals.length) {
        throw codedError('usage_error', 'capabilities does not accept positional arguments', EXIT.usage);
      }
      writeResult(
        stdout,
        envelopeOk({
          protocolVersion: contract.protocolVersion,
          publicMethods: contract.publicMethods,
          browserRequired: contract.browserRequired,
        }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'install') {
      if (options.positionals.length) {
        throw codedError('usage_error', 'install does not accept positional arguments', EXIT.usage);
      }
      if (options.extensionId && !options.browser) {
        throw codedError('usage_error', '--extension-id requires an explicit --browser', EXIT.usage);
      }
      if (options.browser) {
        const installed = await installNativeHost({
          browser: options.browser,
          extensionId: options.extensionId,
          homeDir,
          localAppDataDir,
          xdgDataHome,
          env,
          platform,
          nodePath,
          registryRunner,
          ...(nativeHostPath ? { nativeHostPath } : null),
        });
        writeResult(stdout, envelopeOk(installed), options.human);
        return EXIT.success;
      }

      if (!isCliInstallPlatformSupported(platform)) {
        throw codedError('unsupported_platform', `SyncNos CLI install does not support ${platform}`, EXIT.transport);
      }
      const detectedBrowsers = await discoverInstalledBrowsers({
        platform,
        homeDir,
        localAppDataDir,
        env,
        ...(browserPathExists ? { pathExists: browserPathExists } : null),
      });
      if (!detectedBrowsers.length) {
        throw codedError('browser_not_found', 'No supported browser installation was detected', EXIT.business);
      }
      const installed = await installNativeHosts({
        browsers: detectedBrowsers,
        homeDir,
        localAppDataDir,
        xdgDataHome,
        env,
        platform,
        nodePath,
        registryRunner,
        ...(nativeHostPath ? { nativeHostPath } : null),
      });
      const detectedIds = new Set(detectedBrowsers.map((item) => item.id));
      writeResult(
        stdout,
        envelopeOk({
          detectedBrowsers,
          registeredTargets: installed.registrations,
          notDetected: listBrowserTargets({ platform }).filter((id) => !detectedIds.has(id)),
          launcherPath: installed.launcherPath,
          nativeHostPath: installed.nativeHostPath,
          nodePath: installed.nodePath,
        }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'uninstall') {
      if (options.positionals.length) {
        throw codedError('usage_error', 'uninstall does not accept positional arguments', EXIT.usage);
      }
      const removed = await uninstallNativeHost({
        browser: options.browser,
        homeDir,
        localAppDataDir,
        xdgDataHome,
        env,
        platform,
        registryRunner,
      });
      writeResult(stdout, envelopeOk(removed), options.human);
      return EXIT.success;
    }

    if (options.command === 'instances') {
      if (options.positionals.length)
        throw codedError('usage_error', 'instances does not accept positional arguments', EXIT.usage);
      if (options.setDefault && options.clearDefault) {
        throw codedError('usage_error', '--set-default and --clear-default cannot be combined', EXIT.usage);
      }
      const discovery = await discoverInstances({ runtimeRoot, cleanupStale: true });
      let config = await readUserConfig(configOptions);
      if (options.setDefault) {
        const match = discovery.online.find((item) => item.entry.cliInstanceId === options.setDefault);
        if (!match) throw codedError('instance_offline', 'Default instance must be online', EXIT.instance);
        config = await setPreferredInstance(options.setDefault, configOptions);
      } else if (options.clearDefault) {
        config = await clearPreferredInstance(configOptions);
      }
      writeResult(
        stdout,
        envelopeOk({
          preferredCliInstanceId: config.preferredCliInstanceId,
          instances: discovery.online.map((item) => publicInstance(item, config.preferredCliInstanceId)),
        }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'status') {
      if (options.positionals.length)
        throw codedError('usage_error', 'status does not accept positional arguments', EXIT.usage);
      const { selected, config } = await selectedInstance(options, context);
      writeResult(
        stdout,
        envelopeOk({
          instance: publicInstance(selected, config.preferredCliInstanceId),
          ping: selected.ping,
        }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'revision') {
      if (options.positionals.length)
        throw codedError('usage_error', 'revision does not accept positional arguments', EXIT.usage);
      const { selected, config } = await selectedInstance(options, context);
      const revision = await requestSelected(selected, 'revision.get');
      writeResult(
        stdout,
        envelopeOk({ instance: publicInstance(selected, config.preferredCliInstanceId), revision }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'list') {
      if (options.positionals.length)
        throw codedError('usage_error', 'list does not accept positional arguments', EXIT.usage);
      const { selected } = await selectedInstance(options, context);
      const limit = options.limit == null ? undefined : parsePositiveInteger(options.limit, 'limit', { max: 200 });
      const cursor = options.cursor == null ? null : parseConversationCursorToken(options.cursor);
      const page = await requestSelected(selected, 'conversation.list', {
        sourceKey: options.sourceKey || 'all',
        siteKey: options.siteKey || 'all',
        limit,
        cursor,
      });
      writeResult(
        stdout,
        envelopeOk({
          ...page,
          cursor: formatConversationCursorToken(page?.cursor),
        }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'get') {
      if (options.positionals.length !== 1)
        throw codedError('usage_error', 'get requires exactly one conversation id or SyncNos URL', EXIT.usage);
      const reference = parseConversationReference(options.positionals[0]);
      const messageKey = selectedMessageKey(reference, options.messageKey);
      const { selected } = await selectedInstance(options, context);
      const conversationId = await resolveConversationId(selected, reference);
      const detail = await requestSelected(selected, 'conversation.get', { conversationId });
      verifyConversationReference(reference, detail);
      if (messageKey) {
        const targetMessage = detail?.messages?.find((item) => item?.messageKey === messageKey);
        if (!targetMessage)
          throw codedError('message_not_found', 'Message key does not belong to this conversation', EXIT.business);
        writeResult(stdout, envelopeOk({ ...detail, targetMessage }), options.human);
      } else {
        writeResult(stdout, envelopeOk(detail), options.human);
      }
      return EXIT.success;
    }

    if (options.command === 'link') {
      if (options.positionals.length !== 1)
        throw codedError('usage_error', 'link requires exactly one conversation id or SyncNos URL', EXIT.usage);
      const reference = parseConversationReference(options.positionals[0]);
      const messageKey = selectedMessageKey(reference, options.messageKey);
      const { selected } = await selectedInstance(options, context);
      const conversationId = await resolveConversationId(selected, reference);
      const detail = await requestSelected(selected, 'conversation.get', { conversationId });
      verifyConversationReference(reference, detail);
      const source = String(detail?.conversation?.source || '')
        .trim()
        .toLowerCase();
      const conversationKey = String(detail?.conversation?.conversationKey || '').trim();
      if (!source || !conversationKey)
        throw codedError(
          'conversation_identity_unavailable',
          'Conversation has no stable source identity',
          EXIT.business,
        );
      if (messageKey && !detail?.messages?.some((item) => item?.messageKey === messageKey))
        throw codedError('message_not_found', 'Message key does not belong to this conversation', EXIT.business);
      const loc = Buffer.from(`${source}||${conversationKey}`, 'utf8').toString('base64url');
      if (loc.length > 4096)
        throw codedError('link_unavailable', 'Conversation identity is too long for a link', EXIT.business);
      const params = new URLSearchParams({ loc });
      if (messageKey) params.set('message', messageKey);
      const url = `${SYNCNOS_LINK_BASE}#/open?${params}`;
      writeResult(
        stdout,
        envelopeOk({ url, source, conversationKey, ...(messageKey ? { messageKey } : null) }),
        options.human,
      );
      return EXIT.success;
    }

    if (options.command === 'search') {
      const query = options.positionals.join(' ').trim();
      if (!query) throw codedError('usage_error', 'search requires a non-empty query', EXIT.usage);
      const limit = options.limit == null ? 20 : parsePositiveInteger(options.limit, 'limit', { max: 100 });
      const after = parseIsoTimestamp(options.after, 'after');
      const before = parseIsoTimestamp(options.before, 'before');
      if (after != null && before != null && after >= before) {
        throw codedError('usage_error', 'after must be earlier than before', EXIT.usage);
      }
      const { selected } = await selectedInstance(options, context);
      const results = await requestSelected(selected, 'conversation.search', {
        query,
        sourceKey: options.sourceKey || 'all',
        siteKey: options.siteKey || 'all',
        after,
        before,
        limit,
      });
      writeResult(stdout, envelopeOk(results), options.human);
      return EXIT.success;
    }

    if (options.command === 'conversation') {
      const action = String(options.positionals[0] || '');
      if (action === 'update-url') {
        if (options.positionals.length !== 3) {
          throw codedError('usage_error', 'conversation update-url requires a conversation id and URL', EXIT.usage);
        }
        const conversationId = parsePositiveInteger(options.positionals[1], 'conversation id');
        const url = String(options.positionals[2] || '').trim();
        if (!url) throw codedError('usage_error', 'conversation update-url requires a URL', EXIT.usage);
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'conversation.update-url', {
          conversationId,
          url,
          mergeExisting: options.mergeExisting === true,
        });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (action === 'merge') {
        if (options.positionals.length !== 1 || options.keep == null || options.remove == null) {
          throw codedError('usage_error', 'conversation merge requires --keep and --remove', EXIT.usage);
        }
        const keepConversationId = parsePositiveInteger(options.keep, 'keep id');
        const removeConversationId = parsePositiveInteger(options.remove, 'remove id');
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'conversation.merge', {
          keepConversationId,
          removeConversationId,
        });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (action === 'delete') {
        if (options.positionals.length < 2)
          throw codedError('usage_error', 'conversation delete requires at least one conversation id', EXIT.usage);
        const conversationIds = options.positionals
          .slice(1)
          .map((value) => parsePositiveInteger(value, 'conversation id'));
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'conversation.delete', { conversationIds });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (action === 'backfill-images') {
        if (options.positionals.length !== 2)
          throw codedError('usage_error', 'conversation backfill-images requires one conversation id', EXIT.usage);
        const conversationId = parsePositiveInteger(options.positionals[1], 'conversation id');
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'conversation.images.backfill', { conversationId });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      throw codedError(
        'usage_error',
        'conversation action must be update-url, merge, delete, or backfill-images',
        EXIT.usage,
      );
    }

    if (options.command === 'capture') {
      if (options.positionals.length)
        throw codedError('usage_error', 'capture does not accept positional arguments', EXIT.usage);
      let url;
      if (options.url != null) {
        try {
          const parsed = new URL(options.url);
          if (
            !['http:', 'https:'].includes(parsed.protocol) ||
            parsed.username ||
            parsed.password ||
            /\s/u.test(options.url)
          ) {
            throw new Error('invalid capture URL');
          }
          url = parsed.href;
        } catch {
          throw codedError('usage_error', '--url must be an HTTP(S) URL without embedded credentials', EXIT.usage);
        }
      }
      const { selected } = await selectedInstance(options, context);
      const result = await requestSelected(selected, 'capture.current-page', url == null ? {} : { url });
      writeResult(stdout, envelopeOk(result), options.human);
      return EXIT.success;
    }

    if (options.command === 'comments') {
      const action = String(options.positionals[0] || '');
      if (action === 'list') {
        if (options.positionals.length !== 2)
          throw codedError('usage_error', 'comments list requires one conversation id', EXIT.usage);
        const conversationId = parsePositiveInteger(options.positionals[1], 'conversation id');
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'comments.list', { conversationId });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      if (action === 'add') {
        if (options.positionals.length !== 2)
          throw codedError('usage_error', 'comments add requires one conversation id and --text', EXIT.usage);
        const conversationId = parsePositiveInteger(options.positionals[1], 'conversation id');
        const text = String(options.text || '').trim();
        if (!text) throw codedError('usage_error', 'comment text is required', EXIT.usage);
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'comments.add', { conversationId, text });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      if (action === 'reply') {
        if (options.positionals.length !== 3) {
          throw codedError('usage_error', 'comments reply requires conversation id, parent id, and --text', EXIT.usage);
        }
        const conversationId = parsePositiveInteger(options.positionals[1], 'conversation id');
        const parentId = parsePositiveInteger(options.positionals[2], 'parent comment id');
        const text = String(options.text || '').trim();
        if (!text) throw codedError('usage_error', 'reply text is required', EXIT.usage);
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'comments.reply', { conversationId, parentId, text });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      if (action === 'delete') {
        if (options.positionals.length !== 2) {
          throw codedError('usage_error', 'comments delete requires one comment id', EXIT.usage);
        }
        const commentId = parsePositiveInteger(options.positionals[1], 'comment id');
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'comments.delete', { commentId });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      throw codedError('usage_error', 'comments action must be list, add, reply, or delete', EXIT.usage);
    }

    if (options.command === 'mention') {
      const action = String(options.positionals[0] || '');
      if (action === 'search') {
        const query = options.positionals.slice(1).join(' ').trim();
        const limit = options.limit == null ? undefined : parsePositiveInteger(options.limit, 'limit', { max: 50 });
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'mention.search', { query, limit });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      if (action === 'build') {
        if (options.positionals.length !== 2)
          throw codedError('usage_error', 'mention build requires one conversation id', EXIT.usage);
        const conversationId = parsePositiveInteger(options.positionals[1], 'conversation id');
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'mention.build-insert-text', { conversationId });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      throw codedError('usage_error', 'mention action must be search or build', EXIT.usage);
    }

    if (options.command === 'open') {
      if (options.positionals.length !== 1) {
        throw codedError('usage_error', 'open requires exactly one conversation id or SyncNos URL', EXIT.usage);
      }
      const reference = parseConversationReference(options.positionals[0]);
      const target = options.target == null ? null : parseOpenTarget(options.target);
      if (options.launch && !target) {
        throw codedError('usage_error', 'open --launch requires --target', EXIT.usage);
      }
      const { selected } = await selectedInstance(options, context);
      const conversationId = await resolveConversationId(selected, reference);
      const result = await requestSelected(selected, options.launch ? 'open.launch' : 'open.resolve', {
        conversationId,
        ...(target ? { target } : null),
      });
      writeResult(stdout, envelopeOk(result), options.human);
      return EXIT.success;
    }

    if (options.command === 'settings') {
      const action = String(options.positionals[0] || '');
      if (action === 'schema') {
        if (options.positionals.length !== 1) {
          throw codedError('usage_error', 'settings schema accepts no key', EXIT.usage);
        }
        const { selected } = await selectedInstance(options, context);
        const schema = await requestSelected(selected, 'settings.schema');
        writeResult(stdout, envelopeOk(schema), options.human);
        return EXIT.success;
      }
      if (action === 'get') {
        if (options.positionals.length > 2) {
          throw codedError('usage_error', 'settings get accepts at most one key', EXIT.usage);
        }
        const { selected } = await selectedInstance(options, context);
        const key = String(options.positionals[1] || '').trim();
        const value = await requestSelected(selected, 'settings.get', key ? { key } : {});
        writeResult(stdout, envelopeOk(value), options.human);
        return EXIT.success;
      }
      if (action === 'set') {
        if (options.positionals.length < 3) {
          throw codedError('usage_error', 'settings set requires a public key and value', EXIT.usage);
        }
        const key = String(options.positionals[1] || '').trim();
        const raw = options.positionals.slice(2).join(' ');
        const { selected } = await selectedInstance(options, context);
        const schema = await requestSelected(selected, 'settings.schema');
        const entry = Array.isArray(schema) ? schema.find((item) => String(item?.key || '') === key) : null;
        if (!entry) throw codedError('settings_unknown_key', `Unknown public setting: ${key}`, EXIT.business);
        let value = raw;
        if (entry.type === 'boolean') {
          if (raw !== 'true' && raw !== 'false') {
            throw codedError('usage_error', `${key} requires true or false`, EXIT.usage);
          }
          value = raw === 'true';
        } else if (entry.type === 'object') {
          try {
            value = JSON.parse(raw);
          } catch {
            throw codedError('usage_error', `${key} requires valid JSON`, EXIT.usage);
          }
        }
        const result = await requestSelected(selected, 'settings.set', { key, value });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      throw codedError('usage_error', 'settings action must be schema, get, or set', EXIT.usage);
    }

    if (options.command === 'export') {
      const format = String(options.positionals[0] || '')
        .trim()
        .toLowerCase();
      if (format !== 'markdown' && format !== 'json') {
        throw codedError('usage_error', 'export format must be markdown or json', EXIT.usage);
      }
      if (options.positionals.length < 2) {
        throw codedError('usage_error', `export ${format} requires at least one conversation id`, EXIT.usage);
      }
      if (!options.output) throw codedError('usage_error', 'export requires --output <path>', EXIT.usage);
      const conversationIds = options.positionals
        .slice(1)
        .map((value) => parsePositiveInteger(value, 'conversation id'));
      const { selected } = await selectedInstance(options, context);
      const result = await requestSelected(selected, `export.${format}`, {
        conversationIds,
        outputPath: resolvePath(options.output),
        force: options.force === true,
      });
      writeResult(stdout, envelopeOk(result), options.human);
      return EXIT.success;
    }

    if (options.command === 'backup') {
      const action = String(options.positionals[0] || '')
        .trim()
        .toLowerCase();
      if (action === 'export') {
        if (options.positionals.length !== 1) {
          throw codedError('usage_error', 'backup export accepts no positional path', EXIT.usage);
        }
        if (!options.output) throw codedError('usage_error', 'backup export requires --output <path>', EXIT.usage);
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'backup.export', {
          outputPath: resolvePath(options.output),
          force: options.force === true,
        });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      if (action === 'import') {
        if (options.positionals.length !== 2) {
          throw codedError('usage_error', 'backup import requires exactly one input path', EXIT.usage);
        }
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'backup.import', {
          inputPath: resolvePath(options.positionals[1]),
        });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }
      throw codedError('usage_error', 'backup action must be export or import', EXIT.usage);
    }

    if (
      options.command === 'notion' ||
      options.command === 'feishu' ||
      options.command === 'obsidian' ||
      options.command === 'github' ||
      options.command === 'siyuan'
    ) {
      const provider = options.command;

      const section = String(options.positionals[0] || '');
      const action = String(options.positionals[1] || '');
      let selectedPromise = null;
      const requestProvider = async (method, params = {}) => {
        selectedPromise ||= selectedInstance(options, context);
        const { selected } = await selectedPromise;
        return await requestSelected(selected, method, params);
      };

      if ((provider === 'notion' || provider === 'feishu' || provider === 'github') && section === 'auth') {
        const allowedActions =
          provider === 'github'
            ? new Set(['status', 'start', 'poll', 'cancel', 'disconnect'])
            : new Set(['status', 'start', 'disconnect']);
        if (options.positionals.length !== 2 || !allowedActions.has(action)) {
          throw codedError('usage_error', `invalid ${provider} auth action`, EXIT.usage);
        }
        const result = await requestProvider(`${provider}.auth.${action}`);
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (provider === 'notion' && section === 'pages' && action === 'list' && options.positionals.length === 2) {
        const result = await requestProvider('notion.pages.list');
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (provider === 'github' && section === 'repos' && action === 'list' && options.positionals.length === 2) {
        const result = await requestProvider('github.repos.list');
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (provider === 'siyuan' && section === 'notebooks' && action === 'list' && options.positionals.length === 2) {
        writeResult(stdout, envelopeOk(await requestProvider('siyuan.notebooks.list')), options.human);
        return EXIT.success;
      }

      if (provider === 'siyuan' && section === 'docs' && action === 'search') {
        const keyword = options.positionals.slice(2).join(' ').trim();
        writeResult(stdout, envelopeOk(await requestProvider('siyuan.docs.search', { keyword })), options.human);
        return EXIT.success;
      }

      if (section === 'config') {
        if (action === 'get' && options.positionals.length === 2) {
          const result = await requestProvider(`${provider}.config.get`);
          writeResult(stdout, envelopeOk(result), options.human);
          return EXIT.success;
        }
        if (action === 'set' && options.positionals.length === 4) {
          const patch = providerConfigPatch(provider, options.positionals[2], options.positionals[3]);
          const result = await requestProvider(`${provider}.config.set`, patch);
          writeResult(stdout, envelopeOk(result), options.human);
          return EXIT.success;
        }
        if (
          provider === 'notion' &&
          action === 'reset-database' &&
          options.positionals.length === 3 &&
          ['chat', 'article', 'video'].includes(String(options.positionals[2] || ''))
        ) {
          const result = await requestProvider('notion.config.reset-database', { kindId: options.positionals[2] });
          writeResult(stdout, envelopeOk(result), options.human);
          return EXIT.success;
        }
        throw codedError('usage_error', `invalid ${provider} config action`, EXIT.usage);
      }

      if (
        (provider === 'obsidian' || provider === 'siyuan') &&
        section === 'test' &&
        options.positionals.length === 1
      ) {
        const result = await requestProvider(`${provider}.test`);
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (provider === 'github' && (section === 'test' || section === 'init') && options.positionals.length === 1) {
        const result = await requestProvider(`github.${section}`);
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      throw codedError('usage_error', `invalid ${provider} command`, EXIT.usage);
    }

    if (options.command === 'sync') {
      if (String(options.positionals[0] || '') === 'status') {
        if (options.positionals.length !== 1 || !options.provider) {
          throw codedError('usage_error', 'sync status requires --provider', EXIT.usage);
        }
        const provider = parseSyncProvider(options.provider);
        const { selected } = await selectedInstance(options, context);
        const result = await requestSelected(selected, 'sync.status', { provider });
        writeResult(stdout, envelopeOk(result), options.human);
        return EXIT.success;
      }

      if (!options.to || !options.positionals.length) {
        throw codedError('usage_error', 'sync requires conversation ids and --to', EXIT.usage);
      }
      const provider = parseSyncProvider(options.to, 'to');
      const conversationIds = options.positionals.map((value) => parsePositiveInteger(value, 'conversation id'));
      const timeoutSeconds =
        options.timeout == null ? 600 : parsePositiveInteger(options.timeout, 'timeout', { max: 86_400 });
      const { selected } = await selectedInstance(options, context);
      const accepted = await requestSelected(selected, 'sync.start', { provider, conversationIds });
      const jobId = String(accepted?.jobId || '').trim();
      if (accepted?.started !== true || !jobId) {
        throw codedError('sync_start_failed', 'Sync start did not return an accepted job id', EXIT.business, {
          provider,
          accepted,
        });
      }
      if (options.noWait) {
        writeResult(stdout, envelopeOk({ started: true, provider, jobId }), options.human);
        return EXIT.success;
      }
      const status = await waitForSyncJob(selected, provider, jobId, timeoutSeconds);
      writeResult(stdout, envelopeOk({ provider, jobId, ...status }), options.human);
      return EXIT.success;
    }

    if (options.command === 'stats') {
      if (options.positionals.length)
        throw codedError('usage_error', 'stats does not accept positional arguments', EXIT.usage);
      const { selected } = await selectedInstance(options, context);
      const stats = await requestSelected(selected, 'conversation.stats');
      writeResult(stdout, envelopeOk(stats), options.human);
      return EXIT.success;
    }

    if (options.command === 'doctor') {
      if (options.positionals.length)
        throw codedError('usage_error', 'doctor does not accept positional arguments', EXIT.usage);
      const [discovery, config, installation] = await Promise.all([
        discoverInstances({ runtimeRoot, cleanupStale: false }),
        readUserConfig(configOptions),
        inspectCliInstallation({
          homeDir,
          localAppDataDir,
          xdgDataHome,
          env,
          platform,
          nodePath,
          registryRunner,
          browserPathExists,
          ...(nativeHostPath ? { nativeHostPath } : null),
        }),
      ]);
      let selection = null;
      let selectionError = null;
      try {
        selection = selectInstance(discovery.online, { preferredId: config.preferredCliInstanceId });
      } catch (error) {
        selectionError = { code: error.code || 'unknown', message: error.message };
      }
      const preferredOnline = config.preferredCliInstanceId
        ? discovery.online.some((item) => item.entry.cliInstanceId === config.preferredCliInstanceId)
        : null;
      const diagnosis = diagnoseDoctorState({ installation, discovery, selection, selectionError });
      const installationHealthy =
        installation.platformSupported &&
        installation.package.packagePresent &&
        installation.package.nodeExecutable &&
        installation.package.nativeHostPresent &&
        installation.launcher.matchesCurrentPackage &&
        installation.launcher.executable &&
        installation.launcher.modeValid &&
        installation.registrations.some((item) => item.present && item.valid);
      writeResult(
        stdout,
        envelopeOk({
          healthy: diagnosis.code === 'ok',
          diagnosis,
          installationHealthy,
          installation,
          preferredCliInstanceId: config.preferredCliInstanceId,
          preferredOnline,
          selectedCliInstanceId: selection?.entry?.cliInstanceId || null,
          online: discovery.online.map((item) => publicInstance(item, config.preferredCliInstanceId)),
          offline: discovery.offline.map((item) => ({
            cliInstanceId: item.entry?.cliInstanceId || null,
            reason: item.reason,
          })),
          invalidRegistry: discovery.invalid,
          selectionError,
        }),
        options.human,
      );
      return EXIT.success;
    }

    throw codedError('usage_error', `Unknown command: ${options.command}`, EXIT.usage);
  } catch (error) {
    const exitCode = Number(error?.exitCode) || EXIT.transport;
    writeResult(
      stdout,
      envelopeError(
        String(error?.code || 'transport_error'),
        String(error?.message || error || 'CLI failed'),
        error?.extra ?? null,
      ),
      options.human,
    );
    return exitCode;
  }
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(process.argv[1]).href === metaUrl;
  }
}

if (isMainModule(import.meta.url)) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}

export { EXIT };
