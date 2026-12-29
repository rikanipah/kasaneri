//! 回收站纯计划公共类型、常量与无 IO 辅助。

use kn_domain::names::next_unique_name;
use kn_kernel::{KnError, KnResult};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashSet, VecDeque};

/// 待办默认文件夹编号（不可删除，只能清空）。
pub const DEFAULT_TODO_FOLDER: &str = "folder:unfiled";
/// 附属默认文件夹标题；`ATTACHED_DEFAULT_TITLES[1]` 同时是恢复回落目录。
pub const ATTACHED_DEFAULT_TITLES: [&str; 2] = ["日记", "恢复"];
/// 恢复时失去原归属的回落目录标题。
pub const RECOVERY_FOLDER_TITLE: &str = "恢复";
/// 清空批次显式标记的 settings 键前缀。
pub const CLEAR_BATCH_PREFIX: &str = "trashClearBatch:";
/// 子级提升记录的 settings 键前缀。
pub const PROMOTION_PREFIX: &str = "trashPromotedChildren:";
/// 默认文件夹标题。
pub const DEFAULT_FOLDER_TITLE: &str = "默认";
/// 默认文件夹固定位置（`ensureDefaultFolderOp`）。
pub const DEFAULT_FOLDER_POSITION: i64 = -999_999;

pub const INVALID_CARD_VERSION: &str = "收到无效的卡片版本。";
pub const NOT_FOUND: &str = "项目已删除。";
pub const ATTACHED_DELETE: &str = "「日记」和「恢复」文件夹不能删除，请使用「清空」。";
pub const TARGET_MISSING: &str = "目标位置不存在。";
pub const CLEAR_ONLY_DEFAULT: &str = "只有默认文件夹和「日记」「恢复」可以清空。";
pub const TRASH_MISSING: &str = "垃圾桶里没有这张卡片。";
pub const BATCH_CHANGED: &str = "清空批次已变化，请刷新回收站。";
pub const MOVE_POSITION_CHANGED: &str = "卡片位置已变化，无法撤销这次移动。";
pub const MOVE_SELF: &str = "无法移动到自身或自己的下级。";
pub const MOVE_ONLY_FOLDER: &str = "只能移动到文件夹里。";

pub fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

pub fn parse_input<T: DeserializeOwned>(args: &Value) -> KnResult<T> {
    serde_json::from_value(args.clone())
        .map_err(|error| invalid(&format!("回收站计划参数无效：{error}")))
}

pub fn to_json<T: Serialize>(value: &T) -> KnResult<Value> {
    serde_json::to_value(value).map_err(|error| KnError::Serialization(error.to_string()))
}

/// 节点行（纯输入视图）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeState {
    pub id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub kind: String,
    pub title: String,
    /// `nodes.deleted_at`（ISO 字符串；`None` 表示存活）。
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub position: i64,
    /// `node_tags` 中存在 `tag='hold'`。
    #[serde(default)]
    pub held: bool,
}

/// 回收站行（纯输入视图）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrashRow {
    pub node_id: String,
    pub deleted_at: i64,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub restored_at: Option<i64>,
    #[serde(default)]
    pub purged_at: Option<i64>,
}

/// `settings` 键值项（原始 JSON 值，可兼容字符串化 JSON）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingEntry {
    pub key: String,
    pub value: Value,
}

/// `sync_content_deleted_schedule` 的队列开关快照。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeletedQueue {
    pub node_id: String,
    #[serde(default)]
    pub review_enabled: Option<i64>,
    #[serde(default)]
    pub reading_enabled: Option<i64>,
}

/// 清空批次显式标记（`trashClearBatch:<nodeId>`）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClearBatchMarker {
    pub root_id: String,
    pub stamp: i64,
}

/// 容器移动返回的名称撤销记录。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NameUndo {
    pub before_title: String,
    pub after_title: String,
}

/// 回收站写入记录。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrashRecord {
    pub node_id: String,
    pub deleted_at: i64,
    pub parent_id: Option<String>,
    pub kind: String,
    pub title: String,
}

/// 计划中的 settings 写入。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingWrite {
    pub key: String,
    pub value: Value,
}

