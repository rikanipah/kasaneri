//! 整树交换、整树选择写入计划、删除裁决联动与结构分区归类的 JSON 适配层（纯函数、无 IO）。
use super::super::tree_conflict::TreeNode;
use super::exchange::{
    action_name, partition_name as exchange_partition_name, plan_delete_linkage, plan_exchange,
    tree_version_id, LinkagePartition, ThreeTrees,
};
use super::write::{plan_selection, SelectionPlan, StructureNode, WriteOp};
use super::{
    ensure_known_keys, invalid, issue_json, mark_json, node_json, parse_node, parse_nodes,
    parse_partition, status_name,
};
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};

const TREE_KEYS: [&str; 3] = ["todo", "system", "memory"];
const STRUCTURE_NODE_KEYS: [&str; 8] = [
    "id",
    "parent",
    "order",
    "deleted",
    "container",
    "isContainer",
    "kind",
    "title",
];

fn parse_tree_nodes(value: Option<&Value>, ctx: &str) -> KnResult<Vec<TreeNode>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(Vec::new());
    };
    let arr = value
        .as_array()
        .ok_or_else(|| invalid(format!("{ctx} 必须为数组")))?;
    arr.iter()
        .enumerate()
        .map(|(index, item)| parse_node(item, ctx, index))
        .collect()
}

fn parse_tree_set(value: Option<&Value>, ctx: &str, required: bool) -> KnResult<ThreeTrees> {
    let Some(value) = value else {
        if required {
            return Err(invalid(format!("缺少 {ctx}")));
        }
        return Ok(ThreeTrees::default());
    };
    let obj = value
        .as_object()
        .ok_or_else(|| invalid(format!("{ctx} 必须为对象")))?;
    ensure_known_keys(obj, &TREE_KEYS, ctx)?;
    Ok(ThreeTrees {
        todo: parse_tree_nodes(obj.get("todo"), &format!("{ctx}.todo"))?,
        system: parse_tree_nodes(obj.get("system"), &format!("{ctx}.system"))?,
        memory: parse_tree_nodes(obj.get("memory"), &format!("{ctx}.memory"))?,
    })
}

fn opt_string(obj: &Map<String, Value>, key: &str, ctx: &str) -> KnResult<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(invalid(format!("{ctx}.{key} 必须为字符串或 null"))),
    }
}

fn parse_structure_node(value: &Value, ctx: &str) -> KnResult<StructureNode> {
    let obj = value
        .as_object()
        .ok_or_else(|| invalid(format!("{ctx} 必须为对象")))?;
    ensure_known_keys(obj, &STRUCTURE_NODE_KEYS, ctx)?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{ctx}.id 必须为字符串")))?
        .to_string();
    let parent = opt_string(obj, "parent", ctx)?;
    let order = match obj.get("order") {
        None => 0,
        Some(v) => v
            .as_i64()
            .filter(|n| (-super::JS_MAX_SAFE_INTEGER..=super::JS_MAX_SAFE_INTEGER).contains(n))
            .ok_or_else(|| invalid(format!("{ctx}.order 必须为整数")))?,
    };
    let deleted = match obj.get("deleted") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(invalid(format!("{ctx}.deleted 必须为布尔值"))),
    };
    let container = opt_string(obj, "container", ctx)?;
    let is_container = match obj.get("isContainer") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(invalid(format!("{ctx}.isContainer 必须为布尔值"))),
    };
    let kind = opt_string(obj, "kind", ctx)?;
    let title = opt_string(obj, "title", ctx)?;
    Ok(StructureNode {
        id,
        parent,
        order,
        deleted,
        container,
        is_container,
        kind,
        title,
    })
}

fn parse_structure_nodes(obj: &Map<String, Value>, key: &str) -> KnResult<Vec<StructureNode>> {
    let arr = obj
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| invalid(format!("{key} 必须为数组")))?;
    arr.iter()
        .enumerate()
        .map(|(index, value)| parse_structure_node(value, &format!("{key}[{index}]")))
        .collect()
}

