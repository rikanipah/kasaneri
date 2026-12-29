//! 阅读点交换纯计划：事件校验、前驱核对、分支裁决与点位、历史写入清单，与桌面逐字段一致。
use crate::mobile_conflict_decision_read::js_json_value;
use crate::mobile_content_store::js_trim;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub(crate) const POINT_INVALID: &str = "point-invalid";
const HISTORY_LIMIT: &str = "point-history-limit";
pub(crate) const MAX_EVENTS: usize = 2048;
pub(crate) const MAX_POINTS: usize = 200;
pub(crate) const MAX_HISTORY_BYTES: usize = 1024 * 1024;
pub(crate) const MAX_POINTS_JSON: usize = 65536;
const MAX_SAFE_INTEGER: i128 = 9_007_199_254_740_991;

pub(crate) fn invalid() -> KnError {
    KnError::InvalidInput(POINT_INVALID.to_owned())
}

pub(crate) fn history_limit() -> KnError {
    KnError::InvalidInput(HISTORY_LIMIT.to_owned())
}

/// 对齐 JS 字符串长度：按 UTF-16 码元计数。
pub(crate) fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(crate) fn sha_json(value: &Value) -> String {
    sha256_hex(&js_json_value(value))
}

/// 对齐 JS `JSON.stringify(value).length`。
pub(crate) fn json_len(value: &Value) -> usize {
    js_len(&js_json_value(value))
}

pub(crate) fn is_hash_str(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn is_hash(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(is_hash_str)
}

/// 对齐 JS `validId`：非空、无首尾空白、UTF-16 长度不超过 128。
pub(crate) fn valid_id(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| js_trim(s) == s && !s.is_empty() && js_len(s) <= 128)
}

/// 对齐 JS `Number.isSafeInteger`：仅接受安全整数范围的 JSON 数字。
pub(crate) fn safe_int(value: Option<&Value>) -> Option<i64> {
    let Value::Number(number) = value? else {
        return None;
    };
    if let Some(v) = number.as_i64() {
        return (i128::from(v).abs() <= MAX_SAFE_INTEGER).then_some(v);
    }
    if let Some(v) = number.as_u64() {
        return i64::try_from(v)
            .ok()
            .filter(|x| i128::from(*x).abs() <= MAX_SAFE_INTEGER);
    }
    let f = number.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0).then_some(f as i64)
}

/// 规范化阅读点，输出固定字段顺序 `id,name,section,ranges`。
#[derive(Clone, PartialEq)]
pub(crate) struct Point {
    pub id: String,
    pub name: String,
    pub section: String,
    pub ranges: Vec<(i64, i64)>,
}

impl Point {
    pub(crate) fn to_value(&self) -> Value {
        let ranges: Vec<Value> = self
            .ranges
            .iter()
            .map(|(start, end)| json!({"start": start, "end": end}))
            .collect();
        let mut out = Map::new();
        out.insert("id".to_owned(), Value::String(self.id.clone()));
        out.insert("name".to_owned(), Value::String(self.name.clone()));
        out.insert("section".to_owned(), Value::String(self.section.clone()));
        out.insert("ranges".to_owned(), Value::Array(ranges));
        Value::Object(out)
    }
}

/// 对齐桌面 `normalize(value, local)`。
pub(crate) fn normalize(value: &Value, local: bool) -> KnResult<Point> {
    let obj = value.as_object().ok_or_else(invalid)?;
    if !valid_id(obj.get("id")) {
        return Err(invalid());
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !js_trim(name).is_empty() && js_len(name) <= 120)
        .ok_or_else(invalid)?
        .to_owned();
    if obj
        .keys()
        .any(|key| !matches!(key.as_str(), "id" | "name" | "section" | "ranges"))
    {
        return Err(invalid());
    }
    let section = match obj.get("section") {
        None if local => "question".to_owned(),
        Some(Value::String(s)) if s == "answer" || s == "question" => s.clone(),
        _ => return Err(invalid()),
    };
    let raw_ranges = obj
        .get("ranges")
        .and_then(Value::as_array)
        .filter(|ranges| (1..=32).contains(&ranges.len()))
        .ok_or_else(invalid)?;
    let mut ranges = Vec::with_capacity(raw_ranges.len());
    for range in raw_ranges {
        let fields = range.as_object().ok_or_else(invalid)?;
        if fields.keys().any(|key| key != "start" && key != "end") {
            return Err(invalid());
        }
        let start = safe_int(fields.get("start")).ok_or_else(invalid)?;
        let end = safe_int(fields.get("end")).ok_or_else(invalid)?;
        if start < 0 || end <= start {
            return Err(invalid());
        }
        ranges.push((start, end));
    }
    Ok(Point {
        id: obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?
            .to_owned(),
        name,
        section,
        ranges,
    })
}

