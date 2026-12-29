//! 挂载库三分区完整树收集：从 Schema 48 读取待办树、体系树、记忆树当前存活节点。
//! 同父兄弟按「容器在前、原位置、id」稳定排序并归一化为 0..n-1，保证完整树可直接用于三路判断。
use crate::connection::map_sql_err;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[cfg(test)]
#[path = "mobile_structure_exchange_tests.rs"]
mod tests;

#[derive(Debug, Clone)]
struct Node {
    id: String,
    parent: Option<String>,
    position: i64,
    container: Option<String>,
    is_container: bool,
    kind: String,
    title: String,
    deleted: bool,
}

fn collect_todo(db: &Connection) -> KnResult<Vec<Node>> {
    let mut stmt = db
        .prepare(
            "SELECT id,parent_id,position,folder_id,kind,title,deleted_at IS NOT NULL \
             FROM nodes ORDER BY id",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, bool>(6)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        let (id, parent, position, folder_id, kind, title, deleted) = row.map_err(map_sql_err)?;
        let is_container = kind == "folder";
        let container = if is_container || deleted {
            None
        } else {
            folder_id
        };
        out.push(Node {
            id,
            parent: if deleted { None } else { parent },
            position: if deleted { 0 } else { position },
            container,
            is_container,
            kind,
            title,
            deleted,
        });
    }
    Ok(out)
}

fn collect_system(db: &Connection) -> KnResult<Vec<Node>> {
    let mut out = Vec::new();
    let mut stmt = db
        .prepare(
            "SELECT id,parent_id,position,title,deleted_at IS NOT NULL \
             FROM system_folders ORDER BY id",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })
        .map_err(map_sql_err)?;
    for row in rows {
        let (id, parent, position, title, deleted) = row.map_err(map_sql_err)?;
        out.push(Node {
            id,
            parent: if deleted { None } else { parent },
            position: if deleted { 0 } else { position },
            container: None,
            is_container: true,
            kind: "folder".to_owned(),
            title,
            deleted,
        });
    }
    let mut stmt = db
        .prepare(
            "SELECT sc.node_id,sc.folder_id,sc.parent_card_id,sc.position,n.title,n.deleted_at IS NOT NULL \
             FROM system_cards sc JOIN nodes n ON n.id=sc.node_id \
             JOIN system_folders f ON f.id=sc.folder_id \
             WHERE n.kind='material' ORDER BY sc.node_id",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, bool>(5)?,
            ))
        })
        .map_err(map_sql_err)?;
    for row in rows {
        let (id, folder_id, parent_card, position, title, deleted) = row.map_err(map_sql_err)?;
        let parent = parent_card.or_else(|| Some(folder_id.clone()));
        out.push(Node {
            id,
            parent: if deleted { None } else { parent },
            position: if deleted { 0 } else { position },
            container: if deleted { None } else { Some(folder_id) },
            is_container: false,
            kind: "material".to_owned(),
            title,
            deleted,
        });
    }
    Ok(out)
}

fn collect_memory(db: &Connection) -> KnResult<Vec<Node>> {
    let mut out = Vec::new();
    let mut stmt = db
        .prepare(
            "SELECT id,parent_id,position,title,deleted_at IS NOT NULL \
             FROM review_decks ORDER BY id",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })
        .map_err(map_sql_err)?;
    for row in rows {
        let (id, parent, position, title, deleted) = row.map_err(map_sql_err)?;
        out.push(Node {
            id,
            parent: if deleted { None } else { parent },
            position: if deleted { 0 } else { position },
            container: None,
            is_container: true,
            kind: "folder".to_owned(),
            title,
            deleted,
        });
    }
    let mut stmt = db
        .prepare(
            "SELECT rc.node_id,rc.review_deck_id,n.title,n.deleted_at IS NOT NULL \
             FROM review_cards rc JOIN nodes n ON n.id=rc.node_id \
             JOIN review_decks d ON d.id=rc.review_deck_id \
             WHERE n.kind='cloze' ORDER BY rc.node_id",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, bool>(3)?,
            ))
        })
        .map_err(map_sql_err)?;
    for row in rows {
        let (id, deck, title, deleted) = row.map_err(map_sql_err)?;
        out.push(Node {
            id,
            parent: if deleted { None } else { Some(deck.clone()) },
            position: 0,
            container: if deleted { None } else { Some(deck) },
            is_container: false,
            kind: "cloze".to_owned(),
            title,
            deleted,
        });
    }
    Ok(out)
}

/// 同父兄弟按容器优先、原位置、id 排序，归一化 order 为 0..n-1。
fn normalize(nodes: Vec<Node>) -> Vec<Value> {
    let mut groups: BTreeMap<Option<String>, Vec<usize>> = BTreeMap::new();
    for (index, node) in nodes.iter().enumerate() {
        groups.entry(node.parent.clone()).or_default().push(index);
    }
    let mut orders = vec![0_i64; nodes.len()];
    for mut indexes in groups.into_values() {
        indexes.sort_by(|&a, &b| {
            let (x, y) = (&nodes[a], &nodes[b]);
            y.is_container
                .cmp(&x.is_container)
                .then_with(|| x.position.cmp(&y.position))
                .then_with(|| x.id.cmp(&y.id))
        });
        for (rank, index) in indexes.into_iter().enumerate() {
            orders[index] = rank as i64;
        }
    }
    let mut out: Vec<(String, Value)> = nodes
        .into_iter()
        .enumerate()
        .map(|(index, node)| {
            (
                node.id.clone(),
                json!({
                    "id": node.id,
                    "parent": node.parent,
                    "order": orders[index],
                    "deleted": node.deleted,
                    "container": node.container,
                    "isContainer": node.is_container,
                    "kind": node.kind,
                    "title": node.title,
                }),
            )
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.into_iter().map(|(_, value)| value).collect()
}

/// 收集三棵完整树：`{todo:[...], system:[...], memory:[...]}`。
pub(super) fn collect(db: &Connection) -> KnResult<Value> {
    Ok(json!({
        "todo": normalize(collect_todo(db)?),
        "system": normalize(collect_system(db)?),
        "memory": normalize(collect_memory(db)?),
    }))
}
