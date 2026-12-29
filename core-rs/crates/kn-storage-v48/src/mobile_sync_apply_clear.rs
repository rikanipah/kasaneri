//! 清除观察、未观察评分挂起、排程加入依赖与 Anki 历史补齐（对齐桌面 clear-inbox/decision-enrollment/anki-training）。
use super::checks::{
    as_i64_js, get_setting_json, is_cleared_replay, js_safe_int, js_truthy, local_clear_id, op_id,
    op_kind, op_node, op_reviewed_at, read_card_clear_watermark, set_setting_value,
};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};

fn json_err(err: serde_json::Error) -> KnError {
    KnError::Serialization(err.to_string())
}

struct Observation {
    clear_id: Option<String>,
    previous: Option<String>,
}

fn valid_clear_id(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 42
        && text[..6].eq_ignore_ascii_case("clear:")
        && bytes[6..]
            .iter()
            .all(|b| b.is_ascii_hexdigit() || *b == b'-')
}

fn valid_previous_id(text: &str) -> bool {
    let len = text.chars().count();
    (8..=80).contains(&len)
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '-')
}

fn observation(op: &Value) -> Option<Observation> {
    let details = op.get("details").and_then(Value::as_str)?;
    let parsed: Value = serde_json::from_str(details).ok()?;
    let value = parsed.get("clearObservation")?.as_object()?;
    if value.get("cardId").and_then(Value::as_str) != op_node(op)
        || value.get("eventId").and_then(Value::as_str) != op_id(op)
    {
        return None;
    }
    let clear_id = match value.get("clearId")? {
        Value::Null => None,
        Value::String(text) if valid_clear_id(text) => Some(text.clone()),
        _ => return None,
    };
    let previous = match value.get("previous")? {
        Value::Null => None,
        Value::String(text) if valid_previous_id(text) && Some(text.as_str()) != op_id(op) => {
            Some(text.clone())
        }
        _ => return None,
    };
    Some(Observation { clear_id, previous })
}

fn clear_rating_evidence(op: &Value, clear_id: &str, seen: Option<&Observation>) -> Value {
    let rating_valid = op
        .get("rating")
        .and_then(Value::as_f64)
        .is_some_and(|v| [1.0, 2.0, 3.0, 4.0].contains(&v));
    let undone = op.get("undoneAt");
    let undo_valid = match undone {
        None | Some(Value::Null) => true,
        Some(value) => js_safe_int(value).is_some(),
    };
    let rating = if rating_valid {
        op.get("rating").cloned().unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let undone_at = if undo_valid {
        match undone {
            Some(Value::Number(_)) => undone.cloned().unwrap_or(Value::Null),
            _ => Value::Null,
        }
    } else {
        Value::Null
    };
    let seen_json = match seen {
        Some(obs) => json!({
            "clearId": obs.clear_id.clone().map(Value::String).unwrap_or(Value::Null),
            "previous": obs.previous.clone().map(Value::String).unwrap_or(Value::Null),
        }),
        None => Value::Null,
    };
    let disputed =
        !rating_valid || !undo_valid || op.get("reviewedAt").and_then(js_safe_int).is_none();
    json!({
        "clearId": clear_id,
        "fact": {
            "cardId": op_node(op).map(str::to_owned).unwrap_or_default(),
            "eventId": op_id(op).map(str::to_owned).unwrap_or_default(),
            "at": op.get("reviewedAt").cloned().unwrap_or(Value::Null),
            "rating": rating,
            "undoneAt": undone_at,
            "seen": seen_json,
        },
        "disputed": disputed,
    })
}

/// 对齐桌面 `stageUnobservedRating`：清除周期内的评分先挂起待裁决。
pub(super) fn stage_unobserved_rating(
    db: &Connection,
    op: &Value,
    ascending: bool,
) -> KnResult<bool> {
    if op_kind(op) != Some("fsrs") || !ascending {
        return Ok(false);
    }
    let (Some(node_id), Some(id)) = (op_node(op), op_id(op)) else {
        return Ok(false);
    };
    let clear_id = local_clear_id(db, node_id)?;
    let recorded: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hist.review_log WHERE node_id=?1 AND event_id=?2)",
            params![node_id, id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if recorded {
        return Ok(false);
    }
    let seen = observation(op);
    if let Some(seen_clear) = seen.as_ref().and_then(|s| s.clear_id.as_deref()) {
        if clear_id.as_deref() != Some(seen_clear) {
            let pending = get_setting_json(db, &format!("clearMarkerPending:{seen_clear}"))?;
            let card_matches = pending
                .as_ref()
                .and_then(|p| p.get("marker"))
                .and_then(|m| m.get("cardId"))
                .and_then(Value::as_str)
                == Some(node_id);
            if card_matches {
                let key = format!("clearAfter:{seen_clear}:{id}");
                if !get_setting_json(db, &key)?.is_some_and(|v| js_truthy(&v)) {
                    set_setting_value(db, &key, op)?;
                }
                return Ok(true);
            }
        }
    }
    let Some(clear_id) = clear_id else {
        return Ok(false);
    };
    let key = format!("clearRatingPending:{id}");
    let prior = get_setting_json(db, &key)?;
    let prior_truthy = prior.as_ref().is_some_and(js_truthy);
    let seen_matches = seen.as_ref().and_then(|s| s.clear_id.as_deref()) == Some(clear_id.as_str());
    if !prior_truthy && seen_matches {
        return Ok(false);
    }
    let evidence = clear_rating_evidence(op, &clear_id, seen.as_ref());
    if !prior_truthy {
        set_setting_value(db, &key, &evidence)?;
        return Ok(true);
    }
    let prior = prior.unwrap_or(Value::Null);
    if prior.get("disputed").is_some_and(js_truthy) {
        return Ok(true);
    }
    let same = prior
        .get("fact")
        .and_then(|f| serde_json::to_string(f).ok())
        .zip(serde_json::to_string(&evidence["fact"]).ok())
        .is_some_and(|(a, b)| a == b);
    if !same {
        let mut merged = prior.as_object().cloned().unwrap_or_else(Map::new);
        merged.insert("disputed".to_owned(), Value::Bool(true));
        merged.insert("contradiction".to_owned(), evidence["fact"].clone());
        set_setting_value(db, &key, &Value::Object(merged))?;
    }
    Ok(true)
}

fn valid_schedule_event_id(id: &str) -> bool {
    id.len() == 45
        && id.starts_with("schedule:")
        && id[9..]
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c) || c == '-')
}

