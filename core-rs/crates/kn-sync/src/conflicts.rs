//! 三路内容 DAG 合并、共同祖先（LCA）搜索、冲突字段定位与设置祖先链裁决。
use std::collections::{BTreeSet, HashMap, VecDeque};

use kn_kernel::{
    ContentVersionSnapshot, SettingMergeOutcome, SettingSyncEntry, ThreeWayMergeOutcome,
    ThreeWayMergeRequest,
};

fn build_parent_map(req: &ThreeWayMergeRequest) -> HashMap<&str, Vec<&str>> {
    let mut parents: HashMap<&str, Vec<&str>> = HashMap::new();
    for v in &req.history {
        parents.insert(
            v.version_id.as_str(),
            v.parents.iter().map(String::as_str).collect(),
        );
    }
    if let Some(base) = &req.base {
        parents
            .entry(base.version_id.as_str())
            .or_insert_with(|| base.parents.iter().map(String::as_str).collect());
    }
    parents.insert(
        req.local.version_id.as_str(),
        req.local.parents.iter().map(String::as_str).collect(),
    );
    parents.insert(
        req.remote.version_id.as_str(),
        req.remote.parents.iter().map(String::as_str).collect(),
    );
    parents
}

fn collect_ancestors<'a>(
    start: &'a str,
    parents: &HashMap<&'a str, Vec<&'a str>>,
) -> HashMap<&'a str, usize> {
    let mut dist: HashMap<&'a str, usize> = HashMap::new();
    let mut queue = VecDeque::new();
    dist.insert(start, 0);
    queue.push_back(start);
    while let Some(cur) = queue.pop_front() {
        let d = dist.get(cur).copied().unwrap_or(0);
        if let Some(ps) = parents.get(cur) {
            for &p in ps {
                if !dist.contains_key(p) {
                    dist.insert(p, d + 1);
                    queue.push_back(p);
                }
            }
        }
    }
    dist
}

/// 在内容版本 DAG 中寻找最近共同祖先（LCA）。
pub fn find_lca_version_id(req: &ThreeWayMergeRequest) -> Option<String> {
    let parents = build_parent_map(req);
    let a = collect_ancestors(&req.local.version_id, &parents);
    let b = collect_ancestors(&req.remote.version_id, &parents);
    let mut best: Option<(&str, usize)> = None;
    for (id, &da) in &a {
        if let Some(&db) = b.get(id) {
            let score = da + db;
            match best {
                Some((_, best_score)) if score >= best_score => {}
                _ => best = Some((*id, score)),
            }
        }
    }
    best.map(|(id, _)| id.to_string())
}

fn normalized_tags(tags: &[String]) -> Vec<String> {
    let set: BTreeSet<&str> = tags
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    set.into_iter().map(str::to_string).collect()
}

fn same_payload(a: &ContentVersionSnapshot, b: &ContentVersionSnapshot) -> bool {
    a.title == b.title
        && a.content == b.content
        && a.answer == b.answer
        && a.deleted == b.deleted
        && normalized_tags(&a.tags) == normalized_tags(&b.tags)
}

/// 整卡内容判定：相同结果自动收敛，单向更新快进，分叉交由用户裁决。
pub fn three_way_merge_content(req: &ThreeWayMergeRequest) -> ThreeWayMergeOutcome {
    if req.local.version_id == req.remote.version_id || same_payload(&req.local, &req.remote) {
        return ThreeWayMergeOutcome {
            status: "identical".to_string(),
            merged: Some(req.local.clone()),
            conflict_fields: Vec::new(),
            lca_version_id: Some(req.local.version_id.clone()),
        };
    }

    let parents = build_parent_map(req);
    let local_anc = collect_ancestors(&req.local.version_id, &parents);
    let remote_anc = collect_ancestors(&req.remote.version_id, &parents);
    if local_anc.contains_key(req.remote.version_id.as_str()) {
        return ThreeWayMergeOutcome {
            status: "local_ahead".to_string(),
            merged: Some(req.local.clone()),
            conflict_fields: Vec::new(),
            lca_version_id: Some(req.remote.version_id.clone()),
        };
    }
    if remote_anc.contains_key(req.local.version_id.as_str()) {
        return ThreeWayMergeOutcome {
            status: "fast_forward_remote".to_string(),
            merged: Some(req.remote.clone()),
            conflict_fields: Vec::new(),
            lca_version_id: Some(req.local.version_id.clone()),
        };
    }

    // 两个独立分支不能按字段拼接，也不能由一端删除覆盖另一端的编辑。
    // 即使改的是不同字段，也必须让用户看到原样的两张卡片。
    let local = &req.local;
    let remote = &req.remote;
    let differences = [
        ("title", local.title != remote.title),
        ("content", local.content != remote.content),
        ("answer", local.answer != remote.answer),
        (
            "tags",
            normalized_tags(&local.tags) != normalized_tags(&remote.tags),
        ),
        ("deleted", local.deleted != remote.deleted),
    ];
    ThreeWayMergeOutcome {
        status: "conflict".to_string(),
        merged: None,
        conflict_fields: differences
            .into_iter()
            .filter(|(_, different)| *different)
            .map(|(name, _)| name.to_owned())
            .collect(),
        lca_version_id: find_lca_version_id(req),
    }
}

/// 基于祖先哈希链合并同步设置项（对齐 `settings_meta` 因果关系规则）。
pub fn merge_synced_setting(
    local: Option<&SettingSyncEntry>,
    remote: &SettingSyncEntry,
) -> SettingMergeOutcome {
    let Some(loc) = local else {
        return SettingMergeOutcome {
            key: remote.key.clone(),
            status: "accept_remote".to_string(),
            chosen_value: Some(remote.value.clone()),
            chosen_hash: Some(remote.value_hash.clone()),
        };
    };
    if loc.value_hash == remote.value_hash {
        return SettingMergeOutcome {
            key: loc.key.clone(),
            status: "identical".to_string(),
            chosen_value: Some(loc.value.clone()),
            chosen_hash: Some(loc.value_hash.clone()),
        };
    }
    if remote.ancestors.iter().any(|h| h == &loc.value_hash) {
        return SettingMergeOutcome {
            key: remote.key.clone(),
            status: "accept_remote".to_string(),
            chosen_value: Some(remote.value.clone()),
            chosen_hash: Some(remote.value_hash.clone()),
        };
    }
    if loc.ancestors.iter().any(|h| h == &remote.value_hash) {
        return SettingMergeOutcome {
            key: loc.key.clone(),
            status: "keep_local".to_string(),
            chosen_value: Some(loc.value.clone()),
            chosen_hash: Some(loc.value_hash.clone()),
        };
    }
    SettingMergeOutcome {
        key: loc.key.clone(),
        status: "conflict".to_string(),
        chosen_value: None,
        chosen_hash: None,
    }
}
