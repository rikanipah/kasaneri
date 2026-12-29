//! 内容同步脏节点捕获计划：判定版本是否变化、按序号生成版本写入清单并返回新版本。
use crate::mobile_conflict_decision_read::{js_json_value, js_to_number, js_truthy};
use crate::mobile_content_store::{decode_version_row, normalize_origin_device_name};
use crate::mobile_content_write::{js_safe_integer, SEQ_OUT_OF_RANGE};
use crate::mobile_content_write_value::{build_value, CaptureNodeInput};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

const DEFAULT_PRIORITY: i64 = 5;
const ASCENDING_SCALE: &str = "ascending-v1";

pub(crate) type VersionHash = fn(&Value) -> KnResult<Value>;

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn is_invalid_input(err: &KnError) -> bool {
    matches!(err, KnError::InvalidInput(_))
}

fn prepare_anchor(anchor: &Value) -> Value {
    if !js_truthy(anchor) {
        return Value::Null;
    }
    let Some(obj) = anchor.as_object() else {
        return Value::Object(Map::new());
    };
    let mut out = Map::new();
    for key in ["quote", "prefix", "suffix", "start", "section", "highlight"] {
        if let Some(value) = obj.get(key) {
            out.insert(key.to_owned(), value.clone());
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
    Value::Object(out)
}

fn prepare_fixed(value: &Value, keys: &[&str]) -> Value {
    let mut out = Map::new();
    if let Some(obj) = value.as_object() {
        for key in keys {
            if let Some(item) = obj.get(*key) {
                out.insert((*key).to_owned(), item.clone());
            }
        }
    }
    Value::Object(out)
}

pub(crate) fn prepare_content(value: &Value) -> KnResult<Value> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let Some(obj) = value.as_object() else {
        return Err(KnError::Serialization("value 必须为对象".to_owned()));
    };
    let mut out = Map::new();
    for key in [
        "kind", "parentId", "sourceId", "title", "content", "answer", "position", "priority",
    ] {
        if let Some(item) = obj.get(key) {
            out.insert(key.to_owned(), item.clone());
        }
    }
    if let Some(adjustment) = obj.get("todoAdjustment") {
        out.insert(
            "todoAdjustment".to_owned(),
            prepare_fixed(
                adjustment,
                &[
                    "event", "digest", "at", "priority", "anchor", "progress", "due",
                ],
            ),
        );
    }
    if let Some(scale) = obj.get("priorityScale") {
        out.insert("priorityScale".to_owned(), scale.clone());
    }
    out.insert(
        "anchor".to_owned(),
        prepare_anchor(obj.get("anchor").unwrap_or(&Value::Null)),
    );
    if let Some(transition) = obj.get("kindTransition").filter(|item| js_truthy(item)) {
        out.insert(
            "kindTransition".to_owned(),
            prepare_fixed(
                transition,
                &[
                    "event", "before", "after", "due", "reverse", "origin", "checksum",
                ],
            ),
        );
    }
    if let Some(todo_start) = obj.get("todoStart").filter(|item| js_truthy(item)) {
        out.insert(
            "todoStart".to_owned(),
            prepare_fixed(todo_start, &["due", "origin", "checksum"]),
        );
    }
    Ok(Value::Object(out))
}

pub(crate) fn legacy_fallback(value: &Value) -> Value {
    json!({
        "kind": "material",
        "parentId": null,
        "sourceId": null,
        "title": js_json_value(value),
        "content": "",
        "answer": "",
        "position": 0,
        "priority": null,
        "anchor": null,
    })
}

fn version_id_of(value: &Value) -> String {
    value
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn hash_version(
    version_hash: VersionHash,
    node_id: &str,
    parents: &Value,
    value: &Value,
) -> KnResult<Value> {
    version_hash(&json!({"nodeId": node_id, "parents": parents, "value": value}))
}

fn dedup_ids(ids: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

pub(crate) fn candidates(
    version_hash: VersionHash,
    node_id: &str,
    parents: &Value,
    value: &Value,
) -> KnResult<Vec<String>> {
    let prepared = prepare_content(value)?;
    match hash_version(version_hash, node_id, parents, &prepared) {
        Ok(out) => {
            let with_ranges = version_id_of(&out);
            let without_ranges = match prepared.get("anchor").and_then(Value::as_object) {
                Some(anchor) if anchor.contains_key("ranges") => {
                    let mut modified = prepared.clone();
                    if let Some(map) = modified.get_mut("anchor").and_then(Value::as_object_mut) {
                        map.remove("ranges");
                    }
                    version_id_of(&hash_version(version_hash, node_id, parents, &modified)?)
                }
                _ => with_ranges.clone(),
            };
            Ok(dedup_ids(vec![with_ranges, without_ranges]))
        }
        Err(err) if is_invalid_input(&err) && js_truthy(value) => {
            let with_ranges = version_id_of(&hash_version(
                version_hash,
                node_id,
                parents,
                &legacy_fallback(value),
            )?);
            let without_ranges = match value.get("anchor") {
                Some(anchor) if js_truthy(anchor) => {
                    let mut modified = value.clone();
                    if let Some(obj) = modified.as_object_mut() {
                        let mut anchor_map = anchor.as_object().cloned().unwrap_or_default();
                        anchor_map.remove("ranges");
                        obj.insert("anchor".to_owned(), Value::Object(anchor_map));
                    }
                    version_id_of(&hash_version(
                        version_hash,
                        node_id,
                        parents,
                        &legacy_fallback(&modified),
                    )?)
                }
                _ => with_ranges.clone(),
            };
            Ok(dedup_ids(vec![with_ranges, without_ranges]))
        }
        Err(err) => Err(err),
    }
}

fn is_priority_integer(value: &Value, max: i64) -> bool {
    value.as_f64().is_some_and(|number| {
        number.is_finite() && number.fract() == 0.0 && (0.0..=max as f64).contains(&number)
    })
}

fn matches_captured(
    node_id: &str,
    before: &Value,
    captured: &Value,
    version_hash: VersionHash,
) -> KnResult<bool> {
    let parents = before.get("parents").cloned().unwrap_or_else(|| json!([]));
    let ids = candidates(version_hash, node_id, &parents, captured)?;
    let before_id = before.get("id").and_then(Value::as_str).unwrap_or_default();
    if ids.iter().any(|id| id == before_id) {
        return Ok(true);
    }
    if captured.get("priorityScale").and_then(Value::as_str) != Some(ASCENDING_SCALE) {
        return Ok(false);
    }
    let old = before.get("value").cloned().unwrap_or(Value::Null);
    let Some(old_obj) = old.as_object() else {
        return Ok(false);
    };
    if old_obj.contains_key("priorityScale") {
        return Ok(false);
    }
    let priority = old_obj.get("priority");
    let legacy = match priority {
        Some(Value::Null) => DEFAULT_PRIORITY,
        Some(value) if is_priority_integer(value, 9) => 10 - value.as_f64().unwrap_or(0.0) as i64,
        _ => return Ok(false),
    };
    let mut adjusted = old_obj.clone();
    adjusted.insert("priority".to_owned(), json!(legacy));
    adjusted.insert(
        "priorityScale".to_owned(),
        Value::String(ASCENDING_SCALE.to_owned()),
    );
    let legacy_ids = candidates(version_hash, node_id, &parents, &Value::Object(adjusted))?;
    Ok(legacy_ids.iter().any(|id| ids.contains(id)))
}

pub(crate) fn make_content_version(
    version_hash: VersionHash,
    node_id: &str,
    parents: &Value,
    value: &Value,
    created_at: Option<&Value>,
) -> KnResult<Value> {
    let prepared = prepare_content(value)?;
    let build = |content: Value| {
        let mut args = Map::new();
        args.insert("nodeId".to_owned(), Value::String(node_id.to_owned()));
        args.insert("parents".to_owned(), parents.clone());
        args.insert("value".to_owned(), content);
        if let Some(created) = created_at {
            args.insert("createdAt".to_owned(), created.clone());
        }
        Value::Object(args)
    };
    match version_hash(&build(prepared)) {
        Ok(version) => Ok(version),
        Err(err) if is_invalid_input(&err) && !value.is_null() => {
            let mut version = version_hash(&build(legacy_fallback(value)))?;
            if let Some(obj) = version.as_object_mut() {
                obj.insert("value".to_owned(), value.clone());
            }
            Ok(version)
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn stored_value(version_value: &Value, clear_id: Option<&str>) -> Value {
    let cleared = clear_id.is_some_and(|id| !id.is_empty());
    let has_todo_start = version_value.get("todoStart").is_some_and(js_truthy);
    if cleared && has_todo_start {
        let mut out = version_value.as_object().cloned().unwrap_or_default();
        out.remove("todoStart");
        return Value::Object(out);
    }
    version_value.clone()
}

/// 脏节点捕获计划：按批处理每个脏节点，返回需要落库的写入清单与产生的新版本。
pub fn plan_content_capture_dirty(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let now = js_safe_integer(args.get("now")).ok_or_else(|| invalid("内容捕获时间无效。"))?;
    let published = args
        .get("published")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let ascending = args
        .get("ascending")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let device_name = args
        .get("deviceName")
        .and_then(Value::as_str)
        .and_then(normalize_origin_device_name);
    let sequence = args.get("sequence").cloned().unwrap_or(Value::Null);
    let nodes: Vec<CaptureNodeInput> = match args.get("nodes") {
        Some(Value::Array(items)) => serde_json::from_value(Value::Array(items.clone()))
            .map_err(|err| KnError::Serialization(err.to_string()))?,
        _ => return Err(invalid("脏节点列表无效。")),
    };
    let mut current_seq = js_to_number(Some(&sequence));
    let mut versions: Vec<Value> = Vec::new();
    let mut writes: Vec<Value> = Vec::new();
    for node in &nodes {
        let value = build_value(node, ascending)?;
        let before = match &node.local {
            Some(row) => Some(decode_version_row(row.clone())?),
            None => None,
        };
        if let Some(before_version) = &before {
            if matches_captured(&node.node_id, before_version, &value, version_hash)? {
                writes.push(json!({"type": "deleteDirtyNode", "nodeId": node.node_id}));
                if published {
                    writes.push(json!({
                        "type": "updateAppliedVersion",
                        "nodeId": node.node_id,
                        "versionId": before_version.get("id").cloned().unwrap_or(Value::Null),
                    }));
                }
                continue;
            }
        }
        let parents = match &before {
            Some(version) => Value::Array(vec![version.get("id").cloned().unwrap_or(Value::Null)]),
            None => Value::Array(Vec::new()),
        };
        let created = json!(now);
        let mut version = make_content_version(
            version_hash,
            &node.node_id,
            &parents,
            &value,
            Some(&created),
        )?;
        if let Some(name) = &device_name {
            if let Some(obj) = version.as_object_mut() {
                obj.insert("originDeviceName".to_owned(), Value::String(name.clone()));
            }
        }
        let version_id = version_id_of(&version);
        let exists = node.existing.iter().any(|id| id == &version_id);
        if !exists {
            let next = current_seq + 1.0;
            if !next.is_finite()
                || next.fract() != 0.0
                || next.abs() > 9_007_199_254_740_991.0
                || next <= 0.0
            {
                return Err(invalid(SEQ_OUT_OF_RANGE));
            }
            current_seq = next;
            let seq = next as i64;
            let version_value = version.get("value").cloned().unwrap_or(Value::Null);
            let stored = stored_value(&version_value, node.clear_id.as_deref());
            let parents_json =
                js_json_value(version.get("parents").unwrap_or(&Value::Array(Vec::new())));
            let created_at = version
                .get("createdAt")
                .cloned()
                .unwrap_or_else(|| json!(now));
            writes.push(json!({
                "type": "insertVersion",
                "versionId": version_id,
                "nodeId": node.node_id,
                "parentsJson": parents_json,
                "valueJson": js_json_value(&stored),
                "createdAt": created_at,
                "seq": seq,
                "originDeviceName": device_name.clone().map_or(Value::Null, Value::String),
            }));
            writes.push(json!({
                "type": "setSetting",
                "key": "syncContentSequence",
                "value": seq,
            }));
        }
        let applied = published || before.is_none();
        writes.push(json!({
            "type": "writeLocalVersion",
            "nodeId": node.node_id,
            "versionId": version_id,
            "appliedVersionId": if applied { json!(version_id) } else { Value::Null },
        }));
        writes.push(json!({"type": "deleteDirtyNode", "nodeId": node.node_id}));
        versions.push(version);
    }
    Ok(json!({"versions": versions, "writes": writes}))
}

#[cfg(test)]
#[path = "mobile_content_write_capture_tests.rs"]
mod tests;
