//! 待办七级优先度排序（严格对齐桌面 rankedTodo 与安卓 todoQueueHead）。
use std::cmp::Ordering;
use std::collections::HashSet;

use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};

use crate::study_day::{day_start_ms, parse_timestamp_ms, study_day_interval, TzSpec, DAY_MS};
use crate::study_interval::js_round;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoCandidateInput {
    pub id: String,
    pub priority: Option<i32>,
    pub kind: String,
    #[serde(default)]
    pub paused: bool,
    pub action: Option<String>,
    pub interval_ms: Option<f64>,
    pub sort_days: Option<f64>,
    pub due_at: i64,
    pub algorithm_due: Option<i64>,
    pub created: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankTodoRequest {
    pub now_ms: i64,
    pub day_start_hour: u32,
    pub new_card_sort_base_days: f64,
    pub tz: Option<TzSpec>,
    pub candidates: Vec<TodoCandidateInput>,
    #[serde(default)]
    pub deferred_ids: Option<Vec<String>>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankTodoResult {
    pub ids: Vec<String>,
}

struct RankedRow {
    id: String,
    priority: i32,
    kind_rank: u8,
    late: i64,
    days: i64,
    state_rank: u8,
    last_read: u8,
    created: i64,
}

fn compare_ranked(a: &RankedRow, b: &RankedRow) -> Ordering {
    let ratio_a = i128::from(a.late) * i128::from(b.days);
    let ratio_b = i128::from(b.late) * i128::from(a.days);
    b.priority
        .cmp(&a.priority)
        .then_with(|| a.kind_rank.cmp(&b.kind_rank))
        .then_with(|| ratio_b.cmp(&ratio_a))
        .then_with(|| a.state_rank.cmp(&b.state_rank))
        .then_with(|| a.days.cmp(&b.days))
        .then_with(|| a.last_read.cmp(&b.last_read))
        .then_with(|| a.created.cmp(&b.created))
        .then_with(|| a.id.cmp(&b.id))
}

pub fn rank_todo_candidates(req: &RankTodoRequest) -> KnResult<RankTodoResult> {
    let tz = req.tz.as_ref();
    let today = day_start_ms(req.now_ms, req.day_start_hour, tz)?;
    let deferred_set: Option<HashSet<&str>> = req
        .deferred_ids
        .as_ref()
        .map(|ids| ids.iter().map(String::as_str).collect());
    let mut tail_present: HashSet<&str> = HashSet::new();
    let mut rows: Vec<RankedRow> = Vec::with_capacity(req.candidates.len());

    for c in &req.candidates {
        if let Some(def) = &deferred_set {
            if def.contains(c.id.as_str()) {
                tail_present.insert(c.id.as_str());
                continue;
            }
        }
        let due = c.algorithm_due.unwrap_or(c.due_at);
        let late = if due >= today {
            0
        } else {
            study_day_interval(due, req.now_ms, req.day_start_hour, tz)?.max(0)
        };
        let action_str = c.action.as_deref().unwrap_or("");
        let normal = action_str == "read" || action_str == "later";
        let days = if normal {
            let ivl = c.interval_ms.unwrap_or(0.0);
            (js_round(ivl / DAY_MS as f64) as i64).max(1)
        } else {
            let base = c.sort_days.unwrap_or(req.new_card_sort_base_days);
            (js_round(base) as i64).max(1)
        };
        let kind_rank = match c.kind.as_str() {
            "cloze" => {
                if c.paused {
                    0
                } else {
                    1
                }
            }
            "material" => 2,
            _ => 3,
        };
        let created = c.created.as_ref().and_then(parse_timestamp_ms).unwrap_or(0);
        rows.push(RankedRow {
            id: c.id.clone(),
            priority: c.priority.unwrap_or(5),
            kind_rank,
            late,
            days,
            state_rank: u8::from(normal),
            last_read: u8::from(action_str == "read"),
            created,
        });
    }

    rows.sort_by(compare_ranked);

    let mut ids: Vec<String> = if let Some(def_order) = &req.deferred_ids {
        if let Some(best) = rows.first() {
            vec![best.id.clone()]
        } else {
            def_order
                .iter()
                .find(|id| tail_present.contains(id.as_str()))
                .cloned()
                .into_iter()
                .collect()
        }
    } else {
        rows.into_iter().map(|r| r.id).collect()
    };

    if let Some(limit) = req.limit {
        ids.truncate(limit);
    }

    Ok(RankTodoResult { ids })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_by_priority_kind_and_overdue_ratio() {
        let tz = TzSpec::Iana("Asia/Shanghai".to_string());
        let now = 1_778_443_200_000_i64;
        let res = rank_todo_candidates(&RankTodoRequest {
            now_ms: now,
            day_start_hour: 4,
            new_card_sort_base_days: 1.0,
            tz: Some(tz),
            candidates: vec![
                TodoCandidateInput {
                    id: "topic_p5".to_string(),
                    priority: Some(5),
                    kind: "topic".to_string(),
                    paused: false,
                    action: None,
                    interval_ms: None,
                    sort_days: None,
                    due_at: now - DAY_MS,
                    algorithm_due: None,
                    created: None,
                },
                TodoCandidateInput {
                    id: "mat_p8".to_string(),
                    priority: Some(8),
                    kind: "material".to_string(),
                    paused: false,
                    action: Some("read".to_string()),
                    interval_ms: Some((2 * DAY_MS) as f64),
                    sort_days: None,
                    due_at: now - 3 * DAY_MS,
                    algorithm_due: None,
                    created: None,
                },
                TodoCandidateInput {
                    id: "cloze_p8".to_string(),
                    priority: Some(8),
                    kind: "cloze".to_string(),
                    paused: true,
                    action: None,
                    interval_ms: None,
                    sort_days: None,
                    due_at: now,
                    algorithm_due: None,
                    created: None,
                },
            ],
            deferred_ids: None,
            limit: None,
        })
        .ok();
        assert_eq!(
            res.map(|r| r.ids),
            Some(vec![
                "cloze_p8".to_string(),
                "mat_p8".to_string(),
                "topic_p5".to_string()
            ])
        );
    }
}
