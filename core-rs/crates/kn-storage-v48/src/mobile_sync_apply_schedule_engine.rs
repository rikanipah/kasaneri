//! 普通同步事件新鲜队列阶段：排序、同毫秒顺序、排程事件与 fsrs/reading 归约。
use super::checks::{
    as_i64_js, delete_setting, js_truthy, op_id, op_kind, op_node, op_reviewed_at, parse_js_date_ms,
};
use super::effects::{
    read_latest_local_op, read_reading_state_row, read_review_card_state, update_review_card_effect,
};
use super::projection::{apply_leech_effect, update_reading_state_effect};
use super::schedule::{apply_study_change, StudyOutcome};
use super::schedule_state::read_schedule;
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::collections::HashMap;

fn js_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn sort_tie_groups(node_ops: &mut [Value]) {
    let mut start = 0;
    while start < node_ops.len() {
        let at = op_reviewed_at(&node_ops[start]).unwrap_or(0);
        let mut end = start + 1;
        while end < node_ops.len() && op_reviewed_at(&node_ops[end]).unwrap_or(0) == at {
            end += 1;
        }
        if end - start > 1
            && node_ops[start..end]
                .iter()
                .all(|op| op_kind(op) != Some("schedule"))
        {
            node_ops[start..end]
                .sort_by(|a, b| js_cmp(op_id(a).unwrap_or(""), op_id(b).unwrap_or("")));
        }
        start = end;
    }
}

fn make_conflict(
    db: &Connection,
    op: &Value,
    local_at: i64,
    local_state: &Value,
    reason: &str,
) -> KnResult<Value> {
    let kind = op_kind(op).unwrap_or("reading");
    let node_id = op_node(op).unwrap_or("");
    let id = op_id(op).unwrap_or("");
    let local = read_latest_local_op(db, kind, node_id, local_at, id)?;
    Ok(json!({
        "nodeId": node_id,
        "opId": id,
        "opAt": op.get("reviewedAt").cloned().unwrap_or(Value::Null),
        "localAt": local_at,
        "reason": reason,
        "incoming": op.clone(),
        "local": local.unwrap_or(Value::Null),
        "localState": local_state.clone(),
    }))
}

pub(super) fn last_review_at_ms(state: &Value) -> Option<i64> {
    let last = state.get("lastReviewAt");
    if last.is_some_and(js_truthy) {
        parse_js_date_ms(last?)
    } else {
        Some(0)
    }
}

fn due_at_from(after: &Value, reviewed_at: i64) -> i64 {
    let raw = if after.get("dueAt").is_some_and(js_truthy) {
        after.get("dueAt")
    } else if after.get("due").is_some_and(js_truthy) {
        after.get("due")
    } else {
        None
    };
    match raw {
        Some(value) => parse_js_date_ms(value).unwrap_or(reviewed_at),
        None => reviewed_at,
    }
}

#[allow(clippy::too_many_arguments)]
fn process_fresh(
    db: &Connection,
    op: &Value,
    kind: &str,
    node_id: &str,
    card_state: Option<String>,
    reading_state: Option<Value>,
    clock_limit: i64,
    ascending: bool,
    conflicts: &mut Vec<Value>,
) -> KnResult<StudyOutcome> {
    let reviewed_at = op_reviewed_at(op).unwrap_or(0);
    let undone_non_null = matches!(op.get("undoneAt"), Some(value) if !value.is_null());
    if undone_non_null || reviewed_at > clock_limit {
        return Ok(StudyOutcome::Skipped);
    }
    let after: Value = match op.get("afterState").and_then(Value::as_str) {
        Some(text) => match serde_json::from_str::<Value>(text) {
            Ok(value) => value,
            Err(_) => return Ok(StudyOutcome::Skipped),
        },
        None => return Ok(StudyOutcome::Skipped),
    };
    if !after.is_object() {
        return Ok(StudyOutcome::Skipped);
    }
    let base = super::effects::previous_at(op);
    if kind == "fsrs" {
        let Some(raw_state_text) = card_state else {
            return Ok(StudyOutcome::Skipped);
        };
        let raw_state: Value = serde_json::from_str(&raw_state_text)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        let last = last_review_at_ms(&raw_state);
        if let Some(last_at) = last {
            if reviewed_at <= last_at {
                conflicts.push(make_conflict(db, op, last_at, &raw_state, "older")?);
                return Ok(StudyOutcome::Conflict(Value::Null));
            }
        }
        if let (Some(base_at), Some(last_at)) = (base, last) {
            if base_at < last_at {
                conflicts.push(make_conflict(db, op, last_at, &raw_state, "diverged")?);
            }
        }
        let due_at = due_at_from(&after, reviewed_at);
        let algorithm = op
            .get("algorithmVersion")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("ts-fsrs/6.0.0:FSRS-6");
        let after_state_raw = op
            .get("afterState")
            .and_then(Value::as_str)
            .unwrap_or("null");
        update_review_card_effect(
            db,
            node_id,
            after_state_raw,
            &after,
            due_at,
            reviewed_at,
            algorithm,
        )?;
        apply_leech_effect(db, op)?;
        return Ok(StudyOutcome::Applied);
    }
    let Some(reading) = reading_state else {
        return Ok(StudyOutcome::Skipped);
    };
    let last = reading.get("last_read_at").and_then(as_i64_js).unwrap_or(0);
    if reviewed_at <= last {
        conflicts.push(make_conflict(db, op, last, &reading, "older")?);
        return Ok(StudyOutcome::Conflict(Value::Null));
    }
    if let Some(base_at) = base {
        if base_at < last {
            conflicts.push(make_conflict(db, op, last, &reading, "diverged")?);
        }
    }
    update_reading_state_effect(db, node_id, &after, reviewed_at, ascending)?;
    Ok(StudyOutcome::Applied)
}

