//! 整套快照接收计划与挂载库事务落盘。
use super::common::{arg_error, version_map};
use super::conflict::{merge_whole_conflict, present_branches, reconcile_group};
use super::validate::{validate_whole, whole_snapshot_lenient};
use super::GLOBAL_KEY;
use crate::mobile_setting_sync::branch as b;
use crate::mobile_setting_sync::branch::Decision;
use crate::mobile_setting_sync::plan::{parse_meta_arg, resolve_device_id, MetaMap};
use crate::mobile_setting_sync::rules as r;
use crate::mobile_setting_sync::state as s;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use serde_json::{json, Value};

pub(crate) fn meta_from_json(meta: &MetaMap) -> Vec<Value> {
    meta.iter()
        .map(|(key, (at, owner, hash, ancestors))| {
            json!({
                "key": key,
                "updatedAt": at,
                "deviceId": owner,
                "valueHash": hash,
                "ancestors": ancestors,
            })
        })
        .collect()
}

pub(crate) fn apply_meta_writes(meta: &MetaMap, writes: &[Value]) -> MetaMap {
    let mut next = meta.clone();
    for snap in writes {
        let Some(key) = snap["key"].as_str() else {
            continue;
        };
        if !r::is_sync_key(key) {
            continue;
        }
        next.insert(
            key.to_owned(),
            (
                snap["updatedAt"].as_i64().unwrap_or(1),
                snap["deviceId"].as_str().unwrap_or("").to_owned(),
                snap["valueHash"].as_str().unwrap_or("").to_owned(),
                s::ancestors_of(snap),
            ),
        );
    }
    next
}

pub(crate) fn rejected_plan() -> Value {
    json!({
        "action": "reject",
        "rejected": 1,
        "applied": [],
        "conflicts": [],
        "skipped": 0,
        "metaWrites": [],
        "deviceIdToPersist": null,
        "assertCompatibleWeights": false,
        "conflictAction": "none",
    })
}

