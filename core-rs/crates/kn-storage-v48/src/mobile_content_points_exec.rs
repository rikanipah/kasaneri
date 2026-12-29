//! 挂载端阅读点交换执行层：分页导出本机待推送的阅读点事件，并按卡接收远端事件。
//! 对齐桌面 `syncPointsExport` / `syncPointsReceive`（`src/worker/handlers/reading-points.ts`）
//! 与 `reading-point-exchange.ts`：读取点位、节点与历史账本，调用共享 Rust 纯计划
//! `plan_exchange`，再在事务内落盘点位与历史账本。
use crate::card_ops::card_get;
use crate::connection::map_sql_err;
use crate::mobile_conflict_decision_read::js_json_value;
use crate::mobile_document::Field;
use crate::mobile_point_exchange_plan::plan_exchange;
use crate::mobile_sync_apply::checks::{get_setting_json, set_setting_value};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

const POINT_LIMIT: usize = 64;
const MAX_EVENTS: usize = 2048;
const POINTS_PAGE_BYTES: usize = 1280 * 1024;

fn invalid() -> KnError {
    KnError::InvalidInput("阅读点数据或版本无效，已保留原值。".to_owned())
}

/// 对齐桌面 `validCard` / `validPointCursor`：`/^[A-Za-z0-9:._-]{1,128}$/`。
fn valid_card(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'.' | b'_' | b'-'))
}

fn setting_or_null(db: &Connection, key: &str) -> KnResult<Value> {
    Ok(get_setting_json(db, key)?.unwrap_or(Value::Null))
}

fn has_pending(db: &Connection, node_id: &str) -> KnResult<bool> {
    Ok(db
        .query_row(
            "SELECT 1 FROM sync_content_pending WHERE node_id=?1",
            [node_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(map_sql_err)?
        .is_some())
}

fn stored_display(raw: &str, encoded: &str) -> String {
    Field::new(raw, encoded)
        .map(|field| field.display)
        .unwrap_or_else(|_| raw.to_owned())
}

/// 对齐桌面 `exchangeNode(node)`：展示正文、原文与附件对象投影。
fn exchange_node_json(db: &Connection, node_id: &str) -> KnResult<Value> {
    let Some(card) = card_get(db, node_id)?.filter(|card| card.deleted_at.is_none()) else {
        return Ok(Value::Null);
    };
    Ok(json!({
        "kind": card.kind,
        "revision": card.revision,
        "content": stored_display(&card.content, &card.content_objects),
        "answer": stored_display(&card.answer, &card.answer_objects),
        "documents": {
            "contentText": card.content,
            "answerText": card.answer,
        },
    }))
}

/// 对齐桌面 `exchange(...)`：执行纯计划并按清单写回点位与历史账本。
fn exchange_card(
    db: &Connection,
    card_id: &str,
    incoming: Value,
    apply: bool,
    protected_card: bool,
    awaiting_content: bool,
) -> KnResult<Value> {
    let prior = setting_or_null(db, &format!("syncPointHistoryV1:{card_id}"))?;
    let raw = setting_or_null(db, &format!("cardReadingPoints:{card_id}"))?;
    let node = exchange_node_json(db, card_id)?;
    let plan = plan_exchange(&json!({
        "cardId": card_id,
        "incoming": incoming,
        "prior": prior,
        "node": node,
        "raw": raw,
        "confirmation": Value::Null,
        "apply": apply,
        "protectedCard": protected_card,
        "awaitingContent": awaiting_content,
    }))?;
    if apply {
        if let Some(value) = plan
            .get("points")
            .filter(|points| !points.is_null())
            .and_then(|points| points.get("value"))
        {
            set_setting_value(db, &format!("cardReadingPoints:{card_id}"), value)?;
        }
    }
    if let Some(ledger) = plan.get("ledger").filter(|ledger| !ledger.is_null()) {
        set_setting_value(db, &format!("syncPointHistoryV1:{card_id}"), ledger)?;
    }
    Ok(plan)
}

fn parse_protected(args: &Value) -> KnResult<HashSet<String>> {
    match args.get("protectedIds") {
        None | Some(Value::Null) => Ok(HashSet::new()),
        Some(Value::Array(items)) => {
            let mut out = HashSet::new();
            for item in items {
                let id = item.as_str().ok_or_else(invalid)?;
                out.insert(id.to_owned());
            }
            Ok(out)
        }
        Some(_) => Err(invalid()),
    }
}

/// 对齐桌面 `readingPointCardIds(db, after, limit)`：点位与历史账本键的并集，按卡号排序。
fn reading_point_card_ids(db: &Connection, after: &str, limit: usize) -> KnResult<Vec<String>> {
    let mut ids: HashSet<String> = HashSet::new();
    for prefix in ["cardReadingPoints:", "syncPointHistoryV1:"] {
        let low = format!("{prefix}{after}");
        let high = format!("{};", prefix.trim_end_matches(':'));
        let mut stmt = db
            .prepare("SELECT key FROM settings WHERE key>?1 AND key<?2 ORDER BY key LIMIT ?3")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![low, high, limit as i64], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?;
        for row in rows {
            let key = row.map_err(map_sql_err)?;
            if let Some(id) = key.strip_prefix(prefix) {
                ids.insert(id.to_owned());
            }
        }
    }
    let mut sorted: Vec<String> = ids.into_iter().collect();
    sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    sorted.truncate(limit);
    Ok(sorted)
}

/// 挂载操作 `mobileContentPointsExport`：导出本机待推送的阅读点事件页。
/// 参数：`{after?, limit?, protectedIds?}`；返回 `{items:[{id, events}], next}`。
/// `after` 只接受 null/缺省或 1..128 位合法游标；跳过没有事件的卡片。
/// 只登记已保存的本机点（`apply=false`），导出不会在背后应用等待中的远端改动。
pub fn export(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let after = match args.get("after") {
        None | Some(Value::Null) => "",
        Some(Value::String(text)) if valid_card(text) => text.as_str(),
        Some(_) => return Err(invalid()),
    };
    let limit = match args.get("limit") {
        None | Some(Value::Null) => POINT_LIMIT,
        Some(value) => value
            .as_i64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| (1..=POINT_LIMIT).contains(n))
            .ok_or_else(invalid)?,
    };
    let protected = parse_protected(args)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut items: Vec<Value> = Vec::new();
    let mut size: usize = 0;
    let mut scan = after.to_owned();
    let mut has_more = false;
    loop {
        let ids = reading_point_card_ids(&tx, &scan, limit + 1)?;
        let has_next_page = ids.len() > limit;
        let mut full = false;
        for id in ids.iter().take(limit) {
            if !valid_card(id) {
                return Err(invalid());
            }
            // 导出把待应用卡片并入保护名单，且不等待正文（awaitingContent=false）。
            let protected_card = protected.contains(id) || has_pending(&tx, id)?;
            let plan = exchange_card(&tx, id, json!([]), false, protected_card, false)?;
            let events = plan.get("events").cloned().unwrap_or_else(|| json!([]));
            // 只导出有事件的卡片；无事件卡片跳过，继续扫描后续卡号。
            if events.as_array().is_none_or(Vec::is_empty) {
                continue;
            }
            let entry = json!({"id": id, "events": events});
            let next_size = size + js_json_value(&entry).len() + usize::from(!items.is_empty());
            let cursor = json!({"items": [], "next": id});
            if next_size + js_json_value(&cursor).len() > POINTS_PAGE_BYTES {
                if items.is_empty() {
                    return Err(invalid());
                }
                full = true;
                break;
            }
            items.push(entry);
            size = next_size;
        }
        if full || items.len() >= limit && has_next_page {
            has_more = true;
            break;
        }
        if !has_next_page {
            break;
        }
        scan = ids[limit - 1].clone();
    }
    let next = if has_more {
        items
            .last()
            .and_then(|entry| entry.get("id"))
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"items": items, "next": next}))
}

