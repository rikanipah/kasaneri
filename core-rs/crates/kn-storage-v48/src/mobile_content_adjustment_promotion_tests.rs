//! 结构删除提升纯计划单测：记录校验、目标裁决、删除移位判定与回执确认核对。
use super::*;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::KnError;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn fake_hash(args: &Value) -> KnResult<Value> {
    let node = args
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput("缺少节点".into()))?;
    let parents = args.get("parents").cloned().unwrap_or_else(|| json!([]));
    let value = args.get("value").cloned().unwrap_or(Value::Null);
    let payload = format!(
        "v1|{node}|{}|{}",
        js_json_value(&parents),
        js_json_value(&value)
    );
    Ok(json!({
        "id": sha256_hex(&payload),
        "nodeId": node,
        "parents": parents,
        "value": value,
    }))
}

fn op(name: &str, args: &Value) -> KnResult<Value> {
    crate::plan_store_plan_op(name, args, fake_hash)
        .unwrap_or_else(|| Err(KnError::InvalidInput("未分发".into())))
}

#[test]
fn record_requires_unique_nonempty_ids_and_destinations() -> Test {
    let record = json!({"ids": ["c1", "c2"], "destinations": {"c1": "d", "c2": null}});
    let out = op("planContentPromotionRecord", &json!({"saved": record}))?;
    assert_eq!(out["record"], record);
    let empty_dest = json!({"ids": ["c1"], "destinations": {}});
    assert_eq!(
        op("planContentPromotionRecord", &json!({"saved": empty_dest}))?["record"],
        empty_dest
    );
    for bad in [
        Value::Null,
        json!({"ids": [], "destinations": {}}),
        json!({"ids": "c1", "destinations": {}}),
        json!({"ids": ["c1", "c1"], "destinations": {}}),
        json!({"ids": ["c1"]}),
        json!({"ids": ["c1"], "destinations": Value::Null}),
        json!({"ids": ["c1"], "destinations": ""}),
        json!({"ids": ["c1"], "destinations": false}),
        json!({"ids": ["c1"], "destinations": 0}),
    ] {
        let out = op("planContentPromotionRecord", &json!({"saved": bad}))?;
        assert_eq!(out["record"], Value::Null);
    }
    Ok(())
}

#[test]
fn target_maps_choice_to_removal_mode() -> Test {
    let mode = |choice: Value| -> String {
        op("planContentPromotionTarget", &json!({"choice": choice}))
            .ok()
            .and_then(|out| out["mode"].as_str().map(str::to_owned))
            .unwrap_or_default()
    };
    assert_eq!(mode(json!("delete-subtree")), "branch");
    assert_eq!(mode(json!("incoming")), "children");
    assert_eq!(mode(Value::Null), "children");
    Ok(())
}

fn remove_args() -> Value {
    json!({
        "nodeId": "p",
        "deletion": {"id": vid('d'), "nodeId": "p", "parents": [vid('e')], "value": Value::Null},
        "ids": ["c1", "c2"],
        "removedChildren": 2,
        "saved": {
            "parentId": "old",
            "ids": ["c2", "c1"],
            "destinations": {"c1": "dest", "c2": "dest"},
        },
        "before": [
            {"id": "c1", "version": {"id": vid('1'), "value": {"parentId": "p"}}},
            {"id": "c2", "version": {"id": vid('2'), "value": {"parentId": "p"}}},
        ],
        "after": [
            {"id": "c1", "version": {"id": vid('3'), "parents": [vid('1')], "value": {"parentId": "dest"}}},
            {"id": "c2", "version": {"id": vid('4'), "parents": [vid('2')], "value": {"parentId": "dest"}}},
        ],
    })
}

