//! 候选排序与构建共用的小型纯函数助手。
use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::{DeckProfile, FolderProfile, ReviewQueueCandidate};
use crate::study_day::parse_timestamp_ms;
use crate::study_interval::js_round;

pub(super) fn nz(value: Option<f64>) -> f64 {
    match value {
        Some(v) if v != 0.0 && !v.is_nan() => v,
        _ => 0.0,
    }
}

pub(super) fn parsed_state(c: &ReviewQueueCandidate) -> Option<serde_json::Map<String, Value>> {
    let raw = c.state.as_deref()?;
    match serde_json::from_str::<Value>(raw).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

pub(super) fn state_value(
    state: &Option<serde_json::Map<String, Value>>,
    key: &str,
) -> Option<Value> {
    state
        .as_ref()
        .and_then(|m| m.get(key))
        .filter(|v| !v.is_null())
        .cloned()
}

pub(super) fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub(super) fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

pub(super) fn created_ms(raw: Option<&Value>) -> f64 {
    let ms = match raw {
        Some(v @ Value::Number(_)) => v.as_f64(),
        Some(v @ Value::String(s)) if !s.is_empty() => parse_timestamp_ms(v).map(|ms| ms as f64),
        _ => None,
    };
    ms.filter(|v| v.is_finite()).unwrap_or(0.0)
}

pub(super) fn stable_hash(day_index: i64, value: &str) -> f64 {
    let mut hash = (2_166_136_261u32 ^ (day_index as i32 as u32)) as i32;
    for unit in value.encode_utf16() {
        hash = (hash ^ i32::from(unit)).wrapping_mul(16_777_619);
    }
    if value.is_empty() {
        f64::from(hash)
    } else {
        f64::from(hash as u32)
    }
}

pub(super) fn folder_path(folders: &HashMap<String, FolderProfile>, folder_id: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut cursor = Some(folder_id);
    for _ in 0..32 {
        let Some(id) = cursor.filter(|id| !id.is_empty()) else {
            break;
        };
        let Some(folder) = folders.get(id) else {
            break;
        };
        parts.push(folder.title.as_str());
        cursor = folder.parent_id.as_deref();
    }
    parts.reverse();
    parts.join("/")
}

pub(super) fn path_ids_for(
    folders: &HashMap<String, FolderProfile>,
    deck_id: &str,
    id: &str,
) -> Vec<String> {
    let mut path = Vec::new();
    let mut seen = HashSet::new();
    let mut current = deck_id;
    while !current.is_empty() && seen.insert(current.to_string()) {
        path.push(current.to_string());
        match folders.get(current).and_then(|f| f.parent_id.as_deref()) {
            Some(parent) if !parent.is_empty() => current = parent,
            _ => break,
        }
    }
    path.reverse();
    path.push(id.to_string());
    path
}

pub(super) fn max_days_for(profiles: &HashMap<String, DeckProfile>, deck_id: &str) -> f64 {
    let raw = profiles
        .get(deck_id)
        .and_then(|p| p.maximum_interval)
        .filter(|v| v.is_finite() && *v != 0.0)
        .unwrap_or(36_500.0);
    js_round(raw).max(1.0)
}
