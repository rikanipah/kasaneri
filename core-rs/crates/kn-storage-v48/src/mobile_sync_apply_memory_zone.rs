//! memory 事件应用中的分区容器与归属（牌组 / 体系文件夹、成员、直属父边），对齐桌面 `memory-ops.ts` 与 `system-card-sql.ts`。

use super::{
    exists, has_parent_node, is_stale, js_str_cmp, read_deleted_endpoint, read_latest_memory_event,
    remember_discarded_memory_event, store_received_memory_event, with_savepoint, Edge, EventStamp,
    MAX_SAFE_INTEGER,
};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::cmp::Ordering;

#[path = "mobile_sync_apply_memory_zone_project.rs"]
mod project;
use project::{project_system_folders, reconcile_container_parents};

const DEFAULT_REVIEW_DECK_ID: &str = "review-deck:default";
const DEFAULT_SYSTEM_FOLDER_ID: &str = "system-folder:default";

#[derive(Clone, Copy)]
struct ZoneTables {
    containers: &'static str,
    membership_scope: &'static str,
    default_id: &'static str,
    prefix: &'static str,
    is_review: bool,
}

fn zone_tables(scope: &str) -> ZoneTables {
    if scope == "review_deck" || scope == "review_deck_card" {
        ZoneTables {
            containers: "review_decks",
            membership_scope: "review_deck_card",
            default_id: DEFAULT_REVIEW_DECK_ID,
            prefix: "review-deck:",
            is_review: true,
        }
    } else {
        ZoneTables {
            containers: "system_folders",
            membership_scope: "system_card",
            default_id: DEFAULT_SYSTEM_FOLDER_ID,
            prefix: "system-folder:",
            is_review: false,
        }
    }
}

pub(super) fn is_zone_container(scope: &str) -> bool {
    scope == "review_deck" || scope == "system_folder"
}

pub(super) fn is_zone_scope(scope: &str) -> bool {
    is_zone_container(scope) || scope == "review_deck_card" || scope == "system_card"
}

fn valid_container_id(tables: &ZoneTables, value: Option<&str>) -> bool {
    let Some(value) = value else {
        return false;
    };
    let Some(rest) = value.strip_prefix(tables.prefix) else {
        return false;
    };
    !rest.is_empty() && !rest.starts_with(':')
}

fn position_value(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_number()?;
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

#[derive(Clone)]
struct Membership {
    container_id: String,
    position: Option<i64>,
}

fn membership_payload(tables: &ZoneTables, payload: &Value) -> Option<Membership> {
    if !payload.is_object() {
        return None;
    }
    let container = payload.get("containerId").and_then(Value::as_str);
    if !valid_container_id(tables, container) {
        return None;
    }
    let container = container?.to_owned();
    let position = match payload.get("position") {
        None => None,
        Some(value) => Some(position_value(Some(value))?),
    };
    Some(Membership {
        container_id: container,
        position,
    })
}

pub(super) fn valid_zone_edge(scope: &str, a: &str, b: &str, on: bool, payload: &Value) -> bool {
    let tables = zone_tables(scope);
    if !is_zone_container(scope) {
        return b == "__membership__" && on && membership_payload(&tables, payload).is_some();
    }
    if b != "__container__" || !valid_container_id(&tables, Some(a)) {
        return false;
    }
    if !on {
        return a != tables.default_id;
    }
    let title_ok = payload
        .get("title")
        .and_then(Value::as_str)
        .is_some_and(|title| !title.trim().is_empty());
    let Some(position) = position_value(payload.get("position")) else {
        return false;
    };
    let parent_ok = match payload.get("parentId") {
        Some(Value::Null) => true,
        Some(Value::String(parent)) => valid_container_id(&tables, Some(parent)),
        _ => false,
    };
    if !title_ok || !parent_ok {
        return false;
    }
    if a == tables.default_id {
        payload.get("parentId") == Some(&Value::Null) && position == -999_999
    } else {
        position > -999_999
    }
}

pub(super) fn apply_card_parent(
    db: &Connection,
    op: &Value,
    id: &str,
    edge: &Edge,
    at: i64,
) -> KnResult<&'static str> {
    if op.get("nodeId").and_then(Value::as_str) != Some(edge.a.as_str()) {
        return Ok("skipped");
    }
    with_savepoint(db, || {
        if let Some(known) = read_latest_memory_event(db, edge.scope, &edge.a, None)? {
            if is_stale(at, id, &known) {
                store_received_memory_event(db, id, edge, at)?;
                return Ok("skipped");
            }
        }
        if edge.on {
            if let Some(deleted) = read_deleted_endpoint(db, &edge.a, &edge.b)? {
                remember_discarded_memory_event(db, id, &deleted)?;
                return Ok("skipped");
            }
        }
        if !write_zone_card_parent(db, edge)? {
            return Ok(if has_parent_node(db, &edge.b)? {
                "skipped"
            } else {
                "deferred"
            });
        }
        store_received_memory_event(db, id, edge, at)?;
        project_system_folders(db, &[edge.a.as_str()], &[])?;
        Ok("applied")
    })
}

