//! 挂载端内容应用执行：共享辅助、SQLite 读写与版本图操作（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

pub(crate) const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
pub(crate) const STUDY_CLEAR_SESSION: &str = "study-clear-v1";

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

pub(crate) fn setting_or_null(db: &Connection, key: &str) -> KnResult<Value> {
    Ok(get_setting_json(db, key)?.unwrap_or(Value::Null))
}

pub(crate) fn delete_setting(db: &Connection, key: &str) -> KnResult<()> {
    db.execute("DELETE FROM settings WHERE key=?1", [key])
        .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn sql_value_to_json(value: rusqlite::types::Value) -> Value {
    use rusqlite::types::Value as Sql;
    match value {
        Sql::Null => Value::Null,
        Sql::Integer(n) => json!(n),
        Sql::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        Sql::Text(t) => Value::String(t),
        Sql::Blob(b) => Value::String(String::from_utf8_lossy(&b).into_owned()),
    }
}

pub(crate) fn ascending_priority(db: &Connection) -> KnResult<bool> {
    let sql: Option<String> = db
        .query_row(
            "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='nodes'",
            [],
            |r| r.get(0),
        )
        .ok();
    Ok(sql.is_some_and(|text| text.contains("CONSTRAINT nodes_priority_v48")))
}

pub(crate) fn local_clear_id(db: &Connection, node_id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT event_id FROM study_operations WHERE node_id=?1 AND session_id=?2 ORDER BY rowid DESC LIMIT 1",
        params![node_id, STUDY_CLEAR_SESSION],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(map_sql_err)
}

pub(crate) fn is_purged_node(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM trash WHERE node_id=?1 AND purged_at IS NOT NULL)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

pub(crate) fn node_exists(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

pub(crate) fn has_children(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

pub(crate) fn reading_state_exists(db: &Connection, node_id: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM reading_state WHERE node_id=?1)",
        [node_id],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

pub(crate) fn read_live_child_ids(db: &Connection, node_id: &str) -> KnResult<Vec<String>> {
    let mut stmt = db
        .prepare("SELECT id FROM nodes WHERE parent_id=?1 AND deleted_at IS NULL ORDER BY id")
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

pub(crate) fn read_deleted_schedule(db: &Connection, node_id: &str) -> KnResult<Value> {
    let row = db
        .query_row(
            "SELECT review,reading FROM sync_content_deleted_schedule WHERE node_id=?1",
            [node_id],
            |r| {
                Ok(json!({
                    "review": sql_value_to_json(r.get::<_, rusqlite::types::Value>(0)?),
                    "reading": sql_value_to_json(r.get::<_, rusqlite::types::Value>(1)?),
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(row.unwrap_or(Value::Null))
}

/// 桌面 `repository.path(id)`：自根到该节点的存活祖先链。
pub(crate) fn read_path(db: &Connection, node_id: &str) -> KnResult<Vec<Value>> {
    let mut stmt = db
        .prepare(
            "WITH RECURSIVE chain(id,parent_id,kind,depth) AS ( \
               SELECT id,parent_id,kind,0 FROM nodes WHERE id=?1 AND deleted_at IS NULL \
               UNION ALL \
               SELECT n.id,n.parent_id,n.kind,chain.depth+1 FROM nodes n \
               JOIN chain ON n.id=chain.parent_id WHERE n.deleted_at IS NULL \
             ) SELECT id,parent_id,kind FROM chain ORDER BY depth DESC",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "parentId": r.get::<_, Option<String>>(1)?,
                "kind": r.get::<_, String>(2)?,
            }))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

pub(crate) fn delete_pending(db: &Connection, node_id: &str) -> KnResult<()> {
    db.execute(
        "DELETE FROM sync_content_pending WHERE node_id=?1",
        [node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn delete_dirty(db: &Connection, node_id: &str) -> KnResult<()> {
    db.execute("DELETE FROM sync_content_dirty WHERE node_id=?1", [node_id])
        .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn write_local_version(db: &Connection, write: &Value) -> KnResult<()> {
    let node_id = write.get("nodeId").and_then(Value::as_str).unwrap_or("");
    let version_id = write.get("versionId").and_then(Value::as_str).unwrap_or("");
    let applied = match write.get("appliedVersionId") {
        Some(Value::String(id)) => Some(id.clone()),
        _ => None,
    };
    db.execute(
        "INSERT INTO sync_content_local(node_id,version_id,applied_version_id) VALUES(?1,?2,?3) \
         ON CONFLICT(node_id) DO UPDATE SET version_id=excluded.version_id,applied_version_id=excluded.applied_version_id",
        params![node_id, version_id, applied],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn set_local_version(db: &Connection, node_id: &str, version_id: &str) -> KnResult<()> {
    write_local_version(
        db,
        &json!({
            "nodeId": node_id,
            "versionId": version_id,
            "appliedVersionId": version_id,
        }),
    )?;
    delete_dirty(db, node_id)
}

pub(crate) fn apply_setting_write(db: &Connection, write: &Value) -> KnResult<()> {
    let key = write.get("key").and_then(Value::as_str).unwrap_or("");
    let value = write.get("value").cloned().unwrap_or(Value::Null);
    set_setting_value(db, key, &value)
}

pub(crate) fn settle_pending(db: &Connection, node_id: &str, result: &Value) -> KnResult<()> {
    if matches!(
        result.get("status").and_then(Value::as_str),
        Some("applied" | "current" | "empty")
    ) {
        delete_pending(db, node_id)?;
    }
    Ok(())
}

// ---------- 版本读取与写入 ----------

pub(crate) fn version_row_json(db: &Connection, version_id: &str) -> KnResult<Option<Value>> {
    db.query_row(
        "SELECT v.version_id,v.node_id,v.parents,v.value,v.created_at, \
         (SELECT json_extract(value,'$') FROM settings WHERE key='syncContentOrigin:'||v.version_id) AS origin_name \
         FROM sync_content_versions v WHERE v.version_id=?1",
        [version_id],
        |r| {
            let created: Option<i64> = r.get(4)?;
            Ok(json!({
                "version_id": r.get::<_, String>(0)?,
                "node_id": r.get::<_, String>(1)?,
                "parents": r.get::<_, String>(2)?,
                "value": r.get::<_, String>(3)?,
                "created_at": created.map_or(Value::Null, |value| json!(value)),
                "origin_name": r.get::<_, Option<String>>(5)?,
            }))
        },
    )
    .optional()
    .map_err(map_sql_err)
}

pub(crate) fn decode_version_row_value(row: Value) -> KnResult<Value> {
    let stored: StoredVersionRow =
        serde_json::from_value(row).map_err(|e| KnError::Serialization(e.to_string()))?;
    decode_version_row(stored)
}

pub(crate) fn local_version(db: &Connection, node_id: &str) -> KnResult<Option<Value>> {
    let row = db
        .query_row(
            "SELECT v.version_id,v.node_id,v.parents,v.value,v.created_at, \
             (SELECT json_extract(value,'$') FROM settings WHERE key='syncContentOrigin:'||v.version_id) AS origin_name \
             FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id WHERE l.node_id=?1",
            [node_id],
            |r| {
                let created: Option<i64> = r.get(4)?;
                Ok(json!({
                    "version_id": r.get::<_, String>(0)?,
                    "node_id": r.get::<_, String>(1)?,
                    "parents": r.get::<_, String>(2)?,
                    "value": r.get::<_, String>(3)?,
                    "created_at": created.map_or(Value::Null, |value| json!(value)),
                    "origin_name": r.get::<_, Option<String>>(5)?,
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    row.map(decode_version_row_value).transpose()
}

pub(crate) fn local_version_id(db: &Connection, node_id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT l.version_id FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id WHERE l.node_id=?1",
        [node_id],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(map_sql_err)
}

/// 版本图检查：对齐桌面 `inspectStoredVersions`，返回 `(heads, missing)`。
pub(crate) fn inspect_versions(
    db: &Connection,
    node_id: &str,
    version_hash: VersionHash,
) -> KnResult<(Vec<Value>, Vec<String>)> {
    let mut stmt = db
        .prepare("SELECT version_id,node_id,parents,created_at FROM sync_content_versions WHERE node_id=?1")
        .map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([node_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut graph = Vec::new();
    for row in mapped {
        let (id, nid, parents_text, created_at) = row.map_err(map_sql_err)?;
        let parents: Value =
            serde_json::from_str(&parents_text).map_err(|_| invalid("卡片版本父链无效。"))?;
        graph.push(json!({
            "id": id,
            "nodeId": nid,
            "parents": parents,
            "createdAt": created_at,
        }));
    }
    drop(stmt);
    let plan = crate::mobile_content_receive::plan_content_inspect(&json!({
        "nodeId": node_id,
        "rows": graph,
    }))?;
    let missing: Vec<String> = plan
        .get("missing")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let head_ids: Vec<String> = plan
        .get("headIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut rows = Vec::new();
    for id in &head_ids {
        if let Some(row) = version_row_json(db, id)? {
            rows.push(row);
        }
    }
    let heads_plan = crate::mobile_content_receive::plan_content_inspect_heads(
        &json!({
            "nodeId": node_id,
            "ids": head_ids,
            "rows": rows,
        }),
        version_hash,
    )?;
    let heads = heads_plan
        .get("heads")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok((heads, missing))
}

/// 对齐桌面 `ContentJournal.insert`：已存在不重复插入，按序推进序号并写入版本与来源名。
pub(crate) fn insert_version(db: &Connection, version: &Value) -> KnResult<bool> {
    let id = version
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid("卡片版本编号无效。"))?;
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_content_versions WHERE version_id=?1)",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if exists {
        return Ok(false);
    }
    let node_id = version
        .get("nodeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let parents = version.get("parents").cloned().unwrap_or_else(|| json!([]));
    let value = version.get("value").cloned().unwrap_or(Value::Null);
    let sequence = setting_or_null(db, "syncContentSequence")?;
    let next = js_to_number(Some(&sequence)) + 1.0;
    if !next.is_finite() || next.fract() != 0.0 || next.abs() > MAX_SAFE_INTEGER || next <= 0.0 {
        return Err(invalid("内容版本序号超出范围"));
    }
    let seq = next as i64;
    let clear = local_clear_id(db, node_id)?;
    let stored = stored_value(&value, clear.as_deref());
    let created_at = version
        .get("createdAt")
        .cloned()
        .unwrap_or_else(|| json!(now_ms()));
    let origin = version
        .get("originDeviceName")
        .cloned()
        .unwrap_or(Value::Null);
    let writes = vec![
        json!({
            "type": "insertVersion",
            "versionId": id,
            "nodeId": node_id,
            "parentsJson": js_json_value(&parents),
            "valueJson": js_json_value(&stored),
            "createdAt": created_at,
            "seq": seq,
            "originDeviceName": origin,
        }),
        json!({"type": "setSetting", "key": "syncContentSequence", "value": seq}),
    ];
    crate::mobile_content_journal::apply_writes(db, &writes)?;
    Ok(true)
}
