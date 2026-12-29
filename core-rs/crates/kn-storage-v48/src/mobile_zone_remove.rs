//! 移动端三区容器删除与取消分类：复习区/体系区取消分类（不删卡、不入回收站），待办目录复用回收站；
//! 每次删除/取消分类记录批次撤销日志，由本模块导出的 `undo` 在有效期内整体恢复。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_trash::{is_attached_default, trash_move_one};
use crate::mobile_zone::{arg_now, arg_str, invalid, zone_of};
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

#[path = "mobile_zone_undo.rs"]
mod zone_undo;

/// 三区删除/取消分类批次撤销；由 `mobile.rs` 的 `mobileZoneUndo` 分发调用。
pub(crate) fn undo(db: &mut Connection, a: &Value) -> KnResult<Value> {
    zone_undo::undo(db, a)
}

const DEFAULT_DECK: &str = "review-deck:default";
const DEFAULT_SYSTEM: &str = "system-folder:default";
const REVIEW_TREE: &str = "WITH RECURSIVE tree(id) AS (SELECT ?1 UNION ALL \
    SELECT d.id FROM review_decks d JOIN tree t ON d.parent_id=t.id WHERE d.deleted_at IS NULL)";
const SYSTEM_TREE: &str = "WITH RECURSIVE tree(id) AS (SELECT ?1 UNION ALL \
    SELECT f.id FROM system_folders f JOIN tree t ON f.parent_id=t.id WHERE f.deleted_at IS NULL)";
const MSG_REVIEW_MISSING: &str = "默认牌组不存在";
const MSG_SYSTEM_MISSING: &str = "默认文件夹不存在";

pub(super) fn zone_remove(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let zone = zone_of(a)?;
    let id = arg_str(a, "id").ok_or_else(|| invalid("对象不存在。"))?;
    let single = a.get("single").and_then(Value::as_bool).unwrap_or(false);
    let now = arg_now(a);
    if zone == "todo" {
        return remove_todo(db, id, single, now);
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let (title, patch) = match zone {
        "review" => remove_review(&tx, id, single, now)?,
        _ => remove_system(&tx, id, single, now)?,
    };
    let token = zone_undo::record(&tx, patch, now)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "title": title, "undoToken": token}))
}

fn remove_todo(db: &mut Connection, id: &str, single: bool, now: i64) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if id == "folder:unfiled" && single {
        return Err(invalid("默认文件夹不能删除"));
    }
    let title: Option<String> = tx
        .query_row(
            "SELECT title FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some(title) = title else {
        return Err(invalid("对象不存在。"));
    };
    if single && is_attached_default(&tx, id)? {
        return Err(invalid("默认文件夹不能删除"));
    }
    let now = crate::mobile_trash_batch::stamp(&tx, id, now)?;
    let iso = format_iso_utc(now);
    let mut entry = zone_undo::todo_before(&tx, id, single)?;
    let trash_ids = trash_move_one(&tx, id, single, now, &iso)?;
    entry["trashIds"] = json!(trash_ids);
    entry["title"] = json!(title);
    entry["zone"] = json!("todo");
    let token = zone_undo::record(&tx, entry, now)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "title": title, "undoToken": token}))
}

fn exists_id(tx: &Connection, sql: &str, id: &str) -> KnResult<bool> {
    tx.query_row(sql, [id], |r| r.get(0)).map_err(map_sql_err)
}

fn ids(tx: &Connection, sql: &str, id: &str) -> KnResult<Vec<String>> {
    let mut stmt = tx.prepare(sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([id], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

fn containers(tx: &Connection, tree: Option<&str>, table: &str, id: &str) -> KnResult<Vec<Value>> {
    let sql = match tree {
        Some(tree) => format!(
            "{tree} SELECT id,parent_id,title,position FROM {table} \
             WHERE id IN (SELECT id FROM tree) ORDER BY id"
        ),
        None => format!("SELECT id,parent_id,title,position FROM {table} WHERE id=?1 ORDER BY id"),
    };
    let mut stmt = tx.prepare(&sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "parentId": r.get::<_, Option<String>>(1)?,
                "title": r.get::<_, String>(2)?,
                "position": r.get::<_, i64>(3)?,
            }))
        })
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

fn review_cards(tx: &Connection, tree: Option<&str>, id: &str) -> KnResult<Vec<Value>> {
    let sql = match tree {
        Some(tree) => format!(
            "{tree} SELECT r.node_id,r.review_deck_id FROM review_cards r \
             JOIN nodes n ON n.id=r.node_id WHERE r.review_deck_id IN (SELECT id FROM tree) \
             AND n.deleted_at IS NULL AND n.kind='cloze' ORDER BY r.node_id"
        ),
        None => "SELECT r.node_id,r.review_deck_id FROM review_cards r \
                 JOIN nodes n ON n.id=r.node_id WHERE r.review_deck_id=?1 \
                 AND n.deleted_at IS NULL AND n.kind='cloze' ORDER BY r.node_id"
            .to_owned(),
    };
    let mut stmt = tx.prepare(&sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "deckId": r.get::<_, String>(1)?,
            }))
        })
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

