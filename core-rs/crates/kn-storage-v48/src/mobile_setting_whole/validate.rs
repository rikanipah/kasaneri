//! 整套 43 键快照严格校验与本机快照构造。
use super::common::{arg_error, invalid, is_hex64, whole_version_hash, MAX_SAFE_INT};
use crate::mobile_setting_sync::plan::MetaMap;
use crate::mobile_setting_sync::rules as r;
use crate::mobile_setting_sync::state as s;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

/// 严格校验整套快照：来源、43 键完整与规范化、版本哈希、逐键元数据与祖先链、FSRS-6 限定。
pub(crate) fn validate_whole(input: &Value) -> KnResult<Value> {
    let obj = input
        .as_object()
        .ok_or_else(|| invalid("设置整套快照无效"))?;
    if obj.len() != 5
        || !["schema", "sourceDeviceId", "values", "versions", "version"]
            .iter()
            .all(|key| obj.contains_key(*key))
    {
        return Err(invalid("设置整套快照无效"));
    }
    if obj["schema"].as_i64() != Some(1) {
        return Err(invalid("设置整套快照无效"));
    }
    let source = obj["sourceDeviceId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 128)
        .ok_or_else(|| invalid("设置整套快照来源设备无效"))?;
    let raw_values = obj["values"]
        .as_object()
        .ok_or_else(|| invalid("设置整套快照无效"))?;
    if raw_values.len() != r::SYNC_KEYS.len()
        || raw_values.keys().any(|key| !r::is_sync_key(key))
        || r::SYNC_KEYS
            .iter()
            .any(|key| !raw_values.contains_key(*key))
    {
        return Err(invalid("设置整套快照键不完整"));
    }
    let mut values = Map::new();
    for key in r::SYNC_KEYS {
        let raw = &raw_values[key];
        let normalized =
            r::normalize_incoming(key, raw).map_err(|_| invalid("设置整套快照无效"))?;
        if r::settings_hash(&normalized) != r::settings_hash(raw) {
            return Err(invalid("设置哈希不匹配"));
        }
        values.insert(key.to_owned(), normalized);
    }
    let values = Value::Object(values);
    if values["fsrsVersion"] != json!("FSRS-6") {
        return Err(invalid("仅支持 FSRS-6 模型"));
    }
    let weights = values["fsrsWeights"]
        .as_array()
        .ok_or_else(|| invalid("FSRS 参数无效"))?;
    if !r::is_compatible_fsrs_pair("FSRS-6", weights) {
        return Err(invalid("FSRS 参数无效"));
    }
    let version_list = obj["versions"]
        .as_array()
        .ok_or_else(|| invalid("设置整套快照无效"))?;
    if version_list.len() > r::SYNC_KEYS.len() {
        return Err(invalid("设置整套快照版本无效"));
    }
    let mut seen = HashSet::new();
    let mut versions = Vec::with_capacity(version_list.len());
    for entry in version_list {
        let map = entry
            .as_object()
            .ok_or_else(|| invalid("设置整套快照版本无效"))?;
        if map.keys().any(|key| {
            !matches!(
                key.as_str(),
                "key" | "updatedAt" | "deviceId" | "valueHash" | "ancestors"
            )
        }) {
            return Err(invalid("设置整套快照版本无效"));
        }
        let key = map
            .get("key")
            .and_then(Value::as_str)
            .filter(|key| r::is_sync_key(key))
            .ok_or_else(|| invalid("设置整套快照版本无效"))?;
        if !seen.insert(key) {
            return Err(invalid("设置整套快照版本无效"));
        }
        let at = map
            .get("updatedAt")
            .and_then(Value::as_i64)
            .filter(|at| (0..=MAX_SAFE_INT).contains(at))
            .ok_or_else(|| invalid("设置整套快照版本无效"))?;
        let dev = map
            .get("deviceId")
            .and_then(Value::as_str)
            .filter(|dev| !dev.is_empty() && dev.encode_utf16().count() <= 128)
            .ok_or_else(|| invalid("设置整套快照版本无效"))?;
        let digest = map
            .get("valueHash")
            .and_then(Value::as_str)
            .filter(|digest| is_hex64(digest))
            .ok_or_else(|| invalid("设置整套快照版本无效"))?;
        if digest != r::settings_hash(&values[key]).as_str() {
            return Err(invalid("设置哈希不匹配"));
        }
        let mut ancestors = Vec::new();
        if let Some(raw_ancestors) = map.get("ancestors") {
            let list = raw_ancestors
                .as_array()
                .ok_or_else(|| invalid("设置整套快照祖先链无效"))?;
            if list.len() > s::MAX_SETTINGS_ANCESTORS {
                return Err(invalid("设置整套快照祖先链无效"));
            }
            let mut anc_seen = HashSet::new();
            for item in list {
                let id = item
                    .as_str()
                    .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 200)
                    .ok_or_else(|| invalid("设置整套快照祖先链无效"))?;
                if !anc_seen.insert(id) {
                    return Err(invalid("设置整套快照祖先链无效"));
                }
                ancestors.push(id.to_owned());
            }
        }
        let self_id = v::version(at, dev, digest).map_err(|_| invalid("设置整套快照版本无效"))?;
        if ancestors.iter().any(|id| id == &self_id) {
            return Err(invalid("设置整套快照祖先链无效"));
        }
        versions.push(json!({
            "key": key,
            "updatedAt": at,
            "deviceId": dev,
            "valueHash": digest,
            "ancestors": ancestors,
        }));
    }
    let versions = Value::Array(versions);
    let version = obj["version"]
        .as_str()
        .filter(|version| is_hex64(version))
        .ok_or_else(|| invalid("设置整套快照无效"))?;
    if version != whole_version_hash(source, &values, &versions) {
        return Err(invalid("设置整套快照版本不匹配"));
    }
    Ok(json!({
        "schema": 1,
        "sourceDeviceId": source,
        "values": values,
        "versions": versions,
        "version": version,
    }))
}

/// 由当前设置与元数据构造本机整套快照；用于冲突对比与祖先链，不写库、不要求本地满足严格导出条件。
pub(crate) fn whole_snapshot_lenient(
    settings: &Value,
    meta: &MetaMap,
    source: &str,
) -> KnResult<Value> {
    if !settings.is_object() {
        return Err(arg_error());
    }
    let defaults = r::defaults()?;
    let source = if source.trim().is_empty() {
        "local"
    } else {
        source
    };
    let mut values = Map::new();
    let mut versions = Vec::new();
    for key in r::SYNC_KEYS {
        let raw = settings
            .get(key)
            .cloned()
            .unwrap_or_else(|| defaults[key].clone());
        let normalized = r::normalize_incoming(key, &raw).unwrap_or(raw);
        let digest = r::settings_hash(&normalized);
        values.insert(key.to_owned(), normalized);
        if let Some((at, owner, _hash, ancestors)) = meta.get(key) {
            let owner = if owner.is_empty() {
                source
            } else {
                owner.as_str()
            };
            versions.push(json!({
                "key": key,
                "updatedAt": at,
                "deviceId": owner,
                "valueHash": digest,
                "ancestors": ancestors,
            }));
        }
    }
    let values = Value::Object(values);
    let versions = Value::Array(versions);
    let version = whole_version_hash(source, &values, &versions);
    Ok(json!({
        "schema": 1,
        "sourceDeviceId": source,
        "values": values,
        "versions": versions,
        "version": version,
    }))
}
