//! 内容编辑选择图片标记：附件引用、宽度、遮挡框、名称与锚点的严格核验，与桌面 complexImageMarkers 一致。
use crate::mobile_content_edit_choice_complex::{complex_image_markers, occlusion_word};
use crate::mobile_content_store::js_trim;
use crate::mobile_content_write::{js_safe_integer, number_json};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub(crate) const MAX_CARD_IMAGES: usize = 8;
const MAX_OCCLUSION_BOXES: usize = 64;

#[derive(Clone)]
pub(crate) struct ImageBox {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone)]
pub(crate) struct Marker {
    pub raw: String,
    pub asset: String,
    pub width: Option<String>,
    pub mask: Option<ImageBox>,
    pub boxes: Option<Vec<ImageBox>>,
}

impl Marker {
    pub(crate) fn has_occlusion(&self) -> bool {
        self.mask.is_some() || self.boxes.as_ref().is_some_and(|list| !list.is_empty())
    }

    fn to_value(&self) -> Value {
        let box_value = |b: &ImageBox| {
            json!({
                "id": b.id,
                "x": number_json(b.x),
                "y": number_json(b.y),
                "width": number_json(b.width),
                "height": number_json(b.height),
            })
        };
        let mut out = Map::new();
        out.insert("raw".to_owned(), Value::String(self.raw.clone()));
        out.insert("asset".to_owned(), Value::String(self.asset.clone()));
        if let Some(width) = &self.width {
            out.insert("width".to_owned(), Value::String(width.clone()));
        }
        if let Some(mask) = &self.mask {
            out.insert("mask".to_owned(), box_value(mask));
        }
        if let Some(boxes) = &self.boxes {
            out.insert(
                "boxes".to_owned(),
                Value::Array(boxes.iter().map(box_value).collect()),
            );
        }
        Value::Object(out)
    }
}

/// 导出给纯计划：返回 `null` 或两区标记数组（与桌面 JSON 结构一致）。
pub(crate) fn markers_value(card: &Value) -> Value {
    match complex_image_markers(card) {
        None => Value::Null,
        Some((content, answer)) => json!([
            content.iter().map(Marker::to_value).collect::<Vec<_>>(),
            answer.iter().map(Marker::to_value).collect::<Vec<_>>(),
        ]),
    }
}

fn is_lower_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

fn js_number(text: &str) -> Option<f64> {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return Some(0.0);
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix("0x") {
        return u64::from_str_radix(hex, 16).ok().map(|value| value as f64);
    }
    match lower.as_str() {
        "infinity" | "+infinity" => return Some(f64::INFINITY),
        "-infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    trimmed.parse::<f64>().ok()
}

fn valid_image_box(b: &ImageBox) -> bool {
    b.id.len() == 36
        && b.id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-')
        && [b.x, b.y, b.width, b.height].iter().all(|v| v.is_finite())
        && b.x >= 0.0
        && b.y >= 0.0
        && b.width > 0.0
        && b.height > 0.0
        && b.x + b.width <= 1.0 + 1e-9
        && b.y + b.height <= 1.0 + 1e-9
}

fn parse_box(value: &str) -> Option<ImageBox> {
    let parts: Vec<&str> = value.split(',').collect();
    if parts.len() != 5 {
        return None;
    }
    let mut coords = [0f64; 4];
    for (i, part) in parts[1..].iter().enumerate() {
        if js_trim(part).is_empty() {
            return None;
        }
        coords[i] = js_number(part)?;
    }
    let found = ImageBox {
        id: parts[0].to_owned(),
        x: coords[0],
        y: coords[1],
        width: coords[2],
        height: coords[3],
    };
    valid_image_box(&found).then_some(found)
}

/// 对齐 `^[a-f0-9-]{36}(?:,\d+(?:\.\d+)?(?:[eE][+-]?\d+)?){4}$`。
fn box_raw_pattern(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() < 37 || !bytes[..36].iter().all(|b| is_lower_hex(*b) || *b == b'-') {
        return false;
    }
    let rest = &bytes[36..];
    let digits = |from: usize| {
        let mut at = from;
        while rest.get(at).is_some_and(|b| b.is_ascii_digit()) {
            at += 1;
        }
        at
    };
    let mut i = 0usize;
    for _ in 0..4 {
        if rest.get(i) != Some(&b',') {
            return false;
        }
        let after = digits(i + 1);
        if after == i + 1 {
            return false;
        }
        i = after;
        if rest.get(i) == Some(&b'.') {
            let end = digits(i + 1);
            if end == i + 1 {
                return false;
            }
            i = end;
        }
        if matches!(rest.get(i).copied(), Some(b'e' | b'E')) {
            let mut at = i + 1;
            if matches!(rest.get(at).copied(), Some(b'+' | b'-')) {
                at += 1;
            }
            let end = digits(at);
            if end == at {
                return false;
            }
            i = end;
        }
    }
    i == rest.len()
}

fn width_pattern(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    (1..=4).contains(&bytes.len())
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes[1..].iter().all(|b| b.is_ascii_digit())
}

/// 对齐 `^(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2}){1,255}$`。
fn safe_name_pattern(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    let mut tokens = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
        } else if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' | b'-'
            )
        {
            i += 1;
        } else {
            return false;
        }
        tokens += 1;
    }
    (1..=255).contains(&tokens)
}

