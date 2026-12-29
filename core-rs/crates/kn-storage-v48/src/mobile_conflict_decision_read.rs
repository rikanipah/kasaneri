//! 排程冲突裁决只读纯计划：决策键、对键、裁决读取、批量收集与冲突文件名，与桌面逐字节一致。
use kn_kernel::{KnError, KnResult};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

const DECISION_PREFIX: &str = "syncDecision:";
const DISPUTE_PREFIX: &str = "syncDecisionDispute:";
const MAX_JS_DATE_MS: f64 = 8_640_000_000_000_000.0;

fn invalid_input() -> KnError {
    KnError::InvalidInput("同步选择格式无效。".into())
}

pub(crate) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|v| v != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 与 JavaScript `<` 一致：按 UTF-16 码元比较字符串。
pub(crate) fn js_str_less(left: &str, right: &str) -> bool {
    left.encode_utf16().cmp(right.encode_utf16()).is_lt()
}

/// 对齐 JS `===`：缺失属性（undefined）只与缺失相等。
pub(crate) fn js_strict_eq_opt(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => js_strict_eq(a, b),
        _ => false,
    }
}

pub(crate) fn js_strict_eq(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Number(a), Value::Number(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(x), Some(y)) => x == y,
            _ => false,
        },
        (Value::String(a), Value::String(b)) => a == b,
        _ => false,
    }
}

fn js_json_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn js_f64_number(value: f64) -> String {
    if !value.is_finite() {
        return "null".to_owned();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    let abs = value.abs();
    if value.fract() == 0.0 && abs < 1e21 {
        return format!("{value:.0}");
    }
    if !(1e-6..1e21).contains(&abs) {
        let text = format!("{value:e}");
        if let Some((mantissa, exponent)) = text.split_once('e') {
            let (sign, digits) = match exponent.strip_prefix('-') {
                Some(rest) => ('-', rest),
                None => ('+', exponent),
            };
            return format!("{mantissa}e{sign}{digits}");
        }
        return text;
    }
    format!("{value}")
}

fn js_number(number: &Number) -> String {
    if let Some(value) = number.as_i64() {
        return value.to_string();
    }
    if let Some(value) = number.as_u64() {
        return value.to_string();
    }
    js_f64_number(number.as_f64().unwrap_or(0.0))
}

pub(crate) fn js_json_value(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => js_number(number),
        Value::String(text) => js_json_string(text),
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(js_json_value)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(map) => format!(
            "{{{}}}",
            map.iter()
                .map(|(key, item)| format!("{}:{}", js_json_string(key), js_json_value(item)))
                .collect::<Vec<_>>()
                .join(",")
        ),
    }
}

pub(crate) fn sorted_pair(left: &str, right: &str) -> [String; 2] {
    if js_str_less(left, right) {
        [left.to_owned(), right.to_owned()]
    } else {
        [right.to_owned(), left.to_owned()]
    }
}

pub(crate) fn decision_key(pair: &[String; 2]) -> String {
    format!(
        "{DECISION_PREFIX}[{},{}]",
        js_json_string(&pair[0]),
        js_json_string(&pair[1])
    )
}

pub(crate) fn dispute_key_from(pair: &[Value], selected: &Value, round: &Value) -> String {
    let mut parts: Vec<String> = pair.iter().map(js_json_value).collect();
    parts.push(js_json_value(selected));
    if js_truthy(round) {
        parts.push(js_json_value(round));
    }
    format!("{DISPUTE_PREFIX}[{}]", parts.join(","))
}

pub(crate) fn round_of(decision: &Value) -> Value {
    match decision.get("round") {
        None | Some(Value::Null) => Value::Number(Number::from(0)),
        Some(value) => value.clone(),
    }
}

pub(crate) fn active_dispute_key(decision: &Value) -> Option<String> {
    if !js_truthy(decision) {
        return None;
    }
    let pair = decision.get("pair")?.as_array()?;
    let operation_id = decision.get("operationId");
    let other = pair
        .iter()
        .find(|item| operation_id.is_none_or(|op| !js_strict_eq(item, op)))?;
    if !js_truthy(other) {
        return None;
    }
    Some(dispute_key_from(pair, other, &round_of(decision)))
}

