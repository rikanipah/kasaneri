//! 内容应用版本步骤计划单测：删除/恢复、结构校验、来源附件阻塞、待办起点与排程写入清单。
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
    Ok(json!({
        "id": sha256_hex(&payload),
        "nodeId": node,
        "parents": parents,
        "value": value,
    }))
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

fn head_with(id: &str, value: Value) -> Value {
    json!({"id": id, "nodeId": "n1", "parents": [], "value": value})
}

fn step_args(head: Value) -> Value {
    json!({
        "nodeId": "n1",
        "head": head,
        "allowPurged": false,
        "current": null,
        "stored": null,
        "purged": false,
        "guard": null,
        "historyOk": true,
        "liveChildIds": null,
        "previous": null,
        "deferrableSources": [],
        "placement": {
            "ascending": false,
            "transitionBlocked": false,
            "path": [{"id": "f", "parentId": null, "kind": "folder"}],
        },
        "hasTransition": false,
        "source": null,
        "attachments": [],
        "deletedSchedule": null,
        "todoStart": null,
        "contentChanged": false,
    })
}

fn plan(args: &Value) -> KnResult<Value> {
    plan_content_apply_step(args, fake_hash)
}

fn write_types(plan: &Value, key: &str) -> Vec<String> {
    plan[key]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("type").and_then(Value::as_str))
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn deletion_branch_decides_pending_children_and_writes() -> Test {
    let mut unfiled = step_args(head_with(&vid('a'), Value::Null));
    unfiled["nodeId"] = json!("folder:unfiled");
    assert_eq!(
        plan(&unfiled)?,
        json!({
            "decision": "result",
            "result": {"status": "pending", "reason": "deletion"},
            "writes": [],
            "deferredSource": null,
            "placement": null,
        })
    );

    let mut guarded = step_args(head_with(&vid('b'), Value::Null));
    guarded["current"] = json!({"kind": "material", "title": "t", "hasChildren": false});
    guarded["guard"] = json!({"head": vid('b')});
    guarded["historyOk"] = json!(false);
    assert_eq!(plan(&guarded)?["result"]["reason"], json!("deletion"));

    guarded["historyOk"] = json!(true);
    let applied = plan(&guarded)?;
    assert_eq!(
        applied["result"],
        json!({"status": "applied", "versionId": vid('b')})
    );
    assert_eq!(
        write_types(&applied, "writes"),
        vec![
            "deleteSetting",
            "removeSyncedNode",
            "writeLocalVersion",
            "deleteDirtyNode"
        ]
    );
    assert_eq!(applied["writes"][0]["key"], json!("syncDeletionGuard:n1"));
    assert_eq!(applied["writes"][2]["versionId"], json!(vid('b')));
    assert_eq!(applied["writes"][2]["appliedVersionId"], json!(vid('b')));

    let mut children = step_args(head_with(&vid('c'), Value::Null));
    children["current"] = json!({"kind": "material", "title": "t", "hasChildren": true});
    children["liveChildIds"] = json!(["child-b", "child-a"]);
    assert_eq!(
        plan(&children)?["result"],
        json!({"status": "pending", "reason": "children", "ids": ["child-b", "child-a"]})
    );

    let mut missing = step_args(head_with(&vid('d'), Value::Null));
    missing["guard"] = json!({"head": vid('d')});
    let gone = plan(&missing)?;
    assert_eq!(
        gone["result"],
        json!({"status": "applied", "versionId": vid('d')})
    );
    assert_eq!(
        write_types(&gone, "writes"),
        vec!["deleteSetting", "writeLocalVersion", "deleteDirtyNode"]
    );
    Ok(())
}

