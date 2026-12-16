/** 按牌组/目录与到期日物化未搁置到期计数，消除大库冷启全表聚合。 */
import type { Repository } from '../../core/model';

const DAY_NEW = 'CASE WHEN NEW.due_at>=0 THEN CAST(NEW.due_at/86400000 AS INTEGER) ELSE -1 END';
const DAY_OLD = 'CASE WHEN OLD.due_at>=0 THEN CAST(OLD.due_at/86400000 AS INTEGER) ELSE -1 END';

export function migrateDueTotals(repository: Repository, version: number): void {
  if (version >= 47) return;
  repository.transaction(() => {
    rebuildDueTotals(repository);
    repository.db.exec('PRAGMA user_version=47');
  });
}

export function rebuildDueTotals(repository: Repository): void {
  repository.transaction(() => {
    repository.db.exec(`
      CREATE TABLE IF NOT EXISTS review_due_day_totals(
        review_deck_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        stage INTEGER NOT NULL,
        day_learning INTEGER NOT NULL,
        due_day INTEGER NOT NULL,
        total INTEGER NOT NULL,
        PRIMARY KEY(review_deck_id, folder_id, stage, day_learning, due_day)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_review_due_day
        ON review_due_day_totals(due_day, review_deck_id, folder_id, stage, day_learning, total);

      CREATE TABLE IF NOT EXISTS reading_due_day_totals(
        folder_id TEXT NOT NULL,
        due_day INTEGER NOT NULL,
        total INTEGER NOT NULL,
        PRIMARY KEY(folder_id, due_day)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_reading_due_day
        ON reading_due_day_totals(due_day, folder_id, total);

      DELETE FROM review_due_day_totals;
      INSERT INTO review_due_day_totals(review_deck_id,folder_id,stage,day_learning,due_day,total)
      SELECT review_deck_id,COALESCE(folder_id,''),stage,COALESCE(day_learning,0),
        CASE WHEN due_at>=0 THEN CAST(due_at/86400000 AS INTEGER) ELSE -1 END,COUNT(*)
      FROM review_cards
      WHERE enabled=1 AND eligible=1 AND COALESCE(buried_until,0)=0 AND due_at IS NOT NULL
      GROUP BY review_deck_id,COALESCE(folder_id,''),stage,COALESCE(day_learning,0),
        CASE WHEN due_at>=0 THEN CAST(due_at/86400000 AS INTEGER) ELSE -1 END;
      INSERT INTO review_due_day_totals(review_deck_id,folder_id,stage,day_learning,due_day,total)
      SELECT '__buried__','',0,0,-2,COUNT(*)
      FROM review_cards WHERE enabled=1 AND eligible=1 AND COALESCE(buried_until,0)>0;

      DELETE FROM reading_due_day_totals;
      INSERT INTO reading_due_day_totals(folder_id,due_day,total)
      SELECT COALESCE(folder_id,''),
        CASE WHEN due_at>=0 THEN CAST(due_at/86400000 AS INTEGER) ELSE -1 END,COUNT(*)
      FROM reading_state
      WHERE enabled=1 AND eligible=1 AND COALESCE(buried_until,0)=0 AND due_at IS NOT NULL
      GROUP BY COALESCE(folder_id,''),
        CASE WHEN due_at>=0 THEN CAST(due_at/86400000 AS INTEGER) ELSE -1 END;
      INSERT INTO reading_due_day_totals(folder_id,due_day,total)
      SELECT '__buried__',-2,COUNT(*)
      FROM reading_state WHERE enabled=1 AND eligible=1 AND COALESCE(buried_until,0)>0;

      DROP TRIGGER IF EXISTS review_due_day_totals_insert;
      DROP TRIGGER IF EXISTS review_due_day_totals_delete;
      DROP TRIGGER IF EXISTS review_due_day_totals_update;
      CREATE TRIGGER review_due_day_totals_insert AFTER INSERT ON review_cards
      WHEN NEW.enabled=1 AND NEW.eligible=1 BEGIN
        INSERT INTO review_due_day_totals(review_deck_id,folder_id,stage,day_learning,due_day,total)
        SELECT NEW.review_deck_id,COALESCE(NEW.folder_id,''),NEW.stage,COALESCE(NEW.day_learning,0),${DAY_NEW},1
        WHERE COALESCE(NEW.buried_until,0)=0 AND NEW.due_at IS NOT NULL
        ON CONFLICT(review_deck_id,folder_id,stage,day_learning,due_day) DO UPDATE SET total=total+1;
        UPDATE review_due_day_totals SET total=total+1
        WHERE COALESCE(NEW.buried_until,0)>0 AND review_deck_id='__buried__' AND folder_id='' AND stage=0 AND day_learning=0 AND due_day=-2;
      END;
      CREATE TRIGGER review_due_day_totals_delete AFTER DELETE ON review_cards
      WHEN OLD.enabled=1 AND OLD.eligible=1 BEGIN
        UPDATE review_due_day_totals SET total=total-1
        WHERE COALESCE(OLD.buried_until,0)=0 AND OLD.due_at IS NOT NULL
          AND review_deck_id=OLD.review_deck_id AND folder_id=COALESCE(OLD.folder_id,'')
          AND stage=OLD.stage AND day_learning=COALESCE(OLD.day_learning,0) AND due_day=${DAY_OLD};
        UPDATE review_due_day_totals SET total=total-1
        WHERE COALESCE(OLD.buried_until,0)>0 AND review_deck_id='__buried__' AND folder_id='' AND stage=0 AND day_learning=0 AND due_day=-2;
      END;
      CREATE TRIGGER review_due_day_totals_update AFTER UPDATE OF enabled,eligible,buried_until,review_deck_id,folder_id,stage,day_learning,due_at ON review_cards BEGIN
        UPDATE review_due_day_totals SET total=total-1
        WHERE OLD.enabled=1 AND OLD.eligible=1 AND COALESCE(OLD.buried_until,0)=0 AND OLD.due_at IS NOT NULL
          AND review_deck_id=OLD.review_deck_id AND folder_id=COALESCE(OLD.folder_id,'')
          AND stage=OLD.stage AND day_learning=COALESCE(OLD.day_learning,0) AND due_day=${DAY_OLD};
        UPDATE review_due_day_totals SET total=total-1
        WHERE OLD.enabled=1 AND OLD.eligible=1 AND COALESCE(OLD.buried_until,0)>0
          AND review_deck_id='__buried__' AND folder_id='' AND stage=0 AND day_learning=0 AND due_day=-2;
        INSERT INTO review_due_day_totals(review_deck_id,folder_id,stage,day_learning,due_day,total)
        SELECT NEW.review_deck_id,COALESCE(NEW.folder_id,''),NEW.stage,COALESCE(NEW.day_learning,0),${DAY_NEW},1
        WHERE NEW.enabled=1 AND NEW.eligible=1 AND COALESCE(NEW.buried_until,0)=0 AND NEW.due_at IS NOT NULL
        ON CONFLICT(review_deck_id,folder_id,stage,day_learning,due_day) DO UPDATE SET total=total+1;
        UPDATE review_due_day_totals SET total=total+1
        WHERE NEW.enabled=1 AND NEW.eligible=1 AND COALESCE(NEW.buried_until,0)>0
          AND review_deck_id='__buried__' AND folder_id='' AND stage=0 AND day_learning=0 AND due_day=-2;
      END;

      DROP TRIGGER IF EXISTS reading_due_day_totals_insert;
      DROP TRIGGER IF EXISTS reading_due_day_totals_delete;
      DROP TRIGGER IF EXISTS reading_due_day_totals_update;
      CREATE TRIGGER reading_due_day_totals_insert AFTER INSERT ON reading_state
      WHEN NEW.enabled=1 AND NEW.eligible=1 BEGIN
        INSERT INTO reading_due_day_totals(folder_id,due_day,total)
        SELECT COALESCE(NEW.folder_id,''),${DAY_NEW},1
        WHERE COALESCE(NEW.buried_until,0)=0 AND NEW.due_at IS NOT NULL
        ON CONFLICT(folder_id,due_day) DO UPDATE SET total=total+1;
        UPDATE reading_due_day_totals SET total=total+1
        WHERE COALESCE(NEW.buried_until,0)>0 AND folder_id='__buried__' AND due_day=-2;
      END;
      CREATE TRIGGER reading_due_day_totals_delete AFTER DELETE ON reading_state
      WHEN OLD.enabled=1 AND OLD.eligible=1 BEGIN
        UPDATE reading_due_day_totals SET total=total-1
        WHERE COALESCE(OLD.buried_until,0)=0 AND OLD.due_at IS NOT NULL
          AND folder_id=COALESCE(OLD.folder_id,'') AND due_day=${DAY_OLD};
        UPDATE reading_due_day_totals SET total=total-1
        WHERE COALESCE(OLD.buried_until,0)>0 AND folder_id='__buried__' AND due_day=-2;
      END;
      CREATE TRIGGER reading_due_day_totals_update AFTER UPDATE OF enabled,eligible,buried_until,folder_id,due_at ON reading_state BEGIN
        UPDATE reading_due_day_totals SET total=total-1
        WHERE OLD.enabled=1 AND OLD.eligible=1 AND COALESCE(OLD.buried_until,0)=0 AND OLD.due_at IS NOT NULL
          AND folder_id=COALESCE(OLD.folder_id,'') AND due_day=${DAY_OLD};
        UPDATE reading_due_day_totals SET total=total-1
        WHERE OLD.enabled=1 AND OLD.eligible=1 AND COALESCE(OLD.buried_until,0)>0
          AND folder_id='__buried__' AND due_day=-2;
        INSERT INTO reading_due_day_totals(folder_id,due_day,total)
        SELECT COALESCE(NEW.folder_id,''),${DAY_NEW},1
        WHERE NEW.enabled=1 AND NEW.eligible=1 AND COALESCE(NEW.buried_until,0)=0 AND NEW.due_at IS NOT NULL
        ON CONFLICT(folder_id,due_day) DO UPDATE SET total=total+1;
        UPDATE reading_due_day_totals SET total=total+1
        WHERE NEW.enabled=1 AND NEW.eligible=1 AND COALESCE(NEW.buried_until,0)>0
          AND folder_id='__buried__' AND due_day=-2;
      END;
    `);
  });
}
