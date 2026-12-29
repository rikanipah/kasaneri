//! 内容同步日志接收与检查计划：版本校验入列、序号推进、待应用排队、版本图检查与 head 重建。
use crate::mobile_conflict_decision_read::{js_json_value, js_to_number};
use crate::mobile_content_receive_validate::{
    mismatch_err, seq_err, validate_content_version, ERR_VERSION,
};
use crate::mobile_content_store::{
    decode_version_row, dedupe_ids, normalize_origin_device_name, StoredVersionRow, BATCH_INVALID,
};
use crate::mobile_content_write::js_safe_integer;
use crate::mobile_content_write_capture::{
    candidates, make_content_version, stored_value, VersionHash,
};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use std::collections::HashSet;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn batch_invalid() -> KnError {
    KnError::InvalidInput(BATCH_INVALID.to_owned())
}

fn version_invalid() -> KnError {
    KnError::InvalidInput(ERR_VERSION.to_owned())
}

fn string_set(value: Option<&Value>) -> HashSet<String> {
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

/// 内容接收与检查计划统一分发：供桌面领域入口按 op 调用，未命中返回 None。
pub fn plan_content_receive_op(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> Option<KnResult<Value>> {
    match op {
        "planContentReceive" => Some(plan_content_receive(args, version_hash)),
        "planContentInspect" => Some(plan_content_inspect(args)),
        "planContentInspectHeads" => Some(plan_content_inspect_heads(args, version_hash)),
        _ => None,
    }
}

/// 接收计划：逐条校验版本与候选编号，按需去重、清理已清除卡片的待办起点、推进序号并入待应用队列。
pub fn plan_content_receive(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let now = js_safe_integer(args.get("now"))
        .ok_or_else(|| KnError::InvalidInput("内容接收时间无效。".to_owned()))?;
    let versions = args
        .get("versions")
        .and_then(Value::as_array)
        .ok_or_else(version_invalid)?;
    let existing = string_set(args.get("existing"));
    let clear_ids = string_set(args.get("clearIds"));
    let mut current_seq = js_to_number(args.get("sequence"));
    let mut inserted: HashSet<String> = HashSet::new();
    let mut writes: Vec<Value> = Vec::new();
    for version in versions {
        validate_content_version(version)?;
        let Some(obj) = version.as_object() else {
            return Err(version_invalid());
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let node_id = obj
            .get("nodeId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let parents = obj
            .get("parents")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let value = obj.get("value").cloned().unwrap_or(Value::Null);
        let ids = candidates(version_hash, &node_id, &parents, &value)?;
        if !ids.iter().any(|candidate| candidate == &id) {
            return Err(mismatch_err());
        }
        if existing.contains(&id) || inserted.contains(&id) {
            continue;
        }
        let next = current_seq + 1.0;
        if !next.is_finite() || next.fract() != 0.0 || next.abs() > MAX_SAFE_INTEGER || next <= 0.0
        {
            return Err(seq_err());
        }
        current_seq = next;
        let seq = next as i64;
        let clear_id = clear_ids.contains(&node_id).then_some(node_id.as_str());
        let stored = stored_value(&value, clear_id);
        let created_at = obj.get("createdAt").cloned().unwrap_or_else(|| json!(now));
        let origin = obj
            .get("originDeviceName")
            .and_then(Value::as_str)
            .and_then(normalize_origin_device_name);
        writes.push(json!({
            "type": "insertVersion",
            "versionId": id,
            "nodeId": node_id,
            "parentsJson": js_json_value(&parents),
            "valueJson": js_json_value(&stored),
            "createdAt": created_at,
            "seq": seq,
            "originDeviceName": origin.map_or(Value::Null, Value::String),
        }));
        writes.push(json!({
            "type": "setSetting",
            "key": "syncContentSequence",
            "value": seq,
        }));
        writes.push(json!({
            "type": "insertPendingNode",
            "nodeId": node_id,
        }));
        inserted.insert(id);
    }
    Ok(json!({"writes": writes}))
}

fn push_unique(list: &mut Vec<String>, item: &str) {
    if !list.iter().any(|known| known == item) {
        list.push(item.to_owned());
    }
}

fn utf16_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

/// 版本图检查：只保留未被任何后继引用的头，缺父的图等待补齐；与 `inspectVersionGraph` 同规则。
pub fn plan_content_inspect(args: &Value) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(mismatch_err)?;
    let rows = args
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(mismatch_err)?;
    let (mut known, mut superseded) = (Vec::<String>::new(), Vec::<String>::new());
    for row in rows {
        let Some(obj) = row.as_object() else {
            return Err(mismatch_err());
        };
        if obj
            .keys()
            .any(|key| !matches!(key.as_str(), "id" | "nodeId" | "parents" | "createdAt"))
        {
            return Err(mismatch_err());
        }
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .ok_or_else(mismatch_err)?;
        if obj.get("nodeId").and_then(Value::as_str) != Some(node_id) {
            return Err(mismatch_err());
        }
        let parents = obj
            .get("parents")
            .and_then(Value::as_array)
            .ok_or_else(mismatch_err)?;
        let mut parent_ids = Vec::with_capacity(parents.len());
        for item in parents {
            let text = item
                .as_str()
                .filter(|text| !text.is_empty())
                .ok_or_else(mismatch_err)?;
            parent_ids.push(text.to_owned());
        }
        if let Some(created) = obj.get("createdAt") {
            if js_safe_integer(Some(created)).is_none_or(|value| value < 0) {
                return Err(mismatch_err());
            }
        }
        push_unique(&mut known, id);
        for parent in &parent_ids {
            push_unique(&mut superseded, parent);
        }
    }
    let absent = |id: &String| !known.contains(id);
    let mut missing: Vec<String> = superseded.iter().filter(|id| absent(id)).cloned().collect();
    let mut head_ids: Vec<String> = known
        .iter()
        .filter(|id| !superseded.contains(id))
        .cloned()
        .collect();
    missing.sort_by(|left, right| utf16_cmp(left, right));
    head_ids.sort_by(|left, right| utf16_cmp(left, right));
    Ok(json!({"missing": missing, "headIds": head_ids}))
}

/// head 重建：解码候选头版本，按校验值确认或回退旧哈希，保留来源设备名并按编号排序。
pub fn plan_content_inspect_heads(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(mismatch_err)?;
    let ids = dedupe_ids(args.get("ids"))?;
    let array = args
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(batch_invalid)?;
    if array.len() > ids.len() {
        return Err(batch_invalid());
    }
    let mut heads: Vec<Value> = Vec::with_capacity(array.len());
    for item in array {
        let row: StoredVersionRow = serde_json::from_value(item.clone())
            .map_err(|err| KnError::Serialization(err.to_string()))?;
        let version = decode_version_row(row)?;
        let Some(obj) = version.as_object() else {
            return Err(mismatch_err());
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let parents = obj
            .get("parents")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let value = obj.get("value").cloned().unwrap_or(Value::Null);
        let created = obj.get("createdAt").cloned();
        let expected =
            make_content_version(version_hash, node_id, &parents, &value, created.as_ref())?;
        let expected_id = expected
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if expected_id != id {
            let list = candidates(version_hash, node_id, &parents, &value)?;
            if !list.iter().any(|candidate| candidate == &id) {
                return Err(mismatch_err());
            }
        }
        let mut rebuilt = expected;
        if let Some(map) = rebuilt.as_object_mut() {
            if expected_id != id {
                map.insert("id".to_owned(), Value::String(id));
            }
            if let Some(name) = obj.get("originDeviceName").and_then(Value::as_str) {
                if !name.is_empty() {
                    map.insert(
                        "originDeviceName".to_owned(),
                        Value::String(name.to_owned()),
                    );
                }
            }
        }
        heads.push(rebuilt);
    }
    heads.sort_by(|left, right| {
        let left_id = left.get("id").and_then(Value::as_str).unwrap_or_default();
        let right_id = right.get("id").and_then(Value::as_str).unwrap_or_default();
        utf16_cmp(left_id, right_id)
    });
    Ok(json!({"heads": heads}))
}

#[cfg(test)]
#[path = "mobile_content_receive_tests.rs"]
mod tests;
