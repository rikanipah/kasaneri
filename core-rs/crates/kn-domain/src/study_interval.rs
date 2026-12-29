//! 学习间隔三层分离（算法间隔 / 调整因素 / 实际间隔）的纯日期语义。
use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};

use crate::study_day::{
    offset_study_day_start, parse_timestamp_ms, study_day_interval, TzSpec, DAY_MS,
};

/// 与 JS `Math.round` 一致（半整数朝 +∞ 舍入），避免 Rust `f64::round` 负半整数差异。
pub fn js_round(value: f64) -> f64 {
    if !value.is_finite() {
        return value;
    }
    (value + 0.5).floor()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlgorithmIntervalLayer {
    pub algorithm_interval_days: f64,
    pub algorithm_days: i64,
    pub algorithm_due_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActualIntervalLayer {
    pub actual_days: i64,
    pub actual_due_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreeLayerInterval {
    pub algorithm: AlgorithmIntervalLayer,
    pub actual: ActualIntervalLayer,
    pub separated: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveThreeLayerInput {
    pub base_now: i64,
    pub day_start_hour: u32,
    pub algorithm_interval_days: f64,
    pub actual_days: f64,
    pub minimum_days: Option<i64>,
    pub maximum_days: Option<i64>,
    #[serde(default)]
    pub allow_zero_days: bool,
    pub tz: Option<TzSpec>,
}

pub fn round_algorithm_days(
    algorithm_interval_days: f64,
    minimum_days: i64,
    maximum_days: Option<i64>,
    allow_zero_days: bool,
) -> i64 {
    let floor = if allow_zero_days {
        minimum_days.max(0)
    } else {
        minimum_days.max(1)
    };
    let ceiling = maximum_days.map(|m| m.max(floor));
    let rounded = if algorithm_interval_days.is_finite() {
        js_round(algorithm_interval_days) as i64
    } else {
        floor
    };
    let clamped = rounded.max(floor);
    match ceiling {
        Some(c) => clamped.min(c),
        None => clamped,
    }
}

pub fn resolve_three_layer_interval(
    input: &ResolveThreeLayerInput,
) -> KnResult<ThreeLayerInterval> {
    let min_in = input
        .minimum_days
        .unwrap_or(if input.allow_zero_days { 0 } else { 1 });
    let floor = if input.allow_zero_days {
        min_in.max(0)
    } else {
        min_in.max(1)
    };
    let ceiling = input.maximum_days.map(|m| m.max(floor));
    let algorithm_days = round_algorithm_days(
        input.algorithm_interval_days,
        floor,
        ceiling,
        input.allow_zero_days,
    );
    let actual_raw = if input.actual_days.is_finite() {
        js_round(input.actual_days) as i64
    } else {
        algorithm_days
    };
    let actual_days = match ceiling {
        Some(c) => actual_raw.max(floor).min(c),
        None => actual_raw.max(floor),
    };
    let tz = input.tz.as_ref();
    let algorithm_due_at =
        offset_study_day_start(input.base_now, input.day_start_hour, algorithm_days, tz)?;
    let actual_due_at =
        offset_study_day_start(input.base_now, input.day_start_hour, actual_days, tz)?;
    Ok(ThreeLayerInterval {
        separated: true,
        algorithm: AlgorithmIntervalLayer {
            algorithm_interval_days: input.algorithm_interval_days,
            algorithm_days,
            algorithm_due_at,
        },
        actual: ActualIntervalLayer {
            actual_days,
            actual_due_at,
        },
    })
}

pub fn algorithm_overdue_days(
    now_ms: i64,
    algorithm_due_at: i64,
    day_start_hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<i64> {
    Ok(study_day_interval(algorithm_due_at, now_ms, day_start_hour, tz)?.max(0))
}

pub fn relative_overdue_rate(
    now_ms: i64,
    algorithm_due_at: i64,
    algorithm_days: i64,
    day_start_hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<f64> {
    if algorithm_days <= 0 {
        return Ok(0.0);
    }
    let overdue = algorithm_overdue_days(now_ms, algorithm_due_at, day_start_hour, tz)?;
    Ok(overdue as f64 / algorithm_days as f64)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewIntervalStateInput {
    pub scheduled_days: Option<serde_json::Value>,
    pub final_interval_days: Option<serde_json::Value>,
    pub algorithm_interval_days: Option<serde_json::Value>,
    pub algorithm_rounded_days: Option<serde_json::Value>,
    pub algorithm_due_at: Option<serde_json::Value>,
    pub last_review_at: Option<serde_json::Value>,
}

fn finite_val(v: Option<&serde_json::Value>) -> Option<f64> {
    match v? {
        serde_json::Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<f64>().ok().filter(|x| x.is_finite())
            }
        }
        _ => None,
    }
}

fn positive(v: Option<f64>) -> Option<f64> {
    v.filter(|&x| x > 0.0)
}

pub fn review_state_interval(
    state: &ReviewIntervalStateInput,
    actual_due_at_ms: i64,
    day_start_hour: u32,
    maximum_days: Option<f64>,
    last_review_at_ms: Option<i64>,
    tz: Option<&TzSpec>,
) -> KnResult<Option<ThreeLayerInterval>> {
    let final_interval_days = finite_val(state.final_interval_days.as_ref());
    let explicit_alg_ivl = positive(finite_val(state.algorithm_interval_days.as_ref()));
    let explicit_alg_rounded = positive(finite_val(state.algorithm_rounded_days.as_ref()));
    let explicit_alg_due = state.algorithm_due_at.as_ref().and_then(parse_timestamp_ms);
    let scheduled_days = positive(finite_val(state.scheduled_days.as_ref()));
    let separated = explicit_alg_due.is_some()
        || explicit_alg_rounded.is_some()
        || explicit_alg_ivl.is_some()
        || final_interval_days.is_some();
    if !separated {
        return Ok(None);
    }
    let last_ms = state
        .last_review_at
        .as_ref()
        .and_then(parse_timestamp_ms)
        .or(last_review_at_ms);
    let max_days = maximum_days
        .filter(|v| v.is_finite())
        .map(|v| (js_round(v) as i64).max(1))
        .unwrap_or(36_500);
    let actual_days = if let Some(fd) = final_interval_days {
        (js_round(fd) as i64).max(1)
    } else if let Some(lm) = last_ms {
        study_day_interval(lm, actual_due_at_ms, day_start_hour, tz)?.max(1)
    } else {
        1
    };
    let algorithm_interval_days = explicit_alg_ivl
        .or(scheduled_days)
        .or_else(|| positive(final_interval_days))
        .unwrap_or(actual_days as f64);
    let algorithm_days = if let Some(er) = explicit_alg_rounded {
        (js_round(er) as i64).max(1)
    } else {
        round_algorithm_days(algorithm_interval_days, 1, Some(max_days), false)
    };
    let algorithm_due_at = if let Some(ed) = explicit_alg_due {
        ed
    } else if let Some(lm) = last_ms {
        offset_study_day_start(lm, day_start_hour, algorithm_days, tz)?
    } else {
        actual_due_at_ms
    };
    Ok(Some(ThreeLayerInterval {
        separated: true,
        algorithm: AlgorithmIntervalLayer {
            algorithm_interval_days,
            algorithm_days,
            algorithm_due_at,
        },
        actual: ActualIntervalLayer {
            actual_days,
            actual_due_at: actual_due_at_ms,
        },
    }))
}

pub fn resolve_reading_read_interval(
    now_ms: i64,
    day_start_hour: u32,
    algorithm_interval_ms: f64,
    tz: Option<&TzSpec>,
) -> KnResult<ThreeLayerInterval> {
    let interval_ms = if algorithm_interval_ms.is_finite() {
        algorithm_interval_ms.max(0.0)
    } else {
        0.0
    };
    let algorithm_interval_days = interval_ms / DAY_MS as f64;
    if interval_ms < DAY_MS as f64 {
        let due_at = now_ms + (interval_ms as i64);
        return Ok(ThreeLayerInterval {
            separated: true,
            algorithm: AlgorithmIntervalLayer {
                algorithm_interval_days,
                algorithm_days: 0,
                algorithm_due_at: due_at,
            },
            actual: ActualIntervalLayer {
                actual_days: 0,
                actual_due_at: due_at,
            },
        });
    }
    let rounded = (js_round(algorithm_interval_days) as i64).max(1);
    let due_at = offset_study_day_start(now_ms, day_start_hour, rounded, tz)?;
    Ok(ThreeLayerInterval {
        separated: true,
        algorithm: AlgorithmIntervalLayer {
            algorithm_interval_days,
            algorithm_days: rounded,
            algorithm_due_at: due_at,
        },
        actual: ActualIntervalLayer {
            actual_days: rounded,
            actual_due_at: due_at,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_three_layer_and_overdue() {
        let tz = TzSpec::Iana("Asia/Shanghai".to_string());
        let base = 1_778_443_200_000; // 2026-05-11 04:00:00+08:00
        let res = resolve_three_layer_interval(&ResolveThreeLayerInput {
            base_now: base,
            day_start_hour: 4,
            algorithm_interval_days: 5.4,
            actual_days: 7.0,
            minimum_days: Some(1),
            maximum_days: Some(36500),
            allow_zero_days: false,
            tz: Some(tz.clone()),
        })
        .ok();
        assert!(res.is_some());
        if let Some(layer) = res {
            assert_eq!(layer.algorithm.algorithm_days, 5);
            assert_eq!(layer.actual.actual_days, 7);
            let at_day_7 = layer.actual.actual_due_at;
            assert_eq!(
                algorithm_overdue_days(at_day_7, layer.algorithm.algorithm_due_at, 4, Some(&tz))
                    .ok(),
                Some(2)
            );
            let rate = relative_overdue_rate(
                at_day_7,
                layer.algorithm.algorithm_due_at,
                layer.algorithm.algorithm_days,
                4,
                Some(&tz),
            )
            .ok();
            assert_eq!(rate, Some(0.4));
        }
    }
}
