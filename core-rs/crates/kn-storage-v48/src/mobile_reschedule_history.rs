//! FSRS-6 重排只接受能从当前记忆倒查到起点的评价链。
use crate::connection::map_sql_err;
use kn_domain::study_day::{parse_timestamp_ms, valid_study_date};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, Row};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const FSRS6: &str = "ts-fsrs/6.0.0:FSRS-6";
// 同毫秒按实际写入顺序回溯。重排会改到期日，故只比较记忆字段。
const SQL: &str = "SELECT l.node_id,l.reviewed_at,l.rating,l.algorithm_version,l.before_state,l.after_state,
    CASE WHEN algorithm_version='anki:historical' THEN details END,
    CASE WHEN algorithm_version='anki:historical' AND json_valid(details) THEN (
      SELECT a.raw FROM hist.anki_review_log a WHERE a.source_key=json_extract(l.details,'$.sourceKey')
        AND a.review_id=CAST(l.reviewed_at AS TEXT) AND a.node_id=l.node_id AND a.reviewed_at=l.reviewed_at
        AND a.card_id=CAST(json_extract(l.details,'$.anki.cid') AS TEXT)
    ) END
    FROM hist.review_log l WHERE node_id IN (SELECT value FROM json_each(?1)) AND undone_at IS NULL
    ORDER BY node_id DESC,reviewed_at DESC,l.rowid DESC";

fn integer(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(n as i64)
}

fn time(v: &Value) -> Option<i64> {
    if let Some(s) = v.as_str() {
        let text = s.trim();
        if !valid_study_date(text.get(..10)?) {
            return None;
        }
        if text.len() == 10 {
            return parse_timestamp_ms(&Value::String(format!("{text}T00:00:00Z")));
        }
    } else if integer(v)?.abs() > 8_640_000_000_000_000 {
        return None;
    }
    parse_timestamp_ms(v)
}

#[derive(PartialEq)]
struct Memory {
    reps: i64,
    stage: i64,
    at: i64,
    stability: f64,
    difficulty: f64,
}
impl Memory {
    fn learned(v: &Value) -> Option<Self> {
        let m = Self {
            reps: integer(&v["reps"])?,
            stage: integer(&v["state"])?,
            at: time(&v["lastReviewAt"])?,
            stability: v["stability"].as_f64()?,
            difficulty: v["difficulty"].as_f64()?,
        };
        (m.reps > 0
            && (1..=3).contains(&m.stage)
            && m.stability > 0.0
            && (1.0..=10.0).contains(&m.difficulty))
        .then_some(m)
    }
}

enum Chain {
    Native(Memory),
    Imported {
        source: String,
        card: i64,
        at: i64,
        remaining: i64,
    },
    Complete,
}

fn text<'a>(row: &'a Row<'_>, i: usize) -> Option<&'a str> {
    row.get_ref(i).ok()?.as_str().ok()
}
fn json(row: &Row<'_>, i: usize) -> Option<Value> {
    serde_json::from_str(text(row, i)?).ok()
}

fn predecessor(expected: &Memory, row: &Row<'_>, at: i64) -> Option<Chain> {
    if expected.at != at || &Memory::learned(&json(row, 5)?)? != expected {
        return None;
    }
    let prior = json(row, 4)?;
    if integer(&prior["reps"])? != expected.reps - 1 {
        return None;
    }
    if expected.reps == 1 {
        return (prior["lastReviewAt"].is_null() && integer(&prior["state"])? == 0)
            .then_some(Chain::Complete);
    }
    let m = Memory::learned(&prior)?;
    (m.at <= at).then_some(Chain::Native(m))
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

// Anki 无逐次记忆快照，用同来源同卡的原始记录核实剩余次数。
fn imported(expected: &Chain, row: &Row<'_>, at: i64, rating: i64) -> Option<Chain> {
    if text(row, 4) != Some("null") || text(row, 5) != Some("null") {
        return None;
    }
    let details = json(row, 6)?;
    let raw = json(row, 7)?;
    let source = details["sourceKey"].as_str()?;
    let anki = &details["anki"];
    let card = integer(&anki["cid"])?;
    let kind = integer(&anki["type"])?;
    if source.trim().is_empty()
        || truthy(&details["shortTermRepeat"])
        || card <= 0
        || integer(&anki["id"])? != at
        || integer(&anki["ease"])? != rating
        || !(0..=3).contains(&kind)
        || (kind == 3 && anki["factor"].as_f64()? <= 0.0)
    {
        return None;
    }
    for key in ["cid", "id", "ease", "type", "factor", "ivl", "lastIvl"] {
        match (raw.get(key), anki.get(key)) {
            (Some(a), Some(b)) if a.is_number() && a.as_f64() == b.as_f64() => (),
            (a, b) if a == b && !a.is_some_and(|v| v.is_array() || v.is_object()) => (),
            _ => return None,
        }
    }
    let count = match expected {
        Chain::Native(m) if m.at == at || Some(m.at) == at.div_euclid(1000).checked_mul(1000) => {
            m.reps
        }
        Chain::Imported {
            source: s,
            card: c,
            at: t,
            remaining,
        } if s == source && *c == card && *t > at => *remaining,
        _ => return None,
    };
    Some(if count == 1 {
        Chain::Complete
    } else {
        Chain::Imported {
            source: source.to_owned(),
            card,
            at,
            remaining: count - 1,
        }
    })
}

fn step(expected: &Chain, row: &Row<'_>) -> Option<Chain> {
    let at = row.get::<_, i64>(1).ok()?;
    let rating = row.get::<_, i64>(2).ok()?;
    if !(1..=4).contains(&rating) {
        return None;
    }
    match (text(row, 3)?, expected) {
        (FSRS6, Chain::Native(m)) => predecessor(m, row, at),
        ("anki:historical", _) => imported(expected, row, at, rating),
        _ => None,
    }
}

pub(super) fn verified(db: &Connection, cards: &[(String, Value)]) -> KnResult<HashSet<String>> {
    let mut pending = HashMap::new();
    let mut verified = HashSet::new();
    for (id, state) in cards {
        if let Some(m) = Memory::learned(state).filter(|m| m.stage == 2) {
            pending.insert(id.as_str(), Chain::Native(m));
        }
    }
    if pending.is_empty() {
        return Ok(verified);
    }
    let ids = serde_json::to_string(&pending.keys().collect::<Vec<_>>())
        .map_err(|e| KnError::InvalidInput(e.to_string()))?;
    let mut stmt = db.prepare_cached(SQL).map_err(map_sql_err)?;
    let mut rows = stmt.query([ids]).map_err(map_sql_err)?;
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let id = row.get::<_, String>(0).map_err(map_sql_err)?;
        let Some(current) = pending.get_mut(id.as_str()) else {
            continue;
        };
        match step(current, row) {
            Some(Chain::Complete) => {
                pending.remove(id.as_str());
                verified.insert(id);
            }
            Some(next) => *current = next,
            None => {
                pending.remove(id.as_str());
            }
        }
        if pending.is_empty() {
            break;
        }
    }
    Ok(verified)
}

#[cfg(test)]
#[path = "mobile_reschedule_history_tests.rs"]
mod tests;
