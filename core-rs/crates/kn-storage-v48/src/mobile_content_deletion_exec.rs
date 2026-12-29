//! 挂载端内容删除/恢复请求执行：在一个 Immediate 事务里对齐桌面 `applyDeletion`
//! （历史核对、父版本校验、删除版本接收、原图完整性、恢复计划、头版本裁决与内容应用）。
//!
//! 改型过渡（kindTransition）、阅读点移动/编辑（planReadingPointMove / planPointEdit）
//! 及锚点重映射复用 `mobile_content_apply_exec` 的共享实现；其余无法等价的写入以
//! `degraded` 字段如实上报并整体回滚，不伪造成功。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_conflict_decision_read::{js_json_value, js_to_number, js_truthy};
use crate::mobile_content_apply_exec::{
    apply_adjustment, ascending_priority, ensure_system_card, execute_kind_transition,
    execute_reading_point_action, local_clear_id, local_content_asset, plan_kind_transition,
    plan_reading_points, read_deleted_schedule, read_node_row, remap_child_anchors,
    reset_study_for_kind_change, with_reading_point_save, KindTransitionPlan, NodeRowInfo,
    ReadingPointPlan,
};
use crate::mobile_content_receive_validate::validate_content_version;
use crate::mobile_content_store::{decode_version_row, js_trim, StoredVersionRow};
use crate::mobile_content_write::js_safe_integer;
use crate::mobile_content_write_capture::{candidates, stored_value, VersionHash};
use crate::mobile_sync_apply::checks::{get_setting_json, set_setting_value};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub(crate) const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
pub(crate) const STUDY_CLEAR_SESSION: &str = "study-clear-v1";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn setting_or_null(db: &Connection, key: &str) -> KnResult<Value> {
    Ok(get_setting_json(db, key)?.unwrap_or(Value::Null))
}

fn sql_value_to_json(value: rusqlite::types::Value) -> Value {
    use rusqlite::types::Value as Sql;
    match value {
        Sql::Null => Value::Null,
        Sql::Integer(n) => json!(n),
        Sql::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        Sql::Text(t) => Value::String(t),
        Sql::Blob(b) => Value::String(String::from_utf8_lossy(&b).into_owned()),
    }
}

fn truthy_opt(value: Option<&Value>) -> bool {
    value.is_some_and(js_truthy)
}

fn is_purged_node(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM trash WHERE node_id=?1 AND purged_at IS NOT NULL)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn node_exists(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn has_children(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn reading_state_exists(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM reading_state WHERE node_id=?1)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn read_live_child_ids(db: &Connection, node_id: &str) -> KnResult<Vec<String>> {
    let mut stmt = db
        .prepare("SELECT id FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL ORDER BY id")
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

/// 桌面 `repository.path(id)`：自根到该节点的存活祖先链。
fn read_path(db: &Connection, node_id: &str) -> KnResult<Vec<Value>> {
    let mut stmt = db
        .prepare(
            "WITH RECURSIVE chain(id,parent_id,kind,depth) AS ( \
               SELECT id,parent_id,kind,0 FROM nodes WHERE id=?1 AND deleted_at IS NULL \
               UNION ALL \
               SELECT n.id,n.parent_id,n.kind,chain.depth+1 FROM nodes n \
               JOIN chain ON n.id=chain.parent_id WHERE n.deleted_at IS NULL \
             ) SELECT id,parent_id,kind FROM chain ORDER BY depth DESC",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "parentId": r.get::<_, Option<String>>(1)?,
                "kind": r.get::<_, String>(2)?,
            }))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

#[path = "mobile_content_deletion_exec_apply.rs"]
mod apply;
#[path = "mobile_content_deletion_exec_capture.rs"]
mod capture;
#[path = "mobile_content_deletion_exec_decisions.rs"]
mod decisions;
#[path = "mobile_content_deletion_exec_document.rs"]
mod document;
#[path = "mobile_content_deletion_exec_report.rs"]
mod report;
#[path = "mobile_content_deletion_exec_versions.rs"]
mod versions;

pub(crate) use apply::*;
pub(crate) use capture::*;
pub(crate) use decisions::*;
pub(crate) use document::*;
pub(crate) use report::*;

pub(crate) use versions::*;

pub fn receive(db: &mut Connection, args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let mut request_args = Map::new();
    request_args.insert(
        "raw".to_owned(),
        args.get("deletion").cloned().unwrap_or(Value::Null),
    );
    if let Some(restore) = args.get("restore") {
        request_args.insert("restore".to_owned(), restore.clone());
    }
    if let Some(digest) = args.get("historyDigest") {
        request_args.insert("historyDigest".to_owned(), digest.clone());
    }
    let planned = crate::mobile_content_deletion::plan_content_deletion_op(
        "planContentDeletionRequest",
        &Value::Object(request_args),
        version_hash,
    )
    .ok_or_else(|| invalid("删除请求计划缺失。"))??;
    let request = planned.get("request").cloned().unwrap_or(Value::Null);
    let Some(request) = request.as_object() else {
        return Err(invalid("收到无效的卡片版本。"));
    };
    let protected_ids: Vec<String> = match args.get("protectedIds") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(id) = item.as_str() else {
                    return Err(invalid("收到无效的卡片版本。"));
                };
                out.push(id.to_owned());
            }
            out
        }
        Some(_) => return Err(invalid("收到无效的卡片版本。")),
    };
    let deletion = request.get("deletion").cloned().unwrap_or(Value::Null);
    let restore = request
        .get("restore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let history_digest = request
        .get("historyDigest")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    crate::mobile_content_journal::ensure_sequence(&tx)?;
    let outcome = apply_in_tx(
        &tx,
        &deletion,
        restore,
        history_digest.as_deref(),
        &protected_ids,
        version_hash,
    );
    match outcome {
        Ok(value) => {
            tx.commit().map_err(map_sql_err)?;
            Ok(value)
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
#[path = "mobile_content_deletion_exec_tests.rs"]
mod tests;
