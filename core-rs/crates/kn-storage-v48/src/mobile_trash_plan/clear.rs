//! 回收站清空批次与批次恢复计划。

use super::common::*;
use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashSet, VecDeque};

// ---------------------------------------------------------------------------
// 清空批次
// ---------------------------------------------------------------------------

/// 清空文件夹输入。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClearInput {
    pub id: String,
    pub now: i64,
    pub now_iso: String,
    #[serde(default)]
    pub nodes: Vec<NodeState>,
    #[serde(default)]
    pub trash: Vec<TrashRow>,
}

/// 清空文件夹计划。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClearPlan {
    pub cleared: usize,
    pub deleted_at: Option<i64>,
    pub stamp: Option<i64>,
    pub ensure_default_folder: bool,
    pub created_folders: Vec<CreateFolder>,
    /// 批次成员（后代，按稳定顺序）。
    pub members: Vec<String>,
    pub soft_deleted: Vec<String>,
    pub trash_records: Vec<TrashRecord>,
    pub cleared_markers: Vec<String>,
    pub markers: Vec<SettingWrite>,
}

/// 清空计划，逐条对应 `trash-clear.ts::clearDefaultFolder`。
///
/// 顺序说明：TS 递归查询未写 `ORDER BY`；为满足批次顺序稳定，本计划按
/// `position,id` 的层级广度优先输出成员（所有成员共享同一 `stamp`，集合语义一致）。
/// 空集合直接返回 `cleared=0, deletedAt=null`（幂等），但此前已执行的附属文件夹补齐仍保留。
pub fn plan_clear_folder(input: &ClearInput) -> KnResult<ClearPlan> {
    let node = node_by_id(&input.nodes, &input.id)
        .cloned()
        .ok_or_else(|| invalid(TARGET_MISSING))?;
    if node.kind != "folder" {
        return Err(invalid(TARGET_MISSING));
    }
    let is_default = input.id == DEFAULT_TODO_FOLDER;
    if !is_default && !is_attached_default_node(&node) {
        return Err(invalid(CLEAR_ONLY_DEFAULT));
    }
    let mut ensure_default_folder = false;
    let mut created_folders = Vec::new();
    if is_default {
        ensure_default_folder = default_folder_needs_upsert(&input.nodes);
        let mut next_position = input
            .nodes
            .iter()
            .filter(|item| {
                item.kind == "folder"
                    && item.deleted_at.is_none()
                    && item.parent_id.as_deref() == Some(DEFAULT_TODO_FOLDER)
            })
            .map(|item| item.position)
            .max()
            .unwrap_or(0);
        for title in ATTACHED_DEFAULT_TITLES {
            let exists = children_sorted(&input.nodes, DEFAULT_TODO_FOLDER, true)
                .iter()
                .any(|folder| folder.kind == "folder" && folder.title == title);
            if !exists {
                next_position += 1;
                created_folders.push(CreateFolder {
                    id: None,
                    parent_id: DEFAULT_TODO_FOLDER.to_owned(),
                    kind: "folder".to_owned(),
                    title: title.to_owned(),
                    position: next_position,
                    created_at: input.now_iso.clone(),
                    updated_at: input.now_iso.clone(),
                });
            }
        }
    }
    let excluded: HashSet<String> = if is_default {
        children_sorted(&input.nodes, DEFAULT_TODO_FOLDER, true)
            .into_iter()
            .filter(|item| {
                item.kind == "folder" && ATTACHED_DEFAULT_TITLES.contains(&item.title.as_str())
            })
            .map(|item| item.id)
            .collect()
    } else {
        HashSet::new()
    };
    let mut members = Vec::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut seen: HashSet<String> = HashSet::new();
    for child in children_sorted(&input.nodes, &input.id, true) {
        if seen.insert(child.id.clone()) {
            queue.push_back(child.id);
        }
    }
    while let Some(id) = queue.pop_front() {
        let Some(current) = node_by_id(&input.nodes, &id) else {
            continue;
        };
        if !excluded.contains(&id) {
            members.push(current.clone());
        }
        for child in children_sorted(&input.nodes, &id, true) {
            if seen.insert(child.id.clone()) {
                queue.push_back(child.id);
            }
        }
    }
    if members.is_empty() {
        return Ok(ClearPlan {
            cleared: 0,
            deleted_at: None,
            stamp: None,
            ensure_default_folder,
            created_folders,
            members: Vec::new(),
            soft_deleted: Vec::new(),
            trash_records: Vec::new(),
            cleared_markers: Vec::new(),
            markers: Vec::new(),
        });
    }
    let previous = input
        .trash
        .iter()
        .find(|row| row.node_id == input.id)
        .map(|row| row.deleted_at);
    let stamp = match previous {
        Some(value) if value.saturating_add(1) > input.now => value.saturating_add(1),
        _ => input.now,
    };
    let mut soft_deleted = Vec::new();
    let mut trash_records = Vec::new();
    let mut cleared_markers = Vec::new();
    let mut markers = Vec::new();
    for member in &members {
        soft_deleted.push(member.id.clone());
        trash_records.push(TrashRecord {
            node_id: member.id.clone(),
            deleted_at: stamp,
            parent_id: Some(input.id.clone()),
            kind: member.kind.clone(),
            title: member.title.clone(),
        });
        cleared_markers.push(clear_batch_key(&member.id));
        markers.push(SettingWrite {
            key: clear_batch_key(&member.id),
            value: json!({"rootId": input.id, "stamp": stamp}),
        });
    }
    trash_records.push(TrashRecord {
        node_id: input.id.clone(),
        deleted_at: stamp,
        parent_id: node.parent_id.clone(),
        kind: node.kind.clone(),
        title: node.title.clone(),
    });
    cleared_markers.push(clear_batch_key(&input.id));
    markers.push(SettingWrite {
        key: clear_batch_key(&input.id),
        value: json!({"rootId": input.id, "stamp": stamp}),
    });
    Ok(ClearPlan {
        cleared: members.len(),
        deleted_at: Some(stamp),
        stamp: Some(stamp),
        ensure_default_folder,
        created_folders,
        members: members.iter().map(|member| member.id.clone()).collect(),
        soft_deleted,
        trash_records,
        cleared_markers,
        markers,
    })
}

