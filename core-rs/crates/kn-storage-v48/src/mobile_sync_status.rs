//! 挂载库只提供单库本地偏好。宿主在分派前校验 storageSession 并选择连接。
//! PC 的 sharedId 和 syncEnabled 归目录标记、注册表管理，不从设备或索引 ID 推导。
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};

fn invalid() -> KnError {
    KnError::InvalidInput("仅支持当前库的暂停和同步偏好布尔值。".into())
}

// SQLite 错误可能包含触发器消息或配置片段，跨桥仅返回固定文案。
fn storage_error(_: rusqlite::Error) -> KnError {
    KnError::Storage("无法读取或保存当前库的同步偏好。".into())
}

#[derive(PartialEq)]
struct Flags {
    paused: bool,
    allowed: bool,
}

impl Flags {
    fn response(self) -> Value {
        json!({"sync": {
            "enabled": false, "connected": false, "independent": false, "identityKnown": false,
            "libraryPaused": self.paused, "librarySyncEnabled": self.allowed
        }})
    }
}

fn read(db: &Connection) -> KnResult<Flags> {
    // 仅读取本地偏好。当前连接没有可信的宿主身份元数据，不能认定为独立库。
    let (valid, flags) = db.query_row(
        "WITH config(v) AS (SELECT coalesce((SELECT value FROM settings WHERE key='syncSettings'),'{}'))
         SELECT json_valid(v) AND json_type(v)='object'
            AND coalesce(json_type(v,'$.libraryPaused'),'false') IN ('true','false')
            AND coalesce(json_type(v,'$.librarySyncEnabled'),'true') IN ('true','false'),
            coalesce(json_type(v,'$.libraryPaused'),'false')='true',
            coalesce(json_type(v,'$.librarySyncEnabled'),'true')='true'
         FROM config", [], |r| Ok((r.get::<_,bool>(0)?, Flags {
            paused:r.get(1)?, allowed:r.get(2)?,
         })),
    ).map_err(storage_error)?;
    if !valid {
        return Err(invalid());
    }
    Ok(flags)
}

pub(super) fn run(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let request = a.as_object().ok_or_else(invalid)?;
    if request
        .keys()
        .any(|k| !matches!(k.as_str(), "action" | "storageSession" | "patch"))
        || a.get("storageSession").is_some_and(|s| !s.is_string())
    {
        return Err(invalid());
    }
    match a["action"].as_str() {
        Some("status") if !request.contains_key("patch") => return Ok(read(db)?.response()),
        Some("save") => (),
        _ => return Err(invalid()),
    }
    let patch = a["patch"].as_object().ok_or_else(invalid)?;
    if patch.is_empty()
        || patch.iter().any(|(key, value)| {
            !matches!(key.as_str(), "libraryPaused" | "librarySyncEnabled") || !value.is_boolean()
        })
    {
        return Err(invalid());
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    let mut expected = read(&tx)?;
    for (key, input) in patch {
        let flag = input.as_bool().ok_or_else(invalid)?;
        let (path, current) = match key.as_str() {
            "libraryPaused" => ("$.libraryPaused", &mut expected.paused),
            "librarySyncEnabled" => ("$.librarySyncEnabled", &mut expected.allowed),
            _ => return Err(invalid()),
        };
        if *current == flag {
            continue;
        }
        *current = flag;
        let value = if flag { "true" } else { "false" };
        let changed = tx
            .execute(
                "INSERT INTO settings(key,value) VALUES('syncSettings',json_set('{}',?1,json(?2)))
             ON CONFLICT(key) DO UPDATE SET value=json_set(settings.value,?1,json(?2))",
                [path, value],
            )
            .map_err(storage_error)?;
        if changed != 1 {
            return Err(invalid());
        }
    }
    if read(&tx)? != expected {
        return Err(invalid());
    }
    tx.commit().map_err(storage_error)?;
    Ok(expected.response())
}

// 代次来自当前连接，不能由设备配置、页面参数或过期的分发文件声明。
pub(super) fn with_generation(db: &mut Connection, args: &Value) -> KnResult<Value> {
    use rusqlite::OptionalExtension;
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='localRestoreGeneration'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage_error)?;
    let mut result = run(db, args)?;
    if let Some(text) = raw {
        match serde_json::from_str::<Value>(&text) {
            Ok(Value::String(id))
                if id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
            {
                result["sync"]["restoreGeneration"] = json!(id);
            }
            // 仍允许读取状态和暂停，但禁止以空代次连接。
            _ => result["sync"]["invalidGeneration"] = json!(true),
        }
    }
    if let Ok(count) = crate::mobile_conflicts::count(db) {
        result["sync"]["conflicts"] = json!(count);
    }
    Ok(result)
}

#[cfg(test)]
#[path = "mobile_sync_status_tests.rs"]
mod tests;
