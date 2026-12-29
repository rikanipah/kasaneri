//! 移动端单卡重置：重置待办、重置复习、归零算法历史与可撤销的重置凭据。
//! 对齐桌面 `src/study/lifecycle/resets.ts`，状态、历史与同步登记同事务提交。
#[path = "mobile_reset_history.rs"]
pub(super) mod history;
#[path = "mobile_reset_receipts.rs"]
pub(super) mod receipts;
#[cfg(test)]
#[path = "mobile_reset_tests.rs"]
mod tests;

use crate::connection::{map_sql_err, now_millis};
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

/// 解析后的学习设置，缺失或越界时回退桌面默认值。
#[derive(Clone)]
pub(super) struct Study {
    pub hour: u32,
    pub wait: i64,
    pub default_priority: i64,
    pub version: String,
    pub initial: f64,
    pub later: f64,
    pub sort: f64,
    pub pending: Option<f64>,
}

pub(super) fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

pub(crate) fn study(tx: &Connection) -> KnResult<Study> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT value FROM settings WHERE key='studySettings'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let v: Value = raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    Ok(Study {
        hour: v["dayStartHour"]
            .as_i64()
            .filter(|x| (0..=23).contains(x))
            .unwrap_or(4) as u32,
        wait: v["newCardWaitDays"]
            .as_i64()
            .filter(|x| (0..=36500).contains(x))
            .unwrap_or(0),
        default_priority: v["defaultPriority"]
            .as_i64()
            .filter(|x| (1..=10).contains(x))
            .unwrap_or(5),
        version: v["fsrsVersion"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("FSRS-6")
            .to_owned(),
        initial: v["readingInitialDays"].as_f64().unwrap_or(1.0),
        later: v["readingLaterDays"].as_f64().unwrap_or(1.0),
        sort: v["newCardSortBaseDays"].as_f64().unwrap_or(1.0),
        pending: v["readingPendingDays"].as_f64(),
    })
}

fn due_at(now: i64, s: &Study, tz: Option<&TzSpec>) -> KnResult<i64> {
    offset_study_day_start(now, s.hour, s.wait.max(0), tz)
}

fn card_kind(tx: &Connection, id: &str) -> KnResult<String> {
    tx.query_row(
        "SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL AND kind<>'folder'",
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)?
    .ok_or_else(|| invalid("卡片不存在。"))
}

const HELD: &str = "处于留存判断的卡片不提供此操作。";

fn assert_not_held(before: &Value) -> KnResult<()> {
    if before["hold"] == true {
        return Err(invalid(HELD));
    }
    Ok(())
}

pub(super) fn run(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let id = a["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("卡片不存在。"))?
        .to_owned();
    let op = a["op"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("缺少重置操作。"))?;
    let now = a["now"].as_i64().unwrap_or_else(now_millis);
    let tz = a["tz"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| TzSpec::Iana(s.to_owned()));
    match op {
        "resetTodo" => reset_todo(db, &id, now, tz.as_ref()),
        "resetReview" => reset_review(db, &id, now, tz.as_ref()),
        "clearAlgorithm" => clear_algorithm(db, &id, now, tz.as_ref()),
        "undoReset" => history::undo(db, &id, a["token"].as_str(), now),
        _ => Err(invalid("不支持的重置操作。")),
    }
}

/// 重置待办：按新卡重排并解除完成，保留复习状态、优先度、待办历史与暂停身份。
fn reset_todo(db: &mut Connection, id: &str, now: i64, tz: Option<&TzSpec>) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let s = study(&tx)?;
    card_kind(&tx, id)?;
    history::register(&tx, id, now, tz, &s)?;
    let todo_before = history::todo_snapshot(&tx, id)?;
    let before = history::schedule(&tx, id)?;
    assert_not_held(&before)?;
    let reviewing = before["review"]["enabled"].as_i64() == Some(1);
    let due = due_at(now, &s, tz)?;
    let mut after = before.clone();
    after["reading"] = json!({
        "enabled": if reviewing { 0 } else { 1 },
        "due_at": due,
        "interval_ms": 0,
        "reps": 0,
        "last_read_at": Value::Null,
    });
    history::write_schedule(&tx, id, &after, now)?;
    history::clear_todo_extras(&tx, id)?;
    let paused = todo_before[0]["paused"].as_bool().unwrap_or(false);
    history::set_origin(&tx, id, &s, paused)?;
    let written = history::schedule(&tx, id)?;
    let todo_after = history::todo_snapshot(&tx, id)?;
    let shift = json!({
        "previous": {"origin": todo_before[0], "pending": todo_before[2]},
        "next": {"origin": todo_after[0], "pending": todo_after[2]},
    });
    let details = json!({
        "action": "queue",
        "category": "operation",
        "operation": "reset-todo",
        "todoShift": shift,
    });
    let event = history::record_op(
        &tx,
        id,
        now,
        &before,
        &written,
        &details,
        Some((&todo_before, &todo_after)),
    )?;
    let entry = json!({
        "op": "resetTodo", "id": id, "eventId": event, "at": now,
        "before": before, "after": written,
        "todoBefore": todo_before, "todoAfter": todo_after,
        "clearId": receipts::local_clear_id(&tx, id)?,
    });
    let token = history::record_undo(&tx, entry, now)?;
    let card = crate::mobile::detail(&tx, id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"card": card, "undoToken": token}))
}

