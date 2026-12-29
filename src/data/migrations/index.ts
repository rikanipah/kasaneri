/** 按 schema 顺序升级资料库，并拒绝读取未来版本。 */
import { t } from '../../core/i18n';
import { publishConvertedRelations } from './converted-relations';
import { assertLayoutV48 } from './upgrade-v48';
import { BASE_LIBRARY_SCHEMA, LIBRARY_SCHEMA_VERSION } from '../../core/library-schema';
import type { Repository } from '../database';
import { assertHistoryMigrationBoundary, assertHistorySchema } from '../snapshot-integrity';
import { migrateAnkiTrainingContext } from '../transfer';
import { migrateAnki } from './migrate-anki';
import { migrateDecks } from './migrate-decks';
import { migrateFtsSplit } from './migrate-fts-split';
import { migrateDueTotals } from './migrate-due-totals';
import { migrateHistorySplit, repairAnkiMetrics, restoreHistoryToMain } from './migrate-history-split';
import { migrateStudy } from './migrate-study';
export { hasLegacyPriorityLayout, hasAscendingPriorityLayout, migrateNodePriorityV48 } from './migrate-priority-v48';
import { migrateV7ToV39 } from './migrate-v7-v39';
import { migratePerformanceLayer } from './migrate-v40-perf';
import { migrateWorkflow } from './migrate-workflow';

import { installHistoryPair } from '../history-pair';
export function migrateLibrary(repository: Repository): void {
  migrateSchema(repository);
  installHistoryPair(repository.db);
  repairAnkiMetrics(repository);
}
function migrateSchema(repository: Repository) {
  const initialVersion = Number(repository.query('PRAGMA user_version').get()!.user_version);
  if (initialVersion > LIBRARY_SCHEMA_VERSION) throw Error(t('这个资料库来自更新版本，请先更新程序。'));
  if (initialVersion === 48) assertLayoutV48(repository.db);
  if (initialVersion >= 45) assertHistorySchema(repository.db, read => repository.transaction(read));
  const hasFtsTable = Boolean(
    repository.query("SELECT 1 FROM fts.sqlite_master WHERE type='table' AND name='nodes_substrings'").get(),
  );
  const hasMainSubstrings = Boolean(
    repository.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_substrings'").get(),
  );
  const hasLegacyFts = Boolean(
    repository.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_fts'").get(),
  );
  const hasFtsTriggers = Boolean(
    repository.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name LIKE 'nodes_substrings_%'").get(),
  );
  if (initialVersion >= BASE_LIBRARY_SCHEMA && hasFtsTable && !hasMainSubstrings && !hasLegacyFts && !hasFtsTriggers) {
    if (initialVersion === 48) publishConvertedRelations(repository);
    migrateAnkiTrainingContext(repository);
    return;
  }

  repository.transaction(() => {
    const version = Number(repository.query('PRAGMA user_version').get()!.user_version);
    if (version > LIBRARY_SCHEMA_VERSION) throw Error(t('这个资料库来自更新版本，请先更新程序。'));
    if (version < 45) assertHistoryMigrationBoundary(repository.db);
    if (!version) {
      repository.transaction(() => {
        repository.db.exec(`
          CREATE TABLE nodes(
            id TEXT PRIMARY KEY,
            parent_id TEXT REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED,
            source_id TEXT REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED,
            kind TEXT NOT NULL CHECK(kind IN ('folder','topic','material','cloze')),
            title TEXT NOT NULL,
            content TEXT NOT NULL DEFAULT '',
            answer TEXT NOT NULL DEFAULT '',
            anchor TEXT,
            position INTEGER NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            metadata TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
          );
          CREATE INDEX nodes_parent_order ON nodes(parent_id, deleted_at, position, id);
          CREATE INDEX nodes_source ON nodes(source_id, deleted_at);
          CREATE INDEX nodes_position ON nodes(position);
          CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE assets(id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime TEXT NOT NULL,
            size INTEGER NOT NULL, relative_path TEXT NOT NULL);
          CREATE TABLE creation_undo(node_id TEXT PRIMARY KEY REFERENCES nodes(id),
            parent_id TEXT, fingerprint TEXT NOT NULL, anchor TEXT, undone_at TEXT);
          CREATE VIRTUAL TABLE nodes_fts USING fts5(title,content,answer,content='nodes',content_rowid='rowid',tokenize='unicode61');
          CREATE TRIGGER nodes_fts_insert AFTER INSERT ON nodes BEGIN
            INSERT INTO nodes_fts(rowid,title,content,answer) VALUES(new.rowid,new.title,new.content,new.answer);
          END;
          CREATE TRIGGER nodes_fts_update AFTER UPDATE OF title,content,answer ON nodes BEGIN
            INSERT INTO nodes_fts(nodes_fts,rowid,title,content,answer) VALUES('delete',old.rowid,old.title,old.content,old.answer);
            INSERT INTO nodes_fts(rowid,title,content,answer) VALUES(new.rowid,new.title,new.content,new.answer);
          END;
          PRAGMA user_version=1;
        `);
      });
    }
    repository.db.exec('CREATE INDEX IF NOT EXISTS nodes_position ON nodes(position);');
    if (version < 2)
      repository.transaction(() => {
        repository.db.exec(`
        CREATE TABLE review_cards(
          node_id TEXT PRIMARY KEY REFERENCES nodes(id),
          algorithm TEXT NOT NULL, algorithm_version TEXT NOT NULL,
          state TEXT NOT NULL, due_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1,
          revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
        );
        CREATE INDEX review_due ON review_cards(enabled,due_at,node_id);
        CREATE TABLE review_log(
          event_id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id),
          reviewed_at INTEGER NOT NULL, rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 4),
          algorithm_version TEXT NOT NULL, before_state TEXT NOT NULL, after_state TEXT NOT NULL,
          details TEXT NOT NULL DEFAULT '{}', undone_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS review_log_card_time ON review_log(node_id,reviewed_at);
        CREATE TABLE external_links(
          node_id TEXT NOT NULL REFERENCES nodes(id), system TEXT NOT NULL, external_id TEXT NOT NULL,
          details TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(node_id,system), UNIQUE(system,external_id)
        );
        PRAGMA user_version=2;
      `);
      });
    if (version < 3) repository.transaction(() => migrateStudy(repository));
    if (version < 4) repository.transaction(() => migrateDecks(repository));
    if (version < 5) repository.transaction(() => migrateAnki(repository));
    if (version < 6) repository.transaction(() => migrateWorkflow(repository));

    if (version < 44) restoreHistoryToMain(repository);
    migrateV7ToV39(repository, version);
    migratePerformanceLayer(repository, version);
    migrateHistorySplit(repository, version);
    if (version < 45)
      repository.db.exec('DROP TABLE IF EXISTS main.library_generation; DROP TABLE IF EXISTS hist.history_generation');
    migrateFtsSplit(repository, version);
    migrateDueTotals(repository, version);
  });
  if (initialVersion === 48) publishConvertedRelations(repository);
  migrateAnkiTrainingContext(repository);
}

export { migrateTodoAlgorithmV48 } from './migrate-todo-algorithm';
export { migrateRelationsV48, legacyRelationWriter } from './migrate-relations-v48';

export { assertLayoutV48, upgradeV48 } from './upgrade-v48';
