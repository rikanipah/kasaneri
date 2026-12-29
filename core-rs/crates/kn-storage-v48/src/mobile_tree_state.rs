//! 整树同步状态键值存取：仅允许 syncTreeBase:* 与 syncTreeConflicts，供挂载端持久化基线与冲突。
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

fn key_of(args: &Value) -> KnResult<&str> {
    let key = args
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput("缺少整树状态键".to_owned()))?;
    if !key.starts_with("syncTreeBase:") && key != "syncTreeConflicts" {
        return Err(KnError::InvalidInput("无效的整树状态键".to_owned()));
    }
    Ok(key)
}

pub(super) fn get(db: &Connection, args: &Value) -> KnResult<Value> {
    let key = key_of(args)?;
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    let value = match raw {
        Some(text) => serde_json::from_str(&text)
            .map_err(|e| KnError::Serialization(format!("整树状态无法解析：{e}")))?,
        None => Value::Null,
    };
    Ok(json!({ "value": value }))
}

pub(super) fn set(db: &Connection, args: &Value) -> KnResult<Value> {
    let key = key_of(args)?;
    let value = args.get("value").cloned().unwrap_or(Value::Null);
    let text = serde_json::to_string(&value)
        .map_err(|e| KnError::Serialization(format!("整树状态无法序列化：{e}")))?;
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, text],
    )
    .map_err(map_sql_err)?;
    Ok(json!({ "ok": true }))
}