fn parse_events(entry: &Value) -> KnResult<Vec<Value>> {
    let events = entry
        .get("events")
        .and_then(Value::as_array)
        .filter(|events| (1..=MAX_EVENTS).contains(&events.len()))
        .ok_or_else(invalid)?;
    Ok(events.clone())
}

/// 解析接收条目：桌面形状 `{items:[{id, events}]}`（items 非空、≤64、id 严格递增），
/// 或单卡形状 `{cardId, events:[...]}`（做同样的 id 与 events 校验）。
/// 对齐桌面 `pointPushPage`：不接受对端提供的 `protectedIds`，该字段被忽略。
fn parse_receive_items(args: &Value) -> KnResult<Vec<(String, Value)>> {
    let mut out: Vec<(String, Value)> = Vec::new();
    if let Some(raw) = args.get("items").filter(|v| !v.is_null()) {
        let items = raw
            .as_array()
            .filter(|items| !items.is_empty() && items.len() <= POINT_LIMIT)
            .ok_or_else(invalid)?;
        if js_json_value(&json!({"items": items})).len() > POINTS_PAGE_BYTES {
            return Err(invalid());
        }
        let mut last = String::new();
        for entry in items {
            let id = entry
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| valid_card(id))
                .ok_or_else(invalid)?;
            let events = parse_events(entry)?;
            if id.encode_utf16().cmp(last.encode_utf16()).is_le() {
                return Err(invalid());
            }
            last = id.to_owned();
            out.push((id.to_owned(), Value::Array(events)));
        }
        return Ok(out);
    }
    let card_id = args
        .get("cardId")
        .and_then(Value::as_str)
        .filter(|id| valid_card(id))
        .ok_or_else(invalid)?;
    let events = parse_events(args)?;
    out.push((card_id.to_owned(), Value::Array(events)));
    Ok(out)
}

/// 挂载操作 `mobileContentPointsReceive`：按桌面 `exchangeReadingPoints` 接收事件，
/// 在 Immediate 事务内写入点位、历史账本并记录待应用标记（`awaitingContent`）。
/// 参数：`{items:[{id, events}]}` 或 `{cardId, events:[...]}`；请求里的 `protectedIds` 被忽略。
/// 返回对齐桌面的 `{applied, deferred, conflicts, changedIds}`。
pub fn receive(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let items = parse_receive_items(args)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut applied: i64 = 0;
    let mut deferred: i64 = 0;
    let mut conflicts: i64 = 0;
    let mut changed_ids: Vec<String> = Vec::new();
    for (card_id, events) in items {
        let protected_card = false;
        let awaiting = has_pending(&tx, &card_id)?;
        let status = exchange_card(&tx, &card_id, events, true, protected_card, awaiting)?;
        let count = |key: &str| -> i64 {
            status
                .get(key)
                .and_then(Value::as_array)
                .map_or(0, |rows| rows.len() as i64)
        };
        let card_applied = count("applied");
        applied += card_applied;
        deferred += count("deferred");
        conflicts += count("conflicts");
        if card_applied > 0 {
            changed_ids.push(card_id);
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({
        "applied": applied,
        "deferred": deferred,
        "conflicts": conflicts,
        "changedIds": changed_ids,
    }))
}

#[cfg(test)]
#[path = "mobile_content_points_exec_tests.rs"]
mod tests;
