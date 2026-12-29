//! 整套设置原子裁决计划。
use super::common::{arg_error, invalid, version_map, MAX_SAFE_INT};
use super::conflict::present_branches;
use super::validate::whole_snapshot_lenient;
use super::GLOBAL_KEY;
use crate::mobile_setting_sync::branch as b;
use crate::mobile_setting_sync::plan::{resolve_device_id, MetaMap, ResolvePlan};
use crate::mobile_setting_sync::rules as r;
use crate::mobile_setting_sync::state as s;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use serde_json::{json, Value};

/// 整套设置裁决计划：整套为一个对象，一次写入全部 43 键元数据并清除冲突。
#[allow(clippy::too_many_arguments)]
pub(in crate::mobile_setting_sync) fn plan_whole_resolve(
    key: &str,
    choice: &str,
    now: i64,
    preferred: Option<&str>,
    existing: &str,
    settings: &Value,
    meta: &MetaMap,
    rows: &[(String, String)],
) -> KnResult<ResolvePlan> {
    if !settings.is_object() {
        return Err(arg_error());
    }
    let conflict_key = s::conflict_name(GLOBAL_KEY);
    let raw = rows
        .iter()
        .find(|(row_key, _)| row_key == &conflict_key)
        .map(|(_, value)| value.as_str());
    let group: Value = raw
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(|group| {
            group["key"].as_str() == Some(GLOBAL_KEY)
                && group.get("remote").is_some_and(Value::is_object)
        })
        .ok_or_else(|| invalid("设置冲突不存在或已解决。"))?;
    let source = group["local"]["sourceDeviceId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or("local");
    let local_snapshot = whole_snapshot_lenient(settings, meta, source)?;
    let branches = present_branches(&group, &local_snapshot)?;
    let remote = if key.starts_with("wholeChoice:") {
        branches
            .iter()
            .find(|(item, _)| item["choiceKey"].as_str() == Some(key))
            .map(|(_, remote)| remote.clone())
            .ok_or_else(|| invalid("设置冲突已变化，请核对新值后再选择。"))?
    } else if key == GLOBAL_KEY {
        if branches.len() > 1 {
            return Err(invalid("Invalid setting selection"));
        }
        branches
            .first()
            .map(|(_, remote)| remote.clone())
            .ok_or_else(|| invalid("设置冲突不存在或已解决。"))?
    } else {
        return Err(invalid("无效的设置冲突选择。"));
    };
    if choice != "local" && choice != "remote" {
        return Err(invalid("无效的设置冲突选择。"));
    }
    let defaults = r::defaults()?;
    let local_values = local_snapshot["values"].clone();
    let chosen_values = if choice == "local" {
        local_values
    } else {
        remote["values"].clone()
    };
    if chosen_values["fsrsVersion"] != json!("FSRS-6") {
        return Err(invalid("仅支持 FSRS-6 模型"));
    }
    let weights = chosen_values["fsrsWeights"]
        .as_array()
        .ok_or_else(|| invalid("FSRS 参数长度与当前 FSRS 模型不匹配，请先处理 FSRS 模型冲突。"))?;
    if !r::is_compatible_fsrs_pair("FSRS-6", weights) {
        return Err(invalid(
            "FSRS 参数长度与当前 FSRS 模型不匹配，请先处理 FSRS 模型冲突。",
        ));
    }
    let (dev, persist) = resolve_device_id(preferred, existing);
    let remote_versions = version_map(&remote);
    let local_versions = version_map(&local_snapshot);
    let mut resolved_at = now.max(1);
    for entry in local_versions.values().chain(remote_versions.values()) {
        let at = entry["updatedAt"].as_i64().unwrap_or(0).saturating_add(1);
        resolved_at = resolved_at.max(at);
    }
    resolved_at = resolved_at.min(MAX_SAFE_INT);
    let mut meta_writes = Vec::with_capacity(r::SYNC_KEYS.len());
    for key in r::SYNC_KEYS {
        let local_val = settings
            .get(key)
            .cloned()
            .unwrap_or_else(|| defaults[key].clone());
        let local_snap = b::meta_only_snapshot(key, &local_val, meta.get(key), &dev);
        let local_id = r::setting_version_id(&local_snap)?;
        let remote_entry = remote_versions.get(key);
        let remote_id = super::common::branch_version_id(&remote, key, remote_entry)
            .ok_or_else(|| invalid("设置版本无效"))?;
        let remote_ancestors = remote_entry.map(s::ancestors_of).unwrap_or_default();
        let local_ancestors = s::ancestors_of(&local_snap);
        let new_val = chosen_values[key].clone();
        let new_hash = r::settings_hash(&new_val);
        let new_id = v::version(resolved_at, &dev, &new_hash)?;
        let ancestors: Vec<String> = s::merge_ancestors(&[
            &[local_id],
            &[remote_id],
            &local_ancestors,
            &remote_ancestors,
        ])
        .into_iter()
        .filter(|id| id != &new_id)
        .collect();
        meta_writes.push(b::snapshot_for(key, &new_val, resolved_at, &dev, ancestors));
    }
    let mut next = settings.clone();
    if let Some(obj) = next.as_object_mut() {
        for key in r::SYNC_KEYS {
            obj.insert(key.to_owned(), chosen_values[key].clone());
        }
    }
    let mut resolved_ancestors = Vec::new();
    for id in [
        local_snapshot["version"].as_str().unwrap_or(""),
        remote["version"].as_str().unwrap_or(""),
    ] {
        v::add(&mut resolved_ancestors, id);
    }
    let weights_changed = r::settings_hash(&settings["fsrsWeights"])
        != r::settings_hash(&chosen_values["fsrsWeights"]);
    let version_changed = settings["fsrsVersion"] != chosen_values["fsrsVersion"];
    let resolved = json!({
        "key": GLOBAL_KEY,
        "value": chosen_values,
        "updatedAt": resolved_at,
        "deviceId": dev,
        "valueHash": r::settings_hash(&chosen_values),
        "ancestors": resolved_ancestors,
    });
    Ok(ResolvePlan {
        resolved,
        settings: next,
        device_id_to_persist: persist.then_some(dev),
        weights_meta: None,
        assert_weights: weights_changed || version_changed,
        meta_writes: Some(meta_writes),
    })
}
