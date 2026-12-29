//! 优先度换档纯计划单测：字段规范化、合法性校验、捕获判定、应用判定与批量应用判定。
use super::*;
use kn_kernel::KnResult;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn op(name: &str, args: &Value) -> KnResult<Value> {
    crate::plan_store_plan_op(name, args, |_| Ok(Value::Null))
        .unwrap_or_else(|| Err(kn_kernel::KnError::InvalidInput("未分发".into())))
}

fn digest_of(text: &str) -> String {
    sha256_hex(text)
}

fn adjustment() -> Value {
    json!({
        "event": "evt-1",
        "digest": vid('a'),
        "at": 1_700_000_000_000i64,
        "priority": 7,
        "anchor": 1_700_000_000_000i64,
        "progress": 0.5,
        "due": 1_700_000_086_400_000i64,
    })
}

fn content() -> Value {
    json!({
        "kind": "topic",
        "parentId": "folder",
        "sourceId": null,
        "title": "卡",
        "content": "正文",
        "answer": "",
        "anchor": null,
        "position": 1,
        "priority": 7,
        "priorityScale": "ascending-v1",
        "todoAdjustment": adjustment(),
    })
}

fn valid(value: &Value) -> bool {
    op("planContentAdjustmentValid", &json!({ "value": value }))
        .ok()
        .and_then(|out| out["valid"].as_bool())
        .unwrap_or(false)
}

#[test]
fn canonical_projects_declared_fields_in_order() -> Test {
    let mut input = adjustment();
    input["extra"] = json!("ignored");
    let out = op(
        "planContentAdjustmentCanonical",
        &json!({ "adjustment": input }),
    )?;
    assert_eq!(out, adjustment());
    let keys: Vec<&String> = out
        .as_object()
        .map(|map| map.keys().collect())
        .unwrap_or_default();
    assert_eq!(
        keys,
        ["event", "digest", "at", "priority", "anchor", "progress", "due"]
    );
    Ok(())
}

#[test]
fn valid_adjustment_checks_every_field() -> Test {
    assert!(valid(&content()));
    let mut missing = content();
    if let Some(obj) = missing.as_object_mut() {
        obj.remove("todoAdjustment");
    }
    assert!(valid(&missing));
    let mut null_adjustment = content();
    null_adjustment["todoAdjustment"] = Value::Null;
    assert!(!valid(&null_adjustment));
    let mut folder = content();
    folder["kind"] = json!("folder");
    assert!(!valid(&folder));
    let mut scale = content();
    scale["priorityScale"] = json!("descending");
    assert!(!valid(&scale));

    for (event, expected) in [
        (String::new(), false),
        ("e".repeat(512), true),
        ("e".repeat(513), false),
        ("\u{1F600}".repeat(256), true),
        ("\u{1F600}".repeat(257), false),
    ] {
        let mut value = content();
        value["todoAdjustment"]["event"] = json!(event);
        assert_eq!(valid(&value), expected, "事件长度 {}", event.len());
    }
    for (digest, expected) in [
        (vid('a'), true),
        (vid('a').to_uppercase(), false),
        ("a".repeat(63), false),
        (format!("{}g", "a".repeat(63)), false),
    ] {
        let mut value = content();
        value["todoAdjustment"]["digest"] = json!(digest);
        assert_eq!(valid(&value), expected);
    }
    let mut mismatch = content();
    mismatch["todoAdjustment"]["priority"] = json!(8);
    assert!(!valid(&mismatch));
    let mut null_priority = content();
    null_priority["priority"] = Value::Null;
    null_priority["todoAdjustment"]["priority"] = Value::Null;
    assert!(valid(&null_priority));

    for (key, bad) in [
        ("at", json!(0)),
        ("at", json!(-1)),
        ("at", json!(1.5)),
        ("anchor", json!(1_699_999_999_999i64)),
        ("due", json!(1_699_827_199_999i64)),
        ("due", json!(8_640_000_000_000_001i64)),
        ("progress", json!(-0.1)),
        ("progress", json!("0.5")),
    ] {
        let mut value = content();
        value["todoAdjustment"][key] = bad;
        assert!(!valid(&value), "{key} 应拒绝");
    }
    for (key, edge) in [
        ("due", json!(1_700_000_000_000i64 - 172_800_000i64)),
        ("progress", json!(0)),
        ("progress", json!(1)),
    ] {
        let mut value = content();
        value["todoAdjustment"][key] = edge;
        assert!(valid(&value), "{key} 边界应通过");
    }
    let mut max_due = content();
    max_due["todoAdjustment"]["at"] = json!(8_640_000_000_000_000i64);
    max_due["todoAdjustment"]["anchor"] = json!(8_640_000_000_000_000i64);
    max_due["todoAdjustment"]["due"] = json!(8_640_000_000_000_000i64);
    assert!(valid(&max_due));
    Ok(())
}

