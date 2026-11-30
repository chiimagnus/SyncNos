import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConversationDetail: vi.fn(),
  getImageCacheAssetsByIds: vi.fn(),
  createZipBlob: vi.fn(),
  downloadChatgptImagesForStoredConversation: vi.fn(),
  realCreateZipBlob: null as null | ((entries: any[]) => Promise<Blob>),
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

vi.mock('@services/sync/backup/zip-utils', async (importOriginal) => {
  const actual = await importOriginal<any>();
  mocks.realCreateZipBlob = actual.createZipBlob;
  return {
    ...actual,
    createZipBlob: (...args: any[]) => mocks.createZipBlob(...args),
  };
});

vi.mock('@services/shared/file-timestamp', () => ({
  buildLocalTimestampForFilename: () => '20260905-010203',
}));

import { buildConversationBasename } from '@services/conversations/domain/file-naming';
import { extractZipEntries } from '@services/sync/backup/zip-utils';
import { buildConversationsMarkdownExport } from '@services/sync/local/markdown-export';

function conversation(id: number, title: string) {
  return {
    id,
    source: 'web',
    sourceType: 'article',
    conversationKey: `article:https://example.com/${id}`,
    title,
    url: `https://example.com/${id}`,
  } as any;
}

function asset(id: number, conversationId: number, contentType = 'image/png') {
  return {
    id,
    conversationId,
    url: `https://cdn.example.com/${id}.png`,
    blob: new Blob([Uint8Array.of(id)], { type: contentType }),
    byteSize: 1,
    contentType,
  } as any;
}

function capturedFiles(): Array<{ name: string; data: string | Blob }> {
  return mocks.createZipBlob.mock.calls.at(-1)?.[0] || [];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createZipBlob.mockResolvedValue(new Blob(['zip'], { type: 'application/zip' }));
  mocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([]);
});

