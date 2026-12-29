//! 入站同步选择纯计划单测：校验、原始操作核对、裁决/争议登记、排程写入与错误汇总。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

const A: &str = "schedule:aaaaaaaa-0000-4000-8000-000000000000";
const B: &str = "schedule:bbbbbbbb-0000-4000-8000-000000000000";

fn op(id: &str, kind: &str, node: &str, after: &Value, details: &Value) -> Value {
    json!({
        "id": id,
        "kind": kind,
        "nodeId": node,
        "reviewedAt": 1_700_000_000_000_i64,
        "rating": null,
        "action": null,
        "algorithmVersion": null,
        "beforeState": "{}",
        "afterState": after.to_string(),
        "details": details.to_string(),
        "undoneAt": null,
    })
}

fn base_state() -> Value {
    let state = json!({"state": 2, "dueAt": "2023-11-15T00:00:00.000Z"});
    let local_state = json!({"state": 1, "dueAt": "2023-11-14T00:00:00.000Z"});
    let local = op(A, "fsrs", "card-1", &local_state, &json!({}));
    let incoming = op(B, "fsrs", "card-1", &state, &json!({}));
    json!({
        "now": 1_700_000_000_500_i64,
        "decisions": {},
        "disputes": {},
        "ops": [local, incoming],
        "nodes": {"card-1": {"id": "card-1", "kind": "cloze"}},
        "review": {"card-1": {"state": state.to_string(), "due_at": 1_700_006_400_000_i64, "stage": 2}},
        "reading": {},
        "reviewEnabled": {"card-1": 0},
        "studySettings": {"dayStartHour": 4},
    })
}

fn decision(operation: &str) -> Value {
    json!({"pair": [A, B], "operationId": operation, "at": 1_700_000_000_100_i64})
}

#[test]
fn applies_fsrs_decision_and_writes_schedule() -> Test {
    let mut state = base_state();
    state["values"] = json!([decision(B)]);
    let plan = plan_conflict_apply_decisions(&state)?;
    let items = plan["items"].as_array().ok_or("missing")?;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["applied"], true);
    let writes = items[0]["writes"].as_array().ok_or("missing")?;
    assert_eq!(writes.len(), 2);
    assert_eq!(writes[0]["type"], "reviewSchedule");
    assert_eq!(
        writes[0]["state"],
        json!({"state": 2, "dueAt": "2023-11-15T00:00:00.000Z"}).to_string()
    );
    assert_eq!(writes[0]["dueAt"], 1_700_006_400_000_i64);
    assert_eq!(writes[0]["updatedAt"], 1_700_000_000_500_i64);
    assert_eq!(writes[1]["type"], "decision");
    assert_eq!(
        writes[1]["key"],
        "syncDecision:[\"schedule:aaaaaaaa-0000-4000-8000-000000000000\",\"schedule:bbbbbbbb-0000-4000-8000-000000000000\"]"
    );
    assert_eq!(writes[1]["value"]["round"], 0);
    Ok(())
}

#[test]
fn rejects_invalid_batch_and_values() -> Test {
    let mut state = base_state();
    state["values"] = json!([null, {"pair": [A]}, {"pair": [A, A], "operationId": A, "at": 1}]);
    let plan = plan_conflict_apply_decisions(&state)?;
    for item in plan["items"].as_array().ok_or("missing")? {
        assert_eq!(item["error"], ERR_FORMAT);
        assert!(item.get("writes").is_none());
    }
    state["values"] = json!(vec![decision(B); 201]);
    assert!(plan_conflict_apply_decisions(&state).is_err());
    state["values"] = json!([{"pair": [A, B], "operationId": A, "at": 0}]);
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(plan["items"][0]["error"], ERR_FORMAT);
    state["values"] = json!([{"pair": [A, B], "operationId": A, "at": 1, "round": -1}]);
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(plan["items"][0]["error"], ERR_FORMAT);
    state["values"] = json!([{"pair": [A, B], "operationId": A, "at": 1, "round": null}]);
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(plan["items"][0]["error"], ERR_FORMAT);
    Ok(())
}

