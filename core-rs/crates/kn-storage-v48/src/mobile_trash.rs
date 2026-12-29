//! 移动端回收站：列表、删除、恢复与保留天数。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_trash_batch as batch;
use crate::mobile_trash_purge::{trash_cleanup, trash_purge};
use crate::mobile_zone::arg_now;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, Params, Row, TransactionBehavior};
use serde_json::{json, Value};

const DEFAULT_DAYS: i64 = 7;
const MIN_DAYS: i64 = 7;
const MAX_DAYS: i64 = 3650;
const ATTACHED_DEFAULTS: [&str; 2] = ["日记", "恢复"];
const STUDY_SQL: &str = "SELECT value FROM settings WHERE key='studySettings'";
const PENDING_COUNT_SQL: &str = "SELECT count(*) FROM trash t JOIN nodes n ON n.id=t.node_id WHERE n.deleted_at IS NOT NULL AND t.restored_at IS NULL AND t.purged_at IS NULL";
const TRASH_UPSERT_SQL: &str = "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,restored_at,purged_at) VALUES(?1,?2,?3,?4,?5,NULL,NULL) ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,parent_id=excluded.parent_id,kind=excluded.kind,title=excluded.title,restored_at=NULL,purged_at=NULL";
pub(super) const SUBTREE_FOLDER_SQL: &str = "WITH RECURSIVE tree(id,kind,folder_id) AS (SELECT n.id,n.kind,CASE WHEN n.kind='folder' THEN NULL WHEN p.kind='folder' THEN p.id ELSE p.folder_id END FROM nodes n LEFT JOIN nodes p ON p.id=n.parent_id WHERE n.id=?1 UNION ALL SELECT c.id,c.kind,CASE WHEN c.kind='folder' THEN NULL WHEN t.kind='folder' THEN t.id ELSE t.folder_id END FROM nodes c JOIN tree t ON c.parent_id=t.id WHERE c.deleted_at IS NULL) UPDATE nodes SET folder_id=(SELECT tree.folder_id FROM tree WHERE tree.id=nodes.id) WHERE id IN (SELECT id FROM tree)";

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

fn exec(db: &Connection, sql: &str, p: impl Params) -> KnResult<usize> {
    db.execute(sql, p).map_err(map_sql_err)
}

fn query_opt<T>(
    db: &Connection,
    sql: &str,
    p: impl Params,
    f: impl FnOnce(&Row<'_>) -> rusqlite::Result<T>,
) -> KnResult<Option<T>> {
    db.query_row(sql, p, f).optional().map_err(map_sql_err)
}

fn live_node(db: &Connection, id: &str) -> KnResult<bool> {
    let live: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND deleted_at IS NULL)",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(live)
}

fn settings_json(raw: Option<&str>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

/// 待办默认文件夹下承担「日记」「恢复」用途的附属默认文件夹（不可删除，只能清空）。
pub(crate) fn is_attached_default(db: &Connection, id: &str) -> KnResult<bool> {
    let sql =
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL \
               AND parent_id='folder:unfiled' AND title IN ('日记','恢复'))";
    db.query_row(sql, [id], |r| r.get(0)).map_err(map_sql_err)
}

pub(super) fn attached_folder(tx: &Connection, title: &str, now: i64) -> KnResult<String> {
    let sql = "SELECT id FROM nodes WHERE parent_id='folder:unfiled' AND kind='folder' AND deleted_at IS NULL AND title=?1 ORDER BY position,id LIMIT 1";
    if let Some(id) = query_opt(tx, sql, [title], |r| r.get(0))? {
        return Ok(id);
    }
    if !live_node(tx, "folder:unfiled")? {
        return Err(invalid("待办默认文件夹不存在。"));
    }
    crate::mobile_zone::insert_todo_folder(tx, Some("folder:unfiled"), title, &format_iso_utc(now))
}

pub(super) fn ensure_attached_defaults(tx: &Connection, now: i64) -> KnResult<()> {
    for title in ATTACHED_DEFAULTS {
        attached_folder(tx, title, now)?;
    }
    Ok(())
}

fn is_protected_default(db: &Connection, id: &str) -> KnResult<bool> {
    Ok(id == "folder:unfiled" || is_attached_default(db, id)?)
}

pub(super) fn retention_days(db: &Connection) -> KnResult<i64> {
    let raw: Option<String> = query_opt(db, STUDY_SQL, [], |r| r.get(0))?;
    let value = settings_json(raw.as_deref());
    let days = value["trashRetentionDays"].as_i64().unwrap_or(DEFAULT_DAYS);
    Ok(days.clamp(MIN_DAYS, MAX_DAYS))
}