fn write_zone_card_parent(db: &Connection, edge: &Edge) -> KnResult<bool> {
    if edge.on && system_parent_folder(db, &edge.a, &edge.b)?.is_none() {
        return Ok(false);
    }
    let parent = if edge.on { Some(edge.b.as_str()) } else { None };
    db.execute(
        "UPDATE system_cards SET parent_card_id=?1 WHERE node_id=?2",
        params![parent, edge.a],
    )
    .map_err(map_sql_err)?;
    Ok(true)
}

fn system_parent_folder(
    db: &Connection,
    child_id: &str,
    parent_id: &str,
) -> KnResult<Option<String>> {
    db.query_row(
        "WITH RECURSIVE chain(id) AS (
           SELECT ?1 UNION SELECT c.parent_card_id FROM chain p JOIN system_cards c ON c.node_id=p.id
           WHERE c.parent_card_id IS NOT NULL
         ) SELECT s.folder_id FROM system_cards s JOIN nodes n ON n.id=s.node_id
         WHERE s.node_id=?2 AND n.kind='material' AND n.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM chain WHERE id=?3)
           AND EXISTS (SELECT 1 FROM chain p JOIN system_cards c ON c.node_id=p.id WHERE c.parent_card_id IS NULL)",
        params![parent_id, parent_id, child_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

pub(super) fn apply_zone(
    db: &Connection,
    id: &str,
    edge: &Edge,
    at: i64,
) -> KnResult<&'static str> {
    let scope = edge.scope;
    let outcome = with_savepoint(db, || {
        let known = read_latest_memory_event(db, scope, &edge.a, Some(&edge.b))?;
        let inserted = store_received_memory_event(db, id, edge, at)?;
        if let Some(known) = known {
            if is_stale(at, id, &known) {
                if inserted && scope == "system_folder" {
                    project_system_folders(db, &[], &[edge.a.as_str()])?;
                }
                return Ok(false);
            }
        }
        if is_zone_container(scope) {
            write_zone_container(db, edge, at)?;
        } else {
            let tables = zone_tables(scope);
            let Some(membership) = membership_payload(&tables, &edge.payload) else {
                return Err(KnError::InvalidInput("同步里的记忆关系无效。".to_owned()));
            };
            write_zone_membership(db, &tables, &edge.a, &membership, at)?;
            if scope == "system_card" {
                project_system_folders(db, &[edge.a.as_str()], &[])?;
            }
        }
        Ok(true)
    });
    match outcome {
        Ok(true) => Ok("applied"),
        Ok(false) => Ok("skipped"),
        Err(err) => {
            if scope == "system_folder" || scope == "system_card" {
                Err(err)
            } else {
                Ok("skipped")
            }
        }
    }
}

fn write_zone_container(db: &Connection, edge: &Edge, at: i64) -> KnResult<()> {
    let tables = zone_tables(edge.scope);
    if !edge.on {
        write_zone_container_off(db, &tables, &edge.a, at)?;
    } else {
        let title = edge
            .payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("");
        let position = position_value(edge.payload.get("position")).unwrap_or(0);
        let was_live = is_container_live(db, &tables, &edge.a)?;
        write_zone_container_on(db, &tables, &edge.a, title, position, at)?;
        if !was_live {
            if edge.scope == "system_folder" {
                project_system_folders(db, &[], &[edge.a.as_str()])?;
            } else {
                restore_container_memberships(db, edge.scope, &tables, &edge.a, at)?;
            }
        }
    }
    reconcile_container_parents(db, edge.scope)
}

