//! 卡片登记预览与登记写入计划（对齐 enrollment.ts 的 previewEnrollment / registerStudyCard）。
use super::common::{
    card_reading, card_review, dedupe, fresh, ids_arg, invalid, js_number, kind_of,
    new_reading_due, origin_value, settings, truthy, tz_of,
};
use kn_kernel::KnResult;
use serde_json::{json, Value};
pub(super) fn has_continuable_memory(state: Option<&Value>) -> bool {
    let parsed = match state {
        None | Some(Value::Null) => json!({}),
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(v) => v,
            Err(_) => return false,
        },
        Some(v) => v.clone(),
    };
    let Some(o) = parsed.as_object() else {
        return false;
    };
    o.get("lastReviewAt").is_some_and(|v| !v.is_null())
        || js_number(o.get("reps")) > 0.0
        || js_number(o.get("stability")) > 0.0
}
pub(super) fn needs_memory_choice(card: &Value) -> bool {
    if kind_of(card) != Some("cloze") {
        return false;
    }
    let Some(review) = card_review(card) else {
        return false;
    };
    if js_number(review.get("enabled")) == 1.0 || !has_continuable_memory(review.get("state")) {
        return false;
    }
    match card_reading(card) {
        None => true,
        Some(r) => {
            js_number(r.get("enabled")) == 1.0
                || (!truthy(card.get("held").unwrap_or(&Value::Null))
                    && truthy(card.get("dismissed").unwrap_or(&Value::Null)))
        }
    }
}
/// 登记预览：去重保序，校验卡片存在，返回需选择记忆延续方式的卡片与计数。
pub fn preview_enrollment(args: &Value) -> KnResult<Value> {
    let unique = dedupe(ids_arg(args)?);
    let cards = args["cards"]
        .as_object()
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let mut choice_ids = Vec::new();
    for id in &unique {
        let card = cards.get(id).ok_or_else(|| invalid("卡片不存在。"))?;
        if !card.get("exists").map(truthy).unwrap_or(true)
            || !matches!(kind_of(card), Some(k) if k != "folder")
        {
            return Err(invalid("卡片不存在。"));
        }
        if needs_memory_choice(card) {
            choice_ids.push(id.clone());
        }
    }
    let total = unique.len();
    Ok(json!({"total": total, "direct": total - choice_ids.len(),
        "needChoice": choice_ids.len(), "choiceIds": choice_ids}))
}
/// 卡片登记计划：对齐 `registerStudyCard`，输出复习行/待办行补建、牌组迁移、起点写入与入队标志。
pub fn register_plan(args: &Value) -> KnResult<Value> {
    let card = args.get("card").cloned().unwrap_or(Value::Null);
    let kind = match kind_of(&card) {
        Some(k) if k != "folder" => k,
        _ => return Ok(json!({"registered": false})),
    };
    let id = args["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let now = args["now"].as_i64().ok_or_else(|| invalid("时间无效。"))?;
    let s = settings(args.get("settings"));
    let rv = args.get("review");
    let review_exists = rv.and_then(|r| r.get("exists")).is_some_and(truthy);
    let mut enabled_after = rv
        .and_then(|r| r.get("enabled"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let review_deck = rv.and_then(|r| r.get("deckId")).and_then(Value::as_str);
    let explicit = args.get("reviewDeckId").and_then(Value::as_str);
    let cloze = kind == "cloze";
    let (mut inserted, mut updated) = (false, false);
    let mut deck_id = review_deck.map(str::to_owned);
    if cloze {
        if let Some(d) = explicit {
            if !args["targetDeckActive"].as_bool().unwrap_or(false) {
                return Err(invalid("目标位置不存在。"));
            }
            deck_id = Some(d.to_owned());
        }
        if !review_exists {
            inserted = true;
            enabled_after = 0;
            if explicit.is_none() {
                deck_id = Some(
                    args.get("membershipContainerId")
                        .and_then(Value::as_str)
                        .unwrap_or("review-deck:default")
                        .to_owned(),
                );
            }
        } else if let Some(d) = explicit {
            updated = review_deck != Some(d);
        }
    }
    let memory_event = explicit.is_some() && (inserted || updated);
    let active = cloze && enabled_after == 1;
    let due = if s.wait > 0.0 {
        new_reading_due(now, &s, tz_of(args).as_ref())?
    } else {
        now
    };
    let reading_inserted = !args
        .get("reading")
        .and_then(|r| r.get("exists"))
        .is_some_and(truthy);
    let reading_enabled = if active { 0 } else { 1 };
    let ascending = args["ascendingTodoPriority"].as_bool().unwrap_or(false);
    let (mut origin, mut start) = (None, None);
    if reading_inserted
        && ascending
        && !truthy(args.get("todoStartUnavailable").unwrap_or(&Value::Null))
    {
        let o = origin_value(&s, false)?;
        if !truthy(args.get("hasTodoStart").unwrap_or(&Value::Null))
            && !truthy(args.get("hasClear").unwrap_or(&Value::Null))
        {
            start = Some(json!({"due": due, "origin": o}));
        }
        origin = Some(o);
    }
    let version = args["deckVersion"]
        .as_str()
        .filter(|x| !x.is_empty())
        .unwrap_or(&s.version);
    let fr = fresh(id, now, 0, version);
    let review_insert = if inserted {
        json!({"deckId": deck_id, "algorithmVersion": fr["algorithm_version"], "state": fr["state"], "dueAt": now, "enabled": 0})
    } else {
        Value::Null
    };
    let memory_event_val = if memory_event {
        json!({"scope": "review_deck_card", "a": id, "b": "__membership__", "state": "on", "payload": {"containerId": explicit}})
    } else {
        Value::Null
    };
    Ok(json!({
        "registered": true,
        "review": {"inserted": inserted, "deckId": deck_id, "updatedDeck": updated,
            "memoryEvent": memory_event, "enabledAfter": enabled_after},
        "reading": {"inserted": reading_inserted, "enabled": reading_enabled, "dueAt": due},
        "queue": {"todo": reading_enabled == 1, "review": active},
        "writes": {"review_insert": review_insert,
            "review_deck_update": if updated { json!(deck_id) } else { Value::Null },
            "memory_event": memory_event_val,
            "reading_insert": if reading_inserted { json!({"dueAt": due, "enabled": reading_enabled}) } else { Value::Null },
            "todo_origin": origin, "todo_start": start},
    }))
}
