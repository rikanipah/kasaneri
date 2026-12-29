//! 挂载端内容同步日志：脏节点捕获、全量准备与回收（由 `mobile_content_journal` 拆分子模块）。
use super::*;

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
                Ok(json!({
                    "version_id": r.get::<_, String>(0)?,
                    "node_id": r.get::<_, String>(1)?,
                    "parents": r.get::<_, String>(2)?,
                    "value": r.get::<_, String>(3)?,
                    "created_at": r.get::<_, i64>(4)?,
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
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sql_err)?;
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

pub(crate) fn capture(
    db: &mut Connection,
    limit: i64,
    version_hash: VersionHash,
) -> KnResult<Vec<Value>> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut stmt = tx
        .prepare("SELECT node_id FROM sync_content_dirty ORDER BY node_id LIMIT ?1")
        .map_err(map_sql_err)?;
    let node_ids: Vec<String> = stmt
        .query_map([limit], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sql_err)?;
    drop(stmt);
    if node_ids.is_empty() {
        return Ok(Vec::new());
    }
    ensure_sequence(&tx)?;
    let mut nodes = Vec::with_capacity(node_ids.len());
    for id in &node_ids {
        nodes.push(capture_node_input(&tx, id)?);
    }
    let plan = crate::plan_content_capture_dirty(
        &json!({
            "now": now_ms(),
            "published": false,
            "ascending": true,
            "deviceName": setting_or_null(&tx, "syncDeviceName")?,
            "sequence": setting_or_null(&tx, "syncContentSequence")?,
            "nodes": nodes,
        }),
        version_hash,
    )?;
    let writes = plan
        .get("writes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    apply_writes(&tx, &writes)?;
    let versions = plan
        .get("versions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    tx.commit().map_err(map_sql_err)?;
    Ok(versions)
}

pub(crate) fn capture_dirty(
    db: &mut Connection,
    args: &Value,
    version_hash: VersionHash,
) -> KnResult<Value> {
    let limit = args
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_CAPTURE_LIMIT)
        .min(DEFAULT_CAPTURE_LIMIT);
    let versions = capture(db, limit, version_hash)?;
    let more: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM sync_content_dirty)", [], |r| {
            r.get(0)
        })
        .map_err(map_sql_err)?;
    let mut report = json!({"captured": versions.len(), "hasMore": more});
    if args["summaryOnly"] != true {
        report["versions"] = Value::Array(versions);
    }
    Ok(report)
}

pub(crate) fn prepare_full(db: &mut Connection, version_hash: VersionHash) -> KnResult<Value> {
    let writes = crate::mobile_content_write::plan_content_prepare(&json!({}))?["writes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut queued = 0u64;
    let mut peer_cursors = 0u64;
    for write in &writes {
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let changes = apply_writes(&tx, std::slice::from_ref(write))?;
        tx.commit().map_err(map_sql_err)?;
        match write.get("type").and_then(Value::as_str) {
            Some("queueAllActiveDirty") => queued = changes,
            Some("deleteAllPeerSeq") => peer_cursors = changes,
            _ => {}
        }
    }
    let mut captured = 0usize;
    loop {
        let has_any: bool = db
            .query_row("SELECT EXISTS(SELECT 1 FROM sync_content_dirty)", [], |r| {
                r.get(0)
            })
            .map_err(map_sql_err)?;
        if !has_any {
            break;
        }
        let versions = capture(db, DEFAULT_CAPTURE_LIMIT, version_hash)?;

        captured += versions.len();
    }
    Ok(json!({"queued": queued, "captured": captured, "peerCursors": peer_cursors}))
}

pub(crate) fn gc(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut stmt = tx
        .prepare("SELECT key,value FROM settings WHERE key GLOB 'syncContentAck:*'")
        .map_err(map_sql_err)?;
    let mut receipts = Vec::new();
    let mapped = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(map_sql_err)?;
    for row in mapped {
        let (key, raw) = row.map_err(map_sql_err)?;
        let peer_id = key.strip_prefix("syncContentAck:").unwrap_or("").to_owned();
        let value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
        receipts.push(json!({"peerId": peer_id, "value": value}));
    }
    drop(stmt);
    let peers: Vec<String> = args
        .get("requiredPeerIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let index = if peers.is_empty() {
        Value::Null
    } else {
        json!(index_id(&tx)?)
    };
    let base = json!({
        "requiredPeerIds": args.get("requiredPeerIds").cloned().unwrap_or(json!([])),
        "receipts": receipts,
        "indexId": index,
        "olderThanMs": args.get("olderThanMs").cloned().unwrap_or(json!(90 * 86_400_000_i64)),
        "limit": args.get("limit"),
        "now": now_ms(),
    });
    let first = crate::mobile_content_write::plan_content_gc(&base)?;
    if first.get("status").and_then(Value::as_str) != Some("ready") {
        return Ok(
            json!({"nodes": 0, "versions": 0, "skipped": first.get("skipped").cloned().unwrap_or(json!(""))}),
        );
    }
    let before = first.get("before").and_then(Value::as_f64).unwrap_or(0.0);
    let confirmed = first.get("confirmed").and_then(Value::as_i64).unwrap_or(0);
    let limit = first.get("limit").and_then(Value::as_i64).unwrap_or(500);
    let mut stmt = tx
        .prepare(
            "SELECT v.node_id AS nodeId FROM sync_content_versions v \
             WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=v.node_id) \
             GROUP BY v.node_id \
             HAVING count(*)=sum(CASE WHEN v.created_at<=?1 AND COALESCE(v.seq,0)<=?2 THEN 1 ELSE 0 END) \
             LIMIT ?3",
        )
        .map_err(map_sql_err)?;
    let orphans: Vec<Value> = stmt
        .query_map(params![before, confirmed, limit], |r| {
            Ok(json!({"nodeId": r.get::<_, String>(0)?}))
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sql_err)?;
    drop(stmt);
    if orphans.is_empty() {
        return Ok(json!({"nodes": 0, "versions": 0, "skipped": ""}));
    }
    let mut second_args = base;
    second_args["orphans"] = Value::Array(orphans.clone());
    let plan = crate::mobile_content_write::plan_content_gc(&second_args)?;
    let writes = plan
        .get("writes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let versions = apply_writes(&tx, &writes)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"nodes": orphans.len(), "versions": versions, "skipped": ""}))
}

pub(crate) fn index(db: &Connection) -> KnResult<Value> {
    Ok(json!({"indexId": index_id(db)?}))
}
