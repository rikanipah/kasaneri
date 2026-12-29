//! 排程冲突选择写入纯计划：按桌面 applySelection 计算复习/阅读排程与顽固卡副作用，不访问数据库。
use crate::mobile_conflict_decision_read::{js_strict_eq_opt, js_to_number, js_truthy};
use kn_domain::study_day::{next_day_start_ms, parse_timestamp_ms};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Number, Value};

const ERR_DELETED: &str = "卡片已删除。";
const ERR_REVIEW_STATE: &str = "冲突中的复习排程不完整。";
const ERR_REVIEW_CHANGED: &str = "卡片的复习排程已变化，旧冲突不能覆盖。";
const ERR_READING_STATE: &str = "冲突中的阅读排程不完整。";
const ERR_PUSH_CHANGED: &str = "卡片的推送方式已改变。";
const ERR_READING_CHANGED: &str = "卡片的阅读排程已变化，旧冲突不能覆盖。";
const ERR_UNKNOWN: &str = "无法识别冲突类型。";
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

/// JS 数值输出：整数值输出整数，其余输出浮点。
pub(crate) fn number_json(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value == 0.0 {
        return json!(0);
    }
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        return json!(value as i64);
    }
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

fn flag01(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_f64()?;
    if number == 0.0 {
        Some(0)
    } else if number == 1.0 {
        Some(1)
    } else {
        None
    }
}

fn js_safe_int(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER)
        .then_some(number as i64)
}

/// 对齐 JS `Date.parse` 的 ISO 日期字符串解析；数字与非法文本返回 NaN。
fn parse_js_date(value: Option<&Value>) -> Option<f64> {
    let text = value?.as_str()?.trim();
    let bytes = text.as_bytes();
    if bytes.len() < 10 || bytes[4] != b'-' || !bytes[..4].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let parsed = parse_timestamp_ms(&Value::String(text.to_owned())).or_else(|| {
        if text.len() == 10 {
            parse_timestamp_ms(&Value::String(format!("{text}T00:00:00Z")))
        } else {
            None
        }
    })?;
    Some(parsed as f64)
}

struct ReviewSchedule {
    state: String,
    due: f64,
    stage: f64,
}

fn review_schedule(state: Option<&Value>) -> KnResult<ReviewSchedule> {
    let text = state
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(ERR_REVIEW_STATE))?;
    let parsed: Value = serde_json::from_str(text).map_err(|_| invalid(ERR_REVIEW_STATE))?;
    let due_value = match parsed.get("dueAt") {
        Some(value) if !value.is_null() => value,
        _ => parsed.get("due").unwrap_or(&Value::Null),
    };
    let due = parse_js_date(Some(due_value)).ok_or_else(|| invalid(ERR_REVIEW_STATE))?;
    let stage = js_to_number(parsed.get("state"));
    if ![0.0, 1.0, 2.0, 3.0].contains(&stage) {
        return Err(invalid(ERR_REVIEW_STATE));
    }
    Ok(ReviewSchedule {
        state: text.to_owned(),
        due,
        stage,
    })
}

fn reading_schedule(state: &Value) -> KnResult<[f64; 5]> {
    let row = match state {
        Value::Object(map) => Some(map),
        _ => None,
    };
    let mut out = [0.0; 5];
    for (index, key) in ["due_at", "interval_ms", "reps", "last_read_at", "enabled"]
        .iter()
        .enumerate()
    {
        let number = match row.and_then(|map| map.get(*key)) {
            Some(Value::Number(value)) => value.as_f64().filter(|v| v.is_finite()),
            _ => None,
        };
        out[index] = number.ok_or_else(|| invalid(ERR_READING_STATE))?;
    }
    Ok(out)
}

fn parse_state(op: &Value) -> KnResult<Value> {
    let text = op.get("afterState").and_then(Value::as_str);
    match text {
        Some(text) => serde_json::from_str(text).map_err(|_| invalid(ERR_READING_STATE)),
        None => Ok(Value::Null),
    }
}