#[derive(Clone, PartialEq)]
pub(crate) struct PointEvent {
    pub event: String,
    pub card: String,
    pub point: String,
    pub document: String,
    pub parent: Option<String>,
    pub value: Option<Point>,
    pub binding: Option<(String, String)>,
}

impl PointEvent {
    pub(crate) fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("event".to_owned(), Value::String(self.event.clone()));
        out.insert("card".to_owned(), Value::String(self.card.clone()));
        out.insert("point".to_owned(), Value::String(self.point.clone()));
        out.insert("document".to_owned(), Value::String(self.document.clone()));
        out.insert(
            "parent".to_owned(),
            self.parent
                .as_ref()
                .map_or(Value::Null, |parent| Value::String(parent.clone())),
        );
        out.insert(
            "value".to_owned(),
            self.value.as_ref().map_or(Value::Null, Point::to_value),
        );
        if let Some((document, checksum)) = &self.binding {
            out.insert(
                "binding".to_owned(),
                json!({"document": document, "checksum": checksum}),
            );
        }
        Value::Object(out)
    }
}

pub(crate) fn binding_of(event: &str, document: &str) -> (String, String) {
    let checksum = sha_json(&json!(["point-document-v1", event, document]));
    (document.to_owned(), checksum)
}

pub(crate) fn make(
    card: &str,
    point: &str,
    document: &str,
    parent: Option<&str>,
    value: Option<&Point>,
) -> PointEvent {
    let payload = json!([
        "point-v1",
        card,
        point,
        document,
        parent.map_or(Value::Null, |p| Value::String(p.to_owned())),
        value.map_or(Value::Null, Point::to_value),
    ]);
    PointEvent {
        event: sha_json(&payload),
        card: card.to_owned(),
        point: point.to_owned(),
        document: document.to_owned(),
        parent: parent.map(str::to_owned),
        value: value.cloned(),
        binding: None,
    }
}

/// 对齐桌面 `parse(card, raw)`：逐条验摘要、绑定与取值归属。
pub(crate) fn parse_event(card: &str, raw: &Value) -> KnResult<PointEvent> {
    let obj = raw.as_object().ok_or_else(invalid)?;
    if obj.get("card").and_then(Value::as_str) != Some(card) || !valid_id(obj.get("point")) {
        return Err(invalid());
    }
    if !is_hash(obj.get("document")) {
        return Err(invalid());
    }
    let point = obj
        .get("point")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let document = obj
        .get("document")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let parent = match obj.get("parent") {
        Some(Value::Null) => None,
        Some(v) if is_hash(Some(v)) => Some(v.as_str().ok_or_else(invalid)?.to_owned()),
        _ => return Err(invalid()),
    };
    let value = match obj.get("value") {
        Some(Value::Null) => None,
        Some(v) => {
            let normalized = normalize(v, false)?;
            if normalized.id != point {
                return Err(invalid());
            }
            Some(normalized)
        }
        None => return Err(invalid()),
    };
    if value.is_none() && parent.is_none() {
        return Err(invalid());
    }
    let mut normalized = make(card, &point, &document, parent.as_deref(), value.as_ref());
    if obj.get("event").and_then(Value::as_str) != Some(normalized.event.as_str()) {
        return Err(invalid());
    }
    if let Some(binding) = obj.get("binding") {
        let fields = binding.as_object().ok_or_else(invalid)?;
        let bound_doc = fields
            .get("document")
            .and_then(Value::as_str)
            .filter(|text| is_hash_str(text))
            .ok_or_else(invalid)?;
        let expected = binding_of(&normalized.event, bound_doc);
        if fields.get("checksum").and_then(Value::as_str) != Some(expected.1.as_str()) {
            return Err(invalid());
        }
        normalized.binding = Some(expected);
    }
    Ok(normalized)
}

/// 保序映射，对齐 JS `Map`：覆盖写不改变原位置。
pub(crate) struct OrderedMap<T> {
    items: Vec<(String, T)>,
    index: HashMap<String, usize>,
}

