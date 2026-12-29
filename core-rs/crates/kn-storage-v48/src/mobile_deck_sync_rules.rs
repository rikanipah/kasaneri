//! 牌组设置同步校验、规范化、令牌与版本标识，与桌面 DeckSettingsSync 逐字节兼容。
use crate::mobile_setting_sync::rules::is_compatible_fsrs_pair;
use crate::mobile_setting_sync::state::MAX_SETTINGS_ANCESTORS;
use crate::mobile_settings::invalid_msg;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub(crate) const META_PREFIX: &str = "deckSyncMeta:";
pub(crate) const WAIT_PREFIX: &str = "deckSyncConflict:";
pub(crate) const RESET_PREFIX: &str = "deckSyncReset:";
pub(crate) const KEY_PREFIX: &str = "deckOverrides:";
pub(crate) const MAX_ITEMS: usize = 256;
pub(crate) const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
const REVIEW_KEYS: [&str; 14] = [
    "desiredRetention",
    "maximumInterval",
    "enableShortTerm",
    "fsrsVersion",
    "fsrsWeights",
    "learningSteps",
    "relearningSteps",
    "easyDays",
    "ignoreRevlogsBefore",
    "leechThreshold",
    "leechAction",
    "prerequisiteReviewDays",
    "newPerDay",
    "reviewPerDay",
];
const LEGACY_DECK_KEYS: [&str; 10] = [
    "prerequisiteReadingDays",
    "masteryReps",
    "priorityRatio",
    "studyMode",
    "fsrsPerCycle",
    "readingPerCycle",
    "readingPerDay",
    "buryNew",
    "buryReview",
    "buryLearning",
];

#[derive(Clone)]
pub(crate) struct DeckRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: Option<String>,
    /// `None` 表示无 deck_settings 行；`Some` 表示行存在及其原始覆盖文本。
    pub overrides: Option<String>,
}

#[derive(Clone)]
pub(crate) struct Snap {
    pub key: String,
    pub value: Value,
    pub updated_at: i64,
    pub device_id: String,
    pub value_hash: String,
    pub ancestors: Vec<String>,
}

impl Snap {
    pub fn version(&self) -> String {
        settings_hash(&json!([
            self.key,
            self.device_id,
            self.updated_at,
            self.value_hash
        ]))
    }
    pub fn deck_id(&self) -> &str {
        self.key.strip_prefix(KEY_PREFIX).unwrap_or("")
    }
    pub fn to_value(&self) -> Value {
        json!({"key":self.key,"value":self.value,"updatedAt":self.updated_at,
            "deviceId":self.device_id,"valueHash":self.value_hash,"ancestors":self.ancestors})
    }
}

#[derive(Clone)]
pub(crate) struct Conflict {
    pub key: String,
    pub local: Snap,
    pub remote: Snap,
    pub peer: String,
    pub detected_at: i64,
}

impl Conflict {
    pub fn to_value(&self) -> Value {
        json!({"key":self.key,"local":self.local.to_value(),"remote":self.remote.to_value(),
            "peer":self.peer,"detectedAt":self.detected_at})
    }
}

pub(crate) struct PendingRow {
    pub remote: Snap,
    pub peer: String,
    pub detected: Value,
}

pub(crate) fn invalid(msg: &str) -> KnError {
    invalid_msg(msg)
}

pub(crate) fn batch_error() -> KnError {
    invalid("同步设置批次无效。")
}

pub(crate) fn deck_error() -> KnError {
    invalid("牌组复习设置无效。")
}

pub(crate) fn is_review_deck_id(id: &str) -> bool {
    id.starts_with("review-deck:")
}

pub(crate) fn settings_hash(value: &Value) -> String {
    v::hash(value)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(crate) fn safe_int(value: &Value) -> Option<i64> {
    if let Some(i) = value.as_i64() {
        return Some(i);
    }
    let f = value.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INT as f64 {
        Some(f as i64)
    } else {
        None
    }
}

pub(crate) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Some(0.0);
            }
            if t == "Infinity" || t == "+Infinity" {
                return Some(f64::INFINITY);
            }
            if t == "-Infinity" {
                return Some(f64::NEG_INFINITY);
            }
            t.parse::<f64>().ok()
        }
        Value::Array(items) => match items.len() {
            0 => Some(0.0),
            1 => js_number(&items[0]),
            _ => None,
        },
        Value::Object(_) => None,
    }
}

