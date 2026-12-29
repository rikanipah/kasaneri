//! 内容删除接收纯计划：删除请求校验、历史状态判定、头版本合并/镜像/恢复判定与图片完整性判定。
use crate::mobile_conflict_decision_read::{js_json_value, js_strict_eq_opt, js_truthy};
use crate::mobile_content_receive_validate::is_version_id;
use crate::mobile_content_store::js_trim;
use crate::mobile_content_write::{js_safe_integer, sha256_hex};
use crate::mobile_content_write_capture::{make_content_version, VersionHash};
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const MAX_IMAGE_BYTES: f64 = 4.0 * 1024.0 * 1024.0;
const ALLOWED_VERSION_KEYS: [&str; 5] = ["id", "nodeId", "parents", "value", "createdAt"];

/// 删除接收纯计划统一分发：供存储层纯计划入口按 op 调用，未命中返回 None。
pub fn plan_content_deletion_op(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> Option<KnResult<Value>> {
    match op {
        "planContentDeletionRequest" => Some(plan_content_deletion_request(args, version_hash)),
        "planContentDeletionHistory" => Some(plan_content_deletion_history(args)),
        "planContentDeletionHead" => Some(plan_content_deletion_head(args, version_hash)),
        "planContentDeletionRestore" => Some(plan_content_deletion_restore(args, version_hash)),
        "planContentDeletionImages" => Some(plan_content_deletion_images(args)),
        _ => None,
    }
}

fn rejected_request() -> KnResult<Value> {
    Ok(json!({"request": Value::Null}))
}

fn head_decision(name: &str) -> KnResult<Value> {
    Ok(json!({"decision": name}))
}

/// 对齐 JS `/[[asset:/iu` 的单字符简单大小写折叠：s/S/ſ 等价，其余 ASCII 字母按小写比较。
fn char_folds_to(pattern: char, candidate: char) -> bool {
    if pattern == 's' {
        matches!(candidate, 's' | 'S' | '\u{017F}')
    } else if pattern.is_ascii_lowercase() {
        candidate.to_ascii_lowercase() == pattern
    } else {
        candidate == pattern
    }
}

/// 对齐桌面 `hasImageMarker`：正文或答案含对象替换符或附件引用。
pub(crate) fn has_image_marker_text(text: &str) -> bool {
    if text.contains('\u{FFFC}') {
        return true;
    }
    const TARGET: [char; 8] = ['[', '[', 'a', 's', 's', 'e', 't', ':'];
    let mut from = 0usize;
    while let Some(pos) = text[from..].find("[[") {
        let start = from + pos;
        let mut chars = text[start..].chars();
        if TARGET
            .iter()
            .all(|pattern| chars.next().is_some_and(|ch| char_folds_to(*pattern, ch)))
        {
            return true;
        }
        from = start + 1;
    }
    false
}

pub(crate) fn has_image_marker(value: &Value) -> bool {
    ["content", "answer"].iter().any(|key| {
        value
            .get(*key)
            .and_then(Value::as_str)
            .is_some_and(has_image_marker_text)
    })
}

/// 对齐桌面 `bindTodoStart`：`sha256(JSON.stringify(['todo-start-v1', id, due, origin]))`。
pub(crate) fn bind_todo_start(version_id: &str, seed: &Value) -> String {
    let due = seed.get("due").cloned().unwrap_or(Value::Null);
    let origin = seed.get("origin").cloned().unwrap_or(Value::Null);
    let payload = Value::Array(vec![
        Value::String("todo-start-v1".to_owned()),
        Value::String(version_id.to_owned()),
        due,
        origin,
    ]);
    sha256_hex(&js_json_value(&payload))
}

fn version_str<'a>(version: &'a Value, key: &str) -> Option<&'a str> {
    version.get(key).and_then(Value::as_str)
}

fn todo_checksum(version: &Value) -> Option<&Value> {
    version
        .get("value")
        .and_then(|value| value.get("todoStart"))
        .and_then(|seed| seed.get("checksum"))
}

