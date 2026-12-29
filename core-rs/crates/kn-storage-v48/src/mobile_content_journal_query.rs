//! 挂载端内容同步日志查询：版本分页、读取、缺失、游标与回执保存（由 `mobile_content_journal` 拆分子模块）。
//! 与桌面 `src/worker/handlers/sync.ts` 及 `src/data/contracts/sync-settings.ts` 的入参校验逐项对齐。
use super::*;
use crate::mobile_content_receive_validate::is_version_id;

pub(super) const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
pub(super) const PAGE_INVALID: &str = "卡片版本分页参数无效。";
pub(super) const CURSOR_INVALID: &str = "卡片版本游标参数无效。";

fn page_invalid() -> KnError {
    invalid(PAGE_INVALID)
}

fn cursor_invalid() -> KnError {
    invalid(CURSOR_INVALID)
}

/// 对齐 JS `Number.isSafeInteger`：仅接受 JSON 数字且落在安全整数范围。
fn js_safe_integer(value: Option<&Value>) -> Option<i64> {
    let Value::Number(number) = value? else {
        return None;
    };
    if let Some(v) = number.as_i64() {
        return Some(v);
    }
    if let Some(v) = number.as_u64() {
        return i64::try_from(v).ok();
    }
    let f = number.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER).then_some(f as i64)
}

/// 对齐桌面 `readSyncContentCursor` 中的 `id()`：非空字符串且长度不超过 200。
fn cursor_id(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 200)
        .map(str::to_owned)
}

/// 分页参数校验：`limit` 必填且落在 1..=200，只接受安全整数。
fn page_limit(args: &Value) -> KnResult<i64> {
    js_safe_integer(args.get("limit"))
        .filter(|n| (1..=200).contains(n))
        .ok_or_else(page_invalid)
}

pub(crate) fn list(db: &Connection, args: &Value) -> KnResult<Value> {
    let limit = match args.get("limit") {
        None | Some(Value::Null) => 200,
        Some(_) => page_limit(args)?,
    };
    if let Some(since) = args.get("since") {
        let bound = js_safe_integer(Some(since))
            .filter(|n| *n >= 0)
            .ok_or_else(page_invalid)?;
        let mut rows: Vec<Value> = Vec::new();
        let mut stmt = db
            .prepare("SELECT version_id,seq FROM sync_content_versions WHERE seq>?1 ORDER BY seq LIMIT ?2")
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map(params![bound, limit + 1], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(map_sql_err)?;
        for row in mapped {
            let (id, seq) = row.map_err(map_sql_err)?;
            rows.push(json!({"version_id": id, "seq": seq}));
        }
        return crate::plan_content_list_since(&json!({
            "since": since, "limit": limit, "rows": rows,
        }));
    }
    let after = match args.get("after") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if is_version_id(text) => Some(text.clone()),
        _ => return Err(page_invalid()),
    };
    let mut rows: Vec<Value> = Vec::new();
    let mut stmt = db
        .prepare("SELECT version_id FROM sync_content_versions WHERE version_id>?1 ORDER BY version_id LIMIT ?2")
        .map_err(map_sql_err)?;
    let mapped = stmt
        .query_map(params![after.clone().unwrap_or_default(), limit + 1], |r| {
            r.get::<_, String>(0)
        })
        .map_err(map_sql_err)?;
    for row in mapped {
        rows.push(json!({"version_id": row.map_err(map_sql_err)?}));
    }
    crate::plan_content_version_ids(&json!({
        "after": after, "limit": limit, "rows": rows,
    }))
}

pub(crate) fn read(db: &Connection, args: &Value) -> KnResult<Value> {
    let ids = crate::mobile_content_store::dedupe_ids(args.get("ids"))?;
    let mut rows: Vec<Value> = Vec::new();
    for id in &ids {
        let row = db
            .query_row(
                "SELECT v.version_id,v.node_id,v.parents,v.value,v.created_at, \
                 (SELECT json_extract(value,'$') FROM settings WHERE key='syncContentOrigin:'||v.version_id) AS origin_name \
                 FROM sync_content_versions v WHERE v.version_id=?1",
                [id],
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
        if let Some(row) = row {
            rows.push(row);
        }
    }
    crate::plan_content_read_versions(&json!({"ids": args.get("ids"), "rows": rows}))
}

pub(crate) fn missing(db: &Connection, args: &Value) -> KnResult<Value> {
    let ids = crate::mobile_content_store::dedupe_ids(args.get("ids"))?;
    let present: Vec<Value> = read_existing_version_ids(db, &ids)?
        .into_iter()
        .map(|id| json!({"id": id}))
        .collect();
    crate::plan_content_missing(&json!({"ids": args.get("ids"), "present": present}))
}

pub(crate) fn peer_seq(db: &Connection, args: &Value) -> KnResult<Value> {
    let device_id = cursor_id(args.get("deviceId")).ok_or_else(cursor_invalid)?;
    let index_id = cursor_id(args.get("indexId")).ok_or_else(cursor_invalid)?;
    let row = db
        .query_row(
            "SELECT index_id,seq FROM sync_content_peer_seq WHERE device_id=?1",
            [&device_id],
            |r| {
                Ok(json!({
                    "index_id": r.get::<_, String>(0)?,
                    "seq": r.get::<_, i64>(1)?,
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    crate::plan_content_peer_seq(&json!({
        "deviceId": device_id, "indexId": index_id, "row": row,
    }))
}

pub(crate) fn save_peer_seq(db: &Connection, args: &Value) -> KnResult<Value> {
    let plan = crate::plan_content_save_peer_seq(args)?;
    if plan.get("write").and_then(Value::as_bool) != Some(true) {
        return Err(cursor_invalid());
    }
    let device_id = plan.get("deviceId").and_then(Value::as_str).unwrap_or("");
    let index_id = plan.get("indexId").and_then(Value::as_str).unwrap_or("");
    let seq = plan.get("seq").and_then(Value::as_i64).unwrap_or(0);
    let existing = db
        .query_row(
            "SELECT index_id,seq FROM sync_content_peer_seq WHERE device_id=?1",
            [device_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    if let Some((stored_index, stored_seq)) = existing {
        if stored_index == index_id && seq < stored_seq {
            return Err(cursor_invalid());
        }
    }
    db.execute(
        "INSERT INTO sync_content_peer_seq(device_id,index_id,seq) VALUES(?1,?2,?3) \
         ON CONFLICT(device_id) DO UPDATE SET index_id=excluded.index_id,seq=excluded.seq",
        params![device_id, index_id, seq],
    )
    .map_err(map_sql_err)?;
    Ok(json!({"ok": true}))
}
