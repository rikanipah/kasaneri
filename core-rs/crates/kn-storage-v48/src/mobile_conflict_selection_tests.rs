//! 排程冲突选择写入纯计划单测：复习/阅读排程写入、顽固卡副作用与排程类委托。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

fn op(id: &str, kind: &str, after: &Value, details: &Value) -> Value {
    json!({
        "id": id,
        "kind": kind,
        "nodeId": "card-1",
        "reviewedAt": 1_700_000_000_000_i64,
        "beforeState": "{}",
        "afterState": after.to_string(),
        "details": details.to_string(),
        "rating": null,
        "action": null,
        "algorithmVersion": null,
        "undoneAt": null,
    })
}

fn node(kind: &str) -> Value {
    json!({"id": "card-1", "kind": kind})
}

#[allow(clippy::too_many_arguments)]
fn context<'a>(
    incoming: &'a Value,
    local: &'a Value,
    selected: &'a Value,
    node: Option<&'a Value>,
    review: Option<&'a Value>,
    reading: Option<&'a Value>,
    review_enabled: Option<&'a Value>,
    study: Option<&'a Value>,
) -> SelectionContext<'a> {
    SelectionContext {
        incoming,
        local,
        selected,
        node,
        review,
        reading,
        review_enabled,
        study_settings: study,
        now: 1_700_000_000_500,
    }
}

#[test]
fn fsrs_selection_writes_schedule_and_leech_effects() -> Test {
    let state = json!({"state": 2, "dueAt": "2023-11-15T00:00:00.000Z", "learningStep": 0});
    let local_state = json!({"state": 1, "dueAt": "2023-11-14T00:00:00.000Z", "learningStep": 1});
    let local = op("schedule:aaaaaaaa-0000", "fsrs", &local_state, &json!({}));
    let incoming = op(
        "schedule:bbbbbbbb-0000",
        "fsrs",
        &state,
        &json!({"leechEffect": {
            "previous": {"tag": false, "reviewEnabled": 0, "pushEnabled": 0, "pushDueAt": 0},
            "after": {"tag": true, "reviewEnabled": 1, "pushEnabled": 1, "pushDueAt": 77,
                "pushIntervalMs": 1000, "pushReps": 2, "pushLastReadAt": null}
        }}),
    );
    let current = json!({"state": state.to_string(), "due_at": 1_700_006_400_000_i64, "stage": 2});
    let n = node("cloze");
    let study = json!({"dayStartHour": 4});
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        Some(&current),
        None,
        None,
        Some(&study),
    );
    let plan = plan_selection(&ctx)?;
    assert!(plan.delegate.is_none());
    // 当前排程匹配对端原件，无需撤销本机顽固卡副作用。
    assert_eq!(plan.writes.len(), 2);
    let review = &plan.writes[0];
    assert_eq!(review["type"], "reviewSchedule");
    assert_eq!(review["nodeId"], "card-1");
    assert_eq!(review["state"], state.to_string());
    assert_eq!(review["dueAt"], 1_700_006_400_000_i64);
    assert_eq!(review["stage"], 2);
    assert_eq!(review["dayLearning"], 0);
    assert_eq!(review["learningStep"], 0);
    assert_eq!(review["algorithmVersion"], Value::Null);
    assert_eq!(review["updatedAt"], 1_700_000_000_500_i64);
    let after = &plan.writes[1];
    assert_eq!(after["type"], "leech");
    assert_eq!(after["side"], "after");
    assert_eq!(after["effect"]["toggleChanged"], true);
    assert_eq!(after["effect"]["pushEnabled"], 1);
    assert_eq!(after["effect"]["progress"]["pushIntervalMs"], 1000.0);
    assert_eq!(after["effect"]["progress"]["pushReps"], 2.0);
    assert_eq!(
        plan.review_after.as_ref().ok_or("missing")?["due_at"],
        1_700_006_400_000_i64
    );
    Ok(())
}

