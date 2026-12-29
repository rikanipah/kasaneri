//! 待决评分按整卡裁决，收据、重放与待决行删除共享同一事务。
use crate::connection::map_sql_err;
use crate::mobile_clear_plan::{changed, plans, Plan};
use crate::mobile_reset::{
    history::setting,
    receipts::{digest, encode, local_clear_id},
};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};

pub(super) fn list(db: &mut Connection) -> KnResult<Value> {
    let tx = db.transaction().map_err(map_sql_err)?;
    let result=plans(&tx,None)?.into_iter().map(|p|json!({"cardId":p.card,"token":p.token,"count":p.entries.len(),"canKeep":p.facts.is_some()})).collect();
    tx.commit().map_err(map_sql_err)?;
    Ok(Value::Array(result))
}
pub(super) fn insert(db: &Connection, key: &str, value: &Value) -> KnResult<()> {
    if db
        .execute(
            "INSERT INTO settings(key,value) VALUES(?,?)",
            [key, &encode(value)?],
        )
        .map_err(map_sql_err)?
        != 1
    {
        return Err(changed());
    }
    Ok(())
}
pub(super) fn resolve(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let id = args["cardId"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(changed)?;
    let token = args["token"]
        .as_str()
        .filter(|s| digest(s))
        .ok_or_else(changed)?;
    let choice = args["choice"]
        .as_str()
        .filter(|v| matches!(*v, "discard" | "keep"))
        .ok_or_else(changed)?;
    if let Some(raw) = setting(&tx, &format!("clearRatingDecision:{token}"))? {
        let settled: Value = serde_json::from_str(&raw).map_err(|_| changed())?;
        if settled["cardId"] != id
            || settled["choice"] != choice
            || settled["clearId"].as_str() != local_clear_id(&tx, id)?.as_deref()
            || !settled["clearId"].is_string()
        {
            return Err(changed());
        }
    } else {
        let p = plans(&tx, Some(id))?.pop().ok_or_else(changed)?;
        if p.token != token {
            return Err(changed());
        }
        settle(&tx, &p, choice, args)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok":true}))
}
fn verify(db: &Connection, card: &str, facts: &[Value]) -> KnResult<()> {
    let mut stmt=db.prepare("SELECT event_id,reviewed_at,rating,undone_at FROM hist.review_log WHERE node_id=? ORDER BY rowid").map_err(map_sql_err)?;
    let mut rows = stmt.query([card]).map_err(map_sql_err)?;
    for fact in facts {
        let r = rows.next().map_err(map_sql_err)?.ok_or_else(changed)?;
        if fact["eventId"] != r.get::<_, String>(0).map_err(map_sql_err)?
            || fact["at"] != r.get::<_, i64>(1).map_err(map_sql_err)?
            || fact["rating"] != r.get::<_, i64>(2).map_err(map_sql_err)?
            || r.get::<_, Option<i64>>(3).map_err(map_sql_err)?.is_some()
        {
            return Err(changed());
        }
    }
    if rows.next().map_err(map_sql_err)?.is_some() {
        return Err(changed());
    }
    Ok(())
}
pub(super) fn settle(db: &Connection, p: &Plan, choice: &str, args: &Value) -> KnResult<()> {
    let clear = p.clear.as_deref().ok_or_else(changed)?;
    if !p.free || local_clear_id(db, &p.card)?.as_deref() != Some(clear) {
        return Err(changed());
    }
    let receipt = apply_facts(db, p, choice, args, false)?;
    for e in &p.entries {
        if db
            .execute(
                "DELETE FROM settings WHERE key=? AND value=?",
                params![e.key, e.raw],
            )
            .map_err(map_sql_err)?
            != 1
        {
            return Err(changed());
        }
    }
    insert(db, &format!("clearRatingDecision:{}", p.token), &receipt)?;
    if let Some(d) = p.proof()? {
        if setting(db, &format!("clearRatingDispute:{d}"))?.is_some() {
            return Err(changed());
        }
        let mut proof = receipt;
        proof["digest"] = json!(d);
        proof["count"] = json!(p.entries.len());
        insert(db, &format!("clearRatingExchange:{d}"), &proof)?;
    }
    Ok(())
}

pub(super) fn apply_facts(
    db: &Connection,
    p: &Plan,
    choice: &str,
    args: &Value,
    retired: bool,
) -> KnResult<Value> {
    let clear = p.clear.as_deref().ok_or_else(changed)?;
    let receipt = json!({"cardId":p.card,"clearId":clear,"choice":choice});
    for row in &p.entries {
        let id = row.evidence["fact"]["eventId"]
            .as_str()
            .ok_or_else(changed)?;
        if !retired
            && choice == "discard"
            && db
                .execute(
                    "INSERT INTO sync_op_stream(kind,event_id) VALUES('review',?)",
                    [id],
                )
                .map_err(map_sql_err)?
                != 1
        {
            return Err(changed());
        }
        insert(db, &format!("clearRatingResolved:{id}"), &receipt)?;
    }
    if choice == "keep" {
        let facts = p.facts.as_deref().ok_or_else(|| {
            KnError::InvalidInput("无法安全保留这些评价，请核对复习历史。".into())
        })?;
        let tz = args["tz"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(changed)?;
        crate::mobile_clear_replay::replay(db, &p.card, facts, tz)?;
        verify(db, &p.card, facts)?;
    }
    if local_clear_id(db, &p.card)?.as_deref() != Some(clear) {
        return Err(changed());
    }
    Ok(receipt)
}
