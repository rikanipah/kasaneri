/** 执行现行性能物化表、覆盖索引、触发器与全文检索索引迁移。 */
import { randomUUID } from 'node:crypto';
import { inHistory } from './schema-location';
import type { Repository } from '../database';
import { extractNodeAssetIds } from '../repositories/asset-repo';

const REVIEW_LOG_METRIC_ASSIGN = `
  before_stage=COALESCE(
    CASE WHEN json_valid(before_state) THEN CAST(json_extract(before_state,'$.state') AS INTEGER) END,
    CASE WHEN json_valid(details) THEN CAST(json_extract(details,'$.anki.type') AS INTEGER) END,
    0
  ),
  last_interval=CASE
    WHEN json_valid(details) AND json_extract(details,'$.anki.lastIvl') IS NOT NULL THEN
      CASE WHEN CAST(json_extract(details,'$.anki.lastIvl') AS REAL)<0
        THEN -CAST(json_extract(details,'$.anki.lastIvl') AS REAL)/86400.0
        ELSE CAST(json_extract(details,'$.anki.lastIvl') AS REAL) END
    WHEN json_valid(before_state) THEN
      CAST(COALESCE(json_extract(before_state,'$.finalIntervalDays'),json_extract(before_state,'$.scheduledDays'),0) AS REAL)
    ELSE 0 END,
  duration_ms=CASE WHEN json_valid(details) THEN
    CAST(COALESCE(json_extract(details,'$.durationMs'),json_extract(details,'$.anki.time'),0) AS INTEGER)
    ELSE 0 END`;

