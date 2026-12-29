//! memory 分区容器父级收敛与体系树归属投影，对齐桌面 `memory-ops.ts` 与 `system-card-sql.ts`。

use super::super::{encode, record_memory_event};
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::KnResult;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

struct ParentRow {
    id: String,
    parent_id: Option<String>,
    title: Option<String>,
    position: SqlValue,
    desired: Option<String>,
}

fn read_container_parent_rows(
    db: &Connection,
    containers: &str,
    scope: &str,
) -> KnResult<Vec<ParentRow>> {
    let mut stmt = db
        .prepare(&format!(
            "SELECT c.id,c.parent_id,c.title,c.position,
               CASE WHEN e.event_id IS NULL THEN c.parent_id ELSE json_extract(e.payload,'$.parentId') END AS desired,
               COALESCE(e.updated_at,c.created_at) AS stamp,COALESCE(e.event_id,'') AS event
             FROM {containers} c LEFT JOIN memory_events e ON e.event_id=(
               SELECT event_id FROM memory_events WHERE scope=?1 AND a_id=c.id AND b_id='__container__'
               ORDER BY updated_at DESC,event_id DESC LIMIT 1
             ) WHERE c.deleted_at IS NULL ORDER BY stamp,event,c.id"
        ))
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([scope], |r| {
            let desired: SqlValue = r.get(4)?;
            let desired = match desired {
                SqlValue::Text(text) => Some(text),
                _ => None,
            };
            Ok(ParentRow {
                id: r.get(0)?,
                parent_id: r.get(1)?,
                title: r.get(2)?,
                position: r.get(3)?,
                desired,
            })
        })
        .map_err(map_sql_err)?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(map_sql_err)?);
    }
    Ok(result)
}

fn position_json(value: &SqlValue) -> Value {
    match value {
        SqlValue::Integer(int) => json!(int),
        SqlValue::Real(real) => {
            if *real == 0.0 {
                json!(0)
            } else {
                json!(real)
            }
        }
        _ => json!(0),
    }
}

pub(super) fn reconcile_container_parents(db: &Connection, scope: &str) -> KnResult<()> {
    let tables = super::zone_tables(scope);
    let containers = tables.containers;
    let default_id = tables.default_id;
    let rows = read_container_parent_rows(db, containers, scope)?;
    let known: HashSet<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut parents: HashMap<String, Option<String>> = HashMap::new();
    for row in &rows {
        let mut parent = if row.id != default_id {
            match &row.desired {
                Some(desired) if known.contains(desired.as_str()) => Some(desired.clone()),
                _ => None,
            }
        } else {
            None
        };
        let mut cut = false;
        let mut ancestor = parent.clone();
        while let Some(current) = ancestor {
            if current == row.id {
                parent = None;
                cut = true;
                break;
            }
            ancestor = parents.get(&current).cloned().flatten();
        }
        parents.insert(row.id.clone(), parent.clone());
        if parent != row.parent_id {
            db.execute(
                &format!("UPDATE {containers} SET parent_id=?1 WHERE id=?2"),
                params![parent, row.id],
            )
            .map_err(map_sql_err)?;
        }
        if cut {
            let payload = json!({
                "title": row.title.clone().unwrap_or_default(),
                "parentId": parent,
                "position": position_json(&row.position),
            });
            record_memory_event(
                db,
                scope,
                &row.id,
                "__container__",
                true,
                &payload,
                now_millis(),
            )?;
        }
    }
    Ok(())
}

pub(super) fn project_system_folders(
    db: &Connection,
    cards: &[&str],
    folders: &[&str],
) -> KnResult<bool> {
    if cards.is_empty() && folders.is_empty() {
        return Ok(false);
    }
    let restore_folders = !folders.is_empty();
    let restored = if restore_folders {
        "UNION SELECT e.a_id FROM memory_events e
      WHERE e.scope='system_card' AND e.b_id='__membership__' AND e.state='on'
        AND json_extract(e.payload,'$.containerId') IN (SELECT value FROM json_each(?2))
        AND NOT EXISTS (SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id
          AND newer.b_id=e.b_id AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id))"
    } else {
        ""
    };
    let default_param = if restore_folders { "?3" } else { "?2" };
    let sql = format!(
        "WITH RECURSIVE affected(id) AS (
      SELECT value FROM json_each(?1) {restored}
      UNION SELECT c.node_id FROM affected a JOIN system_cards c ON c.parent_card_id=a.id
    ), roots AS (
      SELECT c.node_id,c.folder_id,c.parent_card_id FROM affected a JOIN system_cards c ON c.node_id=a.id
      WHERE c.parent_card_id IS NULL OR c.parent_card_id NOT IN (SELECT id FROM affected)
    ), projected(id,folder) AS (
      SELECT r.node_id,COALESCE(p.folder_id,CASE
        WHEN e.event_id IS NULL THEN r.folder_id
        WHEN f.id IS NOT NULL AND (SELECT c.state FROM memory_events c
          WHERE c.scope='system_folder' AND c.a_id=f.id AND c.b_id='__container__' AND c.updated_at<=e.updated_at
          ORDER BY c.updated_at DESC,c.event_id DESC LIMIT 1) IS NOT 'off' THEN f.id
        ELSE {default_param} END)
      FROM roots r LEFT JOIN system_cards p ON p.node_id=r.parent_card_id
      LEFT JOIN memory_events e ON e.event_id=(
        SELECT event_id FROM memory_events WHERE scope='system_card' AND a_id=r.node_id AND b_id='__membership__'
          AND state='on' ORDER BY updated_at DESC,event_id DESC LIMIT 1
      )
      LEFT JOIN system_folders f ON f.id=json_extract(e.payload,'$.containerId') AND f.deleted_at IS NULL
      UNION ALL SELECT c.node_id,p.folder FROM projected p JOIN system_cards c ON c.parent_card_id=p.id
    )
    UPDATE system_cards AS s SET folder_id=p.folder FROM projected p
    WHERE s.node_id IN (SELECT id FROM affected) AND s.node_id=p.id AND s.folder_id<>p.folder"
    );
    let cards_json = encode(&json!(cards))?;
    let changes = if restore_folders {
        let folders_json = encode(&json!(folders))?;
        db.execute(
            &sql,
            params![cards_json, folders_json, "system-folder:default"],
        )
        .map_err(map_sql_err)?
    } else {
        db.execute(&sql, params![cards_json, "system-folder:default"])
            .map_err(map_sql_err)?
    };
    Ok(changes > 0)
}
