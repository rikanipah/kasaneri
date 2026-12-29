//! 树结构三路判断 JSON 适配层用例：三分区、未改/单侧/同结果/纯新增合并/分叉冲突、墓碑、问题映射与非法输入。
use super::judge_tree_conflict_json;
use kn_kernel::KnError;
use serde_json::{json, Value};

fn run(args: Value) -> Value {
    judge_tree_conflict_json(&args)
        .ok()
        .unwrap_or_else(|| unreachable!())
}

fn node(id: &str, parent: Option<&str>, order: i64) -> Value {
    json!({"id": id, "parent": parent, "order": order, "deleted": false})
}

fn dead(id: &str) -> Value {
    json!({"id": id, "parent": null, "order": 0, "deleted": true})
}

fn args(partition: &str, base: Vec<Value>, local: Vec<Value>, remote: Vec<Value>) -> Value {
    json!({"partition": partition, "base": base, "local": local, "remote": remote})
}

#[test]
fn order_respects_js_safe_integer_bounds() {
    let input = |order| args("todo", vec![], vec![node("A", None, order)], vec![]);
    let max = 9_007_199_254_740_991_i64;
    for order in [-max, max] {
        assert_eq!(run(input(order))["merged"][0]["order"], order);
    }
    for order in [i64::MIN, -max - 1, max + 1, i64::MAX] {
        assert!(matches!(
            judge_tree_conflict_json(&input(order)),
            Err(KnError::InvalidInput(message)) if message.contains("local[0].order")
        ));
    }
}

fn ab() -> Vec<Value> {
    vec![node("A", None, 0), node("B", None, 1)]
}

fn merged_ids(out: &Value) -> Vec<String> {
    out["merged"]
        .as_array()
        .map(|ns| {
            ns.iter()
                .filter_map(|n| n["id"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn merged_ids_ordered(out: &Value) -> Vec<String> {
    let mut ns: Vec<&Value> = out["merged"]
        .as_array()
        .map(|ns| ns.iter().collect())
        .unwrap_or_default();
    ns.sort_by_key(|n| n["order"].as_i64().unwrap_or(0));
    ns.iter()
        .filter_map(|n| n["id"].as_str().map(str::to_string))
        .collect()
}

fn mark<'a>(out: &'a Value, id: &str) -> Option<&'a Value> {
    out["diffMarks"]
        .as_array()?
        .iter()
        .find(|m| m["id"].as_str() == Some(id))
}

fn is_invalid_input(res: Result<Value, KnError>) -> bool {
    matches!(res, Err(KnError::InvalidInput(_)))
}

#[test]
fn three_partitions_unchanged_and_defaults() {
    for partition in ["todo", "system", "memory"] {
        let out = run(args(partition, ab(), ab(), ab()));
        assert_eq!(out["partition"], json!(partition));
        assert_eq!(out["status"], json!("unchanged"));
        assert_eq!(merged_ids(&out), vec!["A", "B"]);
        assert_eq!(out["diffMarks"], json!([]));
        assert_eq!(out["issues"], json!([]));
        let first = &out["merged"][0];
        assert_eq!(first["parent"], Value::Null);
        assert_eq!(first["deleted"], json!(false));
    }
    // 缺省 parent / order / deleted：按 null / 0 / false 解析，输出字段完整。
    let minimal = vec![json!({"id": "A"}), json!({"id": "B", "order": 1})];
    let out = run(args("todo", minimal.clone(), minimal.clone(), minimal));
    assert_eq!(out["status"], json!("unchanged"));
    assert_eq!(
        out["merged"][0],
        json!({"id": "A", "parent": null, "order": 0, "deleted": false})
    );
    // 节点含 child parent 与 order 时原样保留。
    let child = vec![node("P", None, 0), node("C", Some("P"), 3)];
    let out = run(args("memory", child.clone(), child.clone(), child));
    let c = out["merged"]
        .as_array()
        .and_then(|ns| ns.iter().find(|n| n["id"] == "C"))
        .cloned()
        .unwrap_or(Value::Null);
    assert_eq!(
        c,
        json!({"id": "C", "parent": "P", "order": 3, "deleted": false})
    );
}

#[test]
fn one_side_modified_adopts_local_or_remote() {
    let local = vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)];
    let out = run(args("todo", ab(), local.clone(), ab()));
    assert_eq!(out["status"], json!("adoptLocal"));
    assert_eq!(merged_ids(&out), vec!["A", "B", "C"]);
    assert_eq!(out["diffMarks"], json!([]));
    let out = run(args("todo", ab(), ab(), local));
    assert_eq!(out["status"], json!("adoptRemote"));
    assert_eq!(merged_ids(&out), vec!["A", "B", "C"]);
    // 单侧删除（墓碑）采纳后 merged 只含活节点。
    let deleted = vec![node("A", None, 0), dead("B")];
    let out = run(args("system", ab(), deleted, ab()));
    assert_eq!(out["status"], json!("adoptLocal"));
    assert_eq!(merged_ids(&out), vec!["A"]);
}

#[test]
fn both_sides_same_result_is_identical() {
    let changed = vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)];
    let out = run(args("todo", ab(), changed.clone(), changed));
    assert_eq!(out["status"], json!("identical"));
    assert_eq!(merged_ids(&out), vec!["A", "B", "C"]);
    // 一侧墓碑、另一侧省略均视为删除，结果相同。
    let (tomb, absent) = (
        vec![node("A", None, 0), dead("B")],
        vec![node("A", None, 0)],
    );
    let out = run(args("memory", ab(), tomb, absent));
    assert_eq!(out["status"], json!("identical"));
    assert_eq!(merged_ids(&out), vec!["A"]);
}

