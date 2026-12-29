//! 同批 FSRS-6 样本近期加权损失与分桶误差比较（与桌面 fsrs6-comparison.ts 逐位对齐）。
use std::collections::HashMap;

use kn_kernel::{
    Fsrs6ComparisonScores, Fsrs6MemoryState, Fsrs6StepInput, Fsrs6TrainingItem, KnError, KnResult,
    ModelEvaluation, FSRS6_WEIGHT_COUNT,
};

use crate::math::{forgetting_curve, step};

#[inline]
fn js_round(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

fn bucket(value: u32, base: f64, scale: f64) -> i64 {
    if value == 0 {
        return 0;
    }
    let v = f64::from(value);
    let exp = (v.ln() / base.ln()).floor();
    js_round(scale * base.powf(exp))
}

#[derive(Default)]
struct Bin {
    count: u32,
    actual: u32,
    predicted: f32,
    weight: f32,
}

#[derive(Default)]
struct Accumulator {
    total: f32,
    loss: f32,
    bins: HashMap<(i64, i64, i64), Bin>,
    bin_order: Vec<(i64, i64, i64)>,
}

impl Accumulator {
    fn add(
        &mut self,
        key: (i64, i64, i64),
        probability: f32,
        recalled: bool,
        weight: f32,
    ) -> KnResult<()> {
        if !(probability > 0.0 && probability < 1.0) {
            return Err(KnError::ComputationFailed(
                "无效的 FSRS 预测概率".to_string(),
            ));
        }
        let p = if recalled {
            probability
        } else {
            1.0_f32 - probability
        };
        let error = (-f64::from(p).ln()) as f32;
        self.loss += error * weight;
        self.total += weight;
        let bin = self.bins.entry(key).or_insert_with(|| {
            self.bin_order.push(key);
            Bin::default()
        });
        bin.count += 1;
        bin.actual += u32::from(recalled);
        bin.predicted += probability;
        bin.weight += weight;
        Ok(())
    }

    fn result(&self) -> ModelEvaluation {
        let mut squared: f32 = 0.0;
        for key in &self.bin_order {
            if let Some(bin) = self.bins.get(key) {
                let count = f64::from(bin.count);
                let mean_pred = (f64::from(bin.predicted) / count) as f32;
                let mean_actual = (f64::from(bin.actual) / count) as f32;
                let diff = mean_pred - mean_actual;
                squared += (diff * diff) * bin.weight;
            }
        }
        let log_loss = self.loss / self.total;
        let rmse_bins = f64::from(squared / self.total).sqrt() as f32;
        ModelEvaluation {
            log_loss: f64::from(log_loss),
            rmse_bins: f64::from(rmse_bins),
        }
    }
}

struct CardHistory {
    codes: Vec<u64>,
    states: [Option<Fsrs6MemoryState>; 2],
}

fn to_f32_weights(weights: &[f64]) -> KnResult<Vec<f32>> {
    if weights.len() != FSRS6_WEIGHT_COUNT {
        return Err(KnError::UnsupportedModel(format!(
            "仅支持 FSRS-6 的 {FSRS6_WEIGHT_COUNT} 维权重，收到 {} 维",
            weights.len()
        )));
    }
    let mut out = Vec::with_capacity(FSRS6_WEIGHT_COUNT);
    for &w in weights {
        if !w.is_finite() {
            return Err(KnError::InvalidInput("权重包含非有限值".to_string()));
        }
        out.push(w as f32);
    }
    Ok(out)
}

pub fn compare_fsrs6(
    items: &[Fsrs6TrainingItem],
    card_ids: &[u64],
    current_weights: &[f64],
    candidate_weights: &[f64],
    enable_short_term: bool,
) -> KnResult<Fsrs6ComparisonScores> {
    if items.is_empty() || items.len() != card_ids.len() {
        return Err(KnError::InvalidInput(
            "FSRS 训练样本为空或长度不一致".to_string(),
        ));
    }
    let weights = [
        to_f32_weights(current_weights)?,
        to_f32_weights(candidate_weights)?,
    ];
    let mut scores = [Accumulator::default(), Accumulator::default()];
    let mut histories: HashMap<u64, CardHistory> = HashMap::new();
    let length = items.len().saturating_sub(1).max(1) as f64;

    for (index, item) in items.iter().enumerate() {
        let id = card_ids[index];
        let reviews = &item.reviews;
        if reviews.len() < 2 {
            return Err(KnError::InvalidInput("FSRS 训练历史长度不足".to_string()));
        }
        let last = reviews.len() - 1;
        let history = histories.entry(id).or_insert_with(|| CardHistory {
            codes: Vec::new(),
            states: [None, None],
        });
        let mut reusable = history.codes.len() <= last;
        let mut days: u32 = 0;
        let mut lapses: u32 = 0;
        for (i, rev) in reviews.iter().enumerate() {
            if !(1..=4).contains(&rev.rating)
                || (i == 0 && rev.delta_t != 0)
                || (i == last && rev.delta_t == 0)
            {
                return Err(KnError::InvalidInput("FSRS 训练复习条目非法".to_string()));
            }
            if rev.delta_t > 0 {
                days += 1;
                if i < last && rev.rating == 1 {
                    lapses += 1;
                }
            }
            let code = u64::from(rev.delta_t) * 4 + u64::from(rev.rating);
            if i < history.codes.len() && history.codes[i] != code {
                reusable = false;
            }
        }
        if !reusable {
            history.codes.clear();
            history.states = [None, None];
        }
        let target = reviews[last];
        let x = ((index as f64) / length) as f32;
        let weight = 0.25_f32 + 0.75_f32 * ((x * x) * x);
        let key = (
            bucket(target.delta_t, 3.62, 248.0),
            bucket(days + 1, 1.89, 1.99),
            bucket(lapses, 1.73, 1.65),
        );
        let start = history.codes.len();
        for (i, rev) in reviews.iter().enumerate().skip(start) {
            for side in 0..2 {
                let state = history.states[side];
                if i == last {
                    if let Some(st) = state {
                        let p =
                            forgetting_curve(st.stability, rev.delta_t as f32, weights[side][20]);
                        scores[side].add(key, p, rev.rating > 1, weight)?;
                    }
                }
                let next = step(&Fsrs6StepInput {
                    weights: weights[side].clone(),
                    memory: state,
                    elapsed_days: rev.delta_t as f32,
                    rating: rev.rating,
                    enable_short_term,
                    retrievability: None,
                })?;
                history.states[side] = Some(next);
            }
            history
                .codes
                .push(u64::from(rev.delta_t) * 4 + u64::from(rev.rating));
        }
    }

    Ok(Fsrs6ComparisonScores {
        current: scores[0].result(),
        candidate: scores[1].result(),
    })
}

#[cfg(test)]
mod tests {
    use kn_kernel::{Fsrs6TrainingReview, FSRS6_DEFAULT_WEIGHTS};

    use super::*;

    #[test]
    fn identical_weights_yield_identical_scores() {
        let w: Vec<f64> = FSRS6_DEFAULT_WEIGHTS
            .iter()
            .map(|&v| f64::from(v))
            .collect();
        let items = vec![
            Fsrs6TrainingItem {
                reviews: vec![
                    Fsrs6TrainingReview {
                        rating: 3,
                        delta_t: 0,
                    },
                    Fsrs6TrainingReview {
                        rating: 3,
                        delta_t: 2,
                    },
                ],
            },
            Fsrs6TrainingItem {
                reviews: vec![
                    Fsrs6TrainingReview {
                        rating: 3,
                        delta_t: 0,
                    },
                    Fsrs6TrainingReview {
                        rating: 3,
                        delta_t: 2,
                    },
                    Fsrs6TrainingReview {
                        rating: 1,
                        delta_t: 6,
                    },
                ],
            },
        ];
        let res = compare_fsrs6(&items, &[1, 1], &w, &w, true);
        assert!(res.is_ok());
        if let Ok(scores) = res {
            assert_eq!(scores.current, scores.candidate);
            assert!(scores.current.log_loss > 0.0 && scores.current.log_loss.is_finite());
            assert!(scores.current.rmse_bins >= 0.0 && scores.current.rmse_bins.is_finite());
        }
    }
}
