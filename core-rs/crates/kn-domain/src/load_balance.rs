//! 间隔抖动与 Easy Days / 关联卡错峰负载均衡纯算法（跨端唯一实现）。
use kn_fsrs6::{constrained_fuzz_bounds, stable_random};
use kn_kernel::KnResult;
use serde::Deserialize;

use crate::study_day::{offset_study_day_start, study_weekday_mon0, TzSpec};
use crate::study_interval::js_round;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BalancedReviewDayInput {
    pub node_id: String,
    pub easy_days: Vec<f64>,
    pub lower: i64,
    pub upper: i64,
    pub base_now: i64,
    pub hour: u32,
    pub reps: i64,
    pub ideal: i64,
    pub excluded_day: Option<i64>,
    #[serde(default)]
    pub related_offsets: Vec<i64>,
    #[serde(default)]
    pub batch_size: usize,
    /// 按 offset = lower..=upper 依次给出的每日已有负载数。
    pub loads: Vec<i64>,
    pub tz: Option<TzSpec>,
}

struct Candidate {
    offset: i64,
    weight: f64,
    pressure: f64,
}

fn choose_candidate(candidates: &[Candidate], limit: f64, sum: f64, random: f64) -> i64 {
    let mut pick = random * sum;
    let mut chosen = candidates[0].offset;
    for c in candidates {
        if c.pressure > limit {
            continue;
        }
        chosen = c.offset;
        pick -= c.weight;
        if pick <= 0.0 {
            break;
        }
    }
    chosen
}

fn choose_candidate_ref(candidates: &[Candidate], limit: f64, sum: f64, random: f64) -> &Candidate {
    let mut pick = random * sum;
    let mut last = &candidates[0];
    for c in candidates {
        if c.pressure > limit {
            continue;
        }
        last = c;
        pick -= c.weight;
        if pick <= 0.0 {
            break;
        }
    }
    last
}

/// 以稳定种子按候选负载、星期容量和关联卡距离抽日；批量重排按最轻日二次纠偏。
pub fn balanced_review_day(input: &BalancedReviewDayInput) -> KnResult<i64> {
    if input.upper < input.lower {
        return Ok(input.ideal);
    }
    let span = (input.upper - input.lower + 1) as usize;
    let tz = input.tz.as_ref();
    let has_easy = input.easy_days.len() == 7;
    let base_weekday = if has_easy {
        let lower_ms = offset_study_day_start(input.base_now, input.hour, input.lower, tz)?;
        study_weekday_mon0(lower_ms, tz)?
    } else {
        0
    };

    let mut candidates = Vec::with_capacity(span);
    let mut lightest = f64::INFINITY;
    let mut total = 0.0_f64;

    for idx in 0..span {
        let offset = input.lower + idx as i64;
        let loaded = input.loads.get(idx).copied().unwrap_or(0);
        let due = if input.excluded_day == Some(offset) {
            (loaded - 1).max(0)
        } else {
            loaded
        };
        let mut weight = if due == 0 {
            1.0
        } else {
            (1.0 / due as f64).powf(2.15) * (1.0 / offset.max(1) as f64).powi(3)
        };
        let mut capacity = 1.0_f64;
        if has_easy {
            let weekday = (base_weekday + idx) % 7;
            let mult = input.easy_days[weekday];
            if mult.is_finite() && mult > 0.0 {
                capacity = mult;
                weight *= mult;
            }
        }
        if !input.related_offsets.is_empty() {
            let mut min_diff = i64::MAX;
            for &rel in &input.related_offsets {
                let diff = (offset - rel).abs();
                if diff < min_diff {
                    min_diff = diff;
                }
            }
            if min_diff == 0 {
                weight *= 0.15;
            } else if min_diff <= 5 {
                weight *= 0.45;
            }
        }
        let pressure = (due as f64 + 1.0) / capacity;
        if pressure < lightest {
            lightest = pressure;
        }
        candidates.push(Candidate {
            offset,
            weight,
            pressure,
        });
        total += weight;
    }

    if total <= 0.0 || candidates.is_empty() {
        return Ok(input.ideal);
    }
    let seed = format!("{}|{}|{}", input.node_id, input.reps, input.ideal);
    let regular = choose_candidate_ref(&candidates, f64::INFINITY, total, stable_random(&seed));
    if input.batch_size <= 1 || regular.pressure <= lightest + 1.0 {
        return Ok(regular.offset);
    }
    let mut sum = 0.0_f64;
    for c in &candidates {
        if c.pressure == lightest {
            sum += c.weight;
        }
    }
    let spread_seed = format!("{seed}|spread");
    Ok(choose_candidate(
        &candidates,
        lightest,
        sum,
        stable_random(&spread_seed),
    ))
}

/// 关闭负载均衡时的标准复习间隔抽日（含确定性 fuzz）。
pub fn default_review_interval_days(
    node_id: &str,
    raw: f64,
    minimum: i64,
    maximum: i64,
    reps: i64,
    enable_fuzz: bool,
) -> i64 {
    let ideal = (js_round(raw) as i64).max(minimum).min(maximum);
    let bounds = constrained_fuzz_bounds(raw, minimum, maximum);
    if !enable_fuzz || bounds.upper <= bounds.lower {
        return ideal;
    }
    let seed = format!("{node_id}|{reps}");
    let factor = stable_random(&seed);
    bounds.lower + (factor * (1 + bounds.upper - bounds.lower) as f64).floor() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_empty_day_over_crowded_days() {
        let tz = TzSpec::Iana("Asia/Shanghai".to_string());
        let day = balanced_review_day(&BalancedReviewDayInput {
            node_id: "card-1".to_string(),
            easy_days: vec![1.0; 7],
            lower: 8,
            upper: 12,
            base_now: 1_778_443_200_000,
            hour: 4,
            reps: 3,
            ideal: 10,
            excluded_day: None,
            related_offsets: vec![],
            batch_size: 1,
            loads: vec![50, 50, 0, 50, 50],
            tz: Some(tz),
        })
        .ok();
        assert_eq!(day, Some(10));
    }
}
