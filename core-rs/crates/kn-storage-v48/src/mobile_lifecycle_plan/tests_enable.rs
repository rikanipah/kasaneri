//! 启停单卡/批量与回滚用例。
use super::*;
use serde_json::json;
fn card_enable(kind: &str, schedule: Value) -> Value {
    json!({"kind":kind,"held":false,"schedule":schedule,"deckVersion":"FSRS-6",
        "todoBefore":["o",null,null],"eventId":null})
}

#[test]
fn enable_cloze_modes_events_and_reset_new() -> KnResult<()> {
    let shared = |enabled: bool, mode: &str| {
        json!({"id":"c1","enabled":enabled,"memoryMode":mode,
        "now":1_700_000_000_000i64,"settings":st(),"ascendingTodoPriority":true,"groupId":"g1",
        "card":card_enable("cloze", cloze(0, learned_state()))})
    };
    // 保留记忆：状态与到期不变，仅切开关与队列
    let out = enable_plan(&shared(true, "preserve"))?;
    assert_eq!(out["changed"], json!(true));
    assert_eq!(out["after"]["review"]["enabled"], json!(1));
    assert_eq!(out["after"]["review"]["state"], json!(learned_state()));
    assert_eq!(out["after"]["review"]["due_at"], json!(200));
    assert_eq!(out["after"]["reading"]["enabled"], json!(0));
    assert_eq!(out["writes"]["reset_review_new"], Value::Null);
    assert_eq!(out["events"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        out["events"][0]["details"]["operation"],
        json!("enroll-review")
    );
    assert!(out["events"][0]["details"].get("reset").is_none());
    assert_eq!(out["events"][0]["details"]["groupId"], json!("g1"));
    assert_eq!(
        out["events"][0]["local"]["todoBefore"],
        json!(["o", null, null])
    );
    // 选择重置：先记操作记录再记加入复习，共享 groupId
    let out = enable_plan(&shared(true, "new"))?;
    assert_eq!(out["events"].as_array().map(Vec::len), Some(2));
    assert_eq!(
        out["events"][0]["details"]["operation"],
        json!("reset-review-data")
    );
    assert_eq!(out["events"][0]["details"]["groupId"], json!("g1"));
    assert_eq!(
        out["events"][1]["details"]["operation"],
        json!("enroll-review")
    );
    assert_eq!(out["events"][1]["details"]["reset"], json!(true));
    assert_eq!(out["events"][1]["details"]["groupId"], json!("g1"));
    assert_eq!(
        out["after"]["review"]["due_at"],
        json!(1_700_000_000_000i64)
    );
    let fresh_state: Value =
        serde_json::from_str(out["after"]["review"]["state"].as_str().unwrap_or("{}"))
            .map_err(|e| KnError::Serialization(e.to_string()))?;
    assert!(fresh_state["lastReviewAt"].is_null());
    // 新卡首次加入不触发重置事件（非 learned 且 preserve）
    let fresh_card = json!({"id":"c1","enabled":true,"now":1000,"settings":st(),
        "card":card_enable("cloze", cloze(0, "{\"lastReviewAt\":null,\"reps\":0}"))});
    let out = enable_plan(&fresh_card)?;
    assert_eq!(out["events"].as_array().map(Vec::len), Some(1));
    assert!(out["events"][0]["details"].get("reset").is_none());
    assert!(out["events"][0]["details"]["groupId"].is_string());
    Ok(())
}

#[test]
fn enable_disable_pause_and_validation_errors() -> KnResult<()> {
    let mut s = cloze(1, learned_state());
    s["reading"]["interval_ms"] = json!(7);
    let args = json!({"id":"c1","enabled":false,"now":1_700_000_000_000i64,"settings":st(),
        "ascendingTodoPriority":true,"card":card_enable("cloze", s)});
    let out = enable_plan(&args)?;
    assert_eq!(out["after"]["review"]["enabled"], json!(0));
    assert_eq!(out["after"]["review"]["state"], json!(learned_state()));
    assert_eq!(out["after"]["reading"]["enabled"], json!(1));
    assert_eq!(out["after"]["reading"]["interval_ms"], json!(0));
    assert_eq!(out["writes"]["todo_origin"]["paused"], json!(true));
    assert_eq!(
        out["events"][0]["details"]["operation"],
        json!("pause-todo")
    );
    assert!(out["events"][0]["details"].get("groupId").is_none());
    // 无变化跳过
    let noop = json!({"id":"c1","enabled":true,"now":1000,"settings":st(),
        "card":card_enable("cloze", cloze(1, learned_state()))});
    assert_eq!(enable_plan(&noop)?, json!({"changed":false,"id":"c1"}));
    // 校验顺序：模式、新卡非检测卡、缺失、留存判断
    for bad in [
        json!({"id":"c1","enabled":true,"memoryMode":"bad","card":card_enable("cloze", cloze(0, "{}"))}),
        json!({"id":"c1","enabled":false,"memoryMode":"new","card":card_enable("cloze", cloze(0, "{}"))}),
        json!({"id":"c1","enabled":true,"memoryMode":"new","card":card_enable("material", sched(1, None))}),
        json!({"id":"c1","enabled":true,"card":{"kind":null}}),
    ] {
        assert!(enable_plan(&bad).is_err());
    }
    let mut held = args.clone();
    held["card"]["held"] = json!(true);
    assert!(enable_plan(&held).is_err());
    // 非检测卡：仅切待办开关，事件只带 groupId
    let material = json!({"id":"m1","enabled":true,"now":1000,"settings":st(),"groupId":"g2",
        "card":card_enable("material", sched(0, None))});
    let out = enable_plan(&material)?;
    assert_eq!(out["after"]["reading"]["enabled"], json!(1));
    assert_eq!(out["after"]["review"], Value::Null);
    assert_eq!(out["events"][0]["details"], json!({"groupId":"g2"}));
    assert!(out["events"][0]["local"].get("todoBefore").is_none());
    Ok(())
}

#[test]
fn enable_batch_counts_skips_order_and_rollback() -> KnResult<()> {
    let fresh = || card_enable("cloze", cloze(0, "{\"lastReviewAt\":null,\"reps\":0}"));
    let learned = || {
        let mut c = card_enable("cloze", cloze(0, learned_state()));
        c["dismissed"] = json!(true);
        c
    };
    let on = || card_enable("cloze", cloze(1, learned_state()));
    let cards =
        json!({"a":fresh(),"b":learned(),"c":on(),"d":card_enable("material", sched(0, None))});
    let args = json!({"ids":["a","b","c","d","a"],"enabled":true,"groupId":"g1","now":1000,
        "settings":st(),"cards":cards,"decisions":{"b":"new"}});
    // d 未提供决定但非检测卡且有决定时才报错；这里 decisions 只含 b，d 不报错
    let out = enable_batch_plan(&args)?;
    assert_eq!(out["batch"], json!({"id":"g1","size":3}));
    let mut compact = args.clone();
    compact["compact"] = json!(true);
    assert_eq!(
        enable_batch_plan(&compact)?,
        json!({"size":3,"learnedIds":["b","c"]})
    );
    compact["decisions"] = json!({});
    assert_eq!(enable_batch_plan(&compact)?, json!({"size":3,"learnedIds":["b","c"]}));
    let missing = json!({"compact":true,"ids":["a","b"],"enabled":true,
        "cards":{"a":{"kind":"topic"},"b":{"kind":"cloze"}}});
    assert_eq!(
        enable_batch_plan(&missing)?,
        json!({"size":1,"learnedIds":[]})
    );
    let changes = out["changes"]
        .as_array()
        .ok_or_else(|| KnError::InvalidInput("缺少 changes".into()))?;
    assert_eq!(changes.len(), 3);
    assert_eq!(
        changes.iter().map(|c| c["id"].clone()).collect::<Vec<_>>(),
        vec![json!("a"), json!("b"), json!("d")]
    );
    assert_eq!(out["skipped"], json!(["c"]));
    for c in changes {
        assert_eq!(
            c["events"][0]["local"]["batch"],
            json!({"id":"g1","size":3})
        );
    }
    // 加入复习直接保留原有记忆数据，不要求决定
    let missing =
        json!({"ids":["b"],"enabled":true,"now":1000,"settings":st(),"cards":{"b":learned()}});
    let out = enable_batch_plan(&missing)?;
    assert_eq!(out["changes"][0]["after"]["review"]["enabled"], 1);
    // 决定只允许启用检测卡
    let mut bad = args.clone();
    bad["decisions"] = json!({"d":"preserve"});
    assert!(enable_batch_plan(&bad).is_err());
    let mut bad = args.clone();
    bad["decisions"] = json!(null);
    assert!(enable_batch_plan(&bad).is_err());
    // 留存判断：混合/全留存拦截先于决定校验
    let mut held = cards.clone();
    held["a"]["held"] = json!(true);
    let mixed = json!({"ids":["a","b"],"enabled":true,"now":1000,"settings":st(),"cards":held});
    assert!(enable_batch_plan(&mixed).is_err());
    let only = json!({"ids":["a"],"enabled":true,"now":1000,"settings":st(),"cards":held});
    assert!(enable_batch_plan(&only).is_err());
    // 批内状态变化导致变更数不等 -> 整批拒绝
    let mut changed = cards.clone();
    changed["a"]["applyEnabled"] = json!(true);
    let rollback = json!({"ids":["a","b"],"enabled":true,"now":1000,"settings":st(),
        "cards":changed,"decisions":{"b":"preserve"}});
    let err = enable_batch_plan(&rollback)
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default();
    assert!(err.contains("重新确认"), "{err}");
    // 批量停用：跳过已停用，事件共享批次
    let disable = json!({"ids":["a","c","c"],"enabled":false,"groupId":"g3","now":1000,"settings":st(),
        "cards":{"a":fresh(),"c":on()}});
    let out = enable_batch_plan(&disable)?;
    assert_eq!(out["batch"]["size"], json!(1));
    assert_eq!(out["changes"].as_array().map(Vec::len), Some(1));
    assert_eq!(out["changes"][0]["id"], json!("c"));
    assert_eq!(
        out["changes"][0]["events"][0]["details"]["groupId"],
        json!("g3")
    );
    assert_eq!(out["skipped"], json!(["a"]));
    // 空集合
    let empty = enable_batch_plan(&json!({"ids":[],"enabled":true,"settings":st(),"cards":{}}))?;
    assert_eq!(empty["batch"]["size"], json!(0));
    assert_eq!(empty["changes"], json!([]));
    Ok(())
}
