//! 官方 fsrs (7.0.0) 纯 FSRS-6 分支参数优化与时间切分评估封装（强制锁定 Fsrs6，严禁 FSRS-7，零 unsafe）。
use std::sync::{Arc, Mutex};

use fsrs::{
    compute_parameters as fsrs_compute_parameters,
    evaluate_with_time_series_splits as fsrs_eval_splits, CombinedProgressState,
    ComputeParametersInput, ComputeParametersVersion, FSRSItem, FSRSReview, ModelVersion,
    TrainingConfig, FSRS,
};
use kn_kernel::{
    Fsrs6OptimizeConfig, Fsrs6TrainingItem, KnError, KnResult, ModelEvaluation, FSRS6_WEIGHT_COUNT,
};

/// 训练取消控制：封装 fsrs 的共享进度状态，供调用方在训练/评估期间请求中止。
#[derive(Clone)]
pub struct TrainingControl {
    state: Arc<Mutex<CombinedProgressState>>,
}

impl Default for TrainingControl {
    fn default() -> Self {
        Self {
            state: CombinedProgressState::new_shared(),
        }
    }
}

impl TrainingControl {
    pub fn cancel(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.want_abort = true;
        }
    }

    pub fn cancelled(&self) -> bool {
        match self.state.lock() {
            Ok(state) => state.want_abort,
            Err(_) => true,
        }
    }

    fn progress_state(&self) -> Arc<Mutex<CombinedProgressState>> {
        self.state.clone()
    }
}

fn cancelled_error() -> KnError {
    KnError::ComputationFailed("训练已取消，未生成结果。".to_string())
}

fn to_fsrs_items(items: &[Fsrs6TrainingItem]) -> KnResult<Vec<FSRSItem>> {
    if items.is_empty() {
        return Err(KnError::InsufficientSamples(
            "没有可用的训练记录。".to_string(),
        ));
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let mut reviews = Vec::with_capacity(item.reviews.len());
        for rev in &item.reviews {
            if !(1..=4).contains(&rev.rating) {
                return Err(KnError::InvalidInput(format!(
                    "训练记录评分非法：{}",
                    rev.rating
                )));
            }
            reviews.push(FSRSReview {
                rating: u32::from(rev.rating),
                delta_t: rev.delta_t as f32,
            });
        }
        out.push(FSRSItem { reviews });
    }
    Ok(out)
}

fn to_i64_card_ids(card_ids: Option<&[u64]>, expected_len: usize) -> KnResult<Option<Vec<i64>>> {
    let Some(ids) = card_ids else {
        return Ok(None);
    };
    if ids.len() != expected_len {
        return Err(KnError::InvalidInput(
            "cardIds 长度与训练样本不一致".to_string(),
        ));
    }
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        let v = i64::try_from(id)
            .map_err(|_| KnError::InvalidInput(format!("cardId 超出范围：{id}")))?;
        out.push(v);
    }
    Ok(Some(out))
}

fn to_training_config(cfg: &Fsrs6OptimizeConfig) -> TrainingConfig {
    let defaults = TrainingConfig::default();
    TrainingConfig {
        num_epochs: cfg.num_epochs.unwrap_or(8),
        batch_size: cfg.batch_size.unwrap_or(defaults.batch_size),
        seed: cfg.seed.unwrap_or(42),
        learning_rate: cfg.learning_rate.unwrap_or(0.04),
        max_seq_len: cfg.max_seq_len.unwrap_or(64),
        gamma: cfg.gamma.unwrap_or(1.0),
    }
}

fn map_fsrs_error(err: fsrs::FSRSError) -> KnError {
    match err {
        fsrs::FSRSError::NotEnoughData => {
            KnError::InsufficientSamples("训练样本不足，无法优化参数。".to_string())
        }
        fsrs::FSRSError::InvalidInput => {
            KnError::InvalidInput("FSRS-6 输入参数或样本非法。".to_string())
        }
        other => KnError::ComputationFailed(other.to_string()),
    }
}

pub fn compute_fsrs6_parameters(
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
    config: &Fsrs6OptimizeConfig,
) -> KnResult<Vec<f64>> {
    compute_fsrs6_parameters_controlled(items, card_ids, config, None)
}

