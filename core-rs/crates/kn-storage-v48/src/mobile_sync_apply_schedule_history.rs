//! 排程历史配对、搁置序号与摘要工具（对齐桌面 `schedule-history.ts` / `burial-order.ts`）。
use super::checks::{op_id, op_node, op_reviewed_at};
use super::schedule_state::{bool_of, Schedule};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug)]
pub(super) struct StudyChangeRow {
    pub(super) event_id: String,
    pub(super) node_id: String,
    pub(super) reviewed_at: i64,
    pub(super) before_state: String,
    pub(super) after_state: String,
}

pub(super) fn read_study_change_rows(
    db: &Connection,
    session: &str,
    ids: &[String],
) -> KnResult<Vec<StudyChangeRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let payload =
        serde_json::to_string(ids).map_err(|err| KnError::Serialization(err.to_string()))?;
    let mut stmt = db
        .prepare(
            "SELECT event_id,node_id,reviewed_at,before_state,after_state
             FROM hist.study_operations WHERE session_id=?1
               AND event_id IN(SELECT value FROM json_each(?2))",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![session, payload], |row| {
            Ok(StudyChangeRow {
                event_id: row.get(0)?,
                node_id: row.get(1)?,
                reviewed_at: row.get(2)?,
                before_state: row.get(3)?,
                after_state: row.get(4)?,
            })
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    Ok(rows)
}

pub(super) fn recent_card_operations(
    db: &Connection,
    node_id: &str,
    limit: i64,
) -> KnResult<Vec<StudyChangeRow>> {
    let mut stmt = db
        .prepare(
            "SELECT event_id,node_id,reviewed_at,before_state,after_state
             FROM hist.study_operations WHERE node_id=?1 ORDER BY rowid DESC LIMIT ?2",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![node_id, limit], |row| {
            Ok(StudyChangeRow {
                event_id: row.get(0)?,
                node_id: row.get(1)?,
                reviewed_at: row.get(2)?,
                before_state: row.get(3)?,
                after_state: row.get(4)?,
            })
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    Ok(rows)
}

pub(super) fn mark_study_operation_undone(
    db: &Connection,
    event_id: &str,
    node_id: &str,
    value: Option<i64>,
) -> KnResult<()> {
    db.execute(
        "UPDATE hist.study_operations SET undone_at=?1 WHERE event_id=?2 AND node_id=?3",
        params![value, event_id, node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    format!("{digest:x}")
}

pub(super) fn sha256_base64url(text: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::new();
    let mut index = 0;
    while index + 3 <= digest.len() {
        let chunk = u32::from(digest[index]) << 16
            | u32::from(digest[index + 1]) << 8
            | u32::from(digest[index + 2]);
        out.push(ALPHABET[((chunk >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((chunk >> 12) & 63) as usize] as char);
        out.push(ALPHABET[((chunk >> 6) & 63) as usize] as char);
        out.push(ALPHABET[(chunk & 63) as usize] as char);
        index += 3;
    }
    let remaining = digest.len() - index;
    if remaining == 1 {
        let chunk = u32::from(digest[index]) << 16;
        out.push(ALPHABET[((chunk >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((chunk >> 12) & 63) as usize] as char);
    } else if remaining == 2 {
        let chunk = u32::from(digest[index]) << 16 | u32::from(digest[index + 1]) << 8;
        out.push(ALPHABET[((chunk >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((chunk >> 12) & 63) as usize] as char);
        out.push(ALPHABET[((chunk >> 6) & 63) as usize] as char);
    }
    out
}

pub(super) fn schedule_reverse_id(node_id: &str, event_id: &str) -> KnResult<String> {
    let payload =
        serde_json::to_string(&serde_json::json!(["schedule-undo-v1", node_id, event_id]))
            .map_err(|err| KnError::Serialization(err.to_string()))?;
    Ok(format!("schedule:{}", sha256_hex(&payload)))
}

pub(super) fn deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(l, r)| deep_equal(l, r))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(key, value)| y.get(key).is_some_and(|other| deep_equal(value, other)))
        }
        _ => false,
    }
}

pub(super) fn opt_deep_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(left), Some(right)) => deep_equal(left, right),
        _ => false,
    }
}

pub(super) fn todo_side<'a>(details: &'a Value, key: &str) -> Option<&'a Value> {
    let shift = details.as_object()?.get("todoShift")?;
    shift.as_object()?.get(key)
}

pub(super) enum PairAnnotation {
    None,
    Excerpt { history_id: String },
    Compensation,
}

pub(super) enum PairOutcome {
    Proceed {
        annotation: PairAnnotation,
        undone: Option<(String, i64)>,
        skip: bool,
    },
    SkipNoWrite,
}