fn after_number(value: Option<&Value>, fallback: f64) -> f64 {
    match value {
        Some(value) if !value.is_null() => js_to_number(Some(value)),
        _ => fallback,
    }
}

fn learning_step(value: Option<&Value>) -> i64 {
    let number = after_number(value, 0.0);
    if number.is_nan() {
        return 0;
    }
    let stepped = number.floor().max(0.0);
    if !stepped.is_finite() || stepped == 0.0 {
        0
    } else {
        stepped as i64
    }
}

fn synced_day_learning(
    stage: f64,
    after: &Value,
    reviewed_at: f64,
    due_at: f64,
    study_settings: Option<&Value>,
) -> i64 {
    if stage != 1.0 && stage != 3.0 {
        return 0;
    }
    if let Some(value) = after.get("dayLearning") {
        if let Some(number) = value.as_f64() {
            if number == 0.0 || number == 1.0 {
                return number as i64;
            }
        }
    }
    let configured = match study_settings
        .and_then(|settings| settings.get("dayStartHour"))
        .filter(|value| !value.is_null())
    {
        Some(value) => js_to_number(Some(value)),
        None => 4.0,
    };
    let hour = if configured.is_finite() && (0.0..=23.0).contains(&configured) {
        (configured + 0.5).floor() as u32
    } else {
        4
    };
    let next = next_day_start_ms(reviewed_at.trunc() as i64, hour, None)
        .map(|value| value as f64)
        .unwrap_or(f64::NAN);
    i64::from(reviewed_at.is_finite() && due_at >= next)
}

struct LeechEffect {
    tag: bool,
    review_enabled: i64,
    push_enabled: i64,
    push_due_at: i64,
    toggle_changed: bool,
    value: Value,
}

fn parse_leech_effect(op: &Value, side: &str) -> Option<LeechEffect> {
    let details = op.get("details").and_then(Value::as_str)?;
    let parsed: Value = serde_json::from_str(details).ok()?;
    let effect = parsed.get("leechEffect")?;
    let value = effect.get(side)?;
    let tag = value.get("tag")?.as_bool()?;
    let review_enabled = flag01(value.get("reviewEnabled"))?;
    let push_enabled = flag01(value.get("pushEnabled"))?;
    let push_due_at = js_safe_int(value.get("pushDueAt"))?;
    let previous = effect
        .get("previous")
        .and_then(|item| item.get("reviewEnabled"));
    let after = effect
        .get("after")
        .and_then(|item| item.get("reviewEnabled"));
    let toggle_changed = !js_strict_eq_opt(previous, after);
    Some(LeechEffect {
        tag,
        review_enabled,
        push_enabled,
        push_due_at,
        toggle_changed,
        value: value.clone(),
    })
}

fn leech_write(op: &Value, side: &str) -> Option<Value> {
    let effect = parse_leech_effect(op, side)?;
    let node_id = op.get("nodeId").cloned().unwrap_or(Value::Null);
    let interval = effect
        .value
        .get("pushIntervalMs")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0);
    let reps = effect
        .value
        .get("pushReps")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= 0.0);
    let last_read = effect.value.get("pushLastReadAt");
    let last_ok = match last_read {
        Some(Value::Null) => true,
        Some(Value::Number(number)) => number.as_f64().is_some_and(f64::is_finite),
        _ => false,
    };
    let progress = if interval.is_some() && reps.is_some() && last_ok {
        json!({
            "pushIntervalMs": interval,
            "pushReps": reps,
            "pushLastReadAt": match last_read {
                Some(Value::Number(number)) => number_json(number.as_f64().unwrap_or(0.0)),
                _ => Value::Null,
            },
        })
    } else {
        Value::Null
    };
    Some(json!({
        "type": "leech",
        "nodeId": node_id,
        "op": op,
        "side": side,
        "effect": {
            "tag": effect.tag,
            "reviewEnabled": effect.review_enabled,
            "pushEnabled": effect.push_enabled,
            "pushDueAt": effect.push_due_at,
            "toggleChanged": effect.toggle_changed,
            "progress": progress,
        },
    }))
}

