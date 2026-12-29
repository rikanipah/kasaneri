//! 内容冲突裁决纯计划：choose 版本合并与多档记录、discard 删除判定、结构冲突裁决分支与版本编号。
use crate::mobile_conflict_decision_read::js_truthy;
use crate::mobile_content_store::normalize_origin_device_name;
use crate::mobile_content_write::js_safe_integer;
use crate::mobile_content_write_capture::{make_content_version, VersionHash};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use std::collections::HashSet;

const NODE_INVALID: &str = "内容应用节点无效。";
const STRUCTURE_INVALID: &str = "结构冲突参数无效。";
const HEADS_CHANGED: &str = "卡片版本已经变化，请重新查看冲突详情。";
const SELECTION_INVALID: &str = "所选卡片版本无效。";
const STRUCTURE_CHANGED: &str = "结构冲突已变化，请刷新后再试。";
const CHOICE_INVALID: &str = "无效的冲突选择。";

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn error_plan(message: &str) -> Value {
    json!({"decision": "error", "message": message})
}

fn utf16_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn version_id(version: &Value) -> String {
    version
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn head_list(args: &Value) -> Vec<&Value> {
    args.get("heads")
        .and_then(Value::as_array)
        .map(|items| items.iter().collect())
        .unwrap_or_default()
}

/// 与桌面 `assertConflictHeads` 同规则：缺失、少于两个头、预期重复或与当前头不一致都拒绝。
fn assert_conflict_heads(heads: &[&Value], missing: &[String], expected_heads: &[String]) -> bool {
    let mut ids: Vec<String> = heads.iter().map(|version| version_id(version)).collect();
    ids.sort_by(|left, right| utf16_cmp(left, right));
    let mut expected: Vec<String> = expected_heads.to_vec();
    expected.sort_by(|left, right| utf16_cmp(left, right));
    expected.dedup();
    missing.is_empty()
        && ids.len() >= 2
        && expected.len() == expected_heads.len()
        && ids.len() == expected.len()
        && ids
            .iter()
            .zip(expected.iter())
            .all(|(left, right)| left == right)
}

/// 与桌面 `hasImageMarker` 同规则：正文或答案含对象替换符或附件引用（ASCII 不区分大小写）。
fn has_image_marker(value: &Value) -> bool {
    ["content", "answer"].iter().any(|key| {
        value.get(*key).and_then(Value::as_str).is_some_and(|text| {
            text.contains('\u{FFFC}') || text.to_lowercase().contains("[[asset:")
        })
    })
}

fn edit_choice_plan(
    args: &Value,
    node_id: &str,
    heads: &[&Value],
    version: &Value,
    selected_id: &str,
) -> Option<Value> {
    if heads.len() != 2 {
        return None;
    }
    let deletion = heads
        .iter()
        .find(|item| matches!(item.get("value"), Some(Value::Null)))?;
    let edit = heads
        .iter()
        .find(|item| item.get("value").is_some_and(|value| !value.is_null()))?;
    let deletion_parents = deletion.get("parents").and_then(Value::as_array)?;
    let edit_parents = edit.get("parents").and_then(Value::as_array)?;
    if deletion_parents.len() != 1 || edit_parents.len() != 1 {
        return None;
    }
    let edit_value = edit.get("value").cloned().unwrap_or(Value::Null);
    if deletion_parents[0] == edit_parents[0]
        && (!js_truthy(&edit_value) || !has_image_marker(&edit_value))
    {
        return None;
    }
    let index_id = args
        .get("indexId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())?;
    let seq = js_safe_integer(args.get("seq"))?;
    let start = edit_value
        .get("todoStart")
        .and_then(|seed| seed.get("checksum"))
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    Some(json!({
        "nodeId": node_id,
        "deletionId": version_id(deletion),
        "editId": version_id(edit),
        "selectedId": selected_id,
        "headId": version_id(version),
        "start": start,
        "seq": seq,
        "indexId": index_id,
    }))
}

/// 冲突选择：校验预期头与所选版本，按排序父链生成合并版本，并给出多档选择记录载荷。
pub fn plan_content_choose(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(NODE_INVALID))?;
    let expected_heads = string_list(args.get("expectedHeads"));
    let missing = string_list(args.get("missing"));
    let choice = args.get("choice").and_then(Value::as_str).unwrap_or("");
    let heads = head_list(args);
    if !assert_conflict_heads(&heads, &missing, &expected_heads) {
        return Ok(error_plan(HEADS_CHANGED));
    }
    let Some(selected) = heads.iter().find(|version| version_id(version) == choice) else {
        return Ok(error_plan(SELECTION_INVALID));
    };
    let mut parents: Vec<String> = heads.iter().map(|version| version_id(version)).collect();
    parents.sort_by(|left, right| utf16_cmp(left, right));
    let parents = Value::Array(parents.into_iter().map(Value::String).collect());
    let value = selected.get("value").cloned().unwrap_or(Value::Null);
    let mut version = make_content_version(version_hash, node_id, &parents, &value, None)?;
    if let Some(name) = args
        .get("deviceName")
        .and_then(Value::as_str)
        .and_then(normalize_origin_device_name)
    {
        if let Some(obj) = version.as_object_mut() {
            obj.insert("originDeviceName".to_owned(), Value::String(name));
        }
    }
    let edit_choice =
        edit_choice_plan(args, node_id, &heads, &version, choice).unwrap_or(Value::Null);
    Ok(json!({
        "decision": "ok",
        "version": version,
        "editChoice": edit_choice,
    }))
}

/// 冲突删除：按预期头校验后判定历史缺失、空、有子卡等待，或生成删除墓碑版本待写入。
pub fn plan_content_discard(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(NODE_INVALID))?;
    let expected_present = !matches!(args.get("expectedHeads"), None | Some(Value::Null));
    let expected_heads = string_list(args.get("expectedHeads"));
    let heads = head_list(args);
    let missing = string_list(args.get("missing"));
    if (expected_present || heads.len() > 1)
        && !assert_conflict_heads(&heads, &missing, &expected_heads)
    {
        return Ok(error_plan(HEADS_CHANGED));
    }
    if !missing.is_empty() {
        return Ok(json!({
            "decision": "result",
            "result": {"status": "pending", "reason": "history", "ids": missing},
        }));
    }
    if heads.is_empty() {
        return Ok(json!({"decision": "result", "result": {"status": "empty"}}));
    }
    let has_children = args
        .get("current")
        .and_then(|current| current.get("hasChildren"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if node_id == "folder:unfiled" || has_children {
        return Ok(json!({
            "decision": "result",
            "result": {"status": "pending", "reason": "children", "ids": []},
        }));
    }
    let parents = Value::Array(
        heads
            .iter()
            .map(|version| Value::String(version_id(version)))
            .collect(),
    );
    let now = args.get("now").filter(|value| value.is_number());
    let version = make_content_version(version_hash, node_id, &parents, &Value::Null, now)?;
    Ok(json!({"decision": "apply", "version": version}))
}

fn restore_plan(
    args: &Value,
    node_id: &str,
    head_id: &str,
    title: &str,
    version_hash: VersionHash,
) -> KnResult<Value> {
    let choice = args.get("choice").and_then(Value::as_str).unwrap_or("");
    let child_ids = string_list(args.get("childIds"));
    if !child_ids.is_empty() || (choice != "keep-deleted" && choice != "recreate") {
        return Ok(error_plan(CHOICE_INVALID));
    }
    let recreate = choice == "recreate";
    let value = if recreate {
        args.get("headValue").cloned().unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let parents = Value::Array(vec![Value::String(head_id.to_owned())]);
    let version = make_content_version(version_hash, node_id, &parents, &value, None)?;
    let decision = if recreate {
        "restore-recreate"
    } else {
        "restore-keep-deleted"
    };
    let archive = if recreate { "none" } else { "after-insert" };
    Ok(json!({
        "decision": decision,
        "version": version,
        "archive": archive,
        "title": title,
        "removal": Value::Null,
    }))
}

/// 结构冲突裁决：判定恢复/保留本机/删除并提升子卡分支，并生成对应版本；写入由桌面事务执行。
pub fn plan_content_structure_resolve(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let Some(conflict) = args.get("conflict").filter(|value| value.is_object()) else {
        return Ok(error_plan(STRUCTURE_CHANGED));
    };
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(NODE_INVALID))?;
    let head_id = args
        .get("headId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(STRUCTURE_INVALID))?;
    let reason = conflict
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = conflict
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if reason == "restore" {
        return restore_plan(args, node_id, head_id, title, version_hash);
    }
    let choice = args.get("choice").and_then(Value::as_str).unwrap_or("");
    let can_keep_local = conflict
        .get("canKeepLocal")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !can_keep_local || !matches!(choice, "local" | "incoming" | "delete-subtree") {
        return Ok(error_plan(CHOICE_INVALID));
    }
    let parents = Value::Array(vec![Value::String(head_id.to_owned())]);
    if choice == "local" {
        let Some(local) = args.get("localValue").filter(|value| !value.is_null()) else {
            return Ok(error_plan(STRUCTURE_CHANGED));
        };
        let version = make_content_version(version_hash, node_id, &parents, local, None)?;
        return Ok(json!({
            "decision": "local",
            "version": version,
            "archive": "none",
            "title": title,
            "removal": Value::Null,
        }));
    }
    let child_ids: HashSet<String> = string_list(args.get("childIds")).into_iter().collect();
    let conflict_ids = string_list(conflict.get("ids"));
    if reason != "children"
        || child_ids.len() != conflict_ids.len()
        || !conflict_ids.iter().all(|id| child_ids.contains(id))
    {
        return Ok(error_plan(STRUCTURE_CHANGED));
    }
    let version = make_content_version(version_hash, node_id, &parents, &Value::Null, None)?;
    Ok(json!({
        "decision": "remove",
        "version": version,
        "archive": "before-insert",
        "title": title,
        "removal": choice,
    }))
}

#[cfg(test)]
#[path = "mobile_content_apply_choice_tests.rs"]
mod tests;
