//! 清空操作使用显式成员标记。普通删除即使同父、同毫秒也不属于清空批次。
use crate::connection::map_sql_err;
use crate::mobile_trash::{is_attached_default, restore_one};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};

fn invalid() -> KnError {
    KnError::InvalidInput("清空批次已变化，请刷新回收站。".into())
}

pub(super) fn stamp(tx: &Connection, root: &str, now: i64) -> KnResult<i64> {
    let last: Option<i64> = tx
        .query_row(
            "SELECT MAX(deleted_at) FROM trash WHERE parent_id=?1 OR node_id=?1",
            [root],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    match last {
        Some(t) if t >= now => t.checked_add(1).ok_or_else(invalid),
        _ => Ok(now),
    }
}

pub(super) fn mark(tx: &Connection, root: &str, id: &str, stamp: i64) -> KnResult<()> {
    tx.execute("INSERT INTO trash(node_id,deleted_at,parent_id,kind,title) SELECT id,?2,?3,kind,title FROM nodes WHERE id=?1 ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,parent_id=excluded.parent_id,kind=excluded.kind,title=excluded.title,restored_at=NULL,purged_at=NULL", params![id,stamp,root]).map_err(map_sql_err)?;
    tx.execute("INSERT INTO settings(key,value) VALUES('trashClearBatch:'||?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![id,json!({"rootId":root,"stamp":stamp}).to_string()]).map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn restore(tx: &Connection, root: &str, stamp: i64, now: i64) -> KnResult<Value> {
    if root != "folder:unfiled" && !is_attached_default(tx, root)? {
        return Err(invalid());
    }
    let mut stmt = tx.prepare("SELECT n.id,n.parent_id FROM trash t JOIN nodes n ON n.id=t.node_id JOIN settings s ON s.key='trashClearBatch:'||t.node_id WHERE t.parent_id=?1 AND t.deleted_at=?2 AND t.restored_at IS NULL AND t.purged_at IS NULL AND n.deleted_at IS NOT NULL AND json_extract(s.value,'$.rootId')=?1 AND json_extract(s.value,'$.stamp')=?2").map_err(map_sql_err)?;
    let members = stmt
        .query_map(params![root, stamp], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(map_sql_err)?
        .collect::<Result<HashMap<_, _>, _>>()
        .map_err(map_sql_err)?;
    if members.is_empty() {
        return Err(invalid());
    }
    // PC 的同一批成员可能有不同的 nodes.deleted_at。以明确的成员关系按父到子顺序恢复。
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut ready = VecDeque::new();
    for (id, parent) in &members {
        match parent.as_deref() {
            Some(p) if members.contains_key(p) => children.entry(p).or_default().push(id),
            _ => ready.push_back(id.as_str()),
        }
    }
    let mut count = 0;
    while let Some(id) = ready.pop_front() {
        restore_one(tx, id, now, false)?;
        count += 1;
        if let Some(next) = children.remove(id) {
            ready.extend(next);
        }
    }
    if count != members.len() {
        return Err(invalid());
    }
    Ok(json!({"ok":true,"restored":count}))
}

pub(super) fn reenable(tx: &Connection, id: &str) -> KnResult<()> {
    let queues: Option<(Option<i64>,Option<i64>)> = tx.query_row("SELECT review,reading FROM sync_content_deleted_schedule WHERE node_id=?1 AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold')",[id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(map_sql_err)?;
    if let Some((review, reading)) = queues {
        for (table, enabled) in [("review_cards", review), ("reading_state", reading)] {
            if let Some(enabled) = enabled {
                tx.execute(&format!("UPDATE {table} SET enabled=?2,revision=revision+1 WHERE node_id=?1 AND enabled<>?2"),params![id,enabled]).map_err(map_sql_err)?;
            }
        }
    }
    Ok(())
}

pub(super) fn finish(tx: &Connection, id: &str, now: i64) -> KnResult<()> {
    tx.execute("UPDATE trash SET restored_at=?2 WHERE node_id=?1 AND restored_at IS NULL AND purged_at IS NULL",params![id,now]).map_err(map_sql_err)?;
    tx.execute(
        "DELETE FROM settings WHERE key='trashClearBatch:'||?1",
        [id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn restore_descendants(
    tx: &Connection,
    id: &str,
    deleted_at: &str,
    now: i64,
) -> KnResult<()> {
    let ids = descendants(tx, id, deleted_at)?;
    let iso = crate::connection::format_iso_utc(now);
    for child in ids {
        reenable(tx, &child)?;
        tx.execute(
            "UPDATE nodes SET deleted_at=NULL, updated_at=?2 WHERE id=?1",
            params![child, iso],
        )
        .map_err(map_sql_err)?;
        finish(tx, &child, now)?;
    }
    Ok(())
}

pub(super) fn descendants(tx: &Connection, id: &str, deleted_at: &str) -> KnResult<Vec<String>> {
    // 同毫秒独立删除的子树有自己的回收站记录，不随本次恢复。
    let mut stmt = tx.prepare("WITH RECURSIVE tree(id) AS (
        SELECT ?1 UNION ALL SELECT n.id FROM nodes n JOIN tree p ON n.parent_id=p.id
        LEFT JOIN trash t ON t.node_id=n.id AND t.restored_at IS NULL AND t.purged_at IS NULL
        WHERE n.deleted_at IS NOT NULL AND (
          (t.node_id IS NULL AND n.deleted_at=?2) OR (t.node_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM trash r WHERE r.node_id=?1 AND r.deleted_at=t.deleted_at AND
          (t.parent_id=r.node_id OR (t.parent_id=r.parent_id AND EXISTS(
            SELECT 1 FROM settings a JOIN settings b ON b.key='trashClearBatch:'||n.id
            WHERE a.key='trashClearBatch:'||r.node_id AND json_extract(a.value,'$.rootId')=r.parent_id
              AND json_extract(b.value,'$.rootId')=r.parent_id AND json_extract(a.value,'$.stamp')=t.deleted_at AND json_extract(b.value,'$.stamp')=t.deleted_at
          ))))))) SELECT id FROM tree WHERE id<>?1").map_err(map_sql_err)?;
    let ids = stmt
        .query_map(params![id, deleted_at], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    Ok(ids)
}
