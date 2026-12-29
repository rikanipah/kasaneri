use super::*;

#[test]
fn clear_default_folder_excludes_attached_and_creates_missing() -> TR<()> {
    let nodes = vec![
        default_todo(),
        live_at("a", Some(DEFAULT_TODO_FOLDER), "topic", "A", 0),
        live_at("j", Some(DEFAULT_TODO_FOLDER), "folder", "日记", 1),
        live_at("b", Some("j"), "topic", "B", 0),
        live_at("r", Some(DEFAULT_TODO_FOLDER), "folder", "恢复", 2),
        live_at("sub", Some(DEFAULT_TODO_FOLDER), "folder", "Sub", 3),
        live_at("c", Some("sub"), "topic", "C", 0),
    ];
    let input = ClearInput {
        id: DEFAULT_TODO_FOLDER.to_owned(),
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash: Vec::new(),
    };
    let plan = plan_clear_folder(&input)?;
    assert_eq!(plan.cleared, 4);
    assert_eq!(plan.deleted_at, Some(2_000));
    assert_eq!(plan.members, vec!["a", "sub", "b", "c"]);
    assert_eq!(plan.soft_deleted, vec!["a", "sub", "b", "c"]);
    assert_eq!(plan.trash_records.len(), 5);
    assert_eq!(
        plan.trash_records[0].parent_id.as_deref(),
        Some(DEFAULT_TODO_FOLDER)
    );
    assert_eq!(plan.trash_records[4].node_id, DEFAULT_TODO_FOLDER);
    assert_eq!(plan.trash_records[4].parent_id, None);
    assert_eq!(plan.markers.len(), 5);
    assert_eq!(
        plan.markers[0],
        SettingWrite {
            key: "trashClearBatch:a".to_owned(),
            value: json!({"rootId": DEFAULT_TODO_FOLDER, "stamp": 2_000})
        }
    );
    assert!(!plan.ensure_default_folder);
    assert!(plan.created_folders.is_empty());

    // 缺少附属文件夹时先补齐。
    let sparse = vec![
        live_at(DEFAULT_TODO_FOLDER, None, "folder", "默认", 0),
        live_at("a", Some(DEFAULT_TODO_FOLDER), "topic", "A", 0),
    ];
    let plan = plan_clear_folder(&ClearInput {
        id: DEFAULT_TODO_FOLDER.to_owned(),
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes: sparse,
        trash: Vec::new(),
    })?;
    assert!(
        plan.ensure_default_folder,
        "位置不为 -999999 时需修复默认文件夹"
    );
    let titles: Vec<&str> = plan
        .created_folders
        .iter()
        .map(|folder| folder.title.as_str())
        .collect();
    assert_eq!(titles, vec!["日记", "恢复"]);
    assert_eq!(plan.created_folders[0].id, None);
    assert_eq!(plan.created_folders[1].position, 2);
    Ok(())
}