fn resolution(decision: &Value, local_id: Option<&str>) -> Option<Value> {
    if !js_truthy(decision) {
        return None;
    }
    let chosen_local = match (
        local_id,
        decision.get("operationId").and_then(Value::as_str),
    ) {
        (Some(left), Some(operation)) => left == operation,
        _ => false,
    };
    let mut out = Map::new();
    out.insert(
        "choice".into(),
        Value::String(if chosen_local { "local" } else { "incoming" }.into()),
    );
    if let Some(at) = decision.get("at") {
        out.insert("at".into(), at.clone());
    }
    if let Some(operation) = decision.get("operationId") {
        out.insert("operationId".into(), operation.clone());
    }
    Some(Value::Object(out))
}

/// 对键与决策键：pair 按 JS 字符串序排序，键为 `syncDecision:<JSON pair>`。
pub fn plan_sync_decision_pair(args: &Value) -> KnResult<Value> {
    let left = args
        .get("left")
        .and_then(Value::as_str)
        .ok_or_else(invalid_input)?;
    let right = args
        .get("right")
        .and_then(Value::as_str)
        .ok_or_else(invalid_input)?;
    let pair = sorted_pair(left, right);
    Ok(serde_json::json!({
        "pair": [pair[0], pair[1]],
        "decisionKey": decision_key(&pair),
    }))
}

/// 争议键：round 为真时追加 `selected` 与 `round`，否则只追加 `selected`。
pub fn plan_sync_decision_dispute_key(args: &Value) -> KnResult<Value> {
    let pair = args
        .get("pair")
        .and_then(Value::as_array)
        .ok_or_else(invalid_input)?;
    let selected = args.get("selected").ok_or_else(invalid_input)?;
    let round = args.get("round").cloned().unwrap_or(Value::Null);
    Ok(Value::String(dispute_key_from(pair, selected, &round)))
}

/// 裁决读取计划：由调用方读出的裁决值推导 resolution 与有效争议键，不访问数据库。
pub fn plan_sync_decision_read(args: &Value) -> KnResult<Value> {
    let decision = args.get("decision");
    let local_id = args
        .get("localId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty());
    let incoming_id = args
        .get("incomingId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty());
    let mut out = Map::new();
    if let (Some(left), Some(right)) = (local_id, incoming_id) {
        let pair = sorted_pair(left, right);
        out.insert("pair".into(), serde_json::json!([pair[0], pair[1]]));
        out.insert("decisionKey".into(), Value::String(decision_key(&pair)));
        let current = decision.unwrap_or(&Value::Null);
        out.insert(
            "resolution".into(),
            resolution(current, Some(left)).unwrap_or(Value::Null),
        );
    } else {
        out.insert("pair".into(), Value::Null);
        out.insert("decisionKey".into(), Value::Null);
        out.insert("resolution".into(), Value::Null);
    }
    let dispute = decision
        .filter(|value| js_truthy(value))
        .and_then(active_dispute_key);
    out.insert(
        "disputeKey".into(),
        dispute.map_or(Value::Null, Value::String),
    );
    Ok(Value::Object(out))
}

/// 排程冲突只读与写入计划统一分发：供桌面领域入口按 op 调用，未命中返回 None。
pub fn plan_conflict_decision_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planConflictApplyDecisions" => {
            Some(crate::mobile_conflict_apply_decisions::plan_conflict_apply_decisions(args))
        }
        "planConflictResolve" => Some(crate::mobile_conflict_resolve::plan_conflict_resolve(args)),
        "planSyncConflictFile" => Some(plan_sync_conflict_file(args)),
        "planSyncDecisionCollect" => Some(plan_sync_decision_collect(args)),
        "planSyncDecisionDisputeKey" => Some(plan_sync_decision_dispute_key(args)),
        "planSyncDecisionPair" => Some(plan_sync_decision_pair(args)),
        "planSyncDecisionRead" => Some(plan_sync_decision_read(args)),
        _ => None,
    }
}

