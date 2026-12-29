//! 重置、登记与启停纯计划单测根：共享夹具与重置/登记预览用例；启停与撤销用例分置子文件。
use super::*;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
fn st() -> Value {
    json!({"dayStartHour":4,"newCardWaitDays":0,"defaultPriority":5,"fsrsVersion":"FSRS-6"})
}
fn sched(reading_enabled: i64, review_enabled: Option<i64>) -> Value {
    let review = match review_enabled {
        Some(en) => json!({"enabled":en,"due_at":200,"stage":0,
            "state":"{\"lastReviewAt\":null,\"reps\":0,\"stability\":0}",
            "algorithm_version":"ts-fsrs/6.0.0:FSRS-6","day_learning":0}),
        None => Value::Null,
    };
    json!({"reading":{"enabled":reading_enabled,"due_at":100,"interval_ms":5,"reps":2,"last_read_at":50},
        "review":review,"leech":false,"hold":false,"buried":false})
}
fn learned_state() -> &'static str {
    r#"{"lastReviewAt":"2026-01-01T00:00:00.000Z","reps":2,"stability":1.5}"#
}
fn cloze(enabled: i64, state: &str) -> Value {
    let mut s = sched(0, Some(enabled));
    s["review"]["state"] = json!(state);
    s
}

#[test]
fn reset_todo_reviewing_keeps_review_and_rewrites_reading() -> KnResult<()> {
    let mut s = cloze(1, learned_state());
    s["leech"] = json!(true);
    s["buried"] = json!(true);
    s["buriedUntil"] = json!(999);
    let args = json!({"op":"resetTodo","id":"c1","now":1_700_000_000_000i64,"tz":"UTC",
        "card":{"kind":"cloze"},"schedule":s,"settings":st(),"ascendingTodoPriority":true,
        "todoOriginPaused":true,"todoBefore":["o",null,null],"todoAfter":[null,null,null],"clearId":"clear:x"});
    let out = reset_plan(&args)?;
    assert_eq!(out["after"]["reading"]["enabled"], json!(0));
    assert_eq!(out["after"]["reading"]["interval_ms"], json!(0));
    assert_eq!(out["after"]["reading"]["last_read_at"], Value::Null);
    assert_eq!(out["after"]["review"], s["review"]);
    assert_eq!(out["after"]["leech"], json!(true));
    assert_eq!(out["after"]["buried"], json!(true));
    assert_eq!(out["after"]["buriedUntil"], json!(999));
    assert_eq!(out["todoOrigin"]["paused"], json!(true));
    assert_eq!(out["clearTodoExtras"], json!(true));
    assert_eq!(out["details"]["operation"], json!("reset-todo"));
    assert!(out["details"].get("groupId").is_none());
    assert_eq!(out["undo"]["clearId"], json!("clear:x"));
    assert_eq!(out["undo"]["enabled"], json!(true));
    assert_eq!(out["scope"]["history"], json!("preserved"));
    assert_eq!(out["scope"]["undoable"], json!(true));
    // 学习日按 waitDays 四舍五入：7.4 -> 7 天
    let mut args2 = args.clone();
    args2["settings"]["newCardWaitDays"] = json!(7.4);
    args2["tz"] = Value::Null;
    let out2 = reset_plan(&args2)?;
    let d7 = kn_domain::study_day::offset_study_day_start(1_700_000_000_000, 4, 7, None)?;
    assert_eq!(out2["after"]["reading"]["due_at"], json!(d7));
    Ok(())
}

#[test]
fn reset_todo_plain_card_and_errors() -> KnResult<()> {
    let args = json!({"op":"resetTodo","id":"m1","now":1000,"card":{"kind":"material"},
        "schedule":sched(1, None),"settings":st()});
    let out = reset_plan(&args)?;
    assert_eq!(out["after"]["reading"]["enabled"], json!(1));
    assert!(out["todoOrigin"].is_null());
    assert_eq!(out["undo"]["op"], json!("resetTodo"));
    // 留存判断拒绝
    let mut held = args.clone();
    held["schedule"]["hold"] = json!(true);
    assert!(matches!(reset_plan(&held), Err(KnError::InvalidInput(_))));
    // 缺失/文件夹卡片拒绝
    for kind in [Value::Null, json!("folder")] {
        let mut bad = args.clone();
        bad["card"] = json!({"kind":kind});
        assert!(matches!(reset_plan(&bad), Err(KnError::InvalidInput(_))));
    }
    Ok(())
}

