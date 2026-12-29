//! 优先度历史事件应用（对齐桌面 `priority-history.ts`）。
use super::checks::{js_truthy, op_id, op_kind, op_node};
use super::effects::append_sync_op;
use super::schedule::{insert_study_operation, strict_safe_int};
use super::schedule_history::{
    mark_study_operation_undone, read_study_change_rows, sha256_base64url,
};
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

const PRIORITY_SESSION: &str = "sync-priority-v1";
const PRIORITY_PREFIX: &str = "schedule:priority:";

fn priority_identity(node_id: &str, history_id: &str, undo: bool) -> KnResult<String> {
    let array = json!([node_id, history_id]);
    let input = serde_json::to_string(&array).map_err(|e| KnError::Serialization(e.to_string()))?;
    let key = sha256_base64url(&input);
    Ok(format!(
        "{PRIORITY_PREFIX}{}:{key}",
        if undo { "undo" } else { "set" }
    ))
}

fn priority_details(history_id: &str, undo: bool) -> KnResult<String> {
    let mut map = Map::new();
    map.insert(
        "action".into(),
        json!(if undo { "priorityUndo" } else { "priority" }),
    );
    map.insert("historyId".into(), json!(history_id));
    serde_json::to_string(&Value::Object(map)).map_err(|e| KnError::Serialization(e.to_string()))
}

fn store_priority(
    db: &Connection,
    node_id: &str,
    reviewed_at: i64,
    history_id: &str,
    undo: bool,
) -> KnResult<bool> {
    let id = priority_identity(node_id, history_id, undo)?;
    let original = priority_identity(node_id, history_id, false)?;
    let reverse = priority_identity(node_id, history_id, true)?;
    let lookup = if undo { original.clone() } else { reverse };
    let rows = read_study_change_rows(db, PRIORITY_SESSION, std::slice::from_ref(&lookup))?;
    let other = rows.first();
    if undo {
        if let Some(other) = other {
            let parsed: Value = serde_json::from_str(&other.after_state)
                .map_err(|e| KnError::Serialization(e.to_string()))?;
            if parsed
                .as_object()
                .and_then(|object| object.get("priorityOrigin"))
                .is_some_and(js_truthy)
            {
                return Ok(false);
            }
        }
    }
    let details = priority_details(history_id, undo)?;
    let mut envelope = Map::new();
    envelope.insert("schedule".into(), json!("{}"));
    envelope.insert("details".into(), json!(details));
    if undo {
        envelope.insert("compensation".into(), json!(true));
    } else {
        envelope.insert("historyId".into(), json!(history_id));
        envelope.insert("operation".into(), json!("priority"));
    }
    let payload = serde_json::to_string(&Value::Object(envelope))
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    if !insert_study_operation(
        db,
        &id,
        PRIORITY_SESSION,
        node_id,
        reviewed_at,
        "{}",
        &payload,
    )? {
        return Ok(false);
    }
    append_sync_op(db, "study", &id)?;
    if let Some(other) = other {
        let mark_at = if undo { reviewed_at } else { other.reviewed_at };
        mark_study_operation_undone(db, &original, node_id, Some(mark_at))?;
    }
    Ok(true)
}

pub(super) fn apply_priority_history(
    db: &Connection,
    op: &Value,
    clock_limit: i64,
    ascending: bool,
) -> KnResult<bool> {
    if !ascending || op_kind(op) != Some("schedule") {
        return Ok(false);
    }
    let Some(reviewed_at) = strict_safe_int(op.get("reviewedAt")) else {
        return Ok(false);
    };
    if reviewed_at <= 0 || reviewed_at > clock_limit {
        return Ok(false);
    }
    let before_ok = op.get("beforeState").and_then(Value::as_str) == Some("{}");
    let after_ok = op.get("afterState").and_then(Value::as_str) == Some("{}");
    if !before_ok
        || !after_ok
        || !matches!(op.get("undoneAt"), Some(Value::Null))
        || !matches!(op.get("rating"), Some(Value::Null))
        || !matches!(op.get("algorithmVersion"), Some(Value::Null))
    {
        return Ok(false);
    }
    let Some(details_text) = op.get("details").and_then(Value::as_str) else {
        return Ok(false);
    };
    if details_text.encode_utf16().count() > 1024 {
        return Ok(false);
    }
    let undo = match op.get("action").and_then(Value::as_str) {
        Some("priority") => false,
        Some("priorityUndo") => true,
        _ => return Ok(false),
    };
    let Ok(parsed) = serde_json::from_str::<Value>(details_text) else {
        return Ok(false);
    };
    let Some(history_id) = parsed
        .as_object()
        .and_then(|object| object.get("historyId"))
        .and_then(Value::as_str)
    else {
        return Ok(false);
    };
    if history_id.trim().is_empty() || history_id.encode_utf16().count() > 128 {
        return Ok(false);
    }
    let Some(node_id) = op_node(op) else {
        return Ok(false);
    };
    if priority_details(history_id, undo)? != details_text
        || priority_identity(node_id, history_id, undo)? != op_id(op).unwrap_or("")
    {
        return Ok(false);
    }
    store_priority(db, node_id, reviewed_at, history_id, undo)
}
