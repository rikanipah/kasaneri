//! L2 FSRS-6 纯算法自治包：单精度推演内核、区间抖动、CMRR、参数优化与留存度测算（严禁 unsafe，仅限 FSRS-6）。
#![forbid(unsafe_code)]

#[cfg(test)]
mod anki_conformance;
mod cmrr;
mod comparison;
mod csv_convert;
mod fuzz;
mod math;
mod optimize;
mod retention;

pub use cmrr::compute_minimum_recommended_retention;
pub use comparison::compare_fsrs6;
pub use csv_convert::convert_csv_to_fsrs6_items_with_card_ids;
pub use fuzz::{
    constrained_fuzz_bounds, fuzz_bounds, fuzz_delta, minimum_review_fuzz_interval, stable_random,
};
pub use math::{
    decay_factor, forgetting_curve, forward, next_interval, quantize_difficulty,
    quantize_stability, step,
};
pub use optimize::{
    compute_fsrs6_parameters, compute_fsrs6_parameters_controlled, evaluate_fsrs6,
    evaluate_fsrs6_time_series_splits, evaluate_fsrs6_time_series_splits_controlled,
    TrainingControl,
};
pub use retention::compute_retention_report;