fn deck_settings(tx: &Connection, tree: Option<&str>, id: &str) -> KnResult<Vec<Value>> {
    let sql = match tree {
        Some(tree) => format!(
            "{tree} SELECT folder_id,overrides,updated_at FROM deck_settings \
             WHERE folder_id IN (SELECT id FROM tree) ORDER BY folder_id"
        ),
        None => "SELECT folder_id,overrides,updated_at FROM deck_settings \
                 WHERE folder_id=?1 ORDER BY folder_id"
            .to_owned(),
    };
    let mut stmt = tx.prepare(&sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([id], |r| {
            Ok(json!({
                "folderId": r.get::<_, String>(0)?,
                "overrides": r.get::<_, String>(1)?,
                "updatedAt": r.get::<_, i64>(2)?,
            }))
        })
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

fn system_cards(tx: &Connection, tree: Option<&str>, id: &str) -> KnResult<Vec<Value>> {
    let sql = match tree {
        Some(tree) => format!(
            "{tree} SELECT s.node_id,s.folder_id,s.parent_card_id FROM system_cards s \
             JOIN nodes n ON n.id=s.node_id WHERE (s.folder_id IN (SELECT id FROM tree) \
             OR s.parent_card_id IN (SELECT node_id FROM system_cards \
             WHERE folder_id IN (SELECT id FROM tree))) \
             AND n.deleted_at IS NULL AND n.kind='material' ORDER BY s.node_id"
        ),
        None => "SELECT s.node_id,s.folder_id,s.parent_card_id FROM system_cards s \
                 JOIN nodes n ON n.id=s.node_id WHERE (s.folder_id=?1 OR s.parent_card_id IN \
                 (SELECT node_id FROM system_cards WHERE folder_id=?1)) \
                 AND n.deleted_at IS NULL AND n.kind='material' ORDER BY s.node_id"
            .to_owned(),
    };
    let mut stmt = tx.prepare(&sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "folderId": r.get::<_, String>(1)?,
                "parentCardId": r.get::<_, Option<String>>(2)?,
            }))
        })
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

