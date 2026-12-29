use super::{archive_compare_rows_json, plan_archive_retention_json};
use serde_json::{json, Value};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

fn keep(args: &Value) -> TestResult<Vec<usize>> {
    let out = plan_archive_retention_json(args)?;
    let list = out["keep"]
        .as_array()
        .ok_or("keep 必须为数组")?
        .iter()
        .map(|v| v.as_u64().map(|n| n as usize).ok_or("keep 元素非法"))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(list)
}

#[test]
fn archive_retention_keeps_manual_protected_daily_and_paused_rows() -> TestResult {
    let now = 1_800_000_000_000i64;
    let day = 86_400_000i64;
    let rows = vec![
        json!({"reason":"manual","at":now - 30 * day,"paused":0}),
        json!({"reason":"daily","at":now - 8 * day,"paused":0,"dayKey":"d0"}),
        json!({"reason":"restore","at":now - 9 * day,"paused":0}),
        json!({"reason":"upgrade","at":now - 8 * day,"paused":0}),
        json!({"reason":"force","at":now - 7 * day,"paused":0}),
        json!({"reason":"daily","at":now - day - 1000,"paused":0,"dayKey":"d2"}),
        json!({"reason":"daily","at":now - day - 2000,"paused":0,"dayKey":"d2"}),
        json!({"reason":"daily","at":now - 2 * day,"paused":day,"dayKey":"d3"}),
        json!({"reason":"daily","at":now - 3 * day,"paused":0,"dayKey":"d4"}),
        json!({"reason":"daily","at":now - 4 * day,"paused":0,"dayKey":"d5"}),
    ];
    let args = json!({
        "now": now,
        "policy": {"start": 240, "days": 7, "count": 3},
        "rows": rows,
    });
    assert_eq!(keep(&args)?, vec![0, 2, 3, 4, 5, 7, 8, 9]);

    let count_one = json!({
        "now": now,
        "policy": {"start": 0, "days": 7, "count": 1},
        "rows": [
            {"reason":"restore","at": now - 20 * day,"paused":0},
            {"reason":"upgrade","at": now - 8 * day,"paused":0},
            {"reason":"force","at": now - 7 * day,"paused":0},
        ],
    });
    assert_eq!(keep(&count_one)?, vec![0, 2]);

    let manual_only = json!({
        "now": now,
        "policy": {"start": 0, "days": 1, "count": 1},
        "rows": [
            {"reason":"manual","at": 1,"paused":0},
            {"reason":"daily","at": now - day,"paused":0,"dayKey":"d"},
            {"reason":"daily","at": now - day - 1,"paused":0,"dayKey":"d"},
        ],
    });
    assert_eq!(keep(&manual_only)?, vec![0, 1]);
    Ok(())
}

#[test]
fn archive_retention_rejects_invalid_inputs() -> TestResult {
    let base = json!({
        "now": 200_000_000,
        "policy": {"start": 0, "days": 7, "count": 3},
        "rows": [{"reason":"daily","at": 1,"paused":0,"dayKey":"d"}],
    });
    assert!(plan_archive_retention_json(&base).is_ok());
    let mut bad_reason = base.clone();
    bad_reason["rows"][0]["reason"] = json!("other");
    assert!(plan_archive_retention_json(&bad_reason).is_err());
    let mut missing_day = base.clone();
    missing_day["rows"][0] = json!({"reason":"daily","at": 1,"paused":0});
    assert!(plan_archive_retention_json(&missing_day).is_err());
    let mut bad_start = base.clone();
    bad_start["policy"]["start"] = json!(1440);
    assert!(plan_archive_retention_json(&bad_start).is_err());
    let mut negative = base;
    negative["rows"][0]["paused"] = json!(-1);
    assert!(plan_archive_retention_json(&negative).is_err());
    Ok(())
}

