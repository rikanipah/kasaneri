//! 回收站整枝删除计划。

use super::common::*;
use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};

// ---------------------------------------------------------------------------
// 整枝删除
// ---------------------------------------------------------------------------

/// 整枝删除的选择：单个编号或编号列表（对应 `deleteBranch` 的 `string | string[]`）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum BranchSelection {
    One(String),
    Many(Vec<String>),
}

/// 整枝删除输入。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBranchInput {
    pub selection: BranchSelection,
    pub now: i64,
    pub now_iso: String,
    #[serde(default)]
    pub nodes: Vec<NodeState>,
    #[serde(default)]
    pub trash: Vec<TrashRow>,
}

/// 整枝删除返回的分支结果。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchResult {
    pub root: String,
    pub count: usize,
    pub deleted_at: i64,
}

/// 单个根节点的删除写入动作。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BranchRemoveActions {
    pub root: String,
    pub stamp: i64,
    pub deleted_at_iso: String,
    /// 存活后代（不含根）。
    pub descendants: Vec<String>,
    /// 软删顺序：先后代、后根。
    pub soft_deleted: Vec<String>,
    pub trash_records: Vec<TrashRecord>,
    pub cleared_markers: Vec<String>,
    /// `deleteBranch` 事务提交后才写入的回收站快照编号。
    pub deferred_trash_files: Vec<String>,
}

/// 整枝删除计划。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBranchPlan {
    pub retry: bool,
    /// 传给 `guard.verify(ids, retry)` / `guard.publish(ids)` 的完整编号集合。
    pub ids: Vec<String>,
    pub count: usize,
    pub deleted: Option<String>,
    pub deleted_at: Option<i64>,
    pub branches: Vec<BranchResult>,
    /// 新删除的写入动作；重试时为 `None`（不重复删除）。
    pub remove: Option<Vec<BranchRemoveActions>>,
}

