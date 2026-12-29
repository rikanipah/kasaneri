//! 入站同步选择纯计划：校验批次、核对原始操作、登记裁决与争议并计算复习/阅读排程写入。
use crate::mobile_conflict_decision_read::{
    decision_key, dispute_key_from, js_strict_eq_opt, js_to_number, js_truthy, round_of,
    sorted_pair,
};
use crate::mobile_conflict_selection::{apply_plan_to_state, plan_selection, SelectionContext};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

const ERR_BATCH: &str = "同步选择批次无效。";
const ERR_FORMAT: &str = "同步选择格式无效。";
const ERR_OPS: &str = "双方原始操作尚未齐全，或其中一条已撤销。";
const ERR_DISPUTE: &str = "两端选择不同，已保留双方选择，请在冲突详情再次选择。";
const MAX_BATCH: usize = 200;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn message_of(error: &KnError) -> String {
    match error {
        KnError::InvalidInput(message) => message.clone(),
        other => other.to_string(),
    }
}

fn object_field(args: &Value, key: &str) -> Map<String, Value> {
    args.get(key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn valid_id(id: &str) -> bool {
    let units = id.encode_utf16().count();
    (8..=80).contains(&units)
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | ':' | '-'))
}

fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER)
        .then_some(number as i64)
}

struct Event {
    pair: [String; 2],
    pair_values: [Value; 2],
    key: String,
    value: Value,
}

fn parse_event(value: &Value) -> KnResult<Event> {
    let fail = || invalid(ERR_FORMAT);
    let pair = value
        .get("pair")
        .and_then(Value::as_array)
        .filter(|items| items.len() == 2)
        .ok_or_else(fail)?;
    let left = pair[0]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or_else(fail)?;
    let right = pair[1]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or_else(fail)?;
    if left == right {
        return Err(fail());
    }
    let operation = value
        .get("operationId")
        .and_then(Value::as_str)
        .filter(|id| *id == left || *id == right)
        .ok_or_else(fail)?;
    let at = value
        .get("at")
        .filter(|item| item.is_number())
        .ok_or_else(fail)?;
    at.as_f64()
        .filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(fail)?;
    let round = match value.get("round") {
        None => 0_i64,
        Some(item) => safe_integer(item).filter(|v| *v >= 0).ok_or_else(fail)?,
    };
    let sorted = sorted_pair(left, right);
    let pair_values = [
        Value::String(sorted[0].clone()),
        Value::String(sorted[1].clone()),
    ];
    let event = json!({
        "pair": [sorted[0], sorted[1]],
        "operationId": operation,
        "at": at.clone(),
        "round": round,
    });
    Ok(Event {
        key: decision_key(&sorted),
        pair: sorted,
        pair_values,
        value: event,
    })
}

fn find_logs<'a>(ops: &'a [Value], pair: &[String; 2]) -> Vec<&'a Value> {
    let mut out = Vec::new();
    for id in pair {
        for op in ops {
            if op.get("id").and_then(Value::as_str) == Some(id.as_str()) {
                out.push(op);
            }
        }
    }
    out
}

fn plan_item(value: &Value, state: &mut State) -> Value {
    let Ok(event) = parse_event(value) else {
        return json!({"error": ERR_FORMAT});
    };
    let current = state
        .decisions
        .get(&event.key)
        .filter(|item| js_truthy(item))
        .cloned();
    if let Some(current) = current {
        let current_round = js_to_number(Some(&round_of(&current)));
        let event_round = js_to_number(Some(&round_of(&event.value)));
        if current_round > event_round {
            return json!({"writes": []});
        }
        if current_round == event_round {
            if js_strict_eq_opt(current.get("operationId"), event.value.get("operationId")) {
                return json!({"writes": []});
            }
            let conflict_key = dispute_key_from(
                &event.pair_values,
                event.value.get("operationId").unwrap_or(&Value::Null),
                &round_of(&event.value),
            );
            let mut writes = Vec::new();
            if !state.disputes.get(&conflict_key).is_some_and(js_truthy) {
                let record = json!({"local": current, "incoming": event.value});
                writes.push(json!({"type": "dispute", "key": conflict_key, "value": record}));
                state.disputes.insert(conflict_key, record);
            }
            return json!({"writes": writes, "error": ERR_DISPUTE});
        }
    }
    let logs = find_logs(&state.ops, &event.pair);
    let operation = event.value.get("operationId").unwrap_or(&Value::Null);
    let selected = logs
        .iter()
        .find(|op| js_strict_eq_opt(op.get("id"), Some(operation)))
        .copied();
    let other = logs
        .iter()
        .find(|op| !js_strict_eq_opt(op.get("id"), Some(operation)))
        .copied();
    let (Some(selected), Some(other)) = (selected, other) else {
        return json!({"error": ERR_OPS});
    };
    if !js_strict_eq_opt(selected.get("nodeId"), other.get("nodeId"))
        || !js_strict_eq_opt(selected.get("kind"), other.get("kind"))
        || selected.get("undoneAt").is_some_and(js_truthy)
        || other.get("undoneAt").is_some_and(js_truthy)
    {
        return json!({"error": ERR_OPS});
    }
    let node_id = selected.get("nodeId").and_then(Value::as_str).unwrap_or("");
    let node = state.nodes.get(node_id);
    let ctx = SelectionContext {
        incoming: selected,
        local: other,
        selected,
        node,
        review: state.review.get(node_id),
        reading: state.reading.get(node_id),
        review_enabled: state.review_enabled.get(node_id),
        study_settings: Some(&state.study_settings),
        now: state.now,
    };
    let plan = match plan_selection(&ctx) {
        Ok(plan) => plan,
        Err(error) => return json!({"error": message_of(&error)}),
    };
    let decision_write = json!({"type": "decision", "key": event.key, "value": event.value});
    let mut writes = plan.writes.clone();
    writes.push(decision_write);
    let mut item = json!({"writes": writes, "applied": true});
    if let Some(delegate) = &plan.delegate {
        item["delegate"] = delegate.clone();
    } else {
        apply_plan_to_state(
            &plan,
            &mut state.review,
            &mut state.reading,
            &mut state.review_enabled,
        );
    }
    state.decisions.insert(event.key, event.value);
    item
}

struct State {
    decisions: Map<String, Value>,
    disputes: Map<String, Value>,
    nodes: Map<String, Value>,
    review: Map<String, Value>,
    reading: Map<String, Value>,
    review_enabled: Map<String, Value>,
    study_settings: Value,
    ops: Vec<Value>,
    now: i64,
}

/// 批量入站选择计划：调用方按序传入已排序选择与当前库状态，返回逐项写入或错误。
pub fn plan_conflict_apply_decisions(args: &Value) -> KnResult<Value> {
    let values = args
        .get("values")
        .and_then(Value::as_array)
        .filter(|items| items.len() <= MAX_BATCH)
        .ok_or_else(|| invalid(ERR_BATCH))?;
    let mut state = State {
        decisions: object_field(args, "decisions"),
        disputes: object_field(args, "disputes"),
        nodes: object_field(args, "nodes"),
        review: object_field(args, "review"),
        reading: object_field(args, "reading"),
        review_enabled: object_field(args, "reviewEnabled"),
        study_settings: args.get("studySettings").cloned().unwrap_or(Value::Null),
        ops: args
            .get("ops")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        now: args
            .get("now")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .trunc() as i64,
    };
    let items: Vec<Value> = values
        .iter()
        .map(|value| plan_item(value, &mut state))
        .collect();
    Ok(json!({"items": items}))
}

#[cfg(test)]
#[path = "mobile_conflict_apply_decisions_tests.rs"]
mod tests;
