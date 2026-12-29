//! 待办联动（todoShift）的校验、快照读写与比较，对齐桌面 `todo-shift.ts`。
use super::super::checks::MAX_SAFE_INTEGER;
use super::super::checks::{delete_setting, get_setting_json, js_truthy, set_setting_value};
use super::super::schedule_history::{deep_equal, sha256_hex};
use super::super::schedule_state::{
    bool_of, same_schedule, validate_error, Num, Reading, Review, Schedule,
};
use crate::connection::map_sql_err;
use kn_kernel::KnResult;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const ORIGIN_KEYS: [&str; 5] = ["read", "later", "sort", "paused", "pending"];
const PENDING_KEYS: [&str; 4] = ["childId", "triggeredAt", "dueAt", "intervalMs"];
const DAY_MS: i64 = 86_400_000;

fn finite_number(value: Option<&Value>) -> Option<f64> {
    let number = value?.as_number()?;
    number.as_f64().filter(|v| v.is_finite())
}

fn integer_in(value: Option<&Value>, low: f64, high: f64) -> bool {
    finite_number(value).is_some_and(|n| n.fract() == 0.0 && n >= low && n <= high)
}

pub(crate) fn strict_safe_int(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_number()?;
    if let Some(int) = number.as_i64() {
        return (int.unsigned_abs() <= MAX_SAFE_INTEGER as u64).then_some(int);
    }
    let float = number.as_f64()?;
    (float.is_finite() && float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER as f64)
        .then_some(float as i64)
}

/// 对齐桌面 `validOrigin`：只接受固定字段与合法范围。
pub(super) fn valid_origin(origin: &Value) -> bool {
    let Some(object) = origin.as_object() else {
        return false;
    };
    if !object.keys().all(|key| ORIGIN_KEYS.contains(&key.as_str())) {
        return false;
    }
    if object.get("paused").and_then(Value::as_bool).is_none() {
        return false;
    }
    let Some(read) = finite_number(object.get("read")) else {
        return false;
    };
    if !(1.0..=3650.0).contains(&read) {
        return false;
    }
    if !["later", "sort"]
        .iter()
        .all(|key| integer_in(object.get(&key[..]), 1.0, 36500.0))
    {
        return false;
    }
    match object.get("pending") {
        None => true,
        Some(value) => integer_in(Some(value), 1.0, 3650.0),
    }
}

/// 对齐桌面 `valid(value, state)`：快照须与对应排程状态一致。
fn valid_snapshot(value: &Value, state: &Schedule) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let origin_ok = match object.get("origin") {
        Some(Value::Null) => true,
        Some(origin) => valid_origin(origin),
        None => false,
    };
    if !origin_ok {
        return false;
    }
    let pending = match object.get("pending") {
        Some(Value::Null) => return true,
        Some(pending) => pending,
        None => return false,
    };
    let Some(object) = pending.as_object() else {
        return false;
    };
    if !object
        .keys()
        .all(|key| PENDING_KEYS.contains(&key.as_str()))
    {
        return false;
    }
    if object
        .get("childId")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return false;
    }
    let (Some(triggered), Some(due), Some(interval)) = (
        strict_safe_int(object.get("triggeredAt")),
        strict_safe_int(object.get("dueAt")),
        strict_safe_int(object.get("intervalMs")),
    ) else {
        return false;
    };
    if (due as i128).abs() > 8_640_000_000_000_000i128 || triggered <= 0 {
        return false;
    }
    if !(DAY_MS..=3650 * DAY_MS).contains(&interval) || interval % DAY_MS != 0 {
        return false;
    }
    state.reading.due_at.as_f64() == due as f64
        && state.reading.interval_ms.as_f64() == interval as f64
        && state.reading.reps.as_f64() == 0.0
}

