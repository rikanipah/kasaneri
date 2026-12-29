//! 本地冲突裁决纯计划：校验旧冲突、核对原始操作、计算选择写入并登记裁决、归档与决定。
use crate::mobile_conflict_decision_read::{
    active_dispute_key, decision_key, js_strict_eq_opt, js_truthy, round_of, sorted_pair,
};
use crate::mobile_conflict_selection::{number_json, plan_selection, SelectionContext};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

const ERR_RETIRED: &str = "卡片已清除算法数据，旧请求已失效。";
const ERR_CHOICE: &str = "冲突选择无效。";
const ERR_MISSING: &str = "这份记录缺少双方原始操作，无法应用。";
const ERR_ALREADY: &str = "这份冲突已经选择过。";
const ERR_STALE_OPS: &str = "原始操作已改变或撤销，无法应用。";
const ERR_PAIR: &str = "同步选择格式无效。";

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn object_field(args: &Value, key: &str) -> Map<String, Value> {
    args.get(key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// 与桌面 `isConflictFile` 一致：时间戳与 20 位小写十六进制摘要组成 `.json`。
fn is_conflict_file(file: &str) -> bool {
    let Some(stem) = file.strip_suffix(".json") else {
        return false;
    };
    let Some((stamp, digest)) = stem.rsplit_once('_') else {
        return false;
    };
    !stamp.is_empty()
        && stamp
            .chars()
            .all(|ch| ch.is_ascii_digit() || matches!(ch, 'T' | 'Z' | '-'))
        && digest.len() == 20
        && digest
            .chars()
            .all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch))
}

fn truthy_field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|item| js_truthy(item))
}

fn conflict_parts(args: &Value) -> KnResult<(&Value, &Value)> {
    let conflict = args.get("conflict").filter(|value| value.is_object());
    let incoming = conflict.and_then(|value| truthy_field(value, "incoming"));
    let local = conflict.and_then(|value| truthy_field(value, "local"));
    let (Some(incoming), Some(local)) = (incoming, local) else {
        return Err(invalid(ERR_MISSING));
    };
    let node_id = conflict.and_then(|value| value.get("nodeId"));
    if js_strict_eq_opt(incoming.get("id"), local.get("id"))
        || !js_strict_eq_opt(incoming.get("kind"), local.get("kind"))
        || !js_strict_eq_opt(incoming.get("nodeId"), node_id)
        || !js_strict_eq_opt(local.get("nodeId"), node_id)
    {
        return Err(invalid(ERR_MISSING));
    }
    Ok((incoming, local))
}

fn find_logs<'a>(ops: &'a [Value], ids: [Option<&str>; 2]) -> Vec<&'a Value> {
    let mut out = Vec::new();
    for id in ids.into_iter().flatten() {
        for op in ops {
            if op.get("id").and_then(Value::as_str) == Some(id) {
                out.push(op);
            }
        }
    }
    out
}

fn is_current(logs: &[&Value], op: &Value) -> bool {
    logs.iter().any(|row| {
        js_strict_eq_opt(row.get("id"), op.get("id"))
            && js_strict_eq_opt(row.get("kind"), op.get("kind"))
            && js_strict_eq_opt(row.get("nodeId"), op.get("nodeId"))
            && js_strict_eq_opt(row.get("afterState"), op.get("afterState"))
            && js_strict_eq_opt(row.get("reviewedAt"), op.get("reviewedAt"))
            && !row.get("undoneAt").is_some_and(js_truthy)
    })
}

fn shared_result(shared: &Value, choice: &str) -> Value {
    let mut result = Map::new();
    result.insert("choice".into(), Value::String(choice.to_owned()));
    if let Some(at) = shared.get("at") {
        result.insert("at".into(), at.clone());
    }
    if let Some(operation) = shared.get("operationId") {
        result.insert("operationId".into(), operation.clone());
    }
    Value::Object(result)
}

