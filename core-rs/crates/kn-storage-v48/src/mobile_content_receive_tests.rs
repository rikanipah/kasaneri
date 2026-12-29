//! 内容同步日志接收与检查计划单测：版本校验、序号推进、待办起点清理、版本图与 head 重建。
use super::*;
use crate::mobile_conflict_decision_read::js_json_value;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::KnError;
use serde_json::{json, Map, Value};

type Test = Result<(), Box<dyn std::error::Error>>;

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::new();
            for key in keys {
                out.insert(key.clone(), canonical(&map[key]));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        other => other.clone(),
    }
}

fn hash_input(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::new();
            for key in keys {
                if key == "todoStart" || key == "kindTransition" {
                    continue;
                }
                out.insert(key.clone(), canonical(&map[key]));
            }
            Value::Object(out)
        }
        other => canonical(other),
    }
}

fn fake_hash(args: &Value) -> KnResult<Value> {
    let node = args
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput("缺少节点".into()))?;
    let parents = args.get("parents").cloned().unwrap_or_else(|| json!([]));
    let value = args.get("value").cloned().unwrap_or(Value::Null);
    if let Some(obj) = value.as_object() {
        if !["kind", "title", "content", "answer"]
            .iter()
            .all(|key| obj.get(*key).is_some_and(Value::is_string))
        {
            return Err(KnError::InvalidInput("内容非法".into()));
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
        js_json_value(&hash_input(&parents)),
        js_json_value(&hash_input(&value))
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

fn error_text(result: KnResult<Value>) -> String {
    match result {
        Err(err) => err.to_string(),
        Ok(value) => format!("预期失败却得到 {value}"),
    }
}

fn content() -> Value {
    json!({
        "kind": "cloze",
        "parentId": "10",
        "sourceId": null,
        "title": "条目",
        "content": "原题",
        "answer": "原答案",
        "anchor": null,
        "position": 1,
        "priority": 5,
    })
}

fn version_id_of(node: &str, parents: &[String], value: &Value) -> String {
    match fake_hash(&json!({"nodeId": node, "parents": parents, "value": value})) {
        Ok(version) => version["id"].as_str().unwrap_or_default().to_owned(),
        Err(_) => String::new(),
    }
}

fn version_of(node: &str, parents: &[String], value: &Value) -> Value {
    json!({
        "id": version_id_of(node, parents, value),
        "nodeId": node,
        "parents": parents,
        "value": value,
    })
}

fn receive_args(versions: Value) -> Value {
    json!({
        "now": 1_700_000_000_000_i64,
        "sequence": 4,
        "existing": [],
        "clearIds": [],
        "versions": versions,
    })
}

#[test]
fn receive_inserts_new_versions_with_sequence_and_pending() -> Test {
    let first = version_of("card-1", &[], &content());
    let mut second_value = content();
    second_value["title"] = json!("改名");
    let second = version_of(
        "card-1",
        &[first["id"].as_str().unwrap_or_default().to_owned()],
        &second_value,
    );
    let plan = plan_content_receive(&receive_args(json!([first, second])), fake_hash)?;
    let writes = plan["writes"].as_array().ok_or("缺少写入")?;
    assert_eq!(writes.len(), 6);
    assert_eq!(writes[0]["type"], "insertVersion");
    assert_eq!(writes[0]["versionId"], first["id"]);
    assert_eq!(writes[0]["nodeId"], "card-1");
    assert_eq!(writes[0]["parentsJson"], "[]");
    assert_eq!(writes[0]["seq"], 5);
    assert_eq!(writes[0]["createdAt"], 1_700_000_000_000_i64);
    assert_eq!(writes[0]["originDeviceName"], Value::Null);
    assert_eq!(
        writes[1],
        json!({"type": "setSetting", "key": "syncContentSequence", "value": 5})
    );
    assert_eq!(
        writes[2],
        json!({"type": "insertPendingNode", "nodeId": "card-1"})
    );
    assert_eq!(writes[3]["versionId"], second["id"]);
    assert_eq!(writes[3]["seq"], 6);
    assert_eq!(writes[4]["value"], 6);
    assert_eq!(writes[5]["type"], "insertPendingNode");
    let stored: Value = serde_json::from_str(writes[0]["valueJson"].as_str().ok_or("缺少值")?)?;
    assert_eq!(stored["title"], "条目");
    Ok(())
}

#[test]
fn receive_dedupes_existing_and_repeated_batch_versions() -> Test {
    let version = version_of("card-1", &[], &content());
    let id = version["id"].as_str().unwrap_or_default().to_owned();
    let mut args = receive_args(json!([version.clone(), version.clone()]));
    args["existing"] = json!([id]);
    let plan = plan_content_receive(&args, fake_hash)?;
    assert_eq!(plan["writes"], json!([]));

    let args = receive_args(json!([version.clone(), version]));
    let plan = plan_content_receive(&args, fake_hash)?;
    let writes = plan["writes"].as_array().ok_or("缺少写入")?;
    assert_eq!(writes.len(), 3);
    Ok(())
}

#[test]
fn receive_normalizes_origin_and_keeps_raw_value_json() -> Test {
    let base = json!({
        "kind": "topic",
        "parentId": null,
        "sourceId": null,
        "title": "标题",
        "content": "正文",
        "answer": "",
        "anchor": null,
        "position": 2,
        "priority": null,
    });
    let mut value = base.clone();
    value["extra"] = json!({"b": 1, "a": 2.5});
    let mut version = version_of("card-2", &[], &base);
    version["value"] = value.clone();
    version["originDeviceName"] = json!("  \u{0001}平板 B\u{0007} ");
    let plan = plan_content_receive(&receive_args(json!([version])), fake_hash)?;
    let write = &plan["writes"][0];
    assert_eq!(write["originDeviceName"], "平板 B");
    let stored = write["valueJson"].as_str().ok_or("缺少值")?;
    assert!(stored.contains("\"extra\":{\"b\":1,\"a\":2.5}"), "{stored}");

    let mut path = version_of("card-2", &[], &base);
    path["originDeviceName"] = json!("C:\\Users\\alice\\library");
    let plan = plan_content_receive(&receive_args(json!([path])), fake_hash)?;
    assert_eq!(plan["writes"][0]["originDeviceName"], Value::Null);
    Ok(())
}

#[test]
fn receive_clears_todo_start_only_when_node_was_cleared() -> Test {
    let mut base = content();
    base["priorityScale"] = json!("ascending-v1");
    let id = version_id_of("card-3", &[], &base);
    let origin = json!({"read": 1, "later": 2, "sort": 3, "paused": false});
    let due = 1_700_000_000_500_i64;
    let checksum = sha256_hex(&js_json_value(&json!(["todo-start-v1", id, due, origin])));
    let mut value = base.clone();
    value["todoStart"] = json!({"due": due, "origin": origin, "checksum": checksum});
    let mut version = json!({
        "id": id,
        "nodeId": "card-3",
        "parents": [],
        "value": value,
    });
    let mut args = receive_args(json!([version.clone()]));
    let plan = plan_content_receive(&args, fake_hash)?;
    let stored: Value =
        serde_json::from_str(plan["writes"][0]["valueJson"].as_str().ok_or("缺少值")?)?;
    assert!(stored.get("todoStart").is_some());

    args["clearIds"] = json!(["card-3"]);
    let plan = plan_content_receive(&args, fake_hash)?;
    let stored: Value =
        serde_json::from_str(plan["writes"][0]["valueJson"].as_str().ok_or("缺少值")?)?;
    assert!(stored.get("todoStart").is_none());
    assert_eq!(stored["title"], "条目");
    version["value"]["todoStart"]["due"] = json!(due + 1);
    let err = error_text(plan_content_receive(
        &receive_args(json!([version])),
        fake_hash,
    ));
    assert!(err.contains("收到无效的卡片内容。"), "{err}");
    Ok(())
}

#[test]
fn receive_reports_validation_and_sequence_errors_in_order() -> Test {
    let good = version_of("card-1", &[], &content());
    for bad in [
        json!({"id": "bad", "nodeId": "card-1", "parents": [], "value": null}),
        json!({"id": vid('a'), "nodeId": "", "parents": [], "value": null}),
        json!({"id": vid('a'), "nodeId": "card-1", "parents": ["bad"], "value": null}),
        json!({"id": vid('a'), "nodeId": "card-1", "parents": [], "value": null, "createdAt": -1}),
        json!({"id": vid('a'), "nodeId": "card-1", "parents": [], "value": null, "createdAt": null}),
    ] {
        let err = error_text(plan_content_receive(&receive_args(json!([bad])), fake_hash));
        assert!(err.contains("收到无效的卡片版本。"), "{err}");
    }
    for bad in [
        json!({"id": vid('a'), "nodeId": "card-1", "parents": [], "value": {"kind": "other"}}),
        json!({"id": vid('a'), "nodeId": "card-1", "parents": [], "value": {"kind": "cloze", "title": "t", "content": "", "answer": "", "position": 1, "parentId": null, "sourceId": null, "anchor": null}}),
        json!({"id": vid('a'), "nodeId": "card-1", "parents": [], "value": {"kind": "cloze", "title": "t", "content": "", "answer": "", "position": 1, "priority": 11, "parentId": null, "sourceId": null, "anchor": null, "priorityScale": "ascending-v1"}}),
    ] {
        let err = error_text(plan_content_receive(&receive_args(json!([bad])), fake_hash));
        assert!(err.contains("收到无效的卡片内容。"), "{err}");
    }
    let mut bad_anchor = version_of("card-1", &[], &content());
    bad_anchor["value"]["anchor"] =
        json!({"quote": "q", "prefix": "", "suffix": "", "ranges": [{"start": 2, "end": 1}]});
    let err = error_text(plan_content_receive(
        &receive_args(json!([bad_anchor])),
        fake_hash,
    ));
    assert!(err.contains("收到无效的提取锚点。"), "{err}");

    let mut mismatch = good.clone();
    mismatch["id"] = json!(vid('f'));
    let err = error_text(plan_content_receive(
        &receive_args(json!([mismatch])),
        fake_hash,
    ));
    assert!(err.contains("卡片版本与校验值不一致。"), "{err}");

    let mut args = receive_args(json!([good.clone()]));
    args["sequence"] = json!("9");
    let plan = plan_content_receive(&args, fake_hash)?;
    assert_eq!(plan["writes"][0]["seq"], 10);
    args["sequence"] = Value::Null;
    let plan = plan_content_receive(&args, fake_hash)?;
    assert_eq!(plan["writes"][0]["seq"], 1);
    for bad_seq in [
        json!(9_007_199_254_740_991_i64),
        json!(-1),
        json!("x"),
        json!(1.5),
    ] {
        args["sequence"] = bad_seq;
        let err = error_text(plan_content_receive(&args, fake_hash));
        assert!(err.contains("内容版本序号超出范围"), "{err}");
    }
    let err = error_text(plan_content_receive(
        &json!({"now": 1, "sequence": 0, "existing": [], "clearIds": [], "versions": "x"}),
        fake_hash,
    ));
    assert!(err.contains("收到无效的卡片版本。"), "{err}");
    Ok(())
}

#[test]
fn inspect_graph_reports_missing_and_sorted_heads() -> Test {
    let rows = json!([
        {"id": "a", "nodeId": "node-1", "parents": [], "createdAt": 1},
        {"id": "b", "nodeId": "node-1", "parents": ["a"], "createdAt": 2},
        {"id": "c", "nodeId": "node-1", "parents": ["a"], "createdAt": 3},
    ]);
    let plan = plan_content_inspect(&json!({"nodeId": "node-1", "rows": rows}))?;
    assert_eq!(plan, json!({"missing": [], "headIds": ["b", "c"]}));

    let split = json!([
        {"id": "a", "nodeId": "node-1", "parents": [], "createdAt": 1},
        {"id": "b", "nodeId": "node-1", "parents": ["a"], "createdAt": 2},
        {"id": "c", "nodeId": "node-1", "parents": ["gone"], "createdAt": 3},
    ]);
    let plan = plan_content_inspect(&json!({"nodeId": "node-1", "rows": split}))?;
    assert_eq!(plan, json!({"missing": ["gone"], "headIds": ["b", "c"]}));

    for bad in [
        json!({"nodeId": "", "rows": []}),
        json!({"nodeId": "node-1", "rows": [{"id": "a", "nodeId": "other", "parents": [], "createdAt": 1}]}),
        json!({"nodeId": "node-1", "rows": [{"id": "", "nodeId": "node-1", "parents": [], "createdAt": 1}]}),
        json!({"nodeId": "node-1", "rows": [{"id": "a", "nodeId": "node-1", "parents": [""], "createdAt": 1}]}),
        json!({"nodeId": "node-1", "rows": [{"id": "a", "nodeId": "node-1", "parents": [], "createdAt": null}]}),
        json!({"nodeId": "node-1", "rows": [{"id": "a", "nodeId": "node-1", "parents": [], "createdAt": -1}]}),
        json!({"nodeId": "node-1", "rows": [{"id": "a", "nodeId": "node-1", "parents": [], "createdAt": 1, "x": 1}]}),
    ] {
        let err = error_text(plan_content_inspect(&bad));
        assert!(err.contains("卡片版本与校验值不一致。"), "{err}");
    }
    Ok(())
}

fn stored_row(version: &Value, origin: Value) -> Value {
    json!({
        "version_id": version["id"],
        "node_id": version["nodeId"],
        "parents": js_json_value(&version["parents"]),
        "value": js_json_value(&version["value"]),
        "created_at": 100,
        "origin_name": origin,
    })
}

#[test]
fn inspect_heads_rebuilds_preserves_origin_and_rejects_tampering() -> Test {
    let first = version_of("node-1", &[], &content());
    let mut second_value = content();
    second_value["title"] = json!("改名");
    let second = version_of(
        "node-1",
        &[first["id"].as_str().unwrap_or_default().to_owned()],
        &second_value,
    );
    let args = json!({
        "nodeId": "node-1",
        "ids": [second["id"], first["id"]],
        "rows": [stored_row(&first, json!(" 书房 PC ")), stored_row(&second, Value::Null)],
    });
    let plan = plan_content_inspect_heads(&args, fake_hash)?;
    let heads = plan["heads"].as_array().ok_or("缺少 heads")?;
    assert_eq!(heads.len(), 2);
    let mut expected_ids = vec![
        first["id"].as_str().unwrap_or_default().to_owned(),
        second["id"].as_str().unwrap_or_default().to_owned(),
    ];
    expected_ids.sort();
    let actual_ids: Vec<&str> = heads.iter().filter_map(|h| h["id"].as_str()).collect();
    assert_eq!(actual_ids, expected_ids);
    let first_head = heads
        .iter()
        .find(|head| head["id"] == first["id"])
        .ok_or("缺少头")?;
    assert_eq!(first_head["originDeviceName"], "书房 PC");
    assert!(heads.iter().any(|head| head["id"] == second["id"]));

    let mut tampered = stored_row(&second, Value::Null);
    tampered["value"] = json!("{\"kind\":\"cloze\",\"parentId\":\"10\",\"sourceId\":null,\"title\":\"被改\",\"content\":\"原题\",\"answer\":\"原答案\",\"anchor\":null,\"position\":1,\"priority\":5}");
    let err = error_text(plan_content_inspect_heads(
        &json!({"nodeId": "node-1", "ids": [second["id"]], "rows": [tampered]}),
        fake_hash,
    ));
    assert!(err.contains("卡片版本与校验值不一致。"), "{err}");

    for bad in [
        json!({"nodeId": "node-1", "ids": ["bad"], "rows": []}),
        json!({"nodeId": "node-1", "ids": [first["id"]], "rows": [stored_row(&first, Value::Null), stored_row(&second, Value::Null)]}),
    ] {
        let err = error_text(plan_content_inspect_heads(&bad, fake_hash));
        assert!(err.contains("卡片版本编号批次无效。"), "{err}");
    }
    let err = error_text(plan_content_inspect_heads(
        &json!({"nodeId": "", "ids": [first["id"]], "rows": []}),
        fake_hash,
    ));
    assert!(err.contains("卡片版本与校验值不一致。"), "{err}");
    Ok(())
}

#[test]
fn inspect_heads_keeps_legacy_candidate_id_without_origin() -> Test {
    let anchor = json!({
        "quote": "原题",
        "prefix": "",
        "suffix": "",
        "start": 0,
        "section": "question",
        "highlight": "extract",
    });
    let mut legacy_value = content();
    legacy_value["anchor"] = json!({
        "quote": "原题",
        "prefix": "",
        "suffix": "",
        "start": 0,
        "section": "question",
        "highlight": "extract",
        "ranges": [{"start": 0, "end": 1}],
    });
    let base_id = version_id_of("node-1", &[], &{
        let mut stripped = legacy_value.clone();
        stripped["anchor"] = anchor;
        stripped
    });
    let row = json!({
        "version_id": base_id,
        "node_id": "node-1",
        "parents": "[]",
        "value": js_json_value(&legacy_value),
        "created_at": 0,
        "origin_name": "路径/样式",
    });
    let plan = plan_content_inspect_heads(
        &json!({"nodeId": "node-1", "ids": [base_id], "rows": [row]}),
        fake_hash,
    )?;
    let head = &plan["heads"][0];
    assert_eq!(head["id"], base_id);
    assert!(head.get("originDeviceName").is_none());
    assert!(head.get("createdAt").is_none());
    assert_eq!(
        head["value"]["anchor"]["ranges"],
        json!([{"start": 0, "end": 1}])
    );
    Ok(())
}
