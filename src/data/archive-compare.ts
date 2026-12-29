/** 实际差异按主键对齐。仅列出数据库可核实的字段和操作，不推断未记录的中间状态。 */
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { ArchiveEvent, ArchiveDifference } from '../core/models';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { t } from '../core/i18n';
import { callRustDomain, getRustCore } from '../core/rust-core';

const groups = [
  [
    'nodes',
    'id',
    'kind title content answer content_objects answer_objects parent_id folder_id source_id position deleted_at updated_at',
  ],
  ['card_relations', 'parent_id child_id kind', '*'],
  ['system_folders', 'id', '*'],
  ['system_cards', 'node_id', '*'],
  ['review_decks', 'id', '*'],
  ['review_cards', 'node_id', '*'],
  ['reading_state', 'node_id', '*'],
  ['assets', 'id', '*'],
  ['node_assets', 'node_id asset_id', '*'],
  ['node_tags', 'node_id tag', '*'],
  ['deck_settings', 'folder_id', '*'],
  ['settings', 'key', 'value'],
  ['review_log', 'event_id', '*'],
  ['reading_log', 'event_id', '*'],
  ['study_operations', 'event_id', '*'],
] as const;

type Row = Record<string, SQLOutputValue>;

function due(raw: SQLOutputValue) {
  if (typeof raw !== 'string') return;
  try {
    const state = JSON.parse(raw);
    const at = state?.dueAt ?? state?.due_at;
    if (typeof at === 'number' || typeof at === 'string') return at;
  } catch {
    // 旧版或非结构化记录仍在原始字段中展示。
  }
}

function operation(row: Row, side: string): ArchiveEvent | undefined {
  if (row[side + 'event_id'] == null) return;
  const at = row[side + 'reviewed_at'];
  const undone = row[side + 'undone_at'];
  return {
    action: String(row[side + 'rating'] ?? row[side + 'action'] ?? row[side + 'kind'] ?? ''),
    at: typeof at === 'number' ? at : null,
    undone: typeof undone === 'number' ? undone : null,
    dueBefore: due(row[side + 'before_state']),
    dueAfter: due(row[side + 'after_state']),
  };
}
interface RawEvent {
  action: string;
  at: number | null;
  undone: number | null;
  dueBefore?: string | number;
  dueAfter?: string | number;
}
interface RowDiff {
  change: 'add' | 'remove' | 'modify';
  key: string;
  now: string;
  then: string;
  relation?: string;
  fields?: { field: string; now: string; then: string }[];
  currentEvent?: ArchiveEvent;
  priorEvent?: ArchiveEvent;
}
interface RawRowDiff extends Omit<RowDiff, 'currentEvent' | 'priorEvent'> {
  currentEvent?: RawEvent | null;
  priorEvent?: RawEvent | null;
}

function normalizeEvent(raw?: RawEvent | null): ArchiveEvent | undefined {
  if (!raw) return undefined;
  return {
    action: raw.action,
    at: typeof raw.at === 'number' ? raw.at : null,
    undone: typeof raw.undone === 'number' ? raw.undone : null,
    dueBefore: raw.dueBefore,
    dueAfter: raw.dueAfter,
  };
}

function normalizeDiff(raw: RawRowDiff): RowDiff {
  return {
    change: raw.change,
    key: raw.key,
    now: raw.now,
    then: raw.then,
    relation: raw.relation,
    fields: raw.fields,
    currentEvent: normalizeEvent(raw.currentEvent),
    priorEvent: normalizeEvent(raw.priorEvent),
  };
}

function bridgeValue(value: SQLOutputValue) {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return String(value);
  return value;
}

function pickSide(row: Row, side: 'a_' | 'b_', columns: string[]) {
  const out: Record<string, string | number | null> = {};
  for (const key of columns) {
    const value = row[side + key];
    if (value !== undefined) out[key] = bridgeValue(value);
  }
  return out;
}

let compareOp: boolean | undefined;

function rustRowDiffs(
  table: string,
  ids: string[],
  compare: string[],
  history: boolean,
  page: Row[],
): RowDiff[] | null {
  if (!getRustCore() || compareOp === false) return null;
  const columns = [...ids, ...compare];
  const input = page.map(row => ({ a: pickSide(row, 'a_', columns), b: pickSide(row, 'b_', columns) }));
  try {
    const out = callRustDomain<{ rows: RawRowDiff[] }>('archiveCompareRows', {
      table,
      ids,
      compare,
      history,
      rows: input,
    });
    compareOp = true;
    if (!Array.isArray(out.rows) || out.rows.length !== page.length) throw Error(t('资料库完整性校验失败。'));
    return out.rows.map(normalizeDiff);
  } catch (error) {
    // 共享 op 尚未登记时回退旧实现；其他校验错误照常抛出。
    if (compareOp === undefined && String(error).includes('未知纯领域操作')) {
      compareOp = false;
      return null;
    }
    throw error;
  }
}