/// 本地裁决计划：返回裁决结果、写入清单与需调用方处理的排程类委托。
pub fn plan_conflict_resolve(args: &Value) -> KnResult<Value> {
    if args.get("retired").is_some_and(js_truthy) {
        return Err(invalid(ERR_RETIRED));
    }
    let file = args.get("file").and_then(Value::as_str);
    let choice = args.get("choice").and_then(Value::as_str);
    let Some(file) = file.filter(|text| is_conflict_file(text)) else {
        return Err(invalid(ERR_CHOICE));
    };
    let Some(choice) = choice.filter(|value| matches!(*value, "local" | "incoming")) else {
        return Err(invalid(ERR_CHOICE));
    };
    let (incoming, local) = conflict_parts(args)?;
    let Some(incoming_id) = incoming.get("id").and_then(Value::as_str) else {
        return Err(invalid(ERR_PAIR));
    };
    let Some(local_id) = local.get("id").and_then(Value::as_str) else {
        return Err(invalid(ERR_PAIR));
    };
    let pair = sorted_pair(local_id, incoming_id);
    let pair_values = [
        Value::String(pair[0].clone()),
        Value::String(pair[1].clone()),
    ];
    let selected = if choice == "local" { local } else { incoming };
    let resolution_key = format!("syncResolution:{file}");
    let previous = args.get("resolution").filter(|value| js_truthy(value));
    let decisions = object_field(args, "decisions");
    let disputes = object_field(args, "disputes");
    let shared_key = decision_key(&pair);
    let shared = decisions.get(&shared_key).filter(|value| js_truthy(value));
    let reselect = shared.is_some_and(|decision| {
        active_dispute_key(decision)
            .and_then(|key| disputes.get(&key))
            .is_some_and(js_truthy)
    });
    if let Some(shared) = shared {
        if !reselect {
            if !js_strict_eq_opt(shared.get("operationId"), selected.get("id")) {
                return Err(invalid(ERR_ALREADY));
            }
            return Ok(json!({"result": shared_result(shared, choice), "writes": []}));
        }
    }
    if shared.is_none() {
        if let Some(previous) = previous {
            if !js_strict_eq_opt(previous.get("operationId"), selected.get("id")) {
                return Err(invalid(ERR_ALREADY));
            }
        }
    }
    let ops: Vec<Value> = args
        .get("ops")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let logs = find_logs(
        &ops,
        [
            incoming.get("id").and_then(Value::as_str),
            local.get("id").and_then(Value::as_str),
        ],
    );
    if !is_current(&logs, incoming) || !is_current(&logs, local) {
        return Err(invalid(ERR_STALE_OPS));
    }
    let mut writes = Vec::new();
    let mut delegate = None;
    if previous.is_none() || reselect {
        let node_id = incoming.get("nodeId").and_then(Value::as_str).unwrap_or("");
        let node = object_field(args, "nodes").get(node_id).cloned();
        let review = object_field(args, "review").get(node_id).cloned();
        let reading = object_field(args, "reading").get(node_id).cloned();
        let review_enabled = object_field(args, "reviewEnabled").get(node_id).cloned();
        let study_settings = args.get("studySettings").cloned().unwrap_or(Value::Null);
        let now = args
            .get("now")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .trunc() as i64;
        let ctx = SelectionContext {
            incoming,
            local,
            selected,
            node: node.as_ref(),
            review: review.as_ref(),
            reading: reading.as_ref(),
            review_enabled: review_enabled.as_ref(),
            study_settings: Some(&study_settings),
            now,
        };
        let plan = plan_selection(&ctx)?;
        writes.extend(plan.writes);
        if let Some(mut value) = plan.delegate {
            let legacy = shared.is_none()
                && previous.is_none()
                && choice == "incoming"
                && incoming.get("kind").and_then(Value::as_str) == Some("schedule")
                && node
                    .as_ref()
                    .and_then(|item| item.get("kind"))
                    .and_then(Value::as_str)
                    == Some("cloze");
            value["legacyRejoinCandidate"] = json!(legacy);
            delegate = Some(value);
        }
    }
    let now = args
        .get("now")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .trunc() as i64;
    let result = if !reselect {
        match previous {
            Some(previous) => previous.clone(),
            None => json!({
                "choice": choice,
                "at": now,
                "operationId": selected.get("id").cloned().unwrap_or(Value::Null),
            }),
        }
    } else {
        json!({
            "choice": choice,
            "at": now,
            "operationId": selected.get("id").cloned().unwrap_or(Value::Null),
        })
    };
    writes.push(json!({"type": "resolution", "key": resolution_key, "value": result}));
    if let Some(record) = args
        .get("conflictRecord")
        .filter(|value| js_truthy(value))
        .filter(|value| !value.get("archived").is_some_and(js_truthy))
    {
        let mut archived = record.as_object().cloned().unwrap_or_default();
        archived.insert("archived".into(), Value::Bool(true));
        archived.insert("reason".into(), Value::String("已选择".into()));
        writes.push(json!({
            "type": "archive",
            "key": format!("syncConflictRecord:{file}"),
            "value": Value::Object(archived),
        }));
    }
    let round = match shared {
        Some(decision) => number_json(
            crate::mobile_conflict_decision_read::js_to_number(Some(&round_of(decision))) + 1.0,
        ),
        None => json!(0),
    };
    writes.push(json!({
        "type": "decision",
        "key": shared_key,
        "value": {
            "pair": pair_values,
            "operationId": selected.get("id").cloned().unwrap_or(Value::Null),
            "at": result.get("at").cloned().unwrap_or(Value::Null),
            "round": round,
        },
    }));
    let mut out = json!({"result": result, "writes": writes});
    if let Some(delegate) = delegate {
        out["delegate"] = delegate;
    }
    Ok(out)
}

#[cfg(test)]
#[path = "mobile_conflict_resolve_tests.rs"]
mod tests;
