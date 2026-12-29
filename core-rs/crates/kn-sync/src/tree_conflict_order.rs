//! 同父相对次序和差异节点计算。
use super::{classify, state_of, NodeDiffMark, NodeState, States};
use std::collections::{BTreeMap, BTreeSet};

/// 只有两侧都在同一父节点下的兄弟才可比较次序。按左侧排序后，
/// 右侧序号小于前缀最大值或大于后缀最小值的节点恰好参与逆序。
/// 两次扫描覆盖逆序两端，包括绝对序号未变的节点。总耗时 O(n log n)。
pub(super) fn different_ids<'a>(left: &'a States, right: &'a States) -> BTreeSet<&'a str> {
    let mut changed = BTreeSet::new();
    let mut groups = BTreeMap::<Option<&str>, Vec<(i64, i64, &str)>>::new();
    for id in left.keys().chain(right.keys()).collect::<BTreeSet<_>>() {
        match (state_of(left, id), state_of(right, id)) {
            (
                NodeState::Present {
                    parent: lp,
                    order: l,
                },
                NodeState::Present {
                    parent: rp,
                    order: r,
                },
            ) if lp == rp => {
                groups.entry(lp.as_deref()).or_default().push((*l, *r, id));
            }
            (a, b) if a != b => {
                changed.insert(id.as_str());
            }
            _ => {}
        }
    }
    for mut siblings in groups.into_values() {
        siblings.sort_unstable();
        let mut max = i64::MIN;
        for &(_, r, id) in &siblings {
            if r < max {
                changed.insert(id);
            }
            max = max.max(r);
        }
        let mut min = i64::MAX;
        for &(_, r, id) in siblings.iter().rev() {
            if r > min {
                changed.insert(id);
            }
            min = min.min(r);
        }
    }
    changed
}

pub(super) fn diff_marks(local: &States, remote: &States) -> Vec<NodeDiffMark> {
    different_ids(local, remote)
        .into_iter()
        .map(|id| {
            let (l, r) = (state_of(local, id), state_of(remote, id));
            NodeDiffMark {
                id: id.to_owned(),
                local: l.clone(),
                remote: r.clone(),
                reason: classify(l, r),
            }
        })
        .collect()
}
