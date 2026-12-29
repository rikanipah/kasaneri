//! Schema 48 四大数据库硬不变量核验与热路径 EXPLAIN QUERY PLAN 索引审计。
use std::collections::{HashMap, HashSet};

use kn_kernel::{InvariantReport, InvariantViolation, KnResult, QueryPlanEntry};
use rusqlite::Connection;

use crate::connection::map_sql_err;

struct NodeRow {
    id: String,
    parent_id: Option<String>,
    folder_id: Option<String>,
    kind: String,
}

pub fn assert_all_db_invariants(conn: &Connection) -> KnResult<InvariantReport> {
    let mut violations = Vec::new();

    // 不变量 1：全部在用非文件夹节点必有存活父节点，且 folder_id 与真实祖先文件夹一致、树无环
    let mut stmt = conn
        .prepare("SELECT id, parent_id, folder_id, kind FROM nodes WHERE deleted_at IS NULL")
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(NodeRow {
                id: r.get(0)?,
                parent_id: r.get(1)?,
                folder_id: r.get(2)?,
                kind: r.get(3)?,
            })
        })
        .map_err(map_sql_err)?;

    let mut nodes: Vec<NodeRow> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    for item in rows {
        let row = item.map_err(map_sql_err)?;
        let idx = nodes.len();
        by_id.insert(row.id.clone(), idx);
        nodes.push(row);
    }

    for node in &nodes {
        if node.kind == "folder" {
            if node.folder_id.is_some() {
                violations.push(InvariantViolation {
                    invariant: "nodes-folder-ownership".to_string(),
                    detail: format!("文件夹 {} 的 folder_id 必须为空", node.id),
                });
            }
            if let Some(pid) = &node.parent_id {
                let valid = by_id
                    .get(pid)
                    .map(|&i| nodes[i].kind == "folder")
                    .unwrap_or(false);
                if !valid {
                    violations.push(InvariantViolation {
                        invariant: "nodes-folder-parent".to_string(),
                        detail: format!("文件夹 {} 的父级 {} 不是存活文件夹", node.id, pid),
                    });
                }
            }
            let mut seen = HashSet::new();
            let mut cur = Some(node);
            while let Some(c) = cur {
                if !seen.insert(c.id.as_str()) {
                    violations.push(InvariantViolation {
                        invariant: "nodes-folder-cycle".to_string(),
                        detail: format!("文件夹树存在循环：{}", node.id),
                    });
                    break;
                }
                cur = c
                    .parent_id
                    .as_ref()
                    .and_then(|p| by_id.get(p))
                    .map(|&i| &nodes[i]);
            }
        } else {
            let parent_live = node
                .parent_id
                .as_ref()
                .is_some_and(|p| by_id.contains_key(p));
            if !parent_live {
                violations.push(InvariantViolation {
                    invariant: "nodes-card-parent".to_string(),
                    detail: format!("卡片 {} 缺少存活父节点", node.id),
                });
            }
            let folder_live = node
                .folder_id
                .as_ref()
                .and_then(|f| by_id.get(f))
                .is_some_and(|&i| nodes[i].kind == "folder");
            if !folder_live {
                violations.push(InvariantViolation {
                    invariant: "nodes-card-folder".to_string(),
                    detail: format!("卡片 {} 的 folder_id 未指向存活文件夹", node.id),
                });
            }
            let mut seen = HashSet::new();
            let mut cur = Some(node);
            let mut root_folder: Option<&str> = None;
            while let Some(c) = cur {
                if !seen.insert(c.id.as_str()) {
                    violations.push(InvariantViolation {
                        invariant: "nodes-tree-cycle".to_string(),
                        detail: format!("节点树存在循环：{}", node.id),
                    });
                    break;
                }
                if c.kind == "folder" {
                    root_folder = Some(c.id.as_str());
                    break;
                }
                cur = c
                    .parent_id
                    .as_ref()
                    .and_then(|p| by_id.get(p))
                    .map(|&i| &nodes[i]);
            }
            if root_folder != node.folder_id.as_deref() {
                violations.push(InvariantViolation {
                    invariant: "nodes-folder-mismatch".to_string(),
                    detail: format!(
                        "卡片 {} folder_id={:?} 与真实祖先文件夹 {:?} 不一致",
                        node.id, node.folder_id, root_folder
                    ),
                });
            }
        }
    }

    // 不变量 2：system_cards.parent_card_id 无自环或环
    let mut sys_stmt = conn
        .prepare("SELECT node_id, parent_card_id FROM system_cards")
        .map_err(map_sql_err)?;
    let sys_rows = sys_stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(map_sql_err)?;
    let mut sys_map: HashMap<String, Option<String>> = HashMap::new();
    for item in sys_rows {
        let (nid, pid) = item.map_err(map_sql_err)?;
        sys_map.insert(nid, pid);
    }
    for (nid, parent) in &sys_map {
        let Some(mut cur) = parent.as_deref() else {
            continue;
        };
        let mut seen = HashSet::new();
        seen.insert(nid.as_str());
        while !cur.is_empty() {
            if !seen.insert(cur) {
                violations.push(InvariantViolation {
                    invariant: "system-cards-cycle".to_string(),
                    detail: format!("system_cards.parent_card_id 存在环：{nid}"),
                });
                break;
            }
            cur = sys_map.get(cur).and_then(|p| p.as_deref()).unwrap_or("");
        }
    }

    // 不变量 3：card_relations(kind='memory') 无环（v48 已不允许 memory 边，此处双保险检查）
    let mut rel_stmt = conn
        .prepare("SELECT parent_id, child_id FROM card_relations WHERE kind='memory'")
        .map_err(map_sql_err)?;
    let rel_rows = rel_stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(map_sql_err)?;
    let mut adj: HashMap<String, Vec<String>> = HashMap::new();
    for item in rel_rows {
        let (p, c) = item.map_err(map_sql_err)?;
        adj.entry(p).or_default().push(c);
    }
    for start in adj.keys() {
        let mut visited = HashSet::new();
        let mut stack: Vec<&str> = adj
            .get(start)
            .map(|v| v.iter().map(String::as_str).collect())
            .unwrap_or_default();
        while let Some(next) = stack.pop() {
            if next == start {
                violations.push(InvariantViolation {
                    invariant: "card-relations-memory-cycle".to_string(),
                    detail: format!("card_relations(memory) 存在环：{start}"),
                });
                break;
            }
            if !visited.insert(next) {
                continue;
            }
            if let Some(children) = adj.get(next) {
                for ch in children {
                    stack.push(ch.as_str());
                }
            }
        }
    }

    // 不变量 4：node_kind_totals 与实际存活非文件夹节点计数严格一致
    let mut actual_stmt = conn
        .prepare(
            "SELECT COALESCE(folder_id,''), kind, COUNT(*) FROM nodes \
             WHERE deleted_at IS NULL AND kind<>'folder' GROUP BY 1, 2",
        )
        .map_err(map_sql_err)?;
    let actual_rows = actual_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut actual_map: HashMap<(String, String), i64> = HashMap::new();
    for item in actual_rows {
        let (f, k, n) = item.map_err(map_sql_err)?;
        actual_map.insert((f, k), n);
    }

    let mut stored_stmt = conn
        .prepare("SELECT folder_id, kind, total FROM node_kind_totals")
        .map_err(map_sql_err)?;
    let stored_rows = stored_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut stored_map: HashMap<(String, String), i64> = HashMap::new();
    for item in stored_rows {
        let (f, k, total) = item.map_err(map_sql_err)?;
        stored_map.insert((f, k), total);
    }
    for (key, &val) in &actual_map {
        let stored = stored_map.get(key).copied().unwrap_or(0);
        if stored != val {
            violations.push(InvariantViolation {
                invariant: "node-kind-totals".to_string(),
                detail: format!(
                    "node_kind_totals 不一致 ({}/{}): 实际 {val}, 存储 {stored}",
                    key.0, key.1
                ),
            });
        }
    }
    for (key, &val) in &stored_map {
        if !actual_map.contains_key(key) && val != 0 {
            violations.push(InvariantViolation {
                invariant: "node-kind-totals-stale".to_string(),
                detail: format!("node_kind_totals 残留 ({}/{}): {val}", key.0, key.1),
            });
        }
    }

    Ok(InvariantReport {
        ok: violations.is_empty(),
        violations,
    })
}