#[test]
fn reset_todo_batch_hold_guard_order_and_shared_batch() -> KnResult<()> {
    let card = |kind: &str, held: bool| {
        json!({"kind":kind,"held":held,"schedule":sched(1, None),
        "todoOriginPaused":false,"todoBefore":[null,null,null],"todoAfter":[null,null,null],"clearId":null})
    };
    let args = json!({"ids":["a","b","a"],"now":500,"settings":st(),"batchId":"g1",
        "cards":{"a":card("material", false),"b":card("cloze", false)}});
    let out = reset_batch_plan(&args)?;
    assert_eq!(out["batch"], json!({"id":"g1","size":2}));
    let changes = out["changes"]
        .as_array()
        .ok_or_else(|| KnError::InvalidInput("缺少 changes".into()))?;
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0]["id"], json!("a"));
    assert_eq!(changes[1]["id"], json!("b"));
    assert_eq!(changes[0]["details"]["groupId"], json!("g1"));
    assert_eq!(changes[1]["details"]["groupId"], json!("g1"));
    // 空集合
    let mut empty = args.clone();
    empty["ids"] = json!([]);
    assert!(reset_batch_plan(&empty).is_err());
    // 混合留存判断先于缺失卡拦截
    let mixed = json!({"ids":["a","b","missing"],"now":500,"settings":st(),
        "cards":{"a":card("material", false),"b":card("material", true)}});
    let err = reset_batch_plan(&mixed)
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default();
    assert!(err.contains("所选卡片中包含"), "{err}");
    // 仅留存判断卡
    let only = json!({"ids":["b"],"now":500,"settings":st(),"cards":{"b":card("material", true)}});
    let err = reset_batch_plan(&only)
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default();
    assert!(err.contains("所选卡片均处于留存判断"), "{err}");
    // 仅缺失卡
    let missing = json!({"ids":["z"],"now":500,"settings":st(),"cards":{}});
    assert!(reset_batch_plan(&missing).is_err());
    Ok(())
}

#[test]
fn reset_review_requires_cloze_and_preserves_enabled() -> KnResult<()> {
    let mut s = sched(1, Some(0));
    s["review"]["state"] = json!(learned_state());
    let args = json!({"op":"resetReview","id":"c1","now":1_700_000_000_000i64,"deckVersion":"FSRS-6",
        "card":{"kind":"cloze"},"schedule":s,"settings":st(),"clearId":"clr"});
    let out = reset_plan(&args)?;
    assert_eq!(out["after"]["review"]["enabled"], json!(0));
    assert_eq!(out["after"]["review"]["stage"], json!(0));
    assert_eq!(
        out["after"]["review"]["due_at"],
        json!(1_700_000_000_000i64)
    );
    assert_eq!(
        out["after"]["review"]["algorithm_version"],
        json!("ts-fsrs/6.0.0:FSRS-6")
    );
    assert_eq!(out["after"]["reading"], s["reading"]);
    let state: Value =
        serde_json::from_str(out["after"]["review"]["state"].as_str().unwrap_or("{}"))
            .map_err(|e| KnError::Serialization(e.to_string()))?;
    assert!(state["lastReviewAt"].is_null());
    assert_eq!(state["reps"], json!(0));
    assert_eq!(out["details"]["operation"], json!("reset-review-data"));
    assert_eq!(out["scope"]["undoable"], json!(true));
    // review 缺省 enabled 时按 1
    let mut no_review = args.clone();
    no_review["schedule"]["review"] = Value::Null;
    let out = reset_plan(&no_review)?;
    assert_eq!(out["after"]["review"]["enabled"], json!(1));
    // 非检测卡
    let mut wrong = args.clone();
    wrong["card"] = json!({"kind":"material"});
    assert!(reset_plan(&wrong).is_err());
    // 留存判断
    let mut held = args.clone();
    held["schedule"]["hold"] = json!(true);
    assert!(reset_plan(&held).is_err());
    Ok(())
}

