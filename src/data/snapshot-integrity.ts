/** 校验分库快照的必需结构、跨库引用，按主键顺序流式读取附件清单。 */
import { assertHistoryPair } from './history-pair';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';
import { extractNodeAssetIds } from './repositories';

const historyTables = [
  'review_log',
  'reading_log',
  'study_operations',
  'anki_review_log',
  'review_log_node_rollup',
  'review_log_global_rollup',
] as const;
type HistoryTable = (typeof historyTables)[number];
function isHistoryTable(name: string): name is HistoryTable {
  return historyTables.some(table => table === name);
}
type Read<Sql extends string, Method extends 'get' | 'iterate'> = {
  readonly prepare: (sql: Sql) => Pick<ReturnType<DatabaseSync['prepare']>, Method>;
};
const mainTables = [
  'nodes',
  'settings',
  'assets',
  'review_cards',
  'reading_state',
  'card_relations',
  'system_cards',
  'system_folders',
  'review_decks',
  'node_assets',
  'sync_op_stream',
  'sync_op_peer_cursor',
  'node_tags',
  'creation_undo',
  'trash',
  'memory_events',
  'retired_memory_events',
  'deck_settings',
  'card_dependency_overrides',
  'external_links',
  'sync_content_dirty',
  'sync_content_versions',
  'sync_content_local',
  'sync_content_pending',
  'sync_content_peer_seq',
  'sync_content_deleted_schedule',
  'anki_sources',
  'asset_ref_counts',
  'asset_totals',
  'review_deck_totals',
  'node_kind_totals',
  'settings_meta',
  'sync_discarded_events',
  'fts_unindexed',
];

function fail(): never {
  throw Error(t('资料库完整性校验失败。'));
}

type Schema = 'main' | 'hist';
const tableCount = (schema: Schema) =>
  `SELECT COUNT(*) AS n FROM ${schema}.sqlite_schema WHERE type='table' AND name IN (SELECT value FROM json_each(?))` as const;
type TableReader = Read<ReturnType<typeof tableCount>, 'get'>;

type WithWriteLock = <T>(read: () => T) => T;

function requireTables(db: TableReader, schema: Schema, names: readonly string[], withLock?: WithWriteLock): void {
  const encoded = JSON.stringify(names);
  const count = () => db.prepare(tableCount(schema)).get(encoded)?.n;
  // 多库 WAL 提交时主库版本可能先可见。仅缺表时等写入端提交，再核对一次。
  if (count() !== names.length && withLock?.(count) !== names.length) fail();
}

const mainHistory =
  "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name IN (SELECT value FROM json_each(?)) LIMIT 1";
const historyColumns = `SELECT r.event_id,r.node_id,r.reviewed_at,r.rating,r.algorithm_version,r.before_state,r.after_state,
      r.details,r.undone_at,r.before_stage,r.last_interval,r.duration_ms,
      l.event_id,l.node_id,l.reviewed_at,l.action,l.before_state,l.after_state,l.undone_at,
      s.event_id,s.session_id,s.node_id,s.kind,s.reviewed_at,s.before_state,s.after_state,s.undone_at,
      a.source_key,a.review_id,a.card_id,a.node_id,a.reviewed_at,a.raw,
      n.node_id,n.bucket,n.rating,n.stage,n.ivl_band,n.cnt,n.dur_ms,
      g.bucket,g.rating,g.stage,g.ivl_band,g.cnt,g.dur_ms
      FROM hist.review_log r,hist.reading_log l,hist.study_operations s,hist.anki_review_log a,
           hist.review_log_node_rollup n,hist.review_log_global_rollup g LIMIT 0`;

/** 开库只检查目录和列，不扫描历史行；缺失的历史不能像搜索索引那样重建。 */
export function assertHistorySchema(
  db: TableReader & Read<typeof mainHistory, 'get'> & { readonly prepare: (sql: typeof historyColumns) => void },
  withLock?: WithWriteLock,
): void {
  requireTables(db, 'hist', historyTables, withLock);
  if (db.prepare(mainHistory).get(JSON.stringify(historyTables))) fail();
  try {
    db.prepare(historyColumns);
  } catch {
    fail();
  }
}

const overlapSql = `SELECT m.name FROM main.sqlite_schema m JOIN hist.sqlite_schema h ON m.name=h.name
    WHERE m.type='table' AND h.type='table' AND m.name IN (SELECT value FROM json_each(?))`;

