//! 手动先修 DAG 达标判定、动态回锁传递与同日先子后父稳定拓扑排序（跨端唯一实现）。
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};

use crate::study_day::{
    parse_timestamp_ms, scheduled_interval_days, ScheduledIntervalState, TzSpec,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrereqEdge {
    pub prerequisite_id: String,
    pub dependent_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MasteryCardInput {
    pub id: String,
    pub kind: String,
    pub review_enabled: bool,
    pub has_state: bool,
    #[serde(default)]
    pub hold: bool,
    #[serde(default)]
    pub buried_until: i64,
    pub stage: i32,
    pub due_at: i64,
    pub last_review_at: Option<serde_json::Value>,
    pub final_interval_days: Option<f64>,
    pub scheduled_days: Option<f64>,
    pub state_due_at: Option<serde_json::Value>,
    pub review_days_threshold: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputePrereqGraphInput {
    pub now_ms: i64,
    pub day_start_hour: u32,
    pub tz: Option<TzSpec>,
    pub edges: Vec<PrereqEdge>,
    pub cards: Vec<MasteryCardInput>,
    #[serde(default)]
    pub present_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputePrereqGraphOutput {
    pub mastered_ids: Vec<String>,
    pub blocked_ids: Vec<String>,
    pub missing_prereq_ids: Vec<String>,
}

/// 三条件缺一不可的先修达标判定（对齐桌面 CardDependencies.isMasteredRow 与安卓 ScalePrereq）。
pub fn is_mastered_card(
    card: &MasteryCardInput,
    now_ms: i64,
    day_start_hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<bool> {
    if card.kind != "cloze" || !card.review_enabled || !card.has_state || card.hold {
        return Ok(false);
    }
    if card.buried_until > now_ms || card.stage != 2 {
        return Ok(false);
    }
    let Some(last_ms) = card.last_review_at.as_ref().and_then(parse_timestamp_ms) else {
        return Ok(false);
    };
    let state = ScheduledIntervalState {
        final_interval_days: card.final_interval_days,
        scheduled_days: card.scheduled_days,
        state: Some(card.stage),
        day_learning: None,
        last_review_at: Some(serde_json::Value::Number(last_ms.into())),
        due_at: card.state_due_at.clone(),
    };
    let interval = scheduled_interval_days(&state, card.due_at, day_start_hour, tz)?;
    Ok(interval.is_finite() && interval >= card.review_days_threshold)
}

/// 批量计算先修达标集合、向上传递动态回锁集合及缺失先修子卡集合。
pub fn compute_prereq_graph(input: &ComputePrereqGraphInput) -> KnResult<ComputePrereqGraphOutput> {
    let tz = input.tz.as_ref();
    let mut card_map: HashMap<&str, &MasteryCardInput> = HashMap::with_capacity(input.cards.len());
    for c in &input.cards {
        card_map.insert(c.id.as_str(), c);
    }

    let mut mastered_set: HashSet<&str> = HashSet::new();
    for c in &input.cards {
        if is_mastered_card(c, input.now_ms, input.day_start_hour, tz)? {
            mastered_set.insert(c.id.as_str());
        }
    }

    let mut downstream: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut upstream: HashMap<&str, Vec<&str>> = HashMap::new();
    for e in &input.edges {
        if e.prerequisite_id == e.dependent_id {
            continue;
        }
        downstream
            .entry(e.prerequisite_id.as_str())
            .or_default()
            .push(e.dependent_id.as_str());
        upstream
            .entry(e.dependent_id.as_str())
            .or_default()
            .push(e.prerequisite_id.as_str());
    }

    let mut blocked_set: HashSet<&str> = HashSet::new();
    let mut queue: Vec<&str> = Vec::new();
    for (&prereq_id, children) in &downstream {
        let is_mastered = card_map.contains_key(prereq_id) && mastered_set.contains(prereq_id);
        if !is_mastered {
            for &dep in children {
                if blocked_set.insert(dep) {
                    queue.push(dep);
                }
            }
        }
    }

    // 向上传递动态回锁
    let mut head = 0usize;
    while head < queue.len() {
        let id = queue[head];
        head += 1;
        if let Some(children) = downstream.get(id) {
            for &dep in children {
                if blocked_set.insert(dep) {
                    queue.push(dep);
                }
            }
        }
    }

    // 递归补齐已入窗候选卡的缺失先修子卡
    let present_set: HashSet<&str> = input.present_ids.iter().map(String::as_str).collect();
    let mut missing_set: HashSet<&str> = HashSet::new();
    let mut missing_ids: Vec<String> = Vec::new();
    let mut walk: Vec<&str> = input.present_ids.iter().map(String::as_str).collect();
    while let Some(cur) = walk.pop() {
        if let Some(prereqs) = upstream.get(cur) {
            for &child in prereqs {
                if !present_set.contains(child) && missing_set.insert(child) {
                    missing_ids.push(child.to_string());
                    walk.push(child);
                }
            }
        }
    }

    let mut mastered_ids: Vec<String> = mastered_set.into_iter().map(str::to_string).collect();
    mastered_ids.sort();
    let mut blocked_ids: Vec<String> = blocked_set.into_iter().map(str::to_string).collect();
    blocked_ids.sort();

    Ok(ComputePrereqGraphOutput {
        mastered_ids,
        blocked_ids,
        missing_prereq_ids: missing_ids,
    })
}

/// 稳定拓扑序：同日都出卡时先出先修子卡、再出先修父卡，无约束卡片严格保持原顺序（O((V+E) log V)）。
pub fn prioritize_prerequisites(ids: &[String], edges: &[PrereqEdge]) -> Vec<String> {
    let n = ids.len();
    if n < 2 || edges.is_empty() {
        return ids.to_vec();
    }
    let mut index_of: HashMap<&str, usize> = HashMap::with_capacity(n);
    for (i, id) in ids.iter().enumerate() {
        index_of.entry(id.as_str()).or_insert(i);
    }
    let mut indegree = vec![0usize; n];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut constrained = false;
    for e in edges {
        if e.prerequisite_id == e.dependent_id {
            continue;
        }
        if let (Some(&c_idx), Some(&p_idx)) = (
            index_of.get(e.prerequisite_id.as_str()),
            index_of.get(e.dependent_id.as_str()),
        ) {
            if c_idx != p_idx {
                dependents[c_idx].push(p_idx);
                indegree[p_idx] += 1;
                constrained = true;
            }
        }
    }
    if !constrained {
        return ids.to_vec();
    }

    let mut ready: BinaryHeap<Reverse<usize>> = BinaryHeap::new();
    for (i, &deg) in indegree.iter().enumerate() {
        if deg == 0 {
            ready.push(Reverse(i));
        }
    }

    let mut out = Vec::with_capacity(n);
    let mut emitted = vec![false; n];
    while let Some(Reverse(idx)) = ready.pop() {
        emitted[idx] = true;
        out.push(ids[idx].clone());
        for &p_idx in &dependents[idx] {
            indegree[p_idx] -= 1;
            if indegree[p_idx] == 0 {
                ready.push(Reverse(p_idx));
            }
        }
    }
    // 兜底处理残留环，保持原相对顺序
    if out.len() < n {
        for (i, done) in emitted.iter().enumerate() {
            if !done {
                out.push(ids[i].clone());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_topo_order_preserves_unconstrained_and_promotes_prereqs() {
        let ids: Vec<String> = ["parent", "free", "child"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let edges = vec![PrereqEdge {
            prerequisite_id: "child".to_string(),
            dependent_id: "parent".to_string(),
        }];
        let ordered = prioritize_prerequisites(&ids, &edges);
        assert_eq!(ordered, vec!["free", "child", "parent"]);
    }

    #[test]
    fn transitive_blocking_propagates_upward() {
        let tz = TzSpec::Iana("Asia/Shanghai".to_string());
        let now = 1_778_443_200_000_i64;
        let out = compute_prereq_graph(&ComputePrereqGraphInput {
            now_ms: now,
            day_start_hour: 4,
            tz: Some(tz),
            edges: vec![
                PrereqEdge {
                    prerequisite_id: "a".to_string(),
                    dependent_id: "b".to_string(),
                },
                PrereqEdge {
                    prerequisite_id: "b".to_string(),
                    dependent_id: "c".to_string(),
                },
            ],
            cards: vec![
                MasteryCardInput {
                    id: "a".to_string(),
                    kind: "cloze".to_string(),
                    review_enabled: true,
                    has_state: true,
                    hold: false,
                    buried_until: 0,
                    stage: 1, // not mastered
                    due_at: now,
                    last_review_at: Some(serde_json::Value::Number((now - 1000).into())),
                    final_interval_days: Some(1.0),
                    scheduled_days: Some(1.0),
                    state_due_at: None,
                    review_days_threshold: 4.0,
                },
                MasteryCardInput {
                    id: "b".to_string(),
                    kind: "cloze".to_string(),
                    review_enabled: true,
                    has_state: true,
                    hold: false,
                    buried_until: 0,
                    stage: 2,
                    due_at: now + 10 * 86_400_000,
                    last_review_at: Some(serde_json::Value::Number(now.into())),
                    final_interval_days: Some(10.0),
                    scheduled_days: Some(10.0),
                    state_due_at: None,
                    review_days_threshold: 4.0,
                },
            ],
            present_ids: vec!["c".to_string()],
        })
        .ok();
        assert!(out.is_some());
        if let Some(g) = out {
            assert_eq!(g.mastered_ids, vec!["b"]);
            assert_eq!(g.blocked_ids, vec!["b", "c"]);
            assert!(g.missing_prereq_ids.contains(&"b".to_string()));
            assert!(g.missing_prereq_ids.contains(&"a".to_string()));
        }
    }
}
