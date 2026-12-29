//! memory 关联事件的方向槽位、旧记忆边投影与转换槽位协调，对齐桌面 `directed-relations.ts`。

use super::super::{exists, has_directed_relations, js_str_cmp, read_latest_relation_memory_event};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use std::cmp::Ordering;

struct RelatedRow {
    role: Option<String>,
    source_id: Option<String>,
    anchor: Option<String>,
}

fn read_related_relation(db: &Connection, a: &str, b: &str) -> KnResult<Option<RelatedRow>> {
    db.query_row(
        "SELECT related_role AS role,source_id AS sourceId,anchor FROM card_relations WHERE parent_id=?1 AND child_id=?2 AND kind='related'",
        params![a, b],
        |r| {
            Ok(RelatedRow {
                role: r.get(0)?,
                source_id: r.get(1)?,
                anchor: r.get(2)?,
            })
        },
    )
    .optional()
    .map_err(map_sql_err)
}

fn read_event_state(db: &Connection, event_id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT state FROM memory_events WHERE event_id=?1",
        [event_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

fn read_event_proof(db: &Connection, event_id: &str) -> KnResult<Option<(String, Option<String>)>> {
    db.query_row(
        "SELECT state,json_extract(payload,'$.role') FROM memory_events WHERE event_id=?1",
        [event_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(map_sql_err)
}

fn related_slot(
    db: &Connection,
    id: &str,
    target: &str,
    role: &str,
) -> KnResult<(String, String, Option<String>)> {
    let (a, b) = if js_str_cmp(id, target) == Ordering::Greater {
        (target.to_owned(), id.to_owned())
    } else {
        (id.to_owned(), target.to_owned())
    };
    let mut desired = Some(role.to_owned());
    if role != "sibling" && a != id {
        desired = Some(if role == "child" { "parent" } else { "child" }.to_owned());
    }
    if let Some(current) = desired.as_deref() {
        if current != "sibling" && has_directed_relations(db)? {
            let inverse = if current == "child" {
                "parent"
            } else {
                "child"
            };
            let first = read_related_relation(db, &a, &b)?;
            let first_role = first.as_ref().and_then(|row| row.role.as_deref());
            if first_role == Some(current) {
                return Ok((a, b, Some(current.to_owned())));
            }
            let other = read_related_relation(db, &b, &a)?;
            let other_role = other.as_ref().and_then(|row| row.role.as_deref());
            if other_role == Some(inverse) || (first_role.is_some() && other.is_none()) {
                return Ok((b, a, Some(inverse.to_owned())));
            }
            if first_role.is_some() && other.is_some() {
                return Err(KnError::InvalidInput("关联方向存在冲突。".to_owned()));
            }
        }
    }
    Ok((a, b, desired))
}

pub(super) fn project_legacy_relation(
    db: &Connection,
    parent: &str,
    child: &str,
    on: bool,
    at: i64,
    event: &str,
) -> KnResult<()> {
    let (a, b, role) = related_slot(db, parent, child, "child")?;
    let existing = read_related_relation(db, &a, &b)?;
    let current = read_latest_relation_memory_event(db, "relation", &a, &b, Some("related"))?;
    if let Some(current) = &current {
        if current.updated_at > at
            || (current.updated_at == at && js_str_cmp(&current.event_id, event) != Ordering::Less)
        {
            return Ok(());
        }
    }
    if on {
        match &existing {
            None => {
                db.execute(
                    "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?1,?2,'related',?3)",
                    params![a, b, role],
                )
                .map_err(map_sql_err)?;
            }
            Some(row) if row.role.is_none() => {
                db.execute(
                    "UPDATE card_relations SET related_role=?1 WHERE parent_id=?2 AND child_id=?3 AND kind='related'",
                    params![role, a, b],
                )
                .map_err(map_sql_err)?;
            }
            Some(_) => {}
        }
        return Ok(());
    }
    let existing_role = existing.as_ref().and_then(|row| row.role.as_deref());
    if existing_role != role.as_deref()
        || current.is_some()
        || exists(
            db,
            "SELECT 1 FROM relation_upgrade_v48 WHERE parent_id=?1 AND child_id=?2 AND outcome='merged'",
            params![parent, child],
        )?
    {
        return Ok(());
    }
    db.execute(
        "DELETE FROM card_relations WHERE parent_id=?1 AND child_id=?2 AND kind='related'",
        params![a, b],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn temporary_removal(db: &Connection, a: &str, b: &str, at: i64) -> KnResult<bool> {
    let Some(reverse) = read_latest_relation_memory_event(db, "relation", b, a, Some("related"))?
    else {
        return Ok(false);
    };
    if reverse.updated_at <= at {
        return Ok(false);
    }
    if read_event_state(db, &reverse.event_id)?.as_deref() != Some("off") {
        return Ok(false);
    }
    let reverse_on = exists(
        db,
        "SELECT 1 FROM memory_events WHERE scope='relation' AND a_id=?1 AND b_id=?2
         AND state='on' AND json_extract(payload,'$.kind')='related' LIMIT 1",
        params![b, a],
    )?;
    Ok(!reverse_on)
}

pub(super) fn apply_temporary_removal(db: &Connection, a: &str, b: &str) -> KnResult<()> {
    let Some(latest) = read_latest_relation_memory_event(db, "relation", a, b, Some("related"))?
    else {
        return Ok(());
    };
    if !latest.event_id.starts_with("memory:v48:")
        || !temporary_removal(db, a, b, latest.updated_at)?
    {
        return Ok(());
    }
    let proof = read_event_proof(db, &latest.event_id)?;
    let edge = read_related_relation(db, a, b)?;
    let Some((state, proof_role)) = proof else {
        return Ok(());
    };
    if state != "on" {
        return Ok(());
    }
    let Some(edge) = edge else {
        return Ok(());
    };
    let has_anchor = edge.anchor.as_deref().is_some_and(|text| !text.is_empty());
    let has_source = edge
        .source_id
        .as_deref()
        .is_some_and(|text| !text.is_empty());
    if edge.role != proof_role || has_anchor || has_source {
        return Ok(());
    }
    db.execute(
        "DELETE FROM card_relations WHERE parent_id=?1 AND child_id=?2 AND kind='related'",
        params![a, b],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn reconcile_converted_slot(
    db: &Connection,
    a: &str,
    b: &str,
    role: &str,
    at: i64,
) -> KnResult<bool> {
    let inverse = if role == "child" { "parent" } else { "child" };
    let other = read_related_relation(db, b, a)?;
    let reverse = read_latest_relation_memory_event(db, "relation", b, a, Some("related"))?;
    if reverse.is_some() {
        if temporary_removal(db, a, b, at)? {
            return Ok(false);
        }
        return Ok(other.and_then(|row| row.role).as_deref() != Some(inverse));
    }
    let Some(other) = other else {
        return Ok(true);
    };
    if other.role.as_deref() != Some(inverse) {
        return Ok(true);
    }
    let has_anchor = other.anchor.as_deref().is_some_and(|text| !text.is_empty());
    let has_source = other
        .source_id
        .as_deref()
        .is_some_and(|text| !text.is_empty());
    if has_anchor || has_source {
        return Ok(false);
    }
    let (p, q) = if role == "child" { (a, b) } else { (b, a) };
    let Some(memory) = read_latest_relation_memory_event(db, "relation", p, q, Some("memory"))?
    else {
        return Ok(false);
    };
    if memory.updated_at > at || read_event_state(db, &memory.event_id)?.as_deref() != Some("on") {
        return Ok(false);
    }
    db.execute(
        "DELETE FROM card_relations WHERE parent_id=?1 AND child_id=?2 AND kind='related'",
        params![b, a],
    )
    .map_err(map_sql_err)?;
    Ok(true)
}

pub(super) fn reserve_related_slot(
    db: &Connection,
    a: &str,
    b: &str,
    role: Option<&str>,
) -> KnResult<()> {
    let Some(role) = role else {
        return Ok(());
    };
    if js_str_cmp(a, b) != Ordering::Less
        || !matches!(role, "parent" | "child")
        || !has_directed_relations(db)?
    {
        return Ok(());
    }
    let Some(prior) = read_related_relation(db, a, b)? else {
        return Ok(());
    };
    let Some(prior_role) = prior.role.as_deref() else {
        return Ok(());
    };
    if prior_role == role || (prior_role != "parent" && prior_role != "child") {
        return Ok(());
    }
    let (parent, child) = if prior_role == "child" {
        (a, b)
    } else {
        (b, a)
    };
    let migrated = exists(
        db,
        "SELECT 1 FROM relation_upgrade_v48 WHERE parent_id=?1 AND child_id=?2 AND outcome='converted'",
        params![parent, child],
    )?;
    if !migrated {
        let Some(old) =
            read_latest_relation_memory_event(db, "relation", parent, child, Some("memory"))?
        else {
            return Ok(());
        };
        if read_event_state(db, &old.event_id)?.as_deref() != Some("on") {
            return Ok(());
        }
    }
    if read_related_relation(db, b, a)?.is_some() {
        return Err(KnError::InvalidInput("反向关联存储冲突。".to_owned()));
    }
    db.execute(
        "UPDATE card_relations SET parent_id=?1,child_id=?2,related_role=?3 WHERE parent_id=?4 AND child_id=?5 AND kind='related'",
        params![b, a, role, a, b],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn is_memory_relation_cycle(
    db: &Connection,
    child_id: &str,
    parent_id: &str,
) -> KnResult<bool> {
    let hit: i64 = db
        .query_row(
            "WITH RECURSIVE d(id) AS (
               SELECT ?1 UNION SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
             ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?2)",
            params![child_id, parent_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(hit != 0)
}