type OverlapUnion = `SELECT 1 WHERE EXISTS(SELECT 1 FROM main.${HistoryTable})
        AND EXISTS(SELECT 1 FROM hist.${string})`;
type OverlapCheck = `${OverlapUnion} LIMIT 1`;

/** 分库迁移若中断且两边均有数据，不能直接选一份覆盖另一份。 */
export function assertHistoryMigrationBoundary(
  db: Read<typeof overlapSql, 'iterate'> & Read<OverlapCheck, 'get'>,
): void {
  const overlap = db.prepare(overlapSql);
  let check: OverlapUnion | undefined;
  for (const row of overlap.iterate(JSON.stringify(historyTables))) {
    const name = String(row.name);
    if (!isHistoryTable(name)) continue;
    const clause = `SELECT 1 WHERE EXISTS(SELECT 1 FROM main.${name})
        AND EXISTS(SELECT 1 FROM hist.${name})` as const;
    check = check ? `${check} UNION ALL ${clause}` : clause;
  }
  if (check && db.prepare(`${check} LIMIT 1`).get()) fail();
}

const legacyTables = "SELECT name FROM hist.sqlite_schema WHERE type='table'";

/** 旧版快照只能省略空的历史副库；非空时必须先由开库迁移处理，不能静默丢日志。 */
export function assertEmptyLegacyHistory(
  db: Read<typeof legacyTables, 'iterate'> & Read<`SELECT 1 FROM hist.${HistoryTable} LIMIT 1`, 'get'>,
): void {
  for (const table of db.prepare(legacyTables).iterate()) {
    const name = String(table.name);
    if (!isHistoryTable(name) || db.prepare(`SELECT 1 FROM hist.${name} LIMIT 1`).get()) fail();
  }
}

function verifyHistory(db: DatabaseSync, history: string): void {
  db.prepare('ATTACH DATABASE ? AS hist').run(history);
  assertHistoryPair(db);
  assertHistorySchema(db);
  if (db.prepare('PRAGMA hist.integrity_check(1)').get()?.integrity_check !== 'ok') fail();
  if (db.prepare('PRAGMA hist.foreign_key_check').get()) fail();
  const orphanChecks = historyTables.slice(0, -1).map(
    table =>
      `SELECT 1 FROM hist.${table} h WHERE h.node_id IS NOT NULL AND NOT EXISTS
     (SELECT 1 FROM main.nodes n WHERE n.id=h.node_id)`,
  );
  if (db.prepare(orphanChecks.join(' UNION ALL ') + ' LIMIT 1').get()) fail();
}

const cleanupJobs = `SELECT s.key, s.value FROM settings s
    WHERE s.key GLOB 'assetCleanup:*'
      AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.id=substr(s.key,length('assetCleanup:')+1))`;
const assetReference = 'SELECT 1 FROM node_assets WHERE asset_id=? LIMIT 1';

/** 从旧快照的延后清理记录识别仍需检查的文件；已有的登记始终优先。 */
function* cleanupCandidates(db: Read<typeof cleanupJobs, 'iterate'> & Read<typeof assetReference, 'get'>) {
  const jobs = db.prepare(cleanupJobs);
  const referenced = db.prepare(assetReference);
  for (const row of jobs.iterate()) {
    const job = JSON.parse(String(row.value)) as {
      id: string;
      path: string;
      size: number;
      filename: string;
      mime: string;
      retired?: number;
    };
    if (
      !job ||
      job.retired !== 1 ||
      typeof job.id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(job.id) ||
      row.key !== 'assetCleanup:' + job.id ||
      typeof job.path !== 'string' ||
      typeof job.filename !== 'string' ||
      typeof job.mime !== 'string' ||
      !Number.isSafeInteger(job.size) ||
      job.size < 0
    )
      fail();
    yield {
      id: job.id,
      relativePath: job.path,
      size: job.size,
      filename: job.filename,
      mime: job.mime,
      pending: true,
      required: !!referenced.get(job.id),
    };
  }
}

const assetDocuments = `SELECT content,answer,content_objects,answer_objects FROM nodes
      WHERE instr(content,'[[asset:') OR instr(answer,'[[asset:') OR content_objects<>'[]' OR answer_objects<>'[]'`;