pub(crate) fn js_string(value: &Value) -> String {
    if !js_truthy(value) {
        return String::new();
    }
    match value {
        Value::String(s) => s.clone(),
        Value::Number(_) => v::encode(value),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

fn js_num(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() <= MAX_SAFE_INT as f64 {
        json!(x as i64)
    } else {
        json!(x)
    }
}

fn number_rule(
    obj: &Map<String, Value>,
    key: &str,
    min: f64,
    max: f64,
    int: bool,
) -> KnResult<Value> {
    let x = obj
        .get(key)
        .and_then(js_number)
        .filter(|x| x.is_finite() && *x >= min && *x <= max)
        .ok_or_else(|| invalid(&format!("设置数值超出范围：{key}")))?;
    Ok(if int {
        json!((x + 0.5).floor() as i64)
    } else {
        js_num(x)
    })
}

fn valid_step(step: &str) -> bool {
    let Some(unit) = step.chars().last() else {
        return false;
    };
    if !matches!(unit, 's' | 'm' | 'h' | 'd') {
        return false;
    }
    let num = &step[..step.len() - 1];
    let mut parts = num.split('.');
    let head = parts.next().unwrap_or("");
    if head.is_empty() || !head.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(tail) => {
            !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) && parts.next().is_none()
        }
    }
}

fn is_legacy_deck_setting(key: &str) -> bool {
    LEGACY_DECK_KEYS.contains(&key)
}

/// 对齐 normalizeReviewOverrides（legacy=false）：仅保留有效复习键并按固定键序输出。
pub(crate) fn normalize_review_overrides(input: &Value) -> KnResult<Value> {
    if input.is_null() {
        return Ok(Value::Null);
    }
    let Some(obj) = input.as_object() else {
        return Err(deck_error());
    };
    let mut out = Map::new();
    for key in REVIEW_KEYS {
        if !obj.contains_key(key) {
            continue;
        }
        let value = match key {
            "desiredRetention" => number_rule(obj, key, 0.7, 0.99, false)?,
            "maximumInterval" => number_rule(obj, key, 1.0, 36500.0, true)?,
            "enableShortTerm" => match obj[key].as_bool() {
                Some(b) => json!(b),
                None => return Err(invalid("学习步骤设置无效。")),
            },
            "fsrsVersion" => match obj[key].as_str() {
                Some(s) if s == "FSRS-6" || s == "FSRS-7" => json!(s),
                _ => return Err(invalid("FSRS 模型无效。")),
            },
            "fsrsWeights" => {
                let arr = obj[key]
                    .as_array()
                    .filter(|a| {
                        a.len() <= 64 && a.iter().all(|x| x.as_f64().is_some_and(f64::is_finite))
                    })
                    .ok_or_else(|| invalid("FSRS 参数无效。"))?;
                json!(arr)
            }
            "learningSteps" | "relearningSteps" => {
                let arr = obj[key]
                    .as_array()
                    .filter(|a| {
                        a.len() <= 20 && a.iter().all(|x| x.as_str().is_some_and(valid_step))
                    })
                    .ok_or_else(|| invalid("学习步骤无效。"))?;
                json!(arr)
            }
            "easyDays" => {
                let days: Vec<Value> = match obj[key].as_array().filter(|a| a.len() == 7) {
                    Some(items) => items
                        .iter()
                        .map(|d| {
                            js_num(
                                js_number(d)
                                    .filter(|x| x.is_finite())
                                    .map(|x| x.clamp(0.0001, 1.0))
                                    .unwrap_or(1.0),
                            )
                        })
                        .collect(),
                    None => vec![json!(1); 7],
                };
                Value::Array(days)
            }
            "ignoreRevlogsBefore" => {
                let raw = obj[key].as_str().unwrap_or("").trim();
                json!(if kn_domain::study_day::valid_study_date(raw) {
                    raw
                } else {
                    ""
                })
            }
            "leechThreshold" => number_rule(obj, key, 0.0, 1_000_000.0, true)?,
            "leechAction" => match obj[key].as_str() {
                Some(s) if s == "suspend" || s == "tag" => json!(s),
                _ => return Err(invalid("难记卡片处理方式无效。")),
            },
            "prerequisiteReviewDays" => number_rule(obj, key, 1.0, 36500.0, true)?,
            "newPerDay" | "reviewPerDay" => {
                if obj[key].is_null() {
                    Value::Null
                } else {
                    number_rule(obj, key, 0.0, 10000.0, true)?
                }
            }
            _ => continue,
        };
        out.insert(key.to_owned(), value);
    }
    Ok(Value::Object(out))
}

fn js_deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(p), Some(q)) => p == q,
            _ => false,
        },
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| js_deep_equal(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, val)| y.get(k).is_some_and(|other| js_deep_equal(val, other)))
        }
        _ => false,
    }
}

