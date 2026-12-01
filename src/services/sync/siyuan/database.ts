import type { Conversation } from '@services/conversations/domain/models';
import { SUPPORTED_AI_CHAT_SITES } from '@collectors/ai-chat-sites';
import { sha256Hex } from '@services/sync/shared/content-hash';
import type { createSiyuanClient } from './client';
import { SiyuanError, SIYUAN_ID_PATTERN } from './settings-store';

type Client = ReturnType<typeof createSiyuanClient>;
type FieldType = 'text' | 'url' | 'date' | 'select' | 'number';
type Field = { name: string; type: FieldType; width: number; value: string | number | null };
type Key = { id: string; name: string; type: string; options?: { name: string; color: string }[] };
type Cell = {
  type: string;
  blockID: string;
  block?: { id: string; content: string };
  text?: { content: string };
  url?: { content: string };
  number?: { content: number; isNotEmpty: boolean };
  date?: { content: number; isNotEmpty: boolean };
  mSelect?: { content: string; color: string }[];
};
type KeyValues = { key: Key; values?: Cell[] };
type Database = { docId: string; avId: string; blockId: string; keys: Map<string, Key> };

export async function siyuanStableId(identity: string) {
  const hash = await sha256Hex(identity);
  const date = new Date(Date.UTC(2000, 0, 1) + parseInt(hash.slice(0, 8), 16) * 1000);
  const stamp = date.toISOString().slice(0, 19).replace(/\D/g, '');
  const tail = (parseInt(hash.slice(8, 18), 16) % 36 ** 7).toString(36).padStart(7, '0');
  return `${stamp}-${tail}`;
}

const text = (value: unknown) => String(value ?? '').trim();
function url(value: unknown) {
  try {
    const parsed = new URL(text(value));
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : '';
  } catch {
    return '';
  }
}
function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function siyuanDatabaseProjection(conversation: Conversation) {
  const kind =
    conversation.sourceType === 'article' ? 'article' : conversation.sourceType === 'video' ? 'video' : 'chat';
  const fields: Field[] = [
    { name: 'Last Activity', type: 'date', width: 184, value: positiveNumber(conversation.lastActivityAt) || null },
    { name: 'URL', type: 'url', width: 280, value: url(conversation.url) },
  ];
  const names = { chat: 'SyncNos-AI Chats', article: 'SyncNos-Web Articles', video: 'SyncNos-Videos' };
  if (kind === 'chat') {
    const source =
      SUPPORTED_AI_CHAT_SITES.find((site) => site.id === conversation.source)?.name || text(conversation.source);
    fields.unshift({ name: 'AI', type: 'select', width: 144, value: source });
  } else {
    if (kind === 'video') {
      const platform =
        conversation.platform === 'youtube'
          ? 'YouTube'
          : conversation.platform === 'bilibili'
            ? 'Bilibili'
            : text(conversation.platform);
      fields.unshift({ name: 'Platform', type: 'select', width: 136, value: platform });
    }
    fields.push({ name: 'Author', type: 'text', width: 152, value: text(conversation.author) });
    if (kind === 'article') {
      fields.push({ name: 'Published', type: 'text', width: 160, value: text(conversation.publishedAt) });
      fields.push({
        name: 'Comment Threads',
        type: 'number',
        width: 144,
        value: positiveNumber(conversation.commentThreadCount) ?? 0,
      });
    } else {
      fields.push({
        name: 'Duration (s)',
        type: 'number',
        width: 120,
        value: positiveNumber(conversation.durationSeconds),
      });
      fields.push({ name: 'Thumbnail', type: 'url', width: 200, value: url(conversation.thumbnailUrl) });
    }
  }
  return { kind, name: names[kind], fields };
}

type Projection = ReturnType<typeof siyuanDatabaseProjection>;
const databaseError = () =>
  new SiyuanError(
    'siyuan_database_conflict',
    'The SiYuan database or its managed fields have changed. Check the destination database.',
  );

