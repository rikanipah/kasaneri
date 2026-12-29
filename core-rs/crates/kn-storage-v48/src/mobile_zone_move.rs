//! 移动端容器移动与三区卡片移动（含子树级联）。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_zone::{arg_now, arg_str, exists, invalid, zone_of};
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

pub(super) const NODE_FOLDER_LIVE: &str =
    "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL)";
const DECK_LIVE: &str =
    "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)";
pub(super) const SYS_FOLDER_LIVE: &str =
    "SELECT EXISTS(SELECT 1 FROM system_folders WHERE id=?1 AND deleted_at IS NULL)";
const NODES_CHAIN: &str = "WITH RECURSIVE chain(id) AS (SELECT ?1 UNION \
    SELECT p.parent_id FROM nodes p JOIN chain c ON p.id=c.id WHERE p.parent_id IS NOT NULL) \
    SELECT EXISTS(SELECT 1 FROM chain WHERE id=?2)";
const DECKS_CHAIN: &str = "WITH RECURSIVE chain(id) AS (SELECT ?1 UNION \
    SELECT p.parent_id FROM review_decks p JOIN chain c ON p.id=c.id WHERE p.parent_id IS NOT NULL) \
    SELECT EXISTS(SELECT 1 FROM chain WHERE id=?2)";
const SYS_FOLDERS_CHAIN: &str = "WITH RECURSIVE chain(id) AS (SELECT ?1 UNION \
    SELECT p.parent_id FROM system_folders p JOIN chain c ON p.id=c.id WHERE p.parent_id IS NOT NULL) \
    SELECT EXISTS(SELECT 1 FROM chain WHERE id=?2)";
const SYS_CARDS_CHAIN: &str = "WITH RECURSIVE chain(id) AS (SELECT ?1 UNION \
    SELECT s.parent_card_id FROM system_cards s JOIN chain c ON s.node_id=c.id \
    WHERE s.parent_card_id IS NOT NULL) SELECT EXISTS(SELECT 1 FROM chain WHERE id=?2)";

macro_rules! ensure {
    ($cond:expr, $msg:expr) => {
        if !$cond {
            return Err(invalid($msg));
        }
    };
}

pub(super) fn move_node(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let zone = zone_of(a)?;
    let id = arg_str(a, "id").ok_or_else(|| invalid("对象不存在。"))?;
    let folder = a.get("folder").and_then(Value::as_bool).unwrap_or(false);
    let target = arg_str(a, "target");
    let mode = a.get("mode").and_then(Value::as_str).unwrap_or("child");
    let now = arg_now(a);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if folder {
        move_folder(&tx, zone, id, target, now)?;
    } else {
        match zone {
            "todo" => move_todo_card(&tx, id, target, mode, now)?,
            "review" => move_review_card(&tx, id, target, now)?,
            _ => move_system_card(&tx, id, target, mode, now)?,
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true}))
}

fn chain_contains(db: &Connection, sql: &str, start: &str, needle: &str) -> KnResult<bool> {
    db.query_row(sql, params![start, needle], |r| r.get(0))
        .map_err(map_sql_err)
}

fn card_kind(tx: &Connection, id: &str) -> KnResult<String> {
    tx.query_row(
        "SELECT kind FROM nodes WHERE id=?1 AND kind<>'folder' AND deleted_at IS NULL",
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)?
    .ok_or_else(|| invalid("对象不存在。"))
}

