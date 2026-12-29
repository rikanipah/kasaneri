//! 复习队列纯逻辑：交织、优先级队列组装、候选排序与配额候选收集（对齐桌面 TS 行为）。
//!
//! 行为基准：`src/study/queue/index.ts`（`interleave` / `buildQueue` / `orderCandidates`）、
//! `src/core/priority-queue/queue-assembler.ts` 与 `priority-rules.ts`。
//! 口径记录：
//! - 同优先级（默认全部为 5）时 `assembleReviewPriorityQueue` 只走单一桶，`Math.random` 不会被调用；
//!   纯核心不提供非确定性随机源，未传 `seed` 时固定以 0 为种子（确定性）。
//! - TS `localeCompare` 依赖宿主 ICU；纯核心按 UTF-16 码元字典序比较（与 JS `<` 一致），
//!   非 ASCII 大小写/标点排序与 ICU 可能有差异，与现有 `review_queue.rs` 的确定性排序口径一致。
//! - 候选 SQL 流按 `(due_at, id)` 排序后分阶段截断（[1,3] 500、[2] 2000/500、[0] 500），
//!   缺失先修按 `(due_at, id)` 追加；配额链与扣减严格按 TS `quotaChain`/`accept` 实现。
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

use kn_kernel::FSRS6_DEFAULT_WEIGHTS;
use serde::Deserialize;

use crate::prerequisites::PrereqEdge;
use crate::quota::ComputeDailySlotsInput;
use crate::study_day::TzSpec;

mod build;
mod helpers;
mod order;
pub use build::build_queue;
pub use order::order_candidates;

