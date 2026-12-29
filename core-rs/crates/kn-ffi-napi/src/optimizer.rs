//! L4 PC N-API FSRS-6 参数优化、同批评估与留存度测算桥接（零业务逻辑）。
use kn_facade::fsrs6;
use kn_kernel::{
    Fsrs6CsvConvertInput, Fsrs6OptimizeConfig, Fsrs6TrainingItem, KnError, RetentionDayBounds,
    RetentionRowInput,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::Deserialize;

use crate::guard_ffi;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComputeParamsReq {
    task_id: Option<String>,
    items: Vec<Fsrs6TrainingItem>,
    card_ids: Option<Vec<u64>>,
    #[serde(default)]
    config: Fsrs6OptimizeConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvaluateReq {
    weights: Vec<f64>,
    items: Vec<Fsrs6TrainingItem>,
    card_ids: Option<Vec<u64>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompareReq {
    items: Vec<Fsrs6TrainingItem>,
    card_ids: Vec<u64>,
    current_weights: Vec<f64>,
    candidate_weights: Vec<f64>,
    #[serde(default = "default_true")]
    enable_short_term: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetentionReq {
    rows: Vec<RetentionRowInput>,
    now_ms: i64,
    bounds: RetentionDayBounds,
}

fn default_true() -> bool {
    true
}

#[napi]
pub fn fsrs6_convert_csv_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: Fsrs6CsvConvertInput =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let out = fsrs6::convert_csv(&req)?;
        serde_json::to_string(&out).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn fsrs6_compute_parameters_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: ComputeParamsReq =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let control = crate::training_tasks::lookup(req.task_id.as_deref())?;
        let weights = fsrs6::compute_fsrs6_parameters_controlled(
            &req.items,
            req.card_ids.as_deref(),
            &req.config,
            control.as_ref(),
        )?;
        serde_json::to_string(&weights).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn fsrs6_evaluate_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: EvaluateReq =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let eval = fsrs6::evaluate(&req.weights, &req.items, req.card_ids.as_deref())?;
        serde_json::to_string(&eval).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn fsrs6_evaluate_splits_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: ComputeParamsReq =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let control = crate::training_tasks::lookup(req.task_id.as_deref())?;
        let eval = fsrs6::evaluate_fsrs6_time_series_splits_controlled(
            &req.items,
            req.card_ids.as_deref(),
            &req.config,
            control.as_ref(),
        )?;
        serde_json::to_string(&eval).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn fsrs6_compare_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: CompareReq =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let scores = fsrs6::compare(
            &req.items,
            &req.card_ids,
            &req.current_weights,
            &req.candidate_weights,
            req.enable_short_term,
        )?;
        serde_json::to_string(&scores).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn fsrs6_optimize_csv_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: fsrs6::Fsrs6CsvOptimizeRequest =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let res = fsrs6::optimize_from_csv(&req)?;
        serde_json::to_string(&res).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn fsrs6_retention_report_json(input_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: RetentionReq =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let res = fsrs6::retention_report(&req.rows, req.now_ms, req.bounds);
        serde_json::to_string(&res).map_err(|e| KnError::Serialization(e.to_string()))
    })
}
