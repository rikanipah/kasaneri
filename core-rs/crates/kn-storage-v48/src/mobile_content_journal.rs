//! 挂载端内容同步日志核心：把共享 Rust 纯计划（版本分页/接收/捕获/回收/回执）接到挂载库连接上，
//! 负责读取有界状态、执行写入清单并维护内容同步序号与代次。对齐桌面 `src/sync/content-sync/content-journal.ts`。
use crate::connection::map_sql_err;
use crate::mobile_content_write_capture::VersionHash;
use crate::mobile_sync_apply::checks::{get_setting_json, set_setting_value};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

const STUDY_CLEAR_SESSION: &str = "study-clear-v1";
const DEFAULT_CAPTURE_LIMIT: i64 = 500;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sql_value_to_json(value: rusqlite::types::Value) -> Value {
    use rusqlite::types::Value as Sql;
    match value {
        Sql::Null => Value::Null,
        Sql::Integer(n) => json!(n),
        Sql::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        Sql::Text(t) => Value::String(t),
        Sql::Blob(b) => Value::String(String::from_utf8_lossy(&b).into_owned()),
    }
}

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

/// 读取设置键的 JSON 值；不存在时为 `Null`。
fn setting_or_null(db: &Connection, key: &str) -> KnResult<Value> {
    Ok(get_setting_json(db, key)?.unwrap_or(Value::Null))
}

/// 对齐桌面 `setSetting`：JSON 编码后覆盖写入。
fn set_setting(db: &Connection, key: &str, value: &Value) -> KnResult<()> {
    set_setting_value(db, key, value)
}

fn delete_setting(db: &Connection, key: &str) -> KnResult<()> {
    db.execute("DELETE FROM settings WHERE key=?1", [key])
        .map_err(map_sql_err)?;
    Ok(())
}

/// 恢复的库可能只保留版本表；序号不得低于已存版本，也不能因回收而倒退。
pub(crate) fn ensure_sequence(db: &Connection) -> KnResult<()> {
    let max_seq: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(seq),0) FROM sync_content_versions",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    let saved = get_setting_json(db, "syncContentSequence")?;
    if saved
        .as_ref()
        .and_then(Value::as_i64)
        .is_none_or(|seq| seq < max_seq)
    {
        set_setting(db, "syncContentSequence", &json!(max_seq))?;
    }
    Ok(())
}

