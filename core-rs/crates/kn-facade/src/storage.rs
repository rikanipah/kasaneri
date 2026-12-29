//! Schema 48 存储门面：封装连接生命周期、不变量检查、FTS5、亿级检索、学习事务与通用 SQL 执行。
use std::path::Path;

use kn_kernel::{
    BrowsePage, BrowseRequest, CardCreateRequest, CardDetail, CardSaveRequest,
    GraphNeighborhoodDto, InvariantReport, KnResult, LegacyMigrationSummary, QueryPlanEntry,
    RescheduleItemUpdate, ReviewGradeCommitRequest, StorageInfo, StorageOpenResult,
    TodoGradeCommitRequest, TrainingLogCursorPage, TreeChildrenPage, TreeChildrenRequest,
    TreeContainerRow, UndoReviewGradeRequest, UndoTodoGradeRequest, ZoneKind,
};
use kn_storage_v48::card_ops::{browse_cards, card_create, card_get, card_save};
use kn_storage_v48::connection::inconsistent_history as raw_inconsistent_history;
use kn_storage_v48::fts::{flush_fts_dirty, fts_index_delete, fts_index_sync};
use kn_storage_v48::graph_ops::graph_neighborhood;
use kn_storage_v48::invariants::{assert_all_db_invariants, audit_query_plans};
use kn_storage_v48::legacy_import::migrate_legacy_snapshot_json;
use kn_storage_v48::raw_sql::{
    sql_exec, sql_is_in_transaction, sql_query_all, sql_run, sql_set_stmt_cache_capacity, SqlParam,
    SqlRowsOutcome, SqlRunOutcome,
};
use kn_storage_v48::study_ops::{
    commit_review_grade, commit_todo_grade, fsrs6_reschedule_batch, fsrs6_training_cursor,
    review_queue_head, todo_queue_head, undo_review_grade, undo_todo_grade, ReviewQueueHeadItem,
    TodoQueueHeadItem,
};
use kn_storage_v48::tree_queries::{storage_info, tree_children, tree_outline};
use kn_storage_v48::StorageRegistry;

pub fn open_library(data_dir: &str, init_if_empty: bool) -> KnResult<StorageOpenResult> {
    StorageRegistry::global().open_library(data_dir, init_if_empty)
}

pub fn open_pc_transfer(data_dir: &str) -> KnResult<StorageOpenResult> {
    StorageRegistry::global().open_pc_transfer(data_dir)
}

pub fn mobile(handle: u64, op: &str, args: serde_json::Value) -> KnResult<serde_json::Value> {
    StorageRegistry::global().with_library(handle, |lib| {
        kn_storage_v48::mobile::call_with_version(
            &mut lib.conn,
            op,
            args,
            kn_sync::content_version::content_version_json,
        )
    })
}

pub fn close_library(handle: u64) -> KnResult<bool> {
    StorageRegistry::global().close_library(handle)
}

pub fn inconsistent_history(data_dir: &str) -> KnResult<bool> {
    raw_inconsistent_history(Path::new(data_dir))
}

pub fn info(handle: u64) -> KnResult<StorageInfo> {
    StorageRegistry::global().with_library(handle, |lib| storage_info(&lib.conn))
}

pub fn assert_invariants(handle: u64) -> KnResult<InvariantReport> {
    StorageRegistry::global().with_library(handle, |lib| assert_all_db_invariants(&lib.conn))
}

pub fn audit_plans(handle: u64) -> KnResult<Vec<QueryPlanEntry>> {
    StorageRegistry::global().with_library(handle, |lib| audit_query_plans(&lib.conn))
}

pub fn fts_sync(handle: u64, node_id: &str, defer_body: bool) -> KnResult<()> {
    StorageRegistry::global()
        .with_library(handle, |lib| fts_index_sync(&lib.conn, node_id, defer_body))
}

pub fn fts_delete(handle: u64, node_id: &str) -> KnResult<()> {
    StorageRegistry::global().with_library(handle, |lib| fts_index_delete(&lib.conn, node_id))
}

pub fn fts_flush(handle: u64, limit: Option<u32>) -> KnResult<usize> {
    StorageRegistry::global().with_library(handle, |lib| flush_fts_dirty(&lib.conn, limit))
}

pub fn outline(handle: u64, zone: ZoneKind, now_ms: i64) -> KnResult<Vec<TreeContainerRow>> {
    StorageRegistry::global().with_library(handle, |lib| tree_outline(&lib.conn, zone, now_ms))
}

pub fn children(handle: u64, req: &TreeChildrenRequest) -> KnResult<TreeChildrenPage> {
    StorageRegistry::global().with_library(handle, |lib| tree_children(&lib.conn, req))
}

pub fn get_card(handle: u64, id: &str) -> KnResult<Option<CardDetail>> {
    StorageRegistry::global().with_library(handle, |lib| card_get(&lib.conn, id))
}

pub fn save_card(handle: u64, req: &CardSaveRequest) -> KnResult<CardDetail> {
    StorageRegistry::global().with_library(handle, |lib| card_save(&lib.conn, req))
}

pub fn create_card(handle: u64, req: &CardCreateRequest) -> KnResult<CardDetail> {
    StorageRegistry::global().with_library(handle, |lib| card_create(&lib.conn, req))
}

pub fn browse(handle: u64, req: &BrowseRequest) -> KnResult<BrowsePage> {
    StorageRegistry::global().with_library(handle, |lib| browse_cards(&lib.conn, req))
}

