//! 内容冲突裁决纯计划单测：choose 校验与多档记录、discard 判定、结构冲突分支与版本编号。
use super::*;
use crate::mobile_conflict_decision_read::js_json_value;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

type Test = Result<(), Box<dyn std::error::Error>>;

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

fn content(title: &str) -> Value {
    json!({
        "kind": "material",
        "parentId": "f",
        "sourceId": null,
        "title": title,
        "content": "正文",
        "answer": "",
        "anchor": null,
        "position": 1,
        "priority": 5,
    })
}

fn version(id: &str, parents: &[&str], value: Value) -> Value {
    json!({"id": id, "nodeId": "n1", "parents": parents, "value": value})
}

fn choose_args(heads: Vec<Value>, expected: Vec<&str>, choice: &str) -> Value {
    json!({
        "nodeId": "n1",
        "expectedHeads": expected,
        "choice": choice,
        "heads": heads,
        "missing": [],
        "deviceName": "平板",
        "indexId": "idx",
        "seq": 5,
    })
}

#[test]
fn choose_validates_heads_and_selection() -> Test {
    let deletion = version("del", &["a"], Value::Null);
    let edit = version("edit", &["b"], content("改"));
    let heads = || vec![deletion.clone(), edit.clone()];

    let mismatch = plan_content_choose(
        &choose_args(heads(), vec!["del", "other"], "edit"),
        fake_hash,
    )?;
    assert_eq!(mismatch, error_plan(HEADS_CHANGED));

    let mut missing = choose_args(heads(), vec!["del", "edit"], "edit");
    missing["missing"] = json!(["m1"]);
    assert_eq!(
        plan_content_choose(&missing, fake_hash)?,
        error_plan(HEADS_CHANGED)
    );

    let single = plan_content_choose(
        &choose_args(vec![edit.clone()], vec!["edit"], "edit"),
        fake_hash,
    )?;
    assert_eq!(single, error_plan(HEADS_CHANGED));

    let duplicate =
        plan_content_choose(&choose_args(heads(), vec!["del", "del"], "edit"), fake_hash)?;
    assert_eq!(duplicate, error_plan(HEADS_CHANGED));

    let unknown =
        plan_content_choose(&choose_args(heads(), vec!["del", "edit"], "zzz"), fake_hash)?;
    assert_eq!(unknown, error_plan(SELECTION_INVALID));
    Ok(())
}

#[test]
fn choose_merges_sorted_parents_and_records_edit_choice() -> Test {
    let deletion = version("del", &["a"], Value::Null);
    let mut edited = content("改");
    edited["todoStart"] = json!({"due": 100, "origin": {"read": 1}, "checksum": "sum"});
    let edit = version("edit", &["b"], edited);
    let plan = plan_content_choose(
        &choose_args(
            vec![edit.clone(), deletion.clone()],
            vec!["edit", "del"],
            "edit",
        ),
        fake_hash,
    )?;
    assert_eq!(plan["decision"], "ok");
    let merged = &plan["version"];
    assert_eq!(merged["parents"], json!(["del", "edit"]));
    assert_eq!(merged["originDeviceName"], "平板");
    let merged_id = merged["id"].as_str().unwrap_or_default();
    assert_eq!(
        plan["editChoice"],
        json!({
            "nodeId": "n1",
            "deletionId": "del",
            "editId": "edit",
            "selectedId": "edit",
            "headId": merged_id,
            "start": "sum",
            "seq": 5,
            "indexId": "idx",
        })
    );
    Ok(())
}

#[test]
fn choose_skips_same_parent_plain_edit_and_invalid_receipt() -> Test {
    let deletion = version("del", &["same"], Value::Null);
    let edit = version("edit", &["same"], content("改"));
    let plain = plan_content_choose(
        &choose_args(
            vec![deletion.clone(), edit.clone()],
            vec!["del", "edit"],
            "edit",
        ),
        fake_hash,
    )?;
    assert_eq!(plain["decision"], "ok");
    assert_eq!(plain["editChoice"], Value::Null);

    let mut marked = content("改");
    marked["content"] = json!("改 [[ASSET:0123]]");
    let image_edit = version("edit", &["same"], marked);
    let marked_plan = plan_content_choose(
        &choose_args(
            vec![deletion.clone(), image_edit],
            vec!["del", "edit"],
            "edit",
        ),
        fake_hash,
    )?;
    assert!(marked_plan["editChoice"].is_object());

    let mut no_index = choose_args(vec![deletion.clone(), edit], vec!["del", "edit"], "edit");
    no_index["indexId"] = Value::Null;
    let skipped = plan_content_choose(&no_index, fake_hash)?;
    assert_eq!(skipped["editChoice"], Value::Null);

    let mut bad_seq = choose_args(
        vec![deletion, version("edit", &["b"], content("改"))],
        vec!["del", "edit"],
        "edit",
    );
    bad_seq["seq"] = json!("5");
    let skipped_seq = plan_content_choose(&bad_seq, fake_hash)?;
    assert_eq!(skipped_seq["editChoice"], Value::Null);

    let mut no_name = choose_args(
        vec![
            version("del", &["a"], Value::Null),
            version("edit", &["b"], content("改")),
        ],
        vec!["del", "edit"],
        "edit",
    );
    no_name["deviceName"] = Value::Null;
    let unnamed = plan_content_choose(&no_name, fake_hash)?;
    assert!(unnamed["version"].get("originDeviceName").is_none());
    Ok(())
}

