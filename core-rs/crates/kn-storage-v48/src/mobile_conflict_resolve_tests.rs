//! 本地冲突裁决纯计划单测：旧冲突校验、原始操作核对、选择写入、归档与决定登记。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

const A: &str = "schedule:aaaaaaaa-0000-4000-8000-000000000000";
const B: &str = "schedule:bbbbbbbb-0000-4000-8000-000000000000";
const FILE: &str = "2026-12-02T11-00-00-000Z_0123456789abcdef0123.json";

fn op(id: &str, kind: &str, after: &Value, details: &Value) -> Value {
    json!({
        "id": id,
        "kind": kind,
        "nodeId": "card-1",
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

fn conflict(local: Value, incoming: Value) -> Value {
    json!({"nodeId": "card-1", "opId": incoming["id"], "opAt": 1_700_000_000_000_i64,
        "localAt": 1_700_000_000_000_i64, "local": local, "incoming": incoming})
}

fn fsrs_setup() -> (Value, Value, Value) {
    let state = json!({"state": 2, "dueAt": "2023-11-15T00:00:00.000Z"});
    let local_state = json!({"state": 1, "dueAt": "2023-11-14T00:00:00.000Z"});
    let local = op(A, "fsrs", &local_state, &json!({}));
    let incoming = op(B, "fsrs", &state, &json!({}));
    let detail = conflict(local.clone(), incoming.clone());
    let args = json!({
        "file": FILE,
        "choice": "incoming",
        "conflict": detail,
        "now": 1_700_000_000_500_i64,
        "retired": false,
        "resolution": null,
        "conflictRecord": {"file": FILE, "at": 1_700_000_000_000_i64, "peer": "p", "detail": detail, "archived": false},
        "decisions": {},
        "disputes": {},
        "ops": [local, incoming],
        "nodes": {"card-1": {"id": "card-1", "kind": "cloze"}},
        "review": {"card-1": {"state": state.to_string(), "due_at": 1_700_006_400_000_i64, "stage": 2}},
        "reading": {},
        "reviewEnabled": {"card-1": 0},
        "studySettings": {"dayStartHour": 4},
    });
    (args, local, incoming)
}

#[test]
fn resolves_fsrs_conflict_with_resolution_archive_and_decision() -> Test {
    let (args, _, _) = fsrs_setup();
    let plan = plan_conflict_resolve(&args)?;
    assert_eq!(
        plan["result"],
        json!({"choice": "incoming", "at": 1_700_000_000_500_i64, "operationId": B})
    );
    let writes = plan["writes"].as_array().ok_or("missing")?;
    assert_eq!(writes.len(), 4);
    assert_eq!(writes[0]["type"], "reviewSchedule");
    assert_eq!(writes[1]["type"], "resolution");
    assert_eq!(writes[1]["key"], format!("syncResolution:{FILE}"));
    assert_eq!(writes[1]["value"], plan["result"]);
    assert_eq!(writes[2]["type"], "archive");
    assert_eq!(writes[2]["key"], format!("syncConflictRecord:{FILE}"));
    assert_eq!(writes[2]["value"]["archived"], true);
    assert_eq!(writes[2]["value"]["reason"], "已选择");
    assert_eq!(writes[3]["type"], "decision");
    assert_eq!(writes[3]["value"]["operationId"], B);
    assert_eq!(writes[3]["value"]["round"], 0);
    assert_eq!(writes[3]["value"]["at"], 1_700_000_000_500_i64);
    assert!(plan.get("delegate").is_none());
    Ok(())
}

#[test]
fn rejects_retired_invalid_and_already_chosen() -> Test {
    let (mut args, _, _) = fsrs_setup();
    args["retired"] = json!(true);
    assert!(plan_conflict_resolve(&args).is_err());
    let (mut args, _, _) = fsrs_setup();
    args["file"] = json!("../evil.json");
    assert!(plan_conflict_resolve(&args).is_err());
    let (mut args, _, _) = fsrs_setup();
    args["choice"] = json!("typo");
    assert!(plan_conflict_resolve(&args).is_err());
    let (mut args, _, _) = fsrs_setup();
    args["conflict"] = Value::Null;
    assert!(plan_conflict_resolve(&args).is_err());
    // 已存在同操作裁决时直接返回既有结果且不写入。
    let (mut args, _, _) = fsrs_setup();
    let key = format!("syncDecision:[\"{A}\",\"{B}\"]");
    args["decisions"] =
        json!({key.clone(): {"pair": [A, B], "operationId": B, "at": 42, "round": 0}});
    let plan = plan_conflict_resolve(&args)?;
    assert_eq!(
        plan["result"],
        json!({"choice": "incoming", "at": 42, "operationId": B})
    );
    assert_eq!(plan["writes"].as_array().ok_or("missing")?.len(), 0);
    // 已有裁决选择另一端时拒绝。
    args["decisions"] =
        json!({key.clone(): {"pair": [A, B], "operationId": A, "at": 42, "round": 0}});
    assert!(plan_conflict_resolve(&args).is_err());
    // 无共享裁决但旧裁决文件选择另一端时拒绝。
    let (mut args, _, _) = fsrs_setup();
    args["resolution"] = json!({"choice": "local", "at": 1, "operationId": A});
    assert!(plan_conflict_resolve(&args).is_err());
    Ok(())
}

#[test]
fn requires_current_original_ops() -> Test {
    let (mut args, _, _) = fsrs_setup();
    args["ops"] = json!([]);
    assert!(plan_conflict_resolve(&args).is_err());
    let (mut args, _, _) = fsrs_setup();
    args["ops"][0]["afterState"] = json!("{}");
    assert!(plan_conflict_resolve(&args).is_err());
    let (mut args, _, _) = fsrs_setup();
    args["ops"][1]["undoneAt"] = json!(1_i64);
    assert!(plan_conflict_resolve(&args).is_err());
    Ok(())
}

#[test]
fn reselect_after_dispute_advances_round() -> Test {
    let (mut args, _, _) = fsrs_setup();
    let key = format!("syncDecision:[\"{A}\",\"{B}\"]");
    let shared = json!({"pair": [A, B], "operationId": B, "at": 42, "round": 1});
    let dispute_key = format!("syncDecisionDispute:[\"{A}\",\"{B}\",\"{A}\",1]");
    args["decisions"] = json!({key.clone(): shared});
    args["disputes"] = json!({dispute_key: {"local": shared, "incoming": {"operationId": A}}});
    args["resolution"] = json!({"choice": "incoming", "at": 42, "operationId": B});
    let plan = plan_conflict_resolve(&args)?;
    assert_eq!(plan["result"]["at"], 1_700_000_000_500_i64);
    let writes = plan["writes"].as_array().ok_or("missing")?;
    assert_eq!(writes[1]["type"], "resolution");
    assert_eq!(writes[1]["value"]["at"], 1_700_000_000_500_i64);
    let decision = writes
        .iter()
        .find(|w| w["type"] == "decision")
        .ok_or("missing")?;
    assert_eq!(decision["value"]["round"], 2);
    Ok(())
}

#[test]
fn schedule_choice_delegates_and_marks_legacy_candidate() -> Test {
    let local = op(A, "schedule", &json!({"a": 1}), &json!({}));
    let incoming = op(B, "schedule", &json!({"a": 2}), &json!({}));
    let detail = conflict(local.clone(), incoming.clone());
    let args = json!({
        "file": FILE,
        "choice": "incoming",
        "conflict": detail,
        "now": 1_700_000_000_500_i64,
        "retired": false,
        "resolution": null,
        "conflictRecord": null,
        "decisions": {},
        "disputes": {},
        "ops": [local, incoming],
        "nodes": {"card-1": {"id": "card-1", "kind": "cloze"}},
        "review": {},
        "reading": {},
        "reviewEnabled": {},
        "studySettings": {},
    });
    let plan = plan_conflict_resolve(&args)?;
    let delegate = &plan["delegate"];
    assert_eq!(delegate["incoming"]["id"], B);
    assert_eq!(delegate["local"]["id"], A);
    assert_eq!(delegate["legacyRejoinCandidate"], true);
    let writes = plan["writes"].as_array().ok_or("missing")?;
    assert_eq!(writes.len(), 2);
    assert_eq!(writes[0]["type"], "resolution");
    assert_eq!(writes[1]["type"], "decision");
    // 排程状态选择本地时不是旧链候选。
    let mut args2 = args.clone();
    args2["choice"] = json!("local");
    let plan = plan_conflict_resolve(&args2)?;
    assert_eq!(plan["delegate"]["legacyRejoinCandidate"], false);
    Ok(())
}