/// 计划中的文件夹创建（清空时调用方忽略返回值，故 id 可缺省）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateFolder {
    pub id: Option<String>,
    pub parent_id: String,
    pub kind: String,
    pub title: String,
    pub position: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// `folder_id` 重算结果。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderUpdate {
    pub id: String,
    pub folder_id: Option<String>,
}

/// 队列重新启用动作（`revision=revision+1` 由写入方补齐）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReenableAction {
    pub node_id: String,
    pub table: String,
    pub enabled: i64,
}

/// 恢复时单个节点的写入动作。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreEntryAction {
    pub id: String,
    pub kind: String,
    pub trash_restored_at: i64,
    pub reenable: Vec<ReenableAction>,
}

/// 节点自身更新动作。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeUpdate {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub folder_id: Option<String>,
    pub updated_at: String,
}

/// 读取清空批次标记：兼容字符串化 JSON，校验 `rootId` 非空且 `stamp` 为安全非负整数。
pub fn read_clear_batch(raw: &Value) -> Option<ClearBatchMarker> {
    let parsed;
    let value = match raw {
        Value::String(text) => {
            parsed = serde_json::from_str::<Value>(text).ok()?;
            &parsed
        }
        other => other,
    };
    let obj = value.as_object()?;
    let root_id = obj.get("rootId")?.as_str()?;
    if root_id.is_empty() {
        return None;
    }
    let stamp = js_safe_nonneg_int(obj.get("stamp")?)?;
    Some(ClearBatchMarker {
        root_id: root_id.to_owned(),
        stamp,
    })
}

pub fn js_safe_nonneg_int(value: &Value) -> Option<i64> {
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    let parsed = match value {
        Value::Number(number) => {
            if let Some(int) = number.as_i64() {
                int
            } else {
                let float = number.as_f64()?;
                if !float.is_finite()
                    || float.fract() != 0.0
                    || float < 0.0
                    || float > MAX_SAFE as f64
                {
                    return None;
                }
                float as i64
            }
        }
        _ => return None,
    };
    (0..=MAX_SAFE).contains(&parsed).then_some(parsed)
}

pub fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|float| float != 0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

/// 清空批次标记的 settings 键。
pub fn clear_batch_key(id: &str) -> String {
    format!("{CLEAR_BATCH_PREFIX}{id}")
}

/// 子级提升记录的 settings 键。
pub fn promotion_key(id: &str) -> String {
    format!("{PROMOTION_PREFIX}{id}")
}

pub fn is_live(node: &NodeState) -> bool {
    node.deleted_at.is_none()
}

pub fn is_active_trash(row: &TrashRow) -> bool {
    row.restored_at.is_none() && row.purged_at.is_none()
}

pub fn node_by_id<'a>(nodes: &'a [NodeState], id: &str) -> Option<&'a NodeState> {
    nodes.iter().find(|node| node.id == id)
}

pub fn node_by_id_mut<'a>(nodes: &'a mut [NodeState], id: &str) -> Option<&'a mut NodeState> {
    nodes.iter_mut().find(|node| node.id == id)
}

/// 子节点按 `ORDER BY position,id` 稳定排序（返回克隆以避免借用冲突）。
pub fn children_sorted(nodes: &[NodeState], parent: &str, live_only: bool) -> Vec<NodeState> {
    let mut children: Vec<NodeState> = nodes
        .iter()
        .filter(|node| {
            node.parent_id.as_deref() == Some(parent) && (!live_only || node.deleted_at.is_none())
        })
        .cloned()
        .collect();
    children.sort_by(|left, right| {
        left.position
            .cmp(&right.position)
            .then_with(|| left.id.cmp(&right.id))
    });
    children
}

pub fn is_attached_default_node(node: &NodeState) -> bool {
    node.kind == "folder"
        && node.parent_id.as_deref() == Some(DEFAULT_TODO_FOLDER)
        && node.deleted_at.is_none()
        && ATTACHED_DEFAULT_TITLES.contains(&node.title.as_str())
}

pub fn active_trash<'a>(trash: &'a [TrashRow], node_id: &str) -> Option<&'a TrashRow> {
    trash
        .iter()
        .find(|row| row.node_id == node_id && is_active_trash(row))
}

pub fn setting_value<'a>(settings: &'a [SettingEntry], key: &str) -> Option<&'a Value> {
    settings
        .iter()
        .rev()
        .find(|entry| entry.key == key)
        .map(|entry| &entry.value)
}