export function migratePerformanceLayer(repository: Repository, version: number): void {
  const reviewLog = inHistory(repository, 'review_log'),
    readingLog = inHistory(repository, 'reading_log'),
    studyOperations = inHistory(repository, 'study_operations');
  if (version < 40)
    repository.transaction(() => {
      repository.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_nodes_tree_light
        ON nodes(parent_id,position,id,folder_id,kind,priority,source_id,title)
        WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_nodes_study_counts
        ON nodes(folder_id,kind,study_ready,push_ready,id)
        WHERE deleted_at IS NULL AND kind<>'folder';
      CREATE INDEX IF NOT EXISTS idx_review_cards_queue
        ON review_cards(enabled,stage,due_at,buried_until,day_learning,review_deck_id,node_id)
        WHERE enabled=1;
      CREATE INDEX IF NOT EXISTS idx_reading_state_counts
        ON reading_state(node_id,enabled,due_at,buried_until);
    `);
      const revCols = new Set(
        repository
          .query('PRAGMA table_info(review_log)')
          .all()
          .map(row => String(row.name)),
      );
      if (!revCols.has('before_stage'))
        repository.db.exec('ALTER TABLE review_log ADD COLUMN before_stage INTEGER NOT NULL DEFAULT 0');
      if (!revCols.has('last_interval'))
        repository.db.exec('ALTER TABLE review_log ADD COLUMN last_interval REAL NOT NULL DEFAULT 0');
      if (!revCols.has('duration_ms'))
        repository.db.exec('ALTER TABLE review_log ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0');
      repository.db.exec(`
      UPDATE review_log SET ${REVIEW_LOG_METRIC_ASSIGN};
      DROP TRIGGER IF EXISTS review_log_metrics_insert;
      CREATE TRIGGER review_log_metrics_insert AFTER INSERT ON review_log BEGIN
        UPDATE review_log SET ${REVIEW_LOG_METRIC_ASSIGN} WHERE event_id=NEW.event_id;
      END;
      ${reviewLog ? '' : 'CREATE INDEX IF NOT EXISTS idx_review_log_stats ON review_log(reviewed_at,node_id,rating,before_stage,last_interval,duration_ms) WHERE undone_at IS NULL;'}
      ${readingLog ? '' : 'CREATE INDEX IF NOT EXISTS idx_reading_log_stats ON reading_log(reviewed_at,node_id,action) WHERE undone_at IS NULL;'}
      CREATE TABLE IF NOT EXISTS node_assets(
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL,
        PRIMARY KEY(node_id,asset_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_node_assets_asset ON node_assets(asset_id);
      CREATE INDEX IF NOT EXISTS idx_assets_size_name ON assets(size DESC,filename);
    `);
      const insNodeAsset = repository.query('INSERT OR IGNORE INTO node_assets(node_id,asset_id) VALUES(?,?)');
      for (const row of repository
        .query(`SELECT id,content,answer,content_objects,answer_objects FROM nodes
      WHERE content LIKE '%[[asset:%' OR answer LIKE '%[[asset:%' OR content_objects<>'[]' OR answer_objects<>'[]'`)
        .iterate() as Iterable<{
        id: string;
        content: string;
        answer: string;
        content_objects: string;
        answer_objects: string;
      }>) {
        for (const assetId of extractNodeAssetIds(
          String(row.content || ''),
          String(row.answer || ''),
          String(row.content_objects || '[]'),
          String(row.answer_objects || '[]'),
        )) {
          insNodeAsset.run(String(row.id), assetId);
        }
      }
      if (repository.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_substrings'").get()) {
        repository.db.exec(`
        DROP TRIGGER IF EXISTS nodes_substrings_update;
        CREATE TRIGGER nodes_substrings_update AFTER UPDATE OF title,content,answer ON nodes
        WHEN old.title IS NOT new.title OR old.content IS NOT new.content OR old.answer IS NOT new.answer BEGIN
          INSERT INTO nodes_substrings(nodes_substrings,rowid,title,content,answer,id) VALUES('delete',old.rowid,old.title,old.content,old.answer,old.id);
          INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(new.rowid,new.title,new.content,new.answer,new.id);
        END;
      `);
      }
      repository.db.exec('PRAGMA user_version=40;');
    });

  if (version < 41)
    repository.transaction(() => {
      const rcCols = new Set(
        repository
          .query('PRAGMA table_info(review_cards)')
          .all()
          .map(row => String(row.name)),
      );
      if (!rcCols.has('folder_id')) repository.db.exec('ALTER TABLE review_cards ADD COLUMN folder_id TEXT');
      if (!rcCols.has('node_alive_cloze'))
        repository.db.exec('ALTER TABLE review_cards ADD COLUMN node_alive_cloze INTEGER NOT NULL DEFAULT 0');
      if (!rcCols.has('eligible'))
        repository.db.exec('ALTER TABLE review_cards ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0');

      const rsCols = new Set(
        repository
          .query('PRAGMA table_info(reading_state)')
          .all()
          .map(row => String(row.name)),
      );
      if (!rsCols.has('folder_id')) repository.db.exec('ALTER TABLE reading_state ADD COLUMN folder_id TEXT');
      if (!rsCols.has('eligible'))
        repository.db.exec('ALTER TABLE reading_state ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0');

      repository.db.exec(`
      CREATE TABLE IF NOT EXISTS review_deck_totals(
        review_deck_id TEXT PRIMARY KEY,
        total INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;

      UPDATE review_cards SET
        folder_id=(SELECT folder_id FROM nodes WHERE id=review_cards.node_id),
        node_alive_cloze=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' THEN 1 ELSE 0 END FROM nodes WHERE id=review_cards.node_id),0),
        eligible=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' AND study_ready=1 THEN 1 ELSE 0 END FROM nodes WHERE id=review_cards.node_id),0);

      UPDATE reading_state SET
        folder_id=(SELECT folder_id FROM nodes WHERE id=reading_state.node_id),
        eligible=COALESCE((
          SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND n.push_ready=1
            AND (n.kind<>'cloze' OR COALESCE((SELECT r.enabled FROM review_cards r WHERE r.node_id=n.id),0)=0)
          THEN 1 ELSE 0 END FROM nodes n WHERE n.id=reading_state.node_id
        ),0);

      DELETE FROM review_deck_totals;
      INSERT INTO review_deck_totals(review_deck_id,total)
        SELECT review_deck_id,COUNT(*) FROM review_cards WHERE node_alive_cloze=1 GROUP BY review_deck_id;

      DROP TRIGGER IF EXISTS review_cards_denorm_insert;
      DROP TRIGGER IF EXISTS review_cards_denorm_enabled;
      DROP TRIGGER IF EXISTS review_cards_denorm_deck;
      DROP TRIGGER IF EXISTS review_cards_denorm_delete;
      DROP TRIGGER IF EXISTS reading_state_denorm_insert;
      DROP TRIGGER IF EXISTS nodes_study_denorm_update;

      CREATE TRIGGER review_cards_denorm_insert AFTER INSERT ON review_cards BEGIN
        UPDATE review_cards SET
          folder_id=(SELECT folder_id FROM nodes WHERE id=NEW.node_id),
          node_alive_cloze=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' THEN 1 ELSE 0 END FROM nodes WHERE id=NEW.node_id),0),
          eligible=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' AND study_ready=1 THEN 1 ELSE 0 END FROM nodes WHERE id=NEW.node_id),0)
        WHERE node_id=NEW.node_id;
        UPDATE reading_state SET
          eligible=COALESCE((SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND n.push_ready=1 AND (n.kind<>'cloze' OR NEW.enabled=0) THEN 1 ELSE 0 END FROM nodes n WHERE n.id=NEW.node_id),0)
        WHERE node_id=NEW.node_id;
      END;

      CREATE TRIGGER review_cards_denorm_enabled AFTER UPDATE OF enabled ON review_cards
      WHEN OLD.enabled IS NOT NEW.enabled BEGIN
        UPDATE reading_state SET
          eligible=COALESCE((SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND n.push_ready=1 AND (n.kind<>'cloze' OR NEW.enabled=0) THEN 1 ELSE 0 END FROM nodes n WHERE n.id=NEW.node_id),0)
        WHERE node_id=NEW.node_id;
      END;

      CREATE TRIGGER review_cards_denorm_deck AFTER UPDATE OF review_deck_id,node_alive_cloze ON review_cards
      WHEN OLD.review_deck_id IS NOT NEW.review_deck_id OR OLD.node_alive_cloze IS NOT NEW.node_alive_cloze BEGIN
        UPDATE review_deck_totals SET total=total-1
          WHERE review_deck_id=OLD.review_deck_id AND OLD.node_alive_cloze=1;
        INSERT INTO review_deck_totals(review_deck_id,total)
          SELECT NEW.review_deck_id,1 WHERE NEW.node_alive_cloze=1
          ON CONFLICT(review_deck_id) DO UPDATE SET total=total+1;
      END;

      CREATE TRIGGER review_cards_denorm_delete AFTER DELETE ON review_cards BEGIN
        UPDATE review_deck_totals SET total=total-1
          WHERE review_deck_id=OLD.review_deck_id AND OLD.node_alive_cloze=1;
        UPDATE reading_state SET
          eligible=COALESCE((SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND n.push_ready=1 THEN 1 ELSE 0 END FROM nodes n WHERE n.id=OLD.node_id),0)
        WHERE node_id=OLD.node_id;
      END;

      CREATE TRIGGER reading_state_denorm_insert AFTER INSERT ON reading_state BEGIN
        UPDATE reading_state SET
          folder_id=(SELECT folder_id FROM nodes WHERE id=NEW.node_id),
          eligible=COALESCE((
            SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND n.push_ready=1
              AND (n.kind<>'cloze' OR COALESCE((SELECT r.enabled FROM review_cards r WHERE r.node_id=n.id),0)=0)
            THEN 1 ELSE 0 END FROM nodes n WHERE n.id=NEW.node_id
          ),0)
        WHERE node_id=NEW.node_id;
      END;

      CREATE TRIGGER nodes_study_denorm_update AFTER UPDATE OF folder_id,kind,deleted_at,study_ready,push_ready ON nodes
      WHEN OLD.folder_id IS NOT NEW.folder_id OR OLD.kind IS NOT NEW.kind OR OLD.deleted_at IS NOT NEW.deleted_at
        OR OLD.study_ready IS NOT NEW.study_ready OR OLD.push_ready IS NOT NEW.push_ready BEGIN
        UPDATE review_cards SET
          folder_id=NEW.folder_id,
          node_alive_cloze=CASE WHEN NEW.deleted_at IS NULL AND NEW.kind='cloze' THEN 1 ELSE 0 END,
          eligible=CASE WHEN NEW.deleted_at IS NULL AND NEW.kind='cloze' AND NEW.study_ready=1 THEN 1 ELSE 0 END
        WHERE node_id=NEW.id;
        UPDATE reading_state SET
          folder_id=NEW.folder_id,
          eligible=CASE WHEN NEW.deleted_at IS NULL AND NEW.kind<>'folder' AND NEW.push_ready=1
            AND (NEW.kind<>'cloze' OR COALESCE((SELECT r.enabled FROM review_cards r WHERE r.node_id=NEW.id),0)=0)
          THEN 1 ELSE 0 END
        WHERE node_id=NEW.id;
      END;

      DROP INDEX IF EXISTS idx_review_cards_queue;
      DROP INDEX IF EXISTS idx_reading_state_counts;

      CREATE INDEX IF NOT EXISTS idx_review_cards_due_cover
        ON review_cards(due_at,stage,day_learning,buried_until,folder_id,review_deck_id,node_id)
        WHERE enabled=1 AND eligible=1;
      CREATE INDEX IF NOT EXISTS idx_review_cards_stage_stream
        ON review_cards(stage,due_at,node_id,review_deck_id,day_learning,buried_until,scheduled_days,difficulty,last_review_at)
        WHERE enabled=1 AND eligible=1;
      CREATE INDEX IF NOT EXISTS idx_reading_state_due_cover
        ON reading_state(due_at,buried_until,folder_id,interval_ms,node_id)
        WHERE enabled=1 AND eligible=1;
      CREATE INDEX IF NOT EXISTS idx_nodes_abs_priority
        ON nodes(id) WHERE priority=0 AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_nodes_deleted_id
        ON nodes(id) WHERE deleted_at IS NOT NULL;

      CREATE TABLE IF NOT EXISTS review_log_node_rollup(
        node_id TEXT NOT NULL,
        bucket INTEGER NOT NULL,
        rating INTEGER NOT NULL,
        stage INTEGER NOT NULL,
        ivl_band INTEGER NOT NULL,
        cnt INTEGER NOT NULL DEFAULT 0,
        dur_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(node_id,bucket,rating,stage,ivl_band)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS review_log_global_rollup(
        bucket INTEGER NOT NULL,
        rating INTEGER NOT NULL,
        stage INTEGER NOT NULL,
        ivl_band INTEGER NOT NULL,
        cnt INTEGER NOT NULL DEFAULT 0,
        dur_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(bucket,rating,stage,ivl_band)
      ) WITHOUT ROWID;

      DELETE FROM review_log_node_rollup;
      DELETE FROM review_log_global_rollup;

      INSERT INTO review_log_node_rollup(node_id,bucket,rating,stage,ivl_band,cnt,dur_ms)
        SELECT node_id,CAST(reviewed_at/900000 AS INTEGER),rating,COALESCE(before_stage,0),
          CASE WHEN COALESCE(last_interval,0)>=21 THEN 2 WHEN COALESCE(last_interval,0)>=1 THEN 1 ELSE 0 END,
          COUNT(*),SUM(MIN(MAX(COALESCE(duration_ms,0),0),3600000))
        FROM review_log WHERE undone_at IS NULL
        GROUP BY node_id,CAST(reviewed_at/900000 AS INTEGER),rating,COALESCE(before_stage,0),
          CASE WHEN COALESCE(last_interval,0)>=21 THEN 2 WHEN COALESCE(last_interval,0)>=1 THEN 1 ELSE 0 END;

      INSERT INTO review_log_global_rollup(bucket,rating,stage,ivl_band,cnt,dur_ms)
        SELECT bucket,rating,stage,ivl_band,SUM(cnt),SUM(dur_ms)
        FROM review_log_node_rollup
        GROUP BY bucket,rating,stage,ivl_band;

      DROP TRIGGER IF EXISTS review_log_metrics_insert;
      DROP TRIGGER IF EXISTS review_log_rollup_undo;
      DROP TRIGGER IF EXISTS review_log_rollup_delete;

      CREATE TRIGGER review_log_metrics_insert AFTER INSERT ON review_log BEGIN
        UPDATE review_log SET ${REVIEW_LOG_METRIC_ASSIGN} WHERE event_id=NEW.event_id;
        INSERT INTO review_log_node_rollup(node_id,bucket,rating,stage,ivl_band,cnt,dur_ms)
          SELECT l.node_id,CAST(l.reviewed_at/900000 AS INTEGER),l.rating,COALESCE(l.before_stage,0),
            CASE WHEN COALESCE(l.last_interval,0)>=21 THEN 2 WHEN COALESCE(l.last_interval,0)>=1 THEN 1 ELSE 0 END,
            1,MIN(MAX(COALESCE(l.duration_ms,0),0),3600000)
          FROM review_log l WHERE l.event_id=NEW.event_id AND l.undone_at IS NULL
          ON CONFLICT(node_id,bucket,rating,stage,ivl_band) DO UPDATE SET
            cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
        INSERT INTO review_log_global_rollup(bucket,rating,stage,ivl_band,cnt,dur_ms)
          SELECT CAST(l.reviewed_at/900000 AS INTEGER),l.rating,COALESCE(l.before_stage,0),
            CASE WHEN COALESCE(l.last_interval,0)>=21 THEN 2 WHEN COALESCE(l.last_interval,0)>=1 THEN 1 ELSE 0 END,
            1,MIN(MAX(COALESCE(l.duration_ms,0),0),3600000)
          FROM review_log l WHERE l.event_id=NEW.event_id AND l.undone_at IS NULL
          ON CONFLICT(bucket,rating,stage,ivl_band) DO UPDATE SET
            cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
      END;

      CREATE TRIGGER review_log_rollup_undo AFTER UPDATE OF undone_at ON review_log
      WHEN (OLD.undone_at IS NULL)<>(NEW.undone_at IS NULL) BEGIN
        INSERT INTO review_log_node_rollup(node_id,bucket,rating,stage,ivl_band,cnt,dur_ms)
          VALUES(
            NEW.node_id,CAST(NEW.reviewed_at/900000 AS INTEGER),NEW.rating,COALESCE(NEW.before_stage,0),
            CASE WHEN COALESCE(NEW.last_interval,0)>=21 THEN 2 WHEN COALESCE(NEW.last_interval,0)>=1 THEN 1 ELSE 0 END,
            CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END,
            (CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END)*MIN(MAX(COALESCE(NEW.duration_ms,0),0),3600000)
          )
          ON CONFLICT(node_id,bucket,rating,stage,ivl_band) DO UPDATE SET
            cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
        INSERT INTO review_log_global_rollup(bucket,rating,stage,ivl_band,cnt,dur_ms)
          VALUES(
            CAST(NEW.reviewed_at/900000 AS INTEGER),NEW.rating,COALESCE(NEW.before_stage,0),
            CASE WHEN COALESCE(NEW.last_interval,0)>=21 THEN 2 WHEN COALESCE(NEW.last_interval,0)>=1 THEN 1 ELSE 0 END,
            CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END,
            (CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END)*MIN(MAX(COALESCE(NEW.duration_ms,0),0),3600000)
          )
          ON CONFLICT(bucket,rating,stage,ivl_band) DO UPDATE SET
            cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
      END;

      CREATE TRIGGER review_log_rollup_delete AFTER DELETE ON review_log
      WHEN OLD.undone_at IS NULL BEGIN
        UPDATE review_log_node_rollup
          SET cnt=cnt-1,dur_ms=dur_ms-MIN(MAX(COALESCE(OLD.duration_ms,0),0),3600000)
          WHERE node_id=OLD.node_id AND bucket=CAST(OLD.reviewed_at/900000 AS INTEGER)
            AND rating=OLD.rating AND stage=COALESCE(OLD.before_stage,0)
            AND ivl_band=(CASE WHEN COALESCE(OLD.last_interval,0)>=21 THEN 2 WHEN COALESCE(OLD.last_interval,0)>=1 THEN 1 ELSE 0 END);
        UPDATE review_log_global_rollup
          SET cnt=cnt-1,dur_ms=dur_ms-MIN(MAX(COALESCE(OLD.duration_ms,0),0),3600000)
          WHERE bucket=CAST(OLD.reviewed_at/900000 AS INTEGER)
            AND rating=OLD.rating AND stage=COALESCE(OLD.before_stage,0)
            AND ivl_band=(CASE WHEN COALESCE(OLD.last_interval,0)>=21 THEN 2 WHEN COALESCE(OLD.last_interval,0)>=1 THEN 1 ELSE 0 END);
      END;

      CREATE TABLE IF NOT EXISTS fts_unindexed(
        node_id TEXT PRIMARY KEY
      ) WITHOUT ROWID;

      DROP TRIGGER IF EXISTS nodes_substrings_insert;
      DROP TRIGGER IF EXISTS nodes_substrings_insert_fast;
      DROP TRIGGER IF EXISTS nodes_substrings_insert_defer;
      DROP TRIGGER IF EXISTS nodes_substrings_update;
      DROP TRIGGER IF EXISTS nodes_substrings_delete;
      DROP TABLE IF EXISTS nodes_substrings;

      CREATE VIRTUAL TABLE nodes_substrings USING fts5(
        title,content,answer,id,
        content='nodes',content_rowid='rowid',tokenize='trigram'
      );

      DELETE FROM fts_unindexed;
      INSERT INTO nodes_substrings(rowid,title,content,answer,id)
        SELECT rowid,title,content,answer,id FROM nodes
        WHERE length(COALESCE(content,''))+length(COALESCE(answer,''))<=1000000;
      INSERT OR IGNORE INTO fts_unindexed(node_id)
        SELECT id FROM nodes
        WHERE length(COALESCE(content,''))+length(COALESCE(answer,''))>1000000;

      CREATE TRIGGER nodes_substrings_insert_fast AFTER INSERT ON nodes
      WHEN length(COALESCE(new.content,''))+length(COALESCE(new.answer,''))<=1000000 BEGIN
        INSERT INTO nodes_substrings(rowid,title,content,answer,id)
          VALUES(new.rowid,new.title,new.content,new.answer,new.id);
      END;
      CREATE TRIGGER nodes_substrings_insert_defer AFTER INSERT ON nodes
      WHEN length(COALESCE(new.content,''))+length(COALESCE(new.answer,''))>1000000 BEGIN
        INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(new.id);
      END;
      CREATE TRIGGER nodes_substrings_update AFTER UPDATE OF title,content,answer ON nodes
      WHEN old.title IS NOT new.title OR old.content IS NOT new.content OR old.answer IS NOT new.answer BEGIN
        INSERT INTO nodes_substrings(nodes_substrings,rowid,title,content,answer,id)
          SELECT 'delete',old.rowid,old.title,old.content,old.answer,old.id
          WHERE NOT EXISTS(SELECT 1 FROM fts_unindexed WHERE node_id=old.id);
        DELETE FROM fts_unindexed
          WHERE node_id=new.id AND length(COALESCE(new.content,''))+length(COALESCE(new.answer,''))<=1000000;
        INSERT INTO nodes_substrings(rowid,title,content,answer,id)
          SELECT new.rowid,new.title,new.content,new.answer,new.id
          WHERE length(COALESCE(new.content,''))+length(COALESCE(new.answer,''))<=1000000;
        INSERT OR IGNORE INTO fts_unindexed(node_id)
          SELECT new.id
          WHERE length(COALESCE(new.content,''))+length(COALESCE(new.answer,''))>1000000;
      END;
      CREATE TRIGGER nodes_substrings_delete AFTER DELETE ON nodes BEGIN
        INSERT INTO nodes_substrings(nodes_substrings,rowid,title,content,answer,id)
          SELECT 'delete',old.rowid,old.title,old.content,old.answer,old.id
          WHERE NOT EXISTS(SELECT 1 FROM fts_unindexed WHERE node_id=old.id);
        DELETE FROM fts_unindexed WHERE node_id=old.id;
      END;

      CREATE TABLE IF NOT EXISTS asset_ref_counts(
        asset_id TEXT PRIMARY KEY,
        ref_count INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS asset_totals(
        id INTEGER PRIMARY KEY CHECK(id=1),
        total_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        ref_count INTEGER NOT NULL DEFAULT 0,
        ref_bytes INTEGER NOT NULL DEFAULT 0
      );

      DELETE FROM asset_ref_counts;
      INSERT INTO asset_ref_counts(asset_id,ref_count)
        SELECT asset_id,COUNT(*) FROM node_assets GROUP BY asset_id;

      DELETE FROM asset_totals;
      INSERT INTO asset_totals(id,total_count,total_bytes,ref_count,ref_bytes)
        SELECT 1,
          (SELECT COUNT(*) FROM assets),
          (SELECT COALESCE(SUM(size),0) FROM assets),
          (SELECT COUNT(*) FROM assets a JOIN asset_ref_counts r ON r.asset_id=a.id WHERE r.ref_count>0),
          (SELECT COALESCE(SUM(a.size),0) FROM assets a JOIN asset_ref_counts r ON r.asset_id=a.id WHERE r.ref_count>0);

      DROP TRIGGER IF EXISTS assets_totals_insert;
      DROP TRIGGER IF EXISTS assets_totals_delete;
      DROP TRIGGER IF EXISTS assets_totals_update;
      DROP TRIGGER IF EXISTS node_assets_ref_insert;
      DROP TRIGGER IF EXISTS node_assets_ref_delete;

      CREATE TRIGGER assets_totals_insert AFTER INSERT ON assets BEGIN
        UPDATE asset_totals SET
          total_count=total_count+1,
          total_bytes=total_bytes+NEW.size,
          ref_count=ref_count+CASE WHEN EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=NEW.id AND ref_count>0) THEN 1 ELSE 0 END,
          ref_bytes=ref_bytes+CASE WHEN EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=NEW.id AND ref_count>0) THEN NEW.size ELSE 0 END
        WHERE id=1;
      END;

      CREATE TRIGGER assets_totals_delete AFTER DELETE ON assets BEGIN
        UPDATE asset_totals SET
          total_count=total_count-1,
          total_bytes=total_bytes-OLD.size,
          ref_count=ref_count-CASE WHEN EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=OLD.id AND ref_count>0) THEN 1 ELSE 0 END,
          ref_bytes=ref_bytes-CASE WHEN EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=OLD.id AND ref_count>0) THEN OLD.size ELSE 0 END
        WHERE id=1;
      END;

      CREATE TRIGGER assets_totals_update AFTER UPDATE OF size ON assets WHEN OLD.size<>NEW.size BEGIN
        UPDATE asset_totals SET
          total_bytes=total_bytes+(NEW.size-OLD.size),
          ref_bytes=ref_bytes+CASE WHEN EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=NEW.id AND ref_count>0) THEN (NEW.size-OLD.size) ELSE 0 END
        WHERE id=1;
      END;

      CREATE TRIGGER node_assets_ref_insert AFTER INSERT ON node_assets BEGIN
        UPDATE asset_totals SET
          ref_count=ref_count+1,
          ref_bytes=ref_bytes+COALESCE((SELECT size FROM assets WHERE id=NEW.asset_id),0)
        WHERE id=1
          AND NOT EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=NEW.asset_id AND ref_count>0)
          AND EXISTS(SELECT 1 FROM assets WHERE id=NEW.asset_id);
        INSERT INTO asset_ref_counts(asset_id,ref_count) VALUES(NEW.asset_id,1)
          ON CONFLICT(asset_id) DO UPDATE SET ref_count=ref_count+1;
      END;

      CREATE TRIGGER node_assets_ref_delete AFTER DELETE ON node_assets BEGIN
        UPDATE asset_ref_counts SET ref_count=ref_count-1 WHERE asset_id=OLD.asset_id;
        DELETE FROM asset_ref_counts WHERE asset_id=OLD.asset_id AND ref_count<=0;
        UPDATE asset_totals SET
          ref_count=ref_count-1,
          ref_bytes=ref_bytes-COALESCE((SELECT size FROM assets WHERE id=OLD.asset_id),0)
        WHERE id=1
          AND NOT EXISTS(SELECT 1 FROM asset_ref_counts WHERE asset_id=OLD.asset_id AND ref_count>0)
          AND EXISTS(SELECT 1 FROM assets WHERE id=OLD.asset_id);
      END;

      PRAGMA user_version=41;
    `);
    });

  if (version < 42)
    repository.transaction(() => {
      repository.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_nodes_source_anchor_cover
        ON nodes(source_id,kind,id,anchor)
        WHERE deleted_at IS NULL AND anchor IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_node_tags_tag_node
        ON node_tags(tag,node_id);
      PRAGMA user_version=42;
    `);
    });

  if (version < 43)
    repository.transaction(() => {
      repository.db.exec(`
      CREATE TABLE IF NOT EXISTS node_kind_totals(
        folder_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(folder_id,kind)
      ) WITHOUT ROWID;

      DELETE FROM node_kind_totals;
      INSERT INTO node_kind_totals(folder_id,kind,total)
        SELECT COALESCE(folder_id,''),kind,COUNT(*) FROM nodes
        WHERE deleted_at IS NULL AND kind<>'folder'
        GROUP BY COALESCE(folder_id,''),kind;

      DROP TRIGGER IF EXISTS node_kind_totals_insert;
      DROP TRIGGER IF EXISTS node_kind_totals_delete;
      DROP TRIGGER IF EXISTS node_kind_totals_update;

      CREATE TRIGGER node_kind_totals_insert AFTER INSERT ON nodes
      WHEN NEW.deleted_at IS NULL AND NEW.kind<>'folder' BEGIN
        INSERT INTO node_kind_totals(folder_id,kind,total) VALUES(COALESCE(NEW.folder_id,''),NEW.kind,1)
        ON CONFLICT(folder_id,kind) DO UPDATE SET total=total+1;
      END;

      CREATE TRIGGER node_kind_totals_delete AFTER DELETE ON nodes
      WHEN OLD.deleted_at IS NULL AND OLD.kind<>'folder' BEGIN
        UPDATE node_kind_totals SET total=total-1
        WHERE folder_id=COALESCE(OLD.folder_id,'') AND kind=OLD.kind;
      END;

      CREATE TRIGGER node_kind_totals_update AFTER UPDATE OF folder_id,kind,deleted_at ON nodes
      WHEN OLD.deleted_at IS NOT NEW.deleted_at OR OLD.folder_id IS NOT NEW.folder_id OR OLD.kind IS NOT NEW.kind BEGIN
        UPDATE node_kind_totals SET total=total-1
        WHERE OLD.deleted_at IS NULL AND OLD.kind<>'folder'
          AND folder_id=COALESCE(OLD.folder_id,'') AND kind=OLD.kind;
        INSERT INTO node_kind_totals(folder_id,kind,total)
          SELECT COALESCE(NEW.folder_id,''),NEW.kind,1
          WHERE NEW.deleted_at IS NULL AND NEW.kind<>'folder'
          ON CONFLICT(folder_id,kind) DO UPDATE SET total=total+1;
      END;

      PRAGMA user_version=43;
    `);
    });

  if (version < 44)
    repository.transaction(() => {
      repository.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_op_stream(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS sync_op_peer_cursor(
        device_id TEXT NOT NULL,
        index_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(device_id,index_id)
      ) WITHOUT ROWID;

      DROP TRIGGER IF EXISTS sync_op_stream_review;
      DROP TRIGGER IF EXISTS sync_op_stream_reading;
      DROP TRIGGER IF EXISTS sync_op_stream_study;
      DROP TRIGGER IF EXISTS sync_op_stream_memory;
      DROP TRIGGER IF EXISTS sync_op_stream_retired;
      DROP TRIGGER IF EXISTS sync_op_stream_discarded;
    `);
      // 日志表一旦迁入历史库，事件流由仓储写入函数在同一事务内登记，不再建跨库触发器。
      if (!reviewLog)
        repository.db.exec(`CREATE TRIGGER sync_op_stream_review AFTER INSERT ON review_log BEGIN
        INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES('review',NEW.event_id);
      END;`);
      if (!readingLog)
        repository.db.exec(`CREATE TRIGGER sync_op_stream_reading AFTER INSERT ON reading_log BEGIN
        INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES('reading',NEW.event_id);
      END;`);
      if (!studyOperations)
        repository.db.exec(`CREATE TRIGGER sync_op_stream_study AFTER INSERT ON study_operations BEGIN
        INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES('study',NEW.event_id);
      END;`);
      repository.db.exec(`
      CREATE TRIGGER sync_op_stream_memory AFTER INSERT ON memory_events BEGIN
        INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES('memory',NEW.event_id);
      END;
      CREATE TRIGGER sync_op_stream_retired AFTER INSERT ON retired_memory_events BEGIN
        INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES('retired',NEW.event_id);
      END;
      CREATE TRIGGER sync_op_stream_discarded AFTER INSERT ON sync_discarded_events BEGIN
        INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES('retired',NEW.event_id);
      END;
    `);
      repository.db.exec(`
      INSERT OR IGNORE INTO sync_op_stream(kind,event_id)
        SELECT 'review',event_id FROM review_log ORDER BY reviewed_at;
      INSERT OR IGNORE INTO sync_op_stream(kind,event_id)
        SELECT 'reading',event_id FROM reading_log ORDER BY reviewed_at;
      INSERT OR IGNORE INTO sync_op_stream(kind,event_id)
        SELECT 'study',event_id FROM study_operations;
      INSERT OR IGNORE INTO sync_op_stream(kind,event_id)
        SELECT 'memory',event_id FROM memory_events;
      INSERT OR IGNORE INTO sync_op_stream(kind,event_id)
        SELECT 'retired',event_id FROM retired_memory_events;
      INSERT OR IGNORE INTO sync_op_stream(kind,event_id)
        SELECT 'retired',event_id FROM sync_discarded_events;
      PRAGMA user_version=44;
    `);
      if (typeof repository.getSetting('syncOpIndexId') !== 'string')
        repository.setSetting('syncOpIndexId', randomUUID());
    });

  const metaColumns = new Set(
    repository
      .query('PRAGMA table_info(settings_meta)')
      .all()
      .map(row => String(row.name)),
  );
  if (metaColumns.size > 0 && !metaColumns.has('ancestors'))
    repository.db.exec("ALTER TABLE settings_meta ADD COLUMN ancestors TEXT NOT NULL DEFAULT '[]'");

  if (repository.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_fts'").get())
    repository.transaction(() => {
      repository.db.exec(`DROP TRIGGER IF EXISTS nodes_fts_insert;
      DROP TRIGGER IF EXISTS nodes_fts_update;
      DROP TRIGGER IF EXISTS nodes_fts_delete;
      DROP TABLE IF EXISTS nodes_fts;`);
    });
}
