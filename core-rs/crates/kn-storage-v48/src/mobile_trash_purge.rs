//! 移动端回收站永久清除与按保留期清理。
use crate::connection::map_sql_err;
use crate::mobile_trash::{retention_days, target_id};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

const PENDING_SQL: &str = "SELECT t.node_id FROM trash t JOIN nodes n ON n.id=t.node_id \
    WHERE n.deleted_at IS NOT NULL AND t.restored_at IS NULL AND t.purged_at IS NULL \
    ORDER BY t.deleted_at ASC, t.node_id ASC";
const EXPIRED_SQL: &str = "SELECT t.node_id FROM trash t JOIN nodes n ON n.id=t.node_id \
    WHERE n.deleted_at IS NOT NULL AND t.restored_at IS NULL AND t.purged_at IS NULL \
    AND t.deleted_at<=?1 ORDER BY t.deleted_at ASC, t.node_id ASC";

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

fn is_deleted(tx: &Connection, id: &str) -> KnResult<bool> {
    let row: Option<Option<String>> = tx
        .query_row("SELECT deleted_at FROM nodes WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    Ok(matches!(row, Some(Some(_))))
}

fn target_ids(tx: &Connection, id: &str) -> KnResult<Vec<String>> {
    let deleted: String = tx
        .query_row("SELECT deleted_at FROM nodes WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .map_err(map_sql_err)?;
    let mut ids = crate::mobile_trash_batch::descendants(tx, id, &deleted)?;
    ids.reverse();
    ids.push(id.to_owned());
    Ok(ids)
}

pub(super) fn purge_one(tx: &Connection, id: &str, now: i64) -> KnResult<bool> {
    if !is_deleted(tx, id)? {
        return Err(invalid("回收站里没有这个项目"));
    }
    let ids = target_ids(tx, id)?;
    if ids.is_empty() {
        return Err(invalid("回收站里没有这个项目"));
    }
    let ids_json =
        serde_json::to_string(&ids).map_err(|e| KnError::Serialization(e.to_string()))?;
    let list = "SELECT value FROM json_each(?1)";
    let statements = [
        format!("UPDATE nodes SET parent_id=NULL WHERE deleted_at IS NOT NULL AND parent_id IN ({list}) AND id NOT IN ({list})"),
        format!("UPDATE nodes SET folder_id=NULL WHERE deleted_at IS NOT NULL AND folder_id IN ({list}) AND id NOT IN ({list})"),
        format!("DELETE FROM hist.anki_review_log WHERE node_id IN ({list})"),
        format!("DELETE FROM hist.review_log WHERE node_id IN ({list})"),
        format!("DELETE FROM hist.review_log_node_rollup WHERE node_id IN ({list})"),
        format!("DELETE FROM hist.reading_log WHERE node_id IN ({list})"),
        format!("DELETE FROM hist.study_operations WHERE node_id IN ({list})"),
        format!("DELETE FROM review_cards WHERE node_id IN ({list})"),
        format!("DELETE FROM reading_state WHERE node_id IN ({list})"),
        format!("DELETE FROM system_cards WHERE node_id IN ({list})"),
        format!("DELETE FROM node_tags WHERE node_id IN ({list})"),
        format!("DELETE FROM node_assets WHERE node_id IN ({list})"),
        format!("DELETE FROM external_links WHERE node_id IN ({list})"),
        format!("DELETE FROM creation_undo WHERE node_id IN ({list})"),
        format!(
            "DELETE FROM card_relations WHERE parent_id IN ({list}) \
             OR child_id IN ({list}) OR source_id IN ({list})"
        ),
        format!(
            "DELETE FROM card_dependency_overrides WHERE prerequisite_id IN ({list}) \
             OR dependent_id IN ({list})"
        ),
        "DELETE FROM settings WHERE key IN (SELECT 'trashClearBatch:'||value FROM json_each(?1))"
            .to_owned(),
        format!("DELETE FROM deck_settings WHERE folder_id IN ({list})"),
        format!("UPDATE nodes SET source_id=NULL WHERE source_id IN ({list})"),
    ];
    for sql in &statements {
        tx.execute(sql, params![&ids_json]).map_err(map_sql_err)?;
    }
    for node_id in &ids {
        crate::fts::fts_index_delete(tx, node_id)?;
        tx.execute(
            "DELETE FROM nodes WHERE id=?1 AND deleted_at IS NOT NULL",
            [node_id],
        )
        .map_err(map_sql_err)?;
    }
    tx.execute(
        "UPDATE trash SET purged_at=?1 WHERE node_id IN (SELECT value FROM json_each(?2)) \
         AND purged_at IS NULL",
        params![now, &ids_json],
    )
    .map_err(map_sql_err)?;
    Ok(true)
}

fn pending_ids(tx: &Connection, cutoff: Option<i64>) -> KnResult<Vec<String>> {
    let mut stmt = tx
        .prepare(if cutoff.is_some() {
            EXPIRED_SQL
        } else {
            PENDING_SQL
        })
        .map_err(map_sql_err)?;
    let ids = match cutoff {
        Some(value) => stmt
            .query_map([value], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?,
        None => stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?,
    };
    Ok(ids)
}

pub(super) fn trash_purge(db: &mut Connection, value: &str, now: i64) -> KnResult<Value> {
    let id = target_id(value);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut purged: i64 = 0;
    if id.is_empty() {
        for target in pending_ids(&tx, None)? {
            if !is_deleted(&tx, &target)? {
                continue;
            }
            if purge_one(&tx, &target, now)? {
                purged += 1;
            }
        }
    } else if purge_one(&tx, &id, now)? {
        purged = 1;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "purged": purged}))
}

pub(super) fn trash_cleanup(db: &mut Connection, now: i64) -> KnResult<Value> {
    let days = retention_days(db)?;
    let cutoff = now - days * 86_400_000;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut purged: i64 = 0;
    for target in pending_ids(&tx, Some(cutoff))? {
        if !is_deleted(&tx, &target)? {
            continue;
        }
        if purge_one(&tx, &target, now)? {
            purged += 1;
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "purged": purged, "changed": purged > 0}))
}
