//! 挂载库普通同步 memory 事件应用：对齐桌面 `applyMemoryOp`（`memory-ops-apply.ts` / `memory-ops.ts`）。
//! 只处理已到达的 memory 事件本体，返回 applied / skipped / deferred；deferred 由调用方写入 pending。
//! 不实施内容冲突同步、不改表。

use super::checks::{js_number, MAX_SAFE_INTEGER};
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

#[path = "mobile_sync_apply_memory_relation.rs"]
mod relation;
#[cfg(test)]
#[path = "mobile_sync_apply_memory_tests.rs"]
mod tests;
#[path = "mobile_sync_apply_memory_zone.rs"]
mod zone;

#[derive(Clone, Debug)]
pub(super) struct Edge {
    pub(super) scope: &'static str,
    pub(super) a: String,
    pub(super) b: String,
    pub(super) on: bool,
    pub(super) payload: Value,
}

#[derive(Clone, Debug)]
pub(super) struct EventStamp {
    pub(super) updated_at: i64,
    pub(super) event_id: String,
}

/// 对齐桌面 `applyMemoryOp`：应用单条 memory 同步事件。
pub(super) fn apply(db: &Connection, op: &Value) -> KnResult<&'static str> {
    let Some(id) = op.get("id").and_then(Value::as_str) else {
        return Ok("skipped");
    };
    if is_retired_memory_event(db, id)? {
        return Ok("skipped");
    }
    let Some(after_state) = op.get("afterState").and_then(Value::as_str) else {
        return Ok("skipped");
    };
    let Ok(data) = serde_json::from_str::<Value>(after_state) else {
        return Ok("skipped");
    };
    let Some(edge) = parse_edge(&data) else {
        return Ok("skipped");
    };
    if edge.scope == "relation" || edge.scope == "prerequisite" {
        let node_ok =
            op.get("nodeId").and_then(Value::as_str) == data.get("a").and_then(Value::as_str);
        if !node_ok || !relation::valid_edge_payload(&edge, data.get("payload")) {
            return Ok("skipped");
        }
    }
    let Some(at) = parse_at(op) else {
        return Ok("skipped");
    };
    if edge.scope == "system_card_parent" {
        return zone::apply_card_parent(db, op, id, &edge, at);
    }
    if zone::is_zone_scope(edge.scope) {
        return zone::apply_zone(db, id, &edge, at);
    }
    relation::apply_relation(db, id, &edge, at)
}

fn parse_edge(data: &Value) -> Option<Edge> {
    let object = data.as_object()?;
    let raw_scope = object.get("scope")?.as_str()?;
    let scope: &'static str = match raw_scope {
        "relation" => "relation",
        "prerequisite" => "prerequisite",
        "sibling" => "sibling",
        "review_deck" => "review_deck",
        "review_deck_card" => "review_deck_card",
        "system_folder" => "system_folder",
        "system_card" => "system_card",
        "system_card_parent" => "system_card_parent",
        _ => return None,
    };
    let raw_a = object.get("a")?.as_str()?;
    let raw_b = object.get("b")?.as_str()?;
    if raw_a.is_empty() || raw_b.is_empty() || raw_a == raw_b {
        return None;
    }
    let on = match object.get("state")?.as_str()? {
        "on" => true,
        "off" => false,
        _ => return None,
    };
    let payload = match object.get("payload") {
        Some(Value::Object(_)) => object.get("payload")?.clone(),
        _ => json!({}),
    };
    if scope == "system_card_parent" {
        return Some(Edge {
            scope,
            a: raw_a.to_owned(),
            b: raw_b.to_owned(),
            on,
            payload: json!({}),
        });
    }
    if zone::is_zone_scope(scope) {
        if !zone::valid_zone_edge(scope, raw_a, raw_b, on, &payload) {
            return None;
        }
        return Some(Edge {
            scope,
            a: raw_a.to_owned(),
            b: raw_b.to_owned(),
            on,
            payload,
        });
    }
    let kind_is_sibling = payload.get("kind").and_then(Value::as_str) == Some("sibling");
    if (scope == "sibling") != kind_is_sibling {
        return None;
    }
    let canonical = if scope == "sibling" {
        "relation"
    } else {
        scope
    };
    let mut a = raw_a.to_owned();
    let mut b = raw_b.to_owned();
    let reverse_slot = payload.get("reverseSlot") == Some(&Value::Bool(true));
    let related_kind = payload.get("kind").and_then(Value::as_str) == Some("related");
    if canonical == "relation"
        && relation_kind(&payload) != "memory"
        && !(related_kind && reverse_slot)
        && js_str_cmp(&a, &b) == Ordering::Greater
    {
        std::mem::swap(&mut a, &mut b);
    }
    Some(Edge {
        scope: canonical,
        a,
        b,
        on,
        payload,
    })
}

