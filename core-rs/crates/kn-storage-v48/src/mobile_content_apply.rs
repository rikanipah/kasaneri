//! 内容同步日志应用计划：head 选择、placement 结构校验、附件引用提取与待应用结果分类。
use crate::mobile_conflict_decision_read::{js_json_value, js_truthy};
use crate::mobile_content_write::js_safe_integer;
use crate::mobile_content_write_capture::{make_content_version, VersionHash};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const ASCENDING_SCALE: &str = "ascending-v1";
const DEFAULT_PRIORITY: i64 = 5;
const NODE_INVALID: &str = "内容应用节点无效。";
const PENDING_RESULT_INVALID: &str = "待应用结果列表无效。";
const ASSET_INPUT_INVALID: &str = "内容附件参数无效。";

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

/// 应用计划统一分发：供存储层纯计划入口按 op 调用，未命中返回 None。
pub fn plan_content_apply_op(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> Option<KnResult<Value>> {
    match op {
        "planContentApplyHead" => Some(plan_content_apply_head(args, version_hash)),
        "planContentApplyPlacement" => Some(plan_content_apply_placement(args)),
        "planContentAssetIds" => Some(plan_content_asset_ids(args)),
        "planContentApplyPending" => Some(plan_content_apply_pending(args)),
        "planContentApplyPendingMerge" => Some(plan_content_apply_pending_merge(args)),
        "planContentChoose" => Some(crate::mobile_content_apply_choice::plan_content_choose(
            args,
            version_hash,
        )),
        "planContentDiscard" => Some(crate::mobile_content_apply_choice::plan_content_discard(
            args,
            version_hash,
        )),
        "planContentStructureResolve" => Some(
            crate::mobile_content_apply_choice::plan_content_structure_resolve(args, version_hash),
        ),
        "planContentApplyStep" => Some(crate::mobile_content_apply_step::plan_content_apply_step(
            args,
            version_hash,
        )),
        _ => None,
    }
}

fn version_id(version: &Value) -> String {
    version
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// head 选择：缺失/空图、多分支冲突、编辑保护、合并插入与本地已应用判定。
pub fn plan_content_apply_head(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(NODE_INVALID))?;
    let editing = args
        .get("editing")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let missing: Vec<String> = args
        .get("missing")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if !missing.is_empty() {
        return Ok(json!({"decision": "history", "ids": missing}));
    }
    let heads: Vec<&Value> = args
        .get("heads")
        .and_then(Value::as_array)
        .map(|items| items.iter().collect())
        .unwrap_or_default();
    let Some(first) = heads.first() else {
        return Ok(json!({"decision": "empty"}));
    };
    let mut effective: Value = (*first).clone();
    let mut insert = false;
    if heads.len() > 1 {
        let payload = first.get("value").map(js_json_value);
        let differing = heads
            .iter()
            .skip(1)
            .any(|version| version.get("value").map(js_json_value) != payload);
        let falsy = first.get("value").is_none_or(|value| !js_truthy(value));
        let deletion_guard = args.get("deletionGuard").is_some_and(js_truthy);
        if differing || (falsy && deletion_guard) {
            let version_ids: Vec<String> =
                heads.iter().map(|version| version_id(version)).collect();
            return Ok(json!({"decision": "conflict", "versionIds": version_ids}));
        }
        if editing {
            return Ok(json!({"decision": "editing"}));
        }
        let parents = Value::Array(
            heads
                .iter()
                .map(|version| Value::String(version_id(version)))
                .collect(),
        );
        let value = first.get("value").cloned().unwrap_or(Value::Null);
        effective = make_content_version(version_hash, node_id, &parents, &value, None)?;
        insert = true;
    }
    let effective_id = version_id(&effective);
    let previous_id = args.get("previousId").and_then(Value::as_str);
    if previous_id.is_some_and(|id| id == effective_id.as_str()) {
        return Ok(json!({"decision": "current", "head": effective, "insertHead": insert}));
    }
    if editing {
        return Ok(json!({"decision": "editing"}));
    }
    Ok(json!({"decision": "continue", "head": effective, "insertHead": insert}))
}

pub(crate) fn pending_structure() -> Value {
    json!({"status": "pending", "reason": "structure"})
}

pub(crate) fn pending_ids(reason: &str, ids: Vec<String>) -> Value {
    json!({"status": "pending", "reason": reason, "ids": ids})
}

fn is_priority_integer(value: Option<&Value>, max: i64) -> bool {
    value.and_then(Value::as_f64).is_some_and(|number| {
        number.is_finite() && number.fract() == 0.0 && number >= 0.0 && number <= max as f64
    })
}

fn path_parent_id(node: &Value) -> Option<String> {
    node.get("parentId")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// placement 结构校验与目录/优先度计算；阅读点移动由调用方按既有规则继续校验。
pub fn plan_content_apply_placement(args: &Value) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(NODE_INVALID))?;
    let value = args.get("value").cloned().unwrap_or(Value::Null);
    let stored_kind = args
        .get("storedKind")
        .and_then(Value::as_str)
        .filter(|kind| !kind.is_empty());
    let ascending = args
        .get("ascending")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let transition_blocked = args
        .get("transitionBlocked")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(placement_plan(
        node_id,
        &value,
        stored_kind,
        ascending,
        transition_blocked,
        args.get("path"),
    ))
}

