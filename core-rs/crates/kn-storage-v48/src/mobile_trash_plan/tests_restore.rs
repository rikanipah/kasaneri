use super::*;

#[test]
fn restore_branch_parent_live_restores_subtree_and_folders() -> TR<()> {
    let mut nodes = vec![
        live_at("f", None, "folder", "F", 0),
        deleted("a", Some("f"), "topic", "A", ISO),
        deleted("b", Some("a"), "cloze", "B", ISO),
        deleted("c", Some("b"), "topic", "C", ISO),
    ];
    nodes[0].folder_id = None;
    let input = RestoreBranchInput {
        id: "a".to_owned(),
        now: 2_000,
        now_iso: ISO.to_owned(),
        nodes,
        trash: vec![trash("a", Some("f"), 1_000)],
        settings: Vec::new(),
        deleted_queues: vec![queue("a", Some(1), Some(0)), queue("b", Some(0), None)],
        guard: None,
        new_folder_id: None,
    };
    let plan = plan_restore_branch(&input)?;
    assert_eq!(plan.parent_id.as_deref(), Some("f"));
    assert_eq!(plan.title, "A");
    assert_eq!(plan.restored_descendants, vec!["b", "c"]);
    assert_eq!(plan.trash_files_removed, vec!["b", "c", "a"]);
    assert_eq!(plan.verify_ids, vec!["b", "c", "a"]);
    assert_eq!(
        plan.root_updated,
        NodeUpdate {
            id: "a".to_owned(),
            parent_id: Some("f".to_owned()),
            title: "A".to_owned(),
            folder_id: Some("f".to_owned()),
            updated_at: ISO.to_owned(),
        }
    );
    assert_eq!(
        plan.folder_updates,
        vec![
            FolderUpdate {
                id: "a".to_owned(),
                folder_id: Some("f".to_owned())
            },
            FolderUpdate {
                id: "b".to_owned(),
                folder_id: Some("f".to_owned())
            },
            FolderUpdate {
                id: "c".to_owned(),
                folder_id: Some("f".to_owned())
            },
        ]
    );
    assert_eq!(plan.entries.len(), 2);
    assert_eq!(plan.entries[0].id, "b");
    assert_eq!(plan.entries[0].trash_restored_at, 2_000);
    assert_eq!(
        plan.entries[0].reenable,
        vec![ReenableAction {
            node_id: "b".to_owned(),
            table: "review_cards".to_owned(),
            enabled: 0
        }]
    );
    assert_eq!(
        plan.entries[1].reenable,
        vec![ReenableAction {
            node_id: "c".to_owned(),
            table: "reading_state".to_owned(),
            enabled: 1
        }]
    );
    assert_eq!(
        plan.reenable,
        vec![
            ReenableAction {
                node_id: "b".to_owned(),
                table: "review_cards".to_owned(),
                enabled: 0
            },
            ReenableAction {
                node_id: "c".to_owned(),
                table: "reading_state".to_owned(),
                enabled: 1
            },
            ReenableAction {
                node_id: "a".to_owned(),
                table: "review_cards".to_owned(),
                enabled: 1
            },
            ReenableAction {
                node_id: "a".to_owned(),
                table: "reading_state".to_owned(),
                enabled: 0
            },
        ]
    );
    assert_eq!(
        plan.cleared_markers,
        vec![
            "trashClearBatch:b",
            "trashClearBatch:c",
            "trashClearBatch:a"
        ]
    );
    assert!(!plan.ensure_default_folder);
    Ok(())
}

