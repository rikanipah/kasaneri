//! 留存事件的嵌套 JSON 按离线引擎插入顺序序列化。
use super::*;
fn build_schedule(c: &Value, review: bool, state_json: &str, dl: &Value) -> String {
    let last = c
        .get("readingLastAt")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    let mut reading = json!({"enabled": bool_num(c.get("readingEnabled"))});
    for (k, f) in [
        ("due_at", "readingDueAt"),
        ("interval_ms", "readingIntervalMs"),
        ("reps", "readingReps"),
    ] {
        putv(&mut reading, k, c.get(f).cloned());
    }
    reading["last_read_at"] = last;
    let review_v = if review {
        let mut r = json!({"enabled": bool_num(c.get("enabled"))});
        putv(&mut r, "due_at", c.get("dueAt").cloned());
        putv(&mut r, "stage", c.get("stage").cloned());
        let alg = c
            .get("algorithmVersion")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("ts-fsrs/6.0.0:FSRS-6");
        r["state"] = json!(state_json);
        r["algorithm_version"] = json!(alg);
        r["day_learning"] = dl.clone();
        r
    } else {
        Value::Null
    };
    let mut out = json!({"reading": reading, "review": review_v});
    putv(&mut out, "later", tag_of(c, "later").then_some(json!(true)));
    out["leech"] = json!(tag_of(c, "leech"));
    out["hold"] = json!(tag_of(c, "hold"));
    out["buried"] = json!(false);
    jstr(&out)
}

fn origin_shift(c: &Value) -> Value {
    let mut m = Map::new();
    if let Some(v) = c.get("readingOrigin") {
        m.insert("origin".into(), v.clone());
    }
    m.insert("pending".into(), Value::Null);
    Value::Object(m)
}

/// 对齐 offline-retention.ts#retentionEvent：返回 None 表示缺少普通排程切换依据。
pub fn retention_event(c: &Value, n: &Value, at: i64, uuid: UuidFn<'_>, tag: bool) -> Opt {
    let converted = c.get("retentionSource").and_then(Value::as_str) == Some("convertedReview");
    let review = str_at(c, "kind") == "cloze" || state_len(c.get("state")) > 0;
    let blocked = (converted
        && (!review || !truthy(c.get("readingOrigin")) || !truthy(n.get("readingOrigin"))))
        || tag_of(c, "leech") != tag_of(n, "leech")
        || tag_of(c, "buried")
        || truthy(c.get("buriedUntil"))
        || truthy(c.get("readingBuriedUntil"))
        || truthy(c.get("readingPendingGrade"));
    if blocked {
        return Ok(None);
    }
    let (state_json, dl) = if str_at(c, "kind") == "cloze" && state_len(c.get("state")) == 0 {
        let iso = iso_js(int_at(c, "dueAt"))?;
        let (idj, isoj) = (jstr(&json!(str_at(c, "id"))), jstr(&json!(iso)));
        let s = format!("{{\"cardId\":{idj},\"state\":0,\"reps\":0,\"lapses\":0,\"learningStep\":0,\"scheduledDays\":0,\"stability\":0,\"difficulty\":0,\"dueAt\":{isoj},\"lastReviewAt\":null,\"scheduleStatus\":\"new\",\"dayLearning\":0}}");
        (s, json!(0))
    } else {
        let state = c.get("state").cloned().unwrap_or(Value::Null);
        let dl = state
            .get("dayLearning")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!(0));
        (jstr(&state), dl)
    };
    let before_state = build_schedule(c, review, &state_json, &dl);
    let after_state = build_schedule(n, review, &state_json, &dl);
    let action = if tag { "tags" } else { "queue" };
    let op = if tag_of(n, "hold") && !bool_at(c, "enabled") && !bool_at(c, "readingEnabled") {
        "hold-disabled"
    } else {
        "schedule"
    };
    let event_id = format!("schedule:{}", uuid());
    let group_id = if tag { None } else { Some(uuid()) };
    let mut details = json!({"action": action});
    putv(
        &mut details,
        "todoShift",
        converted.then(|| json!({"previous": origin_shift(c), "next": origin_shift(n)})),
    );
    putv(&mut details, "groupId", group_id.map(|g| json!(g)));
    details["operation"] = json!(op);
    details["category"] = json!("operation");
    let details = jstr(&details);
    let out = json!({"id": event_id, "kind": "schedule", "nodeId": str_at(c, "id"), "reviewedAt": at, "beforeState": before_state, "afterState": after_state, "details": details, "rating": null, "action": action, "algorithmVersion": null, "undoneAt": null});
    Ok(Some(out))
}

#[cfg(test)]
#[path = "card_state_plan_tests.rs"]
mod tests;
