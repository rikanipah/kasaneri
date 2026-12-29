//! L4 PC N-API Schema 48 存储与内置 SQLite 胶水层（零业务逻辑，全入口 catch_unwind 保护）。
use kn_facade::storage;
use kn_kernel::{
    BrowseRequest, CardCreateRequest, CardSaveRequest, KnError, RescheduleItemUpdate,
    ReviewGradeCommitRequest, TodoGradeCommitRequest, TreeChildrenRequest, UndoReviewGradeRequest,
    UndoTodoGradeRequest, ZoneKind,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::guard_ffi;

fn to_u64(handle: f64) -> kn_kernel::KnResult<u64> {
    if !handle.is_finite() || handle < 0.0 {
        return Err(KnError::InvalidInput("无效句柄".to_string()));
    }
    Ok(handle as u64)
}

fn to_json<T: serde::Serialize>(val: &T) -> kn_kernel::KnResult<String> {
    serde_json::to_string(val).map_err(|e| KnError::Serialization(e.to_string()))
}

#[napi]
pub fn storage_open_json(data_dir: String, init_if_empty: Option<bool>) -> Result<String> {
    guard_ffi(|| {
        let res = storage::open_library(&data_dir, init_if_empty.unwrap_or(true))?;
        to_json(&res)
    })
}

#[napi]
pub fn storage_mobile_call_json(handle: f64, op: String, args_json: String) -> Result<String> {
    guard_ffi(|| {
        let args: serde_json::Value =
            serde_json::from_str(&args_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let value = storage::mobile(to_u64(handle)?, &op, args)?;
        to_json(&value)
    })
}

#[napi]
pub fn storage_close(handle: f64) -> Result<bool> {
    guard_ffi(|| storage::close_library(to_u64(handle)?))
}

#[napi]
pub fn storage_inconsistent_history(data_dir: String) -> Result<bool> {
    guard_ffi(|| storage::inconsistent_history(&data_dir))
}

#[napi]
pub fn storage_info_json(handle: f64) -> Result<String> {
    guard_ffi(|| to_json(&storage::info(to_u64(handle)?)?))
}

#[napi]
pub fn storage_assert_invariants_json(handle: f64) -> Result<String> {
    guard_ffi(|| to_json(&storage::assert_invariants(to_u64(handle)?)?))
}

#[napi]
pub fn storage_audit_plans_json(handle: f64) -> Result<String> {
    guard_ffi(|| to_json(&storage::audit_plans(to_u64(handle)?)?))
}

#[napi]
pub fn storage_fts_sync(handle: f64, node_id: String, defer_body: Option<bool>) -> Result<()> {
    guard_ffi(|| storage::fts_sync(to_u64(handle)?, &node_id, defer_body.unwrap_or(false)))
}

#[napi]
pub fn storage_fts_delete(handle: f64, node_id: String) -> Result<()> {
    guard_ffi(|| storage::fts_delete(to_u64(handle)?, &node_id))
}

#[napi]
pub fn storage_fts_flush(handle: f64, limit: Option<u32>) -> Result<u32> {
    guard_ffi(|| Ok(storage::fts_flush(to_u64(handle)?, limit)? as u32))
}

#[napi]
pub fn storage_tree_outline_json(handle: f64, zone: String, now_ms: f64) -> Result<String> {
    guard_ffi(|| {
        let z = match zone.as_str() {
            "review" => ZoneKind::Review,
            "system" => ZoneKind::System,
            _ => ZoneKind::Todo,
        };
        to_json(&storage::outline(to_u64(handle)?, z, now_ms as i64)?)
    })
}

#[napi]
pub fn storage_tree_children_json(handle: f64, req_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: TreeChildrenRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&storage::children(to_u64(handle)?, &req)?)
    })
}

#[napi]
pub fn storage_card_get_json(handle: f64, id: String) -> Result<String> {
    guard_ffi(|| to_json(&storage::get_card(to_u64(handle)?, &id)?))
}

#[napi]
pub fn storage_card_save_json(handle: f64, req_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: CardSaveRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&storage::save_card(to_u64(handle)?, &req)?)
    })
}

#[napi]
pub fn storage_card_create_json(handle: f64, req_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: CardCreateRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&storage::create_card(to_u64(handle)?, &req)?)
    })
}

#[napi]
pub fn storage_browse_json(handle: f64, req_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: BrowseRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&storage::browse(to_u64(handle)?, &req)?)
    })
}

#[napi]
pub fn storage_review_queue_json(
    handle: f64,
    deck_id: Option<String>,
    now_ms: f64,
    limit: Option<u32>,
) -> Result<String> {
    guard_ffi(|| {
        to_json(&storage::review_queue(
            to_u64(handle)?,
            deck_id.as_deref(),
            now_ms as i64,
            limit.unwrap_or(50),
        )?)
    })
}

