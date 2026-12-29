//! 单分区树结构三路判断的 JSON 适配层（供桌面/安卓共用；纯函数、无 IO、无 unsafe、不 panic）。
//! 输入：`{"partition":"todo|system|memory","base":[节点],"local":[节点],"remote":[节点]}`，
//! 节点为 `{"id":string,"parent":string|null,"order":int,"deleted":bool}`，缺省 `parent=null`、`order=0`、`deleted=false`。
//! 输出 camelCase：`partition`、`status`、`merged`、`diffMarks`、`issues`，与 `TreeConflictReport` 完整一一对应。
#[cfg(test)]
#[path = "tree_conflict_json_tests.rs"]
mod tests;

#[path = "tree_conflict_exchange.rs"]
pub mod exchange;
#[path = "tree_conflict_exchange_json.rs"]
mod exchange_json;
#[path = "tree_conflict_write.rs"]
pub mod write;
pub use exchange_json::tree_conflict_exchange_json;
#[cfg(test)]
#[path = "tree_conflict_exchange_json_tests.rs"]
mod exchange_json_tests;
#[cfg(test)]
#[path = "tree_conflict_exchange_tests.rs"]
mod exchange_tests;
#[cfg(test)]
#[path = "tree_conflict_write_tests.rs"]
mod write_tests;

use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

use crate::tree_conflict::{
    judge_tree_conflict, DiffReason, NodeDiffMark, NodeState, TreeConflictReport,
    TreeConflictStatus, TreeIssue, TreeNode, TreePartition, TreeSide,
};

const JS_MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const INPUT_KEYS: [&str; 4] = ["partition", "base", "local", "remote"];
const NODE_KEYS: [&str; 4] = ["id", "parent", "order", "deleted"];

fn invalid(message: impl Into<String>) -> KnError {
    KnError::InvalidInput(message.into())
}

fn ensure_known_keys(obj: &Map<String, Value>, allowed: &[&str], ctx: &str) -> KnResult<()> {
    if let Some(key) = obj.keys().find(|k| !allowed.contains(&k.as_str())) {
        return Err(invalid(format!("{ctx} 含未知字段：{key}")));
    }
    Ok(())
}

fn parse_partition(value: &Value) -> KnResult<TreePartition> {
    match value.as_str() {
        Some("todo") => Ok(TreePartition::Todo),
        Some("system") => Ok(TreePartition::System),
        Some("memory") => Ok(TreePartition::Memory),
        _ => Err(invalid("partition 必须为字符串 todo / system / memory")),
    }
}

fn parse_node(value: &Value, side: &str, index: usize) -> KnResult<TreeNode> {
    let ctx = format!("{side}[{index}]");
    let obj = value
        .as_object()
        .ok_or_else(|| invalid(format!("{ctx} 必须为对象")))?;
    ensure_known_keys(obj, &NODE_KEYS, &ctx)?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{ctx}.id 必须为字符串")))?
        .to_string();
    let parent = match obj.get("parent") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err(invalid(format!("{ctx}.parent 必须为字符串或 null"))),
    };
    let order = match obj.get("order") {
        None => 0,
        Some(v) => v
            .as_i64()
            .filter(|n| (-JS_MAX_SAFE_INTEGER..=JS_MAX_SAFE_INTEGER).contains(n))
            .ok_or_else(|| invalid(format!("{ctx}.order 必须为整数")))?,
    };
    let deleted = match obj.get("deleted") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(invalid(format!("{ctx}.deleted 必须为布尔值"))),
    };
    Ok(TreeNode {
        id,
        parent,
        order,
        deleted,
    })
}

fn parse_nodes(args: &Map<String, Value>, key: &str) -> KnResult<Vec<TreeNode>> {
    let arr = args
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(format!("{key} 必须为数组")))?;
    arr.iter()
        .enumerate()
        .map(|(index, value)| parse_node(value, key, index))
        .collect()
}