#[test]
fn clear_attached_folder_and_empty_idempotent() -> TR<()> {
    let nodes = vec![
        default_todo(),
        live_at("j", Some(DEFAULT_TODO_FOLDER), "folder", "日记", 0),
        live_at("a", Some("j"), "topic", "A", 0),
        live_at("sub", Some("j"), "folder", "Sub", 1),
        live_at("b", Some("sub"), "topic", "B", 0),
        live_at("other", Some(DEFAULT_TODO_FOLDER), "folder", "其他", 2),
    ];
    let plan = plan_clear_folder(&ClearInput {
        id: "j".to_owned(),
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash: Vec::new(),
    })?;
    assert_eq!(plan.cleared, 3);
    assert_eq!(plan.members, vec!["a", "sub", "b"]);
    assert_eq!(plan.trash_records[3].node_id, "j");
    assert_eq!(
        plan.trash_records[3].parent_id.as_deref(),
        Some(DEFAULT_TODO_FOLDER)
    );
    assert!(plan.created_folders.is_empty());

    let empty_nodes = vec![
        default_todo(),
        live_at("j", Some(DEFAULT_TODO_FOLDER), "folder", "日记", 0),
    ];
    let plan = plan_clear_folder(&ClearInput {
        id: "j".to_owned(),
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes: empty_nodes,
        trash: Vec::new(),
    })?;
    assert_eq!(plan.cleared, 0);
    assert_eq!(plan.deleted_at, None);
    assert_eq!(plan.stamp, None);
    assert!(plan.trash_records.is_empty());
    assert!(plan.markers.is_empty());

    assert_eq!(
        err(plan_clear_folder(&ClearInput {
            id: "other".to_owned(),
            now: 2_000,
            now_iso: ISO.to_owned(),
            nodes: nodes.clone(),
            trash: Vec::new(),
        })),
        "只有默认文件夹和「日记」「恢复」可以清空。"
    );
    assert_eq!(
        err(plan_clear_folder(&ClearInput {
            id: "a".to_owned(),
            now: 2_000,
            now_iso: ISO.to_owned(),
            nodes,
            trash: Vec::new(),
        })),
        "目标位置不存在。"
    );
    assert_eq!(
        err(plan_clear_folder(&ClearInput {
            id: "missing".to_owned(),
            now: 2_000,
            now_iso: ISO.to_owned(),
            nodes: Vec::new(),
            trash: Vec::new(),
        })),
        "目标位置不存在。"
    );
    Ok(())
}

#[test]
fn clear_stamp_monotonic_and_markers() -> TR<()> {
    let nodes = vec![
        default_todo(),
        live_at("j", Some(DEFAULT_TODO_FOLDER), "folder", "恢复", 0),
        live_at("a", Some("j"), "topic", "A", 0),
    ];
    let plan = plan_clear_folder(&ClearInput {
        id: "j".to_owned(),
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash: vec![trash("j", Some(DEFAULT_TODO_FOLDER), 5_000)],
    })?;
    assert_eq!(plan.stamp, Some(5_001));
    assert_eq!(plan.deleted_at, Some(5_001));
    assert_eq!(plan.trash_records[0].deleted_at, 5_001);
    assert_eq!(
        plan.markers[0].value,
        json!({"rootId": "j", "stamp": 5_001})
    );
    assert_eq!(
        plan.cleared_markers,
        vec!["trashClearBatch:a", "trashClearBatch:j"]
    );
    // 子节点旧回收站记录不影响根的 stamp。
    let plan = plan_clear_folder(&ClearInput {
        id: "j".to_owned(),
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes,
        trash: vec![trash("a", Some("j"), 9_000)],
    })?;
    assert_eq!(plan.stamp, Some(1_000));
    Ok(())
}

#[test]
fn pending_batch_count_and_batch_entry_ids() -> TR<()> {
    let nodes = vec![
        live_at(DEFAULT_TODO_FOLDER, None, "folder", "默认", 0),
        deleted("a", Some(DEFAULT_TODO_FOLDER), "topic", "A", ISO),
        deleted("b", Some(DEFAULT_TODO_FOLDER), "topic", "B", ISO),
        deleted("c", Some(DEFAULT_TODO_FOLDER), "topic", "C", ISO),
        deleted("d", Some(DEFAULT_TODO_FOLDER), "topic", "D", ISO),
        deleted("e", Some(DEFAULT_TODO_FOLDER), "topic", "E", ISO),
    ];
    let mut restored = trash("c", Some(DEFAULT_TODO_FOLDER), 100);
    restored.restored_at = Some(1);
    let trash_rows = vec![
        trash("a", Some(DEFAULT_TODO_FOLDER), 100),
        trash("b", Some(DEFAULT_TODO_FOLDER), 101),
        restored,
        trash("d", Some(DEFAULT_TODO_FOLDER), 100),
        trash("e", Some(DEFAULT_TODO_FOLDER), 100),
        trash(DEFAULT_TODO_FOLDER, None, 100),
    ];
    let settings = vec![
        marker("a", DEFAULT_TODO_FOLDER, 100),
        marker("b", DEFAULT_TODO_FOLDER, 100),
        marker("c", DEFAULT_TODO_FOLDER, 100),
        marker("d", "other", 100),
        setting(
            &clear_batch_key("e"),
            json!("{\"rootId\":\"folder:unfiled\",\"stamp\":100}"),
        ),
    ];
    assert_eq!(
        pending_batch_count(DEFAULT_TODO_FOLDER, &trash_rows, &settings),
        2
    );
    assert_eq!(
        batch_entry_ids(
            DEFAULT_TODO_FOLDER,
            Some(100),
            &trash_rows,
            &settings,
            &nodes
        ),
        vec!["a", "e"]
    );
    assert_eq!(
        batch_entry_ids(DEFAULT_TODO_FOLDER, None, &trash_rows, &settings, &nodes),
        vec!["a", "b", "d", "e"]
    );
    Ok(())
}

