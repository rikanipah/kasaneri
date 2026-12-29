use super::*;

#[test]
fn clear_batch_marker_validation() {
    assert_eq!(
        read_clear_batch(&json!({"rootId": "j", "stamp": 100})),
        Some(ClearBatchMarker {
            root_id: "j".to_owned(),
            stamp: 100
        })
    );
    assert_eq!(
        read_clear_batch(&json!("{\"rootId\":\"j\",\"stamp\":0}")),
        Some(ClearBatchMarker {
            root_id: "j".to_owned(),
            stamp: 0
        })
    );
    assert_eq!(
        read_clear_batch(&json!({"rootId": "j", "stamp": 100.0})),
        Some(ClearBatchMarker {
            root_id: "j".to_owned(),
            stamp: 100
        })
    );
    assert!(read_clear_batch(&json!({"rootId": "", "stamp": 1})).is_none());
    assert!(read_clear_batch(&json!({"rootId": "j", "stamp": -1})).is_none());
    assert!(read_clear_batch(&json!({"rootId": "j", "stamp": 1.5})).is_none());
    assert!(read_clear_batch(&json!({"rootId": "j", "stamp": "1"})).is_none());
    assert!(read_clear_batch(&json!("not-json")).is_none());
    assert!(read_clear_batch(&json!(null)).is_none());
}

#[test]
fn delete_branch_single_new_writes_descendants_then_root() -> TR<()> {
    let nodes = vec![
        live_at("f", None, "folder", "F", 0),
        live_at("a", Some("f"), "topic", "A", 1),
        live_at("sub", Some("f"), "folder", "Sub", 2),
        live_at("c", Some("sub"), "cloze", "C", 0),
    ];
    let input = DeleteBranchInput {
        selection: BranchSelection::One("f".to_owned()),
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes,
        trash: Vec::new(),
    };
    let plan = plan_delete_branch(&input)?;
    assert!(!plan.retry);
    assert_eq!(plan.ids, vec!["f", "a", "sub", "c"]);
    assert_eq!(plan.count, 4);
    assert_eq!(plan.deleted.as_deref(), Some("f"));
    assert_eq!(plan.deleted_at, Some(1_000));
    assert_eq!(
        plan.branches,
        vec![BranchResult {
            root: "f".to_owned(),
            count: 4,
            deleted_at: 1_000
        }]
    );
    let remove = plan.remove.ok_or("缺少写入动作")?;
    assert_eq!(remove.len(), 1);
    let action = &remove[0];
    assert_eq!(action.stamp, 1_000);
    assert_eq!(action.descendants, vec!["a", "sub", "c"]);
    assert_eq!(action.soft_deleted, vec!["a", "sub", "c", "f"]);
    assert_eq!(action.deferred_trash_files, vec!["a", "sub", "c", "f"]);
    assert_eq!(
        action.cleared_markers,
        vec![
            "trashClearBatch:a",
            "trashClearBatch:sub",
            "trashClearBatch:c",
            "trashClearBatch:f"
        ]
    );
    assert_eq!(action.trash_records.len(), 4);
    assert_eq!(action.trash_records[0].parent_id.as_deref(), Some("f"));
    assert_eq!(action.trash_records[1].parent_id.as_deref(), Some("f"));
    assert_eq!(action.trash_records[2].parent_id.as_deref(), Some("f"));
    assert_eq!(action.trash_records[3].node_id, "f");
    assert_eq!(action.trash_records[3].parent_id, None);
    Ok(())
}

#[test]
fn delete_branch_multi_roots_and_stamp_monotonic() -> TR<()> {
    let nodes = vec![
        live_at("f1", None, "folder", "F1", 0),
        live_at("a", Some("f1"), "topic", "A", 0),
        live_at("f2", None, "folder", "F2", 1),
        live_at("b", Some("f2"), "material", "B", 0),
    ];
    let input = DeleteBranchInput {
        selection: BranchSelection::Many(vec!["f1".to_owned(), "f2".to_owned()]),
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes,
        trash: vec![TrashRow {
            restored_at: Some(1),
            ..trash("old", Some("f2"), 5_000)
        }],
    };
    // material 不是合法删除类型（仅 topic/cloze/folder）。
    assert_eq!(err(plan_delete_branch(&input)), "收到无效的卡片版本。");
    let mut input = input;
    input.nodes[3].kind = "topic".to_owned();
    let plan = plan_delete_branch(&input)?;
    assert_eq!(plan.ids, vec!["f1", "a", "f2", "b"]);
    assert_eq!(plan.count, 4);
    assert_eq!(plan.deleted, None);
    assert_eq!(plan.deleted_at, None);
    let stamps: Vec<i64> = plan.branches.iter().map(|row| row.deleted_at).collect();
    // f1 无旧记录取 now；f2 的 parent_id 最大 deleted_at=5000 使 stamp=5001。
    assert_eq!(stamps, vec![1_000, 5_001]);
    let remove = plan.remove.ok_or("缺少写入动作")?;
    assert_eq!(remove[1].stamp, 5_001);
    assert_eq!(
        remove[1].trash_records[1].parent_id, None,
        "根记录保留原父级"
    );
    Ok(())
}