function localDiffRow(table: string, ids: string[], compare: string[], history: boolean, row: Row): RowDiff {
  const first = ids[0];
  const changed = compare.filter(key => row['a_' + key] !== row['b_' + key]);
  const format = (side: 'a_' | 'b_') =>
    row[side + first] == null
      ? '—'
      : changed.map(key => key + ' · ' + String(row[side + key] ?? '—')).join('\n') || '✓';
  const key = ids.map(k => row['a_' + k] ?? row['b_' + k]).join(' / ');
  const change = row['a_' + first] == null ? 'add' : row['b_' + first] == null ? 'remove' : 'modify';
  const fields =
    table === 'nodes' || table === 'assets'
      ? changed.map(field => ({
          field,
          now: String(row['a_' + field] ?? '—'),
          then: String(row['b_' + field] ?? '—'),
        }))
      : undefined;
  return {
    change,
    key,
    now: format('a_'),
    then: format('b_'),
    relation: table === 'card_relations' ? String(row.a_kind ?? row.b_kind) : undefined,
    fields,
    currentEvent: history ? operation(row, 'a_') : undefined,
    priorEvent: history ? operation(row, 'b_') : undefined,
  };
}

function lookup(db: DatabaseSync, side: 'a_' | 'b_') {
  const schema = side === 'a_' ? 'main' : 'prior';
  return function name(id: SQLOutputValue, asset = false) {
    if (typeof id !== 'string') return '';
    const sql = asset ? 'filename FROM ' + schema + '.assets' : 'title FROM ' + schema + '.nodes';
    const value = db.prepare('SELECT ' + sql + ' WHERE id=?').get(id);
    return String(value?.title || value?.filename || id);
  };
}

function displayName(db: DatabaseSync, table: string, row: Row, side: 'a_' | 'b_') {
  const name = lookup(db, side);
  if (table === 'deck_settings') {
    const schema = side === 'a_' ? 'main' : 'prior';
    const id = row[side + 'folder_id'];
    if (typeof id !== 'string') return '';
    if (db.prepare('SELECT 1 FROM ' + schema + ".sqlite_schema WHERE type='table' AND name='review_decks'").get()) {
      const deck = db.prepare('SELECT title FROM ' + schema + '.review_decks WHERE id=?').get(id);
      if (deck?.title) return String(deck.title);
    }
    return name(id);
  }
  if (table === 'nodes') return name(row[side + 'id']);
  if (table === 'assets') return name(row[side + 'id'], true);
  if (table === 'card_relations')
    return [name(row[side + 'parent_id']), name(row[side + 'child_id'])].filter(Boolean).join(' → ');
  return [name(row[side + 'node_id']), name(row[side + 'asset_id'], true), row[side + 'tag'], row[side + 'title']]
    .filter(Boolean)
    .join(' · ');
}