#[test]
fn records_dispute_and_skips_by_round() -> Test {
    let mut state = base_state();
    let key = "syncDecision:[\"schedule:aaaaaaaa-0000-4000-8000-000000000000\",\"schedule:bbbbbbbb-0000-4000-8000-000000000000\"]";
    state["values"] = json!([decision(B)]);
    state["decisions"] = json!({key: {"pair": [A, B], "operationId": A, "at": 5, "round": 0}});
    let plan = plan_conflict_apply_decisions(&state)?;
    let item = &plan["items"][0];
    assert_eq!(item["error"], ERR_DISPUTE);
    assert_eq!(item["writes"][0]["type"], "dispute");
    assert_eq!(
        item["writes"][0]["key"],
        format!("syncDecisionDispute:[\"{A}\",\"{B}\",\"{B}\"]")
    );
    assert_eq!(item["writes"][0]["value"]["local"]["operationId"], A);
    assert_eq!(item["writes"][0]["value"]["incoming"]["operationId"], B);
    // 已存在争议记录时不重复写入。
    let dispute_key = item["writes"][0]["key"]
        .as_str()
        .ok_or("missing")?
        .to_owned();
    state["disputes"] = json!({dispute_key: {"local": {}, "incoming": {}}});
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(plan["items"][0]["error"], ERR_DISPUTE);
    assert_eq!(
        plan["items"][0]["writes"]
            .as_array()
            .ok_or("missing")?
            .len(),
        0
    );
    // 同轮同操作或已有更高轮次时跳过。
    state["decisions"] = json!({key: {"pair": [A, B], "operationId": B, "at": 5, "round": 0}});
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(
        plan["items"][0]["writes"]
            .as_array()
            .ok_or("missing")?
            .len(),
        0
    );
    assert!(plan["items"][0].get("error").is_none());
    state["decisions"] = json!({key: {"pair": [A, B], "operationId": A, "at": 5, "round": 2}});
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(
        plan["items"][0]["writes"]
            .as_array()
            .ok_or("missing")?
            .len(),
        0
    );
    Ok(())
}

#[test]
fn requires_both_original_ops_and_handles_delegate() -> Test {
    let mut state = base_state();
    state["values"] = json!([decision(B)]);
    state["ops"] = json!([]);
    let plan = plan_conflict_apply_decisions(&state)?;
    assert_eq!(plan["items"][0]["error"], ERR_OPS);
    let mut undone = base_state();
    undone["values"] = json!([decision(B)]);
    undone["ops"][0]["undoneAt"] = json!(1_700_000_000_000_i64);
    let plan = plan_conflict_apply_decisions(&undone)?;
    assert_eq!(plan["items"][0]["error"], ERR_OPS);
    // 排程类选择委托调用方执行，同时登记决定。
    let mut schedule = base_state();
    schedule["values"] = json!([decision(B)]);
    schedule["ops"] = json!([
        op(A, "schedule", "card-1", &json!({"a": 1}), &json!({})),
        op(B, "schedule", "card-1", &json!({"a": 2}), &json!({})),
    ]);
    let plan = plan_conflict_apply_decisions(&schedule)?;
    let item = &plan["items"][0];
    assert_eq!(item["applied"], true);
    assert_eq!(item["delegate"]["incoming"]["id"], B);
    assert_eq!(item["delegate"]["local"]["id"], A);
    assert_eq!(item["writes"].as_array().ok_or("missing")?.len(), 1);
    assert_eq!(item["writes"][0]["type"], "decision");
    // 卡片删除或非检测卡复习选择拒绝。
    let mut deleted = base_state();
    deleted["values"] = json!([decision(B)]);
    deleted["nodes"] = json!({});
    let plan = plan_conflict_apply_decisions(&deleted)?;
    assert_eq!(plan["items"][0]["error"], "卡片已删除。");
    Ok(())
}