fn capture_args(saved: Value, state: Value, entry: Value, priority: Value) -> Value {
    json!({
        "ascending": true,
        "saved": saved,
        "priority": priority,
        "state": state,
        "entry": entry,
    })
}

#[test]
fn capture_requires_matching_cycle_state_and_event() -> Test {
    let at = 1_700_000_000_000i64;
    let due = 1_700_000_086_400_000i64;
    let saved = json!({
        "event": "evt-1",
        "cycle": {
            "at": at,
            "priority": 7,
            "anchor": at,
            "progress": 0.5,
            "due": due,
            "count": 3,
            "days": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        },
    });
    let state = json!({"enabled": 1, "last_read_at": at, "due_at": due});
    let after = "{\"due_at\":1}";
    let entry = json!({"event_id": "evt-1", "after_state": after});
    let out = op(
        "planContentAdjustmentCapture",
        &capture_args(saved.clone(), state.clone(), entry.clone(), json!(7)),
    )?;
    assert_eq!(
        out["value"]["todoAdjustment"],
        json!({
            "event": "evt-1",
            "digest": digest_of(after),
            "at": at,
            "priority": 7,
            "anchor": at,
            "progress": 0.5,
            "due": due,
        })
    );

    let reject = |args: Value| -> Test {
        let out = op("planContentAdjustmentCapture", &args)?;
        assert_eq!(out["value"], Value::Null);
        Ok(())
    };
    reject(capture_args(
        saved.clone(),
        state.clone(),
        entry.clone(),
        json!(8),
    ))?;
    reject(capture_args(
        saved.clone(),
        state.clone(),
        entry.clone(),
        Value::Null,
    ))?;
    let mut disabled = state.clone();
    disabled["enabled"] = json!(0);
    reject(capture_args(
        saved.clone(),
        disabled,
        entry.clone(),
        json!(7),
    ))?;
    let mut moved = state.clone();
    moved["last_read_at"] = json!(at + 1);
    reject(capture_args(saved.clone(), moved, entry.clone(), json!(7)))?;
    let mut redue = state.clone();
    redue["due_at"] = json!(due + 1);
    reject(capture_args(saved.clone(), redue, entry.clone(), json!(7)))?;
    reject(capture_args(
        saved.clone(),
        state.clone(),
        json!({"event_id": "evt-2", "after_state": after}),
        json!(7),
    ))?;
    reject(capture_args(saved, state, Value::Null, json!(7)))?;
    reject(json!({
        "ascending": true,
        "saved": {"event": "evt-1"},
        "priority": 7,
        "state": {"enabled": 1},
        "entry": entry,
    }))?;
    reject(json!({
        "ascending": false,
        "saved": {"event": "evt-1", "cycle": {"at": at, "priority": 7, "due": due}},
        "priority": 7,
        "state": {"enabled": 1, "last_read_at": at, "due_at": due},
        "entry": entry,
    }))?;
    Ok(())
}

fn after_state(at: i64, count: i64, due_at: i64) -> String {
    let days: Vec<f64> = (1..=11).map(|day| day as f64).collect();
    json!({
        "due_at": due_at,
        "todo": {"result": {"at": at, "count": count, "days": days}},
    })
    .to_string()
}

fn apply_args(value: Value, node: Value, state: Value, log: Value, saved: Value) -> Value {
    json!({
        "ascending": true,
        "value": value,
        "node": node,
        "state": state,
        "log": log,
        "saved": saved,
    })
}

fn apply_fixture() -> (Value, Value, Value, Value) {
    let at = 1_700_000_000_000i64;
    let due = 1_700_000_086_400_000i64;
    let text = after_state(at, 3, due);
    let mut value = content();
    value["todoAdjustment"]["digest"] = json!(digest_of(&text));
    let state = json!({
        "enabled": 1,
        "reps": 3,
        "last_read_at": at,
        "due_at": due,
        "interval_ms": 0,
    });
    let log = json!({"event_id": "evt-1", "after_state": text});
    let args = apply_args(value, json!({"priority": 7}), state, log, Value::Null);
    (args, json!(due), json!(at), json!(text))
}

