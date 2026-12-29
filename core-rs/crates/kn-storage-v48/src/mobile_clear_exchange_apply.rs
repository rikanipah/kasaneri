//! 清除凭据交换的基线指纹、附加评分核对与入站应用（对齐桌面 clear-exchange.ts）。
use crate::connection::map_sql_err;
use crate::mobile_reset::history::{
    clear_history, deck_of, deck_version, del, drop_card_undo, fresh_review, put, schedule,
    set_origin, setting, write_schedule,
};
use crate::mobile_reset::receipts::{
    baseline, encode, hash, local_clear_id, valid_time, Base, Core, Identity, Marker, UNRESOLVED,
};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::Digest;

pub(super) const COMPETING: &str = r#"SELECT key,value FROM settings WHERE key GLOB 'clearMarkerPending:*' AND key<>?
    AND json_extract(value,'$.marker.cardId')=? AND json_extract(value,'$.marker.previous') IS ?"#;
const REVIEWS: &str = r#"SELECT event_id AS event,reviewed_at AS at,rating,undone_at AS undone,
    CASE WHEN json_valid(details) THEN json_extract(details,'$.clearObservation') END AS observed
    FROM hist.review_log WHERE node_id=? ORDER BY rowid"#;
const RELEASE: &str = r#"UPDATE settings SET key='syncPendingOp:'||json_extract(value,'$.id')
    WHERE key GLOB ? AND key=?||json_extract(value,'$.id') AND json_extract(value,'$.nodeId')=?"#;

type Review = (String, i64, i64, Option<i64>, Option<String>);

pub(crate) fn get_json(db: &Connection, key: &str) -> KnResult<Option<Value>> {
    Ok(setting(db, key)?.and_then(|raw| serde_json::from_str(&raw).ok()))
}

pub(super) fn set_json(db: &Connection, key: &str, value: &Value) -> KnResult<()> {
    put(db, key, &encode(value)?)
}

pub(super) fn core_marker(marker: &Marker) -> Core {
    Core {
        card_id: marker.core.card_id.clone(),
        clear_id: marker.core.clear_id.clone(),
        previous: marker.core.previous.clone(),
        at: marker.core.at,
        digest: marker.core.digest.clone(),
        review_count: marker.core.review_count,
        reset_priority: marker.core.reset_priority,
    }
}

pub(super) fn competing(
    db: &Connection,
    card_id: &str,
    previous: Option<&str>,
    clear_id: &str,
) -> KnResult<Vec<(String, Value)>> {
    let mut stmt = db.prepare(COMPETING).map_err(map_sql_err)?;
    let rows = stmt
        .query_map(
            params![format!("clearMarkerPending:{clear_id}"), card_id, previous],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        let (key, raw) = row.map_err(map_sql_err)?;
        if let Ok(value) = serde_json::from_str(&raw) {
            out.push((key, value));
        }
    }
    Ok(out)
}