/// 批量收集计划：逐条解析 `syncDecision:*` 的原始 JSON，保持原顺序。
pub fn plan_sync_decision_collect(args: &Value) -> KnResult<Value> {
    let raw = args
        .get("raw")
        .and_then(Value::as_array)
        .ok_or_else(invalid_input)?;
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let text = item.as_str().ok_or_else(invalid_input)?;
        let parsed: Value = serde_json::from_str(text)
            .map_err(|e| KnError::Serialization(format!("同步裁决记录无法解析：{e}")))?;
        out.push(parsed);
    }
    Ok(Value::Array(out))
}

fn js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

fn js_parse_number(text: &str) -> f64 {
    let trimmed = text.trim_matches(js_whitespace);
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let (negative, body) = match trimmed.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, trimmed.strip_prefix('+').unwrap_or(trimmed)),
    };
    if let Some(hex) = body.strip_prefix("0x").or_else(|| body.strip_prefix("0X")) {
        return if negative {
            f64::NAN
        } else {
            u64::from_str_radix(hex, 16).map_or(f64::NAN, |v| v as f64)
        };
    }
    if let Some(bin) = body.strip_prefix("0b").or_else(|| body.strip_prefix("0B")) {
        return if negative {
            f64::NAN
        } else {
            u64::from_str_radix(bin, 2).map_or(f64::NAN, |v| v as f64)
        };
    }
    if let Some(oct) = body.strip_prefix("0o").or_else(|| body.strip_prefix("0O")) {
        return if negative {
            f64::NAN
        } else {
            u64::from_str_radix(oct, 8).map_or(f64::NAN, |v| v as f64)
        };
    }
    if body.is_empty()
        || body
            .chars()
            .any(|ch| !(ch.is_ascii_digit() || matches!(ch, '.' | 'e' | 'E' | '+' | '-')))
    {
        return f64::NAN;
    }
    body.parse::<f64>()
        .map_or(f64::NAN, |v| if negative { -v } else { v })
}

pub(crate) fn js_to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => js_parse_number(text),
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [only] => js_to_number(Some(only)),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    (year, month, day)
}

/// 复刻 `new Date(Number(ms)).toISOString().replace(/[:.]/g, '-')`，无效日期按纪元零点。
fn iso_stamp(ms: f64) -> String {
    let valid = ms.is_finite() && ms.abs() <= MAX_JS_DATE_MS;
    let total = if valid { ms.trunc() } else { 0.0 };
    let total = if total == 0.0 { 0.0 } else { total };
    let total_ms = total as i64;
    let days = total_ms.div_euclid(86_400_000);
    let rem = total_ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600_000;
    let minute = (rem / 60_000) % 60;
    let second = (rem / 1_000) % 60;
    let milli = rem % 1_000;
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    format!("{year_text}-{month:02}-{day:02}T{hour:02}-{minute:02}-{second:02}-{milli:03}Z")
}

fn json_item(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "null".to_owned(),
        Some(item) => js_json_value(item),
    }
}

/// 冲突文件名：ISO 时间戳（冒号与点换成连字符）加操作三元组 sha256 前 20 位。
pub fn plan_sync_conflict_file(args: &Value) -> KnResult<Value> {
    let stamp = iso_stamp(js_to_number(args.get("opAt")));
    let payload = format!(
        "[{},{},{}]",
        json_item(args.get("opId")),
        json_item(args.get("localId")),
        json_item(args.get("localAt"))
    );
    let digest = format!("{:x}", Sha256::digest(payload.as_bytes()));
    let id = digest.get(..20).ok_or_else(invalid_input)?;
    Ok(Value::String(format!("{stamp}_{id}.json")))
}

#[cfg(test)]
#[path = "mobile_conflict_decision_read_tests.rs"]
mod tests;