fn write_json(op: &WriteOp) -> Value {
    match op {
        WriteOp::Container {
            partition,
            id,
            parent,
            order,
            title,
        } => json!({
            "type": "container",
            "partition": exchange_partition_name(*partition),
            "id": id,
            "parent": parent,
            "order": order,
            "title": title,
        }),
        WriteOp::ContainerDelete { partition, id } => json!({
            "type": "containerDelete",
            "partition": exchange_partition_name(*partition),
            "id": id,
        }),
        WriteOp::RestoreCard {
            partition,
            id,
            parent,
            order,
            container,
            kind,
            title,
        } => json!({
            "type": "restoreCard",
            "partition": exchange_partition_name(*partition),
            "id": id,
            "parent": parent,
            "order": order,
            "container": container,
            "kind": kind,
            "title": title,
        }),
        WriteOp::PlaceCard {
            partition,
            id,
            parent,
            order,
            container,
        } => json!({
            "type": "placeCard",
            "partition": exchange_partition_name(*partition),
            "id": id,
            "parent": parent,
            "order": order,
            "container": container,
        }),
        WriteOp::RemoveCard { partition, id } => json!({
            "type": "removeCard",
            "partition": exchange_partition_name(*partition),
            "id": id,
        }),
        WriteOp::DeleteCard { partition, id } => json!({
            "type": "deleteCard",
            "partition": exchange_partition_name(*partition),
            "id": id,
        }),
    }
}

fn selection_plan_json(plan: &SelectionPlan) -> Value {
    json!({
        "ok": plan.ok,
        "issues": plan.issues.iter().map(issue_json).collect::<Vec<_>>(),
        "writes": plan.writes.iter().map(write_json).collect::<Vec<_>>(),
        "deletedCards": plan.deleted_cards,
        "removedCards": plan.removed_cards,
        "changed": plan.changed,
    })
}

/// 输入 `{"base":{...},"local":{...},"remote":{...}}`，输出三分区交换计划。
pub fn plan_tree_exchange_json(args: &Value) -> KnResult<Value> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid("入参必须为 JSON 对象"))?;
    ensure_known_keys(obj, &["base", "local", "remote"], "入参")?;
    let base = parse_tree_set(obj.get("base"), "base", false)?;
    let local = parse_tree_set(obj.get("local"), "local", true)?;
    let remote = parse_tree_set(obj.get("remote"), "remote", true)?;
    let plan = plan_exchange(&base, &local, &remote);
    let partitions: Vec<Value> = plan
        .partitions
        .iter()
        .map(|item| {
            json!({
                "partition": exchange_partition_name(item.partition),
                "baseVersion": item.base_version,
                "localVersion": item.local_version,
                "remoteVersion": item.remote_version,
                "status": status_name(item.status),
                "exchange": action_name(item.action),
                "merged": item.merged.as_ref().map(|ns| ns.iter().map(node_json).collect::<Vec<_>>()),
                "mergedVersion": item.merged_version,
                "diffMarks": item.diff_marks.iter().map(mark_json).collect::<Vec<_>>(),
                "issues": item.issues.iter().map(issue_json).collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(json!({
        "partitions": partitions,
        "conflicts": plan.conflicts.iter().map(|p| exchange_partition_name(*p)).collect::<Vec<_>>(),
    }))
}

/// 输入 `{"partition":...,"nodes":[...]}`，输出完整树版本标识。
pub fn tree_version_id_json(args: &Value) -> KnResult<Value> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid("入参必须为 JSON 对象"))?;
    ensure_known_keys(obj, &["partition", "nodes"], "入参")?;
    let partition = obj
        .get("partition")
        .ok_or_else(|| invalid("缺少 partition"))
        .and_then(parse_partition)?;
    let nodes = parse_nodes(obj, "nodes")?;
    Ok(Value::String(tree_version_id(partition, &nodes)))
}

/// 输入 `{"partition":...,"current":[...],"selected":[...]}`，输出整树选择写入计划。
pub fn plan_tree_selection_json(args: &Value) -> KnResult<Value> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid("入参必须为 JSON 对象"))?;
    ensure_known_keys(obj, &["partition", "current", "selected"], "入参")?;
    let partition = obj
        .get("partition")
        .ok_or_else(|| invalid("缺少 partition"))
        .and_then(parse_partition)?;
    let current = parse_structure_nodes(obj, "current")?;
    let selected = parse_structure_nodes(obj, "selected")?;
    Ok(selection_plan_json(&plan_selection(
        partition, &current, &selected,
    )))
}

