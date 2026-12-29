//! 回收站整枝恢复计划。

use super::common::*;
use super::promotion::{is_zone_name_undo, read_promotion};
use super::restore_entries::{branch_entries, promotion_from};
use kn_kernel::KnResult;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};

// ---------------------------------------------------------------------------
// 整枝恢复
// ---------------------------------------------------------------------------

/// 恢复校验条件（对应 `restore(id, guard)`）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreGuard {
    pub deleted_at: i64,
    #[serde(default)]
    pub batch_only: bool,
}

/// 整枝恢复输入。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreBranchInput {
    pub id: String,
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
    #[serde(default)]
    pub guard: Option<RestoreGuard>,
    /// 需要新建「恢复」附属文件夹时使用的编号；缺省由共享编号规则生成。
    #[serde(default)]
    pub new_folder_id: Option<String>,
}

/// 提升记录回接时的单个子级移动。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionRestoreMove {
    pub id: String,
    pub from_parent_id: Option<String>,
    pub to_parent_id: String,
    pub updated_at: String,
    pub rename: Option<NameUndo>,
    pub folder_updates: Vec<FolderUpdate>,
}

/// 整枝恢复计划。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchRestorePlan {
    pub parent_id: Option<String>,
    pub title: String,
    pub restored_root: String,
    pub restored_descendants: Vec<String>,
    pub entries: Vec<RestoreEntryAction>,
    pub reenable: Vec<ReenableAction>,
    pub folder_updates: Vec<FolderUpdate>,
    pub promotion_moves: Vec<PromotionRestoreMove>,
    pub trash_files_removed: Vec<String>,
    pub cleared_markers: Vec<String>,
    pub deleted_settings: Vec<String>,
    pub ensure_default_folder: bool,
    pub created_folders: Vec<CreateFolder>,
    pub verify_ids: Vec<String>,
    pub root_updated: NodeUpdate,
}

