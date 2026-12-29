//! 内容应用步骤守卫单测：缺失来源死链判定与正文变更判定在步骤计划内完成。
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

fn value_with_source() -> Value {
    json!({
        "kind": "material",
        "parentId": "f",
        "sourceId": "src",
        "title": "条目",
        "content": "新正文",
        "answer": "",
        "anchor": null,
        "position": 1,
        "priority": 5,
    })
}

fn step_args(value: Value, source: Value, current: Value) -> Value {
    json!({
        "nodeId": "n1",
        "head": {"id": "head", "nodeId": "n1", "parents": [], "value": value},
        "allowPurged": false,
        "current": current,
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
        "source": source,
        "attachments": [],
        "deletedSchedule": null,
        "todoStart": null,
    })
}

fn dead_source_plan(source: Value) -> KnResult<Value> {
    plan_content_apply_step(
        &step_args(value_with_source(), source, Value::Null),
        fake_hash,
    )
}

#[test]
fn source_deadness_uses_missing_heads_and_purged() -> Test {
    let tombstone = json!([{"id": "v", "nodeId": "src", "parents": [], "value": null}]);
    let live = json!([{"id": "v", "nodeId": "src", "parents": [], "value": {"kind": "material"}}]);

    let dead_tombstone = dead_source_plan(json!({
        "exists": false, "missing": [], "heads": tombstone, "purged": false,
    }))?;
    assert_eq!(dead_tombstone["decision"], "write");
    assert_eq!(dead_tombstone["effectiveSourceId"], Value::Null);

    let dead_purged = dead_source_plan(json!({
        "exists": false, "missing": [], "heads": [], "purged": true,
    }))?;
    assert_eq!(dead_purged["decision"], "write");
    assert_eq!(dead_purged["effectiveSourceId"], Value::Null);

    let missing_parent = dead_source_plan(json!({
        "exists": false, "missing": ["m"], "heads": tombstone, "purged": true,
    }))?;
    assert_eq!(
        missing_parent["result"],
        json!({"status": "pending", "reason": "source", "ids": ["src"]})
    );

    let live_head = dead_source_plan(json!({
        "exists": false, "missing": [], "heads": live, "purged": true,
    }))?;
    assert_eq!(
        live_head["result"],
        json!({"status": "pending", "reason": "source", "ids": ["src"]})
    );

    let not_purged = dead_source_plan(json!({
        "exists": false, "missing": [], "heads": [], "purged": false,
    }))?;
    assert_eq!(
        not_purged["result"],
        json!({"status": "pending", "reason": "source", "ids": ["src"]})
    );

    let legacy_dead = dead_source_plan(json!({"exists": false, "dead": true}))?;
    assert_eq!(legacy_dead["decision"], "write");
    assert_eq!(legacy_dead["effectiveSourceId"], Value::Null);
    Ok(())
}

#[test]
fn content_changed_is_derived_from_current_text_when_omitted() -> Test {
    let current = json!({
        "kind": "topic", "title": "条目", "hasChildren": false,
        "content": "旧正文", "answer": "",
    });
    let mut args = step_args(
        value_with_source(),
        json!({"exists": true}),
        current.clone(),
    );
    args["hasTransition"] = json!(true);
    let changed = plan_content_apply_step(&args, fake_hash)?;
    assert_eq!(changed["decision"], "write");
    assert_eq!(changed["readingPointSave"], true);

    let same = json!({
        "kind": "topic", "title": "条目", "hasChildren": false,
        "content": "新正文", "answer": "",
    });
    let mut unchanged = step_args(value_with_source(), json!({"exists": true}), same);
    unchanged["hasTransition"] = json!(true);
    let kept = plan_content_apply_step(&unchanged, fake_hash)?;
    assert_eq!(kept["decision"], "write");
    assert_eq!(kept["readingPointSave"], false);
    Ok(())
}
