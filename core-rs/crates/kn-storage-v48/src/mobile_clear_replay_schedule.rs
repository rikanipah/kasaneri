use super::*;
pub(super) struct Revlog<'a> {
    pub(super) card: &'a Card,
    pub(super) rating: u8,
    pub(super) now: i64,
}

impl Revlog<'_> {
    pub(super) fn to_json(&self) -> String {
        let card = self.card;
        let mut out = String::from("{\"stability\":");
        out.push_str(&js_number(card.stability));
        out.push_str(",\"difficulty\":");
        out.push_str(&js_number(card.difficulty));
        out.push_str(",\"dueAt\":");
        out.push_str(&js_string(&format_iso_utc(card.due_at)));
        out.push_str(",\"lastReviewAt\":");
        match card.last_review_at {
            Some(ms) => out.push_str(&js_string(&format_iso_utc(ms))),
            None => out.push_str("null"),
        }
        out.push_str(",\"reviewTime\":");
        out.push_str(&js_string(&format_iso_utc(self.now)));
        out.push_str(",\"scheduleStatus\":");
        out.push_str(&js_string(&card.schedule_status));
        out.push_str(",\"rating\":");
        out.push_str(&self.rating.to_string());
        out.push_str(",\"state\":");
        out.push_str(&card.state.to_string());
        out.push_str(",\"cardId\":");
        out.push_str(&card.card_id.to_json());
        out.push_str(",\"scheduledDays\":");
        out.push_str(&js_number(card.scheduled_days));
        out.push_str(",\"learningStep\":");
        out.push_str(&card.learning_step.to_string());
        out.push('}');
        out
    }
}

pub(super) struct RawReview {
    pub(super) stability: f64,
    pub(super) difficulty: f64,
    pub(super) due_at: i64,
    pub(super) last_review_at: i64,
    pub(super) state: i64,
    pub(super) schedule_status: String,
    pub(super) card_id: CardId,
    pub(super) reps: i64,
    pub(super) lapses: i64,
    pub(super) scheduled_days: f64,
    pub(super) learning_step: i64,
    pub(super) revlog: String,
}

/// 对齐 ts-fsrs `scheduler.review`（FSRS-6 默认中间件链 + 桌面单精度包装）。
pub(super) fn run_review(
    sched: &Scheduler,
    card: &Card,
    grade: u8,
    now: i64,
) -> KnResult<RawReview> {
    let elapsed_days: f64 = if card.state == 0 {
        0.0
    } else {
        let from = card.last_review_at.unwrap_or(card.due_at);
        study_day_interval(from, now, sched.day_start_hour, sched.tz.as_ref())?.max(0) as f64
    };
    let memory = Fsrs6MemoryState {
        stability: card.stability as f32,
        difficulty: card.difficulty as f32,
    };
    let elapsed_f32 = elapsed_days as f32;
    let retrievability = forgetting_curve(memory.stability, elapsed_f32, sched.weights[20]);
    let resolved = if sched.enable_short_term {
        Some(resolve_steps(sched, card)?)
    } else {
        None
    };
    let next_memory = model_step(sched, memory, elapsed_f32, grade, retrievability)?;
    let interval_for = |candidate_grade: u8| -> KnResult<f64> {
        let candidate_memory = if candidate_grade == grade {
            next_memory
        } else {
            model_step(sched, memory, elapsed_f32, candidate_grade, retrievability)?
        };
        let raw = model_next_interval(sched, candidate_memory.stability, sched.desired_retention)?;
        Ok(learning_step_interval(
            resolved.as_ref(),
            candidate_grade,
            raw,
        ))
    };
    let mut scheduled_days = interval_for(grade)?;
    let maximum_interval = sched.maximum_interval;
    let candidates: Vec<f64> = match grade {
        1 => vec![scheduled_days],
        2 => vec![interval_for(1)?, scheduled_days],
        3 => vec![interval_for(1)?, interval_for(2)?, scheduled_days],
        _ => vec![
            interval_for(1)?,
            interval_for(2)?,
            interval_for(3)?,
            scheduled_days,
        ],
    };
    scheduled_days = calculate_schedule_day(&candidates, maximum_interval).min(maximum_interval);
    if let Some(resolved) = &resolved {
        if let Some(&step_interval) = resolved.step_intervals.get(&grade) {
            scheduled_days = step_interval;
        }
    }
    let step_info = resolved.as_ref().and_then(|resolved| {
        if resolved.step_intervals.contains_key(&grade) {
            resolved.steps.get(&grade).copied()
        } else {
            None
        }
    });
    let mut state = 2i64;
    let mut schedule_status = "review".to_owned();
    let mut learning_step = 0i64;
    if scheduled_days < 1.0 {
        state = match card.state {
            0 => 1,
            2 => 3,
            other => other,
        };
        schedule_status = "learning".to_owned();
        if let Some(step) = step_info {
            learning_step = step.next_step.max(0);
        }
    }
    let stored_scheduled_days = scheduled_days.max(0.0).floor();
    let reps = card.reps + 1;
    let lapses = if grade == 1 && card.state == 2 {
        card.lapses + 1
    } else {
        card.lapses
    };
    let due_at = (now as f64 + scheduled_days * DAY_MS_F).trunc() as i64;
    let revlog = Revlog {
        card,
        rating: grade,
        now,
    }
    .to_json();
    Ok(RawReview {
        stability: f64::from(next_memory.stability),
        difficulty: f64::from(next_memory.difficulty),
        due_at,
        last_review_at: now,
        state,
        schedule_status,
        card_id: card.card_id.clone(),
        reps,
        lapses,
        scheduled_days: stored_scheduled_days,
        learning_step,
        revlog,
    })
}