/// 对齐桌面 `assertTodoShift`：两端快照都必须合法，否则按无效排程拒绝。
pub(super) fn assert_todo_shift(
    shift: &Value,
    before: &Schedule,
    after: &Schedule,
) -> KnResult<()> {
    let Some(object) = shift.as_object() else {
        return Err(validate_error());
    };
    let (Some(previous), Some(next)) = (object.get("previous"), object.get("next")) else {
        return Err(validate_error());
    };
    if !valid_snapshot(previous, before) || !valid_snapshot(next, after) {
        return Err(validate_error());
    }
    Ok(())
}

/// 对齐桌面 `todoSnapshot`：读取当前待办来源与待评价快照。
pub(super) fn todo_snapshot(db: &Connection, node_id: &str) -> KnResult<Value> {
    let origin = get_setting_json(db, &format!("todoOrigin:{node_id}"))?.unwrap_or(Value::Null);
    let pending =
        get_setting_json(db, &format!("readingPendingGrade:{node_id}"))?.unwrap_or(Value::Null);
    Ok(json!({"origin": origin, "pending": pending}))
}

/// 对齐桌面 `todoShift(db, id, takeTodoSnapshot(db, id))`：冲突快照保存本机现状。
pub(super) fn local_shift(db: &Connection, node_id: &str) -> KnResult<Value> {
    let snapshot = todo_snapshot(db, node_id)?;
    Ok(json!({"previous": snapshot.clone(), "next": snapshot}))
}

/// 对齐桌面 `matchesTodoSide`：到期日相同也可能来自不同子卡，须同时核对快照。
pub(super) fn matches_todo_side(
    db: &Connection,
    node_id: &str,
    current: &Schedule,
    shift: &Value,
    side: &Schedule,
) -> KnResult<bool> {
    let Some(next) = shift.as_object().and_then(|object| object.get("next")) else {
        return Ok(false);
    };
    if current.reading.due_at != side.reading.due_at {
        return Ok(false);
    }
    Ok(deep_equal(&todo_snapshot(db, node_id)?, next))
}

/// 对齐桌面 `compatibleShift`：本机状态和待办快照须同时匹配事件的一端。
pub(super) fn compatible_shift(
    db: &Connection,
    node_id: &str,
    shift: &Value,
    current: &Schedule,
    before: &Schedule,
    after: &Schedule,
) -> KnResult<bool> {
    let Some(object) = shift.as_object() else {
        return Ok(false);
    };
    let (Some(previous), Some(next)) = (object.get("previous"), object.get("next")) else {
        return Ok(false);
    };
    let snapshot = todo_snapshot(db, node_id)?;
    let before_side = same_schedule(current, before)
        && deep_equal(&snapshot, previous)
        && current.reading.due_at == before.reading.due_at;
    let after_side = same_schedule(current, after)
        && deep_equal(&snapshot, next)
        && current.reading.due_at == after.reading.due_at;
    Ok(before_side || after_side)
}

/// 对齐桌面 `writeTodoShift`：只写当前卡的待办附加状态。
pub(super) fn write_todo_shift(db: &Connection, node_id: &str, shift: &Value) -> KnResult<()> {
    let Some(next) = shift
        .as_object()
        .and_then(|object| object.get("next"))
        .and_then(Value::as_object)
    else {
        return Err(validate_error());
    };
    let origin = next.get("origin").cloned().unwrap_or(Value::Null);
    let pending = next.get("pending").cloned().unwrap_or(Value::Null);
    if js_truthy(&origin) {
        set_setting_value(db, &format!("todoOrigin:{node_id}"), &origin)?;
        delete_setting(db, &format!("todoStartUnavailable:{node_id}"))?;
    } else {
        delete_setting(db, &format!("todoOrigin:{node_id}"))?;
    }
    if js_truthy(&pending) {
        set_setting_value(db, &format!("readingPendingGrade:{node_id}"), &pending)?;
    } else {
        delete_setting(db, &format!("readingPendingGrade:{node_id}"))?;
    }
    Ok(())
}

