/** 导出所选外部来源、对象附件和 Anki 原始历史；同名来源碰撞时整组隔离。 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { t } from '../../core/i18n';
import type { Repository } from '../database';
import { extractNodeAssetIds } from '../repositories';
import { mappedNode, type TransferNodes } from './relation-transfer';

type SourceMap = ReadonlyMap<string, string>;
type RecordWithSource = { sourceKey?: unknown };
type Envelope = RecordWithSource & {
  anki?: RecordWithSource;
  markdownImport?: RecordWithSource;
  report?: RecordWithSource;
};

export function embeddedAssets(target: Repository, hashes?: Set<string>) {
  const write = target.query('INSERT OR IGNORE INTO node_assets(node_id,asset_id) VALUES(?,?)');
  return (id: string, row: Record<string, SQLOutputValue>) => {
    for (const asset of extractNodeAssetIds(
      String(row.content),
      String(row.answer),
      String(row.content_objects),
      String(row.answer_objects),
    )) {
      hashes?.add(asset);
      write.run(id, asset);
    }
  };
}

export const selectedAnkiSources = `WITH picked(id) AS (SELECT value FROM json_each(?)), needed(source_key) AS (
  SELECT system FROM external_links WHERE node_id IN picked
  UNION SELECT source_key FROM hist.anki_review_log WHERE node_id IN picked
  UNION SELECT json_extract(metadata,'$.anki.sourceKey') FROM nodes WHERE id IN picked AND json_valid(metadata)
  UNION SELECT json_extract(details,'$.sourceKey') FROM hist.review_log
        WHERE node_id IN picked AND algorithm_version='anki:historical' AND json_valid(details)
)
SELECT source_key,imported_at,details FROM anki_sources WHERE source_key IN needed ORDER BY source_key`;

function validKey(value: SQLOutputValue): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error(t('资料库文件结构损坏。'));
  return value;
}

/** 只在确定的映射字段上替换来源，不递归改写原始卡片、模板和外部系统的数字标识。 */
export function remapSource(raw: string, keys: SourceMap, kind: 'node' | 'review' | 'source'): string {
  if (!keys.size) return raw;
  let value: Envelope;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return raw;
  const parts =
    kind === 'node'
      ? [value.anki, value.markdownImport]
      : kind === 'source'
        ? [value.report]
        : value.anki && typeof value.anki === 'object'
          ? [value]
          : [];
  let changed = false;
  for (const part of parts) {
    if (!part || typeof part.sourceKey !== 'string') continue;
    const mapped = keys.get(part.sourceKey);
    if (mapped) {
      part.sourceKey = mapped;
      changed = true;
    }
  }
  return changed ? JSON.stringify(value) : raw;
}

/** 按批查匹配项，不为每张卡单独查询目标，也不保留整张外链表。 */
export function sourceAliases(target: Repository, source: DatabaseSync): SourceMap {
  const parts: string[] = [];
  const exists = source.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?");
  if (exists.get('anki_sources')) parts.push('SELECT source_key AS system,NULL AS external_id FROM anki_sources');
  if (exists.get('external_links')) parts.push('SELECT system,external_id FROM external_links');
  const keys = new Map<string, string>();
  if (!parts.length) return keys;
  const conflicts = target.query(`WITH batch(k,v) AS (SELECT value->>0,value->>1 FROM json_each(?))
    SELECT DISTINCT k FROM batch WHERE EXISTS(SELECT 1 FROM anki_sources WHERE source_key=k)
      OR (v IS NULL AND EXISTS(SELECT 1 FROM external_links WHERE system=k))
      OR EXISTS(SELECT 1 FROM external_links WHERE system=k AND external_id=v)`);
  const batch: Array<[string, SQLOutputValue]> = [];
  function flush() {
    for (const r of conflicts.iterate(JSON.stringify(batch))) {
      const key = validKey(r.k);
      if (!keys.has(key)) keys.set(key, key + ':' + randomUUID());
    }
    batch.length = 0;
  }
  for (const row of source.prepare(parts.join(' UNION ALL ')).iterate()) {
    const key = validKey(row.system);
    if (!keys.has(key)) batch.push([key, row.external_id]);
    if (batch.length === 128) flush();
  }
  if (batch.length) flush();
  return keys;
}

export function transferExternal(
  target: Repository,
  source: DatabaseSync,
  history: DatabaseSync,
  scope: TransferNodes,
  aliases: SourceMap,
): void {
  const selected = 'selectedIds' in scope;
  const args = selected ? [scope.selectedIds] : [];
  const filter = selected ? ' WHERE node_id IN (SELECT value FROM json_each(?))' : '';
  const exists = source.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?");
  if (exists.get('anki_sources')) {
    const write = target.query('INSERT INTO anki_sources(source_key,imported_at,details) VALUES(?,?,?)');
    const sql = selected ? selectedAnkiSources : 'SELECT source_key,imported_at,details FROM anki_sources';
    for (const r of source.prepare(sql).iterate(...args)) {
      const k = validKey(r.source_key);
      write.run(aliases.get(k) ?? k, r.imported_at, remapSource(String(r.details), aliases, 'source'));
    }
  }
  if (exists.get('external_links')) {
    const write = target.query('INSERT INTO external_links(node_id,system,external_id,details) VALUES(?,?,?,?)');
    for (const r of source
      .prepare('SELECT node_id,system,external_id,details FROM external_links' + filter)
      .iterate(...args)) {
      const node = mappedNode(scope, r.node_id);
      if (!node) continue;
      const k = validKey(r.system);
      write.run(node, aliases.get(k) ?? k, r.external_id, r.details);
    }
  }
  if (
    !selected &&
    !history.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='anki_review_log'").get()
  )
    return;
  const checkKeys = exists.get('anki_sources')
    ? source.prepare(`SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
        SELECT 1 FROM anki_sources a WHERE a.source_key=j.value) LIMIT 1`)
    : undefined;
  const keys = new Set<string>();
  function verify() {
    if (!checkKeys || checkKeys.get(JSON.stringify([...keys]))) throw Error(t('资料库完整性校验失败。'));
    keys.clear();
  }
  const write = target.query(`INSERT INTO hist.anki_review_log(source_key,review_id,card_id,node_id,reviewed_at,raw)
    VALUES(?,?,?,?,?,?)`);
  const sql =
    'SELECT source_key,review_id,card_id,node_id,reviewed_at,raw FROM ' +
    (selected ? 'hist.' : '') +
    'anki_review_log' +
    filter;
  for (const r of history.prepare(sql).iterate(...args)) {
    const id = mappedNode(scope, r.node_id);
    if (!id && r.node_id !== null) continue;
    const k = validKey(r.source_key);
    keys.add(k);
    if (keys.size === 128) verify();
    write.run(aliases.get(k) ?? k, r.review_id, r.card_id, id ?? null, r.reviewed_at, r.raw);
  }
  if (keys.size) verify();
}