#[test]
fn previous_local_version_candidate_skips_rewrite() -> Test {
    let value = content();
    let previous_version = fake_hash(&json!({"nodeId": "n1", "parents": [], "value": value}))?;
    let head_id = previous_version["id"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mut args = step_args(head_with(&head_id, value));
    args["previous"] = json!({"value": content()});
    let result = plan(&args)?;
    assert_eq!(
        result["result"],
        json!({"status": "applied", "versionId": head_id})
    );
    assert_eq!(
        write_types(&result, "writes"),
        vec!["writeLocalVersion", "deleteDirtyNode"]
    );
    args["purged"] = json!(true);
    assert_eq!(plan(&args)?["result"]["reason"], json!("restore"));
    args["allowPurged"] = json!(true);
    let purged = plan(&args)?;
    assert_eq!(purged["decision"], json!("write"));
    Ok(())
}

#[test]
fn invalid_text_is_rejected_unless_title_is_unchanged() -> Test {
    let mut bad = content();
    bad["title"] = json!(3);
    let mut args = step_args(head_with(&vid('e'), bad));
    assert_eq!(plan(&args)?["result"]["reason"], json!("invalid-text"));
    let mut missing_answer = content();
    if let Some(obj) = missing_answer.as_object_mut() {
        obj.remove("answer");
    }
    args["head"] = head_with(&vid('e'), missing_answer);
    assert_eq!(plan(&args)?["result"]["reason"], json!("invalid-text"));

    let mut blank = content();
    blank["title"] = json!(" \u{3000}");
    args["head"] = head_with(&vid('e'), blank);
    args["current"] = json!({"kind": "material", "title": "旧标题", "hasChildren": false});
    assert_eq!(plan(&args)?["result"]["reason"], json!("invalid-text"));

    args["current"] = json!({"kind": "material", "title": " \u{3000}", "hasChildren": false});
    args["stored"] = json!({"kind": "material"});
    assert_eq!(plan(&args)?["decision"], json!("write"));
    Ok(())
}

#[test]
fn placement_pending_returns_result_without_placement() -> Test {
    let mut args = step_args(head_with(&vid('e'), content()));
    args["placement"]["path"] = json!([]);
    let result = plan(&args)?;
    assert_eq!(
        result["result"],
        json!({"status": "pending", "reason": "parent", "ids": ["f"]})
    );
    assert_eq!(result["placement"], Value::Null);

    args["placement"]["path"] = json!([{"id": "n1", "parentId": null, "kind": "material"}]);
    let cycle = plan(&args)?;
    assert_eq!(
        cycle["result"],
        json!({"status": "pending", "reason": "cycle", "ids": ["f"]})
    );

    args["placement"]["path"] = json!([{"id": "f", "parentId": null, "kind": "folder"}]);
    args["placement"]["transitionBlocked"] = json!(true);
    assert_eq!(plan(&args)?["result"]["reason"], json!("structure"));
    Ok(())
}

#[test]
fn source_dead_links_and_deferral_block_or_clear() -> Test {
    let mut value = content();
    value["sourceId"] = json!("src-1");
    let mut args = step_args(head_with(&vid('e'), value));
    args["source"] = json!({"exists": false, "dead": true});
    let write = plan(&args)?;
    assert_eq!(write["decision"], json!("write"));
    assert_eq!(write["effectiveSourceId"], Value::Null);
    assert_eq!(write["placement"], json!({"folderId": "f", "priority": 5}));

    args["source"] = json!({"exists": false, "dead": false});
    let blocked = plan(&args)?;
    assert_eq!(blocked["decision"], json!("result"));
    assert_eq!(
        blocked["result"],
        json!({"status": "pending", "reason": "source", "ids": ["src-1"]})
    );
    assert_eq!(
        blocked["placement"],
        json!({"folderId": "f", "priority": 5})
    );
    assert_eq!(blocked["deferredSource"], Value::Null);

    args["deferrableSources"] = json!(["src-1"]);
    args["attachments"] = json!(["a".repeat(64)]);
    let deferred = plan(&args)?;
    assert_eq!(deferred["result"]["reason"], json!("attachment"));
    assert_eq!(deferred["deferredSource"], json!("src-1"));

    args["attachments"] = json!([]);
    let deferred_write = plan(&args)?;
    assert_eq!(deferred_write["decision"], json!("write"));
    assert_eq!(deferred_write["deferredSource"], json!("src-1"));
    assert_eq!(deferred_write["effectiveSourceId"], json!("src-1"));
    Ok(())
}

#[test]
fn attachments_and_purged_restore_gate_writes() -> Test {
    let mut args = step_args(head_with(&vid('e'), content()));
    args["attachments"] = json!(["asset-1"]);
    let blocked = plan(&args)?;
    assert_eq!(
        blocked["result"],
        json!({"status": "pending", "reason": "attachment", "ids": ["asset-1"]})
    );
    assert_eq!(
        blocked["placement"],
        json!({"folderId": "f", "priority": 5})
    );

    args["attachments"] = json!([]);
    args["purged"] = json!(true);
    assert_eq!(
        plan(&args)?["result"],
        json!({"status": "pending", "reason": "restore"})
    );
    args["allowPurged"] = json!(true);
    let write = plan(&args)?;
    assert_eq!(write["decision"], json!("write"));
    assert_eq!(
        write["write"][0],
        json!({"type": "writeSyncedNode", "restore": false})
    );
    Ok(())
}

#[test]
fn write_plan_orders_node_transition_schedule_and_local_version() -> Test {
    let mut args = step_args(head_with(&vid('e'), content()));
    args["current"] = json!({"kind": "material", "title": "条目", "hasChildren": false});
    args["stored"] = json!({"kind": "material"});
    args["hasTransition"] = json!(true);
    args["contentChanged"] = json!(true);
    args["deletedSchedule"] = json!({"review": 0, "reading": 1});
    let plan_value = plan(&args)?;
    assert_eq!(plan_value["decision"], json!("write"));
    assert_eq!(
        plan_value["result"],
        json!({"status": "applied", "versionId": vid('e')})
    );
    assert_eq!(plan_value["readingPointSave"], json!(true));
    assert_eq!(
        write_types(&plan_value, "write"),
        vec!["writeSyncedNode", "kindTransition", "movePoints"]
    );
    assert_eq!(
        write_types(&plan_value, "tail"),
        vec![
            "setReviewEnabled",
            "setReadingEnabled",
            "writeLocalVersion",
            "deleteDirtyNode"
        ]
    );
    assert_eq!(plan_value["tail"][0]["enabled"], json!(0));
    assert_eq!(plan_value["tail"][1]["enabled"], json!(1));

    args["hasTransition"] = json!(false);
    args["current"]["kind"] = json!("folder");
    args["deletedSchedule"] = Value::Null;
    let plain = plan(&args)?;
    assert_eq!(plain["readingPointSave"], json!(false));
    assert_eq!(
        write_types(&plain, "write"),
        vec!["writeSyncedNode", "movePoints"]
    );
    assert_eq!(
        write_types(&plain, "tail"),
        vec!["applyAdjustment", "writeLocalVersion", "deleteDirtyNode"]
    );
    Ok(())
}

#[test]
fn restoring_skips_adjustment_and_restores_node_and_schedule() -> Test {
    let mut args = step_args(head_with(&vid('e'), content()));
    args["stored"] = json!({"kind": "material"});
    args["deletedSchedule"] = json!({"review": 1, "reading": 0});
    let plan_value = plan(&args)?;
    assert_eq!(
        plan_value["write"][0],
        json!({"type": "writeSyncedNode", "restore": true})
    );
    assert_eq!(
        write_types(&plan_value, "tail"),
        vec![
            "setReviewEnabled",
            "setReadingEnabled",
            "writeLocalVersion",
            "deleteDirtyNode"
        ]
    );
    Ok(())
}

#[path = "mobile_content_apply_step_todo_tests.rs"]
mod todo;

#[test]
fn apply_step_dispatches_through_store_plan_entry() -> Test {
    let args = step_args(head_with(&vid('e'), content()));
    let dispatched = crate::plan_store_plan_op("planContentApplyStep", &args, fake_hash)
        .ok_or("未分发 planContentApplyStep")??;
    assert_eq!(dispatched["decision"], json!("write"));
    assert_eq!(
        dispatched["placement"],
        json!({"folderId": "f", "priority": 5})
    );
    Ok(())
}
