//! 结构删除提升纯计划：提升记录校验、删除后子卡移位判定、回执确认核对与目标裁决。
use crate::mobile_conflict_decision_read::{
    js_json_value, js_strict_eq, js_strict_eq_opt, js_truthy,
};
use crate::mobile_content_write_capture::{make_content_version, VersionHash};
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

const NULL: Value = Value::Null;

/// 提升纯计划统一分发：供存储层纯计划入口按 op 调用，未命中返回 None。
pub fn plan_content_promotion_op(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> Option<KnResult<Value>> {
    match op {
        "planContentPromotionRecord" => Some(Ok(plan_record(args))),
        "planContentPromotionRemove" => Some(plan_remove(args, version_hash)),
        "planContentPromotionConfirmPlan" => Some(Ok(plan_confirm_plan(args))),
        "planContentPromotionConfirmCheck" => Some(Ok(plan_confirm_check(args))),
        "planContentPromotionTarget" => Some(Ok(plan_target(args))),
        _ => None,
    }
}

fn same_value_zero(left: &Value, right: &Value) -> bool {
    if matches!(left, Value::Array(_) | Value::Object(_))
        || matches!(right, Value::Array(_) | Value::Object(_))
    {
        return false;
    }
    js_strict_eq(left, right)
}

fn is_version_id(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() == 64
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// 对齐桌面 `promotion`：编号非空且不重复、目标表为真值的已存记录。
fn valid_record(saved: Option<&Value>) -> Option<&Value> {
    let saved = saved?;
    if !js_truthy(saved) {
        return None;
    }
    let ids = saved.get("ids")?.as_array()?;
    if ids.is_empty() {
        return None;
    }
    if !saved.get("destinations").is_some_and(js_truthy) {
        return None;
    }
    for (index, item) in ids.iter().enumerate() {
        if ids[..index]
            .iter()
            .any(|previous| same_value_zero(previous, item))
        {
            return None;
        }
    }
    Some(saved)
}

fn plan_record(args: &Value) -> Value {
    match valid_record(args.get("saved")) {
        Some(record) => json!({"record": record}),
        None => json!({"record": Value::Null}),
    }
}

fn plan_target(args: &Value) -> Value {
    let branch = args.get("choice").and_then(Value::as_str) == Some("delete-subtree");
    json!({"mode": if branch { "branch" } else { "children" }})
}

fn sort_key(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => js_json_value(other),
    }
}

fn capture_map(value: Option<&Value>) -> HashMap<String, &Value> {
    let mut map = HashMap::new();
    if let Some(items) = value.and_then(Value::as_array) {
        for item in items {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                map.insert(id.to_owned(), item.get("version").unwrap_or(&NULL));
            }
        }
    }
    map
}

