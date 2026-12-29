//! 排程事件信封落盘：按配对注解保留补偿或摘录来源。
use super::super::checks::{op_id, op_node, op_reviewed_at};
use super::super::effects::append_sync_op;
use super::super::schedule_history::PairAnnotation;
use super::{insert_study_operation, SCHEDULE_SESSION};
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

pub(super) fn store_op(db: &Connection, op: &Value, annotation: &PairAnnotation) -> KnResult<bool> {
    let node_id = op_node(op).unwrap_or("");
    let event_id = op_id(op).unwrap_or("");
    let reviewed_at = op_reviewed_at(op).unwrap_or(0);
    let before_state = op
        .get("beforeState")
        .and_then(Value::as_str)
        .unwrap_or("null");
    let after_state = op
        .get("afterState")
        .and_then(Value::as_str)
        .unwrap_or("null");
    let details = op.get("details").and_then(Value::as_str).unwrap_or("{}");
    let mut envelope = Map::new();
    envelope.insert("schedule".into(), json!(after_state));
    envelope.insert("details".into(), json!(details));
    match annotation {
        PairAnnotation::None => {}
        PairAnnotation::Compensation => {
            envelope.insert("compensation".into(), json!(true));
        }
        PairAnnotation::Excerpt { history_id } => {
            envelope.insert("historyId".into(), json!(history_id));
            envelope.insert("operation".into(), json!("excerpt"));
        }
    }
    let encoded = serde_json::to_string(&Value::Object(envelope))
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    if !insert_study_operation(
        db,
        event_id,
        SCHEDULE_SESSION,
        node_id,
        reviewed_at,
        before_state,
        &encoded,
    )? {
        return Ok(false);
    }
    append_sync_op(db, "study", event_id)?;
    Ok(true)
}
