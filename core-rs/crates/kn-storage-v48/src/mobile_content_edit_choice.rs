//! 内容编辑选择纯计划：图片布局核对、版本匹配、双亲合并链逐档核验、本机/镜像裁决与选择记录载荷。
use crate::mobile_conflict_decision_read::{
    js_json_value, js_strict_eq, js_strict_eq_opt, js_truthy,
};
use crate::mobile_content_deletion::{bind_todo_start, has_image_marker};
use crate::mobile_content_edit_choice_complex::complex_image_markers;
use crate::mobile_content_edit_choice_markers::{markers_value, Marker};
use crate::mobile_content_receive_validate::validate_content_version;
use crate::mobile_content_store::js_trim;
use crate::mobile_content_write::js_safe_integer;
use crate::mobile_content_write_capture::{make_content_version, VersionHash};
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

/// 编辑选择纯计划统一分发：供存储层纯计划入口按 op 调用，未命中返回 None。
pub fn plan_content_edit_choice_op(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> Option<KnResult<Value>> {
    match op {
        "planContentEditChoiceRemember" => Some(plan_remember(args)),
        "planContentEditChoiceHasImageMarker" => Some(Ok(json!({
            "result": has_image_marker(args.get("value").unwrap_or(&Value::Null)),
        }))),
        "planContentEditChoiceChain" => Some(plan_chain(args)),
        "planContentEditChoiceVerify" => Some(plan_verify(args, version_hash)),
        "planContentComplexImageMarkers" => Some(Ok(json!({
            "markers": markers_value(&card_of(args)),
        }))),
        _ => None,
    }
}

fn card_of(args: &Value) -> Value {
    json!({
        "content": args.get("content").cloned().unwrap_or(Value::Null),
        "answer": args.get("answer").cloned().unwrap_or(Value::Null),
        "sourceId": args.get("sourceId").cloned().unwrap_or(Value::Null),
        "anchor": args.get("anchor").cloned().unwrap_or(Value::Null),
    })
}

fn parents_of(version: &Value) -> Vec<&Value> {
    version
        .get("parents")
        .and_then(Value::as_array)
        .map(|items| items.iter().collect())
        .unwrap_or_default()
}

fn obj_get<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value
        .filter(|item| item.is_object())
        .and_then(|item| item.get(key))
}

fn choice_start(edit: &Value) -> Value {
    edit.get("value")
        .and_then(|value| value.get("todoStart"))
        .and_then(|seed| seed.get("checksum"))
        .filter(|checksum| !checksum.is_null())
        .cloned()
        .unwrap_or(Value::Null)
}

fn has_occlusion_marker(sections: &[Vec<Marker>; 2]) -> bool {
    sections
        .iter()
        .flat_map(|section| section.iter())
        .any(Marker::has_occlusion)
}

/// 每个版本分别核对两区标记，不允许更换图片、遮挡框后再改回、换区或省去重复项。
fn layout(value: &Value) -> Option<String> {
    let obj = value.as_object()?;
    if obj.get("kind").and_then(Value::as_str) == Some("folder")
        || obj.contains_key("todoAdjustment")
        || obj.contains_key("kindTransition")
    {
        return None;
    }
    let title = obj.get("title").and_then(Value::as_str)?;
    let content = obj.get("content").and_then(Value::as_str)?;
    let answer = obj.get("answer").and_then(Value::as_str)?;
    if js_trim(title).is_empty() && js_trim(content).is_empty() && js_trim(answer).is_empty() {
        return None;
    }
    if !has_image_marker(value) {
        let source_null = matches!(obj.get("sourceId"), Some(Value::Null));
        let anchor_null = matches!(obj.get("anchor"), Some(Value::Null));
        return (source_null && anchor_null).then(String::new);
    }
    let (content_markers, answer_markers) = complex_image_markers(value)?;
    if content_markers.is_empty() && answer_markers.is_empty() {
        return None;
    }
    let sections = [content_markers, answer_markers];
    if !has_occlusion_marker(&sections)
        && (!matches!(obj.get("sourceId"), Some(Value::Null))
            || !matches!(obj.get("anchor"), Some(Value::Null)))
    {
        return None;
    }
    let raw = |section: &[Marker]| {
        Value::Array(
            section
                .iter()
                .map(|marker| Value::String(marker.raw.clone()))
                .collect(),
        )
    };
    let array = Value::Array(vec![raw(&sections[0]), raw(&sections[1])]);
    Some(js_json_value(&array))
}

