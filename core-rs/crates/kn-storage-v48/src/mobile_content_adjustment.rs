//! 优先度换档纯计划：调整字段规范化、合法性校验、捕获判定、应用判定与批量应用判定。
use crate::mobile_conflict_decision_read::{js_strict_eq_opt, js_truthy};
use crate::mobile_content_write::{js_safe_integer, sha256_hex};
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};

const ASCENDING_SCALE: &str = "ascending-v1";
const EVENT_LIMIT: usize = 512;
const MAX_JS_DATE_MS: i64 = 8_640_000_000_000_000;
const MAX_SAFE_F64: f64 = 9_007_199_254_740_991.0;
const DAY_MS: f64 = 86_400_000.0;
const DUE_SLACK_MS: i64 = 2 * 86_400_000;
const CANONICAL_KEYS: [&str; 7] = [
    "event", "digest", "at", "priority", "anchor", "progress", "due",
];

/// 调整纯计划统一分发：供存储层纯计划入口按 op 调用，未命中返回 None。
pub fn plan_content_adjustment_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planContentAdjustmentCanonical" => Some(Ok(plan_canonical(args))),
        "planContentAdjustmentValid" => Some(Ok(plan_valid(args))),
        "planContentAdjustmentCapture" => Some(Ok(plan_capture(args))),
        "planContentAdjustmentApply" => Some(Ok(plan_apply(args))),
        "planContentAdjustmentApplyBatch" => Some(Ok(plan_apply_batch(args))),
        _ => None,
    }
}

fn is_digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 对齐 JS `Math.round`：正数按 floor(x + 0.5)，半值向正无穷取整。
fn js_round(value: f64) -> f64 {
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    if (0.0..0.5).contains(&value) {
        return 0.0;
    }
    if (-0.5..0.0).contains(&value) {
        return -0.0;
    }
    (value + 0.5).floor()
}

fn plan_canonical(args: &Value) -> Value {
    let source = args.get("adjustment").filter(|item| item.is_object());
    let mut out = Map::new();
    for key in CANONICAL_KEYS {
        if let Some(value) = source.and_then(|item| item.get(key)) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(out)
}

/// 对齐桌面 `validAdjustment`：缺失调整视为合法，其余逐字段核对。
fn valid_adjustment(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    let Some(adjustment) = obj.get("todoAdjustment") else {
        return true;
    };
    let Some(a) = adjustment.as_object() else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) == Some("folder") {
        return false;
    }
    if obj.get("priorityScale").and_then(Value::as_str) != Some(ASCENDING_SCALE) {
        return false;
    }
    let Some(event) = a.get("event").and_then(Value::as_str) else {
        return false;
    };
    let units = event.encode_utf16().count();
    if units == 0 || units > EVENT_LIMIT {
        return false;
    }
    let Some(digest) = a.get("digest").and_then(Value::as_str) else {
        return false;
    };
    if !is_digest(digest) {
        return false;
    }
    if !js_strict_eq_opt(a.get("priority"), obj.get("priority")) {
        return false;
    }
    let (Some(at), Some(due), Some(anchor)) = (
        js_safe_integer(a.get("at")),
        js_safe_integer(a.get("due")),
        js_safe_integer(a.get("anchor")),
    ) else {
        return false;
    };
    if at <= 0 || anchor < at || due < anchor - DUE_SLACK_MS || due > MAX_JS_DATE_MS {
        return false;
    }
    let Some(progress) = a.get("progress").and_then(Value::as_f64) else {
        return false;
    };
    progress.is_finite() && (0.0..=1.0).contains(&progress)
}

fn plan_valid(args: &Value) -> Value {
    let value = args.get("value").unwrap_or(&Value::Null);
    json!({"valid": valid_adjustment(value)})
}

/// 捕获判定：仅当已保存周期与当前阅读状态、最近待办事件完全对应时返回调整载荷。
fn plan_capture(args: &Value) -> Value {
    let none = json!({"value": Value::Null});
    if !args
        .get("ascending")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return none;
    }
    let saved = args.get("saved").unwrap_or(&Value::Null);
    let Some(cycle) = saved.get("cycle").filter(|item| js_truthy(item)) else {
        return none;
    };
    if !js_strict_eq_opt(cycle.get("priority"), args.get("priority")) {
        return none;
    }
    let Some(state) = args.get("state").filter(|item| js_truthy(item)) else {
        return none;
    };
    if !state.get("enabled").is_some_and(js_truthy) {
        return none;
    }
    if !js_strict_eq_opt(state.get("last_read_at"), cycle.get("at")) {
        return none;
    }
    if !js_strict_eq_opt(state.get("due_at"), cycle.get("due")) {
        return none;
    }
    let Some(entry) = args.get("entry").filter(|item| js_truthy(item)) else {
        return none;
    };
    if !js_strict_eq_opt(entry.get("event_id"), saved.get("event")) {
        return none;
    }
    let after_state = entry
        .get("after_state")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut out = Map::new();
    out.insert(
        "event".to_owned(),
        saved.get("event").cloned().unwrap_or(Value::Null),
    );
    out.insert("digest".to_owned(), Value::String(sha256_hex(after_state)));
    for key in ["at", "priority", "anchor", "progress", "due"] {
        out.insert(
            key.to_owned(),
            cycle.get(key).cloned().unwrap_or(Value::Null),
        );
    }
    json!({"value": {"todoAdjustment": Value::Object(out)}})
}

