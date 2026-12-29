//! 普通同步事件应用的卡片/阅读态写入、顽固卡副作用与冲突持久化。
use super::checks::{
    as_i64_js, delete_setting, get_setting_json, js_number, js_safe_int, js_truthy, op_node,
    set_setting_value,
};
use super::effects::text_field;
use crate::connection::{format_iso_utc, map_sql_err};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

fn json_err(err: serde_json::Error) -> KnError {
    KnError::Serialization(err.to_string())
}

fn encode(value: &Value) -> KnResult<String> {
    serde_json::to_string(value).map_err(json_err)
}

struct LeechSide {
    tag: bool,
    review_enabled: i64,
    push_enabled: i64,
    push_due_at: i64,
}

fn parse_leech_effect(op: &Value) -> Option<(LeechSide, bool)> {
    let details = text_field(op, "details")?;
    let parsed: Value = serde_json::from_str(details).ok()?;
    let effect = parsed.get("leechEffect")?;
    let after = effect.get("after")?;
    let flag = |key: &str| {
        after
            .get(key)
            .and_then(Value::as_i64)
            .filter(|v| *v == 0 || *v == 1)
    };
    let side = LeechSide {
        tag: after.get("tag")?.as_bool()?,
        review_enabled: flag("reviewEnabled")?,
        push_enabled: flag("pushEnabled")?,
        push_due_at: after.get("pushDueAt").and_then(js_safe_int)?,
    };
    let previous_review = effect.get("previous").and_then(|p| p.get("reviewEnabled"));
    let toggle_changed = previous_review != after.get("reviewEnabled");
    Some((side, toggle_changed))
}