#[test]
fn fsrs_selection_local_choice_and_rejections() -> Test {
    let local_state = json!({"state": 2, "dueAt": "2023-11-15T00:00:00.000Z", "learningStep": 2});
    let incoming_state = json!({"state": 1, "dueAt": "2023-11-14T00:00:00.000Z"});
    let local = op("schedule:aaaaaaaa-0000", "fsrs", &local_state, &json!({}));
    let incoming = op(
        "schedule:bbbbbbbb-0000",
        "fsrs",
        &incoming_state,
        &json!({}),
    );
    let current =
        json!({"state": local_state.to_string(), "due_at": 1_700_006_400_000_i64, "stage": 2});
    let n = node("cloze");
    let ctx = context(
        &incoming,
        &local,
        &local,
        Some(&n),
        Some(&current),
        None,
        None,
        None,
    );
    let plan = plan_selection(&ctx)?;
    assert_eq!(plan.writes.len(), 1);
    assert_eq!(plan.writes[0]["state"], local_state.to_string());
    assert_eq!(plan.writes[0]["learningStep"], 2);

    // 非检测卡拒绝。
    let topic = node("topic");
    let ctx = context(
        &incoming,
        &local,
        &local,
        Some(&topic),
        Some(&current),
        None,
        None,
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    // 当前排程不匹配任一原件拒绝。
    let stale = json!({"state": local_state.to_string(), "due_at": 1_i64, "stage": 2});
    let ctx = context(
        &incoming,
        &local,
        &local,
        Some(&n),
        Some(&stale),
        None,
        None,
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    // 卡片不存在或为文件夹拒绝。
    let folder = node("folder");
    let ctx = context(
        &incoming,
        &local,
        &local,
        Some(&folder),
        Some(&current),
        None,
        None,
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    let ctx = context(
        &incoming,
        &local,
        &local,
        None,
        Some(&current),
        None,
        None,
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    // 排程状态不完整。
    let broken = op(
        "schedule:cccccccc-0000",
        "fsrs",
        &json!({"state": 2}),
        &json!({}),
    );
    let ctx = context(
        &broken,
        &local,
        &local,
        Some(&n),
        Some(&current),
        None,
        None,
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    Ok(())
}

#[test]
fn fsrs_day_learning_uses_study_settings_and_state() -> Test {
    let local_state = json!({"state": 1, "dueAt": "1970-01-02T00:00:00.000Z"});
    let incoming_state = json!({"state": 1, "dueAt": "1970-01-02T00:00:00.000Z", "dayLearning": 1});
    let local = op("schedule:aaaaaaaa-0000", "fsrs", &local_state, &json!({}));
    let incoming = op(
        "schedule:bbbbbbbb-0000",
        "fsrs",
        &incoming_state,
        &json!({}),
    );
    let current =
        json!({"state": incoming_state.to_string(), "due_at": 86_400_000_i64, "stage": 1});
    let n = node("cloze");
    let study = json!({"dayStartHour": 4});
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        Some(&current),
        None,
        None,
        Some(&study),
    );
    let plan = plan_selection(&ctx)?;
    assert_eq!(plan.writes[0]["dayLearning"], 1);
    // 无显式 dayLearning 时按复习时刻后的次日开始判断。
    let mut incoming_plain = op(
        "schedule:bbbbbbbb-0000",
        "fsrs",
        &json!({"state": 1, "dueAt": "1970-01-02T00:00:00.000Z"}),
        &json!({}),
    );
    incoming_plain["reviewedAt"] = json!(0);
    let current_plain =
        json!({"state": incoming_plain["afterState"], "due_at": 86_400_000_i64, "stage": 1});
    let mut plain_ctx = context(
        &incoming_plain,
        &local,
        &incoming_plain,
        Some(&n),
        Some(&current_plain),
        None,
        None,
        Some(&study),
    );
    plain_ctx.now = 1_700_000_000_000;
    // reviewedAt=0 早于次日开始（hour=4 为 4h 后），但到期 24h 后仍属次日。
    let plan = plan_selection(&plain_ctx)?;
    assert_eq!(plan.writes[0]["dayLearning"], 1);
    Ok(())
}

#[test]
fn reading_selection_writes_next_values_and_rejections() -> Test {
    let local_state =
        json!({"due_at": 10, "interval_ms": 1, "reps": 1, "last_read_at": 5, "enabled": 0});
    let incoming_state =
        json!({"due_at": 20, "interval_ms": 2, "reps": 2, "last_read_at": 6, "enabled": 1});
    let local = op(
        "schedule:aaaaaaaa-0000",
        "reading",
        &local_state,
        &json!({}),
    );
    let incoming = op(
        "schedule:bbbbbbbb-0000",
        "reading",
        &incoming_state,
        &json!({}),
    );
    let current =
        json!({"due_at": 20, "interval_ms": 2, "reps": 2, "last_read_at": 6, "enabled": 1});
    let n = node("cloze");
    let off = json!(0);
    let on = json!(1);
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        None,
        Some(&current),
        Some(&off),
        None,
    );
    let plan = plan_selection(&ctx)?;
    assert_eq!(plan.writes.len(), 1);
    assert_eq!(plan.writes[0]["type"], "readingSchedule");
    assert_eq!(plan.writes[0]["next"], json!([20, 2, 2, 6, 1]));
    // 检测卡已开启复习时拒绝。
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        None,
        Some(&current),
        Some(&on),
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    // 阅读状态缺失或已被改动拒绝。
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        None,
        None,
        None,
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    let stale = json!({"due_at": 99, "interval_ms": 2, "reps": 2, "last_read_at": 6, "enabled": 1});
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        None,
        Some(&stale),
        Some(&off),
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    // 字段缺失拒绝。
    let broken = op(
        "schedule:cccccccc-0000",
        "reading",
        &json!({"due_at": 1}),
        &json!({}),
    );
    let ctx = context(
        &broken,
        &local,
        &incoming,
        Some(&n),
        None,
        Some(&current),
        Some(&off),
        None,
    );
    assert!(plan_selection(&ctx).is_err());
    Ok(())
}

#[test]
fn schedule_selection_delegates_and_unknown_kind_rejected() -> Test {
    let local = op(
        "schedule:aaaaaaaa-0000",
        "schedule",
        &json!({"a": 1}),
        &json!({}),
    );
    let incoming = op(
        "schedule:bbbbbbbb-0000",
        "schedule",
        &json!({"a": 2}),
        &json!({}),
    );
    let n = node("cloze");
    let ctx = context(
        &incoming,
        &local,
        &incoming,
        Some(&n),
        None,
        None,
        None,
        None,
    );
    let plan = plan_selection(&ctx)?;
    assert!(plan.writes.is_empty());
    let delegate = plan.delegate.as_ref().ok_or("missing")?;
    assert_eq!(delegate["incoming"]["id"], "schedule:bbbbbbbb-0000");
    assert_eq!(delegate["local"]["id"], "schedule:aaaaaaaa-0000");
    assert_eq!(delegate["selected"]["id"], "schedule:bbbbbbbb-0000");

    let memory = op("memory:aaaaaaaa-0000", "memory", &json!({}), &json!({}));
    let ctx = context(&memory, &local, &memory, Some(&n), None, None, None, None);
    assert!(plan_selection(&ctx).is_err());
    Ok(())
}
