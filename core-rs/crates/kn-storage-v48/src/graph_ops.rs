//! 知识图谱 k-hop 邻域 BFS 查询（有界节点/边预算，杜绝全表加载）。
use std::collections::{HashMap, HashSet, VecDeque};

use kn_kernel::{GraphEdgeDto, GraphNeighborhoodDto, GraphNodeDto, KnResult};
use rusqlite::{params, Connection};

use crate::connection::map_sql_err;

pub fn graph_neighborhood(
    conn: &Connection,
    focus_id: Option<&str>,
    hops: u32,
    max_nodes: u32,
    max_edges: u32,
) -> KnResult<GraphNeighborhoodDto> {
    let max_n = max_nodes.clamp(1, 5000) as usize;
    let max_e = max_edges.clamp(1, 20_000) as usize;
    let max_hops = hops.min(6);

    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<(String, u32)> = VecDeque::new();
    let mut edges: Vec<GraphEdgeDto> = Vec::new();
    let mut truncated = false;

    if let Some(focus) = focus_id.filter(|s| !s.is_empty()) {
        visited.insert(focus.to_string());
        queue.push_back((focus.to_string(), 0));
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' ORDER BY updated_at DESC LIMIT ?1",
            )
            .map_err(map_sql_err)?;
        let seeds: Vec<String> = stmt
            .query_map(params![max_n as i64], |r| r.get(0))
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?;
        for s in seeds {
            visited.insert(s.clone());
            queue.push_back((s, 0));
        }
    }

    while let Some((cur, depth)) = queue.pop_front() {
        if depth >= max_hops {
            continue;
        }
        let mut stmt = conn
            .prepare_cached(
                "SELECT parent_id, child_id, kind, related_role FROM card_relations WHERE parent_id=?1 OR child_id=?1 LIMIT 200",
            )
            .map_err(map_sql_err)?;
        let neighbors: Vec<(String, String, String, Option<String>)> = stmt
            .query_map(params![cur], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?;
        for (p, c, k, role) in neighbors {
            if edges.len() >= max_e {
                truncated = true;
                break;
            }
            edges.push(GraphEdgeDto {
                from: p.clone(),
                to: c.clone(),
                kind: k,
                role,
            });
            for endpoint in [p, c] {
                if !visited.contains(&endpoint) {
                    if visited.len() >= max_n {
                        truncated = true;
                    } else {
                        visited.insert(endpoint.clone());
                        queue.push_back((endpoint, depth + 1));
                    }
                }
            }
        }
    }

    let mut degree_map: HashMap<String, i64> = HashMap::new();
    for e in &edges {
        *degree_map.entry(e.from.clone()).or_insert(0) += 1;
        *degree_map.entry(e.to.clone()).or_insert(0) += 1;
    }

    let mut nodes = Vec::with_capacity(visited.len());
    let mut node_stmt = conn
        .prepare_cached(
            "SELECT id, title, kind, folder_id FROM nodes WHERE id=?1 AND deleted_at IS NULL",
        )
        .map_err(map_sql_err)?;
    for id in visited {
        if let Ok(mut dto) = node_stmt.query_row(params![id], |r| {
            Ok(GraphNodeDto {
                id: r.get(0)?,
                title: r.get(1)?,
                kind: r.get(2)?,
                folder_id: r.get(3)?,
                degree: 0,
            })
        }) {
            dto.degree = degree_map.get(&dto.id).copied().unwrap_or(0);
            nodes.push(dto);
        }
    }
    Ok(GraphNeighborhoodDto {
        nodes,
        edges,
        truncated,
    })
}
