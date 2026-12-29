//! 挂载库整树选择写入序列落盘：在单事务内按顺序应用容器、归属、父子、位置、顺序与卡片删除。
//! 输入为共享 Rust 纯计划 `planTreeSelection` 输出的 `writes`，不在此重算冲突或计划。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_zone::arg_now;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

#[path = "mobile_structure_write_cards.rs"]
mod cards;
#[cfg(test)]
#[path = "mobile_structure_write_tests.rs"]
mod tests;

const DEFAULT_SYSTEM: &str = "system-folder:default";
const DEFAULT_REVIEW: &str = "review-deck:default";
const TRASH_UPSERT: &str = "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,restored_at,purged_at) \
    VALUES(?1,?2,?3,?4,?5,NULL,NULL) ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,\
    parent_id=excluded.parent_id,kind=excluded.kind,title=excluded.title,restored_at=NULL,purged_at=NULL";

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

fn text<'a>(a: &'a Value, key: &str) -> Option<&'a str> {
    a.get(key).and_then(Value::as_str)
}

fn required_str<'a>(a: &'a Value, key: &str) -> KnResult<&'a str> {
    text(a, key)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("写入缺少标识"))
}

fn opt_text(a: &Value, key: &str) -> Option<String> {
    a.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn partition_of(a: &Value) -> KnResult<&str> {
    match text(a, "partition") {
        Some(zone @ ("todo" | "system" | "memory")) => Ok(zone),
        _ => Err(invalid("无效的分区")),
    }
}

fn node_exists(tx: &Connection, id: &str) -> KnResult<bool> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1)",
        [id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn live_kind(tx: &Connection, id: &str) -> KnResult<Option<String>> {
    tx.query_row(
        "SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL",
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

fn next_folder_position(tx: &Connection, parent: Option<&str>, exclude: &str) -> KnResult<i64> {
    tx.query_row(
        "SELECT COALESCE(MAX(position),0)+1 FROM nodes WHERE kind='folder' \
         AND deleted_at IS NULL AND parent_id IS ?1 AND id<>?2",
        params![parent, exclude],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn next_table_position(
    tx: &Connection,
    table: &str,
    parent: Option<&str>,
    exclude: &str,
) -> KnResult<i64> {
    tx.query_row(
        &format!(
            "SELECT COALESCE(MAX(position),0)+1 FROM {table} \
             WHERE deleted_at IS NULL AND parent_id IS ?1 AND id<>?2"
        ),
        params![parent, exclude],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn apply_container(tx: &Connection, zone: &str, a: &Value, now: i64, iso: &str) -> KnResult<()> {
    let id = required_str(a, "id")?;
    let parent = opt_text(a, "parent");
    let title = opt_text(a, "title");
    match zone {
        "todo" => {
            let existing: Option<(String, Option<String>)> = tx
                .query_row("SELECT kind,parent_id FROM nodes WHERE id=?1", [id], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()
                .map_err(map_sql_err)?;
            if let Some((kind, old_parent)) = existing {
                if kind != "folder" {
                    return Err(invalid("容器写入目标不是文件夹"));
                }
                if old_parent.as_deref() == parent.as_deref() {
                    tx.execute(
                        "UPDATE nodes SET parent_id=?2,title=COALESCE(?3,title),\
                         deleted_at=NULL,updated_at=?4 WHERE id=?1",
                        params![id, parent, title, iso],
                    )
                    .map_err(map_sql_err)?;
                } else {
                    let position = next_folder_position(tx, parent.as_deref(), id)?;
                    tx.execute(
                        "UPDATE nodes SET parent_id=?2,position=?3,title=COALESCE(?4,title),\
                         deleted_at=NULL,updated_at=?5 WHERE id=?1",
                        params![id, parent, position, title, iso],
                    )
                    .map_err(map_sql_err)?;
                }
            } else {
                let name = title.unwrap_or_else(|| id.to_owned());
                let position = next_folder_position(tx, parent.as_deref(), id)?;
                tx.execute(
                    "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
                     VALUES(?1,?2,'folder',?3,?4,?5,?5,NULL)",
                    params![id, parent, name, position, iso],
                )
                .map_err(map_sql_err)?;
            }
        }
        "system" | "memory" => {
            let table = if zone == "system" {
                "system_folders"
            } else {
                "review_decks"
            };
            let existing: Option<Option<String>> = tx
                .query_row(
                    &format!("SELECT parent_id FROM {table} WHERE id=?1"),
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(map_sql_err)?;
            if let Some(old_parent) = existing {
                if old_parent.as_deref() == parent.as_deref() {
                    tx.execute(
                        &format!(
                            "UPDATE {table} SET parent_id=?2,title=COALESCE(?3,title),\
                             deleted_at=NULL,updated_at=?4 WHERE id=?1"
                        ),
                        params![id, parent, title, now],
                    )
                    .map_err(map_sql_err)?;
                } else {
                    let position = next_table_position(tx, table, parent.as_deref(), id)?;
                    tx.execute(
                        &format!(
                            "UPDATE {table} SET parent_id=?2,position=?3,title=COALESCE(?4,title),\
                             deleted_at=NULL,updated_at=?5 WHERE id=?1"
                        ),
                        params![id, parent, position, title, now],
                    )
                    .map_err(map_sql_err)?;
                }
            } else {
                let name = title.unwrap_or_else(|| id.to_owned());
                let position = next_table_position(tx, table, parent.as_deref(), id)?;
                tx.execute(
                    &format!(
                        "INSERT INTO {table}(id,parent_id,title,position,created_at,updated_at,deleted_at) \
                         VALUES(?1,?2,?3,?4,?5,?5,NULL)"
                    ),
                    params![id, parent, name, position, now],
                )
                .map_err(map_sql_err)?;
            }
        }
        _ => return Err(invalid("无效的分区")),
    }
    Ok(())
}

fn apply_container_delete(
    tx: &Connection,
    zone: &str,
    a: &Value,
    now: i64,
    iso: &str,
) -> KnResult<()> {
    let id = required_str(a, "id")?;
    match zone {
        "todo" => {
            tx.execute(
                "UPDATE nodes SET deleted_at=?2,updated_at=?2 WHERE id=?1 AND kind='folder' AND deleted_at IS NULL",
                params![id, iso],
            )
            .map_err(map_sql_err)?;
        }
        "system" | "memory" => {
            let table = if zone == "system" {
                "system_folders"
            } else {
                "review_decks"
            };
            tx.execute(
                &format!("UPDATE {table} SET deleted_at=?2,updated_at=?3 WHERE id=?1 AND deleted_at IS NULL"),
                params![id, now, now],
            )
            .map_err(map_sql_err)?;
        }
        _ => return Err(invalid("无效的分区")),
    }
    Ok(())
}

fn delete_card(tx: &Connection, a: &Value, now: i64, iso: &str) -> KnResult<()> {
    let id = required_str(a, "id")?;
    let row: Option<(Option<String>, String, String)> = tx
        .query_row(
            "SELECT parent_id,kind,title FROM nodes WHERE id=?1 AND deleted_at IS NULL",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((parent_id, kind, title)) = row else {
        return Ok(());
    };
    if kind == "folder" {
        return Err(invalid("删除写入只作用于卡片"));
    }
    tx.execute(
        "UPDATE nodes SET deleted_at=?2,updated_at=?2 WHERE id=?1 AND deleted_at IS NULL",
        params![id, iso],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?1 AND enabled<>0",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=?1 AND enabled<>0",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "DELETE FROM settings WHERE key='trashClearBatch:'||?1",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(TRASH_UPSERT, params![id, now, parent_id, kind, title])
        .map_err(map_sql_err)?;
    Ok(())
}

/// 仅在同组内重分配本次参与换序的真实位置，不把跨类型的稠密排名当作位置。
fn reorder_slots(tx: &Connection, writes: &[Value]) -> KnResult<()> {
    use std::collections::BTreeMap;
    let mut groups = BTreeMap::new();
    for item in writes {
        let container = match text(item, "type") {
            Some("container") => true,
            Some("placeCard" | "restoreCard") => false,
            _ => continue,
        };
        let Some(order) = item["order"].as_i64() else {
            continue;
        };
        let zone = partition_of(item)?;
        let (table, key, parent, live) = match (zone, container) {
            ("todo", _) => ("nodes", "id", "parent_id", "deleted_at IS NULL"),
            ("system", true) => ("system_folders", "id", "parent_id", "deleted_at IS NULL"),
            ("memory", true) => ("review_decks", "id", "parent_id", "deleted_at IS NULL"),
            ("system", false) => (
                "system_cards",
                "node_id",
                "COALESCE(parent_card_id,folder_id)",
                "1",
            ),
            _ => continue,
        };
        let id = required_str(item, "id")?;
        let row = tx
            .prepare_cached(&format!(
                "SELECT {parent},position FROM {table} WHERE {key}=?1 AND {live}"
            ))
            .map_err(map_sql_err)?
            .query_row([id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?))
            })
            .optional()
            .map_err(map_sql_err)?;
        if let Some((parent, position)) = row {
            groups
                .entry((table, key, container, parent))
                .or_insert_with(BTreeMap::new)
                .insert(id, (order, position));
        }
    }
    for ((table, key, _, _), items) in groups {
        if items.len() < 2 {
            continue;
        }
        let mut slots: Vec<_> = items.values().map(|&(_, pos)| pos).collect();
        slots.sort_unstable();
        let mut target: Vec<_> = items.into_iter().collect();
        target.sort_by_key(|&(id, (order, _))| (order, id));
        // 不完整或重复的排名不能确定兄弟相对顺序。
        if target.windows(2).any(|pair| pair[0].1 .0 == pair[1].1 .0) {
            continue;
        }
        let mut update = tx
            .prepare_cached(&format!("UPDATE {table} SET position=?1 WHERE {key}=?2"))
            .map_err(map_sql_err)?;
        for ((id, (_, old)), position) in target.into_iter().zip(slots) {
            if old != position {
                update.execute(params![position, id]).map_err(map_sql_err)?;
            }
        }
    }
    Ok(())
}

/// 应用整树选择写入序列：单事务原子落盘，失败整体回滚。
pub(super) fn apply(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let writes = args
        .get("writes")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("writes 必须为数组"))?;
    let now = arg_now(args);
    let iso = format_iso_utc(now);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    for item in writes {
        if !item.is_object() {
            return Err(invalid("写入项必须为对象"));
        }
        let kind = text(item, "type").ok_or_else(|| invalid("写入缺少类型"))?;
        match kind {
            "deleteCard" => delete_card(&tx, item, now, &iso)?,
            _ => {
                let zone = partition_of(item)?;
                match kind {
                    "container" => apply_container(&tx, zone, item, now, &iso)?,
                    "containerDelete" => apply_container_delete(&tx, zone, item, now, &iso)?,
                    "restoreCard" => cards::restore_card(&tx, zone, item, now, &iso)?,
                    "placeCard" => cards::place_card(&tx, zone, item, now, &iso)?,
                    "removeCard" => cards::remove_card(&tx, zone, item, now, &iso)?,
                    _ => return Err(invalid("未知结构写入类型")),
                }
            }
        }
    }
    reorder_slots(&tx, writes)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "applied": writes.len()}))
}
