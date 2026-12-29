//! 候选排序（对齐桌面 `orderCandidates`）：优先级队列预排、分桶、各排序键、混排与先修顺序前置。
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use kn_kernel::KnResult;
use serde_json::Value;

use super::helpers::{
    created_ms, folder_path, js_string, js_truthy, max_days_for, nz, parsed_state, path_ids_for,
    stable_hash, state_value,
};
use super::{
    assemble_review_priority_queue, cmp_f64, cmp_js_str, default_w20, interleave,
    ReviewPriorityEntry, ReviewQueueOptions, ReviewQueueOrderInput,
};
use crate::study_day::{
    parse_timestamp_ms, scheduled_interval_days, study_day_index, study_day_interval,
    ScheduledIntervalState, TzSpec,
};
use crate::study_interval::{
    relative_overdue_rate, review_state_interval, ReviewIntervalStateInput, ThreeLayerInterval,
};

/// 按桌面 `orderCandidates` 排序：返回最终卡片 id 序列（尚未做先修拓扑终审）。
pub fn order_candidates(input: &ReviewQueueOrderInput) -> KnResult<Vec<String>> {
    let settings = &input.settings;
    let hour = settings.day_start_hour;
    let tz: Option<&TzSpec> = input.tz.as_ref();
    let now = input.now_ms;

    let mut retrievability_of: HashMap<String, f64> = HashMap::new();
    let mut last_review_of: HashMap<String, i64> = HashMap::new();
    let mut entries = Vec::with_capacity(input.candidates.len());
    for row in &input.candidates {
        let id = row.id.clone();
        let deck_id = row.review_deck_id.clone().unwrap_or_default();
        let path_ids = path_ids_for(&input.folders, &deck_id, &id);
        if row.stage == 0 {
            entries.push(ReviewPriorityEntry {
                id,
                priority: 5,
                path_ids: Some(path_ids),
                retrievability: 1.0,
            });
        } else if row.stage == 1 || row.stage == 3 {
            entries.push(ReviewPriorityEntry {
                id,
                priority: 5,
                path_ids: Some(path_ids),
                retrievability: -1.0,
            });
        } else {
            let state = parsed_state(row);
            let last_ms = state
                .as_ref()
                .and_then(|m| m.get("lastReviewAt"))
                .and_then(parse_timestamp_ms);
            if let Some(ms) = last_ms {
                last_review_of.insert(id.clone(), ms);
            }
            let elapsed = match last_ms {
                Some(ms) => study_day_interval(ms, now, hour, tz)?.max(0) as f32,
                None => 0.0,
            };
            let stability = state
                .as_ref()
                .and_then(|m| m.get("stability"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as f32;
            let w20 = default_w20(&input.profiles, &deck_id);
            let retrievability = kn_fsrs6::forgetting_curve(stability, elapsed, w20) as f64;
            retrievability_of.insert(id.clone(), retrievability);
            entries.push(ReviewPriorityEntry {
                id,
                priority: 5,
                path_ids: Some(path_ids),
                retrievability,
            });
        }
    }

    let ordered_entries = assemble_review_priority_queue(
        &entries,
        &ReviewQueueOptions {
            priority_ratio: Some(1.0),
            disperse: Some(settings.directory_dispersion.unwrap_or(true)),
            seed: Some(0),
        },
    );
    let ordered: Vec<String> = ordered_entries.into_iter().map(|e| e.id).collect();

    let stages: HashMap<String, i32> = input
        .candidates
        .iter()
        .map(|r| (r.id.clone(), r.stage))
        .collect();
    let due_at: HashMap<String, f64> = input
        .candidates
        .iter()
        .map(|r| (r.id.clone(), r.due_at as f64))
        .collect();
    let day_learning: HashMap<String, i32> = input
        .candidates
        .iter()
        .map(|r| (r.id.clone(), r.day_learning.unwrap_or(0)))
        .collect();

    let mut learning: Vec<String> = Vec::new();
    let mut review: Vec<String> = Vec::new();
    let mut fresh: Vec<String> = Vec::new();
    let mut interday_ids: Vec<String> = Vec::new();
    for id in &ordered {
        let stage = stages.get(id).copied().unwrap_or(0);
        let interday = (stage == 1 || stage == 3) && day_learning.get(id) == Some(&1);
        if interday {
            interday_ids.push(id.clone());
        }
        if stage == 0 {
            fresh.push(id.clone());
        } else if stage == 2 || interday {
            review.push(id.clone());
        } else {
            learning.push(id.clone());
        }
    }

    let folder_of: HashMap<String, String> = input
        .candidates
        .iter()
        .map(|r| (r.id.clone(), r.review_deck_id.clone().unwrap_or_default()))
        .collect();
    let day_index = study_day_index(now, hour, tz)?;
    let hash = |value: &str| stable_hash(day_index, value);
    let path_of: HashMap<String, String> = input
        .candidates
        .iter()
        .map(|r| {
            let deck = folder_of.get(&r.id).map(String::as_str).unwrap_or("");
            (r.id.clone(), folder_path(&input.folders, deck))
        })
        .collect();
    let path_cmp = |a: &str, b: &str| -> Ordering {
        let pa = path_of.get(a).map(String::as_str).unwrap_or("");
        let pb = path_of.get(b).map(String::as_str).unwrap_or("");
        cmp_js_str(pa, pb)
    };
    let created: HashMap<String, f64> = input
        .candidates
        .iter()
        .map(|r| (r.id.clone(), created_ms(r.created_at.as_ref())))
        .collect();

    let gather = settings
        .new_card_gather_order
        .as_deref()
        .unwrap_or("position");
    let gather_created = |id: &str| nz(created.get(id).copied());
    match gather {
        "deck" => fresh.sort_by(|a, b| path_cmp(a, b).then_with(|| cmp_js_str(a, b))),
        "deckThenRandom" => {
            fresh.sort_by(|a, b| path_cmp(a, b).then_with(|| cmp_f64(hash(a), hash(b))))
        }
        "lowest" => fresh.sort_by(|a, b| {
            cmp_f64(gather_created(a), gather_created(b)).then_with(|| cmp_js_str(a, b))
        }),
        "highest" => fresh.sort_by(|a, b| {
            cmp_f64(gather_created(b), gather_created(a)).then_with(|| cmp_js_str(a, b))
        }),
        "random" => fresh.sort_by(|a, b| cmp_f64(hash(a), hash(b))),
        _ if settings.new_order.as_deref() == Some("random") => {
            fresh.sort_by(|a, b| cmp_f64(hash(a), hash(b)))
        }
        _ => {}
    }

    let mut interval_days: HashMap<String, f64> = HashMap::new();
    for row in &input.candidates {
        let last_at = row
            .last_review_at
            .as_ref()
            .filter(|v| !v.is_null())
            .cloned();
        let due_at_value = row
            .state_due_at
            .as_ref()
            .filter(|v| js_truthy(v))
            .map(|v| Value::String(js_string(v)));
        let state = ScheduledIntervalState {
            final_interval_days: row.final_interval_days.filter(|v| v.is_finite()),
            scheduled_days: Some(row.scheduled_days.unwrap_or(0.0)),
            state: Some(row.stage),
            day_learning: Some(row.day_learning.unwrap_or(0)),
            last_review_at: last_at,
            due_at: due_at_value,
        };
        let days = scheduled_interval_days(&state, row.due_at, hour, tz)?;
        interval_days.insert(row.id.clone(), days);
    }

    let mut review_intervals: HashMap<String, ThreeLayerInterval> = HashMap::new();
    for row in &input.candidates {
        if row.stage != 2 {
            continue;
        }
        let state = parsed_state(row);
        if state.is_none() {
            continue;
        }
        let deck_id = row.review_deck_id.clone().unwrap_or_default();
        let maximum_days = max_days_for(&input.profiles, &deck_id);
        let interval_state = ReviewIntervalStateInput {
            scheduled_days: state_value(&state, "scheduledDays"),
            final_interval_days: state_value(&state, "finalIntervalDays"),
            algorithm_interval_days: state_value(&state, "algorithmIntervalDays"),
            algorithm_rounded_days: state_value(&state, "algorithmRoundedDays"),
            algorithm_due_at: state_value(&state, "algorithmDueAt"),
            last_review_at: state_value(&state, "lastReviewAt"),
        };
        let interval = review_state_interval(
            &interval_state,
            row.due_at,
            hour,
            Some(maximum_days),
            last_review_of.get(&row.id).copied(),
            tz,
        )?;
        if let Some(layers) = interval {
            review_intervals.insert(row.id.clone(), layers);
        }
    }

    let mut relative: HashMap<String, f64> = HashMap::new();
    if settings.review_order.as_deref() == Some("relative") {
        for id in &review {
            let value = if let Some(layers) = review_intervals.get(id) {
                relative_overdue_rate(
                    now,
                    layers.algorithm.algorithm_due_at,
                    layers.algorithm.algorithm_days,
                    hour,
                    tz,
                )?
            } else {
                let days = nz(interval_days.get(id).copied());
                if days <= 0.0 {
                    f64::INFINITY
                } else {
                    let elapsed = match last_review_of.get(id) {
                        Some(&last) => study_day_interval(last, now, hour, tz)?.max(0) as f64,
                        None => {
                            let raw_due = due_at.get(id).copied().unwrap_or(0.0);
                            let due = if raw_due == 0.0 { now } else { raw_due as i64 };
                            study_day_interval(due, now, hour, tz)? as f64 + days
                        }
                    };
                    elapsed / days
                }
            };
            relative.insert(id.clone(), value);
        }
    }
    let ease_of: HashMap<String, f64> = input
        .candidates
        .iter()
        .map(|r| (r.id.clone(), nz(r.difficulty)))
        .collect();
    let tie = |a: &str, b: &str| cmp_f64(hash(a), hash(b));
    let due_cmp =
        |a: &str, b: &str| cmp_f64(nz(due_at.get(a).copied()), nz(due_at.get(b).copied()));
    let ivl_cmp = |a: &str, b: &str| {
        cmp_f64(
            nz(interval_days.get(a).copied()),
            nz(interval_days.get(b).copied()),
        )
    };
    let ease_cmp =
        |a: &str, b: &str| cmp_f64(nz(ease_of.get(a).copied()), nz(ease_of.get(b).copied()));
    let retr_cmp = |a: &str, b: &str| {
        cmp_f64(
            nz(retrievability_of.get(a).copied()),
            nz(retrievability_of.get(b).copied()),
        )
    };
    let added_cmp =
        |a: &str, b: &str| cmp_f64(nz(created.get(a).copied()), nz(created.get(b).copied()));
    match settings.review_order.as_deref() {
        Some("relative") => review.sort_by(|a, b| {
            cmp_f64(
                relative.get(b).copied().unwrap_or(0.0),
                relative.get(a).copied().unwrap_or(0.0),
            )
            .then_with(|| tie(a, b))
        }),
        Some("intervals") => review.sort_by(|a, b| ivl_cmp(a, b).then_with(|| tie(a, b))),
        Some("intervalsDesc") => review.sort_by(|a, b| ivl_cmp(b, a).then_with(|| tie(a, b))),
        Some("ease") => review.sort_by(|a, b| ease_cmp(b, a).then_with(|| tie(a, b))),
        Some("easeDesc") => review.sort_by(|a, b| ease_cmp(a, b).then_with(|| tie(a, b))),
        Some("retrievability") => review.sort_by(|a, b| retr_cmp(a, b).then_with(|| tie(a, b))),
        Some("retrievabilityDesc") => review.sort_by(|a, b| retr_cmp(b, a).then_with(|| tie(a, b))),
        Some("due") => review.sort_by(|a, b| due_cmp(a, b).then_with(|| tie(a, b))),
        Some("dueThenDeck") => review.sort_by(|a, b| {
            due_cmp(a, b)
                .then_with(|| path_cmp(a, b))
                .then_with(|| tie(a, b))
        }),
        Some("deckThenDue") => review.sort_by(|a, b| {
            path_cmp(a, b)
                .then_with(|| due_cmp(a, b))
                .then_with(|| tie(a, b))
        }),
        Some("added") => review.sort_by(|a, b| added_cmp(a, b).then_with(|| tie(a, b))),
        Some("addedDesc") => review.sort_by(|a, b| added_cmp(b, a).then_with(|| tie(a, b))),
        Some("random") => review.sort_by(|a, b| tie(a, b)),
        _ => {}
    }

    if !interday_ids.is_empty() {
        let mix = settings.interday_learning_mix.as_deref().unwrap_or("mixed");
        let interday_set: HashSet<&str> = interday_ids.iter().map(String::as_str).collect();
        let reviews: Vec<String> = review
            .iter()
            .filter(|id| !interday_set.contains(id.as_str()))
            .cloned()
            .collect();
        review = match mix {
            "before" => interday_ids.iter().cloned().chain(reviews).collect(),
            "after" => reviews
                .into_iter()
                .chain(interday_ids.iter().cloned())
                .collect(),
            _ => interleave(&reviews, &interday_ids),
        };
    }

    let order = settings.new_review_order.as_deref().unwrap_or("mixed");
    let mut arranged = Vec::new();
    match order {
        "newFirst" => {
            arranged.extend(learning);
            arranged.extend(fresh);
            arranged.extend(review);
        }
        "reviewFirst" => {
            arranged.extend(learning);
            arranged.extend(review);
            arranged.extend(fresh);
        }
        _ => {
            arranged.extend(learning);
            arranged.extend(interleave(&review, &fresh));
        }
    }
    Ok(arranged)
}
