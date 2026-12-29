//! 与桌面 recordSyncedSettingChanges 使用同一字段范围及版本格式。仅由保存事务调用。
use super::{invalid, map_sql_err};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(test)]
#[path = "mobile_setting_versions_tests.rs"]
mod tests;

fn corrupt() -> KnError {
    invalid("设置同步版本数据无效，原设置已保留。")
}
pub(crate) fn setting(db: &Connection, key: &str) -> KnResult<Option<Value>> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?", [key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    raw.map(|s| serde_json::from_str(&s).map_err(|_| corrupt()))
        .transpose()
}
fn one(n: rusqlite::Result<usize>) -> KnResult<()> {
    if n.map_err(map_sql_err)? != 1 {
        return Err(corrupt());
    }
    Ok(())
}
fn put(db: &Connection, key: &str, v: &Value) -> KnResult<()> {
    one(db.execute(
        "INSERT INTO settings VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, v.to_string()],
    ))
}
fn device(db: &Connection) -> KnResult<String> {
    if let Some(v) = setting(db, "settingsLocalDeviceId")? {
        if let Some(id) = v.as_str().map(str::trim).filter(|v| !v.is_empty()) {
            return Ok(id.to_owned());
        }
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    put(db, "settingsLocalDeviceId", &json!(id))?;
    Ok(id)
}
// JS JSON.stringify 对整数型浮点数省略 .0；稍后规则按 threshold、action 的规范化顺序输出。
pub(crate) fn encode(v: &Value) -> String {
    match v {
        Value::Number(n) if n.is_f64() => {
            let x = n.as_f64().unwrap_or_default();
            if x == 0.0 {
                return "0".into();
            }
            if (1e-6..1e21).contains(&x.abs()) {
                x.to_string()
            } else {
                let text = format!("{x:e}");
                if x.abs() >= 1e21 {
                    text.replace('e', "e+")
                } else {
                    text
                }
            }
        }
        Value::Array(a) => format!("[{}]", a.iter().map(encode).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            if map.get("threshold").is_some_and(Value::is_number)
                && map.get("action").is_some_and(Value::is_string)
            {
                keys.sort_by_key(|key| key.as_str() != "threshold");
            }
            format!(
                "{{{}}}",
                keys.into_iter()
                    .map(|k| format!("{}:{}", json!(k), encode(&map[k])))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        _ => v.to_string(),
    }
}
pub(crate) fn hash(v: &Value) -> String {
    format!("{:x}", Sha256::digest(encode(v).as_bytes()))
}
pub(crate) fn version(at: i64, dev: &str, digest: &str) -> KnResult<String> {
    if at < 0
        || dev.is_empty()
        || dev.encode_utf16().count() > 128
        || digest.len() != 64
        || !digest.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(corrupt());
    }
    Ok(format!("{at}:{dev}:{}", &digest[..16]))
}
pub(crate) fn add(out: &mut Vec<String>, id: &str) {
    if out.len() < 32
        && !id.is_empty()
        && id.encode_utf16().count() <= 200
        && !out.iter().any(|s| s == id)
    {
        out.push(id.into())
    }
}
pub(crate) fn merge_ancestors(out: &mut Vec<String>, values: &Value) {
    for s in values
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        add(out, s)
    }
}
fn resolve(
    db: &Connection,
    key: &str,
    local: &mut Value,
    parents: &mut Vec<String>,
) -> KnResult<()> {
    let name = format!("settingsSyncConflict:{key}");
    let Some(group) = setting(db, &name)? else {
        return Ok(());
    };
    if group["key"] != key {
        return Err(corrupt());
    }
    let mut branches = vec![];
    let mut merged = vec![];
    if group.get("alternatives").is_some_and(|v| !v.is_array()) {
        return Err(corrupt());
    }
    for item in
        std::iter::once(&group).chain(group["alternatives"].as_array().into_iter().flatten())
    {
        let remote = &item["remote"];
        if remote.get("ancestors").is_some_and(|a| {
            !a.as_array().is_some_and(|ids| {
                ids.len() <= 32
                    && ids.iter().all(|id| {
                        id.as_str()
                            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 200)
                    })
            })
        }) || !remote["updatedAt"]
            .as_i64()
            .is_some_and(|t| (0..=9_007_199_254_740_991).contains(&t))
            || remote["key"] != key
            || remote.get("value").is_none()
            || remote["valueHash"] != hash(&remote["value"])
        {
            return Err(corrupt());
        }
        let id = version(
            remote["updatedAt"].as_i64().ok_or_else(corrupt)?,
            remote["deviceId"].as_str().ok_or_else(corrupt)?,
            remote["valueHash"].as_str().ok_or_else(corrupt)?,
        )?;
        if remote["valueHash"] == local["valueHash"] {
            add(&mut merged, &id);
        }
        branches.push((id, item));
    }
    for id in parents.iter() {
        add(&mut merged, id)
    }
    for (_, item) in &branches {
        if item["remote"]["valueHash"] == local["valueHash"] {
            merge_ancestors(&mut merged, &item["remote"]["ancestors"]);
        }
    }
    *parents = merged;
    let mut kept=branches.into_iter().filter(|(id,item)|item["remote"]["valueHash"]!=local["valueHash"]&&!parents.contains(id)).map(|(_,item)|json!({"remote":item["remote"],"peer":item["peer"],"detectedAt":item["detectedAt"]}));
    let Some(mut next) = kept.next() else {
        return one(db.execute("DELETE FROM settings WHERE key=?", [name]));
    };
    let rest = kept.collect::<Vec<_>>();
    local["ancestors"] = json!(parents);
    next["key"] = json!(key);
    next["local"] = local.clone();
    if !rest.is_empty() {
        next["alternatives"] = Value::Array(rest);
    }
    put(db, &name, &next)
}

