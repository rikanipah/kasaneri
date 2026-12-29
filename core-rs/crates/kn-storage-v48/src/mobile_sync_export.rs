//! 挂载库普通同步事件流第一阶段：本机索引标识、按序导出 review/reading/study 操作与对端游标读写。
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashMap;

#[path = "mobile_sync_export_plan.rs"]
mod plan;
use plan::{
    invalid, memory_ops_from_rows, new_index_id, order_ops, parse_text, parse_window_args,
    reading_ops_from_rows, required_text, review_ops_from_rows, schedule_ops_from_rows, MemoryRow,
    ReadingRow, ReviewRow, ScheduleRow, INVALID, PRIORITY_PREFIX, PRIORITY_SESSION,
    SCHEDULE_PREFIX, SCHEDULE_SESSION,
};
pub use plan::{plan_sync_cursor, plan_sync_index, plan_sync_ops_stream, plan_sync_ops_stream_max};

const INDEX_KEY: &str = "syncOpIndexId";

fn existing_index_id(db: &Connection) -> KnResult<Option<String>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key=?1",
            [INDEX_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(raw.and_then(|text| match parse_text(&text) {
        Ok(Value::String(value)) if !value.is_empty() => Some(value),
        _ => None,
    }))
}

fn ensure_index_id(db: &Connection) -> KnResult<String> {
    if let Some(existing) = existing_index_id(db)? {
        return Ok(existing);
    }
    let created = new_index_id();
    let encoded =
        serde_json::to_string(&created).map_err(|e| KnError::Serialization(e.to_string()))?;
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![INDEX_KEY, encoded],
    )
    .map_err(map_sql_err)?;
    Ok(created)
}

fn max_seq(db: &Connection) -> KnResult<i64> {
    db.query_row("SELECT COALESCE(MAX(seq),0) FROM sync_op_stream", [], |r| {
        r.get(0)
    })
    .map_err(map_sql_err)
}

pub(crate) fn index(db: &mut Connection, _args: &Value) -> KnResult<Value> {
    if let Some(index_id) = existing_index_id(db)? {
        return Ok(json!({"indexId": index_id, "maxSeq": max_seq(db)?}));
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let index_id = ensure_index_id(&tx)?;
    let max = max_seq(&tx)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"indexId": index_id, "maxSeq": max}))
}

struct ExportRequest {
    since_seq: i64,
    limit: i64,
    study_changes: bool,
    client_index: Option<String>,
}

fn parse_export(args: &Value) -> KnResult<ExportRequest> {
    let (since_seq, limit, study_changes) = parse_window_args(args)?;
    let client_index = match args.get("clientIndexId") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(invalid(INVALID)),
    };
    Ok(ExportRequest {
        since_seq,
        limit,
        study_changes,
        client_index,
    })
}

fn window(
    db: &Connection,
    since_seq: i64,
    limit: i64,
    study_changes: bool,
) -> KnResult<(Vec<String>, i64, bool)> {
    let sql = if study_changes {
        "SELECT seq,event_id FROM sync_op_stream WHERE seq>?1 ORDER BY seq LIMIT ?2"
    } else {
        "SELECT seq,event_id FROM sync_op_stream WHERE seq>?1 AND kind<>'study' ORDER BY seq LIMIT ?2"
    };
    let mut stmt = db.prepare(sql).map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![since_seq, limit + 1], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    if rows.is_empty() {
        return Ok((Vec::new(), since_seq, false));
    }
    let more = rows.len() as i64 > limit;
    let page: Vec<(i64, String)> = rows.into_iter().take(limit as usize).collect();
    let next_seq = page.last().map(|(seq, _)| *seq).unwrap_or(since_seq);
    Ok((page.into_iter().map(|(_, id)| id).collect(), next_seq, more))
}

