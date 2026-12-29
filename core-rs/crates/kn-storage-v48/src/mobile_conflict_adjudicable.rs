//! 只读判断排程冲突能否在挂载库裁决，与写入入口共享校验。
use crate::mobile_conflict_decision_read::js_truthy as decision_truthy;
use crate::mobile_sync_apply::checks::{get_setting_json, is_cleared_replay};
use crate::mobile_sync_apply::decisions;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::Value;

/// 只读判定该排程冲突能否在挂载库裁决：与 `mobileSyncScheduleResolve` 使用同一套校验，
/// 检查原始双方事件未撤销、同卡同类、对键有效、未退休且未被既有裁决取代；不写库。
pub(super) fn adjudicable_conflict(
    db: &Connection,
    record: &Value,
    node_id: &str,
    key: &str,
) -> KnResult<bool> {
    let file = key.strip_prefix("syncConflictRecord:").unwrap_or_default();
    if !decisions::is_conflict_file(file) {
        return Ok(false);
    }
    let local = &record["detail"]["local"];
    let incoming = &record["detail"]["incoming"];
    let (Some(left), Some(right)) = (
        local
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        incoming
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    ) else {
        return Ok(false);
    };
    if left == right {
        return Ok(false);
    }
    let local_kind = local["kind"].as_str().filter(|s| !s.is_empty());
    let remote_kind = incoming["kind"].as_str().filter(|s| !s.is_empty());
    if local_kind != remote_kind || !matches!(local_kind, Some("fsrs" | "reading" | "schedule")) {
        return Ok(false);
    }
    for side in [local, incoming] {
        if side["nodeId"].as_str() != Some(node_id)
            || side
                .get("undoneAt")
                .is_some_and(|v| !v.is_null() && v.as_i64().unwrap_or(1) != 0)
        {
            return Ok(false);
        }
        if is_cleared_replay(
            db,
            node_id,
            side["id"].as_str().unwrap_or_default(),
            local_kind.unwrap_or_default(),
        )? {
            return Ok(false);
        }
    }
    let ops = decisions::collect_ops(db, &[left.to_owned(), right.to_owned()])?;
    let current = |side: &Value| -> bool {
        ops.iter().any(|op| {
            op["id"].as_str() == side["id"].as_str()
                && op["nodeId"].as_str() == Some(node_id)
                && op["kind"].as_str() == local_kind
                && op["reviewedAt"] == side["reviewedAt"]
                && op["afterState"] == side["afterState"]
                && op.get("undoneAt").is_none_or(Value::is_null)
        })
    };
    if !current(local) || !current(incoming) {
        return Ok(false);
    }
    let pair = decisions::sorted_ops_pair(left, right);
    let decision =
        get_setting_json(db, &decisions::pair_decision_key(&pair))?.unwrap_or(Value::Null);
    let resolution =
        get_setting_json(db, &format!("syncResolution:{file}"))?.unwrap_or(Value::Null);
    let disputed = decisions::dispute_active_key(&decision).is_some_and(|k| {
        get_setting_json(db, &k)
            .ok()
            .flatten()
            .is_some_and(|v| decision_truthy(&v))
    });
    Ok(decisions::resolve_allowed(
        &decision,
        &resolution,
        &pair,
        None,
        disputed,
    ))
}
