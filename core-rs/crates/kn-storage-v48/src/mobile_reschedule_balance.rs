//! 仅供开启负载均衡的 FSRS-6 批量重排使用。只读数据库，预览与执行共用。
use crate::connection::map_sql_err;
use kn_domain::load_balance::{balanced_review_day, BalancedReviewDayInput};
use kn_domain::study_day::{offset_study_day_start, study_day_index, TzSpec};
use kn_fsrs6::constrained_fuzz_bounds;
use kn_kernel::KnResult;
use rusqlite::Connection;
use std::collections::HashMap;

pub(super) struct Candidate {
    pub id: String,
    pub deck: String,
    pub preset: String,
    pub before: i64,
    pub eligible: bool,
    pub base: i64,
    pub reps: i64,
    pub interval: f64,
    pub maximum: i64,
    pub easy_days: Vec<f64>,
}

// 用学习日序号做桶键，跨夏令时也无需按固定毫秒数推算。
type Loads<'a> = HashMap<&'a str, HashMap<i64, i64>>;
const LOADS: &str =
    "SELECT r.review_deck_id,r.due_at FROM json_each(?1) w CROSS JOIN review_cards r
 WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2
 AND r.due_at>=json_extract(w.value,'$[0]') AND r.due_at<json_extract(w.value,'$[1]')";

fn read_loads<'a>(
    db: &Connection,
    presets: &'a HashMap<String, String>,
    mut ranges: Vec<(i64, i64)>,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<Loads<'a>> {
    let mut loads = Loads::new();
    if ranges.is_empty() {
        return Ok(loads);
    }
    ranges.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut().filter(|last| last.1 >= start) {
            last.1 = last.1.max(end)
        } else {
            merged.push((start, end))
        }
    }
    let mut stmt = db.prepare(LOADS).map_err(map_sql_err)?;
    let mut rows = stmt
        .query([serde_json::json!(merged).to_string()])
        .map_err(map_sql_err)?;
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let deck: String = row.get(0).map_err(map_sql_err)?;
        if let Some(key) = presets.get(&deck) {
            let day = study_day_index(row.get(1).map_err(map_sql_err)?, hour, tz)?;
            *loads
                .entry(key.as_str())
                .or_default()
                .entry(day)
                .or_default() += 1;
        }
    }
    Ok(loads)
}

const RELATED:&str="WITH cards(id) AS MATERIALIZED (SELECT value FROM json_each(?1)), edges(owner,id) AS (
 SELECT c.id,e.child_id FROM cards c CROSS JOIN card_relations e WHERE e.parent_id=c.id
 UNION SELECT c.id,e.parent_id FROM cards c CROSS JOIN card_relations e WHERE e.child_id=c.id
 UNION SELECT c.id,n.parent_id FROM cards c CROSS JOIN nodes n WHERE n.id=c.id AND n.deleted_at IS NULL
 UNION SELECT c.id,n.id FROM cards c CROSS JOIN nodes n WHERE n.parent_id=c.id AND n.deleted_at IS NULL
 UNION SELECT c.id,p.prerequisite_id FROM cards c CROSS JOIN card_dependency_overrides p WHERE p.dependent_id=c.id AND p.mode='require'
 UNION SELECT c.id,p.dependent_id FROM cards c CROSS JOIN card_dependency_overrides p WHERE p.prerequisite_id=c.id AND p.mode='require')
 SELECT e.owner,r.node_id,r.due_at FROM edges e CROSS JOIN review_cards r
 WHERE r.node_id=e.id AND r.enabled=1 AND r.eligible=1 AND r.stage=2";