#[test]
fn delete_branch_validation_rejects_bad_selection() -> TR<()> {
    let nodes = vec![
        live_at("f", None, "folder", "F", 0),
        live_at("a", Some("f"), "topic", "A", 0),
        live_at("r1", None, "folder", "R1", 1),
        live_at("r2", None, "folder", "R2", 2),
    ];
    let make = |selection: BranchSelection, trash: Vec<TrashRow>| DeleteBranchInput {
        selection,
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash,
    };
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::Many(vec![]),
            vec![]
        ))),
        "收到无效的卡片版本。"
    );
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::Many(vec!["f".to_owned(), "f".to_owned()]),
            vec![]
        ))),
        "收到无效的卡片版本。"
    );
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::Many(vec!["f".to_owned(), "a".to_owned()]),
            vec![]
        ))),
        "收到无效的卡片版本。"
    );
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::One("folder:unfiled".to_owned()),
            vec![]
        ))),
        "收到无效的卡片版本。"
    );
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::One("missing".to_owned()),
            vec![]
        ))),
        "收到无效的卡片版本。"
    );
    // 重试与新建混选。
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::Many(vec!["r1".to_owned(), "r2".to_owned()]),
            vec![trash("r1", None, 10)]
        ))),
        "收到无效的卡片版本。"
    );
    // 先前单独删除的子卡不能混入新删除。
    assert_eq!(
        err(plan_delete_branch(&make(
            BranchSelection::One("f".to_owned()),
            vec![trash("a", Some("f"), 10)]
        ))),
        "收到无效的卡片版本。"
    );
    Ok(())
}

#[test]
fn delete_branch_retry_is_idempotent() -> TR<()> {
    let nodes = vec![
        live_at("f", None, "folder", "F", 0),
        live_at("a", Some("f"), "topic", "A", 0),
    ];
    let input = DeleteBranchInput {
        selection: BranchSelection::One("f".to_owned()),
        now: 9_999,
        now_iso: ISO.to_owned(),
        nodes,
        trash: vec![trash("f", None, 700), trash("a", Some("f"), 700)],
    };
    let plan = plan_delete_branch(&input)?;
    assert!(plan.retry);
    assert_eq!(plan.ids, vec!["f", "a"]);
    assert_eq!(plan.count, 2);
    assert_eq!(plan.deleted_at, Some(700));
    assert_eq!(
        plan.branches,
        vec![BranchResult {
            root: "f".to_owned(),
            count: 2,
            deleted_at: 700
        }]
    );
    assert!(plan.remove.is_none());
    // 子级删除毫秒不一致时拒绝重试。
    let bad = DeleteBranchInput {
        trash: vec![trash("f", None, 700), trash("a", Some("f"), 701)],
        ..input.clone()
    };
    assert_eq!(err(plan_delete_branch(&bad)), "收到无效的卡片版本。");
    // 根已删且无子级时重试合法。
    let no_child = DeleteBranchInput {
        trash: vec![trash("f", None, 700)],
        ..input
    };
    let plan = plan_delete_branch(&no_child)?;
    assert_eq!(plan.ids, vec!["f"]);
    assert_eq!(plan.count, 1);
    Ok(())
}

#[test]
fn delete_branch_protection_hold_and_kind() -> TR<()> {
    let nodes = vec![
        live_at("j", Some(DEFAULT_TODO_FOLDER), "folder", "日记", 0),
        live_at("r", Some(DEFAULT_TODO_FOLDER), "folder", "恢复", 1),
        live_at("f", None, "folder", "F", 2),
        live_at("held", Some("f"), "topic", "H", 0),
        live_at("mat", Some("f"), "material", "M", 1),
    ];
    let base = |id: &str| DeleteBranchInput {
        selection: BranchSelection::One(id.to_owned()),
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes: nodes.clone(),
        trash: Vec::new(),
    };
    assert_eq!(
        err(plan_delete_branch(&base("j"))),
        "「日记」和「恢复」文件夹不能删除，请使用「清空」。"
    );
    assert_eq!(
        err(plan_delete_branch(&base("r"))),
        "「日记」和「恢复」文件夹不能删除，请使用「清空」。"
    );
    let mut held_nodes = nodes.clone();
    held_nodes[3].held = true;
    let input = DeleteBranchInput {
        nodes: held_nodes,
        ..base("f")
    };
    assert_eq!(err(plan_delete_branch(&input)), "收到无效的卡片版本。");
    let mut kind_nodes = nodes.clone();
    kind_nodes[4].kind = "material".to_owned();
    let input = DeleteBranchInput {
        nodes: kind_nodes,
        ..base("f")
    };
    assert_eq!(err(plan_delete_branch(&input)), "收到无效的卡片版本。");
    Ok(())
}