#[test]
fn pure_additions_auto_merge() {
    let local = vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)];
    let remote = vec![node("A", None, 0), node("B", None, 1), node("D", None, 2)];
    let out = run(args("todo", ab(), local.clone(), remote.clone()));
    assert_eq!(out["status"], json!("autoMerged"));
    assert_eq!(merged_ids_ordered(&out), vec!["A", "B", "C", "D"]);
    assert_eq!(out["diffMarks"], json!([]));
    assert_eq!(out["issues"], json!([]));
    // 对调两侧结果一致。
    let swapped = run(args("todo", ab(), remote, local));
    assert_eq!(swapped["merged"], out["merged"]);
    // 子节点新增保留 parent/order。
    let base = vec![node("R", None, 0)];
    let l = vec![node("R", None, 0), node("C", Some("R"), 0)];
    let r = vec![node("R", None, 0), node("D", Some("R"), 0)];
    let out = run(args("system", base, l, r));
    assert_eq!(out["status"], json!("autoMerged"));
    let c = out["merged"]
        .as_array()
        .and_then(|ns| ns.iter().find(|n| n["id"] == "C"))
        .cloned()
        .unwrap_or(Value::Null);
    assert_eq!(c["parent"], json!("R"));
    assert_eq!(c["deleted"], json!(false));
}

#[test]
fn divergent_changes_report_conflict_with_diff_marks() {
    // 本机新增 C、重排 B；对端移动 A 到 B 下并新增 D。
    let base = vec![node("A", None, 0), node("B", None, 1)];
    let local = vec![node("B", None, 0), node("A", None, 1), node("C", None, 2)];
    let remote = vec![
        node("A", Some("B"), 0),
        node("B", None, 1),
        node("D", None, 2),
    ];
    let out = run(args("todo", base, local, remote));
    assert_eq!(out["status"], json!("conflict"));
    assert_eq!(out["merged"], Value::Null);
    assert_eq!(out["issues"], json!([]));
    let a = mark(&out, "A").cloned().unwrap_or(Value::Null);
    assert_eq!(a["reason"], json!("moved"));
    assert_eq!(
        a["local"],
        json!({"state": "present", "parent": null, "order": 1})
    );
    assert_eq!(
        a["remote"],
        json!({"state": "present", "parent": "B", "order": 0})
    );
    let c = mark(&out, "C").cloned().unwrap_or(Value::Null);
    assert_eq!(c["reason"], json!("localAdded"));
    assert_eq!(
        c["local"],
        json!({"state": "present", "parent": null, "order": 2})
    );
    assert_eq!(c["remote"], json!({"state": "unseen"}));
    let d = mark(&out, "D").cloned().unwrap_or(Value::Null);
    assert_eq!(d["reason"], json!("remoteAdded"));
    assert_eq!(d["local"], json!({"state": "unseen"}));
    assert_eq!(
        d["remote"],
        json!({"state": "present", "parent": null, "order": 2})
    );
    // 同父重排标记。
    let reordered = vec![node("B", None, 0), node("A", None, 1)];
    let added = vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)];
    let out = run(args("memory", ab(), added, reordered));
    assert_eq!(out["status"], json!("conflict"));
    assert_eq!(
        mark(&out, "B").map(|m| m["reason"].clone()),
        Some(json!("reordered"))
    );
}