pub fn review_queue(
    handle: u64,
    deck_id: Option<&str>,
    now_ms: i64,
    limit: u32,
) -> KnResult<Vec<ReviewQueueHeadItem>> {
    StorageRegistry::global().with_library(handle, |lib| {
        review_queue_head(&lib.conn, deck_id, now_ms, limit)
    })
}

pub fn todo_queue(
    handle: u64,
    folder_id: Option<&str>,
    now_ms: i64,
    limit: u32,
) -> KnResult<Vec<TodoQueueHeadItem>> {
    StorageRegistry::global().with_library(handle, |lib| {
        todo_queue_head(&lib.conn, folder_id, now_ms, limit)
    })
}

pub fn commit_review(handle: u64, req: &ReviewGradeCommitRequest) -> KnResult<()> {
    StorageRegistry::global().with_library(handle, |lib| commit_review_grade(&lib.conn, req))
}

pub fn undo_review(handle: u64, req: &UndoReviewGradeRequest) -> KnResult<bool> {
    StorageRegistry::global().with_library(handle, |lib| undo_review_grade(&lib.conn, req))
}

pub fn commit_todo(handle: u64, req: &TodoGradeCommitRequest) -> KnResult<()> {
    StorageRegistry::global().with_library(handle, |lib| commit_todo_grade(&lib.conn, req))
}

pub fn undo_todo(handle: u64, req: &UndoTodoGradeRequest) -> KnResult<bool> {
    StorageRegistry::global().with_library(handle, |lib| undo_todo_grade(&lib.conn, req))
}

pub fn training_cursor(
    handle: u64,
    deck_id: Option<&str>,
    since_ms: i64,
    after_rowid: i64,
    limit: u32,
) -> KnResult<TrainingLogCursorPage> {
    StorageRegistry::global().with_library(handle, |lib| {
        fsrs6_training_cursor(&lib.conn, deck_id, since_ms, after_rowid, limit)
    })
}

pub fn reschedule_batch(handle: u64, updates: &[RescheduleItemUpdate]) -> KnResult<usize> {
    StorageRegistry::global().with_library(handle, |lib| fsrs6_reschedule_batch(&lib.conn, updates))
}

pub fn graph(
    handle: u64,
    focus_id: Option<&str>,
    hops: u32,
    max_nodes: u32,
    max_edges: u32,
) -> KnResult<GraphNeighborhoodDto> {
    StorageRegistry::global().with_library(handle, |lib| {
        graph_neighborhood(&lib.conn, focus_id, hops, max_nodes, max_edges)
    })
}

pub fn preview_android_snapshot(handle: u64, path: &str) -> KnResult<&'static str> {
    StorageRegistry::global().with_library(handle, |lib| {
        kn_storage_v48::android_preview::preview(&mut lib.conn, Path::new(path))
    })
}

pub fn promote_android_snapshot(
    handle: u64,
    legacy_db: Option<&str>,
    restore_generation: Option<&str>,
) -> KnResult<()> {
    StorageRegistry::global().with_library(handle, |lib| {
        kn_storage_v48::android_preview::promote(&lib.conn)?;
        if legacy_db.is_some() || restore_generation.is_some() {
            kn_storage_v48::android_preview::apply_legacy_generation(
                &lib.conn,
                legacy_db.map(std::path::Path::new),
                restore_generation,
            )?;
        }
        Ok(())
    })
}

pub fn migrate_legacy_snapshot(
    handle: u64,
    snapshot_json: &str,
) -> KnResult<LegacyMigrationSummary> {
    StorageRegistry::global().with_library(handle, |lib| {
        migrate_legacy_snapshot_json(&lib.conn, snapshot_json)
    })
}

pub fn backup_library_main(handle: u64, dest_path: &str) -> KnResult<()> {
    StorageRegistry::global().with_library(handle, |lib| lib.backup_main_to(Path::new(dest_path)))
}

// ---- 通用内置 SQLite 底层连接入口（供 PC SqlCore 共用同一份 Rust 内置 SQLite） ----

pub fn sql_open(path: &str, read_only: bool) -> KnResult<u64> {
    let h = StorageRegistry::global().open_raw_file(path, read_only)?;
    StorageRegistry::global().with_raw_conn(h, |conn| sql_set_stmt_cache_capacity(conn, 128))?;
    Ok(h)
}

pub fn sql_close(handle: u64) -> KnResult<bool> {
    StorageRegistry::global().close_raw_conn(handle)
}

pub fn sql_exec_batch(handle: u64, sql: &str) -> KnResult<()> {
    StorageRegistry::global().with_raw_conn(handle, |conn| sql_exec(conn, sql))
}

pub fn sql_run_stmt(handle: u64, sql: &str, params: Vec<SqlParam>) -> KnResult<SqlRunOutcome> {
    StorageRegistry::global().with_raw_conn(handle, |conn| sql_run(conn, sql, params))
}

pub fn sql_query_stmt(
    handle: u64,
    sql: &str,
    params: Vec<SqlParam>,
    single_row: bool,
) -> KnResult<SqlRowsOutcome> {
    StorageRegistry::global()
        .with_raw_conn(handle, |conn| sql_query_all(conn, sql, params, single_row))
}

pub fn sql_in_transaction(handle: u64) -> KnResult<bool> {
    StorageRegistry::global().with_raw_conn(handle, |conn| Ok(sql_is_in_transaction(conn)))
}

pub use kn_storage_v48::raw_sql::{
    SqlParam as FacadeSqlParam, SqlRowsOutcome as FacadeSqlRowsOutcome,
    SqlRunOutcome as FacadeSqlRunOutcome,
};