/// 删除父卡后核对各子卡移位：返回可写入提升记录的同步裁决载荷，否则 null。
fn plan_remove(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let none = json!({"syncChoice": Value::Null});
    let Some(ids) = args.get("ids").and_then(Value::as_array) else {
        return Ok(none);
    };
    if !js_strict_eq_opt(args.get("removedChildren"), Some(&json!(ids.len()))) {
        return Ok(none);
    }
    let Some(record) = valid_record(args.get("saved")) else {
        return Ok(none);
    };
    let record_ids = record
        .get("ids")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if record_ids.len() != ids.len() {
        return Ok(none);
    }
    let deletion = args.get("deletion").cloned().unwrap_or(Value::Null);
    if deletion.get("value").is_some_and(js_truthy) {
        return Ok(none);
    }
    let Some(parents) = deletion.get("parents").and_then(Value::as_array) else {
        return Ok(none);
    };
    if parents.len() != 1 {
        return Ok(none);
    }
    let node_id = args.get("nodeId").cloned().unwrap_or(Value::Null);
    let Some(node_id_str) = node_id.as_str() else {
        return Ok(none);
    };
    let destinations = record.get("destinations").unwrap_or(&NULL);
    let before = capture_map(args.get("before"));
    let after = capture_map(args.get("after"));
    let mut sorted: Vec<&Value> = record_ids.iter().collect();
    sorted.sort_by(|left, right| {
        sort_key(left)
            .encode_utf16()
            .cmp(sort_key(right).encode_utf16())
    });
    let node_value = Value::String(node_id_str.to_owned());
    let mut moved = Vec::with_capacity(sorted.len());
    for id in sorted {
        let Some(id_str) = id.as_str() else {
            return Ok(none);
        };
        let Some(prior) = before.get(id_str) else {
            return Ok(none);
        };
        if !prior.get("value").is_some_and(js_truthy) {
            return Ok(none);
        }
        if !js_strict_eq_opt(
            prior.get("value").and_then(|item| item.get("parentId")),
            Some(&node_value),
        ) {
            return Ok(none);
        }
        let Some(current) = after.get(id_str) else {
            return Ok(none);
        };
        if !current.get("value").is_some_and(js_truthy) {
            return Ok(none);
        }
        let current_parent = current.get("value").and_then(|item| item.get("parentId"));
        if !js_strict_eq_opt(current_parent, destinations.get(id_str)) {
            return Ok(none);
        }
        if js_strict_eq_opt(current_parent, Some(&node_value)) {
            return Ok(none);
        }
        let Some(current_parents) = current.get("parents").and_then(Value::as_array) else {
            return Ok(none);
        };
        if current_parents.len() != 1 {
            return Ok(none);
        }
        let prior_id = prior.get("id").cloned().unwrap_or(Value::Null);
        if !js_strict_eq_opt(current_parents.first(), Some(&prior_id)) {
            return Ok(none);
        }
        let mut item = Map::new();
        item.insert("nodeId".to_owned(), id.clone());
        item.insert("before".to_owned(), prior_id);
        item.insert(
            "after".to_owned(),
            current.get("id").cloned().unwrap_or(Value::Null),
        );
        moved.push(Value::Object(item));
    }
    let deletion_id = deletion.get("id").cloned().unwrap_or(Value::Null);
    let parents_value = Value::Array(vec![deletion_id.clone()]);
    let head = make_content_version(
        version_hash,
        node_id_str,
        &parents_value,
        &Value::Null,
        None,
    )?;
    let head_id = head.get("id").cloned().unwrap_or(Value::Null);
    Ok(json!({
        "syncChoice": {
            "nodeId": node_id,
            "deletionId": deletion_id,
            "headId": head_id,
            "moved": moved,
        },
    }))
}

/// 回执确认第一步：核对本机指向、记录、裁决结构、子卡编号覆盖与版本号格式。
fn plan_confirm_plan(args: &Value) -> Value {
    let reject = json!({"ok": false});
    let node_id = args.get("nodeId").cloned().unwrap_or(Value::Null);
    let deletion = args.get("deletion").cloned().unwrap_or(Value::Null);
    let head = args.get("head").cloned().unwrap_or(Value::Null);
    let local = args.get("local").unwrap_or(&Value::Null);
    if !js_strict_eq_opt(local.get("version_id"), head.get("id"))
        || !js_strict_eq_opt(local.get("applied_version_id"), head.get("id"))
    {
        return reject;
    }
    let Some(record) = valid_record(args.get("saved")) else {
        return reject;
    };
    let Some(proof) = record.get("syncChoice").filter(|item| js_truthy(item)) else {
        return reject;
    };
    if !js_strict_eq_opt(proof.get("nodeId"), Some(&node_id))
        || !js_strict_eq_opt(proof.get("deletionId"), deletion.get("id"))
        || !js_strict_eq_opt(proof.get("headId"), head.get("id"))
    {
        return reject;
    }
    let Some(moved) = proof.get("moved").and_then(Value::as_array) else {
        return reject;
    };
    let Some(record_ids) = record.get("ids").and_then(Value::as_array) else {
        return reject;
    };
    if moved.len() != record_ids.len() {
        return reject;
    }
    let mut remaining: Vec<&Value> = record_ids.iter().collect();
    let mut entries = Vec::with_capacity(moved.len());
    for entry in moved {
        if !js_truthy(entry) {
            return reject;
        }
        let Some(entry_node) = entry.get("nodeId") else {
            return reject;
        };
        let Some(position) = remaining
            .iter()
            .position(|item| same_value_zero(item, entry_node))
        else {
            return reject;
        };
        remaining.swap_remove(position);
        let (Some(before), Some(after)) = (entry.get("before"), entry.get("after")) else {
            return reject;
        };
        if !is_version_id(before) || !is_version_id(after) {
            return reject;
        }
        entries.push(json!({
            "nodeId": entry_node.clone(),
            "before": before.clone(),
            "after": after.clone(),
        }));
    }
    json!({"ok": true, "entries": entries})
}