pub(crate) fn reviews(db: &Connection, card_id: &str) -> KnResult<Vec<Review>> {
    let mut stmt = db.prepare(REVIEWS).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([card_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

fn eligible(base: &Base, db: &Connection, card_id: &str) -> KnResult<bool> {
    if base.identity.kind != "cloze"
        || base.identity.review != Some(1)
        || base.identity.push != 0
        || base.identity.held != 0
    {
        return Ok(false);
    }
    Ok(db
        .query_row(
            UNRESOLVED,
            [card_id, "study-clear-v1", card_id, card_id, card_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(map_sql_err)?
        .is_none())
}

pub(super) fn fingerprint_reviews(core: &Core, base: &Base) -> KnResult<String> {
    let mut h = sha2::Sha256::new();
    h.update(encode(&(
        &core.card_id,
        &core.clear_id,
        &core.previous,
        core.at,
        core.review_count,
        &base.identity,
        &base.ledger,
    ))?);
    if let Some(priority) = core.reset_priority {
        h.update(encode(&("priority", priority))?);
    }
    let mut sorted: Vec<_> = base.reviews.iter().take(core.review_count).collect();
    sorted.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    for rating in &sorted {
        h.update(encode(rating)?);
    }
    Ok(format!("{:x}", h.finalize()))
}

fn origin_hash(card_id: &str, clear_id: &str, base: &Base) -> KnResult<String> {
    fingerprint_reviews(
        &Core {
            card_id: card_id.to_owned(),
            clear_id: clear_id.to_owned(),
            previous: None,
            at: 0,
            digest: String::new(),
            review_count: base.reviews.len(),
            reset_priority: None,
        },
        base,
    )
}

fn link_proof(marker: &Marker, receipt: &str, origin: &str) -> KnResult<String> {
    hash(&(&core_marker(marker), receipt, origin))
}

fn matches_first_clear(db: &Connection, marker: &Marker, base: &Base) -> KnResult<bool> {
    let Some(previous) = marker.core.previous.as_deref() else {
        return Ok(false);
    };
    let Some(link) = &marker.continuity else {
        return Ok(false);
    };
    if marker.core.review_count != 0
        || get_json(db, &format!("clearMarkerPending:{previous}"))?.is_some()
        || !competing(db, &marker.core.card_id, None, &marker.core.clear_id)?.is_empty()
        || !eligible(base, db, &marker.core.card_id)?
    {
        return Ok(false);
    }
    if link_proof(
        marker,
        &link.receipt,
        &origin_hash(&marker.core.card_id, previous, base)?,
    )? != link.proof
    {
        return Ok(false);
    }
    let mut attempt = core_marker(marker);
    attempt.previous = None;
    attempt.reset_priority = None;
    for priority in 1..=10 {
        let cleared = Base {
            identity: Identity {
                kind: base.identity.kind.clone(),
                priority: Some(priority),
                review: base.identity.review,
                push: base.identity.push,
                deck: base.identity.deck.clone(),
                held: base.identity.held,
            },
            ledger: Vec::new(),
            reviews: Vec::new(),
            eligible: base.eligible,
        };
        // 旧凭据省略优先度，始终表示 5，保持原摘要不变。
        if fingerprint_reviews(&attempt, &cleared)? == marker.core.digest {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 对齐桌面 `extras`：接收端额外评分必须是连续、无撤销且观察过相同前代的后缀。
pub(crate) fn extras(
    db: &Connection,
    marker: &Marker,
    expected: usize,
) -> KnResult<Option<Vec<String>>> {
    let card_id = &marker.core.card_id;
    let previous = marker.core.previous.as_deref();
    let local = local_clear_id(db, card_id)?;
    if !competing(db, card_id, previous, &marker.core.clear_id)?.is_empty() {
        return Ok(None);
    }
    let mut base = baseline(db, card_id).map_err(map_sql_err)?;
    // 收据只覆盖归零前的前缀。先按账本行序截断，再按事件号排序。
    let rows = reviews(db, card_id)?;
    base.reviews = rows.iter().map(|r| (r.0.clone(), r.1, r.2, r.3)).collect();
    if base.identity.held != 0 || !eligible(&base, db, card_id)? {
        return Ok(None);
    }
    let mut review_count = marker.core.review_count;
    if previous == local.as_deref() {
        if base.reviews.len() < review_count
            || fingerprint_reviews(&marker.core, &base)? != marker.core.digest
        {
            return Ok(None);
        }
    } else {
        if local.is_some() || expected > base.reviews.len() {
            return Ok(None);
        }
        review_count = base.reviews.len() - expected;
        let slice = Base {
            identity: base.identity.clone(),
            ledger: base.ledger.clone(),
            reviews: base.reviews[..review_count].to_vec(),
            eligible: base.eligible,
        };
        if !matches_first_clear(db, marker, &slice)? {
            return Ok(None);
        }
    }
    if base.reviews.len() == review_count {
        return Ok(Some(Vec::new()));
    }
    if base.identity.kind != "cloze" || base.identity.review != Some(1) || base.identity.push != 0 {
        return Ok(None);
    }
    let mut prior: Option<String> = None;
    for row in rows.iter().take(review_count) {
        if row.3.is_none() {
            prior = Some(row.0.clone());
        }
    }
    let mut last = 0;
    let mut ids = Vec::new();
    for row in rows.iter().skip(review_count) {
        if !valid_time(row.1) || row.1 < last || row.3.is_some() || ![1, 2, 3, 4].contains(&row.2) {
            return Ok(None);
        }
        let Some(observed) = &row.4 else {
            return Ok(None);
        };
        let Ok(seen) = serde_json::from_str::<Value>(observed) else {
            return Ok(None);
        };
        if seen["cardId"].as_str() != Some(card_id.as_str())
            || seen["eventId"].as_str() != Some(row.0.as_str())
            || seen["clearId"].as_str() != local.as_deref()
            || seen["previous"].as_str() != prior.as_deref()
        {
            return Ok(None);
        }
        last = row.1;
        prior = Some(row.0.clone());
        ids.push(row.0.clone());
    }
    Ok(Some(ids))
}

/// 对齐桌面 `clearCardMemoryHistory` + `persistClearMarker` 的入站单卡应用。
pub(crate) fn apply_incoming(db: &Connection, marker: &Marker) -> KnResult<()> {
    let card_id = &marker.core.card_id;
    let before = schedule(db, card_id)?;
    let reviewing = before["review"]["enabled"].as_i64() == Some(1);
    let has_review = before["review"].is_object();
    let s = crate::mobile_reset::study(db)?;
    let deck = deck_of(db, card_id)?;
    let version = deck_version(db, &deck, &s.version)?;
    let due =
        kn_domain::study_day::offset_study_day_start(marker.core.at, s.hour, s.wait.max(0), None)?;
    clear_history(db, card_id)?;
    let after = json!({
        "leech": false,
        "hold": false,
        "buried": false,
        "reading": {
            "enabled": if reviewing { 0 } else { 1 },
            "due_at": due,
            "interval_ms": 0,
            "reps": 0,
            "last_read_at": Value::Null,
        },
        "review": if has_review {
            fresh_review(card_id, marker.core.at, if reviewing { 1 } else { 0 }, &version)
        } else {
            Value::Null
        },
    });
    write_schedule(db, card_id, &after, marker.core.at)?;
    set_origin(db, card_id, &s, false)?;
    db.execute(
        "UPDATE nodes SET priority=?2 WHERE id=?1 AND deleted_at IS NULL",
        params![card_id, marker.core.reset_priority.unwrap_or(5)],
    )
    .map_err(map_sql_err)?;
    let inserted = db.execute(
        "INSERT OR IGNORE INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,\
         before_state,after_state) VALUES(?1,'study-clear-v1',?2,'schedule',?3,'{}',?4)",
        params![
            marker.core.clear_id,
            card_id,
            marker.core.at,
            json!({"details": {"action": "clear", "category": "clear", "operation": "clear-algorithm"}}).to_string(),
        ],
    )
    .map_err(map_sql_err)?;
    if inserted != 1 {
        return Err(KnError::InvalidInput("归零凭据写入失败".into()));
    }
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![format!("clearMarker:{}", marker.core.clear_id), encode(&marker)?],
    )
    .map_err(map_sql_err)?;
    if let Some(old) = &marker.core.previous {
        let receipt = get_json(db, &format!("clearMarker:{old}"))?
            .map(|v| hash(&v))
            .transpose()?
            .or_else(|| marker.continuity.as_ref().map(|c| c.receipt.clone()));
        if let Some(receipt) = receipt {
            put(db, &format!("clearMarker:{old}"), &receipt)?;
        }
        del(db, &format!("clearOriginHash:{old}"))?;
    }
    del(db, &format!("clearMarkerPending:{}", marker.core.clear_id))?;
    let prefix = format!("clearAfter:{}:", marker.core.clear_id);
    db.execute(RELEASE, params![format!("{prefix}*"), prefix, card_id])
        .map_err(map_sql_err)?;
    drop_card_undo(db, card_id)?;
    Ok(())
}
