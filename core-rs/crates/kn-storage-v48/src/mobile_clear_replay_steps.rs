use super::*;
#[derive(Clone, Copy)]
pub(super) struct StepInfo {
    pub(super) scheduled_minutes: f64,
    pub(super) next_step: i64,
}

pub(super) struct Resolved {
    pub(super) steps: HashMap<u8, StepInfo>,
    pub(super) has_steps: bool,
    pub(super) step_intervals: HashMap<u8, f64>,
}

pub(super) fn valid_step_number(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut digits = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if digits > 0 {
        if i < bytes.len() && bytes[i] == b'.' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
        }
    } else if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    } else {
        return false;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    i == bytes.len()
}

/// 对齐 ts-fsrs `ConvertStepUnitToMinutes`（仅 m/h/d，秒步长会被调度器拒绝）。
pub(super) fn convert_step(step: &str) -> KnResult<f64> {
    if step.len() < 2 || !step.is_ascii() {
        return Err(invalid());
    }
    let unit = &step[step.len() - 1..];
    let num = &step[..step.len() - 1];
    if !valid_step_number(num) {
        return Err(invalid());
    }
    let value: f64 = num.parse().map_err(|_| invalid())?;
    if !value.is_finite() {
        return Err(invalid());
    }
    let minutes = match unit {
        "m" => value,
        "h" => value * 60.0,
        "d" => value * 1440.0,
        _ => return Err(invalid()),
    };
    if !minutes.is_finite() || !(minutes * 60.0).is_finite() {
        return Err(invalid());
    }
    Ok(minutes)
}

pub(super) fn calculate_learning_steps(
    sched: &Scheduler,
    state: i64,
    learning_step: i64,
) -> KnResult<HashMap<u8, StepInfo>> {
    let steps = if state == 3 || state == 2 {
        &sched.relearning_steps
    } else {
        &sched.learning_steps
    };
    let len = steps.len() as i64;
    let mut result = HashMap::new();
    if len == 0 || learning_step >= len {
        return Ok(result);
    }
    let unit = &steps[learning_step.max(0) as usize];
    if state == 2 {
        result.insert(
            1u8,
            StepInfo {
                scheduled_minutes: convert_step(unit)?,
                next_step: 0,
            },
        );
        return Ok(result);
    }
    let first = convert_step(&steps[0])?;
    let second = if len > 1 {
        Some(convert_step(&steps[1])?)
    } else {
        None
    };
    let hard = match second {
        None => first * 1.5,
        Some(s) => (first + s) / 2.0,
    };
    result.insert(
        1u8,
        StepInfo {
            scheduled_minutes: first,
            next_step: 0,
        },
    );
    result.insert(
        2u8,
        StepInfo {
            scheduled_minutes: hard,
            next_step: learning_step,
        },
    );
    if let Some(next_unit) = steps.get((learning_step + 1) as usize) {
        let next_minutes = match (learning_step, second) {
            (0, Some(s)) => s,
            _ => convert_step(next_unit)?,
        };
        if next_minutes > 0.0 {
            result.insert(
                3u8,
                StepInfo {
                    scheduled_minutes: next_minutes,
                    next_step: learning_step + 1,
                },
            );
        }
    }
    Ok(result)
}

pub(super) fn resolve_steps(sched: &Scheduler, card: &Card) -> KnResult<Resolved> {
    let step_list = if card.state == 3 || card.state == 2 {
        &sched.relearning_steps
    } else {
        &sched.learning_steps
    };
    let steps = calculate_learning_steps(sched, card.state, card.learning_step)?;
    let mut step_intervals = HashMap::new();
    for grade in [1u8, 2, 3, 4] {
        if let Some(step) = steps.get(&grade) {
            let minutes = js_round(step.scheduled_minutes.max(0.0) * 60.0) / 60.0;
            if minutes > 0.0 {
                step_intervals.insert(grade, minutes / 1440.0);
            }
        }
    }
    Ok(Resolved {
        steps,
        has_steps: !step_list.is_empty(),
        step_intervals,
    })
}

/// 对齐 `getLearningStepInterval`（allowModelOverride=false，graduatingInterval=1）。
pub(super) fn learning_step_interval(resolved: Option<&Resolved>, grade: u8, model: f64) -> f64 {
    let Some(resolved) = resolved else {
        return model;
    };
    match resolved.step_intervals.get(&grade) {
        Some(&interval) => interval,
        None => {
            if grade == 1 {
                model
            } else if resolved.has_steps {
                model.max(1.0)
            } else {
                model
            }
        }
    }
}

pub(super) fn calculate_schedule_day(candidates: &[f64], maximum_interval: f64) -> f64 {
    let mut scheduled_day: Option<f64> = None;
    let mut sub_day = candidates[0];
    let to_seconds = |days: f64| js_round(days * 86400.0);
    for (index, &interval) in candidates.iter().enumerate() {
        if interval >= 1.0 {
            scheduled_day = Some(match scheduled_day {
                None => interval.min(maximum_interval),
                Some(previous) => interval.max(previous + 1.0).min(maximum_interval),
            });
        } else if scheduled_day.is_none() && index > 0 {
            let raised = interval.max(sub_day);
            sub_day = if sub_day > 0.0
                && to_seconds(interval) >= to_seconds(candidates[index - 1])
                && to_seconds(raised) == to_seconds(sub_day)
            {
                sub_day + 1.0 / 86400.0
            } else {
                raised
            };
        }
    }
    scheduled_day.unwrap_or(sub_day)
}
