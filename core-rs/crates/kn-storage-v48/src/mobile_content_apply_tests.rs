//! 内容同步日志应用计划单测：head 选择、placement 结构校验、附件引用与待应用结果分类。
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
    } else if !value.is_null() {
        return Err(KnError::InvalidInput("内容非法".into()));
    }
    let payload = format!(
        "v1|{node}|{}|{}",
        js_json_value(&canonical(&parents)),
        js_json_value(&canonical(&value))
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

fn content() -> Value {
    json!({
        "kind": "material",
        "parentId": "f",
        "sourceId": null,
        "title": "条目",
        "content": "正文",
        "answer": "",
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

fn head_args(editing: bool, heads: Vec<Value>, previous_id: Option<&str>) -> Value {
    json!({
        "nodeId": "n1",
        "editing": editing,
        "missing": [],
        "heads": heads,
        "deletionGuard": null,
        "previousId": previous_id,
    })
}

#[test]
fn apply_head_handles_missing_empty_and_single_head() -> Test {
    let history = plan_content_apply_head(
        &json!({"nodeId": "n1", "missing": ["m1", "m2"], "heads": []}),
        fake_hash,
    )?;
    assert_eq!(history, json!({"decision": "history", "ids": ["m1", "m2"]}));

    let empty = plan_content_apply_head(&head_args(false, vec![], None), fake_hash)?;
    assert_eq!(empty, json!({"decision": "empty"}));

    let value = content();
    let only = version_of("n1", &[], &value);
    let continue_plan =
        plan_content_apply_head(&head_args(false, vec![only.clone()], None), fake_hash)?;
    assert_eq!(
        continue_plan,
        json!({"decision": "continue", "head": only, "insertHead": false})
    );

    let id = only["id"].as_str().unwrap_or_default().to_owned();
    let current =
        plan_content_apply_head(&head_args(true, vec![only.clone()], Some(&id)), fake_hash)?;
    assert_eq!(
        current,
        json!({"decision": "current", "head": only, "insertHead": false})
    );

    let editing = plan_content_apply_head(&head_args(true, vec![only], None), fake_hash)?;
    assert_eq!(editing, json!({"decision": "editing"}));
    Ok(())
}

#[test]
fn apply_head_merges_identical_heads_and_flags_conflicts() -> Test {
    let value = content();
    let first = version_of("n1", &[], &value);
    let other_parent = vec![vid('a')];
    let second = version_of("n1", &other_parent, &value);
    let first_id = first["id"].as_str().unwrap_or_default().to_owned();
    let second_id = second["id"].as_str().unwrap_or_default().to_owned();

    let merged = plan_content_apply_head(
        &head_args(false, vec![first.clone(), second.clone()], None),
        fake_hash,
    )?;
    let merged_id = version_id_of("n1", &[first_id.clone(), second_id.clone()], &value);
    assert_eq!(merged["decision"], json!("continue"));
    assert_eq!(merged["insertHead"], json!(true));
    assert_eq!(merged["head"]["id"], json!(merged_id));
    assert_eq!(merged["head"]["parents"], json!([first_id, second_id]));
    assert_eq!(merged["head"]["value"], value);

    let current = plan_content_apply_head(
        &head_args(false, vec![first.clone(), second.clone()], Some(&merged_id)),
        fake_hash,
    )?;
    assert_eq!(current["decision"], json!("current"));
    assert_eq!(current["insertHead"], json!(true));

    let editing = plan_content_apply_head(
        &head_args(true, vec![first.clone(), second.clone()], None),
        fake_hash,
    )?;
    assert_eq!(editing, json!({"decision": "editing"}));

    let mut changed = value.clone();
    changed["title"] = json!("改名");
    let third = version_of("n1", &[vid('b')], &changed);
    let third_id = third["id"].as_str().unwrap_or_default().to_owned();
    let conflict = plan_content_apply_head(&head_args(false, vec![first, third], None), fake_hash)?;
    assert_eq!(conflict["decision"], json!("conflict"));
    assert_eq!(conflict["versionIds"], json!([first_id, third_id]));
    Ok(())
}

#[test]
fn apply_head_guards_deletion_merges() -> Test {
    let null_first = version_of("n1", &[], &Value::Null);
    let null_second = version_of("n1", &[vid('a')], &Value::Null);
    let guarded = json!({
        "nodeId": "n1",
        "editing": false,
        "missing": [],
        "heads": [null_first.clone(), null_second.clone()],
        "deletionGuard": {"head": "x"},
        "previousId": null,
    });
    let conflict = plan_content_apply_head(&guarded, fake_hash)?;
    assert_eq!(conflict["decision"], json!("conflict"));

    let mut guarded_editing = guarded.clone();
    guarded_editing["editing"] = json!(true);
    let conflict_first = plan_content_apply_head(&guarded_editing, fake_hash)?;
    assert_eq!(conflict_first["decision"], json!("conflict"));

    let unguarded = json!({
        "nodeId": "n1",
        "editing": false,
        "missing": [],
        "heads": [null_first, null_second],
        "deletionGuard": null,
        "previousId": null,
    });
    let merged = plan_content_apply_head(&unguarded, fake_hash)?;
    assert_eq!(merged["decision"], json!("continue"));
    assert_eq!(merged["insertHead"], json!(true));
    assert_eq!(merged["head"]["value"], Value::Null);
    Ok(())
}

fn placement_args(value: Value, path: Option<Value>) -> Value {
    json!({
        "nodeId": "n1",
        "value": value,
        "storedKind": null,
        "ascending": false,
        "transitionBlocked": false,
        "path": path,
    })
}

#[test]
fn placement_validates_structure_and_computes_folder_priority() -> Test {
    let folder = json!({"id": "f", "parentId": null, "kind": "folder"});
    let topic = json!({"id": "p", "parentId": "f", "kind": "topic"});
    let path = json!([folder, topic]);
    let value = content();
    let ok = plan_content_apply_placement(&placement_args(value.clone(), Some(path.clone())))?;
    assert_eq!(ok, json!({"status": "ok", "folderId": "f", "priority": 5}));

    let mut tagged = value.clone();
    tagged["priorityScale"] = json!("ascending-v1");
    tagged["priority"] = json!(10);
    let mut args = placement_args(tagged, Some(path.clone()));
    args["ascending"] = json!(true);
    let tagged_ok = plan_content_apply_placement(&args)?;
    assert_eq!(tagged_ok["priority"], json!(10));

    let mut legacy = value.clone();
    legacy["priority"] = json!(3);
    let mut args = placement_args(legacy, Some(path.clone()));
    args["ascending"] = json!(true);
    let converted = plan_content_apply_placement(&args)?;
    assert_eq!(converted["priority"], json!(7));

    let mut null_priority = value.clone();
    null_priority["priority"] = Value::Null;
    let mut args = placement_args(null_priority, Some(path.clone()));
    args["ascending"] = json!(true);
    let defaulted = plan_content_apply_placement(&args)?;
    assert_eq!(defaulted["priority"], json!(DEFAULT_PRIORITY));

    let mut folder_value = content();
    folder_value["kind"] = json!("folder");
    folder_value["parentId"] = Value::Null;
    let folder_ok = plan_content_apply_placement(&placement_args(folder_value, None))?;
    assert_eq!(
        folder_ok,
        json!({"status": "ok", "folderId": null, "priority": 5})
    );
    Ok(())
}

#[test]
fn placement_rejects_invalid_structure_fields() -> Test {
    let folder = json!({"id": "f", "parentId": null, "kind": "folder"});
    let path = json!([folder]);
    let cases: Vec<Value> = vec![
        {
            let mut v = content();
            v["kind"] = json!("unknown");
            v
        },
        {
            let mut v = content();
            v["position"] = json!(1.5);
            v
        },
        {
            let mut v = content();
            v["priority"] = json!(10);
            v
        },
        {
            let mut v = content();
            v["priorityScale"] = json!("ascending-v1");
            v
        },
        {
            let mut v = content();
            v["sourceId"] = json!("n1");
            v
        },
        {
            let mut v = content();
            v["sourceId"] = json!("");
            v
        },
        {
            let mut v = content();
            v["parentId"] = Value::Null;
            v
        },
    ];
    for value in cases {
        let result = plan_content_apply_placement(&placement_args(value, Some(path.clone())))?;
        assert_eq!(result, pending_structure());
    }
    let mut stored = placement_args(content(), Some(path.clone()));
    stored["storedKind"] = json!("folder");
    assert_eq!(plan_content_apply_placement(&stored)?, pending_structure());
    let mut blocked = placement_args(content(), Some(path));
    blocked["transitionBlocked"] = json!(true);
    assert_eq!(plan_content_apply_placement(&blocked)?, pending_structure());
    Ok(())
}

#[test]
fn placement_reports_parent_cycle_and_folder_requirements() -> Test {
    let folder = json!({"id": "f", "parentId": null, "kind": "folder"});
    let topic = json!({"id": "p", "parentId": "f", "kind": "topic"});

    let missing = plan_content_apply_placement(&placement_args(content(), Some(json!([]))))?;
    assert_eq!(missing, pending_ids("parent", vec!["f".to_owned()]));

    let orphan = json!([{"id": "f", "parentId": "root", "kind": "folder"}]);
    let orphan_plan = plan_content_apply_placement(&placement_args(content(), Some(orphan)))?;
    assert_eq!(orphan_plan, pending_ids("parent", vec!["root".to_owned()]));

    let cycle_path =
        json!([folder.clone(), topic.clone(), {"id": "n1", "parentId": "p", "kind": "material"}]);
    let cycle = plan_content_apply_placement(&placement_args(content(), Some(cycle_path)))?;
    assert_eq!(cycle, pending_ids("cycle", vec!["f".to_owned()]));

    let mut folder_value = content();
    folder_value["kind"] = json!("folder");
    let folder_path = json!([folder, topic]);
    let folder_plan =
        plan_content_apply_placement(&placement_args(folder_value.clone(), Some(folder_path)))?;
    assert_eq!(folder_plan, pending_structure());

    let no_folder = json!([{"id": "p", "parentId": null, "kind": "topic"}]);
    let no_folder_plan = plan_content_apply_placement(&placement_args(content(), Some(no_folder)))?;
    assert_eq!(no_folder_plan, pending_structure());

    let nested = json!([
        {"id": "root", "parentId": null, "kind": "folder"},
        {"id": "mid", "parentId": "root", "kind": "topic"},
        {"id": "f2", "parentId": "mid", "kind": "folder"},
        {"id": "leaf", "parentId": "f2", "kind": "topic"}
    ]);
    let nested_plan = plan_content_apply_placement(&placement_args(content(), Some(nested)))?;
    assert_eq!(nested_plan["folderId"], json!("f2"));
    Ok(())
}

#[test]
fn asset_ids_are_extracted_deduped_and_sorted() -> Test {
    let a = vid('a');
    let b = vid('b');
    let content_text = format!("前文 [[asset:{a}|说明]] 与 [[asset:{b}]] 重复 [[asset:{a}]]");
    let answer_text = format!("答案 [[asset:{b}|alt]]");
    let ids = plan_content_asset_ids(&json!({"content": content_text, "answer": answer_text}))?;
    assert_eq!(ids, json!([a, b]));

    let short = "a".repeat(63);
    let upper = "A".repeat(64);
    let bad_char = format!("{}z", "a".repeat(63));
    let no_close = format!("[[asset:{a}xyz]]");
    let ignored = plan_content_asset_ids(&json!({
        "content": format!("[[asset:{short}]] [[asset:{upper}]] [[asset:{bad_char}]] {no_close}"),
        "answer": "",
    }))?;
    assert_eq!(ignored, json!([]));

    let err = match plan_content_asset_ids(&json!({"content": 1, "answer": ""})) {
        Err(err) => err.to_string(),
        Ok(value) => format!("预期失败却得到 {value}"),
    };
    assert!(err.contains(ASSET_INPUT_INVALID), "{err}");
    Ok(())
}

#[test]
fn apply_pending_classifies_deferrable_and_cycles() -> Test {
    let cycle = plan_content_apply_pending(&json!({
        "results": [
            {"nodeId": "a", "result": {"status": "applied", "versionId": "v"}},
            {"nodeId": "b", "result": {"status": "pending", "reason": "parent", "ids": ["c"]}},
            {"nodeId": "c", "result": {"status": "pending", "reason": "source", "ids": ["b"]}},
            {"nodeId": "d", "result": {"status": "pending", "reason": "structure"}},
            {"nodeId": "e", "result": {"status": "pending", "reason": "history", "ids": ["x"]}}
        ]
    }))?;
    assert_eq!(
        cycle,
        json!({"deferrable": ["b", "c"], "hasDeferredCycle": true})
    );

    let broken = plan_content_apply_pending(&json!({
        "results": [
            {"nodeId": "b", "result": {"status": "pending", "reason": "children", "ids": []}},
            {"nodeId": "c", "result": {"status": "pending", "reason": "source", "ids": ["missing"]}},
            {"nodeId": "d", "result": {"status": "pending", "reason": "source", "ids": []}}
        ]
    }))?;
    assert_eq!(
        broken,
        json!({"deferrable": ["b", "c", "d"], "hasDeferredCycle": false})
    );

    let err = match plan_content_apply_pending(&json!({})) {
        Err(err) => err.to_string(),
        Ok(value) => format!("预期失败却得到 {value}"),
    };
    assert!(err.contains(PENDING_RESULT_INVALID), "{err}");
    Ok(())
}

#[test]
fn apply_ops_dispatch_through_store_plan_entry() -> Test {
    let pending = crate::plan_store_plan_op(
        "planContentApplyPending",
        &json!({"results": []}),
        fake_hash,
    )
    .ok_or("未分发 planContentApplyPending")??;
    assert_eq!(
        pending,
        json!({"deferrable": [], "hasDeferredCycle": false})
    );
    let head = crate::plan_store_plan_op(
        "planContentApplyHead",
        &json!({"nodeId": "n1", "heads": []}),
        fake_hash,
    )
    .ok_or("未分发 planContentApplyHead")??;
    assert_eq!(head, json!({"decision": "empty"}));
    let placement = crate::plan_store_plan_op(
        "planContentApplyPlacement",
        &json!({"nodeId": "n1", "value": content(), "path": null}),
        fake_hash,
    )
    .ok_or("未分发 planContentApplyPlacement")??;
    assert_eq!(placement, pending_ids("parent", vec!["f".to_owned()]));
    let assets = crate::plan_store_plan_op(
        "planContentAssetIds",
        &json!({"content": "", "answer": ""}),
        fake_hash,
    )
    .ok_or("未分发 planContentAssetIds")??;
    assert_eq!(assets, json!([]));
    Ok(())
}