/// 对应 `pendingBatchCount`：统计该文件夹尚未恢复、且显式标记与删除毫秒一致的批次条目。
pub fn pending_batch_count(root_id: &str, trash: &[TrashRow], settings: &[SettingEntry]) -> usize {
    trash
        .iter()
        .filter(|row| {
            is_active_trash(row)
                && row.parent_id.as_deref() == Some(root_id)
                && row.node_id != root_id
        })
        .filter(|row| {
            marker_of(settings, &row.node_id)
                .is_some_and(|marker| marker.root_id == root_id && marker.stamp == row.deleted_at)
        })
        .count()
}

/// 对应 `batchEntries`：返回待恢复成员编号（按 `node_id` 稳定排序）。
/// 传入 `stamp` 时只认与删除毫秒、原父级一致的清空批次显式标记。
pub fn batch_entry_ids(
    root_id: &str,
    stamp: Option<i64>,
    trash: &[TrashRow],
    settings: &[SettingEntry],
    nodes: &[NodeState],
) -> Vec<String> {
    let mut ids: Vec<String> = trash
        .iter()
        .filter(|row| {
            is_active_trash(row)
                && row.parent_id.as_deref() == Some(root_id)
                && row.node_id != root_id
        })
        .filter(|row| match stamp {
            None => true,
            Some(stamp) => {
                row.deleted_at == stamp
                    && marker_of(settings, &row.node_id).is_some_and(|marker| {
                        marker.root_id == root_id
                            && marker.stamp == stamp
                            && row.deleted_at == stamp
                    })
            }
        })
        .filter(|row| node_by_id(nodes, &row.node_id).is_some())
        .map(|row| row.node_id.clone())
        .collect();
    ids.sort();
    ids
}

/// 清空批次恢复输入。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchRestoreInput {
    pub root_id: String,
    #[serde(default)]
    pub stamp: Option<i64>,
    #[serde(default)]
    pub batch_only: bool,
    pub now: i64,
    pub now_iso: String,
    #[serde(default)]
    pub nodes: Vec<NodeState>,
    #[serde(default)]
    pub trash: Vec<TrashRow>,
    #[serde(default)]
    pub settings: Vec<SettingEntry>,
    #[serde(default)]
    pub deleted_queues: Vec<DeletedQueue>,
}

/// 清空批次恢复计划。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BatchRestorePlan {
    pub root_id: String,
    pub parent_id: String,
    pub title: String,
    pub restored: Vec<String>,
    pub count: usize,
    pub entries: Vec<RestoreEntryAction>,
    pub reenable: Vec<ReenableAction>,
    pub cleared_markers: Vec<String>,
    pub pending_after: usize,
    pub root_finished: bool,
    pub root_restored_at: Option<i64>,
    pub ensure_default_folder: bool,
}

