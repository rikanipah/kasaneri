//! 清除裁决重放的纯 FSRS-6 单档计算（对齐桌面 `fsrs-adapter.ts` 与 ts-fsrs 6.0.0 默认调度器）。
//! 仅复用共享核心 kn-fsrs6 / kn-domain，不触库；由 `mobile_clear_replay.rs` 以 path 引入。
use super::{format_iso_utc, invalid, js_number, js_string, safe_int};
use kn_domain::load_balance::default_review_interval_days;
use kn_domain::review_steps::{resolve_learning_step, ResolveLearningStepInput};
use kn_domain::study_day::{
    parse_timestamp_ms, scheduled_interval_days, study_day_interval, ScheduledIntervalState, TzSpec,
};
use kn_domain::study_interval::{js_round, resolve_three_layer_interval, ResolveThreeLayerInput};
use kn_fsrs6::{
    forgetting_curve, minimum_review_fuzz_interval, next_interval, quantize_difficulty,
    quantize_stability,
};
use kn_kernel::{Fsrs6MemoryState, Fsrs6StepInput, KnResult, FSRS6_DEFAULT_WEIGHTS};
use serde_json::{json, Value};
use std::collections::HashMap;

const DAY_MS_F: f64 = 86_400_000.0;
const S_MIN: f32 = 0.001;
const D_MIN: f32 = 1.0;

/// 重放期间固定的调度器配置（对应桌面 `DeckSchedulerPool.createScheduler` + `wrapFsrs6Scheduler`）。
pub(super) struct Scheduler {
    pub weights: [f32; 21],
    pub desired_retention: f64,
    pub maximum_interval: f64,
    pub enable_short_term: bool,
    pub learning_steps: Vec<String>,
    pub relearning_steps: Vec<String>,
    pub day_start_hour: u32,
    pub review_fuzz: bool,
    pub load_balance: bool,
    pub learning_step_fuzz: bool,
    pub tz: Option<TzSpec>,
    pub algorithm_version: String,
}

pub(super) struct GradeResult {
    pub serialized_state: String,
    pub next_stage: i64,
    pub due_at_ms: i64,
    pub day_learning: i64,
    pub learning_step: i64,
    pub revlog: String,
}

struct Outcome {
    serialized_state: String,
    next_stage: i64,
    due_at_ms: i64,
    day_learning: i64,
    learning_step: i64,
    final_interval_days: f64,
    reps: i64,
}

struct Internal {
    outcome: Outcome,
    raw_stability: f64,
    revlog: String,
}

fn to_fixed8(value: f64) -> f64 {
    (value * 1e8).round() / 1e8
}

/// 对齐 ts-fsrs `migrateFSRS6Parameters`：空权重取默认值，17/19 维旧权重升级为 21 维。
pub(super) fn migrate_weights(raw: &[f64]) -> KnResult<Vec<f64>> {
    if raw.is_empty() {
        return Ok(FSRS6_DEFAULT_WEIGHTS
            .iter()
            .map(|v| f64::from(*v))
            .collect());
    }
    match raw.len() {
        21 => Ok(raw.to_vec()),
        19 => {
            let mut weights = raw.to_vec();
            weights.push(0.0);
            weights.push(0.1542);
            Ok(weights)
        }
        17 => {
            let mut weights = raw.to_vec();
            weights[4] = to_fixed8(weights[5] * 2.0 + weights[4]);
            weights[5] = to_fixed8((weights[5] * 3.0 + 1.0).ln() / 3.0);
            weights[6] = to_fixed8(weights[6] + 0.5);
            weights.extend_from_slice(&[0.0, 0.0, 0.0, 0.1542]);
            Ok(weights)
        }
        _ => Err(invalid()),
    }
}