pub(super) fn target_id(value: &str) -> String {
    let trimmed = value.trim();
    let id = serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_owned));
    id.map_or_else(|| trimmed.to_owned(), |s| s.trim().to_owned())
}

pub(super) fn trash_pending(db: &Connection) -> KnResult<Value> {
    let count: i64 = db
        .query_row(PENDING_COUNT_SQL, [], |r| r.get(0))
        .map_err(map_sql_err)?;
    Ok(json!({"pending": count > 0, "count": count}))
}

pub(super) fn manage_trash(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let action = a.get("action").and_then(Value::as_str).unwrap_or("");
    let value = a.get("value").and_then(Value::as_str).unwrap_or("").trim();
    let now = arg_now(a);
    match action {
        "trashList" => list(db),
        "trashMove" => move_trash(db, value, now),
        "trashRestore" => restore(db, value, now),
        "trashPurge" => trash_purge(db, value, now),
        "trashCleanup" => trash_cleanup(db, now),
        "trashDays" => set_days(db, value),
        _ => Err(invalid("不支持的回收站操作")),
    }
}

fn set_days(db: &mut Connection, value: &str) -> KnResult<Value> {
    let parsed = value
        .parse::<i64>()
        .ok()
        .filter(|d| (MIN_DAYS..=MAX_DAYS).contains(d));
    let Some(days) = parsed else {
        return Ok(json!({"ok": true, "days": retention_days(db)?}));
    };
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let raw: Option<String> = query_opt(&tx, STUDY_SQL, [], |r| r.get(0))?;
    let mut settings = settings_json(raw.as_deref());
    settings["trashRetentionDays"] = json!(days);
    let sql = "INSERT INTO settings(key,value) VALUES('studySettings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
    exec(&tx, sql, [settings.to_string()])?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "days": days}))
}

fn list(db: &Connection) -> KnResult<Value> {
    let days = retention_days(db)?;
    let sql = "SELECT t.node_id, t.deleted_at, t.parent_id, t.kind, t.title, (SELECT count(*) FROM nodes c WHERE c.parent_id=t.node_id AND c.deleted_at IS NOT NULL),s.value FROM trash t JOIN nodes n ON n.id=t.node_id LEFT JOIN settings s ON s.key='trashClearBatch:'||t.node_id WHERE t.restored_at IS NULL AND t.purged_at IS NULL AND n.deleted_at IS NOT NULL ORDER BY t.deleted_at DESC, t.node_id ASC LIMIT 500";
    let mut stmt = db.prepare(sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut items = Vec::new();
    for row in rows {
        let (id, deleted_at, parent_id, kind, title, child_count, marker) =
            row.map_err(map_sql_err)?;
        let mut item = json!({
            "id": id, "nodeId": id, "deletedAt": deleted_at, "parentId": parent_id,
            "kind": kind, "title": title, "childCount": child_count
        });
        if let Some(m) = marker.and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
            if parent_id.is_some()
                && m["rootId"].as_str() == parent_id.as_deref()
                && m["stamp"].as_i64() == Some(deleted_at)
            {
                item["batchRootId"] = m["rootId"].clone();
                item["batchStamp"] = json!(deleted_at);
            }
        }
        items.push(item);
    }
    Ok(json!({"items": items, "days": days}))
}

fn move_trash(db: &mut Connection, value: &str, now: i64) -> KnResult<Value> {
    let parsed: Value = serde_json::from_str(value).map_err(|_| invalid("回收站参数无效"))?;
    if !parsed.is_object() {
        return Err(invalid("回收站参数无效"));
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if let Some(ids) = parsed.get("ids").and_then(Value::as_array) {
        let mut targets = Vec::new();
        for item in ids {
            if let Some(id) = item.as_str().filter(|s| !s.is_empty()) {
                if is_protected_default(&tx, id)? {
                    return Err(invalid("默认文件夹不能删除"));
                }
                targets.push(id.to_owned());
            }
        }
        for id in &targets {
            let at = batch::stamp(&tx, id, now)?;
            delete_target(&tx, id, at, &format_iso_utc(at))?;
        }
    } else {
        let id = parsed
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| invalid("对象不存在。"))?;
        let single = parsed
            .get("single")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let now = batch::stamp(&tx, id, now)?;
        trash_move_one(&tx, id, single, now, &format_iso_utc(now))?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true}))
}

