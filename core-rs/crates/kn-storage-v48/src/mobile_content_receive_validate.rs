//! 内容版本接收校验：版本结构、内容语义、提取锚点与待办回执校验，与桌面逐字节一致。
use crate::mobile_conflict_decision_read::js_strict_eq_opt;
use crate::mobile_content_write::{js_safe_integer, sha256_hex};
use kn_kernel::{KnError, KnResult};
use serde_json::{Map, Value};

const ASCENDING_SCALE: &str = "ascending-v1";
const MAX_DATE: i64 = 8_640_000_000_000_000;
const TWO_DAYS: i64 = 172_800_000;

pub(crate) const ERR_VERSION: &str = "收到无效的卡片版本。";
pub(crate) const ERR_CONTENT: &str = "收到无效的卡片内容。";
pub(crate) const ERR_ANCHOR: &str = "收到无效的提取锚点。";
pub(crate) const ERR_MISMATCH: &str = "卡片版本与校验值不一致。";
pub(crate) const ERR_SEQ: &str = "内容版本序号超出范围";

fn version_err() -> KnError {
    KnError::InvalidInput(ERR_VERSION.to_owned())
}

fn content_err() -> KnError {
    KnError::InvalidInput(ERR_CONTENT.to_owned())
}

fn anchor_err() -> KnError {
    KnError::InvalidInput(ERR_ANCHOR.to_owned())
}

pub(crate) fn mismatch_err() -> KnError {
    KnError::InvalidInput(ERR_MISMATCH.to_owned())
}

pub(crate) fn seq_err() -> KnError {
    KnError::InvalidInput(ERR_SEQ.to_owned())
}

/// 版本号固定为 64 位小写十六进制。
pub(crate) fn is_version_id(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_hash64(text: &str) -> bool {
    is_version_id(text)
}

fn is_event_id(text: &str) -> bool {
    text.len() == 36
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
}

fn finite_in(value: Option<&Value>, low: f64, high: f64) -> bool {
    value
        .and_then(Value::as_f64)
        .is_some_and(|number| number.is_finite() && (low..=high).contains(&number))
}

fn integer_in(value: Option<&Value>, low: f64, high: f64) -> bool {
    value.and_then(Value::as_f64).is_some_and(|number| {
        number.is_finite() && number.fract() == 0.0 && (low..=high).contains(&number)
    })
}

fn keys_within(map: &Map<String, Value>, allowed: &[&str]) -> bool {
    map.keys().all(|key| allowed.contains(&key.as_str()))
}

/// 校验 `validateContentVersion`：版本编号、节点、父链与创建时间。
pub(crate) fn validate_content_version(version: &Value) -> KnResult<()> {
    let Some(obj) = version.as_object() else {
        return Err(version_err());
    };
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| is_version_id(text));
    let node_ok = obj
        .get("nodeId")
        .and_then(Value::as_str)
        .is_some_and(|text| !text.is_empty());
    let parents_ok = obj
        .get("parents")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .all(|item| item.as_str().is_some_and(is_version_id))
        });
    let created_ok = match obj.get("createdAt") {
        None => true,
        Some(value) => js_safe_integer(Some(value)).is_some_and(|created| created >= 0),
    };
    let Some(id) = id.filter(|_| node_ok && parents_ok && created_ok) else {
        return Err(version_err());
    };
    let value = match obj.get("value") {
        Some(Value::Null) => return Ok(()),
        Some(value) => value,
        None => return Err(content_err()),
    };
    validate_content(id, value)
}