describe('local markdown export', () => {
  it('chooses the final file count after materialization and keeps explicit ZIP packaging for the CLI', async () => {
    const c = conversation(1, '中文 / notes 📚');
    const body =
      '正文\n\n![missing](syncnos-asset://99)\n![unavailable](chatgpt-file://file_missing)\n![remote](https://example.com/remote.png)\n![inline](data:image/png;base64,AQID)';
    mocks.getConversationDetail.mockImplementation(async (id: number) => ({
      conversationId: id,
      messages: [{ messageKey: 'article_body', role: 'assistant', contentMarkdown: body }],
    }));
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map());
    mocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([{ ok: false, error: 'unavailable' }]);
    mocks.createZipBlob.mockImplementation((entries: any[]) => mocks.realCreateZipBlob!(entries));

    const direct = await buildConversationsMarkdownExport({ conversations: [c] });
    expect(direct.filename).toBe(buildConversationBasename(c) + '.md');
    expect(direct.blob.type).toBe('text/markdown;charset=utf-8');
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
    const markdown = await direct.blob.text();
    expect(markdown).toContain('正文');
    expect(markdown.match(/\[Image unavailable\]/g)).toHaveLength(2);
    expect(markdown).toContain('![remote](https://example.com/remote.png)');
    expect(markdown).toContain('![inline](data:image/png;base64,AQID)');
    const forced = await buildConversationsMarkdownExport({ conversations: [c], forceZip: true });
    expect(forced.filename).toBe('SyncNos-md-20260905-010203.zip');
    const zip = await extractZipEntries(forced.blob);
    expect([...zip.keys()]).toEqual([direct.filename]);
    expect(zip.get(direct.filename)).toEqual(new Uint8Array(await direct.blob.arrayBuffer()));

    const multiple = await buildConversationsMarkdownExport({ conversations: [c, conversation(2, 'Two')] });
    expect(multiple.filename).toBe('SyncNos-md-20260905-010203.zip');
    expect((await extractZipEntries(multiple.blob)).size).toBe(2);
  });

  it('rejects empty selection and mismatched details before packaging', async () => {
    await expect(buildConversationsMarkdownExport({ conversations: [] })).rejects.toThrow('No conversations selected');
    mocks.getConversationDetail.mockResolvedValue({ conversationId: 2, messages: [] });
    await expect(buildConversationsMarkdownExport({ conversations: [conversation(1, 'One')] })).rejects.toThrow(
      'mismatched id',
    );
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
  });

  it('fails malformed conversation ids instead of silently dropping selected items', async () => {
    await expect(
      buildConversationsMarkdownExport({ conversations: [{ ...conversation(1, 'One'), id: '1' } as any] }),
    ).rejects.toThrow('Invalid conversation id');
    expect(mocks.getConversationDetail).not.toHaveBeenCalled();
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
  });

  it('uses an explicitly injected detail loader instead of the runtime client', async () => {
    const c = conversation(1, 'One');
    const loadConversationDetail = vi.fn(async () => ({
      conversationId: 1,
      messages: [{ messageKey: 'article_body', role: 'assistant', contentMarkdown: 'Body' }],
    }));
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map());

    await buildConversationsMarkdownExport({ conversations: [c], loadConversationDetail });

    expect(loadConversationDetail).toHaveBeenCalledWith(1);
    expect(mocks.getConversationDetail).not.toHaveBeenCalled();
  });

  it('uses safe archive and attachment names while retaining the original Markdown heading', async () => {
    mocks.createZipBlob.mockImplementation((entries: any[]) => mocks.realCreateZipBlob!(entries));
    const originalTitle = '有限元进度总结' + String.fromCodePoint(0x4e7c4);
    const c = conversation(1, originalTitle);
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [{ messageKey: 'article_body', contentMarkdown: '![image](syncnos-asset://11)' }],
    });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map([[11, asset(11, 1)]]));

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    const entries = await extractZipEntries(result.blob);
    const names = [...entries.keys()];
    const markdownName = names.find((name) => name.endsWith('.md'))!;
    const attachmentName = names.find((name) => name.startsWith('attachments/'))!;
    const markdown = new TextDecoder().decode(entries.get(markdownName));

    expect(markdownName).toBe(buildConversationBasename(c) + '.md');
    expect(names.every((name) => !name.includes(String.fromCodePoint(0x4e7c4)))).toBe(true);
    expect(markdown).toContain('# ' + originalTitle);
    expect(markdown).toContain(attachmentName);
  });

  it('uses one scoped batch read and safely degrades unavailable internal images', async () => {
    const c = conversation(1, 'One');
    const source = [
      '![own](<syncnos-asset://11> "title")',
      '![missing](syncnos-asset://12)',
      '![malformed](syncnos-asset://nope)',
      '![remote](https://example.com/remote.png)',
      '![data](data:image/png;base64,AQID)',
      '`![inline](syncnos-asset://13)`',
      '```md',
      '![fenced](syncnos-asset://14)',
      '```',
      '    ![indented](syncnos-asset://15)',
    ].join('\n\n');
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [{ messageKey: 'article_body', role: 'assistant', contentMarkdown: source }],
    });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map([[11, asset(11, 1, 'image/webp')]]));

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    const files = capturedFiles();
    const markdownFile = files.find((file) => file.name.endsWith('.md'))!;
    const attachment = files.find((file) => file.name.startsWith('attachments/'))!;
    const markdown = String(markdownFile.data);

    expect(result.filename).toBe('SyncNos-md-20260905-010203.zip');
    expect(mocks.getImageCacheAssetsByIds).toHaveBeenCalledTimes(1);
    expect(mocks.getImageCacheAssetsByIds).toHaveBeenCalledWith({ ids: [11, 12], conversationId: 1 });
    expect(attachment.name).toMatch(/^attachments\/.+-0001\.webp$/);
    expect(markdown).toContain(`![own](<${attachment.name}> "title")`);
    expect(markdown.match(/\[Image unavailable\]/g)?.length).toBe(2);
    expect(markdown).toContain('![remote](https://example.com/remote.png)');
    expect(markdown).toContain('![data](data:image/png;base64,AQID)');
    expect(markdown).toContain('`![inline](syncnos-asset://13)`');
    expect(markdown).toContain('![fenced](syncnos-asset://14)');
    expect(markdown).toContain('    ![indented](syncnos-asset://15)');
    expect(markdown).not.toContain('![missing](syncnos-asset://12)');
    expect(markdown).not.toContain('![malformed](syncnos-asset://nope)');
  });

  it('exports all chat messages into a readable, numbered Markdown transcript with original bodies', async () => {
    mocks.createZipBlob.mockImplementation((entries: any[]) => mocks.realCreateZipBlob!(entries));
    const c = { ...conversation(1, 'Chat'), source: 'chatgpt', sourceType: 'chat', conversationKey: 'conversation-1' };
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [
        { messageKey: 'u0', sequence: 0, role: 'user', contentMarkdown: '你觉得呢？请解释原因。' },
        {
          messageKey: 'a1',
          sequence: 1,
          role: 'assistant',
          contentMarkdown: '这是我的结论。\n\n- 保留列表\n- 保留原文',
        },
      ],
    });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map());

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    expect(result.filename).toBe(buildConversationBasename(c) + '.md');
    expect(result.blob.type).toBe('text/markdown;charset=utf-8');
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
    const markdown = await result.blob.text();
    expect(markdown).toContain('## 01 · You — 你觉得呢？');
    expect(markdown).toContain('## 02 · Assistant — 这是我的结论。');
    expect(markdown).toContain('你觉得呢？请解释原因。');
    expect(markdown).toContain('- 保留列表\n- 保留原文');
    expect(markdown.match(/^## \d+ · /gm)).toHaveLength(2);
  });

  it('exports existing ChatGPT rich-layout messages as proper Markdown without altering user input', async () => {
    const c = {
      ...conversation(1, 'Chat'),
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'conversation-1',
    };
    const raw = [
      '<row>',
      '  <box>',
      '      **第 1 步：建立试样**',
      '',
      '      | 参数 | 数值 |',
      '      | --- | --- |',
      '      | 半径 | 25 mm |',
      '  </box>',
      '</row>',
      '<divider color="subtle"/>',
      '资料 <Link url="https://example.com/paper" title="论文"/> <Cite ref="turn0search0"/>',
      '~~~html',
      '<Cite ref="literal"/>',
      '~~~',
    ].join('\n');
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [
        { messageKey: 'user-1', role: 'user', contentMarkdown: '<box>literal user input</box>' },
        { messageKey: 'assistant-1', role: 'assistant', contentMarkdown: raw },
      ],
    });

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    const markdown = await result.blob.text();
    expect(mocks.createZipBlob).not.toHaveBeenCalled();

    expect(markdown).toContain('<box>literal user input</box>');
    expect(markdown).toContain('**第 1 步：建立试样**');
    expect(markdown).toContain('| 半径 | 25 mm |');
    expect(markdown).toContain('[论文](<https://example.com/paper>)');
    expect(markdown).toContain('（引用见原对话）');
    expect(markdown).toContain('~~~html\n<Cite ref="literal"/>\n~~~');
    expect(markdown).not.toMatch(/^ {4,}\*\*第 1 步/m);
    expect(markdown).not.toContain('<divider');
  });

  it('materializes uncached ChatGPT image references as export attachments without leaking internal URLs', async () => {
    const c = {
      ...conversation(1, 'Chat'),
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'conversation-1',
    };
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [
        {
          messageKey: 'assistant-1',
          role: 'assistant',
          contentMarkdown: 'answer\n\n![generated](chatgpt-file://file_generated_1)',
        },
      ],
    });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(new Map());
    mocks.downloadChatgptImagesForStoredConversation.mockResolvedValue([
      {
        cacheKey: 'chatgpt-file://file_generated_1',
        ok: true,
        blob: new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }),
        byteSize: 3,
        contentType: 'image/png',
      },
    ]);

    await buildConversationsMarkdownExport({ conversations: [c] });

    expect(mocks.downloadChatgptImagesForStoredConversation).toHaveBeenCalledWith({
      conversationId: 1,
      fileIds: ['file_generated_1'],
      concurrency: 4,
    });
    const files = capturedFiles();
    const attachment = files.find((file) => file.name.startsWith('attachments/'))!;
    const markdown = String(files.find((file) => file.name.endsWith('.md'))?.data || '');
    expect(attachment.name).toMatch(/-0001\.png$/);
    expect(markdown).toContain(`![generated](${attachment.name})`);
    expect(markdown).not.toContain('chatgpt-file://');
  });

  it('replaces malformed ChatGPT internal image references instead of leaking them into exports', async () => {
    const c = {
      ...conversation(1, 'Chat'),
      source: 'chatgpt',
      sourceType: 'chat',
      conversationKey: 'conversation-1',
    };
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [
        {
          messageKey: 'assistant-1',
          role: 'assistant',
          contentMarkdown: 'before\n\n![bad](chatgpt-file://bad)\n\nafter',
        },
      ],
    });

    const result = await buildConversationsMarkdownExport({ conversations: [c] });

    expect(mocks.downloadChatgptImagesForStoredConversation).not.toHaveBeenCalled();
    expect(result.filename).toBe(buildConversationBasename(c) + '.md');
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
    const markdown = await result.blob.text();
    expect(markdown).toContain('[Image unavailable]');
    expect(markdown).not.toContain('chatgpt-file://');
    expect(markdown).toContain('before');
    expect(markdown).toContain('after');
  });

  it('consumes a scoped asset returned by the data layer without adding a second blob-size gate', async () => {
    const c = conversation(1, 'One');
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 1,
      messages: [{ messageKey: 'article_body', role: 'assistant', contentMarkdown: '![empty](syncnos-asset://16)' }],
    });
    mocks.getImageCacheAssetsByIds.mockResolvedValue(
      new Map([
        [
          16,
          {
            ...asset(16, 1),
            blob: new Blob([], { type: 'image/png' }),
            byteSize: 1,
          },
        ],
      ]),
    );

    await buildConversationsMarkdownExport({ conversations: [c] });
    const files = capturedFiles();
    const attachment = files.find((file) => file.name.startsWith('attachments/'))!;
    const markdown = String(files.find((file) => file.name.endsWith('.md'))?.data || '');

    expect(attachment.data).toBeInstanceOf(Blob);
    expect((attachment.data as Blob).size).toBe(0);
    expect(markdown).toContain(attachment.name);
    expect(markdown).not.toContain('[Image unavailable]');
  });

  it('keeps ownership per conversation and uses deterministic unique attachment names', async () => {
    const conversations = [conversation(1, 'One'), conversation(2, 'Two')];
    const setup = () => {
      mocks.getConversationDetail.mockImplementation(async (id: number) => ({
        conversationId: id,
        messages: [
          {
            messageKey: 'article_body',
            role: 'assistant',
            contentMarkdown:
              id === 1 ? '![own](syncnos-asset://11)\n\n![cross](syncnos-asset://22)' : '![own](syncnos-asset://22)',
          },
        ],
      }));
      mocks.getImageCacheAssetsByIds.mockImplementation(async ({ conversationId }: any) => {
        if (conversationId === 1) return new Map([[11, asset(11, 1)]]);
        if (conversationId === 2) return new Map([[22, asset(22, 2, 'image/jpeg')]]);
        return new Map();
      });
    };
    setup();

    await buildConversationsMarkdownExport({ conversations });
    const firstFiles = capturedFiles();
    const firstAttachmentNames = firstFiles
      .filter((file) => file.name.startsWith('attachments/'))
      .map((file) => file.name);
    expect(mocks.getImageCacheAssetsByIds.mock.calls).toEqual([
      [{ ids: [11, 22], conversationId: 1 }],
      [{ ids: [22], conversationId: 2 }],
    ]);
    expect(firstAttachmentNames).toHaveLength(2);
    expect(new Set(firstAttachmentNames).size).toBe(2);
    expect(firstAttachmentNames[0]).toMatch(/-0001\.png$/);
    expect(firstAttachmentNames[1]).toMatch(/-0002\.jpg$/);
    const markdownFiles = firstFiles.filter((file) => file.name.endsWith('.md'));
    expect(markdownFiles).toHaveLength(2);
    const firstDoc = markdownFiles.find((file) => String(file.data).includes('# One'))!;
    const secondDoc = markdownFiles.find((file) => String(file.data).includes('# Two'))!;
    expect(String(firstDoc.data)).toContain(firstAttachmentNames[0]!);
    expect(String(firstDoc.data)).toContain('[Image unavailable]');
    expect(String(firstDoc.data)).not.toContain(firstAttachmentNames[1]!);
    expect(String(secondDoc.data)).toContain(firstAttachmentNames[1]!);

    vi.clearAllMocks();
    mocks.createZipBlob.mockResolvedValue(new Blob(['zip'], { type: 'application/zip' }));
    setup();
    await buildConversationsMarkdownExport({ conversations });
    expect(
      capturedFiles()
        .filter((file) => file.name.startsWith('attachments/'))
        .map((file) => file.name),
    ).toEqual(firstAttachmentNames);
  });

  it('exports Video as one semantic document with description, chapters, and exact transcript body', async () => {
    const c = {
      ...conversation(9, 'Video Talk'),
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video:https://www.bilibili.com/video/BV1FwY4zkEef/',
      url: 'https://www.bilibili.com/video/BV1FwY4zkEef/',
      author: 'Creator',
      platform: 'bilibili',
      durationSeconds: 123.5,
      thumbnailUrl: 'https://example.com/thumb.jpg',
      videoDescription: 'First line\nSecond line',
      lastActivityAt: Date.parse('2026-09-12T01:02:03.000Z'),
    } as any;
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 9,
      messages: [
        { messageKey: 'legacy', role: 'assistant', contentMarkdown: 'wrong first' },
        {
          messageKey: 'video_transcript',
          role: 'transcript',
          contentMarkdown: '[00:01.234 → 00:03.456] hello',
          videoChapters: [
            { title: 'Intro', startSeconds: 0, endSeconds: 30 },
            { title: 'Main', startSeconds: 30, endSeconds: null },
          ],
        },
      ],
    });

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    const markdown = await result.blob.text();
    expect(mocks.createZipBlob).not.toHaveBeenCalled();

    expect(markdown).toContain('# Video Talk');
    expect(markdown).toContain('- Platform: bilibili');
    expect(markdown).toContain('- Author: Creator');
    expect(markdown).toContain('- Duration: 123.5s');
    expect(markdown).toContain('- Thumbnail: https://example.com/thumb.jpg');
    expect(markdown).toContain('- URL: https://www.bilibili.com/video/BV1FwY4zkEef/');
    expect(markdown).toContain('## Description\n\nFirst line\nSecond line');
    expect(markdown).toContain('## Chapters\n\n- [00:00 → 00:30] Intro\n- [00:30] Main');
    expect(markdown).toContain('## Transcript\n\n[00:01.234 → 00:03.456] hello');
    expect(markdown).not.toContain('wrong first');
    expect(markdown).not.toContain('- Source:');
    expect(markdown).not.toContain('## transcript');
  });

  it('exports description and chapters without an empty Transcript section when Video has no subtitles', async () => {
    const c = {
      ...conversation(10, 'Metadata-only Video'),
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video:https://www.bilibili.com/video/BV1META12345/',
      url: 'https://www.bilibili.com/video/BV1META12345/',
      videoDescription: 'Description without subtitles',
    } as any;
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 10,
      messages: [
        {
          messageKey: 'video_transcript',
          role: 'transcript',
          contentMarkdown: '',
          videoChapters: [{ title: 'Intro only', startSeconds: 0, endSeconds: 45 }],
        },
      ],
    });

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    const markdown = await result.blob.text();
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
    expect(markdown).toContain('## Description\n\nDescription without subtitles');
    expect(markdown).toContain('## Chapters\n\n- [00:00 → 00:45] Intro only');
    expect(markdown).not.toContain('## Transcript');
  });

  it('does not serialize an unknown Video duration as zero', async () => {
    const c = {
      ...conversation(10, 'Video Unknown Duration'),
      source: 'video',
      sourceType: 'video',
      conversationKey: 'video:https://example.com/watch/10',
      url: 'https://example.com/watch/10',
      durationSeconds: null,
    } as any;
    mocks.getConversationDetail.mockResolvedValue({
      conversationId: 10,
      messages: [
        {
          messageKey: 'video_transcript',
          role: 'transcript',
          contentMarkdown: '[00:01.000] hello',
        },
      ],
    });

    const result = await buildConversationsMarkdownExport({ conversations: [c] });
    const markdown = await result.blob.text();
    expect(mocks.createZipBlob).not.toHaveBeenCalled();
    expect(markdown).not.toContain('- Duration: 0s');
    expect(markdown).not.toContain('- Duration:');
  });

  it('claims unique basenames for colliding items and keeps attachment prefixes aligned', async () => {
    const items = [1, 2, 3].map((id) => ({
      ...conversation(id, 'Same title'),
      conversationKey: 'article:https://example.com/same',
      url: 'https://example.com/same',
    }));
    const base = buildConversationBasename(items[0]);

    mocks.getConversationDetail.mockImplementation(async (id: number) => ({
      conversationId: id,
      messages: [
        {
          messageKey: 'article_body',
          role: 'assistant',
          contentMarkdown: id === 2 ? '![own](syncnos-asset://22)' : `body-${id}`,
        },
      ],
    }));
    mocks.getImageCacheAssetsByIds.mockImplementation(async ({ conversationId }: any) =>
      conversationId === 2 ? new Map([[22, asset(22, 2)]]) : new Map(),
    );

    mocks.createZipBlob.mockImplementation((entries: any[]) => mocks.realCreateZipBlob!(entries));
    const result = await buildConversationsMarkdownExport({ conversations: items });
    const files = capturedFiles();
    const markdownNames = files.filter((file) => file.name.endsWith('.md')).map((file) => file.name);
    const attachment = files.find((file) => file.name.startsWith('attachments/'))!;
    const secondMarkdown = files.find((file) => file.name === `${base}-2.md`)!;

    expect(markdownNames).toEqual([`${base}.md`, `${base}-2.md`, `${base}-3.md`]);
    expect(new Set(markdownNames).size).toBe(3);
    expect(attachment.name).toMatch(new RegExp(`^attachments/${base}-2-0001\\.png$`));
    expect(String(secondMarkdown.data)).toContain(attachment.name);

    const zipEntries = await extractZipEntries(result.blob);
    expect(Array.from(zipEntries.keys()).sort()).toEqual(
      [`${base}.md`, `${base}-2.md`, `${base}-3.md`, attachment.name].sort(),
    );
  });
});
