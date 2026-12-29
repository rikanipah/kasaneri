//! FSRS-6 学习步解析、短期学习步流转、学习步跨日判定、学习步随机抖动与模型抽日边界（跨端唯一实现）。
use kn_fsrs6::{fuzz_bounds, next_interval};
use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};

use crate::study_day::{next_day_start_ms, offset_study_day_start, TzSpec, DAY_MS};
use crate::study_interval::js_round;

/// 解析学习步字符串（如 "1m"、"10m"、"1.5h"、"2d"、"30s"）为毫秒。
pub fn step_text_to_ms(step: &str) -> i64 {
    let trimmed = step.trim();
    if trimmed.len() < 2 {
        return 0;
    }
    let unit = trimmed.as_bytes()[trimmed.len() - 1].to_ascii_lowercase();
    let mult: f64 = match unit {
        b's' => 1_000.0,
        b'm' => 60_000.0,
        b'h' => 3_600_000.0,
        b'd' => DAY_MS as f64,
        _ => return 0,
    };
    let num_part = trimmed[..trimmed.len() - 1].trim();
    if num_part.is_empty() || !num_part.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return 0;
    }
    match num_part.parse::<f64>() {
        Ok(v) if v.is_finite() => (v * mult) as i64,
        _ => 0,
    }
}