fn discard_args(heads: Vec<Value>, expected: Value) -> Value {
    json!({
        "nodeId": "n1",
        "expectedHeads": expected,
        "heads": heads,
        "missing": [],
        "current": {"hasChildren": false},
        "now": 1800000000000_i64,
    })
}

#[test]
fn discard_validates_expected_heads_before_other_results() -> Test {
    let heads = vec![
        version("a", &[], content("甲")),
        version("b", &[], content("乙")),
    ];
    let changed = plan_content_discard(&discard_args(heads.clone(), json!(["a"])), fake_hash)?;
    assert_eq!(changed, error_plan(HEADS_CHANGED));

    let mut missing = discard_args(heads.clone(), json!(["a", "b"]));
    missing["missing"] = json!(["m"]);
    assert_eq!(
        plan_content_discard(&missing, fake_hash)?,
        error_plan(HEADS_CHANGED)
    );

    let empty_expected = plan_content_discard(&discard_args(heads, json!([])), fake_hash)?;
    assert_eq!(empty_expected, error_plan(HEADS_CHANGED));
    Ok(())
}

#[test]
fn discard_returns_pending_empty_children_or_tombstone() -> Test {
    let history = plan_content_discard(
        &json!({
            "nodeId": "n1",
            "expectedHeads": null,
            "heads": [],
            "missing": ["m1"],
            "current": null,
            "now": 1,
        }),
        fake_hash,
    )?;
    assert_eq!(
        history,
        json!({"decision": "result", "result": {"status": "pending", "reason": "history", "ids": ["m1"]}})
    );

    let empty = plan_content_discard(&discard_args(vec![], Value::Null), fake_hash)?;
    assert_eq!(
        empty,
        json!({"decision": "result", "result": {"status": "empty"}})
    );

    let children = plan_content_discard(
        &json!({
            "nodeId": "n1",
            "expectedHeads": null,
            "heads": [version("a", &[], content("甲"))],
            "missing": [],
            "current": {"hasChildren": true},
            "now": 1,
        }),
        fake_hash,
    )?;
    assert_eq!(
        children,
        json!({"decision": "result", "result": {"status": "pending", "reason": "children", "ids": []}})
    );

    let unfiled = plan_content_discard(
        &json!({
            "nodeId": "folder:unfiled",
            "expectedHeads": null,
            "heads": [version("a", &[], content("甲"))],
            "missing": [],
            "current": {"hasChildren": false},
            "now": 1,
        }),
        fake_hash,
    )?;
    assert_eq!(
        unfiled,
        json!({"decision": "result", "result": {"status": "pending", "reason": "children", "ids": []}})
    );

    let heads = vec![
        version("b", &[], content("乙")),
        version("a", &[], content("甲")),
    ];
    let ambiguous = plan_content_discard(&discard_args(heads, Value::Null), fake_hash)?;
    assert_eq!(ambiguous, error_plan(HEADS_CHANGED));

    let single = vec![version("b", &[], content("乙"))];
    let apply = plan_content_discard(&discard_args(single, Value::Null), fake_hash)?;
    assert_eq!(apply["decision"], "apply");
    let expected = fake_hash(&json!({
        "nodeId": "n1",
        "parents": ["b"],
        "value": null,
        "createdAt": 1800000000000_i64,
    }))?;
    assert_eq!(apply["version"], expected);
    Ok(())
}

fn resolve_args(conflict: Value, choice: &str) -> Value {
    json!({
        "nodeId": "n1",
        "headId": "head",
        "childIds": [],
        "choice": choice,
        "conflict": conflict,
        "headValue": content("远端"),
        "localValue": null,
    })
}