fn parse_at(op: &Value) -> Option<i64> {
    let number = match op.get("reviewedAt") {
        None => 0.0,
        Some(value) => js_number(value).unwrap_or(0.0),
    };
    let floored = if number == 0.0 { 0.0 } else { number.floor() };
    let clamped = floored.max(0.0);
    if !clamped.is_finite() || clamped > MAX_SAFE_INTEGER as f64 {
        return None;
    }
    let at = clamped as i64;
    if at == 0 {
        None
    } else {
        Some(at)
    }
}

fn is_retired_memory_event(db: &Connection, event_id: &str) -> KnResult<bool> {
    exists(
        db,
        "SELECT 1 FROM retired_memory_events WHERE event_id=?1",
        [event_id],
    )
}

pub(super) fn encode(value: &Value) -> KnResult<String> {
    serde_json::to_string(value).map_err(|err| KnError::Serialization(err.to_string()))
}

pub(super) fn exists(db: &Connection, sql: &str, args: impl rusqlite::Params) -> KnResult<bool> {
    let found: Option<()> = db
        .query_row(sql, args, |_| Ok(()))
        .optional()
        .map_err(map_sql_err)?;
    Ok(found.is_some())
}

pub(super) fn js_str_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub(super) fn is_stale(at: i64, event_id: &str, known: &EventStamp) -> bool {
    at < known.updated_at
        || (at == known.updated_at && js_str_cmp(event_id, &known.event_id) != Ordering::Greater)
}

pub(super) fn relation_kind(payload: &Value) -> &'static str {
    match payload.get("kind").and_then(Value::as_str) {
        Some("related") => "related",
        Some("sibling") => "sibling",
        _ => "memory",
    }
}

pub(super) fn with_savepoint<T, F>(db: &Connection, run: F) -> KnResult<T>
where
    F: FnOnce() -> KnResult<T>,
{
    db.execute_batch("SAVEPOINT kn_memory_apply")
        .map_err(map_sql_err)?;
    match run() {
        Ok(value) => {
            db.execute_batch("RELEASE kn_memory_apply")
                .map_err(map_sql_err)?;
            Ok(value)
        }
        Err(err) => {
            let _ = db.execute_batch("ROLLBACK TO kn_memory_apply; RELEASE kn_memory_apply");
            Err(err)
        }
    }
}

pub(super) fn read_latest_memory_event(
    db: &Connection,
    scope: &str,
    a: &str,
    b: Option<&str>,
) -> KnResult<Option<EventStamp>> {
    let sql = if b.is_some() {
        "SELECT updated_at,event_id FROM memory_events WHERE scope=?1 AND a_id=?2 AND b_id=?3 ORDER BY updated_at DESC,event_id DESC LIMIT 1"
    } else {
        "SELECT updated_at,event_id FROM memory_events WHERE scope=?1 AND a_id=?2 ORDER BY updated_at DESC,event_id DESC LIMIT 1"
    };
    let row = match b {
        Some(b) => db
            .query_row(sql, params![scope, a, b], |r| {
                Ok(EventStamp {
                    updated_at: r.get(0)?,
                    event_id: r.get(1)?,
                })
            })
            .optional(),
        None => db
            .query_row(sql, params![scope, a], |r| {
                Ok(EventStamp {
                    updated_at: r.get(0)?,
                    event_id: r.get(1)?,
                })
            })
            .optional(),
    }
    .map_err(map_sql_err)?;
    Ok(row)
}