#[test]
fn restore_batch_orders_parent_before_child_and_finishes_root() -> TR<()> {
    let nodes = vec![
        default_todo(),
        deleted("a", Some(DEFAULT_TODO_FOLDER), "topic", "A", ISO),
        deleted("sub", Some(DEFAULT_TODO_FOLDER), "folder", "Sub", ISO),
        deleted("b", Some("sub"), "topic", "B", ISO),
    ];
    let trash_rows = vec![
        trash("a", Some(DEFAULT_TODO_FOLDER), 100),
        trash("sub", Some(DEFAULT_TODO_FOLDER), 100),
        trash("b", Some(DEFAULT_TODO_FOLDER), 100),
    ];
    let settings = vec![
        marker("a", DEFAULT_TODO_FOLDER, 100),
        marker("sub", DEFAULT_TODO_FOLDER, 100),
        marker("b", DEFAULT_TODO_FOLDER, 100),
        marker(DEFAULT_TODO_FOLDER, DEFAULT_TODO_FOLDER, 100),
    ];
    let input = BatchRestoreInput {
        root_id: DEFAULT_TODO_FOLDER.to_owned(),
        stamp: Some(100),
        batch_only: true,
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes,
        trash: trash_rows,
        settings,
        deleted_queues: vec![queue("a", Some(0), Some(0))],
    };
    let plan = plan_restore_batch(&input)?;
    assert_eq!(plan.parent_id, DEFAULT_TODO_FOLDER);
    assert_eq!(plan.title, "默认");
    assert_eq!(plan.restored, vec!["a", "sub", "b"]);
    assert_eq!(plan.count, 3);
    assert_eq!(plan.entries[0].trash_restored_at, 2_000);
    assert_eq!(
        plan.entries[0].reenable,
        vec![
            ReenableAction {
                node_id: "a".to_owned(),
                table: "review_cards".to_owned(),
                enabled: 0
            },
            ReenableAction {
                node_id: "a".to_owned(),
                table: "reading_state".to_owned(),
                enabled: 0
            },
        ]
    );
    assert_eq!(plan.pending_after, 0);
    assert!(plan.root_finished);
    assert_eq!(plan.root_restored_at, Some(2_000));
    assert_eq!(
        plan.cleared_markers,
        vec![
            "trashClearBatch:a",
            "trashClearBatch:sub",
            "trashClearBatch:b",
            "trashClearBatch:folder:unfiled"
        ]
    );
    assert!(!plan.ensure_default_folder);
    Ok(())
}

