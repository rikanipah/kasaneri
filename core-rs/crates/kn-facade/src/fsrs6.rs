//! FSRS-6 领域门面转发、端到端优化流水线与版本标识。
pub use kn_fsrs6::{
    compute_fsrs6_parameters_controlled, evaluate_fsrs6_time_series_splits_controlled,
    TrainingControl,
};
use kn_kernel::{
    CmrrOptions, CmrrResult, DecayFactor, Fsrs6ComparisonScores, Fsrs6CsvConvertInput,
    Fsrs6ForwardInput, Fsrs6ItemsWithCardIds, Fsrs6MemoryState, Fsrs6OptimizeConfig,
    Fsrs6StepInput, Fsrs6TrainingItem, FuzzBounds, KnError, KnResult, ModelEvaluation,
    RetentionDayBounds, RetentionReportOutput, RetentionRowInput, FSRS6_DEFAULT_WEIGHTS,
    FSRS6_WEIGHT_COUNT,
};
use serde::{Deserialize, Serialize};

pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");
const HEALTH_CHECK_SAMPLE_THRESHOLD: usize = 300;

pub fn quantize_stability(value: f32) -> f32 {
    kn_fsrs6::quantize_stability(value)
}

pub fn quantize_difficulty(value: f32) -> f32 {
    kn_fsrs6::quantize_difficulty(value)
}

pub fn decay_factor(w20: f32) -> DecayFactor {
    kn_fsrs6::decay_factor(w20)
}

pub fn forgetting_curve(stability: f32, elapsed_days: f32, w20: f32) -> f32 {
    kn_fsrs6::forgetting_curve(stability, elapsed_days, w20)
}

pub fn next_interval(stability: f32, desired_retention: f32, w20: f32) -> KnResult<f32> {
    kn_fsrs6::next_interval(stability, desired_retention, w20)
}

pub fn step(input: &Fsrs6StepInput) -> KnResult<Fsrs6MemoryState> {
    kn_fsrs6::step(input)
}

pub fn forward(input: &Fsrs6ForwardInput) -> KnResult<Vec<Fsrs6MemoryState>> {
    kn_fsrs6::forward(input)
}

pub fn fuzz_delta(interval: f64) -> f64 {
    kn_fsrs6::fuzz_delta(interval)
}

pub fn fuzz_bounds(interval: f64) -> FuzzBounds {
    kn_fsrs6::fuzz_bounds(interval)
}

pub fn constrained_fuzz_bounds(interval: f64, minimum: i64, maximum: i64) -> FuzzBounds {
    kn_fsrs6::constrained_fuzz_bounds(interval, minimum, maximum)
}

pub fn minimum_review_fuzz_interval(interval: f64, previous: i64, maximum: i64) -> i64 {
    kn_fsrs6::minimum_review_fuzz_interval(interval, previous, maximum)
}

pub fn stable_random(seed: &str) -> f64 {
    kn_fsrs6::stable_random(seed)
}

pub fn compute_cmrr(weights: Option<&[f64]>, options: CmrrOptions) -> CmrrResult {
    kn_fsrs6::compute_minimum_recommended_retention(weights, options)
}

pub fn convert_csv(input: &Fsrs6CsvConvertInput) -> KnResult<Fsrs6ItemsWithCardIds> {
    kn_fsrs6::convert_csv_to_fsrs6_items_with_card_ids(input)
}

pub fn compute_parameters(
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
    config: &Fsrs6OptimizeConfig,
) -> KnResult<Vec<f64>> {
    kn_fsrs6::compute_fsrs6_parameters(items, card_ids, config)
}

pub fn evaluate(
    weights: &[f64],
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
) -> KnResult<ModelEvaluation> {
    kn_fsrs6::evaluate_fsrs6(weights, items, card_ids)
}

pub fn evaluate_time_series_splits(
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
    config: &Fsrs6OptimizeConfig,
) -> KnResult<ModelEvaluation> {
    kn_fsrs6::evaluate_fsrs6_time_series_splits(items, card_ids, config)
}

pub fn compare(
    items: &[Fsrs6TrainingItem],
    card_ids: &[u64],
    current_weights: &[f64],
    candidate_weights: &[f64],
    enable_short_term: bool,
) -> KnResult<Fsrs6ComparisonScores> {
    kn_fsrs6::compare_fsrs6(
        items,
        card_ids,
        current_weights,
        candidate_weights,
        enable_short_term,
    )
}

