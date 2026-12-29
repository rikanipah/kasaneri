//! 内容同步脏节点捕获计划单测：内容还原、版本变化判定、写入清单与序号推进。
use super::*;
use crate::mobile_conflict_decision_read::js_json_value;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::KnError;
use serde_json::{json, Value};

type Test = Result<(), Box<dyn std::error::Error>>;

fn fake_hash(args: &Value) -> KnResult<Value> {
    let node = args
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput("缺少节点".into()))?;
    let parents = args.get("parents").cloned().unwrap_or_else(|| json!([]));
    let value = args.get("value").cloned().unwrap_or(Value::Null);
    if let Some(obj) = value.as_object() {
        for key in ["kind", "title", "content", "answer"] {
            if !obj.get(key).is_some_and(Value::is_string) {
                return Err(KnError::InvalidInput("内容非法".into()));
            }
        }
        if obj
            .get("anchor")
            .and_then(Value::as_object)
            .is_some_and(|anchor| !anchor.contains_key("quote"))
        {
            return Err(KnError::InvalidInput("锚点非法".into()));
        }
    } else if !value.is_null() {
        return Err(KnError::InvalidInput("内容非法".into()));
    }
    let payload = format!(
        "v1|{node}|{}|{}",
        js_json_value(&parents),
        js_json_value(&value)
    );
    let mut out = json!({
        "id": sha256_hex(&payload),
        "nodeId": node,
        "parents": parents,
        "value": value,
    });
    if let Some(created) = args.get("createdAt") {
        out["createdAt"] = created.clone();
    }
    Ok(out)
}

fn node_row(overrides: Value) -> Value {
    let mut base = json!({
        "kind": "cloze",
        "parent_id": "10",
        "source_id": null,
        "title": "条目",
        "content": "原题",
        "answer": "原答案",
        "content_objects": "[]",
        "answer_objects": "[]",
        "anchor": null,
        "position": 2,
        "priority": 4,
        "deleted_at": null,
    });
    if let Some(map) = overrides.as_object() {
        for (key, value) in map {
            base[key.as_str()] = value.clone();
        }
    }
    base
}

fn capture_args(nodes: Value, ascending: bool, device_name: Value) -> Value {
    json!({
        "now": 1_700_000_000_000_i64,
        "published": false,
        "ascending": ascending,
        "deviceName": device_name,
        "sequence": 4,
        "nodes": nodes,
    })
}

fn todo_start() -> Value {
    json!({
        "due": 1_700_000_000_500_i64,
        "origin": {"read": 1, "later": 1, "sort": 1, "paused": false},
    })
}

#[test]
fn captures_new_node_with_origin_priority_and_todo_start() -> Test {
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({"priority": null})),
            "local": null,
            "existing": [],
            "settings": {"todoStart": todo_start(), "todoAdjustment": null, "kindTransition": null},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        true,
        json!(" 书房 PC "),
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    let versions = plan["versions"].as_array().ok_or("缺少版本")?;
    assert_eq!(versions.len(), 1);
    let version = &versions[0];
    assert_eq!(version["nodeId"], "card-1");
    assert_eq!(version["parents"], json!([]));
    assert_eq!(version["createdAt"], 1_700_000_000_000_i64);
    assert_eq!(version["originDeviceName"], "书房 PC");
    assert_eq!(version["value"]["priority"], 5);
    assert_eq!(version["value"]["priorityScale"], "ascending-v1");
    assert_eq!(version["value"]["todoStart"]["checksum"], "");
    assert_eq!(version["value"]["todoStart"]["due"], 1_700_000_000_500_i64);
    assert_eq!(version["value"]["content"], "原题");

    let writes = plan["writes"].as_array().ok_or("缺少写入")?;
    assert_eq!(writes.len(), 4);
    assert_eq!(writes[0]["type"], "insertVersion");
    assert_eq!(writes[0]["seq"], 5);
    assert_eq!(writes[0]["originDeviceName"], "书房 PC");
    assert_eq!(writes[0]["parentsJson"], "[]");
    assert_eq!(writes[0]["valueJson"], js_json_value(&version["value"]));
    assert_eq!(writes[0]["createdAt"], 1_700_000_000_000_i64);
    assert_eq!(
        writes[1],
        json!({"type": "setSetting", "key": "syncContentSequence", "value": 5})
    );
    assert_eq!(
        writes[2],
        json!({
            "type": "writeLocalVersion",
            "nodeId": "card-1",
            "versionId": version["id"],
            "appliedVersionId": version["id"],
        })
    );
    assert_eq!(
        writes[3],
        json!({"type": "deleteDirtyNode", "nodeId": "card-1"})
    );
    Ok(())
}

