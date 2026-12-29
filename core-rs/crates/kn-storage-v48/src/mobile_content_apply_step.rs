//! 内容应用版本步骤计划：删除/恢复判定、来源与附件阻塞、待办起点与排程写入，并给出按序写入清单。
use crate::mobile_conflict_decision_read::js_truthy;
use crate::mobile_content_apply::placement_plan;
use crate::mobile_content_receive_validate::valid_todo_start;
use crate::mobile_content_store::js_trim;
use crate::mobile_content_write_capture::{candidates, VersionHash};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};

const NODE_INVALID: &str = "内容应用节点无效。";
const STEP_INVALID: &str = "内容应用步骤参数无效。";

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn optional_string(value: Option<&str>) -> Value {
    value.map_or(Value::Null, |text| Value::String(text.to_owned()))
}

fn local_version_writes(node_id: &str, version_id: &str) -> Vec<Value> {
    vec![
        json!({
            "type": "writeLocalVersion",
            "nodeId": node_id,
            "versionId": version_id,
            "appliedVersionId": version_id,
        }),
        json!({"type": "deleteDirtyNode", "nodeId": node_id}),
    ]
}

fn result_plan(
    result: Value,
    writes: Vec<Value>,
    deferred: Option<&str>,
    placement: Option<&Value>,
) -> Value {
    json!({
        "decision": "result",
        "result": result,
        "writes": writes,
        "deferredSource": optional_string(deferred),
        "placement": placement.cloned().unwrap_or(Value::Null),
    })
}

fn pending(reason: &str) -> Value {
    json!({"status": "pending", "reason": reason})
}

fn placement_summary(plan: &Value) -> Value {
    json!({
        "folderId": plan.get("folderId").cloned().unwrap_or(Value::Null),
        "priority": plan.get("priority").cloned().unwrap_or(Value::Null),
    })
}

/// 新建卡首次写入时的待办起点写入：不可用标记、初始排程行与原始起点凭据。
fn todo_start_writes(node_id: &str, head_id: &str, value: &Value, snapshot: &Value) -> Vec<Value> {
    let ascending = snapshot
        .get("ascending")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let local_clear = snapshot
        .get("localClear")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let unavailable = snapshot.get("unavailable").is_some_and(js_truthy);
    let existing_seed = snapshot.get("existingSeed").is_some_and(js_truthy);
    let reading_exists = snapshot
        .get("readingStateExists")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let Some(obj) = value.as_object() else {
        return Vec::new();
    };
    if !ascending || obj.get("kind").and_then(Value::as_str) == Some("folder") || local_clear {
        return Vec::new();
    }
    let Some(seed) = obj.get("todoStart").and_then(Value::as_object) else {
        return vec![json!({
            "type": "setSetting",
            "key": format!("todoStartUnavailable:{node_id}"),
            "value": true,
        })];
    };
    if !valid_todo_start(head_id, obj) {
        return vec![json!({
            "type": "setSetting",
            "key": format!("todoStartUnavailable:{node_id}"),
            "value": true,
        })];
    }
    if reading_exists {
        return Vec::new();
    }
    let due = seed.get("due").cloned().unwrap_or(Value::Null);
    let origin = seed.get("origin").cloned().unwrap_or(Value::Null);
    let mut writes = vec![json!({
        "type": "insertTodoStart",
        "nodeId": node_id,
        "due": due,
    })];
    if !unavailable {
        writes.push(json!({
            "type": "setSetting",
            "key": format!("todoOrigin:{node_id}"),
            "value": origin,
        }));
        if !existing_seed && !local_clear {
            writes.push(json!({
                "type": "setSetting",
                "key": format!("todoStart:{node_id}"),
                "value": {"due": due, "origin": origin},
            }));
        }
    }
    writes
}

fn schedule_writes(node_id: &str, schedule: Option<&Value>) -> Vec<Value> {
    let Some(obj) = schedule.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut writes = Vec::new();
    if let Some(review) = obj.get("review").filter(|value| value.is_number()) {
        writes.push(json!({
            "type": "setReviewEnabled",
            "nodeId": node_id,
            "enabled": review,
        }));
    }
    if let Some(reading) = obj.get("reading").filter(|value| value.is_number()) {
        writes.push(json!({
            "type": "setReadingEnabled",
            "nodeId": node_id,
            "enabled": reading,
        }));
    }
    writes
}

