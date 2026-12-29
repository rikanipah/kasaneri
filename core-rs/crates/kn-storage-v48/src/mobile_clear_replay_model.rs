use super::*;
pub(super) fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// JS `new Date(value)` 的时间戳（仅支持数字与 RFC3339 字符串）。
pub(super) fn date_ms(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n
            .as_f64()
            .filter(|x| x.is_finite())
            .map(|x| x.trunc() as i64),
        Value::String(_) => parse_timestamp_ms(v),
        _ => None,
    }
}

#[derive(Clone)]
pub(super) enum CardId {
    Text(String),
    Num(f64),
}

impl CardId {
    pub(super) fn to_json(&self) -> String {
        match self {
            CardId::Text(s) => js_string(s),
            CardId::Num(n) => js_number(*n),
        }
    }
}

#[derive(Clone)]
pub(super) struct Card {
    pub(super) card_id: CardId,
    pub(super) state: i64,
    pub(super) schedule_status: String,
    pub(super) stability: f64,
    pub(super) difficulty: f64,
    pub(super) reps: i64,
    pub(super) lapses: i64,
    pub(super) scheduled_days: f64,
    pub(super) due_at: i64,
    pub(super) last_review_at: Option<i64>,
    pub(super) learning_step: i64,
}

pub(super) fn known_algorithm(value: &str) -> bool {
    value == "ts-fsrs/6.0.0:FSRS-6" || value == "ts-fsrs/6.0.0:FSRS-7"
}

/// 对齐桌面 `parseReviewCardState` 与 ts-fsrs 卡片模式校验。
pub(super) fn parse_card(sched: &Scheduler, state_json: &str) -> KnResult<Card> {
    if !known_algorithm(&sched.algorithm_version) {
        return Err(invalid());
    }
    let value: Value = serde_json::from_str(state_json).map_err(|_| invalid())?;
    if !value.is_object() {
        return Err(invalid());
    }
    let card_id = match value.get("cardId") {
        None | Some(Value::Null) => CardId::Num(0.0),
        Some(Value::String(s)) if !s.is_empty() => CardId::Text(s.clone()),
        Some(Value::Number(n)) => {
            CardId::Num(n.as_f64().filter(|x| x.is_finite()).ok_or_else(invalid)?)
        }
        _ => return Err(invalid()),
    };
    let state = value
        .get("state")
        .and_then(safe_int)
        .filter(|s| (0..=3).contains(s))
        .ok_or_else(invalid)?;
    let schedule_status = match value.get("scheduleStatus") {
        None | Some(Value::Null) => "new".to_owned(),
        Some(Value::String(s)) if s == "new" || s == "learning" || s == "review" => s.clone(),
        _ => return Err(invalid()),
    };
    let stability = match value.get("stability") {
        None | Some(Value::Null) => 0.0,
        Some(v) => v.as_f64().filter(|x| x.is_finite()).ok_or_else(invalid)?,
    };
    let difficulty = match value.get("difficulty") {
        None | Some(Value::Null) => 0.0,
        Some(v) => v.as_f64().filter(|x| x.is_finite()).ok_or_else(invalid)?,
    };
    let reps = match value.get("reps") {
        None | Some(Value::Null) => 0,
        Some(v) => safe_int(v).filter(|n| *n >= 0).ok_or_else(invalid)?,
    };
    let lapses = match value.get("lapses") {
        None | Some(Value::Null) => 0,
        Some(v) => safe_int(v).filter(|n| *n >= 0).ok_or_else(invalid)?,
    };
    let scheduled_days = match value.get("scheduledDays") {
        None | Some(Value::Null) => 0.0,
        Some(v) => v
            .as_f64()
            .filter(|x| x.is_finite() && *x >= 0.0)
            .ok_or_else(invalid)?,
    };
    let due_at = match value.get("dueAt") {
        None => return Err(invalid()),
        Some(Value::Null) => 0,
        Some(v) => date_ms(v).ok_or_else(invalid)?,
    };
    let last_review_at = match value.get("lastReviewAt") {
        Some(v) if js_truthy(v) => Some(date_ms(v).ok_or_else(invalid)?),
        _ => None,
    };
    let learning_step = match value.get("learningStep") {
        None | Some(Value::Null) => 0,
        Some(v) => safe_int(v).filter(|n| *n >= 0).ok_or_else(invalid)?,
    };
    Ok(Card {
        card_id,
        state,
        schedule_status,
        stability,
        difficulty,
        reps,
        lapses,
        scheduled_days,
        due_at,
        last_review_at,
        learning_step,
    })
}

pub(super) fn model_step(
    sched: &Scheduler,
    memory: Fsrs6MemoryState,
    elapsed_days: f32,
    rating: u8,
    retrievability: f32,
) -> KnResult<Fsrs6MemoryState> {
    let weights = sched.weights.to_vec();
    if memory.stability == 0.0 && memory.difficulty == 0.0 {
        return kn_fsrs6::step(&Fsrs6StepInput {
            weights,
            memory: None,
            elapsed_days,
            rating,
            enable_short_term: sched.enable_short_term,
            retrievability: None,
        });
    }
    if memory.difficulty < D_MIN || memory.stability < S_MIN {
        return Err(invalid());
    }
    kn_fsrs6::step(&Fsrs6StepInput {
        weights,
        memory: Some(memory),
        elapsed_days,
        rating,
        enable_short_term: sched.enable_short_term,
        retrievability: if retrievability.is_finite() {
            Some(retrievability)
        } else {
            None
        },
    })
}

/// 对齐 `wrapFsrs6Scheduler.model.nextInterval`：单精度模型间隔取整且至少 1 天。
pub(super) fn model_next_interval(
    sched: &Scheduler,
    stability: f32,
    desired_retention: f64,
) -> KnResult<f64> {
    let raw = next_interval(stability, desired_retention as f32, sched.weights[20])?;
    Ok(js_round(f64::from(raw)).max(1.0))
}

/// 对齐 `modelDrawDays`：用于抽日下限估计的未取整模型间隔。
pub(super) fn model_draw_days(sched: &Scheduler, stability: f64) -> Option<f64> {
    let w20 = sched.weights[20];
    let retention = sched.desired_retention;
    if !(w20 > 0.0 && retention > 0.0 && retention < 1.0) {
        return None;
    }
    let raw = next_interval(stability as f32, retention as f32, w20).ok()?;
    let value = f64::from(raw);
    if value.is_finite() && value > 0.0 {
        Some(value)
    } else {
        None
    }
}