pub fn marker_of(settings: &[SettingEntry], node_id: &str) -> Option<ClearBatchMarker> {
    setting_value(settings, &clear_batch_key(node_id)).and_then(read_clear_batch)
}

pub fn queue_for(queues: &[DeletedQueue], node_id: &str) -> Option<(Option<i64>, Option<i64>)> {
    queues
        .iter()
        .find(|queue| queue.node_id == node_id)
        .map(|queue| (queue.review_enabled, queue.reading_enabled))
}

pub fn needs_folder_title(title: &str) -> bool {
    title.trim().is_empty() || title == "未归类"
}

/// `ensureDefaultFolder` 是否会产生写入：节点缺失，或已删除/移出/位置或标题需修复。
pub fn default_folder_needs_upsert(nodes: &[NodeState]) -> bool {
    match node_by_id(nodes, DEFAULT_TODO_FOLDER) {
        None => true,
        Some(node) => {
            node.deleted_at.is_some()
                || node.parent_id.is_some()
                || node.position != DEFAULT_FOLDER_POSITION
                || (needs_folder_title(&node.title) && node.title != DEFAULT_FOLDER_TITLE)
        }
    }
}

/// `ensureDefaultFolder` 后默认文件夹的标题。
pub fn default_folder_title_after_upsert(nodes: &[NodeState]) -> String {
    match node_by_id(nodes, DEFAULT_TODO_FOLDER) {
        Some(node) if !needs_folder_title(&node.title) && !node.title.is_empty() => {
            node.title.clone()
        }
        _ => DEFAULT_FOLDER_TITLE.to_owned(),
    }
}

/// 容器命名：目标父级下存活文件夹占名时按共享规则顺延。
pub fn container_name(
    nodes: &[NodeState],
    parent_id: Option<&str>,
    desired: &str,
    except: Option<&str>,
    leaving: &HashSet<String>,
) -> String {
    let trimmed = desired.trim();
    let existing: Vec<String> = nodes
        .iter()
        .filter(|node| {
            node.deleted_at.is_none()
                && node.kind == "folder"
                && node.parent_id.as_deref() == parent_id
                && Some(node.id.as_str()) != except
                && !leaving.contains(&node.id)
        })
        .map(|node| node.title.clone())
        .collect();
    if !existing.iter().any(|title| title == trimmed) {
        return trimmed.to_owned();
    }
    next_unique_name(desired, &existing)
}

pub fn reenable_actions(
    node: &NodeState,
    queues: Option<(Option<i64>, Option<i64>)>,
) -> Vec<ReenableAction> {
    if node.held {
        return Vec::new();
    }
    let mut actions = Vec::new();
    match queues {
        Some((review, reading)) => {
            if let Some(enabled) = review {
                actions.push(ReenableAction {
                    node_id: node.id.clone(),
                    table: "review_cards".to_owned(),
                    enabled,
                });
            }
            if let Some(enabled) = reading {
                actions.push(ReenableAction {
                    node_id: node.id.clone(),
                    table: "reading_state".to_owned(),
                    enabled,
                });
            }
        }
        None => {
            if node.kind == "cloze" {
                actions.push(ReenableAction {
                    node_id: node.id.clone(),
                    table: "review_cards".to_owned(),
                    enabled: 1,
                });
            } else if node.kind != "folder" {
                actions.push(ReenableAction {
                    node_id: node.id.clone(),
                    table: "reading_state".to_owned(),
                    enabled: 1,
                });
            }
        }
    }
    actions
}

/// `updateBranchFolder`：按 `parent_id` 把子树（含已删节点）的 `folder_id` 统一改写。
pub fn update_branch_folder(
    work: &mut [NodeState],
    root: &str,
    folder: Option<String>,
) -> Vec<FolderUpdate> {
    let mut updates = Vec::new();
    let mut queue = VecDeque::from([root.to_owned()]);
    let mut seen = HashSet::new();
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let exists = if let Some(node) = node_by_id_mut(work, &id) {
            node.folder_id = folder.clone();
            true
        } else {
            false
        };
        if !exists {
            continue;
        }
        updates.push(FolderUpdate {
            id: id.clone(),
            folder_id: folder.clone(),
        });
        for child in children_sorted(work, &id, false) {
            queue.push_back(child.id);
        }
    }
    updates
}
