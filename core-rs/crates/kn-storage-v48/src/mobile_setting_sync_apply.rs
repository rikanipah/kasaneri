//! 全局设置同步核心：导出、接收、冲突列表、冲突裁决的挂载库事务入口。
//! 纯计划函数见 mobile_setting_sync_plan.rs，此处保留 DB 读写与事务边界。
use crate::mobile_setting_sync as sync;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use sync::branch as b;
use sync::plan::{plan_export_state, plan_resolve_state};
use sync::rules as r;
use sync::state as s;

pub(super) use sync::plan::{plan_conflicts, plan_export, plan_resolve};

fn read_device_setting(db: &Connection) -> KnResult<String> {
    Ok(v::setting(db, "settingsLocalDeviceId")?
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default())
}

pub(super) fn read_conflict_rows(db: &Connection) -> KnResult<Vec<(String, String)>> {
    let mut stmt = db
        .prepare(
            "SELECT key,value FROM settings WHERE key GLOB 'settingsSyncConflict:*' ORDER BY key",
        )
        .map_err(crate::connection::map_sql_err)?;
    let mut rows = stmt.query([]).map_err(crate::connection::map_sql_err)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(crate::connection::map_sql_err)? {
        out.push((
            row.get::<_, String>(0)
                .map_err(crate::connection::map_sql_err)?,
            row.get::<_, String>(1)
                .map_err(crate::connection::map_sql_err)?,
        ));
    }
    Ok(out)
}

pub(crate) fn export(db: &mut Connection, preferred: Option<&str>) -> KnResult<Value> {
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let current = r::read_study_settings(&tx)?;
    let meta = s::read_settings_meta(&tx)?;
    let existing = read_device_setting(&tx)?;
    let plan = plan_export_state(&current, &meta, preferred, &existing)?;
    if let Some(id) = &plan.device_id_to_persist {
        v::put_setting(&tx, "settingsLocalDeviceId", &json!(id))?;
    }
    for snap in &plan.meta_writes {
        s::write_settings_meta(
            &tx,
            snap["key"].as_str().unwrap_or(""),
            snap["updatedAt"].as_i64().unwrap_or(1),
            snap["deviceId"].as_str().unwrap_or(""),
            snap["valueHash"].as_str().unwrap_or(""),
            &s::ancestors_of(snap),
        )?;
    }
    tx.commit().map_err(crate::connection::map_sql_err)?;
    Ok(Value::Array(plan.snapshots))
}

