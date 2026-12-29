//! 冲突组与 settings_meta / settingsLocalDeviceId 的读入写出辅助。
use crate::connection::map_sql_err;
use crate::mobile_setting_sync as sync;
use crate::mobile_settings::invalid_msg;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};
use sync::rules::is_sync_key;

pub(crate) const SETTINGS_CONFLICT_PREFIX: &str = "settingsSyncConflict:";
pub(crate) const MAX_SETTINGS_ANCESTORS: usize = 32;

pub(crate) fn merge_ancestors(lists: &[&[String]]) -> Vec<String> {
    let mut out = Vec::new();
    for list in lists {
        for id in *list {
            v::add(&mut out, id);
            if out.len() >= MAX_SETTINGS_ANCESTORS {
                return out;
            }
        }
    }
    out
}

pub(crate) fn ancestors_of(item: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(list) = item.get("ancestors") {
        v::merge_ancestors(&mut out, list);
    }
    out
}

pub(crate) fn conflict_name(key: &str) -> String {
    format!("{SETTINGS_CONFLICT_PREFIX}{key}")
}

pub(crate) fn read_conflict(db: &Connection, key: &str) -> KnResult<Option<Value>> {
    v::setting(db, &conflict_name(key))
}

pub(crate) fn put_conflict(db: &Connection, key: &str, group: &Value) -> KnResult<()> {
    v::put_setting(db, &conflict_name(key), group)
}

pub(crate) fn delete_conflict(db: &Connection, key: &str) -> KnResult<()> {
    let n = db
        .execute("DELETE FROM settings WHERE key=?", [conflict_name(key)])
        .map_err(map_sql_err)?;
    if n > 1 {
        return Err(invalid_msg("设置冲突删除失败"));
    }
    Ok(())
}

pub(crate) fn write_settings_meta(
    db: &Connection,
    key: &str,
    updated_at: i64,
    device_id: &str,
    value_hash: &str,
    ancestors: &[String],
) -> KnResult<()> {
    v::write_settings_meta(db, key, updated_at, device_id, value_hash, ancestors)
}

#[allow(clippy::type_complexity)]
pub(crate) fn read_settings_meta(
    db: &Connection,
) -> KnResult<std::collections::HashMap<String, (i64, String, String, Vec<String>)>> {
    let mut stmt = db
        .prepare("SELECT key,updated_at,device_id,value_hash,ancestors FROM settings_meta")
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut map = std::collections::HashMap::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let key: String = row.get(0).map_err(map_sql_err)?;
        if !is_sync_key(&key) {
            continue;
        }
        let updated_at: i64 = row.get(1).map_err(map_sql_err)?;
        let device_id: String = row.get(2).map_err(map_sql_err)?;
        let value_hash: String = row.get(3).map_err(map_sql_err)?;
        let raw: String = row.get(4).map_err(map_sql_err)?;
        let mut ancestors = Vec::new();
        if let Ok(Value::Array(ids)) = serde_json::from_str::<Value>(&raw) {
            v::merge_ancestors(&mut ancestors, &Value::Array(ids));
        }
        map.insert(key, (updated_at, device_id, value_hash, ancestors));
    }
    Ok(map)
}

pub(crate) fn local_settings_device_id(
    db: &Connection,
    preferred: Option<&str>,
) -> KnResult<String> {
    let candidate: String = preferred.unwrap_or("").trim().chars().take(128).collect();
    if !candidate.is_empty() {
        v::put_setting(db, "settingsLocalDeviceId", &json!(candidate))?;
        return Ok(candidate);
    }
    let existing = v::setting(db, "settingsLocalDeviceId")?
        .and_then(|v| v.as_str().map(str::trim).map(str::to_owned))
        .filter(|v| !v.is_empty());
    if !candidate.is_empty() {
        if existing.is_none() {
            v::put_setting(db, "settingsLocalDeviceId", &json!(candidate))?;
        }
        return Ok(candidate);
    }
    if let Some(id) = existing {
        return Ok(id);
    }
    let created = uuid::Uuid::new_v4().simple().to_string();
    v::put_setting(db, "settingsLocalDeviceId", &json!(created))?;
    Ok(created)
}

pub(crate) fn assert_compatible_weights(db: &Connection, settings: &Value) -> KnResult<()> {
    let mut stmt = db
        .prepare(
            "SELECT d.id,d.parent_id,s.overrides FROM review_decks d
             LEFT JOIN deck_settings s ON s.folder_id=d.id WHERE d.deleted_at IS NULL",
        )
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut decks = std::collections::HashMap::<String, (Option<String>, Option<Value>)>::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let id: String = row.get(0).map_err(map_sql_err)?;
        let parent: Option<String> = row.get(1).map_err(map_sql_err)?;
        let overrides: Option<String> = row.get(2).map_err(map_sql_err)?;
        let parsed = overrides
            .map(|s| serde_json::from_str::<Value>(&s).map_err(|_| invalid_msg("牌组覆盖无效")))
            .transpose()?;
        decks.insert(id, (parent, parsed));
    }
    let version = settings["fsrsVersion"].as_str().unwrap_or("FSRS-6");
    for (id, (_, overrides)) in &decks {
        let Some(weights) = overrides
            .as_ref()
            .and_then(|o| o.get("fsrsWeights"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        if weights.is_empty() {
            continue;
        }
        let mut seen = std::collections::HashSet::new();
        let mut cursor = Some(id.clone());
        let mut effective = version;
        while let Some(cur) = cursor {
            if !seen.insert(cur.clone()) {
                return Err(invalid_msg("牌组目录包含循环"));
            }
            let Some((parent, over)) = decks.get(&cur) else {
                break;
            };
            if let Some(v) = over
                .as_ref()
                .and_then(|o| o.get("fsrsVersion"))
                .and_then(Value::as_str)
            {
                effective = v;
                break;
            }
            cursor = parent.clone();
        }
        if !sync::rules::is_compatible_fsrs_pair(effective, weights) {
            return Err(invalid_msg("FSRS 参数无效"));
        }
    }
    Ok(())
}

pub(crate) fn begin_error() -> KnError {
    invalid_msg("同步设置批次无效")
}

pub(crate) fn write_study_settings(db: &Connection, settings: &Value) -> KnResult<()> {
    let n = db
        .execute(
            "INSERT INTO settings(key,value) VALUES('studySettings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [settings.to_string()],
        )
        .map_err(map_sql_err)?;
    if n != 1 {
        return Err(invalid_msg("学习设置未保存"));
    }
    Ok(())
}