/// 重置复习：仅重新初始化 FSRS-6 新卡，保留身份、牌组、优先度、待办开关与全部历史。
fn reset_review(db: &mut Connection, id: &str, now: i64, tz: Option<&TzSpec>) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let s = study(&tx)?;
    if card_kind(&tx, id)? != "cloze" {
        assert_not_held(&history::schedule(&tx, id)?)?;
        return Err(invalid("请选择检测卡。"));
    }
    history::register(&tx, id, now, tz, &s)?;
    let before = history::schedule(&tx, id)?;
    assert_not_held(&before)?;
    let enabled = before["review"]["enabled"].as_i64().unwrap_or(1);
    let deck = history::deck_of(&tx, id)?;
    let version = history::deck_version(&tx, &deck, &s.version)?;
    let mut after = before.clone();
    after["review"] = history::fresh_review(id, now, enabled, &version);
    history::write_schedule(&tx, id, &after, now)?;
    let written = history::schedule(&tx, id)?;
    let details = json!({
        "action": "queue",
        "category": "operation",
        "operation": "reset-review-data",
    });
    let event = history::record_op(&tx, id, now, &before, &written, &details, None)?;
    let entry = json!({
        "op": "resetReview", "id": id, "eventId": event, "at": now,
        "before": before, "after": written,
        "clearId": receipts::local_clear_id(&tx, id)?,
    });
    let token = history::record_undo(&tx, entry, now)?;
    let card = crate::mobile::detail(&tx, id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"card": card, "undoToken": token}))
}

/// 归零算法历史：清空三类历史与 leech/later，两套算法归零，优先度恢复当前默认值，不可撤销。
fn clear_algorithm(
    db: &mut Connection,
    id: &str,
    now: i64,
    tz: Option<&TzSpec>,
) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let s = study(&tx)?;
    card_kind(&tx, id)?;
    history::register(&tx, id, now, tz, &s)?;
    let before = history::schedule(&tx, id)?;
    assert_not_held(&before)?;
    let reviewing = before["review"]["enabled"].as_i64() == Some(1);
    let has_review = before["review"].is_object();
    let deck = history::deck_of(&tx, id)?;
    let version = history::deck_version(&tx, &deck, &s.version)?;
    let due = due_at(now, &s, tz)?;
    let captured = receipts::capture(&tx, id, now, s.default_priority)?;
    history::clear_history(&tx, id)?;
    let after = json!({
        "leech": false,
        "hold": false,
        "buried": false,
        "reading": {
            "enabled": if reviewing { 0 } else { 1 },
            "due_at": due,
            "interval_ms": 0,
            "reps": 0,
            "last_read_at": Value::Null,
        },
        "review": if has_review {
            history::fresh_review(id, now, if reviewing { 1 } else { 0 }, &version)
        } else {
            Value::Null
        },
    });
    history::write_schedule(&tx, id, &after, now)?;
    history::set_origin(&tx, id, &s, false)?;
    tx.execute(
        "UPDATE nodes SET priority=?2 WHERE id=?1 AND deleted_at IS NULL",
        rusqlite::params![id, s.default_priority],
    )
    .map_err(map_sql_err)?;
    history::record_clear(&tx, id, now, captured.event())?;
    captured.persist(&tx)?;
    history::drop_card_undo(&tx, id)?;
    let card = crate::mobile::detail(&tx, id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"card": card}))
}