pub(crate) fn receive(
    db: &mut Connection,
    incoming: &[Value],
    peer: &str,
    preferred: Option<&str>,
    now: i64,
) -> KnResult<Value> {
    if incoming.len() > r::SYNC_KEYS.len() * 2 {
        return Err(s::begin_error());
    }
    let mut valid_by_key: HashMap<String, Value> = HashMap::new();
    let mut rejected = 0usize;
    for item in incoming {
        if item
            .get("key")
            .and_then(Value::as_str)
            .is_some_and(r::is_retired)
        {
            continue;
        }
        match r::validate_snapshot(item) {
            Ok(snap) => {
                let key = snap["key"].as_str().unwrap_or("").to_owned();
                let prev = valid_by_key.get(&key);
                if prev.is_none_or(|p| r::should_take_remote(p, &snap)) {
                    valid_by_key.insert(key, snap);
                }
            }
            Err(_) => rejected += 1,
        }
    }
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let current = r::read_study_settings(&tx)?;
    let meta = s::read_settings_meta(&tx)?;
    let dev = s::local_settings_device_id(&tx, preferred)?;

    let mut fast_forward: HashMap<String, Value> = HashMap::new();
    let mut meta_only: HashMap<String, Value> = HashMap::new();
    let mut clear_conflicts: HashSet<String> = HashSet::new();
    let mut new_conflicts: HashMap<String, Value> = HashMap::new();
    let mut skipped = 0usize;
    let mut baseline_to_persist: Vec<Value> = Vec::new();

    let defaults = r::defaults()?;
    for remote in valid_by_key.values() {
        let key = remote["key"].as_str().unwrap_or("");
        if !r::is_sync_key(key) {
            continue;
        }
        let local_value = &current[key];
        let prior = sync::setting_branches(&s::read_conflict(&tx, key)?.unwrap_or(json!({})))?
            .into_iter()
            .filter(|b| b["remote"].is_object())
            .collect::<Vec<_>>();
        let local = b::meta_only_snapshot(key, local_value, meta.get(key), &dev);
        let plan = b::plan_incoming(
            &prior,
            &local,
            remote,
            peer,
            now,
            !meta.contains_key(key),
            &defaults,
        )?;
        if let Some(baseline) = plan.baseline {
            baseline_to_persist.push(baseline);
        }
        match plan.decision {
            b::Decision::Skip => skipped += 1,
            b::Decision::Identical => {
                clear_conflicts.insert(key.to_owned());
                skipped += 1;
            }
            b::Decision::FastForward => {
                fast_forward.insert(key.to_owned(), remote.clone());
                clear_conflicts.insert(key.to_owned());
            }
            b::Decision::Meta {
                snapshot,
                remaining,
            } => {
                skipped += 1;
                meta_only.insert(key.to_owned(), snapshot);
                if let Some(group) = remaining {
                    s::put_conflict(&tx, key, &group)?;
                } else {
                    clear_conflicts.insert(key.to_owned());
                }
            }
            b::Decision::Conflict { group } => {
                new_conflicts.insert(key.to_owned(), group);
            }
        }
    }

    let mut candidate = current.clone();
    for (key, snap) in &fast_forward {
        candidate[key] = snap["value"].clone();
    }
    let version = candidate["fsrsVersion"]
        .as_str()
        .unwrap_or("FSRS-6")
        .to_owned();
    let weights = candidate["fsrsWeights"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if !r::is_compatible_fsrs_pair(&version, &weights) {
        let hv = fast_forward.contains_key("fsrsVersion");
        let hw = fast_forward.contains_key("fsrsWeights");
        if hv && hw {
            fast_forward.remove("fsrsVersion");
            fast_forward.remove("fsrsWeights");
            rejected += 2;
        } else {
            for key in ["fsrsVersion", "fsrsWeights"] {
                if let Some(remote) = fast_forward.remove(key) {
                    clear_conflicts.remove(key);
                    let local_value = &current[key];
                    let _local_hash = r::settings_hash(local_value);
                    let local = b::meta_only_snapshot(key, local_value, meta.get(key), &dev);
                    new_conflicts.insert(
                        key.to_owned(),
                        json!({"key":key,"local":local,
                        "remote":remote,"peer":peer,"detectedAt":now}),
                    );
                }
            }
        }
    }

    let mut final_raw = current.clone();
    for (key, snap) in &fast_forward {
        final_raw[key] = snap["value"].clone();
    }
    let validated = normalize_full(&final_raw)?;

    for snap in &baseline_to_persist {
        s::write_settings_meta(
            &tx,
            snap["key"].as_str().unwrap_or(""),
            snap["updatedAt"].as_i64().unwrap_or(1),
            snap["deviceId"].as_str().unwrap_or(""),
            snap["valueHash"].as_str().unwrap_or(""),
            &s::ancestors_of(snap),
        )?;
    }
    let mut applied = Vec::new();
    if !fast_forward.is_empty() {
        s::write_study_settings(&tx, &validated)?;
        if fast_forward.contains_key("fsrsVersion") {
            s::assert_compatible_weights(&tx, &validated)?;
        }
        for (key, snap) in &fast_forward {
            s::write_settings_meta(
                &tx,
                key,
                snap["updatedAt"].as_i64().unwrap_or(1),
                snap["deviceId"].as_str().unwrap_or(""),
                snap["valueHash"].as_str().unwrap_or(""),
                &s::ancestors_of(snap),
            )?;
            applied.push(key.clone());
        }
    }
    for snap in meta_only.values() {
        s::write_settings_meta(
            &tx,
            snap["key"].as_str().unwrap_or(""),
            snap["updatedAt"].as_i64().unwrap_or(1),
            snap["deviceId"].as_str().unwrap_or(""),
            snap["valueHash"].as_str().unwrap_or(""),
            &s::ancestors_of(snap),
        )?;
    }
    for key in clear_conflicts {
        s::delete_conflict(&tx, &key)?;
    }
    let mut conflicts = Vec::new();
    for (key, group) in new_conflicts {
        s::put_conflict(&tx, &key, &group)?;
        conflicts.extend(sync::present_group(&group, &group["local"])?);
    }
    tx.commit().map_err(crate::connection::map_sql_err)?;
    Ok(json!({"applied":applied,"conflicts":conflicts,
        "skipped":skipped,"rejected":rejected}))
}

fn normalize_full(raw: &Value) -> KnResult<Value> {
    let mut out = r::defaults()?;
    if let (Some(dst), Some(src)) = (out.as_object_mut(), raw.as_object()) {
        for (k, val) in src {
            dst.insert(k.clone(), val.clone());
        }
    }
    Ok(out)
}

pub(crate) fn resolve(
    db: &mut Connection,
    key: &str,
    choice: &str,
    now: i64,
    preferred: Option<&str>,
) -> KnResult<Value> {
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let current = r::read_study_settings(&tx)?;
    let meta = s::read_settings_meta(&tx)?;
    let existing = read_device_setting(&tx)?;
    let rows = read_conflict_rows(&tx)?;
    let plan = plan_resolve_state(
        key, choice, now, preferred, &existing, &current, &meta, &rows,
    )?;
    if let Some(id) = &plan.device_id_to_persist {
        v::put_setting(&tx, "settingsLocalDeviceId", &json!(id))?;
    }
    s::write_study_settings(&tx, &plan.settings)?;
    if plan.assert_weights {
        s::assert_compatible_weights(&tx, &plan.settings)?;
    }
    let name = plan.resolved["key"].as_str().unwrap_or("");
    if let Some(writes) = &plan.meta_writes {
        for snap in writes {
            s::write_settings_meta(
                &tx,
                snap["key"].as_str().unwrap_or(""),
                snap["updatedAt"].as_i64().unwrap_or(0),
                snap["deviceId"].as_str().unwrap_or(""),
                snap["valueHash"].as_str().unwrap_or(""),
                &s::ancestors_of(snap),
            )?;
        }
    } else {
        s::write_settings_meta(
            &tx,
            name,
            plan.resolved["updatedAt"].as_i64().unwrap_or(0),
            plan.resolved["deviceId"].as_str().unwrap_or(""),
            plan.resolved["valueHash"].as_str().unwrap_or(""),
            &s::ancestors_of(&plan.resolved),
        )?;
    }
    s::delete_conflict(&tx, name)?;
    if let Some(weights) = &plan.weights_meta {
        s::write_settings_meta(
            &tx,
            "fsrsWeights",
            weights["updatedAt"].as_i64().unwrap_or(0),
            weights["deviceId"].as_str().unwrap_or(""),
            weights["valueHash"].as_str().unwrap_or(""),
            &s::ancestors_of(weights),
        )?;
    }
    tx.commit().map_err(crate::connection::map_sql_err)?;
    Ok(plan.resolved)
}