pub(super) fn scheduled_interval_days_for_card(sched: &Scheduler, card: &Card) -> KnResult<f64> {
    let state = ScheduledIntervalState {
        final_interval_days: None,
        scheduled_days: Some(card.scheduled_days),
        state: Some(card.state as i32),
        day_learning: None,
        last_review_at: card.last_review_at.map(|ms| json!(ms)),
        due_at: Some(json!(card.due_at)),
    };
    scheduled_interval_days(&state, card.due_at, sched.day_start_hour, sched.tz.as_ref())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn serialize_state(
    card_id: &CardId,
    raw: &RawReview,
    next_stage: i64,
    next_learning_step: i64,
    due_at_ms: i64,
    day_learning: i64,
    final_interval_days: f64,
    stability: f64,
    difficulty: f64,
    algorithm: Option<(f64, i64, i64)>,
) -> String {
    let mut out = String::from("{\"stability\":");
    out.push_str(&js_number(stability));
    out.push_str(",\"difficulty\":");
    out.push_str(&js_number(difficulty));
    out.push_str(",\"dueAt\":");
    out.push_str(&js_string(&format_iso_utc(due_at_ms)));
    out.push_str(",\"lastReviewAt\":");
    out.push_str(&js_string(&format_iso_utc(raw.last_review_at)));
    out.push_str(",\"state\":");
    out.push_str(&next_stage.to_string());
    out.push_str(",\"scheduleStatus\":");
    out.push_str(&js_string(&raw.schedule_status));
    out.push_str(",\"cardId\":");
    out.push_str(&card_id.to_json());
    out.push_str(",\"reps\":");
    out.push_str(&raw.reps.to_string());
    out.push_str(",\"lapses\":");
    out.push_str(&raw.lapses.to_string());
    out.push_str(",\"scheduledDays\":");
    out.push_str(&js_number(raw.scheduled_days));
    out.push_str(",\"learningStep\":");
    out.push_str(&next_learning_step.to_string());
    out.push_str(",\"finalIntervalDays\":");
    out.push_str(&js_number(final_interval_days));
    out.push_str(",\"dayLearning\":");
    out.push_str(&day_learning.to_string());
    if let Some((algorithm_interval_days, algorithm_days, algorithm_due_at)) = algorithm {
        out.push_str(",\"algorithmIntervalDays\":");
        out.push_str(&js_number(algorithm_interval_days));
        out.push_str(",\"algorithmRoundedDays\":");
        out.push_str(&algorithm_days.to_string());
        out.push_str(",\"algorithmDueAt\":");
        out.push_str(&js_string(&format_iso_utc(algorithm_due_at)));
    }
    out.push('}');
    out
}
