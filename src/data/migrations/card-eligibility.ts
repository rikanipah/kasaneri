/** 新建与升级共用的队列资格。旧完整度字段只是兼容数据，不影响出卡。调用方提供事务。 */
export const cardEligibilitySql = `
      CREATE TABLE IF NOT EXISTS review_deck_totals(
        review_deck_id TEXT PRIMARY KEY,
        total INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;

      UPDATE review_cards SET
        folder_id=(SELECT folder_id FROM nodes WHERE id=review_cards.node_id),
        node_alive_cloze=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' THEN 1 ELSE 0 END FROM nodes WHERE id=review_cards.node_id),0),
        eligible=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' THEN 1 ELSE 0 END FROM nodes WHERE id=review_cards.node_id),0);

      UPDATE reading_state SET
        folder_id=(SELECT folder_id FROM nodes WHERE id=reading_state.node_id),
        eligible=COALESCE((
          SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder'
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
          eligible=COALESCE((SELECT CASE WHEN deleted_at IS NULL AND kind='cloze' THEN 1 ELSE 0 END FROM nodes WHERE id=NEW.node_id),0)
        WHERE node_id=NEW.node_id;
        UPDATE reading_state SET
          eligible=COALESCE((SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND (n.kind<>'cloze' OR NEW.enabled=0) THEN 1 ELSE 0 END FROM nodes n WHERE n.id=NEW.node_id),0)
        WHERE node_id=NEW.node_id;
      END;

      CREATE TRIGGER review_cards_denorm_enabled AFTER UPDATE OF enabled ON review_cards
      WHEN OLD.enabled IS NOT NEW.enabled BEGIN
        UPDATE reading_state SET
          eligible=COALESCE((SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' AND (n.kind<>'cloze' OR NEW.enabled=0) THEN 1 ELSE 0 END FROM nodes n WHERE n.id=NEW.node_id),0)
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
          eligible=COALESCE((SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder' THEN 1 ELSE 0 END FROM nodes n WHERE n.id=OLD.node_id),0)
        WHERE node_id=OLD.node_id;
      END;

      CREATE TRIGGER reading_state_denorm_insert AFTER INSERT ON reading_state BEGIN
        UPDATE reading_state SET
          folder_id=(SELECT folder_id FROM nodes WHERE id=NEW.node_id),
          eligible=COALESCE((
            SELECT CASE WHEN n.deleted_at IS NULL AND n.kind<>'folder'
              AND (n.kind<>'cloze' OR COALESCE((SELECT r.enabled FROM review_cards r WHERE r.node_id=n.id),0)=0)
            THEN 1 ELSE 0 END FROM nodes n WHERE n.id=NEW.node_id
          ),0)
        WHERE node_id=NEW.node_id;
      END;

      CREATE TRIGGER nodes_study_denorm_update AFTER UPDATE OF folder_id,kind,deleted_at ON nodes
      WHEN OLD.folder_id IS NOT NEW.folder_id OR OLD.kind IS NOT NEW.kind OR OLD.deleted_at IS NOT NEW.deleted_at BEGIN
        UPDATE review_cards SET
          folder_id=NEW.folder_id,
          node_alive_cloze=CASE WHEN NEW.deleted_at IS NULL AND NEW.kind='cloze' THEN 1 ELSE 0 END,
          eligible=CASE WHEN NEW.deleted_at IS NULL AND NEW.kind='cloze' THEN 1 ELSE 0 END
        WHERE node_id=NEW.id;
        UPDATE reading_state SET
          folder_id=NEW.folder_id,
          eligible=CASE WHEN NEW.deleted_at IS NULL AND NEW.kind<>'folder'
            AND (NEW.kind<>'cloze' OR COALESCE((SELECT r.enabled FROM review_cards r WHERE r.node_id=NEW.id),0)=0)
          THEN 1 ELSE 0 END
        WHERE node_id=NEW.id;
      END;
`;
