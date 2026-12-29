//! 挂载库普通同步事件流的纯计划入口：不访问数据库，依据调用方给出的索引、流窗口与日志行，给出与数据库入口同源的决定。
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) const SCHEDULE_SESSION: &str = "sync-schedule-v1";
pub(super) const PRIORITY_SESSION: &str = "sync-priority-v1";
pub(super) const SCHEDULE_PREFIX: &str = "schedule:";
pub(super) const PRIORITY_PREFIX: &str = "schedule:priority:";
pub(super) const MAX_LIMIT: i64 = 5000;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
pub(super) const INVALID: &str = "同步游标无效。";
const SCHEDULE_ERR: &str = "同步排程操作无法读取。";

pub(super) fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

pub(super) fn parse_text(raw: &str) -> KnResult<Value> {
    serde_json::from_str(raw).map_err(|e| KnError::Serialization(e.to_string()))
}

pub(super) fn new_index_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 对齐桌面 `/sync/ops/stream`：仅显式 `studyChanges: 1`（或 `true`）时包含 study 事件。
fn parse_bool_flag(args: &Value) -> KnResult<bool> {
    match args.get("studyChanges") {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(Value::Number(n)) => Ok(n.as_i64() == Some(1)),
        Some(_) => Err(invalid(INVALID)),
    }
}

pub(super) fn parse_window_args(args: &Value) -> KnResult<(i64, i64, bool)> {
    let since_seq = args
        .get("sinceSeq")
        .and_then(Value::as_i64)
        .filter(|v| (0..=MAX_SAFE_INTEGER).contains(v))
        .ok_or_else(|| invalid(INVALID))?;
    let limit = args
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|v| (1..=MAX_SAFE_INTEGER).contains(v))
        .ok_or_else(|| invalid(INVALID))?
        .min(MAX_LIMIT);
    let study_changes = parse_bool_flag(args)?;
    Ok((since_seq, limit, study_changes))
}

pub(super) fn js_or<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    if value.is_empty() {
        fallback
    } else {
        value
    }
}

pub(super) fn opt_text(value: Option<&str>) -> Value {
    match value {
        Some(text) if !text.is_empty() => json!(text),
        _ => Value::Null,
    }
}

pub(super) fn opt_undone(value: Option<i64>) -> Value {
    match value {
        Some(at) if at != 0 => json!(at),
        _ => Value::Null,
    }
}

pub(super) struct ReviewRow {
    pub(super) id: String,
    pub(super) node_id: String,
    pub(super) reviewed_at: i64,
    pub(super) rating: Option<i64>,
    pub(super) version: Option<String>,
    pub(super) before: Option<String>,
    pub(super) after: Option<String>,
    pub(super) details: Option<String>,
    pub(super) undone: Option<i64>,
}

pub(super) fn review_ops_from_rows(rows: Vec<ReviewRow>) -> HashMap<String, Value> {
    let mut ops = HashMap::new();
    for row in rows {
        let op = json!({
            "id": row.id, "kind": "fsrs", "nodeId": row.node_id, "reviewedAt": row.reviewed_at,
            "rating": row.rating, "action": Value::Null,
            "algorithmVersion": opt_text(row.version.as_deref()),
            "beforeState": js_or(row.before.as_deref().unwrap_or(""), "null"),
            "afterState": js_or(row.after.as_deref().unwrap_or(""), "null"),
            "details": js_or(row.details.as_deref().unwrap_or(""), "{}"),
            "undoneAt": opt_undone(row.undone),
        });
        ops.insert(row.id, op);
    }
    ops
}

pub(super) struct ReadingRow {
    pub(super) id: String,
    pub(super) node_id: String,
    pub(super) reviewed_at: i64,
    pub(super) action: Option<String>,
    pub(super) before: Option<String>,
    pub(super) after: Option<String>,
    pub(super) undone: Option<i64>,
}

