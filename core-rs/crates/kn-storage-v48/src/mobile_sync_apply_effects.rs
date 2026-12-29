//! 普通同步事件应用的日志、流、卡片与阅读态读取投影。
use super::checks::{
    as_i64_js, get_setting_json, js_number, js_truthy, op_id, op_kind, op_node, op_reviewed_at,
    op_undone_at, parse_js_date_ms,
};
use crate::connection::map_sql_err;
use kn_domain::study_day::next_day_start_ms;
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(super) fn text_field<'a>(op: &'a Value, key: &str) -> Option<&'a str> {
    op.get(key).and_then(Value::as_str)
}

pub(super) fn insert_review_log(db: &Connection, op: &Value) -> KnResult<bool> {
    let rating = op.get("rating").and_then(as_i64_js).unwrap_or(1);
    let version = text_field(op, "algorithmVersion")
        .filter(|v| !v.is_empty())
        .unwrap_or("unknown");
    let changes = db
        .execute(
            "INSERT OR IGNORE INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                op_id(op).unwrap_or(""),
                op_node(op).unwrap_or(""),
                op_reviewed_at(op).unwrap_or(0),
                rating,
                version,
                text_field(op, "beforeState").unwrap_or("null"),
                text_field(op, "afterState").unwrap_or("null"),
                text_field(op, "details").unwrap_or("{}"),
                op_undone_at(op),
            ],
        )
        .map_err(map_sql_err)?;
    Ok(changes > 0)
}

pub(super) fn insert_reading_log(db: &Connection, op: &Value) -> KnResult<bool> {
    let action = text_field(op, "action")
        .filter(|v| !v.is_empty())
        .unwrap_or("read");
    let changes = db
        .execute(
            "INSERT OR IGNORE INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                op_id(op).unwrap_or(""),
                op_node(op).unwrap_or(""),
                op_reviewed_at(op).unwrap_or(0),
                action,
                text_field(op, "beforeState").unwrap_or("null"),
                text_field(op, "afterState").unwrap_or("null"),
                op_undone_at(op),
            ],
        )
        .map_err(map_sql_err)?;
    Ok(changes > 0)
}

pub(super) fn mark_review_log_undone(
    db: &Connection,
    event_id: &str,
    undone_at: i64,
) -> KnResult<bool> {
    let changes = db
        .execute(
            "UPDATE hist.review_log SET undone_at=?1 WHERE event_id=?2 AND undone_at IS NULL",
            params![undone_at, event_id],
        )
        .map_err(map_sql_err)?;
    Ok(changes > 0)
}

pub(super) fn mark_reading_log_undone(
    db: &Connection,
    event_id: &str,
    undone_at: i64,
) -> KnResult<bool> {
    let changes = db
        .execute(
            "UPDATE hist.reading_log SET undone_at=?1 WHERE event_id=?2 AND undone_at IS NULL",
            params![undone_at, event_id],
        )
        .map_err(map_sql_err)?;
    Ok(changes > 0)
}