fn canonical_anchor(anchor: Option<&Value>) -> String {
    let Some(anchor) = anchor.filter(|value| js_truthy(value)) else {
        return "null".to_owned();
    };
    let mut out = Map::new();
    if let Some(obj) = anchor.as_object() {
        for key in ["quote", "prefix", "suffix", "start", "section", "highlight"] {
            if let Some(item) = obj.get(key) {
                out.insert(key.to_owned(), item.clone());
            }
        }
        if let Some(Value::Array(ranges)) = obj.get("ranges") {
            if !ranges.is_empty() {
                let items: Vec<Value> = ranges
                    .iter()
                    .map(|range| {
                        let mut item = Map::new();
                        if let Some(fields) = range.as_object() {
                            for key in ["start", "end"] {
                                if let Some(value) = fields.get(key) {
                                    item.insert(key.to_owned(), value.clone());
                                }
                            }
                        }
                        Value::Object(item)
                    })
                    .collect();
                out.insert("ranges".to_owned(), Value::Array(items));
            }
        }
        if let Some(Value::String(stamp)) = obj.get("stamp") {
            if !stamp.is_empty() {
                out.insert("stamp".to_owned(), Value::String(stamp.clone()));
            }
        }
    }
    js_json_value(&Value::Object(out))
}

fn todo_matches(version: &Value, original: &Value) -> bool {
    let lhs = version
        .get("value")
        .and_then(|value| value.get("todoStart"))
        .and_then(|seed| seed.get("checksum"));
    match original.get("todoStart") {
        None => lhs.is_none(),
        Some(seed) if !js_truthy(seed) => js_strict_eq_opt(lhs, Some(seed)),
        Some(seed) => {
            let id = version.get("id").and_then(Value::as_str).unwrap_or("");
            let expected = Value::String(bind_todo_start(id, seed));
            js_strict_eq_opt(lhs, Some(&expected))
        }
    }
}

fn matches_edit(original: &Value, expected: &str, expected_anchor: &str, version: &Value) -> bool {
    let Some(value) = version.get("value").filter(|item| js_truthy(item)) else {
        return false;
    };
    layout(value).as_deref() == Some(expected)
        && js_strict_eq_opt(value.get("kind"), original.get("kind"))
        && js_strict_eq_opt(value.get("parentId"), original.get("parentId"))
        && js_strict_eq_opt(value.get("sourceId"), original.get("sourceId"))
        && canonical_anchor(value.get("anchor")) == expected_anchor
        && js_strict_eq_opt(value.get("position"), original.get("position"))
        && js_strict_eq_opt(value.get("priority"), original.get("priority"))
        && js_strict_eq_opt(value.get("priorityScale"), original.get("priorityScale"))
        && todo_matches(version, original)
}

