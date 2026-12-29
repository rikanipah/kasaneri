//! memory 事件应用中的关联（related / sibling / 旧记忆边）与先修覆写，对齐桌面 `memory-ops-apply.ts`。

use super::{
    encode, has_directed_relations, has_parent_node, is_stale, js_str_cmp, read_deleted_endpoint,
    read_latest_relation_memory_event, relation_kind, remember_discarded_memory_event,
    store_received_memory_event, with_savepoint, Edge, MAX_SAFE_INTEGER,
};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::Value;
use std::cmp::Ordering;

#[path = "mobile_sync_apply_memory_relation_slot.rs"]
mod slot;
use slot::{
    apply_temporary_removal, is_memory_relation_cycle, project_legacy_relation,
    reconcile_converted_slot, reserve_related_slot,
};

fn safe_int(value: &Value) -> Option<i64> {
    let number = value.as_number()?;
    if let Some(int) = number.as_i64() {
        return (int.unsigned_abs() <= MAX_SAFE_INTEGER as u64).then_some(int);
    }
    if let Some(float) = number.as_f64() {
        if float.is_finite() && float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER as f64 {
            return Some(float as i64);
        }
    }
    None
}

fn valid_related_anchor(value: &Value, highlight: &str) -> bool {
    let Some(anchor) = value.as_object() else {
        return false;
    };
    if anchor.get("highlight").and_then(Value::as_str) != Some(highlight) {
        return false;
    }
    if !["quote", "prefix", "suffix"]
        .iter()
        .all(|key| anchor.get(*key).is_some_and(Value::is_string))
    {
        return false;
    }
    if let Some(start) = anchor.get("start") {
        if safe_int(start).is_none_or(|value| value < 0) {
            return false;
        }
    }
    if let Some(stamp) = anchor.get("stamp") {
        if !stamp.is_string() {
            return false;
        }
    }
    if let Some(section) = anchor.get("section") {
        if !matches!(section.as_str(), Some("question" | "answer")) {
            return false;
        }
    }
    if let Some(ranges) = anchor.get("ranges") {
        let Some(items) = ranges.as_array() else {
            return false;
        };
        for range in items {
            let Some(range) = range.as_object() else {
                return false;
            };
            let (Some(start), Some(end)) = (
                range.get("start").and_then(safe_int),
                range.get("end").and_then(safe_int),
            ) else {
                return false;
            };
            if start < 0 || end < start {
                return false;
            }
        }
    }
    true
}

pub(super) fn valid_edge_payload(edge: &Edge, raw: Option<&Value>) -> bool {
    if raw.is_some_and(|value| !value.is_object()) {
        return false;
    }
    let payload = &edge.payload;
    if edge.scope == "prerequisite" {
        if let Some(mode) = payload.get("mode") {
            if !matches!(mode.as_str(), Some("require" | "ignore")) {
                return false;
            }
        }
        if let Some(origin) = payload.get("origin") {
            if !matches!(origin.as_str(), Some("tree" | "manual")) {
                return false;
            }
        }
        return ["dependentAnchor", "prerequisiteAnchor"].iter().all(|key| {
            match payload.get(*key) {
                None | Some(Value::Null) => true,
                Some(value) => valid_related_anchor(value, "prerequisite"),
            }
        });
    }
    if payload.get("kind").and_then(Value::as_str) != Some("related") {
        return match payload.get("kind") {
            None => true,
            Some(kind) => matches!(kind.as_str(), Some("memory" | "sibling")),
        };
    }
    if let Some(reverse) = payload.get("reverseSlot") {
        if !reverse.is_boolean() {
            return false;
        }
    }
    if let Some(role) = payload.get("role") {
        if !role.is_null() && !matches!(role.as_str(), Some("parent" | "child" | "sibling")) {
            return false;
        }
    }
    if payload.get("anchor").is_some() {
        let source_ok = payload
            .get("sourceId")
            .and_then(Value::as_str)
            .is_some_and(|source| source == edge.a || source == edge.b);
        if !source_ok {
            return false;
        }
        match payload.get("anchor") {
            Some(Value::Null) | None => {}
            Some(anchor) => {
                if !valid_related_anchor(anchor, "related") {
                    return false;
                }
            }
        }
    }
    true
}