fn partition_name(p: TreePartition) -> &'static str {
    match p {
        TreePartition::Todo => "todo",
        TreePartition::System => "system",
        TreePartition::Memory => "memory",
    }
}

fn status_name(s: TreeConflictStatus) -> &'static str {
    match s {
        TreeConflictStatus::Unchanged => "unchanged",
        TreeConflictStatus::AdoptLocal => "adoptLocal",
        TreeConflictStatus::AdoptRemote => "adoptRemote",
        TreeConflictStatus::Identical => "identical",
        TreeConflictStatus::AutoMerged => "autoMerged",
        TreeConflictStatus::Conflict => "conflict",
    }
}

fn side_name(s: TreeSide) -> &'static str {
    match s {
        TreeSide::Base => "base",
        TreeSide::Local => "local",
        TreeSide::Remote => "remote",
    }
}

fn reason_name(r: DiffReason) -> &'static str {
    match r {
        DiffReason::LocalAdded => "localAdded",
        DiffReason::RemoteAdded => "remoteAdded",
        DiffReason::LocalDeleted => "localDeleted",
        DiffReason::RemoteDeleted => "remoteDeleted",
        DiffReason::Moved => "moved",
        DiffReason::Reordered => "reordered",
    }
}

fn state_json(state: &NodeState) -> Value {
    match state {
        NodeState::Present { parent, order } => {
            json!({"state": "present", "parent": parent, "order": order})
        }
        NodeState::Deleted => json!({"state": "deleted"}),
        NodeState::Unseen => json!({"state": "unseen"}),
    }
}

fn node_json(node: &TreeNode) -> Value {
    json!({
        "id": node.id,
        "parent": node.parent,
        "order": node.order,
        "deleted": node.deleted,
    })
}

fn mark_json(mark: &NodeDiffMark) -> Value {
    json!({
        "id": mark.id,
        "local": state_json(&mark.local),
        "remote": state_json(&mark.remote),
        "reason": reason_name(mark.reason),
    })
}

fn issue_json(issue: &TreeIssue) -> Value {
    match issue {
        TreeIssue::DuplicateNode { side, node } => json!({
            "kind": "duplicateNode",
            "side": side_name(*side),
            "node": node,
        }),
        TreeIssue::InvalidParent { side, node, parent } => json!({
            "kind": "invalidParent",
            "side": side_name(*side),
            "node": node,
            "parent": parent,
        }),
        TreeIssue::Cycle { side, node } => json!({
            "kind": "cycle",
            "side": side_name(*side),
            "node": node,
        }),
        TreeIssue::DuplicateOrder {
            side,
            parent,
            order,
        } => json!({
            "kind": "duplicateOrder",
            "side": side_name(*side),
            "parent": parent,
            "order": order,
        }),
    }
}

fn report_json(report: &TreeConflictReport) -> Value {
    json!({
        "partition": partition_name(report.partition),
        "status": status_name(report.status),
        "merged": report.merged.as_ref().map(|nodes| nodes.iter().map(node_json).collect::<Vec<_>>()),
        "diffMarks": report.diff_marks.iter().map(mark_json).collect::<Vec<_>>(),
        "issues": report.issues.iter().map(issue_json).collect::<Vec<_>>(),
    })
}

/// 解析 JSON 入参并执行单分区三路结构判断，返回稳定 camelCase JSON 结果。
/// 非法类型、未知字段、缺失必填键或非法分区统一返回 `KnError::InvalidInput`。
pub fn judge_tree_conflict_json(args: &Value) -> KnResult<Value> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid("入参必须为 JSON 对象"))?;
    ensure_known_keys(obj, &INPUT_KEYS, "入参")?;
    let partition = obj
        .get("partition")
        .ok_or_else(|| invalid("缺少 partition"))
        .and_then(parse_partition)?;
    let base = parse_nodes(obj, "base")?;
    let local = parse_nodes(obj, "local")?;
    let remote = parse_nodes(obj, "remote")?;
    Ok(report_json(&judge_tree_conflict(
        partition, &base, &local, &remote,
    )))
}
