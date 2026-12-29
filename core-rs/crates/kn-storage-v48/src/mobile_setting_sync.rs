//! 全局设置同步入口，与桌面 SettingsRepository / src/settings/sync.ts 行为对等。
//! 仅全局同步键与 settings_meta / settingsSyncConflict:*；仅 FSRS-6。
use crate::connection::{map_sql_err, now_millis};
use crate::mobile_settings::invalid_msg;
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};

#[path = "mobile_setting_sync_apply.rs"]
mod apply;
#[path = "mobile_setting_sync_branch.rs"]
mod branch;
#[path = "mobile_setting_sync_plan.rs"]
mod plan;
#[path = "mobile_setting_sync_rules.rs"]
pub(crate) mod rules;
#[path = "mobile_setting_sync_state.rs"]
pub(crate) mod state;
#[cfg(test)]
#[path = "mobile_setting_sync_tests.rs"]
mod tests;
#[path = "mobile_setting_whole.rs"]
pub(crate) mod whole;

pub(crate) use apply::{export, receive, resolve};
pub use branch::{plan_setting_batch, plan_setting_versions, plan_setting_versions_op};
pub(crate) use rules::{is_sync_key, read_study_settings, setting_version_id, settings_hash};
pub(crate) use state::{begin_error, read_settings_meta};

pub(crate) fn invalid(msg: &str) -> KnError {
    invalid_msg(msg)
}

pub(crate) fn tx_begin(db: &mut Connection) -> KnResult<rusqlite::Transaction<'_>> {
    db.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)
}

pub(crate) fn sync_export(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let source = a.get("deviceId").and_then(Value::as_str);
    if a["complete"] == true {
        let tx = db.transaction().map_err(map_sql_err)?;
        let snapshot = plan::whole_snapshot(
            &rules::read_study_settings(&tx)?,
            &state::read_settings_meta(&tx)?,
            source,
        )?;
        tx.commit().map_err(map_sql_err)?;
        return Ok(snapshot);
    }
    export(db, source)
}

pub fn sync_receive(db: &mut Connection, a: &Value) -> KnResult<Value> {
    if a.get("whole").is_some() {
        return whole::receive_db(db, a);
    }
    let snapshots = a
        .get("snapshots")
        .and_then(Value::as_array)
        .ok_or_else(begin_error)?;
    let peer = a.get("peer").and_then(Value::as_str).unwrap_or("");
    let device = a.get("deviceId").and_then(Value::as_str);
    let now = a
        .get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_millis);
    receive(db, snapshots, peer, device, now)
}

pub fn sync_conflicts(db: &Connection) -> KnResult<Value> {
    let rows = apply::read_conflict_rows(db)?;
    let settings = read_study_settings(db)?;
    let meta = read_settings_meta(db)?;
    Ok(Value::Array(plan::plan_conflicts_state(
        &rows, &settings, &meta,
    )?))
}

pub fn sync_resolve(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let key = a
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("无效的设置冲突选择。"))?;
    let choice = a
        .get("choice")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("无效的设置冲突选择。"))?;
    let device = a
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let now = a
        .get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_millis);
    resolve(db, key, choice, now, device)
}

pub(crate) fn present_group(group: &Value, local: &Value) -> KnResult<Vec<Value>> {
    let name = group["key"]
        .as_str()
        .ok_or_else(|| invalid("设置冲突记录无效"))?;
    let branches = setting_branches(group)?;
    let mut ids: Vec<String> = branches
        .iter()
        .map(|item| setting_version_id(&item["remote"]))
        .collect::<KnResult<_>>()?;
    ids.sort();
    let mut out = Vec::new();
    for item in branches {
        let remote = &item["remote"];
        let peer = item["peer"].as_str().unwrap_or("").to_owned();
        let detected_at = item["detectedAt"].as_i64().unwrap_or(0);
        let choice_key = format!(
            "settingChoice:{}",
            settings_hash(&json!([name, local, remote, ids]))
        );
        out.push(json!({"key":name,"local":local,"remote":remote,"peer":peer,
            "detectedAt":detected_at,"choiceKey":choice_key}));
    }
    Ok(out)
}

pub(crate) fn setting_branches(group: &Value) -> KnResult<Vec<Value>> {
    let mut out = Vec::new();
    if group.get("remote").is_none() {
        return Ok(out);
    }
    if let Some(alt) = group.get("alternatives") {
        if !alt.is_array() {
            return Err(invalid("设置冲突记录无效"));
        }
    }
    for item in std::iter::once(group).chain(group["alternatives"].as_array().into_iter().flatten())
    {
        if !item.is_object() {
            return Err(invalid("设置冲突记录无效"));
        }
        let remote =
            rules::validate_snapshot(&item["remote"]).map_err(|_| invalid("设置冲突记录无效"))?;
        if remote["key"] != group["key"] {
            return Err(invalid("设置冲突记录无效"));
        }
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
        out.push(json!({"remote":remote,"peer":peer,"detectedAt":detected_at}));
    }
    Ok(out)
}
