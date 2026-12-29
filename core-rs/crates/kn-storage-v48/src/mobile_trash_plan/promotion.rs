//! 回收站子级提升记录与提升计划。

use super::common::*;
use kn_domain::names::next_unique_name;
use kn_kernel::KnResult;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Map, Value};
use std::collections::HashSet;

/// 子级提升记录（`trashPromotedChildren:<id>`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromotionRecord {
    pub parent_id: Option<String>,
    pub ids: Vec<String>,
    pub review_enabled: Option<i64>,
    pub reading_enabled: Option<i64>,
    /// 按子级顺序保存的 `(childId, targetParentId)`。
    pub destinations: Vec<(String, Option<String>)>,
    /// 仅记录发生改名的文件夹。
    pub names: Vec<(String, NameUndo)>,
}

impl PromotionRecord {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert(
            "parentId".to_owned(),
            self.parent_id
                .as_ref()
                .map_or(Value::Null, |id| Value::String(id.clone())),
        );
        map.insert(
            "ids".to_owned(),
            Value::Array(self.ids.iter().cloned().map(Value::String).collect()),
        );
        map.insert(
            "reviewEnabled".to_owned(),
            self.review_enabled.map_or(Value::Null, Value::from),
        );
        map.insert(
            "readingEnabled".to_owned(),
            self.reading_enabled.map_or(Value::Null, Value::from),
        );
        let mut destinations = Map::new();
        for (id, target) in &self.destinations {
            destinations.insert(
                id.clone(),
                target
                    .as_ref()
                    .map_or(Value::Null, |target| Value::String(target.clone())),
            );
        }
        map.insert("destinations".to_owned(), Value::Object(destinations));
        if !self.names.is_empty() {
            let mut names = Map::new();
            for (id, undo) in &self.names {
                let mut entry = Map::new();
                entry.insert(
                    "beforeTitle".to_owned(),
                    Value::String(undo.before_title.clone()),
                );
                entry.insert(
                    "afterTitle".to_owned(),
                    Value::String(undo.after_title.clone()),
                );
                names.insert(id.clone(), Value::Object(entry));
            }
            map.insert("names".to_owned(), Value::Object(names));
        }
        Value::Object(map)
    }
}

impl Serialize for PromotionRecord {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        self.to_json().serialize(serializer)
    }
}

/// 读取子级提升记录，兼容早期公共父级格式与普通对象 `destinations`。
pub fn read_promotion(value: &Value) -> Option<PromotionRecord> {
    if !js_truthy(value) {
        return None;
    }
    let obj = value.as_object()?;
    let parent_id = obj
        .get("parentId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let ids = obj
        .get("ids")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let review_enabled = obj.get("reviewEnabled").and_then(Value::as_i64);
    let reading_enabled = obj.get("readingEnabled").and_then(Value::as_i64);
    let mut destinations = Vec::new();
    if let Some(map) = obj.get("destinations").and_then(Value::as_object) {
        for (id, target) in map {
            match target {
                Value::Null => destinations.push((id.clone(), None)),
                Value::String(target) => destinations.push((id.clone(), Some(target.clone()))),
                _ => {}
            }
        }
    }
    let mut names = Vec::new();
    if let Some(map) = obj.get("names").and_then(Value::as_object) {
        for (id, raw) in map {
            if let Some(undo) = decode_name_undo(raw) {
                names.push((id.clone(), undo));
            }
        }
    }
    Some(PromotionRecord {
        parent_id,
        ids,
        review_enabled,
        reading_enabled,
        destinations,
        names,
    })
}

fn decode_name_undo(value: &Value) -> Option<NameUndo> {
    let obj = value.as_object()?;
    if obj.len() != 2 {
        return None;
    }
    let before_title = obj.get("beforeTitle")?.as_str()?;
    let after_title = obj.get("afterTitle")?.as_str()?;
    let undo = NameUndo {
        before_title: before_title.to_owned(),
        after_title: after_title.to_owned(),
    };
    is_zone_name_undo(&undo).then_some(undo)
}

/// 与 `isZoneNameUndo` 一致的名称撤销有效性判定。
pub fn is_zone_name_undo(undo: &NameUndo) -> bool {
    !undo.before_title.trim().is_empty()
        && !undo.after_title.trim().is_empty()
        && undo.before_title != undo.after_title
}

// ---------------------------------------------------------------------------
// 子级提升
// ---------------------------------------------------------------------------

/// 子级提升输入。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionInput {
    pub id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub now_iso: String,
    #[serde(default)]
    pub nodes: Vec<NodeState>,
    /// 被删节点的 `review_cards.enabled`；无行时为 `None`。
    #[serde(default)]
    pub review_cards_enabled: Option<i64>,
    /// 被删节点的 `reading_state.enabled`；无行时为 `None`。
    #[serde(default)]
    pub reading_state_enabled: Option<i64>,
}