#[path = "mobile_clear_replay_model.rs"]
mod model;
use model::*;
#[path = "mobile_clear_replay_steps.rs"]
mod steps;
use steps::*;
#[path = "mobile_clear_replay_schedule.rs"]
mod schedule;
use schedule::*;
/// 对齐桌面 `computeReview`：ts-fsrs 原始结果 → 共享学习步/三层间隔 → 量化卡态序列化。
fn compute_review(
    sched: &Scheduler,
    card: &Card,
    grade: u8,
    now: i64,
    forced_min_days: Option<f64>,
    node_id: &str,
) -> KnResult<Internal> {
    let raw = run_review(sched, card, grade, now)?;
    let state_before = card.state;
    let step_before = card.learning_step;
    let step = resolve_learning_step(&ResolveLearningStepInput {
        node_id: node_id.to_owned(),
        state_before: state_before as i32,
        step_before: step_before as i32,
        rating: grade,
        raw_next_stage: raw.state as i32,
        raw_next_step: raw.learning_step.max(0) as i32,
        raw_due_at_ms: raw.due_at,
        raw_reps: raw.reps,
        now_ms: now,
        day_start_hour: sched.day_start_hour,
        enable_short_term: sched.enable_short_term,
        repeat_mode: false,
        learning_step_fuzz: sched.learning_step_fuzz,
        learning_steps: sched.learning_steps.clone(),
        relearning_steps: sched.relearning_steps.clone(),
        tz: sched.tz.clone(),
    })?;
    let next_stage = match step.next_stage {
        1..=3 => i64::from(step.next_stage),
        _ => 0,
    };
    let next_learning_step = i64::from(step.next_learning_step);
    let mut due_at_ms = step.due_at_ms;
    let day_learning = if step.day_learning == 1 { 1 } else { 0 };
    let mut algorithm: Option<(f64, i64, i64)> = None;
    if next_stage == 2 {
        let scheduled = raw.scheduled_days;
        let algorithm_interval_days = if scheduled.is_finite() && scheduled > 0.0 {
            scheduled
        } else {
            js_round((due_at_ms - now) as f64 / DAY_MS_F).max(1.0)
        };
        let maximum_raw = if sched.maximum_interval != 0.0 && sched.maximum_interval.is_finite() {
            sched.maximum_interval
        } else {
            36500.0
        };
        let maximum_days = js_round(maximum_raw).max(1.0);
        let mut draw_interval_days = algorithm_interval_days;
        if state_before == 2 && grade >= 2 && sched.review_fuzz && !sched.load_balance {
            if let Some(value) = model_draw_days(sched, raw.stability) {
                draw_interval_days = value;
            }
        }
        let mut base_min = 1.0_f64;
        if state_before == 2 {
            let previous = js_round(scheduled_interval_days_for_card(sched, card)?).max(1.0);
            base_min = minimum_review_fuzz_interval(
                draw_interval_days,
                previous as i64,
                maximum_days as i64,
            )
            .max(1) as f64;
        }
        let minimum_days =
            1.0_f64.max(maximum_days.min(base_min.max(forced_min_days.unwrap_or(1.0))));
        let learning_graduating = state_before <= 1
            && !sched.learning_steps.is_empty()
            && (if state_before == 0 {
                1
            } else {
                step_before + 1
            }) >= sched.learning_steps.len() as i64;
        let relearning_graduating = state_before == 3
            && !sched.relearning_steps.is_empty()
            && step_before + 1 >= sched.relearning_steps.len() as i64;
        if grade == 4
            && (learning_graduating || relearning_graduating)
            && sched.enable_short_term
            && sched.review_fuzz
            && !sched.load_balance
            && forced_min_days.is_some()
        {
            let raw_next =
                model_next_interval(sched, raw.stability as f32, sched.desired_retention)?;
            if raw_next > 0.0 && raw_next < algorithm_interval_days {
                draw_interval_days = raw_next;
            }
        }
        let actual_interval_days = default_review_interval_days(
            node_id,
            draw_interval_days,
            minimum_days as i64,
            maximum_days as i64,
            raw.reps,
            sched.review_fuzz,
        ) as f64;
        let layers = resolve_three_layer_interval(&ResolveThreeLayerInput {
            base_now: now,
            day_start_hour: sched.day_start_hour,
            algorithm_interval_days,
            actual_days: actual_interval_days,
            minimum_days: Some(1),
            maximum_days: Some(maximum_days as i64),
            allow_zero_days: false,
            tz: sched.tz.clone(),
        })?;
        algorithm = Some((
            layers.algorithm.algorithm_interval_days,
            layers.algorithm.algorithm_days,
            layers.algorithm.algorithm_due_at,
        ));
        due_at_ms = layers.actual.actual_due_at;
    }
    let final_interval_days = if next_stage == 2 || day_learning == 1 {
        study_day_interval(now, due_at_ms, sched.day_start_hour, sched.tz.as_ref())? as f64
    } else {
        (due_at_ms - now) as f64 / DAY_MS_F
    };
    let raw_stability = raw.stability;
    let raw_difficulty = raw.difficulty;
    let quantize = raw.reps > 0;
    let stability = if quantize && raw_stability > 0.0 {
        f64::from(quantize_stability(raw_stability as f32))
    } else {
        raw_stability
    };
    let difficulty = if quantize && raw_difficulty > 0.0 {
        f64::from(quantize_difficulty(raw_difficulty as f32))
    } else {
        raw_difficulty
    };
    let serialized_state = serialize_state(
        &raw.card_id,
        &raw,
        next_stage,
        next_learning_step,
        due_at_ms,
        day_learning,
        final_interval_days,
        stability,
        difficulty,
        algorithm,
    );
    Ok(Internal {
        outcome: Outcome {
            serialized_state,
            next_stage,
            due_at_ms,
            day_learning,
            learning_step: next_learning_step,
            final_interval_days,
            reps: raw.reps,
        },
        raw_stability,
        revlog: raw.revlog,
    })
}