pub(super) fn reading_ops_from_rows(rows: Vec<ReadingRow>) -> HashMap<String, Value> {
    let mut ops = HashMap::new();
    for row in rows {
        let op = json!({
            "id": row.id, "kind": "reading", "nodeId": row.node_id, "reviewedAt": row.reviewed_at,
            "rating": Value::Null, "action": opt_text(row.action.as_deref()),
            "algorithmVersion": Value::Null,
            "beforeState": js_or(row.before.as_deref().unwrap_or(""), "null"),
            "afterState": js_or(row.after.as_deref().unwrap_or(""), "null"),
            "details": "{}",
            "undoneAt": opt_undone(row.undone),
        });
        ops.insert(row.id, op);
    }
    ops
}

pub(super) struct ScheduleRow {
    pub(super) id: String,
    pub(super) node_id: String,
    pub(super) reviewed_at: i64,
    pub(super) before: String,
    pub(super) after: String,
}

pub(super) fn schedule_ops_from_rows(rows: Vec<ScheduleRow>) -> KnResult<HashMap<String, Value>> {
    let schedule_err = || KnError::Storage(SCHEDULE_ERR.to_owned());
    let mut ops = HashMap::new();
    for row in rows {
        let envelope = parse_text(&row.after).map_err(|_| schedule_err())?;
        let schedule = envelope["schedule"].as_str().ok_or_else(schedule_err)?;
        let details = envelope["details"].as_str().ok_or_else(schedule_err)?;
        let parsed = parse_text(details).map_err(|_| schedule_err())?;
        let action = opt_text(parsed["action"].as_str());
        let op = json!({
            "id": row.id, "kind": "schedule", "nodeId": row.node_id, "reviewedAt": row.reviewed_at,
            "rating": Value::Null, "action": action, "algorithmVersion": Value::Null,
            "beforeState": row.before, "afterState": schedule, "details": details,
            "undoneAt": Value::Null,
        });
        ops.insert(row.id, op);
    }
    Ok(ops)
}

pub(super) struct MemoryRow {
    pub(super) id: String,
    pub(super) scope: String,
    pub(super) a_id: String,
    pub(super) b_id: String,
    pub(super) state: String,
    pub(super) payload: String,
    pub(super) updated_at: i64,
}

pub(super) fn memory_ops_from_rows(rows: Vec<MemoryRow>) -> KnResult<HashMap<String, Value>> {
    let mut result = HashMap::new();
    for row in rows {
        let payload: Value =
            serde_json::from_str(js_or(&row.payload, "{}")).map_err(|_| invalid(INVALID))?;
        let scope = if row.scope == "relation" && payload["kind"] == "sibling" {
            "sibling"
        } else {
            row.scope.as_str()
        };
        let after =
            json!({"scope":scope,"a":row.a_id,"b":row.b_id,"state":row.state,"payload":payload});
        let op = json!({"id":row.id,"kind":"memory","nodeId":row.a_id,
            "reviewedAt":row.updated_at,"beforeState":"{}","afterState":after.to_string(),
            "details":"{}","rating":null,"action":row.scope,"algorithmVersion":null,"undoneAt":null});
        result.insert(row.id, op);
    }
    Ok(result)
}

pub(super) fn order_ops(
    ids: &[String],
    review: &mut HashMap<String, Value>,
    reading: &mut HashMap<String, Value>,
    schedule: &mut HashMap<String, Value>,
    priority: &mut HashMap<String, Value>,
    memory: &mut HashMap<String, Value>,
) -> Vec<Value> {
    let mut ordered = Vec::new();
    for id in ids {
        if let Some(op) = review.remove(id) {
            ordered.push(op);
            continue;
        }
        if let Some(op) = reading.remove(id) {
            ordered.push(op);
            continue;
        }
        if let Some(op) = schedule.remove(id) {
            ordered.push(op);
            continue;
        }
        if let Some(op) = priority.remove(id).or_else(|| memory.remove(id)) {
            ordered.push(op);
        }
    }
    ordered
}

pub(super) fn required_text(args: &Value, key: &str) -> KnResult<String> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| invalid(INVALID))
}

fn row_text(row: &Value, key: &str) -> Option<String> {
    match row.get(key) {
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Null) | None => None,
        Some(other) => Some(other.to_string()),
    }
}

fn row_required_text(row: &Value, key: &str) -> KnResult<String> {
    row_text(row, key).ok_or_else(|| invalid(INVALID))
}