/// 供版本写入编排复用的 placement 计划，输入已由调用方校验为值对象或空值。
pub(crate) fn placement_plan(
    node_id: &str,
    value: &Value,
    stored_kind: Option<&str>,
    ascending: bool,
    transition_blocked: bool,
    path_arg: Option<&Value>,
) -> Value {
    let Some(obj) = value.as_object() else {
        return pending_structure();
    };
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some(kind @ ("folder" | "topic" | "material" | "cloze")) => kind,
        _ => return pending_structure(),
    };
    if transition_blocked {
        return pending_structure();
    }
    if let Some(stored_kind) = stored_kind {
        if (stored_kind == "folder") != (kind == "folder") {
            return pending_structure();
        }
    }
    if js_safe_integer(obj.get("position")).is_none() {
        return pending_structure();
    }
    let tagged = match obj.get("priorityScale") {
        None => false,
        Some(scale) => {
            if scale.as_str() != Some(ASCENDING_SCALE) || !ascending {
                return pending_structure();
            }
            true
        }
    };
    let priority_value = obj.get("priority");
    let priority_ok = if tagged {
        is_priority_integer(priority_value, 10)
    } else {
        match priority_value {
            Some(Value::Null) => true,
            other => is_priority_integer(other, 9),
        }
    };
    if !priority_ok {
        return pending_structure();
    }
    let parent_id = match obj.get("parentId") {
        Some(Value::Null) => None,
        Some(Value::String(text)) if !text.is_empty() => Some(text.as_str()),
        _ => return pending_structure(),
    };
    match obj.get("sourceId") {
        Some(Value::Null) => {}
        Some(Value::String(text)) if !text.is_empty() && text != node_id => {}
        _ => return pending_structure(),
    }
    let mut folder_id: Option<String> = None;
    if let Some(parent_id) = parent_id {
        let path: Vec<&Value> = path_arg
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default();
        if path.iter().any(|node| {
            node.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id == node_id)
        }) {
            return pending_ids("cycle", vec![parent_id.to_owned()]);
        }
        let Some(first) = path.first() else {
            return pending_ids("parent", vec![parent_id.to_owned()]);
        };
        if let Some(missing_parent) = path_parent_id(first) {
            return pending_ids("parent", vec![missing_parent]);
        }
        if kind == "folder"
            && path
                .last()
                .and_then(|node| node.get("kind"))
                .and_then(Value::as_str)
                != Some("folder")
        {
            return pending_structure();
        }
        if kind != "folder" {
            folder_id = path.iter().rev().find_map(|node| {
                let is_folder = node.get("kind").and_then(Value::as_str) == Some("folder");
                is_folder
                    .then(|| node.get("id").and_then(Value::as_str).map(str::to_owned))
                    .flatten()
            });
        }
    }
    if kind != "folder" && folder_id.is_none() {
        return pending_structure();
    }
    let priority = match priority_value {
        Some(Value::Null) | None => None,
        Some(number) => number.as_f64().map(|value| value as i64),
    };
    let output = if ascending && !tagged {
        Some(priority.map_or(DEFAULT_PRIORITY, |value| 10 - value))
    } else {
        priority
    };
    let output = output.map_or(Value::Null, |value| json!(value));
    json!({
        "status": "ok",
        "folderId": folder_id.map_or(Value::Null, Value::String),
        "priority": output,
    })
}