fn remove_review(tx: &Connection, id: &str, single: bool, now: i64) -> KnResult<(String, Value)> {
    if id == DEFAULT_DECK {
        return Err(invalid("默认牌组不能取消"));
    }
    let row: Option<(Option<String>, String)> = tx
        .query_row(
            "SELECT parent_id, title FROM review_decks WHERE id=?1 AND deleted_at IS NULL",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((orig_parent, title)) = row else {
        return Err(invalid("对象不存在。"));
    };
    let default_live = exists_id(
        tx,
        "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)",
        DEFAULT_DECK,
    )?;
    let has_cards = if single {
        exists_id(
            tx,
            "SELECT EXISTS(SELECT 1 FROM review_cards r JOIN nodes n ON n.id=r.node_id \
             WHERE r.review_deck_id=?1 AND n.kind='cloze' AND n.deleted_at IS NULL)",
            id,
        )?
    } else {
        exists_id(
            tx,
            &format!(
                "{REVIEW_TREE} SELECT EXISTS(SELECT 1 FROM review_cards r \
                 JOIN nodes n ON n.id=r.node_id WHERE r.review_deck_id IN (SELECT id FROM tree) \
                 AND n.kind='cloze' AND n.deleted_at IS NULL)"
            ),
            id,
        )?
    };
    if has_cards && !default_live {
        return Err(invalid(MSG_REVIEW_MISSING));
    }
    let tree = if single { None } else { Some(REVIEW_TREE) };
    let removed = containers(tx, tree, "review_decks", id)?;
    let promoted = if single {
        ids(
            tx,
            "SELECT id FROM review_decks WHERE parent_id=?1 AND deleted_at IS NULL \
             ORDER BY position, id",
            id,
        )?
    } else {
        Vec::new()
    };
    let cards = review_cards(tx, tree, id)?;
    let settings = deck_settings(tx, tree, id)?;
    if single {
        tx.execute(
            "UPDATE review_decks SET parent_id=?1, updated_at=?2 \
             WHERE parent_id=?3 AND deleted_at IS NULL",
            params![orig_parent, now, id],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "UPDATE review_cards SET review_deck_id=?1, revision=revision+1, updated_at=?2 \
             WHERE review_deck_id=?3",
            params![DEFAULT_DECK, now, id],
        )
        .map_err(map_sql_err)?;
        tx.execute("DELETE FROM deck_settings WHERE folder_id=?1", [id])
            .map_err(map_sql_err)?;
        tx.execute(
            "UPDATE review_decks SET deleted_at=?1, updated_at=?1 WHERE id=?2",
            params![now, id],
        )
        .map_err(map_sql_err)?;
    } else {
        let cards_sql = format!(
            "{REVIEW_TREE} UPDATE review_cards SET review_deck_id=?2, \
             revision=revision+1, updated_at=?3 WHERE review_deck_id IN (SELECT id FROM tree)"
        );
        tx.execute(&cards_sql, params![id, DEFAULT_DECK, now])
            .map_err(map_sql_err)?;
        let settings_sql = format!(
            "{REVIEW_TREE} DELETE FROM deck_settings WHERE folder_id IN (SELECT id FROM tree)"
        );
        tx.execute(&settings_sql, [id]).map_err(map_sql_err)?;
        let decks_sql = format!(
            "{REVIEW_TREE} UPDATE review_decks SET deleted_at=?2, updated_at=?2 \
             WHERE id IN (SELECT id FROM tree)"
        );
        tx.execute(&decks_sql, params![id, now])
            .map_err(map_sql_err)?;
    }
    let entry = json!({
        "zone": "review", "id": id, "title": title.clone(), "single": single,
        "origParent": orig_parent, "promoted": promoted,
        "containers": removed, "cards": cards, "deckSettings": settings,
    });
    Ok((title, entry))
}

fn remove_system(tx: &Connection, id: &str, single: bool, now: i64) -> KnResult<(String, Value)> {
    if id == DEFAULT_SYSTEM {
        return Err(invalid("默认体系不能取消"));
    }
    let row: Option<(Option<String>, String)> = tx
        .query_row(
            "SELECT parent_id, title FROM system_folders WHERE id=?1 AND deleted_at IS NULL",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((orig_parent, title)) = row else {
        return Err(invalid("对象不存在。"));
    };
    let default_live = exists_id(
        tx,
        "SELECT EXISTS(SELECT 1 FROM system_folders WHERE id=?1 AND deleted_at IS NULL)",
        DEFAULT_SYSTEM,
    )?;
    let has_cards = if single {
        exists_id(
            tx,
            "SELECT EXISTS(SELECT 1 FROM system_cards s JOIN nodes n ON n.id=s.node_id \
             WHERE s.folder_id=?1 AND n.kind='material' AND n.deleted_at IS NULL)",
            id,
        )?
    } else {
        exists_id(
            tx,
            &format!(
                "{SYSTEM_TREE} SELECT EXISTS(SELECT 1 FROM system_cards s \
                 JOIN nodes n ON n.id=s.node_id WHERE s.folder_id IN (SELECT id FROM tree) \
                 AND n.kind='material' AND n.deleted_at IS NULL)"
            ),
            id,
        )?
    };
    if has_cards && !default_live {
        return Err(invalid(MSG_SYSTEM_MISSING));
    }
    let tree = if single { None } else { Some(SYSTEM_TREE) };
    let removed = containers(tx, tree, "system_folders", id)?;
    let promoted = if single {
        ids(
            tx,
            "SELECT id FROM system_folders WHERE parent_id=?1 AND deleted_at IS NULL \
             ORDER BY position, id",
            id,
        )?
    } else {
        Vec::new()
    };
    let cards = system_cards(tx, tree, id)?;
    if single {
        tx.execute(
            "UPDATE system_folders SET parent_id=?1, updated_at=?2 \
             WHERE parent_id=?3 AND deleted_at IS NULL",
            params![orig_parent, now, id],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "UPDATE system_cards SET parent_card_id=NULL, updated_at=?1 \
             WHERE parent_card_id IN (SELECT node_id FROM system_cards WHERE folder_id=?2)",
            params![now, id],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "UPDATE system_cards SET folder_id=?1, parent_card_id=NULL, updated_at=?2 \
             WHERE folder_id=?3",
            params![DEFAULT_SYSTEM, now, id],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "UPDATE system_folders SET deleted_at=?1, updated_at=?1 WHERE id=?2",
            params![now, id],
        )
        .map_err(map_sql_err)?;
    } else {
        let clear_sql = format!(
            "{SYSTEM_TREE} UPDATE system_cards SET parent_card_id=NULL, updated_at=?2 \
             WHERE parent_card_id IN (SELECT node_id FROM system_cards \
             WHERE folder_id IN (SELECT id FROM tree))"
        );
        tx.execute(&clear_sql, params![id, now])
            .map_err(map_sql_err)?;
        let cards_sql = format!(
            "{SYSTEM_TREE} UPDATE system_cards SET folder_id=?2, parent_card_id=NULL, \
             updated_at=?3 WHERE folder_id IN (SELECT id FROM tree)"
        );
        tx.execute(&cards_sql, params![id, DEFAULT_SYSTEM, now])
            .map_err(map_sql_err)?;
        let folders_sql = format!(
            "{SYSTEM_TREE} UPDATE system_folders SET deleted_at=?2, updated_at=?2 \
             WHERE id IN (SELECT id FROM tree)"
        );
        tx.execute(&folders_sql, params![id, now])
            .map_err(map_sql_err)?;
    }
    let entry = json!({
        "zone": "system", "id": id, "title": title.clone(), "single": single,
        "origParent": orig_parent, "promoted": promoted,
        "containers": removed, "cards": cards,
    });
    Ok((title, entry))
}