/// 选择计划输入：调用方已按节点读出当前排程与设置。
pub(crate) struct SelectionContext<'a> {
    pub incoming: &'a Value,
    pub local: &'a Value,
    pub selected: &'a Value,
    pub node: Option<&'a Value>,
    pub review: Option<&'a Value>,
    pub reading: Option<&'a Value>,
    pub review_enabled: Option<&'a Value>,
    pub study_settings: Option<&'a Value>,
    pub now: i64,
}

pub(crate) struct SelectionPlan {
    pub writes: Vec<Value>,
    pub delegate: Option<Value>,
    pub review_after: Option<Value>,
    pub reading_after: Option<Value>,
}

fn node_field<'a>(node: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    node.and_then(|item| item.get(key))
}

/// 按桌面 `applySelection` 生成复习/阅读排程与顽固卡写入；排程类操作交由调用方委托。
pub(crate) fn plan_selection(ctx: &SelectionContext<'_>) -> KnResult<SelectionPlan> {
    let node = ctx.node.filter(|value| !value.is_null());
    let kind = node_field(node, "kind").and_then(Value::as_str);
    if node.is_none() || kind == Some("folder") {
        return Err(invalid(ERR_DELETED));
    }
    let incoming_kind = ctx.incoming.get("kind").and_then(Value::as_str);
    if incoming_kind == Some("schedule") {
        return Ok(SelectionPlan {
            writes: Vec::new(),
            delegate: Some(json!({
                "incoming": ctx.incoming,
                "local": ctx.local,
                "selected": ctx.selected,
            })),
            review_after: None,
            reading_after: None,
        });
    }
    let node_id = node_field(node, "id")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| ctx.incoming.get("nodeId").cloned().unwrap_or(Value::Null));
    let choice_local = js_strict_eq_opt(ctx.selected.get("id"), ctx.local.get("id"));
    if incoming_kind == Some("fsrs") {
        let current = ctx.review.filter(|value| !value.is_null());
        let on_device = review_schedule(ctx.local.get("afterState"))?;
        let from_peer = review_schedule(ctx.incoming.get("afterState"))?;
        let matches = |value: &ReviewSchedule| -> bool {
            let Some(current) = current else {
                return false;
            };
            js_strict_eq_opt(
                current.get("state"),
                Some(&Value::String(value.state.clone())),
            ) && js_strict_eq_opt(current.get("due_at"), Some(&number_json(value.due)))
                && js_strict_eq_opt(current.get("stage"), Some(&number_json(value.stage)))
        };
        if kind != Some("cloze") || (!matches(&on_device) && !matches(&from_peer)) {
            return Err(invalid(ERR_REVIEW_CHANGED));
        }
        let next = if choice_local { &on_device } else { &from_peer };
        let current_op = if matches(&on_device) {
            ctx.local
        } else {
            ctx.incoming
        };
        let mut writes = Vec::new();
        if !js_strict_eq_opt(current_op.get("id"), ctx.selected.get("id")) {
            if let Some(write) = leech_write(current_op, "previous") {
                writes.push(write);
            }
        }
        let parsed_next: Value =
            serde_json::from_str(&next.state).map_err(|_| invalid(ERR_REVIEW_STATE))?;
        let stage = after_number(parsed_next.get("state"), 0.0);
        let step = learning_step(parsed_next.get("learningStep"));
        let reviewed_at = js_to_number(ctx.selected.get("reviewedAt"));
        let day_learning = synced_day_learning(
            stage,
            &parsed_next,
            reviewed_at,
            next.due,
            ctx.study_settings,
        );
        let algorithm_version = ctx
            .selected
            .get("algorithmVersion")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null);
        let due_json = number_json(next.due);
        let stage_json = number_json(stage);
        writes.push(json!({
            "type": "reviewSchedule",
            "nodeId": node_id,
            "state": next.state,
            "dueAt": due_json,
            "stage": stage_json,
            "dayLearning": day_learning,
            "learningStep": step,
            "algorithmVersion": algorithm_version,
            "updatedAt": ctx.now,
        }));
        if let Some(write) = leech_write(ctx.selected, "after") {
            writes.push(write);
        }
        return Ok(SelectionPlan {
            writes,
            delegate: None,
            review_after: Some(json!({
                "state": next.state,
                "due_at": due_json,
                "stage": stage_json,
            })),
            reading_after: None,
        });
    }
    if incoming_kind == Some("reading") {
        let current = ctx
            .reading
            .filter(|value| !value.is_null())
            .ok_or_else(|| invalid(ERR_PUSH_CHANGED))?;
        let review_enabled = ctx.review_enabled.is_some_and(js_truthy);
        if kind == Some("cloze") && review_enabled {
            return Err(invalid(ERR_PUSH_CHANGED));
        }
        let on_device = reading_schedule(&parse_state(ctx.local)?)?;
        let from_peer = reading_schedule(&parse_state(ctx.incoming)?)?;
        let actual = reading_schedule(current)?;
        let matches = |value: &[f64; 5]| value.iter().zip(actual.iter()).all(|(a, b)| a == b);
        if !matches(&on_device) && !matches(&from_peer) {
            return Err(invalid(ERR_READING_CHANGED));
        }
        let next = if choice_local { on_device } else { from_peer };
        let next_json: Vec<Value> = next.iter().map(|value| number_json(*value)).collect();
        return Ok(SelectionPlan {
            writes: vec![json!({
                "type": "readingSchedule",
                "nodeId": node_id,
                "next": next_json,
            })],
            delegate: None,
            review_after: None,
            reading_after: Some(json!({
                "due_at": next_json[0],
                "interval_ms": next_json[1],
                "reps": next_json[2],
                "last_read_at": next_json[3],
                "enabled": next_json[4],
            })),
        });
    }
    Err(invalid(ERR_UNKNOWN))
}

