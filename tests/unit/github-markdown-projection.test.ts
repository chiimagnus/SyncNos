import { afterEach, describe, expect, it, vi } from 'vitest';

const chatgptImageMocks = vi.hoisted(() => ({ downloadChatgptImages: vi.fn() }));
vi.mock('@services/integrations/chatgpt/api-image-assets', () => chatgptImageMocks);

import { githubAssetIdentityPrefix } from '@services/sync/github/github-managed-path-ownership';
import { getGithubPathConfig } from '@services/sync/github/settings-store';
import { buildConversationBasename } from '@services/conversations/domain/file-naming';
import { sha256Hex } from '@services/sync/github/github-content-hash';
import { buildGithubMarkdownProjection } from '@services/sync/github/github-markdown-projection';

const originalTz = process.env.TZ;

function conversation(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    sourceType: 'chat',
    source: 'chatgpt',
    conversationKey: 'chat-key',
    title: 'Chat title',
    url: 'https://example.com/chat',
    ...overrides,
  };
}

function imageAsset(id: number, bytes: number[], url = 'https://cdn.example.com/image.png', contentType = 'image/png') {
  return {
    id,
    conversationId: 7,
    url,
    blob: new Blob([new Uint8Array(bytes)], { type: contentType }),
    byteSize: bytes.length,
    contentType,
  };
}

function batchLoaderFromAssets(assets: ReadonlyMap<number, ReturnType<typeof imageAsset>>) {
  return async ({ ids }: { ids: readonly number[]; conversationId: number }) => {
    const selected = new Map<number, ReturnType<typeof imageAsset>>();
    for (const id of ids) {
      const asset = assets.get(id);
      if (asset) selected.set(id, asset);
    }
    return selected;
  };
}

afterEach(() => {
  process.env.TZ = originalTz;
  chatgptImageMocks.downloadChatgptImages.mockReset();
});

