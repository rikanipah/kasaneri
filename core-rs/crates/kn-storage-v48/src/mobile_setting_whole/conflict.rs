//! 整套设置冲突组：分支归并、展示、本地继续编辑收敛与冲突列表条目。
use super::common::{arg_error, invalid, present_snapshot, version_map};
use super::validate::{validate_whole, whole_snapshot_lenient};
use super::GLOBAL_KEY;
use crate::mobile_setting_sync::plan::{parse_meta_arg, MetaMap};
use crate::mobile_setting_sync::rules as r;
use crate::mobile_setting_sync::state as s;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use serde_json::{json, Value};

pub(crate) fn whole_values_equal(a: &Value, b: &Value) -> bool {
    r::settings_hash(&a["values"]) == r::settings_hash(&b["values"])
}

/// 整套覆盖判定：a 的每个键或与 b 同值，或版本链包含 b 的对应版本。
pub(crate) fn whole_covers(a: &Value, b: &Value) -> bool {
    let Some(a_values) = a["values"].as_object() else {
        return false;
    };
    let Some(b_values) = b["values"].as_object() else {
        return false;
    };
    let a_versions = version_map(a);
    let b_versions = version_map(b);
    for key in r::SYNC_KEYS {
        if r::settings_hash(&a_values[key]) == r::settings_hash(&b_values[key]) {
            continue;
        }
        let Some(av) = a_versions.get(key) else {
            return false;
        };
        let Some(bid) = super::common::branch_version_id(b, key, b_versions.get(key)) else {
            return false;
        };
        if !s::ancestors_of(av).iter().any(|id| id == &bid) {
            return false;
        }
    }
    true
}

type Branch = (Value, String, i64);

pub(crate) fn branches_from_group(group: &Value) -> KnResult<Vec<Branch>> {
    let mut out = Vec::new();
    if group.get("remote").is_none() {
        return Ok(out);
    }
    if group.get("alternatives").is_some_and(|alt| !alt.is_array()) {
        return Err(invalid("设置冲突记录无效"));
    }
    for item in std::iter::once(group).chain(group["alternatives"].as_array().into_iter().flatten())
    {
        let Ok(remote) = validate_whole(&item["remote"]) else {
            continue;
        };
        let peer = item["peer"].as_str().unwrap_or("").to_owned();
        let detected_at = item["detectedAt"]
            .as_i64()
            .or_else(|| {
                item["detectedAt"]
                    .as_f64()
                    .filter(|x| x.is_finite())
                    .map(|x| x.trunc() as i64)
            })
            .unwrap_or(0);
        out.push((remote, peer, detected_at));
    }
    Ok(out)
}

pub(crate) fn present_branches(group: &Value, local: &Value) -> KnResult<Vec<(Value, Value)>> {
    let branches = branches_from_group(group)?;
    let kept: Vec<Branch> = branches
        .into_iter()
        .filter(|(remote, _, _)| !whole_values_equal(local, remote))
        .collect();
    if kept.is_empty() {
        return Ok(Vec::new());
    }
    let mut ids: Vec<String> = kept
        .iter()
        .filter_map(|(remote, _, _)| remote["version"].as_str().map(str::to_owned))
        .collect();
    ids.sort();
    let local_present = present_snapshot(local);
    let mut out = Vec::with_capacity(kept.len());
    for (remote, peer, detected_at) in kept {
        let remote_present = present_snapshot(&remote);
        let choice_key = format!(
            "wholeChoice:{}",
            r::settings_hash(&json!([
                GLOBAL_KEY,
                local_present.clone(),
                remote_present.clone(),
                ids
            ]))
        );
        out.push((
            json!({
                "key": GLOBAL_KEY,
                "choiceKey": choice_key,
                "local": local_present.clone(),
                "remote": remote_present,
                "peer": peer,
                "detectedAt": detected_at,
            }),
            remote,
        ));
    }
    Ok(out)
}

