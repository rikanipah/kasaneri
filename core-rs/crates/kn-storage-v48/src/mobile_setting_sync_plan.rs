//! 全局设置同步纯计划：导出、冲突列表、裁决，不访问数据库。
//! 桌面经 kn-facade 单次调用 plan_* 入口，挂载库事务入口复用同一计划函数。
use crate::mobile_setting_sync as sync;
use crate::mobile_settings::invalid_msg;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::HashMap;
use sync::branch as b;
use sync::rules as r;
use sync::state as s;
use sync::whole as w;

const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

pub(super) type MetaMap = HashMap<String, (i64, String, String, Vec<String>)>;

fn invalid(msg: &str) -> kn_kernel::KnError {
    invalid_msg(msg)
}

fn plan_arg_error() -> kn_kernel::KnError {
    invalid("设置同步计划参数无效")
}

pub(super) fn parse_meta_arg(args: &Value) -> KnResult<MetaMap> {
    let items = args
        .get("meta")
        .and_then(Value::as_array)
        .ok_or_else(plan_arg_error)?;
    let mut map = MetaMap::new();
    for item in items {
        let Some(key) = item.get("key").and_then(Value::as_str) else {
            continue;
        };
        if !r::is_sync_key(key) {
            continue;
        }
        map.insert(
            key.to_owned(),
            (
                item.get("updatedAt").and_then(Value::as_i64).unwrap_or(0),
                item.get("deviceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                item.get("valueHash")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                s::ancestors_of(item),
            ),
        );
    }
    Ok(map)
}

pub(super) fn parse_rows_arg(args: &Value) -> KnResult<Vec<(String, String)>> {
    let rows = args
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(plan_arg_error)?;
    let mut out = Vec::new();
    for row in rows {
        let Some(value) = row.get("value").and_then(Value::as_str) else {
            continue;
        };
        out.push((
            row.get("key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            value.to_owned(),
        ));
    }
    Ok(out)
}

/// 与桌面 localSettingsDeviceId 一致：优先采用传入设备名，其次已存值，否则生成并返回待持久化值。
pub(super) fn resolve_device_id(preferred: Option<&str>, existing: &str) -> (String, bool) {
    let candidate: String = preferred.unwrap_or("").trim().chars().take(128).collect();
    let existing = existing.trim();
    if !candidate.is_empty() {
        return (candidate, existing.is_empty());
    }
    if !existing.is_empty() {
        return (existing.to_owned(), false);
    }
    (uuid::Uuid::new_v4().simple().to_string(), true)
}

fn lazy_device(
    cache: &mut Option<(String, bool)>,
    preferred: Option<&str>,
    existing: &str,
) -> String {
    cache
        .get_or_insert_with(|| resolve_device_id(preferred, existing))
        .0
        .clone()
}

fn pending_device(cache: &Option<(String, bool)>) -> Option<String> {
    cache
        .as_ref()
        .filter(|(_, persist)| *persist)
        .map(|(id, _)| id.clone())
}

pub(super) struct ExportPlan {
    pub(super) snapshots: Vec<Value>,
    pub(super) meta_writes: Vec<Value>,
    pub(super) device_id_to_persist: Option<String>,
}

pub(super) fn plan_export_state(
    settings: &Value,
    meta: &MetaMap,
    preferred: Option<&str>,
    existing: &str,
) -> KnResult<ExportPlan> {
    if !settings.is_object() {
        return Err(plan_arg_error());
    }
    let defaults = r::defaults()?;
    let mut cache = None;
    let mut snapshots = Vec::new();
    let mut meta_writes = Vec::new();
    for key in r::SYNC_KEYS {
        let value = settings
            .get(key)
            .cloned()
            .unwrap_or_else(|| defaults[key].clone());
        let digest = r::settings_hash(&value);
        if let Some((at, owner, hash, ancestors)) = meta.get(key) {
            let snap = json!({"key":key,"value":value,"updatedAt":at,
                "deviceId": if owner.is_empty() {
                    lazy_device(&mut cache, preferred, existing)
                } else {
                    owner.clone()
                },
                "valueHash":digest,"ancestors":ancestors});
            if hash != &digest || owner.is_empty() {
                meta_writes.push(snap.clone());
            }
            snapshots.push(snap);
        } else if digest != r::settings_hash(&defaults[key]) {
            let owner = lazy_device(&mut cache, preferred, existing);
            let snap = json!({"key":key,"value":value,"updatedAt":1,"deviceId":owner,
                "valueHash":digest,"ancestors":[]});
            meta_writes.push(snap.clone());
            snapshots.push(snap);
        }
    }
    Ok(ExportPlan {
        snapshots,
        meta_writes,
        device_id_to_persist: pending_device(&cache),
    })
}

pub(super) fn plan_conflicts_state(
    rows: &[(String, String)],
    settings: &Value,
    meta: &MetaMap,
) -> KnResult<Vec<Value>> {
    if !settings.is_object() {
        return Err(plan_arg_error());
    }
    let mut out = Vec::new();
    let whole_key = s::conflict_name(w::GLOBAL_KEY);
    for (row_key, raw) in rows {
        if row_key == &whole_key {
            continue;
        }
        let Ok(group) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        let Some(name) = group.get("key").and_then(Value::as_str) else {
            continue;
        };
        if !r::is_sync_key(name) || !group.get("remote").is_some_and(Value::is_object) {
            continue;
        }
        let local_value = settings.get(name).cloned().unwrap_or(Value::Null);
        let local_hash = r::settings_hash(&local_value);
        let info = meta.get(name);
        let stored_local = group.get("local");
        let updated_at = info.map(|m| m.0).unwrap_or_else(|| {
            stored_local
                .and_then(|l| l.get("updatedAt"))
                .and_then(Value::as_i64)
                .unwrap_or(0)
        });
        let device_id = info
            .map(|m| m.1.clone())
            .filter(|id| !id.is_empty())
            .or_else(|| {
                stored_local
                    .and_then(|l| l.get("deviceId"))
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        let ancestors = match info {
            Some(m) => m.3.clone(),
            None => stored_local.map(s::ancestors_of).unwrap_or_default(),
        };
        let local = json!({"key":name,"value":local_value,"updatedAt":updated_at,
            "deviceId":device_id,"valueHash":local_hash,"ancestors":ancestors});
        if let Ok(list) = sync::present_group(&group, &local) {
            out.extend(list);
        }
    }
    out.extend(w::whole_conflict_entries(rows, settings, meta)?);
    Ok(out)
}

pub(super) struct ResolvePlan {
    pub(super) resolved: Value,
    pub(super) settings: Value,
    pub(super) device_id_to_persist: Option<String>,
    pub(super) weights_meta: Option<Value>,
    pub(super) assert_weights: bool,
    pub(super) meta_writes: Option<Vec<Value>>,
}

fn find_conflict_row<'a>(rows: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let conflict_key = s::conflict_name(name);
    rows.iter()
        .find(|(key, _)| key == &conflict_key)
        .map(|(_, value)| value.as_str())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn plan_resolve_state(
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
        return Err(plan_arg_error());
    }
    if key == w::GLOBAL_KEY || key.starts_with("wholeChoice:") {
        return w::plan_whole_resolve(key, choice, now, preferred, existing, settings, meta, rows);
    }
    let mut name = key.to_owned();
    let mut selection: Option<Value> = None;
    if key.starts_with("settingChoice:") || key.starts_with("deckChoice:") {
        let list = plan_conflicts_state(rows, settings, meta)?;
        let found = list
            .iter()
            .find(|item| item["choiceKey"].as_str() == Some(key))
            .cloned()
            .ok_or_else(|| invalid("设置冲突已变化，请核对新值后再选择。"))?;
        name = found["key"].as_str().unwrap_or("").to_owned();
        selection = Some(found["remote"].clone());
    }
    if choice != "local" && choice != "remote" {
        return Err(invalid("无效的设置冲突选择。"));
    }
    if !r::is_sync_key(&name) {
        return Err(invalid("无效的设置冲突选择。"));
    }
    let stored = find_conflict_row(rows, &name)
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(|group| group.get("remote").is_some_and(Value::is_object))
        .ok_or_else(|| invalid("设置冲突不存在或已解决。"))?;
    let (remote, versions) = b::selected_branch(&stored, selection.as_ref())?;
    let local_value = settings.get(&name).cloned().unwrap_or(Value::Null);
    let local_hash = r::settings_hash(&local_value);
    let info = meta.get(&name);
    let mut cache = None;
    let dev = lazy_device(&mut cache, preferred, existing);
    let stored_local = stored.get("local");
    let updated_at = info.map(|m| m.0).unwrap_or_else(|| {
        stored_local
            .and_then(|l| l.get("updatedAt"))
            .and_then(Value::as_i64)
            .unwrap_or(0)
    });
    let device_id = info
        .map(|m| m.1.clone())
        .filter(|id| !id.is_empty())
        .or_else(|| {
            stored_local
                .and_then(|l| l.get("deviceId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| dev.clone());
    let ancestors = match info {
        Some(m) => m.3.clone(),
        None => stored_local.map(s::ancestors_of).unwrap_or_default(),
    };
    let local = json!({"key":name,"value":local_value,"updatedAt":updated_at,
        "deviceId":device_id,"valueHash":local_hash,"ancestors":ancestors});
    let chosen = if choice == "local" {
        local_value
    } else {
        remote["value"].clone()
    };
    let mut next = settings.clone();
    next[&name] = chosen;
    let mut cleared_weights = false;
    let version = next["fsrsVersion"].as_str().unwrap_or("FSRS-6").to_owned();
    let weights = next["fsrsWeights"].as_array().cloned().unwrap_or_default();
    if !r::is_compatible_fsrs_pair(&version, &weights) {
        if name == "fsrsVersion" {
            next["fsrsWeights"] = json!([]);
            cleared_weights = true;
        } else {
            return Err(invalid(
                "FSRS 参数长度与当前 FSRS 模型不匹配，请先处理 FSRS 模型冲突。",
            ));
        }
    }
    let final_value = next[&name].clone();
    let resolved_at = now
        .max(local["updatedAt"].as_i64().unwrap_or(0).saturating_add(1))
        .max(
            versions
                .iter()
                .map(|item| item["updatedAt"].as_i64().unwrap_or(0).saturating_add(1))
                .max()
                .unwrap_or(0),
        )
        .min(MAX_SAFE_INT);
    let local_id = r::setting_version_id(&local)?;
    let mut ids = Vec::new();
    for ver in &versions {
        ids.push(r::setting_version_id(ver)?);
    }
    let mut all_ancestors = s::merge_ancestors(&[
        std::slice::from_ref(&local_id),
        &ids,
        &s::ancestors_of(&local),
    ]);
    for ver in &versions {
        for id in s::ancestors_of(ver) {
            v::add(&mut all_ancestors, &id);
            if all_ancestors.len() >= s::MAX_SETTINGS_ANCESTORS {
                break;
            }
        }
    }
    let resolved = b::snapshot_for(&name, &final_value, resolved_at, &dev, all_ancestors);
    let mut weights_meta = None;
    if cleared_weights {
        let w_meta = meta.get("fsrsWeights");
        let w_ancestors = w_meta
            .map(|m| {
                let prior_id = r::setting_version_id(&json!({
                    "updatedAt": m.0, "deviceId": m.1, "valueHash": m.2
                }))
                .unwrap_or_default();
                s::merge_ancestors(&[std::slice::from_ref(&prior_id), &m.3])
            })
            .unwrap_or_default();
        let w_at = resolved_at.max(w_meta.map(|m| m.0.saturating_add(1)).unwrap_or(0));
        weights_meta = Some(b::snapshot_for(
            "fsrsWeights",
            &json!([]),
            w_at,
            &dev,
            w_ancestors,
        ));
    }
    Ok(ResolvePlan {
        resolved,
        settings: next,
        device_id_to_persist: pending_device(&cache),
        weights_meta,
        assert_weights: name == "fsrsVersion",
        meta_writes: None,
    })
}

/// 显式请求的整套只读快照。来源是生成整套的设备，逐键作者及祖先保持原样；
/// 无元数据的默认值也参与整套版本，但不捏造逐键版本或写回数据库。
pub(super) fn whole_snapshot(
    settings: &Value,
    meta: &MetaMap,
    source: Option<&str>,
) -> KnResult<Value> {
    let source = source
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 128)
        .ok_or_else(plan_arg_error)?;
    let weights = settings["fsrsWeights"]
        .as_array()
        .ok_or_else(plan_arg_error)?;
    if settings["fsrsVersion"] != "FSRS-6" || !r::is_compatible_fsrs_pair("FSRS-6", weights) {
        return Err(plan_arg_error());
    }
    let mut values = json!({});
    let mut versions = Vec::new();
    for key in r::SYNC_KEYS {
        let value = settings.get(key).ok_or_else(plan_arg_error)?;
        let normalized = r::normalize_incoming(key, value)?;
        let digest = r::settings_hash(&normalized);
        if digest != r::settings_hash(value) {
            return Err(plan_arg_error());
        }
        values[key] = normalized;
        if let Some((at, owner, hash, ancestors)) = meta.get(key) {
            if hash != &digest || *at > MAX_SAFE_INT {
                return Err(plan_arg_error());
            }
            v::version(*at, owner, hash)?;
            versions.push(json!({"key":key,"updatedAt":at,"deviceId":owner,"valueHash":hash,"ancestors":ancestors}));
        }
    }
    let mut snapshot =
        json!({"schema":1,"sourceDeviceId":source,"values":values,"versions":versions});
    snapshot["version"] = json!(r::settings_hash(&snapshot));
    Ok(snapshot)
}

pub(super) fn plan_export(args: &Value) -> KnResult<Value> {
    let settings = args.get("settings").ok_or_else(plan_arg_error)?;
    let meta = parse_meta_arg(args)?;
    let preferred = args
        .get("preferredDeviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let existing = args
        .get("existingDeviceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if args["complete"] == true {
        return whole_snapshot(settings, &meta, preferred);
    }
    let plan = plan_export_state(settings, &meta, preferred, existing)?;
    Ok(
        json!({"snapshots":plan.snapshots,"metaWrites":plan.meta_writes,
        "deviceIdToPersist":plan.device_id_to_persist}),
    )
}

pub(super) fn plan_conflicts(args: &Value) -> KnResult<Value> {
    let settings = args.get("settings").ok_or_else(plan_arg_error)?;
    let meta = parse_meta_arg(args)?;
    let rows = parse_rows_arg(args)?;
    Ok(Value::Array(plan_conflicts_state(&rows, settings, &meta)?))
}

pub(super) fn plan_resolve(args: &Value) -> KnResult<Value> {
    let key = args
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("无效的设置冲突选择。"))?;
    let choice = args
        .get("choice")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("无效的设置冲突选择。"))?;
    let now = args
        .get("now")
        .and_then(Value::as_i64)
        .ok_or_else(plan_arg_error)?;
    let settings = args.get("settings").ok_or_else(plan_arg_error)?;
    let meta = parse_meta_arg(args)?;
    let rows = parse_rows_arg(args)?;
    let preferred = args
        .get("preferredDeviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let existing = args
        .get("existingDeviceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let plan = plan_resolve_state(
        key, choice, now, preferred, existing, settings, &meta, &rows,
    )?;
    Ok(json!({"resolved":plan.resolved,"settings":plan.settings,
        "deviceIdToPersist":plan.device_id_to_persist,"weightsMeta":plan.weights_meta,
        "assertCompatibleWeights":plan.assert_weights,"metaWrites":plan.meta_writes}))
}
