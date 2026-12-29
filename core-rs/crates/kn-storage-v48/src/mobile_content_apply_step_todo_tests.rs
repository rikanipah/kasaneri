//! 内容应用版本步骤计划的待办起点写入单测。
use super::*;

fn seed_value(head_id: &str) -> Value {
    let origin = json!({"read": 1, "later": 2, "sort": 3, "paused": false});
    let due = 1_700_000_000_000_i64;
    let payload = json!(["todo-start-v1", head_id, due, origin]);
    let checksum = sha256_hex(&js_json_value(&payload));
    let mut value = content();
    value["priorityScale"] = json!("ascending-v1");
    value["todoStart"] = json!({"due": due, "origin": origin, "checksum": checksum});
    value
}

fn todo_snapshot() -> Value {
    json!({
        "ascending": true,
        "localClear": false,
        "unavailable": false,
        "existingSeed": false,
        "readingStateExists": false,
    })
}

fn todo_plan(snapshot: Value) -> KnResult<Value> {
    let id = vid('f');
    let value = seed_value(&id);
    let mut args = step_args(head_with(&id, value));
    args["placement"]["ascending"] = json!(true);
    args["todoStart"] = snapshot;
    plan(&args)
}

#[test]
fn todo_start_writes_follow_seed_validity_and_existing_state() -> Test {
    let fresh = todo_plan(todo_snapshot())?;
    let writes = fresh["write"].as_array().cloned().unwrap_or_default();
    let types: Vec<&str> = writes
        .iter()
        .filter_map(|item| item.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(
        types,
        vec![
            "writeSyncedNode",
            "insertTodoStart",
            "setSetting",
            "setSetting",
            "movePoints"
        ]
    );
    assert_eq!(writes[1]["due"], json!(1_700_000_000_000_i64));
    assert_eq!(writes[2]["key"], json!("todoOrigin:n1"));
    assert_eq!(writes[3]["key"], json!("todoStart:n1"));
    assert_eq!(
        writes[3]["value"],
        json!({"due": 1_700_000_000_000_i64, "origin": {"read": 1, "later": 2, "sort": 3, "paused": false}})
    );

    let mut existing = todo_snapshot();
    existing["existingSeed"] = json!(true);
    let existing_plan = todo_plan(existing)?;
    assert_eq!(
        write_types(&existing_plan, "write"),
        vec![
            "writeSyncedNode",
            "insertTodoStart",
            "setSetting",
            "movePoints"
        ]
    );

    let mut unavailable = todo_snapshot();
    unavailable["unavailable"] = json!(true);
    let unavailable_plan = todo_plan(unavailable)?;
    assert_eq!(
        write_types(&unavailable_plan, "write"),
        vec!["writeSyncedNode", "insertTodoStart", "movePoints"]
    );

    let mut reading = todo_snapshot();
    reading["readingStateExists"] = json!(true);
    let reading_plan = todo_plan(reading)?;
    assert_eq!(
        write_types(&reading_plan, "write"),
        vec!["writeSyncedNode", "movePoints"]
    );

    let mut cleared = todo_snapshot();
    cleared["localClear"] = json!(true);
    let cleared_plan = todo_plan(cleared)?;
    assert_eq!(
        write_types(&cleared_plan, "write"),
        vec!["writeSyncedNode", "movePoints"]
    );
    Ok(())
}

#[test]
fn todo_start_invalid_seed_marks_unavailable() -> Test {
    let mut value = seed_value(&vid('f'));
    value["todoStart"]["due"] = json!(1_700_000_000_001_i64);
    let mut args = step_args(head_with(&vid('f'), value));
    args["placement"]["ascending"] = json!(true);
    args["todoStart"] = todo_snapshot();
    let plan_value = plan(&args)?;
    let writes = plan_value["write"].as_array().cloned().unwrap_or_default();
    let setting = writes
        .iter()
        .find(|item| item.get("key").and_then(Value::as_str) == Some("todoStartUnavailable:n1"))
        .cloned();
    assert_eq!(
        setting,
        Some(json!({
            "type": "setSetting",
            "key": "todoStartUnavailable:n1",
            "value": true,
        }))
    );
    Ok(())
}
