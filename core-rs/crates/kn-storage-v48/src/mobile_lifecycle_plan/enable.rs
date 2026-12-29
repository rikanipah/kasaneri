//! 单卡与批量启停计划：模式校验、事件与批次计数/回滚（对齐 enrollment.ts 的 setCardEnabled*）。
use super::common::{
    assert_hold_batch, card_reading, card_review, dedupe, fresh, ids_arg, invalid, js_number,
    kind_of, new_reading_due, obj, origin_value, set_reading, settings, truthy, tz_of, HELD_ENROLL,
    MODE_BAD, RECHECK,
};
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::HashSet;
use super::enrollment::has_continuable_memory;
#[derive(Clone)]
struct Batch {
    id: String,
    size: usize,
}
fn local_value(batch: Option<Value>, todo_before: Option<Value>) -> Value {
    let mut pairs = Vec::new();
    if let Some(b) = batch {
        pairs.push(("batch", b));
    }
    if let Some(t) = todo_before {
        pairs.push(("todoBefore", t));
    }
    obj(pairs)
}
fn event(category: &str, operation: &str, reset: bool, group: Option<&str>, local: Value) -> Value {
    let mut d = Vec::new();
    if !category.is_empty() {
        d.push(("category", json!(category)));
    }
    if !operation.is_empty() {
        d.push(("operation", json!(operation)));
    }
    if reset {
        d.push(("reset", json!(true)));
    }
    if let Some(g) = group {
        d.push(("groupId", json!(g)));
    }
    json!({"details": obj(d), "local": local})
}
fn enable_one(
    shared: &Value,
    card: &Value,
    id: &str,
    enabled: bool,
    memory_mode: &str,
    batch: Option<&Batch>,
    group_override: Option<&str>,
) -> KnResult<Value> {
    if !matches!(memory_mode, "preserve" | "new") || (memory_mode == "new" && !enabled) {
        return Err(invalid(MODE_BAD));
    }
    let kind = kind_of(card);
    if kind.is_none() || kind == Some("folder") {
        return Err(invalid("卡片不存在。"));
    }
    let cloze = kind == Some("cloze");
    if memory_mode == "new" && !cloze {
        return Err(invalid(MODE_BAD));
    }
    if truthy(card.get("held").unwrap_or(&Value::Null)) {
        return Err(invalid(HELD_ENROLL));
    }
    let sched = card
        .get("schedule")
        .filter(|v| v.is_object())
        .ok_or_else(|| invalid("卡片缺少待办排程。"))?;
    if cloze && !sched.get("review").is_some_and(Value::is_object) {
        return Err(invalid("卡片缺少待办排程。"));
    }
    let now = shared["now"]
        .as_i64()
        .ok_or_else(|| invalid("时间无效。"))?;
    let s = settings(shared.get("settings"));
    let ascending = shared["ascendingTodoPriority"].as_bool().unwrap_or(false);
    let current = if cloze {
        sched
            .get("review")
            .and_then(|r| r.get("enabled"))
            .and_then(Value::as_i64)
    } else {
        sched["reading"]["enabled"].as_i64()
    };
    let eff = card
        .get("applyEnabled")
        .and_then(Value::as_bool)
        .map(i64::from)
        .or(current);
    let target = i64::from(enabled);
    if eff == Some(target) {
        return Ok(json!({"changed": false, "id": id}));
    }
    let learned = has_continuable_memory(sched.get("review").and_then(|r| r.get("state")));
    let mut after = sched.clone();
    let todo_before = card.get("todoBefore").cloned().unwrap_or(Value::Null);
    let mut writes = vec![
        (
            "table",
            json!(if cloze {
                "review_cards"
            } else {
                "reading_state"
            }),
        ),
        (
            "clear_todo_extras",
            json!(cloze && card.get("todoBefore").is_none_or(truthy)),
        ),
    ];
    let (mut origin, mut reset_reading, mut reset_review_new) = (None, Value::Null, Value::Null);
    if cloze {
        if enabled {
            after["reading"]["enabled"] = json!(0);
            writes.push(("disable_reading", json!(true)));
            writes.push(("mark_cloze_study_enabled", json!(true)));
        } else {
            let due = new_reading_due(now, &s, tz_of(shared).as_ref())?;
            set_reading(&mut after, 1, due);
            reset_reading = json!({"enabled": 1, "due_at": due, "interval_ms": 0, "reps": 0, "last_read_at": Value::Null});
            if ascending {
                origin = Some(origin_value(&s, true)?);
            }
        }
        after["review"]["enabled"] = json!(target);
        let was = sched
            .get("review")
            .and_then(|r| r.get("enabled"))
            .and_then(Value::as_i64);
        if enabled && was == Some(0) && (!learned || memory_mode == "new") {
            let version = card
                .get("deckVersion")
                .and_then(Value::as_str)
                .filter(|x| !x.is_empty())
                .or_else(|| shared["deckVersion"].as_str().filter(|x| !x.is_empty()))
                .unwrap_or(&s.version);
            let fr = fresh(id, now, 1, version);
            if let Some(r) = after["review"].as_object_mut() {
                r.insert("state".into(), fr["state"].clone());
                r.insert("due_at".into(), json!(now));
                r.insert("stage".into(), json!(0));
                r.insert("day_learning".into(), json!(0));
                r.insert("algorithm_version".into(), fr["algorithm_version"].clone());
            }
            reset_review_new = json!({"state": fr["state"], "due_at": now, "stage": 0,
                "day_learning": 0, "learning_step": 0, "algorithm_version": fr["algorithm_version"]});
        }
    } else if let Some(rd) = after.get_mut("reading").and_then(Value::as_object_mut) {
        rd.insert("enabled".into(), json!(target));
    }
    writes.push(("todo_origin", origin.clone().unwrap_or(Value::Null)));
    writes.push(("reset_reading", reset_reading));
    writes.push(("reset_review_new", reset_review_new));
    let group_id = if let Some(b) = batch {
        Some(b.id.clone())
    } else if enabled {
        Some(
            group_override
                .map(str::to_owned)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        )
    } else {
        None
    };
    let batch_val = batch.map(|b| json!({"id": b.id, "size": b.size}));
    let gid = group_id.as_deref();
    let mut events = Vec::new();
    if cloze {
        if enabled {
            let reset_chosen = learned && memory_mode == "new";
            if reset_chosen {
                events.push(event(
                    "operation",
                    "reset-review-data",
                    false,
                    gid,
                    local_value(batch_val.clone(), None),
                ));
            }
            let local = local_value(batch_val.clone(), Some(todo_before.clone()));
            events.push(event("review", "enroll-review", reset_chosen, gid, local));
        } else {
            let local = local_value(batch_val.clone(), Some(todo_before.clone()));
            events.push(event("review", "pause-todo", false, gid, local));
        }
    } else {
        events.push(event(
            "",
            "",
            false,
            gid,
            local_value(batch_val.clone(), None),
        ));
    }
    Ok(json!({
        "changed": true, "id": id, "before": sched, "after": after,
        "eventId": card.get("eventId").cloned().unwrap_or(Value::Null),
        "events": events, "writes": obj(writes),
    }))
}
/// 单卡启停计划。
pub fn enable_plan(args: &Value) -> KnResult<Value> {
    let id = args["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let enabled = args["enabled"]
        .as_bool()
        .ok_or_else(|| invalid("无效请求。"))?;
    let mode = match args.get("memoryMode") {
        None => "preserve",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return Err(invalid(MODE_BAD)),
    };
    enable_one(
        args,
        &args.get("card").cloned().unwrap_or(Value::Null),
        id,
        enabled,
        mode,
        None,
        args.get("groupId").and_then(Value::as_str),
    )
}
/// 批量启停计划：先做留存判断拦截，再校验决定与需选择卡，按原始顺序产出并核对变更数（不等即整批回滚）。
pub fn enable_batch_plan(args: &Value) -> KnResult<Value> {
    let ids = ids_arg(args)?;
    let cards = args["cards"]
        .as_object()
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let enabled = args["enabled"]
        .as_bool()
        .ok_or_else(|| invalid("无效请求。"))?;
    let (mut card_ids, mut hold_ids) = (Vec::new(), HashSet::new());
    for id in &ids {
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
    assert_hold_batch(&card_ids, &hold_ids, "enable")?;
    let decisions = match args.get("decisions") {
        None => None,
        Some(Value::Object(m)) => Some(m),
        Some(_) => return Err(invalid(MODE_BAD)),
    };
    let unique = dedupe(ids);
    let mut size = 0usize;
    let mut learned_ids = Vec::new();
    let compact = args["compact"].as_bool() == Some(true);
    for id in &unique {
        let card = cards.get(id).ok_or_else(|| invalid("卡片不存在。"))?;
        let kind = kind_of(card);
        if kind.is_none() || kind == Some("folder") {
            return Err(invalid("卡片不存在。"));
        }
        let cloze = kind == Some("cloze");
        let active = if cloze {
            let n = js_number(card_review(card).and_then(|r| r.get("enabled")));
            !n.is_nan() && n != 0.0
        } else {
            match card_reading(card).and_then(|r| r.get("enabled")) {
                None | Some(Value::Null) => true,
                Some(v) => js_number(Some(v)) == 1.0,
            }
        };
        if active != enabled {
            size += 1;
        }
        if compact
            && cloze
            && has_continuable_memory(card_review(card).and_then(|r| r.get("state")))
        {
            learned_ids.push(id);
        }
        let decision = decisions.and_then(|m| m.get(id));
        if let Some(d) = decision {
            if !enabled || !cloze || !matches!(d.as_str(), Some("preserve" | "new")) {
                return Err(invalid(MODE_BAD));
            }
        }
        // 加入复习默认保留原有记忆数据；仅显式提供非法决定时由上方校验拒绝。
    }
    // 桌面写事务保留排程快照和原有事件写入器，仅接收决策结果，避免往返完整卡片。
    if compact {
        return Ok(json!({"size":size, "learnedIds":learned_ids}));
    }
    let batch = Batch {
        id: args["groupId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        size,
    };
    let (mut changes, mut skipped) = (Vec::new(), Vec::new());
    for id in &unique {
        let card = cards.get(id).ok_or_else(|| invalid("卡片不存在。"))?;
        let mode = if enabled {
            decisions
                .and_then(|m| m.get(id))
                .and_then(Value::as_str)
                .unwrap_or("preserve")
        } else {
            "preserve"
        };
        let out = enable_one(args, card, id, enabled, mode, Some(&batch), None)?;
        if out["changed"].as_bool() == Some(true) {
            changes.push(
                json!({"id": id, "before": out["before"], "after": out["after"],
                "eventId": out["eventId"], "events": out["events"], "writes": out["writes"]}),
            );
        } else {
            skipped.push(json!(id));
        }
    }
    if changes.len() != size {
        return Err(invalid(RECHECK));
    }
    Ok(
        json!({"batch": {"id": batch.id, "size": batch.size}, "changes": changes, "skipped": skipped}),
    )
}