/// 删除请求与历史摘要校验：与桌面 `deletionRequest` 同规则，返回规范化请求或 null。
fn plan_content_deletion_request(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let Some(raw) = args.get("raw").and_then(Value::as_object) else {
        return rejected_request();
    };
    let restore = match args.get("restore") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return rejected_request(),
    };
    let history_digest = match args.get("historyDigest") {
        None => None,
        Some(Value::String(text)) if is_version_id(text) => Some(text.clone()),
        Some(_) => return rejected_request(),
    };
    if raw
        .keys()
        .any(|key| !ALLOWED_VERSION_KEYS.contains(&key.as_str()))
    {
        return rejected_request();
    }
    let node_id = raw
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !js_trim(text).is_empty() && *text != "folder:unfiled");
    let id = raw
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| is_version_id(text));
    let parents = raw
        .get("parents")
        .and_then(Value::as_array)
        .filter(|items| items.len() == 1 && items[0].as_str().is_some_and(is_version_id));
    let value_ok = matches!(raw.get("value"), Some(Value::Null));
    let created_at = js_safe_integer(raw.get("createdAt")).filter(|value| *value >= 0);
    let (Some(node_id), Some(id), Some(parents), true, Some(created_at)) =
        (node_id, id, parents, value_ok, created_at)
    else {
        return rejected_request();
    };
    let parents_value = Value::Array(parents.clone());
    let expected = make_content_version(version_hash, node_id, &parents_value, &Value::Null, None)?;
    if expected.get("id").and_then(Value::as_str) != Some(id) {
        return rejected_request();
    }
    let mut deletion = Map::new();
    deletion.insert("id".to_owned(), Value::String(id.to_owned()));
    deletion.insert("nodeId".to_owned(), Value::String(node_id.to_owned()));
    deletion.insert("parents".to_owned(), parents_value);
    deletion.insert("value".to_owned(), Value::Null);
    deletion.insert("createdAt".to_owned(), json!(created_at));
    let mut request = Map::new();
    request.insert("deletion".to_owned(), Value::Object(deletion));
    request.insert("restore".to_owned(), Value::Bool(restore));
    if let Some(digest) = history_digest {
        request.insert("historyDigest".to_owned(), Value::String(digest));
    }
    Ok(json!({"request": Value::Object(request)}))
}

