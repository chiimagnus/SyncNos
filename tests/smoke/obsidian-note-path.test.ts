import { describe, expect, it, vi } from 'vitest';

async function loadNotePath() {
  const mod = await import('@services/sync/obsidian/obsidian-note-path.ts');
  return mod.default || mod;
}

describe('obsidian-note-path', () => {
  it('builds stable path from source+conversationKey and routes to kind folder', async () => {
    const mod = await loadNotePath();

    const convo = { sourceType: 'article', source: 'goodlinks', conversationKey: 'abc' };
    const path1 = mod.buildStableNotePath(convo);
    const path2 = mod.buildStableNotePath(convo);
    expect(path1).toBe(path2);
    expect(path1).toContain('SyncNos-WebArticles/');
    expect(path1).toMatch(/goodlinks-Untitled-[0-9a-f]{10}\.md$/);
  });

  it('allows per-kind folder override (e.g. user-configured paths)', async () => {
    const mod = await loadNotePath();

    const convo = { sourceType: 'article', source: 'goodlinks', conversationKey: 'abc' };
    const p = mod.buildStableNotePath(convo, { folderByKindId: { article: 'My/Custom Folder' } });
    expect(p).toContain('My/Custom Folder/');
    expect(p).toMatch(/goodlinks-Untitled-[0-9a-f]{10}\.md$/);
  });

  it('resolves an existing legacy file path before the stable path', async () => {
    const mod = await loadNotePath();

    const convo = { sourceType: 'chat', source: 'chatgpt', conversationKey: 'abc', title: 'Title' };
    const legacyPath = mod.buildLegacyHashNotePath(convo);
    const resolved = await mod.resolveExistingNotePath({
      conversation: convo,
      noteJsonAccept: 'application/vnd.olrapi.note+json',
      readSyncnosObject: () => ({ ok: true, data: { source: convo.source, conversationKey: convo.conversationKey } }),
      client: {
        async getVaultFile(path: string) {
          if (path === mod.buildStableNotePath(convo)) {
            return { ok: false, status: 404, error: { code: 'not_found', message: 'missing' } };
          }
          if (path === legacyPath) {
            return { ok: true, data: { frontmatter: {} } };
          }
          return { ok: false, status: 404, error: { code: 'not_found', message: 'missing' } };
        },
        async listVaultDir() {
          return { ok: true, data: { files: [] } };
        },
      },
    });

    expect(resolved.ok).toBe(true);
    expect(resolved.found).toBe(true);
    expect(resolved.resolvedFilePath).toBe(legacyPath);
    expect(resolved.matchedBy).toBe('legacy');
  });
  it.each([
    ['https://WWW.ChatGPT.com./c/a', 'chatgpt.com'],
    ['https://aistudio.google.com/prompts/a', 'aistudio.google.com'],
    ['https://www.例子.中国/', 'xn--fsqu00a.xn--fiqs8s'],
    ['http://localhost:27123/', 'localhost'],
    ['https://127.0.0.1:81/', '127.0.0.1'],
    ['http://[::1]/', ''],
    ['https://con.com/', ''],
    ['file:///private/note', ''],
    ['', ''],
    ['invalid', ''],
  ])('uses the same portable domain folder for GitHub and Obsidian: %s', async (url, domain) => {
    const mod = await loadNotePath();
    const { githubPathsForConversation } = await import('@services/sync/github/github-managed-path-ownership');
    const { getGithubPathConfig } = await import('@services/sync/github/settings-store');
    const conversation = { sourceType: 'chat', source: 'chatgpt', conversationKey: 'k', url };
    const base = 'Notes/AI';
    const expected = domain ? base + '/' + domain : base;
    const config = getGithubPathConfig({ chatFolder: base, groupByDomain: true });
    expect(githubPathsForConversation(conversation, config).folder).toBe(expected);
    expect(mod.folderForConversation(conversation, { folderByKindId: { chat: base }, groupByDomain: true })).toBe(
      expected,
    );
    expect(mod.folderForConversation(conversation, { folderByKindId: { chat: base }, groupByDomain: false })).toBe(
      base,
    );
  });

  it.each([true, false])(
    'finds an owned note in the opposite layout, including a prior title (%s)',
    async (groupByDomain) => {
      const mod = await loadNotePath();
      const { readSyncnosObject, buildSyncnosObject } = await import('@services/sync/shared/remote-markdown-metadata');
      const conversation = {
        sourceType: 'chat',
        source: 'chatgpt',
        conversationKey: 'k',
        title: 'New',
        url: 'https://www.chatgpt.com/c/k',
      };
      const previous = { ...conversation, title: 'Old' };
      const oldPath = mod.buildStableNotePath(previous, { groupByDomain: !groupByDomain });
      const expected = mod.buildStableNotePath(conversation, { groupByDomain });
      const note = { frontmatter: { syncnos: buildSyncnosObject({ conversation }) } };
      const unrelatedPath = oldPath.replace('Old', 'Unrelated');
      const files = new Map([
        [oldPath, note],
        [unrelatedPath, { frontmatter: {} }],
      ]);
      const client = {
        getVaultFile: vi.fn(async (path: string) =>
          files.has(path) ? { ok: true, data: files.get(path) } : { ok: false, status: 404 },
        ),
        listVaultDir: vi.fn(async (dir: string) => ({
          ok: true,
          data: {
            files: [...files.keys()]
              .filter((p) => p.slice(0, p.lastIndexOf('/')) === dir)
              .map((p) => p.split('/').at(-1)),
          },
        })),
      };
      const input = { conversation, groupByDomain, client, readSyncnosObject, findObsolete: true };
      expect(await mod.resolveExistingNotePath(input)).toMatchObject({
        ok: true,
        found: true,
        desiredFilePath: expected,
        resolvedFilePath: oldPath,
      });
      files.set(expected, note);
      expect(await mod.resolveExistingNotePath(input)).toMatchObject({
        ok: true,
        found: true,
        resolvedFilePath: expected,
        obsoleteFilePaths: [oldPath],
      });
      files.set(expected, { frontmatter: {} });
      expect(await mod.resolveExistingNotePath(input)).toMatchObject({
        ok: false,
        error: { code: 'note_path_conflict' },
      });
      // A conflicting destination must fail even if the old layout has disappeared.
      files.delete(oldPath);
      expect(await mod.resolveExistingNotePath(input)).toMatchObject({
        ok: false,
        error: { code: 'note_path_conflict' },
      });
      // All owned copies from interrupted title/layout changes are recovered.
      files.set(expected, note);
      files.set(oldPath, note);
      const olderCurrent = mod.buildStableNotePath({ ...conversation, title: 'Earlier Current' }, { groupByDomain });
      const olderOther = mod.buildStableNotePath(
        { ...conversation, title: 'Earlier Other' },
        { groupByDomain: !groupByDomain },
      );
      files.set(olderCurrent, note);
      files.set(olderOther, note);
      const recovered = await mod.resolveExistingNotePath(input);
      expect(recovered).toMatchObject({ ok: true, resolvedFilePath: expected });
      expect(new Set(recovered.obsoleteFilePaths)).toEqual(new Set([oldPath, olderCurrent, olderOther]));
      expect(recovered.obsoleteFilePaths).not.toContain(unrelatedPath);
      files.delete(olderCurrent);
      files.delete(olderOther);
      files.delete(expected);
      files.delete(oldPath);
      expect(await mod.resolveExistingNotePath(input)).toMatchObject({
        ok: true,
        found: false,
        desiredFilePath: expected,
      });
    },
  );
});
