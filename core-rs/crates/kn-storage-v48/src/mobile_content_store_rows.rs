//! 内容同步版本行解码与来源设备名归一，供只读纯计划复用。
use kn_kernel::{KnError, KnResult};
use serde_json::{Map, Value};

const ORIGIN_NAME_LIMIT: usize = 80;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// 调用方按 `SELECT v.*, origin AS origin_name` 取出的版本行。
#[derive(serde::Deserialize, Clone)]
pub(crate) struct StoredVersionRow {
    pub(super) version_id: String,
    pub(super) node_id: String,
    pub(super) parents: String,
    pub(super) value: String,
    #[serde(default)]
    pub(super) created_at: Option<Value>,
    #[serde(default)]
    pub(super) origin_name: Option<Value>,
}

fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// 对齐 JS `String.prototype.trim`：仅去除 ECMAScript 空白与行终止符。
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

/// 只接受设备显示名：去控制字符、按 JS trim 去首尾空白、按 UTF-16 截到 80 字，路径样式一律视为未知。
pub(crate) fn normalize_origin_device_name(value: &str) -> Option<String> {
    let cleaned: String = value
        .chars()
        .filter(|ch| !((*ch as u32) <= 0x1f || *ch == '\u{7f}'))
        .collect();
    let trimmed = cleaned.trim_matches(is_js_whitespace);
    let mut units = 0usize;
    let mut end = trimmed.len();
    for (idx, ch) in trimmed.char_indices() {
        let width = ch.len_utf16();
        if units + width > ORIGIN_NAME_LIMIT {
            end = idx;
            break;
        }
        units += width;
    }
    let name = &trimmed[..end];
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return None;
    }
    Some(name.to_owned())
}

/// 对齐 JS `Number(value)`：覆盖数据库行里常见的数字、字符串、空值与布尔。
pub(super) fn js_to_number(value: Option<&Value>) -> f64 {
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
        Some(Value::String(text)) => {
            let body = text.trim_matches(is_js_whitespace);
            if body.is_empty() {
                0.0
            } else {
                body.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [only] => js_to_number(Some(only)),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// 有限数字按 JS 数值序列化：安全整数输出整数，其余用 JSON 浮点。
pub(super) fn js_number_json(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        return Value::from(value as i64);
    }
    serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
}

fn parse_json_text(text: &str) -> KnResult<Value> {
    serde_json::from_str(text).map_err(|e| KnError::Serialization(e.to_string()))
}

/// 将数据库版本行还原为桌面 `ContentVersion` 结构，保留字段省略规则。
pub(crate) fn decode_version_row(row: StoredVersionRow) -> KnResult<Value> {
    let parents = parse_json_text(&row.parents)?;
    let value = parse_json_text(&row.value)?;
    let mut out = Map::new();
    out.insert("id".to_owned(), Value::String(row.version_id));
    out.insert("nodeId".to_owned(), Value::String(row.node_id));
    out.insert("parents".to_owned(), parents);
    out.insert("value".to_owned(), value);
    let created = js_to_number(row.created_at.as_ref());
    if created.is_finite() && created != 0.0 {
        out.insert("createdAt".to_owned(), js_number_json(created));
    }
    if let Some(Value::String(name)) = row.origin_name.as_ref() {
        if let Some(name) = normalize_origin_device_name(name) {
            out.insert("originDeviceName".to_owned(), Value::String(name));
        }
    }
    Ok(Value::Object(out))
}