fn validate_content(id: &str, value: &Value) -> KnResult<()> {
    let Some(obj) = value.as_object() else {
        return Err(content_err());
    };
    let kind = obj.get("kind").and_then(Value::as_str);
    if !matches!(kind, Some("folder" | "topic" | "material" | "cloze")) {
        return Err(content_err());
    }
    if !["title", "content", "answer"]
        .iter()
        .all(|key| obj.get(*key).is_some_and(Value::is_string))
    {
        return Err(content_err());
    }
    if js_safe_integer(obj.get("position")).is_none() {
        return Err(content_err());
    }
    if !valid_adjustment(obj) || !valid_transition(id, obj) || !valid_todo_start(id, obj) {
        return Err(content_err());
    }
    let scale = obj.get("priorityScale");
    if scale.is_some_and(|item| item.as_str() != Some(ASCENDING_SCALE)) {
        return Err(content_err());
    }
    let ascending = scale.and_then(Value::as_str) == Some(ASCENDING_SCALE);
    let priority_ok = if ascending {
        integer_in(obj.get("priority"), 0.0, 10.0)
    } else {
        match obj.get("priority") {
            Some(Value::Null) => true,
            Some(Value::Number(number)) => number
                .as_f64()
                .is_some_and(|value| value.is_finite() && value.fract() == 0.0),
            _ => false,
        }
    };
    if !priority_ok {
        return Err(content_err());
    }
    let ids_ok = ["parentId", "sourceId"]
        .iter()
        .all(|key| match obj.get(*key) {
            Some(Value::Null) => true,
            Some(Value::String(text)) => !text.is_empty(),
            _ => false,
        });
    if !ids_ok {
        return Err(content_err());
    }
    validate_anchor(obj.get("anchor"))
}

fn validate_anchor(anchor: Option<&Value>) -> KnResult<()> {
    let Some(anchor) = anchor else {
        return Err(anchor_err());
    };
    if anchor.is_null() {
        return Ok(());
    }
    let Some(obj) = anchor.as_object() else {
        return Err(anchor_err());
    };
    let texts_ok = ["quote", "prefix", "suffix"]
        .iter()
        .all(|key| obj.get(*key).is_some_and(Value::is_string));
    let start_ok = match obj.get("start") {
        None => true,
        Some(value) => js_safe_integer(Some(value)).is_some(),
    };
    let section_ok = match obj.get("section") {
        None => true,
        Some(value) => matches!(value.as_str(), Some("question" | "answer")),
    };
    let highlight_ok = match obj.get("highlight") {
        None => true,
        Some(value) => matches!(value.as_str(), Some("extract" | "cloze" | "topic")),
    };
    let stamp_ok = match obj.get("stamp") {
        None => true,
        Some(value) => value.is_string(),
    };
    let ranges_ok = match obj.get("ranges") {
        None => true,
        Some(value) => value.as_array().is_some_and(|items| {
            items.iter().all(|item| {
                item.as_object().is_some_and(|range| {
                    matches!(
                        (
                            js_safe_integer(range.get("start")),
                            js_safe_integer(range.get("end"))
                        ),
                        (Some(start), Some(end)) if start >= 0 && end >= start
                    )
                })
            })
        }),
    };
    if texts_ok && start_ok && section_ok && highlight_ok && stamp_ok && ranges_ok {
        Ok(())
    } else {
        Err(anchor_err())
    }
}

fn valid_adjustment(obj: &Map<String, Value>) -> bool {
    let Some(adjustment) = obj.get("todoAdjustment") else {
        return true;
    };
    let Some(a) = adjustment.as_object() else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) == Some("folder")
        || obj.get("priorityScale").and_then(Value::as_str) != Some(ASCENDING_SCALE)
    {
        return false;
    }
    let event_ok = a.get("event").and_then(Value::as_str).is_some_and(|text| {
        let length = text.encode_utf16().count();
        (1..=512).contains(&length)
    });
    let digest_ok = a
        .get("digest")
        .and_then(Value::as_str)
        .is_some_and(is_hash64);
    let priority_ok = js_strict_eq_opt(a.get("priority"), obj.get("priority"));
    let (Some(at), Some(due), Some(anchor)) = (
        js_safe_integer(a.get("at")),
        js_safe_integer(a.get("due")),
        js_safe_integer(a.get("anchor")),
    ) else {
        return false;
    };
    let progress_ok = finite_in(a.get("progress"), 0.0, 1.0);
    event_ok
        && digest_ok
        && priority_ok
        && at > 0
        && anchor >= at
        && due >= anchor - TWO_DAYS
        && due <= MAX_DATE
        && progress_ok
}

