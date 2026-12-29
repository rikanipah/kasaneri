//! 清除凭据交换第一阶段：与桌面 `collectClearMarkers` / `applyClearMarkers` 同形同义。
//! 仅交换按卡片和清除代次绑定的不可逆收据，不传输清除前快照；第二阶段评分裁决不在本阶段范围。
#[path = "mobile_clear_exchange_apply.rs"]
pub(super) mod apply_support;
use apply_support::{apply_incoming, competing, core_marker, extras, get_json, set_json};

use crate::connection::map_sql_err;
use crate::mobile_reset::history::setting;
use crate::mobile_reset::receipts::{
    digest, encode, local_clear_id, valid_card, valid_event, valid_time, Core, Marker,
};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

const ACTIVE: &str = r#"SELECT c.node_id AS id,c.event_id AS event,c.reviewed_at AS at,s.value AS marker
    FROM hist.study_operations c JOIN settings s ON s.key='clearMarker:'||c.event_id
    JOIN nodes n ON n.id=c.node_id WHERE c.session_id='study-clear-v1' AND c.undone_at IS NULL
    AND n.deleted_at IS NULL ORDER BY c.node_id"#;

fn same_marker(a: Option<&Marker>, b: &Marker) -> KnResult<bool> {
    let Some(a) = a else {
        return Ok(false);
    };
    let same_core = crate::mobile_reset::receipts::hash(&core_marker(a))?
        == crate::mobile_reset::receipts::hash(&core_marker(b))?;
    let same_link = match (&a.continuity, &b.continuity) {
        (Some(x), Some(y)) => x.proof == y.proof && x.receipt == y.receipt,
        _ => true,
    };
    Ok(same_core && same_link)
}

pub(super) fn parse_marker(value: &Value) -> Option<Marker> {
    if !value.is_object()
        || value.get("origin").is_some()
        || ["resetPriority", "continuity"]
            .iter()
            .any(|key| value.get(*key).is_some_and(Value::is_null))
    {
        return None;
    }
    let marker: Marker = serde_json::from_value(value.clone()).ok()?;
    let core = &marker.core;
    if !valid_card(&core.card_id)
        || !valid_event(&core.clear_id)
        || core
            .previous
            .as_deref()
            .is_some_and(|p| !valid_event(p) || p == core.clear_id)
        || !valid_time(core.at)
        || !digest(&core.digest)
        || core.review_count as u64 > 9_007_199_254_740_991
        || !(1..=10).contains(&core.reset_priority.unwrap_or(5))
    {
        return None;
    }
    if let Some(link) = &marker.continuity {
        if core.previous.is_none()
            || core.review_count != 0
            || !digest(&link.receipt)
            || !digest(&link.proof)
        {
            return None;
        }
    }
    Some(Marker {
        core: Core {
            reset_priority: core.reset_priority.filter(|p| *p != 5),
            ..core_marker(&marker)
        },
        continuity: marker.continuity,
    })
}

fn parse_marker_raw(raw: &str) -> Option<Marker> {
    let value: Value = serde_json::from_str(raw).ok()?;
    parse_marker(&value)
}

/// 对齐桌面 `collectClearMarkers`：按 node_id 顺序返回全部有效活动标记。
pub(super) fn collect(db: &Connection) -> KnResult<Value> {
    let mut stmt = db.prepare(ACTIVE).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        let (id, event, at, raw) = row.map_err(map_sql_err)?;
        if let Some(marker) = parse_marker_raw(&raw) {
            if marker.core.card_id == id && marker.core.clear_id == event && marker.core.at == at {
                out.push(
                    serde_json::to_value(&marker)
                        .map_err(|e| KnError::Serialization(e.to_string()))?,
                );
            }
        }
    }
    Ok(Value::Array(out))
}

fn parse_items(args: &Value) -> KnResult<Vec<Value>> {
    let items = args
        .get("markers")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("同步数据无效。"))?;
    if items.len() > 64 {
        return Err(invalid("同步数据无效。"));
    }
    Ok(items.clone())
}

