import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConversationDetail: vi.fn(),
  getImageCacheAssetsByIds: vi.fn(),
  downloadChatgptImagesForStoredConversation: vi.fn(),
}));

vi.mock('@services/conversations/client/repo', () => ({
  getConversationDetail: (...args: any[]) => mocks.getConversationDetail(...args),
}));

vi.mock('@services/conversations/data/image-cache-read', () => ({
  getImageCacheAssetsByIds: (...args: any[]) => mocks.getImageCacheAssetsByIds(...args),
}));

vi.mock('@services/integrations/chatgpt/conversation-image-assets', () => ({
  downloadChatgptImagesForStoredConversation: (...args: any[]) =>
    mocks.downloadChatgptImagesForStoredConversation(...args),
}));

vi.mock('@services/shared/file-timestamp', () => ({
  buildLocalTimestampForFilename: () => '20260906-010203',
}));

import { buildConversationBasename } from '@services/conversations/domain/file-naming';
import { extractZipEntries } from '@services/sync/backup/zip-utils';
import { buildConversationsJsonExport } from '@services/sync/local/json-export';

function conversation(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    source: 'chatgpt',
    conversationKey: `chat-${id}`,
    title: `Chat ${id}`,
    url: `https://example.com/chat/${id}`,
    lastActivityAt: 1_700_000_000_000 + id,
    warningFlags: [],
    ...overrides,
  } as any;
}

function message(messageKey: unknown, overrides: Record<string, unknown> = {}) {
  return {
    id: 99,
    conversationId: 1,
    messageKey,
    role: 'assistant',
    sequence: 1,
    updatedAt: 123,
    ...overrides,
  } as any;
}

function asset(id: number, conversationId: number, contentType = 'image/png', bytes = [id]) {
  return {
    id,
    conversationId,
    url: `https://cdn.example.com/${id}.png`,
    blob: new Blob([Uint8Array.from(bytes)], { type: contentType }),
    byteSize: bytes.length,
    contentType,
  } as any;
}

