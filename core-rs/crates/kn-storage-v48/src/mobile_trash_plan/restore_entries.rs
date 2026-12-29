//! 整枝恢复的同批成员筛选辅助。

use super::common::*;
use super::promotion::PromotionRecord;
use std::collections::{HashSet, VecDeque};

pub(super) fn promotion_from(record: &PromotionRecord, child_id: &str) -> Option<String> {
    match record
        .destinations
        .iter()
        .find(|(id, _)| id == child_id)
        .and_then(|(_, target)| target.clone())
    {
        Some(target) => Some(target),
        None => record.parent_id.clone(),
    }
}

pub(super) fn marker_pair_matches(
    settings: &[SettingEntry],
    root_id: &str,
    child_id: &str,
    parent: Option<&str>,
    deleted_at: i64,
) -> bool {
    let Some(parent) = parent else {
        return false;
    };
    let root_marker = marker_of(settings, root_id);
    let child_marker = marker_of(settings, child_id);
    matches!(
        (root_marker, child_marker),
        (Some(a), Some(b))
            if a.root_id == parent
                && b.root_id == parent
                && a.stamp == deleted_at
                && b.stamp == deleted_at
    )
}

/// 对应 `branchEntries(rootId, restoring)`：同批删除的后代成员编号。
pub(super) fn branch_entries(
    nodes: &[NodeState],
    trash: &[TrashRow],
    settings: &[SettingEntry],
    root_id: &str,
    restoring: bool,
) -> Vec<String> {
    let Some(root_trash) = trash.iter().find(|row| row.node_id == root_id) else {
        return Vec::new();
    };
    let Some(base) = node_by_id(nodes, root_id) else {
        return Vec::new();
    };
    let Some(base_iso) = base.deleted_at.as_deref() else {
        return Vec::new();
    };
    let mut members = Vec::new();
    let mut queue = VecDeque::from([root_id.to_owned()]);
    let mut seen: HashSet<String> = HashSet::from([root_id.to_owned()]);
    while let Some(parent) = queue.pop_front() {
        for child in children_sorted(nodes, &parent, false) {
            if seen.contains(&child.id) {
                continue;
            }
            let Some(child_iso) = child.deleted_at.as_deref() else {
                continue;
            };
            let active = active_trash(trash, &child.id);
            let accepted = match active {
                None => child_iso == base_iso,
                Some(row) => {
                    row.deleted_at == root_trash.deleted_at
                        && (row.parent_id.as_deref() == Some(root_id)
                            || (row.parent_id == root_trash.parent_id
                                && marker_pair_matches(
                                    settings,
                                    root_id,
                                    &child.id,
                                    root_trash.parent_id.as_deref(),
                                    row.deleted_at,
                                )))
                }
            };
            if accepted {
                seen.insert(child.id.clone());
                members.push(child.id.clone());
                queue.push_back(child.id);
            }
        }
    }
    if restoring {
        let mut extra: Vec<String> = trash
            .iter()
            .filter(|row| {
                is_active_trash(row)
                    && row.parent_id.as_deref() == Some(root_id)
                    && row.node_id != root_id
                    && row.deleted_at == root_trash.deleted_at
            })
            .map(|row| row.node_id.clone())
            .collect();
        extra.sort();
        for id in extra {
            if !members.contains(&id) {
                members.push(id);
            }
        }
    }
    members
        .into_iter()
        .filter(|id| node_by_id(nodes, id).is_some_and(|node| node.deleted_at.is_some()))
        .collect()
}