/// 对齐桌面 `applyClearMarkers` 单事务应用；第二阶段 clear 证据摘要与 clearRatingResolved 不在本阶段范围。
pub(super) fn apply(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let items = parse_items(args)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut applied_count = 0_i64;
    let mut deferred_count = 0_i64;
    let mut disputed_count = 0_i64;
    let mut entries: HashMap<String, Marker> = HashMap::new();
    let mut order = Vec::new();
    let mut forks: HashSet<String> = HashSet::new();
    let mut by_card: HashMap<String, String> = HashMap::new();
    for raw in &items {
        let Some(marker) = parse_marker(raw) else {
            disputed_count += 1;
            continue;
        };
        let event = marker.core.clear_id.clone();
        // 已压缩为摘要的历史凭据不能使同批当前代被判成分叉。
        let applied = setting(&tx, &format!("clearMarker:{event}"))?;
        if let Some(raw) = &applied {
            if raw == &encode(&crate::mobile_reset::receipts::hash(&core_marker(&marker))?)? {
                continue;
            }
        }
        if let Some(known) = entries.get(&event) {
            if !same_marker(Some(known), &marker)? {
                forks.insert(event.clone());
            }
        } else {
            order.push((event.clone(), applied));
        }
        if let Some(other) = by_card.get(&marker.core.card_id) {
            if other != &event {
                forks.insert(other.clone());
                forks.insert(event.clone());
            }
        }
        by_card.insert(marker.core.card_id.clone(), event.clone());
        let replace = entries
            .get(&event)
            .is_none_or(|known| known.continuity.is_none());
        if replace {
            entries.insert(event.clone(), marker);
        }
    }
    for (event, applied) in order {
        let Some(marker) = entries.get(&event) else {
            continue;
        };
        let card_id = &marker.core.card_id;
        let previous = marker.core.previous.as_deref();
        let current = applied.as_deref().and_then(parse_marker_raw);
        if same_marker(current.as_ref(), marker)? && !forks.contains(&event) {
            continue;
        }
        let pending_key = format!("clearMarkerPending:{event}");
        let prior: Option<Value> = get_json(&tx, &pending_key)?;
        let local = local_clear_id(&tx, card_id)?;
        let others = competing(&tx, card_id, previous, &event)?;
        for (key, other) in &others {
            if other.get("disputed").and_then(Value::as_bool) != Some(true) {
                let mut changed = other.clone();
                changed["disputed"] = json!(true);
                set_json(&tx, key, &changed)?;
            }
        }
        let prior_marker: Option<Marker> = prior
            .as_ref()
            .and_then(|v| v.get("marker"))
            .and_then(|v| serde_json::from_value::<Marker>(v.clone()).ok())
            .and_then(|v| parse_marker(&serde_json::to_value(v).ok()?));
        let disputed = applied.is_some()
            || !others.is_empty()
            || forks.contains(&event)
            || prior
                .as_ref()
                .and_then(|v| v.get("disputed"))
                .and_then(Value::as_bool)
                == Some(true)
            || (prior.is_some() && !same_marker(prior_marker.as_ref(), marker)?)
            || (marker.continuity.is_some()
                && previous.is_some()
                && local.is_none()
                && setting(
                    &tx,
                    &format!("clearMarker:{}", previous.unwrap_or_default()),
                )?
                .is_some())
            || (local.is_some() && local.as_deref() != previous);
        if !disputed && extras(&tx, marker, 0)?.is_some_and(|v| v.is_empty()) {
            apply_incoming(&tx, marker)?;
            applied_count += 1;
        } else {
            let keep_prior = prior.is_some()
                && (disputed
                    || prior_marker
                        .as_ref()
                        .is_some_and(|m| m.continuity.is_some()));
            let chosen = if keep_prior {
                prior
                    .as_ref()
                    .and_then(|v| v.get("marker"))
                    .cloned()
                    .ok_or_else(|| invalid("同步数据无效。"))?
            } else {
                serde_json::to_value(marker).map_err(|e| KnError::Serialization(e.to_string()))?
            };
            set_json(
                &tx,
                &pending_key,
                &json!({"marker": chosen, "disputed": disputed}),
            )?;
            if disputed {
                disputed_count += 1;
            } else {
                deferred_count += 1;
            }
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"applied": applied_count, "deferred": deferred_count, "disputed": disputed_count}))
}

#[cfg(test)]
#[path = "mobile_clear_exchange_tests.rs"]
mod tests;