/// 对齐 normalized：规范化结果必须与输入严格相等且权重与模型兼容。
pub(crate) fn normalized(value: &Value) -> KnResult<Value> {
    let fields = normalize_review_overrides(value)?;
    if !js_deep_equal(&fields, value) {
        return Err(deck_error());
    }
    if let Some(weights) = fields.get("fsrsWeights").and_then(Value::as_array) {
        if !weights.is_empty() {
            let ok = match fields.get("fsrsVersion").and_then(Value::as_str) {
                Some(ver) => is_compatible_fsrs_pair(ver, weights),
                None => {
                    is_compatible_fsrs_pair("FSRS-6", weights)
                        || is_compatible_fsrs_pair("FSRS-7", weights)
                }
            };
            if !ok {
                return Err(deck_error());
            }
        }
    }
    Ok(fields)
}

/// 对齐 storedOverrides：仅本地旧行过滤废弃键；首行只有废弃键时视为无可同步覆盖。
pub(crate) fn stored_overrides(text: &str, first: bool) -> KnResult<Option<Value>> {
    let value: Value = serde_json::from_str(text).map_err(|_| deck_error())?;
    let Some(obj) = value.as_object() else {
        return Err(deck_error());
    };
    let active: Map<String, Value> = obj
        .iter()
        .filter(|(k, _)| !is_legacy_deck_setting(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if first && !obj.is_empty() && active.is_empty() {
        return Ok(None);
    }
    Ok(Some(normalized(&Value::Object(active))?))
}

/// 对齐 checked：校验同步快照并返回规范化结果。
pub(crate) fn checked(raw: &Value) -> KnResult<Snap> {
    let Some(obj) = raw.as_object() else {
        return Err(batch_error());
    };
    let key = obj
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(batch_error)?;
    let Some(deck_id) = key.strip_prefix(KEY_PREFIX) else {
        return Err(batch_error());
    };
    if utf16_len(key) > 230 || !is_review_deck_id(deck_id) {
        return Err(batch_error());
    }
    let updated_at = obj
        .get("updatedAt")
        .and_then(safe_int)
        .filter(|t| (1..=MAX_SAFE_INT - 2).contains(t))
        .ok_or_else(batch_error)?;
    let device_id = obj
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|d| !d.trim().is_empty() && utf16_len(d) <= 128)
        .ok_or_else(batch_error)?;
    let ancestors_raw = obj
        .get("ancestors")
        .and_then(Value::as_array)
        .ok_or_else(batch_error)?;
    if ancestors_raw.len() > MAX_SETTINGS_ANCESTORS {
        return Err(batch_error());
    }
    let mut ancestors = Vec::with_capacity(ancestors_raw.len());
    for item in ancestors_raw {
        let Some(id) = item
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        else {
            return Err(batch_error());
        };
        ancestors.push(id.to_owned());
    }
    {
        let mut seen = HashSet::new();
        if ancestors.iter().any(|id| !seen.insert(id.as_str())) {
            return Err(batch_error());
        }
    }
    let value_in = obj.get("value").ok_or_else(deck_error)?;
    let value = normalized(value_in)?;
    let value_hash = obj
        .get("valueHash")
        .and_then(Value::as_str)
        .ok_or_else(batch_error)?;
    if settings_hash(&value) != value_hash {
        return Err(batch_error());
    }
    let snap = Snap {
        key: key.to_owned(),
        value,
        updated_at,
        device_id: device_id.to_owned(),
        value_hash: value_hash.to_owned(),
        ancestors,
    };
    if snap.ancestors.contains(&snap.version()) {
        return Err(batch_error());
    }
    Ok(snap)
}

pub(crate) fn parse_conflict_row(raw: &str) -> KnResult<Value> {
    serde_json::from_str(raw).map_err(|_| batch_error())
}

pub(crate) fn parse_pending_row(value: &Value) -> KnResult<PendingRow> {
    let obj = value.as_object().ok_or_else(batch_error)?;
    let remote = checked(obj.get("remote").ok_or_else(batch_error)?)?;
    let peer = js_string(obj.get("peer").unwrap_or(&Value::Null));
    let detected = obj.get("detectedAt").cloned().unwrap_or(Value::Null);
    Ok(PendingRow {
        remote,
        peer,
        detected,
    })
}

pub(crate) fn detected_number(detected: &Value) -> i64 {
    js_number(detected)
        .filter(|x| x.is_finite() && *x != 0.0)
        .map(|x| x.trunc() as i64)
        .unwrap_or(0)
}

pub(crate) fn detected_opt(detected: &Value) -> Option<i64> {
    if detected.is_null() {
        return None;
    }
    safe_int(detected).or_else(|| {
        detected
            .as_f64()
            .filter(|x| x.is_finite())
            .map(|x| x.trunc() as i64)
    })
}
