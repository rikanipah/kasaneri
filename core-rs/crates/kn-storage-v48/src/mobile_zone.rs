//! 移动端三区容器（待办文件夹、复习牌组、体系目录）的新建与重命名。
use crate::connection::{format_iso_utc, map_sql_err, now_millis};
use crate::mobile_trash::is_attached_default;
pub(crate) use kn_domain::names::next_unique_name;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

const DEFAULT_TODO: &str = "folder:unfiled";
const DEFAULT_REVIEW: &str = "review-deck:default";
const DEFAULT_SYSTEM: &str = "system-folder:default";
const TODO_SIBLINGS: &str = "SELECT title FROM nodes \
    WHERE kind='folder' AND deleted_at IS NULL AND parent_id IS ?1 AND id IS NOT ?2";
const REVIEW_SIBLINGS: &str = "SELECT title FROM review_decks \
    WHERE deleted_at IS NULL AND parent_id IS ?1 AND id IS NOT ?2";
const SYSTEM_SIBLINGS: &str = "SELECT title FROM system_folders \
    WHERE deleted_at IS NULL AND parent_id IS ?1 AND id IS NOT ?2";

fn sibling_titles(
    db: &Connection,
    sql: &str,
    parent_id: Option<&str>,
    exclude_id: Option<&str>,
) -> KnResult<Vec<String>> {
    let mut stmt = db.prepare(sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![parent_id, exclude_id], |r| r.get(0))
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<String>, _>>()
        .map_err(map_sql_err)
}

pub(super) fn destination_title(
    db: &Connection,
    table: &str,
    id: &str,
    parent: Option<&str>,
    name: &str,
) -> KnResult<String> {
    let sql = match table {
        "nodes" => TODO_SIBLINGS,
        "review_decks" => REVIEW_SIBLINGS,
        "system_folders" => SYSTEM_SIBLINGS,
        _ => return Err(invalid("区域无效")),
    };
    Ok(next_unique_name(
        name,
        &sibling_titles(db, sql, parent, Some(id))?,
    ))
}

fn live_parent(db: &Connection, sql: &str, id: &str) -> KnResult<Option<Option<String>>> {
    db.query_row(sql, [id], |r| r.get(0))
        .optional()
        .map_err(map_sql_err)
}

pub(super) fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

pub(super) fn arg_now(a: &Value) -> i64 {
    a.get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_millis)
}

pub(super) fn arg_str<'a>(a: &'a Value, key: &str) -> Option<&'a str> {
    a.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

pub(super) fn zone_of(a: &Value) -> KnResult<&str> {
    match a.get("zone").and_then(Value::as_str) {
        Some(zone @ ("todo" | "review" | "system")) => Ok(zone),
        _ => Err(invalid("无效的区域")),
    }
}

pub(super) fn exists(db: &Connection, sql: &str, id: &str) -> KnResult<bool> {
    db.query_row(sql, [id], |r| r.get(0)).map_err(map_sql_err)
}

fn trimmed_title(a: &Value) -> KnResult<&str> {
    a.get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("名称不能为空。"))
}

pub(super) fn insert_todo_folder(
    tx: &Connection,
    parent_id: Option<&str>,
    title: &str,
    iso: &str,
) -> KnResult<String> {
    let id = format!("folder:{}", uuid::Uuid::now_v7());
    let position: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(position),0)+1 FROM nodes \
                     WHERE kind='folder' AND deleted_at IS NULL AND parent_id IS ?1",
            params![parent_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    tx.execute(
        "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
                 VALUES(?1,?2,'folder',?3,?4,?5,?5,NULL)",
        params![id, parent_id, title, position, iso],
    )
    .map_err(map_sql_err)?;
    Ok(id)
}

