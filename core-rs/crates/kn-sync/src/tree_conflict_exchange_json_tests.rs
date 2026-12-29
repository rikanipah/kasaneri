//! 整树交换 JSON 适配层单元测试：输入校验、输出字段、分区归类与安全整数边界。
use super::tree_conflict_exchange_json;
use kn_kernel::KnError;
use serde_json::{json, Value};

fn op(name: &str, args: Value) -> Value {
    tree_conflict_exchange_json(name, &args)
        .ok()
        .unwrap_or_else(|| unreachable!())
}

fn invalid(res: kn_kernel::KnResult<Value>) -> String {
    match res {
        Err(KnError::InvalidInput(message)) => message,
        other => format!("非预期结果：{other:?}"),
    }
}

fn node(id: &str, parent: Option<&str>, order: i64) -> Value {
    json!({"id": id, "parent": parent, "order": order, "deleted": false})
}

fn card(id: &str, parent: Option<&str>, order: i64, container: Option<&str>) -> Value {
    json!({"id": id, "parent": parent, "order": order, "deleted": false,
        "container": container, "isContainer": false, "kind": "topic", "title": id})
}

fn folder(id: &str, parent: Option<&str>, order: i64) -> Value {
    json!({"id": id, "parent": parent, "order": order, "deleted": false,
        "container": null, "isContainer": true, "kind": "folder", "title": id})
}

#[test]
fn exchange_json_outputs_versions_actions_and_conflicts() {
    let ab = vec![node("A", None, 0), node("B", None, 1)];
    let local = json!({
        "todo": [node("A", None, 0), node("B", None, 1), node("C", None, 2)],
        "system": [node("B", None, 0), node("A", None, 1)],
        "memory": [node("A", None, 0), node("B", None, 1)],
    });
    let remote = json!({
        "todo": ab.clone(),
        "system": [node("A", None, 0), node("B", None, 1), node("C", None, 2)],
        "memory": ab.clone(),
    });
    let out = op(
        "planTreeExchange",
        json!({"base": {"todo": ab, "system": ab, "memory": ab}, "local": local, "remote": remote}),
    );
    let empty = Vec::new();
    let parts = out["partitions"].as_array().unwrap_or(&empty);
    assert_eq!(parts.len(), 3);
    assert_eq!(parts[0]["partition"], "todo");
    assert_eq!(parts[0]["status"], "adoptLocal");
    assert_eq!(parts[0]["exchange"], "keepLocal");
    assert_eq!(parts[0]["merged"].as_array().map(Vec::len), Some(3));
    assert!(parts[0]["mergedVersion"]
        .as_str()
        .is_some_and(|s| s.len() == 64));
    assert_eq!(parts[1]["status"], "conflict");
    assert_eq!(parts[1]["exchange"], "conflict");
    assert!(parts[1]["merged"].is_null());
    assert!(!parts[1]["diffMarks"]
        .as_array()
        .unwrap_or(&Vec::new())
        .is_empty());
    assert_eq!(parts[2]["status"], "unchanged");
    assert_eq!(out["conflicts"], json!(["system"]));
    // 缺省 base 视为空树，缺省分区视为空数组。
    let out = op(
        "planTreeExchange",
        json!({"local": {"todo": [node("A", None, 0)]}, "remote": {}}),
    );
    assert_eq!(out["partitions"][0]["status"], "adoptLocal");
    assert_eq!(out["partitions"][1]["status"], "unchanged");
}

#[test]
fn exchange_json_rejects_invalid_shapes_and_bounds() {
    assert!(invalid(tree_conflict_exchange_json("planTreeExchange", &json!([]))).contains("入参"));
    assert!(invalid(tree_conflict_exchange_json(
        "planTreeExchange",
        &json!({"local": []})
    ))
    .contains("local"));
    assert!(invalid(tree_conflict_exchange_json(
        "planTreeExchange",
        &json!({"local": {"other": []}, "remote": {}})
    ))
    .contains("未知字段"));
    assert!(invalid(tree_conflict_exchange_json(
        "planTreeExchange",
        &json!({"local": {"todo": [{"id": "A", "order": 9007199254740992_i64}]}, "remote": {}})
    ))
    .contains("local.todo[0].order"));
    assert!(invalid(tree_conflict_exchange_json(
        "treeVersionId",
        &json!({"partition": "review", "nodes": []})
    ))
    .contains("partition"));
}

