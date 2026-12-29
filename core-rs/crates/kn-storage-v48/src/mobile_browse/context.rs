//! 复杂检索上下文：加载资料库学习设置、容器路径/子树索引与先修阻塞集合。
use crate::connection::map_sql_err;
use kn_domain::prerequisites::{
    compute_prereq_graph, ComputePrereqGraphInput, MasteryCardInput, PrereqEdge,
};
use kn_domain::study_day::TzSpec;
use kn_kernel::KnResult;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) struct BrowseSettings {
    pub day_start_hour: u32,
    pub actual_day_start_hour: u32,
    pub prereq_review_days: f64,
    pub default_folder_name: Option<String>,
}

pub(super) struct ContainerGraph {
    children: HashMap<String, Vec<String>>,
    paths: Vec<(String, String)>,
}

impl ContainerGraph {
    pub(super) fn load(
        db: &Connection,
        sql: &str,
        default_folder_name: Option<&str>,
    ) -> KnResult<Self> {
        let mut stmt = db.prepare_cached(sql).map_err(map_sql_err)?;
        let rows: Vec<(String, Option<String>, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(map_sql_err)?
            .collect::<Result<_, _>>()
            .map_err(map_sql_err)?;
        let mut by_id: HashMap<String, (Option<String>, String)> = HashMap::new();
        let mut children: HashMap<String, Vec<String>> = HashMap::new();
        for (id, parent, mut title) in rows {
            if id == "folder:unfiled" {
                if let Some(custom) = default_folder_name {
                    title = custom.to_string();
                }
            }
            if let Some(p) = &parent {
                children.entry(p.clone()).or_default().push(id.clone());
            }
            by_id.insert(id, (parent, title));
        }
        let mut paths = Vec::with_capacity(by_id.len());
        for id in by_id.keys() {
            let mut segs = Vec::new();
            let mut seen = HashSet::new();
            let mut cur = Some(id.as_str());
            while let Some(cid) = cur {
                if !seen.insert(cid) {
                    break;
                }
                let Some((parent, title)) = by_id.get(cid) else {
                    break;
                };
                segs.push(title.as_str());
                cur = parent.as_deref();
            }
            segs.reverse();
            let norm = segs.join("/").replace("::", "/").to_lowercase();
            paths.push((id.clone(), norm));
        }
        Ok(Self { children, paths })
    }

    pub(super) fn subtree(&self, root: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut stack = vec![root.to_string()];
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur.clone()) {
                continue;
            }
            out.push(cur.clone());
            if let Some(list) = self.children.get(&cur) {
                for ch in list {
                    stack.push(ch.clone());
                }
            }
        }
        out
    }

    pub(super) fn matching_ids(&self, needle: &str) -> Vec<String> {
        let key = needle.replace("::", "/").to_lowercase();
        self.paths
            .iter()
            .filter(|(_, p)| p.contains(&key))
            .map(|(id, _)| id.clone())
            .collect()
    }
}

pub(super) fn load_settings(db: &Connection) -> KnResult<BrowseSettings> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='studySettings'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let parsed: Value = raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));
    let clamp_h = |k: &str, def: u64| parsed[k].as_u64().unwrap_or(def).min(23) as u32;
    let prereq_review_days = parsed["prerequisiteReviewDays"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(4.0);
    let default_folder_name = parsed["defaultFolderName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    Ok(BrowseSettings {
        day_start_hour: clamp_h("dayStartHour", 4),
        actual_day_start_hour: clamp_h("actualDayStartHour", 0),
        prereq_review_days,
        default_folder_name,
    })
}

