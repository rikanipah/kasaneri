//! 延后重试结果汇总单测：按首次出现顺序合并覆盖，并判定延后来源缺失回滚。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

fn entry(node: &str, status: &str) -> Value {
    json!({"nodeId": node, "result": {"status": status}})
}

#[test]
fn pending_merge_overwrites_in_place_and_appends_new_nodes() -> Test {
    let plan = plan_content_apply_pending_merge(&json!({
        "results": [entry("a", "applied"), entry("b", "pending"), entry("c", "conflict")],
        "updates": [entry("b", "applied"), entry("d", "applied")],
        "deferredSources": ["b"],
        "existing": ["b", "d"],
    }))?;
    assert_eq!(
        plan,
        json!({
            "entries": [
                entry("a", "applied"),
                entry("b", "applied"),
                entry("c", "conflict"),
                entry("d", "applied"),
            ],
            "rollback": false,
        })
    );
    Ok(())
}

#[test]
fn pending_merge_reports_missing_deferred_source() -> Test {
    let rollback = plan_content_apply_pending_merge(&json!({
        "results": [entry("a", "applied")],
        "updates": [],
        "deferredSources": ["a", "missing"],
        "existing": ["a"],
    }))?;
    assert_eq!(rollback["rollback"], true);
    assert_eq!(rollback["entries"], json!([entry("a", "applied")]));

    let no_sources = plan_content_apply_pending_merge(&json!({
        "results": [],
        "updates": [],
    }))?;
    assert_eq!(no_sources, json!({"entries": [], "rollback": false}));
    Ok(())
}

#[test]
fn pending_merge_rejects_invalid_input() -> Test {
    for bad in [
        json!({"results": [], "updates": null}),
        json!({"results": null, "updates": []}),
        json!({}),
    ] {
        assert!(plan_content_apply_pending_merge(&bad).is_err());
    }
    let dispatched = crate::plan_store_plan_op(
        "planContentApplyPendingMerge",
        &json!({"results": [], "updates": []}),
        |_| Ok(json!(null)),
    )
    .ok_or("未分发 planContentApplyPendingMerge")??;
    assert_eq!(dispatched, json!({"entries": [], "rollback": false}));
    Ok(())
}