pub(crate) fn index_id(db: &Connection) -> KnResult<String> {
    ensure_sequence(db)?;
    if let Some(Value::String(saved)) = get_setting_json(db, "syncContentIndexId")? {
        if !saved.is_empty() {
            return Ok(saved);
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    set_setting(db, "syncContentIndexId", &json!(id))?;
    Ok(id)
}

fn read_existing_version_ids(db: &Connection, ids: &[String]) -> KnResult<Vec<String>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT version_id FROM sync_content_versions WHERE version_id IN ({placeholders})"
    );
    let mut stmt = db.prepare(&sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(ids.iter()), |r| {
            r.get::<_, String>(0)
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

fn read_cleared_node_ids(db: &Connection, node_ids: &[String]) -> KnResult<Vec<String>> {
    if node_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; node_ids.len()].join(",");
    let sql = format!(
        "SELECT DISTINCT node_id FROM study_operations WHERE session_id=? AND node_id IN ({placeholders})"
    );
    let mut stmt = db.prepare(&sql).map_err(map_sql_err)?;
    let mut values: Vec<String> = Vec::with_capacity(node_ids.len() + 1);
    values.push(STUDY_CLEAR_SESSION.to_owned());
    values.extend(node_ids.iter().cloned());
    let rows = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), |r| {
            r.get::<_, String>(0)
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

fn local_clear_id(db: &Connection, node_id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT event_id FROM study_operations WHERE node_id=?1 AND session_id=?2 ORDER BY rowid DESC LIMIT 1",
        params![node_id, STUDY_CLEAR_SESSION],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(map_sql_err)
}

/// 执行共享 Rust 计划给出的内容日志写入清单；返回受影响行数（用于入队/清游标计数）。
pub(crate) fn apply_writes(db: &Connection, writes: &[Value]) -> KnResult<u64> {
    let mut changes: u64 = 0;
    for write in writes {
        let Some(kind) = write.get("type").and_then(Value::as_str) else {
            return Err(invalid("内容写入类型无效。"));
        };
        let text =
            |key: &str| -> &str { write.get(key).and_then(Value::as_str).unwrap_or_default() };
        match kind {
            "enqueueUntracked" => {
                changes += db
                    .execute(
                        "INSERT OR IGNORE INTO sync_content_dirty(node_id) \
                         SELECT n.id FROM nodes n LEFT JOIN sync_content_local l ON l.node_id=n.id \
                         WHERE n.deleted_at IS NULL AND l.node_id IS NULL",
                        [],
                    )
                    .map_err(map_sql_err)? as u64;
            }
            "queueAllActiveDirty" => {
                changes += db
                    .execute(
                        "INSERT OR IGNORE INTO sync_content_dirty(node_id) \
                         SELECT id FROM nodes WHERE deleted_at IS NULL",
                        [],
                    )
                    .map_err(map_sql_err)? as u64;
            }
            "deleteAllPeerSeq" => {
                changes += db
                    .execute("DELETE FROM sync_content_peer_seq", [])
                    .map_err(map_sql_err)? as u64;
            }
            "insertVersion" => {
                let version_id = text("versionId");
                let node_id = text("nodeId");
                let parents = text("parentsJson");
                let value = text("valueJson");
                let seq = write.get("seq").and_then(Value::as_i64).unwrap_or(0);
                let created_at = match write.get("createdAt") {
                    Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
                    _ => now_ms(),
                };
                db.execute(
                    "INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at,seq) VALUES(?1,?2,?3,?4,?5,?6)",
                    params![version_id, node_id, parents, value, created_at, seq],
                )
                .map_err(map_sql_err)?;
                if let Some(Value::String(name)) = write.get("originDeviceName") {
                    if let Some(normalized) =
                        crate::mobile_content_store::normalize_origin_device_name(name)
                    {
                        let key = format!("syncContentOrigin:{version_id}");
                        set_setting(db, &key, &Value::String(normalized))?;
                    }
                }
            }
            "setSetting" => {
                let key = text("key");
                let value = write.get("value").cloned().unwrap_or(Value::Null);
                set_setting(db, key, &value)?;
            }
            "writeLocalVersion" => {
                let applied = match write.get("appliedVersionId") {
                    Some(Value::String(id)) => Some(id.clone()),
                    _ => None,
                };
                db.execute(
                    "INSERT INTO sync_content_local(node_id,version_id,applied_version_id) VALUES(?1,?2,?3) \
                     ON CONFLICT(node_id) DO UPDATE SET version_id=excluded.version_id,applied_version_id=excluded.applied_version_id",
                    params![text("nodeId"), text("versionId"), applied],
                )
                .map_err(map_sql_err)?;
            }
            "deleteDirtyNode" => {
                db.execute(
                    "DELETE FROM sync_content_dirty WHERE node_id=?1",
                    [text("nodeId")],
                )
                .map_err(map_sql_err)?;
            }
            "updateAppliedVersion" => {
                db.execute(
                    "UPDATE sync_content_local SET applied_version_id=?1 WHERE node_id=?2",
                    params![text("versionId"), text("nodeId")],
                )
                .map_err(map_sql_err)?;
            }
            "insertPendingNode" => {
                db.execute(
                    "INSERT OR IGNORE INTO sync_content_pending VALUES(?1)",
                    [text("nodeId")],
                )
                .map_err(map_sql_err)?;
            }
            "deleteContentLocal" => {
                db.execute(
                    "DELETE FROM sync_content_local WHERE node_id=?1",
                    [text("nodeId")],
                )
                .map_err(map_sql_err)?;
            }
            "deleteContentPending" => {
                db.execute(
                    "DELETE FROM sync_content_pending WHERE node_id=?1",
                    [text("nodeId")],
                )
                .map_err(map_sql_err)?;
            }
            "deleteContentDeletedSchedule" => {
                db.execute(
                    "DELETE FROM sync_content_deleted_schedule WHERE node_id=?1",
                    [text("nodeId")],
                )
                .map_err(map_sql_err)?;
            }
            "deleteContentVersions" => {
                let node_id = text("nodeId");
                db.execute(
                    "DELETE FROM settings WHERE key IN (SELECT 'syncContentOrigin:'||version_id FROM sync_content_versions WHERE node_id=?1)",
                    [node_id],
                )
                .map_err(map_sql_err)?;
                changes += db
                    .execute(
                        "DELETE FROM sync_content_versions WHERE node_id=?1",
                        [node_id],
                    )
                    .map_err(map_sql_err)? as u64;
            }
            "deleteSetting" => {
                delete_setting(db, text("key"))?;
            }
            other => return Err(invalid(&format!("未知内容写入类型：{other}"))),
        }
    }
    Ok(changes)
}

#[path = "mobile_content_journal_capture.rs"]
mod capture;
#[path = "mobile_content_journal_query.rs"]
mod query;
#[cfg(test)]
#[path = "mobile_content_journal_query_tests.rs"]
mod query_tests;
#[path = "mobile_content_journal_sync.rs"]
mod sync;

pub(crate) use capture::*;
pub(crate) use query::*;
pub(crate) use sync::*;

#[cfg(test)]
#[path = "mobile_content_journal_tests.rs"]
mod tests;
