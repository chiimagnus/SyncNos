import { describe, expect, it } from 'vitest';

import { buildConversationBasename, stableConversationId10 } from '@services/conversations/domain/file-naming';
import {
  buildGithubMarkdownProjection,
  type GithubMarkdownProjection,
} from '@services/sync/github/github-markdown-projection';
import { planGithubConversationSync } from '@services/sync/github/github-sync-planner';

const remoteKey = 'github.com/owner/repo@main';
const convo = { id: 7, source: 'chatgpt', sourceType: 'chat', conversationKey: 'key', title: 'Title' };
const markdownHash = '1'.repeat(64);
const assetHash = '2'.repeat(64);
const markdownSha = 'a'.repeat(40);
const assetSha = 'b'.repeat(40);

function projection(overrides: Partial<GithubMarkdownProjection> = {}): GithubMarkdownProjection {
  const basename = buildConversationBasename(convo);
  return {
    markdownPath: `AIChats/${basename}.md`,
    outputDirectories: { markdown: 'AIChats', asset: 'AIChats' },
    markdownText: '# body\n',
    markdownContentHash: markdownHash,
    attachments: [
      {
        path: `AIChats/${basename}.assets/${assetHash}.png`,
        relativeTarget: `${basename}.assets/${assetHash}.png`,
        contentHash: assetHash,
        sha: assetSha,
      },
    ],
    projectionFingerprint: 'f'.repeat(64),
    warnings: [],
    ...overrides,
  };
}

function managed(p = projection()) {
  return {
    [p.markdownPath]: { kind: 'markdown' as const, contentHash: p.markdownContentHash, sha: markdownSha },
    [p.attachments[0]!.path]: { kind: 'asset' as const, contentHash: assetHash, sha: assetSha },
  };
}

