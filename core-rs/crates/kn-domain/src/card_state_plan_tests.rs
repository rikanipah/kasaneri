use kn_kernel::KnError;
use serde_json::{json, Value};

use super::*;

fn tz(name: &str) -> TzSpec {
    TzSpec::Iana(name.to_owned())
}
fn v(res: KnResult<Value>) -> Value {
    assert!(res.is_ok());
    res.unwrap_or(Value::Null)
}
fn ev(res: KnResult<Option<Value>>) -> Value {
    assert!(res.is_ok());
    res.ok().flatten().unwrap_or(Value::Null)
}
fn parsed(s: &Value) -> Value {
    serde_json::from_str(s.as_str().unwrap_or("{}")).unwrap_or(Value::Null)
}
fn ids(items: &[&str]) -> impl FnMut() -> String {
    let mut it: std::vec::IntoIter<String> = items
        .iter()
        .map(|s| (*s).to_owned())
        .collect::<Vec<_>>()
        .into_iter();
    move || it.next().unwrap_or_else(|| "fallback".to_owned())
}
fn re(c: &Value, n: &Value, at: i64, tag: bool, list: &[&str]) -> KnResult<Option<Value>> {
    retention_event(c, n, at, &mut ids(list), tag)
}
fn snap(kind: &str, rev: bool, read: bool, stage: i64) -> Value {
    json!({"kind": kind, "review_enabled": rev, "reading_enabled": read, "has_review": true, "has_reading": true, "review_stage": stage})
}
fn event_card() -> Value {
    json!({"id": "c1", "kind": "cloze", "enabled": false, "readingEnabled": false, "stage": 2, "dueAt": 1_700_000_000_000_i64, "state": {}, "tags": [], "revision": 1})
}

#[test]
fn with_retention_round_trips_sources_and_is_idempotent() {
    let cases = [
        (json!({"kind": "cloze", "enabled": true}), "review", false),
        (
            json!({"kind": "cloze", "readingEnabled": true}),
            "todo",
            true,
        ),
        (
            json!({"kind": "cloze", "readingEnabled": true, "stage": 2}),
            "pausedTodo",
            true,
        ),
        (
            json!({"kind": "cloze", "readingEnabled": true, "readingOrigin": {"paused": true}}),
            "pausedTodo",
            true,
        ),
        (json!({"kind": "cloze"}), "disabled", false),
        (
            json!({"kind": "topic", "readingEnabled": true}),
            "todo",
            true,
        ),
        (
            json!({"kind": "topic", "readingEnabled": false}),
            "completed",
            false,
        ),
        (json!({"kind": "material"}), "todo", true),
        (
            json!({"kind": "material", "readingEnabled": true, "retentionSource": "convertedReview"}),
            "todo",
            true,
        ),
    ];
    for (base, expected, reading) in cases {
        let mut c = base;
        c["id"] = json!("x");
        c["revision"] = json!(2);
        c["tags"] = json!(["later"]);
        let held = v(with_retention(&c, true));
        let next = held["card"].clone();
        assert_eq!(held["changed"], json!(true));
        assert_eq!(next["retentionSource"], json!(expected));
        assert_eq!(next["enabled"], json!(false));
        assert_eq!(next["readingEnabled"], json!(false));
        assert_eq!(next["revision"], json!(3));
        assert_eq!(next["tags"], json!(["later", "hold"]));
        assert_eq!(
            with_retention(&next, true),
            Ok(json!({"changed": false, "card": next}))
        );
        let restored = v(with_retention(&next, false))["card"].clone();
        assert_eq!(restored.get("retentionSource"), None);
        assert_eq!(restored["tags"], json!(["later"]));
        assert_eq!(restored["revision"], json!(4));
        assert_eq!(restored["enabled"], json!(expected == "review"));
        assert_eq!(restored["readingEnabled"], json!(reading));
    }
}

#[test]
fn with_retention_rejects_missing_or_conflicting_prior_state() {
    let err = Err(KnError::InvalidInput(
        "留存前的状态缺失或冲突，已保留原状。".into(),
    ));
    assert_eq!(
        with_retention(&json!({"kind": "cloze", "tags": ["hold"]}), false),
        err
    );
    for bad in [
        json!({"kind": "cloze", "tags": ["hold"], "retentionSource": "completed"}),
        json!({"kind": "topic", "tags": ["hold"], "retentionSource": "review"}),
        json!({"kind": "cloze", "tags": ["hold"], "retentionSource": "review", "enabled": true}),
        json!({"kind": "topic", "tags": ["hold"], "retentionSource": "todo", "readingEnabled": true}),
        json!({"kind": "cloze", "tags": ["hold"], "retentionSource": "nope"}),
    ] {
        assert_eq!(with_retention(&bad, false), err);
    }
}

