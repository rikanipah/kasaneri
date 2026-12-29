//! 旧基线上的本地评分只能在本机后缀、清除收据和单一裁决三者一致时退役。
use super::{batches, insert, setting};
use crate::connection::map_sql_err;
use crate::mobile_clear_exchange::{
    apply_support::{apply_incoming, extras, get_json, reviews},
    parse_marker,
};
use crate::mobile_clear_plan::{changed, evidence_digest, plan, plans, Entry};
use crate::mobile_clear_resolution::apply_facts;
use crate::mobile_reset::receipts::local_clear_id;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::{json, Value};

pub(super) fn settle_waiting(db: &Connection, args: &Value) -> KnResult<i64> {
    let mut applied = 0;
    for batch in batches(db, &[])? {
        let [d] = batch.as_slice() else { continue };
        if setting(db, &d.exchange())?.is_some()
            || setting(db, &format!("clearRatingDispute:{}", d.digest))?.is_some()
        {
            continue;
        }
        let Some(pending) = get_json(db, &format!("clearMarkerPending:{}", d.clear))? else {
            continue;
        };
        let Some(marker) = parse_marker(&pending["marker"]) else {
            continue;
        };
        if pending["disputed"] != false
            || marker.core.clear_id != d.clear
            || marker.core.card_id != d.card
        {
            continue;
        }
        let Some(ids) = extras(db, &marker, d.count)? else {
            continue;
        };
        if ids.len() != d.count {
            continue;
        }
        let logs = reviews(db, &d.card)?;
        let mut entries = Vec::new();
        for (expected, (id, at, rating, undone, raw)) in
            ids.iter().zip(&logs[logs.len() - ids.len()..])
        {
            if expected != id {
                return Err(changed());
            }
            let seen: Value =
                serde_json::from_str(raw.as_deref().ok_or_else(changed)?).map_err(|_| changed())?;
            if seen.get("previous").is_none() || seen.get("clearId").is_none() {
                return Err(changed());
            }
            let evidence = json!({"clearId":d.clear,"disputed":false,"fact":{"cardId":d.card,"eventId":id,"at":at,"rating":rating,"undoneAt":undone,"seen":{"clearId":seen["clearId"],"previous":seen["previous"]}}});
            entries.push(Entry {
                key: format!("clearRatingPending:{id}"),
                raw: evidence.to_string(),
                evidence,
            });
        }
        if evidence_digest(&d.card, &d.clear, &entries)? != d.digest {
            continue;
        }
        if let Some(previous) = &marker.core.previous {
            if marker.continuity.is_some()
                && local_clear_id(db, &d.card)?.is_none()
                && setting(db, &format!("clearMarker:{previous}"))?.is_some()
            {
                return Err(changed());
            }
        }
        if !plans(db, Some(&d.card))?.is_empty() {
            return Err(changed());
        }
        apply_incoming(db, &marker)?;
        let p = plan(db, d.card.clone(), entries, true)?;
        if !p.free || p.clear.as_ref() != Some(&d.clear) || p.facts.is_none() {
            return Err(changed());
        }
        apply_facts(db, &p, &d.choice, args, true)?;
        insert(db, &d.exchange(), &d.value())?;
        if db
            .execute("DELETE FROM settings WHERE key=?", [d.waiting()])
            .map_err(map_sql_err)?
            != 1
        {
            return Err(changed());
        }
        applied += 1;
    }
    Ok(applied)
}
