//! 重置预览与写入计划：重置待办/复习与归零算法历史（对齐 resets.ts）。
use super::common::{
    assert_hold_batch, assert_not_held, dedupe, fresh, ids_arg, invalid, kind_of, new_reading_due,
    obj, opt_get, origin_value, require_card, set_reading, settings, truthy, tz_of,
};
use super::receipt::{
    capture_marker, marker_value, parse_base, parse_marker, prior_receipt, valid_card, valid_event,
    valid_time,
};
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::HashSet;
pub fn reset_plan(args: &Value) -> KnResult<Value> {
    match args["op"].as_str() {
        Some("resetTodo") => {
            let id = args["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid("卡片不存在。"))?;
            reset_todo_one(
                args,
                id,
                &args.get("card").cloned().unwrap_or(Value::Null),
                None,
            )
        }
        Some("resetReview") => reset_review(args),
        Some("clearAlgorithm") => clear_algorithm(args),
        Some(_) => Err(invalid("不支持的重置操作。")),
        None => Err(invalid("缺少重置操作。")),
    }
}
/// 一批只输出两种阅读状态和两种起点，不跨桥传输逐卡历史或复习状态。
pub(super) fn todo_reset_defaults(args: &Value) -> KnResult<Value> {
    let now = args["now"].as_i64().ok_or_else(|| invalid("时间无效。"))?;
    let config = settings(args.get("settings"));
    let due = new_reading_due(now, &config, tz_of(args).as_ref())?;
    let mut reading = json!({});
    let mut reviewing = json!({});
    set_reading(&mut reading, 1, due);
    set_reading(&mut reviewing, 0, due);
    Ok(json!({
        "reading": reading["reading"], "reviewing": reviewing["reading"],
        "origin": origin_value(&config, false)?, "pausedOrigin": origin_value(&config, true)?
    }))
}

fn reset_todo_one(args: &Value, id: &str, card: &Value, batch: Option<&Value>) -> KnResult<Value> {
    require_card(card)?;
    let sched = opt_get(args, card, "schedule")
        .filter(|v| v.is_object())
        .ok_or_else(|| invalid("卡片缺少待办排程。"))?;
    assert_not_held(sched)?;
    let now = args["now"].as_i64().ok_or_else(|| invalid("时间无效。"))?;
    let s = settings(args.get("settings"));
    let reviewing = sched
        .get("review")
        .and_then(|r| r.get("enabled"))
        .and_then(Value::as_i64)
        == Some(1);
    let due = new_reading_due(now, &s, tz_of(args).as_ref())?;
    let mut after = sched.clone();
    set_reading(&mut after, if reviewing { 0 } else { 1 }, due);
    let origin = if args["ascendingTodoPriority"].as_bool().unwrap_or(false) {
        Some(origin_value(
            &s,
            opt_get(args, card, "todoOriginPaused").is_some_and(truthy),
        )?)
    } else {
        None
    };
    let before_todo = opt_get(args, card, "todoBefore")
        .cloned()
        .unwrap_or(Value::Null);
    let after_todo = opt_get(args, card, "todoAfter")
        .cloned()
        .unwrap_or(Value::Null);
    let clear_id = opt_get(args, card, "clearId")
        .cloned()
        .unwrap_or(Value::Null);
    let mut details = vec![
        ("action", json!("queue")),
        ("category", json!("operation")),
        ("operation", json!("reset-todo")),
    ];
    if let Some(g) = batch.and_then(|b| b.get("id")) {
        details.push(("groupId", g.clone()));
    }
    Ok(json!({
        "op": "resetTodo", "id": id, "at": now, "before": sched, "after": after,
        "todoOrigin": origin, "clearTodoExtras": true, "todoBefore": before_todo, "todoAfter": after_todo,
        "details": obj(details),
        "undo": {"enabled": true, "op": "resetTodo", "id": id, "eventId": Value::Null, "at": now,
            "before": sched, "after": after, "todoBefore": before_todo, "todoAfter": after_todo, "clearId": clear_id},
        "scope": {"preserved": ["review", "history", "priority", "deck", "hold", "leech", "buried"],
            "cleared": ["todo_completion", "todo_adjustment", "reading_pending_grade"], "replaced": ["reading"],
            "history": "preserved", "undoable": true},
    }))
}
/// 批量重置待办：留存判断拦截、缺失卡拦截、统一批次号与原始规模，任一失败整批不产出。
pub fn reset_batch_plan(args: &Value) -> KnResult<Value> {
    let unique = dedupe(ids_arg(args)?);
    if unique.is_empty() {
        return Err(invalid("无效请求。"));
    }
    let cards = args["cards"]
        .as_object()
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let (mut card_ids, mut hold_ids) = (Vec::new(), HashSet::new());
    for id in &unique {
        if let Some(c) = cards
            .get(id)
            .filter(|c| kind_of(c).is_some_and(|k| k != "folder"))
        {
            card_ids.push(id.clone());
            if truthy(c.get("held").unwrap_or(&Value::Null)) {
                hold_ids.insert(id.clone());
            }
        }
    }
    assert_hold_batch(&card_ids, &hold_ids, "resetTodo")?;
    if card_ids.len() != unique.len() {
        return Err(invalid("卡片不存在。"));
    }
    let batch = json!({
        "id": args["batchId"].as_str().map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        "size": unique.len(),
    });
    let mut changes = Vec::new();
    for id in &unique {
        changes.push(reset_todo_one(
            args,
            id,
            &cards.get(id).cloned().unwrap_or(Value::Null),
            Some(&batch),
        )?);
    }
    Ok(json!({"batch": batch, "changes": changes}))
}
fn reset_review(args: &Value) -> KnResult<Value> {
    let id = args["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let card = args.get("card").cloned().unwrap_or(Value::Null);
    require_card(&card)?;
    if kind_of(&card) != Some("cloze") {
        return Err(invalid("请选择检测卡。"));
    }
    let sched = args
        .get("schedule")
        .filter(|v| v.is_object())
        .ok_or_else(|| invalid("卡片缺少待办排程。"))?;
    assert_not_held(sched)?;
    let now = args["now"].as_i64().ok_or_else(|| invalid("时间无效。"))?;
    let s = settings(args.get("settings"));
    let version = args["deckVersion"]
        .as_str()
        .filter(|x| !x.is_empty())
        .unwrap_or(&s.version);
    let enabled = sched
        .get("review")
        .and_then(|r| r.get("enabled"))
        .and_then(Value::as_i64)
        .unwrap_or(1);
    let mut after = sched.clone();
    after["review"] = fresh(id, now, enabled, version);
    Ok(json!({
        "op": "resetReview", "id": id, "at": now, "before": sched, "after": after,
        "details": {"action": "queue", "category": "operation", "operation": "reset-review-data"},
        "undo": {"enabled": true, "op": "resetReview", "id": id, "eventId": Value::Null, "at": now,
            "before": sched, "after": after, "clearId": args.get("clearId").cloned().unwrap_or(Value::Null)},
        "scope": {"preserved": ["reading", "history", "priority", "deck", "hold", "leech", "buried"],
            "cleared": [], "replaced": ["review"], "history": "preserved", "undoable": true},
    }))
}
pub(super) fn clear_algorithm(args: &Value) -> KnResult<Value> {
    let id = args["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let card = args.get("card").cloned().unwrap_or(Value::Null);
    require_card(&card)?;
    let sched = args
        .get("schedule")
        .filter(|v| v.is_object())
        .ok_or_else(|| invalid("卡片缺少待办排程。"))?;
    assert_not_held(sched)?;
    let s = settings(args.get("settings"));
    let ascending = args["ascendingTodoPriority"].as_bool().unwrap_or(false);
    let incoming = args.get("incoming").filter(|v| v.is_object());
    let raw = args.get("clear").and_then(|c| c.get("priorMarker"));
    let (priority, marker, clear_origin, prior_receipt_val, clear_event) =
        if let Some(inc) = incoming {
            let m = parse_marker(inc).ok_or_else(|| invalid("无效的归零凭据"))?;
            let cont = m.continuity.as_ref().map(|(r, _)| r.as_str());
            let receipt = prior_receipt(m.previous.as_deref(), raw, cont)?;
            (
                m.reset_priority.unwrap_or(5),
                Some(marker_value(&m)),
                None,
                receipt,
                m.clear_id.clone(),
            )
        } else {
            let now = args["now"].as_i64().ok_or_else(|| invalid("时间无效。"))?;
            let pr = if ascending {
                s.priority
            } else {
                s.priority.min(9)
            };
            let clear_id = args["clearId"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("clear:{}", uuid::Uuid::new_v4()));
            if !ascending {
                (pr, None, None, None, clear_id)
            } else {
                let prev = args["previousClearId"].as_str().map(str::to_owned);
                if !valid_card(id)
                    || !valid_time(now)
                    || !(1..=10).contains(&pr)
                    || !valid_event(&clear_id)
                    || prev.as_deref().is_some_and(|p| !valid_event(p))
                {
                    return Err(invalid("无效的归零标识、时间或优先度"));
                }
                let base = parse_base(
                    args.get("clear")
                        .and_then(|c| c.get("base"))
                        .unwrap_or(&Value::Null),
                )?;
                let p_origin = args
                    .get("clear")
                    .and_then(|c| c.get("priorOriginHash"))
                    .and_then(Value::as_str);
                let (m, org) = capture_marker(
                    id,
                    now,
                    pr,
                    clear_id.clone(),
                    prev.clone(),
                    &base,
                    (raw, p_origin),
                )?;
                let cont = m.continuity.as_ref().map(|(r, _)| r.as_str());
                let receipt = prior_receipt(prev.as_deref(), raw, cont)?;
                (pr, Some(marker_value(&m)), org, receipt, clear_id)
            }
        };
    let now = incoming
        .and_then(|i| i.get("at"))
        .and_then(Value::as_i64)
        .or_else(|| args["now"].as_i64())
        .ok_or_else(|| invalid("时间无效。"))?;
    let reviewing = sched
        .get("review")
        .and_then(|r| r.get("enabled"))
        .and_then(Value::as_i64)
        == Some(1);
    let has_review = sched.get("review").is_some_and(Value::is_object);
    let version = args["deckVersion"]
        .as_str()
        .filter(|x| !x.is_empty())
        .unwrap_or(&s.version);
    let due = new_reading_due(now, &s, tz_of(args).as_ref())?;
    let after = json!({
        "leech": false, "hold": sched.get("hold").is_some_and(truthy), "buried": false,
        "reading": {"enabled": if reviewing { 0 } else { 1 }, "due_at": due, "interval_ms": 0,
            "reps": 0, "last_read_at": Value::Null},
        "review": if has_review { fresh(id, now, if reviewing { 1 } else { 0 }, version) } else { Value::Null },
    });
    let todo_origin_val = if ascending {
        Some(origin_value(&s, false)?)
    } else {
        None
    };
    let has_marker = marker.is_some();
    Ok(json!({
        "op": "clearAlgorithm", "id": id, "at": now, "before": sched, "after": after,
        "priority": priority, "clearHistory": true, "todoOrigin": todo_origin_val,
        "marker": marker, "origin": clear_origin, "priorReceipt": prior_receipt_val,
        "persistMarker": has_marker, "recordClear": !has_marker, "clearEventId": clear_event,
        "details": {"action": "clear", "category": "clear", "operation": "clear-algorithm"},
        "undo": {"enabled": false},
        "scope": {"preserved": ["identity", "deck", "relations", "manual_tags", "hold"],
            "cleared": ["review_log", "reading_log", "study_operations", "anki_review_log", "leech", "later",
                "buried", "buried_until", "todo_extras", "todo_origin_paused", "undo_entries"],
            "replaced": ["reading", "review", "priority"], "history": "cleared", "undoable": false},
    }))
}