describe('github sync planner', () => {
  it('returns an incremental local no-op only when fingerprint and managed paths/hashes match', () => {
    const p = projection();
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubProjectionFingerprint: p.projectionFingerprint,
        githubManagedFiles: managed(p),
      },
      mode: 'incremental',
    });

    expect(plan.status).toBe('no_changes');
    expect(plan.operations).toEqual([]);
    expect(plan.nextContinuity.githubManagedFiles[p.markdownPath]?.sha).toBe(markdownSha);
  });

  it('writes Markdown when canonical Activity is the only projected change', async () => {
    const messages = [{ messageKey: 'm1', sequence: 1, role: 'assistant', contentMarkdown: 'same body' }];
    const firstConversation = { ...convo, lastActivityAt: 1_000 };
    const nextConversation = { ...convo, lastActivityAt: 2_000 };
    const first = await buildGithubMarkdownProjection({ conversation: firstConversation, messages });
    const next = await buildGithubMarkdownProjection({ conversation: nextConversation, messages });
    const plan = planGithubConversationSync({
      conversation: nextConversation,
      remoteKey,
      projection: next,
      mapping: {
        githubRemoteKey: remoteKey,
        githubProjectionFingerprint: first.projectionFingerprint,
        githubManagedFiles: {
          [first.markdownPath]: { kind: 'markdown', contentHash: first.markdownContentHash, sha: markdownSha },
        },
      },
      mode: 'incremental',
    });

    expect(plan.status).toBe('changed');
    expect(plan.operations).toContainEqual({ type: 'write', path: next.markdownPath, content: next.markdownText });
  });

  it('reconcile redeclares unchanged authoritative paths with known SHAs', () => {
    const p = projection();
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubProjectionFingerprint: p.projectionFingerprint,
        githubManagedFiles: managed(p),
      },
      mode: 'reconcile',
    });

    expect(plan.operations).toEqual([
      { type: 'reuse', path: p.markdownPath, sha: markdownSha },
      { type: 'reuse', path: p.attachments[0]!.path, sha: assetSha },
    ]);
  });

  it('writes all current paths to a new target and never deletes old-target paths', () => {
    const p = projection();
    const oldPath = `AIChats/chatgpt-Old-${stableConversationId10(convo)}.md`;
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey: 'github.com/owner/other@main',
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubProjectionFingerprint: p.projectionFingerprint,
        githubManagedFiles: { [oldPath]: { kind: 'markdown', contentHash: markdownHash, sha: markdownSha } },
      },
      mode: 'incremental',
    });

    expect(plan.operations).toContainEqual({
      type: 'write',
      path: p.markdownPath,
      content: p.markdownText,
      requireAbsentOrSame: true,
    });
    expect(plan.operations).toContainEqual({
      type: 'reuse',
      path: p.attachments[0]!.path,
      sha: assetSha,
      requireAbsentOrSame: true,
    });
    expect(plan.operations.some((operation) => operation.type === 'delete')).toBe(false);
  });

  it('reuses the old markdown blob when a same-target title/path rename keeps content unchanged', () => {
    const p = projection();
    const oldPath = `AIChats/chatgpt-Old-${stableConversationId10(convo)}.md`;
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubManagedFiles: {
          [oldPath]: { kind: 'markdown', contentHash: markdownHash, sha: markdownSha },
        },
      },
      mode: 'incremental',
    });

    expect(plan.operations).toContainEqual({
      type: 'reuse',
      path: p.markdownPath,
      sha: markdownSha,
      requireAbsentOrSame: true,
    });
    expect(plan.operations).toContainEqual({ type: 'delete', path: oldPath });
  });

  it('deletes stale same-identity attachments only on the same target', () => {
    const p = projection({ attachments: [] });
    const basename = buildConversationBasename(convo);
    const oldAsset = `AIChats/${basename}.assets/${assetHash}.png`;
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubManagedFiles: {
          [p.markdownPath]: { kind: 'markdown', contentHash: markdownHash, sha: markdownSha },
          [oldAsset]: { kind: 'asset', contentHash: assetHash, sha: assetSha },
        },
      },
      mode: 'incremental',
    });

    expect(plan.operations).toContainEqual({ type: 'delete', path: oldAsset });
  });

  it.each([
    ['README.md', 'markdown'],
    [`AIChats/chatgpt-Other-${'9'.repeat(10)}.md`, 'markdown'],
    [`OtherFolder/${buildConversationBasename(convo)}.md`, 'markdown'],
    [`AIChats/nested/${buildConversationBasename(convo)}.md`, 'markdown'],
    [`AIChats/chatgpt-${stableConversationId10(convo)}.md`, 'markdown'],
    [`AIChats/not-owned.assets/${assetHash}.png`, 'asset'],
    [`OtherFolder/${buildConversationBasename(convo)}.assets/${assetHash}.png`, 'asset'],
    [`AIChats/${buildConversationBasename(convo)}.assets/not-a-hash.png`, 'asset'],
    ['.github/workflows/sync.yml', 'markdown'],
  ] as const)('does not derive delete authority from corrupt managed metadata: %s', (path, kind) => {
    const p = projection({ attachments: [] });
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubManagedFiles: {
          [p.markdownPath]: { kind: 'markdown', contentHash: markdownHash, sha: markdownSha },
          [path]: { kind, contentHash: assetHash, sha: assetSha },
        },
      },
      mode: 'incremental',
    });

    expect(plan.operations).not.toContainEqual({ type: 'delete', path });
  });

  it('moves scoped custom paths atomically and never cleans a same-name file outside the recorded scope', () => {
    const basename = buildConversationBasename(convo);
    const oldPath = `Old/Notes/${basename}.md`;
    const oldAsset = `Old/Assets/chatgpt-${stableConversationId10(convo)}-${assetHash}.png`;
    const foreign = `Unrelated/${basename}.md`;
    const newPath = `New/Notes/${basename}.md`;
    const newAsset = `New/Assets/chatgpt-${stableConversationId10(convo)}-${assetHash}.png`;
    const p = projection({
      markdownPath: newPath,
      outputDirectories: { markdown: 'New/Notes', asset: 'New/Assets' },
      attachments: [{ path: newAsset, relativeTarget: '../Assets/file.png', contentHash: assetHash, sha: assetSha }],
    });
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mode: 'incremental',
      mapping: {
        githubRemoteKey: remoteKey,
        githubOutputDirectories: { markdown: 'Old/Notes', asset: 'Old/Assets' },
        githubManagedFiles: {
          [oldPath]: { kind: 'markdown', contentHash: markdownHash, sha: markdownSha },
          [oldAsset]: { kind: 'asset', contentHash: assetHash, sha: assetSha },
          [foreign]: { kind: 'markdown', contentHash: markdownHash, sha: markdownSha },
        },
      },
    });
    expect(plan.operations).toEqual([
      { type: 'reuse', path: newPath, sha: markdownSha, requireAbsentOrSame: true },
      { type: 'reuse', path: newAsset, sha: assetSha, requireAbsentOrSame: true },
      { type: 'delete', path: oldPath },
      { type: 'delete', path: oldAsset },
    ]);
    expect(plan.nextContinuity.githubOutputDirectories).toEqual(p.outputDirectories);
    expect(plan.warnings).toContain('github_managed_path_ignored');
  });

  it('does not trust matching fingerprint when managed file hashes drift', () => {
    const p = projection();
    const previous = managed(p);
    previous[p.markdownPath] = { ...previous[p.markdownPath]!, contentHash: '3'.repeat(64) };
    const plan = planGithubConversationSync({
      conversation: convo,
      remoteKey,
      projection: p,
      mapping: {
        githubRemoteKey: remoteKey,
        githubProjectionFingerprint: p.projectionFingerprint,
        githubManagedFiles: previous,
      },
      mode: 'incremental',
    });

    expect(plan.status).toBe('changed');
    expect(plan.operations).toContainEqual({ type: 'write', path: p.markdownPath, content: p.markdownText });
  });
});