/// 单个目标的回收站移动（待办容器删除/清空与批量删除共用），返回本批次写入回收站的根节点。
pub(super) fn trash_move_one(
    tx: &Connection,
    id: &str,
    single: bool,
    now: i64,
    iso: &str,
) -> KnResult<Vec<String>> {
    if single {
        if is_protected_default(tx, id)? {
            return Err(invalid("默认文件夹不能删除"));
        }
        delete_single(tx, id, now, iso)?;
        return Ok(vec![id.to_owned()]);
    }
    if id == "folder:unfiled" {
        return clear_children(tx, id, now, iso, id);
    }
    if is_attached_default(tx, id)? {
        return clear_children(tx, id, now, iso, id);
    }
    if delete_target(tx, id, now, iso)? {
        Ok(vec![id.to_owned()])
    } else {
        Err(invalid("对象不存在。"))
    }
}

fn soft_delete(tx: &Connection, id: &str, iso: &str) -> KnResult<()> {
    exec(
        tx,
        "UPDATE nodes SET deleted_at=?2, updated_at=?2 WHERE id=?1 AND deleted_at IS NULL",
        params![id, iso],
    )?;
    let sql = "UPDATE {t} SET enabled=0, revision=revision+1 WHERE node_id=?1 AND enabled<>0";
    exec(tx, &sql.replace("{t}", "review_cards"), [id])?;
    exec(tx, &sql.replace("{t}", "reading_state"), [id])?;
    Ok(())
}

fn record_trash(
    tx: &Connection,
    id: &str,
    now: i64,
    parent_id: Option<&str>,
    kind: &str,
    title: &str,
) -> KnResult<()> {
    exec(
        tx,
        "DELETE FROM settings WHERE key='trashClearBatch:'||?1",
        [id],
    )?;
    exec(
        tx,
        TRASH_UPSERT_SQL,
        params![id, now, parent_id, kind, title],
    )?;
    Ok(())
}

fn delete_single(tx: &Connection, id: &str, now: i64, iso: &str) -> KnResult<()> {
    let sql = "SELECT parent_id, kind, title FROM nodes WHERE id=?1 AND deleted_at IS NULL";
    let row: Option<(Option<String>, String, String)> =
        query_opt(tx, sql, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    let Some((parent_id, kind, title)) = row else {
        return Err(invalid("对象不存在。"));
    };
    if kind == "folder" && parent_id.is_none() {
        let has_card: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL AND kind<>'folder')",
                [id],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if has_card && !live_node(tx, "folder:unfiled")? {
            return Err(invalid("默认文件夹不存在"));
        }
    }
    let parent_live = match &parent_id {
        Some(p) if live_node(tx, p)? => Some(p.clone()),
        _ => None,
    };
    let child_sql = "SELECT id, kind FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL ORDER BY position, id";
    let mut stmt = tx.prepare(child_sql).map_err(map_sql_err)?;
    let children = stmt
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    drop(stmt);
    for (child_id, child_kind) in children {
        let fallback = if child_kind == "folder" {
            parent_live.clone()
        } else {
            parent_live
                .clone()
                .or_else(|| Some("folder:unfiled".to_owned()))
        };
        let sql = "UPDATE nodes SET parent_id=?1, updated_at=?2 WHERE id=?3";
        exec(tx, sql, params![fallback, iso, &child_id])?;
        exec(tx, SUBTREE_FOLDER_SQL, [&child_id])?;
    }
    soft_delete(tx, id, iso)?;
    record_trash(tx, id, now, parent_id.as_deref(), &kind, &title)
}