#[napi]
pub fn storage_todo_queue_json(
    handle: f64,
    folder_id: Option<String>,
    now_ms: f64,
    limit: Option<u32>,
) -> Result<String> {
    guard_ffi(|| {
        to_json(&storage::todo_queue(
            to_u64(handle)?,
            folder_id.as_deref(),
            now_ms as i64,
            limit.unwrap_or(50),
        )?)
    })
}

#[napi]
pub fn storage_commit_review_json(handle: f64, req_json: String) -> Result<()> {
    guard_ffi(|| {
        let req: ReviewGradeCommitRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        storage::commit_review(to_u64(handle)?, &req)
    })
}

#[napi]
pub fn storage_undo_review_json(handle: f64, req_json: String) -> Result<bool> {
    guard_ffi(|| {
        let req: UndoReviewGradeRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        storage::undo_review(to_u64(handle)?, &req)
    })
}

#[napi]
pub fn storage_commit_todo_json(handle: f64, req_json: String) -> Result<()> {
    guard_ffi(|| {
        let req: TodoGradeCommitRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        storage::commit_todo(to_u64(handle)?, &req)
    })
}

#[napi]
pub fn storage_undo_todo_json(handle: f64, req_json: String) -> Result<bool> {
    guard_ffi(|| {
        let req: UndoTodoGradeRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        storage::undo_todo(to_u64(handle)?, &req)
    })
}

#[napi]
pub fn storage_training_cursor_json(
    handle: f64,
    deck_id: Option<String>,
    since_ms: f64,
    after_rowid: f64,
    limit: Option<u32>,
) -> Result<String> {
    guard_ffi(|| {
        to_json(&storage::training_cursor(
            to_u64(handle)?,
            deck_id.as_deref(),
            since_ms as i64,
            after_rowid as i64,
            limit.unwrap_or(500),
        )?)
    })
}

#[napi]
pub fn storage_reschedule_batch_json(handle: f64, updates_json: String) -> Result<u32> {
    guard_ffi(|| {
        let updates: Vec<RescheduleItemUpdate> = serde_json::from_str(&updates_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        Ok(storage::reschedule_batch(to_u64(handle)?, &updates)? as u32)
    })
}

#[napi]
pub fn storage_graph_json(
    handle: f64,
    focus_id: Option<String>,
    hops: Option<u32>,
    max_nodes: Option<u32>,
    max_edges: Option<u32>,
) -> Result<String> {
    guard_ffi(|| {
        to_json(&storage::graph(
            to_u64(handle)?,
            focus_id.as_deref(),
            hops.unwrap_or(2),
            max_nodes.unwrap_or(200),
            max_edges.unwrap_or(500),
        )?)
    })
}

#[napi]
pub fn storage_migrate_legacy_snapshot_json(handle: f64, snapshot_json: String) -> Result<String> {
    guard_ffi(|| {
        to_json(&storage::migrate_legacy_snapshot(
            to_u64(handle)?,
            &snapshot_json,
        )?)
    })
}

#[napi]
pub fn storage_backup_main(handle: f64, dest_path: String) -> Result<()> {
    guard_ffi(|| storage::backup_library_main(to_u64(handle)?, &dest_path))
}

#[napi]
pub fn sql_open(path: String, read_only: Option<bool>) -> Result<f64> {
    guard_ffi(|| Ok(storage::sql_open(&path, read_only.unwrap_or(false))? as f64))
}

#[napi]
pub fn sql_close(handle: f64) -> Result<bool> {
    guard_ffi(|| storage::sql_close(to_u64(handle)?))
}

#[napi]
pub fn sql_exec(handle: f64, sql: String) -> Result<()> {
    guard_ffi(|| storage::sql_exec_batch(to_u64(handle)?, &sql))
}

#[napi]
pub fn sql_run_json(handle: f64, sql: String, params_json: String) -> Result<String> {
    guard_ffi(|| {
        let params: Vec<storage::FacadeSqlParam> = serde_json::from_str(&params_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&storage::sql_run_stmt(to_u64(handle)?, &sql, params)?)
    })
}

#[napi]
pub fn sql_query_json(
    handle: f64,
    sql: String,
    params_json: String,
    single_row: bool,
) -> Result<String> {
    guard_ffi(|| {
        let params: Vec<storage::FacadeSqlParam> = serde_json::from_str(&params_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&storage::sql_query_stmt(
            to_u64(handle)?,
            &sql,
            params,
            single_row,
        )?)
    })
}

#[napi]
pub fn sql_in_transaction(handle: f64) -> Result<bool> {
    guard_ffi(|| storage::sql_in_transaction(to_u64(handle)?))
}
