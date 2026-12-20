/** 实际差异按主键对齐。仅列出数据库可核实的字段和操作，不推断未记录的中间状态。 */
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';

const groups = [
  [
    'nodes',
    'id',
    'title content answer content_objects answer_objects parent_id folder_id source_id position deleted_at updated_at',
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

export function compareArchive(live: string, old: string, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error(t('无效请求。'));
  const db = new DatabaseSync(join(live, 'library.sqlite'), { readOnly: true, timeout: 3000 });
  try {
    db.prepare('ATTACH DATABASE ? AS prior').run(join(old, 'library.sqlite'));
    db.prepare('ATTACH DATABASE ? AS hist').run(join(live, 'history.sqlite'));
    const split = Number(db.prepare('PRAGMA prior.user_version').get()?.user_version) >= 45;
    if (split) db.prepare('ATTACH DATABASE ? AS past').run(join(old, 'history.sqlite'));
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const rows: { group: string; key: string; now: string; then: string }[] = [];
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
      const compare = common.filter(key => !ids.includes(key) && (fields === '*' || fields.split(' ').includes(key)));
      const on = ids.map(k => 'a."' + k + '"=b."' + k + '"').join(' AND ');
      const diff = compare.map(k => 'a."' + k + '" IS NOT b."' + k + '"');
      const key = ids[0];
      const filter = table === 'settings' ? " AND coalesce(a.key,b.key)='studySettings'" : '';
      const from = `FROM ${a}.${table} a FULL OUTER JOIN ${b}.${table} b ON ${on}
 WHERE (a."${key}" IS NULL OR b."${key}" IS NULL ${diff.length ? 'OR ' + diff.join(' OR ') : ''})${filter}`;
      const n = Number(db.prepare('SELECT count(*) n ' + from).get()?.n);
      if (!n) continue;
      counts[table] = n;
      if (total + n > offset && rows.length < 30) {
        const labels = ids.map(k => 'coalesce(a."' + k + '",b."' + k + '")').join(',');
        const select = ['a', 'b']
          .flatMap(s => [...ids, ...compare].map(k => s + '."' + k + '" AS "' + s + '_' + k + '"'))
          .join(',');
        for (const row of db
          .prepare('SELECT ' + select + ' ' + from + ' ORDER BY ' + labels + ' LIMIT ? OFFSET ?')
          .iterate(30 - rows.length, Math.max(0, offset - total))) {
          const format = (side: string) =>
            row[side + '_' + key] == null
              ? '—'
              : compare
                  .filter(k => row['a_' + k] !== row['b_' + k])
                  .map(k => k + ' · ' + String(row[side + '_' + k] ?? '—'))
                  .join('\n') || '✓';
          rows.push({
            group: table,
            key: ids.map(k => row['a_' + k] ?? row['b_' + k]).join(' / '),
            now: format('a'),
            then: format('b'),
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
