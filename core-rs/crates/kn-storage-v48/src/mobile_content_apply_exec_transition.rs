//! 挂载端内容应用执行：改型过渡计划与执行（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 改型过渡（对齐桌面 planKindTransition） ----------

pub(crate) fn read_schedule_json(db: &Connection, node_id: &str) -> KnResult<Option<Value>> {
    let reading = db
        .query_row(
            "SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?1",
            [node_id],
            |r| {
                let last: Option<i64> = r.get(4)?;
                let mut map = Map::new();
                map.insert("enabled".to_owned(), json!(r.get::<_, i64>(0)?));
                map.insert("due_at".to_owned(), json!(r.get::<_, i64>(1)?));
                map.insert("interval_ms".to_owned(), json!(r.get::<_, i64>(2)?));
                map.insert("reps".to_owned(), json!(r.get::<_, i64>(3)?));
                map.insert(
                    "last_read_at".to_owned(),
                    last.map_or(Value::Null, |value| json!(value)),
                );
                Ok(Value::Object(map))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some(reading) = reading else {
        return Ok(None);
    };
    let review = db
        .query_row(
            "SELECT enabled,due_at,stage,state,algorithm_version,day_learning FROM review_cards WHERE node_id=?1",
            [node_id],
            |r| {
                let day: Option<i64> = r.get(5)?;
                let mut map = Map::new();
                map.insert("enabled".to_owned(), json!(r.get::<_, i64>(0)?));
                map.insert("due_at".to_owned(), json!(r.get::<_, i64>(1)?));
                map.insert("stage".to_owned(), json!(r.get::<_, i64>(2)?));
                map.insert("state".to_owned(), json!(r.get::<_, String>(3)?));
                map.insert("algorithm_version".to_owned(), json!(r.get::<_, String>(4)?));
                map.insert(
                    "day_learning".to_owned(),
                    day.map_or(Value::Null, |value| json!(value)),
                );
                Ok(Value::Object(map))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let has_tag = |tag: &str| -> KnResult<bool> {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag=?2)",
            params![node_id, tag],
            |r| r.get(0),
        )
        .map_err(map_sql_err)
    };
    let buried = has_tag("buried")?;
    let mut schedule = Map::new();
    schedule.insert("reading".to_owned(), reading);
    schedule.insert("review".to_owned(), review.unwrap_or(Value::Null));
    schedule.insert("leech".to_owned(), json!(has_tag("leech")?));
    if has_tag("later")? {
        schedule.insert("later".to_owned(), json!(true));
    }
    schedule.insert("hold".to_owned(), json!(has_tag("hold")?));
    schedule.insert("buried".to_owned(), json!(buried));
    if buried {
        let until: i64 = db
            .query_row(
                "SELECT buried_until FROM reading_state WHERE node_id=?1",
                [node_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?
            .unwrap_or(0);
        if until != 0 {
            schedule.insert("buriedUntil".to_owned(), json!(until));
        }
    }
    Ok(Some(Value::Object(schedule)))
}

pub(crate) fn take_todo_snapshot(db: &Connection, node_id: &str) -> KnResult<Value> {
    let mut items = Vec::with_capacity(3);
    for field in ["todoOrigin", "todoAdjustment", "readingPendingGrade"] {
        items.push(setting_or_null(db, &format!("{field}:{node_id}"))?);
    }
    Ok(Value::Array(items))
}

pub(crate) fn transition_basis(
    db: &Connection,
    node_id: &str,
    schedule: &Value,
    todo: &Value,
) -> KnResult<String> {
    let clear = local_clear_id(db, node_id)?;
    let payload = Value::Array(vec![
        Value::String(node_id.to_owned()),
        clear.map_or(Value::Null, Value::String),
        schedule.clone(),
        todo.clone(),
    ]);
    Ok(crate::mobile_point_exchange::sha_json(&payload))
}

pub(crate) enum KindTransitionAction {
    Forget,
    Forward {
        edge: Value,
        reading: Value,
        todo: Value,
    },
    Reverse {
        edge: Value,
        reading: Value,
        todo: Value,
    },
}

pub(crate) enum KindTransitionPlan {
    None,
    Blocked,
    Action(Box<KindTransitionAction>),
}

pub(crate) fn plan_kind_transition(
    db: &Connection,
    node_id: &str,
    previous: Option<&str>,
    value: &Value,
    ascending: bool,
) -> KnResult<KindTransitionPlan> {
    let Some(previous) = previous else {
        return Ok(KindTransitionPlan::None);
    };
    if !ascending {
        return Ok(KindTransitionPlan::None);
    }
    let kind = value
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if (previous == "cloze") == (kind == "cloze") {
        return Ok(KindTransitionPlan::None);
    }
    let current = read_schedule_json(db, node_id)?;
    let edge = value.get("kindTransition").cloned().unwrap_or(Value::Null);
    if !js_truthy(&edge) {
        let enabled = current
            .as_ref()
            .and_then(|schedule| schedule.get("review"))
            .and_then(|review| review.get("enabled"))
            .is_some_and(js_truthy);
        let hold = current
            .as_ref()
            .and_then(|schedule| schedule.get("hold"))
            .is_some_and(js_truthy);
        if enabled && !hold {
            return Ok(KindTransitionPlan::Blocked);
        }
        return Ok(KindTransitionPlan::Action(Box::new(
            KindTransitionAction::Forget,
        )));
    }
    let Some(schedule) = current else {
        return Ok(KindTransitionPlan::Blocked);
    };
    let Some(review) = schedule.get("review").filter(|item| js_truthy(item)) else {
        return Ok(KindTransitionPlan::Blocked);
    };
    if schedule.get("hold").is_some_and(js_truthy) {
        return Ok(KindTransitionPlan::Blocked);
    }
    let todo = take_todo_snapshot(db, node_id)?;
    let local = transition_basis(db, node_id, &schedule, &todo)?;
    let reverse = edge.get("reverse").is_some_and(js_truthy);
    let expected = if reverse {
        edge.get("after")
    } else {
        edge.get("before")
    };
    if expected.and_then(Value::as_str) != Some(local.as_str()) {
        return Ok(KindTransitionPlan::Blocked);
    }
    let Some(review_map) = review.as_object() else {
        return Ok(KindTransitionPlan::Blocked);
    };
    if reverse {
        let saved = setting_or_null(db, &format!("kindPrior:{node_id}"))?;
        if !saved.is_object() {
            return Ok(KindTransitionPlan::Blocked);
        }
        let saved_event = saved.get("event").and_then(Value::as_str);
        if saved_event.is_none() || saved_event != edge.get("event").and_then(Value::as_str) {
            return Ok(KindTransitionPlan::Blocked);
        }
        if review_map.get("enabled").is_some_and(js_truthy) {
            return Ok(KindTransitionPlan::Blocked);
        }
        let saved_reading = saved.get("reading").cloned().unwrap_or(Value::Null);
        let saved_todo = saved.get("todo").cloned().unwrap_or(Value::Null);
        let Some(mut restored) = schedule.as_object().cloned() else {
            return Ok(KindTransitionPlan::Blocked);
        };
        restored.insert("reading".to_owned(), saved_reading.clone());
        let mut restored_review = review_map.clone();
        restored_review.insert("enabled".to_owned(), json!(1));
        restored.insert("review".to_owned(), Value::Object(restored_review));
        let basis = transition_basis(db, node_id, &Value::Object(restored), &saved_todo)?;
        if edge.get("before").and_then(Value::as_str) != Some(basis.as_str()) {
            return Ok(KindTransitionPlan::Blocked);
        }
        return Ok(KindTransitionPlan::Action(Box::new(
            KindTransitionAction::Reverse {
                edge,
                reading: saved_reading,
                todo: saved_todo,
            },
        )));
    }
    if !review_map.get("enabled").is_some_and(js_truthy) {
        return Ok(KindTransitionPlan::Blocked);
    }
    let due = edge.get("due").cloned().unwrap_or(Value::Null);
    let mut reading_map = Map::new();
    reading_map.insert("enabled".to_owned(), json!(1));
    reading_map.insert("due_at".to_owned(), due);
    reading_map.insert("interval_ms".to_owned(), json!(0));
    reading_map.insert("reps".to_owned(), json!(0));
    reading_map.insert("last_read_at".to_owned(), Value::Null);
    let reading = Value::Object(reading_map);
    let Some(mut next) = schedule.as_object().cloned() else {
        return Ok(KindTransitionPlan::Blocked);
    };
    next.insert("reading".to_owned(), reading.clone());
    let mut next_review = review_map.clone();
    next_review.insert("enabled".to_owned(), json!(0));
    next.insert("review".to_owned(), Value::Object(next_review));
    let origin = edge.get("origin").cloned().unwrap_or(Value::Null);
    let check_todo = json!([origin, Value::Null, Value::Null]);
    let basis = transition_basis(db, node_id, &Value::Object(next), &check_todo)?;
    if edge.get("after").and_then(Value::as_str) != Some(basis.as_str()) {
        return Ok(KindTransitionPlan::Blocked);
    }
    let current_reading = schedule.get("reading").cloned().unwrap_or(Value::Null);
    Ok(KindTransitionPlan::Action(Box::new(
        KindTransitionAction::Forward {
            edge,
            reading: current_reading,
            todo,
        },
    )))
}

pub(crate) fn write_reading_schedule(
    db: &Connection,
    node_id: &str,
    enabled: i64,
    due_at: i64,
    interval_ms: i64,
    reps: i64,
    last_read_at: Option<i64>,
) -> KnResult<()> {
    db.execute(
        "UPDATE reading_state SET enabled=?1,due_at=?2,interval_ms=?3,reps=?4,last_read_at=?5,revision=revision+1 WHERE node_id=?6",
        params![enabled, due_at, interval_ms, reps, last_read_at, node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn execute_kind_transition(
    db: &Connection,
    node_id: &str,
    action: KindTransitionAction,
) -> KnResult<()> {
    match action {
        KindTransitionAction::Forget => {
            delete_setting(db, &format!("kindTransition:{node_id}"))?;
            delete_setting(db, &format!("kindPrior:{node_id}"))?;
        }
        KindTransitionAction::Forward {
            edge,
            reading,
            todo,
        } => {
            let receipt = json!({
                "event": edge.get("event").cloned().unwrap_or(Value::Null),
                "reading": reading,
                "todo": todo,
            });
            set_setting_value(db, &format!("kindPrior:{node_id}"), &receipt)?;
            delete_setting(db, &format!("todoAdjustment:{node_id}"))?;
            delete_setting(db, &format!("readingPendingGrade:{node_id}"))?;
            let due = edge
                .get("due")
                .and_then(|value| js_safe_integer(Some(value)))
                .unwrap_or(0);
            write_reading_schedule(db, node_id, 1, due, 0, 0, None)?;
            let origin = edge.get("origin").cloned().unwrap_or(Value::Null);
            set_setting_value(db, &format!("todoOrigin:{node_id}"), &origin)?;
            set_setting_value(db, &format!("kindTransition:{node_id}"), &edge)?;
        }
        KindTransitionAction::Reverse {
            edge,
            reading,
            todo,
        } => {
            db.execute(
                "UPDATE review_cards SET enabled=1,revision=revision+1 WHERE node_id=?1",
                [node_id],
            )
            .map_err(map_sql_err)?;
            let enabled = reading
                .get("enabled")
                .and_then(|value| js_safe_integer(Some(value)))
                .unwrap_or(1);
            let due = reading
                .get("due_at")
                .and_then(|value| js_safe_integer(Some(value)))
                .unwrap_or(0);
            let interval = reading
                .get("interval_ms")
                .and_then(|value| js_safe_integer(Some(value)))
                .unwrap_or(0);
            let reps = reading
                .get("reps")
                .and_then(|value| js_safe_integer(Some(value)))
                .unwrap_or(0);
            let last = reading
                .get("last_read_at")
                .and_then(|value| js_safe_integer(Some(value)));
            write_reading_schedule(db, node_id, enabled, due, interval, reps, last)?;
            for (index, field) in ["todoOrigin", "todoAdjustment", "readingPendingGrade"]
                .iter()
                .enumerate()
            {
                let item = todo.get(index).cloned().unwrap_or(Value::Null);
                let key = format!("{field}:{node_id}");
                if item.is_null() {
                    delete_setting(db, &key)?;
                } else {
                    set_setting_value(db, &key, &item)?;
                }
            }
            set_setting_value(db, &format!("kindTransition:{node_id}"), &edge)?;
            delete_setting(db, &format!("kindPrior:{node_id}"))?;
        }
    }
    Ok(())
}
