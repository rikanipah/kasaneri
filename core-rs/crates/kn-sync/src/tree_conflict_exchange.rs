//! 三分区整树交换纯函数（无 IO）：完整树版本标识、三路交换计划与删除裁决联动。
//! 版本标识按分区与规范化节点集合（id、parent、order、deleted）排序后取 SHA-256，与输入顺序无关。
use super::super::tree_conflict::{
    judge_tree_conflict, DiffReason, NodeDiffMark, TreeConflictStatus, TreeIssue, TreeNode,
    TreePartition,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

pub const PARTITIONS: [TreePartition; 3] = [
    TreePartition::Todo,
    TreePartition::System,
    TreePartition::Memory,
];

pub fn partition_name(partition: TreePartition) -> &'static str {
    match partition {
        TreePartition::Todo => "todo",
        TreePartition::System => "system",
        TreePartition::Memory => "memory",
    }
}

fn node_key(node: &TreeNode) -> (&str, Option<&str>, i64, bool) {
    (
        node.id.as_str(),
        node.parent.as_deref(),
        node.order,
        node.deleted,
    )
}

/// 规范化完整树版本标识：节点按 id/parent/order/deleted 排序，JSON 数组稳定编码后取 SHA-256。
pub fn tree_version_id(partition: TreePartition, nodes: &[TreeNode]) -> String {
    let mut sorted: Vec<&TreeNode> = nodes.iter().collect();
    sorted.sort_by(|a, b| node_key(a).cmp(&node_key(b)));
    let rows: Vec<serde_json::Value> = sorted
        .iter()
        .map(|n| serde_json::json!([n.id, n.parent, n.order, n.deleted]))
        .collect();
    let payload = serde_json::json!(["ir-tree-v1", partition_name(partition), rows]);
    let text = serde_json::to_string(&payload).unwrap_or_default();
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// 三棵完整树快照：按分区名索引，缺省为空树。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ThreeTrees {
    pub todo: Vec<TreeNode>,
    pub system: Vec<TreeNode>,
    pub memory: Vec<TreeNode>,
}

impl ThreeTrees {
    pub fn get(&self, partition: TreePartition) -> &[TreeNode] {
        match partition {
            TreePartition::Todo => &self.todo,
            TreePartition::System => &self.system,
            TreePartition::Memory => &self.memory,
        }
    }
}

/// 交换动作：接收端应保留本机、采用对端、采用自动合并结果，或保留冲突。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExchangeAction {
    None,
    KeepLocal,
    ApplyRemote,
    ApplyMerged,
    Conflict,
}