pub fn compute_fsrs6_parameters_controlled(
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
    config: &Fsrs6OptimizeConfig,
    control: Option<&TrainingControl>,
) -> KnResult<Vec<f64>> {
    if control.is_some_and(TrainingControl::cancelled) {
        return Err(cancelled_error());
    }
    let train_set = to_fsrs_items(items)?;
    let mapped_ids = to_i64_card_ids(card_ids, train_set.len())?;
    let input = ComputeParametersInput {
        train_set,
        card_ids: mapped_ids,
        progress: control.map(TrainingControl::progress_state),
        enable_short_term: config.enable_short_term,
        enable_sched_penalties: false,
        model_version: ComputeParametersVersion::Fsrs6,
        num_relearning_steps: config
            .num_relearning_steps
            .or(Some(usize::from(config.enable_short_term))),
        training_config: Some(to_training_config(config)),
    };
    let params = match fsrs_compute_parameters(input) {
        Ok(params) => params,
        Err(err) => {
            if matches!(err, fsrs::FSRSError::Interrupted)
                || control.is_some_and(TrainingControl::cancelled)
            {
                return Err(cancelled_error());
            }
            return Err(map_fsrs_error(err));
        }
    };
    if control.is_some_and(TrainingControl::cancelled) {
        return Err(cancelled_error());
    }
    if params.len() != FSRS6_WEIGHT_COUNT {
        return Err(KnError::ComputationFailed(format!(
            "期望 FSRS-6 输出 {FSRS6_WEIGHT_COUNT} 维权重，实际得到 {} 维",
            params.len()
        )));
    }
    Ok(params.into_iter().map(f64::from).collect())
}

pub fn evaluate_fsrs6(
    weights: &[f64],
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
) -> KnResult<ModelEvaluation> {
    if ![17, 19, FSRS6_WEIGHT_COUNT].contains(&weights.len()) {
        return Err(KnError::UnsupportedModel(format!(
            "仅支持 FSRS-6 权重评估（17/19/21 维），收到 {} 维",
            weights.len()
        )));
    }
    let mut w_f32 = Vec::with_capacity(weights.len());
    for &w in weights {
        if !w.is_finite() {
            return Err(KnError::InvalidInput("评估权重包含非有限值".to_string()));
        }
        w_f32.push(w as f32);
    }
    let fsrs = FSRS::new(&w_f32).map_err(map_fsrs_error)?;
    if fsrs.version() != ModelVersion::Fsrs6 {
        return Err(KnError::UnsupportedModel(
            "仅支持 FSRS-6 模型评估".to_string(),
        ));
    }
    let train_set = to_fsrs_items(items)?;
    let mapped_ids = to_i64_card_ids(card_ids, train_set.len())?;
    let eval = match mapped_ids {
        Some(ids) => fsrs
            .evaluate_with_card_ids(train_set, ids, |_| true)
            .map_err(map_fsrs_error)?,
        None => fsrs.evaluate(train_set, |_| true).map_err(map_fsrs_error)?,
    };
    Ok(ModelEvaluation {
        log_loss: f64::from(eval.log_loss),
        rmse_bins: f64::from(eval.rmse_bins),
    })
}

pub fn evaluate_fsrs6_time_series_splits(
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
    config: &Fsrs6OptimizeConfig,
) -> KnResult<ModelEvaluation> {
    evaluate_fsrs6_time_series_splits_controlled(items, card_ids, config, None)
}