pub(crate) fn normalized(key: &str, v: &Value, default: &Value) -> Value {
    match key {
        "readingLaterDays" if v.as_f64() == Some(0.0) => json!(1),
        "defaultTodoEnabled" | "defaultReviewEnabled" | "defaultSystemEnabled" => json!(true),
        "easyDays" | "readingEasyDays" => match v.as_array() {
            Some(days) if days.len() == 7 => Value::Array(
                days.iter()
                    .map(|d| json!(d.as_f64().unwrap_or(1.0).clamp(0.0001, 1.0)))
                    .collect(),
            ),
            _ => default.clone(),
        },
        "ignoreRevlogsBefore" => json!(v
            .as_str()
            .map(str::trim)
            .filter(|d| kn_domain::study_day::valid_study_date(d))
            .unwrap_or_default()),
        _ => v.clone(),
    }
}

pub(crate) fn put_setting(db: &Connection, key: &str, v: &Value) -> KnResult<()> {
    put(db, key, v)
}
pub(crate) fn write_settings_meta(
    db: &Connection,
    key: &str,
    updated_at: i64,
    device_id: &str,
    value_hash: &str,
    ancestors: &[String],
) -> KnResult<()> {
    let mut clean = Vec::new();
    for id in ancestors {
        add(&mut clean, id);
    }
    one(db.execute(
        "INSERT INTO settings_meta(key,updated_at,device_id,value_hash,ancestors) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at,device_id=excluded.device_id,value_hash=excluded.value_hash,ancestors=excluded.ancestors",
        params![key, updated_at, device_id, value_hash, json!(clean).to_string()],
    ))
}
pub(super) fn record(db: &Connection, next: &Value, now: i64) -> KnResult<()> {
    let prev = setting(db, "studySettings")?.unwrap_or_else(|| json!({}));
    let defaults: Value =
        serde_json::from_str(include_str!("synced_defaults.json")).map_err(|_| corrupt())?;
    let mut dev = None;
    for (key, default) in defaults.as_object().ok_or_else(corrupt)? {
        let old = &normalized(key, prev.get(key).unwrap_or(default), default);
        let value = &normalized(key, next.get(key).unwrap_or(default), default);
        if old == value {
            continue;
        }
        let prior = hash(old);
        let digest = hash(value);
        if prior == digest {
            continue;
        }
        if dev.is_none() {
            dev = Some(device(db)?);
        }
        let dev = dev.as_deref().ok_or_else(corrupt)?;
        let existing: Option<(i64, String, String, String)> = db
            .prepare_cached(
                "SELECT updated_at,device_id,value_hash,ancestors FROM settings_meta WHERE key=?",
            )
            .map_err(map_sql_err)?
            .query_row([key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .optional()
            .map_err(map_sql_err)?;
        let mut parents = vec![];
        let mut at = now.max(1);
        if let Some((time, owner, previous, ancestors)) = existing {
            at = at.max(time.checked_add(1).ok_or_else(corrupt)?);
            add(&mut parents, &version(time, &owner, &previous)?);
            if let Ok(ids) = serde_json::from_str(&ancestors) {
                merge_ancestors(&mut parents, &ids);
            }
        } else if prior != hash(default) {
            add(&mut parents, &version(1, dev, &prior)?);
        }
        if at > 9_007_199_254_740_991 {
            return Err(corrupt());
        }
        let mut local =
            json!({"key":key,"value":value,"updatedAt":at,"deviceId":dev,"valueHash":digest});
        resolve(db, key, &mut local, &mut parents)?;
        one(db.execute("INSERT INTO settings_meta(key,updated_at,device_id,value_hash,ancestors) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at,device_id=excluded.device_id,value_hash=excluded.value_hash,ancestors=excluded.ancestors",params![key,at,dev,digest,json!(parents).to_string()]))?;
    }
    crate::mobile_setting_sync::whole::reconcile_record(db, next)?;
    Ok(())
}
