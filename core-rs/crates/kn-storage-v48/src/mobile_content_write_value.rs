//! 内容捕获内容还原：从节点行、设置与排程状态投影卡片内容，供脏节点捕获计划判定版本变化。
use crate::mobile_conflict_decision_read::{js_strict_eq, js_truthy};
use crate::mobile_content_store::StoredVersionRow;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

const DEFAULT_PRIORITY: i64 = 5;
const ASCENDING_SCALE: &str = "ascending-v1";

#[derive(serde::Deserialize)]
pub(crate) struct NodeRowInput {
    kind: String,
    parent_id: Option<String>,
    source_id: Option<String>,
    title: String,
    content: String,
    answer: String,
    content_objects: Option<Value>,
    answer_objects: Option<Value>,
    anchor: Option<String>,
    position: Value,
    priority: Value,
    deleted_at: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeSettings {
    #[serde(default)]
    todo_start: Option<Value>,
    #[serde(default)]
    todo_adjustment: Option<Value>,
    #[serde(default)]
    kind_transition: Option<Value>,
}

#[derive(serde::Deserialize)]
pub(crate) struct ReadingInput {
    #[serde(default)]
    enabled: Value,
    #[serde(default)]
    last_read_at: Value,
    #[serde(default)]
    due_at: Value,
}

#[derive(serde::Deserialize)]
pub(crate) struct TodoEventInput {
    event_id: String,
    after_state: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureNodeInput {
    pub(crate) node_id: String,
    #[serde(default)]
    pub(crate) row: Option<NodeRowInput>,
    #[serde(default)]
    pub(crate) local: Option<StoredVersionRow>,
    #[serde(default)]
    pub(crate) existing: Vec<String>,
    #[serde(default)]
    pub(crate) settings: NodeSettings,
    #[serde(default)]
    pub(crate) clear_id: Option<String>,
    #[serde(default)]
    pub(crate) reading: Option<ReadingInput>,
    #[serde(default)]
    pub(crate) todo_event: Option<TodoEventInput>,
}

fn project_field(raw: &str, encoded: Option<&Value>) -> KnResult<String> {
    let text = match encoded {
        Some(Value::String(text)) if text != "[]" => text.as_str(),
        _ => "[]",
    };
    let field = crate::mobile_document::Field::new(raw, text)?;
    Ok(field.display)
}

fn capture_adjustment(
    input: &CaptureNodeInput,
    priority: &Value,
    ascending: bool,
) -> Option<Value> {
    if !ascending {
        return None;
    }
    let saved = input.settings.todo_adjustment.as_ref()?.as_object()?;
    let cycle = saved.get("cycle")?.as_object()?;
    let cycle_priority = cycle.get("priority")?;
    if !js_strict_eq(cycle_priority, priority) {
        return None;
    }
    let at = cycle.get("at")?;
    let due = cycle.get("due")?;
    let state = input.reading.as_ref()?;
    if !js_truthy(&state.enabled) {
        return None;
    }
    if !js_strict_eq(&state.last_read_at, at) {
        return None;
    }
    if !js_strict_eq(&state.due_at, due) {
        return None;
    }
    let entry = input.todo_event.as_ref()?;
    let event = saved.get("event")?;
    if event.as_str() != Some(entry.event_id.as_str()) {
        return None;
    }
    let mut out = Map::new();
    out.insert("event".to_owned(), event.clone());
    out.insert(
        "digest".to_owned(),
        Value::String(sha256_hex(&entry.after_state)),
    );
    for key in ["at", "priority", "anchor", "progress", "due"] {
        let source = if key == "priority" {
            Some(cycle_priority)
        } else {
            cycle.get(key)
        };
        if let Some(value) = source {
            out.insert(key.to_owned(), value.clone());
        }
    }
    Some(Value::Object(out))
}

fn capture_todo_start(input: &CaptureNodeInput, ascending: bool) -> Option<Value> {
    if !ascending {
        return None;
    }
    let seed = input.settings.todo_start.as_ref()?;
    if !js_truthy(seed) {
        return None;
    }
    if input.clear_id.as_deref().is_some_and(|id| !id.is_empty()) {
        return None;
    }
    let mut map = seed.as_object()?.clone();
    map.insert("checksum".to_owned(), Value::String(String::new()));
    Some(Value::Object(map))
}

fn capture_transition(input: &CaptureNodeInput, kind: &str, ascending: bool) -> Option<Value> {
    if !ascending || kind == "folder" {
        return None;
    }
    let edge = input.settings.kind_transition.as_ref()?;
    let reverse = edge.as_object()?.get("reverse")?.as_bool()?;
    if reverse != (kind == "cloze") {
        return None;
    }
    Some(edge.clone())
}

pub(crate) fn build_value(input: &CaptureNodeInput, ascending: bool) -> KnResult<Value> {
    let Some(row) = &input.row else {
        return Ok(Value::Null);
    };
    if row
        .deleted_at
        .as_deref()
        .is_some_and(|text| !text.is_empty())
    {
        return Ok(Value::Null);
    }
    let content = project_field(&row.content, row.content_objects.as_ref())?;
    let answer = project_field(&row.answer, row.answer_objects.as_ref())?;
    let anchor = match row.anchor.as_deref() {
        Some(text) if !text.is_empty() => serde_json::from_str::<Value>(text)
            .map_err(|err| KnError::Serialization(err.to_string()))?,
        _ => Value::Null,
    };
    let mut map = Map::new();
    map.insert("kind".to_owned(), Value::String(row.kind.clone()));
    map.insert(
        "parentId".to_owned(),
        row.parent_id
            .as_ref()
            .map_or(Value::Null, |id| Value::String(id.clone())),
    );
    map.insert(
        "sourceId".to_owned(),
        row.source_id
            .as_ref()
            .map_or(Value::Null, |id| Value::String(id.clone())),
    );
    map.insert("title".to_owned(), Value::String(row.title.clone()));
    map.insert("content".to_owned(), Value::String(content));
    map.insert("answer".to_owned(), Value::String(answer));
    map.insert("anchor".to_owned(), anchor);
    map.insert("position".to_owned(), row.position.clone());
    if ascending {
        let priority = if row.priority.is_null() {
            json!(DEFAULT_PRIORITY)
        } else {
            row.priority.clone()
        };
        map.insert("priority".to_owned(), priority);
        map.insert(
            "priorityScale".to_owned(),
            Value::String(ASCENDING_SCALE.to_owned()),
        );
    } else {
        map.insert("priority".to_owned(), row.priority.clone());
    }
    if let Some(adjustment) = capture_adjustment(input, &row.priority, ascending) {
        map.insert("todoAdjustment".to_owned(), adjustment);
    }
    if row.kind != "folder" {
        if let Some(todo_start) = capture_todo_start(input, ascending) {
            map.insert("todoStart".to_owned(), todo_start);
        }
    }
    if let Some(transition) = capture_transition(input, &row.kind, ascending) {
        map.insert("kindTransition".to_owned(), transition);
    }
    Ok(Value::Object(map))
}
