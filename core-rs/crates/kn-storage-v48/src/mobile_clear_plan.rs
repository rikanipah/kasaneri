//! 归零评价的本地令牌和跨端证据。原始行绑定令牌，规范化事实绑定交换摘要。
use crate::connection::map_sql_err;
use crate::mobile_reset::receipts::{encode, hash, local_clear_id};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const BASE: &str = r#"SELECT r.revision,r.state,r.review_deck_id,r.algorithm_version,r.due_at
    FROM review_cards r JOIN nodes n ON n.id=r.node_id JOIN reading_state s ON s.node_id=n.id
    JOIN hist.study_operations c ON c.node_id=n.id AND c.session_id=?1 AND c.event_id=?2
    WHERE n.id=?3 AND n.kind='cloze' AND n.deleted_at IS NULL AND c.undone_at IS NULL
      AND r.enabled=1 AND r.stage=0 AND r.reps=0 AND r.last_review_at IS NULL AND r.buried_until=0
      AND s.enabled=0 AND s.last_read_at IS NULL AND s.reps=0 AND r.due_at=c.reviewed_at
      AND NOT EXISTS (SELECT 1 FROM node_tags WHERE node_id=n.id AND tag IN ('hold','buried','leech','later'))
      AND NOT EXISTS (SELECT 1 FROM hist.review_log WHERE node_id=n.id)
      AND NOT EXISTS (SELECT 1 FROM hist.reading_log WHERE node_id=n.id)
      AND NOT EXISTS (SELECT 1 FROM hist.study_operations WHERE node_id=n.id AND event_id<>c.event_id)"#;
const FREE: &str = r#"SELECT 1 FROM sync_op_stream WHERE event_id=?1
    UNION ALL SELECT 1 FROM hist.review_log WHERE event_id=?1
    UNION ALL SELECT 1 FROM hist.reading_log WHERE event_id=?1
    UNION ALL SELECT 1 FROM hist.study_operations WHERE event_id=?1
    UNION ALL SELECT 1 FROM settings WHERE key IN ('clearRatingResolved:'||?1,'clearedReviewOwner:'||?1) LIMIT 1"#;
pub(super) const KNOWN: &str = r#"SELECT 1 FROM sync_op_stream WHERE event_id=?1 AND kind='review'
    AND EXISTS (SELECT 1 FROM settings WHERE key='clearedReviewOwner:'||?1 AND value=json_quote(?2))
    AND NOT EXISTS (SELECT 1 FROM hist.review_log WHERE event_id=?1)"#;