type Related = HashMap<String, Vec<(String, i64)>>;
fn related(db: &Connection, ids: &[&str]) -> KnResult<Related> {
    let mut result = Related::new();
    if ids.is_empty() {
        return Ok(result);
    }
    let mut stmt = db.prepare_cached(RELATED).map_err(map_sql_err)?;
    let mut rows = stmt
        .query([serde_json::json!(ids).to_string()])
        .map_err(map_sql_err)?;
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        result
            .entry(row.get(0).map_err(map_sql_err)?)
            .or_default()
            .push((
                row.get(1).map_err(map_sql_err)?,
                row.get(2).map_err(map_sql_err)?,
            ));
    }
    Ok(result)
}

pub(super) fn plan(
    db: &Connection,
    cards: &[Candidate],
    presets: &HashMap<String, String>,
    _now: i64,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<HashMap<String, i64>> {
    let mut ranges = Vec::new();
    let mut order = Vec::with_capacity(cards.len());
    let mut planned = HashMap::with_capacity(cards.len());
    for c in cards {
        let b = constrained_fuzz_bounds(c.interval, 1, c.maximum);
        if b.upper > b.lower {
            ranges.push((
                offset_study_day_start(c.base, hour, b.lower, tz)?,
                offset_study_day_start(c.base, hour, b.upper + 1, tz)?,
            ));
        }
        order.push((c, b));
        planned.insert(c.id.as_str(), None);
    }
    let mut loads = read_loads(db, presets, ranges, hour, tz)?;
    for c in cards.iter().filter(|c| c.eligible) {
        let old = study_day_index(c.before, hour, tz)?;
        let key = presets.get(&c.deck).unwrap_or(&c.preset);
        if let Some(n) = loads
            .get_mut(key.as_str())
            .and_then(|days| days.get_mut(&old))
        {
            *n = (*n - 1).max(0)
        }
    }
    order.sort_by(|(a, x), (b, y)| {
        (x.upper - x.lower)
            .cmp(&(y.upper - y.lower))
            .then_with(|| a.interval.total_cmp(&b.interval))
    });
    let mut result = HashMap::with_capacity(cards.len());
    for page in order.chunks(128) {
        let ids: Vec<_> = page
            .iter()
            .filter(|(_, b)| b.upper > b.lower)
            .map(|(c, _)| c.id.as_str())
            .collect();
        let mut edges = related(db, &ids)?;
        for (c, b) in page {
            let base = study_day_index(c.base, hour, tz)?;
            let days = loads.entry(c.preset.as_str()).or_default();
            let ideal = (c.interval.round() as i64).max(1).min(c.maximum);
            let actual = if b.upper <= b.lower {
                ideal
            } else {
                let mut related_offsets = Vec::new();
                for (id, due) in edges.remove(&c.id).unwrap_or_default() {
                    // 批内未排卡忽略，已排卡先覆盖旧日期再筛选。
                    let day = match planned.get(id.as_str()) {
                        Some(None) => continue,
                        Some(Some(day)) => *day,
                        None => study_day_index(due, hour, tz)?,
                    };
                    let offset = day - base;
                    if ((b.lower - 5).max(0)..=b.upper + 5).contains(&offset) {
                        related_offsets.push(offset)
                    }
                }
                balanced_review_day(&BalancedReviewDayInput {
                    node_id: c.id.clone(),
                    easy_days: c.easy_days.clone(),
                    lower: b.lower,
                    upper: b.upper,
                    base_now: c.base,
                    hour,
                    reps: c.reps,
                    ideal,
                    excluded_day: None,
                    related_offsets,
                    batch_size: cards.len(),
                    loads: (b.lower..=b.upper)
                        .map(|k| days.get(&(base + k)).copied().unwrap_or(0))
                        .collect(),
                    tz: tz.cloned(),
                })?
            };
            planned.insert(c.id.as_str(), Some(base + actual));
            if c.eligible {
                *days.entry(base + actual).or_default() += 1;
            }
            result.insert(c.id.clone(), actual);
        }
    }
    Ok(result)
}

#[cfg(test)]
#[path = "mobile_reschedule_balance_tests.rs"]
mod tests;
