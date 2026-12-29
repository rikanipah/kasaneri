/** 只在独立新库中还原安卓离线快照。先核对文件和目录树，再在同一事务写入业务数据。 */
import { androidPointLedger, androidExcerpt } from './android-reading-extras';
import { randomUUID } from 'node:crypto';
import { openSync, readSync, closeSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readLegacyDocument, validAttachmentDocument } from '../../core/attachment-document';
import { readAnchor } from '../../core/card';
import { DEFAULT_REVIEW_DECK_ID, DEFAULT_SYSTEM_FOLDER_ID } from '../../core/model';
import type { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';
import { importAsset } from './import-vault';
import { check, object, rows, text, key, number, indexed, ordered, type Row } from './android-values';
import { androidHistory, androidSchedule } from './android-study';
import { androidLinks, androidZones } from './android-zones';

function extension(path: string) {
  const file = openSync(path, 'r');
  const bytes = Buffer.alloc(32);
  try {
    readSync(file, bytes);
  } finally {
    closeSync(file);
  }
  const head = bytes.toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(head)) return 'gif';
  if (head.startsWith('%PDF-')) return 'pdf';
  if (head.startsWith('RIFF') && head.startsWith('WEBP', 8)) return 'webp';
  if (head.startsWith('RIFF') && head.startsWith('WAVE', 8)) return 'wav';
  if (head.startsWith('fLaC')) return 'flac';
  if (head.startsWith('OggS')) return 'ogg';
  if (head.startsWith('ID3') || (bytes[0] === 255 && (bytes[1]! & 224) === 224)) return 'mp3';
  if (head.startsWith('ftyp', 4)) {
    if (head.startsWith('M4A', 8)) return 'm4a';
    if (head.startsWith('avif', 8)) return 'avif';
    return 'mp4';
  }
  if (head.startsWith('\x1a\x45\xdf\xa3')) return 'webm';
  return 'bin';
}

function points(card: Row) {
  const list = indexed(card.readingPoints ?? []);
  check(list.size <= 200 && JSON.stringify([...list.values()]).length <= 65536);
  for (const point of list.values()) {
    check(point.section === 'question' || point.section === 'answer');
    const body = text(point.section === 'question' ? card.content : card.answer);
    check(!body.includes('![[asset:') && text(point.name).trim() && text(point.name).length <= 120);
    const ranges = rows(point.ranges);
    check(ranges.length && ranges.length <= 32);
    for (const r of ranges) number(r.end, number(r.start) + 1, body.length);
  }
  return [...list.values()];
}

