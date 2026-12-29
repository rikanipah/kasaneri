//! 普通同步事件应用的校验、去重与挂起判定（对齐桌面 engine/pure-op-reducer/clear-inbox）。
use crate::connection::map_sql_err;
use kn_domain::study_day::parse_timestamp_ms;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

fn json_err(err: serde_json::Error) -> KnError {
    KnError::Serialization(err.to_string())
}

pub(super) const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

pub(super) fn op_kind(op: &Value) -> Option<&str> {
    op.get("kind").and_then(Value::as_str)
}
pub(super) fn op_id(op: &Value) -> Option<&str> {
    op.get("id").and_then(Value::as_str)
}
pub(super) fn op_node(op: &Value) -> Option<&str> {
    op.get("nodeId").and_then(Value::as_str)
}
pub(super) fn op_reviewed_at(op: &Value) -> Option<i64> {
    op.get("reviewedAt").and_then(as_i64_js)
}
pub(super) fn op_undone_at(op: &Value) -> Option<i64> {
    match op.get("undoneAt") {
        Some(Value::Null) | None => None,
        Some(value) => value.as_i64().or_else(|| as_i64_js(value)),
    }
}

/// JS `as_i64` 宽松转换：JSON 数字优先整数，其次截断有限浮点。
pub(super) fn as_i64_js(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value
            .as_f64()
            .filter(|v| v.is_finite())
            .map(|v| v.trunc() as i64)
    })
}

pub(super) fn js_safe_int(value: &Value) -> Option<i64> {
    let value = as_i64_js(value)?;
    (value.unsigned_abs() <= MAX_SAFE_INTEGER as u64).then_some(value)
}

pub(super) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|v| v != 0.0 && !v.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(super) fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Number(number) => number.as_f64().filter(|v| !v.is_nan()),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok().filter(|v| v.is_finite())
            }
        }
        Value::Array(_) | Value::Object(_) => None,
    }
}

/// JS `new Date(value).getTime()`：数值毫秒或 ISO-8601 字符串；非法返回 None（NaN）。
pub(super) fn parse_js_date_ms(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number
            .as_f64()
            .filter(|v| v.is_finite())
            .map(|v| v.trunc() as i64),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return None;
            }
            parse_timestamp_ms(value).or_else(|| {
                let date_only = trimmed.len() == 10
                    && trimmed.chars().enumerate().all(|(i, c)| {
                        if i == 4 || i == 7 {
                            c == '-'
                        } else {
                            c.is_ascii_digit()
                        }
                    });
                if date_only {
                    parse_timestamp_ms(&Value::String(format!("{trimmed}T00:00:00Z")))
                } else {
                    None
                }
            })
        }
        _ => None,
    }
}

/// 对齐桌面 `isValidIncomingSyncOp`。
pub(super) fn valid_incoming(op: &Value) -> bool {
    if !op.is_object() {
        return false;
    }
    let Some(id) = op.get("id").and_then(Value::as_str) else {
        return false;
    };
    let id_len = id.chars().count();
    if !(8..=80).contains(&id_len)
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '-')
    {
        return false;
    }
    if op
        .get("nodeId")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return false;
    }
    if !op
        .get("reviewedAt")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite)
    {
        return false;
    }
    let Some(kind) = op.get("kind").and_then(Value::as_str) else {
        return false;
    };
    if !matches!(kind, "fsrs" | "reading" | "schedule" | "memory") {
        return false;
    }
    if kind == "schedule" && !id.starts_with("schedule:") {
        return false;
    }
    if kind == "memory" && !id.starts_with("memory:") {
        return false;
    }
    true
}

/// 本阶段只接受 FSRS-6：显式标注 FSRS-7 的复习事件按无效跳过。
pub(super) fn forbidden_fsrs7(op: &Value) -> bool {
    op.get("algorithmVersion")
        .and_then(Value::as_str)
        .is_some_and(|version| version.to_ascii_uppercase().contains("FSRS-7"))
}

pub(super) fn get_setting_raw(db: &Connection, key: &str) -> KnResult<Option<String>> {
    db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(map_sql_err)
}

pub(crate) fn get_setting_json(db: &Connection, key: &str) -> KnResult<Option<Value>> {
    let raw = get_setting_raw(db, key)?;
    Ok(raw.and_then(|text| serde_json::from_str(&text).ok()))
}