#[test]
fn retention_event_builds_schedule_and_returns_none_on_missing_evidence() {
    let card = event_card();
    let mut next = card.clone();
    next["tags"] = json!(["hold"]);
    next["retentionSource"] = json!("review");
    let e = ev(re(&card, &next, 1234, false, &["u1", "u2"]));
    assert_eq!(e["id"], json!("schedule:u1"));
    assert_eq!(e["kind"], json!("schedule"));
    assert_eq!(e["nodeId"], json!("c1"));
    assert_eq!(e["reviewedAt"], json!(1234));
    assert_eq!(e["action"], json!("queue"));
    assert_eq!(e["algorithmVersion"], Value::Null);
    let want = json!({"action": "queue", "groupId": "u2", "operation": "hold-disabled", "category": "operation"});
    assert_eq!(parsed(&e["details"]), want);
    let before = parsed(&e["beforeState"]);
    let state = "{\"cardId\":\"c1\",\"state\":0,\"reps\":0,\"lapses\":0,\"learningStep\":0,\"scheduledDays\":0,\"stability\":0,\"difficulty\":0,\"dueAt\":\"2023-11-14T22:13:20.000Z\",\"lastReviewAt\":null,\"scheduleStatus\":\"new\",\"dayLearning\":0}";
    let want = json!({"reading": {"enabled": 0, "last_read_at": null}, "review": {"enabled": 0, "due_at": 1_700_000_000_000_i64, "stage": 2, "state": state, "algorithm_version": "ts-fsrs/6.0.0:FSRS-6", "day_learning": 0}, "leech": false, "hold": false, "buried": false});
    assert_eq!(before, want);
    let mut leech = next.clone();
    leech["tags"] = json!(["hold", "leech"]);
    assert_eq!(re(&card, &leech, 1, false, &[]), Ok(None));
    for (key, val) in [
        ("buriedUntil", json!(5)),
        ("readingBuriedUntil", json!(5)),
        ("readingPendingGrade", json!(true)),
    ] {
        let mut c = card.clone();
        c[key] = val;
        assert_eq!(re(&c, &next, 1, false, &[]), Ok(None));
    }
    let mut buried = card.clone();
    buried["tags"] = json!(["buried"]);
    assert_eq!(re(&buried, &next, 1, false, &[]), Ok(None));
}

