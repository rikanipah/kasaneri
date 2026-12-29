//! 挂载端内容删除/恢复执行：版本读取、接收与检查（由 `mobile_content_deletion_exec` 拆分子模块）。
use super::*;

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

pub(crate) fn local_version_ids(db: &Connection, node_id: &str) -> KnResult<Value> {
    let row: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT version_id,applied_version_id FROM sync_content_local WHERE node_id=?1",
            [node_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(row.map_or(
        Value::Null,
        |(version_id, applied)| json!({"version_id": version_id, "applied_version_id": applied}),
    ))
}

pub(crate) fn read_versions(db: &Connection, ids: &[String]) -> KnResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let value = crate::mobile_content_journal::read(db, &json!({"ids": ids}))?;
    Ok(value.as_array().cloned().unwrap_or_default())
}

pub(crate) fn read_existing_version_ids(db: &Connection, ids: &[String]) -> KnResult<Vec<String>> {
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

pub(crate) fn read_cleared_node_ids(db: &Connection, node_ids: &[String]) -> KnResult<Vec<String>> {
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

/// 对齐桌面 `journal.receive`：接收给定版本入列、推进序号并进入待应用队列。
pub(crate) fn receive_versions(
    db: &Connection,
    versions: &[Value],
    version_hash: VersionHash,
) -> KnResult<()> {
    if versions.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = versions
        .iter()
        .filter_map(|v| v.get("id").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    let node_ids: Vec<String> = versions
        .iter()
        .filter_map(|v| v.get("nodeId").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    let existing = read_existing_version_ids(db, &ids)?;
    let clear_ids = read_cleared_node_ids(db, &node_ids)?;
    let plan = crate::mobile_content_receive::plan_content_receive(
        &json!({
            "now": now_ms(),
            "sequence": setting_or_null(db, "syncContentSequence")?,
            "existing": existing,
            "clearIds": clear_ids,
            "versions": versions,
        }),
        version_hash,
    )?;
    let writes = plan
        .get("writes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    crate::mobile_content_journal::apply_writes(db, &writes)?;
    Ok(())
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