/// 对齐桌面 `setSetting`：JSON 编码后覆盖写入。
pub(crate) fn set_setting_value(db: &Connection, key: &str, value: &Value) -> KnResult<()> {
    let encoded = serde_json::to_string(value).map_err(json_err)?;
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, encoded],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

/// 对齐桌面 `insertPendingOpSetting`：保留已有值。
pub(super) fn insert_setting_ignore(db: &Connection, key: &str, value: &Value) -> KnResult<()> {
    let encoded = serde_json::to_string(value).map_err(json_err)?;
    db.execute(
        "INSERT OR IGNORE INTO settings(key,value) VALUES(?1,?2)",
        params![key, encoded],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn delete_setting(db: &Connection, key: &str) -> KnResult<()> {
    db.execute("DELETE FROM settings WHERE key=?1", [key])
        .map_err(map_sql_err)?;
    Ok(())
}

pub(super) fn ascending_priority(db: &Connection) -> KnResult<bool> {
    let sql: Option<String> = db
        .query_row(
            "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='nodes'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(sql.is_some_and(|text| text.contains("CONSTRAINT nodes_priority_v48")))
}

pub(super) fn local_clear_id(db: &Connection, node_id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT event_id FROM hist.study_operations WHERE node_id=?1 AND session_id='study-clear-v1' ORDER BY rowid DESC LIMIT 1",
        [node_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

pub(super) fn read_card_clear_watermark(db: &Connection, node_id: &str) -> KnResult<i64> {
    let at: Option<i64> = db
        .query_row(
            "SELECT MAX(reviewed_at) FROM hist.study_operations WHERE node_id=?1 AND session_id='study-clear-v1'",
            [node_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .flatten();
    Ok(at.filter(|v| *v > 0).unwrap_or(0))
}

/// 对齐桌面 `isClearedReplay`：流中已有该编号但已被清除时拒绝重放。
pub(crate) fn is_cleared_replay(
    db: &Connection,
    node_id: &str,
    event_id: &str,
    kind: &str,
) -> KnResult<bool> {
    let stream_kind = match kind {
        "fsrs" => "review",
        "schedule" => "study",
        _ => "reading",
    };
    let in_stream: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_op_stream WHERE event_id=?1 AND kind=?2)",
            params![event_id, stream_kind],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !in_stream {
        return Ok(false);
    }
    if local_clear_id(db, node_id)?.is_none() {
        let removed: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM nodes n WHERE n.id=?1 AND n.deleted_at IS NULL
                   AND NOT EXISTS(SELECT 1 FROM trash WHERE node_id=n.id AND purged_at IS NOT NULL)
                   AND NOT EXISTS(SELECT 1 FROM hist.review_log WHERE event_id=?2)
                   AND NOT EXISTS(SELECT 1 FROM hist.reading_log WHERE event_id=?2)
                   AND NOT EXISTS(SELECT 1 FROM hist.study_operations WHERE event_id=?2))",
                params![node_id, event_id],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        return Ok(removed);
    }
    if kind == "schedule" {
        return Ok(true);
    }
    let table = if kind == "fsrs" {
        "hist.review_log"
    } else {
        "hist.reading_log"
    };
    let logged: bool = db
        .query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE event_id=?1 AND node_id=?2)"),
            params![event_id, node_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(!logged)
}

pub(super) fn is_node_study_ready(db: &Connection, table: &str, node_id: &str) -> KnResult<bool> {
    db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM nodes n JOIN {table} s ON s.node_id=n.id WHERE n.id=?1)"
        ),
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

pub(super) fn is_purged_for_sync(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM trash t WHERE t.node_id=?1 AND t.purged_at IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=t.node_id)
           AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=t.node_id))",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

pub(super) fn remember_discarded_event(
    db: &Connection,
    event_id: &str,
    node_id: &str,
) -> KnResult<()> {
    db.execute(
        "INSERT OR IGNORE INTO sync_discarded_events(event_id,node_id)
         SELECT ?1,?2 WHERE NOT EXISTS(SELECT 1 FROM hist.review_log WHERE event_id=?1)
           AND NOT EXISTS(SELECT 1 FROM hist.reading_log WHERE event_id=?1)
           AND NOT EXISTS(SELECT 1 FROM hist.study_operations WHERE event_id=?1)",
        params![event_id, node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
