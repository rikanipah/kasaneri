//! 挂载端内容应用执行：脏节点捕获（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 脏节点捕获 ----------

pub(crate) fn capture_node_input(db: &Connection, node_id: &str) -> KnResult<Value> {
    let row = db
        .query_row(
            "SELECT kind,parent_id,source_id,title,content,answer,content_objects,answer_objects,anchor,position,priority,deleted_at FROM nodes WHERE id=?1",
            [node_id],
            |r| {
                Ok(json!({
                    "kind": r.get::<_, String>(0)?,
                    "parent_id": r.get::<_, Option<String>>(1)?,
                    "source_id": r.get::<_, Option<String>>(2)?,
                    "title": r.get::<_, String>(3)?,
                    "content": r.get::<_, String>(4)?,
                    "answer": r.get::<_, String>(5)?,
                    "content_objects": r.get::<_, Option<String>>(6)?,
                    "answer_objects": r.get::<_, Option<String>>(7)?,
                    "anchor": r.get::<_, Option<String>>(8)?,
                    "position": sql_value_to_json(r.get::<_, rusqlite::types::Value>(9)?),
                    "priority": sql_value_to_json(r.get::<_, rusqlite::types::Value>(10)?),
                    "deleted_at": r.get::<_, Option<String>>(11)?,
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let local = db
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
    let mut stmt = db
        .prepare("SELECT version_id FROM sync_content_versions WHERE node_id=?1")
        .map_err(map_sql_err)?;
    let existing: Vec<String> = stmt
        .query_map([node_id], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    let todo_start = setting_or_null(db, &format!("todoStart:{node_id}"))?;
    let todo_adjustment = setting_or_null(db, &format!("todoAdjustment:{node_id}"))?;
    let kind_transition = setting_or_null(db, &format!("kindTransition:{node_id}"))?;
    let reading = db
        .query_row(
            "SELECT enabled,last_read_at,due_at FROM reading_state WHERE node_id=?1",
            [node_id],
            |r| {
                Ok(json!({
                    "enabled": sql_value_to_json(r.get::<_, rusqlite::types::Value>(0)?),
                    "last_read_at": sql_value_to_json(r.get::<_, rusqlite::types::Value>(1)?),
                    "due_at": sql_value_to_json(r.get::<_, rusqlite::types::Value>(2)?),
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let at = todo_adjustment
        .get("cycle")
        .and_then(|c| c.get("at"))
        .and_then(Value::as_i64);
    let todo_event = match at {
        Some(at) => db
            .query_row(
                "SELECT event_id,after_state FROM reading_log WHERE node_id=?1 AND reviewed_at=?2 AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1",
                params![node_id, at],
                |r| {
                    Ok(json!({
                        "event_id": r.get::<_, String>(0)?,
                        "after_state": r.get::<_, String>(1)?,
                    }))
                },
            )
            .optional()
            .map_err(map_sql_err)?,
        None => None,
    };
    Ok(json!({
        "nodeId": node_id,
        "row": row,
        "local": local,
        "existing": existing,
        "settings": {
            "todoStart": todo_start,
            "todoAdjustment": todo_adjustment,
            "kindTransition": kind_transition,
        },
        "clearId": local_clear_id(db, node_id)?,
        "reading": reading,
        "todoEvent": todo_event,
    }))
}

/// 对齐桌面 `captureIfDirty(nodeId)`：仅捕获指定脏节点。
pub(crate) fn capture_if_dirty(
    db: &Connection,
    node_id: &str,
    version_hash: VersionHash,
) -> KnResult<()> {
    let dirty: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_content_dirty WHERE node_id=?1)",
            [node_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !dirty {
        return Ok(());
    }
    let node = capture_node_input(db, node_id)?;
    let plan = crate::mobile_content_write_capture::plan_content_capture_dirty(
        &json!({
            "now": now_ms(),
            "published": false,
            "ascending": true,
            "deviceName": setting_or_null(db, "syncDeviceName")?,
            "sequence": setting_or_null(db, "syncContentSequence")?,
            "nodes": [node],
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
