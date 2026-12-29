//! 先合并本机等待项与整包裁决，反选直接记争议，证据不足时留待下次重新验证。
use crate::connection::map_sql_err;
use crate::mobile_clear_plan::{clear_id, plans, rows};
use crate::mobile_clear_resolution::{insert, settle};
use crate::mobile_reset::{
    history::setting,
    receipts::{digest, hash, local_clear_id},
};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashMap;

fn invalid() -> KnError {
    KnError::InvalidInput("同步数据无效。".into())
}
struct Decision {
    card: String,
    clear: String,
    digest: String,
    count: usize,
    choice: String,
    identity: String,
}
impl Decision {
    fn parse(v: &Value) -> KnResult<Self> {
        let card = v["cardId"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 512)
            .ok_or_else(invalid)?;
        let clear = v["clearId"]
            .as_str()
            .filter(|s| clear_id(s))
            .ok_or_else(invalid)?;
        let digest = v["digest"]
            .as_str()
            .filter(|s| digest(s))
            .ok_or_else(invalid)?;
        let count = v["count"]
            .as_u64()
            .filter(|n| (1..=9007199254740991).contains(n))
            .ok_or_else(invalid)?;
        let choice = v["choice"]
            .as_str()
            .filter(|s| matches!(*s, "keep" | "discard"))
            .ok_or_else(invalid)?;
        if v.as_object().map(|o| o.len()) != Some(5) {
            return Err(invalid());
        }
        Ok(Self {
            card: card.into(),
            clear: clear.into(),
            digest: digest.into(),
            choice: choice.into(),
            count: count.try_into().map_err(|_| invalid())?,
            identity: hash(&(card, clear, digest, count))?,
        })
    }
    fn value(&self) -> Value {
        json!({"cardId":self.card,"clearId":self.clear,"digest":self.digest,"count":self.count,"choice":self.choice})
    }
    fn waiting(&self) -> String {
        format!("clearRatingWaiting:{}:{}", self.identity, self.choice)
    }
    fn exchange(&self) -> String {
        format!("clearRatingExchange:{}", self.digest)
    }
}
pub(super) fn collect(db: &mut Connection) -> KnResult<Value> {
    let tx = db.transaction().map_err(map_sql_err)?;
    let mut out = vec![];
    for row in rows(&tx, "clearRatingExchange:*")? {
        let d = Decision::parse(&row.evidence)?;
        if row.key != d.exchange() {
            return Err(invalid());
        }
        if local_clear_id(&tx, &d.card)?.as_deref() == Some(&d.clear) {
            out.push(d.value())
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(Value::Array(out))
}
fn batches(db: &Connection, input: &[Value]) -> KnResult<Vec<Vec<Decision>>> {
    let mut result: Vec<Vec<Decision>> = vec![];
    let mut index = HashMap::new();
    let mut append = |d: Decision| {
        let i = *index.entry(d.identity.clone()).or_insert_with(|| {
            result.push(vec![]);
            result.len() - 1
        });
        if !result[i].iter().any(|v| v.choice == d.choice) {
            result[i].push(d)
        }
    };
    for row in rows(db, "clearRatingWaiting:*")? {
        let d = Decision::parse(&row.evidence)?;
        if d.waiting() != row.key {
            return Err(invalid());
        }
        append(d)
    }
    for v in input {
        append(Decision::parse(v)?)
    }
    Ok(result)
}
pub(super) fn apply(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let input = args["decisions"].as_array().ok_or_else(invalid)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let (mut applied, mut disputed, mut deferred) = (0, 0, 0);
    let mut proofs = None;
    for batch in batches(&tx, input)? {
        let d = &batch[0];
        let known = setting(&tx, &d.exchange())?
            .map(|s| Decision::parse(&serde_json::from_str(&s).map_err(|_| invalid())?))
            .transpose()?;
        if known.as_ref().is_some_and(|k| k.identity != d.identity) {
            return Err(invalid());
        }
        let dispute = format!("clearRatingDispute:{}", d.digest);
        let conflict = setting(&tx, &dispute)?.is_some();
        if conflict || batch.len() > 1 || known.as_ref().is_some_and(|k| k.choice != d.choice) {
            if !conflict {
                insert(
                    &tx,
                    &dispute,
                    &json!({"cardId":d.card,"clearId":d.clear,"digest":d.digest,"count":d.count,"choices":["keep","discard"]}),
                )?
            }
            disputed += 1;
        } else if known.is_none() {
            let current = local_clear_id(&tx, &d.card)?.as_deref() == Some(&d.clear);
            if current && proofs.is_none() {
                let mut map = HashMap::new();
                for p in plans(&tx, None)? {
                    if let Some(key) = p.proof()? {
                        map.insert(key, p);
                    }
                }
                proofs = Some(map);
            }
            let proof = proofs.as_ref().and_then(|m| m.get(&d.digest)).filter(|p| {
                current
                    && p.card == d.card
                    && p.entries.len() == d.count
                    && (d.choice == "discard" || p.facts.is_some())
            });
            if let Some(p) = proof {
                settle(&tx, p, &d.choice, args)?;
                applied += 1;
            } else {
                let wait = d.waiting();
                if setting(&tx, &wait)?.is_none() {
                    insert(&tx, &wait, &d.value())?
                }
                deferred += 1;
                continue;
            }
        }
        for entry in batch {
            let key = entry.waiting();
            if setting(&tx, &key)?.is_some()
                && tx
                    .execute("DELETE FROM settings WHERE key=?", [key])
                    .map_err(map_sql_err)?
                    != 1
            {
                return Err(invalid());
            }
        }
    }
    let matched = matched::settle_waiting(&tx, args)?;
    applied += matched;
    deferred -= matched;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"applied":applied,"disputed":disputed,"deferred":deferred}))
}

#[path = "mobile_clear_matched.rs"]
mod matched;
