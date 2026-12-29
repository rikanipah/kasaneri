//! 整树选择写入计划单元测试。
use super::write::*;
use crate::tree_conflict::TreePartition;

fn card(id: &str, parent: Option<&str>, order: i64, container: Option<&str>) -> StructureNode {
    StructureNode {
        id: id.to_string(),
        parent: parent.map(str::to_owned),
        order,
        deleted: false,
        container: container.map(str::to_owned),
        is_container: false,
        kind: Some("topic".to_string()),
        title: Some(id.to_string()),
    }
}

fn folder(id: &str, parent: Option<&str>, order: i64) -> StructureNode {
    StructureNode {
        id: id.to_string(),
        parent: parent.map(str::to_owned),
        order,
        deleted: false,
        container: None,
        is_container: true,
        kind: Some("folder".to_string()),
        title: Some(id.to_string()),
    }
}

fn dead_card(id: &str, parent: Option<&str>, order: i64, container: Option<&str>) -> StructureNode {
    StructureNode {
        deleted: true,
        ..card(id, parent, order, container)
    }
}

#[test]
fn identical_trees_produce_no_writes() {
    let tree = vec![
        folder("F", None, 0),
        card("A", Some("F"), 0, Some("F")),
        card("B", Some("A"), 0, Some("F")),
    ];
    let plan = plan_selection(TreePartition::Todo, &tree, &tree);
    assert!(plan.ok && !plan.changed);
    assert!(plan.writes.is_empty());
    assert!(plan.deleted_cards.is_empty() && plan.removed_cards.is_empty());
}

#[test]
fn selection_orders_container_restore_place_delete_and_removal() {
    let current = vec![
        folder("F1", None, 0),
        folder("F2", None, 1),
        card("A", Some("F1"), 0, Some("F1")),
        card("B", Some("F1"), 2, Some("F1")),
        card("GONE", Some("F1"), 3, Some("F1")),
    ];
    let selected = vec![
        folder("F1", None, 0),
        folder("F3", Some("F1"), 0),
        folder("F2", None, 1),
        card("A", Some("F3"), 0, Some("F1")),
        card("B", Some("F1"), 1, Some("F1")),
        card("R", Some("F1"), 2, Some("F1")),
        dead_card("GONE", Some("F1"), 3, Some("F1")),
    ];
    let plan = plan_selection(TreePartition::Todo, &current, &selected);
    assert!(plan.ok && plan.changed);
    let kinds: Vec<&str> = plan
        .writes
        .iter()
        .map(|w| match w {
            WriteOp::Container { .. } => "container",
            WriteOp::ContainerDelete { .. } => "containerDelete",
            WriteOp::RestoreCard { .. } => "restoreCard",
            WriteOp::PlaceCard { .. } => "placeCard",
            WriteOp::RemoveCard { .. } => "removeCard",
            WriteOp::DeleteCard { .. } => "deleteCard",
        })
        .collect();
    assert_eq!(
        kinds,
        vec![
            "container",
            "restoreCard",
            "placeCard",
            "placeCard",
            "deleteCard"
        ]
    );
    assert!(matches!(
        &plan.writes[0],
        WriteOp::Container { id, parent, .. } if id == "F3" && parent.as_deref() == Some("F1")
    ));
    assert!(matches!(
        &plan.writes[1],
        WriteOp::RestoreCard { id, parent, order, container, .. }
            if id == "R" && parent.as_deref() == Some("F1") && *order == 2 && container.as_deref() == Some("F1")
    ));
    assert!(
        matches!(&plan.writes[2], WriteOp::PlaceCard { id, order, .. } if id == "B" && *order == 1)
    );
    assert!(matches!(
        &plan.writes[3],
        WriteOp::PlaceCard { id, parent, .. } if id == "A" && parent.as_deref() == Some("F3")
    ));
    assert!(matches!(&plan.writes[4], WriteOp::DeleteCard { id, .. } if id == "GONE"));
    assert_eq!(plan.deleted_cards, vec!["GONE".to_string()]);
    assert!(plan.removed_cards.is_empty());
}

#[test]
fn system_removal_is_not_card_deletion_and_containers_delete_children_first() {
    let current = vec![
        folder("S1", None, 0),
        folder("S2", Some("S1"), 0),
        card("A", Some("S1"), 0, Some("S1")),
    ];
    let selected = vec![];
    let plan = plan_selection(TreePartition::System, &current, &selected);
    assert!(plan.ok);
    assert_eq!(plan.removed_cards, vec!["A".to_string()]);
    assert!(plan.deleted_cards.is_empty());
    let kinds: Vec<&str> = plan
        .writes
        .iter()
        .map(|w| match w {
            WriteOp::RemoveCard { .. } => "removeCard",
            WriteOp::ContainerDelete { .. } => "containerDelete",
            _ => "other",
        })
        .collect();
    assert_eq!(
        kinds,
        vec!["removeCard", "containerDelete", "containerDelete"]
    );
    assert!(matches!(&plan.writes[1], WriteOp::ContainerDelete { id, .. } if id == "S2"));
    assert!(matches!(&plan.writes[2], WriteOp::ContainerDelete { id, .. } if id == "S1"));
}

#[test]
fn restore_deleted_card_and_invalid_selected_tree() {
    let current = vec![
        folder("F", None, 0),
        dead_card("A", Some("F"), 0, Some("F")),
    ];
    let selected = vec![folder("F", None, 0), card("A", Some("F"), 0, Some("F"))];
    let plan = plan_selection(TreePartition::Memory, &current, &selected);
    assert!(plan.ok);
    assert!(matches!(&plan.writes[0], WriteOp::RestoreCard { id, .. } if id == "A"));
    let invalid = vec![card("A", Some("ghost"), 0, Some("F"))];
    let plan = plan_selection(TreePartition::Todo, &[], &invalid);
    assert!(!plan.ok && plan.writes.is_empty() && !plan.changed);
    assert!(plan
        .issues
        .iter()
        .any(|i| matches!(i, crate::tree_conflict::TreeIssue::InvalidParent { .. })));
}

#[test]
fn live_card_ids_ignores_tombstones_and_containers() {
    let nodes = vec![
        folder("F", None, 0),
        card("A", Some("F"), 0, Some("F")),
        dead_card("B", Some("F"), 1, Some("F")),
    ];
    let ids = live_card_ids(&nodes);
    assert_eq!(ids.into_iter().collect::<Vec<_>>(), vec!["A".to_string()]);
}