#[test]
fn tombstones_preserved_and_marked() {
    // 基准既有墓碑：一侧原样携带墓碑并新增、另一侧省略墓碑（视为仍删除）并新增 → 纯新增自动合并，结果不含墓碑。
    let base = vec![node("A", None, 0), dead("X")];
    let local = vec![node("A", None, 0), dead("X"), node("C", None, 1)];
    let remote = vec![node("A", None, 0), node("D", None, 1)];
    let out = run(args("todo", base.clone(), local, remote));
    assert_eq!(out["status"], json!("autoMerged"));
    assert_eq!(merged_ids(&out), vec!["A", "C", "D"]);
    // 一侧删除、另一侧新增子节点：冲突并标记删除原因。
    let p = vec![node("P", None, 0)];
    let out = run(args(
        "system",
        p,
        vec![dead("P")],
        vec![node("P", None, 0), node("C", Some("P"), 0)],
    ));
    assert_eq!(out["status"], json!("conflict"));
    let pm = mark(&out, "P").cloned().unwrap_or(Value::Null);
    assert_eq!(pm["reason"], json!("localDeleted"));
    assert_eq!(pm["local"], json!({"state": "deleted"}));
    assert_eq!(
        pm["remote"],
        json!({"state": "present", "parent": null, "order": 0})
    );
    let cm = mark(&out, "C").cloned().unwrap_or(Value::Null);
    assert_eq!(cm["reason"], json!("remoteAdded"));
    // 基准墓碑被本机复活、对端维持墓碑并另新增：冲突，remote 为 deleted。
    let base_tomb = vec![node("A", None, 0), dead("X")];
    let revived = vec![node("A", None, 0), node("X", None, 1)];
    let remote = vec![node("A", None, 0), dead("X"), node("D", None, 1)];
    let out = run(args("todo", base_tomb, revived, remote));
    assert_eq!(out["status"], json!("conflict"));
    let x = mark(&out, "X").cloned().unwrap_or(Value::Null);
    assert_eq!(x["remote"], json!({"state": "deleted"}));
    assert_eq!(
        x["local"],
        json!({"state": "present", "parent": null, "order": 1})
    );
    assert_eq!(x["reason"], json!("remoteDeleted"));
    // 从未存在的墓碑：本机删除、对端未见过。
    let base = vec![node("A", None, 0)];
    let out = run(args(
        "todo",
        base.clone(),
        vec![node("A", None, 0), dead("X")],
        base,
    ));
    assert_eq!(out["status"], json!("adoptLocal"));
    assert_eq!(merged_ids(&out), vec!["A"]);
}

#[test]
fn issues_are_mapped_to_camel_case_json() {
    // 重复节点。
    let local = vec![node("A", None, 0), node("A", None, 1), node("B", None, 2)];
    let out = run(args("todo", ab(), local, ab()));
    assert_eq!(out["status"], json!("conflict"));
    assert!(out["issues"].as_array().is_some_and(
        |is| is.contains(&json!({"kind": "duplicateNode", "side": "local", "node": "A"}))
    ));
    // 失效父节点。
    let local = vec![
        node("A", None, 0),
        node("B", None, 1),
        node("C", Some("ghost"), 0),
    ];
    let out = run(args("todo", ab(), local, ab()));
    assert!(out["issues"].as_array().is_some_and(|is| is.contains(
        &json!({"kind": "invalidParent", "side": "local", "node": "C", "parent": "ghost"})
    )));
    // 成环。
    let local = vec![node("A", Some("B"), 0), node("B", Some("A"), 0)];
    let out = run(args("system", ab(), local, ab()));
    assert!(out["issues"]
        .as_array()
        .is_some_and(|is| is.contains(&json!({"kind": "cycle", "side": "local", "node": "A"}))));
    // 同父同序。
    let local = vec![node("A", None, 0), node("B", None, 1), node("C", None, 1)];
    let remote = vec![node("A", None, 0), node("B", None, 1), node("D", None, 2)];
    let out = run(args("todo", ab(), local, remote));
    assert!(out["issues"].as_array().is_some_and(|is| is.contains(
        &json!({"kind": "duplicateOrder", "side": "local", "parent": null, "order": 1})
    )));
    // 子父级同序含 parent 字段。
    let local = vec![
        node("A", None, 0),
        node("B", None, 1),
        node("C", Some("A"), 0),
        node("D", Some("A"), 0),
    ];
    let out = run(args("memory", ab(), local, ab()));
    assert!(out["issues"].as_array().is_some_and(|is| is
        .contains(&json!({"kind": "duplicateOrder", "side": "local", "parent": "A", "order": 0}))));
}

#[test]
fn invalid_inputs_return_invalid_input_without_panic() {
    let cases: Vec<Value> = vec![
        json!(null),
        json!([]),
        json!("todo"),
        json!({"base": [], "local": [], "remote": []}),
        json!({"partition": "other", "base": [], "local": [], "remote": []}),
        json!({"partition": 1, "base": [], "local": [], "remote": []}),
        json!({"partition": "Todo", "base": [], "local": [], "remote": []}),
        json!({"partition": "todo", "local": [], "remote": []}),
        json!({"partition": "todo", "base": {}, "local": [], "remote": []}),
        json!({"partition": "todo", "base": [], "local": null, "remote": []}),
        json!({"partition": "todo", "base": [], "local": [], "remote": "x"}),
        json!({"partition": "todo", "base": [], "local": [], "remote": [], "extra": 1}),
        json!({"partition": "todo", "base": [1], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [null], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"parent": null}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"id": 1}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"id": "A", "parent": 1}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"id": "A", "order": "0"}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"id": "A", "order": 1.5}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"id": "A", "deleted": 1}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [{"id": "A", "unknown": true}], "local": [], "remote": []}),
        json!({"partition": "todo", "base": [], "local": [{"id": "A", "parent": []}], "remote": []}),
    ];
    for case in cases {
        let res = judge_tree_conflict_json(&case);
        assert!(is_invalid_input(res), "应判非法输入：{case}");
    }
}