pub(super) fn apply_relation(
    db: &Connection,
    id: &str,
    edge: &Edge,
    at: i64,
) -> KnResult<&'static str> {
    let scope = edge.scope;
    let kind = if scope == "relation" {
        Some(relation_kind(&edge.payload))
    } else {
        None
    };
    let known = read_latest_relation_memory_event(db, scope, &edge.a, &edge.b, kind)?;
    let stale = known.as_ref().is_some_and(|known| is_stale(at, id, known));
    if !stale && edge.on {
        if let Some(deleted) = read_deleted_endpoint(db, &edge.a, &edge.b)? {
            remember_discarded_memory_event(db, id, &deleted)?;
            return Ok("skipped");
        }
        if !has_parent_node(db, &edge.a)? || !has_parent_node(db, &edge.b)? {
            return Ok("deferred");
        }
    }
    let role = edge.payload.get("role").and_then(Value::as_str);
    let directed = has_directed_relations(db)?;
    let is_related = edge.payload.get("kind").and_then(Value::as_str) == Some("related");
    if id.starts_with("memory:v48:")
        && scope == "relation"
        && js_str_cmp(&edge.a, &edge.b) == Ordering::Less
        && is_related
        && directed
    {
        if let Some(role @ ("parent" | "child")) = role {
            return with_savepoint(db, || {
                if !store_received_memory_event(db, id, edge, at)? {
                    return Ok("skipped");
                }
                let available = reconcile_converted_slot(db, &edge.a, &edge.b, role, at)?;
                if stale || (edge.on && !available) {
                    return Ok("skipped");
                }
                write_relation(db, edge)?;
                Ok("applied")
            });
        }
    }
    if stale {
        store_received_memory_event(db, id, edge, at)?;
        return Ok("skipped");
    }
    if scope == "relation" && relation_kind(&edge.payload) == "memory" && directed {
        if let Some(kind) = edge.payload.get("kind") {
            if kind.as_str() != Some("memory") {
                return Ok("skipped");
            }
        }
        return with_savepoint(db, || {
            if !store_received_memory_event(db, id, edge, at)? {
                return Ok("skipped");
            }
            project_legacy_relation(db, &edge.a, &edge.b, edge.on, at, id)?;
            Ok("applied")
        });
    }
    if scope == "relation"
        && js_str_cmp(&edge.a, &edge.b) == Ordering::Greater
        && !edge.on
        && is_related
        && edge.payload.get("reverseSlot") == Some(&Value::Bool(true))
        && directed
    {
        return with_savepoint(db, || {
            if !store_received_memory_event(db, id, edge, at)? {
                return Ok("skipped");
            }
            write_relation(db, edge)?;
            apply_temporary_removal(db, &edge.b, &edge.a)?;
            Ok("applied")
        });
    }
    if scope == "relation" {
        if with_savepoint(db, || write_relation(db, edge)).is_err() {
            return Ok("skipped");
        }
    } else if write_prerequisite(db, edge).is_err() {
        return Ok("skipped");
    }
    store_received_memory_event(db, id, edge, at)?;
    Ok("applied")
}

fn write_relation(db: &Connection, edge: &Edge) -> KnResult<()> {
    let kind = relation_kind(&edge.payload);
    let (parent_id, child_id) = (edge.a.as_str(), edge.b.as_str());
    if !edge.on {
        db.execute(
            "DELETE FROM card_relations WHERE parent_id=?1 AND child_id=?2 AND kind=?3",
            params![parent_id, child_id, kind],
        )
        .map_err(map_sql_err)?;
        return Ok(());
    }
    if kind == "related" {
        let role = edge.payload.get("role");
        let has_anchor = edge.payload.get("anchor").is_some();
        let source_id = if has_anchor {
            edge.payload.get("sourceId").and_then(Value::as_str)
        } else {
            None
        };
        let anchor_text = match edge.payload.get("anchor") {
            Some(Value::Null) | None => None,
            Some(anchor) => Some(encode(anchor)?),
        };
        let role_text = role.and_then(Value::as_str);
        let has_role = i64::from(role.is_some());
        let has_anchor_flag = i64::from(has_anchor);
        reserve_related_slot(db, parent_id, child_id, role_text)?;
        db.execute(
            "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?1,?2,'related',?3,?4,?5)
             ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET
               source_id=CASE WHEN ?6 THEN excluded.source_id ELSE source_id END,
               anchor=CASE WHEN ?7 THEN excluded.anchor ELSE anchor END,
               related_role=CASE WHEN ?8 THEN excluded.related_role ELSE related_role END",
            params![
                parent_id,
                child_id,
                source_id,
                anchor_text,
                role_text,
                has_anchor_flag,
                has_anchor_flag,
                has_role
            ],
        )
        .map_err(map_sql_err)?;
        return Ok(());
    }
    if kind == "memory" && is_memory_relation_cycle(db, child_id, parent_id)? {
        return Err(KnError::InvalidInput("同步里的记忆关系无效。".to_owned()));
    }
    db.execute(
        "INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?1,?2,?3) ON CONFLICT DO NOTHING",
        params![parent_id, child_id, kind],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn write_prerequisite(db: &Connection, edge: &Edge) -> KnResult<()> {
    if !edge.on {
        db.execute(
            "DELETE FROM card_dependency_overrides WHERE prerequisite_id=?1 AND dependent_id=?2",
            params![edge.b, edge.a],
        )
        .map_err(map_sql_err)?;
        return Ok(());
    }
    let mode = if edge.payload.get("mode").and_then(Value::as_str) == Some("ignore") {
        "ignore"
    } else {
        "require"
    };
    let origin = if edge.payload.get("origin").and_then(Value::as_str) == Some("tree") {
        "tree"
    } else {
        "manual"
    };
    let dependent = edge.payload.get("dependentAnchor");
    let prerequisite = edge.payload.get("prerequisiteAnchor");
    let dependent_text = match dependent {
        Some(value) if value.is_object() => Some(encode(value)?),
        _ => None,
    };
    let prerequisite_text = match prerequisite {
        Some(value) if value.is_object() => Some(encode(value)?),
        _ => None,
    };
    let has_dependent = i64::from(dependent.is_some());
    let has_prerequisite = i64::from(prerequisite.is_some());
    db.execute(
        "INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor)
         VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin=excluded.origin,
           dependent_anchor=CASE WHEN ?7 THEN excluded.dependent_anchor ELSE dependent_anchor END,
           prerequisite_anchor=CASE WHEN ?8 THEN excluded.prerequisite_anchor ELSE prerequisite_anchor END",
        params![
            edge.b,
            edge.a,
            mode,
            origin,
            dependent_text,
            prerequisite_text,
            has_dependent,
            has_prerequisite
        ],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
