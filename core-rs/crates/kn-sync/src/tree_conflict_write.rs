//! 整树选择写入纯计划（无 IO）：按所选完整树输出容器、归属、父子、位置、顺序与卡片删除写入序列。
//! 桌面保留事务落盘与数据库读写；本模块只比较当前树与所选树并输出确定性写入序列。
use super::super::tree_conflict::{validate, TreeIssue, TreeNode, TreePartition, TreeSide};
use std::collections::{BTreeMap, BTreeSet};

/// 完整树节点：在判定字段之外携带归属容器、容器/卡片区分与可选标题/类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StructureNode {
    pub id: String,
    pub parent: Option<String>,
    pub order: i64,
    pub deleted: bool,
    pub container: Option<String>,
    pub is_container: bool,
    pub kind: Option<String>,
    pub title: Option<String>,
}

impl StructureNode {
    pub fn tree_node(&self) -> TreeNode {
        TreeNode {
            id: self.id.clone(),
            parent: self.parent.clone(),
            order: self.order,
            deleted: self.deleted,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteOp {
    Container {
        partition: TreePartition,
        id: String,
        parent: Option<String>,
        order: i64,
        title: Option<String>,
    },
    ContainerDelete {
        partition: TreePartition,
        id: String,
    },
    RestoreCard {
        partition: TreePartition,
        id: String,
        parent: Option<String>,
        order: i64,
        container: Option<String>,
        kind: Option<String>,
        title: Option<String>,
    },
    PlaceCard {
        partition: TreePartition,
        id: String,
        parent: Option<String>,
        order: i64,
        container: Option<String>,
    },
    RemoveCard {
        partition: TreePartition,
        id: String,
    },
    DeleteCard {
        partition: TreePartition,
        id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectionPlan {
    pub ok: bool,
    pub issues: Vec<TreeIssue>,
    pub writes: Vec<WriteOp>,
    pub deleted_cards: Vec<String>,
    pub removed_cards: Vec<String>,
    pub changed: bool,
}

fn live_map(nodes: &[StructureNode]) -> BTreeMap<&str, &StructureNode> {
    nodes
        .iter()
        .filter(|n| !n.deleted)
        .map(|n| (n.id.as_str(), n))
        .collect()
}

/// 按父链计算深度；树已校验无环，限制步数防止异常输入死循环。
fn depth_of(id: &str, map: &BTreeMap<&str, &StructureNode>) -> usize {
    let mut depth = 0usize;
    let mut cur = map.get(id).and_then(|n| n.parent.as_deref());
    while let Some(parent) = cur {
        depth += 1;
        if depth > map.len() {
            break;
        }
        cur = map.get(parent).and_then(|n| n.parent.as_deref());
    }
    depth
}

fn sorted_by_depth<'a>(
    ids: impl Iterator<Item = &'a str>,
    map: &BTreeMap<&str, &StructureNode>,
) -> Vec<&'a str> {
    let mut out: Vec<&str> = ids.collect();
    out.sort_by(|a, b| {
        depth_of(a, map)
            .cmp(&depth_of(b, map))
            .then_with(|| a.cmp(b))
    });
    out
}

fn title_changed(current: &StructureNode, selected: &StructureNode) -> bool {
    match (&selected.title, &current.title) {
        (Some(target), Some(existing)) => target != existing,
        (Some(_), None) => true,
        _ => false,
    }
}

/// 生成整树选择写入计划。所选树存在结构问题时不输出写入，仅返回问题列表。
pub fn plan_selection(
    partition: TreePartition,
    current: &[StructureNode],
    selected: &[StructureNode],
) -> SelectionPlan {
    let selected_tree: Vec<TreeNode> = selected.iter().map(StructureNode::tree_node).collect();
    let mut issues = Vec::new();
    validate(TreeSide::Local, &selected_tree, &mut issues);
    if !issues.is_empty() {
        return SelectionPlan {
            ok: false,
            issues,
            writes: Vec::new(),
            deleted_cards: Vec::new(),
            removed_cards: Vec::new(),
            changed: false,
        };
    }
    let current_live = live_map(current);
    let selected_live = live_map(selected);
    let selected_by_id: BTreeMap<&str, &StructureNode> =
        selected.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut writes = Vec::new();
    let mut deleted_cards: Vec<String> = Vec::new();
    let mut removed_cards: Vec<String> = Vec::new();

    // 1. 容器：新建/恢复/移动/改名，父容器先于子容器。
    let container_ids: Vec<&str> = selected_live
        .values()
        .filter(|n| n.is_container)
        .map(|n| n.id.as_str())
        .collect();
    for id in sorted_by_depth(container_ids.into_iter(), &selected_live) {
        let Some(node) = selected_live.get(id) else {
            continue;
        };
        let current_node = current_live.get(id).copied();
        let needs = match current_node {
            None => true,
            Some(cur) => {
                cur.parent != node.parent || cur.order != node.order || title_changed(cur, node)
            }
        };
        if needs {
            writes.push(WriteOp::Container {
                partition,
                id: node.id.clone(),
                parent: node.parent.clone(),
                order: node.order,
                title: node.title.clone(),
            });
        }
    }

    // 2. 恢复所选树中当前不存在的活卡片（含容器/归属/父子/顺序）。
    let restore_ids: Vec<&str> = selected_live
        .values()
        .filter(|n| !n.is_container && !current_live.contains_key(n.id.as_str()))
        .map(|n| n.id.as_str())
        .collect();
    for id in sorted_by_depth(restore_ids.into_iter(), &selected_live) {
        let Some(node) = selected_live.get(id) else {
            continue;
        };
        writes.push(WriteOp::RestoreCard {
            partition,
            id: node.id.clone(),
            parent: node.parent.clone(),
            order: node.order,
            container: node.container.clone(),
            kind: node.kind.clone(),
            title: node.title.clone(),
        });
    }

    // 3. 已存活但归属、父子或顺序变化的卡片；父卡先于子卡。
    let place_ids: Vec<&str> = selected_live
        .values()
        .filter(|n| !n.is_container)
        .filter(|n| {
            current_live.get(n.id.as_str()).is_some_and(|cur| {
                cur.parent != n.parent || cur.order != n.order || cur.container != n.container
            })
        })
        .map(|n| n.id.as_str())
        .collect();
    for id in sorted_by_depth(place_ids.into_iter(), &selected_live) {
        let Some(node) = selected_live.get(id) else {
            continue;
        };
        writes.push(WriteOp::PlaceCard {
            partition,
            id: node.id.clone(),
            parent: node.parent.clone(),
            order: node.order,
            container: node.container.clone(),
        });
    }

    // 4. 当前存活但所选树已移除的卡片：待办分区视为卡片删除；其他分区视为移出/取消分类。
    let mut remove_ids: Vec<&str> = Vec::new();
    let mut delete_ids: Vec<&str> = Vec::new();
    for node in current_live.values().filter(|n| !n.is_container) {
        if selected_live.contains_key(node.id.as_str()) {
            continue;
        }
        let explicit_delete = selected_by_id
            .get(node.id.as_str())
            .is_some_and(|n| n.deleted);
        if explicit_delete
            || (partition == TreePartition::Todo && !selected_by_id.contains_key(node.id.as_str()))
        {
            delete_ids.push(node.id.as_str());
        } else if partition != TreePartition::Todo {
            remove_ids.push(node.id.as_str());
        }
    }
    remove_ids.sort_unstable();
    for id in remove_ids {
        if let Some(node) = current_live.get(id) {
            writes.push(WriteOp::RemoveCard {
                partition,
                id: node.id.clone(),
            });
            removed_cards.push(node.id.clone());
        }
    }
    delete_ids.sort_unstable();
    for id in delete_ids {
        if let Some(node) = current_live.get(id) {
            writes.push(WriteOp::DeleteCard {
                partition,
                id: node.id.clone(),
            });
            deleted_cards.push(node.id.clone());
        }
    }

    // 5. 当前存活但所选树已移除/删除的容器，子容器先于父容器。
    let mut container_delete_ids: Vec<&str> = current_live
        .values()
        .filter(|n| n.is_container)
        .filter(|n| {
            !selected_live.contains_key(n.id.as_str())
                || selected_by_id.get(n.id.as_str()).is_some_and(|s| s.deleted)
        })
        .map(|n| n.id.as_str())
        .collect();
    container_delete_ids.sort_by(|a, b| {
        depth_of(b, &current_live)
            .cmp(&depth_of(a, &current_live))
            .then_with(|| a.cmp(b))
    });
    for id in container_delete_ids {
        if let Some(node) = current_live.get(id) {
            writes.push(WriteOp::ContainerDelete {
                partition,
                id: node.id.clone(),
            });
        }
    }

    let changed = !writes.is_empty();
    SelectionPlan {
        ok: true,
        issues: Vec::new(),
        writes,
        deleted_cards,
        removed_cards,
        changed,
    }
}

/// 供测试或调用方统计所选树中所有活卡片 id（与写入计划共用完整树约定）。
pub fn live_card_ids(nodes: &[StructureNode]) -> BTreeSet<String> {
    nodes
        .iter()
        .filter(|n| !n.deleted && !n.is_container)
        .map(|n| n.id.clone())
        .collect()
}