/// 应用判定：核对调整、节点优先度、阅读状态、评价日志与既有周期，给出写入与改期参数。
fn plan_apply(args: &Value) -> Value {
    let none = json!({"write": false});
    if !args
        .get("ascending")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return none;
    }
    let value = args.get("value").unwrap_or(&Value::Null);
    let Some(adjustment) = value.get("todoAdjustment").filter(|item| js_truthy(item)) else {
        return none;
    };
    if !valid_adjustment(value) {
        return none;
    }
    let node_priority = args
        .get("node")
        .filter(|item| js_truthy(item))
        .and_then(|item| item.get("priority"));
    if !js_strict_eq_opt(node_priority, adjustment.get("priority")) {
        return none;
    }
    let Some(state) = args.get("state").filter(|item| js_truthy(item)) else {
        return none;
    };
    if !state.get("enabled").is_some_and(js_truthy) {
        return none;
    }
    if !state.get("reps").is_some_and(js_truthy) {
        return none;
    }
    if !js_strict_eq_opt(state.get("last_read_at"), adjustment.get("at")) {
        return none;
    }
    let Some(log) = args.get("log").filter(|item| js_truthy(item)) else {
        return none;
    };
    if !js_strict_eq_opt(log.get("event_id"), adjustment.get("event")) {
        return none;
    }
    let Some(after_state) = log.get("after_state").and_then(Value::as_str) else {
        return none;
    };
    let digest = adjustment
        .get("digest")
        .and_then(Value::as_str)
        .unwrap_or("");
    if sha256_hex(after_state) != digest {
        return none;
    }
    let Ok(saved_state) = serde_json::from_str::<Value>(after_state) else {
        return none;
    };
    let original = saved_state
        .get("todo")
        .and_then(|item| item.get("result"))
        .unwrap_or(&Value::Null);
    let due_at = saved_state.get("due_at");
    let actual_due = match due_at {
        Some(item) if !item.is_null() => Some(item.clone()),
        _ => original.get("due").cloned(),
    };
    if !js_truthy(original) {
        return none;
    }
    if !js_strict_eq_opt(original.get("at"), adjustment.get("at")) {
        return none;
    }
    if !js_strict_eq_opt(original.get("count"), state.get("reps")) {
        return none;
    }
    let Some(days) = original.get("days").and_then(Value::as_array) else {
        return none;
    };
    if days.len() != 11 {
        return none;
    }
    if !days
        .iter()
        .all(|day| day.as_f64().is_some_and(|d| d.is_finite() && d > 0.0))
    {
        return none;
    }
    let saved = args.get("saved").unwrap_or(&Value::Null);
    let prior = if js_strict_eq_opt(saved.get("event"), adjustment.get("event")) {
        saved.get("cycle")
    } else {
        None
    };
    if !js_strict_eq_opt(state.get("due_at"), actual_due.as_ref())
        && !js_strict_eq_opt(state.get("due_at"), prior.and_then(|item| item.get("due")))
    {
        return none;
    }
    let Some(priority) =
        js_safe_integer(adjustment.get("priority")).filter(|p| (0..11).contains(p))
    else {
        return none;
    };
    let day = days
        .get(priority as usize)
        .and_then(Value::as_f64)
        .unwrap_or(f64::NAN);
    let interval = js_round(day * DAY_MS);
    if !interval.is_finite() || interval.fract() != 0.0 || interval.abs() > MAX_SAFE_F64 {
        return none;
    }
    let interval_int = interval as i64;
    let prior_same = prior.is_some_and(|item| {
        js_strict_eq_opt(item.get("priority"), adjustment.get("priority"))
            && js_strict_eq_opt(item.get("anchor"), adjustment.get("anchor"))
            && js_strict_eq_opt(item.get("progress"), adjustment.get("progress"))
            && js_strict_eq_opt(item.get("due"), adjustment.get("due"))
    });
    let unchanged = js_strict_eq_opt(state.get("due_at"), adjustment.get("due"))
        && state.get("interval_ms").and_then(Value::as_f64) == Some(interval)
        && prior_same;
    if unchanged {
        return none;
    }
    let Some(mut cycle) = original.as_object().cloned() else {
        return none;
    };
    for key in ["anchor", "progress", "due", "priority"] {
        if let Some(item) = adjustment.get(key) {
            cycle.insert(key.to_owned(), item.clone());
        }
    }
    json!({
        "write": true,
        "setting": {
            "event": adjustment.get("event").cloned().unwrap_or(Value::Null),
            "cycle": Value::Object(cycle),
        },
        "due": adjustment.get("due").cloned().unwrap_or(Value::Null),
        "interval": interval_int,
    })
}

fn plan_apply_batch(args: &Value) -> Value {
    let items = args
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let plans: Vec<Value> = items.iter().map(plan_apply).collect();
    json!({"plans": plans})
}

#[cfg(test)]
#[path = "mobile_content_adjustment_tests.rs"]
mod tests;