pub(super) fn invalid_ref() -> KnError {
    KnError::InvalidInput("撤销引用无效。".to_owned())
}

pub(super) fn valid_reverse_ref(text: &str) -> bool {
    text.strip_prefix("schedule:").is_some_and(|rest| {
        rest.len() == 36
            && rest
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase() || c == '-')
    })
}

fn valid_excerpt_id(text: &str) -> bool {
    text.len() == 36
        && text
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase() || c == '-')
}

#[allow(clippy::too_many_arguments)]
pub(super) fn history_pair(
    db: &Connection,
    session: &str,
    details: &Value,
    before_value: &Value,
    after_value: &Value,
    before: &Schedule,
    after: &Schedule,
    node_id: &str,
    op_id: &str,
    reviewed_at: i64,
) -> KnResult<PairOutcome> {
    let excerpt = details.as_object().and_then(|o| o.get("excerptEvent"));
    let undo = details.as_object().and_then(|o| o.get("undoScheduleId"));
    let empty = || PairOutcome::Proceed {
        annotation: PairAnnotation::None,
        undone: None,
        skip: false,
    };
    let original;
    let reverse;
    let annotation;
    if let Some(excerpt_value) = excerpt {
        let shift = todo_side(details, "todoShift");
        let previous_pending = shift
            .and_then(|s| s.get("previous"))
            .and_then(|s| s.get("pending"));
        let next_pending = shift
            .and_then(|s| s.get("next"))
            .and_then(|s| s.get("pending"));
        let has_previous = previous_pending.is_some_and(|p| !p.is_null());
        let has_next = next_pending.is_some_and(|p| !p.is_null());
        let valid = excerpt_value.as_str().is_some_and(valid_excerpt_id)
            && undo.is_none()
            && details.get("action").and_then(Value::as_str) == Some("queue")
            && details.get("operation").and_then(Value::as_str) == Some("excerpt-sync")
            && shift.is_some()
            && has_previous != has_next;
        if !valid {
            return Err(invalid_ref());
        }
        let excerpt_id = excerpt_value.as_str().unwrap_or("");
        original = format!("schedule:{excerpt_id}");
        let pending = previous_pending.or(next_pending).unwrap_or(&Value::Null);
        reverse = super::schedule::todo_shift::excerpt_undo_id(node_id, pending)
            .ok_or_else(invalid_ref)?;
        if op_id != if has_previous { &reverse } else { &original } {
            return Err(invalid_ref());
        }
        annotation = if has_previous {
            PairAnnotation::Compensation
        } else {
            PairAnnotation::Excerpt {
                history_id: excerpt_id.to_owned(),
            }
        };
    } else {
        if before.hold == after.hold && before.buried == after.buried {
            if undo.is_some() {
                return Err(invalid_ref());
            }
            return Ok(empty());
        }
        if let Some(value) = undo {
            let valid = value.as_str().is_some_and(valid_reverse_ref)
                && details.get("action").and_then(Value::as_str) == Some("queue")
                && schedule_reverse_id(node_id, value.as_str().unwrap_or(""))? == op_id;
            if !valid {
                return Err(invalid_ref());
            }
        }
        if details.get("action").and_then(Value::as_str) != Some("queue") {
            return Ok(empty());
        }
        original = undo
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| op_id.to_owned());
        reverse = schedule_reverse_id(node_id, &original)?;
        annotation = if op_id == reverse {
            PairAnnotation::Compensation
        } else {
            PairAnnotation::None
        };
    }
    let reversing = matches!(annotation, PairAnnotation::Compensation);
    let lookup = if reversing {
        original.clone()
    } else {
        reverse.clone()
    };
    let rows = read_study_change_rows(db, session, std::slice::from_ref(&lookup))?;
    let Some(peer) = rows.first() else {
        if reversing {
            return Ok(PairOutcome::SkipNoWrite);
        }
        return Ok(PairOutcome::Proceed {
            annotation,
            undone: None,
            skip: false,
        });
    };
    let envelope: Value = serde_json::from_str(&peer.after_state)
        .map_err(|_| KnError::Serialization("peer after_state invalid".to_owned()))?;
    let other: Value = envelope
        .get("details")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::Serialization("peer details missing".to_owned()))
        .and_then(|text| {
            serde_json::from_str(text)
                .map_err(|_| KnError::Serialization("peer details invalid".to_owned()))
        })?;
    let peer_before: Value = serde_json::from_str(&peer.before_state)
        .map_err(|_| KnError::Serialization("peer before_state invalid".to_owned()))?;
    let peer_schedule: Value = serde_json::from_str(
        envelope
            .get("schedule")
            .and_then(Value::as_str)
            .unwrap_or("null"),
    )
    .map_err(|_| KnError::Serialization("peer schedule invalid".to_owned()))?;
    let expected_undo = if reversing || excerpt.is_some() {
        None
    } else {
        Some(original.as_str())
    };
    let actual_undo = other.as_object().and_then(|o| o.get("undoScheduleId"));
    let undo_matches = match (expected_undo, actual_undo) {
        (None, None) => true,
        (Some(expected), Some(Value::String(actual))) => actual == expected,
        _ => false,
    };
    let excerpt_matches = opt_deep_equal(
        other.as_object().and_then(|o| o.get("excerptEvent")),
        excerpt,
    );
    let matches = peer.node_id == node_id
        && other.get("action").and_then(Value::as_str) == Some("queue")
        && excerpt_matches
        && undo_matches
        && deep_equal(&peer_before, after_value)
        && deep_equal(&peer_schedule, before_value)
        && opt_deep_equal(todo_side(&other, "previous"), todo_side(details, "next"))
        && opt_deep_equal(todo_side(&other, "next"), todo_side(details, "previous"));
    if !matches {
        if reversing {
            return Err(invalid_ref());
        }
        return Ok(PairOutcome::Proceed {
            annotation,
            undone: None,
            skip: false,
        });
    }
    let undone_at = if reversing {
        reviewed_at
    } else {
        peer.reviewed_at
    };
    Ok(PairOutcome::Proceed {
        annotation,
        undone: Some((original, undone_at)),
        skip: !reversing,
    })
}

