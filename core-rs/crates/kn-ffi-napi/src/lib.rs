//! L4 PC N-API 胶水层：零业务逻辑，所有入口均经 catch_unwind 拦截 panic 并转为标准 N-API Error。
mod domain;
mod optimizer;
mod storage;
mod sync;
mod training_tasks;

use std::panic::{catch_unwind, AssertUnwindSafe};

use kn_facade::fsrs6;
use kn_kernel::{
    CmrrOptions, Fsrs6ForwardInput, Fsrs6HistoryEntry, Fsrs6MemoryState, Fsrs6StepInput, KnError,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

pub use domain::{
    domain_call_json, study_day_index, study_day_interval, study_day_start_ms,
    study_history_cutoff, study_offset_day_start_ms, study_valid_date,
};
pub use optimizer::{
    fsrs6_compare_json, fsrs6_compute_parameters_json, fsrs6_convert_csv_json, fsrs6_evaluate_json,
    fsrs6_evaluate_splits_json, fsrs6_optimize_csv_json, fsrs6_retention_report_json,
};
pub use storage::{
    sql_close, sql_exec, sql_in_transaction, sql_open, sql_query_json, sql_run_json,
    storage_assert_invariants_json, storage_audit_plans_json, storage_backup_main,
    storage_browse_json, storage_card_create_json, storage_card_get_json, storage_card_save_json,
    storage_close, storage_commit_review_json, storage_commit_todo_json, storage_fts_delete,
    storage_fts_flush, storage_fts_sync, storage_graph_json, storage_inconsistent_history,
    storage_info_json, storage_migrate_legacy_snapshot_json, storage_mobile_call_json,
    storage_open_json, storage_reschedule_batch_json, storage_review_queue_json,
    storage_todo_queue_json, storage_training_cursor_json, storage_tree_children_json,
    storage_tree_outline_json, storage_undo_review_json, storage_undo_todo_json,
};
pub use sync::{
    package_import_v48_json, package_inspect_json, package_pack_backup_json,
    package_retention_plan_json, sync_auto_delay_ms, sync_check_peer_json, sync_decode_lan_beacon,
    sync_device_proof, sync_diff_buckets_json, sync_encode_lan_beacon, sync_event_buckets_json,
    sync_event_diff_json, sync_event_ids_digest, sync_force_index_json, sync_gap_counts_json,
    sync_gap_diff_json, sync_group_force_candidates_json, sync_merge_content_json,
    sync_merge_gap_receipt_json, sync_merge_setting_json, sync_pristine_for_force,
    sync_race_addresses_json, sync_request_token_v2, sync_signed_headers_json,
    sync_summarize_gap_json, sync_token_v1, sync_validate_force_confirmation_json,
    sync_verify_request_json,
};
pub use training_tasks::{fsrs6_begin_task, fsrs6_cancel_task, fsrs6_end_task};

fn to_napi_error(err: KnError) -> Error {
    Error::from_reason(err.to_string())
}

pub(crate) fn guard_ffi<T, F>(f: F) -> Result<T>
where
    F: FnOnce() -> kn_kernel::KnResult<T>,
{
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(err)) => Err(to_napi_error(err)),
        Err(_) => Err(Error::from_reason(
            "Rust 核心内部异常，已在 N-API 边界安全拦截。".to_string(),
        )),
    }
}

#[napi(object)]
pub struct JsMemoryState {
    pub stability: f64,
    pub difficulty: f64,
}

#[napi(object)]
pub struct JsDecayFactor {
    pub decay: f64,
    pub factor: f64,
}

#[napi(object)]
pub struct JsHistoryEntry {
    pub rating: u32,
    pub delta_t: f64,
}

#[napi(object)]
pub struct JsFuzzBounds {
    pub lower: i64,
    pub upper: i64,
}

#[napi]
pub fn core_version() -> String {
    fsrs6::CORE_VERSION.to_string()
}

#[napi]
pub fn fsrs6_quantize_stability(value: f64) -> Result<f64> {
    guard_ffi(|| Ok(f64::from(fsrs6::quantize_stability(value as f32))))
}

#[napi]
pub fn fsrs6_quantize_difficulty(value: f64) -> Result<f64> {
    guard_ffi(|| Ok(f64::from(fsrs6::quantize_difficulty(value as f32))))
}

#[napi]
pub fn fsrs6_decay_factor(w20: f64) -> Result<JsDecayFactor> {
    guard_ffi(|| {
        let df = fsrs6::decay_factor(w20 as f32);
        Ok(JsDecayFactor {
            decay: f64::from(df.decay),
            factor: f64::from(df.factor),
        })
    })
}

