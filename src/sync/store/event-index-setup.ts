/** 仅在本连接安装事件索引的临时表和成对触发器。 */
import { shareReview } from './history-export';

export type DeltaTable = `sync_event_delta_${number}`;
type Installer<SQL extends string> = { readonly db: { readonly exec: (sql: SQL) => void } };

const revisionSql = `
    CREATE TEMP TABLE IF NOT EXISTS sync_event_index_revision(
      history INTEGER NOT NULL,memory INTEGER NOT NULL,retired INTEGER NOT NULL);
    INSERT INTO temp.sync_event_index_revision SELECT 0,0,0
      WHERE NOT EXISTS(SELECT 1 FROM temp.sync_event_index_revision);
  `;
export function installEventIndexRevision(db: Installer<typeof revisionSql>): void {
  db.db.exec(revisionSql);
}

const deltaSql = (delta: DeltaTable) =>
  `
    CREATE TEMP TABLE IF NOT EXISTS ${delta}(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      old_id TEXT,
      new_id TEXT,
      old_session TEXT,
      new_session TEXT);
  ` as const;
export function installEventIndexDelta(db: Installer<ReturnType<typeof deltaSql>>, delta: DeltaTable): void {
  db.db.exec(deltaSql(delta));
}

const indexColumns = {
  review_log: { source: 'history', delta: 'history', columns: ['event_id', 'reviewed_at'] },
  reading_log: { source: 'history', delta: 'history', columns: ['event_id', 'reviewed_at'] },
  study_operations: {
    source: 'history',
    delta: 'study',
    columns: ['event_id', 'session_id', 'reviewed_at', 'rowid'],
  },
  memory_events: { source: 'memory', delta: 'memory', columns: ['event_id'] },
  retired_memory_events: { source: 'retired', delta: 'retired', columns: ['event_id'] },
  sync_discarded_events: { source: 'retired', delta: 'discarded', columns: ['event_id'] },
} as const;

function* triggerStatements(serial: number, delta: DeltaTable) {
  for (const [table, { source, delta: deltaSource, columns }] of Object.entries(indexColumns)) {
    const changed = columns.map(column => `NEW.${column} IS NOT OLD.${column}`).join(' OR ');
    for (const action of ['INSERT', 'DELETE', 'UPDATE'] as const) {
      const condition = action === 'UPDATE' ? `WHEN ${changed}` : '';
      yield `
        CREATE TEMP TRIGGER IF NOT EXISTS index_revision_${table}_${action}
        AFTER ${action} ON ${table} ${condition} BEGIN
          UPDATE sync_event_index_revision SET ${source}=${source}+1;
        END;
      ` as const;

      const sessionColumn = table === 'study_operations';
      const review = table === 'review_log';
      const visibleId = (scope: string) =>
        review ? `CASE WHEN ${shareReview(scope + '.')} THEN ${scope}.event_id END` : `${scope}.event_id`;
      const deltaCondition =
        action === 'UPDATE'
          ? `WHEN ${visibleId('NEW')} IS NOT ${visibleId('OLD')}${sessionColumn ? ' OR NEW.session_id IS NOT OLD.session_id' : ''}`
          : '';
      const values =
        action === 'INSERT'
          ? `NULL,${visibleId('NEW')},NULL,${sessionColumn ? 'NEW.session_id' : 'NULL'}`
          : action === 'DELETE'
            ? `${visibleId('OLD')},NULL,${sessionColumn ? 'OLD.session_id' : 'NULL'},NULL`
            : `${visibleId('OLD')},${visibleId('NEW')},${sessionColumn ? 'OLD.session_id' : 'NULL'},${sessionColumn ? 'NEW.session_id' : 'NULL'}`;

      yield `
        CREATE TEMP TRIGGER IF NOT EXISTS index_delta_${serial}_${table}_${action}
        AFTER ${action} ON ${table} ${deltaCondition} BEGIN
          INSERT INTO ${delta}(source,old_id,new_id,old_session,new_session)
          VALUES('${deltaSource}',${values});
        END;
      ` as const;
    }
  }
}

type TriggerSql = ReturnType<typeof triggerStatements> extends Generator<infer SQL> ? SQL : never;

/** 版本计数与增量采集分别安装，不向安装入口开放普通写入。 */
export function installEventIndexTriggers(db: Installer<TriggerSql>, serial: number, delta: DeltaTable): void {
  for (const statement of triggerStatements(serial, delta)) db.db.exec(statement);
}