fn base(priority: i64) -> Value {
    json!({"identity":{"kind":"cloze","priority":priority,"review":1,"push":0,
        "deck":"review-deck:default","held":0},"ledger":[],"reviews":[],"unresolved":false})
}

#[test]
fn clear_algorithm_local_scope_priority_and_marker_vectors() -> KnResult<()> {
    let mut s = cloze(1, learned_state());
    s["leech"] = json!(true);
    s["buried"] = json!(true);
    s["buriedUntil"] = json!(999);
    s["later"] = json!(true);
    // 非升序：优先度 min(9, defaultPriority)，不捕获凭据，仍写清除记录
    let args = json!({"op":"clearAlgorithm","id":"c1","now":1_700_000_000_000i64,"tz":"UTC",
        "card":{"kind":"cloze"},"schedule":s,"settings":json!({"dayStartHour":4,"defaultPriority":10}),
        "ascendingTodoPriority":false,"clearId":"clear:11111111-1111-1111-1111-111111111111"});
    let out = reset_plan(&args)?;
    assert_eq!(out["priority"], json!(9));
    assert_eq!(out["after"]["reading"]["enabled"], json!(0));
    assert_eq!(out["after"]["review"]["enabled"], json!(1));
    assert_eq!(out["after"]["leech"], json!(false));
    assert_eq!(out["after"]["buried"], json!(false));
    assert_eq!(out["after"]["hold"], json!(false));
    assert!(out["after"].get("later").is_none());
    assert!(out["after"].get("buriedUntil").is_none());
    assert!(out["marker"].is_null());
    assert_eq!(out["recordClear"], json!(true));
    assert_eq!(out["persistMarker"], json!(false));
    assert!(out["todoOrigin"].is_null());
    assert_eq!(out["scope"]["undoable"], json!(false));
    // 升序首次清除：捕获凭据、origin 与固定摘要
    let args = json!({"op":"clearAlgorithm","id":"c1","now":1_700_000_000_000i64,"tz":"UTC",
        "card":{"kind":"cloze"},"schedule":cloze(0, learned_state()),"settings":st(),
        "ascendingTodoPriority":true,"clearId":"clear:11111111-1111-1111-1111-111111111111",
        "clear":{"base":base(5)}});
    let out = reset_plan(&args)?;
    assert_eq!(out["after"]["reading"]["enabled"], json!(1));
    assert!(out["after"]["review"].is_object());
    assert_eq!(out["after"]["review"]["enabled"], json!(0));
    assert_eq!(out["todoOrigin"]["paused"], json!(false));
    assert_eq!(
        out["marker"]["digest"],
        json!("4f9addd27fc1f87f7fbdf7883c4c7153a4bd5a90271f899611600f1ad4e97ff3")
    );
    assert_eq!(
        out["origin"],
        json!("4b82b1136a318207f181055131d0d8aaab28c9f813cbdafdc72acbcb2e2fe7ca")
    );
    assert!(out["marker"].get("resetPriority").is_none());
    assert!(out["marker"].get("continuity").is_none());
    assert_eq!(out["persistMarker"], json!(true));
    // 续代凭据：空历史 + 前代匹配 + origin 摘要
    let prior = json!({"cardId":"c1","clearId":"clear:11111111-1111-1111-1111-111111111111",
        "previous":null,"at":1_700_000_000_000i64,
        "digest":"4f9addd27fc1f87f7fbdf7883c4c7153a4bd5a90271f899611600f1ad4e97ff3","reviewCount":0});
    let args = json!({"op":"clearAlgorithm","id":"c1","now":1_700_000_005_000i64,
        "card":{"kind":"cloze"},"schedule":cloze(1, learned_state()),"settings":st(),
        "ascendingTodoPriority":true,"previousClearId":"clear:11111111-1111-1111-1111-111111111111",
        "clearId":"clear:22222222-2222-2222-2222-222222222222",
        "clear":{"base":base(5),"priorMarker":prior,
            "priorOriginHash":"4b82b1136a318207f181055131d0d8aaab28c9f813cbdafdc72acbcb2e2fe7ca"}});
    let out = reset_plan(&args)?;
    assert_eq!(
        out["marker"]["digest"],
        json!("736c72e5174a444a1e8e4c84ead2f82f36c16d222fb346cc46f5c79cd12b0b5f")
    );
    assert_eq!(
        out["marker"]["continuity"]["receipt"],
        json!("5c2de8c1340cd9e329b736438e3ff267ae1cc40e588da196cfeffbb1a183059a")
    );
    assert_eq!(
        out["marker"]["continuity"]["proof"],
        json!("f3976dc3eef6ca57c27207ad9cc8f66dd752ab267e62b9a74c1b7961818d607c")
    );
    assert_eq!(
        out["priorReceipt"],
        json!("5c2de8c1340cd9e329b736438e3ff267ae1cc40e588da196cfeffbb1a183059a")
    );
    // 非 5 优先度写入 resetPriority
    let args3 = json!({"op":"clearAlgorithm","id":"c1","now":1_700_000_000_000i64,
        "card":{"kind":"cloze"},"schedule":cloze(0, learned_state()),
        "settings":json!({"defaultPriority":8}),"ascendingTodoPriority":true,
        "clearId":"clear:33333333-3333-3333-3333-333333333333","clear":{"base":base(8)}});
    let out = reset_plan(&args3)?;
    assert_eq!(out["priority"], json!(8));
    assert_eq!(out["marker"]["resetPriority"], json!(8));
    // 留存判断拒绝；无效时间/标识拒绝
    let mut held = args.clone();
    held["schedule"]["hold"] = json!(true);
    assert!(reset_plan(&held).is_err());
    let mut bad = args.clone();
    bad["clearId"] = json!("bad");
    assert!(reset_plan(&bad).is_err());
    Ok(())
}