/// 整套快照接收计划：整套应用、整套冲突或跳过；失败不写。
pub(crate) fn plan_whole_receive(args: &Value) -> KnResult<Value> {
    let settings = args.get("settings").ok_or_else(arg_error)?;
    if !settings.is_object() {
        return Err(arg_error());
    }
    let meta = parse_meta_arg(args)?;
    let preferred = args
        .get("preferredDeviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let existing = args
        .get("existingDeviceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let peer = args.get("peer").and_then(Value::as_str).unwrap_or("");
    let now = args
        .get("now")
        .and_then(Value::as_i64)
        .ok_or_else(arg_error)?;
    let prior = args.get("wholeConflict").filter(|v| v.is_object());
    let raw = args.get("whole").ok_or_else(arg_error)?;
    let remote = match validate_whole(raw) {
        Ok(remote) => remote,
        Err(_) => return Ok(rejected_plan()),
    };
    let defaults = r::defaults()?;
    let (dev, persist) = resolve_device_id(preferred, existing);
    let remote_versions = version_map(&remote);
    // 0=同值元数据合并，1=对端领先（仅整套应用时写入），2=冲突基线（仅冲突时写入）。
    let mut writes: Vec<(u8, Value)> = Vec::new();
    let mut applied: Vec<String> = Vec::new();
    let mut any_remote_ahead = false;
    let mut any_local_ahead = false;
    let mut any_conflict = false;
    for key in r::SYNC_KEYS {
        let local_val = settings
            .get(key)
            .cloned()
            .unwrap_or_else(|| defaults[key].clone());
        let local_hash = r::settings_hash(&local_val);
        let remote_val = remote["values"][key].clone();
        let remote_hash = r::settings_hash(&remote_val);
        let local_has_meta = meta.contains_key(key);
        let local_snap = b::meta_only_snapshot(key, &local_val, meta.get(key), &dev);
        let remote_snap = remote_versions.get(key).map(|entry| {
            b::snapshot_for(
                key,
                &remote_val,
                entry["updatedAt"].as_i64().unwrap_or(1),
                entry["deviceId"].as_str().unwrap_or(""),
                s::ancestors_of(entry),
            )
        });
        if local_hash == remote_hash {
            if let Some(rs) = &remote_snap {
                match b::decide(&[], &local_snap, rs, peer, now)? {
                    Decision::FastForward => writes.push((0, rs.clone())),
                    Decision::Meta { snapshot, .. } => writes.push((0, snapshot)),
                    _ => {}
                }
            }
            continue;
        }
        let local_default = local_hash == r::settings_hash(&defaults[key]);
        let remote_default = remote_hash == r::settings_hash(&defaults[key]);
        let status = match (local_has_meta, &remote_snap) {
            (true, Some(rs)) => match b::decide(&[], &local_snap, rs, peer, now)? {
                Decision::FastForward => 1u8,
                Decision::Skip => 2u8,
                Decision::Conflict { .. } => 3u8,
                Decision::Identical | Decision::Meta { .. } => 3u8,
            },
            (true, None) => {
                if remote_default {
                    2u8
                } else {
                    3u8
                }
            }
            (false, Some(_)) => {
                if local_default {
                    1u8
                } else {
                    3u8
                }
            }
            (false, None) => {
                if local_default {
                    1u8
                } else if remote_default {
                    2u8
                } else {
                    3u8
                }
            }
        };
        match status {
            1 => {
                any_remote_ahead = true;
                applied.push(key.to_owned());
                if let Some(rs) = &remote_snap {
                    writes.push((1, rs.clone()));
                } else {
                    let owner = remote["sourceDeviceId"].as_str().unwrap_or(&dev);
                    writes.push((1, b::snapshot_for(key, &remote_val, 1, owner, Vec::new())));
                }
            }
            2 => any_local_ahead = true,
            _ => {
                any_conflict = true;
                if !local_has_meta {
                    writes.push((2, local_snap.clone()));
                }
            }
        }
    }
    let conflict_meta_writes: Vec<Value> = writes
        .iter()
        .filter(|(kind, _)| *kind != 1)
        .map(|(_, snap)| snap.clone())
        .collect();
    let apply_meta_writes_all: Vec<Value> = writes
        .iter()
        .filter(|(kind, _)| *kind != 2)
        .map(|(_, snap)| snap.clone())
        .collect();
    let meta_after = apply_meta_writes(&meta, &conflict_meta_writes);
    let local_source = if dev.is_empty() { "local" } else { &dev };
    let local_snapshot = whole_snapshot_lenient(settings, &meta_after, local_source)?;
    if any_conflict || (any_remote_ahead && any_local_ahead) {
        let (group, changed) = merge_whole_conflict(prior, &local_snapshot, &remote, peer, now)?;
        if !changed {
            return Ok(json!({
                "action": "skip",
                "rejected": 0,
                "applied": [],
                "conflicts": [],
                "skipped": 1,
                "metaWrites": [],
                "deviceIdToPersist": persist.then(|| dev.clone()),
                "assertCompatibleWeights": false,
                "conflictAction": "none",
            }));
        }
        let group = group.ok_or_else(arg_error)?;
        let conflicts: Vec<Value> = present_branches(&group, &local_snapshot)?
            .into_iter()
            .map(|(item, _)| item)
            .collect();
        return Ok(json!({
            "action": "conflict",
            "rejected": 0,
            "applied": [],
            "conflicts": conflicts,
            "skipped": 0,
            "metaWrites": conflict_meta_writes,
            "deviceIdToPersist": persist.then(|| dev.clone()),
            "assertCompatibleWeights": false,
            "conflictAction": "write",
            "conflictGroup": group,
        }));
    }
    if any_remote_ahead {
        let mut next = settings.clone();
        if let Some(obj) = next.as_object_mut() {
            for key in r::SYNC_KEYS {
                obj.insert(key.to_owned(), remote["values"][key].clone());
            }
        }
        let weights_changed = r::settings_hash(&settings["fsrsWeights"])
            != r::settings_hash(&remote["values"]["fsrsWeights"]);
        let version_changed = settings["fsrsVersion"] != remote["values"]["fsrsVersion"];
        return Ok(json!({
            "action": "apply",
            "rejected": 0,
            "applied": applied,
            "conflicts": [],
            "skipped": 0,
            "settings": next,
            "metaWrites": apply_meta_writes_all,
            "deviceIdToPersist": persist.then(|| dev.clone()),
            "assertCompatibleWeights": weights_changed || version_changed,
            "conflictAction": "delete",
        }));
    }
    let mut conflict_action = "none";
    let mut conflict_group: Option<Value> = None;
    if let Some(group) = prior.filter(|group| group["key"].as_str() == Some(GLOBAL_KEY)) {
        match reconcile_group(group, &local_snapshot)? {
            Some(next) => {
                conflict_action = "write";
                conflict_group = Some(next);
            }
            None => conflict_action = "delete",
        }
    }
    let mut plan = json!({
        "action": "noop",
        "rejected": 0,
        "applied": [],
        "conflicts": [],
        "skipped": 1,
        "metaWrites": conflict_meta_writes,
        "deviceIdToPersist": persist.then(|| dev.clone()),
        "assertCompatibleWeights": false,
        "conflictAction": conflict_action,
    });
    if let Some(group) = conflict_group {
        plan["conflictGroup"] = group;
    }
    Ok(plan)
}

pub(crate) fn apply_plan_to_tx(tx: &rusqlite::Connection, plan: &Value) -> KnResult<()> {
    if let Some(id) = plan["deviceIdToPersist"].as_str() {
        v::put_setting(tx, "settingsLocalDeviceId", &json!(id))?;
    }
    if plan["action"] == "apply" {
        s::write_study_settings(tx, &plan["settings"])?;
        if plan["assertCompatibleWeights"] == true {
            s::assert_compatible_weights(tx, &plan["settings"])?;
        }
    }
    for snap in plan["metaWrites"].as_array().into_iter().flatten() {
        s::write_settings_meta(
            tx,
            snap["key"].as_str().unwrap_or(""),
            snap["updatedAt"].as_i64().unwrap_or(1),
            snap["deviceId"].as_str().unwrap_or(""),
            snap["valueHash"].as_str().unwrap_or(""),
            &s::ancestors_of(snap),
        )?;
    }
    match plan["conflictAction"].as_str() {
        Some("write") => {
            if let Some(group) = plan.get("conflictGroup").filter(|v| v.is_object()) {
                s::put_conflict(tx, GLOBAL_KEY, group)?;
            }
        }
        Some("delete") => s::delete_conflict(tx, GLOBAL_KEY)?,
        _ => {}
    }
    Ok(())
}

/// 挂载库整套快照接收入口，复用桌面同一计划与事务落盘。
pub(crate) fn receive_db(db: &mut rusqlite::Connection, a: &Value) -> KnResult<Value> {
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let settings = r::read_study_settings(&tx)?;
    let meta = s::read_settings_meta(&tx)?;
    let existing = v::setting(&tx, "settingsLocalDeviceId")?
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default();
    let conflict = v::setting(&tx, &s::conflict_name(GLOBAL_KEY))?;
    let now = a
        .get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(crate::connection::now_millis);
    let args = json!({
        "whole": a.get("whole").cloned().unwrap_or(Value::Null),
        "peer": a.get("peer").cloned().unwrap_or(json!("")),
        "now": now,
        "preferredDeviceId": a.get("deviceId").and_then(Value::as_str).filter(|id| !id.is_empty()),
        "existingDeviceId": existing,
        "settings": settings,
        "meta": meta_from_json(&meta),
        "wholeConflict": conflict,
    });
    let plan = plan_whole_receive(&args)?;
    apply_plan_to_tx(&tx, &plan)?;
    tx.commit().map_err(crate::connection::map_sql_err)?;
    Ok(json!({
        "applied": plan["applied"],
        "conflicts": plan["conflicts"],
        "skipped": plan["skipped"],
        "rejected": plan["rejected"],
    }))
}