pub fn evaluate_fsrs6_time_series_splits_controlled(
    items: &[Fsrs6TrainingItem],
    card_ids: Option<&[u64]>,
    config: &Fsrs6OptimizeConfig,
    control: Option<&TrainingControl>,
) -> KnResult<ModelEvaluation> {
    if control.is_some_and(TrainingControl::cancelled) {
        return Err(cancelled_error());
    }
    let train_set = to_fsrs_items(items)?;
    let mapped_ids = to_i64_card_ids(card_ids, train_set.len())?;
    let input = ComputeParametersInput {
        train_set,
        card_ids: mapped_ids,
        progress: control.map(TrainingControl::progress_state),
        enable_short_term: config.enable_short_term,
        enable_sched_penalties: false,
        model_version: ComputeParametersVersion::Fsrs6,
        num_relearning_steps: config
            .num_relearning_steps
            .or(Some(usize::from(config.enable_short_term))),
        training_config: Some(to_training_config(config)),
    };
    let eval = match fsrs_eval_splits(input, |_| !control.is_some_and(TrainingControl::cancelled)) {
        Ok(eval) => eval,
        Err(err) => {
            if matches!(err, fsrs::FSRSError::Interrupted)
                || control.is_some_and(TrainingControl::cancelled)
            {
                return Err(cancelled_error());
            }
            return Err(map_fsrs_error(err));
        }
    };
    if control.is_some_and(TrainingControl::cancelled) {
        return Err(cancelled_error());
    }
    Ok(ModelEvaluation {
        log_loss: f64::from(eval.log_loss),
        rmse_bins: f64::from(eval.rmse_bins),
    })
}

#[cfg(test)]
mod tests {
    use kn_kernel::{Fsrs6CsvConvertInput, TimezoneSpec};

    use crate::csv_convert::convert_csv_to_fsrs6_items_with_card_ids;

    use super::*;

    #[test]
    fn optimizes_and_evaluates_synthetic_fsrs6_dataset() {
        let mut lines =
            vec!["card_id,review_time,review_rating,review_state,review_duration".to_string()];
        for i in 1_i64..=60 {
            let cid = format!("{i:016}");
            for j in 0_i64..6 {
                let ts = 1_700_000_000_000 + i * 5000 + (j * j + j) * 86_400_000;
                let rating = if (i + j * 3) % 11 == 0 { 1 } else { 3 };
                let state = if j == 0 { 0 } else { 2 };
                lines.push(format!("{cid},{ts},{rating},{state},1200"));
            }
        }
        let converted = convert_csv_to_fsrs6_items_with_card_ids(&Fsrs6CsvConvertInput {
            csv: lines.join("\n"),
            next_day_starts_at: 4,
            timezone_or_offset: TimezoneSpec::Name("Asia/Shanghai".to_string()),
        });
        assert!(converted.is_ok());
        if let Ok(data) = converted {
            let cfg = Fsrs6OptimizeConfig::default();
            let weights = compute_fsrs6_parameters(&data.items, Some(&data.card_ids), &cfg);
            assert!(weights.is_ok());
            if let Ok(w) = weights {
                assert_eq!(w.len(), 21);
                assert!(w.iter().all(|v| v.is_finite()));
                let eval = evaluate_fsrs6(&w, &data.items, Some(&data.card_ids));
                assert!(eval.is_ok());
            }
        }
    }

    #[test]
    fn pre_cancelled_control_rejects_optimization_and_split_evaluation() {
        let mut lines =
            vec!["card_id,review_time,review_rating,review_state,review_duration".to_string()];
        for i in 1_i64..=60 {
            let cid = format!("{i:016}");
            for j in 0_i64..6 {
                let ts = 1_700_000_000_000 + i * 5000 + (j * j + j) * 86_400_000;
                let rating = if (i + j * 3) % 11 == 0 { 1 } else { 3 };
                let state = if j == 0 { 0 } else { 2 };
                lines.push(format!("{cid},{ts},{rating},{state},1200"));
            }
        }
        let converted = convert_csv_to_fsrs6_items_with_card_ids(&Fsrs6CsvConvertInput {
            csv: lines.join("\n"),
            next_day_starts_at: 4,
            timezone_or_offset: TimezoneSpec::Name("Asia/Shanghai".to_string()),
        });
        assert!(converted.is_ok());
        if let Ok(data) = converted {
            let cfg = Fsrs6OptimizeConfig::default();
            let control = TrainingControl::default();
            assert!(!control.cancelled());
            control.cancel();
            assert!(control.cancelled());

            let weights = compute_fsrs6_parameters_controlled(
                &data.items,
                Some(&data.card_ids),
                &cfg,
                Some(&control),
            );
            assert!(matches!(weights, Err(KnError::ComputationFailed(_))));

            let eval = evaluate_fsrs6_time_series_splits_controlled(
                &data.items,
                Some(&data.card_ids),
                &cfg,
                Some(&control),
            );
            assert!(matches!(eval, Err(KnError::ComputationFailed(_))));
        }
    }
}