#[test]
fn unchanged_node_only_clears_dirty_and_marks_published() -> Test {
    let first_args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({})),
            "local": null,
            "existing": [],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        false,
        json!("PC"),
    );
    let first = plan_content_capture_dirty(&first_args, fake_hash)?;
    let version = first["versions"][0].clone();
    let local = json!({
        "version_id": version["id"],
        "node_id": "card-1",
        "parents": js_json_value(&version["parents"]),
        "value": js_json_value(&version["value"]),
        "created_at": 1_700_000_000_000_i64,
        "origin_name": "PC",
    });
    let mut args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({})),
            "local": local,
            "existing": [version["id"]],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        false,
        json!("PC"),
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    assert_eq!(plan["versions"], json!([]));
    assert_eq!(
        plan["writes"],
        json!([{"type": "deleteDirtyNode", "nodeId": "card-1"}])
    );

    args["published"] = json!(true);
    let published = plan_content_capture_dirty(&args, fake_hash)?;
    assert_eq!(
        published["writes"],
        json!([
            {"type": "deleteDirtyNode", "nodeId": "card-1"},
            {"type": "updateAppliedVersion", "nodeId": "card-1", "versionId": version["id"]},
        ])
    );
    Ok(())
}

#[test]
fn existing_version_skips_insert_and_sequence_bump() -> Test {
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({})),
            "local": null,
            "existing": [],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        false,
        Value::Null,
    );
    let first = plan_content_capture_dirty(&args, fake_hash)?;
    let version_id = first["versions"][0]["id"].clone();
    let mut second_args = args.clone();
    second_args["nodes"][0]["existing"] = json!([version_id]);
    let plan = plan_content_capture_dirty(&second_args, fake_hash)?;
    let writes = plan["writes"].as_array().ok_or("缺少写入")?;
    assert_eq!(writes.len(), 2);
    assert_eq!(
        writes[0],
        json!({
            "type": "writeLocalVersion",
            "nodeId": "card-1",
            "versionId": version_id,
            "appliedVersionId": version_id,
        })
    );
    assert_eq!(
        writes[1],
        json!({"type": "deleteDirtyNode", "nodeId": "card-1"})
    );
    assert_eq!(plan["versions"].as_array().map(Vec::len), Some(1));
    Ok(())
}

#[test]
fn deleted_node_captures_tombstone_version() -> Test {
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({"deleted_at": "2026-01-01T00:00:00.000Z"})),
            "local": null,
            "existing": [],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        true,
        Value::Null,
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    let version = &plan["versions"][0];
    assert_eq!(version["value"], Value::Null);
    let writes = plan["writes"].as_array().ok_or("缺少写入")?;
    assert_eq!(writes[0]["type"], "insertVersion");
    assert_eq!(writes[0]["valueJson"], "null");
    assert_eq!(writes[0]["originDeviceName"], Value::Null);
    Ok(())
}

#[test]
fn sequence_overflow_is_rejected() -> Test {
    let mut args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({})),
            "local": null,
            "existing": [],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        false,
        Value::Null,
    );
    args["sequence"] = json!(9_007_199_254_740_991_i64);
    let err = match plan_content_capture_dirty(&args, fake_hash) {
        Err(error) => error.to_string(),
        Ok(value) => format!("预期失败却得到 {value}"),
    };
    assert!(err.contains(SEQ_OUT_OF_RANGE), "{err}");
    Ok(())
}

#[test]
fn clear_id_strips_todo_start_from_stored_value_only() -> Test {
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({})),
            "local": null,
            "existing": [],
            "settings": {"todoStart": todo_start()},
            "clearId": "clear-1",
            "reading": null,
            "todoEvent": null,
        }]),
        true,
        Value::Null,
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    let version = &plan["versions"][0];
    assert!(version["value"].get("todoStart").is_none());
    let writes = plan["writes"].as_array().ok_or("缺少写入")?;
    assert!(!writes[0]["valueJson"]
        .as_str()
        .ok_or("缺少值")?
        .contains("todoStart"));
    Ok(())
}