pub(super) fn load_blocked(
    db: &Connection,
    now: i64,
    settings: &BrowseSettings,
    tz: Option<&TzSpec>,
) -> KnResult<HashSet<String>> {
    // 先只读小表，避免 SQLite 从大节点表反向扫描空边表。
    let raw_edges: Vec<(String, String)> = db
        .prepare_cached(
            "SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'",
        )
        .map_err(map_sql_err)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(map_sql_err)?
        .collect::<Result<_, _>>()
        .map_err(map_sql_err)?;
    let mut edges = Vec::with_capacity(raw_edges.len());
    if !raw_edges.is_empty() {
        let mut kinds = db
            .prepare_cached("SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL")
            .map_err(map_sql_err)?;
        for (a, b) in raw_edges {
            let ka: Option<String> = kinds
                .query_row([&a], |r| r.get(0))
                .optional()
                .map_err(map_sql_err)?;
            let kb: Option<String> = kinds
                .query_row([&b], |r| r.get(0))
                .optional()
                .map_err(map_sql_err)?;
            if ka.as_deref() == Some("cloze") && kb.as_deref() == Some("cloze") {
                edges.push(PrereqEdge {
                    prerequisite_id: a,
                    dependent_id: b,
                });
            }
        }
    }
    if edges.is_empty() {
        return Ok(HashSet::new());
    }
    let deck_parents: HashMap<String, Option<String>> = db
        .prepare_cached("SELECT id,parent_id FROM review_decks WHERE deleted_at IS NULL")
        .map_err(map_sql_err)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(map_sql_err)?
        .collect::<Result<_, _>>()
        .map_err(map_sql_err)?;
    let deck_days: HashMap<String, f64> = db
        .prepare_cached("SELECT folder_id,overrides FROM deck_settings")
        .map_err(map_sql_err)?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(map_sql_err)?
        .filter_map(|row| {
            let (id, raw) = row.ok()?;
            let v: Value = serde_json::from_str(&raw).ok()?;
            let d = v["prerequisiteReviewDays"]
                .as_f64()
                .filter(|x| x.is_finite() && *x > 0.0)?;
            Some((id, d))
        })
        .collect();
    let resolve_days = |deck_id: &str| -> f64 {
        let mut seen = HashSet::new();
        let mut cur = Some(deck_id);
        while let Some(id) = cur {
            if !seen.insert(id) {
                break;
            }
            if let Some(&d) = deck_days.get(id) {
                return d;
            }
            cur = deck_parents.get(id).and_then(Option::as_deref);
        }
        settings.prereq_review_days
    };
    let mut card_stmt = db
        .prepare_cached(
            "SELECT node_id,enabled,stage,coalesce(due_at,0),buried_until,state,review_deck_id,
                    EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=r.node_id AND t.tag='hold')
             FROM review_cards r
             WHERE node_id IN (SELECT prerequisite_id FROM card_dependency_overrides WHERE mode='require')",
        )
        .map_err(map_sql_err)?;
    let cards: Vec<MasteryCardInput> = card_stmt
        .query_map([], |r| {
            let v: Value = serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default();
            let deck: String = r.get(6)?;
            Ok(MasteryCardInput {
                id: r.get(0)?,
                kind: "cloze".into(),
                review_enabled: r.get(1)?,
                stage: r.get(2)?,
                due_at: r.get(3)?,
                buried_until: r.get(4)?,
                hold: r.get(7)?,
                has_state: v.is_object(),
                last_review_at: v.get("lastReviewAt").cloned(),
                final_interval_days: v["finalIntervalDays"].as_f64(),
                scheduled_days: v["scheduledDays"].as_f64(),
                state_due_at: v.get("dueAt").cloned(),
                review_days_threshold: resolve_days(&deck),
            })
        })
        .map_err(map_sql_err)?
        .collect::<Result<_, _>>()
        .map_err(map_sql_err)?;
    let graph = compute_prereq_graph(&ComputePrereqGraphInput {
        now_ms: now,
        day_start_hour: settings.day_start_hour,
        tz: tz.cloned(),
        edges,
        cards,
        present_ids: vec![],
    })?;
    Ok(graph.blocked_ids.into_iter().collect())
}
