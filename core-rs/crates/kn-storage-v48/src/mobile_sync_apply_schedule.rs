//! 排程事件、优先度历史事件的落库应用（对齐桌面 `study-changes.ts` 与 `priority-history.ts`）。
use super::checks::{js_truthy, op_id, op_node, op_reviewed_at, read_card_clear_watermark};
use super::effects::{append_sync_op, touch_sync_op};
use super::schedule_history::{
    history_pair, late_burial, mark_study_operation_undone, read_study_change_rows, sha256_hex,
    PairAnnotation, PairOutcome,
};
use super::schedule_state::{
    bool_of, same_schedule, same_tag, validate_error, validate_schedule, Schedule,
};
use super::schedule_write::{set_node_tag, write_burial, write_schedule};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use store::store_op;

const SCHEDULE_SESSION: &str = "sync-schedule-v1";

#[path = "mobile_sync_rejoin.rs"]
mod rejoin;
#[path = "mobile_sync_schedule_select.rs"]
mod select;
#[path = "mobile_sync_apply_schedule_store.rs"]
mod store;
#[path = "mobile_sync_todo_shift.rs"]
pub(super) mod todo_shift;

pub(super) fn select_change(
    db: &Connection,
    incoming: &Value,
    local: &Value,
    selected: &Value,
) -> KnResult<()> {
    select::select_change(db, incoming, local, selected)
}

pub(super) enum StudyOutcome {
    Applied,
    Skipped,
    Conflict(Value),
}

struct Target {
    kind: String,
    id: String,
    at: i64,
    raw: Value,
}

struct ChangeDetails {
    raw: Value,
    action: String,
    target: Option<Target>,
    operation: Option<String>,
    enrollment_id: Option<String>,
    todo_shift: Option<Value>,
}

fn invalid_schedule_op() -> KnError {
    KnError::InvalidInput("同步排程操作无效。".to_owned())
}

fn invalid_target() -> KnError {
    KnError::InvalidInput("撤销引用无效。".to_owned())
}

pub(super) fn strict_safe_int(value: Option<&Value>) -> Option<i64> {
    todo_shift::strict_safe_int(value)
}

fn valid_plain_id(text: &str) -> bool {
    let length = text.len();
    (8..=80).contains(&length)
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '-')
}

fn valid_enrollment_id(text: &str) -> bool {
    text.strip_prefix("schedule:").is_some_and(|rest| {
        rest.len() == 36
            && rest
                .chars()
                .all(|c| matches!(c, '0'..='9' | 'a'..='f' | '-'))
    })
}