export function createSiyuanDatabaseWriter(client: Client, destination: string) {
  const databases = new Map<string, Database>();
  const identityFor = (projection: Projection) =>
    JSON.stringify(['syncnos-siyuan-database-v1', destination, projection.kind]);
  const documentId = (projection: Projection) => siyuanStableId(`${identityFor(projection)}:document`);
  async function ensure(projection: Projection): Promise<Database> {
    const cached = databases.get(projection.kind);
    if (cached) return cached;
    const identity = identityFor(projection);
    const [docId, avId, blockId] = await Promise.all(
      ['document', 'database', 'block'].map((role) => siyuanStableId(`${identity}:${role}`)),
    );
    const marker = `<div data-type="NodeAttributeView" data-av-id="${avId}" data-av-type="table"></div>`;
    let carrier = await client.snapshot(docId);
    if (!carrier) {
      await client.create(docId, projection.name, `${marker}\n{: id="${blockId}"}`);
      carrier = await client.snapshot(docId);
    }
    if (!carrier || !carrier.kramdown.includes(`data-av-id="${avId}"`) || !carrier.kramdown.includes(`id="${blockId}"`))
      throw databaseError();

    // SiYuan initializes the AV when its native carrier is first rendered.
    const rendered = await client.post<{
      id: string;
      name: string;
      viewID: string;
      view?: { columns?: Key[]; rowCount?: number };
    }>('av/renderAttributeView', { id: avId, blockID: blockId, pageSize: 1 }, true);
    if (rendered?.id !== avId || !SIYUAN_ID_PATTERN.test(rendered.viewID)) throw databaseError();
    const keyList = () => client.post<Key[]>('av/getAttributeViewKeysByAvID', { avID: avId });
    let keys = await keyList();
    if (!Array.isArray(keys)) throw databaseError();
    const primary = keys.find((key) => key.type === 'block');
    if (!primary) throw databaseError();
    const initial = !rendered.name && rendered.view?.rowCount === 0;
    const operations: object[] = [];
    const column = (action: string, id: string, data: unknown) => ({
      action,
      id,
      avID: avId,
      blockID: blockId,
      viewID: rendered.viewID,
      data,
    });
    if (initial) {
      // Remove only the kernel's untouched default select field on a newly created database.
      const defaultSelect = keys.filter((key) => key.type === 'select');
      if (
        keys.length === 2 &&
        defaultSelect.length === 1 &&
        !projection.fields.some((field) => field.name === defaultSelect[0].name)
      ) {
        await client.post(
          'av/removeAttributeViewKey',
          { avID: avId, keyID: defaultSelect[0].id, removeRelationDest: false },
          true,
        );
        keys = keys.filter((key) => key.id !== defaultSelect[0].id);
      }
      operations.push({ action: 'updateAttrViewCol', id: primary.id, avID: avId, name: 'Name', type: 'block' });
      operations.push(column('setAttrViewColWidth', primary.id, '320px'));
      operations.push({
        action: 'hideAttrViewName',
        avID: avId,
        blockID: blockId,
        viewID: rendered.viewID,
        data: true,
      });
    }
    const managed = new Map<string, Key>();
    let previousKeyID = primary.id;
    for (const field of projection.fields) {
      const keyID = await siyuanStableId(`${identity}:field:${field.name}`);
      let key = keys.find((candidate) => candidate.id === keyID);
      if (key && key.type !== field.type) throw databaseError();
      if (!key) {
        // A user-created same-name field is not silently adopted or duplicated.
        if (keys.some((candidate) => candidate.name === field.name)) throw databaseError();
        await client.post(
          'av/addAttributeViewKey',
          { avID: avId, blockID: blockId, keyID, keyName: field.name, keyType: field.type, keyIcon: '', previousKeyID },
          true,
        );
        key = { id: keyID, name: field.name, type: field.type };
        operations.push(column('setAttrViewColWidth', keyID, `${field.width}px`));
      }
      managed.set(field.name, key);
      previousKeyID = keyID;
    }
    if (initial) {
      await client.post(
        'av/setAttrViewSorts',
        { avID: avId, blockID: blockId, data: [{ column: managed.get('Last Activity')!.id, order: 'DESC' }] },
        true,
      );
      operations.push({ action: 'setAttrViewName', id: avId, data: projection.name });
    }
    if (operations.length)
      await client.post(
        'transactions',
        { app: 'syncnos', session: 'syncnos', reqId: Date.now(), transactions: [{ doOperations: operations }] },
        true,
      );
    const confirmed = await keyList();
    if (!Array.isArray(confirmed)) throw databaseError();
    for (const [name, key] of managed) {
      const actual = confirmed.find((candidate) => candidate.id === key.id && candidate.type === key.type);
      if (!actual) throw databaseError();
      managed.set(name, actual);
    }
    const database = { docId, avId, blockId, keys: managed };
    databases.set(projection.kind, database);
    return database;
  }

  async function findItem(database: Database, id: string) {
    const result = await client.post<Record<string, string>>('av/getAttributeViewItemIDsByBoundIDs', {
      avID: database.avId,
      blockIDs: [id],
    });
    const itemID = result?.[id] || '';
    if (itemID && !SIYUAN_ID_PATTERN.test(itemID)) throw databaseError();
    return itemID;
  }

  async function readCells(database: Database, id: string, itemID: string) {
    const result = await client.post<{ avID: string; keyValues: KeyValues[] }[]>('av/getAttributeViewKeys', {
      id,
      avID: database.avId,
      blockID: database.blockId,
      itemID,
    });
    const values = result?.find((row) => row.avID === database.avId)?.keyValues;
    if (
      !Array.isArray(values) ||
      !values.some(
        ({ key, values }) =>
          key.type === 'block' && values?.some((cell) => cell.blockID === itemID && cell.block?.id === id),
      )
    )
      throw databaseError();
    return new Map(values.map(({ key, values }) => [key.id, values?.find((cell) => cell.blockID === itemID)]));
  }

  function matches(cell: Cell | undefined, field: Field) {
    if (field.type === 'select')
      return (cell?.mSelect?.[0]?.content || '') === (field.value || '') && (cell?.mSelect?.length || 0) <= 1;
    if (field.type === 'date') return (cell?.date?.isNotEmpty ? cell.date.content : null) === field.value;
    if (field.type === 'number') return (cell?.number?.isNotEmpty ? cell.number.content : null) === field.value;
    return (cell?.[field.type]?.content || '') === field.value;
  }

  function cellValue(key: Key, field: Field) {
    if (field.type === 'date' || field.type === 'number')
      return { type: field.type, [field.type]: { content: field.value ?? 0, isNotEmpty: field.value !== null } };
    if (field.type === 'select') {
      const color =
        key.options?.find((option) => option.name === field.value)?.color ||
        String(1 + (Array.from(String(field.value || '')).reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 14));
      return { type: 'select', mSelect: field.value ? [{ content: field.value, color }] : [] };
    }
    return { type: field.type, [field.type]: { content: field.value } };
  }

  async function syncRow(database: Database, id: string, projection: Projection) {
    let itemID = await findItem(database, id);
    let changed = false;
    if (!itemID) {
      await client.post(
        'av/addAttributeViewBlocks',
        { avID: database.avId, blockID: database.blockId, srcs: [{ id, isDetached: false }], ignoreDefaultFill: true },
        true,
      );
      itemID = await findItem(database, id);
      if (!itemID) throw databaseError();
      changed = true;
    }
    const current = await readCells(database, id, itemID);
    const values = projection.fields.flatMap((field) => {
      const key = database.keys.get(field.name)!;
      return matches(current.get(key.id), field) ? [] : [{ keyID: key.id, itemID, value: cellValue(key, field) }];
    });
    if (values.length) {
      await client.post('av/batchSetAttributeViewBlockAttrs', { avID: database.avId, values }, true);
      const confirmed = await readCells(database, id, itemID);
      if (projection.fields.some((field) => !matches(confirmed.get(database.keys.get(field.name)!.id), field)))
        throw databaseError();
      changed = true;
    }
    return changed;
  }
  return { documentId, ensure, syncRow };
}
