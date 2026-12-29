//! 阅读点交换计划：事件校验、前驱核对、分支裁决与点位、历史写入清单。
use crate::mobile_conflict_decision_read::{js_json_value, js_truthy};
use crate::mobile_point_exchange::{
    binding_of, document_id, fits_point, history_limit, invalid, js_same_number, json_len, make,
    node_view, normalize, parse_event, sha_json, valid_id, OrderedMap, Point, PointEvent,
    MAX_EVENTS, MAX_HISTORY_BYTES, MAX_POINTS, MAX_POINTS_JSON,
};
use kn_kernel::KnResult;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

/// 阅读点交换计划：桌面只读设置与节点后单批调用，再按返回清单在事务内落盘。
pub(crate) fn plan_exchange(args: &Value) -> KnResult<Value> {
    let id = args
        .get("cardId")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    if !valid_id(args.get("cardId")) {
        return Err(invalid());
    }
    let incoming = args
        .get("incoming")
        .and_then(Value::as_array)
        .filter(|rows| rows.len() <= MAX_EVENTS)
        .ok_or_else(invalid)?;
    let prior = args.get("prior").cloned().unwrap_or(Value::Null);
    let prior_events = match &prior {
        Value::Null => &[][..],
        Value::Object(obj) => match obj.get("events") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(rows)) => rows.as_slice(),
            Some(_) => return Err(invalid()),
        },
        _ => &[][..],
    };
    let mut events: OrderedMap<PointEvent> = OrderedMap::new();
    for row in prior_events.iter().chain(incoming.iter()) {
        let event = parse_event(id, row)?;
        events.insert(event.event.clone(), event);
    }
    let prior_shown = match &prior {
        Value::Object(obj) => match obj.get("shown") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(rows)) => rows.as_slice(),
            Some(_) => return Err(invalid()),
        },
        _ => &[][..],
    };
    let mut shown: OrderedMap<PointEvent> = OrderedMap::new();
    for version in prior_shown {
        let version = version.as_str().ok_or_else(invalid)?;
        let event = events.get(version).ok_or_else(invalid)?.clone();
        if shown.contains_key(&event.point) {
            return Err(invalid());
        }
        shown.insert(event.point.clone(), event);
    }
    let node = node_view(args.get("node"));
    let doc = node.as_ref().map(document_id);
    let raw = args.get("raw").cloned().unwrap_or(Value::Null);
    let confirmation = args.get("confirmation").filter(|v| js_truthy(v));
    if let Some(confirmation) = confirmation {
        let valid = node.as_ref().is_some_and(|node| {
            confirmation
                .get("revision")
                .is_some_and(|rev| js_same_number(&node.revision, rev))
        }) && sha_json(&raw)
            == sha_json(confirmation.get("raw").unwrap_or(&Value::Null));
        if !valid {
            return Err(invalid());
        }
    }
    let prior_document = prior.get("document").cloned().unwrap_or(Value::Null);
    let ready = !args.get("protectedCard").is_some_and(js_truthy)
        && node.as_ref().is_some_and(|node| node.kind != "folder")
        && (!js_truthy(&prior_document)
            || (prior_document.as_str().is_some() && doc.as_deref() == prior_document.as_str())
            || confirmation.is_some());
    let items: &[Value] = match &raw {
        Value::Null => &[],
        Value::Array(rows) => rows.as_slice(),
        Value::Object(obj) => obj
            .get("points")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .ok_or_else(invalid)?,
        _ => return Err(invalid()),
    };
    if items.len() > MAX_POINTS {
        return Err(invalid());
    }
    let mut points: OrderedMap<Point> = OrderedMap::new();
    let mut originals: HashMap<String, Value> = HashMap::new();
    for item in items {
        let point = normalize(item, true)?;
        if points.contains_key(&point.id) {
            return Err(invalid());
        }
        originals.insert(point.id.clone(), item.clone());
        points.insert(point.id.clone(), point);
    }
    if ready {
        if let (Some(node), Some(doc)) = (node.as_ref(), doc.as_deref()) {
            let mut point_ids: Vec<String> = shown.iter().map(|(id, _)| id.clone()).collect();
            for (id, _) in points.iter() {
                if !shown.contains_key(id) {
                    point_ids.push(id.clone());
                }
            }
            for point in point_ids {
                let before = shown.get(&point).cloned();
                let value = points.get(&point).cloned();
                if let Some(value) = &value {
                    if !fits_point(value, node) {
                        return Err(invalid());
                    }
                }
                if let Some(before) = &before {
                    let left = before.value.as_ref().map_or(Value::Null, Point::to_value);
                    let right = value.as_ref().map_or(Value::Null, Point::to_value);
                    if js_json_value(&left) == js_json_value(&right) {
                        continue;
                    }
                }
                let next = make(
                    id,
                    &point,
                    doc,
                    before.as_ref().map(|b| b.event.as_str()),
                    value.as_ref(),
                );
                events.insert(next.event.clone(), next.clone());
                shown.insert(point, next);
            }
        }
    }
    let mut consumed: HashSet<String> = HashSet::new();
    let mut missing: HashSet<String> = HashSet::new();
    for (_, event) in events.iter() {
        let Some(parent) = &event.parent else {
            continue;
        };
        consumed.insert(parent.clone());
        match events.get(parent) {
            None => {
                missing.insert(event.point.clone());
            }
            Some(parent_event) if parent_event.point != event.point => return Err(invalid()),
            Some(_) => {}
        }
    }
    let mut heads: Vec<(String, Vec<PointEvent>)> = Vec::new();
    let mut head_index: HashMap<String, usize> = HashMap::new();
    for (_, event) in events.iter() {
        if consumed.contains(&event.event) {
            continue;
        }
        match head_index.get(&event.point) {
            Some(&at) => heads[at].1.push(event.clone()),
            None => {
                head_index.insert(event.point.clone(), heads.len());
                heads.push((event.point.clone(), vec![event.clone()]));
            }
        }
    }
    let awaiting_content = args.get("awaitingContent").is_some_and(js_truthy);
    let apply = args.get("apply").is_some_and(js_truthy);
    let mut conflicts: Vec<Vec<PointEvent>> = Vec::new();
    let mut deferred: Vec<String> = Vec::new();
    let mut applied: Vec<String> = Vec::new();
    for (point, mut group) in heads {
        if missing.contains(&point) {
            deferred.push(point);
            continue;
        }
        if group.len() > 1 {
            group.sort_by(|a, b| a.event.encode_utf16().cmp(b.event.encode_utf16()));
            conflicts.push(group);
            continue;
        }
        let event = &group[0];
        if shown.get(&point).is_some_and(|s| s.event == event.event) {
            continue;
        }
        let bound = event
            .binding
            .as_ref()
            .map_or(event.document.as_str(), |(document, _)| document.as_str());
        let value_fits = match &event.value {
            None => true,
            Some(value) => node.as_ref().is_some_and(|node| fits_point(value, node)),
        };
        if !ready || awaiting_content || doc.as_deref() != Some(bound) || !value_fits {
            deferred.push(point);
            continue;
        }
        if !apply {
            continue;
        }
        if let Some(value) = &event.value {
            points.insert(point.clone(), value.clone());
        } else {
            points.remove(&point);
        }
        shown.insert(point.clone(), event.clone());
        applied.push(point);
    }
    let mut points_write: Option<Value> = None;
    if apply && !applied.is_empty() {
        let changed: HashSet<&str> = applied.iter().map(String::as_str).collect();
        let list: Vec<Value> = points
            .iter()
            .map(|(id, point)| {
                if changed.contains(id.as_str()) {
                    point.to_value()
                } else {
                    originals.get(id).cloned().unwrap_or(Value::Null)
                }
            })
            .collect();
        let value = if raw.is_null() || raw.is_array() {
            Value::Array(list)
        } else {
            let mut obj = raw.as_object().cloned().ok_or_else(invalid)?;
            obj.insert("points".to_owned(), Value::Array(list));
            Value::Object(obj)
        };
        if points.len() > MAX_POINTS || json_len(&value) > MAX_POINTS_JSON {
            return Err(invalid());
        }
        points_write = Some(value);
    }
    for (_, event) in events.iter_mut() {
        if !ready {
            continue;
        }
        if let Some(doc) = doc.as_deref() {
            if shown
                .get(&event.point)
                .is_some_and(|shown_event| shown_event.event == event.event)
            {
                if event.document == doc {
                    event.binding = None;
                } else {
                    event.binding = Some(binding_of(&event.event, doc));
                }
            }
        }
    }
    let ledger_events: Vec<Value> = events.iter().map(|(_, e)| e.to_value()).collect();
    let ledger_shown: Vec<Value> = shown
        .iter()
        .map(|(_, e)| Value::String(e.event.clone()))
        .collect();
    let ledger_document = if ready {
        doc.map_or(Value::Null, Value::String)
    } else {
        prior_document
    };
    let mut ledger = Map::new();
    ledger.insert("events".to_owned(), Value::Array(ledger_events.clone()));
    ledger.insert("shown".to_owned(), Value::Array(ledger_shown));
    ledger.insert("document".to_owned(), ledger_document);
    let ledger = Value::Object(ledger);
    let encoded = js_json_value(&ledger);
    if events.len() > MAX_EVENTS || encoded.len() > MAX_HISTORY_BYTES {
        return Err(history_limit());
    }
    let ledger_write =
        if (!events.is_empty() || js_truthy(&prior)) && js_json_value(&prior) != encoded {
            ledger
        } else {
            Value::Null
        };
    let conflict_values: Vec<Value> = conflicts
        .iter()
        .map(|group| Value::Array(group.iter().map(PointEvent::to_value).collect()))
        .collect();
    Ok(json!({
        "applied": applied,
        "deferred": deferred,
        "conflicts": conflict_values,
        "events": ledger_events,
        "needsDocumentCheck": !ready,
        "points": points_write.map_or(Value::Null, |value| json!({"value": value})),
        "ledger": ledger_write,
    }))
}

#[cfg(test)]
#[path = "mobile_point_exchange_tests.rs"]
mod tests;