fn default_day_start_hour() -> u32 {
    4
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQueueSettings {
    #[serde(default = "default_day_start_hour")]
    pub day_start_hour: u32,
    #[serde(default)]
    pub directory_dispersion: Option<bool>,
    #[serde(default)]
    pub new_card_gather_order: Option<String>,
    #[serde(default)]
    pub new_order: Option<String>,
    #[serde(default)]
    pub review_order: Option<String>,
    #[serde(default)]
    pub interday_learning_mix: Option<String>,
    #[serde(default)]
    pub new_review_order: Option<String>,
    #[serde(default)]
    pub new_cards_ignore_review_limit: bool,
}

impl Default for ReviewQueueSettings {
    fn default() -> Self {
        Self {
            day_start_hour: default_day_start_hour(),
            directory_dispersion: None,
            new_card_gather_order: None,
            new_order: None,
            review_order: None,
            interday_learning_mix: None,
            new_review_order: None,
            new_cards_ignore_review_limit: false,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderProfile {
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckProfile {
    #[serde(default)]
    pub maximum_interval: Option<f64>,
    #[serde(default)]
    pub w20: Option<f64>,
    #[serde(default)]
    pub has_reading_override: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQueueCandidate {
    pub id: String,
    #[serde(default)]
    pub review_deck_id: Option<String>,
    #[serde(default)]
    pub stage: i32,
    #[serde(default)]
    pub day_learning: Option<i32>,
    #[serde(default)]
    pub due_at: i64,
    #[serde(default)]
    pub scheduled_days: Option<f64>,
    #[serde(default)]
    pub difficulty: Option<f64>,
    #[serde(default)]
    pub last_review_at: Option<serde_json::Value>,
    #[serde(default)]
    pub created_at: Option<serde_json::Value>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub final_interval_days: Option<f64>,
    #[serde(default)]
    pub state_due_at: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQueueOrderInput {
    pub now_ms: i64,
    #[serde(default)]
    pub tz: Option<TzSpec>,
    #[serde(default)]
    pub settings: ReviewQueueSettings,
    #[serde(default)]
    pub folders: HashMap<String, FolderProfile>,
    #[serde(default)]
    pub profiles: HashMap<String, DeckProfile>,
    #[serde(default)]
    pub candidates: Vec<ReviewQueueCandidate>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildQueueInput {
    pub now_ms: i64,
    #[serde(default)]
    pub tz: Option<TzSpec>,
    #[serde(default)]
    pub settings: ReviewQueueSettings,
    #[serde(default)]
    pub folders: HashMap<String, FolderProfile>,
    #[serde(default)]
    pub profiles: HashMap<String, DeckProfile>,
    #[serde(default)]
    pub active_folder_id: Option<String>,
    #[serde(default)]
    pub active_mode: Option<String>,
    pub quota: ComputeDailySlotsInput,
    #[serde(default)]
    pub candidates: Vec<ReviewQueueCandidate>,
    #[serde(default)]
    pub missing_prerequisites: Vec<ReviewQueueCandidate>,
    #[serde(default)]
    pub edges: Vec<PrereqEdge>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPriorityEntry {
    pub id: String,
    pub priority: u8,
    #[serde(default)]
    pub path_ids: Option<Vec<String>>,
    pub retrievability: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQueueOptions {
    #[serde(default)]
    pub priority_ratio: Option<f64>,
    #[serde(default)]
    pub disperse: Option<bool>,
    #[serde(default)]
    pub seed: Option<u64>,
}

/// UTF-16 码元字典序，与 JS 字符串 `<` 比较一致。
pub(crate) fn cmp_js_str(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// 数值比较；任一侧为 NaN 时按相等处理（对应 JS 排序比较器返回 NaN 视作 0）。
pub(crate) fn cmp_f64(a: f64, b: f64) -> Ordering {
    match a.partial_cmp(&b) {
        Some(ord) => ord,
        None => Ordering::Equal,
    }
}

/// 与桌面 `interleave` 逐条一致：按 `(review+1)/(fresh+1)` 均匀穿插。
/// 每个布尔值对应输出一位：`true` 取 `review[i++]`，`false` 取 `fresh[j++]`；
/// 只传长度即可跨桥，不复制卡片内容（无逐卡往返）。
pub fn interleave_mask(review_len: usize, fresh_len: usize) -> Vec<bool> {
    if fresh_len == 0 {
        return vec![true; review_len];
    }
    if review_len == 0 {
        return vec![false; fresh_len];
    }
    let ratio = (review_len as f64 + 1.0) / (fresh_len as f64 + 1.0);
    let mut out = Vec::with_capacity(review_len + fresh_len);
    let (mut i, mut j) = (0usize, 0usize);
    while i < review_len || j < fresh_len {
        if j >= fresh_len {
            out.push(true);
            i += 1;
        } else if i >= review_len || (j as f64 + 1.0) * ratio < i as f64 + 1.0 {
            out.push(false);
            j += 1;
        } else {
            out.push(true);
            i += 1;
        }
    }
    out
}

pub fn interleave<T: Clone>(review: &[T], fresh: &[T]) -> Vec<T> {
    let mask = interleave_mask(review.len(), fresh.len());
    let mut out = Vec::with_capacity(mask.len());
    let (mut i, mut j) = (0usize, 0usize);
    for take_review in mask {
        if take_review {
            out.push(review[i].clone());
            i += 1;
        } else {
            out.push(fresh[j].clone());
            j += 1;
        }
    }
    out
}

fn priority_bucket_weight(priority: u8, priority_ratio: f64) -> f64 {
    let ratio = if priority_ratio.is_finite() {
        priority_ratio.max(1.0)
    } else {
        1.0
    };
    if ratio <= 1.0 {
        return 1.0;
    }
    let exponent = ratio.ln() / 9.0_f64.ln();
    f64::from(10u8.saturating_sub(priority)).powf(exponent)
}

fn mulberry32(seed: u32) -> impl FnMut() -> f64 {
    let mut state = seed;
    move || {
        state = state.wrapping_add(0x6d2b_79f5);
        let mut t = (state ^ (state >> 15)).wrapping_mul(state | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        f64::from(t ^ (t >> 14)) / 4_294_967_296.0
    }
}

fn disperse_entries(entries: Vec<ReviewPriorityEntry>) -> Vec<ReviewPriorityEntry> {
    if entries.len() <= 2 {
        return entries;
    }
    let paths: Vec<Vec<String>> = entries
        .iter()
        .map(|e| match &e.path_ids {
            Some(p) if !p.is_empty() => p.clone(),
            _ => vec![e.id.clone()],
        })
        .collect();
    let order = crate::dispersion::disperse_by_ancestor_path(&paths);
    let mut slots: Vec<Option<ReviewPriorityEntry>> = entries.into_iter().map(Some).collect();
    order
        .into_iter()
        .filter_map(|idx| slots.get_mut(idx).and_then(Option::take))
        .collect()
}

fn sample_weighted_buckets(
    buckets: BTreeMap<u8, Vec<ReviewPriorityEntry>>,
    priority_ratio: f64,
    rng: &mut dyn FnMut() -> f64,
) -> Vec<ReviewPriorityEntry> {
    let mut active: Vec<(Vec<ReviewPriorityEntry>, usize, f64)> = Vec::new();
    for p in 1u8..=9 {
        if let Some(items) = buckets.get(&p) {
            if !items.is_empty() {
                active.push((items.clone(), 0, priority_bucket_weight(p, priority_ratio)));
            }
        }
    }
    let mut out = Vec::new();
    while !active.is_empty() {
        if active.len() == 1 {
            let (items, cursor, _) = active.remove(0);
            out.extend(items.into_iter().skip(cursor));
            break;
        }
        let total_weight: f64 = active.iter().map(|b| b.2).sum();
        let roll = rng() * total_weight;
        let mut cumulative = 0.0;
        let mut picked_idx = active.len() - 1;
        for (i, bucket) in active.iter().enumerate() {
            cumulative += bucket.2;
            if roll < cumulative {
                picked_idx = i;
                break;
            }
        }
        let picked = &mut active[picked_idx];
        out.push(picked.0[picked.1].clone());
        picked.1 += 1;
        if picked.1 >= picked.0.len() {
            active.remove(picked_idx);
        }
    }
    out
}

fn sort_bucket(bucket: &mut [ReviewPriorityEntry]) {
    bucket.sort_by(|a, b| {
        cmp_f64(a.retrievability, b.retrievability).then_with(|| cmp_js_str(&a.id, &b.id))
    });
}

/// 组装 FSRS 复习队列：p=0 直通；p∈[1..9] 按可提取性升序、可选子树打散、加权轮盘赌。
pub fn assemble_review_priority_queue(
    entries: &[ReviewPriorityEntry],
    options: &ReviewQueueOptions,
) -> Vec<ReviewPriorityEntry> {
    let seed = options.seed.unwrap_or(0) as u32;
    let mut rng = mulberry32(seed);
    assemble_review_priority_queue_with_rng(entries, options, &mut rng)
}

pub fn assemble_review_priority_queue_with_rng(
    entries: &[ReviewPriorityEntry],
    options: &ReviewQueueOptions,
    rng: &mut dyn FnMut() -> f64,
) -> Vec<ReviewPriorityEntry> {
    if entries.is_empty() {
        return Vec::new();
    }
    let priority_ratio = options.priority_ratio.unwrap_or(1.0);
    let disperse = options.disperse.unwrap_or(true);
    let mut abs_bucket = Vec::new();
    let mut regular_buckets: BTreeMap<u8, Vec<ReviewPriorityEntry>> = BTreeMap::new();
    for entry in entries {
        if entry.priority == 0 {
            abs_bucket.push(entry.clone());
        } else {
            regular_buckets
                .entry(entry.priority)
                .or_default()
                .push(entry.clone());
        }
    }
    sort_bucket(&mut abs_bucket);
    let abs_ordered = if disperse {
        disperse_entries(abs_bucket)
    } else {
        abs_bucket
    };
    for bucket in regular_buckets.values_mut() {
        sort_bucket(bucket);
    }
    if disperse {
        for bucket in regular_buckets.values_mut() {
            let taken = std::mem::take(bucket);
            *bucket = disperse_entries(taken);
        }
    }
    let mut out = abs_ordered;
    out.extend(sample_weighted_buckets(
        regular_buckets,
        priority_ratio,
        rng,
    ));
    out
}

pub(crate) fn default_w20(profiles: &HashMap<String, DeckProfile>, deck_id: &str) -> f32 {
    profiles
        .get(deck_id)
        .and_then(|p| p.w20)
        .map(|v| v as f32)
        .unwrap_or(FSRS6_DEFAULT_WEIGHTS[20])
}

#[cfg(test)]
#[path = "review_queue_order/tests_build.rs"]
mod build_tests;
#[cfg(test)]
#[path = "review_queue_order_tests.rs"]
mod tests;

#[cfg(test)]
mod mask_tests {
    use super::*;

    fn mask_str(mask: &[bool]) -> String {
        mask.iter().map(|&b| if b { 'R' } else { 'F' }).collect()
    }

    #[test]
    fn interleave_mask_matches_exact_ratio_and_edge_cases() {
        assert_eq!(interleave_mask(0, 0), Vec::<bool>::new());
        assert_eq!(mask_str(&interleave_mask(2, 0)), "RR");
        assert_eq!(mask_str(&interleave_mask(0, 2)), "FF");
        assert_eq!(mask_str(&interleave_mask(4, 2)), "RFRRFR");
        assert_eq!(mask_str(&interleave_mask(1, 3)), "FRFF");
        // 逐点对照原 TS 公式：(j+1)*ratio < i+1 时取 fresh。
        for a in 0..=24 {
            for b in 0..=24 {
                let mask = interleave_mask(a, b);
                assert_eq!(mask.len(), a + b);
                assert_eq!(mask.iter().filter(|&&x| x).count(), a);
                assert_eq!(mask.iter().filter(|&&x| !x).count(), b);
                let ratio = (a as f64 + 1.0) / (b as f64 + 1.0);
                let (mut i, mut j) = (0usize, 0usize);
                let mut expected = Vec::new();
                while i < a || j < b {
                    if j >= b {
                        expected.push(true);
                        i += 1;
                    } else if i >= a || (j as f64 + 1.0) * ratio < i as f64 + 1.0 {
                        expected.push(false);
                        j += 1;
                    } else {
                        expected.push(true);
                        i += 1;
                    }
                }
                assert_eq!(mask, expected, "a={a}, b={b}");
            }
        }
    }
}
