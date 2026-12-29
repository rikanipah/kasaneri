//! L2 统一 Schema 48 SQLite 存储自治包：内置统一版本 SQLite、主/历史/FTS 三库事务、零字节错配守卫与亿级 O(log N) 检索（严禁 unsafe）。
#![forbid(unsafe_code)]

pub mod android_preview;
mod asset_files;
mod assets;
pub mod backup_assets;
pub mod backup_state;
mod card_history;
pub mod card_ops;
pub mod connection;
pub mod force_index;
pub mod fts;
pub mod graph_ops;
pub mod invariants;
mod legacy_edges;
pub mod legacy_import;
#[cfg(test)]
mod legacy_import_tests;
pub mod mobile;
mod mobile_anchors;
mod mobile_batch;
#[cfg(test)]
mod mobile_batch_tests;
mod mobile_browse;
#[cfg(test)]
mod mobile_browse_tests;
mod mobile_clear_decisions;
#[path = "mobile_clear_exchange.rs"]
mod mobile_clear_exchange;
mod mobile_clear_plan;
mod mobile_clear_replay;
mod mobile_clear_resolution;
mod mobile_conflict_apply_decisions;
mod mobile_conflict_decision_read;
mod mobile_conflict_resolve;
mod mobile_conflict_selection;
mod mobile_conflicts;
mod mobile_conflicts_detail;
mod mobile_content_adjustment;
mod mobile_content_adjustment_promotion;
mod mobile_content_apply;
mod mobile_content_apply_choice;
mod mobile_content_apply_exec;
mod mobile_content_apply_step;
mod mobile_content_asset_store;
mod mobile_content_assets;
mod mobile_content_deletion;
mod mobile_content_deletion_exec;
mod mobile_content_edit_choice;
mod mobile_content_edit_choice_complex;
mod mobile_content_edit_choice_markers;
mod mobile_content_journal;
mod mobile_content_points_exec;
mod mobile_content_store;
mod mobile_tree_state;
pub use mobile_content_store::{
    plan_content_list_since, plan_content_missing, plan_content_peer_seq,
    plan_content_read_versions, plan_content_save_peer_seq, plan_content_version_ids,
};
pub use mobile_content_store::{plan_content_store_op, plan_store_plan_op};
mod mobile_content_receive;
mod mobile_content_receive_validate;
pub use mobile_content_receive::{
    plan_content_inspect, plan_content_inspect_heads, plan_content_receive,
};
mod mobile_content_write;
mod mobile_content_write_capture;
mod mobile_content_write_value;
pub use mobile_content_write_capture::plan_content_capture_dirty;
mod mobile_deck_sync;
mod mobile_diary;
mod mobile_document;
mod mobile_effects;
mod mobile_grade;
mod mobile_graph;
mod mobile_kind;
pub mod mobile_lifecycle_plan;
mod mobile_point_exchange;
mod mobile_point_exchange_edit;
mod mobile_point_exchange_move;
mod mobile_point_exchange_plan;
mod mobile_points;
mod mobile_queue;
mod mobile_reference;
mod mobile_relations;
#[cfg(test)]
mod mobile_relations_tests;
mod mobile_reset;
mod mobile_rows;
pub use mobile_conflict_apply_decisions::plan_conflict_apply_decisions;
pub use mobile_conflict_decision_read::{
    plan_sync_conflict_file, plan_sync_decision_collect, plan_sync_decision_dispute_key,
    plan_sync_decision_pair, plan_sync_decision_read,
};
pub use mobile_conflict_resolve::plan_conflict_resolve;
pub use mobile_deck_sync::{
    plan_deck_sync_assert_weights, plan_deck_sync_export, plan_deck_sync_list,
    plan_deck_sync_receive, plan_deck_sync_resolve,
};
pub use mobile_setting_sync::{
    plan_setting_batch, plan_setting_versions, plan_setting_versions_op,
};
mod mobile_setting_sync;
mod mobile_settings;
mod mobile_state;
mod mobile_state_ops;
#[cfg(test)]
mod mobile_state_tests;
mod mobile_stats;
#[cfg(test)]
mod mobile_stats_tests;
mod mobile_sync_apply;
mod mobile_sync_export;
pub use mobile_sync_export::{
    plan_sync_cursor, plan_sync_index, plan_sync_ops_stream, plan_sync_ops_stream_max,
};
mod mobile_trash;
mod mobile_trash_batch;
mod mobile_trash_plan;
pub use mobile_trash_plan::{
    plan_clear_folder_json, plan_delete_branch_json, plan_promotion_json, plan_restore_batch_json,
    plan_restore_branch_json,
};
#[cfg(test)]
mod mobile_trash_plan_tests;
mod mobile_trash_purge;
#[cfg(test)]
mod mobile_trash_tests;
mod mobile_zone;
mod mobile_zone_move;
mod mobile_zone_remove;
#[cfg(test)]
mod mobile_zone_remove_tests;
#[cfg(test)]
mod mobile_zone_tests;
mod pc_transfer;
pub mod raw_sql;
mod review_grade;
mod review_meta;
mod review_queue;
#[cfg(test)]
mod review_tests;
pub mod study_ops;
pub mod tree_queries;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use kn_kernel::{KnError, KnResult, StorageOpenResult};

