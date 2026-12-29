//! 库内存档保留份数与整库对比差异的纯计算（无 IO、无 unsafe、不 panic）。
//! 输入输出均为 camelCase JSON：数据库读取、文件 IO、显示名查询与设置 JSON 键序由适配层负责。
//! 领域分发名：`planArchiveRetention`、`archiveCompareRows`。
#[cfg(test)]
#[path = "package_archive_tests.rs"]
mod tests;

use std::collections::HashSet;

use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

const DAY_MS: i64 = 86_400_000;
const MAX_SAFE: i64 = 9_007_199_254_740_991;
const REASONS: [&str; 5] = ["manual", "daily", "restore", "upgrade", "force"];

fn invalid(message: impl Into<String>) -> KnError {
    KnError::InvalidInput(message.into())
}

fn safe_int(value: &Value, key: &str) -> KnResult<i64> {
    value
        .as_i64()
        .filter(|n| (-MAX_SAFE..=MAX_SAFE).contains(n))
        .ok_or_else(|| invalid(format!("{key} 必须为安全整数")))
}

fn non_negative(value: &Value, key: &str) -> KnResult<i64> {
    let n = safe_int(value, key)?;
    if n < 0 {
        return Err(invalid(format!("{key} 不能为负数")));
    }
    Ok(n)
}

fn parse_policy(args: &Map<String, Value>) -> KnResult<(i64, i64, i64)> {
    let policy = args
        .get("policy")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("缺少 policy 对象"))?;
    let start = match policy.get("start") {
        None | Some(Value::Null) => 0,
        Some(v) => safe_int(v, "policy.start")?,
    };
    if !(0..=1439).contains(&start) {
        return Err(invalid("policy.start 必须在 0..1440"));
    }
    let days = match policy.get("days") {
        None | Some(Value::Null) => 7,
        Some(v) => non_negative(v, "policy.days")?,
    };
    let count = match policy.get("count") {
        None | Some(Value::Null) => 3,
        Some(v) => non_negative(v, "policy.count")?,
    };
    Ok((start, days, count))
}

/// 领域分发入口：按 op 选择归档保留份数或整库对比差异计算。
pub fn archive_op(op: &str, args: &Value) -> KnResult<Value> {
    match op {
        "planArchiveRetention" => plan_archive_retention_json(args),
        "archiveCompareRows" => archive_compare_rows_json(args),
        _ => Err(invalid(format!("未知归档操作：{op}"))),
    }
}

/// 按桌面 `retained` 逐条一致保留：manual 永久保留；restore/upgrade/force 共享保底份数；
/// 超过天数的丢弃；daily 24 小时内保留，其余按调用方给出的本地日期键每日保留最新一份。
pub fn plan_archive_retention_json(args: &Value) -> KnResult<Value> {
    let obj = args.as_object().ok_or_else(|| invalid("参数必须为对象"))?;
    let now = safe_int(obj.get("now").ok_or_else(|| invalid("缺少 now"))?, "now")?;
    let (_start, days, count) = parse_policy(obj)?;
    let rows = obj
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("rows 必须为数组"))?;
    let mut protected = 0i64;
    let mut days_seen: HashSet<String> = HashSet::new();
    let mut keep = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let row = row
            .as_object()
            .ok_or_else(|| invalid("rows 元素必须为对象"))?;
        let reason = row
            .get("reason")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("reason 必须为字符串"))?;
        if !REASONS.contains(&reason) {
            return Err(invalid(format!("未知存档原因：{reason}")));
        }
        let at = safe_int(row.get("at").ok_or_else(|| invalid("缺少 at"))?, "at")?;
        let paused = match row.get("paused") {
            None | Some(Value::Null) => 0,
            Some(v) => non_negative(v, "paused")?,
        };
        if reason == "manual" {
            keep.push(index);
            continue;
        }
        if reason != "daily" {
            protected += 1;
            if protected <= count {
                keep.push(index);
                continue;
            }
        }
        let age = i128::from(now) - i128::from(at) - i128::from(paused);
        if age > i128::from(days) * i128::from(DAY_MS) {
            continue;
        }
        if reason != "daily" || age <= i128::from(DAY_MS) {
            keep.push(index);
            continue;
        }
        let day_key = match row.get("dayKey") {
            Some(Value::String(s)) if !s.is_empty() => s,
            _ => return Err(invalid("daily 行缺少 dayKey")),
        };
        if !days_seen.insert(day_key.clone()) {
            continue;
        }
        keep.push(index);
    }
    Ok(json!({ "keep": keep }))
}

fn js_number_string(f: f64) -> String {
    if f == 0.0 {
        return "0".to_string();
    }
    if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
        return format!("{}", f as i64);
    }
    format!("{f}")
}

/// 对齐 JS `String(value)` 对 SQLite 常见标量的结果。
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                js_number_string(f)
            } else {
                n.to_string()
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn display(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "—".to_string(),
        Some(v) => js_string(v),
    }
}

fn is_nullish(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::Null))
}

fn format_side(side: &Map<String, Value>, changed: &[&String], present: bool) -> String {
    if !present {
        return "—".to_string();
    }
    if changed.is_empty() {
        return "✓".to_string();
    }
    changed
        .iter()
        .map(|k| format!("{k} · {}", display(side.get(*k))))
        .collect::<Vec<_>>()
        .join("\n")
}