#[test]
fn restore_batch_retry_partial_full_and_empty_error() -> TR<()> {
    let nodes = vec![
        default_todo(),
        deleted("a", Some(DEFAULT_TODO_FOLDER), "topic", "A", ISO),
        deleted("c", Some(DEFAULT_TODO_FOLDER), "topic", "C", ISO),
    ];
    let trash_rows = vec![
        trash("a", Some(DEFAULT_TODO_FOLDER), 100),
        trash("c", Some(DEFAULT_TODO_FOLDER), 200),
    ];
    let settings = vec![
        marker("a", DEFAULT_TODO_FOLDER, 100),
        marker("c", DEFAULT_TODO_FOLDER, 200),
        marker(DEFAULT_TODO_FOLDER, DEFAULT_TODO_FOLDER, 100),
    ];
    let mut input = BatchRestoreInput {
        root_id: DEFAULT_TODO_FOLDER.to_owned(),
        stamp: Some(100),
        batch_only: true,
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash: trash_rows.clone(),
        settings: settings.clone(),
        deleted_queues: Vec::new(),
    };
    let partial = plan_restore_batch(&input)?;
    assert_eq!(partial.restored, vec!["a"]);
    assert_eq!(partial.pending_after, 1);
    assert!(!partial.root_finished);
    assert_eq!(partial.root_restored_at, None);
    assert_eq!(partial.cleared_markers, vec!["trashClearBatch:a"]);

    input.stamp = Some(200);
    input.trash = vec![
        TrashRow {
            restored_at: Some(1_000),
            ..trash("a", Some(DEFAULT_TODO_FOLDER), 100)
        },
        trash("c", Some(DEFAULT_TODO_FOLDER), 200),
    ];
    input.settings = vec![
        marker("c", DEFAULT_TODO_FOLDER, 200),
        marker(DEFAULT_TODO_FOLDER, DEFAULT_TODO_FOLDER, 100),
    ];
    let full = plan_restore_batch(&input)?;
    assert_eq!(full.restored, vec!["c"]);
    assert_eq!(full.pending_after, 0);
    assert!(full.root_finished);
    assert_eq!(full.root_restored_at, Some(2_000));
    assert!(full
        .cleared_markers
        .contains(&"trashClearBatch:folder:unfiled".to_owned()));

    input.stamp = Some(999);
    assert_eq!(err(plan_restore_batch(&input)), "垃圾桶里没有这张卡片。");

    // 标记与删除毫秒不一致时不被选中。
    let mut bad = input.clone();
    bad.stamp = Some(100);
    bad.settings = vec![marker("a", DEFAULT_TODO_FOLDER, 99)];
    assert_eq!(err(plan_restore_batch(&bad)), "垃圾桶里没有这张卡片。");
    Ok(())
}

#[test]
fn restore_batch_without_stamp_restores_all_pending() -> TR<()> {
    let nodes = vec![
        default_todo(),
        live_at("j", Some(DEFAULT_TODO_FOLDER), "folder", "日记", 0),
        deleted("a", Some("j"), "topic", "A", ISO),
        deleted("b", Some("j"), "topic", "B", ISO),
    ];
    let trash_rows = vec![trash("a", Some("j"), 100), trash("b", Some("j"), 200)];
    let input = BatchRestoreInput {
        root_id: "j".to_owned(),
        stamp: None,
        batch_only: false,
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash: trash_rows,
        settings: Vec::new(),
        deleted_queues: Vec::new(),
    };
    let plan = plan_restore_batch(&input)?;
    assert_eq!(plan.parent_id, "j");
    assert_eq!(plan.title, "日记");
    assert_eq!(plan.restored, vec!["a", "b"]);
    assert_eq!(plan.pending_after, 0);
    assert!(plan.root_finished);
    assert!(plan
        .cleared_markers
        .contains(&"trashClearBatch:j".to_owned()));

    // 空集合且无 stamp 时不报错。
    let empty = BatchRestoreInput {
        trash: Vec::new(),
        ..input
    };
    let plan = plan_restore_batch(&empty)?;
    assert_eq!(plan.count, 0);
    assert!(plan.root_finished);
    assert_eq!(plan.root_restored_at, Some(2_000));

    // 非默认/附属文件夹拒绝。
    let bad = BatchRestoreInput {
        root_id: "other".to_owned(),
        nodes: vec![live_at(
            "other",
            Some(DEFAULT_TODO_FOLDER),
            "folder",
            "其他",
            0,
        )],
        trash: Vec::new(),
        ..empty
    };
    assert_eq!(err(plan_restore_batch(&bad)), "垃圾桶里没有这张卡片。");
    Ok(())
}
