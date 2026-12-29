//! 挂载库三区删除/取消分类批次撤销：在事务内记录撤销日志，并在 5 分钟内按 token 整体恢复。
use crate::connection::map_sql_err;
use crate::mobile_trash::restore_tx;
use crate::mobile_zone::{arg_now, arg_str, invalid};
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

const KEY: &str = "mobileZoneUndo";
const TTL_MS: i64 = 5 * 60 * 1000;
const MAX_ENTRIES: usize = 8;
const DEFAULT_DECK: &str = "review-deck:default";
const DEFAULT_SYSTEM: &str = "system-folder:default";
const EXPIRED: &str = "这次删除已经无法撤销了。";
const CHANGED: &str = "下级分类已变化，无法撤销。";

fn load(db: &Connection) -> KnResult<Vec<Value>> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [KEY], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default())
}

fn save(db: &Connection, list: &[Value]) -> KnResult<()> {
    if list.is_empty() {
        db.execute("DELETE FROM settings WHERE key=?1", [KEY])
            .map_err(map_sql_err)?;
    } else {
        let sql = "INSERT INTO settings(key,value) VALUES(?1,?2) \
                   ON CONFLICT(key) DO UPDATE SET value=excluded.value";
        db.execute(sql, params![KEY, Value::Array(list.to_vec()).to_string()])
            .map_err(map_sql_err)?;
    }
    Ok(())
}

/// 记录一次删除/取消分类批次并返回撤销 token；仅保留最近 8 条未过期记录。
pub(super) fn record(tx: &Connection, mut entry: Value, now: i64) -> KnResult<String> {
    let token = format!("undo-{}", uuid::Uuid::now_v7().simple());
    entry["token"] = json!(token);
    entry["at"] = json!(now);
    let mut list = load(tx)?;
    list.retain(|item| {
        item["at"]
            .as_i64()
            .is_none_or(|at| now.saturating_sub(at) <= TTL_MS)
    });
    list.push(entry);
    if list.len() > MAX_ENTRIES {
        let drop_count = list.len() - MAX_ENTRIES;
        list.drain(0..drop_count);
    }
    save(tx, &list)?;
    Ok(token)
}

pub(super) fn undo(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let token = arg_str(a, "token").ok_or_else(|| invalid(EXPIRED))?;
    let now = arg_now(a);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut list = load(&tx)?;
    let Some(index) = list
        .iter()
        .position(|item| item["token"].as_str() == Some(token))
    else {
        return Err(invalid(EXPIRED));
    };
    let entry = list[index].clone();
    let at = entry["at"].as_i64().unwrap_or(0);
    if now < at || now.saturating_sub(at) > TTL_MS {
        return Err(invalid(EXPIRED));
    }
    match entry["zone"].as_str().unwrap_or_default() {
        "todo" => undo_todo(&tx, &entry, now)?,
        "review" => undo_review(&tx, &entry, now)?,
        "system" => undo_system(&tx, &entry, now)?,
        _ => return Err(invalid(EXPIRED)),
    }
    list.remove(index);
    save(&tx, &list)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "title": entry["title"].as_str().unwrap_or_default()}))
}

fn array<'a>(entry: &'a Value, key: &str) -> &'a [Value] {
    entry[key].as_array().map_or(&[], Vec::as_slice)
}