pub fn audit_query_plans(conn: &Connection) -> KnResult<Vec<QueryPlanEntry>> {
    let queries = [
        (
            "todo_children_keyset",
            "EXPLAIN QUERY PLAN SELECT id,title,position FROM nodes \
             WHERE parent_id='folder:unfiled' AND deleted_at IS NULL \
             AND (position > 0 OR (position = 0 AND id > '')) ORDER BY position, id LIMIT 50",
        ),
        (
            "review_due_queue",
            "EXPLAIN QUERY PLAN SELECT node_id, due_at FROM review_cards \
             WHERE enabled=1 AND eligible=1 AND stage=2 AND due_at<=9999999999999 \
             ORDER BY due_at, node_id LIMIT 50",
        ),
        (
            "reading_due_queue",
            "EXPLAIN QUERY PLAN SELECT node_id, due_at FROM reading_state \
             WHERE enabled=1 AND eligible=1 AND due_at<=9999999999999 \
             ORDER BY due_at, node_id LIMIT 50",
        ),
        (
            "review_due_totals_o1",
            "EXPLAIN QUERY PLAN SELECT SUM(total) FROM review_due_day_totals \
             WHERE due_day<=25000 AND review_deck_id='review-deck:default'",
        ),
        (
            "fts_trigram_search",
            "EXPLAIN QUERY PLAN SELECT id FROM fts.nodes_substrings WHERE nodes_substrings MATCH '\"abc\"' LIMIT 50",
        ),
    ];

    let mut out = Vec::with_capacity(queries.len());
    for (name, sql) in queries {
        let mut stmt = conn.prepare(sql).map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(3))
            .map_err(map_sql_err)?;
        let mut plan = Vec::new();
        for item in rows {
            plan.push(item.map_err(map_sql_err)?);
        }
        let uses_index = plan.iter().any(|line| {
            line.contains("USING INDEX")
                || line.contains("USING COVERING INDEX")
                || line.contains("USING PRIMARY KEY")
                || line.contains("VIRTUAL TABLE INDEX")
        });
        out.push(QueryPlanEntry {
            name: name.to_string(),
            plan,
            uses_index,
        });
    }
    Ok(out)
}