function parameterChanges(currentValue: SQLOutputValue, oldValue: SQLOutputValue) {
  function values(raw: SQLOutputValue): Map<string, unknown> {
    if (raw == null) return new Map();
    try {
      const parsed: unknown = JSON.parse(String(raw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return new Map(Object.entries(parsed));
    } catch {
      // 非结构化旧值按原文对比，不把解析失败当作空设置。
    }
    return new Map([['studySettings', String(raw)]]);
  }
  const live = values(currentValue),
    old = values(oldValue);
  const rows: ArchiveDifference[] = [];
  for (const key of [...new Set([...live.keys(), ...old.keys()])].sort()) {
    const current = live.has(key),
      prior = old.has(key);
    if (current && prior && isDeepStrictEqual(live.get(key), old.get(key))) continue;
    rows.push({
      group: 'settings',
      key,
      currentName: '',
      priorName: '',
      change: !current ? 'add' : !prior ? 'remove' : 'modify',
      now: current ? JSON.stringify(live.get(key)) : '—',
      then: prior ? JSON.stringify(old.get(key)) : '—',
    });
  }
  return rows;
}

function studyDifferences(db: DatabaseSync) {
  const read = (schema: 'main' | 'prior') =>
    db.prepare('SELECT value FROM ' + schema + ".settings WHERE key='studySettings'").get()?.value ?? null;
  return parameterChanges(read('main'), read('prior'));
}

export function compareArchive(live: string, old: string, offset: number, group?: unknown) {
  if (group !== undefined && !groups.some(([table]) => table === group)) throw Error(t('无效请求。'));
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error(t('无效请求。'));
  const db = new DatabaseSync(join(live, 'library.sqlite'), { readOnly: true, timeout: 3000 });
  try {
    db.prepare('ATTACH DATABASE ? AS prior').run(join(old, 'library.sqlite'));
    db.prepare('ATTACH DATABASE ? AS hist').run(join(live, 'history.sqlite'));
    const split = Number(db.prepare('PRAGMA prior.user_version').get()?.user_version) >= 45;
    if (split) db.prepare('ATTACH DATABASE ? AS past').run(join(old, 'history.sqlite'));
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const rows: ArchiveDifference[] = [];
    const counts: Record<string, number> = {};
    let total = 0;
    for (const [table, keys, fields] of groups) {
      const history = ['review_log', 'reading_log', 'study_operations'].includes(table);
      const a = history ? 'hist' : 'main',
        b = history && split ? 'past' : 'prior';
      const columns = (schema: string) =>
        db
          .prepare(`PRAGMA ${schema}.table_info(${table})`)
          .all()
          .map(row => String(row.name));
      const before = columns(b);
      const common = columns(a).filter(key => /^\w+$/.test(key) && before.includes(key));
      const ids = keys.split(' ');
      if (!ids.every(key => common.includes(key))) continue;
      if (table === 'settings') {
        if (!common.includes('value')) continue;
        const settings = studyDifferences(db);
        if (!settings.length) continue;
        counts.settings = settings.length;
        if ((group === undefined || group === table) && rows.length < 30) {
          const first = group === undefined ? Math.max(0, offset - total) : offset;
          rows.push(...settings.slice(first, first + 30 - rows.length));
        }
        total += settings.length;
        continue;
      }
      const compare = common.filter(key => !ids.includes(key) && (fields === '*' || fields.split(' ').includes(key)));
      const on = ids.map(k => 'a."' + k + '"=b."' + k + '"').join(' AND ');
      const diff = compare.map(k => 'a."' + k + '" IS NOT b."' + k + '"');
      const key = ids[0];
      const from = `FROM ${a}.${table} a FULL OUTER JOIN ${b}.${table} b ON ${on}
 WHERE (a."${key}" IS NULL OR b."${key}" IS NULL ${diff.length ? 'OR ' + diff.join(' OR ') : ''})`;
      const n = Number(db.prepare('SELECT count(*) n ' + from).get()?.n);
      if (!n) continue;
      counts[table] = n;
      const start = group === undefined ? total : 0;
      if ((group === undefined || group === table) && start + n > offset && rows.length < 30) {
        const labels = ids.map(k => 'coalesce(a."' + k + '",b."' + k + '")').join(',');
        const select = ['a', 'b']
          .flatMap(s => [...ids, ...compare].map(k => s + '."' + k + '" AS "' + s + '_' + k + '"'))
          .join(',');
        const page: Row[] = [];
        for (const row of db
          .prepare('SELECT ' + select + ' ' + from + ' ORDER BY ' + labels + ' LIMIT ? OFFSET ?')
          .iterate(30 - rows.length, Math.max(0, offset - start)))
          page.push(row as Row);
        const diffs =
          rustRowDiffs(table, ids, compare, history, page) ??
          page.map(row => localDiffRow(table, ids, compare, history, row));
        for (let index = 0; index < page.length; index++) {
          const row = page[index];
          const diff = diffs[index];
          const fields =
            table === 'deck_settings'
              ? parameterChanges(row.a_overrides, row.b_overrides).map(({ key, now, then }) => ({
                  field: key,
                  now,
                  then,
                }))
              : table === 'nodes' || table === 'assets'
                ? diff.fields?.map(item => {
                    if (!['parent_id', 'folder_id', 'source_id'].includes(item.field)) return item;
                    function value(side: 'a_' | 'b_') {
                      const raw = row[side + item.field];
                      if (typeof raw === 'string') {
                        const name = lookup(db, side)(raw);
                        if (name !== raw) return name + ' (' + raw + ')';
                      }
                      return String(raw ?? '—');
                    }
                    return { field: item.field, now: value('a_'), then: value('b_') };
                  })
                : undefined;
          rows.push({
            group: table,
            relation: table === 'card_relations' ? diff.relation : undefined,
            fields,
            currentName: displayName(db, table, row, 'a_'),
            priorName: displayName(db, table, row, 'b_'),
            currentEvent: history ? diff.currentEvent : undefined,
            priorEvent: history ? diff.priorEvent : undefined,
            change: diff.change,
            key: diff.key,
            now: diff.now,
            then: diff.then,
          });
        }
      }
      total += n;
    }
    return { counts, rows, total };
  } finally {
    db.close();
  }
}