// 只记录被软删除操作关闭的排程和单删时被上提的直属子项，不复制卡片正文。
pub(super) fn todo_before(tx: &Connection, id: &str, single: bool) -> KnResult<Value> {
    let mut entry = json!({"id":id});
    if single {
        let mut stmt=tx.prepare("SELECT c.id, CASE WHEN c.kind='folder' THEN p.parent_id ELSE coalesce(p.parent_id,'folder:unfiled') END FROM nodes c JOIN nodes p ON c.parent_id=p.id WHERE p.id=?1 AND c.deleted_at IS NULL").map_err(map_sql_err)?;
        let children = stmt
            .query_map([id], |r| {
                Ok(json!([
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?
                ]))
            })
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?;
        entry["children"] = Value::Array(children);
    } else {
        let mut stmt=tx.prepare("WITH RECURSIVE tree(id) AS (SELECT ?1 UNION SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL)
            SELECT t.id, r.enabled, s.enabled FROM tree t LEFT JOIN review_cards r ON r.node_id=t.id LEFT JOIN reading_state s ON s.node_id=t.id WHERE r.enabled=1 OR s.enabled=1").map_err(map_sql_err)?;
        let enabled = stmt
            .query_map([id], |r| {
                Ok(json!([
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<bool>>(1)?,
                    r.get::<_, Option<bool>>(2)?
                ]))
            })
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?;
        entry["enabled"] = Value::Array(enabled);
    }
    Ok(entry)
}

fn undo_todo(tx: &Connection, entry: &Value, now: i64) -> KnResult<()> {
    for item in array(entry, "trashIds") {
        let id = item.as_str().ok_or_else(|| invalid(EXPIRED))?;
        let stamp:Option<i64>=tx.query_row("SELECT deleted_at FROM trash WHERE node_id=?1 AND restored_at IS NULL AND purged_at IS NULL",[id],|r|r.get(0)).optional().map_err(map_sql_err)?;
        if stamp.is_none() || stamp != entry["at"].as_i64() {
            return Err(invalid(CHANGED));
        }
        restore_tx(tx, id, now)?;
    }
    for child in array(entry, "children") {
        let id = child[0].as_str().ok_or_else(|| invalid(CHANGED))?;
        if tx.execute("UPDATE nodes SET parent_id=?2 WHERE id=?1 AND deleted_at IS NULL AND parent_id IS ?3",params![id,entry["id"].as_str(),child[1].as_str()]).map_err(map_sql_err)?!=1 {return Err(invalid(CHANGED));}
        tx.execute(crate::mobile_trash::SUBTREE_FOLDER_SQL, [id])
            .map_err(map_sql_err)?;
    }
    for card in array(entry, "enabled") {
        for (index, table) in [(1, "review_cards"), (2, "reading_state")] {
            if card[index] != true {
                continue;
            }
            let sql=format!("UPDATE {table} SET enabled=1, revision=revision+1 WHERE node_id=?1 AND EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND deleted_at IS NULL)");
            if tx.execute(&sql, [card[0].as_str()]).map_err(map_sql_err)? != 1 {
                return Err(invalid(CHANGED));
            }
        }
    }
    Ok(())
}

fn check_promoted(tx: &Connection, table: &str, entry: &Value) -> KnResult<()> {
    let orig = entry["origParent"].as_str().map(str::to_owned);
    let sql = format!("SELECT parent_id FROM {table} WHERE id=?1 AND deleted_at IS NULL");
    for item in array(entry, "promoted") {
        let id = item.as_str().ok_or_else(|| invalid(CHANGED))?;
        let row: Option<Option<String>> = tx
            .query_row(&sql, [id], |r| r.get(0))
            .optional()
            .map_err(map_sql_err)?;
        if row != Some(orig.clone()) {
            return Err(invalid(CHANGED));
        }
    }
    Ok(())
}

fn restore_containers(tx: &Connection, table: &str, entry: &Value, now: i64) -> KnResult<()> {
    let items = array(entry, "containers");
    let restoring: HashSet<&str> = items
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    let live_sql =
        format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1 AND deleted_at IS NULL)");
    let sql = format!(
        "UPDATE {table} SET deleted_at=NULL, parent_id=?2, title=?3, position=?4, updated_at=?5 \
         WHERE id=?1 AND deleted_at IS NOT NULL"
    );
    for item in items {
        let id = item["id"].as_str().unwrap_or_default();
        let parent = match item["parentId"].as_str() {
            Some(pid) if restoring.contains(pid) => Some(pid),
            Some(pid)
                if tx
                    .query_row(&live_sql, [pid], |r| r.get::<_, bool>(0))
                    .map_err(map_sql_err)? =>
            {
                Some(pid)
            }
            _ => None,
        };
        let title = crate::mobile_zone::destination_title(
            tx,
            table,
            id,
            parent,
            item["title"].as_str().unwrap_or_default(),
        )?;
        let restored = tx
            .execute(
                &sql,
                params![
                    id,
                    parent,
                    title,
                    item["position"].as_i64().unwrap_or(0),
                    now,
                ],
            )
            .map_err(map_sql_err)?;
        if restored != 1 {
            return Err(invalid(CHANGED));
        }
    }
    Ok(())
}

fn restore_promoted(tx: &Connection, table: &str, entry: &Value, now: i64) -> KnResult<()> {
    let root = entry["id"].as_str().unwrap_or_default();
    let sql = format!(
        "UPDATE {table} SET parent_id=?2, updated_at=?3 WHERE id=?1 AND deleted_at IS NULL"
    );
    for item in array(entry, "promoted") {
        if let Some(id) = item.as_str() {
            tx.execute(&sql, params![id, root, now])
                .map_err(map_sql_err)?;
        }
    }
    Ok(())
}

