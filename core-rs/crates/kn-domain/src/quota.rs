//! 牌组与待办每日配额继承、用量扣减与剩余槽位计算（跨端唯一实现）。
use std::collections::{HashMap, HashSet};

use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};

use crate::study_day::{day_start_ms, TzSpec};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDeckNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub new_per_day: Option<i64>,
    pub review_per_day: Option<i64>,
    pub reading_per_day: Option<i64>,
    #[serde(default)]
    pub has_reading_override: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaCardUsage {
    pub deck_id: Option<String>,
    pub new_count: i64,
    pub review_count: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaReadingPush {
    pub node_id: String,
    pub folder_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeDailySlotsInput {
    pub now_ms: i64,
    pub day_start_hour: u32,
    pub tz: Option<TzSpec>,
    #[serde(default)]
    pub today_extra_day: i64,
    #[serde(default)]
    pub today_extra_new: i64,
    #[serde(default)]
    pub today_extra_review: i64,
    #[serde(default)]
    pub ignore_review_limit: bool,
    pub mode: String,
    pub global_new_per_day: Option<i64>,
    pub global_review_per_day: Option<i64>,
    pub global_reading_per_day: Option<i64>,
    #[serde(default)]
    pub decks: Vec<QuotaDeckNode>,
    #[serde(default)]
    pub card_usage: Vec<QuotaCardUsage>,
    #[serde(default)]
    pub reading_pushes: Vec<QuotaReadingPush>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailySlotEntry {
    pub id: Option<String>,
    /// None 表示无上限（Infinity）。
    pub new_remaining: Option<i64>,
    pub review_remaining: Option<i64>,
    pub reading_remaining: Option<i64>,
}

fn sub_opt(slot: Option<i64>, used: i64) -> Option<i64> {
    slot.map(|v| (v - used).max(0))
}

fn min_opt(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn chain_of<'a>(
    start: Option<&'a str>,
    parents: &'a HashMap<&'a str, Option<&'a str>>,
) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut cur = start;
    while let Some(id) = cur {
        if !parents.contains_key(id) || !seen.insert(id) {
            break;
        }
        out.push(id);
        cur = parents.get(id).copied().flatten();
    }
    out
}

pub fn compute_daily_slots(input: &ComputeDailySlotsInput) -> KnResult<Vec<DailySlotEntry>> {
    let start = day_start_ms(input.now_ms, input.day_start_hour, input.tz.as_ref())?;
    let extra_today = input.today_extra_day == start;
    let extra_new = if extra_today {
        input.today_extra_new
    } else {
        0
    };
    let extra_review = if extra_today {
        input.today_extra_review
    } else {
        0
    };

    let mut parents: HashMap<&str, Option<&str>> = HashMap::with_capacity(input.decks.len());
    for d in &input.decks {
        parents.insert(d.id.as_str(), d.parent_id.as_deref());
    }

    let mut global_slot = DailySlotEntry {
        id: None,
        new_remaining: input.global_new_per_day.map(|v| v + extra_new),
        review_remaining: input.global_review_per_day.map(|v| v + extra_review),
        reading_remaining: input.global_reading_per_day,
    };

    let mut deck_slots: HashMap<&str, (DailySlotEntry, bool)> =
        HashMap::with_capacity(input.decks.len());
    for d in &input.decks {
        deck_slots.insert(
            d.id.as_str(),
            (
                DailySlotEntry {
                    id: Some(d.id.clone()),
                    new_remaining: d.new_per_day.map(|v| v + extra_new),
                    review_remaining: d.review_per_day.map(|v| v + extra_review),
                    reading_remaining: d.reading_per_day,
                },
                d.has_reading_override,
            ),
        );
    }

    let all_unlimited = |s: &DailySlotEntry| {
        (input.mode == "cards" || s.reading_remaining.is_none())
            && (input.mode == "reading"
                || (s.new_remaining.is_none() && s.review_remaining.is_none()))
    };
    let skip_usage =
        all_unlimited(&global_slot) && deck_slots.values().all(|(s, _)| all_unlimited(s));

    if !skip_usage {
        if input.mode != "reading" {
            for u in &input.card_usage {
                let new_uses_review = if input.ignore_review_limit {
                    0
                } else {
                    u.new_count
                };
                global_slot.new_remaining = sub_opt(global_slot.new_remaining, u.new_count);
                global_slot.review_remaining = sub_opt(
                    global_slot.review_remaining,
                    u.review_count + new_uses_review,
                );
                for id in chain_of(u.deck_id.as_deref(), &parents) {
                    if let Some((slot, _)) = deck_slots.get_mut(id) {
                        slot.new_remaining = sub_opt(slot.new_remaining, u.new_count);
                        slot.review_remaining =
                            sub_opt(slot.review_remaining, u.review_count + new_uses_review);
                    }
                }
            }
        }

        if input.mode != "cards" {
            let mut pushed_global: HashSet<&str> = HashSet::new();
            let mut pushed_by_folder: HashMap<&str, HashSet<&str>> = HashMap::new();
            for p in &input.reading_pushes {
                pushed_global.insert(p.node_id.as_str());
                for id in chain_of(p.folder_id.as_deref(), &parents) {
                    pushed_by_folder
                        .entry(id)
                        .or_default()
                        .insert(p.node_id.as_str());
                }
            }
            global_slot.reading_remaining =
                sub_opt(global_slot.reading_remaining, pushed_global.len() as i64);
            for (id, (slot, has_override)) in &mut deck_slots {
                let used = pushed_by_folder
                    .get(id)
                    .map(|set| set.len() as i64)
                    .unwrap_or(0);
                slot.reading_remaining = sub_opt(slot.reading_remaining, used);
                if !*has_override {
                    slot.reading_remaining =
                        min_opt(slot.reading_remaining, global_slot.reading_remaining);
                }
            }
        }

        if !input.ignore_review_limit {
            global_slot.new_remaining =
                min_opt(global_slot.new_remaining, global_slot.review_remaining);
            for (slot, _) in deck_slots.values_mut() {
                slot.new_remaining = min_opt(slot.new_remaining, slot.review_remaining);
            }
        }
    }

    let mut out = Vec::with_capacity(input.decks.len() + 1);
    out.push(global_slot);
    for d in &input.decks {
        if let Some((slot, _)) = deck_slots.remove(d.id.as_str()) {
            out.push(slot);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deducts_ancestor_chain_and_caps_new_by_review() {
        let tz = TzSpec::Iana("Asia/Shanghai".to_string());
        let now = 1_778_443_200_000_i64;
        let out = compute_daily_slots(&ComputeDailySlotsInput {
            now_ms: now,
            day_start_hour: 4,
            tz: Some(tz),
            today_extra_day: now,
            today_extra_new: 5,
            today_extra_review: 0,
            ignore_review_limit: false,
            mode: "cards".to_string(),
            global_new_per_day: Some(20),
            global_review_per_day: Some(10),
            global_reading_per_day: None,
            decks: vec![
                QuotaDeckNode {
                    id: "root".to_string(),
                    parent_id: None,
                    new_per_day: Some(20),
                    review_per_day: Some(10),
                    reading_per_day: None,
                    has_reading_override: false,
                },
                QuotaDeckNode {
                    id: "child".to_string(),
                    parent_id: Some("root".to_string()),
                    new_per_day: Some(20),
                    review_per_day: Some(8),
                    reading_per_day: None,
                    has_reading_override: false,
                },
            ],
            card_usage: vec![QuotaCardUsage {
                deck_id: Some("child".to_string()),
                new_count: 2,
                review_count: 5,
            }],
            reading_pushes: vec![],
        })
        .ok();
        assert!(out.is_some());
        if let Some(slots) = out {
            // child: review = 8 - 5 - 2 = 1 -> new capped to 1
            assert_eq!(slots[2].review_remaining, Some(1));
            assert_eq!(slots[2].new_remaining, Some(1));
            // root & global: review = 10 - 5 - 2 = 3 -> new capped to 3
            assert_eq!(slots[1].review_remaining, Some(3));
            assert_eq!(slots[0].review_remaining, Some(3));
        }
    }
}
