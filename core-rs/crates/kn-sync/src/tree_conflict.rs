//! 单分区树结构三路判断纯函数（无 IO、无整库跨桥，对齐 09-同步 9.1 / 9.6）；输入为共同基准与两侧完整快照：
//! - 快照完整：基准中存在而该侧未列出按该侧已删除处理；非基准节点未列出即「未见过」（不是删除）。
//! - 墓碑（`deleted = true`）为明确删除，基准既有墓碑同样参与比较，不得被复活为纯新增。
//! - 同父兄弟按相对顺序判定：新增导致原有节点整体序号平移不算修改，相对先后改变才算重排。
//! - 仅双方纯新增且互不矛盾时自动合并；重复、失效父节点、成环或同父同序一律判冲突。
#[path = "tree_conflict_order.rs"]
mod order;
#[cfg(test)]
#[path = "tree_conflict_order_tests.rs"]
mod order_tests;
use order::{diff_marks, different_ids};
#[cfg(test)]
#[path = "tree_conflict_tests.rs"]
mod tests;
use std::collections::{BTreeMap, BTreeSet};
pub(super) type States = BTreeMap<String, NodeState>;
/// 结构分区：待办树 / 体系树 / 记忆树（三个独立整树裁决单位）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreePartition {
    Todo,
    System,
    Memory,
}
/// 分区树节点。`parent = None` 为根层；`deleted = true` 时为墓碑，忽略 `parent` / `order`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeNode {
    pub id: String,
    pub parent: Option<String>,
    pub order: i64,
    pub deleted: bool,
}
/// 某侧对单个节点的规范化状态：存在、明确删除（或基准存在而快照已不列出）、从未见过。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeState {
    Present { parent: Option<String>, order: i64 },
    Deleted,
    Unseen,
}
/// 差异原因：本机/对端新增、本机/对端删除、移动（父不同）、重排（同父顺序不同）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffReason {
    LocalAdded,
    RemoteAdded,
    LocalDeleted,
    RemoteDeleted,
    Moved,
    Reordered,
}
/// 差异节点标记：该节点在两侧的状态与差异原因（供左右两侧标红与删除差异标注）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeDiffMark {
    pub id: String,
    pub local: NodeState,
    pub remote: NodeState,
    pub reason: DiffReason,
}
/// 问题所属快照。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeSide {
    Base,
    Local,
    Remote,
}
/// 快照结构问题。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TreeIssue {
    DuplicateNode {
        side: TreeSide,
        node: String,
    },
    InvalidParent {
        side: TreeSide,
        node: String,
        parent: String,
    },
    Cycle {
        side: TreeSide,
        node: String,
    },
    DuplicateOrder {
        side: TreeSide,
        parent: Option<String>,
        order: i64,
    },
}
/// 三路判断结论：未改 / 仅本机改 / 仅对端改 / 结果相同 / 纯新增自动合并 / 整树冲突。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeConflictStatus {
    Unchanged,
    AdoptLocal,
    AdoptRemote,
    Identical,
    AutoMerged,
    Conflict,
}
/// 判断结果。`merged` 仅非冲突时给出活节点（`deleted = false`）；`diff_marks` 仅冲突时给出。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeConflictReport {
    pub partition: TreePartition,
    pub status: TreeConflictStatus,
    pub merged: Option<Vec<TreeNode>>,
    pub diff_marks: Vec<NodeDiffMark>,
    pub issues: Vec<TreeIssue>,
}
/// 基准分解：活节点、既有墓碑与全部基准 id。
struct BaseInfo<'a> {
    live: BTreeMap<&'a str, &'a TreeNode>,
    tombstones: BTreeSet<&'a str>,
    ids: BTreeSet<&'a str>,
}
/// 新增节点在所属父节点基准兄弟间的相对槽位（按该侧相对顺序计算，不依赖绝对序号）。
struct Placement<'a> {
    node: &'a TreeNode,
    slot: usize,
}
static UNSEEN: NodeState = NodeState::Unseen;
pub(super) fn state_of<'a>(map: &'a BTreeMap<String, NodeState>, id: &str) -> &'a NodeState {
    map.get(id).unwrap_or(&UNSEEN)
}
fn live_map(nodes: &[TreeNode]) -> BTreeMap<&str, &TreeNode> {
    let mut map = BTreeMap::new();
    for n in nodes.iter().filter(|n| !n.deleted) {
        map.entry(n.id.as_str()).or_insert(n);
    }
    map
}
fn live_nodes(nodes: &[TreeNode]) -> Vec<TreeNode> {
    let mut out: Vec<TreeNode> = nodes.iter().filter(|n| !n.deleted).cloned().collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}