fn order_parent_before_child(member_ids: &[String], nodes: &[NodeState]) -> Vec<String> {
    let members: HashSet<&str> = member_ids.iter().map(String::as_str).collect();
    let mut children: Vec<(String, Vec<String>)> = Vec::new();
    let mut ready = VecDeque::new();
    for id in member_ids {
        let parent = node_by_id(nodes, id).and_then(|node| node.parent_id.clone());
        match parent {
            Some(parent) if members.contains(parent.as_str()) => {
                if let Some(entry) = children.iter_mut().find(|(key, _)| *key == parent) {
                    entry.1.push(id.clone());
                } else {
                    children.push((parent, vec![id.clone()]));
                }
            }
            _ => ready.push_back(id.clone()),
        }
    }
    let mut ordered = Vec::new();
    while let Some(id) = ready.pop_front() {
        if let Some(index) = children.iter().position(|(key, _)| *key == id) {
            let (_, next) = children.remove(index);
            for child in next {
                ready.push_back(child);
            }
        }
        ordered.push(id);
    }
    ordered
}

/// 清空批次恢复计划，对应桌面 `trash-store.ts::restore` 的默认/附属文件夹分支。
///
/// 与移动端差异（以 TS 为准）：
/// - 桌面按成员 `deleted_at` 清除节点删除态，不重算标题与父级；成员父级不变。
/// - 无 `stamp` 时不按标记过滤（恢复该文件夹下全部待恢复条目），且空集合不报错；
///   有 `stamp` 时无匹配成员报「垃圾桶里没有这张卡片。」。
/// - 顺序说明：桌面查询无 `ORDER BY`，移动端按父到子恢复；本计划统一按父到子
///   （同层按 `node_id`）输出，保证重复计划结果稳定且不依赖查询顺序。
pub fn plan_restore_batch(input: &BatchRestoreInput) -> KnResult<BatchRestorePlan> {
    let root_id = input.root_id.as_str();
    let root_node = node_by_id(&input.nodes, root_id);
    let is_default = root_id == DEFAULT_TODO_FOLDER;
    let attached = root_node.is_some_and(is_attached_default_node);
    if !is_default && !attached {
        return Err(invalid(TRASH_MISSING));
    }
    let ensure_default_folder = is_default && default_folder_needs_upsert(&input.nodes);
    let title = if is_default {
        default_folder_title_after_upsert(&input.nodes)
    } else {
        root_node
            .map(|node| node.title.clone())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| DEFAULT_FOLDER_TITLE.to_owned())
    };
    let member_ids = batch_entry_ids(
        root_id,
        input.stamp,
        &input.trash,
        &input.settings,
        &input.nodes,
    );
    if input.stamp.is_some() && member_ids.is_empty() {
        return Err(invalid(TRASH_MISSING));
    }
    let ordered = order_parent_before_child(&member_ids, &input.nodes);
    if ordered.len() != member_ids.len() {
        return Err(invalid(BATCH_CHANGED));
    }
    let mut entries = Vec::new();
    let mut reenable = Vec::new();
    let mut cleared_markers = Vec::new();
    let mut restored = Vec::new();
    for id in &ordered {
        let Some(node) = node_by_id(&input.nodes, id) else {
            continue;
        };
        let actions = reenable_actions(node, queue_for(&input.deleted_queues, id));
        reenable.extend(actions.clone());
        entries.push(RestoreEntryAction {
            id: id.clone(),
            kind: node.kind.clone(),
            trash_restored_at: input.now,
            reenable: actions,
        });
        cleared_markers.push(clear_batch_key(id));
        restored.push(id.clone());
    }
    let pending_after = if input.batch_only {
        let restored_set: HashSet<&str> = restored.iter().map(String::as_str).collect();
        let remaining: Vec<TrashRow> = input
            .trash
            .iter()
            .filter(|row| !restored_set.contains(row.node_id.as_str()))
            .cloned()
            .collect();
        pending_batch_count(root_id, &remaining, &input.settings)
    } else {
        0
    };
    let root_finished = pending_after == 0;
    let root_restored_at = root_finished.then_some(input.now);
    if root_finished {
        cleared_markers.push(clear_batch_key(root_id));
    }
    Ok(BatchRestorePlan {
        root_id: root_id.to_owned(),
        parent_id: root_id.to_owned(),
        title,
        count: restored.len(),
        restored,
        entries,
        reenable,
        cleared_markers,
        pending_after,
        root_finished,
        root_restored_at,
        ensure_default_folder,
    })
}
