//! 内容同步日志只读纯计划与游标写入判定：版本分页、序号增量、缺失查询、版本读取与对端水位，与桌面逐字段一致。
use crate::mobile_content_write_capture::VersionHash;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use std::collections::HashSet;

const CONTENT_BATCH_SIZE: usize = 200;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const PAGE_INVALID: &str = "卡片版本分页参数无效。";
pub(crate) const BATCH_INVALID: &str = "卡片版本编号批次无效。";

#[path = "mobile_content_store_rows.rs"]
mod rows;
pub(crate) use rows::{
    decode_version_row, js_trim, normalize_origin_device_name, StoredVersionRow,
};
use rows::{js_number_json, js_to_number};

fn page_invalid() -> KnError {
    KnError::InvalidInput(PAGE_INVALID.to_owned())
}

fn batch_invalid() -> KnError {
    KnError::InvalidInput(BATCH_INVALID.to_owned())
}

/// 版本号固定为 64 位小写十六进制。
fn is_version_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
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

fn parse_rows<T: serde::de::DeserializeOwned>(
    value: Option<&Value>,
    invalid: fn() -> KnError,
) -> KnResult<Vec<T>> {
    let array = value.and_then(Value::as_array).ok_or_else(invalid)?;
    serde_json::from_value(Value::Array(array.clone())).map_err(|_| invalid())
}

/// 校验版本号批次并保序去重；与桌面 `versionIdBatch` 同规则。
pub(crate) fn dedupe_ids(value: Option<&Value>) -> KnResult<Vec<String>> {
    let items = value.and_then(Value::as_array).ok_or_else(batch_invalid)?;
    if items.len() > CONTENT_BATCH_SIZE {
        return Err(batch_invalid());
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let id = item
            .as_str()
            .filter(|s| is_version_id(s))
            .ok_or_else(batch_invalid)?;
        if seen.insert(id) {
            out.push(id.to_owned());
        }
    }
    Ok(out)
}

fn page_limit(args: &Value) -> KnResult<usize> {
    js_safe_integer(args.get("limit"))
        .filter(|n| (1..=CONTENT_BATCH_SIZE as i64).contains(n))
        .map(|n| n as usize)
        .ok_or_else(page_invalid)
}

#[derive(serde::Deserialize)]
struct VersionIdRow {
    version_id: String,
}

#[derive(serde::Deserialize)]
struct VersionSeqRow {
    version_id: String,
    seq: i64,
}

#[derive(serde::Deserialize)]
struct PresentIdRow {
    id: String,
}

/// 按版本号游标分页：调用方已按 `version_id>? ORDER BY version_id LIMIT limit+1` 取行。
/// 内容日志只读计划统一分发：供桌面领域入口按 op 调用，未命中返回 None。
/// 存储层纯计划统一分发：内容日志与排程冲突计划共用，未命中返回 None。
pub fn plan_store_plan_op(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> Option<KnResult<Value>> {
    plan_content_store_op(op, args)
        .or_else(|| crate::mobile_content_write::plan_content_write_op(op, args))
        .or_else(|| crate::mobile_conflict_decision_read::plan_conflict_decision_op(op, args))
        .or_else(|| crate::mobile_deck_sync::plan_deck_sync_op(op, args))
        .or_else(|| crate::mobile_content_receive::plan_content_receive_op(op, args, version_hash))
        .or_else(|| crate::mobile_content_assets::plan_content_assets_op(op, args))
        .or_else(|| crate::mobile_content_apply::plan_content_apply_op(op, args, version_hash))
        .or_else(|| {
            crate::mobile_content_deletion::plan_content_deletion_op(op, args, version_hash)
        })
        .or_else(|| {
            crate::mobile_content_edit_choice::plan_content_edit_choice_op(op, args, version_hash)
        })
        .or_else(|| crate::mobile_content_adjustment::plan_content_adjustment_op(op, args))
        .or_else(|| {
            crate::mobile_content_adjustment_promotion::plan_content_promotion_op(
                op,
                args,
                version_hash,
            )
        })
        .or_else(|| crate::mobile_point_exchange::plan_point_exchange_op(op, args))
}

pub fn plan_content_store_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planContentVersionIds" => Some(plan_content_version_ids(args)),
        "planContentListSince" => Some(plan_content_list_since(args)),
        "planContentMissing" => Some(plan_content_missing(args)),
        "planContentReadVersions" => Some(plan_content_read_versions(args)),
        "planContentPeerSeq" => Some(plan_content_peer_seq(args)),
        "planContentSavePeerSeq" => Some(plan_content_save_peer_seq(args)),
        _ => None,
    }
}