describe('github markdown projection', () => {
  it('hashes text and bytes with stable lowercase SHA-256', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it.each([
    ['chat', 'AIChats'],
    ['article', 'WebArticles'],
    ['video', 'VideosScripts'],
  ])('uses the %s folder and stable conversation basename', async (sourceType, expectedFolder) => {
    const current = conversation({
      sourceType,
      source: sourceType === 'video' ? 'youtube' : 'chatgpt',
      conversationKey: `${sourceType}-key`,
      title: `${sourceType} title`,
      url: `https://example.com/${sourceType}`,
    });
    const projection = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [
        {
          messageKey: sourceType === 'article' ? 'article_body' : sourceType === 'video' ? 'video_transcript' : 'm1',
          sequence: 1,
          role: 'assistant',
          contentMarkdown: 'body',
        },
      ],
    });
    expect(projection.markdownPath).toBe(`${expectedFolder}/${buildConversationBasename(current)}.md`);
    expect(projection.markdownText).toContain(`url: "https://example.com/${sourceType}"`);
    expect(projection.markdownText).toContain('syncnos:');
    expect(projection.markdownText).toContain('body');
    expect(projection.markdownText).not.toContain('lastSyncedAt');
    expect(projection.markdownContentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(projection.projectionFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['chat', 'AIChats', 'https://www.chatgpt.com/c/one', 'chatgpt.com'],
    ['article', 'WebArticles', 'https://aistudio.google.com/example', 'aistudio.google.com'],
    ['video', 'VideosScripts', 'https://www.bilibili.com/video/BV1', 'bilibili.com'],
  ])('projects %s domain folder with both attachment layouts', async (sourceType, root, url, domain) => {
    const current = conversation({ sourceType, url });
    const noteDir = root + '/' + domain;
    const key = sourceType === 'article' ? 'article_body' : sourceType === 'video' ? 'video_transcript' : 'm1';
    for (const attachmentFolder of ['.', 'Assets']) {
      const paths = getGithubPathConfig({
        groupByDomain: true,
        chatAttachmentFolder: attachmentFolder,
        articleAttachmentFolder: attachmentFolder,
        videoAttachmentFolder: attachmentFolder,
      });
      const p = await buildGithubMarkdownProjection({
        conversation: current,
        messages: [{ messageKey: key, sequence: 1, role: 'assistant', contentMarkdown: '![image](syncnos-asset://1)' }],
        paths,
        imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, [1, 2, 3])]])),
        blobUploader: async () => ({ sha: 'a'.repeat(40) }),
      });
      expect(p.markdownPath).toBe(noteDir + '/' + buildConversationBasename(current) + '.md');
      expect(p.outputDirectories).toEqual({
        markdown: noteDir,
        asset: attachmentFolder === '.' ? noteDir : attachmentFolder,
      });
      expect(p.attachments).toHaveLength(1);
      const relative = p.attachments[0]!.relativeTarget;
      expect(decodeURIComponent(new URL(relative, 'https://repo.invalid/' + p.markdownPath).pathname.slice(1))).toBe(
        p.attachments[0]!.path,
      );
    }
  });

  it('projects numbered chat headings without modifying frontmatter or the original message bodies', async () => {
    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [
        { sequence: 0, messageKey: 'u0', role: 'user', contentMarkdown: '请解释 Markdown！后续。' },
        { sequence: 1, messageKey: 'a1', role: 'assistant', contentMarkdown: '可以使用标题。\n\n- 列表项' },
      ],
    });
    expect(projection.markdownText).toContain('## 01 · You — 请解释 Markdown！');
    expect(projection.markdownText).toContain('## 02 · Assistant — 可以使用标题。');
    expect(projection.markdownText).toContain('- 列表项');
    expect(projection.markdownText).toContain('syncnos:');
  });

  it('changes Video Markdown and content hash when semantic Video content changes', async () => {
    const current = conversation({
      sourceType: 'video',
      source: 'video',
      conversationKey: 'video-key',
      title: 'Video',
      url: 'https://example.com/video',
      platform: 'bilibili',
      videoDescription: 'Description A',
    });
    const baseMessage = {
      messageKey: 'video_transcript',
      sequence: 1,
      role: 'transcript',
      contentMarkdown: '[00:01.000] hello',
      videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 10 }],
    };
    const first = await buildGithubMarkdownProjection({ conversation: current, messages: [baseMessage] });
    const second = await buildGithubMarkdownProjection({
      conversation: { ...current, videoDescription: 'Description B' },
      messages: [{ ...baseMessage, contentMarkdown: '[00:01.000] changed' }],
    });

    expect(first.markdownPath).toContain('VideosScripts/');
    expect(first.markdownText).toContain('## Description\n\nDescription A');
    expect(first.markdownText).toContain('## Chapters\n\n- [00:00 → 00:10] Intro');
    expect(first.markdownText).toContain('## Transcript\n\n[00:01.000] hello');
    expect(first.markdownText).not.toContain('# Conversations');
    expect(second.markdownText).toContain('Description B');
    expect(second.markdownText).toContain('[00:01.000] changed');
    expect(second.markdownContentHash).not.toBe(first.markdownContentHash);
  });

  it('changes rendered Markdown and hashes when only canonical Activity changes', async () => {
    const messages = [{ messageKey: 'm1', sequence: 1, role: 'assistant', contentMarkdown: 'same body' }];
    const first = await buildGithubMarkdownProjection({
      conversation: conversation({ lastActivityAt: 1_000 }),
      messages,
    });
    const second = await buildGithubMarkdownProjection({
      conversation: conversation({ lastActivityAt: 2_000 }),
      messages,
    });

    expect(first.markdownText).toContain('last_activity_at: "1970-01-01T00:00:01.000Z"');
    expect(second.markdownText).toContain('last_activity_at: "1970-01-01T00:00:02.000Z"');
    expect(second.markdownText).not.toBe(first.markdownText);
    expect(second.markdownContentHash).not.toBe(first.markdownContentHash);
    expect(second.projectionFingerprint).not.toBe(first.projectionFingerprint);
  });

  it('renders article comments in UTC and remains byte-stable across local timezone changes', async () => {
    const current = conversation({
      id: 9,
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article-key',
      title: 'Article',
      url: 'https://example.com/article',
    });
    const input = {
      conversation: current,
      messages: [{ messageKey: 'article_body', sequence: 1, contentMarkdown: 'Article body' }],
      comments: [
        {
          id: 1,
          parentId: null,
          conversationId: 9,
          canonicalUrl: current.url,
          quoteText: 'Quote',
          commentText: 'Comment',
          createdAt: Date.UTC(2026, 0, 2, 3, 4),
          updatedAt: Date.UTC(2026, 0, 2, 3, 4),
        },
      ],
    };

    process.env.TZ = 'America/Los_Angeles';
    const pacific = await buildGithubMarkdownProjection(input);
    process.env.TZ = 'Asia/Shanghai';
    const shanghai = await buildGithubMarkdownProjection(input);

    expect(pacific).toEqual(shanghai);
    expect(pacific.markdownText).toContain('- You | 2026-01-02 03:04');
    expect(pacific.markdownText).toContain('## Article');
    expect(pacific.markdownText).toContain('## Comments');
    expect(pacific.markdownText).toContain('> Quote');
  });

  it('does not treat comment image syntax as GitHub attachments', async () => {
    const current = conversation({
      id: 9,
      sourceType: 'article',
      source: 'web',
      conversationKey: 'article-comment-image',
      title: 'Article',
      url: 'https://example.com/article-comment-image',
    });
    const loader = vi.fn(batchLoaderFromAssets(new Map([[7, imageAsset(7, [1, 2, 3])]])));
    const projection = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [{ messageKey: 'article_body', sequence: 1, contentMarkdown: 'Body' }],
      comments: [
        {
          id: 1,
          parentId: null,
          conversationId: 9,
          canonicalUrl: current.url,
          quoteText: '',
          commentText:
            '![Internal](syncnos-asset://7)\n\n![Remote](https://example.com/remote.png)\n\n`![Code](syncnos-asset://8)`',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      imageBatchLoader: loader,
    });

    expect(loader).not.toHaveBeenCalled();
    expect(projection.attachments).toEqual([]);
    expect(projection.markdownText).toContain('  Internal');
    expect(projection.markdownText).toContain('  [Remote](https://example.com/remote.png)');
    expect(projection.markdownText).toContain('  `![Code](syncnos-asset://8)`');
    expect(projection.markdownText).not.toContain('![Internal](syncnos-asset://7)');
    expect(projection.markdownText).not.toContain('![Remote](https://example.com/remote.png)');
  });
  it('requires an injected blob uploader whenever the projection contains internal assets', async () => {
    await expect(
      buildGithubMarkdownProjection({
        conversation: conversation(),
        messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
        imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, [1])]])),
      }),
    ).rejects.toThrow('github_blob_uploader_required');
  });

  it('materializes content-addressed attachments and reuses same bytes within one projection', async () => {
    const loader = vi.fn(
      batchLoaderFromAssets(
        new Map([
          [1, imageAsset(1, [1, 2, 3])],
          [2, imageAsset(2, [1, 2, 3])],
        ]),
      ),
    );
    const uploader = vi.fn(async () => ({ sha: 'a'.repeat(40) }));
    const current = conversation();
    const projection = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown:
            '![one](syncnos-asset://1)\n\n![two](<syncnos-asset://2> "caption")\n\n![repeat](syncnos-asset://1)',
        },
      ],
      remoteKey: 'github.com/owner/repo@main',
      imageBatchLoader: loader,
      blobUploader: uploader,
    });

    const hash = await sha256Hex(new Uint8Array([1, 2, 3]));
    const relative = `${githubAssetIdentityPrefix(current)}${hash}.png`;
    expect(projection.attachments).toEqual([
      {
        path: `AIChats/${relative}`,
        relativeTarget: relative,
        contentHash: hash,
        sha: 'a'.repeat(40),
      },
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith({ ids: [1, 2], conversationId: 7 });
    expect(uploader).toHaveBeenCalledTimes(1);
    expect(projection.markdownText).toContain(`![one](${relative})`);
    expect(projection.markdownText).toContain(`![two](<${relative}> "caption")`);
    expect(projection.markdownText).toContain(`![repeat](${relative})`);
    expect(projection.markdownText).not.toContain('syncnos-asset://');
  });

  it('keeps remote blob uploads sequential in first-reference order after one batch read', async () => {
    const loader = vi.fn(
      batchLoaderFromAssets(
        new Map([
          [1, imageAsset(1, [1])],
          [2, imageAsset(2, [2])],
        ]),
      ),
    );
    const uploadOrder: number[] = [];
    const uploader = vi.fn(async ({ content }: { content: Uint8Array }) => {
      uploadOrder.push(content[0]!);
      return { sha: content[0]!.toString(16).repeat(40) };
    });

    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown: '![two](syncnos-asset://2)\n![one](syncnos-asset://1)\n![two-again](syncnos-asset://2)',
        },
      ],
      imageBatchLoader: loader,
      blobUploader: uploader,
    });

    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith({ ids: [2, 1], conversationId: 7 });
    expect(uploadOrder).toEqual([2, 1]);
    expect(uploader).toHaveBeenCalledTimes(2);
    expect(projection.warnings).toEqual([]);
    expect(projection.markdownText).not.toContain('syncnos-asset://');
  });

  it('reuses a known blob SHA for unchanged content and for a renamed conversation scope', async () => {
    const bytes = [9, 8, 7];
    const contentHash = await sha256Hex(new Uint8Array(bytes));
    const oldConversation = conversation({ title: 'Old title' });
    const oldRelative = `${buildConversationBasename(oldConversation)}.assets/${contentHash}.png`;
    const oldPath = `AIChats/${oldRelative}`;
    const continuity = {
      githubRemoteKey: 'github.com/owner/repo@main',
      githubManagedFiles: {
        [oldPath]: { kind: 'asset' as const, contentHash, sha: 'b'.repeat(40) },
      },
    };
    const uploader = vi.fn(async () => ({ sha: 'c'.repeat(40) }));
    const loader = vi.fn(batchLoaderFromAssets(new Map([[1, imageAsset(1, bytes)]])));

    const unchanged = await buildGithubMarkdownProjection({
      conversation: oldConversation,
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
      remoteKey: 'github.com/owner/repo@main',
      continuity,
      imageBatchLoader: loader,
      blobUploader: uploader,
    });
    const renamed = await buildGithubMarkdownProjection({
      conversation: { ...oldConversation, title: 'New title' },
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
      remoteKey: 'github.com/owner/repo@main',
      continuity,
      imageBatchLoader: loader,
      blobUploader: uploader,
    });

    expect(uploader).not.toHaveBeenCalled();
    expect(unchanged.attachments[0]?.sha).toBe('b'.repeat(40));
    expect(renamed.attachments[0]?.sha).toBe('b'.repeat(40));
    expect(unchanged.attachments[0]?.path).not.toBe(oldPath);
    expect(renamed.attachments[0]?.path).toBe(unchanged.attachments[0]?.path);
    expect(renamed.projectionFingerprint).not.toBe(unchanged.projectionFingerprint);
  });

  it('does not reuse same-content asset metadata from an unowned continuity path', async () => {
    const bytes = [9, 8, 7];
    const contentHash = await sha256Hex(new Uint8Array(bytes));
    const current = conversation({ title: 'New title' });
    const uploader = vi.fn(async () => ({ sha: 'c'.repeat(40) }));

    const projection = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
      remoteKey: 'github.com/owner/repo@main',
      continuity: {
        githubRemoteKey: 'github.com/owner/repo@main',
        githubManagedFiles: {
          [`OtherFolder/chatgpt-Old-${buildConversationBasename(current).slice(-10)}.assets/${contentHash}.png`]: {
            kind: 'asset',
            contentHash,
            sha: 'b'.repeat(40),
          },
        },
      },
      imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, bytes)]])),
      blobUploader: uploader,
    });

    expect(uploader).toHaveBeenCalledTimes(1);
    expect(projection.attachments[0]?.sha).toBe('c'.repeat(40));
  });

  it('does not reuse blob authority from an unsafe managed-file path', async () => {
    const bytes = [9, 8, 7];
    const contentHash = await sha256Hex(new Uint8Array(bytes));
    const uploader = vi.fn(async () => ({ sha: 'c'.repeat(40) }));

    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
      remoteKey: 'github.com/owner/repo@main',
      continuity: {
        githubRemoteKey: 'github.com/owner/repo@main',
        githubManagedFiles: {
          '.github/workflows/poison.yml': {
            kind: 'asset',
            contentHash,
            sha: 'b'.repeat(40),
          },
        },
      },
      imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, bytes)]])),
      blobUploader: uploader,
    });

    expect(uploader).toHaveBeenCalledTimes(1);
    expect(projection.attachments[0]?.sha).toBe('c'.repeat(40));
  });

  it('does not reuse continuity from a different remote target', async () => {
    const bytes = [9, 8, 7];
    const contentHash = await sha256Hex(new Uint8Array(bytes));
    const current = conversation({ title: 'Old title' });
    const relative = `${buildConversationBasename(current)}.assets/${contentHash}.png`;
    const path = `AIChats/${relative}`;
    const uploader = vi.fn(async () => ({ sha: 'c'.repeat(40) }));

    const projection = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
      remoteKey: 'github.com/owner/other@main',
      continuity: {
        githubRemoteKey: 'github.com/owner/repo@main',
        githubManagedFiles: {
          [path]: { kind: 'asset', contentHash, sha: 'b'.repeat(40) },
        },
      },
      imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, bytes)]])),
      blobUploader: uploader,
    });

    expect(uploader).toHaveBeenCalledTimes(1);
    expect(projection.attachments[0]?.sha).toBe('c'.repeat(40));
  });

  it.each([
    ['chat', 'chatFolder', 'chatAttachmentFolder'],
    ['article', 'articleFolder', 'articleAttachmentFolder'],
    ['video', 'videoFolder', 'videoAttachmentFolder'],
  ] as const)(
    'uses independently configured %s paths with root-relative shared attachments',
    async (sourceType, noteField, assetField) => {
      const current = conversation({ sourceType, title: '中文 (title)' });
      const paths = getGithubPathConfig({ [noteField]: 'Notes/Deep space', [assetField]: 'Shared assets/图片' });
      const bytes = [1, 2, 3];
      const hash = await sha256Hex(new Uint8Array(bytes));
      const asset = githubAssetIdentityPrefix(current) + hash + '.png';
      const loader = batchLoaderFromAssets(new Map([[1, imageAsset(1, bytes)]]));
      const uploader = vi.fn(async () => ({ sha: 'a'.repeat(40) }));
      const projection = await buildGithubMarkdownProjection({
        conversation: current,
        messages: [
          {
            messageKey: sourceType === 'video' ? 'video_transcript' : sourceType === 'article' ? 'article_body' : 'm1',
            sequence: 1,
            role: sourceType === 'video' ? 'transcript' : 'assistant',
            contentMarkdown: '![x](syncnos-asset://1)',
          },
        ],
        paths,
        imageBatchLoader: loader,
        blobUploader: uploader,
      });
      expect(projection.markdownPath).toBe('Notes/Deep space/' + buildConversationBasename(current) + '.md');
      expect(projection.outputDirectories).toEqual({ markdown: 'Notes/Deep space', asset: 'Shared assets/图片' });
      expect(projection.attachments).toMatchObject([
        {
          path: 'Shared assets/图片/' + asset,
          relativeTarget: '../../Shared%20assets/%E5%9B%BE%E7%89%87/' + asset,
          contentHash: hash,
        },
      ]);
      expect(projection.markdownText).toContain('![x](' + projection.attachments[0]!.relativeTarget + ')');
      const other = await buildGithubMarkdownProjection({
        conversation: { ...current, conversationKey: 'different' },
        messages: [
          {
            messageKey: sourceType === 'video' ? 'video_transcript' : sourceType === 'article' ? 'article_body' : 'm1',
            sequence: 1,
            role: sourceType === 'video' ? 'transcript' : 'assistant',
            contentMarkdown: '![x](syncnos-asset://1)',
          },
        ],
        paths,
        imageBatchLoader: loader,
        blobUploader: uploader,
      });
      expect(other.attachments[0]?.path).not.toBe(projection.attachments[0]?.path);
    },
  );

  it('keeps unchanged attachment paths stable when other images are inserted or reordered', async () => {
    const assets = new Map([
      [1, imageAsset(1, [1])],
      [2, imageAsset(2, [2])],
      [3, imageAsset(3, [3])],
    ]);
    const loader = batchLoaderFromAssets(assets);
    const uploader = async ({ content }: { content: Uint8Array }) => ({
      sha: content[0]!.toString(16).repeat(40).slice(0, 40),
    });
    const current = conversation();
    const first = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [
        { messageKey: 'm1', sequence: 1, contentMarkdown: '![a](syncnos-asset://1)\n![b](syncnos-asset://2)' },
      ],
      imageBatchLoader: loader,
      blobUploader: uploader,
    });
    const reordered = await buildGithubMarkdownProjection({
      conversation: current,
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown: '![new](syncnos-asset://3)\n![b](syncnos-asset://2)\n![a](syncnos-asset://1)',
        },
      ],
      imageBatchLoader: loader,
      blobUploader: uploader,
    });

    const pathsByHash = (projection: typeof first) =>
      new Map(projection.attachments.map((item) => [item.contentHash, item.path]));
    const firstPaths = pathsByHash(first);
    const reorderedPaths = pathsByHash(reordered);
    for (const item of first.attachments)
      expect(reorderedPaths.get(item.contentHash)).toBe(firstPaths.get(item.contentHash));
  });

  it('fails closed when a valid internal image is missing from the current conversation scope', async () => {
    const loader = vi.fn(async ({ ids, conversationId }: { ids: readonly number[]; conversationId: number }) => {
      if (conversationId !== 999) return new Map();
      return new Map(ids.map((id) => [id, imageAsset(id, [id])]));
    });
    const uploader = vi.fn(async () => ({ sha: 'a'.repeat(40) }));

    await expect(
      buildGithubMarkdownProjection({
        conversation: conversation({ id: 7 }),
        messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: 'before ![secret](syncnos-asset://4) after' }],
        imageBatchLoader: loader,
        blobUploader: uploader,
      }),
    ).rejects.toThrow('github_internal_asset_ref_unresolved');

    expect(loader).toHaveBeenCalledWith({ ids: [4], conversationId: 7 });
    expect(uploader).not.toHaveBeenCalled();
  });

  it('falls back to a public HTTP URL when blob upload fails', async () => {
    const uploader = vi.fn(async () => {
      throw new Error('upload failed with remote details');
    });
    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![safe](syncnos-asset://1)' }],
      imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, [1], 'https://cdn.example.com/safe.png')]])),
      blobUploader: uploader,
    });

    expect(projection.markdownText).toContain('![safe](https://cdn.example.com/safe.png)');
    expect(projection.markdownText).not.toContain('syncnos-asset://');
    expect(projection.attachments).toEqual([]);
    expect(projection.warnings).toEqual([{ code: 'image_upload_failed', assetId: 1 }]);
  });

  it.each([
    ['signed URL', 'https://cdn.example.com/signed.png?token=SECRET#frag'],
    ['credential URL', 'https://user:pass@cdn.example.com/credential.png'],
  ])('fails closed when blob upload fails and the only fallback is an unsafe %s', async (_label, url) => {
    await expect(
      buildGithubMarkdownProjection({
        conversation: conversation(),
        messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![private](syncnos-asset://1)' }],
        imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, [1], url)]])),
        blobUploader: async () => {
          throw new Error('upload failed');
        },
      }),
    ).rejects.toThrow('github_internal_asset_ref_unresolved');
  });

  it('treats outcome-unknown blob uploads as degraded images without guessing success', async () => {
    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: '![x](syncnos-asset://1)' }],
      imageBatchLoader: batchLoaderFromAssets(new Map([[1, imageAsset(1, [1], 'https://cdn.example.com/safe.png')]])),
      blobUploader: async () => {
        throw Object.assign(new Error('ambiguous mutation outcome'), { code: 'github_outcome_unknown' });
      },
    });

    expect(projection.attachments).toEqual([]);
    expect(projection.markdownText).toContain('![x](https://cdn.example.com/safe.png)');
    expect(projection.warnings).toEqual([{ code: 'image_upload_failed', assetId: 1 }]);
  });

  it('materializes uncached ChatGPT image references into GitHub attachments', async () => {
    chatgptImageMocks.downloadChatgptImages.mockResolvedValue([
      {
        cacheKey: 'chatgpt-file://file_generated_1',
        ok: true,
        blob: new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
      },
    ]);
    const blobUploader = vi.fn(async () => ({ sha: 'b'.repeat(40) }));

    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown: 'answer\n\n![generated](chatgpt-file://file_generated_1)',
        },
      ],
      blobUploader,
    });

    expect(chatgptImageMocks.downloadChatgptImages).toHaveBeenCalledWith({
      conversationKey: 'chat-key',
      fileIds: ['file_generated_1'],
      concurrency: 4,
    });
    expect(blobUploader).toHaveBeenCalledTimes(1);
    expect(projection.attachments).toHaveLength(1);
    expect(projection.markdownText).toContain(`![generated](${projection.attachments[0]!.relativeTarget})`);
    expect(projection.markdownText).not.toContain('chatgpt-file://');
  });

  it('keeps GitHub text export usable when remote ChatGPT images are unavailable or malformed', async () => {
    chatgptImageMocks.downloadChatgptImages.mockResolvedValue([
      { cacheKey: 'chatgpt-file://file_missing_1', ok: false, reason: 'resolver' },
    ]);
    const blobUploader = vi.fn(async () => ({ sha: 'b'.repeat(40) }));

    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown: [
            'before',
            '![missing](chatgpt-file://file_missing_1)',
            '![malformed](chatgpt-file://bad)',
            'after',
          ].join('\n\n'),
        },
      ],
      blobUploader,
    });

    expect(projection.attachments).toEqual([]);
    expect(blobUploader).not.toHaveBeenCalled();
    expect(projection.warnings).toEqual([{ code: 'image_missing', fileId: 'file_missing_1' }]);
    expect(projection.markdownText.match(/\[Image unavailable\]/g)).toHaveLength(2);
    expect(projection.markdownText).not.toContain('chatgpt-file://');
    expect(projection.markdownText).toContain('before');
    expect(projection.markdownText).toContain('after');
  });

  it('degrades a ChatGPT blob-upload failure without leaking the internal image reference', async () => {
    chatgptImageMocks.downloadChatgptImages.mockResolvedValue([
      {
        cacheKey: 'chatgpt-file://file_generated_1',
        ok: true,
        blob: new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
      },
    ]);

    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown: 'answer\n\n![generated](chatgpt-file://file_generated_1)',
        },
      ],
      blobUploader: async () => {
        throw new Error('upload failed');
      },
    });

    expect(projection.attachments).toEqual([]);
    expect(projection.warnings).toEqual([{ code: 'image_upload_failed', fileId: 'file_generated_1' }]);
    expect(projection.markdownText).toContain('[Image unavailable]');
    expect(projection.markdownText).not.toContain('chatgpt-file://');
  });

  it('preserves prose and code literals while materializing a real internal image', async () => {
    const loader = vi.fn(batchLoaderFromAssets(new Map([[1, imageAsset(1, [1, 2, 3])]])));
    const projection = await buildGithubMarkdownProjection({
      conversation: conversation(),
      messages: [
        {
          messageKey: 'm1',
          sequence: 1,
          contentMarkdown: [
            'mounted chat 中的 `syncnos-asset://` 已自动变成 blob URL。',
            'raw syncnos-asset://99',
            '`![inline](syncnos-asset://2)`',
            '```md',
            '![fenced](syncnos-asset://3)',
            '```',
            '    ![indented](syncnos-asset://4)',
            '![real](syncnos-asset://1)',
          ].join('\n\n'),
        },
      ],
      imageBatchLoader: loader,
      blobUploader: async () => ({ sha: 'a'.repeat(40) }),
    });

    expect(loader).toHaveBeenCalledWith({ ids: [1], conversationId: 7 });
    expect(projection.attachments).toHaveLength(1);
    expect(projection.markdownText).toContain('mounted chat 中的 `syncnos-asset://` 已自动变成 blob URL。');
    expect(projection.markdownText).toContain('raw syncnos-asset://99');
    expect(projection.markdownText).toContain('`![inline](syncnos-asset://2)`');
    expect(projection.markdownText).toContain('![fenced](syncnos-asset://3)');
    expect(projection.markdownText).toContain('    ![indented](syncnos-asset://4)');
    expect(projection.markdownText).not.toContain('![real](syncnos-asset://1)');
  });

  it.each(['syncnos-asset://nope', 'syncnos-asset://0', 'syncnos-asset://9007199254740992'])(
    'fails closed for malformed internal image target %s',
    async (target) => {
      await expect(
        buildGithubMarkdownProjection({
          conversation: conversation(),
          messages: [{ messageKey: 'm1', sequence: 1, contentMarkdown: `![bad](${target})` }],
        }),
      ).rejects.toThrow('github_internal_asset_ref_unresolved');
    },
  );
});
