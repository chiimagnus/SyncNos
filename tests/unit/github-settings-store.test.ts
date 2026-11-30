import { beforeEach, describe, expect, it, vi } from 'vitest';

let store: Record<string, unknown>;

vi.mock('@platform/storage/local', () => ({
  storageGet: async (keys: string[]) => {
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(store, key)) out[key] = store[key];
    }
    return out;
  },
  storageSet: async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  },
}));

describe('github settings store', () => {
  beforeEach(() => {
    store = {};
    vi.resetModules();
  });

  it('ships only public GitHub App metadata', async () => {
    const { GITHUB_APP_CONFIG } = await import('@services/sync/github/github-app-config');
    expect(GITHUB_APP_CONFIG).toEqual({
      clientId: 'Iv23li7lctsW4U5YthUV',
      appSlug: 'syncnos',
      deviceCodeUrl: 'https://github.com/login/device/code',
      accessTokenUrl: 'https://github.com/login/oauth/access_token',
      deviceVerificationUrl: 'https://github.com/login/device',
      apiBaseUrl: 'https://api.github.com',
      appUrl: 'https://github.com/apps/syncnos',
      installUrl: 'https://github.com/apps/syncnos/installations/new',
    });
    expect(JSON.stringify(GITHUB_APP_CONFIG).toLowerCase()).not.toContain('secret');
    expect(JSON.stringify(GITHUB_APP_CONFIG).toLowerCase()).not.toContain('private');
  });

  it('normalizes repository and encodes owner/repo as separate URL segments', async () => {
    const { encodeGithubRepositoryPath, normalizeGithubRepository } =
      await import('@services/sync/github/settings-store');
    expect(normalizeGithubRepository(' chiimagnus / SyncNos-Webclipper ')).toBe('chiimagnus/SyncNos-Webclipper');
    expect(encodeGithubRepositoryPath('chiimagnus/SyncNos-Webclipper')).toBe('chiimagnus/SyncNos-Webclipper');

    for (const invalid of [
      '',
      'owner',
      'owner/repo/extra',
      './repo',
      'owner/..',
      'owner\\repo',
      'owner/re po',
      'owner/repo\u0000',
    ]) {
      if (invalid === '') {
        expect(normalizeGithubRepository(invalid)).toBe('');
      } else {
        expect(() => normalizeGithubRepository(invalid)).toThrow('github_settings_invalid:repository');
      }
    }
  });

  it('accepts nested branches and URL-encodes each ref segment', async () => {
    const { encodeGithubBranchPath, normalizeGithubBranch } = await import('@services/sync/github/settings-store');
    expect(normalizeGithubBranch('main')).toBe('main');
    expect(normalizeGithubBranch('feature/foo')).toBe('feature/foo');
    expect(encodeGithubBranchPath('feature/百分比%')).toBe('feature/%E7%99%BE%E5%88%86%E6%AF%94%25');
    expect(normalizeGithubBranch('')).toBe('');

    for (const invalid of [
      '/main',
      'main/',
      'feature//foo',
      'feature/../foo',
      ' feature/foo',
      'feature/foo ',
      '.hidden',
      'foo/.bar',
      'foo.lock',
      'foo\\bar',
      'foo bar',
      'foo~bar',
      'foo@{bar',
      '@',
    ]) {
      expect(() => normalizeGithubBranch(invalid)).toThrow('github_settings_invalid:branch');
    }
  });

  it('uses the existing content directories and same-directory attachments by default', async () => {
    const { GITHUB_DEFAULTS, getGithubSettings } = await import('@services/sync/github/settings-store');
    expect(GITHUB_DEFAULTS).toEqual({
      repository: '',
      branch: '',
      groupByDomain: false,
      chatFolder: 'AIChats',
      articleFolder: 'WebArticles',
      videoFolder: 'VideosScripts',
      chatAttachmentFolder: '.',
      articleAttachmentFolder: '.',
      videoAttachmentFolder: '.',
    });
    await expect(getGithubSettings()).resolves.toEqual({ ...GITHUB_DEFAULTS, defaults: GITHUB_DEFAULTS });
  });

  it('persists and normalizes six independent paths and preserves unrelated settings', async () => {
    const { GITHUB_STORAGE_KEYS, GITHUB_DEFAULTS, getGithubSettings, saveGithubSettings } =
      await import('@services/sync/github/settings-store');
    const saved = await saveGithubSettings({
      repository: ' chiimagnus / SyncNos-Webclipper ',
      branch: 'feature/github-sync',
      groupByDomain: true,
      chatFolder: 'Archive/AI chats',
      articleFolder: 'Articles//中文/',
      videoFolder: './Videos',
      chatAttachmentFolder: 'Shared assets/中文',
      articleAttachmentFolder: 'Shared assets/中文',
      videoAttachmentFolder: '',
    });
    expect(saved).toEqual({
      repository: 'chiimagnus/SyncNos-Webclipper',
      branch: 'feature/github-sync',
      groupByDomain: true,
      chatFolder: 'Archive/AI chats',
      articleFolder: 'Articles/中文',
      videoFolder: 'Videos',
      chatAttachmentFolder: 'Shared assets/中文',
      articleAttachmentFolder: 'Shared assets/中文',
      videoAttachmentFolder: '.',
      defaults: GITHUB_DEFAULTS,
    });
    expect(Object.keys(store).sort()).toEqual(Object.values(GITHUB_STORAGE_KEYS).sort());
    await expect(getGithubSettings()).resolves.toEqual(saved);
    await expect(saveGithubSettings({ chatFolder: '', chatAttachmentFolder: '.' })).resolves.toMatchObject({
      ...saved,
      chatFolder: GITHUB_DEFAULTS.chatFolder,
      chatAttachmentFolder: '.',
    });
  });

  it('defaults to flat folders, persists the toggle independently and rejects non-boolean settings', async () => {
    const { saveGithubSettings, getGithubSettings } = await import('@services/sync/github/settings-store');
    await expect(getGithubSettings()).resolves.toMatchObject({ groupByDomain: false });
    await expect(saveGithubSettings({ groupByDomain: true })).resolves.toMatchObject({
      groupByDomain: true,
      chatFolder: 'AIChats',
    });
    await expect(saveGithubSettings({ groupByDomain: 'false', chatFolder: 'Unexpected' })).rejects.toThrow(
      'github_settings_invalid:groupByDomain',
    );
    await expect(getGithubSettings()).resolves.toMatchObject({ groupByDomain: true, chatFolder: 'AIChats' });
    await expect(saveGithubSettings({ groupByDomain: false })).resolves.toMatchObject({ groupByDomain: false });
  });

  it.each([
    '/absolute',
    '../outside',
    'foo/../../outside',
    '.git',
    'x/.GIT/y',
    '.github/workflows',
    'foo/../.GITHUB/WORKFLOWS/test',
    'bad?name',
    'bad\nname',
    123,
  ])('rejects unsafe path %s before persisting any fields', async (invalid) => {
    const { saveGithubSettings } = await import('@services/sync/github/settings-store');
    for (const field of ['chatFolder', 'articleAttachmentFolder'] as const) {
      await expect(saveGithubSettings({ repository: 'owner/repo', [field]: invalid })).rejects.toThrow(
        'github_settings_invalid:' + field,
      );
      expect(store).toEqual({});
    }
  });

  it('fails closed when persisted settings are corrupted', async () => {
    const { GITHUB_STORAGE_KEYS, getGithubSettings } = await import('@services/sync/github/settings-store');
    store[GITHUB_STORAGE_KEYS.branch] = '../main';
    await expect(getGithubSettings()).rejects.toThrow('github_settings_invalid:branch');
  });
});