function writeNodes(db: Repository, folders: Map<string, Row>, cards: Map<string, Row>, assets: Set<string>) {
  const insert =
    db.query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,content_objects,answer_objects,
 anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready,revision)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,'{}',?,?,?,?,?,?,?)`);
  const link = db.query('INSERT INTO node_assets(node_id,asset_id) VALUES(?,?)');
  const tag = db.query('INSERT INTO node_tags(node_id,tag) VALUES(?,?)');
  const now = new Date().toISOString();
  let order = 0;
  for (const id of ordered(folders, 'parentId')) {
    const item = folders.get(id)!;
    check(text(item.title).trim());
    insert.run(
      id,
      item.parentId == null ? null : key(item.parentId),
      null,
      'folder',
      text(item.title),
      '',
      '',
      '[]',
      '[]',
      null,
      number(item.position ?? order++, Number.MIN_SAFE_INTEGER),
      now,
      now,
      null,
      5,
      0,
      0,
      0,
    );
    ftsIndexSync(db, id, { deferBody: true });
  }
  ordered(cards, 'sourceId');
  db.query('PRAGMA defer_foreign_keys=ON').run();
  for (const id of ordered(cards, 'parentId', new Set(folders.keys()))) {
    const card = cards.get(id)!;
    const folder = key(card.folderId ?? 'folder:unfiled');
    const parent = key(card.parentId ?? folder);
    check(
      folders.has(folder) &&
        (parent === folder || (cards.has(parent) && (cards.get(parent)?.folderId ?? 'folder:unfiled') === folder)),
    );
    const kind = text(card.kind);
    check(['topic', 'material', 'cloze'].includes(kind));
    const source = card.sourceId == null ? null : key(card.sourceId);
    // 桌面真实库里存在 source_id 为空但保留历史摘录锚点的旧数据，锚点本身合法即原样带过。
    check(card.anchor == null || ((source || kind === 'material') && readAnchor(card.anchor)));
    const content = readLegacyDocument(text(card.content));
    const answer = readLegacyDocument(text(card.answer));
    const refs = new Set<string>();
    for (const part of [content, answer]) {
      check(validAttachmentDocument(part) && !part.text.includes('![[asset:'));
      for (const item of part.objects) refs.add(item.embed.assetId);
    }
    const created = card.createdAt == null ? now : new Date(text(card.createdAt)).toISOString();
    const stamp = card.contentUpdatedAt;
    // 安卓旧版回收站条目的 contentUpdatedAt 沿用 ISO 时间串，活动卡片为毫秒时间戳，两种都接受。
    const updated = stamp == null ? created : new Date(typeof stamp === 'string' ? stamp : number(stamp)).toISOString();
    if (typeof stamp === 'string') check(card.trashAt != null && updated === stamp);
    insert.run(
      id,
      parent,
      source,
      kind,
      text(card.title),
      content.text,
      answer.text,
      JSON.stringify(content.objects),
      JSON.stringify(answer.objects),
      card.anchor == null ? null : JSON.stringify(card.anchor),
      number(card.position ?? order++, Number.MIN_SAFE_INTEGER),
      created,
      updated,
      folder,
      number(card.priority ?? 5, 0, 10),
      1,
      1,
      number(card.revision ?? 1),
    );
    for (const hash of refs) {
      check(db.getAsset(hash));
      assets.delete(hash);
      link.run(id, hash);
    }
    check(Array.isArray(card.tags));
    for (const value of card.tags) tag.run(id, text(value));
    androidPointLedger(db, id, card);
    const stored = points(card);
    if (stored.length) db.setSetting('cardReadingPoints:' + id, stored);
    ftsIndexSync(db, id, { deferBody: true });
  }
}

// 待办父子关系与同批删除的根分开处理。不能把未删除的子节点隐藏在回收站里。
function importTrash(
  db: Repository,
  deleted: Map<string, Row>,
  folders: Map<string, Row>,
  cards: Map<string, Row>,
  defaultAt: unknown,
) {
  const home = 'folder:unfiled';
  if (defaultAt !== undefined) {
    check(folders.get(home)?.parentId == null);
    db.trash.importDefaultBatch(number(defaultAt, 0, 8640000000000000));
  }
  if (!deleted.size) return;
  const roots = new Map<string, string>();
  const batchRoots = new Set([home]);
  const order = [...ordered(folders, 'parentId'), ...ordered(cards, 'parentId', new Set(folders.keys()))];
  for (const id of order) {
    const item = folders.get(id) ?? cards.get(id)!;
    const raw = item.parentId ?? (cards.has(id) ? (item.folderId ?? 'folder:unfiled') : null);
    const parent = raw == null ? null : key(raw);
    if (!deleted.has(id)) {
      check(!parent || !deleted.has(parent));
      continue;
    }
    check(id !== 'folder:unfiled');
    const stamp = number(item.trashAt, 0, 8640000000000000);
    if (item.trashDefaultBranch !== undefined) {
      check(item.trashDefaultBranch === true && parent === home && defaultAt !== undefined);
    }
    let root =
      parent === home && (defaultAt === stamp || item.trashDefaultBranch === true)
        ? home
        : parent && deleted.get(parent)?.trashAt === stamp
          ? roots.get(parent)
          : id;
    if (item.trashBatchRoot !== undefined) {
      // 单独恢复中间目录会打断原父链。剩余项目仍由整枝删除时的根负责还原。
      const batch = key(item.trashBatchRoot);
      check(
        parent &&
          deleted.get(parent)?.trashAt !== stamp &&
          root === id &&
          id !== batch &&
          item.trashChildren === undefined,
      );
      check(
        batch === home ? defaultAt !== undefined && Number(defaultAt) >= stamp : deleted.get(batch)?.trashAt === stamp,
      );
      root = batch;
    } else if (root === id && (!parent || deleted.get(parent)?.trashAt !== stamp)) batchRoots.add(id);
    check(root);
    roots.set(id, root);
    const promoted = new Map<string, string | null>();
    for (const move of rows(item.trashChildren ?? [])) {
      const child = key(move.id);
      const destination = move.parentId === null ? null : key(move.parentId);
      check(root === id && child !== id && child !== 'folder:unfiled' && !promoted.has(child));
      check(cards.has(child) || (folders.has(id) && folders.has(child)));
      check(destination === (parent ?? (cards.has(child) ? 'folder:unfiled' : null)));
      promoted.set(child, destination);
    }
    db.trash.importDeleted(id, root === id ? parent : root, stamp, promoted);
  }
  for (const batch of roots.values()) check(batchRoots.has(batch));
}

function writeVersions(db: Repository, raw: unknown, cards: Map<string, Row>, unused: Set<string>) {
  const history = object(raw);
  const saved = number(history.savedAt, 0, 8640000000000000);
  const hours = history.snapshotHours === undefined ? 24 : number(history.snapshotHours, 1, 87600);
  if (history.snapshotHours !== undefined) db.setSetting('snapshotHours', hours);
  const now = Date.now();
  const insert = db.query(`INSERT INTO local_file_snapshots
    (id,node_id,title,kind,created_at,paused_ms,content,answer,content_objects,answer_objects)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const clear = db.query('DELETE FROM local_snapshot_assets WHERE snapshot_id=?');
  const link = db.query('INSERT INTO local_snapshot_assets(snapshot_id,asset_id) VALUES(?,?)');
  for (const row of rows(history.versions)) {
    const node = key(row.nodeId);
    const kind = text(row.kind);
    check(Object.keys(row).length === 7 && cards.get(node)?.kind === kind);
    const created = number(row.createdAt, 0, saved);
    const age = number(row.ageMs, 0, Math.min(saved - created, hours * 3600000 - 1));
    const content = readLegacyDocument(text(row.content));
    const answer = readLegacyDocument(text(row.answer));
    const refs = new Set<string>();
    for (const part of [content, answer]) {
      check(validAttachmentDocument(part) && !part.text.includes('![[asset:'));
      for (const item of part.objects) refs.add(item.embed.assetId);
    }
    const id = randomUUID();
    insert.run(
      id,
      node,
      text(row.title),
      kind,
      created,
      Math.max(0, now - age - created),
      content.text,
      answer.text,
      JSON.stringify(content.objects),
      JSON.stringify(answer.objects),
    );
    // 本机捕获触发器复制的是当前卡附件，此处改用历史版本实际引用的原件。
    clear.run(id);
    for (const hash of refs) {
      check(db.getAsset(hash));
      unused.delete(hash);
      link.run(id, hash);
    }
  }
}

