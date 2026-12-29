//! 内容同步日志写入与回收计划：入队、全量准备、孤儿回收与回执确认，与桌面规则逐字段一致。
use crate::mobile_conflict_decision_read::js_to_number;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const DEFAULT_OLDER_THAN_MS: f64 = 90.0 * 24.0 * 60.0 * 60.0 * 1000.0;
const DEFAULT_LIMIT: i64 = 500;
pub(crate) const SEQ_OUT_OF_RANGE: &str = "内容版本序号超出范围";

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

/// 对齐 JS `Number.isSafeInteger`：仅接受 JSON 数字且落在安全整数范围。
pub(crate) fn js_safe_integer(value: Option<&Value>) -> Option<i64> {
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

/// 有限数字按 JS 数值序列化：安全整数输出整数，其余用 JSON 浮点。
pub(crate) fn number_json(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        return json!(value as i64);
    }
    serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
}

pub(crate) fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 存储层纯计划统一分发：内容日志写入与回收计划，未命中返回 None。
pub fn plan_content_write_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planContentEnqueue" => Some(plan_content_enqueue(args)),
        "planContentPrepare" => Some(plan_content_prepare(args)),
        "planContentGc" => Some(plan_content_gc(args)),
        "planContentAck" => Some(plan_content_ack(args)),
        _ => None,
    }
}

/// 未追踪存活节点入脏队列：固定单条写入，由调用方在事务内执行。
pub fn plan_content_enqueue(_args: &Value) -> KnResult<Value> {
    Ok(json!({"writes": [{"type": "enqueueUntracked"}]}))
}

/// 全量同步准备：先排入全部存活节点，再清空对端游标；两步各自独立事务。
pub fn plan_content_prepare(_args: &Value) -> KnResult<Value> {
    Ok(json!({
        "writes": [{"type": "queueAllActiveDirty"}, {"type": "deleteAllPeerSeq"}],
    }))
}

#[derive(serde::Deserialize)]
struct GcReceipt {
    #[serde(rename = "peerId")]
    peer_id: String,
    #[serde(default)]
    value: Value,
}

#[derive(serde::Deserialize)]
struct GcOrphan {
    #[serde(rename = "nodeId")]
    node_id: String,
}

fn gc_skipped(message: &str) -> Value {
    json!({"status": "skipped", "skipped": message, "writes": []})
}

fn gc_receipts_ready(
    receipts: &[GcReceipt],
    peers: &[String],
    index_id: Option<&str>,
) -> Option<i64> {
    let mut confirmed: Option<i64> = None;
    for peer in peers {
        let receipt = receipts.iter().find(|item| &item.peer_id == peer)?;
        let obj = receipt.value.as_object()?;
        let index_ok = index_id.is_some_and(|id| {
            obj.get("indexId")
                .is_some_and(|value| matches!(value, Value::String(text) if text == id))
        });
        let seq = js_safe_integer(obj.get("seq")).filter(|value| *value >= 0)?;
        if !index_ok {
            return None;
        }
        confirmed = Some(confirmed.map_or(seq, |current| current.min(seq)));
    }
    confirmed
}

/// 孤儿回收计划：先校验对端身份与回执并给出查询水位，再按调用方查到的孤儿生成删除清单。
pub fn plan_content_gc(args: &Value) -> KnResult<Value> {
    let mut peers: Vec<String> = Vec::new();
    let mut bad_peer = false;
    match args.get("requiredPeerIds") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) => {
            for item in items {
                let Some(id) = item.as_str() else {
                    bad_peer = true;
                    continue;
                };
                if !peers.iter().any(|known| known == id) {
                    peers.push(id.to_owned());
                }
            }
        }
        Some(_) => bad_peer = true,
    }
    if bad_peer || peers.is_empty() || peers.iter().any(String::is_empty) {
        return Ok(gc_skipped("设备身份未齐全，尚无可用确认水位"));
    }
    let receipts: Vec<GcReceipt> =
        serde_json::from_value(args.get("receipts").cloned().unwrap_or_else(|| json!([])))
            .map_err(|err| KnError::Serialization(err.to_string()))?;
    let index_id = args.get("indexId").and_then(Value::as_str);
    let Some(confirmed) = gc_receipts_ready(&receipts, &peers, index_id) else {
        return Ok(gc_skipped("仍有设备未确认本机当前代次水位"));
    };
    let older = match args.get("olderThanMs") {
        None => DEFAULT_OLDER_THAN_MS,
        Some(value) => js_to_number(Some(value)).max(0.0),
    };
    let before = js_to_number(args.get("now")) - older;
    let limit = match args.get("limit") {
        None => DEFAULT_LIMIT,
        Some(value) => js_safe_integer(Some(value)).unwrap_or(DEFAULT_LIMIT),
    };
    match args.get("orphans") {
        None | Some(Value::Null) => Ok(json!({
            "status": "ready",
            "confirmed": confirmed,
            "before": number_json(before),
            "limit": limit,
            "writes": [],
        })),
        Some(Value::Array(items)) => {
            let orphans: Vec<GcOrphan> = serde_json::from_value(Value::Array(items.clone()))
                .map_err(|err| KnError::Serialization(err.to_string()))?;
            let mut writes = Vec::new();
            for orphan in &orphans {
                let id = &orphan.node_id;
                writes.push(json!({"type": "deleteContentLocal", "nodeId": id}));
                writes.push(json!({"type": "deleteContentPending", "nodeId": id}));
                writes.push(json!({"type": "deleteDirtyNode", "nodeId": id}));
                writes.push(json!({"type": "deleteContentDeletedSchedule", "nodeId": id}));
                writes.push(
                    json!({"type": "deleteSetting", "key": format!("syncContentEditChoice:{id}")}),
                );
                writes.push(
                    json!({"type": "deleteSetting", "key": format!("syncDeletionGuard:{id}")}),
                );
                writes.push(json!({"type": "deleteContentVersions", "nodeId": id}));
            }
            Ok(json!({"status": "orphans", "nodes": orphans.len(), "writes": writes}))
        }
        Some(_) => Err(invalid("孤儿节点列表无效。")),
    }
}