fn parse_linkage_partition(value: &Value, ctx: &str) -> KnResult<LinkagePartition> {
    let obj = value
        .as_object()
        .ok_or_else(|| invalid(format!("{ctx} 必须为对象")))?;
    ensure_known_keys(obj, &["partition", "base", "local", "remote"], ctx)?;
    let partition = obj
        .get("partition")
        .ok_or_else(|| invalid(format!("{ctx} 缺少 partition")))
        .and_then(parse_partition)?;
    Ok(LinkagePartition {
        partition,
        base: parse_tree_nodes(obj.get("base"), &format!("{ctx}.base"))?,
        local: parse_tree_nodes(obj.get("local"), &format!("{ctx}.local"))?,
        remote: parse_tree_nodes(obj.get("remote"), &format!("{ctx}.remote"))?,
    })
}

/// 输入 `{"deletedCards":[...],"partitions":[...],"conflicts":[...]}`，输出删除裁决联动结果。
pub fn plan_tree_delete_linkage_json(args: &Value) -> KnResult<Value> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid("入参必须为 JSON 对象"))?;
    ensure_known_keys(obj, &["deletedCards", "partitions", "conflicts"], "入参")?;
    let deleted_cards: Vec<String> = match obj.get("deletedCards") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("deletedCards 必须为字符串数组"))
            })
            .collect::<KnResult<_>>()?,
        Some(_) => return Err(invalid("deletedCards 必须为数组")),
    };
    let partitions = match obj.get("partitions") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(index, item)| parse_linkage_partition(item, &format!("partitions[{index}]")))
            .collect::<KnResult<_>>()?,
        Some(_) => return Err(invalid("partitions 必须为数组")),
    };
    let conflicts: Vec<(String, String)> = match obj.get("conflicts") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                let kind = item
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let node_id = item
                    .get("nodeId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                (kind, node_id)
            })
            .collect(),
        Some(_) => return Err(invalid("conflicts 必须为数组")),
    };
    let result = plan_delete_linkage(&deleted_cards, &partitions, &conflicts);
    let partition_json: Vec<Value> = result
        .partitions
        .iter()
        .map(|item| {
            json!({
                "partition": exchange_partition_name(item.partition),
                "beforeStatus": status_name(item.before_status),
                "afterStatus": status_name(item.after_status),
                "disappeared": item.disappeared,
                "merged": item.merged.as_ref().map(|ns| ns.iter().map(node_json).collect::<Vec<_>>()),
                "diffMarks": item.diff_marks.iter().map(mark_json).collect::<Vec<_>>(),
                "issues": item.issues.iter().map(issue_json).collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(json!({
        "deletedCards": result.deleted_cards,
        "partitions": partition_json,
        "cancelledConflicts": result.cancelled_conflicts,
    }))
}

fn section_of(item: Option<&Value>) -> &'static str {
    let selected = item
        .and_then(|value| value.get("partition"))
        .filter(|value| !value.is_null())
        .or_else(|| item.and_then(|value| value.get("section")));
    match selected.and_then(Value::as_str) {
        Some("memory") => "memory",
        Some("system") => "system",
        _ => "todo",
    }
}

/// 输入 `{"items":[{"partition":...,"section":...}]}`，输出与待办/体系/记忆三分区归类结果。
pub fn plan_structure_sections_json(args: &Value) -> KnResult<Value> {
    let items = match args.get("items") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        Some(_) => return Err(invalid("items 必须为数组")),
    };
    Ok(json!({
        "sections": items.iter().map(|item| section_of(Some(item))).collect::<Vec<_>>(),
    }))
}

/// 整树扩展 JSON 操作统一分发：planTreeExchange / treeVersionId / planTreeSelection /
/// planTreeDeleteLinkage / planStructureSections。
pub fn tree_conflict_exchange_json(op: &str, args: &Value) -> KnResult<Value> {
    match op {
        "planTreeExchange" => plan_tree_exchange_json(args),
        "treeVersionId" => tree_version_id_json(args),
        "planTreeSelection" => plan_tree_selection_json(args),
        "planTreeDeleteLinkage" => plan_tree_delete_linkage_json(args),
        "planStructureSections" => plan_structure_sections_json(args),
        other => Err(invalid(format!("未知整树交换操作：{other}"))),
    }
}