#[test]
fn restore_branch_parent_deleted_falls_back_to_recovery() -> TR<()> {
    let mut input = base_input(
        vec![
            default_todo(),
            live_at("rec", Some(DEFAULT_TODO_FOLDER), "folder", "恢复", 0),
            deleted("a", Some("gone"), "topic", "A", ISO),
        ],
        vec![trash("a", Some("gone"), 1_000)],
    );
    input.id = "a".to_owned();
    let plan = plan_restore_branch(&input)?;
    assert_eq!(plan.parent_id.as_deref(), Some("rec"));
    assert_eq!(plan.root_updated.folder_id.as_deref(), Some("rec"));
    assert!(!plan.ensure_default_folder);
    assert!(plan.created_folders.is_empty());

    let mut input = base_input(
        vec![deleted("a", Some("gone"), "topic", "A", ISO)],
        vec![trash("a", Some("gone"), 1_000)],
    );
    input.id = "a".to_owned();
    input.new_folder_id = Some("new-rec".to_owned());
    let plan = plan_restore_branch(&input)?;
    assert!(plan.ensure_default_folder);
    assert_eq!(plan.parent_id.as_deref(), Some("new-rec"));
    assert_eq!(plan.root_updated.folder_id.as_deref(), Some("new-rec"));
    assert_eq!(plan.created_folders.len(), 1);
    assert_eq!(plan.created_folders[0].id.as_deref(), Some("new-rec"));
    assert_eq!(plan.created_folders[0].title, "恢复");
    assert_eq!(plan.created_folders[0].parent_id, DEFAULT_TODO_FOLDER);

    // 根目录文件夹原父级为空时保持为空。
    let mut folder_input = base_input(
        vec![deleted("f", None, "folder", "F", ISO)],
        vec![trash("f", None, 1_000)],
    );
    folder_input.id = "f".to_owned();
    let plan = plan_restore_branch(&folder_input)?;
    assert_eq!(plan.parent_id, None);
    assert_eq!(plan.root_updated.folder_id, None);
    assert!(plan.created_folders.is_empty());
    Ok(())
}

#[test]
fn restore_branch_folder_title_collision_and_trim() -> TR<()> {
    let mut input = base_input(
        vec![
            live_at("p", None, "folder", "P", 0),
            live_at("s", Some("p"), "folder", "同名", 0),
            deleted("f", Some("p"), "folder", "同名", ISO),
        ],
        vec![trash("f", Some("p"), 1_000)],
    );
    input.id = "f".to_owned();
    let plan = plan_restore_branch(&input)?;
    assert_eq!(plan.parent_id.as_deref(), Some("p"));
    assert_eq!(plan.title, "同名(2)");
    assert_eq!(plan.root_updated.title, "同名(2)");
    assert_eq!(plan.root_updated.folder_id, None);

    let mut trim_input = base_input(
        vec![
            live_at("p", None, "folder", "P", 0),
            deleted("f", Some("p"), "folder", "  新目录  ", ISO),
        ],
        vec![trash("f", Some("p"), 1_000)],
    );
    trim_input.id = "f".to_owned();
    let plan = plan_restore_branch(&trim_input)?;
    assert_eq!(plan.title, "新目录");

    // 卡片标题不裁剪、不改名。
    let mut card_input = base_input(
        vec![
            live_at("p", None, "folder", "P", 0),
            live_at("s", Some("p"), "topic", "同名", 0),
            deleted("c", Some("p"), "topic", "  同名  ", ISO),
        ],
        vec![trash("c", Some("p"), 1_000)],
    );
    card_input.id = "c".to_owned();
    let plan = plan_restore_branch(&card_input)?;
    assert_eq!(plan.title, "  同名  ");
    Ok(())
}