async function readJsonEntries(result: { blob: Blob; filename: string }): Promise<Array<{ name: string; value: any }>> {
  if (result.filename.endsWith('.json')) {
    expect(result.blob.type).toBe('application/json');
    return [{ name: result.filename, value: JSON.parse(await result.blob.text()) }];
  }
  expect(result.filename.endsWith('.zip')).toBe(true);
  expect(result.blob.type).toBe('application/zip');
  const entries = await extractZipEntries(result.blob);
  return [...entries.entries()]
    .filter(([name]) => name.endsWith('.json'))
    .map(([name, bytes]) => ({ name, value: JSON.parse(new TextDecoder().decode(bytes)) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map());
  mocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([]);
});

describe('local JSON v2 export', () => {
  it('exports a plain JSON file when no attachment materializes and keeps explicit ZIP packaging for the CLI', async () => {
    const c = conversation(1, { title: '中文 / notes 📚' });
    const body = [
      '正文',
      '![missing](syncnos-asset://99)',
      '![unavailable](chatgpt-file://file_missing)',
      '![remote](https://example.com/remote.png)',
      '![inline](data:image/png;base64,AQID)',
    ].join('\n');
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [message('m', { contentMarkdown: body })],
    });
    mocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([{ ok: false, error: 'unavailable' }]);
    const direct = await buildConversationsJsonExport({ conversations: [c] });
    expect(direct.filename).toBe(buildConversationBasename(c) + '.json');
    expect(direct.blob.type).toBe('application/json');
    const [entry] = await readJsonEntries(direct);
    expect(entry.value.attachments).toEqual([]);
    const markdown = entry.value.messages[0].content.value;
    expect(markdown).toContain('正文');
    expect(markdown.match(/\[Image unavailable\]/g)).toHaveLength(2);
    expect(markdown).toContain('![remote](https://example.com/remote.png)');
    expect(markdown).toContain('![inline](data:image/png;base64,AQID)');
    const forced = await buildConversationsJsonExport({ conversations: [c], forceZip: true });
    expect(forced.filename).toBe('SyncNos-json-20260906-010203.zip');
    const zip = await extractZipEntries(forced.blob);
    expect([...zip.keys()]).toEqual([direct.filename]);
    expect(zip.get(direct.filename)).toEqual(new Uint8Array(await direct.blob.arrayBuffer()));
  });

  it('rejects an empty selection before packaging', async () => {
    await expect(buildConversationsJsonExport({ conversations: [] })).rejects.toThrow('No conversations selected');
  });

  it('uses an explicitly injected detail loader instead of the runtime client', async () => {
    const c = conversation(1);
    const loadConversationDetail = vi.fn(async () => ({
      conversationId: 1,
      messages: [message('m-1', { contentMarkdown: 'Body' })],
    }));

    await buildConversationsJsonExport({ conversations: [c], loadConversationDetail });

    expect(loadConversationDetail).toHaveBeenCalledWith(1);
    expect(mocks.getConversationDetail).not.toHaveBeenCalled();
  });

  it('exports a chat with the public v2 allowlist and canonical message order', async () => {
    const c = conversation(1, {
      source: ' chatgpt ',
      conversationKey: ' opaque-key ',
      title: '  Title  ',
      url: '  https://example.com/one  ',
      lastActivityAt: 1_700_000_000_000,
      warningFlags: [' warning-a ', '', 7, 'warning-b'],
      listSourceKey: 'internal-list-source',
      listSiteKey: 'internal-site',
      notionPageId: 'notion-id',
      notionPageUrl: 'https://notion.example',
      notionWorkspaceSlug: 'workspace',
      feishuDocId: 'feishu-id',
      commentThreadCount: 4,
    });
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [
        message('m-2', {
          role: ' assistant ',
          authorName: '  Assistant  ',
          contentMarkdown: '  markdown with spaces  ',
          sequence: 2,
        }),
        message('m-1', { role: 42, authorName: '', contentMarkdown: '', sequence: 1 }),
      ],
    });

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const [entry] = await readJsonEntries(result);

    expect(result.filename).toBe(buildConversationBasename(c) + '.json');
    expect(entry.name).toBe(`${buildConversationBasename(c)}.json`);
    expect(entry.value).toEqual({
      schemaVersion: 2,
      type: 'chat',
      source: 'chatgpt',
      key: 'opaque-key',
      title: 'Title',
      url: 'https://example.com/one',
      lastActivityAt: '2023-11-14T22:13:20.000Z',
      warnings: ['warning-a', 'warning-b'],
      attachments: [],
      messages: [
        {
          key: 'm-2',
          role: 'assistant',
          author: 'Assistant',
          content: { format: 'markdown', value: '  markdown with spaces  ' },
        },
        {
          key: 'm-1',
          role: 'assistant',
          author: null,
          content: null,
        },
      ],
    });
    expect(JSON.stringify(entry.value)).not.toMatch(
      /notion|feishu|commentThread|listSource|listSite|conversationId|sequence|updatedAt|"id"/,
    );
  });

  it('exports a macOS-extractable ZIP while preserving an unsupported codepoint in the JSON title', async () => {
    const originalTitle = '有限元进度总结' + String.fromCodePoint(0x4e7c4);
    const c = conversation(1, { title: originalTitle });
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [message('m-1', { contentMarkdown: '![image](syncnos-asset://1)' })],
    });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map([[1, asset(1, 1)]]));

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const entries = await extractZipEntries(result.blob);
    const [item] = await readJsonEntries(result);
    const attachmentPath = item.value.attachments[0].path;

    expect(item.value.title).toBe(originalTitle);
    expect(item.name).toBe(buildConversationBasename(c) + '.json');
    expect(item.name).not.toContain(String.fromCodePoint(0x4e7c4));
    expect(entries.has(attachmentPath)).toBe(true);
    expect(item.value.messages[0].content.value).toContain(attachmentPath);

    if (process.platform === 'darwin') {
      const directory = mkdtempSync(join(tmpdir(), 'syncnos-json-extract-'));
      try {
        const zipPath = join(directory, 'export.zip');
        const destination = join(directory, 'output');
        mkdirSync(destination);
        writeFileSync(zipPath, new Uint8Array(await result.blob.arrayBuffer()));
        execFileSync('/usr/bin/ditto', ['-x', '-k', zipPath, destination]);
        expect(JSON.parse(readFileSync(join(destination, item.name), 'utf8')).title).toBe(originalTitle);
        expect(readFileSync(join(destination, attachmentPath))).toEqual(Buffer.from([1]));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  it('uses article_body when present and falls back to the first historical message only when that key is absent', async () => {
    const semantic = conversation(2, {
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article:semantic',
      author: '  Author  ',
      publishedAt: ' 2026-09-01 ',
    });
    const fallback = conversation(3, {
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article:fallback',
    });
    mocks.getConversationDetail.mockImplementation(async (id: number) =>
      id === 2
        ? {
            conversationId: 2,
            messages: [
              message('legacy', { contentMarkdown: 'wrong first' }),
              message('article_body', { contentMarkdown: 'semantic text' }),
            ],
          }
        : {
            conversationId: 3,
            messages: [message('legacy', { contentMarkdown: 'fallback md' })],
          },
    );

    const result = await buildConversationsJsonExport({ conversations: [semantic, fallback] });
    const entries = await readJsonEntries(result);
    const semanticJson = entries.find(({ value }) => value.key === 'article:semantic')!.value;
    const fallbackJson = entries.find(({ value }) => value.key === 'article:fallback')!.value;

    expect(semanticJson).toMatchObject({
      type: 'article',
      author: 'Author',
      publishedAt: '2026-09-01',
      content: { format: 'markdown', value: 'semantic text' },
    });
    expect(semanticJson.messages).toBeUndefined();
    expect(fallbackJson).toMatchObject({
      type: 'article',
      author: null,
      publishedAt: null,
      content: { format: 'markdown', value: 'fallback md' },
    });
  });

  it('exports exact video_transcript content with additive description, cues, and chapters', async () => {
    const c = conversation(4, {
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video:https://example.com/watch/4',
      author: 'Creator',
      platform: 'youtube',
      durationSeconds: 123,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: ' Full description ',
    });
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 4,
      messages: [
        message('legacy', { contentMarkdown: 'wrong' }),
        message('video_transcript', {
          role: 'transcript',
          contentMarkdown: '[00:01.234 → 00:03.456] hello',
          transcriptCues: [{ startSeconds: 1.234, endSeconds: 3.456, text: 'hello' }],
          videoChapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 30 }],
        }),
      ],
    });

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const [entry] = await readJsonEntries(result);

    expect(entry.value).toMatchObject({
      schemaVersion: 2,
      type: 'video',
      source: 'video',
      key: 'video:https://example.com/watch/4',
      author: 'Creator',
      description: 'Full description',
      transcript: { format: 'markdown', value: '[00:01.234 → 00:03.456] hello' },
      cues: [{ startSeconds: 1.234, endSeconds: 3.456, text: 'hello' }],
      chapters: [{ title: 'Intro', startSeconds: 0, endSeconds: 30 }],
      attachments: [],
    });
    expect(entry.value.messages).toBeUndefined();
    expect(entry.value.content).toBeUndefined();
    expect(entry.value).not.toHaveProperty('platform');
    expect(entry.value).not.toHaveProperty('durationSeconds');
    expect(entry.value).not.toHaveProperty('thumbnailUrl');
  });

  it('exports chapters and description while keeping transcript null when canonical Video has no subtitles', async () => {
    const c = conversation(42, {
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video:metadata-only',
      videoDescription: 'Metadata-only description',
    });
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 42,
      messages: [
        message('video_transcript', {
          role: 'transcript',
          contentMarkdown: '',
          videoChapters: [{ title: 'Intro only', startSeconds: 0, endSeconds: 45 }],
        }),
      ],
    });

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const [entry] = await readJsonEntries(result);
    expect(entry.value).toMatchObject({
      type: 'video',
      description: 'Metadata-only description',
      transcript: null,
      cues: [],
      chapters: [{ title: 'Intro only', startSeconds: 0, endSeconds: 45 }],
    });
  });

  it('does not guess a non-canonical historical Video message as the transcript', async () => {
    const c = conversation(40, {
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video:legacy',
    });
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 40,
      messages: [
        message('legacy-transcript', {
          contentMarkdown: 'legacy md',
          transcriptCues: [{ startSeconds: 1, endSeconds: null, text: 'legacy' }],
          videoChapters: [{ title: 'Legacy', startSeconds: 0, endSeconds: 2 }],
        }),
      ],
    });

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const [entry] = await readJsonEntries(result);
    expect(entry.value).toMatchObject({
      type: 'video',
      description: null,
      transcript: null,
      cues: [],
      chapters: [],
    });
  });

  it('keeps an empty canonical Markdown body authoritative', async () => {
    const c = conversation(41, {
      source: 'web',
      sourceType: 'article',
      conversationKey: 'article:canonical-empty',
    });
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 41,
      messages: [message('article_body', { contentMarkdown: '' })],
    });

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const [entry] = await readJsonEntries(result);

    expect(entry.value.content).toBeNull();
    expect(entry.value.attachments).toEqual([]);
    expect(mocks.getImageCacheAssetsByIds).not.toHaveBeenCalled();
  });

  it('materializes cached image targets once in first-reference order and preserves non-asset content exactly', async () => {
    const c = conversation(5);
    const markdownA = [
      '![two](syncnos-asset://2)',
      '![missing](syncnos-asset://3)',
      '![malformed](syncnos-asset://nope)',
      '![remote](https://example.com/remote.png)',
      '![data](data:image/png;base64,AQID)',
      '`![literal](syncnos-asset://8)`',
    ].join('\n');
    const markdownB = '![one](syncnos-asset://1)\n![two-again](syncnos-asset://2)';
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 5,
      messages: [message('m-a', { contentMarkdown: markdownA }), message('m-b', { contentMarkdown: markdownB })],
    });
    mocks.getImageCacheAssetsByIds.mockImplementation(async ({ ids, conversationId }: any) => {
      expect(ids).toEqual([2, 3, 1]);
      expect(conversationId).toBe(5);
      return new Map([
        [2, asset(2, 5, 'IMAGE/WEBP; charset=utf-8', [2, 2])],
        [1, asset(1, 5, '', [1, 1, 1])],
      ]);
    });

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const entries = await extractZipEntries(result.blob);
    const [jsonEntry] = await readJsonEntries(result);
    const [first, second] = jsonEntry.value.messages;

    expect(mocks.getImageCacheAssetsByIds).toHaveBeenCalledTimes(1);
    expect(jsonEntry.value.attachments).toEqual([
      { path: expect.stringMatching(/-0001\.png$/), mediaType: 'image/webp', byteSize: 2 },
      { path: expect.stringMatching(/-0002\.png$/), mediaType: 'application/octet-stream', byteSize: 3 },
    ]);
    const [twoPath, onePath] = jsonEntry.value.attachments.map((attachment: any) => attachment.path);
    expect(entries.has(twoPath)).toBe(true);
    expect(entries.has(onePath)).toBe(true);
    expect(first.content).toMatchObject({ format: 'markdown' });
    expect(first.content.value).toContain(`![two](${twoPath})`);
    expect(first.content.value.match(/\[Image unavailable\]/g)).toHaveLength(2);
    expect(first.content.value).toContain('![remote](https://example.com/remote.png)');
    expect(first.content.value).toContain('![data](data:image/png;base64,AQID)');
    expect(first.content.value).toContain('`![literal](syncnos-asset://8)`');
    expect(second.content).toMatchObject({ format: 'markdown' });
    expect(second.content.value).toContain(`![one](${onePath})`);
    expect(second.content.value).toContain(`![two-again](${twoPath})`);
  });

  it('materializes uncached ChatGPT image references without leaking internal URLs', async () => {
    const c = conversation(51);
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 51,
      messages: [message('m', { contentMarkdown: '![generated](chatgpt-file://file_generated_1)' })],
    });
    mocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([
      {
        cacheKey: 'chatgpt-file://file_generated_1',
        ok: true,
        blob: new Blob([Uint8Array.of(1, 2, 3)], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
      },
    ]);

    const result = await buildConversationsJsonExport({ conversations: [c] });
    const entries = await extractZipEntries(result.blob);
    const [entry] = await readJsonEntries(result);

    expect(mocks.downloadChatgptImagesForStoredConversation).toHaveBeenCalledWith({
      conversationId: 51,
      fileIds: ['file_generated_1'],
      concurrency: 4,
    });
    expect(entry.value.attachments).toEqual([
      { path: expect.stringMatching(/-0001\.png$/), mediaType: 'image/png', byteSize: 3 },
    ]);
    const attachmentPath = entry.value.attachments[0].path;
    expect(entries.has(attachmentPath)).toBe(true);
    expect(entry.value.messages[0].content.value).toContain(`![generated](${attachmentPath})`);
    expect(JSON.stringify(entry.value)).not.toContain('chatgpt-file://');
  });

  it('uses actual Blob metadata, falls back from malformed cache MIME to Blob MIME, then to octet-stream', async () => {
    const c = conversation(6);
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 6,
      messages: [message('m', { contentMarkdown: '![x](syncnos-asset://6)' })],
    });
    const blobFallback = asset(6, 6, 'not a mime', [1, 2, 3, 4]);
    blobFallback.blob = new Blob([Uint8Array.of(1, 2, 3, 4)], { type: 'image/jpeg' });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map([[6, blobFallback]]));

    let result = await buildConversationsJsonExport({ conversations: [c] });
    let [entry] = await readJsonEntries(result);
    expect(entry.value.attachments).toEqual([{ path: expect.any(String), mediaType: 'image/jpeg', byteSize: 4 }]);

    const unknown = asset(6, 6, 'not a mime', [1, 2, 3, 4]);
    unknown.blob = new Blob([Uint8Array.of(1, 2, 3, 4)], { type: '' });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map([[6, unknown]]));
    result = await buildConversationsJsonExport({ conversations: [c] });
    [entry] = await readJsonEntries(result);
    expect(entry.value.attachments).toEqual([
      { path: expect.any(String), mediaType: 'application/octet-stream', byteSize: 4 },
    ]);
  });

  it('normalizes invalid metadata timestamps to null without throwing', async () => {
    const invalidValues = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 9e99, '1700000000000'] as const;
    for (const [index, value] of invalidValues.entries()) {
      const c = conversation(100 + index, {
        lastActivityAt: value,
        title: index === 0 ? 42 : 'Title',
        url: index === 0 ? {} : 'https://example.com',
        warningFlags: index === 0 ? [1, {}, ' ok '] : [],
      });
      mocks.getConversationDetail.mockResolvedValue({
        conversationId: c.id,
        messages: [message(`m-${index}`, { contentMarkdown: 'body' })],
      });
      const result = await buildConversationsJsonExport({ conversations: [c] });
      const [entry] = await readJsonEntries(result);
      expect(entry.value.lastActivityAt).toBeNull();
      if (index === 0) {
        expect(entry.value.title).toBeNull();
        expect(entry.value.url).toBeNull();
        expect(entry.value.warnings).toEqual(['ok']);
      }
    }
  });

  it('fails malformed saved content instead of silently serializing it as null', async () => {
    const cases = [
      {
        conversation: conversation(1),
        detail: { conversationId: 1, messages: [message('m', { contentMarkdown: { malformed: true } })] },
        error: 'Invalid contentMarkdown',
      },
      {
        conversation: conversation(2, {
          source: 'web',
          sourceType: 'article',
          conversationKey: 'article:malformed-content',
        }),
        detail: {
          conversationId: 2,
          messages: [message('article_body', { contentMarkdown: 42 })],
        },
        error: 'Invalid contentMarkdown',
      },
      {
        conversation: conversation(3, {
          source: 'video',
          sourceType: 'video',
          conversationKey: 'video:malformed-content',
        }),
        detail: {
          conversationId: 3,
          messages: [message('video_transcript', { contentMarkdown: ['bad'] })],
        },
        error: 'Invalid contentMarkdown',
      },
    ];

    for (const item of cases) {
      mocks.getConversationDetail.mockResolvedValueOnce(item.detail);
      await expect(buildConversationsJsonExport({ conversations: [item.conversation] })).rejects.toThrow(item.error);
    }
  });

  it('fails malformed identities, ids, message keys, and mismatched details instead of silently dropping items', async () => {
    mocks.getConversationDetail.mockResolvedValue({ conversationId: 1, messages: [message('m')] });
    await expect(buildConversationsJsonExport({ conversations: [conversation(1, { source: 7 })] })).rejects.toThrow(
      'Invalid source',
    );
    await expect(
      buildConversationsJsonExport({ conversations: [conversation(1, { conversationKey: '   ' })] }),
    ).rejects.toThrow('Invalid conversationKey');
    await expect(
      buildConversationsJsonExport({ conversations: [{ ...conversation(1), id: '1' } as any] }),
    ).rejects.toThrow('Invalid conversation id');

    mocks.getConversationDetail.mockResolvedValue({ conversationId: 1, messages: [message({ malformed: true })] });
    await expect(buildConversationsJsonExport({ conversations: [conversation(1)] })).rejects.toThrow(
      'Invalid messageKey',
    );

    mocks.getConversationDetail.mockResolvedValue({ conversationId: 99, messages: [] });
    await expect(buildConversationsJsonExport({ conversations: [conversation(1)] })).rejects.toThrow(
      'conversation detail returned a mismatched id',
    );
  });

  it('keeps one item per JSON file through a real three-way basename collision', async () => {
    const items = [7, 8, 9].map((id) =>
      conversation(id, {
        source: 'web',
        sourceType: 'article',
        conversationKey: 'article:same',
        title: 'Same',
        url: 'https://example.com/same',
      }),
    );
    const base = buildConversationBasename(items[0]);
    mocks.getConversationDetail.mockImplementation(async (id: number) => ({
      conversationId: id,
      messages: [message('article_body', { contentMarkdown: `body-${id}` })],
    }));

    const result = await buildConversationsJsonExport({ conversations: items });
    const entries = await extractZipEntries(result.blob);
    const jsonNames = [...entries.keys()].filter((name) => name.endsWith('.json')).sort();

    expect(jsonNames).toEqual([`${base}.json`, `${base}-2.json`, `${base}-3.json`].sort());
    expect(await readJsonEntries(result)).toHaveLength(3);
  });
});