use crate::connection::LibraryConn;
use crate::raw_sql::sql_open_single_file;

pub struct StorageRegistry {
    next_id: AtomicU64,
    libraries: Mutex<HashMap<u64, Arc<Mutex<LibraryConn>>>>,
    raw_conns: Mutex<HashMap<u64, Arc<Mutex<rusqlite::Connection>>>>,
}

impl StorageRegistry {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            libraries: Mutex::new(HashMap::new()),
            raw_conns: Mutex::new(HashMap::new()),
        }
    }

    pub fn global() -> &'static Self {
        static REGISTRY: OnceLock<StorageRegistry> = OnceLock::new();
        REGISTRY.get_or_init(StorageRegistry::new)
    }

    pub fn open_library(&self, data_dir: &str, init_if_empty: bool) -> KnResult<StorageOpenResult> {
        let lib = LibraryConn::open(Path::new(data_dir), init_if_empty)?;
        self.register(data_dir, lib)
    }

    pub fn open_pc_transfer(&self, data_dir: &str) -> KnResult<StorageOpenResult> {
        let mut lib = crate::pc_transfer::open(Path::new(data_dir))?;
        // 换库前验证目标能提供完整首屏数据。失败时不会发布候选句柄。
        let tx = lib
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(connection::map_sql_err)?;
        mobile_trash::ensure_attached_defaults(&tx, connection::now_millis())?;
        mobile::bootstrap(&tx)?;
        tx.commit().map_err(connection::map_sql_err)?;
        self.register(data_dir, lib)
    }

    fn register(&self, data_dir: &str, lib: LibraryConn) -> KnResult<StorageOpenResult> {
        let schema_version = lib.schema_version()?;
        let ascending_todo_priority = lib.has_ascending_priority_layout()?;
        let handle = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self
            .libraries
            .lock()
            .map_err(|_| KnError::Internal("存储句柄表锁异常".to_string()))?;
        guard.insert(handle, Arc::new(Mutex::new(lib)));
        Ok(StorageOpenResult {
            handle,
            data_dir: data_dir.to_string(),
            schema_version,
            sqlite_version: LibraryConn::sqlite_version(),
            ascending_todo_priority,
        })
    }

    pub fn with_library<T, F>(&self, handle: u64, f: F) -> KnResult<T>
    where
        F: FnOnce(&mut LibraryConn) -> KnResult<T>,
    {
        let entry = {
            let guard = self
                .libraries
                .lock()
                .map_err(|_| KnError::Internal("存储句柄表锁异常".to_string()))?;
            guard
                .get(&handle)
                .cloned()
                .ok_or_else(|| KnError::InvalidInput(format!("无效的资料库句柄：{handle}")))?
        };
        let mut conn = entry
            .lock()
            .map_err(|_| KnError::Internal("资料库连接锁异常".to_string()))?;
        f(&mut conn)
    }

    pub fn close_library(&self, handle: u64) -> KnResult<bool> {
        let mut guard = self
            .libraries
            .lock()
            .map_err(|_| KnError::Internal("存储句柄表锁异常".to_string()))?;
        Ok(guard.remove(&handle).is_some())
    }

    pub fn open_raw_file(&self, path: &str, read_only: bool) -> KnResult<u64> {
        let conn = sql_open_single_file(path, read_only)?;
        let handle = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self
            .raw_conns
            .lock()
            .map_err(|_| KnError::Internal("原始 SQLite 句柄表锁异常".to_string()))?;
        guard.insert(handle, Arc::new(Mutex::new(conn)));
        Ok(handle)
    }

    pub fn with_raw_conn<T, F>(&self, handle: u64, f: F) -> KnResult<T>
    where
        F: FnOnce(&mut rusqlite::Connection) -> KnResult<T>,
    {
        let entry = {
            let guard = self
                .raw_conns
                .lock()
                .map_err(|_| KnError::Internal("原始 SQLite 句柄表锁异常".to_string()))?;
            guard.get(&handle).cloned()
        };
        if let Some(raw) = entry {
            let mut conn = raw
                .lock()
                .map_err(|_| KnError::Internal("SQLite 连接锁异常".to_string()))?;
            return f(&mut conn);
        }
        self.with_library(handle, |lib| f(&mut lib.conn))
    }

    pub fn close_raw_conn(&self, handle: u64) -> KnResult<bool> {
        let mut guard = self
            .raw_conns
            .lock()
            .map_err(|_| KnError::Internal("原始 SQLite 句柄表锁异常".to_string()))?;
        if guard.remove(&handle).is_some() {
            return Ok(true);
        }
        drop(guard);
        self.close_library(handle)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use kn_kernel::{
        BrowseRequest, CardCreateRequest, ReviewGradeCommitRequest, TreeChildrenRequest,
        UndoReviewGradeRequest, ZoneKind,
    };
    use sha2::{Digest, Sha256};
    use uuid::Uuid;

    use crate::card_ops::{browse_cards, card_create, card_get};
    use crate::connection::{inconsistent_history, LibraryConn};
    use crate::fts::flush_fts_dirty;
    use crate::invariants::{assert_all_db_invariants, audit_query_plans};
    use crate::legacy_import::migrate_legacy_snapshot_json;
    use crate::study_ops::{commit_review_grade, review_queue_head, undo_review_grade};
    use crate::tree_queries::{storage_info, tree_children, tree_outline};

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("kn-rs-storage-{tag}-{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&p);
        p
    }

    fn sha256_file(path: &std::path::Path) -> String {
        let bytes = fs::read(path).unwrap_or_default();
        let digest = Sha256::digest(&bytes);
        format!("{digest:x}")
    }

    #[test]
    fn bootstrap_v48_invariants_query_plans_and_fts_work() {
        let dir = temp_dir("v48");
        let lib = LibraryConn::open(&dir, true);
        assert!(lib.is_ok(), "open failed: {:?}", lib.err());
        if let Ok(lib) = lib {
            assert_eq!(lib.schema_version().ok(), Some(48));
            assert_eq!(lib.has_ascending_priority_layout().ok(), Some(true));

            let created = card_create(
                &lib.conn,
                &CardCreateRequest {
                    id: Some("card-alpha".to_string()),
                    parent_id: "folder:unfiled".to_string(),
                    folder_id: None,
                    source_id: None,
                    kind: "cloze".to_string(),
                    title: "牛顿第二定律".to_string(),
                    content: Some("物体加速度与合外力成正比".to_string()),
                    answer: Some("F = ma".to_string()),
                    position: Some(1),
                    priority: Some(2),
                    review_deck_id: None,
                    system_folder_id: None,
                    now_ms: Some(1_700_000_000_000),
                },
            );
            assert!(created.is_ok());

            let inv = assert_all_db_invariants(&lib.conn);
            assert!(inv.is_ok());
            if let Ok(report) = inv {
                assert!(report.ok, "violations: {:?}", report.violations);
            }

            let plans = audit_query_plans(&lib.conn);
            assert!(plans.is_ok());
            if let Ok(list) = plans {
                for p in &list {
                    assert!(p.uses_index, "query {} missed index: {:?}", p.name, p.plan);
                }
            }

            let browse = browse_cards(
                &lib.conn,
                &BrowseRequest {
                    query: "加速度".to_string(),
                    scope: Some("review".to_string()),
                    container_id: Some("review-deck:default".to_string()),
                    after_updated_at: None,
                    after_id: None,
                    limit: Some(20),
                },
            );
            assert!(browse.is_ok());
            if let Ok(page) = browse {
                assert_eq!(page.items.len(), 1);
                assert_eq!(page.items[0].id, "card-alpha");
            }

            let outline = tree_outline(&lib.conn, ZoneKind::Review, 1_700_000_000_001);
            assert!(outline.is_ok());
            let page = tree_children(
                &lib.conn,
                &TreeChildrenRequest {
                    zone: ZoneKind::Todo,
                    container_id: None,
                    parent_id: Some("folder:unfiled".to_string()),
                    sort_mode: None,
                    after_position: None,
                    after_title: None,
                    after_id: None,
                    limit: Some(10),
                },
            );
            assert!(page.is_ok());
            assert_eq!(page.ok().map(|p| p.items.len()), Some(1));

            let queue = review_queue_head(&lib.conn, None, 1_700_000_000_001, 10);
            assert_eq!(queue.ok().map(|q| q.len()), Some(1));

            let grade_ok = commit_review_grade(
                &lib.conn,
                &ReviewGradeCommitRequest {
                    node_id: "card-alpha".to_string(),
                    event_id: "ev-1".to_string(),
                    reviewed_at: 1_700_000_001_000,
                    rating: 3,
                    algorithm_version: "ts-fsrs/6.0.0:FSRS-6".to_string(),
                    before_state: r#"{"state":0}"#.to_string(),
                    after_state: r#"{"state":2,"stability":2.3065}"#.to_string(),
                    details: "{}".to_string(),
                    next_due_at: 1_700_200_000_000,
                    next_stage: 2,
                    day_learning: 0,
                    session_id: Some("sess-1".to_string()),
                },
            );
            assert!(grade_ok.is_ok());
            let undone = undo_review_grade(
                &lib.conn,
                &UndoReviewGradeRequest {
                    event_id: "ev-1".to_string(),
                    node_id: "card-alpha".to_string(),
                    restore_state: r#"{"state":0}"#.to_string(),
                    restore_due_at: 1_700_000_000_000,
                    restore_stage: 0,
                    restore_day_learning: 0,
                    undone_at: 1_700_000_002_000,
                },
            );
            assert_eq!(undone.ok(), Some(true));
            assert_eq!(flush_fts_dirty(&lib.conn, None).ok(), Some(0));
            assert!(storage_info(&lib.conn).is_ok());
            assert!(card_get(&lib.conn, "card-alpha").ok().flatten().is_some());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mismatched_history_is_rejected_with_zero_byte_header_modification() {
        let dir_a = temp_dir("pair-a");
        let dir_b = temp_dir("pair-b");
        {
            let a = LibraryConn::open(&dir_a, true);
            assert!(a.is_ok());
            let b = LibraryConn::open(&dir_b, true);
            assert!(b.is_ok());
        }
        // 用 B 的 history.sqlite 替换 A 的 history.sqlite，模拟跨时点错配
        let _ = fs::copy(dir_b.join("history.sqlite"), dir_a.join("history.sqlite"));
        let _ = fs::remove_file(dir_a.join("history.sqlite-wal"));
        let _ = fs::remove_file(dir_a.join("history.sqlite-shm"));
        let _ = fs::remove_file(dir_a.join("library.sqlite-wal"));
        let _ = fs::remove_file(dir_a.join("library.sqlite-shm"));
        let lib_sha_before = sha256_file(&dir_a.join("library.sqlite"));
        let hist_sha_before = sha256_file(&dir_a.join("history.sqlite"));

        assert_eq!(inconsistent_history(&dir_a).ok(), Some(true));
        let opened = LibraryConn::open(&dir_a, false);
        assert!(opened.is_err());

        assert_eq!(sha256_file(&dir_a.join("library.sqlite")), lib_sha_before);
        assert_eq!(sha256_file(&dir_a.join("history.sqlite")), hist_sha_before);

        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn legacy_snapshot_migrates_losslessly_into_schema_48() {
        let dir = temp_dir("legacy");
        let lib = LibraryConn::open(&dir, true);
        assert!(lib.is_ok());
        if let Ok(lib) = lib {
            let snap = r#"{
              "folders":[{"id":"folder:unfiled","parentId":null,"title":"默认","position":-999999}],
              "decks":[{"id":"review-deck:default","parentId":null,"title":"默认牌组","position":0}],
              "systemFolders":[{"id":"system-folder:default","parentId":null,"title":"默认体系","position":0}],
              "cards":[
                {"id":"c1","kind":"cloze","folderId":"folder:unfiled","deckId":"review-deck:default","title":"微积分","content":"导数定义","answer":"极限","stage":0,"dueAt":1700000000000,"tags":["数学"]},
                {"id":"c2","kind":"material","folderId":"folder:unfiled","systemFolderId":"system-folder:default","title":"摘录","content":"正文段落","readingEnabled":true,"readingDueAt":1700000000000}
              ],
              "logs":[{"eventId":"e1","nodeId":"c1","reviewedAt":1700000001000,"rating":3,"beforeState":{"state":0},"afterState":{"state":2},"details":{}}],
              "readingLogs":[]
            }"#;
            let migrated = migrate_legacy_snapshot_json(&lib.conn, snap);
            assert!(migrated.is_ok(), "migrate failed: {:?}", migrated.err());
            if let Ok(sum) = migrated {
                assert_eq!(sum.cards_imported, 2);
                assert_eq!(sum.review_logs_imported, 1);
            }
            let info = storage_info(&lib.conn);
            assert_eq!(info.ok().map(|i| i.review_logs), Some(1));
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