fn deletion_plan(args: &Value, node_id: &str, head_id: &str) -> Value {
    if node_id == "folder:unfiled" {
        return result_plan(pending("deletion"), Vec::new(), None, None);
    }
    let current = args.get("current").filter(|value| value.is_object());
    let guard = args.get("guard").filter(|value| !value.is_null());
    let guard_head = guard
        .and_then(|value| value.get("head"))
        .and_then(Value::as_str);
    let history_ok = args
        .get("historyOk")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if current.is_some() && guard_head == Some(head_id) && !history_ok {
        return result_plan(pending("deletion"), Vec::new(), None, None);
    }
    let has_children = current
        .and_then(|value| value.get("hasChildren"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if has_children {
        let ids = string_list(args.get("liveChildIds"));
        return result_plan(
            json!({"status": "pending", "reason": "children", "ids": ids}),
            Vec::new(),
            None,
            None,
        );
    }
    let mut writes = Vec::new();
    if guard.is_some_and(js_truthy) {
        writes.push(json!({
            "type": "deleteSetting",
            "key": format!("syncDeletionGuard:{node_id}"),
        }));
    }
    if current.is_some() {
        writes.push(json!({"type": "removeSyncedNode", "nodeId": node_id}));
    }
    writes.extend(local_version_writes(node_id, head_id));
    result_plan(
        json!({"status": "applied", "versionId": head_id}),
        writes,
        None,
        None,
    )
}

/// 缺失来源是否已死：无缺父且唯一头为删除墓碑，或无版本且节点已彻底清除。
fn source_is_dead(source: Option<&serde_json::Map<String, Value>>) -> bool {
    if let Some(dead) = source
        .and_then(|item| item.get("dead"))
        .and_then(Value::as_bool)
    {
        return dead;
    }
    let missing = source
        .and_then(|item| item.get("missing"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if missing > 0 {
        return false;
    }
    match source
        .and_then(|item| item.get("heads"))
        .and_then(Value::as_array)
    {
        Some(heads) if heads.len() == 1 => matches!(heads[0].get("value"), Some(Value::Null)),
        Some(heads) if heads.is_empty() => source
            .and_then(|item| item.get("purged"))
            .is_some_and(js_truthy),
        _ => false,
    }
}

/// 正文变更判定：显式布尔优先，否则由当前正文/答案与目标值逐字段比较。
fn content_changed(args: &Value, current: Option<&Value>, value: &Value) -> bool {
    if let Some(flag) = args.get("contentChanged").and_then(Value::as_bool) {
        return flag;
    }
    let (Some(current), Some(target)) = (current, value.as_object()) else {
        return false;
    };
    let field = |key: &str| target.get(key).and_then(Value::as_str);
    current.get("content").and_then(Value::as_str) != field("content")
        || current.get("answer").and_then(Value::as_str) != field("answer")
}

/// 版本应用步骤计划：head 已选定且非 current 后，一次性判定剩余分支并输出有序写入。
pub fn plan_content_apply_step(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(NODE_INVALID))?;
    let head = args
        .get("head")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid(STEP_INVALID))?;
    let head_id = head
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(STEP_INVALID))?
        .to_owned();
    let value = head.get("value").cloned().unwrap_or(Value::Null);
    if value.is_null() {
        return Ok(deletion_plan(args, node_id, &head_id));
    }
    let current = args.get("current").filter(|item| item.is_object());
    let stored = args.get("stored").filter(|item| item.is_object());
    let purged = args.get("purged").and_then(Value::as_bool).unwrap_or(false);
    let allow_purged = args
        .get("allowPurged")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let restoring = current.is_none() && stored.is_some();
    if !purged {
        if let Some(previous) = args.get("previous").filter(|item| item.is_object()) {
            let parents = head.get("parents").cloned().unwrap_or_else(|| json!([]));
            let previous_value = previous.get("value").cloned().unwrap_or(Value::Null);
            let list = candidates(version_hash, node_id, &parents, &previous_value)?;
            if list.iter().any(|candidate| candidate == &head_id) {
                return Ok(result_plan(
                    json!({"status": "applied", "versionId": head_id}),
                    local_version_writes(node_id, &head_id),
                    None,
                    None,
                ));
            }
        }
    }
    let Some(obj) = value.as_object() else {
        return Ok(result_plan(pending("invalid-text"), Vec::new(), None, None));
    };
    let text_field = |key: &str| obj.get(key).and_then(Value::as_str);
    let (Some(title), Some(_), Some(_)) = (
        text_field("title"),
        text_field("content"),
        text_field("answer"),
    ) else {
        return Ok(result_plan(pending("invalid-text"), Vec::new(), None, None));
    };
    let current_title = current
        .and_then(|item| item.get("title"))
        .and_then(Value::as_str);
    if current_title != Some(title) && js_trim(title).is_empty() {
        return Ok(result_plan(pending("invalid-text"), Vec::new(), None, None));
    }
    let placement_args = args.get("placement").and_then(Value::as_object);
    let ascending = placement_args
        .and_then(|item| item.get("ascending"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let transition_blocked = placement_args
        .and_then(|item| item.get("transitionBlocked"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let path = placement_args.and_then(|item| item.get("path"));
    let stored_kind = stored
        .and_then(|item| item.get("kind"))
        .and_then(Value::as_str)
        .filter(|kind| !kind.is_empty());
    let placement_plan_value = placement_plan(
        node_id,
        &value,
        stored_kind,
        ascending,
        transition_blocked,
        path,
    );
    if placement_plan_value.get("status").and_then(Value::as_str) != Some("ok") {
        return Ok(result_plan(placement_plan_value, Vec::new(), None, None));
    }
    let placement = placement_summary(&placement_plan_value);
    let mut effective_source = obj.get("sourceId").cloned().unwrap_or(Value::Null);
    let mut deferred: Option<String> = None;
    if let Some(source_id) = obj.get("sourceId").and_then(Value::as_str) {
        let source = args.get("source").and_then(Value::as_object);
        let exists = source
            .and_then(|item| item.get("exists"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !exists {
            if string_list(args.get("deferrableSources"))
                .iter()
                .any(|id| id == source_id)
            {
                deferred = Some(source_id.to_owned());
            } else if source_is_dead(source) {
                effective_source = Value::Null;
            } else {
                return Ok(result_plan(
                    json!({"status": "pending", "reason": "source", "ids": [source_id]}),
                    Vec::new(),
                    None,
                    Some(&placement),
                ));
            }
        }
    }
    let attachments = string_list(args.get("attachments"));
    if !attachments.is_empty() {
        return Ok(result_plan(
            json!({"status": "pending", "reason": "attachment", "ids": attachments}),
            Vec::new(),
            deferred.as_deref(),
            Some(&placement),
        ));
    }
    if purged && !allow_purged {
        return Ok(result_plan(
            pending("restore"),
            Vec::new(),
            deferred.as_deref(),
            Some(&placement),
        ));
    }
    let has_transition = args
        .get("hasTransition")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let current_kind = current
        .and_then(|item| item.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let content_changed = content_changed(args, current, &value);
    let reading_point_save = current.is_some() && current_kind != "folder" && content_changed;
    let mut write = vec![json!({"type": "writeSyncedNode", "restore": restoring})];
    if has_transition {
        write.push(json!({"type": "kindTransition"}));
    }
    if stored.is_none() && !purged {
        if let Some(snapshot) = args.get("todoStart").filter(|item| item.is_object()) {
            write.extend(todo_start_writes(node_id, &head_id, &value, snapshot));
        }
    }
    write.push(json!({"type": "movePoints"}));
    let mut tail = Vec::new();
    if !restoring && !has_transition {
        tail.push(json!({"type": "applyAdjustment"}));
    }
    tail.extend(schedule_writes(node_id, args.get("deletedSchedule")));
    tail.extend(local_version_writes(node_id, &head_id));
    Ok(json!({
        "decision": "write",
        "result": {"status": "applied", "versionId": head_id},
        "placement": placement,
        "effectiveSourceId": effective_source,
        "readingPointSave": reading_point_save,
        "write": write,
        "tail": tail,
        "deferredSource": optional_string(deferred.as_deref()),
    }))
}

#[cfg(test)]
#[path = "mobile_content_apply_step_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mobile_content_apply_step_guard_tests.rs"]
mod guard_tests;