/// 整枝恢复计划，逐条对应 `trash-store.ts::restore` 的普通节点分支。
///
/// 与移动端差异（以 TS 为准）：
/// - 恢复后代按 `branchEntries` 规则筛选（同毫秒独立删除子树不随本次恢复）。
/// - `syncRestoredSubtreeFolders` 不按 `deleted_at` 过滤后代；移动端 `SUBTREE_FOLDER_SQL`
///   仅重算存活后代，本计划按 TS 对整棵 `parent_id` 子树重算。
/// - 队列重新启用优先使用提升记录或 `sync_content_deleted_schedule` 快照；
///   无快照时按类型回退（cloze→review_cards，其他非文件夹→reading_state），移动端无此回退。
pub fn plan_restore_branch(input: &RestoreBranchInput) -> KnResult<BranchRestorePlan> {
    let id = input.id.as_str();
    let node = node_by_id(&input.nodes, id).cloned();
    let entry = active_trash(&input.trash, id).cloned();
    let promotion = setting_value(&input.settings, &promotion_key(id)).and_then(read_promotion);
    let root_queues = queue_for(&input.deleted_queues, id);
    if let Some(guard) = &input.guard {
        let bad_entry = entry
            .as_ref()
            .is_none_or(|row| row.deleted_at != guard.deleted_at);
        if guard.batch_only || bad_entry || root_queues.is_none() || promotion.is_some() {
            return Err(invalid(TRASH_MISSING));
        }
        for row in input
            .trash
            .iter()
            .filter(|row| is_active_trash(row) && row.parent_id.as_deref() == Some(id))
        {
            let child = node_by_id(&input.nodes, &row.node_id);
            let bad = row.deleted_at != guard.deleted_at
                || child.is_none_or(|node| node.deleted_at.is_none())
                || queue_for(&input.deleted_queues, &row.node_id).is_none();
            if bad {
                return Err(invalid(TRASH_MISSING));
            }
        }
    }
    let node = node.ok_or_else(|| invalid(TRASH_MISSING))?;
    entry.ok_or_else(|| invalid(TRASH_MISSING))?;
    if node.deleted_at.is_none() {
        return Err(invalid(TRASH_MISSING));
    }
    let queues = match &promotion {
        Some(record) => Some((record.review_enabled, record.reading_enabled)),
        None => root_queues,
    };
    let clear_marker_present =
        setting_value(&input.settings, &clear_batch_key(id)).is_some_and(js_truthy);
    let restore_descendants = promotion.is_none() && !clear_marker_present;
    let mut entries = Vec::new();
    let mut restored_descendants = Vec::new();
    let mut reenable = Vec::new();
    let mut cleared_markers = Vec::new();
    if restore_descendants {
        for member_id in branch_entries(&input.nodes, &input.trash, &input.settings, id, true) {
            let Some(child) = node_by_id(&input.nodes, &member_id) else {
                continue;
            };
            if child.deleted_at.is_none() {
                continue;
            }
            let actions = reenable_actions(child, queue_for(&input.deleted_queues, &member_id));
            reenable.extend(actions.clone());
            entries.push(RestoreEntryAction {
                id: member_id.clone(),
                kind: child.kind.clone(),
                trash_restored_at: input.now,
                reenable: actions,
            });
            cleared_markers.push(clear_batch_key(&member_id));
            restored_descendants.push(member_id);
        }
    }
    let fallback_needed = match &node.parent_id {
        Some(parent) => !node_by_id(&input.nodes, parent).is_some_and(is_live),
        None => node.kind != "folder",
    };
    let mut ensure_default_folder = false;
    let mut created_folders = Vec::new();
    let parent_id = if fallback_needed {
        ensure_default_folder = default_folder_needs_upsert(&input.nodes);
        let existing = children_sorted(&input.nodes, DEFAULT_TODO_FOLDER, true)
            .into_iter()
            .find(|folder| folder.kind == "folder" && folder.title == RECOVERY_FOLDER_TITLE)
            .map(|folder| folder.id);
        match existing {
            Some(found) => Some(found),
            None => {
                let new_id = input
                    .new_folder_id
                    .clone()
                    .unwrap_or_else(|| crate::card_ops::new_card_id(false));
                let max_position = input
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
                created_folders.push(CreateFolder {
                    id: Some(new_id.clone()),
                    parent_id: DEFAULT_TODO_FOLDER.to_owned(),
                    kind: "folder".to_owned(),
                    title: RECOVERY_FOLDER_TITLE.to_owned(),
                    position: max_position + 1,
                    created_at: input.now_iso.clone(),
                    updated_at: input.now_iso.clone(),
                });
                Some(new_id)
            }
        }
    } else {
        node.parent_id.clone()
    };
    let returning: Vec<String> = match &promotion {
        Some(record) => record
            .ids
            .iter()
            .filter(|child_id| {
                let child = node_by_id(&input.nodes, child_id);
                let from = promotion_from(record, child_id);
                child.is_some_and(|node| is_live(node) && node.parent_id == from)
            })
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    let leaving: HashSet<String> = returning.iter().cloned().collect();
    let title = if node.kind == "folder" {
        container_name(
            &input.nodes,
            parent_id.as_deref(),
            &node.title,
            Some(id),
            &leaving,
        )
    } else {
        node.title.clone()
    };
    let root_folder: Option<String> = if node.kind == "folder" {
        None
    } else {
        match parent_id.as_deref() {
            Some(parent) => match node_by_id(&input.nodes, parent) {
                Some(parent_node) if parent_node.kind == "folder" => Some(parent.to_owned()),
                Some(parent_node) => parent_node.folder_id.clone(),
                None if created_folders
                    .iter()
                    .any(|folder| folder.id.as_deref() == Some(parent)) =>
                {
                    Some(parent.to_owned())
                }
                None => None,
            },
            None => None,
        }
    };
    let mut work = input.nodes.clone();
    if let Some(target) = node_by_id_mut(&mut work, id) {
        target.deleted_at = None;
        target.parent_id = parent_id.clone();
        target.title = title.clone();
        target.folder_id = root_folder.clone();
    }
    let mut folder_updates = vec![FolderUpdate {
        id: id.to_owned(),
        folder_id: root_folder.clone(),
    }];
    let mut queue: VecDeque<(String, String, Option<String>)> =
        VecDeque::from([(id.to_owned(), node.kind.clone(), root_folder.clone())]);
    let mut seen: HashSet<String> = HashSet::from([id.to_owned()]);
    while let Some((parent, parent_kind, parent_folder)) = queue.pop_front() {
        for child in children_sorted(&work, &parent, false) {
            if !seen.insert(child.id.clone()) {
                continue;
            }
            let folder = if child.kind == "folder" {
                None
            } else if parent_kind == "folder" {
                Some(parent.clone())
            } else {
                parent_folder.clone()
            };
            folder_updates.push(FolderUpdate {
                id: child.id.clone(),
                folder_id: folder.clone(),
            });
            if let Some(target) = node_by_id_mut(&mut work, &child.id) {
                target.folder_id = folder.clone();
            }
            queue.push_back((child.id, child.kind.clone(), folder));
        }
    }
    let mut promotion_moves = Vec::new();
    let mut deleted_settings = Vec::new();
    if let Some(record) = &promotion {
        deleted_settings.push(promotion_key(id));
        let target_folder_after = root_folder.clone();
        for child_id in &returning {
            let child = node_by_id(&work, child_id)
                .cloned()
                .ok_or_else(|| invalid(TRASH_MISSING))?;
            let from = promotion_from(record, child_id);
            if child.parent_id != from {
                return Err(invalid(MOVE_POSITION_CHANGED));
            }
            let target = node_by_id(&work, id)
                .cloned()
                .ok_or_else(|| invalid(TARGET_MISSING))?;
            let mut cursor = Some(target.id.clone());
            let mut visited = HashSet::new();
            while let Some(current) = cursor {
                if current == *child_id {
                    return Err(invalid(MOVE_SELF));
                }
                if !visited.insert(current.clone()) {
                    break;
                }
                cursor = node_by_id(&work, &current).and_then(|node| node.parent_id.clone());
            }
            if target.kind != "folder" && child.kind == "folder" {
                return Err(invalid(MOVE_ONLY_FOLDER));
            }
            let mut rename = None;
            let mut move_folder_updates = Vec::new();
            if child.kind == "folder" {
                let undo = record
                    .names
                    .iter()
                    .find(|(candidate, _)| candidate == child_id)
                    .map(|(_, undo)| undo.clone());
                let desired = match &undo {
                    Some(undo) if is_zone_name_undo(undo) && undo.after_title == child.title => {
                        undo.before_title.clone()
                    }
                    _ => child.title.clone(),
                };
                let next_title =
                    container_name(&work, Some(id), &desired, Some(child_id), &HashSet::new());
                if next_title != child.title {
                    rename = Some(NameUndo {
                        before_title: child.title.clone(),
                        after_title: next_title.clone(),
                    });
                    if let Some(target_node) = node_by_id_mut(&mut work, child_id) {
                        target_node.title = next_title;
                    }
                }
                if let Some(target_node) = node_by_id_mut(&mut work, child_id) {
                    target_node.parent_id = Some(id.to_owned());
                }
            } else {
                if let Some(target_node) = node_by_id_mut(&mut work, child_id) {
                    target_node.parent_id = Some(id.to_owned());
                }
                let folder = if target.kind == "folder" {
                    Some(id.to_owned())
                } else {
                    target_folder_after.clone()
                };
                move_folder_updates = update_branch_folder(&mut work, child_id, folder);
            }
            promotion_moves.push(PromotionRestoreMove {
                id: child_id.to_owned(),
                from_parent_id: from,
                to_parent_id: id.to_owned(),
                updated_at: input.now_iso.clone(),
                rename,
                folder_updates: move_folder_updates,
            });
        }
    }
    let root_reenable = reenable_actions(&node, queues);
    reenable.extend(root_reenable);
    cleared_markers.push(clear_batch_key(id));
    let mut trash_files_removed = restored_descendants.clone();
    trash_files_removed.push(id.to_owned());
    let verify_ids = trash_files_removed.clone();
    Ok(BranchRestorePlan {
        parent_id: parent_id.clone(),
        title: title.clone(),
        restored_root: id.to_owned(),
        restored_descendants,
        entries,
        reenable,
        folder_updates,
        promotion_moves,
        trash_files_removed,
        cleared_markers,
        deleted_settings,
        ensure_default_folder,
        created_folders,
        verify_ids,
        root_updated: NodeUpdate {
            id: id.to_owned(),
            parent_id,
            title,
            folder_id: root_folder,
            updated_at: input.now_iso.clone(),
        },
    })
}