fn live_subtree(tx: &Connection, root: &str) -> KnResult<Vec<String>> {
    let sql = "WITH RECURSIVE tree(id) AS (SELECT ?1 UNION ALL SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL) SELECT id FROM tree";
    let mut stmt = tx.prepare(sql).map_err(map_sql_err)?;
    let ids = stmt
        .query_map([root], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    Ok(ids)
}

fn delete_target(tx: &Connection, id: &str, now: i64, iso: &str) -> KnResult<bool> {
    if id == "folder:unfiled" {
        clear_children(tx, id, now, iso, id)?;
        return Ok(true);
    }
    if is_attached_default(tx, id)? {
        clear_children(tx, id, now, iso, id)?;
        return Ok(true);
    }
    let sql = "SELECT parent_id, kind, title FROM nodes WHERE id=?1 AND deleted_at IS NULL";
    let row: Option<(Option<String>, String, String)> =
        query_opt(tx, sql, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    let Some((parent_id, kind, title)) = row else {
        return Ok(false);
    };
    for node_id in &live_subtree(tx, id)? {
        soft_delete(tx, node_id, iso)?;
    }
    record_trash(tx, id, now, parent_id.as_deref(), &kind, &title)?;
    Ok(true)
}

/// 清空目录内容并保留目录本身；清空待办默认文件夹时保留「日记」「恢复」两个附属默认文件夹及其自身。
fn clear_children(
    tx: &Connection,
    folder_id: &str,
    now: i64,
    iso: &str,
    root: &str,
) -> KnResult<Vec<String>> {
    let sql = "SELECT id, kind, title FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL ORDER BY position, id";
    let mut stmt = tx.prepare(sql).map_err(map_sql_err)?;
    let children = stmt
        .query_map([folder_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    drop(stmt);
    let mut trashed = Vec::new();
    for (child_id, kind, title) in children {
        if folder_id == "folder:unfiled"
            && kind == "folder"
            && ATTACHED_DEFAULTS.contains(&title.as_str())
        {
            trashed.extend(clear_children(tx, &child_id, now, iso, root)?);
            continue;
        }
        for node_id in &live_subtree(tx, &child_id)? {
            soft_delete(tx, node_id, iso)?;
            batch::mark(tx, root, node_id, now)?;
        }
        trashed.push(child_id);
    }
    Ok(trashed)
}

fn restore(db: &mut Connection, value: &str, now: i64) -> KnResult<Value> {
    let id = target_id(value);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let payload = serde_json::from_str::<Value>(value).unwrap_or_default();
    let out = if let Some(stamp) = payload.get("batchStamp") {
        batch::restore(
            &tx,
            &id,
            stamp.as_i64().ok_or_else(|| invalid("清空批次无效。"))?,
            now,
        )?
    } else {
        let member: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM settings WHERE key='trashClearBatch:'||?1)",
                [&id],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        restore_one(&tx, &id, now, !member)?
    };
    tx.commit().map_err(map_sql_err)?;
    Ok(out)
}

pub(super) fn restore_tx(tx: &Connection, id: &str, now: i64) -> KnResult<Value> {
    restore_one(tx, id, now, true)
}

pub(super) fn restore_one(tx: &Connection, id: &str, now: i64, subtree: bool) -> KnResult<Value> {
    let sql = "SELECT n.parent_id, n.kind, n.title, n.deleted_at FROM trash t JOIN nodes n ON n.id=t.node_id WHERE t.node_id=?1 AND t.restored_at IS NULL AND t.purged_at IS NULL AND n.deleted_at IS NOT NULL";
    let row: Option<(Option<String>, String, String, String)> = query_opt(tx, sql, [id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
    })?;
    let Some((orig_parent, kind, title, root_deleted_at)) = row else {
        return Err(invalid("回收站里没有这个项目"));
    };
    let restored_parent = match orig_parent {
        Some(p) if live_node(tx, &p)? => Some(p),
        None if kind == "folder" => None,
        _ => Some(attached_folder(tx, "恢复", now)?),
    };
    let title = if kind == "folder" {
        crate::mobile_zone::destination_title(tx, "nodes", id, restored_parent.as_deref(), &title)?
    } else {
        title
    };
    let root_folder = if kind == "folder" {
        None
    } else {
        let parent = restored_parent
            .as_deref()
            .ok_or_else(|| invalid("回收站里没有这个项目"))?;
        let sql = "SELECT kind, folder_id FROM nodes WHERE id=?1 AND deleted_at IS NULL";
        let info: Option<(String, Option<String>)> =
            query_opt(tx, sql, [parent], |r| Ok((r.get(0)?, r.get(1)?)))?;
        match info {
            Some((parent_kind, _)) if parent_kind == "folder" => Some(parent.to_owned()),
            Some((_, folder_id)) => folder_id,
            None => Some("folder:unfiled".to_owned()),
        }
    };
    let iso = format_iso_utc(now);
    batch::reenable(tx, id)?;
    let sql = "UPDATE nodes SET deleted_at=NULL, parent_id=?2, folder_id=?3, updated_at=?4, title=?6 WHERE id=?1 AND deleted_at=?5";
    exec(
        tx,
        sql,
        params![
            id,
            restored_parent.as_deref(),
            root_folder.as_deref(),
            &iso,
            &root_deleted_at,
            &title
        ],
    )?;
    if subtree {
        batch::restore_descendants(tx, id, &root_deleted_at, now)?;
        exec(tx, SUBTREE_FOLDER_SQL, [id])?;
    }
    batch::finish(tx, id, now)?;
    Ok(json!({"ok": true, "parentId": restored_parent, "title": title}))
}