#[test]
fn preview_enrollment_dedupes_counts_and_choice_rules() -> KnResult<()> {
    let learned = learned_state();
    let cards = json!({
        "a":{"kind":"cloze","review":{"enabled":0,"state":learned},"reading":{"enabled":1}},
        "b":{"kind":"cloze","review":{"enabled":1,"state":learned},"reading":{"enabled":0}},
        "c":{"kind":"cloze","review":{"enabled":0,"state":learned},"reading":{"enabled":0},"dismissed":true,"held":false},
        "d":{"kind":"cloze","review":{"enabled":0,"state":learned},"reading":{"enabled":0},"dismissed":true,"held":true},
        "e":{"kind":"cloze","review":{"enabled":0,"state":"{}"},"reading":{"enabled":1}},
        "f":{"kind":"cloze","review":{"enabled":0,"state":learned}},
        "g":{"kind":"material","review":{"enabled":0,"state":learned},"reading":{"enabled":1}},
        "h":{"kind":"cloze","review":{"enabled":0,"state":"{bad"},"reading":{"enabled":1}},
    });
    let args = json!({"ids":["a","b","a","c","d","e","f","g","h"],"cards":cards});
    let out = preview_enrollment(&args)?;
    assert_eq!(out["total"], json!(8));
    assert_eq!(out["needChoice"], json!(3));
    assert_eq!(out["direct"], json!(5));
    assert_eq!(out["choiceIds"], json!(["a", "c", "f"]));
    // 空集合
    let empty = preview_enrollment(&json!({"ids":[],"cards":{}}))?;
    assert_eq!(
        empty,
        json!({"total":0,"direct":0,"needChoice":0,"choiceIds":[]})
    );
    // 缺失/文件夹
    for bad in [
        json!({"ids":["x"],"cards":{}}),
        json!({"ids":["f"],"cards":{"f":{"kind":"folder"}}}),
    ] {
        assert!(preview_enrollment(&bad).is_err());
    }
    // 继续记忆判定：reps/stability/lastReviewAt 任一成立
    for state in [
        r#"{"reps":"1"}"#,
        r#"{"stability":0.1}"#,
        r#"{"lastReviewAt":1}"#,
    ] {
        let out = preview_enrollment(&json!({"ids":["x"],"cards":{"x":{"kind":"cloze",
            "review":{"enabled":0,"state":state},"reading":{"enabled":1}}}}))?;
        assert_eq!(out["needChoice"], json!(1), "{state}");
    }
    Ok(())
}

