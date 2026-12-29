use super::*;

#[test]
fn promotion_targets_fallback_and_setting_record() -> TR<()> {
    let nodes = vec![
        live_at("f", None, "folder", "F", 0),
        live_at("s", Some("f"), "folder", "组", 0),
        live_at("a", None, "topic", "A", 0),
        live_at("c1", Some("a"), "topic", "C1", 1),
        live_at("c2", Some("a"), "folder", "组", 2),
        live_at("sub", Some("a"), "folder", "子", 3),
        live_at("sc", Some("sub"), "topic", "SC", 0),
    ];
    let input = PromotionInput {
        id: "a".to_owned(),
        parent_id: Some("f".to_owned()),
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        review_cards_enabled: Some(1),
        reading_state_enabled: Some(0),
    };
    let plan = plan_promotion(&input)?;
    assert_eq!(plan.fallback, None);
    assert!(!plan.ensure_default_folder);
    assert_eq!(plan.ids, vec!["c1", "c2", "sub"]);
    assert_eq!(plan.moves.len(), 3);
    assert_eq!(plan.moves[0].target_parent_id.as_deref(), Some("f"));
    assert_eq!(
        plan.moves[0].folder_updates,
        vec![FolderUpdate {
            id: "c1".to_owned(),
            folder_id: Some("f".to_owned())
        }]
    );
    assert_eq!(
        plan.moves[1].rename,
        Some(NameUndo {
            before_title: "组".to_owned(),
            after_title: "组(2)".to_owned()
        })
    );
    assert_eq!(plan.moves[1].target_parent_id.as_deref(), Some("f"));
    assert_eq!(plan.moves[2].target_parent_id.as_deref(), Some("f"));
    assert!(plan.moves[2].folder_updates.is_empty());
    assert_eq!(plan.names.len(), 1);
    assert_eq!(plan.setting_key, "trashPromotedChildren:a");
    assert_eq!(
        plan.setting_value,
        json!({
            "parentId": "f",
            "ids": ["c1", "c2", "sub"],
            "reviewEnabled": 1,
            "readingEnabled": 0,
            "destinations": {"c1": "f", "c2": "f", "sub": "f"},
            "names": {"c2": {"beforeTitle": "组", "afterTitle": "组(2)"}}
        })
    );

    // 原父级为空且存在卡片时回落默认文件夹；全为文件夹时保持空目标。
    let fallback_nodes = vec![
        live_at("a", None, "topic", "A", 0),
        live_at("c1", Some("a"), "topic", "C1", 1),
        live_at("c2", Some("a"), "folder", "F2", 2),
    ];
    let plan = plan_promotion(&PromotionInput {
        id: "a".to_owned(),
        parent_id: None,
        now_iso: ISO.to_owned(),
        nodes: fallback_nodes,
        review_cards_enabled: None,
        reading_state_enabled: Some(0),
    })?;
    assert_eq!(plan.fallback.as_deref(), Some(DEFAULT_TODO_FOLDER));
    assert!(plan.ensure_default_folder);
    assert_eq!(
        plan.moves[0].target_parent_id.as_deref(),
        Some(DEFAULT_TODO_FOLDER)
    );
    assert_eq!(plan.moves[1].target_parent_id, None);
    assert_eq!(
        plan.setting_value["destinations"],
        json!({"c1": "folder:unfiled", "c2": null})
    );
    assert_eq!(plan.setting_value["reviewEnabled"], Value::Null);

    let all_folders = vec![
        live_at("a", None, "topic", "A", 0),
        live_at("c2", Some("a"), "folder", "F2", 1),
    ];
    let plan = plan_promotion(&PromotionInput {
        id: "a".to_owned(),
        parent_id: None,
        now_iso: ISO.to_owned(),
        nodes: all_folders,
        review_cards_enabled: None,
        reading_state_enabled: None,
    })?;
    assert_eq!(plan.fallback, None);
    assert!(!plan.ensure_default_folder);
    assert_eq!(plan.moves[0].target_parent_id, None);
    Ok(())
}

