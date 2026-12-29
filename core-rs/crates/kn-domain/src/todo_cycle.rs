//! 待办连续评价的按期增长、精确进度与优先度换档（跨端唯一实现）。
use kn_kernel::{KnError, KnResult};
use serde::{Deserialize, Serialize};

use crate::study_day::{offset_study_day_start, study_day_interval, TzSpec};
use crate::study_interval::js_round;

const JS_MAX_DATE_MS: i64 = 8_640_000_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TodoAction {
    Read,
    Later,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoOrigin {
    pub read: f64,
    pub later: f64,
    pub sort: i64,
    pub paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoCycle {
    pub action: TodoAction,
    pub count: i64,
    pub at: i64,
    pub due: i64,
    pub priority: usize,
    pub days: Vec<f64>,
    pub progress: f64,
    pub anchor: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoEvaluation {
    pub version: u8,
    pub origin: TodoOrigin,
    pub baseline: Option<TodoCycle>,
    pub result: TodoCycle,
}

pub fn pending_days(value: Option<f64>) -> i64 {
    match value {
        Some(v) if v.is_finite() && v.fract() == 0.0 && (1.0..=3650.0).contains(&v) => v as i64,
        _ => 1,
    }
}

pub fn todo_origin(
    reading_initial_days: f64,
    reading_later_days: f64,
    new_card_sort_base_days: f64,
    reading_pending_days: Option<f64>,
    paused: bool,
) -> TodoOrigin {
    let pending = pending_days(reading_pending_days);
    TodoOrigin {
        read: reading_initial_days.max(1.0),
        later: reading_later_days.max(1.0),
        sort: (js_round(new_card_sort_base_days) as i64).max(1),
        paused,
        pending: if pending == 1 { None } else { Some(pending) },
    }
}

struct FactorValues {
    read: f64,
    cap: f64,
    hazard: f64,
}

fn factor(priority: usize, count: i64) -> FactorValues {
    let x = (count - 1) as f64;
    let u = 1.0 - (priority as f64) / 10.0;
    let c = 2.0_f64.powf(2.0 * u);
    FactorValues {
        read: 1.0 + 0.85 * x + 0.0175 * x.powf(2.6) + (0.025 * u + 0.01 * u * u) * x.powi(3),
        cap: 1.0 + c,
        hazard: (0.36 * x.powf(1.16)) / c.powf(0.8),
    }
}

fn round_days(value: f64, scale: f64) -> i64 {
    js_round(value + 8.0 * f64::EPSILON * scale.max(1.0)) as i64
}

fn full_days(cycle: &TodoCycle, priority: usize) -> KnResult<i64> {
    let v = cycle
        .days
        .get(priority)
        .copied()
        .ok_or_else(|| KnError::InvalidInput(format!("优先度越界：{priority}")))?;
    Ok(round_days(v, v).max(1))
}

fn progress_at(cycle: &TodoCycle, now_ms: i64, hour: u32, tz: Option<&TzSpec>) -> KnResult<f64> {
    if now_ms >= cycle.due {
        return Ok(1.0);
    }
    let elapsed = study_day_interval(cycle.anchor, now_ms, hour, tz)? as f64;
    let total = full_days(cycle, cycle.priority)? as f64;
    Ok((cycle.progress + elapsed / total).clamp(0.0, 1.0))
}

pub fn validate_todo_cycle(cycle: &TodoCycle) -> bool {
    cycle.count > 0
        && cycle.priority <= 10
        && cycle.progress.is_finite()
        && (0.0..=1.0).contains(&cycle.progress)
        && cycle.days.len() == 11
        && cycle.days.iter().all(|v| v.is_finite() && *v > 0.0)
}

/// 调优先度仅改变尚未到期的剩余部分，保留小数进度不反推已取整日期。
pub fn retime_todo(
    cycle: &TodoCycle,
    priority: usize,
    now_ms: i64,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<TodoCycle> {
    if priority > 10 {
        return Err(KnError::InvalidInput(format!("优先度越界：{priority}")));
    }
    if cycle.priority == priority || now_ms >= cycle.due {
        return Ok(cycle.clone());
    }
    let progress = progress_at(cycle, now_ms, hour, tz)?;
    let duration = full_days(cycle, priority)? as f64;
    let rem = round_days((1.0 - progress) * duration, duration);
    let due = offset_study_day_start(now_ms, hour, rem, tz)?;
    let mut next = cycle.clone();
    next.anchor = now_ms;
    next.progress = progress;
    next.priority = priority;
    next.due = due;
    Ok(next)
}

/// 每个档位沿用相同提前比例与已发生逾期天数，换档无需重写旧事件。
pub fn evaluate_todo(
    origin: &TodoOrigin,
    previous: Option<&TodoEvaluation>,
    action: TodoAction,
    priority: usize,
    now_ms: i64,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<TodoEvaluation> {
    if priority > 10 {
        return Err(KnError::InvalidInput(format!("优先度越界：{priority}")));
    }
    let baseline: Option<TodoCycle> = match previous {
        Some(prev) if study_day_interval(prev.result.at, now_ms, hour, tz)? == 0 => {
            prev.baseline.clone()
        }
        Some(prev) => Some(prev.result.clone()),
        None => None,
    };
    let prior = baseline.as_ref().filter(|b| b.action == action);
    let count = prior.map(|p| p.count + 1).unwrap_or(1);
    let progress = match prior {
        Some(p) => progress_at(p, now_ms, hour, tz)?,
        None => 1.0,
    };
    let overdue = match prior {
        Some(p) => study_day_interval(p.due, now_ms, hour, tz)?.max(0) as f64,
        None => 0.0,
    };

    let mut days = Vec::with_capacity(11);
    for p in 0..11 {
        let val = match prior {
            None => match action {
                TodoAction::Read => origin.read,
                TodoAction::Later => origin.later,
            },
            Some(prev_cycle) => {
                let a = factor(p, count - 1);
                let b = factor(p, count);
                let last =
                    prev_cycle.days.get(p).copied().ok_or_else(|| {
                        KnError::InvalidInput("待办周期缺少 11 档间隔".to_string())
                    })?;
                let limit = origin.later * b.cap;
                let normal = match action {
                    TodoAction::Read => {
                        let base = if overdue != 0.0 {
                            (full_days(prev_cycle, p)? as f64) + overdue
                        } else {
                            last
                        };
                        (base * b.read) / a.read
                    }
                    TodoAction::Later => limit - (limit - last) * (a.hazard - b.hazard).exp(),
                };
                normal * progress
            }
        };
        days.push(val);
    }

    let chosen_days = days
        .get(priority)
        .copied()
        .ok_or_else(|| KnError::InvalidInput(format!("优先度越界：{priority}")))?;
    let step_days = round_days(chosen_days, chosen_days).max(1);
    let due = offset_study_day_start(now_ms, hour, step_days, tz)
        .map_err(|_| KnError::InvalidInput("Invalid study date".to_string()))?;
    if !(-JS_MAX_DATE_MS..=JS_MAX_DATE_MS).contains(&due) {
        return Err(KnError::InvalidInput("Invalid study date".to_string()));
    }

    Ok(TodoEvaluation {
        version: 1,
        origin: origin.clone(),
        baseline,
        result: TodoCycle {
            action,
            count,
            at: now_ms,
            due,
            priority,
            days,
            progress: 0.0,
            anchor: now_ms,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluate_and_retime_progression() {
        let tz = TzSpec::Iana("Asia/Shanghai".to_string());
        let origin = todo_origin(1.0, 1.0, 1.0, Some(1.0), false);
        let day0 = 1_778_443_200_000_i64; // 2026-05-11 04:00+08
        let e1 = evaluate_todo(&origin, None, TodoAction::Read, 5, day0, 4, Some(&tz)).ok();
        assert!(e1.is_some());
        if let Some(eval1) = e1 {
            assert_eq!(eval1.result.count, 1);
            assert_eq!(eval1.result.days.len(), 11);
            assert!(validate_todo_cycle(&eval1.result));
            let day1 = eval1.result.due;
            let e2 = evaluate_todo(
                &origin,
                Some(&eval1),
                TodoAction::Read,
                5,
                day1,
                4,
                Some(&tz),
            )
            .ok();
            assert!(e2.is_some());
            if let Some(eval2) = e2 {
                assert_eq!(eval2.result.count, 2);
                assert!(eval2.result.days[5] > eval1.result.days[5]);
                let retimed = retime_todo(&eval2.result, 10, day1, 4, Some(&tz)).ok();
                assert!(retimed.is_some());
                if let Some(r) = retimed {
                    assert_eq!(r.priority, 10);
                    assert!(r.due <= eval2.result.due);
                }
            }
        }
    }
}