/// 本机选择记录载荷：仅两个父链各一的删除与编辑分叉时生成，序号与索引代次由调用方写入。
fn plan_remember(args: &Value) -> KnResult<Value> {
    let none = || json!({"choice": Value::Null});
    let Some(heads) = args.get("heads").and_then(Value::as_array) else {
        return Ok(none());
    };
    if heads.len() != 2 {
        return Ok(none());
    }
    let deletion = heads
        .iter()
        .find(|version| matches!(version.get("value"), Some(Value::Null)));
    let edit = heads
        .iter()
        .find(|version| !matches!(version.get("value"), Some(Value::Null)));
    let (Some(deletion), Some(edit)) = (deletion, edit) else {
        return Ok(none());
    };
    let deletion_parents = parents_of(deletion);
    let edit_parents = parents_of(edit);
    if deletion_parents.len() != 1 || edit_parents.len() != 1 {
        return Ok(none());
    }
    let edit_value = edit.get("value").cloned().unwrap_or(Value::Null);
    if js_strict_eq(deletion_parents[0], edit_parents[0])
        && (!js_truthy(&edit_value) || !has_image_marker(&edit_value))
    {
        return Ok(none());
    }
    let Some(index_id) = args
        .get("indexId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    else {
        return Ok(none());
    };
    let Some(seq) = js_safe_integer(args.get("seq")) else {
        return Ok(none());
    };
    let head = args.get("head").cloned().unwrap_or(Value::Null);
    let choice = json!({
        "nodeId": head.get("nodeId").cloned().unwrap_or(Value::Null),
        "deletionId": deletion.get("id").cloned().unwrap_or(Value::Null),
        "editId": edit.get("id").cloned().unwrap_or(Value::Null),
        "selectedId": args.get("selectedId").cloned().unwrap_or(Value::Null),
        "headId": head.get("id").cloned().unwrap_or(Value::Null),
        "start": choice_start(edit),
        "seq": seq,
        "indexId": index_id,
    });
    Ok(json!({"choice": choice}))
}

fn choice_valid(args: &Value, parent: &Value, head: &Value, edit: &Value) -> bool {
    let Some(choice) = args.get("choice").filter(|item| item.is_object()) else {
        return false;
    };
    if !js_strict_eq_opt(choice.get("nodeId"), parent.get("nodeId"))
        || !js_strict_eq_opt(choice.get("headId"), head.get("id"))
        || !js_strict_eq_opt(choice.get("editId"), edit.get("id"))
        || !js_strict_eq_opt(choice.get("deletionId"), args.get("deletionId"))
    {
        return false;
    }
    let selected = if head.get("value").is_some_and(js_truthy) {
        edit.get("id")
    } else {
        args.get("deletionId")
    };
    if !js_strict_eq_opt(choice.get("selectedId"), selected) {
        return false;
    }
    let start = choice_start(edit);
    if !js_strict_eq_opt(choice.get("start"), Some(&start)) {
        return false;
    }
    if choice
        .get("indexId")
        .and_then(Value::as_str)
        .is_none_or(|text| text.is_empty())
        || !js_strict_eq_opt(choice.get("indexId"), args.get("indexId"))
    {
        return false;
    }
    if js_safe_integer(choice.get("seq")).is_none_or(|seq| seq < 1) {
        return false;
    }
    let since = args.get("sinceRow").filter(|item| item.is_object());
    js_strict_eq_opt(obj_get(since, "seq"), choice.get("seq"))
        && js_strict_eq_opt(obj_get(since, "version_id"), head.get("id"))
}