/// 对齐桌面 `excerptUndoId`：按同一笔首摘构造反向事件编号。
pub(crate) fn excerpt_undo_id(node_id: &str, pending: &Value) -> Option<String> {
    if !js_truthy(pending) {
        return None;
    }
    let object = pending.as_object()?;
    let pick = |key: &str| object.get(key).cloned().unwrap_or(Value::Null);
    let payload = json!([
        "excerpt-undo-v1",
        node_id,
        pick("childId"),
        pick("triggeredAt"),
        pick("dueAt"),
        pick("intervalMs"),
    ]);
    let text = serde_json::to_string(&payload).ok()?;
    Some(format!("schedule:{}", sha256_hex(&text)))
}

fn same_reading_strict(a: &Reading, b: &Reading) -> bool {
    a.enabled == b.enabled
        && a.due_at == b.due_at
        && a.interval_ms == b.interval_ms
        && a.reps == b.reps
        && a.last_read_at == b.last_read_at
}

fn same_review_strict(a: Option<&Review>, b: Option<&Review>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.enabled == b.enabled
                && a.due_at == b.due_at
                && a.stage == b.stage
                && a.state == b.state
                && a.algorithm_version == b.algorithm_version
                && a.day_learning.map(Num::as_f64).unwrap_or(0.0)
                    == b.day_learning.map(Num::as_f64).unwrap_or(0.0)
        }
        _ => false,
    }
}

/// 对齐桌面 `sameScheduleStrict`：补上 `sameSchedule` 对 stage=0 与空 last_read_at 的漏判。
pub(super) fn same_schedule_strict(a: &Schedule, b: &Schedule) -> bool {
    a.leech == b.leech
        && bool_of(a.later) == bool_of(b.later)
        && bool_of(a.hold) == bool_of(b.hold)
        && bool_of(a.buried) == bool_of(b.buried)
        && a.buried_until == b.buried_until
        && same_reading_strict(&a.reading, &b.reading)
        && same_review_strict(a.review.as_ref(), b.review.as_ref())
}

/// 对齐桌面 `repeatedPause`：同卡已有另一条完全相同的暂停和随后恢复到当前状态的加入。
pub(super) fn repeated_pause(
    db: &Connection,
    node_id: &str,
    event_id: &str,
    before: &str,
    after: &str,
    details: &str,
    current: &str,
) -> KnResult<bool> {
    let found: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hist.study_operations p JOIN hist.study_operations r
               ON r.node_id=p.node_id AND r.session_id=p.session_id AND r.rowid>p.rowid
             WHERE p.node_id=?1 AND p.session_id='sync-schedule-v1' AND p.event_id<>?2
               AND p.undone_at IS NULL AND r.undone_at IS NULL AND p.before_state=?3
               AND json_extract(p.after_state,'$.schedule')=?4
               AND json_extract(p.after_state,'$.details')=?5
               AND r.before_state=?4 AND json_extract(r.after_state,'$.schedule')=?6
               AND json_extract(json_extract(r.after_state,'$.details'),'$.operation')='enroll-review'
               AND r.reviewed_at>=p.reviewed_at LIMIT 1)",
            params![node_id, event_id, before, after, details, current],
            |row| row.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(found)
}

/// 对齐桌面 `writeReadingSchedule`：只写阅读排程并递增修订号。
pub(super) fn write_reading_schedule(
    db: &Connection,
    node_id: &str,
    reading: &Reading,
) -> KnResult<()> {
    db.execute(
        "UPDATE reading_state SET enabled=?1,due_at=?2,interval_ms=?3,reps=?4,last_read_at=?5,revision=revision+1 WHERE node_id=?6",
        params![
            reading.enabled.to_sql(),
            reading.due_at.to_sql(),
            reading.interval_ms.to_sql(),
            reading.reps.to_sql(),
            reading
                .last_read_at
                .map(Num::to_sql)
                .unwrap_or(SqlValue::Null),
            node_id,
        ],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