#[test]
fn apply_plans_write_and_retime_once() -> Test {
    let (args, due, at, _text) = apply_fixture();
    let out = op("planContentAdjustmentApply", &args)?;
    let interval = 8 * 86_400_000i64;
    assert_eq!(out["write"], json!(true));
    assert_eq!(out["due"], due);
    assert_eq!(out["interval"], json!(interval));
    assert_eq!(out["setting"]["event"], json!("evt-1"));
    assert_eq!(out["setting"]["cycle"]["at"], at);
    assert_eq!(out["setting"]["cycle"]["count"], json!(3));
    assert_eq!(
        out["setting"]["cycle"]["anchor"],
        args["value"]["todoAdjustment"]["anchor"]
    );
    assert_eq!(out["setting"]["cycle"]["progress"], json!(0.5));
    assert_eq!(out["setting"]["cycle"]["due"], due);
    assert_eq!(out["setting"]["cycle"]["priority"], json!(7));

    let mut idempotent = args.clone();
    idempotent["state"]["due_at"] = due.clone();
    idempotent["state"]["interval_ms"] = json!(interval);
    idempotent["saved"] = json!({
        "event": "evt-1",
        "cycle": {"priority": 7, "anchor": args["value"]["todoAdjustment"]["anchor"], "progress": 0.5, "due": due},
    });
    let repeat = op("planContentAdjustmentApply", &idempotent)?;
    assert_eq!(repeat, json!({"write": false}));

    let reject = |args: Value| -> Test {
        let out = op("planContentAdjustmentApply", &args)?;
        assert_eq!(out, json!({"write": false}));
        Ok(())
    };
    let mut off = args.clone();
    off["ascending"] = json!(false);
    reject(off)?;
    let mut bad_value = args.clone();
    bad_value["value"]["todoAdjustment"]["digest"] = json!("bad");
    reject(bad_value)?;
    let mut node = args.clone();
    node["node"] = json!({"priority": 8});
    reject(node)?;
    let mut node_null = args.clone();
    node_null["node"] = Value::Null;
    reject(node_null)?;
    let mut disabled = args.clone();
    disabled["state"]["enabled"] = json!(0);
    reject(disabled)?;
    let mut zero_reps = args.clone();
    zero_reps["state"]["reps"] = json!(0);
    reject(zero_reps)?;
    let mut last = args.clone();
    last["state"]["last_read_at"] = json!(1);
    reject(last)?;
    let mut event = args.clone();
    event["log"]["event_id"] = json!("evt-2");
    reject(event)?;
    let mut log = args.clone();
    log["log"]["after_state"] = json!("{broken");
    reject(log)?;
    let mut count = args.clone();
    count["state"]["reps"] = json!(4);
    reject(count)?;
    let mut days = args.clone();
    let bad_days =
        json!({"due_at": due, "todo": {"result": {"at": at, "count": 3, "days": [1, 2, 3]}}});
    days["log"]["after_state"] = json!(bad_days.to_string());
    days["value"]["todoAdjustment"]["digest"] = json!(digest_of(&bad_days.to_string()));
    reject(days)?;
    let mut zero_day = args.clone();
    let zero_days: Vec<f64> = (1..=11)
        .map(|d| if d == 4 { 0.0 } else { d as f64 })
        .collect();
    let text =
        json!({"due_at": due, "todo": {"result": {"at": at, "count": 3, "days": zero_days}}})
            .to_string();
    zero_day["log"]["after_state"] = json!(text);
    zero_day["value"]["todoAdjustment"]["digest"] = json!(digest_of(&text));
    reject(zero_day)?;
    let mut due_mismatch = args.clone();
    due_mismatch["state"]["due_at"] = json!(1);
    reject(due_mismatch)?;
    let mut out_of_range = args.clone();
    out_of_range["value"]["priority"] = json!(11);
    out_of_range["value"]["todoAdjustment"]["priority"] = json!(11);
    out_of_range["node"]["priority"] = json!(11);
    reject(out_of_range)?;
    Ok(())
}

#[test]
fn apply_batch_keeps_item_order_and_independent_decisions() -> Test {
    let (args, _due, _at, _text) = apply_fixture();
    let mut bad = args.clone();
    bad["node"]["priority"] = json!(1);
    let out = op(
        "planContentAdjustmentApplyBatch",
        &json!({"items": [args, bad, Value::Null]}),
    )?;
    let plans = out["plans"].as_array().cloned().unwrap_or_default();
    assert_eq!(plans.len(), 3);
    assert_eq!(plans[0]["write"], json!(true));
    assert_eq!(plans[1], json!({"write": false}));
    assert_eq!(plans[2], json!({"write": false}));
    Ok(())
}
