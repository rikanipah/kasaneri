//! 旧快照中的有向关联、同级关联与手动先修覆盖。
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult, LegacyMigrationSummary};
use rusqlite::{params, Connection};
use serde_json::Value;
use std::collections::HashMap;

fn anchor(edge: &Value, key: &str) -> Option<String> {
    edge.get(key).filter(|v| !v.is_null()).map(Value::to_string)
}

pub(super) fn import_edges(
    conn: &Connection,
    root: &Value,
    is_cloze: &HashMap<&str, bool>,
    summary: &mut LegacyMigrationSummary,
) -> KnResult<()> {
    let endpoint = |edge: &Value, key: &str| -> KnResult<String> {
        edge.get(key)
            .and_then(Value::as_str)
            .filter(|id| is_cloze.contains_key(*id))
            .map(str::to_owned)
            .ok_or_else(|| KnError::InvalidInput(format!("旧快照关系端点无效：{key}")))
    };
    let mut relation = conn
        .prepare(
            "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role)
        VALUES(?1,?2,?3,?4,?5,?6)",
        )
        .map_err(map_sql_err)?;
    if let Some(edges) = root.get("relations").and_then(Value::as_array) {
        for edge in edges {
            let mut parent = endpoint(edge, "parentId")?;
            let mut child = endpoint(edge, "childId")?;
            let kind = edge
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("related");
            if kind == "sibling" && parent > child {
                std::mem::swap(&mut parent, &mut child);
            }
            summary.relations_imported += relation
                .execute(params![
                    parent,
                    child,
                    kind,
                    edge.get("sourceId").and_then(Value::as_str),
                    anchor(edge, "anchor"),
                    edge.get("relatedRole").and_then(Value::as_str)
                ])
                .map_err(map_sql_err)?;
        }
    }
    let mut dependency = conn.prepare("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,prerequisite_anchor,dependent_anchor)
        VALUES(?1,?2,?3,?4,?5)").map_err(map_sql_err)?;
    if let Some(edges) = root.get("prerequisites").and_then(Value::as_array) {
        for edge in edges {
            let from = endpoint(edge, "prerequisiteId")?;
            let to = endpoint(edge, "dependentId")?;
            let mode = edge
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("require");
            if mode == "require"
                && [from.as_str(), to.as_str()]
                    .iter()
                    .any(|id| is_cloze.get(id) != Some(&true))
            {
                return Err(KnError::InvalidInput("手动先修仅允许两张检测卡".into()));
            }
            summary.prerequisites_imported += dependency
                .execute(params![
                    from,
                    to,
                    mode,
                    anchor(edge, "prerequisiteAnchor"),
                    anchor(edge, "dependentAnchor")
                ])
                .map_err(map_sql_err)?;
        }
    }
    Ok(())
}