pub(super) fn zone_create(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let zone = zone_of(a)?;
    let raw_title = trimmed_title(a)?;
    let parent_id = arg_str(a, "parentId");
    let now = arg_now(a);
    let iso = format_iso_utc(now);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let (id, title) = match zone {
        "todo" => {
            if let Some(pid) = parent_id {
                let ok = exists(
                    &tx,
                    "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL)",
                    pid,
                )?;
                if !ok {
                    return Err(invalid("上级目录已变化，请刷新重试。"));
                }
            }
            let titles = sibling_titles(&tx, TODO_SIBLINGS, parent_id, None)?;
            let title = next_unique_name(raw_title, &titles);
            let id = insert_todo_folder(&tx, parent_id, &title, &iso)?;
            (id, title)
        }
        "review" => {
            if let Some(pid) = parent_id {
                let ok = exists(
                    &tx,
                    "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)",
                    pid,
                )?;
                if !ok {
                    return Err(invalid("上级目录已变化，请刷新重试。"));
                }
            }
            let titles = sibling_titles(&tx, REVIEW_SIBLINGS, parent_id, None)?;
            let title = next_unique_name(raw_title, &titles);
            let id = format!("review-deck:{}", uuid::Uuid::now_v7());
            let position: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(position),0)+1 FROM review_decks \
                     WHERE deleted_at IS NULL AND parent_id IS ?1",
                    params![parent_id],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            tx.execute(
                "INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at) \
                 VALUES(?1,?2,?3,?4,?5,?5)",
                params![id, parent_id, title, position, now],
            )
            .map_err(map_sql_err)?;
            (id, title)
        }
        _ => {
            if let Some(pid) = parent_id {
                let ok = exists(
                    &tx,
                    "SELECT EXISTS(SELECT 1 FROM system_folders WHERE id=?1 AND deleted_at IS NULL)",
                    pid,
                )?;
                if !ok {
                    return Err(invalid("上级目录已变化，请刷新重试。"));
                }
            }
            let titles = sibling_titles(&tx, SYSTEM_SIBLINGS, parent_id, None)?;
            let title = next_unique_name(raw_title, &titles);
            let id = format!("system-folder:{}", uuid::Uuid::now_v7());
            let position: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(position),0)+1 FROM system_folders \
                     WHERE deleted_at IS NULL AND parent_id IS ?1",
                    params![parent_id],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            tx.execute(
                "INSERT INTO system_folders(id,parent_id,title,position,created_at,updated_at) \
                 VALUES(?1,?2,?3,?4,?5,?5)",
                params![id, parent_id, title, position, now],
            )
            .map_err(map_sql_err)?;
            (id, title)
        }
    };
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "id": id, "title": title}))
}

pub(super) fn zone_rename(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let zone = zone_of(a)?;
    let raw_title = trimmed_title(a)?;
    let id = arg_str(a, "id").ok_or_else(|| invalid("对象不存在。"))?;
    let now = arg_now(a);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    // 固定默认容器与待办默认文件夹下的附属默认文件夹（日记、恢复）不可改名。
    let protected = match zone {
        "todo" if id == DEFAULT_TODO || is_attached_default(&tx, id)? => Some("默认文件夹"),
        "review" if id == DEFAULT_REVIEW => Some("默认牌组"),
        "system" if id == DEFAULT_SYSTEM => Some("默认体系"),
        _ => None,
    };
    if let Some(name) = protected {
        return Err(invalid(&format!("{name}不能改名")));
    }
    let (siblings_sql, live_sql) = match zone {
        "todo" => (
            TODO_SIBLINGS,
            "SELECT parent_id FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL",
        ),
        "review" => (
            REVIEW_SIBLINGS,
            "SELECT parent_id FROM review_decks WHERE id=?1 AND deleted_at IS NULL",
        ),
        _ => (
            SYSTEM_SIBLINGS,
            "SELECT parent_id FROM system_folders WHERE id=?1 AND deleted_at IS NULL",
        ),
    };
    let Some(parent_id) = live_parent(&tx, live_sql, id)? else {
        return Err(invalid("对象不存在。"));
    };
    let titles = sibling_titles(&tx, siblings_sql, parent_id.as_deref(), Some(id))?;
    let title = next_unique_name(raw_title, &titles);
    let changed = match zone {
        "todo" => tx.execute(
            "UPDATE nodes SET title=?1, updated_at=?2 \
             WHERE id=?3 AND kind='folder' AND deleted_at IS NULL",
            params![title, format_iso_utc(now), id],
        ),
        "review" => tx.execute(
            "UPDATE review_decks SET title=?1, updated_at=?2 \
             WHERE id=?3 AND deleted_at IS NULL",
            params![title, now, id],
        ),
        _ => tx.execute(
            "UPDATE system_folders SET title=?1, updated_at=?2 \
             WHERE id=?3 AND deleted_at IS NULL",
            params![title, now, id],
        ),
    }
    .map_err(map_sql_err)?;
    if changed == 0 {
        return Err(invalid("对象不存在。"));
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "title": title}))
}
