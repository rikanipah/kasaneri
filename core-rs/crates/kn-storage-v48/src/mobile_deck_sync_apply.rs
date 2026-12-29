//! 牌组设置同步挂载库事务入口，复用与桌面相同的纯计划函数。
use super::plan::{plan_export_state, plan_list_state, State, Writes};
use super::receive::{plan_receive_state, plan_resolve_state};
use super::rules::{
    batch_error, js_string, safe_int, DeckRow, KEY_PREFIX, META_PREFIX, RESET_PREFIX, WAIT_PREFIX,
};
use crate::connection::{map_sql_err, now_millis};
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;

fn ascending_priority(db: &Connection) -> KnResult<bool> {
    let sql: Option<String> = db
        .query_row(
            "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='nodes'",
            [],
            |r| r.get(0),
        )
        .ok();
    Ok(sql.is_some_and(|text| text.contains("CONSTRAINT nodes_priority_v48")))
}

fn glob_rows(db: &Connection, pattern: &str) -> KnResult<Vec<(String, String)>> {
    let mut stmt = db
        .prepare("SELECT key,value FROM settings WHERE key GLOB ?1")
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([pattern]).map_err(map_sql_err)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        out.push((
            row.get::<_, String>(0).map_err(map_sql_err)?,
            row.get::<_, String>(1).map_err(map_sql_err)?,
        ));
    }
    Ok(out)
}

fn device_string(value: Option<Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text,
        Some(other) => js_string(&other),
    }
}

fn fsrs_version_of(db: &Connection) -> KnResult<String> {
    let settings = v::setting(db, "studySettings")?;
    let version = settings
        .as_ref()
        .and_then(|s| s.get("fsrsVersion"))
        .filter(|v| !v.is_null())
        .map(|v| match v {
            Value::String(text) => text.clone(),
            other => js_string(other),
        });
    Ok(version.unwrap_or_else(|| "FSRS-6".to_owned()))
}

fn load_state(db: &Connection, now: i64) -> KnResult<State> {
    let ascending = ascending_priority(db)?;
    let mut stmt = db
        .prepare(
            "SELECT d.id,d.parent_id,d.title,s.folder_id,s.overrides FROM review_decks d
             LEFT JOIN deck_settings s ON s.folder_id=d.id
             WHERE d.deleted_at IS NULL ORDER BY d.id",
        )
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut decks = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let id: String = row.get(0).map_err(map_sql_err)?;
        let parent_id: Option<String> = row.get(1).map_err(map_sql_err)?;
        let title: Option<String> = row.get(2).map_err(map_sql_err)?;
        let setting_id: Option<String> = row.get(3).map_err(map_sql_err)?;
        let overrides: Option<String> = row.get(4).map_err(map_sql_err)?;
        let overrides = setting_id.map(|_| overrides.unwrap_or_else(|| "null".to_owned()));
        decks.push(DeckRow {
            id,
            parent_id,
            title,
            overrides,
        });
    }
    let deck_index = decks
        .iter()
        .enumerate()
        .map(|(i, deck)| (deck.id.clone(), i))
        .collect();
    let meta: HashMap<String, String> = glob_rows(db, &format!("{META_PREFIX}*"))?
        .into_iter()
        .collect();
    let resets: HashMap<String, String> = glob_rows(db, &format!("{RESET_PREFIX}*"))?
        .into_iter()
        .collect();
    let conflicts = glob_rows(db, &format!("{WAIT_PREFIX}*"))?;
    let existing_device = device_string(v::setting(db, "settingsLocalDeviceId")?);
    let fsrs_version = fsrs_version_of(db)?;
    Ok(State {
        ascending,
        decks,
        deck_index,
        meta,
        resets,
        conflicts,
        existing_device,
        device_persist: None,
        now,
        fsrs_version,
        writes: Writes::default(),
    })
}

fn apply_writes(db: &Connection, state: &State) -> KnResult<()> {
    let writes = &state.writes;
    if let Some(id) = &state.device_persist {
        v::put_setting(db, "settingsLocalDeviceId", &json!(id))?;
    }
    for snap in &writes.meta {
        let id = snap.key.strip_prefix(KEY_PREFIX).unwrap_or("");
        v::put_setting(db, &format!("{META_PREFIX}{id}"), &snap.to_value())?;
    }
    for id in &writes.reset_deletes {
        db.execute(
            "DELETE FROM settings WHERE key=?",
            [format!("{RESET_PREFIX}{id}")],
        )
        .map_err(map_sql_err)?;
    }
    for write in &writes.deck {
        if write.value.is_null() {
            db.execute("DELETE FROM deck_settings WHERE folder_id=?1", [&write.id])
                .map_err(map_sql_err)?;
        } else {
            db.execute(
                "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,?2,?3)
                 ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at",
                rusqlite::params![write.id, v::encode(&write.value), write.updated_at],
            )
            .map_err(map_sql_err)?;
        }
    }
    for (key, value) in &writes.conflict_writes {
        v::put_setting(db, key, value)?;
    }
    for key in &writes.conflict_deletes {
        db.execute("DELETE FROM settings WHERE key=?", [key])
            .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(crate) fn sync_export(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let mut state = load_state(&tx, now_millis())?;
    let preferred = args
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let out = plan_export_state(&mut state, preferred)?;
    apply_writes(&tx, &state)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(out["snapshots"].clone())
}

pub(crate) fn sync_receive(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let snapshots = args.get("snapshots").cloned().unwrap_or(Value::Null);
    if !snapshots.is_array() {
        return Err(batch_error());
    }
    let peer = args.get("peer").and_then(Value::as_str).unwrap_or("");
    let preferred = args
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let now = args
        .get("now")
        .and_then(safe_int)
        .unwrap_or_else(now_millis);
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let mut state = load_state(&tx, now)?;
    let out = plan_receive_state(&mut state, &snapshots, peer, preferred)?;
    apply_writes(&tx, &state)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(
        json!({"applied":out["applied"],"conflicts":out["conflicts"],
        "skipped":out["skipped"],"rejected":out["rejected"]}),
    )
}

pub(crate) fn sync_list(db: &mut Connection) -> KnResult<Value> {
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let mut state = load_state(&tx, now_millis())?;
    let out = plan_list_state(&mut state)?;
    apply_writes(&tx, &state)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(out["conflicts"].clone())
}

pub(crate) fn sync_resolve(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let key = args.get("key").cloned().unwrap_or(Value::Null);
    let choice = args.get("choice").cloned().unwrap_or(Value::Null);
    let preferred = args
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let resolve_now = args
        .get("now")
        .and_then(safe_int)
        .unwrap_or_else(now_millis);
    let tx = crate::mobile_setting_sync::tx_begin(db)?;
    let mut state = load_state(&tx, now_millis())?;
    let out = plan_resolve_state(&mut state, &key, &choice, resolve_now, preferred)?;
    apply_writes(&tx, &state)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(out["resolved"].clone())
}
