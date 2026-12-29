//! 浏览器批量操作：一次跨桥、一次写事务；在同一个快照校验完整选区。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_zone::{arg_now, exists, invalid};
use crate::mobile_zone_move as moves;
use kn_domain::search_prefix::tag_from_label;
use kn_kernel::KnResult;
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

// 从选区向下遍历一次。父子同选时子卡随父卡移动，不能把子卡也挂到目标目录根部。
const TODO_CHILDREN: &str = "WITH RECURSIVE descendants(id) AS (
    SELECT n.id FROM json_each(?1) j JOIN nodes n ON n.parent_id=j.value
    UNION SELECT n.id FROM descendants d JOIN nodes n ON n.parent_id=d.id)
    SELECT value FROM json_each(?1) WHERE value IN (SELECT id FROM descendants)";
const SYSTEM_CHILDREN: &str = "WITH RECURSIVE descendants(id) AS (
    SELECT s.node_id FROM json_each(?1) j JOIN system_cards s ON s.parent_card_id=j.value
    UNION SELECT s.node_id FROM descendants d JOIN system_cards s ON s.parent_card_id=d.id)
    SELECT value FROM json_each(?1) WHERE value IN (SELECT id FROM descendants)";

fn selection(db: &Connection, raw: &str) -> KnResult<Vec<(String, bool)>> {
    let mut stmt = db.prepare("SELECT n.id, EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='hold')
        FROM json_each(?1) j LEFT JOIN nodes n ON n.id=j.value AND n.kind<>'folder' AND n.deleted_at IS NULL")
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([raw]).map_err(map_sql_err)?;
    let mut cards = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let id = row
            .get::<_, Option<String>>(0)
            .map_err(map_sql_err)?
            .ok_or_else(|| invalid("所选卡片已变化，请刷新后重试。"))?;
        cards.push((id, row.get(1).map_err(map_sql_err)?));
    }
    Ok(cards)
}

fn tags(
    db: &Connection,
    cards: &[(String, bool)],
    value: &str,
    add: bool,
    now: i64,
) -> KnResult<()> {
    let mut seen = HashSet::new();
    let tags: Vec<_> = value
        .split_whitespace()
        .map(tag_from_label)
        .map(|t| t.chars().take(40).collect::<String>())
        .filter(|t| seen.insert(t.clone()))
        .collect();
    if tags.is_empty() {
        return Err(invalid("请输入至少一个标签。"));
    }
    if tags.iter().any(|t| matches!(t.as_str(), "hold" | "buried")) {
        return Err(invalid("请使用留存判断操作切换状态。"));
    }
    let mut change = db
        .prepare(if add {
            "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,?2)"
        } else {
            "DELETE FROM node_tags WHERE node_id=?1 AND tag=?2"
        })
        .map_err(map_sql_err)?;
    let mut touch = db
        .prepare("UPDATE nodes SET revision=revision+1, updated_at=?2 WHERE id=?1")
        .map_err(map_sql_err)?;
    let iso = format_iso_utc(now);
    for (id, _) in cards {
        for tag in &tags {
            change.execute(params![id, tag]).map_err(map_sql_err)?;
        }
        touch.execute(params![id, iso]).map_err(map_sql_err)?;
    }
    Ok(())
}

fn nested_ids(db: &Connection, raw: &str, children: &str) -> KnResult<HashSet<String>> {
    let mut stmt = db.prepare(children).map_err(map_sql_err)?;
    let nested = stmt
        .query_map([raw], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .collect::<Result<HashSet<_>, _>>()
        .map_err(map_sql_err)?;
    Ok(nested)
}

fn move_tree(
    db: &Connection,
    cards: &[(String, bool)],
    raw: &str,
    target: &str,
    todo: bool,
    now: i64,
) -> KnResult<()> {
    let (live, children) = if todo {
        (moves::NODE_FOLDER_LIVE, TODO_CHILDREN)
    } else {
        (moves::SYS_FOLDER_LIVE, SYSTEM_CHILDREN)
    };
    if !exists(db, live, target)? {
        return Err(invalid("请选择有效的目标文件夹。"));
    }
    let nested = nested_ids(db, raw, children)?;
    for (id, _) in cards {
        if nested.contains(id) {
            continue;
        }
        if todo {
            moves::move_todo_card(db, id, Some(target), "child", now)?;
        } else {
            moves::move_system_card(db, id, Some(target), "child", now)?;
        }
    }
    Ok(())
}

pub(super) fn run(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let mut ids: Vec<String> =
        serde_json::from_value(a["cardIds"].clone()).map_err(|_| invalid("所选卡片编号无效。"))?;
    let mut seen = HashSet::new();
    ids.retain(|id| !id.is_empty() && seen.insert(id.clone()));
    if ids.is_empty() {
        return Err(invalid("请先选择至少一张卡片。"));
    }
    let action = a["action"].as_str().unwrap_or_default();
    let value = a["value"].as_str().unwrap_or_default();
    let now = arg_now(a);
    let raw = json!(ids).to_string();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let cards = selection(&tx, &raw)?;
    let mut count = cards.len();
    match action {
        "hold" | "unhold" => {
            let session = format!("mobile-batch:{}", uuid::Uuid::now_v7());
            for (id, held) in &cards {
                if *held == (action == "hold") {
                    count -= 1;
                    continue;
                }
                crate::mobile_state::apply_state(&tx, id, action, a, now, &session)?;
            }
        }
        "delete" => {
            let iso = format_iso_utc(now);
            // 浏览器仅删除选中的卡片，未选子卡须上提；不沿用整枝删除。
            for (id, _) in &cards {
                crate::mobile_trash::trash_move_one(&tx, id, true, now, &iso)?;
            }
        }
        _ if cards.iter().any(|(_, held)| *held) => {
            return Err(invalid(if cards.iter().all(|(_, held)| *held) {
                "留存判断中的卡片请先取消留存后再操作。"
            } else {
                "留存判断卡片与普通卡片请分开选择。"
            }));
        }
        "tagAdd" | "tagRemove" => tags(&tx, &cards, value, action == "tagAdd", now)?,
        "moveDeck" => {
            for (id, _) in &cards {
                moves::move_review_card(&tx, id, Some(value), now)?;
            }
        }
        "moveTodo" | "moveSystem" => {
            move_tree(&tx, &cards, &raw, value, action == "moveTodo", now)?
        }
        _ => return Err(invalid("不支持的批量操作。")),
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok":true,"count":count}))
}