fn ack_rejected() -> Value {
    json!({"ok": false, "writes": [], "publish": null})
}

fn ack_publish_confirmed(receipts: &[(String, Value)], index_id: &str) -> Value {
    if receipts.is_empty() {
        return Value::Null;
    }
    let mut confirmed: Option<i64> = None;
    for (_, value) in receipts {
        let Some(obj) = value.as_object() else {
            return Value::Null;
        };
        let index_ok = obj
            .get("indexId")
            .is_some_and(|item| matches!(item, Value::String(text) if text == index_id));
        let Some(seq) = js_safe_integer(obj.get("seq")) else {
            return Value::Null;
        };
        if !index_ok {
            return Value::Null;
        }
        confirmed = Some(confirmed.map_or(seq, |current| current.min(seq)));
    }
    confirmed
        .filter(|value| *value > 0)
        .map_or(Value::Null, |value| json!(value))
}

/// 回执确认计划：校验设备、代次与序号，必要时写入回执，并给出可发布版本的水位。
pub fn plan_content_ack(args: &Value) -> KnResult<Value> {
    let device_id = args
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 200);
    let Some(device_id) = device_id else {
        return Ok(ack_rejected());
    };
    let index_id = args.get("indexId").and_then(Value::as_str);
    let current = args.get("currentIndexId").and_then(Value::as_str);
    if index_id != current {
        return Ok(ack_rejected());
    }
    let Some(index_id) = index_id else {
        return Ok(ack_rejected());
    };
    let Some(seq) = js_safe_integer(args.get("seq")).filter(|value| *value >= 0) else {
        return Ok(ack_rejected());
    };
    let sequence = js_to_number(args.get("sequence"));
    if seq as f64 > sequence {
        return Ok(ack_rejected());
    }
    let key = format!("syncContentAck:{device_id}");
    let mut receipts: Vec<(String, Value)> = Vec::new();
    if let Some(items) = args.get("receipts").and_then(Value::as_array) {
        for item in items {
            let Some(entry_key) = item.get("key").and_then(Value::as_str) else {
                continue;
            };
            let parsed = match item.get("value") {
                Some(Value::String(text)) => {
                    serde_json::from_str::<Value>(text).unwrap_or(Value::Null)
                }
                Some(value) => value.clone(),
                None => Value::Null,
            };
            receipts.push((entry_key.to_owned(), parsed));
        }
    }
    let previous = receipts
        .iter()
        .find(|(entry_key, _)| entry_key == &key)
        .map(|(_, value)| value);
    let covered = previous.and_then(Value::as_object).is_some_and(|obj| {
        let same_index = obj
            .get("indexId")
            .is_some_and(|item| matches!(item, Value::String(text) if text == index_id));
        same_index && js_to_number(obj.get("seq")) >= seq as f64
    });
    let mut writes = Vec::new();
    let receipt = json!({"indexId": index_id, "seq": seq});
    if !covered {
        writes.push(json!({"type": "setSetting", "key": key, "value": receipt}));
        if let Some(existing) = receipts.iter_mut().find(|(entry_key, _)| entry_key == &key) {
            existing.1 = receipt;
        } else {
            receipts.push((key, receipt));
        }
    }
    let publish = ack_publish_confirmed(&receipts, index_id);
    Ok(json!({"ok": true, "writes": writes, "publish": publish}))
}

#[cfg(test)]
#[path = "mobile_content_write_tests.rs"]
mod tests;