/// 对齐桌面 `missingEnrollment`：排程加入原件未到前挂起本卡后续评分与暂停。
pub(super) fn missing_enrollment(
    db: &Connection,
    op: &Value,
    incoming: &std::collections::HashMap<String, String>,
) -> KnResult<bool> {
    let kind = op_kind(op);
    if kind != Some("fsrs") && kind != Some("schedule") {
        return Ok(false);
    }
    let Some(details) = op.get("details").and_then(Value::as_str) else {
        return Ok(false);
    };
    if !details.contains("decisionEnrollmentId") {
        return Ok(false);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(details) else {
        return Ok(false);
    };
    let Some(id) = parsed.get("decisionEnrollmentId").and_then(Value::as_str) else {
        return Ok(false);
    };
    if kind == Some("schedule")
        && (parsed.get("operation").and_then(Value::as_str) != Some("pause-todo")
            || parsed.get("enrollmentId").and_then(Value::as_str) != Some(id))
    {
        return Ok(false);
    }
    if !valid_schedule_event_id(id) {
        return Ok(false);
    }
    let (Some(node_id), Some(reviewed_at)) = (op_node(op), op_reviewed_at(op)) else {
        return Ok(false);
    };
    if incoming.get(id).map(String::as_str) == Some(node_id) {
        return Ok(false);
    }
    if reviewed_at <= read_card_clear_watermark(db, node_id)? {
        return Ok(false);
    }
    if is_cleared_replay(db, node_id, id, "schedule")? {
        return Ok(false);
    }
    let present: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hist.study_operations WHERE session_id='sync-schedule-v1' AND event_id=?1 AND node_id=?2)",
            params![id, node_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(!present)
}

fn key_count(value: &Value) -> Option<usize> {
    value.as_object().map(|obj| obj.len())
}

/// 对齐桌面 `fillMissingAnkiTraining`：补齐同导入评分的 training 分段。
pub(super) fn fill_missing_anki_training(db: &Connection, op: &Value) -> KnResult<bool> {
    let text_field = |key: &str| op.get(key).and_then(Value::as_str);
    let undone_is_null = matches!(op.get("undoneAt"), Some(Value::Null));
    let details = text_field("details");
    if text_field("algorithmVersion") != Some("anki:historical")
        || text_field("beforeState") != Some("null")
        || text_field("afterState") != Some("null")
        || !undone_is_null
        || !details.is_some_and(|text| text.contains("\"training\""))
    {
        return Ok(false);
    }
    let Some(details) = details else {
        return Ok(false);
    };
    let Ok(parsed) = serde_json::from_str::<Value>(details) else {
        return Ok(false);
    };
    let Some(object) = parsed.as_object() else {
        return Ok(false);
    };
    let Some(training) = object.get("training").filter(|v| js_truthy(v)) else {
        return Ok(false);
    };
    let reset = training.get("reset").filter(|v| js_truthy(v));
    let expected_keys = if reset.is_some() { 2 } else { 1 };
    let Some(start) = training.get("segmentStart") else {
        return Ok(false);
    };
    let rating = op.get("rating").and_then(Value::as_f64);
    let reviewed_at = op_reviewed_at(op);
    let Some(reviewed_at) = reviewed_at else {
        return Ok(false);
    };
    if key_count(training) != Some(expected_keys) {
        return Ok(false);
    }
    let start_valid = match start {
        Value::Null => true,
        value => js_safe_int(value).is_some_and(|s| s > 0 && s <= reviewed_at),
    };
    if !start_valid {
        return Ok(false);
    }
    let Some(source_key) = object.get("sourceKey").and_then(Value::as_str) else {
        return Ok(false);
    };
    if source_key.is_empty() {
        return Ok(false);
    }
    let Some(anki) = object.get("anki").filter(|v| v.is_object()) else {
        return Ok(false);
    };
    let Some(cid) = anki.get("cid").and_then(js_safe_int) else {
        return Ok(false);
    };
    let anki_id = anki.get("id").and_then(Value::as_f64);
    let anki_ease = anki.get("ease").and_then(Value::as_f64);
    let anki_type = match anki.get("type") {
        None | Some(Value::Null) => -1.0,
        Some(value) => match value.as_f64() {
            Some(number) => number,
            None => return Ok(false),
        },
    };
    if anki_id != Some(reviewed_at as f64)
        || rating.is_none_or(|r| !(1.0..=4.0).contains(&r))
        || anki_ease != rating
        || !(0.0..=3.0).contains(&anki_type)
        || anki_type.fract() != 0.0
    {
        return Ok(false);
    }
    if anki_type == 3.0 && !anki.get("factor").is_some_and(js_truthy) {
        return Ok(false);
    }
    if let Some(reset) = reset {
        let reset_id = reset.get("id").and_then(js_safe_int);
        let reset_ok = start.is_null()
            && key_count(reset) == Some(5)
            && reset_id.is_some_and(|r| r > reviewed_at && r <= 253_402_207_200_000)
            && reset.get("cid").and_then(Value::as_f64) == Some(cid as f64)
            && reset.get("type").and_then(Value::as_f64) == Some(4.0)
            && reset.get("ease").and_then(Value::as_f64) == Some(0.0)
            && reset.get("factor").and_then(Value::as_f64) == Some(0.0);
        if !reset_ok {
            return Ok(false);
        }
    }
    let mut original = Map::new();
    for (key, value) in object {
        if key != "training" {
            original.insert(key.clone(), value.clone());
        }
    }
    let original_value = Value::Object(original);
    let original_json = serde_json::to_string(&original_value).map_err(json_err)?;
    let mut training_out = Map::new();
    training_out.insert("segmentStart".to_owned(), start.clone());
    if let Some(reset) = reset {
        training_out.insert("reset".to_owned(), reset.clone());
    }
    let mut rebuilt: Map<String, Value> = serde_json::from_str(&original_json).map_err(json_err)?;
    rebuilt.insert("training".to_owned(), Value::Object(training_out));
    let new_details = serde_json::to_string(&Value::Object(rebuilt)).map_err(json_err)?;
    let changes = db
        .execute(
            "UPDATE hist.review_log SET details=?1
              WHERE event_id=?2 AND node_id=?3 AND reviewed_at=?4 AND rating=?5
                AND (details=?6 OR CASE WHEN ?7=1 AND json_valid(details) THEN
                  json_type(details,'$.training.segmentStart') IN ('integer','null')
                  AND details=json_set(?8,'$.training',json_object('segmentStart',json_extract(details,'$.training.segmentStart')))
                ELSE 0 END)
                AND algorithm_version='anki:historical' AND before_state='null' AND after_state='null'
                AND undone_at IS NULL AND NOT EXISTS (
                  SELECT 1 FROM hist.anki_review_log WHERE source_key=?9 AND card_id=?10 AND node_id=hist.review_log.node_id
                )",
            params![
                new_details,
                op_id(op).unwrap_or(""),
                op_node(op).unwrap_or(""),
                reviewed_at,
                op.get("rating").and_then(as_i64_js).unwrap_or(0),
                original_json.clone(),
                if reset.is_some() { 1 } else { 0 },
                original_json,
                source_key,
                cid.to_string(),
            ],
        )
        .map_err(map_sql_err)?;
    Ok(changes == 1)
}