export function importAndroidData(
  db: Repository,
  snapshot: unknown,
  grades: Iterable<unknown>,
  dir: string,
  assets: Set<string>,
  history?: unknown,
) {
  const root = object(snapshot);
  check(root.priorityScale === undefined || root.priorityScale === 'ascending-v1');
  const known = new Set<string>();
  const folders = indexed(root.folders ?? [], known);
  const decks = indexed(root.decks, known);
  const system = indexed(root.systemFolders ?? [], known);
  const cards = indexed(root.cards, known);
  const deleted = indexed(root.offlineTrash ?? [], known);
  for (const [id, item] of deleted) {
    if (item.kind === undefined) {
      check(item.folderId === undefined && item.content === undefined && item.answer === undefined);
      folders.set(id, item);
    } else cards.set(id, item);
  }
  for (const [map, id, title] of [
    [folders, 'folder:unfiled', '默认'],
    [decks, DEFAULT_REVIEW_DECK_ID, '默认牌组'],
    [system, DEFAULT_SYSTEM_FOLDER_ID, '默认体系'],
  ] as const) {
    if (!map.has(id)) {
      check(!known.has(id));
      map.set(id, { id, title, parentId: null, position: -999999 });
    }
  }
  check(!db.query('SELECT 1 FROM nodes LIMIT 1').get());
  for (const hash of assets) {
    const path = join(dir, hash);
    const file = path + '.' + extension(path);
    renameSync(path, file);
    check(importAsset(db, file).id === hash);
  }
  db.transaction(() => {
    androidZones(db, root, decks, system);
    const unused = new Set(assets);
    writeNodes(db, folders, cards, unused);
    if (history !== undefined) writeVersions(db, history, cards, unused);
    check(!unused.size);
    for (const [id, card] of cards) androidSchedule(db, id, card, decks);
    for (const [id, card] of cards) androidExcerpt(db, id, card, cards);
    androidLinks(db, root, cards, system);
    androidHistory(db, root, grades, cards);
    importTrash(db, deleted, folders, cards, root.offlineDefaultTrashAt);
    check(!db.query('PRAGMA foreign_key_check').get());
  });
}
