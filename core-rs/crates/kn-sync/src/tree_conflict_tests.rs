//! 9.1 单分区三方结构判断用例：纯新增合并、相对顺序、基准墓碑、失效父节点、重复、成环与删除/未见过区分。
use super::*;
fn node(id: &str, parent: Option<&str>, order: i64) -> TreeNode {
    TreeNode {
        id: id.to_string(),
        parent: parent.map(str::to_string),
        order,
        deleted: false,
    }
}
fn tree(items: &[(&str, Option<&str>, i64)]) -> Vec<TreeNode> {
    items
        .iter()
        .map(|&(id, parent, order)| node(id, parent, order))
        .collect()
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
    tree(&[("A", None, 0), ("B", None, 1)])
}
fn live_ids(r: &TreeConflictReport) -> Vec<&str> {
    let mut ids: Vec<&str> = r.merged.iter().flatten().map(|n| n.id.as_str()).collect();
    ids.sort_unstable();
    ids
}
fn ordered_ids(r: &TreeConflictReport) -> Vec<&str> {
    let mut nodes: Vec<&TreeNode> = r.merged.iter().flatten().collect();
    nodes.sort_by_key(|n| n.order);
    nodes.iter().map(|n| n.id.as_str()).collect()
}
fn merged_node<'a>(r: &'a TreeConflictReport, id: &str) -> Option<&'a TreeNode> {
    r.merged
        .as_deref()
        .and_then(|ns| ns.iter().find(|n| n.id == id))
}
fn mark<'a>(r: &'a TreeConflictReport, id: &str) -> Option<&'a NodeDiffMark> {
    r.diff_marks.iter().find(|m| m.id == id)
}
fn present(parent: Option<&str>, order: i64) -> NodeState {
    NodeState::Present {
        parent: parent.map(str::to_string),
        order,
    }
}
#[test]
fn unchanged_when_both_sides_equal_base() {
    let base = ab();
    let r = judge_tree_conflict(TreePartition::Todo, &base, &base, &base);
    assert_eq!(r.status, TreeConflictStatus::Unchanged);
    assert_eq!(live_ids(&r), vec!["A", "B"]);
    assert!(r.diff_marks.is_empty() && r.issues.is_empty());
}
#[test]
fn only_one_side_modified_is_adopted_including_delete() {
    let base = ab();
    let local = tree(&[("A", None, 0), ("B", None, 1), ("C", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &base);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::AdoptLocal, vec!["A", "B", "C"])
    );
    let r = judge_tree_conflict(TreePartition::Todo, &base, &base, &local);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::AdoptRemote, vec!["A", "B", "C"])
    );
    let deleted = vec![node("A", None, 0), dead("B")];
    let r = judge_tree_conflict(TreePartition::System, &base, &deleted, &base);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::AdoptLocal, vec!["A"])
    );
}
#[test]
fn both_modified_to_same_result_is_identical() {
    let base = ab();
    let local = tree(&[("A", None, 0), ("B", None, 1), ("C", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &local);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::Identical, vec!["A", "B", "C"])
    );
    // 双方均删除：一侧墓碑、另一侧完整快照不再列出，最终结果相同。
    let (tomb, absent) = (vec![node("A", None, 0), dead("B")], tree(&[("A", None, 0)]));
    let r = judge_tree_conflict(TreePartition::Memory, &base, &tomb, &absent);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::Identical, vec!["A"])
    );
}
#[test]
fn pure_additions_on_both_sides_auto_merge() {
    let base = ab();
    let local = tree(&[("A", None, 0), ("B", None, 1), ("C", None, 2)]);
    let remote = tree(&[("A", None, 0), ("B", None, 1), ("D", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::AutoMerged);
    assert_eq!(ordered_ids(&r), vec!["A", "B", "C", "D"]);
    // 对调两侧结果一致（确定性）。
    let swapped = judge_tree_conflict(TreePartition::Todo, &base, &remote, &local);
    assert_eq!(swapped.merged, r.merged);
}
#[test]
fn pure_additions_keep_relative_position_under_same_parent() {
    let base = tree(&[("A", None, 0), ("B", None, 10)]);
    let local = tree(&[("A", None, 0), ("B", None, 10), ("C", None, 20)]);
    let remote = tree(&[("A", None, 0), ("D", None, 5), ("B", None, 10)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::AutoMerged);
    assert_eq!(ordered_ids(&r), vec!["A", "D", "B", "C"]);
    let orders: Vec<i64> = ["A", "D", "B", "C"]
        .iter()
        .filter_map(|id| merged_node(&r, id).map(|n| n.order))
        .collect();
    assert_eq!(orders, vec![0, 1, 2, 3]);
}
#[test]
fn pure_additions_include_new_folders_and_children() {
    let base = tree(&[("A", None, 0)]);
    let local = tree(&[("A", None, 0), ("F1", None, 1), ("C", Some("F1"), 0)]);
    let remote = tree(&[
        ("A", None, 0),
        ("F2", None, 1),
        ("D", Some("F2"), 0),
        ("E", Some("A"), 0),
    ]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::AutoMerged);
    assert_eq!(live_ids(&r), vec!["A", "C", "D", "E", "F1", "F2"]);
    assert_eq!(
        merged_node(&r, "C").map(|n| n.parent.clone()),
        Some(Some("F1".into()))
    );
    assert_eq!(
        merged_node(&r, "D").map(|n| n.parent.clone()),
        Some(Some("F2".into()))
    );
    assert!(merged_node(&r, "E").is_some_and(|n| n.parent.as_deref() == Some("A")));
    // 根层基准仅 A(0)：F1、F2 同槽按 id 对称归并，排在 A 之后。
    assert!(merged_node(&r, "F1").is_some_and(|n| n.parent.is_none() && n.order == 1));
    assert!(merged_node(&r, "F2").is_some_and(|n| n.parent.is_none() && n.order == 2));
}
#[test]
fn pure_addition_vs_move_reorder_or_delete_is_conflict() {
    let base = ab();
    let local_add = tree(&[("A", None, 0), ("B", None, 1), ("C", None, 2)]);
    let remote_move = tree(&[("A", None, 0), ("B", Some("A"), 0)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local_add, &remote_move);
    assert_eq!(
        (r.status, r.merged.is_none()),
        (TreeConflictStatus::Conflict, true)
    );
    let remote_reorder = tree(&[("B", None, 0), ("A", None, 1)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local_add, &remote_reorder);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "B").is_some_and(|m| m.reason == DiffReason::Reordered));
    let remote_delete = vec![node("A", None, 0), dead("B")];
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local_add, &remote_delete);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "B").is_some_and(|m| m.reason == DiffReason::RemoteDeleted));
    assert!(mark(&r, "C").is_some_and(|m| m.reason == DiffReason::LocalAdded));
}
#[test]
fn delete_parent_concurrent_with_child_add_is_conflict() {
    let base = tree(&[("P", None, 0)]);
    let local = vec![dead("P")];
    let remote = tree(&[("P", None, 0), ("C", Some("P"), 0)]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "P").is_some_and(|m| m.reason == DiffReason::LocalDeleted));
    assert!(mark(&r, "C").is_some_and(|m| m.reason == DiffReason::RemoteAdded));
}
#[test]
fn unseen_is_not_deletion_and_never_existed_tombstone_is_adopted() {
    // 一端从未拥有另一端新增的卡片，不等于删除。
    let base = tree(&[("A", None, 0)]);
    let local = tree(&[("A", None, 0), ("X", Some("A"), 0)]);
    let remote = tree(&[("A", None, 0), ("Y", Some("A"), 0)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(
        (r.status, ordered_ids(&r)),
        (TreeConflictStatus::AutoMerged, vec!["A", "X", "Y"])
    );
    // 本机明确删除从未存在的 X，对端未见过：仅本机修改，删除生效。
    let local = vec![node("A", None, 0), dead("X")];
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &base);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::AdoptLocal, vec!["A"])
    );
}
#[test]
fn explicit_delete_vs_unseen_live_add_is_conflict() {
    let base = tree(&[("A", None, 0)]);
    let local = vec![node("A", None, 0), dead("X")];
    let remote = tree(&[("A", None, 0), ("X", None, 1)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let x = mark(&r, "X");
    assert!(x.is_some_and(|m| m.reason == DiffReason::LocalDeleted
        && m.local == NodeState::Deleted
        && m.remote == present(None, 1)));
}
#[test]
fn same_new_id_with_different_placement_is_conflict() {
    let base = tree(&[("A", None, 0)]);
    let local = tree(&[("A", None, 0), ("C", Some("A"), 0)]);
    let remote = tree(&[("A", None, 0), ("C", None, 1)]);
    let r = judge_tree_conflict(TreePartition::Memory, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "C").is_some_and(|m| m.reason == DiffReason::Moved));
    // 同父但相对槽位不同：本机插在 A、B 之间，对端排在 B 之后。
    let (local, remote) = (
        tree(&[("A", None, 0), ("C", None, 1), ("B", None, 2)]),
        tree(&[("A", None, 0), ("B", None, 1), ("C", None, 2)]),
    );
    let r = judge_tree_conflict(TreePartition::Memory, &ab(), &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "C").is_some_and(|m| m.reason == DiffReason::Reordered));
}
#[test]
fn base_tombstone_is_compared_and_blocks_pure_add_revival() {
    // 基准既有墓碑：一侧复活为活节点即修改，不算纯新增。
    let base = vec![node("A", None, 0), dead("X")];
    let local = tree(&[("A", None, 0), ("X", None, 1), ("C", None, 2)]);
    let remote = tree(&[("A", None, 0), ("D", None, 1)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let x = mark(&r, "X");
    assert!(x.is_some_and(|m| m.local == present(None, 1) && m.remote == NodeState::Deleted));
    // 仅一侧复活、另一侧维持基准：按单方修改采纳。
    let revived = tree(&[("A", None, 0), ("X", None, 1)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &revived, &base);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::AdoptLocal, vec!["A", "X"])
    );
    // 一侧原样携带基准墓碑、另一侧省略（视为仍删除）：墓碑未改动，可纯新增合并且结果不含墓碑。
    let local = vec![node("A", None, 0), dead("X"), node("C", None, 1)];
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::AutoMerged, vec!["A", "C", "D"])
    );
    let omitted = tree(&[("A", None, 0)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &omitted, &base);
    assert_eq!(
        (r.status, live_ids(&r)),
        (TreeConflictStatus::Unchanged, vec!["A"])
    );
}
#[test]
fn insertion_renumbering_is_pure_add_and_merges_by_relative_order() {
    // 本机在 A 前插入 X 导致 A、B 序号整体平移，仍是纯新增；对端末尾追加 D。
    let base = ab();
    let front = tree(&[("X", None, 0), ("A", None, 1), ("B", None, 2)]);
    let remote = tree(&[("A", None, 0), ("B", None, 1), ("D", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &front, &remote);
    assert_eq!(
        (r.status, ordered_ids(&r)),
        (TreeConflictStatus::AutoMerged, vec!["X", "A", "B", "D"])
    );
    let swapped = judge_tree_conflict(TreePartition::Todo, &base, &remote, &front);
    assert_eq!(swapped.merged, r.merged);
    // 本机在 A、B 之间插入 Y 并平移 B，对端末尾追加 D。
    let local = tree(&[("A", None, 0), ("Y", None, 1), ("B", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(
        (r.status, ordered_ids(&r)),
        (TreeConflictStatus::AutoMerged, vec!["A", "Y", "B", "D"])
    );
    // 两侧都在 A 前插入并整体平移：按 id 对称归并，不依赖哪侧为「本机」。
    let remote_front = tree(&[("Z", None, 0), ("A", None, 1), ("B", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &front, &remote_front);
    assert_eq!(
        (r.status, ordered_ids(&r)),
        (TreeConflictStatus::AutoMerged, vec!["X", "Z", "A", "B"])
    );
    let swapped = judge_tree_conflict(TreePartition::Todo, &base, &remote_front, &front);
    assert_eq!(swapped.merged, r.merged);
}
#[test]
fn reorder_with_addition_is_conflict_not_pure_add() {
    let base = ab();
    let local = tree(&[("B", None, 0), ("A", None, 1), ("C", None, 2)]);
    let remote = tree(&[("A", None, 0), ("B", None, 1), ("D", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "B").is_some_and(|m| m.reason == DiffReason::Reordered));
    assert!(mark(&r, "C").is_some_and(|m| m.reason == DiffReason::LocalAdded));
}
#[test]
fn shared_new_node_placement_and_order_consistency() {
    // 同一新增 X 两侧相对位置相同但绝对序号不同（对端另有 Z 平移）：可合并，共享节点只出现一次。
    let base = ab();
    let local = tree(&[("A", None, 0), ("X", None, 1), ("B", None, 2)]);
    let remote = tree(&[
        ("Z", None, 0),
        ("A", None, 1),
        ("X", None, 2),
        ("B", None, 3),
    ]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &remote);
    assert_eq!(
        (r.status, ordered_ids(&r)),
        (TreeConflictStatus::AutoMerged, vec!["Z", "A", "X", "B"])
    );
    // 同槽内共享新增相对先后相反：位置歧义，判冲突。
    let base = tree(&[("A", None, 0)]);
    let local = tree(&[("A", None, 0), ("X", None, 1), ("Y", None, 2)]);
    let remote = tree(&[("A", None, 0), ("Y", None, 1), ("X", None, 2)]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    assert!(mark(&r, "X").is_some_and(|m| m.reason == DiffReason::Reordered));
    assert!(mark(&r, "Y").is_some_and(|m| m.reason == DiffReason::Reordered));
}
#[test]
fn exclusive_additions_in_same_slot_interleave_symmetrically() {
    let base = tree(&[("A", None, 0)]);
    let local = tree(&[("A", None, 0), ("X", None, 1), ("Y", None, 2)]);
    let remote = tree(&[("A", None, 0), ("M", None, 1), ("N", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Memory, &base, &local, &remote);
    assert_eq!(
        (r.status, ordered_ids(&r)),
        (
            TreeConflictStatus::AutoMerged,
            vec!["A", "M", "N", "X", "Y"]
        )
    );
    let swapped = judge_tree_conflict(TreePartition::Memory, &base, &remote, &local);
    assert_eq!(swapped.merged, r.merged);
}
#[test]
fn cycle_reports_only_cycle_members_not_tail() {
    let base = tree(&[("A", None, 0)]);
    let local = tree(&[
        ("D", Some("A"), 0),
        ("A", Some("B"), 0),
        ("B", Some("C"), 0),
        ("C", Some("A"), 0),
    ]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &base);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let cycles: Vec<&str> = r
        .issues
        .iter()
        .filter_map(|i| match i {
            TreeIssue::Cycle { node, .. } => Some(node.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(cycles, vec!["A", "B", "C"]);
}
#[test]
fn existing_node_placement_difference_marks_both_sides() {
    let base = tree(&[("A", None, 0), ("B", None, 1), ("C", None, 2)]);
    let local = tree(&[("A", None, 0), ("C", None, 1), ("B", None, 2)]);
    let remote = tree(&[("A", Some("B"), 0), ("B", None, 1), ("C", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let c = mark(&r, "C");
    assert!(c.is_some_and(|m| m.reason == DiffReason::Reordered
        && m.local == present(None, 1)
        && m.remote == present(None, 2)));
    let a = mark(&r, "A");
    assert!(a.is_some_and(|m| m.reason == DiffReason::Moved
        && m.local == present(None, 0)
        && m.remote == present(Some("B"), 0)));
    assert!(mark(&r, "B").is_some());
}
#[test]
fn invalid_parent_dangling_or_tombstoned_is_reported_as_conflict() {
    let base = ab();
    let local = tree(&[("A", None, 0), ("B", None, 1), ("C", Some("ghost"), 0)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &base);
    assert_eq!(
        (r.status, r.merged.is_none()),
        (TreeConflictStatus::Conflict, true)
    );
    let issue = TreeIssue::InvalidParent {
        side: TreeSide::Local,
        node: "C".to_string(),
        parent: "ghost".to_string(),
    };
    assert!(r.issues.contains(&issue));
    // 父节点是墓碑同样失效。
    let local = vec![node("A", None, 0), dead("B"), node("C", Some("B"), 0)];
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &base);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let issue = TreeIssue::InvalidParent {
        side: TreeSide::Local,
        node: "C".to_string(),
        parent: "B".to_string(),
    };
    assert!(r.issues.contains(&issue));
}
#[test]
fn duplicate_node_and_duplicate_order_are_reported() {
    let base = ab();
    let local = tree(&[("A", None, 0), ("A", None, 1), ("B", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &base);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let issue = TreeIssue::DuplicateNode {
        side: TreeSide::Local,
        node: "A".to_string(),
    };
    assert!(r.issues.contains(&issue));
    // 新增节点与基准兄弟同父同序：重复顺序，不自动合并。
    let local = tree(&[("A", None, 0), ("B", None, 1), ("C", None, 1)]);
    let remote = tree(&[("A", None, 0), ("B", None, 1), ("D", None, 2)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let issue = TreeIssue::DuplicateOrder {
        side: TreeSide::Local,
        parent: None,
        order: 1,
    };
    assert!(r.issues.contains(&issue));
}
#[test]
fn cycle_and_self_parent_are_reported() {
    let base = ab();
    let local = tree(&[("A", Some("B"), 0), ("B", Some("A"), 0)]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &base);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    for node in ["A", "B"] {
        let issue = TreeIssue::Cycle {
            side: TreeSide::Local,
            node: node.to_string(),
        };
        assert!(r.issues.contains(&issue));
    }
    let local = tree(&[("A", Some("A"), 0), ("B", None, 1)]);
    let r = judge_tree_conflict(TreePartition::System, &base, &local, &base);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let issue = TreeIssue::Cycle {
        side: TreeSide::Local,
        node: "A".to_string(),
    };
    assert!(r.issues.contains(&issue));
}
#[test]
fn base_issues_are_never_ignored() {
    let base = tree(&[("A", Some("missing"), 0)]);
    let r = judge_tree_conflict(TreePartition::Todo, &base, &base, &base);
    assert_eq!(r.status, TreeConflictStatus::Conflict);
    let issue = TreeIssue::InvalidParent {
        side: TreeSide::Base,
        node: "A".to_string(),
        parent: "missing".to_string(),
    };
    assert!(r.issues.contains(&issue));
}
#[test]
fn merged_siblings_are_unique_and_ordered_under_each_parent() {
    let base = tree(&[("R", None, 0), ("A", Some("R"), 0), ("B", Some("R"), 1)]);
    let local = tree(&[
        ("R", None, 0),
        ("A", Some("R"), 0),
        ("B", Some("R"), 1),
        ("C", Some("R"), 2),
    ]);
    let remote = tree(&[
        ("R", None, 0),
        ("A", Some("R"), 0),
        ("B", Some("R"), 1),
        ("D", Some("R"), 2),
    ]);
    let r = judge_tree_conflict(TreePartition::Memory, &base, &local, &remote);
    assert_eq!(r.status, TreeConflictStatus::AutoMerged);
    let mut per_parent: BTreeMap<Option<String>, Vec<i64>> = BTreeMap::new();
    for n in r.merged.iter().flatten() {
        per_parent
            .entry(n.parent.clone())
            .or_default()
            .push(n.order);
    }
    for orders in per_parent.values_mut() {
        orders.sort_unstable();
        let expected: Vec<i64> = (0..orders.len() as i64).collect();
        assert_eq!(*orders, expected);
    }
}