fn row_i64(row: &Value, key: &str) -> Option<i64> {
    row.get(key).and_then(Value::as_i64)
}

fn row_required_i64(row: &Value, key: &str) -> KnResult<i64> {
    row_i64(row, key).ok_or_else(|| invalid(INVALID))
}

fn json_rows<'a>(args: &'a Value, key: &str) -> KnResult<&'a [Value]> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(rows)) => Ok(rows),
        Some(_) => Err(invalid(INVALID)),
    }
}

fn parse_review_rows(rows: &[Value]) -> KnResult<Vec<ReviewRow>> {
    rows.iter()
        .map(|row| {
            Ok(ReviewRow {
                id: row_required_text(row, "event_id")?,
                node_id: row_required_text(row, "node_id")?,
                reviewed_at: row_required_i64(row, "reviewed_at")?,
                rating: row_i64(row, "rating"),
                version: row_text(row, "algorithm_version"),
                before: row_text(row, "before_state"),
                after: row_text(row, "after_state"),
                details: row_text(row, "details"),
                undone: row_i64(row, "undone_at"),
            })
        })
        .collect()
}

fn parse_reading_rows(rows: &[Value]) -> KnResult<Vec<ReadingRow>> {
    rows.iter()
        .map(|row| {
            Ok(ReadingRow {
                id: row_required_text(row, "event_id")?,
                node_id: row_required_text(row, "node_id")?,
                reviewed_at: row_required_i64(row, "reviewed_at")?,
                action: row_text(row, "action"),
                before: row_text(row, "before_state"),
                after: row_text(row, "after_state"),
                undone: row_i64(row, "undone_at"),
            })
        })
        .collect()
}

fn parse_schedule_rows(rows: &[Value]) -> KnResult<Vec<ScheduleRow>> {
    rows.iter()
        .map(|row| {
            Ok(ScheduleRow {
                id: row_required_text(row, "event_id")?,
                node_id: row_required_text(row, "node_id")?,
                reviewed_at: row_required_i64(row, "reviewed_at")?,
                before: row_required_text(row, "before_state")?,
                after: row_required_text(row, "after_state")?,
            })
        })
        .collect()
}

fn parse_memory_rows(rows: &[Value]) -> KnResult<Vec<MemoryRow>> {
    rows.iter()
        .map(|row| {
            Ok(MemoryRow {
                id: row_required_text(row, "event_id")?,
                scope: row_required_text(row, "scope")?,
                a_id: row_required_text(row, "a_id")?,
                b_id: row_required_text(row, "b_id")?,
                state: row_required_text(row, "state")?,
                payload: row_text(row, "payload").unwrap_or_default(),
                updated_at: row_required_i64(row, "updated_at")?,
            })
        })
        .collect()
}

fn window_from_rows(
    rows: &[Value],
    since_seq: i64,
    limit: i64,
    study_changes: bool,
) -> KnResult<(Vec<String>, i64, bool)> {
    let mut items: Vec<(i64, String)> = Vec::new();
    for row in rows {
        let seq = row_required_i64(row, "seq")?;
        let id = row_required_text(row, "event_id")?;
        let kind = row.get("kind").and_then(Value::as_str).unwrap_or("");
        if seq <= since_seq || (!study_changes && kind == "study") {
            continue;
        }
        items.push((seq, id));
    }
    items.sort_by_key(|(seq, _)| *seq);
    let more = items.len() as i64 > limit;
    let page: Vec<(i64, String)> = items.into_iter().take(limit as usize).collect();
    let next_seq = page.last().map(|(seq, _)| *seq).unwrap_or(since_seq);
    Ok((page.into_iter().map(|(_, id)| id).collect(), next_seq, more))
}