#[test]
fn remove_plans_sorted_moved_children_and_sync_choice() -> Test {
    let out = op("planContentPromotionRemove", &remove_args())?;
    let choice = &out["syncChoice"];
    let head = fake_hash(&json!({"nodeId": "p", "parents": [vid('d')], "value": null}))?;
    assert_eq!(choice["nodeId"], json!("p"));
    assert_eq!(choice["deletionId"], json!(vid('d')));
    assert_eq!(choice["headId"], head["id"]);
    assert_eq!(
        choice["moved"],
        json!([
            {"nodeId": "c1", "before": vid('1'), "after": vid('3')},
            {"nodeId": "c2", "before": vid('2'), "after": vid('4')},
        ])
    );

    let reject = |args: Value| -> Test {
        let out = op("planContentPromotionRemove", &args)?;
        assert_eq!(out["syncChoice"], Value::Null);
        Ok(())
    };
    let mut args = remove_args();
    args["removedChildren"] = json!(1);
    reject(args)?;
    let mut args = remove_args();
    args["saved"] = Value::Null;
    reject(args)?;
    let mut args = remove_args();
    args["ids"] = json!(["c1"]);
    reject(args)?;
    let mut args = remove_args();
    args["deletion"]["value"] = json!({"kind": "topic"});
    reject(args)?;
    let mut args = remove_args();
    args["deletion"]["parents"] = json!([vid('e'), vid('f')]);
    reject(args)?;
    let mut args = remove_args();
    args["before"][0]["version"]["value"] = Value::Null;
    reject(args)?;
    let mut args = remove_args();
    args["before"][0]["version"]["value"]["parentId"] = json!("other");
    reject(args)?;
    let mut args = remove_args();
    args["after"][0]["version"]["value"] = Value::Null;
    reject(args)?;
    let mut args = remove_args();
    args["after"][0]["version"]["value"]["parentId"] = json!("other");
    reject(args)?;
    let mut args = remove_args();
    args["after"][0]["version"]["value"]["parentId"] = json!("p");
    reject(args)?;
    let mut args = remove_args();
    args["after"][0]["version"]["parents"] = json!([vid('1'), vid('2')]);
    reject(args)?;
    let mut args = remove_args();
    args["after"][0]["version"]["parents"] = json!([vid('2')]);
    reject(args)?;
    Ok(())
}

fn saved_with_choice() -> Value {
    json!({
        "ids": ["c1", "c2"],
        "destinations": {"c1": "dest", "c2": "dest"},
        "syncChoice": {
            "nodeId": "p",
            "deletionId": vid('d'),
            "headId": vid('h'),
            "moved": [
                {"nodeId": "c1", "before": vid('1'), "after": vid('3')},
                {"nodeId": "c2", "before": vid('2'), "after": vid('4')},
            ],
        },
    })
}

fn confirm_plan_args() -> Value {
    json!({
        "nodeId": "p",
        "deletion": {"id": vid('d')},
        "head": {"id": vid('h')},
        "local": {"version_id": vid('h'), "applied_version_id": vid('h')},
        "saved": saved_with_choice(),
    })
}

#[test]
fn confirm_plan_requires_complete_matching_proof() -> Test {
    let out = op("planContentPromotionConfirmPlan", &confirm_plan_args())?;
    assert_eq!(out["ok"], json!(true));
    assert_eq!(
        out["entries"],
        json!([
            {"nodeId": "c1", "before": vid('1'), "after": vid('3')},
            {"nodeId": "c2", "before": vid('2'), "after": vid('4')},
        ])
    );
    let reject = |args: Value| -> Test {
        let out = op("planContentPromotionConfirmPlan", &args)?;
        assert_eq!(out, json!({"ok": false}));
        Ok(())
    };
    let mut args = confirm_plan_args();
    args["local"]["applied_version_id"] = Value::Null;
    reject(args)?;
    let mut args = confirm_plan_args();
    args["local"] = Value::Null;
    reject(args)?;
    let mut args = confirm_plan_args();
    args["saved"]["syncChoice"] = Value::Null;
    reject(args)?;
    let mut args = confirm_plan_args();
    let moved = args["saved"]["syncChoice"]["moved"].clone();
    let first = moved
        .as_array()
        .and_then(|items| items.first())
        .cloned()
        .unwrap_or(Value::Null);
    args["saved"]["syncChoice"]["moved"] = json!([first]);
    reject(args)?;
    let mut args = confirm_plan_args();
    args["saved"]["syncChoice"]["moved"] = json!([first, first]);
    reject(args)?;
    let mut args = confirm_plan_args();
    args["saved"]["syncChoice"]["nodeId"] = json!("other");
    reject(args)?;
    let mut args = confirm_plan_args();
    args["saved"]["syncChoice"]["deletionId"] = json!(vid('x'));
    reject(args)?;
    let mut args = confirm_plan_args();
    args["saved"]["syncChoice"]["headId"] = json!(vid('x'));
    reject(args)?;
    let mut args = confirm_plan_args();
    args["saved"]["syncChoice"]["moved"][0]["before"] = json!("非法版本号");
    reject(args)?;
    Ok(())
}