/// 删除历史状态判定：排程冲突、已撤销记录优先，再按事件摘要核对是否变化。
fn plan_content_deletion_history(args: &Value) -> KnResult<Value> {
    if args
        .get("conflict")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Ok(json!({"status": "schedule_conflict"}));
    }
    let rows = args
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if rows
        .iter()
        .any(|row| !matches!(row.get("undone_at"), Some(Value::Null)))
    {
        return Ok(json!({"status": "history_undone"}));
    }
    let has_expected = args
        .get("hasExpected")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !has_expected {
        return Ok(json!({
            "status": if rows.is_empty() { "ok" } else { "history_changed" },
        }));
    }
    let mut ids: Vec<String> = rows
        .iter()
        .map(|row| {
            row.get("event_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    ids.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    let payload = Value::Array(ids.into_iter().map(Value::String).collect());
    let digest = sha256_hex(&js_json_value(&payload));
    let matches = args.get("expected").and_then(Value::as_str) == Some(digest.as_str());
    Ok(json!({"status": if matches { "ok" } else { "history_changed" }}))
}

/// 双亲合并的父版本校验：决定是否需要编辑选择裁决，并核对合并载荷。
fn merge_other_decision(
    args: &Value,
    head: &Value,
    parent: &Value,
    parent_value: &Value,
    head_value: &Value,
    mirror: &mut bool,
) -> KnResult<Option<Value>> {
    let Some(other) = args.get("other").filter(|value| !value.is_null()) else {
        return Ok(Some(head_decision("false")?));
    };
    let other_value = other.get("value").cloned().unwrap_or(Value::Null);
    if !js_truthy(&other_value) || version_str(other, "nodeId") != version_str(head, "nodeId") {
        return Ok(Some(head_decision("false")?));
    }
    let other_parents: Vec<String> = other
        .get("parents")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if other_parents.len() != 1
        || !js_strict_eq_opt(other_value.get("kind"), parent_value.get("kind"))
    {
        return Ok(Some(head_decision("false")?));
    }
    let parent_id = version_str(parent, "id").unwrap_or_default();
    let needs_choice = other_parents[0] != parent_id
        || has_image_marker(&other_value)
        || (js_truthy(parent_value) && has_image_marker(parent_value));
    if needs_choice {
        match args.get("choice") {
            None | Some(Value::Null) => return Ok(Some(head_decision("needChoice")?)),
            Some(Value::String(choice)) if choice == "local" => {}
            Some(Value::String(choice)) if choice == "mirror" => *mirror = true,
            Some(_) => return Ok(Some(head_decision("false")?)),
        }
    }
    if js_truthy(head_value) {
        let seed = parent_value.get("todoStart").cloned();
        let other_id = version_str(other, "id").unwrap_or_default();
        let expected = match &seed {
            Some(value) if js_truthy(value) => {
                Some(Value::String(bind_todo_start(other_id, value)))
            }
            Some(value) => Some(value.clone()),
            None => None,
        };
        let lhs = other_value
            .get("todoStart")
            .and_then(|item| item.get("checksum"));
        if !js_strict_eq_opt(lhs, expected.as_ref()) {
            return Ok(Some(head_decision("false")?));
        }
    }
    Ok(None)
}

/// 头版本判定：直接删除、单亲沿用、双亲合并（含编辑镜像）与恢复合并，输出 true/false/mirror/needChoice。
fn plan_content_deletion_head(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let deletion_id = args
        .get("deletionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let parent = args.get("parent").cloned().unwrap_or(Value::Null);
    let head = args.get("head").cloned().unwrap_or(Value::Null);
    let head_id = version_str(&head, "id").unwrap_or_default();
    if head_id == deletion_id {
        return head_decision("true");
    }
    let head_parents: Vec<String> = head
        .get("parents")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if !head_parents.iter().any(|id| id == deletion_id) {
        return head_decision("false");
    }
    let parent_value = parent.get("value").cloned().unwrap_or(Value::Null);
    let head_value = head.get("value").cloned().unwrap_or(Value::Null);
    let mut selected = parent_value.clone();
    let mut mirror = false;
    if head_parents.len() == 2 {
        let other_value = args
            .get("other")
            .filter(|value| !value.is_null())
            .and_then(|other| other.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        if let Some(early) = merge_other_decision(
            args,
            &head,
            &parent,
            &parent_value,
            &head_value,
            &mut mirror,
        )? {
            return Ok(early);
        }
        selected = if head_value.is_null() {
            Value::Null
        } else {
            other_value
        };
    } else if head_parents.len() != 1 {
        return head_decision("false");
    }
    let parents_value = head
        .get("parents")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let node_id = version_str(&head, "nodeId").unwrap_or_default();
    let expected = make_content_version(version_hash, node_id, &parents_value, &selected, None)?;
    if expected.get("id").and_then(Value::as_str) != Some(head_id)
        || !js_strict_eq_opt(todo_checksum(&expected), todo_checksum(&head))
    {
        return head_decision("false");
    }
    head_decision(if mirror { "mirror" } else { "true" })
}

/// 恢复规则：已落地删除且本机指向该删除、未在编辑时，用直接父正文生成恢复头。
fn plan_content_deletion_restore(args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let deletion_id = args
        .get("deletionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let before = args
        .get("before")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let local_id = args.get("localId").and_then(Value::as_str);
    let editing = args
        .get("editing")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if before != "deleted" || local_id != Some(deletion_id) || editing {
        if before == "deleted" && local_id == Some(deletion_id) && editing {
            return Ok(json!({"action": "editing"}));
        }
        return Ok(json!({"action": "return"}));
    }
    let parent = args.get("parent").cloned().unwrap_or(Value::Null);
    let value = parent.get("value").cloned().unwrap_or(Value::Null);
    let parents = Value::Array(vec![Value::String(deletion_id.to_owned())]);
    let now = args.get("now").cloned().unwrap_or(Value::Null);
    let head = make_content_version(version_hash, node_id, &parents, &value, Some(&now))?;
    Ok(json!({"action": "create", "head": head}))
}

fn mime_allowed(mime: &str) -> bool {
    ["image/png", "image/jpeg", "image/webp"]
        .iter()
        .any(|allowed| mime.eq_ignore_ascii_case(allowed))
}

/// 删除前原图完整性：无图片标记直接通过；有标记时要求全部附件元信息与摘要相符。
fn plan_content_deletion_images(args: &Value) -> KnResult<Value> {
    let content = args.get("content").and_then(Value::as_str);
    let answer = args.get("answer").and_then(Value::as_str);
    let has_marker =
        content.is_some_and(has_image_marker_text) || answer.is_some_and(has_image_marker_text);
    if !has_marker {
        return Ok(json!({"ok": true}));
    }
    if !args
        .get("markersValid")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Ok(json!({"ok": false}));
    }
    let mut seen = HashSet::new();
    let ids: Vec<&str> = args
        .get("ids")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| seen.insert(*id))
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        return Ok(json!({"ok": false}));
    }
    let assets = args.get("assets").and_then(Value::as_array);
    for id in ids {
        let Some(asset) = assets.and_then(|list| {
            list.iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
        }) else {
            return Ok(json!({"ok": false}));
        };
        let present = asset
            .get("present")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let too_large = asset
            .get("size")
            .and_then(Value::as_f64)
            .is_some_and(|size| size > MAX_IMAGE_BYTES);
        let mime_ok = asset
            .get("mime")
            .and_then(Value::as_str)
            .is_some_and(mime_allowed);
        let digest_ok = asset.get("digest").and_then(Value::as_str) == Some(id);
        if !present || too_large || !mime_ok || !digest_ok {
            return Ok(json!({"ok": false}));
        }
    }
    Ok(json!({"ok": true}))
}

#[cfg(test)]
#[path = "mobile_content_deletion_tests.rs"]
mod tests;
