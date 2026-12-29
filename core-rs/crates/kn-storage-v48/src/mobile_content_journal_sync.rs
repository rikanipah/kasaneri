//! 挂载端内容同步日志：接收、确认与入队写入（由 `mobile_content_journal` 拆分子模块）。
use super::*;

pub(crate) fn receive(
    db: &mut Connection,
    args: &Value,
    version_hash: VersionHash,
) -> KnResult<Value> {
    let versions = args
        .get("versions")
        .and_then(Value::as_array)
        .filter(|items| items.len() <= 200)
        .ok_or_else(|| invalid("收到无效的卡片版本。"))?;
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
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    ensure_sequence(&tx)?;
    let existing = read_existing_version_ids(&tx, &ids)?;
    let clear_ids = read_cleared_node_ids(&tx, &node_ids)?;
    let sequence = setting_or_null(&tx, "syncContentSequence")?;
    let plan = crate::plan_content_receive(
        &json!({
            "now": now_ms(),
            "sequence": sequence,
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
    let inserted = writes
        .iter()
        .filter(|w| w.get("type").and_then(Value::as_str) == Some("insertVersion"))
        .count();
    apply_writes(&tx, &writes)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"received": inserted}))
}

pub(crate) fn ack(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let current = index_id(&tx)?;
    let sequence = setting_or_null(&tx, "syncContentSequence")?;
    let mut stmt = tx
        .prepare("SELECT key,value FROM settings WHERE key GLOB 'syncContentAck:*'")
        .map_err(map_sql_err)?;
    let receipts: Vec<Value> = stmt
        .query_map([], |r| {
            Ok(json!({"key": r.get::<_, String>(0)?, "value": r.get::<_, String>(1)?}))
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sql_err)?;
    drop(stmt);
    let plan = crate::mobile_content_write::plan_content_ack(&json!({
        "deviceId": args.get("deviceId"),
        "indexId": args.get("indexId"),
        "seq": args.get("seq"),
        "currentIndexId": current,
        "sequence": sequence,
        "receipts": receipts,
    }))?;
    let ok = plan.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !ok {
        return Ok(json!({"ok": false}));
    }
    let writes = plan
        .get("writes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    apply_writes(&tx, &writes)?;
    if let Some(publish) = plan.get("publish").and_then(Value::as_i64) {
        tx.execute(
            "UPDATE sync_content_local SET applied_version_id=version_id \
             WHERE applied_version_id IS NOT version_id \
               AND version_id IN(SELECT version_id FROM sync_content_versions WHERE seq<=?1)",
            [publish],
        )
        .map_err(map_sql_err)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true}))
}

pub(crate) fn enqueue(db: &mut Connection) -> KnResult<Value> {
    let writes = crate::mobile_content_write::plan_content_enqueue(&json!({}))?["writes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let changes = apply_writes(&tx, &writes)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"changes": changes}))
}