#[napi]
pub fn fsrs6_forgetting_curve(stability: f64, elapsed_days: f64, w20: f64) -> Result<f64> {
    guard_ffi(|| {
        Ok(f64::from(fsrs6::forgetting_curve(
            stability as f32,
            elapsed_days as f32,
            w20 as f32,
        )))
    })
}

#[napi]
pub fn fsrs6_next_interval(stability: f64, desired_retention: f64, w20: f64) -> Result<f64> {
    guard_ffi(|| {
        let ivl = fsrs6::next_interval(stability as f32, desired_retention as f32, w20 as f32)?;
        Ok(f64::from(ivl))
    })
}

#[napi]
pub fn fsrs6_step(
    weights: Vec<f64>,
    memory: Option<JsMemoryState>,
    elapsed_days: f64,
    rating: u32,
    enable_short_term: Option<bool>,
    retrievability: Option<f64>,
) -> Result<JsMemoryState> {
    guard_ffi(|| {
        let rating_u8 = u8::try_from(rating)
            .map_err(|_| KnError::InvalidInput(format!("无效评分值：{rating}")))?;
        let input = Fsrs6StepInput {
            weights: weights.into_iter().map(|v| v as f32).collect(),
            memory: memory.map(|m| Fsrs6MemoryState {
                stability: m.stability as f32,
                difficulty: m.difficulty as f32,
            }),
            elapsed_days: elapsed_days as f32,
            rating: rating_u8,
            enable_short_term: enable_short_term.unwrap_or(true),
            retrievability: retrievability.map(|v| v as f32),
        };
        let next = fsrs6::step(&input)?;
        Ok(JsMemoryState {
            stability: f64::from(next.stability),
            difficulty: f64::from(next.difficulty),
        })
    })
}

#[napi]
pub fn fsrs6_forward(
    weights: Vec<f64>,
    history: Vec<JsHistoryEntry>,
    initial_state: Option<JsMemoryState>,
    enable_short_term: Option<bool>,
) -> Result<Vec<JsMemoryState>> {
    guard_ffi(|| {
        let mut entries = Vec::with_capacity(history.len());
        for h in history {
            let rating_u8 = u8::try_from(h.rating)
                .map_err(|_| KnError::InvalidInput(format!("无效评分值：{}", h.rating)))?;
            entries.push(Fsrs6HistoryEntry {
                rating: rating_u8,
                delta_t: h.delta_t as f32,
            });
        }
        let input = Fsrs6ForwardInput {
            weights: weights.into_iter().map(|v| v as f32).collect(),
            history: entries,
            initial_state: initial_state.map(|m| Fsrs6MemoryState {
                stability: m.stability as f32,
                difficulty: m.difficulty as f32,
            }),
            enable_short_term: enable_short_term.unwrap_or(true),
        };
        let states = fsrs6::forward(&input)?;
        Ok(states
            .into_iter()
            .map(|s| JsMemoryState {
                stability: f64::from(s.stability),
                difficulty: f64::from(s.difficulty),
            })
            .collect())
    })
}

#[napi]
pub fn fuzz_delta(interval: f64) -> Result<f64> {
    guard_ffi(|| Ok(fsrs6::fuzz_delta(interval)))
}

#[napi]
pub fn fuzz_bounds(interval: f64) -> Result<JsFuzzBounds> {
    guard_ffi(|| {
        let b = fsrs6::fuzz_bounds(interval);
        Ok(JsFuzzBounds {
            lower: b.lower,
            upper: b.upper,
        })
    })
}

#[napi]
pub fn constrained_fuzz_bounds(interval: f64, minimum: i64, maximum: i64) -> Result<JsFuzzBounds> {
    guard_ffi(|| {
        let b = fsrs6::constrained_fuzz_bounds(interval, minimum, maximum);
        Ok(JsFuzzBounds {
            lower: b.lower,
            upper: b.upper,
        })
    })
}

#[napi]
pub fn minimum_review_fuzz_interval(interval: f64, previous: i64, maximum: i64) -> Result<i64> {
    guard_ffi(|| {
        Ok(fsrs6::minimum_review_fuzz_interval(
            interval, previous, maximum,
        ))
    })
}

#[napi]
pub fn stable_random(seed: String) -> Result<f64> {
    guard_ffi(|| Ok(fsrs6::stable_random(&seed)))
}

#[napi]
pub fn compute_cmrr_json(
    weights: Option<Vec<f64>>,
    maximum_interval: Option<u32>,
    horizon_days: Option<u32>,
) -> Result<String> {
    guard_ffi(|| {
        let res = fsrs6::compute_cmrr(
            weights.as_deref(),
            CmrrOptions {
                maximum_interval,
                horizon_days,
            },
        );
        serde_json::to_string(&res).map_err(|e| KnError::Serialization(e.to_string()))
    })
}