#[test]
fn promotion_branch_folder_updates_include_descendants() -> TR<()> {
    let mut nodes = vec![
        live_at("f", None, "folder", "F", 0),
        live_at("a", None, "topic", "A", 0),
        live_at("c1", Some("a"), "topic", "C1", 1),
        live_at("c1d", Some("c1"), "topic", "C1D", 0),
        deleted("gone", Some("c1"), "topic", "G", ISO),
    ];
    nodes[3].folder_id = Some("old".to_owned());
    nodes[4].folder_id = Some("old".to_owned());
    let plan = plan_promotion(&PromotionInput {
        id: "a".to_owned(),
        parent_id: Some("f".to_owned()),
        now_iso: ISO.to_owned(),
        nodes,
        review_cards_enabled: None,
        reading_state_enabled: None,
    })?;
    let updates = &plan.moves[0].folder_updates;
    assert_eq!(
        updates,
        &vec![
            FolderUpdate {
                id: "c1".to_owned(),
                folder_id: Some("f".to_owned())
            },
            FolderUpdate {
                id: "c1d".to_owned(),
                folder_id: Some("f".to_owned())
            },
            FolderUpdate {
                id: "gone".to_owned(),
                folder_id: Some("f".to_owned())
            },
        ]
    );
    Ok(())
}

#[test]
fn promotion_record_roundtrip_and_validation() -> TR<()> {
    let record = PromotionRecord {
        parent_id: Some("p".to_owned()),
        ids: vec!["c1".to_owned()],
        review_enabled: Some(1),
        reading_enabled: None,
        destinations: vec![("c1".to_owned(), Some("p".to_owned()))],
        names: vec![(
            "c1".to_owned(),
            NameUndo {
                before_title: "A".to_owned(),
                after_title: "A(2)".to_owned(),
            },
        )],
    };
    let value = record.to_json();
    assert_eq!(read_promotion(&value), Some(record));
    // 早期记录只有公共父级。
    let legacy = read_promotion(&json!({
        "parentId": "p", "ids": ["c1"], "reviewEnabled": null, "readingEnabled": 1
    }))
    .ok_or("缺少旧格式")?;
    assert!(legacy.destinations.is_empty());
    assert_eq!(legacy.reading_enabled, Some(1));
    // destinations 仅保留 null 或字符串值；无效名称撤销被忽略。
    let filtered = read_promotion(&json!({
        "parentId": null,
        "ids": ["c1", 3],
        "destinations": {"c1": null, "bad": 4, "c2": "x"},
        "names": {
            "c1": {"beforeTitle": "A", "afterTitle": "A"},
            "c2": {"beforeTitle": "A", "afterTitle": "B", "extra": 1}
        }
    }))
    .ok_or("缺少过滤结果")?;
    assert_eq!(filtered.ids, vec!["c1"]);
    assert_eq!(
        filtered.destinations,
        vec![
            ("c1".to_owned(), None),
            ("c2".to_owned(), Some("x".to_owned()))
        ]
    );
    assert!(filtered.names.is_empty());
    assert!(read_promotion(&json!(null)).is_none());
    assert!(read_promotion(&json!("raw")).is_none());
    assert!(is_zone_name_undo(&NameUndo {
        before_title: "A".to_owned(),
        after_title: "A(2)".to_owned()
    }));
    assert!(!is_zone_name_undo(&NameUndo {
        before_title: "A".to_owned(),
        after_title: "A".to_owned()
    }));
    Ok(())
}

#[test]
fn json_wrappers_smoke() -> TR<()> {
    let value = plan_promotion_json(&json!({
        "id": "a",
        "parentId": "f",
        "nowIso": ISO,
        "nodes": [
            {"id": "f", "parentId": null, "kind": "folder", "title": "F"},
            {"id": "a", "parentId": null, "kind": "topic", "title": "A"},
            {"id": "c", "parentId": "a", "kind": "topic", "title": "C"}
        ],
        "reviewCardsEnabled": 1,
        "readingStateEnabled": null
    }))?;
    assert_eq!(value["ids"], json!(["c"]));
    assert_eq!(value["fallback"], Value::Null);
    assert_eq!(value["settingValue"]["destinations"], json!({"c": "f"}));
    assert!(plan_promotion_json(&json!({"id": "a"})).is_err());

    let cleared = plan_clear_folder_json(&json!({
        "id": "j",
        "now": 10,
        "nowIso": ISO,
        "nodes": [
            {"id": "folder:unfiled", "parentId": null, "kind": "folder", "title": "默认", "position": -999999},
            {"id": "j", "parentId": "folder:unfiled", "kind": "folder", "title": "日记"},
            {"id": "a", "parentId": "j", "kind": "topic", "title": "A"}
        ]
    }))?;
    assert_eq!(cleared["cleared"], json!(1));
    assert_eq!(cleared["deletedAt"], json!(10));
    Ok(())
}