#[test]
fn archive_compare_formats_changed_fields_and_keys() -> TestResult {
    let args = json!({
        "table": "nodes",
        "ids": ["id"],
        "compare": ["title", "content", "parent_id"],
        "history": false,
        "rows": [
            {
                "a": {"id": "n1", "title": "新", "content": "正文", "parent_id": "f2"},
                "b": {"id": "n1", "title": "旧", "content": "正文", "parent_id": "f1"}
            },
            {
                "a": {"id": "n2", "title": "新增", "content": null, "parent_id": null},
                "b": {"id": null, "title": null, "content": null, "parent_id": null}
            },
            {
                "a": {"id": null, "title": null, "content": null, "parent_id": null},
                "b": {"id": "n3", "title": "移除", "content": null, "parent_id": null}
            }
        ]
    });
    let out = archive_compare_rows_json(&args)?;
    let rows = out["rows"].as_array().ok_or("rows 必须为数组")?;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["change"], json!("modify"));
    assert_eq!(rows[0]["key"], json!("n1"));
    assert_eq!(rows[0]["now"], json!("title · 新\nparent_id · f2"));
    assert_eq!(rows[0]["then"], json!("title · 旧\nparent_id · f1"));
    assert_eq!(
        rows[0]["fields"],
        json!([
            {"field": "title", "now": "新", "then": "旧"},
            {"field": "parent_id", "now": "f2", "then": "f1"}
        ])
    );
    assert_eq!(rows[1]["change"], json!("remove"));
    assert_eq!(rows[1]["key"], json!("n2"));
    assert_eq!(rows[1]["now"], json!("title · 新增"));
    assert_eq!(rows[1]["then"], json!("—"));
    assert_eq!(rows[2]["change"], json!("add"));
    assert_eq!(rows[2]["key"], json!("n3"));
    assert_eq!(rows[2]["now"], json!("—"));
    assert_eq!(rows[2]["then"], json!("title · 移除"));
    Ok(())
}

#[test]
fn archive_compare_extracts_events_and_due_states() -> TestResult {
    let args = json!({
        "table": "review_log",
        "ids": ["event_id"],
        "compare": [
            "node_id", "reviewed_at", "rating", "action", "kind",
            "undone_at", "before_state", "after_state"
        ],
        "history": true,
        "rows": [
            {
                "a": {
                    "event_id": "e1", "node_id": "n1", "reviewed_at": 1000,
                    "rating": 3, "action": null, "kind": null, "undone_at": 2000,
                    "before_state": "{\"dueAt\":100}",
                    "after_state": "{\"due_at\":\"200\"}"
                },
                "b": {
                    "event_id": "e1", "node_id": "n1", "reviewed_at": 1000,
                    "rating": 3, "action": null, "kind": null, "undone_at": null,
                    "before_state": "{\"dueAt\":100}",
                    "after_state": "{\"due_at\":\"200\"}"
                }
            },
            {
                "a": {
                    "event_id": "e2", "node_id": "n1", "reviewed_at": null,
                    "rating": null, "action": "read", "kind": "topic", "undone_at": null,
                    "before_state": "{\"dueAt\":null,\"due_at\":5}",
                    "after_state": "not-json"
                },
                "b": {
                    "event_id": null, "node_id": null, "reviewed_at": null,
                    "rating": null, "action": null, "kind": null, "undone_at": null,
                    "before_state": null, "after_state": null
                }
            }
        ]
    });
    let out = archive_compare_rows_json(&args)?;
    let rows = out["rows"].as_array().ok_or("rows 必须为数组")?;
    assert_eq!(rows[0]["change"], json!("modify"));
    assert_eq!(rows[0]["now"], json!("undone_at · 2000"));
    assert_eq!(rows[0]["then"], json!("undone_at · —"));
    assert_eq!(
        rows[0]["currentEvent"],
        json!({
            "action": "3",
            "at": 1000,
            "undone": 2000,
            "dueBefore": 100,
            "dueAfter": "200"
        })
    );
    assert_eq!(
        rows[0]["priorEvent"],
        json!({
            "action": "3",
            "at": 1000,
            "undone": null,
            "dueBefore": 100,
            "dueAfter": "200"
        })
    );
    assert_eq!(
        rows[1]["currentEvent"],
        json!({
            "action": "read",
            "at": null,
            "undone": null,
            "dueBefore": 5
        })
    );
    assert!(rows[1].get("priorEvent").is_none());
    Ok(())
}

#[test]
fn archive_compare_card_relation_and_empty_change() -> TestResult {
    let args = json!({
        "table": "card_relations",
        "ids": ["parent_id", "child_id", "kind"],
        "compare": [],
        "history": false,
        "rows": [
            {
                "a": {"parent_id": "a", "child_id": "b", "kind": "related"},
                "b": {"parent_id": null, "child_id": null, "kind": null}
            }
        ]
    });
    let out = archive_compare_rows_json(&args)?;
    let row = &out["rows"][0];
    assert_eq!(row["change"], json!("remove"));
    assert_eq!(row["key"], json!("a / b / related"));
    assert_eq!(row["relation"], json!("related"));
    assert_eq!(row["now"], json!("✓"));
    assert_eq!(row["then"], json!("—"));
    Ok(())
}