fn has_hold(db: &Connection, id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold')",
        [id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn move_folder(
    tx: &Connection,
    zone: &str,
    id: &str,
    target: Option<&str>,
    now: i64,
) -> KnResult<()> {
    ensure!(
        !matches!(
            id,
            "folder:unfiled" | "review-deck:default" | "system-folder:default"
        ),
        "该目录不能移动"
    );
    if zone == "todo" && crate::mobile_trash::is_attached_default(tx, id)? {
        return Err(invalid("该目录不能移动"));
    }
    let (live_sql, chain_sql, table) = match zone {
        "todo" => (NODE_FOLDER_LIVE, NODES_CHAIN, "nodes"),
        "review" => (DECK_LIVE, DECKS_CHAIN, "review_decks"),
        _ => (SYS_FOLDER_LIVE, SYS_FOLDERS_CHAIN, "system_folders"),
    };
    ensure!(exists(tx, live_sql, id)?, "对象不存在。");
    if let Some(tid) = target {
        ensure!(
            tid != id && !chain_contains(tx, chain_sql, tid, id)?,
            "不能移到自身或下级"
        );
        ensure!(exists(tx, live_sql, tid)?, "请选择有效的目标目录");
    }
    let name: String = tx
        .query_row(
            &format!("SELECT title FROM {table} WHERE id=?1"),
            [id],
            |row| row.get(0),
        )
        .map_err(map_sql_err)?;
    let title = crate::mobile_zone::destination_title(tx, table, id, target, &name)?;
    let sql = format!("UPDATE {table} SET parent_id=?1, updated_at=?2, title=?4 WHERE id=?3");
    if zone == "todo" {
        tx.execute(&sql, params![target, format_iso_utc(now), id, title])
            .map_err(map_sql_err)?;
    } else {
        tx.execute(&sql, params![target, now, id, title])
            .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(super) fn move_review_card(
    tx: &Connection,
    id: &str,
    target: Option<&str>,
    now: i64,
) -> KnResult<()> {
    let kind = card_kind(tx, id)?;
    ensure!(kind == "cloze", "请选择检测卡。");
    ensure!(!has_hold(tx, id)?, "留存卡片无法移动");
    let target = target.ok_or_else(|| invalid("请选择有效的目标牌组。"))?;
    ensure!(exists(tx, DECK_LIVE, target)?, "请选择有效的目标牌组。");
    let current: Option<String> = tx
        .query_row(
            "SELECT review_deck_id FROM review_cards WHERE node_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if current.as_deref() == Some(target) {
        return Ok(());
    }
    tx.execute(
        "UPDATE review_cards SET review_deck_id=?2, revision=revision+1, updated_at=?3 \
         WHERE node_id=?1",
        params![id, target, now],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE nodes SET revision=revision+1, updated_at=?2 WHERE id=?1",
        params![id, format_iso_utc(now)],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn move_system_card(
    tx: &Connection,
    id: &str,
    target: Option<&str>,
    mode: &str,
    now: i64,
) -> KnResult<()> {
    let kind = card_kind(tx, id)?;
    ensure!(!has_hold(tx, id)?, "留存卡片无法移动");
    let in_system = exists(
        tx,
        "SELECT EXISTS(SELECT 1 FROM system_cards WHERE node_id=?1)",
        id,
    )?;
    ensure!(kind == "material" || in_system, "仅提取卡可加入体系区。");
    let target = target.ok_or_else(|| invalid("请选择有效的目标体系或卡片"))?;
    let is_folder = exists(tx, SYS_FOLDER_LIVE, target)?;
    let mut new_parent: Option<String> = None;
    let new_folder: String;
    let mut reparent = false;
    if is_folder {
        new_folder = target.to_owned();
    } else {
        let card: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT sc.folder_id, sc.parent_card_id FROM system_cards sc \
                 JOIN nodes n ON n.id=sc.node_id \
                 WHERE sc.node_id=?1 AND n.deleted_at IS NULL AND n.kind<>'folder'",
                [target],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(map_sql_err)?;
        let Some((tf, tp)) = card else {
            return Err(invalid("请选择有效的目标体系或卡片"));
        };
        let tp_chain = match tp.as_deref() {
            Some(p) => chain_contains(tx, SYS_CARDS_CHAIN, p, id)?,
            None => false,
        };
        match mode {
            "sibling" => {
                ensure!(
                    tp.as_deref() != Some(id) && !tp_chain,
                    "无法移动到自身或自己的下级。"
                );
                new_folder = tf;
                new_parent = tp;
            }
            "parent" => {
                let bad = target == id
                    || chain_contains(tx, SYS_CARDS_CHAIN, id, target)?
                    || tp.as_deref() == Some(id)
                    || tp_chain;
                ensure!(!bad, "无法将下级设为上级。");
                new_folder = tf;
                new_parent = tp;
                reparent = true;
            }
            _ => {
                ensure!(
                    target != id && !chain_contains(tx, SYS_CARDS_CHAIN, target, id)?,
                    "无法移动到自身或自己的下级。"
                );
                new_folder = tf;
                new_parent = Some(target.to_owned());
            }
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) \
         VALUES(?1,?2,NULL,0,?3)",
        params![id, new_folder, now],
    )
    .map_err(map_sql_err)?;
    let position: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(position),0)+1 FROM system_cards \
             WHERE folder_id=?1 AND parent_card_id IS ?2 AND node_id<>?3",
            params![new_folder, new_parent, id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE system_cards SET folder_id=?2, parent_card_id=?3, position=?4, updated_at=?5 \
         WHERE node_id=?1",
        params![id, new_folder, new_parent, position, now],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "WITH RECURSIVE tree(nid) AS (SELECT ?1 UNION \
         SELECT sc.node_id FROM system_cards sc JOIN tree t ON sc.parent_card_id=t.nid) \
         UPDATE system_cards SET folder_id=?2, updated_at=?3 WHERE node_id IN (SELECT nid FROM tree)",
        params![id, new_folder, now],
    )
    .map_err(map_sql_err)?;
    if reparent {
        tx.execute(
            "UPDATE system_cards SET parent_card_id=?2, updated_at=?3 WHERE node_id=?1",
            params![target, id, now],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(super) fn move_todo_card(
    tx: &Connection,
    id: &str,
    target: Option<&str>,
    mode: &str,
    now: i64,
) -> KnResult<()> {
    let is_card = exists(
        tx,
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND kind<>'folder' AND deleted_at IS NULL)",
        id,
    )?;
    ensure!(is_card, "对象不存在。");
    ensure!(!has_hold(tx, id)?, "留存卡片无法移动");
    let target = target.ok_or_else(|| invalid("请选择有效的目标目录或卡片"))?;
    let iso = format_iso_utc(now);
    let is_folder = exists(tx, NODE_FOLDER_LIVE, target)?;
    let (new_folder, new_parent, reparent) = if is_folder {
        (target.to_owned(), Some(target.to_owned()), false)
    } else {
        let row: Option<(Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT folder_id, parent_id FROM nodes \
                 WHERE id=?1 AND kind<>'folder' AND deleted_at IS NULL",
                [target],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(map_sql_err)?;
        let Some((tf, tp)) = row else {
            return Err(invalid("请选择有效的目标目录或卡片"));
        };
        let tf = tf.ok_or_else(|| invalid("请选择有效的目标目录或卡片"))?;
        let tp_chain = match tp.as_deref() {
            Some(p) => chain_contains(tx, NODES_CHAIN, p, id)?,
            None => false,
        };
        match mode {
            "sibling" => {
                ensure!(tp.as_deref() != Some(id) && !tp_chain, "不能移到自身或下级");
                (tf, tp, false)
            }
            "parent" => {
                let bad = target == id
                    || chain_contains(tx, NODES_CHAIN, id, target)?
                    || tp.as_deref() == Some(id)
                    || tp_chain;
                ensure!(!bad, "不能移到自身或下级");
                (tf, tp, true)
            }
            _ => {
                ensure!(
                    target != id && !chain_contains(tx, NODES_CHAIN, target, id)?,
                    "不能移到自身或下级"
                );
                (tf, Some(target.to_owned()), false)
            }
        }
    };
    tx.execute(
        "UPDATE nodes SET parent_id=?1, folder_id=?2, revision=revision+1, updated_at=?3 \
         WHERE id=?4",
        params![new_parent, new_folder, iso, id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "WITH RECURSIVE tree(nid) AS (SELECT ?1 UNION \
         SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.nid WHERE n.deleted_at IS NULL) \
         UPDATE nodes SET folder_id=?2, revision=revision+1, updated_at=?3 \
         WHERE id IN (SELECT nid FROM tree) AND id<>?1 AND deleted_at IS NULL AND kind<>'folder'",
        params![id, new_folder, iso],
    )
    .map_err(map_sql_err)?;
    if reparent {
        tx.execute(
            "UPDATE nodes SET parent_id=?1, revision=revision+1, updated_at=?2 WHERE id=?3",
            params![id, iso, target],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}
