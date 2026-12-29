//! 排程加入裁决等待判定（对齐桌面 `decision-enrollment.ts` 的 `waitingForDecisions`）。
use super::checks::{
    get_setting_json, is_cleared_replay, js_truthy, op_id, op_node, op_reviewed_at,
    read_card_clear_watermark, valid_incoming,
};
use super::schedule_history::{read_study_change_rows, recent_card_operations};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[path = "mobile_sync_decision_order.rs"]
mod decision_order;

/// 同批加入裁决排序（对齐桌面 `orderEnrollmentDecisions`），供冲突裁决接入。
#[allow(dead_code)]
pub(super) fn order_decisions(db: &Connection, values: &[Value]) -> KnResult<Vec<Value>> {
    decision_order::order_decisions(db, values)
}

pub(super) struct Waiting {
    pub(super) waiting: HashMap<String, i64>,
    pub(super) rejected: HashSet<usize>,
    pub(super) incoming: HashMap<String, String>,
}

fn event_id_matches(text: &str) -> bool {
    text.strip_prefix("schedule:").is_some_and(|rest| {
        rest.len() == 36
            && rest
                .chars()
                .all(|c| matches!(c, '0'..='9' | 'a'..='f' | '-'))
    })
}

fn snapshot_id_matches(text: &str) -> bool {
    text.strip_prefix("schedule:").is_some_and(|rest| {
        rest.len() == 64 && rest.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
    })
}

fn js_str_less(a: &str, b: &str) -> bool {
    a.encode_utf16().cmp(b.encode_utf16()).is_lt()
}

fn pairs_of(op: &Value) -> Option<Vec<[String; 2]>> {
    if op.get("kind").and_then(Value::as_str) != Some("schedule") || !valid_incoming(op) {
        return None;
    }
    let details_text = op.get("details").and_then(Value::as_str)?;
    if !details_text.contains("decisionPairs") {
        return None;
    }
    let parsed: Value = serde_json::from_str(details_text).ok()?;
    let object = parsed.as_object()?;
    if object.get("action").and_then(Value::as_str) != Some("queue")
        || object.get("operation").and_then(Value::as_str) != Some("enroll-review")
        || object.get("reset").is_some_and(js_truthy)
        || !object.get("todoShift").is_some_and(js_truthy)
    {
        return None;
    }
    let raw_pairs = object.get("decisionPairs")?.as_array()?;
    if raw_pairs.len() != 2 {
        return None;
    }
    let mut pairs = Vec::with_capacity(2);
    for raw_pair in raw_pairs {
        let pair = raw_pair.as_array()?;
        if pair.len() != 2 {
            return None;
        }
        let first = pair.first()?.as_str()?;
        let second = pair.get(1)?.as_str()?;
        if !js_str_less(first, second) {
            return None;
        }
        let has_event = [first, second].iter().any(|id| event_id_matches(id));
        let has_snapshot = [first, second].iter().any(|id| snapshot_id_matches(id));
        if !has_event || !has_snapshot {
            return None;
        }
        pairs.push([first.to_owned(), second.to_owned()]);
    }
    let mut ids = HashSet::new();
    for pair in &pairs {
        ids.insert(pair[0].as_str());
        ids.insert(pair[1].as_str());
    }
    if ids.len() != 4 || ids.contains(op_id(op)?) {
        return None;
    }
    Some(pairs)
}

fn decision(db: &Connection, pair: &[String; 2]) -> KnResult<bool> {
    let encoded = serde_json::to_string(&json!([pair[0], pair[1]]))
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    let key = format!("syncDecision:{encoded}");
    Ok(get_setting_json(db, &key)?.is_some_and(|value| js_truthy(&value)))
}

