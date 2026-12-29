//! 整套设置快照计划的共享常量与无副作用辅助函数。
use super::GLOBAL_KEY;
use crate::mobile_setting_sync::rules as r;
use crate::mobile_settings::invalid_msg;
use kn_kernel::KnError;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

pub(super) fn invalid(msg: &str) -> KnError {
    invalid_msg(msg)
}

pub(super) fn arg_error() -> KnError {
    invalid("设置整套快照计划参数无效")
}

pub(super) fn is_hex64(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn whole_version_hash(source: &str, values: &Value, versions: &Value) -> String {
    r::settings_hash(&json!({
        "schema": 1,
        "sourceDeviceId": source,
        "values": values,
        "versions": versions,
    }))
}

pub(super) fn version_id(entry: &Value) -> Option<String> {
    r::setting_version_id(entry).ok()
}

/// 未编辑键不随快照传版本，按裁决端 meta_only_snapshot 的来源、初始时间和值复原身份。
pub(super) fn branch_version_id(whole: &Value, key: &str, entry: Option<&Value>) -> Option<String> {
    if let Some(entry) = entry {
        return version_id(entry);
    }
    let source = whole["sourceDeviceId"]
        .as_str()
        .filter(|id| !id.is_empty())?;
    let value = whole["values"].get(key)?;
    let snapshot = crate::mobile_setting_sync::branch::meta_only_snapshot(key, value, None, source);
    version_id(&snapshot)
}

pub(super) fn version_map(whole: &Value) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    for entry in whole["versions"].as_array().into_iter().flatten() {
        if let Some(key) = entry["key"].as_str() {
            map.insert(key.to_owned(), entry.clone());
        }
    }
    map
}

pub(super) fn snapshot_updated_at(whole: &Value) -> i64 {
    whole["versions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["updatedAt"].as_i64())
        .max()
        .unwrap_or(1)
}

pub(super) fn present_snapshot(whole: &Value) -> Value {
    json!({
        "key": GLOBAL_KEY,
        "value": whole["values"],
        "updatedAt": snapshot_updated_at(whole),
        "deviceId": whole["sourceDeviceId"],
        "valueHash": whole["version"],
        "ancestors": [],
    })
}