fn apply_schedule_with_savepoint(
    db: &Connection,
    op: &Value,
    current: &super::schedule_state::Schedule,
    ascending: bool,
) -> KnResult<StudyOutcome> {
    db.execute_batch("SAVEPOINT sync_schedule_op")
        .map_err(map_sql_err)?;
    match apply_study_change(db, op, current, ascending) {
        Ok(outcome) => {
            db.execute_batch("RELEASE sync_schedule_op")
                .map_err(map_sql_err)?;
            Ok(outcome)
        }
        Err(_) => {
            db.execute_batch("ROLLBACK TO sync_schedule_op; RELEASE sync_schedule_op")
                .map_err(map_sql_err)?;
            Ok(StudyOutcome::Skipped)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn run_fresh(
    db: &Connection,
    fresh: &mut Vec<Value>,
    clock_limit: i64,
    ascending: bool,
    applied: &mut i64,
    skipped: &mut i64,
    conflicts: &mut Vec<Value>,
) -> KnResult<()> {
    fresh.sort_by(|a, b| {
        op_reviewed_at(a)
            .unwrap_or(0)
            .cmp(&op_reviewed_at(b).unwrap_or(0))
    });
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<Value>> = HashMap::new();
    for op in fresh.drain(..) {
        let node = op_node(&op).unwrap_or("").to_owned();
        if !groups.contains_key(&node) {
            order.push(node.clone());
        }
        groups.entry(node).or_default().push(op);
    }
    for node_id in order {
        let mut node_ops = groups.remove(&node_id).unwrap_or_default();
        sort_tie_groups(&mut node_ops);
        for op in &node_ops {
            if op.get("undoneAt").is_some_and(js_truthy) {
                continue;
            }
            let reviewed_at = op_reviewed_at(op).unwrap_or(0);
            if reviewed_at > clock_limit {
                *skipped += 1;
                continue;
            }
            let kind = op_kind(op).unwrap_or("");
            if kind == "schedule" {
                let Some(current) = read_schedule(db, &node_id)? else {
                    *skipped += 1;
                    continue;
                };
                match apply_schedule_with_savepoint(db, op, &current, ascending)? {
                    StudyOutcome::Applied => *applied += 1,
                    StudyOutcome::Skipped => *skipped += 1,
                    StudyOutcome::Conflict(local) => {
                        let local_at = local.get("reviewedAt").cloned().unwrap_or(Value::Null);
                        conflicts.push(json!({
                            "nodeId": node_id,
                            "opId": op_id(op).unwrap_or(""),
                            "opAt": op.get("reviewedAt").cloned().unwrap_or(Value::Null),
                            "localAt": local_at,
                            "reason": "diverged",
                            "incoming": op,
                            "local": local,
                            "localState": current.to_value(),
                        }));
                    }
                }
                continue;
            }
            let card_state = if kind == "fsrs" {
                read_review_card_state(db, &node_id)?
            } else {
                None
            };
            let reading_state = if kind == "reading" {
                read_reading_state_row(db, &node_id)?
            } else {
                None
            };
            if (kind == "fsrs" && card_state.is_none())
                || (kind == "reading" && reading_state.is_none())
            {
                continue;
            }
            if let Some(id) = op_id(op) {
                delete_setting(db, &format!("syncPendingOp:{id}"))?;
            }
            let outcome = process_fresh(
                db,
                op,
                kind,
                &node_id,
                card_state,
                reading_state,
                clock_limit,
                ascending,
                conflicts,
            )?;
            match outcome {
                StudyOutcome::Applied => *applied += 1,
                StudyOutcome::Skipped => *skipped += 1,
                StudyOutcome::Conflict(_) => {}
            }
        }
    }
    Ok(())
}