fn valid_transition(id: &str, obj: &Map<String, Value>) -> bool {
    let Some(edge_value) = obj.get("kindTransition") else {
        return true;
    };
    let Some(edge) = edge_value.as_object() else {
        return false;
    };
    let Some(origin) = edge.get("origin").and_then(Value::as_object) else {
        return false;
    };
    let kind = obj.get("kind").and_then(Value::as_str);
    let origin_ok = origin.get("paused") == Some(&Value::Bool(false))
        && keys_within(origin, &["read", "later", "sort", "paused", "pending"])
        && ["read", "later", "sort"]
            .iter()
            .all(|key| finite_in(origin.get(*key), 1.0, 36500.0))
        && match origin.get("pending") {
            None => true,
            Some(value) => integer_in(Some(value), 1.0, 3650.0),
        };
    let due_ok = js_safe_integer(edge.get("due")).is_some_and(|due| due.abs() <= MAX_DATE);
    let checksum_ok = edge
        .get("checksum")
        .and_then(Value::as_str)
        .is_some_and(|checksum| checksum == bind_transition(id, edge));
    origin_ok
        && kind != Some("folder")
        && obj.get("priorityScale").and_then(Value::as_str) == Some(ASCENDING_SCALE)
        && edge.get("reverse").and_then(Value::as_bool) == Some(kind == Some("cloze"))
        && edge
            .get("event")
            .and_then(Value::as_str)
            .is_some_and(is_event_id)
        && ["before", "after"].iter().all(|key| {
            edge.get(*key)
                .and_then(Value::as_str)
                .is_some_and(is_hash64)
        })
        && due_ok
        && checksum_ok
}

fn bind_transition(id: &str, edge: &Map<String, Value>) -> String {
    let mut data = Map::new();
    for key in ["event", "before", "after", "due", "reverse", "origin"] {
        if let Some(value) = edge.get(key) {
            data.insert(key.to_owned(), value.clone());
        }
    }
    let payload = Value::Array(vec![
        Value::String("kind-v1".to_owned()),
        Value::String(id.to_owned()),
        Value::Object(data),
    ]);
    sha256_hex(&crate::mobile_conflict_decision_read::js_json_value(
        &payload,
    ))
}

fn valid_origin(origin: &Map<String, Value>) -> bool {
    matches!(origin.get("paused"), Some(Value::Bool(_)))
        && keys_within(origin, &["read", "later", "sort", "paused", "pending"])
        && finite_in(origin.get("read"), 1.0, 3650.0)
        && ["later", "sort"]
            .iter()
            .all(|key| integer_in(origin.get(*key), 1.0, 36500.0))
        && match origin.get("pending") {
            None => true,
            Some(value) => js_safe_integer(Some(value)).is_some_and(|n| (1..=3650).contains(&n)),
        }
}

fn bind_todo_start(id: &str, data: &Map<String, Value>) -> String {
    let due = data.get("due").cloned().unwrap_or(Value::Null);
    let origin = data.get("origin").cloned().unwrap_or(Value::Null);
    let payload = Value::Array(vec![
        Value::String("todo-start-v1".to_owned()),
        Value::String(id.to_owned()),
        due,
        origin,
    ]);
    sha256_hex(&crate::mobile_conflict_decision_read::js_json_value(
        &payload,
    ))
}

pub(crate) fn valid_todo_start(id: &str, obj: &Map<String, Value>) -> bool {
    let Some(data_value) = obj.get("todoStart") else {
        return true;
    };
    let Some(data) = data_value.as_object() else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) == Some("folder")
        || obj.get("priorityScale").and_then(Value::as_str) != Some(ASCENDING_SCALE)
    {
        return false;
    }
    let Some(origin) = data.get("origin").and_then(Value::as_object) else {
        return false;
    };
    let origin_ok = valid_origin(origin) && origin.get("paused") == Some(&Value::Bool(false));
    let due_ok = js_safe_integer(data.get("due")).is_some_and(|due| due.abs() <= MAX_DATE);
    let checksum_ok = data
        .get("checksum")
        .and_then(Value::as_str)
        .is_some_and(|checksum| checksum == bind_todo_start(id, data));
    origin_ok && due_ok && checksum_ok
}