fn conflict(count: usize) -> kn_kernel::KnError {
    invalid(&format!("{count} 张卡片归属已变化，无法撤销。"))
}

/// 取消分类后卡片应仍存活且归回默认容器；期间被移卡、删除或改型则整批拒绝，绝不覆盖。
fn verify_review_cards(tx: &Connection, entry: &Value) -> KnResult<()> {
    let sql = "SELECT r.review_deck_id, n.deleted_at, n.kind FROM review_cards r \
               JOIN nodes n ON n.id=r.node_id WHERE r.node_id=?1";
    let mut conflicts = 0usize;
    for item in array(entry, "cards") {
        let id = item["id"].as_str().unwrap_or_default();
        let row: Option<(String, Option<String>, String)> = tx
            .query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()
            .map_err(map_sql_err)?;
        let ok = matches!(row, Some((ref deck, None, ref kind))
            if deck == DEFAULT_DECK && kind == "cloze");
        if !ok {
            conflicts += 1;
        }
    }
    if conflicts > 0 {
        return Err(conflict(conflicts));
    }
    Ok(())
}

fn verify_system_cards(tx: &Connection, entry: &Value) -> KnResult<()> {
    let removed: HashSet<&str> = array(entry, "containers")
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    let sql = "SELECT s.folder_id, s.parent_card_id, n.deleted_at, n.kind FROM system_cards s \
               JOIN nodes n ON n.id=s.node_id WHERE s.node_id=?1";
    let mut conflicts = 0usize;
    for item in array(entry, "cards") {
        let id = item["id"].as_str().unwrap_or_default();
        let orig = item["folderId"].as_str().unwrap_or_default();
        let expected = if removed.contains(orig) {
            DEFAULT_SYSTEM
        } else {
            orig
        };
        let row: Option<(String, Option<String>, Option<String>, String)> = tx
            .query_row(sql, [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()
            .map_err(map_sql_err)?;
        let ok = matches!(row, Some((ref folder, None, None, ref kind))
            if folder == expected && kind == "material");
        if !ok {
            conflicts += 1;
        }
    }
    if conflicts > 0 {
        return Err(conflict(conflicts));
    }
    Ok(())
}

fn undo_review(tx: &Connection, entry: &Value, now: i64) -> KnResult<()> {
    check_promoted(tx, "review_decks", entry)?;
    verify_review_cards(tx, entry)?;
    restore_containers(tx, "review_decks", entry, now)?;
    restore_promoted(tx, "review_decks", entry, now)?;
    let card_sql = "UPDATE review_cards SET review_deck_id=?2, revision=revision+1, updated_at=?3 \
                    WHERE node_id=?1 AND EXISTS(SELECT 1 FROM nodes n \
                    WHERE n.id=?1 AND n.deleted_at IS NULL AND n.kind='cloze')";
    for item in array(entry, "cards") {
        tx.execute(
            card_sql,
            params![
                item["id"].as_str().unwrap_or_default(),
                item["deckId"].as_str().unwrap_or_default(),
                now,
            ],
        )
        .map_err(map_sql_err)?;
    }
    let setting_sql = "INSERT OR REPLACE INTO deck_settings(folder_id, overrides, updated_at) \
                       VALUES(?1, ?2, ?3)";
    for item in array(entry, "deckSettings") {
        tx.execute(
            setting_sql,
            params![
                item["folderId"].as_str().unwrap_or_default(),
                item["overrides"].as_str().unwrap_or("{}"),
                item["updatedAt"].as_i64().unwrap_or(0),
            ],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

fn undo_system(tx: &Connection, entry: &Value, now: i64) -> KnResult<()> {
    check_promoted(tx, "system_folders", entry)?;
    verify_system_cards(tx, entry)?;
    restore_containers(tx, "system_folders", entry, now)?;
    restore_promoted(tx, "system_folders", entry, now)?;
    let card_sql = "UPDATE system_cards SET folder_id=?2, parent_card_id=?3, updated_at=?4 \
                    WHERE node_id=?1 AND EXISTS(SELECT 1 FROM nodes n \
                    WHERE n.id=?1 AND n.deleted_at IS NULL AND n.kind='material')";
    for item in array(entry, "cards") {
        tx.execute(
            card_sql,
            params![
                item["id"].as_str().unwrap_or_default(),
                item["folderId"].as_str().unwrap_or_default(),
                item["parentCardId"].as_str(),
                now,
            ],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}