pub(super) fn append_sync_op(db: &Connection, kind: &str, event_id: &str) -> KnResult<()> {
    db.execute(
        "INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?1,?2)",
        params![kind, event_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn touch_sync_op(db: &Connection, kind: &str, event_id: &str) -> KnResult<()> {
    db.execute("DELETE FROM sync_op_stream WHERE event_id=?1", [event_id])
        .map_err(map_sql_err)?;
    db.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES(?1,?2)",
        params![kind, event_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn non_empty_text(raw: Option<String>, fallback: &str) -> String {
    match raw {
        Some(text) if !text.is_empty() => text,
        _ => fallback.to_owned(),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_op_row(
    kind: &str,
    event_id: String,
    node_id: String,
    reviewed_at: i64,
    rating: Option<i64>,
    action: Option<String>,
    algorithm: Option<String>,
    before: Option<String>,
    after: Option<String>,
    details: Option<String>,
    undone: Option<i64>,
) -> Value {
    let opt_text = |value: Option<String>| match value {
        Some(text) if !text.is_empty() => Value::String(text),
        _ => Value::Null,
    };
    json!({
        "id": event_id,
        "kind": kind,
        "nodeId": node_id,
        "reviewedAt": reviewed_at,
        "rating": rating.map(Value::from).unwrap_or(Value::Null),
        "action": opt_text(action),
        "algorithmVersion": opt_text(algorithm),
        "beforeState": non_empty_text(before, "null"),
        "afterState": non_empty_text(after, "null"),
        "details": non_empty_text(details, "{}"),
        "undoneAt": undone.filter(|v| *v != 0).map(Value::from).unwrap_or(Value::Null),
    })
}

pub(super) fn read_latest_local_op(
    db: &Connection,
    kind: &str,
    node_id: &str,
    local_at: i64,
    op_id: &str,
) -> KnResult<Option<Value>> {
    if kind == "fsrs" {
        let row = db
            .query_row(
                "SELECT event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at
                 FROM hist.review_log WHERE node_id=?1 AND reviewed_at=?2 AND undone_at IS NULL AND event_id<>?3
                 ORDER BY event_id DESC LIMIT 1",
                params![node_id, local_at, op_id],
                |r| {
                    Ok(build_op_row(
                        "fsrs",
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        Some(r.get(3)?),
                        None,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                    ))
                },
            )
            .optional()
            .map_err(map_sql_err)?;
        return Ok(row);
    }
    let row = db
        .query_row(
            "SELECT event_id,node_id,reviewed_at,action,before_state,after_state,undone_at
             FROM hist.reading_log WHERE node_id=?1 AND reviewed_at=?2 AND undone_at IS NULL AND event_id<>?3
             ORDER BY event_id DESC LIMIT 1",
            params![node_id, local_at, op_id],
            |r| {
                Ok(build_op_row(
                    "reading",
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    None,
                    r.get(3)?,
                    None,
                    r.get(4)?,
                    r.get(5)?,
                    None,
                    r.get(6)?,
                ))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(row)
}

pub(super) fn read_reading_state_row(db: &Connection, node_id: &str) -> KnResult<Option<Value>> {
    db.query_row(
        "SELECT node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position,postponed_at,buried_until,folder_id,eligible
         FROM reading_state WHERE node_id=?1",
        [node_id],
        |r| {
            Ok(json!({
                "node_id": r.get::<_, String>(0)?,
                "due_at": r.get::<_, i64>(1)?,
                "interval_ms": r.get::<_, i64>(2)?,
                "reps": r.get::<_, i64>(3)?,
                "last_read_at": r.get::<_, Option<i64>>(4)?,
                "enabled": r.get::<_, i64>(5)?,
                "revision": r.get::<_, i64>(6)?,
                "reading_position": r.get::<_, i64>(7)?,
                "postponed_at": r.get::<_, i64>(8)?,
                "buried_until": r.get::<_, i64>(9)?,
                "folder_id": r.get::<_, Option<String>>(10)?,
                "eligible": r.get::<_, i64>(11)?,
            }))
        },
    )
    .optional()
    .map_err(map_sql_err)
}

pub(super) fn read_review_card_state(db: &Connection, node_id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT state FROM review_cards WHERE node_id=?1",
        [node_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

fn previous_operation_at(op: &Value) -> Option<i64> {
    let raw = text_field(op, "beforeState")?;
    let state: Value = serde_json::from_str(raw).ok()?;
    if !(state.is_object() || state.is_array()) {
        return None;
    }
    let at = if op_kind(op) == Some("fsrs") {
        let last = state.get("lastReviewAt");
        if last.is_some_and(js_truthy) {
            parse_js_date_ms(last?)?
        } else {
            0
        }
    } else {
        let raw_at = state.get("last_read_at");
        let number = match raw_at {
            Some(value) if js_truthy(value) => js_number(value)?,
            _ => 0.0,
        };
        if !number.is_finite() {
            return None;
        }
        number.trunc() as i64
    };
    Some(at)
}

pub(super) fn previous_at(op: &Value) -> Option<i64> {
    previous_operation_at(op)
}

fn js_stage(value: Option<&Value>) -> i64 {
    match value {
        None | Some(Value::Null) => 0,
        Some(Value::Number(_) | Value::String(_)) => js_number(value.unwrap_or(&Value::Null))
            .filter(|v| v.is_finite())
            .map(|v| v.trunc() as i64)
            .unwrap_or(0),
        Some(Value::Bool(flag)) => i64::from(*flag),
        Some(_) => 0,
    }
}

fn js_learning_step(value: Option<&Value>) -> i64 {
    let raw = match value {
        None | Some(Value::Null) => 0.0,
        Some(Value::Number(_) | Value::String(_)) => {
            js_number(value.unwrap_or(&Value::Null)).unwrap_or(f64::NAN)
        }
        Some(Value::Bool(flag)) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Some(_) => f64::NAN,
    };
    let stepped = raw.floor().max(0.0);
    if !stepped.is_finite() || stepped == 0.0 {
        0
    } else {
        stepped as i64
    }
}

fn study_day_start_hour(db: &Connection) -> KnResult<u32> {
    let settings = get_setting_json(db, "studySettings")?.unwrap_or(Value::Null);
    let configured = settings.get("dayStartHour");
    let hour = match configured {
        Some(value) => {
            if *value == Value::Null {
                4.0
            } else {
                js_number(value).unwrap_or(f64::NAN)
            }
        }
        None => 4.0,
    };
    if hour.is_finite() && (0.0..=23.0).contains(&hour) {
        Ok((hour + 0.5).floor() as u32)
    } else {
        Ok(4)
    }
}

pub(super) fn synced_review_columns(
    db: &Connection,
    after: &Value,
    reviewed_at: i64,
    due_at: i64,
) -> KnResult<(i64, i64, i64)> {
    let stage = js_stage(after.get("state"));
    let learning_step = js_learning_step(after.get("learningStep"));
    let day_learning = synced_day_learning(db, stage, after, reviewed_at, due_at)?;
    Ok((stage, learning_step, day_learning))
}

fn synced_day_learning(
    db: &Connection,
    stage: i64,
    after: &Value,
    reviewed_at: i64,
    due_at: i64,
) -> KnResult<i64> {
    if stage != 1 && stage != 3 {
        return Ok(0);
    }
    if let Some(value) = after.get("dayLearning") {
        if let Some(number) = value.as_f64() {
            if number == 0.0 || number == 1.0 {
                return Ok(number as i64);
            }
        }
    }
    let hour = study_day_start_hour(db)?;
    let next = next_day_start_ms(reviewed_at, hour, None)?;
    Ok(i64::from(due_at >= next))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn update_review_card_effect(
    db: &Connection,
    node_id: &str,
    after_state: &str,
    after: &Value,
    due_at: i64,
    reviewed_at: i64,
    algorithm_version: &str,
) -> KnResult<()> {
    let (stage, learning_step, day_learning) =
        synced_review_columns(db, after, reviewed_at, due_at)?;
    db.execute(
        "UPDATE review_cards SET state=?1,stage=?2,due_at=?3,day_learning=?4,learning_step=?5,algorithm_version=?6,revision=revision+1,updated_at=?7 WHERE node_id=?8",
        params![
            after_state,
            stage,
            due_at,
            day_learning,
            learning_step,
            algorithm_version,
            crate::connection::now_millis(),
            node_id
        ],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
