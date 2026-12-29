//! 整树交换与删除裁决联动单元测试。
use super::exchange::*;
use crate::tree_conflict::{TreeConflictStatus, TreeNode, TreePartition};

fn node(id: &str, parent: Option<&str>, order: i64) -> TreeNode {
    TreeNode {
        id: id.to_string(),
        parent: parent.map(str::to_owned),
        order,
        deleted: false,
    }
}

fn dead(id: &str) -> TreeNode {
    TreeNode {
        id: id.to_string(),
        parent: None,
        order: 0,
        deleted: true,
    }
}

fn ab() -> Vec<TreeNode> {
    vec![node("A", None, 0), node("B", None, 1)]
}

fn three(todo: Vec<TreeNode>, system: Vec<TreeNode>, memory: Vec<TreeNode>) -> ThreeTrees {
    ThreeTrees {
        todo,
        system,
        memory,
    }
}

#[test]
fn version_id_is_order_independent_and_field_sensitive() {
    let a = vec![node("B", None, 1), node("A", None, 0)];
    let b = vec![node("A", None, 0), node("B", None, 1)];
    let v1 = tree_version_id(TreePartition::Todo, &a);
    assert_eq!(v1.len(), 64);
    assert_eq!(v1, tree_version_id(TreePartition::Todo, &b));
    assert_ne!(v1, tree_version_id(TreePartition::System, &b));
    let moved = vec![node("A", Some("B"), 0), node("B", None, 1)];
    assert_ne!(v1, tree_version_id(TreePartition::Todo, &moved));
    let deleted = vec![node("A", None, 0), dead("B")];
    assert_ne!(v1, tree_version_id(TreePartition::Todo, &deleted));
    assert_eq!(
        tree_version_id(TreePartition::Memory, &[]),
        tree_version_id(TreePartition::Memory, &[])
    );
}

#[test]
fn exchange_plan_covers_three_partitions_and_versions() {
    let base = three(ab(), ab(), ab());
    let local = three(
        vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)],
        vec![node("B", None, 0), node("A", None, 1)],
        vec![node("A", None, 0), node("B", None, 1), node("D", None, 2)],
    );
    let remote = three(
        ab(),
        vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)],
        vec![node("A", None, 0), node("B", None, 1), node("E", None, 2)],
    );
    let plan = plan_exchange(&base, &local, &remote);
    assert_eq!(plan.partitions.len(), 3);
    assert_eq!(
        plan.partitions
            .iter()
            .map(|p| p.partition)
            .collect::<Vec<_>>(),
        PARTITIONS.to_vec()
    );
    let todo = &plan.partitions[0];
    assert_eq!(
        (todo.status, todo.action),
        (TreeConflictStatus::AdoptLocal, ExchangeAction::KeepLocal)
    );
    assert_eq!(
        todo.local_version,
        tree_version_id(TreePartition::Todo, &local.todo)
    );
    assert_eq!(
        todo.merged_version.as_deref(),
        Some(todo.local_version.as_str())
    );
    let system = &plan.partitions[1];
    assert_eq!(
        (system.status, system.action),
        (TreeConflictStatus::Conflict, ExchangeAction::Conflict)
    );
    assert!(system.merged.is_none() && system.merged_version.is_none());
    assert!(!system.diff_marks.is_empty());
    let memory = &plan.partitions[2];
    assert_eq!(memory.status, TreeConflictStatus::AutoMerged);
    assert_eq!(memory.action, ExchangeAction::ApplyMerged);
    let merged = memory.merged.as_ref().map(|ns| ns.len()).unwrap_or(0);
    assert_eq!(merged, 4);
    assert_eq!(
        memory.merged_version.as_deref(),
        memory
            .merged
            .as_ref()
            .map(|ns| tree_version_id(TreePartition::Memory, ns))
            .as_deref()
    );
    assert_eq!(plan.conflicts, vec![TreePartition::System]);
}

#[test]
fn exchange_plan_unchanged_identical_and_adopt_remote() {
    let base = three(ab(), ab(), ab());
    let plan = plan_exchange(&base, &base, &base);
    assert!(plan.conflicts.is_empty());
    for item in &plan.partitions {
        assert_eq!(item.status, TreeConflictStatus::Unchanged);
        assert_eq!(item.action, ExchangeAction::None);
        assert_eq!(item.base_version, item.local_version);
        assert_eq!(item.local_version, item.remote_version);
    }
    let changed = vec![node("A", None, 0), node("B", None, 1), node("C", None, 2)];
    let same = three(changed.clone(), changed.clone(), changed.clone());
    let plan = plan_exchange(&base, &same, &same);
    for item in &plan.partitions {
        assert_eq!(item.status, TreeConflictStatus::Identical);
        assert_eq!(item.action, ExchangeAction::None);
    }
    let remote = three(ab(), ab(), changed);
    let plan = plan_exchange(&base, &base, &remote);
    let memory = &plan.partitions[2];
    assert_eq!(
        (memory.status, memory.action),
        (TreeConflictStatus::AdoptRemote, ExchangeAction::ApplyRemote)
    );
    assert_eq!(
        memory.merged_version.as_deref(),
        Some(memory.remote_version.as_str())
    );
}

#[test]
fn delete_linkage_disappears_only_when_no_other_difference() {
    let deleted = vec!["C".to_string()];
    let system_base = vec![node("P", None, 0)];
    let system_local = vec![dead("P")];
    let system_remote = vec![node("P", None, 0), node("C", Some("P"), 0)];
    let memory_base = ab();
    let memory_local = vec![
        node("A", None, 0),
        node("B", None, 1),
        node("C", None, 2),
        node("D", None, 3),
    ];
    let memory_remote = vec![node("B", None, 0), node("A", None, 1)];
    let partitions = vec![
        LinkagePartition {
            partition: TreePartition::System,
            base: system_base.clone(),
            local: system_local.clone(),
            remote: system_remote.clone(),
        },
        LinkagePartition {
            partition: TreePartition::Memory,
            base: memory_base.clone(),
            local: memory_local.clone(),
            remote: memory_remote.clone(),
        },
    ];
    let conflicts = vec![
        ("content".to_string(), "C".to_string()),
        ("schedule".to_string(), "C".to_string()),
        ("content".to_string(), "A".to_string()),
        ("structure".to_string(), "C".to_string()),
    ];
    let out = plan_delete_linkage(&deleted, &partitions, &conflicts);
    assert_eq!(out.deleted_cards, vec!["C".to_string()]);
    assert!(out.partitions[0].disappeared);
    assert_eq!(
        out.partitions[0].before_status,
        TreeConflictStatus::Conflict
    );
    assert_eq!(
        out.partitions[0].after_status,
        TreeConflictStatus::AdoptLocal
    );
    assert!(!out.partitions[1].disappeared);
    assert_eq!(out.partitions[1].after_status, TreeConflictStatus::Conflict);
    assert_eq!(out.cancelled_conflicts, vec![0, 1]);
}