fn is_lower_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

fn collect_asset_ids(text: &str, out: &mut HashSet<String>) {
    let bytes = text.as_bytes();
    for (index, _) in text.match_indices("[[asset:") {
        let start = index + 8;
        let end = start + 64;
        if end > bytes.len() || !bytes[start..end].iter().all(|byte| is_lower_hex(*byte)) {
            continue;
        }
        let closed = bytes.get(end) == Some(&b'|')
            || (bytes.get(end) == Some(&b']') && bytes.get(end + 1) == Some(&b']'));
        if closed {
            out.insert(text[start..end].to_owned());
        }
    }
}

/// 提取正文与答案中的附件引用：64 位小写十六进制编号，去重后按 UTF-16 排序。
pub fn plan_content_asset_ids(args: &Value) -> KnResult<Value> {
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(ASSET_INPUT_INVALID))?;
    let answer = args
        .get("answer")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(ASSET_INPUT_INVALID))?;
    let mut ids = HashSet::new();
    collect_asset_ids(content, &mut ids);
    collect_asset_ids(answer, &mut ids);
    let mut list: Vec<String> = ids.into_iter().collect();
    list.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    Ok(json!(list))
}

/// 待应用结果分类：可延后节点集合与来源依赖是否形成可回滚闭环。
pub fn plan_content_apply_pending(args: &Value) -> KnResult<Value> {
    let items = args
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(PENDING_RESULT_INVALID))?;
    let mut deferrable: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut source_ids: Vec<Vec<String>> = Vec::new();
    for item in items {
        let node_id = item
            .get("nodeId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some(result) = item.get("result") else {
            continue;
        };
        if result.get("status").and_then(Value::as_str) != Some("pending") {
            continue;
        }
        let reason = result
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !matches!(reason, "parent" | "source" | "children" | "cycle") {
            continue;
        }
        if seen.insert(node_id.to_owned()) {
            deferrable.push(node_id.to_owned());
        }
        if reason == "source" {
            let ids: Vec<String> = result
                .get("ids")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            source_ids.push(ids);
        }
    }
    let has_deferred_cycle = source_ids
        .iter()
        .any(|ids| !ids.is_empty() && ids.iter().all(|id| seen.contains(id)));
    Ok(json!({"deferrable": deferrable, "hasDeferredCycle": has_deferred_cycle}))
}

/// 延后重试结果汇总：把子循环结果按首次出现顺序合并，并判定延后来源缺失时是否回滚。
pub fn plan_content_apply_pending_merge(args: &Value) -> KnResult<Value> {
    let results = args
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(PENDING_RESULT_INVALID))?;
    let updates = args
        .get("updates")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(PENDING_RESULT_INVALID))?;
    let mut entries: Vec<(String, Value)> = Vec::new();
    let mut positions: HashMap<String, usize> = HashMap::new();
    for item in results.iter().chain(updates.iter()) {
        let node_id = item
            .get("nodeId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let result = item.get("result").cloned().unwrap_or(Value::Null);
        if let Some(position) = positions.get(&node_id) {
            entries[*position].1 = result;
        } else {
            positions.insert(node_id.clone(), entries.len());
            entries.push((node_id, result));
        }
    }
    let existing: HashSet<String> = args
        .get("existing")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let rollback = args
        .get("deferredSources")
        .and_then(Value::as_array)
        .is_some_and(|sources| {
            sources
                .iter()
                .filter_map(Value::as_str)
                .any(|source| !existing.contains(source))
        });
    let merged: Vec<Value> = entries
        .into_iter()
        .map(|(node_id, result)| json!({"nodeId": node_id, "result": result}))
        .collect();
    Ok(json!({"entries": merged, "rollback": rollback}))
}

#[cfg(test)]
#[path = "mobile_content_apply_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mobile_content_apply_merge_tests.rs"]
mod merge_tests;