fn burial_changed(before: &Schedule, after: &Schedule) -> bool {
    bool_of(before.buried) != bool_of(after.buried)
        || before.buried_until_num() != after.buried_until_num()
}

struct BurialChange {
    at: i64,
    id: String,
    ordinal: i64,
}

fn last_burial_change(
    db: &Connection,
    node_id: &str,
    at: i64,
    include_undo: bool,
) -> KnResult<Option<BurialChange>> {
    db.query_row(
        "SELECT reviewed_at AS at,event_id AS id,
            json_extract(json_extract(after_state,'$.details'),'$.burialOrder') AS ordinal
         FROM hist.study_operations WHERE node_id=?1 AND reviewed_at>=?2 AND session_id='sync-schedule-v1'
         AND json_valid(after_state) AND json_valid(json_extract(after_state,'$.details'))
         AND (?3=1 OR (undone_at IS NULL AND json_extract(json_extract(after_state,'$.details'),'$.undoScheduleId') IS NULL))
         AND ordinal IS NOT NULL ORDER BY reviewed_at DESC,ordinal DESC,event_id DESC LIMIT 1",
        params![node_id, at, i64::from(include_undo)],
        |row| {
            Ok(BurialChange {
                at: row.get(0)?,
                id: row.get(1)?,
                ordinal: row.get::<_, i64>(2)?,
            })
        },
    )
    .optional()
    .map_err(map_sql_err)
}

fn strict_safe_int(value: &Value) -> Option<i64> {
    let number = value.as_number()?;
    if let Some(int) = number.as_i64() {
        return (int.unsigned_abs() <= 9_007_199_254_740_991).then_some(int);
    }
    let float = number.as_f64()?;
    (float.is_finite() && float.fract() == 0.0 && float.abs() <= 9_007_199_254_740_991.0)
        .then_some(float as i64)
}

fn js_str_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub(super) fn late_burial(
    db: &Connection,
    op: &Value,
    before: &Schedule,
    after: &Schedule,
    order: Option<&Value>,
) -> KnResult<bool> {
    let toggle = burial_changed(before, after);
    let order_value = match order {
        Some(value) => {
            let valid =
                toggle && strict_safe_int(value).is_some_and(|v| v > 0 && v <= 2_147_483_647);
            if !valid {
                return Err(super::schedule_state::validate_error());
            }
            strict_safe_int(value).unwrap_or(0)
        }
        None => 0,
    };
    if !toggle {
        return Ok(false);
    }
    let reviewed_at = op_reviewed_at(op).unwrap_or(0);
    if let Some(until) = after.buried_until_num() {
        let until_value = until.as_f64();
        if until_value <= reviewed_at as f64
            || until_value - reviewed_at as f64 > 2.0 * 86_400_000.0
        {
            return Err(super::schedule_state::validate_error());
        }
    }
    let prev = last_burial_change(db, op_node(op).unwrap_or(""), reviewed_at, false)?;
    let Some(prev) = prev else {
        return Ok(false);
    };
    let op_id = op_id(op).unwrap_or("");
    Ok(prev.at > reviewed_at
        || prev.ordinal > order_value
        || (prev.ordinal == order_value && js_str_cmp(&prev.id, op_id) != std::cmp::Ordering::Less))
}