fn set_node_tag(db: &Connection, node_id: &str, tag: &str, on: bool) -> KnResult<()> {
    if on {
        db.execute(
            "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,?2)",
            params![node_id, tag],
        )
        .map_err(map_sql_err)?;
    } else {
        db.execute(
            "DELETE FROM node_tags WHERE node_id=?1 AND tag=?2",
            params![node_id, tag],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(super) fn apply_leech_effect(db: &Connection, op: &Value) -> KnResult<()> {
    let Some((side, toggle_changed)) = parse_leech_effect(op) else {
        return Ok(());
    };
    let node_id = op_node(op).unwrap_or("");
    set_node_tag(db, node_id, "leech", side.tag)?;
    if !toggle_changed {
        return Ok(());
    }
    db.execute(
        "UPDATE review_cards SET enabled=?1, revision=revision+1 WHERE node_id=?2",
        params![side.review_enabled, node_id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "UPDATE reading_state SET enabled=?1,due_at=?2,revision=revision+1 WHERE node_id=?3",
        params![side.push_enabled, side.push_due_at, node_id],
    )
    .map_err(map_sql_err)?;
    let parsed_details: Option<Value> =
        text_field(op, "details").and_then(|d| serde_json::from_str(d).ok());
    let after = parsed_details
        .as_ref()
        .and_then(|d| d.get("leechEffect"))
        .and_then(|e| e.get("after"));
    let Some(after) = after else {
        return Ok(());
    };
    let interval = after.get("pushIntervalMs").and_then(Value::as_f64);
    let reps = after.get("pushReps").and_then(Value::as_f64);
    let last_read = after.get("pushLastReadAt");
    let progress_ok = interval.is_some_and(|v| v.is_finite() && v >= 0.0)
        && reps.is_some_and(|v| v.is_finite() && v.fract() == 0.0 && v >= 0.0)
        && match last_read {
            Some(Value::Null) => true,
            Some(Value::Number(n)) => n.as_f64().is_some_and(|v| v.is_finite()),
            _ => false,
        };
    if progress_ok {
        let last_value = match last_read {
            Some(Value::Number(n)) => n.as_f64().map(|v| v.trunc() as i64),
            _ => None,
        };
        db.execute(
            "UPDATE reading_state SET interval_ms=?1,reps=?2,last_read_at=?3 WHERE node_id=?4",
            params![
                interval.map(|v| v.trunc() as i64).unwrap_or(0),
                reps.map(|v| v.trunc() as i64).unwrap_or(0),
                last_value,
                node_id
            ],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

fn field_or(value: Option<&Value>, fallback: i64) -> i64 {
    match value {
        None | Some(Value::Null) => fallback,
        Some(v) => as_i64_js(v).unwrap_or(fallback),
    }
}

fn settle_pending(
    db: &Connection,
    node_id: &str,
    last_read_at: i64,
    ascending: bool,
) -> KnResult<()> {
    if !ascending {
        return Ok(());
    }
    let key = format!("readingPendingGrade:{node_id}");
    let Some(pending) = get_setting_json(db, &key)? else {
        return Ok(());
    };
    if !js_truthy(&pending) {
        return Ok(());
    }
    let triggered = pending.get("triggeredAt").and_then(js_number);
    if triggered.is_some_and(|at| at <= last_read_at as f64) {
        delete_setting(db, &key)?;
    }
    Ok(())
}

pub(super) fn update_reading_state_effect(
    db: &Connection,
    node_id: &str,
    after: &Value,
    reviewed_at: i64,
    ascending: bool,
) -> KnResult<()> {
    let due_at = field_or(after.get("due_at"), reviewed_at);
    let interval_ms = field_or(after.get("interval_ms"), 0);
    let reps = field_or(after.get("reps"), 0);
    let last_read_at = field_or(after.get("last_read_at"), reviewed_at);
    let enabled = field_or(after.get("enabled"), 1);
    let position = match after.get("reading_position") {
        None | Some(Value::Null) => None,
        Some(value) => as_i64_js(value),
    };
    settle_pending(db, node_id, last_read_at, ascending)?;
    db.execute(
        "UPDATE reading_state SET due_at=?1,interval_ms=?2,reps=?3,last_read_at=?4,enabled=?5,reading_position=COALESCE(?6,reading_position),revision=revision+1 WHERE node_id=?7",
        params![due_at, interval_ms, reps, last_read_at, enabled, position, node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn valid_conflict_file(name: &str) -> bool {
    let Some((prefix, suffix)) = name.split_once('_') else {
        return false;
    };
    if prefix.is_empty()
        || !prefix
            .chars()
            .all(|c| c.is_ascii_digit() || c == 'T' || c == 'Z' || c == '-')
    {
        return false;
    }
    let Some(hash) = suffix.strip_suffix(".json") else {
        return false;
    };
    hash.len() == 20
        && hash
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// 已有记录缺少来源设备时补写已核验的对端设备标识，不把旧值覆盖为空。
fn backfill_peer_device_id(
    db: &Connection,
    key: &str,
    existing: Value,
    peer_device_id: Option<&str>,
) -> KnResult<()> {
    let Some(peer) = peer_device_id else {
        return Ok(());
    };
    let Value::Object(mut map) = existing else {
        return Ok(());
    };
    let has_peer = map
        .get("peerDeviceId")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty());
    if has_peer {
        return Ok(());
    }
    map.insert("peerDeviceId".into(), Value::String(peer.to_owned()));
    set_setting_value(db, key, &Value::Object(map))?;
    Ok(())
}

/// 对齐桌面 `rememberScheduleConflict`：按事件身份生成确定性文件名并持久化冲突详情。
pub(super) fn remember_schedule_conflict(
    db: &Connection,
    conflict: &Value,
    peer_device_id: Option<&str>,
) -> KnResult<()> {
    let op_at = conflict.get("opAt").and_then(as_i64_js).unwrap_or(0);
    let stamp = format_iso_utc(op_at).replace([':', '.'], "-");
    let local_id = conflict
        .get("local")
        .and_then(|local| local.get("id"))
        .and_then(Value::as_str)
        .map(|id| Value::String(id.to_owned()))
        .unwrap_or(Value::Null);
    let hash_input = json!([
        conflict.get("opId").cloned().unwrap_or(Value::Null),
        local_id,
        conflict.get("localAt").cloned().unwrap_or(Value::Null),
    ]);
    let digest = Sha256::digest(encode(&hash_input)?.as_bytes());
    let hex = format!("{digest:x}");
    let id = &hex[..20];
    let target_file = format!("{stamp}_{id}.json");
    let node_ok = conflict
        .get("nodeId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty());
    let incoming_ok = conflict.get("incoming").is_some_and(js_truthy);
    if !valid_conflict_file(&target_file) || !node_ok || !incoming_ok {
        return Ok(());
    }
    let key = format!("syncConflictRecord:{target_file}");
    if let Some(existing) = get_setting_json(db, &key)?.filter(js_truthy) {
        return backfill_peer_device_id(db, &key, existing, peer_device_id);
    }
    let detail = match conflict.as_object() {
        Some(obj) => Value::Object(obj.clone()),
        None => conflict.clone(),
    };
    let record = json!({
        "file": target_file,
        "at": conflict.get("opAt").cloned().unwrap_or(Value::Null),
        "peer": "",
        "detail": detail,
        "archived": false,
    });
    let mut map = Map::new();
    if let Value::Object(obj) = record {
        for (key, value) in obj {
            map.insert(key, value);
        }
    }
    if let Some(peer) = peer_device_id {
        map.insert("peerDeviceId".into(), Value::String(peer.to_owned()));
    }
    set_setting_value(db, &key, &Value::Object(map))?;
    Ok(())
}
