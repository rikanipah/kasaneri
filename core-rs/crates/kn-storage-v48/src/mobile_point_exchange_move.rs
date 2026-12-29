//! 阅读点改型移动判定：校验拆合卡文档对应、平移点区间并生成回执写入计划。
use crate::mobile_conflict_decision_read::{js_json_value, js_truthy};
use crate::mobile_content_write::number_json;
use crate::mobile_point_exchange::{
    doc_field, invalid, js_len, json_len, node_view, safe_int, same_prefix, sha_json,
    MAX_POINTS_JSON,
};
use kn_kernel::KnResult;
use serde_json::{json, Value};

const SEPARATOR: &str = "\n\n---\n\n";
const MAX_POINTS: usize = 200;

/// 改型移动判定：校验拆合卡文档对应、平移点区间并生成回执写入计划。
pub(crate) fn plan_reading_point_move(args: &Value) -> KnResult<Value> {
    let none = json!({"decision": "none"});
    let deny = json!({"decision": "false"});
    let target = args.get("target").ok_or_else(invalid)?;
    let target_kind = target
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if target_kind == "folder" {
        return Ok(none);
    }
    let raw = args.get("raw").cloned().unwrap_or(Value::Null);
    let saved = args.get("saved").cloned().unwrap_or(Value::Null);
    let saved_truthy = js_truthy(&saved);
    if raw.is_null() && !saved_truthy {
        return Ok(none);
    }
    let Some(node) = node_view(args.get("node")) else {
        return Ok(deny);
    };
    let target_content = target
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let target_answer = target
        .get("answer")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if node.content == target_content && node.answer == target_answer && node.kind == target_kind {
        return Ok(none);
    }
    let forward = node.kind == "cloze"
        && !node.answer.is_empty()
        && target_answer.is_empty()
        && target_content == format!("{}{}{}", node.content, SEPARATOR, node.answer);
    let reverse = target_kind == "cloze"
        && !target_answer.is_empty()
        && node.answer.is_empty()
        && node.content == format!("{}{}{}", target_content, SEPARATOR, target_answer);
    if reverse && saved_truthy {
        let previous = args.get("previous").and_then(Value::as_str);
        let version_ok = match saved.get("version") {
            Some(Value::String(version)) => previous == Some(version.as_str()),
            None => previous.is_none(),
            _ => false,
        };
        let raw_digest = sha_json(if raw.is_null() { &Value::Null } else { &raw });
        let points_ok = saved.get("points").and_then(Value::as_str) == Some(raw_digest.as_str());
        let original_digest = sha_json(&json!([target_content, target_answer]));
        let original_ok =
            saved.get("original").and_then(Value::as_str) == Some(original_digest.as_str());
        if !(version_ok && points_ok && original_ok) {
            return Ok(deny);
        }
    }
    let delete_receipt = json!({"kind": "delete"});
    if raw.is_null() {
        return Ok(json!({
            "decision": "apply",
            "moved": false,
            "value": Value::Null,
            "receipt": delete_receipt,
        }));
    }
    let points: &[Value] = match &raw {
        Value::Array(items) => items.as_slice(),
        Value::Object(obj) => match obj.get("points").and_then(Value::as_array) {
            Some(items) => items.as_slice(),
            None => return Ok(deny),
        },
        _ => return Ok(deny),
    };
    if points.len() > MAX_POINTS {
        return Ok(deny);
    }
    if points.is_empty() {
        if saved_truthy {
            return Ok(json!({
                "decision": "apply",
                "moved": false,
                "value": Value::Null,
                "receipt": delete_receipt,
            }));
        }
        return Ok(none);
    }
    let from = args.get("from").ok_or_else(invalid)?;
    let to = args.get("to").ok_or_else(invalid)?;
    let from_content = doc_field(from, "content");
    let from_answer = doc_field(from, "answer");
    let to_content = doc_field(to, "content");
    let to_answer = doc_field(to, "answer");
    let (split_content, split_answer, merged_content) = if reverse {
        (&to_content, &to_answer, &from_content)
    } else {
        (&from_content, &from_answer, &to_content)
    };
    let offset = js_len(&split_content.text) + js_len(SEPARATOR);
    if forward || reverse {
        if merged_content.text
            != format!("{}{}{}", split_content.text, SEPARATOR, split_answer.text)
        {
            return Ok(deny);
        }
        let shifted: Vec<Value> = split_answer
            .objects
            .iter()
            .map(|object| {
                let mut fields = object.as_object().cloned().unwrap_or_default();
                let at = fields.get("at").and_then(Value::as_f64);
                let value = at.map_or(Value::Null, |at| number_json(at + offset as f64));
                fields.insert("at".to_owned(), value);
                Value::Object(fields)
            })
            .collect();
        let mut expected = split_content.objects.clone();
        expected.extend(shifted);
        if js_json_value(&Value::Array(merged_content.objects.clone()))
            != js_json_value(&Value::Array(expected))
        {
            return Ok(deny);
        }
    }
    let mut moved = false;
    let mut next: Vec<Value> = Vec::new();
    for point in points {
        let Some(fields) = point.as_object() else {
            return Ok(deny);
        };
        let Some(ranges) = fields
            .get("ranges")
            .and_then(Value::as_array)
            .filter(|ranges| (1..=32).contains(&ranges.len()))
        else {
            return Ok(deny);
        };
        if let Some(section) = fields.get("section") {
            if section.as_str() != Some("question") && section.as_str() != Some("answer") {
                return Ok(deny);
            }
        }
        let section = if fields.get("section").and_then(Value::as_str) == Some("answer") {
            "answer"
        } else {
            "content"
        };
        let (from_side, to_side) = if section == "answer" {
            (&from_answer, &to_answer)
        } else {
            (&from_content, &to_content)
        };
        let from_len = js_len(&from_side.text) as i64;
        let mut end = 0i64;
        let mut starts: Vec<i64> = Vec::with_capacity(ranges.len());
        for range in ranges {
            let (Some(start), Some(stop)) =
                (safe_int(range.get("start")), safe_int(range.get("end")))
            else {
                return Ok(deny);
            };
            if start < 0 || stop <= start || stop > from_len {
                return Ok(deny);
            }
            starts.push(start);
            if stop > end {
                end = stop;
            }
        }
        if same_prefix(from_side, to_side, end) {
            next.push(point.clone());
            continue;
        }
        let offset_i64 = i64::try_from(offset).unwrap_or(i64::MAX);
        let allowed = (forward && section == "answer")
            || (reverse
                && saved_truthy
                && section == "content"
                && starts.iter().all(|start| *start >= offset_i64));
        if !allowed {
            return Ok(deny);
        }
        let shift = if reverse { -offset_i64 } else { offset_i64 };
        let mut next_point = fields.clone();
        next_point.insert(
            "section".to_owned(),
            Value::String(if reverse { "answer" } else { "question" }.to_owned()),
        );
        let shifted_ranges: Vec<Value> = ranges
            .iter()
            .map(|range| {
                let mut item = range.as_object().cloned().unwrap_or_default();
                let start = safe_int(item.get("start")).unwrap_or(0);
                let stop = safe_int(item.get("end")).unwrap_or(0);
                item.insert("start".to_owned(), Value::from(start + shift));
                item.insert("end".to_owned(), Value::from(stop + shift));
                Value::Object(item)
            })
            .collect();
        next_point.insert("ranges".to_owned(), Value::Array(shifted_ranges));
        next.push(Value::Object(next_point));
        moved = true;
    }
    let value = if raw.is_array() {
        Value::Array(next)
    } else {
        let mut obj = raw.as_object().cloned().ok_or_else(invalid)?;
        obj.insert("points".to_owned(), Value::Array(next));
        Value::Object(obj)
    };
    if moved && json_len(&value) > MAX_POINTS_JSON {
        return Ok(deny);
    }
    let receipt = if forward && moved {
        let original = sha_json(&json!([&node.content, &node.answer]));
        json!({
            "kind": "set",
            "original": original,
            "points": sha_json(&value),
        })
    } else if saved_truthy {
        delete_receipt
    } else {
        Value::Null
    };
    Ok(json!({
        "decision": "apply",
        "moved": moved,
        "value": value,
        "receipt": receipt,
    }))
}

#[cfg(test)]
#[path = "mobile_point_exchange_move_tests.rs"]
mod tests;