impl<T> OrderedMap<T> {
    pub(crate) fn new() -> Self {
        Self {
            items: Vec::new(),
            index: HashMap::new(),
        }
    }
    pub(crate) fn insert(&mut self, key: String, value: T) {
        if let Some(&at) = self.index.get(&key) {
            self.items[at].1 = value;
        } else {
            self.index.insert(key.clone(), self.items.len());
            self.items.push((key, value));
        }
    }
    pub(crate) fn get(&self, key: &str) -> Option<&T> {
        self.index.get(key).map(|&at| &self.items[at].1)
    }
    pub(crate) fn contains_key(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }
    pub(crate) fn remove(&mut self, key: &str) {
        if let Some(at) = self.index.remove(key) {
            self.items.remove(at);
            for (offset, (id, _)) in self.items.iter().enumerate().skip(at) {
                self.index.insert(id.clone(), offset);
            }
        }
    }
    pub(crate) fn len(&self) -> usize {
        self.items.len()
    }
    pub(crate) fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
    pub(crate) fn iter(&self) -> impl Iterator<Item = (&String, &T)> {
        self.items.iter().map(|(key, value)| (key, value))
    }
    pub(crate) fn iter_mut(&mut self) -> impl Iterator<Item = (&str, &mut T)> {
        self.items
            .iter_mut()
            .map(|(key, value)| (key.as_str(), value))
    }
}

pub(crate) struct NodeView {
    pub(crate) kind: String,
    pub(crate) revision: Value,
    pub(crate) content: String,
    pub(crate) answer: String,
    doc_texts: (Value, Value),
}

pub(crate) fn node_view(value: Option<&Value>) -> Option<NodeView> {
    let obj = value?.as_object()?;
    let kind = obj.get("kind")?.as_str()?.to_owned();
    let content = obj
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let answer = obj
        .get("answer")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let docs = obj.get("documents").and_then(Value::as_object);
    let pick = |key: &str| {
        docs.and_then(|d| d.get(key))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let doc_texts = if docs.is_some() {
        (pick("contentText"), pick("answerText"))
    } else {
        (Value::Null, Value::Null)
    };
    Some(NodeView {
        kind,
        revision: obj.get("revision").cloned().unwrap_or(Value::Null),
        content,
        answer,
        doc_texts,
    })
}

pub(crate) fn document_id(node: &NodeView) -> String {
    sha_json(&Value::Array(vec![
        Value::String(node.content.clone()),
        Value::String(node.answer.clone()),
        node.doc_texts.0.clone(),
        node.doc_texts.1.clone(),
    ]))
}

pub(crate) fn fits_text<'a>(node: &'a NodeView, section: &str) -> &'a str {
    let doc = if section == "answer" {
        &node.doc_texts.1
    } else {
        &node.doc_texts.0
    };
    if let Some(text) = doc.as_str() {
        return text;
    }
    if section == "answer" {
        &node.answer
    } else {
        &node.content
    }
}

pub(crate) fn fits_point(point: &Point, node: &NodeView) -> bool {
    let len = js_len(fits_text(node, &point.section)) as i64;
    point.ranges.iter().all(|(_, end)| *end <= len)
}

/// 卡片文档单字段：原文文本与附件对象列表。
pub(crate) struct DocField {
    pub(crate) text: String,
    pub(crate) objects: Vec<Value>,
}

pub(crate) fn doc_field(docs: &Value, field: &str) -> DocField {
    let source = docs.get(field);
    let text = source
        .and_then(|d| d.get("text"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let objects = source
        .and_then(|d| d.get("objects"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    DocField { text, objects }
}

/// 对齐 `samePrefix`：比较前 n 个 UTF-16 码元及起点小于 n 的附件对象。
pub(crate) fn same_prefix(left: &DocField, right: &DocField, n: i64) -> bool {
    let n = usize::try_from(n).unwrap_or(0);
    let left_units: Vec<u16> = left.text.encode_utf16().collect();
    let right_units: Vec<u16> = right.text.encode_utf16().collect();
    let left_end = left_units.len().min(n);
    let right_end = right_units.len().min(n);
    if left_units[..left_end] != right_units[..right_end] {
        return false;
    }
    let keep = |objects: &[Value]| -> Value {
        Value::Array(
            objects
                .iter()
                .filter(|object| {
                    object
                        .get("at")
                        .and_then(Value::as_f64)
                        .is_some_and(|at| at < n as f64)
                })
                .cloned()
                .collect(),
        )
    };
    js_json_value(&keep(&left.objects)) == js_json_value(&keep(&right.objects))
}

/// 阅读点纯计划统一分发：交换、编辑后点位迁移与改型移动判定，未命中返回 None。
pub(crate) fn plan_point_exchange_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planPointExchange" => Some(crate::mobile_point_exchange_plan::plan_exchange(args)),
        "planPointEdit" => Some(crate::mobile_point_exchange_edit::plan_point_edit(args)),
        "planReadingPointMove" => Some(crate::mobile_point_exchange_move::plan_reading_point_move(
            args,
        )),
        _ => None,
    }
}

pub(crate) fn js_same_number(left: &Value, right: &Value) -> bool {
    match (left.as_f64(), right.as_f64()) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}