pub fn action_name(action: ExchangeAction) -> &'static str {
    match action {
        ExchangeAction::None => "none",
        ExchangeAction::KeepLocal => "keepLocal",
        ExchangeAction::ApplyRemote => "applyRemote",
        ExchangeAction::ApplyMerged => "applyMerged",
        ExchangeAction::Conflict => "conflict",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionExchange {
    pub partition: TreePartition,
    pub base_version: String,
    pub local_version: String,
    pub remote_version: String,
    pub status: TreeConflictStatus,
    pub action: ExchangeAction,
    pub merged: Option<Vec<TreeNode>>,
    pub merged_version: Option<String>,
    pub diff_marks: Vec<NodeDiffMark>,
    pub issues: Vec<TreeIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExchangePlan {
    pub partitions: Vec<PartitionExchange>,
    pub conflicts: Vec<TreePartition>,
}

/// 三分区整树交换计划：逐分区完整树三路判断并给出接收端动作与各版本标识。
pub fn plan_exchange(base: &ThreeTrees, local: &ThreeTrees, remote: &ThreeTrees) -> ExchangePlan {
    let mut partitions = Vec::with_capacity(PARTITIONS.len());
    let mut conflicts = Vec::new();
    for partition in PARTITIONS {
        let (b, l, r) = (
            base.get(partition),
            local.get(partition),
            remote.get(partition),
        );
        let report = judge_tree_conflict(partition, b, l, r);
        let action = match report.status {
            TreeConflictStatus::Unchanged | TreeConflictStatus::Identical => ExchangeAction::None,
            TreeConflictStatus::AdoptLocal => ExchangeAction::KeepLocal,
            TreeConflictStatus::AdoptRemote => ExchangeAction::ApplyRemote,
            TreeConflictStatus::AutoMerged => ExchangeAction::ApplyMerged,
            TreeConflictStatus::Conflict => ExchangeAction::Conflict,
        };
        if action == ExchangeAction::Conflict {
            conflicts.push(partition);
        }
        let merged_version = report
            .merged
            .as_ref()
            .map(|nodes| tree_version_id(partition, nodes));
        partitions.push(PartitionExchange {
            partition,
            base_version: tree_version_id(partition, b),
            local_version: tree_version_id(partition, l),
            remote_version: tree_version_id(partition, r),
            status: report.status,
            action,
            merged: report.merged,
            merged_version,
            diff_marks: report.diff_marks,
            issues: report.issues,
        });
    }
    ExchangePlan {
        partitions,
        conflicts,
    }
}

/// 删除裁决联动输入的其他分区三路快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkagePartition {
    pub partition: TreePartition,
    pub base: Vec<TreeNode>,
    pub local: Vec<TreeNode>,
    pub remote: Vec<TreeNode>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionLinkage {
    pub partition: TreePartition,
    pub before_status: TreeConflictStatus,
    pub after_status: TreeConflictStatus,
    pub disappeared: bool,
    pub merged: Option<Vec<TreeNode>>,
    pub diff_marks: Vec<NodeDiffMark>,
    pub issues: Vec<TreeIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteLinkage {
    pub deleted_cards: Vec<String>,
    pub partitions: Vec<PartitionLinkage>,
    pub cancelled_conflicts: Vec<usize>,
}

fn strip_deleted(nodes: &[TreeNode], deleted: &BTreeSet<&str>) -> Vec<TreeNode> {
    nodes
        .iter()
        .filter(|n| !deleted.contains(n.id.as_str()))
        .cloned()
        .collect()
}

/// 删除裁决联动：卡片确已删除后，从其他分区三路快照移除该卡并重判；
/// 只因该卡而起的整树冲突消失，仍有其他差异则保留。内容/排程待决冲突按索引取消。
pub fn plan_delete_linkage(
    deleted_cards: &[String],
    partitions: &[LinkagePartition],
    conflicts: &[(String, String)],
) -> DeleteLinkage {
    let deleted: BTreeSet<&str> = deleted_cards.iter().map(String::as_str).collect();
    let mut out = Vec::with_capacity(partitions.len());
    for item in partitions {
        let before = judge_tree_conflict(item.partition, &item.base, &item.local, &item.remote);
        let (base, local, remote) = (
            strip_deleted(&item.base, &deleted),
            strip_deleted(&item.local, &deleted),
            strip_deleted(&item.remote, &deleted),
        );
        let after = judge_tree_conflict(item.partition, &base, &local, &remote);
        let disappeared = before.status == TreeConflictStatus::Conflict
            && after.status != TreeConflictStatus::Conflict;
        out.push(PartitionLinkage {
            partition: item.partition,
            before_status: before.status,
            after_status: after.status,
            disappeared,
            merged: after.merged,
            diff_marks: after.diff_marks,
            issues: after.issues,
        });
    }
    let cancelled_conflicts = conflicts
        .iter()
        .enumerate()
        .filter(|(_, (kind, node_id))| {
            (kind == "content" || kind == "schedule") && deleted.contains(node_id.as_str())
        })
        .map(|(index, _)| index)
        .collect();
    DeleteLinkage {
        deleted_cards: deleted_cards.to_vec(),
        partitions: out,
        cancelled_conflicts,
    }
}

/// 供调用方把 TreePartition 转为 JSON 分区名（与 tree_conflict_json 一致）。
pub fn diff_reason_name(reason: DiffReason) -> &'static str {
    match reason {
        DiffReason::LocalAdded => "localAdded",
        DiffReason::RemoteAdded => "remoteAdded",
        DiffReason::LocalDeleted => "localDeleted",
        DiffReason::RemoteDeleted => "remoteDeleted",
        DiffReason::Moved => "moved",
        DiffReason::Reordered => "reordered",
    }
}