#[test]
fn retention_event_tag_only_and_converted_review_shift() {
    let mut card = event_card();
    card["kind"] = json!("topic");
    card["state"] = json!({"state": 2, "dayLearning": 1});
    card["tags"] = json!(["later", "leech"]);
    card["readingOrigin"] = json!({"read": 2, "later": 3, "sort": 1});
    card["retentionSource"] = json!("convertedReview");
    let mut next = card.clone();
    next["tags"] = json!(["later", "leech", "hold"]);
    next["readingOrigin"] = json!({"read": 2, "later": 3, "sort": 1, "paused": false});
    let e = ev(re(&card, &next, 99, true, &["ev", "grp"]));
    assert_eq!(e["id"], json!("schedule:ev"));
    assert_eq!(e["action"], json!("tags"));
    let details = parsed(&e["details"]);
    assert_eq!(details["action"], json!("tags"));
    assert_eq!(details.get("groupId"), None);
    assert_eq!(details["operation"], json!("hold-disabled"));
    assert_eq!(details["todoShift"]["previous"]["origin"]["read"], json!(2));
    assert_eq!(details["todoShift"]["previous"]["pending"], Value::Null);
    let before = parsed(&e["beforeState"]);
    assert_eq!(
        before["review"]["state"],
        json!("{\"state\":2,\"dayLearning\":1}")
    );
    let mut reordered = card.clone();
    reordered["state"] = json!({"dayLearning": 1, "state": 2});
    let other = ev(re(&reordered, &next, 99, true, &["ev"]));
    assert_eq!(
        parsed(&other["beforeState"])["review"]["state"],
        json!(r#"{"dayLearning":1,"state":2}"#)
    );
    assert_eq!(before["later"], json!(true));
    let mut no_hold = next.clone();
    no_hold["tags"] = json!(["later", "leech"]);
    let e = ev(re(&card, &no_hold, 99, true, &["ev"]));
    assert_eq!(parsed(&e["details"])["operation"], json!("schedule"));
    let mut no_origin = card.clone();
    no_origin["readingOrigin"] = Value::Null;
    assert_eq!(re(&no_origin, &next, 1, false, &[]), Ok(None));
}

#[test]
fn pre_hold_restore_maps_evidence_statuses() {
    assert_eq!(
        pre_hold_restore("review"),
        Some(json!({"reviewEnabled": true, "pushEnabled": false}))
    );
    assert_eq!(pre_hold_restore("todo"), pre_hold_restore("stop"));
    assert_eq!(pre_hold_restore("disabled"), pre_hold_restore("completed"));
    assert_eq!(pre_hold_restore("missing"), None);
    assert_eq!(pre_hold_restore("conflict"), None);
}

#[test]
fn hold_and_unhold_plan_restore_each_source() {
    let cases = [
        (snap("cloze", true, false, 0), "review", true, false),
        (snap("cloze", false, true, 0), "todo", false, true),
        (snap("cloze", false, true, 2), "pausedTodo", false, true),
        (snap("cloze", false, false, 0), "disabled", false, false),
        (snap("topic", false, true, 0), "todo", false, true),
        (snap("topic", false, false, 0), "completed", false, false),
    ];
    for (mut s, source, rev, reading) in cases {
        let want = json!({"noop": false, "holdSource": source, "setHoldSource": true, "disableReview": true, "disableReading": true, "addHoldTag": true});
        assert_eq!(hold_plan(&s), want);
        s["hold"] = json!(true);
        s["holdSource"] = json!(source);
        s["reading_due_at"] = json!(777);
        let want = json!({"noop": false, "deleteHoldSource": true, "removeHoldTag": true, "enableReview": rev, "ensureReading": reading, "enableReading": reading, "readingDueAt": 777});
        assert_eq!(unhold_plan(&s), want);
    }
    assert_eq!(hold_plan(&json!({"hold": true})), json!({"noop": true}));
    assert_eq!(
        unhold_plan(&json!({"hold": false})),
        json!({"noop": true, "deleteHoldSource": false})
    );
    let paused =
        json!({"kind": "cloze", "reading_enabled": true, "todo_origin": "{\"paused\":true}"});
    assert_eq!(hold_plan(&paused)["holdSource"], json!("pausedTodo"));
}

#[test]
fn desktop_hold_plan_restores_and_resets_converted_review() {
    let p = v(desktop_hold_plan(
        &json!({"beforeHold": false, "hold": true}),
    ));
    let want = json!({"noop": false, "addHoldTag": true, "removeHoldTag": false, "reviewEnabled": false, "pushEnabled": false, "resetReading": false, "operation": "hold-disabled"});
    assert_eq!(p, want);
    let err = Err(KnError::InvalidInput("卡片的排程已变化，无法撤销。".into()));
    assert_eq!(
        desktop_hold_plan(&json!({"beforeHold": true, "hold": true, "undo": true})),
        err
    );
    assert_eq!(
        desktop_hold_plan(&json!({"beforeHold": true, "hold": true})),
        Ok(json!({"noop": true}))
    );
    // 2026-05-10 20:00 UTC + two study days -> 2026-05-12 04:00 UTC.
    let converted = json!({"beforeHold": true, "hold": false, "nodeKind": "topic", "now": 1_778_443_200_000_i64, "dayStartHour": 4, "newCardWaitDays": 2, "ascendingTodoPriority": true, "settingsOrigin": {"read": 1, "later": 1, "sort": 1}, "restore": {"reviewEnabled": true, "pushEnabled": false}});
    let p = v(desktop_hold_plan(&converted));
    let want = json!({"noop": false, "addHoldTag": false, "removeHoldTag": true, "reviewEnabled": false, "pushEnabled": false, "resetReading": true, "readingDueAt": 1_778_558_400_000_i64, "todoOrigin": {"read": 1, "later": 1, "sort": 1}, "clearTodoExtras": true, "operation": "schedule"});
    assert_eq!(p, want);
    let plain = json!({"beforeHold": true, "hold": false, "nodeKind": "cloze", "restore": {"reviewEnabled": false, "pushEnabled": true}});
    let p = v(desktop_hold_plan(&plain));
    assert_eq!(p["reviewEnabled"], json!(false));
    assert_eq!(p["pushEnabled"], json!(true));
    assert_eq!(p["resetReading"], json!(false));
    let missing = json!({"beforeHold": true, "hold": false, "nodeKind": "cloze"});
    assert_eq!(
        desktop_hold_plan(&missing),
        Err(KnError::InvalidInput(
            "留存前的状态缺失或冲突，已保留原状。".into()
        ))
    );
}

#[test]
fn later_rule_inherits_fields_and_triggers_on_cycle() {
    let settings = json!({"laterThreshold": 8, "laterAction": "hold", "laterFolders": {"root": {"threshold": 3}, "child": {"action": "tag"}, "off": {"threshold": 0}}});
    let parent = |k: &str| match k {
        "leaf" => Some("child".into()),
        "child" => Some("root".into()),
        _ => None,
    };
    assert_eq!(later_rule(&settings, "leaf", parent), (3, "tag".into()));
    for (count, want) in [
        (2, None),
        (3, Some((3, "tag".into()))),
        (4, None),
        (5, Some((3, "tag".into()))),
    ] {
        assert_eq!(later_trigger(&settings, "leaf", parent, count), want);
    }
    let off = |k: &str| {
        if k == "leaf" {
            Some("off".into())
        } else {
            None
        }
    };
    assert_eq!(later_trigger(&settings, "leaf", off, 1), None);
    let defaults = json!({"laterThreshold": 8, "laterAction": "hold"});
    for (count, want) in [
        (7, None),
        (8, Some((8, "hold".into()))),
        (11, None),
        (12, Some((8, "hold".into()))),
        (16, Some((8, "hold".into()))),
    ] {
        assert_eq!(later_trigger(&defaults, "x", |_| None, count), want);
    }
    let cycle = |k: &str| Some(k.to_owned());
    assert_eq!(later_rule(&settings, "child", cycle), (8, "tag".into()));
}

#[test]
fn bury_unbury_and_todo_burial_plans_cross_day_and_guard() {
    let sh = tz("Asia/Shanghai");
    let now = 1_778_443_200_000_i64;
    let s = json!({"kind": "cloze", "has_review": true, "has_reading": true});
    let p = v(bury_plan(&s, now, 4, Some(&sh)));
    let want = json!({"until": 1_778_529_600_000_i64, "updateReviewBuried": true, "updateReadingBuried": true, "addBuriedTag": true});
    assert_eq!(p, want);
    let err = Err(KnError::InvalidInput(
        "处于留存判断的卡片不提供此操作。".into(),
    ));
    assert_eq!(bury_plan(&json!({"hold": true}), now, 4, Some(&sh)), err);
    assert_eq!(
        unbury_plan(&s),
        json!({"clearReviewBuried": true, "clearReadingBuried": true, "removeBuriedTag": true})
    );
    let todo = json!({"kind": "topic", "reading_enabled": true, "buried": false, "reading_buried_until": 0});
    let p = v(todo_buried_plan(&todo, true, now, 4, Some(&sh)));
    let want = json!({"expireFirst": true, "until": 1_778_529_600_000_i64, "setBuried": true, "clearBuried": false, "addBuriedTag": true, "removeBuriedTag": false});
    assert_eq!(p, want);
    let buried = json!({"kind": "topic", "reading_enabled": true, "buried": true, "reading_buried_until": 1_778_529_600_000_i64});
    let p = v(todo_buried_plan(&buried, false, now, 4, Some(&sh)));
    let want = json!({"expireFirst": false, "until": 1_778_529_600_000_i64, "setBuried": false, "clearBuried": true, "addBuriedTag": false, "removeBuriedTag": true});
    assert_eq!(p, want);
    let future = json!({"kind": "topic", "reading_enabled": true, "buried": true, "reading_buried_until": now + 100});
    let err = Err(KnError::InvalidInput("卡片状态已变化，请重新确认。".into()));
    assert_eq!(todo_buried_plan(&future, true, now, 4, Some(&sh)), err);
    assert!(todo_buried_plan(
        &json!({"kind": "topic", "reading_enabled": true, "review_enabled": true}),
        true,
        now,
        4,
        Some(&sh)
    )
    .is_err());
    let stale = json!({"kind": "topic", "reading_enabled": true, "buried": true, "reading_buried_until": 100});
    assert!(todo_buried_plan(&stale, false, now, 4, Some(&sh)).is_err());
    let ny = tz("America/New_York");
    let p = v(bury_plan(
        &json!({"kind": "topic"}),
        1_772_902_800_000_i64,
        4,
        Some(&ny),
    ));
    assert_eq!(p["until"], json!(1_772_956_800_000_i64));
}

#[test]
fn pause_and_resume_review_plans_manage_origin_and_memory() {
    let sh = tz("Asia/Shanghai");
    let now = 1_778_443_200_000_i64;
    let card = json!({"kind": "cloze", "hold": false, "has_review": true, "todo_origin": "{\"read\":3,\"later\":2,\"sort\":4,\"paused\":true}"});
    let p = v(pause_review_plan(&card, now, 4, 2, Some(&sh)));
    let want = json!({"dueAt": 1_778_616_000_000_i64, "disableReview": true, "ensureReading": true, "readingEnabled": true, "readingEligible": true, "readingBuriedUntil": 0, "readingIntervalMs": 0, "readingReps": 0, "clearLastReadAt": true, "deletePendingGrade": true, "deleteTodoAdjustment": true, "todoOrigin": {"read": 3, "later": 2, "sort": 4, "paused": true}});
    assert_eq!(p, want);
    let p = v(pause_review_plan(
        &json!({"kind": "cloze", "has_review": true}),
        now,
        4,
        0,
        Some(&sh),
    ));
    assert_eq!(
        p["todoOrigin"],
        json!({"read": 1, "later": 1, "sort": 1, "paused": true})
    );
    let err = Err(KnError::InvalidInput("仅未搁置的填空卡片可暂停复习".into()));
    assert_eq!(
        pause_review_plan(
            &json!({"kind": "material", "has_review": true}),
            now,
            4,
            0,
            Some(&sh)
        ),
        err
    );
    assert_eq!(
        pause_review_plan(
            &json!({"kind": "cloze", "hold": true}),
            now,
            4,
            0,
            Some(&sh)
        ),
        err
    );
    assert_eq!(
        pause_review_plan(&json!({"kind": "cloze"}), now, 4, 0, Some(&sh)),
        Err(KnError::InvalidInput("卡片缺少复习记录".into()))
    );
    let r = v(resume_review_plan(&card, Some("preserve"), now));
    let want = json!({"enableReview": true, "ensureReading": true, "disableReading": true, "resetReview": false, "resetDueAt": now, "clearBuriedTag": false, "clearReadingBuried": false, "todoOrigin": {"read": 3, "later": 2, "sort": 4, "paused": false}});
    assert_eq!(r, want);
    let r = v(resume_review_plan(&card, Some("new"), now));
    let want = json!({"enableReview": true, "ensureReading": true, "disableReading": true, "resetReview": true, "resetDueAt": now, "clearBuriedTag": true, "clearReadingBuried": true, "todoOrigin": {"read": 3, "later": 2, "sort": 4, "paused": false}});
    assert_eq!(r, want);
    let not_paused =
        json!({"kind": "cloze", "has_review": true, "todo_origin": "{\"paused\":false}"});
    assert_eq!(
        v(resume_review_plan(&not_paused, None, now))["todoOrigin"],
        Value::Null
    );
    assert_eq!(
        resume_review_plan(&json!({"kind": "topic", "has_review": true}), None, now),
        Err(KnError::InvalidInput("仅未搁置的填空卡片可恢复复习".into()))
    );
    assert_eq!(
        resume_review_plan(&json!({"kind": "cloze"}), None, now),
        Err(KnError::InvalidInput("卡片缺少复习记录".into()))
    );
}

#[test]
fn pause_and_resume_reading_plans_guard_hold_and_dual_queue() {
    let err = Err(KnError::InvalidInput("卡片已搁置，无法暂停待办".into()));
    assert_eq!(pause_reading_plan(&json!({"hold": true}), 500), err);
    let ok = Ok(
        json!({"ensureReading": true, "dueAt": 500, "enableReading": false, "enableEligible": false}),
    );
    assert_eq!(pause_reading_plan(&json!({"hold": false}), 500), ok);
    let ok = Ok(
        json!({"ensureReading": true, "dueAt": 500, "enableReading": true, "enableEligible": true}),
    );
    assert_eq!(
        resume_reading_plan(&json!({"kind": "topic", "review_enabled": false}), 500),
        ok
    );
    let err = Err(KnError::InvalidInput(
        "检测卡正在复习中，不能同时启用待办".into(),
    ));
    assert_eq!(
        resume_reading_plan(&json!({"kind": "cloze", "review_enabled": true}), 500),
        err
    );
    let err = Err(KnError::InvalidInput("卡片已搁置，无法恢复待办".into()));
    assert_eq!(resume_reading_plan(&json!({"hold": true}), 500), err);
}