pub fn retention_report(
    rows: &[RetentionRowInput],
    now_ms: i64,
    bounds: RetentionDayBounds,
) -> RetentionReportOutput {
    kn_fsrs6::compute_retention_report(rows, now_ms, bounds)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6CsvOptimizeRequest {
    pub csv: String,
    pub next_day_starts_at: i32,
    pub timezone_or_offset: kn_kernel::TimezoneSpec,
    #[serde(default)]
    pub config: Fsrs6OptimizeConfig,
    #[serde(default)]
    pub evaluate: bool,
    pub current_weights: Option<Vec<f64>>,
    pub comparison_current_weights: Option<Vec<f64>>,
    #[serde(default)]
    pub run_health_check: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6HealthSummary {
    pub health_status: String,
    pub health_checked: bool,
    pub candidate_log_loss: Option<f64>,
    pub baseline_log_loss: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6CsvOptimizeResponse {
    pub weights: Vec<f64>,
    pub training_item_count: usize,
    pub evaluation: Option<ModelEvaluation>,
    pub current_evaluation: Option<ModelEvaluation>,
    pub comparison: Option<Fsrs6ComparisonScores>,
    pub health: Option<Fsrs6HealthSummary>,
}

pub fn optimize_from_csv(req: &Fsrs6CsvOptimizeRequest) -> KnResult<Fsrs6CsvOptimizeResponse> {
    let converted = convert_csv(&Fsrs6CsvConvertInput {
        csv: req.csv.clone(),
        next_day_starts_at: req.next_day_starts_at,
        timezone_or_offset: req.timezone_or_offset.clone(),
    })?;
    if converted.items.is_empty() {
        return Err(KnError::InsufficientSamples(
            "没有可用的训练记录。".to_string(),
        ));
    }
    let weights = compute_parameters(&converted.items, Some(&converted.card_ids), &req.config)?;

    let mut evaluation = None;
    let mut current_evaluation = None;
    if req.evaluate {
        evaluation = Some(evaluate_time_series_splits(
            &converted.items,
            Some(&converted.card_ids),
            &req.config,
        )?);
        if let Some(cur) = &req.current_weights {
            if !cur.is_empty() {
                current_evaluation =
                    evaluate(cur, &converted.items, Some(&converted.card_ids)).ok();
            }
        }
    }

    let comparison = match &req.comparison_current_weights {
        Some(cur) if cur.len() == FSRS6_WEIGHT_COUNT => compare(
            &converted.items,
            &converted.card_ids,
            cur,
            &weights,
            req.config.enable_short_term,
        )
        .ok(),
        _ => None,
    };

    let health = if req.run_health_check {
        let count = converted.items.len();
        if count < HEALTH_CHECK_SAMPLE_THRESHOLD {
            Some(Fsrs6HealthSummary {
                health_status: "skipped-low-samples".to_string(),
                health_checked: false,
                candidate_log_loss: None,
                baseline_log_loss: None,
            })
        } else {
            let defaults: Vec<f64> = FSRS6_DEFAULT_WEIGHTS
                .iter()
                .map(|&v| f64::from(v))
                .collect();
            let candidate_eval = match evaluation {
                Some(ev) => Ok(ev),
                None => evaluate_time_series_splits(
                    &converted.items,
                    Some(&converted.card_ids),
                    &req.config,
                ),
            };
            let baseline_eval = match &req.current_weights {
                Some(cur) if !cur.is_empty() && cur.iter().all(|v| v.is_finite()) => {
                    evaluate(cur, &converted.items, Some(&converted.card_ids)).or_else(|_| {
                        evaluate(&defaults, &converted.items, Some(&converted.card_ids))
                    })
                }
                _ => evaluate(&defaults, &converted.items, Some(&converted.card_ids)),
            };
            match (candidate_eval, baseline_eval) {
                (Ok(cand), Ok(base))
                    if cand.log_loss.is_finite()
                        && cand.rmse_bins.is_finite()
                        && base.log_loss.is_finite()
                        && base.rmse_bins.is_finite() =>
                {
                    let passed = cand.log_loss <= base.log_loss;
                    Some(Fsrs6HealthSummary {
                        health_status: if passed { "passed" } else { "failed" }.to_string(),
                        health_checked: true,
                        candidate_log_loss: Some(cand.log_loss),
                        baseline_log_loss: Some(base.log_loss),
                    })
                }
                _ => Some(Fsrs6HealthSummary {
                    health_status: "error".to_string(),
                    health_checked: true,
                    candidate_log_loss: None,
                    baseline_log_loss: None,
                }),
            }
        }
    } else {
        None
    };

    Ok(Fsrs6CsvOptimizeResponse {
        weights,
        training_item_count: converted.items.len(),
        evaluation,
        current_evaluation,
        comparison,
        health,
    })
}