/// 对齐 `^!\[\[asset:([a-f0-9]{64})(?:\|([^\]\r\n]*))?\]\]$`，返回资产号与可选显示串。
pub(crate) fn embed_exact(raw: &str) -> Option<(&str, Option<&str>)> {
    let rest = raw.strip_prefix("![[asset:")?;
    if rest.len() < 66 {
        return None;
    }
    if !rest.as_bytes()[..64].iter().all(|b| is_lower_hex(*b)) {
        return None;
    }
    let asset = &rest[..64];
    let middle = rest[64..].strip_suffix("]]")?;
    if middle.is_empty() {
        return Some((asset, None));
    }
    let display = middle.strip_prefix('|')?;
    if display.contains(']') || display.contains('\r') || display.contains('\n') {
        return None;
    }
    Some((asset, Some(display)))
}

pub(crate) fn parse_complex_marker(raw: &str) -> Option<Marker> {
    let (asset, option_text) = embed_exact(raw)?;
    let Some(option_text) = option_text else {
        return Some(Marker {
            raw: raw.to_owned(),
            asset: asset.to_owned(),
            width: None,
            mask: None,
            boxes: None,
        });
    };
    if option_text.is_empty() {
        return None;
    }
    let segments: Vec<&str> = option_text.split('|').collect();
    if segments.iter().any(|s| s.is_empty()) {
        return None;
    }
    let attribute = *segments.last()?;
    let mut embed_mask: Option<ImageBox> = None;
    let mut embed_boxes: Vec<ImageBox> = Vec::new();
    if let Some(raw_box) = attribute.strip_prefix("ir-mask=") {
        embed_mask = parse_box(raw_box);
    } else if let Some(raw_boxes) = attribute.strip_prefix("ir-boxes=") {
        let boxes: Vec<Option<ImageBox>> = raw_boxes.split(';').map(parse_box).collect();
        let mut ids = HashSet::new();
        let unique = boxes.iter().flatten().all(|b| ids.insert(b.id.clone()));
        if boxes.iter().all(|b| b.is_some()) && unique {
            embed_boxes = boxes.into_iter().flatten().collect();
        }
    }
    let mut index = segments.len() as isize - 1;
    let tail = segments[index as usize];
    let mut mask = None;
    let mut boxes = None;
    if let Some(raw_box) = tail.strip_prefix("ir-mask=") {
        if !box_raw_pattern(raw_box) || embed_mask.is_none() {
            return None;
        }
        mask = embed_mask;
        index -= 1;
    } else if let Some(raw_boxes) = tail.strip_prefix("ir-boxes=") {
        let list: Vec<&str> = raw_boxes.split(';').collect();
        let mut ids = HashSet::new();
        if list.is_empty()
            || list.len() > MAX_OCCLUSION_BOXES
            || list.len() != embed_boxes.len()
            || !list.iter().all(|item| box_raw_pattern(item))
            || !embed_boxes.iter().all(valid_image_box)
            || !embed_boxes.iter().all(|b| ids.insert(b.id.clone()))
        {
            return None;
        }
        boxes = Some(embed_boxes);
        index -= 1;
    }
    if index >= 0 && segments[index as usize].starts_with("ir-name=") {
        let raw_name = &segments[index as usize][8..];
        if !safe_name_pattern(raw_name) || occlusion_word(raw_name) {
            return None;
        }
        index -= 1;
    }
    let mut width = None;
    if index >= 0 {
        if index != 0 || !width_pattern(segments[0]) {
            return None;
        }
        width = Some(segments[0].to_owned());
    }
    Some(Marker {
        raw: raw.to_owned(),
        asset: asset.to_owned(),
        width,
        mask,
        boxes,
    })
}

pub(crate) fn valid_anchor(anchor: &Value) -> bool {
    let Some(obj) = anchor.as_object() else {
        return false;
    };
    if !["quote", "prefix", "suffix"]
        .iter()
        .all(|key| obj.get(*key).is_some_and(Value::is_string))
    {
        return false;
    }
    if obj
        .get("start")
        .is_some_and(|start| js_safe_integer(Some(start)).is_none_or(|v| v < 0))
    {
        return false;
    }
    if obj
        .get("section")
        .is_some_and(|section| !matches!(section.as_str(), Some("question" | "answer")))
    {
        return false;
    }
    if obj
        .get("highlight")
        .is_some_and(|highlight| !matches!(highlight.as_str(), Some("extract" | "cloze" | "topic")))
    {
        return false;
    }
    if obj.get("stamp").is_some_and(|value| !value.is_string()) {
        return false;
    }
    if obj
        .get("nodeId")
        .is_some_and(|value| value.as_str().is_none_or(|text| text.is_empty()))
    {
        return false;
    }
    if let Some(ranges) = obj.get("ranges") {
        let Some(items) = ranges.as_array() else {
            return false;
        };
        for item in items {
            let Some(range) = item.as_object() else {
                return false;
            };
            let start = js_safe_integer(range.get("start"));
            let end = js_safe_integer(range.get("end"));
            if !matches!((start, end), (Some(s), Some(e)) if s >= 0 && e >= s) {
                return false;
            }
        }
    }
    true
}