/// 首次「困难」步长：有第二步取前两步均值，否则取 min(1.5×第一步, 第一步+1天)，超一天按整天四舍五入。
pub fn hard_first_step_ms(steps: &[String]) -> i64 {
    let Some(first_str) = steps.first() else {
        return 0;
    };
    let first = step_text_to_ms(first_str);
    if first <= 0 {
        return 0;
    }
    let second = steps.get(1).map(|s| step_text_to_ms(s)).unwrap_or(0);
    let raw = if second > 0 {
        (first + second) / 2
    } else {
        ((first as f64 * 1.5).floor() as i64).min(first + DAY_MS)
    };
    if raw > DAY_MS {
        (js_round(raw as f64 / DAY_MS as f64) as i64) * DAY_MS
    } else {
        raw
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveLearningStepInput {
    pub node_id: String,
    pub state_before: i32,
    pub step_before: i32,
    pub rating: u8,
    pub raw_next_stage: i32,
    pub raw_next_step: i32,
    pub raw_due_at_ms: i64,
    pub raw_reps: i64,
    pub now_ms: i64,
    pub day_start_hour: u32,
    pub enable_short_term: bool,
    #[serde(default)]
    pub repeat_mode: bool,
    #[serde(default)]
    pub learning_step_fuzz: bool,
    #[serde(default)]
    pub learning_steps: Vec<String>,
    #[serde(default)]
    pub relearning_steps: Vec<String>,
    pub tz: Option<TzSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveLearningStepOutcome {
    pub next_stage: i32,
    pub next_learning_step: i32,
    pub due_at_ms: i64,
    pub day_learning: u8,
    pub repeat_finished: bool,
}

fn fnv1a_learning_fuzz(node_id: &str, reps: i64, base_ms: i64) -> i64 {
    let seed = format!("{node_id}{reps}");
    let mut hash: u32 = 2_166_136_261;
    for unit in seed.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(16_777_619);
    }
    let cap = (base_ms as f64 * 0.25).min(300_000.0);
    ((f64::from(hash) / 4_294_967_296.0) * cap).floor() as i64
}

/// 计算学习/重学步流转、跨日学习中判定与学习步确定性随机抖动（对齐 fsrs-adapter.ts）。
pub fn resolve_learning_step(
    input: &ResolveLearningStepInput,
) -> KnResult<ResolveLearningStepOutcome> {
    let mut next_stage = match input.raw_next_stage {
        1..=3 => input.raw_next_stage,
        _ => 0,
    };
    let mut next_learning_step = input.raw_next_step.max(0);
    let mut due_at_ms = input.raw_due_at_ms;
    let mut repeat_finished = input.repeat_mode;

    if input.enable_short_term {
        let is_relearn = input.state_before == 2 || input.state_before == 3;
        let steps = if is_relearn {
            &input.relearning_steps
        } else {
            &input.learning_steps
        };
        let target_stage = if is_relearn { 3 } else { 1 };
        if !steps.is_empty() && input.rating != 4 {
            let mut next_step: i32 = -1;
            let mut step_ms: i64 = 0;
            if input.rating == 1 {
                next_step = 0;
                step_ms = step_text_to_ms(&steps[0]);
            } else if input.rating == 2
                && (input.state_before == 0 || input.state_before == 1 || input.state_before == 3)
            {
                let max_idx = (steps.len() as i32) - 1;
                next_step = if input.state_before == 0 {
                    0
                } else {
                    input.step_before.clamp(0, max_idx)
                };
                step_ms = if next_step == 0 {
                    hard_first_step_ms(steps)
                } else {
                    step_text_to_ms(&steps[next_step as usize])
                };
            } else if input.rating == 3
                && (input.state_before == 0 || input.state_before == 1 || input.state_before == 3)
            {
                let next_idx = if input.state_before == 0 {
                    1
                } else {
                    input.step_before + 1
                };
                if next_idx >= 0 && (next_idx as usize) < steps.len() {
                    next_step = next_idx;
                    step_ms = step_text_to_ms(&steps[next_idx as usize]);
                }
            }
            if step_ms > 0 && next_step >= 0 {
                repeat_finished = false;
                if next_stage == 2 || input.repeat_mode {
                    next_stage = target_stage;
                    next_learning_step = next_step;
                }
                due_at_ms = input.now_ms + step_ms;
            }
        }
    }

    if repeat_finished {
        return Ok(ResolveLearningStepOutcome {
            next_stage,
            next_learning_step,
            due_at_ms,
            day_learning: 0,
            repeat_finished: true,
        });
    }

    let mut day_learning: u8 = 0;
    if next_stage == 1 || next_stage == 3 {
        let tz = input.tz.as_ref();
        let next_day_at = next_day_start_ms(input.now_ms, input.day_start_hour, tz)?;
        let base_ms = (due_at_ms - input.now_ms).max(0);
        let ms_until_rollover = (next_day_at - input.now_ms).max(0);
        if base_ms >= ms_until_rollover {
            day_learning = 1;
            let days = (base_ms - ms_until_rollover) / DAY_MS + 1;
            due_at_ms = offset_study_day_start(input.now_ms, input.day_start_hour, days, tz)?;
        } else if input.learning_step_fuzz && base_ms > 0 {
            let fuzz_ms = fnv1a_learning_fuzz(&input.node_id, input.raw_reps, base_ms);
            due_at_ms = (next_day_at - 1_000).min(input.now_ms + base_ms + fuzz_ms);
        }
    }

    Ok(ResolveLearningStepOutcome {
        next_stage,
        next_learning_step,
        due_at_ms,
        day_learning,
        repeat_finished: false,
    })
}

/// 主动改期保留原有边界：FSRS-6 引擎取整日与模型不一致或 fuzz 窗口触及边界时沿用原值。
pub fn review_draw_interval(
    days: f64,
    stability: f64,
    w20: f64,
    desired_retention: f64,
    minimum: i64,
    maximum: i64,
) -> f64 {
    if !(w20 > 0.0 && desired_retention > 0.0 && desired_retention < 1.0 && stability > 0.0) {
        return days;
    }
    let Ok(raw_f32) = next_interval(stability as f32, desired_retention as f32, w20 as f32) else {
        return days;
    };
    let raw = f64::from(raw_f32);
    if !raw.is_finite() || raw < 2.5 || js_round(raw) != days {
        return days;
    }
    for interval in [raw, days] {
        let b = fuzz_bounds(interval);
        if b.lower <= minimum || b.upper >= maximum {
            return days;
        }
    }
    raw
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_steps_and_hard_first_step() {
        assert_eq!(step_text_to_ms("1m"), 60_000);
        assert_eq!(step_text_to_ms("10m"), 600_000);
        assert_eq!(step_text_to_ms("1.5h"), 5_400_000);
        assert_eq!(step_text_to_ms("2d"), 2 * DAY_MS);
        assert_eq!(
            hard_first_step_ms(&["1m".to_string(), "10m".to_string()]),
            330_000
        );
        assert_eq!(hard_first_step_ms(&["10m".to_string()]), 900_000);
    }
}