fn collect_ops_from_args(args: &Value, ids: &[String]) -> KnResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut review = review_ops_from_rows(parse_review_rows(json_rows(args, "reviewRows")?)?);
    let mut reading = reading_ops_from_rows(parse_reading_rows(json_rows(args, "readingRows")?)?);
    let mut schedule = if ids.iter().any(|id| id.starts_with(SCHEDULE_PREFIX)) {
        schedule_ops_from_rows(parse_schedule_rows(json_rows(args, "scheduleRows")?)?)?
    } else {
        HashMap::new()
    };
    let mut priority = if ids.iter().any(|id| id.starts_with(PRIORITY_PREFIX)) {
        schedule_ops_from_rows(parse_schedule_rows(json_rows(args, "priorityRows")?)?)?
    } else {
        HashMap::new()
    };
    let mut memory = memory_ops_from_rows(parse_memory_rows(json_rows(args, "memoryRows")?)?)?;
    Ok(order_ops(
        ids,
        &mut review,
        &mut reading,
        &mut schedule,
        &mut priority,
        &mut memory,
    ))
}

/// 桌面只读事件流计划：依据调用方读出的索引、流窗口与日志行，给出与 `mobileSyncIndex` 同源的决定。
pub fn plan_sync_index(args: &Value) -> KnResult<Value> {
    if let Some(index_id) = args
        .get("existingIndexId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        return Ok(json!({"indexId": index_id, "persist": false}));
    }
    if args
        .get("readOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Ok(json!({"indexId": null, "persist": false}));
    }
    Ok(json!({"indexId": new_index_id(), "persist": true}))
}

/// 桌面流最大序号归一：缺失或空值按 0 处理。
pub fn plan_sync_ops_stream_max(args: &Value) -> KnResult<Value> {
    match args.get("maxSeq") {
        None | Some(Value::Null) => Ok(json!(0)),
        Some(Value::Number(n)) => n
            .as_i64()
            .filter(|v| (0..=MAX_SAFE_INTEGER).contains(v))
            .map(|v| json!(v))
            .ok_or_else(|| invalid(INVALID)),
        Some(_) => Err(invalid(INVALID)),
    }
}

/// 桌面 `/sync/ops/stream` 计划：校验分页参数、处理 indexId 重置、按序组装事件，不访问数据库。
pub fn plan_sync_ops_stream(args: &Value) -> KnResult<Value> {
    let (since_seq, limit, study_changes) = parse_window_args(args)?;
    let client_index = match args.get("indexId") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(invalid(INVALID)),
    };
    let (stream_index, persist_index) = match args
        .get("existingIndexId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        Some(existing) => (existing.to_owned(), false),
        None => (new_index_id(), true),
    };
    if let Some(client) = client_index.as_deref() {
        if !client.is_empty() && client != stream_index {
            return Ok(json!({
                "indexId": stream_index, "persistIndex": persist_index,
                "ops": [], "nextSeq": 0, "reset": true, "more": false,
            }));
        }
    }
    let (ids, next_seq, more) = window_from_rows(
        json_rows(args, "streamRows")?,
        since_seq,
        limit,
        study_changes,
    )?;
    let ops = collect_ops_from_args(args, &ids)?;
    Ok(json!({
        "indexId": stream_index, "persistIndex": persist_index,
        "ops": ops, "nextSeq": next_seq, "more": more,
    }))
}

/// 桌面对端游标计划：校验设备与索引标识，写入时按只增不减归一，读回当前序号。
pub fn plan_sync_cursor(args: &Value) -> KnResult<Value> {
    let _ = required_text(args, "deviceId")?;
    let _ = required_text(args, "indexId")?;
    let current = row_i64(args, "currentSeq")
        .filter(|v| (0..=MAX_SAFE_INTEGER).contains(v))
        .unwrap_or(0);
    let now = row_i64(args, "now").unwrap_or(0);
    let has_seq = args.get("hasSeq").and_then(Value::as_bool).unwrap_or(false);
    if !has_seq {
        return Ok(json!({"seq": current, "write": false, "storedSeq": current, "now": now}));
    }
    let raw = args.get("seq").cloned().unwrap_or(Value::Null);
    let Some(target) = raw.as_i64().filter(|v| (0..=MAX_SAFE_INTEGER).contains(v)) else {
        let echo = match raw {
            Value::Number(_) => raw,
            _ => Value::Null,
        };
        return Ok(json!({"seq": echo, "write": false, "storedSeq": current, "now": now}));
    };
    Ok(json!({
        "seq": target, "write": true, "storedSeq": current.max(target), "now": now,
    }))
}
