//! 只重放当前库已具备依赖的暂存事件，不把本地待决正文传回 JNI。
use super::{
    forbidden_fsrs7, invalid, map_sql_err, now_millis, op_id, remember_discarded_event, run_batch,
    valid_incoming,
};
use kn_kernel::KnResult;
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};

// 与桌面 readPendingSyncOps 相同的依赖筛选；先筛选再限量，缺卡不得挤占整页。
const READY: &str = r#"SELECT p.key,p.value FROM settings p LEFT JOIN nodes n ON n.id=p.value->>'nodeId'
    WHERE p.key GLOB 'syncPendingOp:*' AND CASE p.value->>'kind'
      WHEN 'memory' THEN CASE WHEN p.value->>'afterState'->>'scope' IN ('relation','sibling','prerequisite') THEN
        (n.id IS NOT NULL AND EXISTS(SELECT 1 FROM nodes WHERE id=p.value->>'afterState'->>'b'))
        OR EXISTS(WITH endpoints(id) AS (VALUES (p.value->>'nodeId'),(p.value->>'afterState'->>'b'))
          SELECT 1 FROM endpoints e WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE id=e.id)
            AND NOT EXISTS(SELECT 1 FROM sync_content_pending WHERE node_id=e.id)
            AND (EXISTS(SELECT 1 FROM trash WHERE node_id=e.id AND purged_at IS NOT NULL)
              OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
                WHERE l.node_id=e.id AND v.value='null')))
        ELSE EXISTS(SELECT 1 FROM nodes WHERE id=p.value->>'afterState'->>'b')
        OR EXISTS(SELECT 1 FROM memory_events WHERE scope='system_card_parent' AND a_id=p.value->>'nodeId'
          AND (updated_at,event_id)>=(p.value->>'reviewedAt',p.value->>'id'))
        OR (NOT EXISTS(SELECT 1 FROM sync_content_pending WHERE node_id=p.value->>'afterState'->>'b')
          AND (EXISTS(SELECT 1 FROM trash WHERE node_id=p.value->>'afterState'->>'b' AND purged_at IS NOT NULL)
            OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
              WHERE l.node_id=p.value->>'afterState'->>'b' AND v.value='null'))) END
      WHEN 'fsrs' THEN EXISTS(SELECT 1 FROM review_cards WHERE node_id=n.id)
      ELSE EXISTS(SELECT 1 FROM reading_state WHERE node_id=n.id) END
    ORDER BY json_extract(p.value,'$.reviewedAt'),p.rowid LIMIT 5000"#;

const RETIRED: &str = r#"SELECT p.key,p.value FROM settings p WHERE p.key GLOB 'syncPendingOp:*'
 AND (p.value->>'kind'<>'memory' OR p.value->>'afterState'->>'scope'='system_card_parent')
 AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=p.value->>'nodeId')
 AND EXISTS(SELECT 1 FROM trash t WHERE t.node_id=p.value->>'nodeId' AND t.purged_at IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM sync_content_pending c WHERE c.node_id=p.value->>'nodeId')
 ORDER BY p.rowid LIMIT 5000"#;

fn rows(db: &Connection, sql: &str) -> KnResult<Vec<Value>> {
    let mut stmt = db.prepare(sql).map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut ops = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let key: String = row.get(0).map_err(map_sql_err)?;
        let raw: String = row.get(1).map_err(map_sql_err)?;
        let op: Value = serde_json::from_str(&raw).map_err(|_| invalid("同步数据无效。"))?;
        if !valid_incoming(&op)
            || forbidden_fsrs7(&op)
            || key.strip_prefix("syncPendingOp:") != op_id(&op)
        {
            return Err(invalid("暂存事件与编号不一致。"));
        }
        ops.push(op);
    }
    Ok(ops)
}

pub(crate) fn replay(db: &mut Connection) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let retired = rows(&tx, RETIRED)?;
    for op in &retired {
        let id = op_id(op).ok_or_else(|| invalid("同步数据无效。"))?;
        let node = op["nodeId"]
            .as_str()
            .ok_or_else(|| invalid("同步数据无效。"))?;
        remember_discarded_event(&tx, id, node)?;
        super::clear_pending(&tx, id)?;
    }
    let ops = rows(&tx, READY)?;
    // 不把本轮连接的设备误记为历史事件来源；冲突来源取自待决事件首次入站时另存的记录。
    let result = if ops.is_empty() {
        super::sweep_pending_sources(&tx)?;
        json!({"applied":0,"conflicts":[]})
    } else {
        run_batch(&tx, &ops, now_millis().saturating_add(120_000), None)?
    };
    let summary = json!({"applied":result["applied"],"retired":retired.len(),"conflicts":result["conflicts"].as_array().map_or(0,Vec::len)});
    tx.commit().map_err(map_sql_err)?;
    Ok(summary)
}