#[test]
fn legacy_priority_matches_unchanged_captured_content() -> Test {
    let legacy_value = json!({
        "kind": "cloze",
        "parentId": "10",
        "sourceId": null,
        "title": "条目",
        "content": "原题",
        "answer": "原答案",
        "anchor": null,
        "position": 2,
        "priority": 7,
    });
    let legacy_id = fake_hash(&json!({
        "nodeId": "card-1",
        "parents": [],
        "value": legacy_value,
        "createdAt": 1,
    }))?["id"]
        .clone();
    let local = json!({
        "version_id": legacy_id,
        "node_id": "card-1",
        "parents": "[]",
        "value": js_json_value(&legacy_value),
        "created_at": 1,
        "origin_name": null,
    });
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({"priority": 3})),
            "local": local,
            "existing": [legacy_id],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        true,
        Value::Null,
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    assert_eq!(plan["versions"], json!([]));
    assert_eq!(
        plan["writes"],
        json!([{"type": "deleteDirtyNode", "nodeId": "card-1"}])
    );
    Ok(())
}

#[test]
fn invalid_anchor_falls_back_to_legacy_hash_and_keeps_original_value() -> Test {
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({"anchor": "{\"prefix\":\"前\"}"})),
            "local": null,
            "existing": [],
            "settings": {},
            "clearId": null,
            "reading": null,
            "todoEvent": null,
        }]),
        false,
        Value::Null,
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    let version = &plan["versions"][0];
    assert_eq!(version["value"]["anchor"], json!({"prefix": "前"}));
    let fallback = json!({
        "kind": "material",
        "parentId": null,
        "sourceId": null,
        "title": js_json_value(&version["value"]),
        "content": "",
        "answer": "",
        "position": 0,
        "priority": null,
        "anchor": null,
    });
    let expected = fake_hash(&json!({
        "nodeId": "card-1",
        "parents": [],
        "value": fallback,
        "createdAt": 1_700_000_000_000_i64,
    }))?["id"]
        .clone();
    assert_eq!(version["id"], expected);
    Ok(())
}

#[test]
fn adjustment_and_transition_are_captured_from_settings_and_logs() -> Test {
    let after_state = "{\"due_at\":1700000000500}";
    let args = capture_args(
        json!([{
            "nodeId": "card-1",
            "row": node_row(json!({"priority": 4})),
            "local": null,
            "existing": [],
            "settings": {
                "todoStart": null,
                "todoAdjustment": {
                    "event": "ev-1",
                    "cycle": {"at": 1_700_000_000_100_i64, "priority": 4, "anchor": 1_700_000_000_100_i64, "progress": 0.5, "due": 1_700_000_000_500_i64},
                },
                "kindTransition": {"event": "e", "before": "b", "after": "a", "due": 1, "reverse": true, "origin": {"read": 1, "later": 1, "sort": 1, "paused": false}, "checksum": ""},
            },
            "clearId": null,
            "reading": {"enabled": 1, "last_read_at": 1_700_000_000_100_i64, "due_at": 1_700_000_000_500_i64},
            "todoEvent": {"event_id": "ev-1", "after_state": after_state},
        }]),
        true,
        Value::Null,
    );
    let plan = plan_content_capture_dirty(&args, fake_hash)?;
    let value = &plan["versions"][0]["value"];
    assert_eq!(value["todoAdjustment"]["event"], "ev-1");
    assert_eq!(value["todoAdjustment"]["digest"], sha256_hex(after_state));
    assert_eq!(value["todoAdjustment"]["progress"], 0.5);
    assert_eq!(value["kindTransition"]["event"], "e");

    let mut mismatch = args.clone();
    mismatch["nodes"][0]["reading"]["due_at"] = json!(0);
    let skipped = plan_content_capture_dirty(&mismatch, fake_hash)?;
    assert!(skipped["versions"][0]["value"]
        .get("todoAdjustment")
        .is_none());

    let mut folder = args.clone();
    folder["nodes"][0]["row"]["kind"] = json!("folder");
    let folder_plan = plan_content_capture_dirty(&folder, fake_hash)?;
    assert!(folder_plan["versions"][0]["value"]
        .get("kindTransition")
        .is_none());
    Ok(())
}