/// 对齐桌面 `graduationEasy`：非复习态 Easy 先按 Good 毕业估计下限再排 Easy。
fn graduation_easy(
    sched: &Scheduler,
    card: &Card,
    state_before: i64,
    good: &Internal,
    now: i64,
    node_id: &str,
) -> KnResult<Internal> {
    let good_card = &good.outcome;
    let floor = if good_card.next_stage == 2 || good_card.day_learning == 1 {
        good_card.final_interval_days + 1.0
    } else {
        1.0
    };
    let mut raw: Option<f64> = None;
    if state_before <= 1 && good_card.next_stage != 2 {
        let _ = parse_card(sched, &good_card.serialized_state)?;
        raw = Some(model_next_interval(
            sched,
            good.raw_stability as f32,
            sched.desired_retention,
        )?);
    } else if state_before == 3
        && good_card.next_stage == 2
        && sched.review_fuzz
        && !sched.load_balance
        && floor <= sched.maximum_interval
    {
        raw = model_draw_days(sched, good.raw_stability);
    }
    let Some(raw) = raw.filter(|value| value.is_finite() && *value > 0.0) else {
        return compute_review(sched, card, 4, now, Some(floor), node_id);
    };
    let days = default_review_interval_days(
        node_id,
        raw,
        1,
        sched.maximum_interval as i64,
        good_card.reps,
        sched.review_fuzz,
    ) as f64;
    if state_before != 3 || days + 1.0 >= floor {
        return compute_review(sched, card, 4, now, Some(floor.max(days + 1.0)), node_id);
    }
    let easy = compute_review(sched, card, 4, now, Some(days + 1.0), node_id)?;
    if easy.outcome.final_interval_days < floor {
        compute_review(sched, card, 4, now, Some(floor), node_id)
    } else {
        Ok(easy)
    }
}

