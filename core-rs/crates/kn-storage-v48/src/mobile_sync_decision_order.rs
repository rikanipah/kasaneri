//! 同批加入裁决排序（对齐桌面 `decision-enrollment.ts` 的 `orderEnrollmentDecisions`）。
//! 仅按本机待决加入对与原始排程操作核实依赖，不信任网络传入的顺序。
use super::{event_id_matches, pairs_of, pending_enrollment_ops, snapshot_id_matches};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::Value;

struct ActiveRow {
    event_id: String,
    node_id: String,
    reviewed_at: i64,
    before_state: String,
    after_state: String,
}

struct Unpacked {
    details: Value,
    schedule: Option<String>,
}

fn unpack(row: &ActiveRow) -> Option<Unpacked> {
    let body: Value = serde_json::from_str(&row.after_state).ok()?;
    let details_text = body.get("details")?.as_str()?;
    let details: Value = serde_json::from_str(details_text).ok()?;
    let schedule = body
        .get("schedule")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some(Unpacked { details, schedule })
}

/// 读取同会话中仍有效的原始排程操作（对齐桌面 `readStudyChangeRows` + `active`）。
fn read_active_rows(db: &Connection, ids: &[String]) -> KnResult<Vec<ActiveRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let payload =
        serde_json::to_string(ids).map_err(|err| KnError::Serialization(err.to_string()))?;
    let mut stmt = db
        .prepare(
            "SELECT event_id,node_id,reviewed_at,before_state,after_state
             FROM hist.study_operations WHERE session_id='sync-schedule-v1'
               AND undone_at IS NULL AND kind='schedule'
               AND event_id IN(SELECT value FROM json_each(?1))",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![payload], |row| {
            Ok(ActiveRow {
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

fn pair_matches(item: &Value, pair: &[String; 2]) -> bool {
    let Some(candidate) = item.get("pair").and_then(Value::as_array) else {
        return false;
    };
    if candidate.len() != 2 {
        return false;
    }
    pair.iter().all(|id| {
        candidate
            .iter()
            .any(|value| value.as_str() == Some(id.as_str()))
    })
}

pub(super) fn order_decisions(db: &Connection, values: &[Value]) -> KnResult<Vec<Value>> {
    let mut ordered = values.to_vec();
    if ordered.len() < 2 {
        return Ok(ordered);
    }
    for op in pending_enrollment_ops(db)? {
        let Some(pairs) = pairs_of(&op) else {
            continue;
        };
        let Some(node_id) = op.get("nodeId").and_then(Value::as_str) else {
            continue;
        };
        let Some(op_reviewed_at) = op.get("reviewedAt").and_then(Value::as_f64) else {
            continue;
        };
        let later_index = ordered
            .iter()
            .position(|item| pair_matches(item, &pairs[0]));
        let earlier_index = ordered
            .iter()
            .position(|item| pair_matches(item, &pairs[1]));
        let (Some(later), Some(earlier)) = (later_index, earlier_index) else {
            continue;
        };
        if later <= earlier {
            continue;
        }
        let Some(operation_id) = ordered[later].get("operationId").and_then(Value::as_str) else {
            continue;
        };
        if !snapshot_id_matches(operation_id)
            || !pairs[0].iter().any(|id| id.as_str() == operation_id)
        {
            continue;
        }
        let ids: Vec<String> = pairs.iter().flat_map(|pair| pair.iter().cloned()).collect();
        let rows = read_active_rows(db, &ids)?;
        if rows.len() != 4 || !rows.iter().all(|row| row.node_id == node_id) {
            continue;
        }
        let find_event = |pair: &[String; 2]| {
            rows.iter()
                .find(|row| pair.contains(&row.event_id) && event_id_matches(&row.event_id))
        };
        let (Some(last), Some(pause)) = (find_event(&pairs[0]), find_event(&pairs[1])) else {
            continue;
        };
        if (last.reviewed_at as f64) <= (pause.reviewed_at as f64)
            || (last.reviewed_at as f64) >= op_reviewed_at
        {
            continue;
        }
        let (Some(last_unpacked), Some(pause_unpacked)) = (unpack(last), unpack(pause)) else {
            continue;
        };
        if last_unpacked
            .details
            .get("operation")
            .and_then(Value::as_str)
            != Some("enroll-review")
            || pause_unpacked
                .details
                .get("operation")
                .and_then(Value::as_str)
                != Some("pause-todo")
            || pause_unpacked.schedule.as_deref() != Some(last.before_state.as_str())
        {
            continue;
        }
        let snapshots_valid = rows.iter().all(|row| {
            if event_id_matches(&row.event_id) {
                return true;
            }
            let Some(unpacked) = unpack(row) else {
                return false;
            };
            let expected_at = if pairs[0].contains(&row.event_id) {
                last.reviewed_at
            } else {
                pause.reviewed_at
            };
            unpacked.details.get("action").and_then(Value::as_str) == Some("snapshot")
                && row.reviewed_at == expected_at
        });
        if !snapshots_valid {
            continue;
        }
        ordered.swap(later, earlier);
    }
    Ok(ordered)
}

#[cfg(test)]
#[path = "mobile_sync_decision_order_tests.rs"]
mod tests;