#[test]
fn restore_branch_promotion_returns_children_with_name_undo() -> TR<()> {
    let promotion = json!({
        "parentId": "p",
        "ids": ["c1", "c2"],
        "reviewEnabled": 1,
        "readingEnabled": 0,
        "destinations": {"c1": "p", "c2": "p"},
        "names": {"c2": {"beforeTitle": "子", "afterTitle": "子(2)"}}
    });
    let mut input = base_input(
        vec![
            live_at("p", None, "folder", "P", 0),
            deleted("grp", Some("p"), "folder", "组", ISO),
            live_at("c1", Some("p"), "topic", "C1", 0),
            live_at("c2", Some("p"), "folder", "子(2)", 1),
        ],
        vec![trash("grp", Some("p"), 1_000)],
    );
    input.id = "grp".to_owned();
    input.settings = vec![setting(&promotion_key("grp"), promotion)];
    input.deleted_queues = vec![queue("grp", Some(9), Some(9))];
    let plan = plan_restore_branch(&input)?;
    assert_eq!(plan.parent_id.as_deref(), Some("p"));
    assert_eq!(plan.title, "组");
    assert_eq!(plan.root_updated.folder_id, None);
    assert!(plan.restored_descendants.is_empty());
    assert!(plan.entries.is_empty());
    assert_eq!(plan.deleted_settings, vec!["trashPromotedChildren:grp"]);
    assert_eq!(plan.promotion_moves.len(), 2);
    let card_move = &plan.promotion_moves[0];
    assert_eq!(card_move.id, "c1");
    assert_eq!(card_move.from_parent_id.as_deref(), Some("p"));
    assert_eq!(card_move.to_parent_id, "grp");
    assert_eq!(card_move.rename, None);
    assert_eq!(
        card_move.folder_updates,
        vec![FolderUpdate {
            id: "c1".to_owned(),
            folder_id: Some("grp".to_owned())
        }]
    );
    let folder_move = &plan.promotion_moves[1];
    assert_eq!(folder_move.id, "c2");
    assert_eq!(
        folder_move.rename,
        Some(NameUndo {
            before_title: "子(2)".to_owned(),
            after_title: "子".to_owned()
        })
    );
    assert!(folder_move.folder_updates.is_empty());
    // 提升记录里的队列快照优先于 deleted_queues。
    assert_eq!(
        plan.reenable,
        vec![
            ReenableAction {
                node_id: "grp".to_owned(),
                table: "review_cards".to_owned(),
                enabled: 1
            },
            ReenableAction {
                node_id: "grp".to_owned(),
                table: "reading_state".to_owned(),
                enabled: 0
            },
        ]
    );
    Ok(())
}

#[test]
fn restore_branch_guard_and_clear_marker() -> TR<()> {
    let mut base = base_input(
        vec![
            live_at("f", None, "folder", "F", 0),
            deleted("a", Some("f"), "topic", "A", ISO),
        ],
        vec![trash("a", Some("f"), 1_000)],
    );
    base.id = "a".to_owned();
    base.deleted_queues = vec![queue("a", Some(1), Some(1))];
    base.guard = Some(RestoreGuard {
        deleted_at: 1_000,
        batch_only: false,
    });
    assert!(plan_restore_branch(&base).is_ok());
    let mut batch_only = base.clone();
    batch_only.guard = Some(RestoreGuard {
        deleted_at: 1_000,
        batch_only: true,
    });
    assert_eq!(
        err(plan_restore_branch(&batch_only)),
        "垃圾桶里没有这张卡片。"
    );
    let mut mismatch = base.clone();
    mismatch.guard = Some(RestoreGuard {
        deleted_at: 999,
        batch_only: false,
    });
    assert_eq!(
        err(plan_restore_branch(&mismatch)),
        "垃圾桶里没有这张卡片。"
    );
    let mut no_queue = base.clone();
    no_queue.deleted_queues = Vec::new();
    assert_eq!(
        err(plan_restore_branch(&no_queue)),
        "垃圾桶里没有这张卡片。"
    );
    // 子级回收站记录与 guard 删除毫秒不一致时拒绝。
    let mut child_mismatch = base.clone();
    child_mismatch.trash.push(trash("child", Some("a"), 999));
    child_mismatch
        .nodes
        .push(deleted("child", Some("a"), "topic", "C", ISO));
    assert_eq!(
        err(plan_restore_branch(&child_mismatch)),
        "垃圾桶里没有这张卡片。"
    );
    // 清除标记存在时不恢复后代。
    let mut marked = base_input(
        vec![
            live_at("f", None, "folder", "F", 0),
            deleted("a", Some("f"), "topic", "A", ISO),
            deleted("b", Some("a"), "topic", "B", ISO),
        ],
        vec![trash("a", Some("f"), 1_000)],
    );
    marked.id = "a".to_owned();
    marked.settings = vec![marker("a", "a", 1_000)];
    let plan = plan_restore_branch(&marked)?;
    assert!(plan.restored_descendants.is_empty());
    assert!(plan.entries.is_empty());
    Ok(())
}

