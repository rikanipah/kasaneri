//! 同步冲突对象计数用例：四类独立去重、结构分区缺省、设置全局与牌组及缺键逐条、结构等待原因与非法入参。
use super::{
    count_content_conflicts, count_content_conflicts_json, count_schedule_conflicts,
    count_schedule_conflicts_json, count_settings_conflicts, count_settings_conflicts_json,
    count_structure_conflicts, count_structure_conflicts_json, is_structure_pending,
    is_structure_pending_json, summarize_conflicts, summarize_conflicts_json,
};
use kn_kernel::KnError;
use serde_json::{json, Value};

fn content(node_id: &str) -> Value {
    json!({"kind": "content", "nodeId": node_id, "localVersionId": null, "versions": []})
}

fn schedule(node_id: &str) -> Value {
    json!({"kind": "schedule", "nodeId": node_id, "file": format!("{node_id}.json"), "at": 1, "peer": "p", "selectable": true})
}

fn structure(node_id: &str) -> Value {
    json!({"kind": "structure", "nodeId": node_id, "headId": "h", "reason": "structure", "canKeepLocal": true})
}

fn setting(key: &str) -> Value {
    json!({"key": format!("settingChoice:{key}"), "local": {"key": key}, "remote": {}, "peer": "p", "detectedAt": 1})
}

#[test]
fn four_categories_count_independently_by_object() {
    let items = vec![
        schedule("card-a"),
        schedule("card-a"),
        schedule("card-b"),
        content("card-a"),
        content("card-c"),
        structure("folder-a"),
        structure("folder-b"),
        structure("card-a"),
    ];
    assert_eq!(count_schedule_conflicts(&items), 2);
    assert_eq!(count_content_conflicts(&items), 2);
    assert_eq!(count_structure_conflicts(&items), 1);
    // 同一张卡的内容与排程分别计入，不跨类型合并。
    assert_eq!(
        count_schedule_conflicts(&items) + count_content_conflicts(&items),
        4
    );
}

#[test]
fn structure_partitions_default_to_todo_and_dedupe() {
    assert_eq!(count_structure_conflicts(&[]), 0);
    assert_eq!(
        count_structure_conflicts(&[
            structure("a"),
            structure("b"),
            structure("c"),
            structure("d"),
        ]),
        1
    );
    let parted = vec![
        json!({"kind": "structure", "nodeId": "a", "partition": "todo"}),
        json!({"kind": "structure", "nodeId": "b", "partition": "todo"}),
        json!({"kind": "structure", "nodeId": "c", "partition": "system"}),
        json!({"kind": "structure", "nodeId": "d", "partition": "memory"}),
        json!({"kind": "structure", "nodeId": "e", "partition": "memory"}),
        json!({"kind": "structure", "nodeId": "f", "partition": ""}),
    ];
    // 空 partition 回落待办分区，与显式 todo 归并。
    assert_eq!(count_structure_conflicts(&parted), 3);
}

#[test]
fn settings_count_global_decks_and_unidentified_entries() {
    let items = vec![
        setting("newCardsPerDay"),
        setting("newCardsPerDay"),
        setting("reviewLimit"),
        setting("deckOverrides:deck-1"),
        setting("deckOverrides:deck-1"),
        setting("deckOverrides:deck-2"),
    ];
    assert_eq!(count_settings_conflicts(&items), 3);
    assert_eq!(count_settings_conflicts(&[setting("a"), setting("b")]), 1);
    assert_eq!(count_settings_conflicts(&[]), 0);
    // 缺少键的旧条目无法归并，逐条计入。
    assert_eq!(
        count_settings_conflicts(&[
            json!({}),
            json!({}),
            json!({}),
            json!({"local": {"key": 7}})
        ]),
        4
    );
}

#[test]
fn structure_pending_reason_membership() {
    for reason in ["children", "structure", "cycle", "restore"] {
        assert!(is_structure_pending(&json!({"reason": reason})), "{reason}");
    }
    for reason in [
        json!({"reason": "attachment"}),
        json!({"reason": "parent"}),
        json!({}),
        json!({"reason": 3}),
    ] {
        assert!(!is_structure_pending(&reason), "{reason}");
    }
}

#[test]
fn summarize_json_matches_shared_shape() {
    let items = vec![
        schedule("card-a"),
        schedule("card-a"),
        content("card-a"),
        structure("x"),
        structure("y"),
    ];
    let settings = vec![
        setting("a"),
        setting("b"),
        setting("deckOverrides:d1"),
        setting("deckOverrides:d1"),
        setting("deckOverrides:d2"),
    ];
    let out = summarize_conflicts_json(&json!({"items": items, "settings": settings}))
        .ok()
        .unwrap_or_else(|| unreachable!());
    assert_eq!(
        out,
        json!({"content": 1, "structure": 1, "schedule": 1, "settings": 3, "total": 6})
    );
    assert_eq!(summarize_conflicts(&[], &[]).total, 0);
    let empty = summarize_conflicts_json(&json!({}))
        .ok()
        .unwrap_or_else(|| unreachable!());
    assert_eq!(
        empty,
        json!({"content": 0, "structure": 0, "schedule": 0, "settings": 0, "total": 0})
    );
}

#[test]
fn single_category_json_and_invalid_input() {
    let items = json!({"items": [schedule("a"), schedule("a"), content("b")]});
    assert_eq!(count_schedule_conflicts_json(&items).ok(), Some(json!(1)));
    assert_eq!(count_content_conflicts_json(&items).ok(), Some(json!(1)));
    assert_eq!(
        count_structure_conflicts_json(&json!({"items": [structure("a")]})).ok(),
        Some(json!(1))
    );
    assert_eq!(
        count_settings_conflicts_json(&json!({"items": [setting("a"), setting("b")]})).ok(),
        Some(json!(1))
    );
    assert_eq!(
        is_structure_pending_json(&json!({"reason": "restore"})).ok(),
        Some(json!(true))
    );
    assert_eq!(
        is_structure_pending_json(&json!({})).ok(),
        Some(json!(false))
    );
    assert!(matches!(
        summarize_conflicts_json(&json!({"items": "bad"})),
        Err(KnError::InvalidInput(_))
    ));
    assert!(matches!(
        count_content_conflicts_json(&json!({"items": 1})),
        Err(KnError::InvalidInput(_))
    ));
}

#[test]
fn truncated_pending_and_section_aliases() -> kn_kernel::KnResult<()> {
    let mut args = json!({"rawEntries":204,"items":[{"reason":"cycle"},{"reason":"asset"}]});
    let counts = super::pending_counts_json(&args)?;
    assert_eq!(counts["entries"].as_f64(), Some(204.0));
    assert_eq!(counts["waiting"], 1);
    args["rawEntries"] = json!(-1);
    let counts = super::pending_counts_json(&args)?;
    assert_eq!(counts["structure"], 0);
    assert_eq!(counts["listedStructure"], 1);
    assert!(super::pending_counts_json(&json!({"items":42})).is_err());
    let counts = summarize_conflicts_json(&json!({"includeEntries":true,"items":[
        {"kind":"structure","section":"memory"},{"kind":"structure","partition":"memory"},
        {"kind":"structure","partition":"unknown"},{"kind":"structure"}, {"kind":"content","nodeId":"a"}
    ]}))?;
    assert_eq!(counts["structurePendingEntries"], 4);
    assert_eq!(counts["structure"], 2);
    assert_eq!(counts["total"], 3);
    Ok(())
}