#[test]
fn register_plan_inserts_rows_and_filters_active_queue() -> KnResult<()> {
    let args = json!({"id":"c1","now":1000,"card":{"kind":"cloze"},"settings":st(),
        "ascendingTodoPriority":true,"review":{"exists":false},"reading":{"exists":false}});
    let out = register_plan(&args)?;
    assert_eq!(out["registered"], json!(true));
    assert_eq!(out["review"]["inserted"], json!(true));
    assert_eq!(out["review"]["deckId"], json!("review-deck:default"));
    assert_eq!(out["reading"]["enabled"], json!(1));
    assert_eq!(out["queue"], json!({"todo":true,"review":false}));
    assert_eq!(out["writes"]["todo_origin"]["paused"], json!(false));
    assert_eq!(out["writes"]["todo_start"]["due"], json!(1000));
    // 已在复习：待办入队为 false，缺待办行按 enabled 0 补建
    let active = json!({"id":"c1","now":1000,"card":{"kind":"cloze"},"settings":st(),
        "review":{"exists":true,"enabled":1,"deckId":"review-deck:default"},
        "reading":{"exists":false}});
    let out = register_plan(&active)?;
    assert_eq!(out["reading"]["enabled"], json!(0));
    assert_eq!(out["queue"], json!({"todo":false,"review":true}));
    assert!(out["writes"]["todo_origin"].is_null());
    // 显式牌组：校验存在、缺失行插入并记 membership 事件；同牌组已有行不迁移
    let explicit = json!({"id":"c1","now":1000,"card":{"kind":"cloze"},"settings":st(),
        "reviewDeckId":"deck:x","targetDeckActive":true,"review":{"exists":false},"reading":{"exists":true}});
    let out = register_plan(&explicit)?;
    assert_eq!(out["review"]["deckId"], json!("deck:x"));
    assert_eq!(out["review"]["memoryEvent"], json!(true));
    let mut bad = explicit.clone();
    bad["targetDeckActive"] = json!(false);
    assert!(register_plan(&bad).is_err());
    let same = json!({"id":"c1","now":1000,"card":{"kind":"cloze"},"settings":st(),
        "reviewDeckId":"deck:x","targetDeckActive":true,
        "review":{"exists":true,"enabled":0,"deckId":"deck:x"},"reading":{"exists":true}});
    let out = register_plan(&same)?;
    assert_eq!(out["review"]["updatedDeck"], json!(false));
    assert_eq!(out["review"]["memoryEvent"], json!(false));
    // 文件夹/缺失卡不登记
    assert_eq!(
        register_plan(&json!({"id":"f","card":{"kind":"folder"}}))?,
        json!({"registered":false})
    );
    Ok(())
}

#[cfg(test)]
#[path = "mobile_lifecycle_plan/tests_enable.rs"]
mod tests_enable;
#[cfg(test)]
#[path = "mobile_lifecycle_plan/tests_restore.rs"]
mod tests_restore;

#[test]
fn compact_defaults_match_full_todo_reset() -> KnResult<()> {
    let mut input = json!({"op":"resetTodo", "id":"n", "card":{"kind":"topic"}, "tz":"UTC",
        "now":1_700_000_000_000i64, "ascendingTodoPriority":true,
        "settings":{"newCardWaitDays":3,"dayStartHour":9,"readingInitialDays":5,"readingLaterDays":2,"readingPendingDays":4}});
    let defaults = super::plan("todoResetDefaults", &input)?;
    for enabled in [0, 1] {
        for paused in [false, true] {
            input["schedule"] = json!({"review":{"enabled":enabled}});
            input["todoOriginPaused"] = json!(paused);
            let full = super::plan("reset", &input)?;
            assert_eq!(
                full["after"]["reading"],
                defaults[if enabled == 1 { "reviewing" } else { "reading" }]
            );
            assert_eq!(
                full["todoOrigin"],
                defaults[if paused { "pausedOrigin" } else { "origin" }]
            );
        }
    }
    Ok(())
}