/// 整枝删除计划，逐条对应 `trash-branch.ts::deleteBranch` 与 `trash-store.ts::remove('branch')`。
///
/// 与移动端差异（以 TS 为准）：
/// - 新删除的 `stamp` 取 `max(now, trash WHERE parent_id=root 的最大 deleted_at + 1)`，
///   不查 `node_id=root`（TS `remove` 只按 `parent_id` 查询）。
/// - 节点 `deleted_at` 使用操作时刻 ISO 字符串（`now_iso`），与回收站 `stamp` 分离。
pub fn plan_delete_branch(input: &DeleteBranchInput) -> KnResult<DeleteBranchPlan> {
    let roots: Vec<String> = match &input.selection {
        BranchSelection::One(root) => vec![root.clone()],
        BranchSelection::Many(roots) => roots.clone(),
    };
    if roots.is_empty() {
        return Err(invalid(INVALID_CARD_VERSION));
    }
    let unique_roots: HashSet<&String> = roots.iter().collect();
    if unique_roots.len() != roots.len() {
        return Err(invalid(INVALID_CARD_VERSION));
    }
    struct Group {
        root: String,
        ids: Vec<String>,
        retry: bool,
        previous_deleted_at: Option<i64>,
    }
    let mut groups = Vec::new();
    for root in &roots {
        if root.is_empty() || root == DEFAULT_TODO_FOLDER {
            return Err(invalid(INVALID_CARD_VERSION));
        }
        let previous = active_trash(&input.trash, root);
        let mut children: Vec<&TrashRow> = input
            .trash
            .iter()
            .filter(|row| is_active_trash(row) && row.parent_id.as_deref() == Some(root.as_str()))
            .collect();
        children.sort_by(|left, right| left.node_id.cmp(&right.node_id));
        if let Some(previous) = previous {
            if children
                .iter()
                .any(|child| child.deleted_at != previous.deleted_at)
            {
                return Err(invalid(INVALID_CARD_VERSION));
            }
            let mut ids = vec![root.clone()];
            ids.extend(children.iter().map(|child| child.node_id.clone()));
            groups.push(Group {
                root: root.clone(),
                ids,
                retry: true,
                previous_deleted_at: Some(previous.deleted_at),
            });
        } else {
            if !children.is_empty() {
                return Err(invalid(INVALID_CARD_VERSION));
            }
            let rows = live_subtree_rooted(&input.nodes, root);
            if rows.is_empty()
                || rows.iter().any(|row| {
                    row.held || !matches!(row.kind.as_str(), "topic" | "cloze" | "folder")
                })
            {
                return Err(invalid(INVALID_CARD_VERSION));
            }
            groups.push(Group {
                root: root.clone(),
                ids: rows.iter().map(|row| row.id.clone()).collect(),
                retry: false,
                previous_deleted_at: None,
            });
        }
    }
    let retry = groups[0].retry;
    if groups.iter().any(|group| group.retry != retry) {
        return Err(invalid(INVALID_CARD_VERSION));
    }
    let all_ids: Vec<String> = groups.iter().flat_map(|group| group.ids.clone()).collect();
    let unique_ids: HashSet<&String> = all_ids.iter().collect();
    if unique_ids.len() != all_ids.len() {
        return Err(invalid(INVALID_CARD_VERSION));
    }
    // remove() 的保护检查发生在校验通过之后、真正写入之前。
    if !retry {
        for group in &groups {
            let Some(root_node) = node_by_id(&input.nodes, &group.root) else {
                return Err(invalid(NOT_FOUND));
            };
            if is_attached_default_node(root_node) {
                return Err(invalid(ATTACHED_DELETE));
            }
        }
    }
    let mut trash_work = input.trash.clone();
    let mut branches = Vec::new();
    let mut remove = if retry { None } else { Some(Vec::new()) };
    for group in &groups {
        let deleted_at = if group.retry {
            group
                .previous_deleted_at
                .ok_or_else(|| invalid(INVALID_CARD_VERSION))?
        } else {
            let last = trash_work
                .iter()
                .filter(|row| row.parent_id.as_deref() == Some(group.root.as_str()))
                .map(|row| row.deleted_at)
                .max();
            let stamp = match last {
                Some(value) if value >= input.now => value.saturating_add(1),
                _ => input.now,
            };
            let root_node = node_by_id(&input.nodes, &group.root)
                .cloned()
                .ok_or_else(|| invalid(NOT_FOUND))?;
            let descendants = live_descendants(&input.nodes, &group.root);
            let mut soft_deleted = Vec::new();
            let mut trash_records = Vec::new();
            let mut cleared_markers = Vec::new();
            let mut deferred_trash_files = Vec::new();
            for descendant in &descendants {
                soft_deleted.push(descendant.id.clone());
                trash_records.push(TrashRecord {
                    node_id: descendant.id.clone(),
                    deleted_at: stamp,
                    parent_id: Some(group.root.clone()),
                    kind: descendant.kind.clone(),
                    title: descendant.title.clone(),
                });
                cleared_markers.push(clear_batch_key(&descendant.id));
                deferred_trash_files.push(descendant.id.clone());
            }
            soft_deleted.push(group.root.clone());
            trash_records.push(TrashRecord {
                node_id: group.root.clone(),
                deleted_at: stamp,
                parent_id: root_node.parent_id.clone(),
                kind: root_node.kind.clone(),
                title: root_node.title.clone(),
            });
            cleared_markers.push(clear_batch_key(&group.root));
            deferred_trash_files.push(group.root.clone());
            for record in &trash_records {
                if let Some(existing) = trash_work
                    .iter_mut()
                    .find(|row| row.node_id == record.node_id)
                {
                    existing.deleted_at = record.deleted_at;
                    existing.parent_id = record.parent_id.clone();
                    existing.restored_at = None;
                    existing.purged_at = None;
                } else {
                    trash_work.push(TrashRow {
                        node_id: record.node_id.clone(),
                        deleted_at: record.deleted_at,
                        parent_id: record.parent_id.clone(),
                        restored_at: None,
                        purged_at: None,
                    });
                }
            }
            if let Some(actions) = remove.as_mut() {
                actions.push(BranchRemoveActions {
                    root: group.root.clone(),
                    stamp,
                    deleted_at_iso: input.now_iso.clone(),
                    descendants: descendants.iter().map(|node| node.id.clone()).collect(),
                    soft_deleted,
                    trash_records,
                    cleared_markers,
                    deferred_trash_files,
                });
            }
            stamp
        };
        branches.push(BranchResult {
            root: group.root.clone(),
            count: group.ids.len(),
            deleted_at,
        });
    }
    let single = matches!(input.selection, BranchSelection::One(_));
    Ok(DeleteBranchPlan {
        retry,
        count: all_ids.len(),
        ids: all_ids,
        deleted: if single {
            match &input.selection {
                BranchSelection::One(root) => Some(root.clone()),
                BranchSelection::Many(_) => None,
            }
        } else {
            None
        },
        deleted_at: if single {
            branches.first().map(|branch| branch.deleted_at)
        } else {
            None
        },
        branches,
        remove,
    })
}

/// 存活子树遍历（根在前，按层级与 `position,id` 稳定排序）。
fn live_subtree_rooted(nodes: &[NodeState], root: &str) -> Vec<NodeState> {
    let Some(root_node) = node_by_id(nodes, root) else {
        return Vec::new();
    };
    if !is_live(root_node) {
        return Vec::new();
    }
    let mut out = vec![root_node.clone()];
    let mut queue = VecDeque::from([root.to_owned()]);
    let mut seen: HashSet<String> = HashSet::from([root.to_owned()]);
    while let Some(parent) = queue.pop_front() {
        for child in children_sorted(nodes, &parent, true) {
            if seen.insert(child.id.clone()) {
                out.push(child.clone());
                queue.push_back(child.id);
            }
        }
    }
    out
}

/// 存活后代遍历（不含根；根不存在或已删时仍按 `parent_id` 查找子级，与 SQL 一致）。
fn live_descendants(nodes: &[NodeState], root: &str) -> Vec<NodeState> {
    let mut out = Vec::new();
    let mut queue = VecDeque::from([root.to_owned()]);
    let mut seen: HashSet<String> = HashSet::from([root.to_owned()]);
    while let Some(parent) = queue.pop_front() {
        for child in children_sorted(nodes, &parent, true) {
            if seen.insert(child.id.clone()) {
                out.push(child.clone());
                queue.push_back(child.id);
            }
        }
    }
    out
}