fn pending_enrollment_ops(db: &Connection) -> KnResult<Vec<Value>> {
    let mut stmt = db
        .prepare(
            "SELECT value FROM settings WHERE key GLOB 'syncPendingOp:schedule:*' ORDER BY key",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    Ok(rows
        .into_iter()
        .filter_map(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|op| pairs_of(op).is_some())
        .collect())
}

struct WaitingBuilder<'a> {
    db: &'a Connection,
    clock_limit: i64,
    batch: HashSet<String>,
    waiting: HashMap<String, i64>,
    incoming: HashMap<String, String>,
    seen: HashSet<String>,
    rejected: HashSet<usize>,
}

impl WaitingBuilder<'_> {
    fn inspect(&mut self, op: &Value, incoming_index: Option<usize>) -> KnResult<()> {
        let Some(pairs) = pairs_of(op) else {
            return Ok(());
        };
        let (Some(id), Some(node_id)) = (op_id(op), op_node(op)) else {
            return Ok(());
        };
        let reviewed = op_reviewed_at(op).unwrap_or(0);
        if op.get("undoneAt").is_some_and(js_truthy)
            || reviewed > self.clock_limit
            || reviewed <= read_card_clear_watermark(self.db, node_id)?
            || is_cleared_replay(self.db, node_id, id, "schedule")?
        {
            return Ok(());
        }
        if !self.seen.insert(id.to_owned()) {
            return Ok(());
        }
        let mut ids = vec![id.to_owned()];
        for pair in &pairs {
            ids.push(pair[0].clone());
            ids.push(pair[1].clone());
        }
        let rows = read_study_change_rows(self.db, "sync-schedule-v1", &ids)?;
        if rows.iter().any(|row| row.event_id == id) {
            return Ok(());
        }
        let mismatch = self.mismatch(node_id, &pairs, &rows)?;
        if mismatch {
            if let Some(index) = incoming_index {
                self.rejected.insert(index);
            }
            return Ok(());
        }
        if self.batch.contains(id) {
            self.incoming.insert(id.to_owned(), node_id.to_owned());
        }
        let mut missing_decision = false;
        for pair in &pairs {
            if !decision(self.db, pair)? {
                missing_decision = true;
            }
        }
        if missing_decision {
            let entry = self.waiting.entry(node_id.to_owned()).or_insert(reviewed);
            if reviewed < *entry {
                *entry = reviewed;
            }
        }
        Ok(())
    }

    fn mismatch(
        &self,
        node_id: &str,
        pairs: &[[String; 2]],
        rows: &[super::schedule_history::StudyChangeRow],
    ) -> KnResult<bool> {
        if rows.iter().any(|row| row.node_id != node_id) {
            return Ok(true);
        }
        for pair in pairs {
            let sides: Vec<_> = rows
                .iter()
                .filter(|row| pair.contains(&row.event_id))
                .collect();
            if sides.len() == 2 {
                if sides[0].reviewed_at != sides[1].reviewed_at {
                    return Ok(true);
                }
            } else if sides.len() == 1 {
                let known = sides[0];
                let recent = recent_card_operations(self.db, node_id, 5)?;
                if recent.iter().any(|row| {
                    row.reviewed_at == known.reviewed_at
                        && event_id_matches(&row.event_id) != event_id_matches(&known.event_id)
                        && !pair.contains(&row.event_id)
                }) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

pub(super) fn waiting_for_decisions(
    db: &Connection,
    ops: &[Value],
    clock_limit: i64,
) -> KnResult<Waiting> {
    let pending = pending_enrollment_ops(db)?;
    let mut builder = WaitingBuilder {
        db,
        clock_limit,
        batch: ops
            .iter()
            .filter_map(|op| op_id(op).map(str::to_owned))
            .collect(),
        waiting: HashMap::new(),
        incoming: HashMap::new(),
        seen: HashSet::new(),
        rejected: HashSet::new(),
    };
    for op in &pending {
        builder.inspect(op, None)?;
    }
    for (index, op) in ops.iter().enumerate() {
        builder.inspect(op, Some(index))?;
    }
    Ok(Waiting {
        waiting: builder.waiting,
        rejected: builder.rejected,
        incoming: builder.incoming,
    })
}
