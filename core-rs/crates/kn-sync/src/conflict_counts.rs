//! 同步冲突按第 9.6 节裁决对象计数的纯函数：内容/排程按卡、结构按分区、设置按全局与各牌组，四类独立不互相去重。
//! 输入为冲突记录 JSON 数组，输出 camelCase 计数，供桌面 N-API 与安卓 JNI 共用；零 IO、无 unsafe、不 panic。
#[cfg(test)]
#[path = "conflict_counts_tests.rs"]
mod tests;

use std::collections::HashSet;

use kn_kernel::{KnError, KnResult};
use serde::Serialize;
use serde_json::{json, Value};

const DECK_SETTING_PREFIX: &str = "deckOverrides:";
const STRUCTURE_REASONS: [&str; 4] = ["children", "structure", "cycle", "restore"];

/// 四类冲突的待裁决对象数及独立相加后的总数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConflictObjectCounts {
    pub content: usize,
    pub structure: usize,
    pub schedule: usize,
    pub settings: usize,
    pub total: usize,
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// 待写回列表中属于结构等待的条目：原因字符串命中 children / structure / cycle / restore。
pub fn is_structure_pending(item: &Value) -> bool {
    item.get("reason")
        .and_then(Value::as_str)
        .is_some_and(|reason| STRUCTURE_REASONS.contains(&reason))
}

/// 结构冲突按分区归并；记录未携带非空 partition 时归入待办分区。
fn structure_partition(item: &Value) -> &str {
    let partition = item
        .get("partition")
        .filter(|v| !v.is_null())
        .or_else(|| item.get("section"));
    match partition.and_then(Value::as_str) {
        Some("memory") => "memory",
        Some("system") => "system",
        _ => "todo",
    }
}

fn count_kind_by_node_id(items: &[Value], kind: &str) -> usize {
    items
        .iter()
        .filter(|item| item.get("kind").and_then(Value::as_str) == Some(kind))
        .filter_map(|item| non_empty_str(item.get("nodeId")))
        .collect::<HashSet<_>>()
        .len()
}

/// 排程冲突按卡去重计数。
pub fn count_schedule_conflicts(items: &[Value]) -> usize {
    count_kind_by_node_id(items, "schedule")
}

/// 内容冲突按卡去重计数。
pub fn count_content_conflicts(items: &[Value]) -> usize {
    count_kind_by_node_id(items, "content")
}

/// 结构冲突按分区去重计数。
pub fn count_structure_conflicts(items: &[Value]) -> usize {
    items
        .iter()
        .filter(|item| item.get("kind").and_then(Value::as_str) == Some("structure"))
        .map(structure_partition)
        .collect::<HashSet<_>>()
        .len()
}

/// 全局设置整套计 1 个对象，每个复习牌组各计 1 个对象；缺少键的旧条目无法归并，逐条计入。
pub fn count_settings_conflicts(items: &[Value]) -> usize {
    let mut objects: HashSet<&str> = HashSet::new();
    let mut unidentified = 0usize;
    for item in items {
        let key = item
            .get("local")
            .and_then(|local| local.get("key"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if key.is_empty() {
            unidentified += 1;
        } else if key.starts_with(DECK_SETTING_PREFIX) {
            objects.insert(key);
        } else {
            objects.insert("global");
        }
    }
    objects.len() + unidentified
}

/// 一次返回四类对象数与总数。
pub fn summarize_conflicts(items: &[Value], settings: &[Value]) -> ConflictObjectCounts {
    let content = count_content_conflicts(items);
    let structure = count_structure_conflicts(items);
    let schedule = count_schedule_conflicts(items);
    let settings = count_settings_conflicts(settings);
    ConflictObjectCounts {
        content,
        structure,
        schedule,
        settings,
        total: content + structure + schedule + settings,
    }
}

fn array_arg<'a>(args: &'a Value, key: &str) -> KnResult<&'a [Value]> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(KnError::InvalidInput(format!("{key} 必须为数组"))),
    }
}

fn to_json<T: Serialize>(value: T) -> KnResult<Value> {
    serde_json::to_value(value).map_err(|e| KnError::Serialization(e.to_string()))
}

/// 输入 `{"items":[...],"settings":[...]}`，输出 `{content,structure,schedule,settings,total}`。
pub fn summarize_conflicts_json(args: &Value) -> KnResult<Value> {
    let items = array_arg(args, "items")?;
    let settings = array_arg(args, "settings")?;
    let mut summary = to_json(summarize_conflicts(items, settings))?;
    if args["includeEntries"] == true {
        summary["structurePendingEntries"] =
            json!(items.iter().filter(|i| i["kind"] == "structure").count());
    }
    Ok(summary)
}

/// 入站报告可能只附带截断列表。完整条目数用于扣减，列表内非结构条目数单独返回。
pub fn pending_counts_json(args: &Value) -> KnResult<Value> {
    let items = array_arg(args, "items")?;
    let listed = items
        .iter()
        .filter(|item| is_structure_pending(item))
        .count();
    let entries = args["rawEntries"]
        .as_f64()
        .unwrap_or(listed as f64)
        .max(0.0);
    Ok(json!({
        "structure": usize::from(entries > 0.0),
        "entries": entries,
        "waiting": items.len() - listed,
        "listedStructure": usize::from(listed > 0)
    }))
}

/// 输入 `{"items":[...]}`，输出内容冲突对象数。
pub fn count_content_conflicts_json(args: &Value) -> KnResult<Value> {
    Ok(json!(count_content_conflicts(array_arg(args, "items")?)))
}

/// 输入 `{"items":[...]}`，输出结构冲突分区数。
pub fn count_structure_conflicts_json(args: &Value) -> KnResult<Value> {
    Ok(json!(count_structure_conflicts(array_arg(args, "items")?)))
}

/// 输入 `{"items":[...]}`，输出排程冲突对象数。
pub fn count_schedule_conflicts_json(args: &Value) -> KnResult<Value> {
    Ok(json!(count_schedule_conflicts(array_arg(args, "items")?)))
}

/// 输入 `{"items":[...]}`，输出设置冲突对象数。
pub fn count_settings_conflicts_json(args: &Value) -> KnResult<Value> {
    Ok(json!(count_settings_conflicts(array_arg(args, "items")?)))
}

/// 输入 `{"reason":...}`，输出该条目是否属于结构等待。
pub fn is_structure_pending_json(args: &Value) -> KnResult<Value> {
    Ok(Value::Bool(is_structure_pending(args)))
}