fn review_ops(db: &Connection, payload: &str) -> KnResult<HashMap<String, Value>> {
    let mut stmt = db
        .prepare(
            "SELECT event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at
             FROM hist.review_log WHERE event_id IN(SELECT value FROM json_each(?1))
               AND event_id NOT IN (SELECT substr(key,length('clearRatingResolved:')+1)
                 FROM settings WHERE key GLOB 'clearRatingResolved:*')",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([payload], |r| {
            Ok(ReviewRow {
                id: r.get(0)?,
                node_id: r.get(1)?,
                reviewed_at: r.get(2)?,
                rating: r.get(3)?,
                version: r.get(4)?,
                before: r.get(5)?,
                after: r.get(6)?,
                details: r.get(7)?,
                undone: r.get(8)?,
            })
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    Ok(review_ops_from_rows(rows))
}

fn reading_ops(db: &Connection, payload: &str) -> KnResult<HashMap<String, Value>> {
    let mut stmt = db
        .prepare(
            "SELECT event_id,node_id,reviewed_at,action,before_state,after_state,undone_at
             FROM hist.reading_log WHERE event_id IN(SELECT value FROM json_each(?1))",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([payload], |r| {
            Ok(ReadingRow {
                id: r.get(0)?,
                node_id: r.get(1)?,
                reviewed_at: r.get(2)?,
                action: r.get(3)?,
                before: r.get(4)?,
                after: r.get(5)?,
                undone: r.get(6)?,
            })
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    Ok(reading_ops_from_rows(rows))
}

fn schedule_ops(db: &Connection, payload: &str, session: &str) -> KnResult<HashMap<String, Value>> {
    let mut stmt = db
        .prepare(
            "SELECT event_id,node_id,reviewed_at,before_state,after_state
             FROM hist.study_operations
             WHERE session_id=?1 AND event_id IN(SELECT value FROM json_each(?2))",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![session, payload], |r| {
            Ok(ScheduleRow {
                id: r.get(0)?,
                node_id: r.get(1)?,
                reviewed_at: r.get(2)?,
                before: r.get(3)?,
                after: r.get(4)?,
            })
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    schedule_ops_from_rows(rows)
}

// memory 的事件流行由触发器写入，必须同时导出载荷，否则推进游标会漏掉关系变更。
fn memory_ops(db: &Connection, ids: &[String]) -> KnResult<HashMap<String, Value>> {
    let memory: Vec<_> = ids.iter().filter(|id| id.starts_with("memory:")).collect();
    if memory.is_empty() {
        return Ok(HashMap::new());
    }
    let mut stmt=db.prepare("SELECT event_id,scope,a_id,b_id,state,payload,updated_at FROM memory_events WHERE event_id IN (SELECT value FROM json_each(?))").map_err(map_sql_err)?;
    let mut rows = stmt
        .query([json!(memory).to_string()])
        .map_err(map_sql_err)?;
    let mut parsed = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        parsed.push(MemoryRow {
            id: row.get(0).map_err(map_sql_err)?,
            scope: row.get(1).map_err(map_sql_err)?,
            a_id: row.get(2).map_err(map_sql_err)?,
            b_id: row.get(3).map_err(map_sql_err)?,
            state: row.get(4).map_err(map_sql_err)?,
            payload: row.get(5).map_err(map_sql_err)?,
            updated_at: row.get(6).map_err(map_sql_err)?,
        });
    }
    memory_ops_from_rows(parsed)
}

pub(crate) fn collect_ops(db: &Connection, ids: &[String]) -> KnResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let payload = serde_json::to_string(ids).map_err(|e| KnError::Serialization(e.to_string()))?;
    let mut review = review_ops(db, &payload)?;
    let mut reading = reading_ops(db, &payload)?;
    let mut schedule = if ids.iter().any(|id| id.starts_with(SCHEDULE_PREFIX)) {
        schedule_ops(db, &payload, SCHEDULE_SESSION)?
    } else {
        HashMap::new()
    };
    let mut priority = if ids.iter().any(|id| id.starts_with(PRIORITY_PREFIX)) {
        schedule_ops(db, &payload, PRIORITY_SESSION)?
    } else {
        HashMap::new()
    };
    let mut memory = memory_ops(db, ids)?;
    Ok(order_ops(
        ids,
        &mut review,
        &mut reading,
        &mut schedule,
        &mut priority,
        &mut memory,
    ))
}

fn build_export(db: &Connection, index_id: &str, request: &ExportRequest) -> KnResult<Value> {
    if let Some(client) = request.client_index.as_deref() {
        if !client.is_empty() && client != index_id {
            return Ok(
                json!({"indexId": index_id, "ops": [], "nextSeq": 0, "reset": true, "more": false}),
            );
        }
    }
    let (ids, next_seq, more) =
        window(db, request.since_seq, request.limit, request.study_changes)?;
    let ops = collect_ops(db, &ids)?;
    Ok(json!({
        "indexId": index_id, "ops": ops, "nextSeq": next_seq, "more": more,
    }))
}

pub(crate) fn export_ops(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let request = parse_export(args)?;
    if let Some(index_id) = existing_index_id(db)? {
        return build_export(db, &index_id, &request);
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let index_id = ensure_index_id(&tx)?;
    let result = build_export(&tx, &index_id, &request)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(result)
}

fn read_cursor(db: &Connection, device_id: &str, index_id: &str) -> KnResult<i64> {
    let value: Option<i64> = db
        .query_row(
            "SELECT seq FROM sync_op_peer_cursor WHERE device_id=?1 AND index_id=?2",
            params![device_id, index_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(value.unwrap_or(0))
}

pub(crate) fn cursor(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let device_id = required_text(args, "deviceId")?;
    let index_id = required_text(args, "indexId")?;
    let target = match args.get("seq") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => Some(
            n.as_i64()
                .filter(|v| *v >= 0)
                .ok_or_else(|| invalid(INVALID))?,
        ),
        Some(_) => return Err(invalid(INVALID)),
    };
    let Some(target) = target else {
        let current = read_cursor(db, &device_id, &index_id)?;
        return Ok(json!({"seq": current}));
    };
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let current = advance_cursor(&tx, &device_id, &index_id, target)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"seq": current}))
}

pub(crate) fn advance_cursor(
    tx: &Connection,
    device_id: &str,
    index_id: &str,
    target: i64,
) -> KnResult<i64> {
    tx.execute(
        "INSERT INTO sync_op_peer_cursor(device_id,index_id,seq,updated_at) VALUES(?1,?2,?3,?4)
         ON CONFLICT(device_id,index_id) DO UPDATE SET seq=MAX(seq,excluded.seq),updated_at=excluded.updated_at",
        params![device_id, index_id, target, now_millis()],
    )
    .map_err(map_sql_err)?;
    read_cursor(tx, device_id, index_id)
}

#[cfg(test)]
#[path = "mobile_sync_export_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mobile_sync_export_plan_tests.rs"]
mod plan_tests;
