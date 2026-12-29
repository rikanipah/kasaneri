//! 相对顺序回归：插入、删除导致的绝对位置变化不等于重排。
use super::*;

fn tree(ids: &[(&str, i64)]) -> Vec<TreeNode> {
    ids.iter()
        .map(|(id, order)| TreeNode {
            id: (*id).to_owned(),
            parent: None,
            order: *order,
            deleted: false,
        })
        .collect()
}

#[test]
fn common_deletion_with_shift_is_identical() {
    let base = tree(&[("A", 0), ("B", 1)]);
    let local = tree(&[("A", 0)]);
    let remote = tree(&[("A", 1)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Identical);
    assert_eq!(r.merged, Some(local));
}

#[test]
fn insert_vs_delete_does_not_mark_shifted_siblings() {
    let base = tree(&[("A", 0), ("B", 1)]);
    let local = tree(&[("C", 0), ("A", 1), ("B", 2)]);
    let remote = tree(&[("A", 0)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert_eq!(
        r.diff_marks
            .iter()
            .map(|m| (m.id.as_str(), m.reason))
            .collect::<Vec<_>>(),
        vec![
            ("B", DiffReason::RemoteDeleted),
            ("C", DiffReason::LocalAdded)
        ]
    );
}

#[test]
fn true_inversion_marks_both_ends_including_unchanged_number() {
    let base = tree(&[("A", 0), ("B", 1)]);
    let local = tree(&[("A", 0), ("B", 1), ("C", 2)]);
    let remote = tree(&[("B", -1), ("A", 0)]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert_eq!(
        r.diff_marks
            .iter()
            .filter(|m| m.reason == DiffReason::Reordered)
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["A", "B"]
    );
}

#[test]
fn different_parents_are_not_compared_for_order() {
    let mut base = tree(&[("A", 0), ("B", 1)]);
    base[1].parent = Some("A".into());
    let mut local = base.clone();
    local[0].order = 2;
    let r = judge_tree_conflict(TreePartition::Memory, &base, &local, &base);
    assert_eq!(r.status, TreeConflictStatus::Unchanged);
}