pub(super) fn read_latest_relation_memory_event(
    db: &Connection,
    scope: &str,
    a: &str,
    b: &str,
    kind: Option<&str>,
) -> KnResult<Option<EventStamp>> {
    db.query_row(
        "SELECT updated_at,event_id FROM memory_events WHERE scope=?1 AND a_id=?2 AND b_id=?3
         AND (scope<>'relation' OR COALESCE(json_extract(payload,'$.kind'),'memory') IS ?4)
         ORDER BY updated_at DESC,event_id DESC LIMIT 1",
        params![scope, a, b, kind],
        |r| {
            Ok(EventStamp {
                updated_at: r.get(0)?,
                event_id: r.get(1)?,
            })
        },
    )
    .optional()
    .map_err(map_sql_err)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn insert_memory_event(
    db: &Connection,
    event_id: &str,
    scope: &str,
    a: &str,
    b: &str,
    on: bool,
    payload: &str,
    updated_at: i64,
    created_at: i64,
) -> KnResult<bool> {
    let state = if on { "on" } else { "off" };
    let changes = db
        .execute(
            "INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![event_id, scope, a, b, state, payload, updated_at, created_at],
        )
        .map_err(map_sql_err)?;
    Ok(changes > 0)
}

pub(super) fn store_received_memory_event(
    db: &Connection,
    event_id: &str,
    edge: &Edge,
    at: i64,
) -> KnResult<bool> {
    let payload = encode(&edge.payload)?;
    insert_memory_event(
        db,
        event_id,
        edge.scope,
        &edge.a,
        &edge.b,
        edge.on,
        &payload,
        at,
        now_millis(),
    )
}

pub(super) fn read_deleted_endpoint(db: &Connection, a: &str, b: &str) -> KnResult<Option<String>> {
    db.query_row(
        "WITH endpoints(node_id) AS (VALUES (?1),(?2))
         SELECT e.node_id FROM endpoints e
         WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=e.node_id)
           AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=e.node_id)
           AND (EXISTS(SELECT 1 FROM trash t WHERE t.node_id=e.node_id AND t.purged_at IS NOT NULL)
             OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
               WHERE l.node_id=e.node_id AND v.value='null'))
         ORDER BY e.node_id LIMIT 1",
        params![a, b],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

pub(super) fn remember_discarded_memory_event(
    db: &Connection,
    event_id: &str,
    node_id: &str,
) -> KnResult<()> {
    db.execute(
        "INSERT OR IGNORE INTO sync_discarded_events(event_id,node_id) VALUES(?1,?2)",
        params![event_id, node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn has_parent_node(db: &Connection, id: &str) -> KnResult<bool> {
    exists(db, "SELECT 1 FROM nodes WHERE id=?1", [id])
}

pub(super) fn has_directed_relations(db: &Connection) -> KnResult<bool> {
    exists(
        db,
        "SELECT 1 FROM main.sqlite_schema WHERE name='card_relations' AND instr(sql,'directed_relations_v48')>0",
        [],
    )
}

fn last_memory_event_at(db: &Connection, scope: &str, a: &str, b: Option<&str>) -> KnResult<i64> {
    let sql = if b.is_some() {
        "SELECT MAX(updated_at) FROM memory_events WHERE scope=?1 AND a_id=?2 AND b_id=?3"
    } else {
        "SELECT MAX(updated_at) FROM memory_events WHERE scope=?1 AND a_id=?2"
    };
    let value: Option<i64> = match b {
        Some(b) => db
            .query_row(sql, params![scope, a, b], |r| r.get(0))
            .optional(),
        None => db
            .query_row(sql, params![scope, a], |r| r.get(0))
            .optional(),
    }
    .map_err(map_sql_err)?
    .flatten();
    Ok(value.unwrap_or(0))
}

pub(super) fn record_memory_event(
    db: &Connection,
    scope: &str,
    a: &str,
    b: &str,
    on: bool,
    payload: &Value,
    at: i64,
) -> KnResult<()> {
    let key_b = if scope == "system_card_parent" {
        None
    } else {
        Some(b)
    };
    let last = last_memory_event_at(db, scope, a, key_b)?;
    let stamp = at.max(last.saturating_add(1));
    let state = if on { "on" } else { "off" };
    let encoded_payload = encode(payload)?;
    let hash_input = json!([scope, a, b, state, payload, stamp]);
    let digest = Sha256::digest(encode(&hash_input)?.as_bytes());
    let event_id = format!("memory:{digest:x}");
    insert_memory_event(db, &event_id, scope, a, b, on, &encoded_payload, stamp, at)?;
    Ok(())
}