pub(super) fn changed() -> KnError {
    KnError::InvalidInput("清除冲突已变化，请刷新后再试。".into())
}
pub(super) struct Entry {
    pub key: String,
    pub raw: String,
    pub evidence: Value,
}
pub(super) struct Plan {
    pub card: String,
    pub clear: Option<String>,
    pub token: String,
    pub free: bool,
    pub facts: Option<Vec<Value>>,
    pub entries: Vec<Entry>,
}
impl Plan {
    pub fn proof(&self) -> KnResult<Option<String>> {
        let Some(clear) = &self.clear else {
            return Ok(None);
        };
        if !self.free || self.entries.iter().any(|e| e.evidence["clearId"] != *clear) {
            return Ok(None);
        }
        evidence_digest(&self.card, clear, &self.entries).map(Some)
    }
}
pub(super) fn evidence_digest(card: &str, clear: &str, entries: &[Entry]) -> KnResult<String> {
    let mut sorted = Vec::new();
    for e in entries {
        let mut v = e.evidence.clone();
        v.sort_all_objects();
        sorted.push(encode(&v)?);
    }
    sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    hash(&("clear-rating-v1", card, clear, sorted))
}
pub(super) fn rows(db: &Connection, pattern: &str) -> KnResult<Vec<Entry>> {
    let mut stmt = db
        .prepare("SELECT key,value FROM settings WHERE key GLOB ? ORDER BY key")
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([pattern], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(map_sql_err)?;
    rows.map(|r| {
        let (key, raw) = r.map_err(map_sql_err)?;
        let evidence = serde_json::from_str(&raw).map_err(|_| changed())?;
        Ok(Entry { key, raw, evidence })
    })
    .collect()
}
pub(super) fn plans(db: &Connection, only: Option<&str>) -> KnResult<Vec<Plan>> {
    let mut groups: Vec<(String, Vec<Entry>)> = vec![];
    let mut positions = HashMap::new();
    for entry in rows(db, "clearRatingPending:*")? {
        let fact = &entry.evidence["fact"];
        let card = fact["cardId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(changed)?;
        if entry.key.strip_prefix("clearRatingPending:") != fact["eventId"].as_str() {
            return Err(changed());
        }
        if only.is_some_and(|id| id != card) {
            continue;
        }
        let pos = *positions.entry(card.to_owned()).or_insert_with(|| {
            groups.push((card.to_owned(), vec![]));
            groups.len() - 1
        });
        groups[pos].1.push(entry);
    }
    groups
        .into_iter()
        .map(|(card, entries)| plan(db, card, entries, false))
        .collect()
}
pub(super) fn event(s: &str) -> bool {
    (8..=80).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_:".contains(&c))
}
pub(super) fn clear_id(s: &str) -> bool {
    s.len() == 42
        && s.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("clear:"))
        && s[6..].bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}
pub(super) fn plan(
    db: &Connection,
    card: String,
    entries: Vec<Entry>,
    retired: bool,
) -> KnResult<Plan> {
    let clear = local_clear_id(db, &card)?;
    let base = if let Some(id) = &clear {
        db.query_row(BASE,["study-clear-v1",id,&card],|r|Ok(json!({"revision":r.get::<_,i64>(0)?,"state":r.get::<_,String>(1)?,"review_deck_id":r.get::<_,Option<String>>(2)?,"algorithm_version":r.get::<_,Option<String>>(3)?,"due_at":r.get::<_,i64>(4)?}))).optional().map_err(map_sql_err)?
    } else {
        None
    };
    let mut h = Sha256::new();
    h.update(encode(&(&card, &clear, &base))?);
    let mut free = true;
    let mut stmt = db.prepare_cached(FREE).map_err(map_sql_err)?;
    for e in &entries {
        h.update(encode(&(&e.key, &e.raw))?);
        let id = e.evidence["fact"]["eventId"].as_str().ok_or_else(changed)?;
        free &= event(id)
            && if retired {
                db.prepare_cached(KNOWN)
                    .map_err(map_sql_err)?
                    .exists([id, &card])
                    .map_err(map_sql_err)?
                    && crate::mobile_reset::history::setting(
                        db,
                        &format!("clearRatingResolved:{id}"),
                    )?
                    .is_none()
            } else {
                !stmt.exists([id]).map_err(map_sql_err)?
            };
    }
    let facts = match &clear {
        Some(id) if free && base.is_some() => ordered(db, &card, id, &entries)?,
        _ => None,
    };
    Ok(Plan {
        card,
        clear,
        token: format!("{:x}", h.finalize()),
        free,
        facts,
        entries,
    })
}
// 单链可以同毫秒，分叉、环、未知前驱或跨代证据均不可重算。
fn ordered(
    db: &Connection,
    card: &str,
    clear: &str,
    entries: &[Entry],
) -> KnResult<Option<Vec<Value>>> {
    let observed = &entries[0].evidence["fact"]["seen"]["clearId"];
    if observed == clear || !(observed.is_null() || observed.as_str().is_some_and(clear_id)) {
        return Ok(None);
    }
    let ids: HashSet<_> = entries
        .iter()
        .filter_map(|e| e.evidence["fact"]["eventId"].as_str())
        .collect();
    let mut next = HashMap::new();
    let mut root = None;
    for e in entries {
        let v = &e.evidence;
        let f = &v["fact"];
        let seen = &f["seen"];
        if v["clearId"] != clear
            || v["disputed"] != false
            || v.get("contradiction").is_some()
            || f.get("undoneAt") != Some(&Value::Null)
            || seen.get("clearId") != Some(observed)
            || !matches!(f["at"].as_i64(), Some(1..=253402207200000))
            || !matches!(f["rating"].as_i64(), Some(1..=4))
        {
            return Ok(None);
        }
        let prev = match seen.get("previous") {
            Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            _ => return Ok(None),
        };
        if next.insert(prev, f).is_some() {
            return Ok(None);
        }
        if !prev.is_some_and(|p| ids.contains(p)) {
            if root.replace(prev).is_some() {
                return Ok(None);
            }
            if let Some(p) = prev {
                if !event(p)
                    || !db
                        .prepare_cached(KNOWN)
                        .map_err(map_sql_err)?
                        .exists([p, card])
                        .map_err(map_sql_err)?
                {
                    return Ok(None);
                }
            }
        }
    }
    let Some(mut cursor) = root else {
        return Ok(None);
    };
    let mut out = vec![];
    let mut last = 0;
    while let Some(f) = next.remove(&cursor) {
        let at = f["at"].as_i64().ok_or_else(changed)?;
        if at < last {
            return Ok(None);
        }
        last = at;
        cursor = f["eventId"].as_str();
        out.push(json!({"eventId":cursor,"at":at,"rating":f["rating"]}));
    }
    Ok(next.is_empty().then_some(out))
}