#[test]
fn version_id_json_is_stable_and_input_order_independent() {
    let a = op(
        "treeVersionId",
        json!({"partition": "todo", "nodes": [node("A", None, 0), node("B", None, 1)]}),
    );
    let b = op(
        "treeVersionId",
        json!({"partition": "todo", "nodes": [node("B", None, 1), node("A", None, 0)]}),
    );
    assert_eq!(a, b);
    assert!(a.as_str().is_some_and(|s| s.len() == 64));
}

#[test]
fn selection_json_outputs_write_sequence() {
    let out = op(
        "planTreeSelection",
        json!({
            "partition": "todo",
            "current": [folder("F", None, 0), card("A", Some("F"), 0, Some("F"))],
            "selected": [
                folder("F", None, 0),
                folder("G", Some("F"), 0),
                card("A", Some("G"), 0, Some("F")),
                card("B", Some("G"), 1, Some("F")),
            ],
        }),
    );
    assert_eq!(out["ok"], true);
    assert_eq!(out["changed"], true);
    let empty = Vec::new();
    let writes = out["writes"].as_array().unwrap_or(&empty);
    assert_eq!(writes.len(), 3);
    assert_eq!(writes[0]["type"], "container");
    assert_eq!(writes[0]["id"], "G");
    assert_eq!(writes[1]["type"], "restoreCard");
    assert_eq!(writes[1]["id"], "B");
    assert_eq!(writes[2]["type"], "placeCard");
    assert_eq!(writes[2]["id"], "A");
    let removed = op(
        "planTreeSelection",
        json!({
            "partition": "memory",
            "current": [folder("D", None, 0), card("A", Some("D"), 0, Some("D"))],
            "selected": [folder("D", None, 0)],
        }),
    );
    assert_eq!(removed["writes"][0]["type"], "removeCard");
    assert_eq!(removed["deletedCards"], json!([]));
    assert_eq!(removed["removedCards"], json!(["A"]));
    let bad = op(
        "planTreeSelection",
        json!({"partition": "todo", "current": [], "selected": [{"id": "A", "parent": "ghost"}]}),
    );
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["writes"], json!([]));
}

#[test]
fn delete_linkage_json_rejudges_partitions_and_cancels_conflicts() {
    let out = op(
        "planTreeDeleteLinkage",
        json!({
            "deletedCards": ["C"],
            "partitions": [{
                "partition": "system",
                "base": [node("P", None, 0)],
                "local": [{"id": "P", "parent": null, "order": 0, "deleted": true}],
                "remote": [node("P", None, 0), node("C", Some("P"), 0)],
            }],
            "conflicts": [
                {"kind": "content", "nodeId": "C"},
                {"kind": "schedule", "nodeId": "C"},
                {"kind": "content", "nodeId": "P"},
            ],
        }),
    );
    assert_eq!(out["partitions"][0]["beforeStatus"], "conflict");
    assert_eq!(out["partitions"][0]["afterStatus"], "adoptLocal");
    assert_eq!(out["partitions"][0]["disappeared"], true);
    assert_eq!(out["cancelledConflicts"], json!([0, 1]));
}

#[test]
fn structure_sections_match_partition_rules() {
    let out = op(
        "planStructureSections",
        json!({"items": [
            {"partition": "memory"},
            {"section": "system"},
            {"partition": null, "section": "memory"},
            {"partition": "unknown", "section": "system"},
            {"partition": 1, "section": "memory"},
            {}
        ]}),
    );
    assert_eq!(
        out["sections"],
        json!(["memory", "system", "memory", "todo", "todo", "todo"])
    );
}