/// 把选择写入叠加到调用方的内存状态，供同批后续裁决看到最新排程。
pub(crate) fn apply_plan_to_state(
    plan: &SelectionPlan,
    review: &mut Map<String, Value>,
    reading: &mut Map<String, Value>,
    review_enabled: &mut Map<String, Value>,
) {
    if let Some(after) = &plan.review_after {
        if let Some(node_id) = plan_node_id(&plan.writes, "reviewSchedule") {
            review.insert(node_id, after.clone());
        }
    }
    if let Some(after) = &plan.reading_after {
        if let Some(node_id) = plan_node_id(&plan.writes, "readingSchedule") {
            reading.insert(node_id, after.clone());
        }
    }
    for write in &plan.writes {
        if write.get("type").and_then(Value::as_str) != Some("leech") {
            continue;
        }
        let Some(effect) = write.get("effect") else {
            continue;
        };
        if effect.get("toggleChanged").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let Some(node_id) = write.get("nodeId").and_then(Value::as_str) else {
            continue;
        };
        if let Some(enabled) = effect.get("reviewEnabled") {
            review_enabled.insert(node_id.to_owned(), enabled.clone());
        }
        let row = reading
            .entry(node_id.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Value::Object(map) = row {
            if let Some(enabled) = effect.get("pushEnabled") {
                map.insert("enabled".into(), enabled.clone());
            }
            if let Some(due_at) = effect.get("pushDueAt") {
                map.insert("due_at".into(), due_at.clone());
            }
            if let Some(progress) = effect.get("progress").filter(|value| value.is_object()) {
                map.insert("interval_ms".into(), progress["pushIntervalMs"].clone());
                map.insert("reps".into(), progress["pushReps"].clone());
                map.insert("last_read_at".into(), progress["pushLastReadAt"].clone());
            }
        }
    }
}

fn plan_node_id(writes: &[Value], kind: &str) -> Option<String> {
    writes
        .iter()
        .find(|write| write.get("type").and_then(Value::as_str) == Some(kind))
        .and_then(|write| write.get("nodeId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

#[cfg(test)]
#[path = "mobile_conflict_selection_tests.rs"]
mod tests;