fn check_args() -> Value {
    json!({
        "nodeId": "p",
        "saved": saved_with_choice(),
        "entries": [
            {
                "nodeId": "c1",
                "before": vid('1'),
                "after": vid('3'),
                "dirty": false,
                "localChild": {"version_id": vid('3'), "applied_version_id": vid('3')},
                "child": {"parentId": "dest"},
                "inspect": {
                    "missing": [],
                    "heads": [{"id": vid('3'), "parents": [vid('1')], "value": {"parentId": "dest"}}],
                },
                "prior": {"nodeId": "c1", "value": {"parentId": "p"}},
            },
            {
                "nodeId": "c2",
                "before": vid('2'),
                "after": vid('4'),
                "dirty": false,
                "localChild": {"version_id": vid('4'), "applied_version_id": vid('4')},
                "child": {"parentId": "dest"},
                "inspect": {
                    "missing": [],
                    "heads": [{"id": vid('4'), "parents": [vid('2')], "value": {"parentId": "dest"}}],
                },
                "prior": {"nodeId": "c2", "value": {"parentId": "p"}},
            },
        ],
    })
}

#[test]
fn confirm_check_validates_each_child_facts() -> Test {
    let out = op("planContentPromotionConfirmCheck", &check_args())?;
    assert_eq!(
        out["moved"],
        json!([
            {"nodeId": "c1", "before": vid('1'), "after": vid('3')},
            {"nodeId": "c2", "before": vid('2'), "after": vid('4')},
        ])
    );
    let reject = |args: Value| -> Test {
        let out = op("planContentPromotionConfirmCheck", &args)?;
        assert_eq!(out, json!({"moved": Value::Null}));
        Ok(())
    };
    let mut args = check_args();
    args["entries"][0]["dirty"] = json!(true);
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["localChild"]["version_id"] = json!(vid('x'));
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["localChild"] = Value::Null;
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["child"] = Value::Null;
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["child"]["parentId"] = json!("p");
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["child"]["parentId"] = json!("other");
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["inspect"]["missing"] = json!([vid('9')]);
    reject(args)?;
    let mut args = check_args();
    let head = args["entries"][0]["inspect"]["heads"][0].clone();
    args["entries"][0]["inspect"]["heads"] = json!([head.clone(), head]);
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["inspect"]["heads"][0]["id"] = json!(vid('x'));
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["inspect"]["heads"][0]["value"] = Value::Null;
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["inspect"]["heads"][0]["value"]["parentId"] = json!("other");
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["inspect"]["heads"][0]["parents"] = json!([vid('1'), vid('2')]);
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["inspect"]["heads"][0]["parents"] = json!([vid('2')]);
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["prior"]["nodeId"] = json!("c2");
    reject(args)?;
    let mut args = check_args();
    args["entries"][0]["prior"]["value"]["parentId"] = json!("other");
    reject(args)?;
    Ok(())
}