/// 轻量模式不读取整库节点或排程数据。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotionTargetsInput {
    pub id: String,
    pub parent_id: Option<String>,
    /// 轻量模式单批直接子级输入（按 `position,id` 排序后由本模块再次稳定排序）。
    #[serde(default)]
    pub children: Vec<PromotionTargetChild>,
    /// 轻量模式默认文件夹是否已存在并满足位置/标题；缺省按 `nodes` 判定。
    #[serde(default)]
    pub default_folder_ready: Option<bool>,
    /// 轻量模式目标父级下可能占用名称的存活文件夹标题。
    #[serde(default)]
    pub sibling_titles: Vec<String>,
    /// 轻量模式单批上限（默认 512）；超过时返回错误，避免无界输入。
    #[serde(default)]
    pub max_children: Option<usize>,
}

/// 轻量模式的单个直接子级。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionTargetChild {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub position: i64,
}

/// 轻量模式名称撤销记录（无内部 `folder_updates` 等写盘动作）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionTargetRename {
    pub id: String,
    pub rename: NameUndo,
}

/// 轻量模式提升目标结果。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionTargetsPlan {
    pub fallback: Option<String>,
    pub ensure_default_folder: bool,
    pub ids: Vec<String>,
    pub destinations: Vec<(String, Option<String>)>,
    pub renames: Vec<PromotionTargetRename>,
    pub names: Vec<(String, NameUndo)>,
}

/// 轻量模式：只接收单个被删节点的直接子级、目标层占名与默认文件夹就绪标记，
/// 计算与 `promoteTrashChildren` 逐条等价的提升目标与名称撤销；单批有界，不传全库。
pub fn plan_promotion_targets(input: &PromotionTargetsInput) -> KnResult<PromotionTargetsPlan> {
    let limit = input.max_children.unwrap_or(512).clamp(1, 4096);
    if input.children.len() > limit {
        return Err(invalid("子级提升批次超过上限。"));
    }
    let mut children: Vec<NodeState> = input
        .children
        .iter()
        .map(|child| NodeState {
            id: child.id.clone(),
            parent_id: child.parent_id.clone().or_else(|| Some(input.id.clone())),
            kind: child.kind.clone(),
            title: child.title.clone(),
            deleted_at: None,
            folder_id: None,
            position: child.position,
            held: false,
        })
        .collect();
    children.sort_by(|left, right| {
        left.position
            .cmp(&right.position)
            .then_with(|| left.id.cmp(&right.id))
    });
    let ids: Vec<String> = children.iter().map(|child| child.id.clone()).collect();
    let needs_fallback =
        input.parent_id.is_none() && children.iter().any(|child| child.kind != "folder");
    let fallback = needs_fallback.then(|| DEFAULT_TODO_FOLDER.to_owned());
    let default_ready = input.default_folder_ready.unwrap_or(false);
    let mut destinations = Vec::new();
    let mut renames = Vec::new();
    let mut names = Vec::new();
    let snapshots = children.clone();
    for child in &snapshots {
        let target = if child.kind == "folder" {
            input.parent_id.clone()
        } else {
            input
                .parent_id
                .clone()
                .or_else(|| Some(DEFAULT_TODO_FOLDER.to_owned()))
        };
        destinations.push((child.id.clone(), target.clone()));
        if child.kind == "folder" {
            let mut final_title = child.title.clone();
            if child.parent_id != target {
                let mut occupied: Vec<String> = input.sibling_titles.clone();
                for sibling in &children {
                    if sibling.id != child.id && sibling.parent_id == target {
                        occupied.push(sibling.title.clone());
                    }
                }
                let trimmed = child.title.trim();
                final_title = if !occupied.iter().any(|title| title == trimmed) {
                    trimmed.to_owned()
                } else {
                    next_unique_name(&child.title, &occupied)
                };
                if final_title != child.title {
                    let undo = NameUndo {
                        before_title: child.title.clone(),
                        after_title: final_title.clone(),
                    };
                    renames.push(PromotionTargetRename {
                        id: child.id.clone(),
                        rename: undo.clone(),
                    });
                    names.push((child.id.clone(), undo));
                }
            }
            if let Some(current) = children.iter_mut().find(|item| item.id == child.id) {
                current.title = final_title;
                current.parent_id = target;
            }
        }
    }
    Ok(PromotionTargetsPlan {
        fallback,
        ensure_default_folder: needs_fallback && !default_ready,
        ids,
        destinations,
        renames,
        names,
    })
}

