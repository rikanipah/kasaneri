//! 移动端体系图谱邻域：对齐前端 graphFor 的可见 material 节点、嵌套/关联边与截断语义。
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use crate::connection::map_sql_err;
use kn_kernel::KnResult;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

type IdSet = HashSet<String>;
// (source, target, kind)
type Edge = (String, String, &'static str);

struct GraphNode {
    id: String,
    title: String,
    folder_id: String,
    parent_card_id: Option<String>,
}

fn opt_text(a: &Value, key: &str) -> Option<String> {
    a.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn i64_arg(a: &Value, key: &str, default: i64) -> i64 {
    a.get(key).and_then(Value::as_i64).unwrap_or(default)
}

fn allowed_folders(db: &Connection, root: &str) -> KnResult<IdSet> {
    let mut stmt = db
        .prepare(
            "WITH RECURSIVE tree(id) AS (SELECT ?1 UNION SELECT f.id FROM system_folders f \
             JOIN tree t ON f.parent_id=t.id WHERE f.deleted_at IS NULL) SELECT id FROM tree",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([root], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    let mut allowed = IdSet::new();
    for row in rows {
        allowed.insert(row.map_err(map_sql_err)?);
    }
    Ok(allowed)
}

fn load_nodes(db: &Connection, filter: Option<&IdSet>) -> KnResult<Vec<GraphNode>> {
    let mut stmt = db
        .prepare(
            "SELECT n.id, n.title, coalesce(s.folder_id, 'system-folder:default'), s.parent_card_id \
             FROM nodes n LEFT JOIN system_cards s ON s.node_id=n.id \
             WHERE n.deleted_at IS NULL AND n.kind='material'",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .map_err(map_sql_err)?;
    let mut nodes = Vec::new();
    for row in rows {
        let (id, title, folder_id, parent_card_id) = row.map_err(map_sql_err)?;
        if filter.is_none_or(|allowed| allowed.contains(&folder_id)) {
            nodes.push(GraphNode {
                id,
                title,
                folder_id,
                parent_card_id,
            });
        }
    }
    Ok(nodes)
}

fn edges_for(db: &Connection, ns: &[GraphNode], vis: &IdSet) -> KnResult<Vec<Edge>> {
    let mut edges: Vec<Edge> = Vec::new();
    let mut seen: HashSet<Edge> = HashSet::new();
    for n in ns {
        let Some(p) = &n.parent_card_id else {
            continue;
        };
        let key = (p.clone(), n.id.clone(), "nested");
        if p != &n.id && vis.contains(p) && seen.insert(key.clone()) {
            edges.push(key);
        }
    }
    let mut stmt = db
        .prepare_cached(
            "SELECT parent_id, child_id FROM card_relations WHERE kind IN ('related','sibling')",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(map_sql_err)?;
    for row in rows {
        let (p, c) = row.map_err(map_sql_err)?;
        let key = (p.clone(), c.clone(), "related");
        if p != c && vis.contains(&p) && vis.contains(&c) && seen.insert(key.clone()) {
            edges.push(key);
        }
    }
    Ok(edges)
}

/// 移动局部邻域按前沿走索引。局部模式绝不加载全部提取卡，截断在遍历结束后统一执行。
fn local_edges(db: &Connection, center: &str, depth: i64) -> KnResult<(Vec<GraphNode>, Vec<Edge>)> {
    let read_node = |id: &str| -> KnResult<Option<GraphNode>> {
        db.prepare_cached("SELECT n.id,n.title,coalesce(s.folder_id,'system-folder:default'),s.parent_card_id FROM nodes n JOIN system_cards s ON s.node_id=n.id WHERE n.id=?1 AND n.deleted_at IS NULL AND n.kind='material'")
            .map_err(map_sql_err)?.query_row([id], |r| Ok(GraphNode { id: r.get(0)?, title: r.get(1)?, folder_id: r.get(2)?, parent_card_id: r.get(3)? })).optional().map_err(map_sql_err)
    };
    let Some(center_node) = read_node(center)? else {
        return Ok((Vec::new(), Vec::new()));
    };
    let mut seen_ids: IdSet = HashSet::from([center.to_owned()]);
    let mut nodes = vec![center_node];
    let mut frontier = vec![center.to_owned()];
    let mut edges: Vec<Edge> = Vec::new();
    let mut seen: HashSet<Edge> = HashSet::new();
    for _ in 0..depth {
        let mut next: Vec<String> = Vec::new();
        for id in &frontier {
            let mut links: Vec<(String, String, &'static str)> = Vec::new();
            let parent: Option<String> = db
                .prepare_cached("SELECT parent_card_id FROM system_cards WHERE node_id=?1")
                .map_err(map_sql_err)?
                .query_row([id], |r| r.get(0))
                .map_err(map_sql_err)?;
            if let Some(parent) = parent {
                links.push((parent, id.clone(), "nested"));
            }
            let mut stmt = db
                .prepare_cached(
                    "SELECT node_id FROM system_cards WHERE parent_card_id=?1 ORDER BY node_id",
                )
                .map_err(map_sql_err)?;
            for row in stmt
                .query_map([id], |r| r.get::<_, String>(0))
                .map_err(map_sql_err)?
            {
                links.push((id.clone(), row.map_err(map_sql_err)?, "nested"));
            }
            let mut stmt = db.prepare_cached("SELECT child_id FROM card_relations WHERE parent_id=?1 AND kind IN ('related','sibling') ORDER BY child_id,kind").map_err(map_sql_err)?;
            for row in stmt
                .query_map([id], |r| r.get::<_, String>(0))
                .map_err(map_sql_err)?
            {
                let n = row.map_err(map_sql_err)?;
                links.push((id.clone(), n, "related"));
            }
            let mut stmt = db.prepare_cached("SELECT parent_id FROM card_relations WHERE child_id=?1 AND kind IN ('related','sibling') ORDER BY kind,parent_id").map_err(map_sql_err)?;
            for row in stmt
                .query_map([id], |r| r.get::<_, String>(0))
                .map_err(map_sql_err)?
            {
                let n = row.map_err(map_sql_err)?;
                links.push((n, id.clone(), "related"));
            }
            for (p, c, k) in links {
                for endpoint in [&p, &c] {
                    if !seen_ids.contains(endpoint) {
                        if let Some(node) = read_node(endpoint)? {
                            seen_ids.insert(endpoint.clone());
                            nodes.push(node);
                            next.push(endpoint.clone());
                        }
                    }
                }
                if p != c
                    && seen_ids.contains(&p)
                    && seen_ids.contains(&c)
                    && seen.insert((p.clone(), c.clone(), k))
                {
                    edges.push((p, c, k));
                }
            }
        }
        frontier = next;
        if frontier.is_empty() {
            break;
        }
    }
    Ok((nodes, edges))
}

pub(super) fn graph(db: &Connection, a: &Value) -> KnResult<Value> {
    let center_id = opt_text(a, "centerId");
    let local = match a.get("scope").and_then(Value::as_str) {
        Some("local") => true,
        Some("global") => false,
        _ => center_id.is_some(),
    };
    let depth = i64_arg(a, "depth", 2).clamp(1, 4);
    let limit_i64 = i64_arg(a, "limit", 300).clamp(1, 600);
    let limit = limit_i64 as usize;
    let max_edges = i64_arg(a, "maxEdges", limit_i64 * 4).clamp(1, 2400) as usize;
    let folder_id = opt_text(a, "folderId").filter(|s| s != "__all__");
    let allowed = folder_id
        .as_deref()
        .map(|r| allowed_folders(db, r))
        .transpose()?;
    let empty = |cid: Option<&str>| json!({"nodes":[],"edges":[],"folders":[],"centerId":cid,"truncated":0});
    if local {
        let Some(cid) = center_id.as_deref() else {
            return Ok(empty(None));
        };
        let allowed = allowed.as_ref();
        let (all, edges) = local_edges(db, cid, depth)?;
        let nodes: Vec<GraphNode> = all
            .into_iter()
            .filter(|n| allowed.is_none_or(|set| set.contains(&n.folder_id)))
            .collect();
        let ids: IdSet = nodes.iter().map(|n| n.id.clone()).collect();
        let edges: Vec<Edge> = edges
            .into_iter()
            .filter(|(s, t, _)| ids.contains(s) && ids.contains(t))
            .collect();
        finish_graph(nodes, edges, center_id, limit, max_edges)
    } else {
        let nodes = load_nodes(db, allowed.as_ref())?;
        let vis: IdSet = nodes.iter().map(|n| n.id.clone()).collect();
        let edges = edges_for(db, &nodes, &vis)?;
        finish_graph(nodes, edges, center_id, limit, max_edges)
    }
}

fn finish_graph(
    nodes: Vec<GraphNode>,
    edges: Vec<Edge>,
    center_id: Option<String>,
    limit: usize,
    max_edges: usize,
) -> KnResult<Value> {
    let mut candidates: Vec<usize> = (0..nodes.len()).collect();
    let cand_ids: IdSet = nodes.iter().map(|n| n.id.clone()).collect();
    let mut degree: HashMap<&str, usize> = HashMap::new();
    for (s, t, _) in &edges {
        if cand_ids.contains(s) && cand_ids.contains(t) {
            *degree.entry(s.as_str()).or_insert(0) += 1;
            *degree.entry(t.as_str()).or_insert(0) += 1;
        }
    }
    let center = center_id.as_deref();
    candidates.sort_by_key(|&i| {
        let n = &nodes[i];
        let d = degree.get(n.id.as_str()).copied().unwrap_or(0);
        (Some(n.id.as_str()) != center, Reverse(d), n.id.clone())
    });
    let total = candidates.len();
    let truncated = total.saturating_sub(limit);
    if total > limit {
        candidates.truncate(limit);
    }
    let kept: HashSet<&str> = candidates.iter().map(|&i| nodes[i].id.as_str()).collect();
    let mut kept_edges: Vec<&Edge> = edges
        .iter()
        .filter(|(s, t, _)| kept.contains(s.as_str()) && kept.contains(t.as_str()))
        .collect();
    if kept_edges.len() > max_edges {
        kept_edges.truncate(max_edges);
    }
    let mut final_degree: HashMap<&str, usize> = HashMap::new();
    for (s, t, _) in &kept_edges {
        *final_degree.entry(s.as_str()).or_insert(0) += 1;
        *final_degree.entry(t.as_str()).or_insert(0) += 1;
    }
    let out_nodes: Vec<Value> = candidates.iter().map(|&i| { let n = &nodes[i]; json!({"id": n.id, "title": n.title, "folderId": n.folder_id, "degree": final_degree.get(n.id.as_str()).copied().unwrap_or(0)}) }).collect();
    let out_edges: Vec<Value> = kept_edges
        .iter()
        .map(|(s, t, k)| json!({"source": s, "target": t, "kind": k}))
        .collect();
    Ok(
        json!({"nodes": out_nodes, "edges": out_edges, "folders": [], "centerId": center_id, "truncated": truncated}),
    )
}

#[cfg(test)]
#[path = "mobile_graph_local_tests.rs"]
mod local_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::LibraryConn;
    use rusqlite::params;

    type TestResult = Result<(), Box<dyn std::error::Error>>;
    const DEF: &str = "system-folder:default";
    const NODE_INS: &str = "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id,priority) VALUES(?1,'folder:unfiled',?2,?1,0,'2024-01-01T00:00:00.000Z','2024-01-01T00:00:00.000Z','folder:unfiled',5)";
    const SC_INS: &str = "INSERT INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) VALUES(?1,?2,?3,0,1)";
    const REL_INS: &str =
        "INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?1,?2,'related')";
    const SF_INS: &str = "INSERT INTO system_folders(id,parent_id,title,position,created_at,updated_at) VALUES(?1,?2,?1,0,1,1)";

    fn run(f: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
        let dir = std::env::temp_dir().join(format!("kn-mobile-graph-{}", uuid::Uuid::new_v4()));
        let mut lib = LibraryConn::open(&dir, true)?;
        let res = f(&mut lib.conn);
        drop(lib);
        let _ = std::fs::remove_dir_all(&dir);
        res
    }

    fn node(
        c: &Connection,
        id: &str,
        kind: &str,
        folder: &str,
        parent: Option<&str>,
    ) -> TestResult {
        c.execute(NODE_INS, params![id, kind])?;
        if kind == "material" {
            c.execute(SC_INS, params![id, folder, parent])?;
        }
        Ok(())
    }

    fn rel(db: &Connection, parent: &str, child: &str) -> TestResult {
        db.execute(REL_INS, params![parent, child])?;
        Ok(())
    }

    fn sf(db: &Connection, id: &str, parent: Option<&str>) -> TestResult {
        db.execute(SF_INS, params![id, parent])?;
        Ok(())
    }

    fn ordered_ids(out: &Value) -> Vec<&str> {
        let a = out["nodes"].as_array();
        a.map(|xs| xs.iter().filter_map(|n| n["id"].as_str()).collect())
            .unwrap_or_default()
    }

    fn ids(out: &Value) -> Vec<&str> {
        let mut v = ordered_ids(out);
        v.sort_unstable();
        v
    }

    fn has_edge(es: &[Value], s: &str, t: &str, k: &str) -> bool {
        es.iter()
            .any(|e| e["source"] == s && e["target"] == t && e["kind"] == k)
    }

    #[test]
    fn nested_and_related_edges_exclude_non_material() -> TestResult {
        run(|db| {
            node(db, "m1", "material", DEF, None)?;
            node(db, "m2", "material", DEF, Some("m1"))?;
            node(db, "m3", "material", DEF, None)?;
            node(db, "c1", "cloze", DEF, None)?;
            node(db, "t1", "topic", DEF, None)?;
            rel(db, "m2", "m3")?;
            rel(db, "c1", "m1")?;
            let out = graph(db, &json!({}))?;
            assert_eq!(ids(&out), vec!["m1", "m2", "m3"]);
            let es = out["edges"].as_array().ok_or("edges 不是数组")?;
            assert_eq!(es.len(), 2);
            assert!(has_edge(es, "m1", "m2", "nested"));
            assert!(has_edge(es, "m2", "m3", "related"));
            assert!(!has_edge(es, "c1", "m1", "related"));
            assert!(out["nodes"][0]["id"] == "m2" && out["nodes"][0]["degree"] == 2);
            Ok(())
        })
    }

    #[test]
    fn folder_filter_expands_system_subtree() -> TestResult {
        run(|db| {
            sf(db, "sys-root", None)?;
            sf(db, "sys-child", Some("sys-root"))?;
            sf(db, "sys-other", None)?;
            node(db, "a", "material", "sys-root", None)?;
            node(db, "b", "material", "sys-child", None)?;
            node(db, "c", "material", "sys-other", None)?;
            node(db, "d", "material", DEF, None)?;
            let out = graph(db, &json!({"folderId": "sys-root"}))?;
            assert_eq!(ids(&out), vec!["a", "b"]);
            for fid in [json!("__all__"), json!(""), Value::Null] {
                let out = graph(db, &json!({"folderId": fid}))?;
                assert_eq!(out["nodes"].as_array().map(Vec::len), Some(4));
            }
            Ok(())
        })
    }

    #[test]
    fn local_scope_bfs_depth_and_missing_center() -> TestResult {
        run(|db| {
            node(db, "a", "material", DEF, None)?;
            node(db, "b", "material", DEF, Some("a"))?;
            node(db, "c", "material", DEF, None)?;
            node(db, "d", "material", DEF, None)?;
            node(db, "e", "material", DEF, None)?;
            rel(db, "b", "c")?;
            rel(db, "c", "d")?;
            let out = graph(db, &json!({"centerId": "a"}))?;
            assert_eq!(ids(&out), vec!["a", "b", "c"]);
            assert!(out["centerId"] == "a" && out["truncated"] == 0);
            assert_eq!(out["folders"], json!([]));
            let out = graph(db, &json!({"scope": "local", "centerId": "a", "depth": 1}))?;
            assert_eq!(ids(&out), vec!["a", "b"]);
            let out = graph(db, &json!({"scope": "local", "centerId": "missing"}))?;
            let empty =
                json!({"nodes":[],"edges":[],"folders":[],"centerId":"missing","truncated":0});
            assert_eq!(out, empty);
            let out = graph(db, &json!({"scope": "global"}))?;
            assert_eq!(out["nodes"].as_array().map(Vec::len), Some(5));
            assert_eq!(out["centerId"], Value::Null);
            Ok(())
        })
    }

    #[test]
    fn truncation_keeps_center_prefers_degree_and_counts_exact() -> TestResult {
        run(|db| {
            for id in ["c", "h", "a", "b", "d"] {
                node(db, id, "material", DEF, None)?;
            }
            for (p, c) in [("c", "h"), ("c", "a"), ("h", "a"), ("h", "b"), ("h", "d")] {
                rel(db, p, c)?;
            }
            let out = graph(db, &json!({"scope": "local", "centerId": "c", "limit": 2}))?;
            assert_eq!(ordered_ids(&out), vec!["c", "h"]);
            assert_eq!(out["truncated"], 3);
            let es = out["edges"].as_array().ok_or("edges 不是数组")?;
            assert_eq!(es.len(), 1);
            assert!(es[0]["source"] == "c" && es[0]["target"] == "h");
            let ns = out["nodes"].as_array().ok_or("nodes 不是数组")?;
            assert!(ns.iter().all(|n| n["degree"] == 1));
            let out = graph(db, &json!({"scope": "global", "limit": 2}))?;
            assert_eq!(ordered_ids(&out), vec!["h", "a"]);
            assert_eq!(out["truncated"], 3);
            let out = graph(db, &json!({"scope": "global", "limit": 10, "maxEdges": 2}))?;
            assert_eq!(out["edges"].as_array().map(Vec::len), Some(2));
            Ok(())
        })
    }
}
