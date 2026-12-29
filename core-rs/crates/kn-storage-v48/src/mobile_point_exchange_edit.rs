//! 阅读点编辑后迁移判定：核对唯一后继链、前驱归属与坐标前缀，输出点位与历史写入值。
use crate::mobile_conflict_decision_read::js_truthy;
use crate::mobile_point_exchange::{
    doc_field, document_id, invalid, js_len, json_len, node_view, normalize, same_prefix, sha_json,
    DocField, MAX_POINTS_JSON,
};
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn fits_raw(value: &Value, content: &DocField, answer: &DocField) -> bool {
    let field = if value.get("section").and_then(Value::as_str) == Some("answer") {
        answer
    } else {
        content
    };
    let len = js_len(&field.text) as f64;
    value
        .get("ranges")
        .and_then(Value::as_array)
        .is_some_and(|ranges| {
            ranges.iter().all(|range| {
                range
                    .get("end")
                    .and_then(Value::as_f64)
                    .is_some_and(|end| end <= len)
            })
        })
}

/// 普通编辑后核对唯一后继链并生成点位与历史写入值；不满足则返回未计划。
pub(crate) fn plan_point_edit(args: &Value) -> KnResult<Value> {
    let not_planned = json!({"planned": false});
    let target = args.get("target").ok_or_else(invalid)?;
    let Some(node) = args.get("node").filter(|v| js_truthy(v)) else {
        return Ok(not_planned);
    };
    let Some(history) = args
        .get("history")
        .filter(|v| js_truthy(v))
        .and_then(Value::as_object)
    else {
        return Ok(not_planned);
    };
    let Some(view) = node_view(Some(node)) else {
        return Ok(not_planned);
    };
    let Some(history_doc) = history.get("document").and_then(Value::as_str) else {
        return Ok(not_planned);
    };
    if target.get("kind").and_then(Value::as_str) != Some(view.kind.as_str())
        || document_id(&view) != history_doc
    {
        return Ok(not_planned);
    }
    let raw = args.get("raw").cloned().unwrap_or(Value::Null);
    let list: &[Value] = match &raw {
        Value::Array(items) => items.as_slice(),
        Value::Object(obj) => match obj.get("points").and_then(Value::as_array) {
            Some(items) => items.as_slice(),
            None => return Ok(not_planned),
        },
        _ => return Ok(not_planned),
    };
    if list.is_empty() {
        return Ok(not_planned);
    }
    let source = args.get("source").ok_or_else(invalid)?;
    let destination = args.get("destination").ok_or_else(invalid)?;
    let src_content = doc_field(source, "content");
    let src_answer = doc_field(source, "answer");
    let dest_content = doc_field(destination, "content");
    let dest_answer = doc_field(destination, "answer");
    let target_content = target
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let target_answer = target
        .get("answer")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let doc = sha_json(&json!([
        target_content,
        target_answer,
        &dest_content.text,
        &dest_answer.text
    ]));
    let events = history
        .get("events")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let shown_values = history
        .get("shown")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut by_id: HashMap<&str, &Value> = HashMap::new();
    for event in events {
        if let Some(id) = event.get("event").and_then(Value::as_str) {
            by_id.insert(id, event);
        }
    }
    let mut shown: HashMap<&str, &str> = HashMap::new();
    for version in shown_values {
        if let Some(version) = version.as_str() {
            if let Some(event) = by_id.get(version) {
                if let Some(point) = event.get("point").and_then(Value::as_str) {
                    shown.insert(point, version);
                }
            }
        }
    }
    let parents: HashSet<&str> = events
        .iter()
        .filter_map(|event| event.get("parent").and_then(Value::as_str))
        .collect();
    let mut heads: HashMap<&str, Vec<&Value>> = HashMap::new();
    for event in events {
        if let Some(id) = event.get("event").and_then(Value::as_str) {
            if parents.contains(id) {
                continue;
            }
        }
        if let Some(point) = event.get("point").and_then(Value::as_str) {
            heads.entry(point).or_default().push(event);
        }
    }
    let mut next: Vec<Value> = Vec::new();
    let mut replaced: HashMap<String, String> = HashMap::new();
    for item in list {
        let point = normalize(item, true)?;
        let Some(&version) = shown.get(point.id.as_str()) else {
            return Ok(not_planned);
        };
        if version.is_empty() {
            return Ok(not_planned);
        }
        let stored = by_id
            .get(version)
            .and_then(|event| event.get("value"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null);
        if sha_json(&stored) != sha_json(&point.to_value()) {
            return Ok(not_planned);
        }
        let Some(group) = heads.get(point.id.as_str()) else {
            return Ok(not_planned);
        };
        if group.len() != 1 {
            return Ok(not_planned);
        }
        let head = group[0];
        let head_event = head
            .get("event")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if head_event == version {
            let (before, after) = if point.section == "answer" {
                (&src_answer, &dest_answer)
            } else {
                (&src_content, &dest_content)
            };
            let end = point.ranges.iter().map(|range| range.1).max().unwrap_or(0);
            if !same_prefix(before, after, end) {
                return Ok(not_planned);
            }
            next.push(item.clone());
            continue;
        }
        let head_doc = head
            .get("binding")
            .and_then(Value::as_object)
            .and_then(|binding| binding.get("document"))
            .filter(|value| !value.is_null())
            .or_else(|| head.get("document"));
        if head_doc.and_then(Value::as_str) != Some(doc.as_str()) {
            return Ok(not_planned);
        }
        if let Some(value) = head.get("value").filter(|value| js_truthy(value)) {
            if !fits_raw(value, &dest_content, &dest_answer) {
                return Ok(not_planned);
            }
        }
        let mut cursor: &Value = head;
        let mut steps = 0usize;
        while cursor.get("event").and_then(Value::as_str) != Some(version) {
            steps += 1;
            if steps > events.len() + 1 {
                return Ok(not_planned);
            }
            let Some(parent) = cursor
                .get("parent")
                .and_then(Value::as_str)
                .and_then(|parent| by_id.get(parent))
                .copied()
            else {
                return Ok(not_planned);
            };
            if parent.get("point").and_then(Value::as_str) != Some(point.id.as_str()) {
                return Ok(not_planned);
            }
            cursor = parent;
        }
        replaced.insert(version.to_owned(), head_event.to_owned());
        if let Some(value) = head.get("value").filter(|value| js_truthy(value)) {
            next.push(value.clone());
        }
    }
    if replaced.is_empty() {
        return Ok(not_planned);
    }
    let value = if raw.is_array() {
        Value::Array(next)
    } else {
        let mut obj = raw.as_object().cloned().ok_or_else(invalid)?;
        obj.insert("points".to_owned(), Value::Array(next));
        Value::Object(obj)
    };
    if json_len(&value) > MAX_POINTS_JSON {
        return Ok(not_planned);
    }
    let shown: Vec<Value> = shown_values
        .iter()
        .map(
            |version| match version.as_str().and_then(|text| replaced.get(text)) {
                Some(next_version) => Value::String(next_version.clone()),
                None => version.clone(),
            },
        )
        .collect();
    let mut next_history = history.clone();
    next_history.insert("shown".to_owned(), Value::Array(shown));
    Ok(json!({"planned": true, "value": value, "history": Value::Object(next_history)}))
}

#[cfg(test)]
#[path = "mobile_point_exchange_edit_tests.rs"]
mod tests;