/** 兼容未生成 node_assets 的旧导入。只在有悬挂清理任务时按批复核正文和答案。 */
function* retiredAssets(db: Parameters<typeof cleanupCandidates>[0] & Read<typeof assetDocuments, 'iterate'>) {
  type Item = ReturnType<typeof cleanupCandidates> extends Generator<infer Row> ? Row : never;
  const batch = new Map<string, Item>();
  const markReferences = () => {
    if (![...batch.values()].some(asset => !asset.required)) return;
    const rows = db.prepare(assetDocuments);
    for (const row of rows.iterate()) {
      for (const id of extractNodeAssetIds(
        String(row.content),
        String(row.answer),
        String(row.content_objects),
        String(row.answer_objects),
      )) {
        const asset = batch.get(id);
        if (asset) asset.required = true;
      }
    }
  };
  for (const asset of cleanupCandidates(db)) {
    batch.set(asset.id, asset);
    if (batch.size === 256) {
      markReferences();
      yield* batch.values();
      batch.clear();
    }
  }
  markReferences();
  yield* batch.values();
}

/** 仅处理暂存副本。不得把原库的删除意图带到新库，已删完的文件也不得补出空登记。 */
export async function settleStagedAssets(
  file: string,
  present: (path: string, size: number) => Promise<boolean>,
): Promise<void> {
  const db = new DatabaseSync(file);
  try {
    if (!db.prepare("SELECT 1 FROM settings WHERE key GLOB 'assetCleanup:*' LIMIT 1").get()) return;
    db.exec('BEGIN IMMEDIATE');
    const insert = db.prepare('INSERT INTO assets(id,filename,mime,size,relative_path) VALUES(?,?,?,?,?)');
    for (const asset of retiredAssets(db)) {
      if (await present(asset.relativePath, asset.size))
        insert.run(asset.id, asset.filename, asset.mime, asset.size, asset.relativePath);
      else if (asset.required) fail();
    }
    db.exec("DELETE FROM settings WHERE key GLOB 'assetCleanup:*'; COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

/** 只读检查已备份文件，不在传入的快照上执行升级或自动修复。 */
export function* inspectSnapshotFiles(file: string, history: string, version: number) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    if (version >= 45) {
      requireTables(db, 'main', mainTables);
      try {
        db.prepare(`SELECT n.id,n.parent_id,n.kind,n.title,n.content,n.answer,n.revision,n.folder_id,n.deleted_at,
          s.key,s.value,a.id,a.relative_path,a.size,r.node_id,r.state,r.due_at,l.node_id,l.due_at
          FROM nodes n,settings s,assets a,review_cards r,reading_state l LIMIT 0`);
      } catch {
        fail();
      }
      verifyHistory(db, history);
      yield* retiredAssets(db);
      if (
        db
          .prepare(
            `SELECT 1 FROM node_assets a WHERE NOT EXISTS (SELECT 1 FROM assets x WHERE x.id=a.asset_id)
             AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key='assetCleanup:'||a.asset_id) LIMIT 1`,
          )
          .get()
      )
        fail();
    } else {
      const legacy = ['nodes', 'settings', 'assets'];
      if (version >= 2) legacy.push('review_log', 'review_cards');
      if (version >= 3) legacy.push('reading_log', 'study_operations', 'reading_state');
      if (version >= 5) legacy.push('anki_review_log');
      requireTables(db, 'main', legacy);
      if (existsSync(history)) {
        db.prepare('ATTACH DATABASE ? AS hist').run(history);
        assertEmptyLegacyHistory(db);
      }
      if (db.prepare("SELECT 1 FROM settings WHERE key GLOB 'assetCleanup:*' LIMIT 1").get()) fail();
    }
    if (db.prepare('PRAGMA main.foreign_key_check').get()) fail();
    for (const row of db.prepare('SELECT id,size,relative_path FROM assets ORDER BY id').iterate()) {
      if (
        typeof row.id !== 'string' ||
        typeof row.relative_path !== 'string' ||
        typeof row.size !== 'number' ||
        !Number.isSafeInteger(row.size) ||
        row.size < 0
      )
        fail();
      yield { id: row.id, relativePath: row.relative_path, size: row.size, pending: false, required: true };
    }
  } finally {
    db.close();
  }
}