pub fn plan_content_version_ids(args: &Value) -> KnResult<Value> {
    match args.get("after") {
        None | Some(Value::Null) => {}
        Some(v) if v.as_str().is_some_and(is_version_id) => {}
        Some(_) => return Err(page_invalid()),
    }
    let limit = page_limit(args)?;
    let rows: Vec<VersionIdRow> = parse_rows(args.get("rows"), page_invalid)?;
    if rows.len() > limit + 1 {
        return Err(page_invalid());
    }
    let ids: Vec<String> = rows
        .iter()
        .take(limit)
        .map(|row| row.version_id.clone())
        .collect();
    let next_after = if rows.len() > limit {
        ids.last().cloned()
    } else {
        None
    };
    Ok(json!({"ids": ids, "nextAfter": next_after}))
}

/// 按序号水位增量分页：调用方已按 `seq>? ORDER BY seq LIMIT limit+1` 取行。
pub fn plan_content_list_since(args: &Value) -> KnResult<Value> {
    let since = match args.get("since") {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|f| f.is_finite() && f.fract() == 0.0 && *f > 0.0 && *f <= MAX_SAFE_INTEGER)
            .map_or(0, |f| f as i64),
        _ => 0,
    };
    let limit = page_limit(args)?;
    let rows: Vec<VersionSeqRow> = parse_rows(args.get("rows"), page_invalid)?;
    if rows.len() > limit + 1 {
        return Err(page_invalid());
    }
    let entries: Vec<Value> = rows
        .iter()
        .take(limit)
        .map(|row| json!({"id": row.version_id, "seq": row.seq}))
        .collect();
    let more = rows.len() > limit;
    let last_seq = rows
        .iter()
        .take(limit)
        .next_back()
        .map_or(since, |row| row.seq);
    Ok(json!({"entries": entries, "more": more, "lastSeq": last_seq}))
}

/// 缺失版本号：按请求顺序去重后，排除调用方查到的已存在版本。
pub fn plan_content_missing(args: &Value) -> KnResult<Value> {
    let requested = dedupe_ids(args.get("ids"))?;
    let present: Vec<PresentIdRow> = parse_rows(args.get("present"), batch_invalid)?;
    if present.len() > CONTENT_BATCH_SIZE {
        return Err(batch_invalid());
    }
    let existing: HashSet<&str> = present.iter().map(|row| row.id.as_str()).collect();
    let missing: Vec<&String> = requested
        .iter()
        .filter(|id| !existing.contains(id.as_str()))
        .collect();
    Ok(json!(missing))
}

/// 读取版本：调用方已按请求顺序返回 `sync_content_versions` 行与来源设备名。
pub fn plan_content_read_versions(args: &Value) -> KnResult<Value> {
    let requested = dedupe_ids(args.get("ids"))?;
    let array = args
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(batch_invalid)?;
    if array.len() > requested.len() {
        return Err(batch_invalid());
    }
    let mut out = Vec::with_capacity(array.len());
    for item in array {
        let row: StoredVersionRow = serde_json::from_value(item.clone())
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        out.push(decode_version_row(row)?);
    }
    Ok(Value::Array(out))
}

/// 对端水位：仅同一索引代次有效，序号按 JS `Number(seq)||0` 归一。
pub fn plan_content_peer_seq(args: &Value) -> KnResult<Value> {
    let index_id = args.get("indexId").and_then(Value::as_str).unwrap_or("");
    let Some(row) = args.get("row").filter(|v| !v.is_null()) else {
        return Ok(json!(0));
    };
    let row_index = match row.get("index_id") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        _ => return Ok(json!(0)),
    };
    if row_index != index_id {
        return Ok(json!(0));
    }
    let seq = js_to_number(row.get("seq"));
    if !seq.is_finite() || seq == 0.0 {
        return Ok(json!(0));
    }
    Ok(js_number_json(seq))
}

/// 对端水位写入判定：参数不完整时不写，写入仍由桌面既有单条游标语句执行。
pub fn plan_content_save_peer_seq(args: &Value) -> KnResult<Value> {
    let device_id = args
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let index_id = args
        .get("indexId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let seq = js_safe_integer(args.get("seq")).filter(|n| *n >= 0);
    match (device_id, index_id, seq) {
        (Some(device_id), Some(index_id), Some(seq)) => {
            Ok(json!({"write": true, "deviceId": device_id, "indexId": index_id, "seq": seq}))
        }
        _ => Ok(json!({"write": false})),
    }
}

#[cfg(test)]
#[path = "mobile_content_store_tests.rs"]
mod tests;