fn write_zone_container_off(
    db: &Connection,
    tables: &ZoneTables,
    id: &str,
    at: i64,
) -> KnResult<()> {
    db.execute(
        &format!(
            "INSERT INTO {}(id,parent_id,title,position,created_at,updated_at,deleted_at) VALUES(?1,NULL,'',0,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,deleted_at=excluded.deleted_at",
            tables.containers
        ),
        params![id, at, at, at],
    )
    .map_err(map_sql_err)?;
    if tables.is_review {
        db.execute(
            "UPDATE review_cards SET review_deck_id=?1 WHERE review_deck_id=?2",
            params![tables.default_id, id],
        )
        .map_err(map_sql_err)?;
        db.execute("DELETE FROM deck_settings WHERE folder_id=?1", [id])
            .map_err(map_sql_err)?;
    } else {
        db.execute(
            "UPDATE system_cards SET folder_id=?1 WHERE folder_id=?2",
            params![tables.default_id, id],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

fn write_zone_container_on(
    db: &Connection,
    tables: &ZoneTables,
    id: &str,
    title: &str,
    position: i64,
    at: i64,
) -> KnResult<()> {
    db.execute(
        &format!(
            "INSERT INTO {}(id,parent_id,title,position,created_at,updated_at,deleted_at) VALUES(?1,NULL,?2,?3,?4,?5,NULL) ON CONFLICT(id) DO UPDATE SET title=excluded.title,position=excluded.position,updated_at=excluded.updated_at,deleted_at=NULL",
            tables.containers
        ),
        params![id, title, position, at, at],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn is_container_live(db: &Connection, tables: &ZoneTables, id: &str) -> KnResult<bool> {
    exists(
        db,
        &format!(
            "SELECT 1 FROM {} WHERE id=?1 AND deleted_at IS NULL",
            tables.containers
        ),
        [id],
    )
}

fn system_folder_exists(db: &Connection, id: &str, at: i64) -> KnResult<bool> {
    exists(
        db,
        "SELECT 1 FROM system_folders f WHERE f.id=?1 AND f.deleted_at IS NULL
         AND (SELECT c.state FROM memory_events c WHERE c.scope='system_folder' AND c.a_id=f.id AND c.b_id='__container__' AND c.updated_at<=?2
           ORDER BY c.updated_at DESC,c.event_id DESC LIMIT 1) IS NOT 'off'",
        params![id, at],
    )
}

struct MembershipRow {
    a_id: String,
    payload: String,
    updated_at: i64,
    event_id: String,
}

fn read_container_removal(db: &Connection, scope: &str, id: &str) -> KnResult<Option<EventStamp>> {
    db.query_row(
        "SELECT updated_at,event_id FROM memory_events WHERE scope=?1 AND a_id=?2 AND b_id='__container__' AND state='off' ORDER BY updated_at DESC,event_id DESC LIMIT 1",
        params![scope, id],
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

fn read_active_memberships(
    db: &Connection,
    tables: &ZoneTables,
    id: &str,
) -> KnResult<Vec<MembershipRow>> {
    let mut stmt = db
        .prepare(
            "SELECT e.a_id,e.payload,e.updated_at,e.event_id FROM memory_events e WHERE e.scope=?1 AND e.b_id='__membership__'
             AND e.state='on' AND json_extract(e.payload,'$.containerId')=?2 AND NOT EXISTS (
               SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id AND newer.b_id=e.b_id
                 AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id))",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![tables.membership_scope, id], |r| {
            Ok(MembershipRow {
                a_id: r.get(0)?,
                payload: r.get(1)?,
                updated_at: r.get(2)?,
                event_id: r.get(3)?,
            })
        })
        .map_err(map_sql_err)?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(map_sql_err)?);
    }
    Ok(result)
}

fn restore_container_memberships(
    db: &Connection,
    scope: &str,
    tables: &ZoneTables,
    id: &str,
    at: i64,
) -> KnResult<()> {
    let removed = read_container_removal(db, scope, id)?;
    let memberships = read_active_memberships(db, tables, id)?;
    for row in memberships {
        if let Some(removed) = &removed {
            if row.updated_at > removed.updated_at {
                continue;
            }
            if row.updated_at == removed.updated_at
                && js_str_cmp(&row.event_id, &removed.event_id) != Ordering::Less
            {
                continue;
            }
        }
        let payload: Value = serde_json::from_str(&row.payload)
            .map_err(|err| KnError::Serialization(err.to_string()))?;
        if let Some(membership) = membership_payload(tables, &payload) {
            write_zone_membership(db, tables, &row.a_id, &membership, at)?;
        }
    }
    Ok(())
}

fn write_zone_membership(
    db: &Connection,
    tables: &ZoneTables,
    id: &str,
    membership: &Membership,
    at: i64,
) -> KnResult<()> {
    let live = if tables.is_review {
        is_container_live(db, tables, &membership.container_id)?
    } else {
        system_folder_exists(db, &membership.container_id, at)?
    };
    let container_id = if live {
        membership.container_id.as_str()
    } else {
        tables.default_id
    };
    if tables.is_review {
        db.execute(
            "UPDATE review_cards SET review_deck_id=?1 WHERE node_id=?2",
            params![container_id, id],
        )
        .map_err(map_sql_err)?;
    } else {
        db.execute(
            "UPDATE system_cards SET folder_id=?1, position=COALESCE(?2,(SELECT n.position FROM nodes n WHERE n.id=system_cards.node_id)), updated_at=MAX(updated_at,?3) WHERE node_id=?4",
            params![container_id, membership.position, at, id],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}