/// 对齐桌面 `calculateSingleGrade`：按当前卡态与评分选择实际重算档位。
pub(super) fn calculate_single_grade(
    sched: &Scheduler,
    node_id: &str,
    state_json: &str,
    rating: u8,
    now: i64,
) -> KnResult<GradeResult> {
    let card = parse_card(sched, state_json)?;
    let state_before = card.state;
    let internal = if state_before == 2 && (rating == 3 || rating == 4) {
        let hard = compute_review(sched, &card, 2, now, None, node_id)?;
        let good_min = if hard.outcome.next_stage == 2 {
            hard.outcome.final_interval_days + 1.0
        } else {
            1.0
        };
        if rating == 3 {
            compute_review(sched, &card, 3, now, Some(good_min), node_id)?
        } else {
            let good = compute_review(sched, &card, 3, now, Some(good_min), node_id)?;
            let easy_min = if good.outcome.next_stage == 2 {
                good.outcome.final_interval_days + 1.0
            } else {
                1.0
            };
            compute_review(sched, &card, 4, now, Some(easy_min), node_id)?
        }
    } else if state_before != 2 && rating == 4 {
        let good = compute_review(sched, &card, 3, now, None, node_id)?;
        graduation_easy(sched, &card, state_before, &good, now, node_id)?
    } else {
        compute_review(sched, &card, rating, now, None, node_id)?
    };
    Ok(GradeResult {
        serialized_state: internal.outcome.serialized_state,
        next_stage: internal.outcome.next_stage,
        due_at_ms: internal.outcome.due_at_ms,
        day_learning: internal.outcome.day_learning,
        learning_step: internal.outcome.learning_step,
        revlog: internal.revlog,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_778_443_200_000;

    fn default_scheduler() -> Scheduler {
        Scheduler {
            weights: FSRS6_DEFAULT_WEIGHTS,
            desired_retention: 0.9,
            maximum_interval: 36500.0,
            enable_short_term: true,
            learning_steps: vec!["1m".to_owned(), "10m".to_owned()],
            relearning_steps: vec!["10m".to_owned()],
            day_start_hour: 4,
            review_fuzz: true,
            load_balance: true,
            learning_step_fuzz: true,
            tz: Some(TzSpec::Iana("Asia/Shanghai".to_owned())),
            algorithm_version: "ts-fsrs/6.0.0:FSRS-6".to_owned(),
        }
    }

    fn fresh_state(now: i64) -> String {
        format!(
            "{{\"stability\":0,\"difficulty\":0,\"state\":0,\"scheduleStatus\":\"new\",\"dueAt\":{},\"lastReviewAt\":null,\"cardId\":\"c1\",\"reps\":0,\"lapses\":0,\"scheduledDays\":0,\"learningStep\":0}}",
            js_string(&format_iso_utc(now))
        )
    }

    #[test]
    fn migrates_legacy_weights_and_formats_js_numbers() {
        let migrated = migrate_weights(&[
            0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796,
            1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729,
        ]);
        assert!(migrated.is_ok());
        if let Ok(weights) = migrated {
            assert_eq!(weights.len(), 21);
            assert!((weights[4] - 8.0801).abs() < 1e-9);
            assert!((weights[5] - 0.4176067).abs() < 1e-6);
            assert!((weights[6] - 3.5194).abs() < 1e-9);
            assert_eq!(weights[20], 0.1542);
        }
        assert_eq!(js_number(2.0), "2");
        assert_eq!(js_number(0.0), "0");
        assert_eq!(js_number(0.0073914814814814815), "0.0073914814814814815");
        assert_eq!(js_number(1e-7), "1e-7");
        assert_eq!(js_number(1e21), "1e+21");
        assert_eq!(js_string("a\"b\\c\n"), "\"a\\\"b\\\\c\\n\"");
        assert_eq!(js_number(f64::from(1.0_f32)), "1");
    }

    #[test]
    fn schedule_day_keeps_monotonic_days_and_subday_steps() {
        assert_eq!(calculate_schedule_day(&[2.0, 2.0, 2.0], 36500.0), 4.0);
        assert_eq!(calculate_schedule_day(&[2.0, 2.0, 2.0, 2.0], 36500.0), 5.0);
        assert_eq!(calculate_schedule_day(&[10.0, 20.0, 30.0], 15.0), 15.0);
        assert!(
            (calculate_schedule_day(&[10.0 / 1440.0, 10.0 / 1440.0], 36500.0) - 601.0 / 86400.0)
                .abs()
                < 1e-12
        );
    }

    #[test]
    fn replays_reference_sequence_like_desktop() -> Result<(), Box<dyn std::error::Error>> {
        let sched = default_scheduler();
        let mut state = fresh_state(T0);
        let facts: [(i64, u8); 6] = [
            (T0, 3),
            (1_778_443_838_624, 3),
            (1_778_530_238_624, 3),
            (1_778_962_238_624, 4),
            (1_780_000_000_000, 1),
            (1_780_000_600_000, 3),
        ];
        let expected = [
            "{\"stability\":2.30649995803833,\"difficulty\":2.118000030517578,\"dueAt\":\"2026-05-10T20:10:38.624Z\",\"lastReviewAt\":\"2026-05-10T20:00:00.000Z\",\"state\":1,\"scheduleStatus\":\"learning\",\"cardId\":\"c1\",\"reps\":1,\"lapses\":0,\"scheduledDays\":0,\"learningStep\":1,\"finalIntervalDays\":0.0073914814814814815,\"dayLearning\":0}",
            "{\"stability\":2.30649995803833,\"difficulty\":2.1110000610351562,\"dueAt\":\"2026-05-12T20:00:00.000Z\",\"lastReviewAt\":\"2026-05-10T20:10:38.624Z\",\"state\":2,\"scheduleStatus\":\"review\",\"cardId\":\"c1\",\"reps\":2,\"lapses\":0,\"scheduledDays\":2,\"learningStep\":0,\"finalIntervalDays\":2,\"dayLearning\":0,\"algorithmIntervalDays\":2,\"algorithmRoundedDays\":2,\"algorithmDueAt\":\"2026-05-12T20:00:00.000Z\"}",
            "{\"stability\":7.319300174713135,\"difficulty\":2.1040000915527344,\"dueAt\":\"2026-05-19T20:00:00.000Z\",\"lastReviewAt\":\"2026-05-11T20:10:38.624Z\",\"state\":2,\"scheduleStatus\":\"review\",\"cardId\":\"c1\",\"reps\":3,\"lapses\":0,\"scheduledDays\":7,\"learningStep\":0,\"finalIntervalDays\":8,\"dayLearning\":0,\"algorithmIntervalDays\":7,\"algorithmRoundedDays\":7,\"algorithmDueAt\":\"2026-05-18T20:00:00.000Z\"}",
            "{\"stability\":42.81769943237305,\"difficulty\":1,\"dueAt\":\"2026-06-27T20:00:00.000Z\",\"lastReviewAt\":\"2026-05-16T20:10:38.624Z\",\"state\":2,\"scheduleStatus\":\"review\",\"cardId\":\"c1\",\"reps\":4,\"lapses\":0,\"scheduledDays\":43,\"learningStep\":0,\"finalIntervalDays\":42,\"dayLearning\":0,\"algorithmIntervalDays\":43,\"algorithmRoundedDays\":43,\"algorithmDueAt\":\"2026-06-28T20:00:00.000Z\"}",
            "{\"stability\":2.6816000938415527,\"difficulty\":7.0269999504089355,\"dueAt\":\"2026-05-28T20:37:20.968Z\",\"lastReviewAt\":\"2026-05-28T20:26:40.000Z\",\"state\":3,\"scheduleStatus\":\"learning\",\"cardId\":\"c1\",\"reps\":5,\"lapses\":1,\"scheduledDays\":0,\"learningStep\":0,\"finalIntervalDays\":0.007418611111111111,\"dayLearning\":0}",
            "{\"stability\":2.6816000938415527,\"difficulty\":7.014999866485596,\"dueAt\":\"2026-06-01T20:00:00.000Z\",\"lastReviewAt\":\"2026-05-28T20:36:40.000Z\",\"state\":2,\"scheduleStatus\":\"review\",\"cardId\":\"c1\",\"reps\":6,\"lapses\":1,\"scheduledDays\":3,\"learningStep\":0,\"finalIntervalDays\":4,\"dayLearning\":0,\"algorithmIntervalDays\":3,\"algorithmRoundedDays\":3,\"algorithmDueAt\":\"2026-05-31T20:00:00.000Z\"}",
        ];
        for (index, (at, rating)) in facts.iter().enumerate() {
            let result = calculate_single_grade(&sched, "c1", &state, *rating, *at)?;
            assert_eq!(result.serialized_state, expected[index]);
            state = result.serialized_state;
        }
        Ok(())
    }

    #[test]
    fn easy_on_new_card_graduates_with_algorithm_layer() -> Result<(), Box<dyn std::error::Error>> {
        let sched = default_scheduler();
        let result = calculate_single_grade(&sched, "c1", &fresh_state(T0), 4, T0)?;
        assert_eq!(
            result.serialized_state,
            "{\"stability\":8.295599937438965,\"difficulty\":1,\"dueAt\":\"2026-05-18T20:00:00.000Z\",\"lastReviewAt\":\"2026-05-10T20:00:00.000Z\",\"state\":2,\"scheduleStatus\":\"review\",\"cardId\":\"c1\",\"reps\":1,\"lapses\":0,\"scheduledDays\":8,\"learningStep\":0,\"finalIntervalDays\":8,\"dayLearning\":0,\"algorithmIntervalDays\":8,\"algorithmRoundedDays\":8,\"algorithmDueAt\":\"2026-05-18T20:00:00.000Z\"}"
        );
        assert_eq!(
            result.revlog,
            "{\"stability\":0,\"difficulty\":0,\"dueAt\":\"2026-05-10T20:00:00.000Z\",\"lastReviewAt\":null,\"reviewTime\":\"2026-05-10T20:00:00.000Z\",\"scheduleStatus\":\"new\",\"rating\":4,\"state\":0,\"cardId\":\"c1\",\"scheduledDays\":0,\"learningStep\":0}"
        );
        Ok(())
    }
}