#[test]
fn restore_branch_independent_same_ms_child_not_restored() -> TR<()> {
    let mut input = base_input(
        vec![
            live_at("p", None, "folder", "P", 0),
            deleted("a", Some("p"), "topic", "A", ISO),
            deleted("b", Some("a"), "topic", "B", ISO),
            deleted("c", Some("a"), "topic", "C", ISO),
        ],
        vec![
            trash("a", Some("p"), 1_000),
            // 与根同毫秒、挂在原父级 p 下且有自己回收站记录的子卡不随本次恢复。
            trash("b", Some("p"), 1_000),
        ],
    );
    input.id = "a".to_owned();
    let plan = plan_restore_branch(&input)?;
    assert_eq!(plan.restored_descendants, vec!["c"]);
    assert_eq!(plan.trash_files_removed, vec!["c", "a"]);
    Ok(())
}

#[test]
fn restore_branch_reenable_rules() -> TR<()> {
    let mut nodes = vec![
        live_at("f", None, "folder", "F", 0),
        deleted("a", Some("f"), "topic", "A", ISO),
        deleted("b", Some("a"), "cloze", "B", ISO),
        deleted("c", Some("a"), "folder", "C", ISO),
        deleted("d", Some("a"), "material", "D", ISO),
    ];
    nodes[1].held = true;
    let mut input = base_input(nodes, vec![trash("a", Some("f"), 1_000)]);
    input.id = "a".to_owned();
    input.deleted_queues = vec![queue("b", None, Some(0))];
    let plan = plan_restore_branch(&input)?;
    // 根 a 被 hold 时不重启用；b 有快照只重启用 reading_state；c 文件夹无动作；d 回退 reading_state。
    assert_eq!(plan.restored_descendants, vec!["b", "c", "d"]);
    assert_eq!(
        plan.reenable,
        vec![
            ReenableAction {
                node_id: "b".to_owned(),
                table: "reading_state".to_owned(),
                enabled: 0
            },
            ReenableAction {
                node_id: "d".to_owned(),
                table: "reading_state".to_owned(),
                enabled: 1
            },
        ]
    );
    // 无快照的 cloze 回退 review_cards。
    let mut input = base_input(
        vec![
            live_at("f", None, "folder", "F", 0),
            deleted("a", Some("f"), "topic", "A", ISO),
            deleted("b", Some("a"), "cloze", "B", ISO),
        ],
        vec![trash("a", Some("f"), 1_000)],
    );
    input.id = "a".to_owned();
    let plan = plan_restore_branch(&input)?;
    assert_eq!(
        plan.entries[0].reenable,
        vec![ReenableAction {
            node_id: "b".to_owned(),
            table: "review_cards".to_owned(),
            enabled: 1
        }]
    );
    Ok(())
}

#[test]
fn restore_branch_missing_trash_or_live_node_rejected() -> TR<()> {
    let mut input = base_input(vec![live_at("f", None, "folder", "F", 0)], Vec::new());
    input.id = "f".to_owned();
    assert_eq!(err(plan_restore_branch(&input)), "垃圾桶里没有这张卡片。");
    let mut live = base_input(
        vec![live_at("f", None, "folder", "F", 0)],
        vec![trash("f", None, 1_000)],
    );
    live.id = "f".to_owned();
    assert_eq!(err(plan_restore_branch(&live)), "垃圾桶里没有这张卡片。");
    Ok(())
}