fn change(op: &Value) -> KnResult<ChangeDetails> {
    let Some(details_text) = op.get("details").and_then(Value::as_str) else {
        return Err(invalid_schedule_op());
    };
    let raw: Value = serde_json::from_str(details_text).map_err(|_| invalid_schedule_op())?;
    let Some(object) = raw.as_object() else {
        return Err(invalid_schedule_op());
    };
    let action = match object.get("action").and_then(Value::as_str) {
        Some(value @ ("queue" | "undo" | "snapshot" | "tags")) => value.to_owned(),
        _ => return Err(invalid_schedule_op()),
    };
    if let Some(enrollment) = object.get("enrollmentId") {
        let valid = object.get("operation").and_then(Value::as_str) == Some("pause-todo")
            && action == "queue"
            && enrollment.as_str().is_some_and(valid_enrollment_id);
        if !valid {
            return Err(invalid_schedule_op());
        }
    }
    let mut target = None;
    if let Some(value) = object.get("target").filter(|value| js_truthy(value)) {
        let Some(target_obj) = value.as_object() else {
            return Err(invalid_target());
        };
        let kind = match target_obj.get("kind").and_then(Value::as_str) {
            Some(kind @ ("fsrs" | "reading")) => kind.to_owned(),
            _ => return Err(invalid_target()),
        };
        let id = match target_obj.get("id").and_then(Value::as_str) {
            Some(id) if valid_plain_id(id) => id.to_owned(),
            _ => return Err(invalid_target()),
        };
        let at = strict_safe_int(target_obj.get("at")).filter(|at| *at > 0);
        let Some(at) = at else {
            return Err(invalid_target());
        };
        target = Some(Target {
            kind,
            id,
            at,
            raw: value.clone(),
        });
    }
    if action == "undo" && target.is_none() {
        return Err(invalid_target());
    }
    let operation = object
        .get("operation")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let enrollment_id = object
        .get("enrollmentId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let todo_shift = object.get("todoShift").cloned();
    Ok(ChangeDetails {
        raw,
        action,
        target,
        operation,
        enrollment_id,
        todo_shift,
    })
}

fn parse_schedule_text(op: &Value, key: &str) -> KnResult<Value> {
    let Some(text) = op.get(key).and_then(Value::as_str) else {
        return Err(validate_error());
    };
    serde_json::from_str(text).map_err(|_| validate_error())
}

pub(super) fn insert_study_operation(
    db: &Connection,
    event_id: &str,
    session: &str,
    node_id: &str,
    reviewed_at: i64,
    before_state: &str,
    after_state: &str,
) -> KnResult<bool> {
    let changes = db
        .execute(
            "INSERT OR IGNORE INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
             VALUES(?1,?2,?3,'schedule',?4,?5,?6)",
            params![event_id, session, node_id, reviewed_at, before_state, after_state],
        )
        .map_err(map_sql_err)?;
    Ok(changes > 0)
}

fn read_undone_at(
    db: &Connection,
    table: &str,
    event_id: &str,
    node_id: &str,
) -> KnResult<Option<i64>> {
    let sql = format!("SELECT undone_at FROM {table} WHERE event_id=?1 AND node_id=?2");
    db.query_row(&sql, params![event_id, node_id], |row| row.get(0))
        .optional()
        .map_err(map_sql_err)
        .map(Option::flatten)
}

fn set_undo(db: &Connection, node_id: &str, target: &Target, undone: bool) -> KnResult<()> {
    let table = if target.kind == "fsrs" {
        "hist.review_log"
    } else {
        "hist.reading_log"
    };
    let value = undone.then_some(target.at);
    let sql = format!("UPDATE {table} SET undone_at=?1 WHERE event_id=?2 AND node_id=?3");
    let updated = db
        .execute(&sql, params![value, target.id, node_id])
        .map_err(map_sql_err)?;
    if updated > 0 {
        let kind = if target.kind == "fsrs" {
            "review"
        } else {
            "reading"
        };
        touch_sync_op(db, kind, &target.id)?;
    }
    mark_study_operation_undone(db, &target.id, node_id, value)
}

fn snapshot_conflict(
    db: &Connection,
    op: &Value,
    kept_target: Option<&Target>,
    local_shift: Option<&Value>,
    node_id: &str,
    current: &Schedule,
    reviewed_at: i64,
) -> KnResult<Value> {
    let op_id_text = op_id(op).unwrap_or("");
    let mut array = vec![
        json!(op_id_text),
        current.to_value(),
        kept_target
            .map(|target| target.raw.clone())
            .unwrap_or(Value::Null),
    ];
    if let Some(shift) = local_shift {
        array.push(shift.clone());
    }
    let input = serde_json::to_string(&Value::Array(array))
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    let snapshot_id = format!("schedule:{}", sha256_hex(&input));
    let mut annotated = Map::new();
    annotated.insert("action".into(), json!("snapshot"));
    if let Some(target) = kept_target {
        annotated.insert("target".into(), target.raw.clone());
    }
    if let Some(shift) = local_shift {
        annotated.insert("todoShift".into(), shift.clone());
    }
    annotated.insert("category".into(), json!("operation"));
    annotated.insert("operation".into(), json!("schedule"));
    let details_string = serde_json::to_string(&Value::Object(annotated))
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    let current_string = current.to_json_string()?;
    let mut envelope = Map::new();
    envelope.insert("schedule".into(), json!(current_string));
    envelope.insert("details".into(), json!(details_string));
    let encoded = serde_json::to_string(&Value::Object(envelope))
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    if insert_study_operation(
        db,
        &snapshot_id,
        SCHEDULE_SESSION,
        node_id,
        reviewed_at,
        &current_string,
        &encoded,
    )? {
        append_sync_op(db, "study", &snapshot_id)?;
    }
    let mut local = Map::new();
    local.insert("id".into(), json!(snapshot_id));
    local.insert("kind".into(), json!("schedule"));
    local.insert("nodeId".into(), json!(node_id));
    local.insert(
        "reviewedAt".into(),
        op.get("reviewedAt").cloned().unwrap_or(json!(reviewed_at)),
    );
    local.insert("beforeState".into(), json!(current_string));
    local.insert("afterState".into(), json!(current_string));
    local.insert("details".into(), json!(details_string));
    local.insert("rating".into(), Value::Null);
    local.insert("action".into(), json!("snapshot"));
    local.insert("algorithmVersion".into(), Value::Null);
    local.insert("undoneAt".into(), Value::Null);
    Ok(Value::Object(local))
}

pub(super) fn apply_study_change(
    db: &Connection,
    op: &Value,
    current: &Schedule,
    ascending: bool,
) -> KnResult<StudyOutcome> {
    let details = change(op)?;
    let before_raw = parse_schedule_text(op, "beforeState")?;
    let after_raw = parse_schedule_text(op, "afterState")?;
    let before = validate_schedule(&before_raw)?;
    let after = validate_schedule(&after_raw)?;
    let node_id = op_node(op).unwrap_or("");
    let reviewed_at = op_reviewed_at(op).unwrap_or(0);
    if reviewed_at <= read_card_clear_watermark(db, node_id)? {
        return Ok(StudyOutcome::Skipped);
    }
    let shift = if ascending {
        details.todo_shift.as_ref()
    } else {
        None
    };
    if let Some(shift) = shift {
        todo_shift::assert_todo_shift(shift, &before, &after)?;
    }
    let order = details
        .raw
        .as_object()
        .and_then(|object| object.get("burialOrder"));
    let late = late_burial(db, op, &before, &after, order)?;
    if details.action == "tags" {
        if !store_op(db, op, &PairAnnotation::None)? {
            return Ok(StudyOutcome::Skipped);
        }
        if bool_of(before.later) != bool_of(after.later) {
            set_node_tag(db, node_id, "later", Some(bool_of(after.later)))?;
        }
        if !same_tag(before.hold, after.hold) {
            set_node_tag(db, node_id, "hold", after.hold)?;
        }
        if !late && before.buried != after.buried {
            write_burial(db, node_id, &after)?;
        }
        return Ok(StudyOutcome::Applied);
    }
    if current.review.is_some() != after.review.is_some()
        || before.review.is_some() != after.review.is_some()
    {
        return Ok(StudyOutcome::Skipped);
    }
    let pair = history_pair(
        db,
        SCHEDULE_SESSION,
        &details.raw,
        &before_raw,
        &after_raw,
        &before,
        &after,
        node_id,
        op_id(op).unwrap_or(""),
        reviewed_at,
    )?;
    let PairOutcome::Proceed {
        annotation,
        undone,
        skip,
    } = pair
    else {
        return Ok(StudyOutcome::Skipped);
    };
    if !store_op(db, op, &annotation)? || details.action == "snapshot" {
        return Ok(StudyOutcome::Skipped);
    }
    if let Some((id, at)) = undone {
        mark_study_operation_undone(db, &id, node_id, Some(at))?;
    }
    if skip || late {
        return Ok(StudyOutcome::Skipped);
    }
    let operation = details.operation.as_deref();
    if let Some(shift) = shift {
        if operation == Some("excerpt-sync") {
            if let Some(pending) = shift.get("next").and_then(|next| next.get("pending")) {
                if let Some(reverse) = todo_shift::excerpt_undo_id(node_id, pending) {
                    if !read_study_change_rows(db, SCHEDULE_SESSION, &[reverse])?.is_empty() {
                        return Ok(StudyOutcome::Skipped);
                    }
                }
            }
        }
        let review_enabled = current
            .review
            .as_ref()
            .is_some_and(|review| review.enabled.as_f64() != 0.0);
        if operation == Some("pause-todo")
            && review_enabled
            && (details.enrollment_id.is_some()
                || !todo_shift::same_schedule_strict(current, &before))
            && todo_shift::matches_todo_side(db, node_id, current, shift, &after)?
            && todo_shift::repeated_pause(
                db,
                node_id,
                op_id(op).unwrap_or(""),
                op.get("beforeState")
                    .and_then(Value::as_str)
                    .unwrap_or("null"),
                op.get("afterState")
                    .and_then(Value::as_str)
                    .unwrap_or("null"),
                op.get("details").and_then(Value::as_str).unwrap_or("{}"),
                &current.to_json_string()?,
            )?
        {
            return Ok(StudyOutcome::Skipped);
        }
    }
    let compatible = match shift {
        Some(shift) => todo_shift::compatible_shift(db, node_id, shift, current, &before, &after)?,
        None => same_schedule(current, &before) || same_schedule(current, &after),
    };
    if !compatible {
        let kept_target = match details.target.as_ref() {
            Some(target) => {
                let table = if target.kind == "fsrs" {
                    "hist.review_log"
                } else {
                    "hist.reading_log"
                };
                let undone = read_undone_at(db, table, &target.id, node_id)?;
                undone.is_some_and(|at| at != 0).then_some(target)
            }
            None => None,
        };
        let local_shift = if shift.is_some() {
            Some(todo_shift::local_shift(db, node_id)?)
        } else {
            None
        };
        if let Some(local_shift) = local_shift.as_ref() {
            todo_shift::assert_todo_shift(local_shift, current, current)?;
        }
        let local = snapshot_conflict(
            db,
            op,
            kept_target,
            local_shift.as_ref(),
            node_id,
            current,
            reviewed_at,
        )?;
        return Ok(StudyOutcome::Conflict(local));
    }
    let day_learning = after.review_day_learning();
    if let Some(shift) = shift {
        todo_shift::write_todo_shift(db, node_id, shift)?;
    }
    if shift.is_some() && operation == Some("excerpt-sync") {
        todo_shift::write_reading_schedule(db, node_id, &after.reading)?;
        return Ok(StudyOutcome::Applied);
    }
    let needs_write = (shift.is_some() && current.reading.due_at != after.reading.due_at)
        || (after.buried_until_num().is_some()
            && after.buried_until_num() != current.buried_until_num())
        || !same_schedule(current, &after)
        || details.action == "undo"
        || (day_learning.is_some() && current.review_day_learning() != day_learning);
    if needs_write {
        write_schedule(db, node_id, &after)?;
    }
    if let Some(target) = &details.target {
        set_undo(db, node_id, target, true)?;
    }
    if let (Some(shift), Some(enrollment)) = (shift, details.enrollment_id.as_deref()) {
        if operation == Some("pause-todo") {
            rejoin::replay(db, op, enrollment, current, shift);
        }
    }
    Ok(StudyOutcome::Applied)
}

#[cfg(test)]
#[path = "mobile_sync_schedule_select_tests.rs"]
mod select_tests;
#[cfg(test)]
#[path = "mobile_sync_todo_shift_tests.rs"]
mod todo_shift_tests;