fn due(value: Option<&Value>) -> Option<Value> {
    let raw = match value {
        Some(Value::String(s)) => s,
        _ => return None,
    };
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let state = parsed.as_object()?;
    let at = state
        .get("dueAt")
        .filter(|v| !v.is_null())
        .or_else(|| state.get("due_at").filter(|v| !v.is_null()))?;
    match at {
        Value::Number(n) => Some(Value::Number(n.clone())),
        Value::String(s) => Some(Value::String(s.clone())),
        _ => None,
    }
}

fn operation(side: &Map<String, Value>) -> Option<Value> {
    if is_nullish(side.get("event_id")) {
        return None;
    }
    let action_value = side
        .get("rating")
        .filter(|v| !v.is_null())
        .or_else(|| side.get("action").filter(|v| !v.is_null()))
        .or_else(|| side.get("kind").filter(|v| !v.is_null()));
    let action = match action_value {
        Some(v) => js_string(v),
        None => String::new(),
    };
    let at = match side.get("reviewed_at") {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        _ => Value::Null,
    };
    let undone = match side.get("undone_at") {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        _ => Value::Null,
    };
    let mut event = Map::new();
    event.insert("action".to_string(), Value::String(action));
    event.insert("at".to_string(), at);
    event.insert("undone".to_string(), undone);
    if let Some(v) = due(side.get("before_state")) {
        event.insert("dueBefore".to_string(), v);
    }
    if let Some(v) = due(side.get("after_state")) {
        event.insert("dueAfter".to_string(), v);
    }
    Some(Value::Object(event))
}

fn diff_row(
    table: &str,
    ids: &[String],
    compare: &[String],
    history: bool,
    a: &Map<String, Value>,
    b: &Map<String, Value>,
) -> Value {
    let changed: Vec<&String> = compare
        .iter()
        .filter(|key| a.get(*key) != b.get(*key))
        .collect();
    let key = ids
        .iter()
        .map(|k| {
            match a
                .get(k)
                .filter(|v| !v.is_null())
                .or_else(|| b.get(k).filter(|v| !v.is_null()))
            {
                Some(v) => js_string(v),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" / ");
    let first = &ids[0];
    let a_present = !is_nullish(a.get(first));
    let b_present = !is_nullish(b.get(first));
    let change = if !a_present {
        "add"
    } else if !b_present {
        "remove"
    } else {
        "modify"
    };
    let mut out = Map::new();
    out.insert("change".to_string(), json!(change));
    out.insert("key".to_string(), json!(key));
    out.insert(
        "now".to_string(),
        json!(format_side(a, &changed, a_present)),
    );
    out.insert(
        "then".to_string(),
        json!(format_side(b, &changed, b_present)),
    );
    if table == "card_relations" {
        let relation = match a.get("kind").filter(|v| !v.is_null()) {
            Some(v) => js_string(v),
            None => match b.get("kind") {
                Some(v) if v.is_null() => "null".to_string(),
                Some(v) => js_string(v),
                None => "undefined".to_string(),
            },
        };
        out.insert("relation".to_string(), json!(relation));
    }
    if matches!(table, "nodes" | "assets") {
        let fields: Vec<Value> = changed
            .iter()
            .map(|k| {
                json!({
                    "field": k,
                    "now": display(a.get(*k)),
                    "then": display(b.get(*k)),
                })
            })
            .collect();
        out.insert("fields".to_string(), Value::Array(fields));
    }
    if history {
        if let Some(ev) = operation(a) {
            out.insert("currentEvent".to_string(), ev);
        }
        if let Some(ev) = operation(b) {
            out.insert("priorEvent".to_string(), ev);
        }
    }
    Value::Object(out)
}

/// 对单页已查询行计算对比差异：字段变更、键、变更类型、显示文本与复习事件；不查库不拼卡名。
pub fn archive_compare_rows_json(args: &Value) -> KnResult<Value> {
    let obj = args.as_object().ok_or_else(|| invalid("参数必须为对象"))?;
    let table = obj
        .get("table")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("table 必须为字符串"))?;
    let string_list = |key: &str| -> KnResult<Vec<String>> {
        let items = obj
            .get(key)
            .and_then(Value::as_array)
            .ok_or_else(|| invalid(format!("{key} 必须为数组")))?;
        items
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| invalid(format!("{key} 元素必须为字符串")))
            })
            .collect()
    };
    let ids = string_list("ids")?;
    if ids.is_empty() {
        return Err(invalid("ids 不能为空"));
    }
    let compare = string_list("compare")?;
    let history = obj.get("history").and_then(Value::as_bool).unwrap_or(false);
    let rows = obj
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("rows 必须为数组"))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let row = row
            .as_object()
            .ok_or_else(|| invalid("rows 元素必须为对象"))?;
        let a = row
            .get("a")
            .and_then(Value::as_object)
            .ok_or_else(|| invalid("rows.a 必须为对象"))?;
        let b = row
            .get("b")
            .and_then(Value::as_object)
            .ok_or_else(|| invalid("rows.b 必须为对象"))?;
        out.push(diff_row(table, &ids, &compare, history, a, b));
    }
    Ok(json!({ "rows": out }))
}