/// 回执确认第二步：逐张子卡核对本机版本、节点父级、版本头与来源父版本。
fn plan_confirm_check(args: &Value) -> Value {
    let reject = json!({"moved": Value::Null});
    let Some(record) = valid_record(args.get("saved")) else {
        return reject;
    };
    let destinations = record.get("destinations").unwrap_or(&NULL);
    let node_id = args.get("nodeId").cloned().unwrap_or(Value::Null);
    let Some(entries) = args.get("entries").and_then(Value::as_array) else {
        return reject;
    };
    let mut moved = Vec::with_capacity(entries.len());
    for entry in entries {
        let id = entry.get("nodeId").cloned().unwrap_or(Value::Null);
        let before = entry.get("before").cloned().unwrap_or(Value::Null);
        let after = entry.get("after").cloned().unwrap_or(Value::Null);
        let Some(id_str) = id.as_str() else {
            return reject;
        };
        if entry.get("dirty").and_then(Value::as_bool).unwrap_or(false) {
            return reject;
        }
        let local_child = entry.get("localChild").unwrap_or(&Value::Null);
        if !js_strict_eq_opt(local_child.get("version_id"), Some(&after)) {
            return reject;
        }
        let Some(child) = entry.get("child").filter(|item| js_truthy(item)) else {
            return reject;
        };
        let child_parent = child.get("parentId");
        if js_strict_eq_opt(child_parent, Some(&node_id)) {
            return reject;
        }
        if !js_strict_eq_opt(child_parent, destinations.get(id_str)) {
            return reject;
        }
        let inspect = entry.get("inspect").unwrap_or(&Value::Null);
        let Some(missing) = inspect.get("missing").and_then(Value::as_array) else {
            return reject;
        };
        if !missing.is_empty() {
            return reject;
        }
        let Some(heads) = inspect.get("heads").and_then(Value::as_array) else {
            return reject;
        };
        if heads.len() != 1 {
            return reject;
        }
        let current = &heads[0];
        if !js_strict_eq_opt(current.get("id"), Some(&after)) {
            return reject;
        }
        if !current.get("value").is_some_and(js_truthy) {
            return reject;
        }
        let current_value = current.get("value").unwrap_or(&Value::Null);
        if !js_strict_eq_opt(current_value.get("parentId"), child_parent) {
            return reject;
        }
        let Some(parents) = current.get("parents").and_then(Value::as_array) else {
            return reject;
        };
        if parents.len() != 1 {
            return reject;
        }
        if !js_strict_eq_opt(parents.first(), Some(&before)) {
            return reject;
        }
        let prior = entry.get("prior").unwrap_or(&Value::Null);
        if !js_strict_eq_opt(prior.get("nodeId"), Some(&id)) {
            return reject;
        }
        let prior_parent = prior.get("value").and_then(|item| item.get("parentId"));
        if !js_strict_eq_opt(prior_parent, Some(&node_id)) {
            return reject;
        }
        moved.push(json!({"nodeId": id, "before": before, "after": after}));
    }
    json!({"moved": moved})
}

#[cfg(test)]
#[path = "mobile_content_adjustment_promotion_tests.rs"]
mod tests;