#[test]
fn structure_resolve_handles_restore_branches() -> Test {
    let missing_conflict =
        plan_content_structure_resolve(&resolve_args(Value::Null, "local"), fake_hash)?;
    assert_eq!(missing_conflict, error_plan(STRUCTURE_CHANGED));

    let conflict = json!({"reason": "restore", "ids": [], "canKeepLocal": false, "title": "标题"});
    let keep =
        plan_content_structure_resolve(&resolve_args(conflict.clone(), "keep-deleted"), fake_hash)?;
    assert_eq!(keep["decision"], "restore-keep-deleted");
    assert_eq!(keep["archive"], "after-insert");
    assert_eq!(keep["title"], "标题");
    assert_eq!(keep["removal"], Value::Null);
    assert_eq!(keep["version"]["value"], Value::Null);
    assert_eq!(keep["version"]["parents"], json!(["head"]));

    let recreate =
        plan_content_structure_resolve(&resolve_args(conflict.clone(), "recreate"), fake_hash)?;
    assert_eq!(recreate["decision"], "restore-recreate");
    assert_eq!(recreate["archive"], "none");
    assert_eq!(recreate["version"]["value"], content("远端"));

    let invalid_choice =
        plan_content_structure_resolve(&resolve_args(conflict.clone(), "local"), fake_hash)?;
    assert_eq!(invalid_choice, error_plan(CHOICE_INVALID));

    let mut with_children = resolve_args(conflict, "recreate");
    with_children["childIds"] = json!(["c1"]);
    assert_eq!(
        plan_content_structure_resolve(&with_children, fake_hash)?,
        error_plan(CHOICE_INVALID)
    );
    Ok(())
}

#[test]
fn structure_resolve_handles_local_and_remove_branches() -> Test {
    let conflict =
        json!({"reason": "children", "ids": ["c1", "c2"], "canKeepLocal": true, "title": "父"});

    let no_local =
        plan_content_structure_resolve(&resolve_args(conflict.clone(), "local"), fake_hash)?;
    assert_eq!(no_local, error_plan(STRUCTURE_CHANGED));

    let mut local = resolve_args(conflict.clone(), "local");
    local["localValue"] = content("本机");
    let local_plan = plan_content_structure_resolve(&local, fake_hash)?;
    assert_eq!(local_plan["decision"], "local");
    assert_eq!(local_plan["archive"], "none");
    assert_eq!(local_plan["version"]["value"], content("本机"));
    assert_eq!(local_plan["removal"], Value::Null);

    let mut locked = resolve_args(conflict.clone(), "incoming");
    locked["conflict"]["canKeepLocal"] = json!(false);
    assert_eq!(
        plan_content_structure_resolve(&locked, fake_hash)?,
        error_plan(CHOICE_INVALID)
    );

    let wrong_choice =
        plan_content_structure_resolve(&resolve_args(conflict.clone(), "keep-deleted"), fake_hash)?;
    assert_eq!(wrong_choice, error_plan(CHOICE_INVALID));

    let mut partial = resolve_args(conflict.clone(), "incoming");
    partial["childIds"] = json!(["c1"]);
    assert_eq!(
        plan_content_structure_resolve(&partial, fake_hash)?,
        error_plan(STRUCTURE_CHANGED)
    );

    let mut duplicate = resolve_args(conflict.clone(), "incoming");
    duplicate["childIds"] = json!(["c1", "c1"]);
    assert_eq!(
        plan_content_structure_resolve(&duplicate, fake_hash)?,
        error_plan(STRUCTURE_CHANGED)
    );

    let mut wrong_reason = resolve_args(conflict.clone(), "delete-subtree");
    wrong_reason["conflict"]["reason"] = json!("status");
    assert_eq!(
        plan_content_structure_resolve(&wrong_reason, fake_hash)?,
        error_plan(STRUCTURE_CHANGED)
    );

    let mut remove = resolve_args(conflict, "incoming");
    remove["childIds"] = json!(["c2", "c1"]);
    let remove_plan = plan_content_structure_resolve(&remove, fake_hash)?;
    assert_eq!(remove_plan["decision"], "remove");
    assert_eq!(remove_plan["archive"], "before-insert");
    assert_eq!(remove_plan["removal"], "incoming");
    assert_eq!(remove_plan["title"], "父");
    assert_eq!(remove_plan["version"]["value"], Value::Null);
    Ok(())
}

#[test]
fn choice_ops_dispatch_through_store_plan_entry() -> Test {
    let choose = crate::plan_store_plan_op(
        "planContentChoose",
        &json!({"nodeId": "n1", "expectedHeads": [], "choice": "", "heads": [], "missing": []}),
        fake_hash,
    )
    .ok_or("未分发 planContentChoose")??;
    assert_eq!(choose, error_plan(HEADS_CHANGED));
    let discard = crate::plan_store_plan_op(
        "planContentDiscard",
        &json!({"nodeId": "n1", "expectedHeads": null, "heads": [], "missing": []}),
        fake_hash,
    )
    .ok_or("未分发 planContentDiscard")??;
    assert_eq!(
        discard,
        json!({"decision": "result", "result": {"status": "empty"}})
    );
    let resolve = crate::plan_store_plan_op(
        "planContentStructureResolve",
        &json!({"nodeId": "n1", "conflict": null}),
        fake_hash,
    )
    .ok_or("未分发 planContentStructureResolve")??;
    assert_eq!(resolve, error_plan(STRUCTURE_CHANGED));
    Ok(())
}