/// 合并链规划：核对本机指向、已有选择与序号行，再沿轻量版本图从编辑头走到父版本并列出待取链。
fn plan_chain(args: &Value) -> KnResult<Value> {
    let reject = json!({"status": "reject"});
    let parent = args.get("parent").cloned().unwrap_or(Value::Null);
    let Some(original) = parent.get("value").filter(|item| js_truthy(item)) else {
        return Ok(reject);
    };
    let Some(expected) = layout(original) else {
        return Ok(reject);
    };
    let head = args.get("head").cloned().unwrap_or(Value::Null);
    let edit = args.get("edit").cloned().unwrap_or(Value::Null);
    let local = args.get("local");
    if !js_strict_eq_opt(obj_get(local, "version_id"), head.get("id"))
        || !js_strict_eq_opt(obj_get(local, "applied_version_id"), head.get("id"))
    {
        return Ok(reject);
    }
    if args
        .get("hasChoice")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && !choice_valid(args, &parent, &head, &edit)
    {
        return Ok(reject);
    }
    let mut graph: HashMap<String, Option<String>> = HashMap::new();
    if let Some(rows) = args.get("graph").and_then(Value::as_array) {
        for row in rows {
            let Some(version_id) = row.get("versionId").and_then(Value::as_str) else {
                continue;
            };
            let next = match row.get("parents") {
                Some(Value::Array(items)) if items.len() == 1 => {
                    items[0].as_str().map(str::to_owned)
                }
                _ => None,
            };
            graph.insert(version_id.to_owned(), next);
        }
    }
    let parent_id = parent.get("id").and_then(Value::as_str).map(str::to_owned);
    let mut current = edit.get("id").and_then(Value::as_str).map(str::to_owned);
    let mut ids: Vec<String> = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();
    while current != parent_id {
        let Some(cur) = current.clone() else {
            return Ok(reject);
        };
        let Some(next) = graph.get(&cur).and_then(|entry| entry.clone()) else {
            return Ok(reject);
        };
        if !visited.insert(cur.clone()) {
            return Ok(reject);
        }
        ids.push(cur);
        current = Some(next);
    }
    let minimum = if expected.is_empty() { 2 } else { 1 };
    if ids.len() < minimum {
        return Ok(reject);
    }
    Ok(json!({"status": "verify", "ids": ids}))
}

/// 链上逐档核对：结构、内容校验、与原始布局逐字段匹配、版本号可复算，全部通过后按本机选择记录区分 local/mirror。
fn plan_verify(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let reject = json!({"decision": false});
    let parent = args.get("parent").cloned().unwrap_or(Value::Null);
    let Some(original) = parent.get("value").filter(|item| js_truthy(item)) else {
        return Ok(reject);
    };
    let Some(expected) = layout(original) else {
        return Ok(reject);
    };
    let expected_anchor = canonical_anchor(original.get("anchor"));
    let Some(ids) = args.get("ids").and_then(Value::as_array).and_then(|items| {
        items
            .iter()
            .map(|item| item.as_str().map(str::to_owned))
            .collect::<Option<Vec<String>>>()
    }) else {
        return Ok(reject);
    };
    let versions = args
        .get("versions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if versions.len() != ids.len() {
        return Ok(reject);
    }
    let node_id = parent.get("nodeId").and_then(Value::as_str).unwrap_or("");
    let parent_id = parent.get("id").cloned().unwrap_or(Value::Null);
    for (index, current) in versions.iter().enumerate() {
        let parents = current.get("parents").and_then(Value::as_array);
        let next_id = ids
            .get(index + 1)
            .cloned()
            .map_or_else(|| parent_id.clone(), Value::String);
        let shape_ok = current.get("value").is_some_and(js_truthy)
            && js_strict_eq_opt(current.get("nodeId"), parent.get("nodeId"))
            && js_strict_eq_opt(current.get("id"), Some(&Value::String(ids[index].clone())))
            && parents.is_some_and(|items| items.len() == 1 && js_strict_eq(&items[0], &next_id));
        if !shape_ok {
            return Ok(reject);
        }
        match validate_content_version(current) {
            Ok(()) => {}
            Err(kn_kernel::KnError::InvalidInput(message)) => {
                return Ok(json!({"decision": "error", "message": message}));
            }
            Err(err) => return Err(err),
        }
        if !matches_edit(original, &expected, &expected_anchor, current) {
            return Ok(reject);
        }
        let parents_value = current
            .get("parents")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let value = current.get("value").cloned().unwrap_or(Value::Null);
        let built = make_content_version(version_hash, node_id, &parents_value, &value, None)?;
        if !js_strict_eq_opt(built.get("id"), current.get("id")) {
            return Ok(reject);
        }
    }
    let has_choice = args
        .get("hasChoice")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(json!({"decision": if has_choice { "local" } else { "mirror" }}))
}

#[cfg(test)]
#[path = "mobile_content_edit_choice_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mobile_content_edit_choice_chain_tests.rs"]
mod chain_tests;
