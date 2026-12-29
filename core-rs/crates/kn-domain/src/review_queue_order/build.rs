//! 构建完整复习队列（对齐桌面 `buildQueue`/`collectCandidates`）：配额候选截断、补齐先修与终审。
use std::collections::{HashMap, HashSet};

use kn_kernel::KnResult;

use super::{
    order_candidates, BuildQueueInput, DeckProfile, FolderProfile, ReviewQueueCandidate,
    ReviewQueueOrderInput,
};
use crate::prerequisites::prioritize_prerequisites;
use crate::quota::{compute_daily_slots, DailySlotEntry};

fn quota_chain(
    folders: &HashMap<String, FolderProfile>,
    profiles: &HashMap<String, DeckProfile>,
    active_folder_id: Option<&str>,
    active_mode: &str,
    folder_id: Option<&str>,
) -> Vec<Option<String>> {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = folder_id;
    while let Some(id) = cursor {
        if !folders.contains_key(id) || !seen.insert(id) {
            break;
        }
        chain.push(Some(id.to_string()));
        cursor = folders.get(id).and_then(|f| f.parent_id.as_deref());
    }
    let has_override = folder_id
        .and_then(|id| profiles.get(id))
        .map(|p| p.has_reading_override)
        .unwrap_or(false);
    if active_folder_id.is_none() || (active_mode == "reading" && !has_override) {
        chain.push(None);
    }
    chain
}

fn has_remaining(slot: &DailySlotEntry, kind: &str) -> bool {
    let value = if kind == "new" {
        slot.new_remaining
    } else {
        slot.review_remaining
    };
    value.map(|v| v > 0).unwrap_or(true)
}

fn min_opt(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn decrement_slot(slot: &mut DailySlotEntry, kind: &str, ignore_review_limit: bool) {
    if kind == "new" {
        if let Some(v) = slot.new_remaining.as_mut() {
            *v -= 1;
        }
    } else {
        if let Some(v) = slot.review_remaining.as_mut() {
            *v -= 1;
        }
        if !ignore_review_limit {
            slot.new_remaining = min_opt(slot.new_remaining, slot.review_remaining);
        }
    }
}

struct AcceptContext<'a> {
    folders: &'a HashMap<String, FolderProfile>,
    profiles: &'a HashMap<String, DeckProfile>,
    active_folder_id: Option<&'a str>,
    active_mode: &'a str,
    ignore_review_limit: bool,
}

fn accept_candidate(
    row: &ReviewQueueCandidate,
    slots: &mut HashMap<Option<String>, DailySlotEntry>,
    ctx: &AcceptContext<'_>,
    present: &mut HashSet<String>,
    limited: &mut Vec<ReviewQueueCandidate>,
) -> bool {
    if present.contains(&row.id) {
        return false;
    }
    let day_learning = row.day_learning.unwrap_or(0);
    if row.stage == 0 || row.stage == 2 || day_learning == 1 {
        let kind = if row.stage == 0 { "new" } else { "review" };
        let chain = quota_chain(
            ctx.folders,
            ctx.profiles,
            ctx.active_folder_id,
            ctx.active_mode,
            row.review_deck_id.as_deref(),
        );
        let mut resolved: Vec<DailySlotEntry> = chain
            .iter()
            .map(|id| {
                slots.get(id).cloned().unwrap_or_else(|| DailySlotEntry {
                    id: id.clone(),
                    new_remaining: None,
                    review_remaining: None,
                    reading_remaining: None,
                })
            })
            .collect();
        if resolved.iter().any(|slot| !has_remaining(slot, kind)) {
            return false;
        }
        for slot in &mut resolved {
            decrement_slot(slot, kind, ctx.ignore_review_limit);
        }
        for (id, slot) in chain.iter().zip(resolved) {
            slots.insert(id.clone(), slot);
        }
    }
    present.insert(row.id.clone());
    limited.push(row.clone());
    true
}

/// 构建完整复习队列：配额截断候选、补齐缺失先修、排序混排、先修拓扑终审。
pub fn build_queue(input: &BuildQueueInput) -> KnResult<Vec<String>> {
    let slot_entries = compute_daily_slots(&input.quota)?;
    let mut slots: HashMap<Option<String>, DailySlotEntry> = slot_entries
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let mut present = HashSet::new();
    let mut limited = Vec::new();
    let active_mode = input.active_mode.as_deref().unwrap_or("cards");
    let review_order = input.settings.review_order.as_deref();
    let review_cap = if matches!(review_order, Some("due" | "dueThenDeck")) {
        500
    } else {
        2000
    };
    let mut s13: Vec<&ReviewQueueCandidate> = input
        .candidates
        .iter()
        .filter(|r| r.stage == 1 || r.stage == 3)
        .collect();
    let mut s2: Vec<&ReviewQueueCandidate> =
        input.candidates.iter().filter(|r| r.stage == 2).collect();
    let mut s0: Vec<&ReviewQueueCandidate> =
        input.candidates.iter().filter(|r| r.stage == 0).collect();
    for stream in [&mut s13, &mut s2, &mut s0] {
        stream.sort_by(|a, b| a.due_at.cmp(&b.due_at).then_with(|| a.id.cmp(&b.id)));
    }
    let mut missing: Vec<&ReviewQueueCandidate> = input.missing_prerequisites.iter().collect();
    missing.sort_by(|a, b| a.due_at.cmp(&b.due_at).then_with(|| a.id.cmp(&b.id)));
    let ctx = AcceptContext {
        folders: &input.folders,
        profiles: &input.profiles,
        active_folder_id: input.active_folder_id.as_deref(),
        active_mode,
        ignore_review_limit: input.settings.new_cards_ignore_review_limit,
    };
    let streams: [(Vec<&ReviewQueueCandidate>, usize); 3] =
        [(s13, 500), (s2, review_cap), (s0, 500)];
    for (stream, cap) in streams {
        let mut taken = 0usize;
        for row in stream {
            if accept_candidate(row, &mut slots, &ctx, &mut present, &mut limited) {
                taken += 1;
                if taken >= cap {
                    break;
                }
            }
        }
    }
    for row in missing {
        accept_candidate(row, &mut slots, &ctx, &mut present, &mut limited);
    }
    let ordered = order_candidates(&ReviewQueueOrderInput {
        now_ms: input.now_ms,
        tz: input.tz.clone(),
        settings: input.settings.clone(),
        folders: input.folders.clone(),
        profiles: input.profiles.clone(),
        candidates: limited,
    })?;
    Ok(prioritize_prerequisites(&ordered, &input.edges))
}