fn base_info(base: &[TreeNode]) -> BaseInfo<'_> {
    let mut info = BaseInfo {
        live: BTreeMap::new(),
        tombstones: BTreeSet::new(),
        ids: BTreeSet::new(),
    };
    for n in base {
        info.ids.insert(n.id.as_str());
        if n.deleted {
            info.tombstones.insert(n.id.as_str());
        } else {
            info.live.entry(n.id.as_str()).or_insert(n);
        }
    }
    info
}
fn base_states(info: &BaseInfo<'_>) -> BTreeMap<String, NodeState> {
    let mut map = BTreeMap::new();
    for n in info.live.values() {
        map.insert(n.id.clone(), present_state(n));
    }
    for id in &info.tombstones {
        map.entry((*id).to_string()).or_insert(NodeState::Deleted);
    }
    map
}
fn present_state(n: &TreeNode) -> NodeState {
    NodeState::Present {
        parent: n.parent.clone(),
        order: n.order,
    }
}
fn normalized(nodes: &[TreeNode], base_ids: &BTreeSet<&str>) -> BTreeMap<String, NodeState> {
    let mut map = BTreeMap::new();
    for n in nodes {
        let state = if n.deleted {
            NodeState::Deleted
        } else {
            present_state(n)
        };
        map.entry(n.id.clone()).or_insert(state);
    }
    for id in base_ids {
        map.entry((*id).to_string()).or_insert(NodeState::Deleted);
    }
    map
}
pub(super) fn classify(local: &NodeState, remote: &NodeState) -> DiffReason {
    match (local, remote) {
        (NodeState::Present { .. }, NodeState::Unseen) => DiffReason::LocalAdded,
        (NodeState::Unseen, NodeState::Present { .. }) => DiffReason::RemoteAdded,
        (NodeState::Deleted, _) => DiffReason::LocalDeleted,
        (_, NodeState::Deleted) => DiffReason::RemoteDeleted,
        (NodeState::Present { parent: lp, .. }, NodeState::Present { parent: rp, .. })
            if lp != rp =>
        {
            DiffReason::Moved
        }
        _ => DiffReason::Reordered,
    }
}
pub(crate) fn validate(side: TreeSide, nodes: &[TreeNode], issues: &mut Vec<TreeIssue>) {
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for n in nodes {
        *counts.entry(n.id.as_str()).or_insert(0) += 1;
    }
    for (id, _) in counts.iter().filter(|(_, c)| **c > 1) {
        issues.push(TreeIssue::DuplicateNode {
            side,
            node: (*id).to_string(),
        });
    }
    let live = live_map(nodes);
    for (id, n) in &live {
        if let Some(parent) = &n.parent {
            if parent != id && !live.contains_key(parent.as_str()) {
                issues.push(TreeIssue::InvalidParent {
                    side,
                    node: (*id).to_string(),
                    parent: parent.clone(),
                });
            }
        }
    }
    // 三色标记线性成环检测：每个节点至多入路径一次；命中「在途」节点即环，仅标记环内成员。
    let mut color: BTreeMap<&str, u8> = BTreeMap::new();
    for &start in live.keys() {
        let mut path: Vec<&str> = Vec::new();
        let mut cur = Some(start);
        while let Some(id) = cur.filter(|id| color.get(id).copied().unwrap_or(0) == 0) {
            color.insert(id, 1);
            path.push(id);
            cur = live
                .get(id)
                .and_then(|n| n.parent.as_deref())
                .filter(|p| live.contains_key(p));
        }
        if let Some(id) = cur.filter(|id| color.get(id).copied() == Some(1)) {
            let at = path.iter().position(|&x| x == id).unwrap_or(0);
            for &member in path.get(at..).unwrap_or(&[]) {
                issues.push(TreeIssue::Cycle {
                    side,
                    node: member.to_string(),
                });
            }
        }
        for id in path {
            color.insert(id, 2);
        }
    }
    let mut orders: BTreeMap<(Option<&str>, i64), usize> = BTreeMap::new();
    for n in live.values() {
        *orders.entry((n.parent.as_deref(), n.order)).or_insert(0) += 1;
    }
    for ((parent, order), _) in orders.iter().filter(|(_, c)| **c > 1) {
        issues.push(TreeIssue::DuplicateOrder {
            side,
            parent: parent.map(str::to_string),
            order: *order,
        });
    }
}
/// 基准同父兄弟在各侧按相对顺序排列后是否仍与基准先后一致（忽略整体序号平移）。
fn relative_order_preserved(
    base_live: &BTreeMap<&str, &TreeNode>,
    side_live: &BTreeMap<&str, &TreeNode>,
) -> bool {
    let mut groups: BTreeMap<Option<&str>, Vec<&str>> = BTreeMap::new();
    for (id, b) in base_live {
        groups.entry(b.parent.as_deref()).or_default().push(*id);
    }
    for mut seq in groups.into_values() {
        seq.sort_by_key(|id| base_live.get(id).map_or(i64::MAX, |n| n.order));
        let mut side_seq = seq.clone();
        side_seq.sort_by_key(|id| side_live.get(id).map_or(i64::MAX, |n| n.order));
        if seq != side_seq {
            return false;
        }
    }
    true
}
fn is_pure_add(
    base: &BaseInfo<'_>,
    side_nodes: &[TreeNode],
    side_live: &BTreeMap<&str, &TreeNode>,
) -> bool {
    // 基准活节点须保留且父节点不变；基准墓碑不得被复活；该侧不得新增墓碑；基准相对顺序不变。
    let kept = base
        .live
        .iter()
        .all(|(id, b)| side_live.get(id).is_some_and(|n| n.parent == b.parent));
    let revived = base.tombstones.iter().any(|id| side_live.contains_key(id));
    let new_tomb = side_nodes
        .iter()
        .any(|n| n.deleted && !base.tombstones.contains(n.id.as_str()));
    kept && !revived && !new_tomb && relative_order_preserved(&base.live, side_live)
}
/// 计算该侧每个新增节点的相对槽位：同父基准兄弟中排在其前者个数（按该侧相对顺序二分）。
fn new_placements<'a>(
    base: &BaseInfo<'a>,
    side_live: &BTreeMap<&'a str, &'a TreeNode>,
) -> BTreeMap<&'a str, Placement<'a>> {
    let mut base_children: BTreeMap<Option<&'a str>, Vec<(i64, &'a str)>> = BTreeMap::new();
    for (id, n) in side_live {
        if base.live.contains_key(id) {
            base_children
                .entry(n.parent.as_deref())
                .or_default()
                .push((n.order, *id));
        }
    }
    for list in base_children.values_mut() {
        list.sort_unstable();
    }
    let mut out = BTreeMap::new();
    for (id, n) in side_live {
        if base.ids.contains(id) {
            continue;
        }
        let list: &[(i64, &str)] = base_children
            .get(&n.parent.as_deref())
            .map_or(&[], Vec::as_slice);
        let slot = list.partition_point(|(o, _)| *o < n.order);
        out.insert(*id, Placement { node: n, slot });
    }
    out
}
/// 对称归并两段互斥（无共享 id）的新增序列：每次取 id 较小者为头，保持各自内部顺序。
fn merge_exclusive<'a>(left: &[&'a TreeNode], right: &[&'a TreeNode], out: &mut Vec<&'a TreeNode>) {
    let (mut i, mut j) = (0, 0);
    while i < left.len() || j < right.len() {
        let take_left = match (left.get(i), right.get(j)) {
            (Some(a), Some(b)) => a.id <= b.id,
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (None, None) => break,
        };
        let pick = if take_left { left.get(i) } else { right.get(j) };
        out.extend(pick);
        if take_left {
            i += 1;
        } else {
            j += 1;
        }
    }
}
/// 合并同一槽位两侧新增：共享 id 为锚点，两侧共享子序列先后须一致，否则位置歧义返回 `None`。
fn merge_slot<'a>(local: &[&'a TreeNode], remote: &[&'a TreeNode]) -> Option<Vec<&'a TreeNode>> {
    let shared = |a: &[&'a TreeNode], b: &[&'a TreeNode]| -> Vec<String> {
        let ids: BTreeSet<&str> = b.iter().map(|n| n.id.as_str()).collect();
        a.iter()
            .filter(|n| ids.contains(n.id.as_str()))
            .map(|n| n.id.clone())
            .collect()
    };
    let (shared_local, shared_remote) = (shared(local, remote), shared(remote, local));
    if shared_local != shared_remote {
        return None;
    }
    let mut out: Vec<&'a TreeNode> = Vec::new();
    let (mut li, mut ri) = (0, 0);
    for anchor in &shared_local {
        let l_start = li;
        while local.get(li).is_some_and(|n| &n.id != anchor) {
            li += 1;
        }
        let r_start = ri;
        while remote.get(ri).is_some_and(|n| &n.id != anchor) {
            ri += 1;
        }
        merge_exclusive(&local[l_start..li], &remote[r_start..ri], &mut out);
        out.extend(local.get(li));
        li += 1;
        ri += 1;
    }
    merge_exclusive(&local[li..], &remote[ri..], &mut out);
    Some(out)
}
/// 合并双方纯新增：基准兄弟保持基准先后，新节点插入各自相对槽位（同槽按锚点对齐、独有按 id 对称归并），
/// 同一新增 id 两侧父节点、槽位或共享先后不一致返回 `None`；结果各父兄弟顺序重编号为 `0..n-1`。
fn merge_pure_adds<'a>(
    base_live: &BTreeMap<&'a str, &'a TreeNode>,
    local_new: &BTreeMap<&'a str, Placement<'a>>,
    remote_new: &BTreeMap<&'a str, Placement<'a>>,
) -> Option<Vec<TreeNode>> {
    for (id, lp) in local_new {
        if let Some(rp) = remote_new.get(id) {
            if lp.node.parent != rp.node.parent || lp.slot != rp.slot {
                return None;
            }
        }
    }
    let mut base_children: BTreeMap<Option<&'a str>, Vec<&'a TreeNode>> = BTreeMap::new();
    for b in base_live.values() {
        base_children
            .entry(b.parent.as_deref())
            .or_default()
            .push(*b);
    }
    for list in base_children.values_mut() {
        list.sort_by_key(|n| n.order);
    }
    type SlotGroups<'a> =
        BTreeMap<(Option<&'a str>, usize), (Vec<&'a TreeNode>, Vec<&'a TreeNode>)>;
    let mut groups: SlotGroups<'a> = BTreeMap::new();
    for (src, is_remote) in [(local_new, false), (remote_new, true)] {
        for p in src.values() {
            let g = groups
                .entry((p.node.parent.as_deref(), p.slot))
                .or_default();
            if is_remote {
                g.1.push(p.node);
            } else {
                g.0.push(p.node);
            }
        }
    }
    for (l, r) in groups.values_mut() {
        l.sort_by_key(|n| n.order);
        r.sort_by_key(|n| n.order);
    }
    let mut parents: BTreeSet<Option<&'a str>> = base_children.keys().copied().collect();
    parents.extend(groups.keys().map(|(p, _)| *p));
    let mut out = Vec::new();
    for parent in parents {
        let base_list: &[&TreeNode] = base_children.get(&parent).map_or(&[], Vec::as_slice);
        let mut siblings: Vec<&TreeNode> = Vec::new();
        for slot in 0..=base_list.len() {
            if let Some((l, r)) = groups.get(&(parent, slot)) {
                siblings.extend(merge_slot(l, r)?);
            }
            siblings.extend(base_list.get(slot));
        }
        for (idx, n) in siblings.into_iter().enumerate() {
            out.push(TreeNode {
                id: n.id.clone(),
                parent: n.parent.clone(),
                order: idx as i64,
                deleted: false,
            });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Some(out)
}
/// 单分区三方结构判断。纯函数：无 IO、无全局状态、结果只取决于入参。
pub fn judge_tree_conflict(
    partition: TreePartition,
    base: &[TreeNode],
    local: &[TreeNode],
    remote: &[TreeNode],
) -> TreeConflictReport {
    let mut issues = Vec::new();
    validate(TreeSide::Base, base, &mut issues);
    validate(TreeSide::Local, local, &mut issues);
    validate(TreeSide::Remote, remote, &mut issues);
    let info = base_info(base);
    let base_norm = base_states(&info);
    let local_norm = normalized(local, &info.ids);
    let remote_norm = normalized(remote, &info.ids);
    let marks = diff_marks(&local_norm, &remote_norm);
    let local_live = live_map(local);
    let remote_live = live_map(remote);
    let local_changed = !different_ids(&base_norm, &local_norm).is_empty();
    let remote_changed = !different_ids(&base_norm, &remote_norm).is_empty();
    let (status, merged) = if !issues.is_empty() {
        (TreeConflictStatus::Conflict, None)
    } else if !local_changed && !remote_changed {
        (TreeConflictStatus::Unchanged, Some(live_nodes(local)))
    } else if local_changed && !remote_changed {
        (TreeConflictStatus::AdoptLocal, Some(live_nodes(local)))
    } else if !local_changed && remote_changed {
        (TreeConflictStatus::AdoptRemote, Some(live_nodes(remote)))
    } else if marks.is_empty() {
        (TreeConflictStatus::Identical, Some(live_nodes(local)))
    } else if is_pure_add(&info, local, &local_live) && is_pure_add(&info, remote, &remote_live) {
        let local_new = new_placements(&info, &local_live);
        let remote_new = new_placements(&info, &remote_live);
        match merge_pure_adds(&info.live, &local_new, &remote_new) {
            Some(nodes) => (TreeConflictStatus::AutoMerged, Some(nodes)),
            None => (TreeConflictStatus::Conflict, None),
        }
    } else {
        (TreeConflictStatus::Conflict, None)
    };
    let conflict = status == TreeConflictStatus::Conflict;
    TreeConflictReport {
        partition,
        status,
        merged: if conflict { None } else { merged },
        diff_marks: if conflict { marks } else { Vec::new() },
        issues: if conflict { issues } else { Vec::new() },
    }
}