/// 单个子级的提升移动。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionMove {
    pub id: String,
    pub kind: String,
    pub target_parent_id: Option<String>,
    pub updated_at: String,
    pub rename: Option<NameUndo>,
    pub folder_updates: Vec<FolderUpdate>,
}

/// 子级提升计划。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionPlan {
    pub fallback: Option<String>,
    pub ensure_default_folder: bool,
    pub ids: Vec<String>,
    pub moves: Vec<PromotionMove>,
    pub names: Vec<(String, NameUndo)>,
    pub setting_key: String,
    pub setting_value: Value,
}

/// 子级提升计划，逐条对应 `trash-promotion.ts::promoteTrashChildren`。
///
/// 与移动端差异（以 TS 为准）：
/// - 仅当原父级为空且存在非文件夹子级时才回落 `folder:unfiled`；全为文件夹时目标父级保持空。
/// - 子文件夹移动到目标父级时按 `removingParent` 规则判重并记录 `beforeTitle/afterTitle`；
///   卡片不参与改名。
/// - 卡片子级移动后 `updateBranchFolder` 会把子树（含已删后代）的 `folder_id` 统一改写。
pub fn plan_promotion(input: &PromotionInput) -> KnResult<PromotionPlan> {
    let children = children_sorted(&input.nodes, &input.id, true);
    let ids: Vec<String> = children.iter().map(|child| child.id.clone()).collect();
    let needs_fallback =
        input.parent_id.is_none() && children.iter().any(|child| child.kind != "folder");
    let fallback = needs_fallback.then(|| DEFAULT_TODO_FOLDER.to_owned());
    let ensure_default_folder = needs_fallback && default_folder_needs_upsert(&input.nodes);
    let mut work = input.nodes.clone();
    let mut moves = Vec::new();
    let mut names: Vec<(String, NameUndo)> = Vec::new();
    let mut destinations: Vec<(String, Option<String>)> = Vec::new();
    for child in &children {
        let target = if child.kind == "folder" {
            input.parent_id.clone()
        } else {
            input
                .parent_id
                .clone()
                .or_else(|| Some(DEFAULT_TODO_FOLDER.to_owned()))
        };
        destinations.push((child.id.clone(), target.clone()));
        let mut rename = None;
        let mut folder_updates = Vec::new();
        if child.kind == "folder" {
            if child.parent_id != target {
                let next_title = container_name(
                    &work,
                    target.as_deref(),
                    &child.title,
                    child.parent_id.as_deref(),
                    &HashSet::new(),
                );
                if next_title != child.title {
                    let undo = NameUndo {
                        before_title: child.title.clone(),
                        after_title: next_title.clone(),
                    };
                    rename = Some(undo.clone());
                    names.push((child.id.clone(), undo));
                    if let Some(target_node) = node_by_id_mut(&mut work, &child.id) {
                        target_node.title = next_title;
                    }
                }
            }
            if let Some(target_node) = node_by_id_mut(&mut work, &child.id) {
                target_node.parent_id = target.clone();
            }
        } else {
            if let Some(target_node) = node_by_id_mut(&mut work, &child.id) {
                target_node.parent_id = target.clone();
            }
            let target_folder = match target.as_deref() {
                Some(target_id) => match node_by_id(&work, target_id) {
                    Some(target_node) if target_node.kind == "folder" => Some(target_id.to_owned()),
                    Some(target_node) => target_node.folder_id.clone(),
                    None => None,
                },
                None => None,
            };
            folder_updates = update_branch_folder(&mut work, &child.id, target_folder);
        }
        moves.push(PromotionMove {
            id: child.id.clone(),
            kind: child.kind.clone(),
            target_parent_id: target,
            updated_at: input.now_iso.clone(),
            rename,
            folder_updates,
        });
    }
    let record = PromotionRecord {
        parent_id: input.parent_id.clone(),
        ids: ids.clone(),
        review_enabled: input.review_cards_enabled,
        reading_enabled: input.reading_state_enabled,
        destinations,
        names: names.clone(),
    };
    Ok(PromotionPlan {
        fallback,
        ensure_default_folder,
        ids,
        moves,
        names,
        setting_key: promotion_key(&input.id),
        setting_value: record.to_json(),
    })
}