pub(crate) fn merge_whole_conflict(
    prior: Option<&Value>,
    local: &Value,
    remote: &Value,
    peer: &str,
    now: i64,
) -> KnResult<(Option<Value>, bool)> {
    let prior_group = prior.filter(|group| {
        group["key"].as_str() == Some(GLOBAL_KEY)
            && group.get("remote").is_some_and(Value::is_object)
    });
    let branches = match prior_group {
        Some(group) => branches_from_group(group)?,
        None => Vec::new(),
    };
    let remote_version = remote["version"].as_str().unwrap_or("");
    if let Some(group) = prior_group {
        if branches
            .iter()
            .any(|(item, _, _)| item["version"].as_str() == Some(remote_version))
        {
            return Ok((Some(group.clone()), false));
        }
        if branches
            .iter()
            .any(|(item, _, _)| whole_covers(item, remote))
        {
            return Ok((Some(group.clone()), false));
        }
    }
    let alternatives: Vec<Value> = branches
        .into_iter()
        .filter(|(item, _, _)| !whole_covers(remote, item))
        .take(s::MAX_SETTINGS_ANCESTORS - 1)
        .map(|(item, item_peer, detected_at)| {
            json!({"remote": item, "peer": item_peer, "detectedAt": detected_at})
        })
        .collect();
    let mut group = json!({
        "key": GLOBAL_KEY,
        "local": local,
        "remote": remote,
        "peer": peer,
        "detectedAt": now,
    });
    if !alternatives.is_empty() {
        group["alternatives"] = Value::Array(alternatives);
    }
    Ok((Some(group), true))
}

pub(crate) fn reconcile_group(group: &Value, local: &Value) -> KnResult<Option<Value>> {
    let branches = branches_from_group(group)?;
    let kept: Vec<Branch> = branches
        .into_iter()
        .filter(|(remote, _, _)| !whole_values_equal(local, remote) && !whole_covers(local, remote))
        .collect();
    let mut iter = kept.into_iter();
    let Some((remote, peer, detected_at)) = iter.next() else {
        return Ok(None);
    };
    let alternatives: Vec<Value> = iter
        .map(|(item, item_peer, item_at)| {
            json!({"remote": item, "peer": item_peer, "detectedAt": item_at})
        })
        .collect();
    let mut next = json!({
        "key": GLOBAL_KEY,
        "local": local,
        "remote": remote,
        "peer": peer,
        "detectedAt": detected_at,
    });
    if !alternatives.is_empty() {
        next["alternatives"] = Value::Array(alternatives);
    }
    Ok(Some(next))
}

/// 冲突列表中的整套设置条目；无有效分支时返回空。
pub(crate) fn whole_conflict_entries(
    rows: &[(String, String)],
    settings: &Value,
    meta: &MetaMap,
) -> KnResult<Vec<Value>> {
    let conflict_key = s::conflict_name(GLOBAL_KEY);
    let Some(raw) = rows
        .iter()
        .find(|(key, _)| key == &conflict_key)
        .map(|(_, value)| value.as_str())
    else {
        return Ok(Vec::new());
    };
    let Ok(group) = serde_json::from_str::<Value>(raw) else {
        return Ok(Vec::new());
    };
    if group["key"].as_str() != Some(GLOBAL_KEY)
        || !group.get("remote").is_some_and(Value::is_object)
    {
        return Ok(Vec::new());
    }
    let source = group["local"]["sourceDeviceId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or("local");
    let local = whole_snapshot_lenient(settings, meta, source)?;
    Ok(present_branches(&group, &local)?
        .into_iter()
        .map(|(item, _)| item)
        .collect())
}

/// 桌面记录本地修改后，同步更新整套冲突组中的本机版本并移除已对齐分支。
pub(crate) fn plan_reconcile(args: &Value) -> KnResult<Value> {
    let payload = args.get("wholeReconcile").ok_or_else(arg_error)?;
    let group = payload.get("group").ok_or_else(arg_error)?;
    if !group.is_object() {
        return Ok(json!({"group": null}));
    }
    let settings = payload.get("settings").ok_or_else(arg_error)?;
    if !settings.is_object() {
        return Err(arg_error());
    }
    let meta = parse_meta_arg(payload)?;
    let source = group["local"]["sourceDeviceId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or("local");
    let local = whole_snapshot_lenient(settings, &meta, source)?;
    let next = reconcile_group(group, &local)?;
    Ok(json!({"group": next}))
}

/// 挂载库记录本地修改后调用：按最新设置与元数据收敛整套冲突。
pub(crate) fn reconcile_record(db: &rusqlite::Connection, settings: &Value) -> KnResult<()> {
    let conflict_key = s::conflict_name(GLOBAL_KEY);
    let Some(group) = v::setting(db, &conflict_key)? else {
        return Ok(());
    };
    if group["key"].as_str() != Some(GLOBAL_KEY) {
        return Ok(());
    }
    let meta = s::read_settings_meta(db)?;
    let source = group["local"]["sourceDeviceId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or("local");
    let local = whole_snapshot_lenient(settings, &meta, source)?;
    match reconcile_group(&group, &local)? {
        Some(next) => s::put_conflict(db, GLOBAL_KEY, &next),
        None => s::delete_conflict(db, GLOBAL_KEY),
    }
}
