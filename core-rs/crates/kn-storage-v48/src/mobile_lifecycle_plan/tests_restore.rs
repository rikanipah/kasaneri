//! 批量撤销冲突/清除计数与计划分发用例。
use super::*;
use serde_json::json;
fn undo_ev(after: Value, event_id: &str, batch: Option<(&str, i64)>) -> (Value, Value) {
    let before = cloze(0, learned_state());
    let ch = json!({"id":"c1","eventId":event_id,"before":before,"after":after});
    let ev = json!({"found":true,"undone":false,"newer":false,"compensation":false,
        "localClearPresent":true,"localClear":null,"todoBurialUntilPresent":false,
        "before":before,"after":after,"todoBefore":null,"todoAfterMatches":true,
        "priorPriority":null,"batch":batch.map(|(id,size)| json!({"id":id,"size":size}))});
    let card = json!({"clearId":null,"event":ev,"nodeExists":true,"current":after,"priorityNow":5});
    (ch, card)
}

#[test]
fn restore_plan_success_and_clear_burial() -> KnResult<()> {
    let after = cloze(1, learned_state());
    let (ch, card) = undo_ev(after.clone(), "ev1", Some(("g1", 1)));
    let out = restore_plan(&json!({"changes":[ch.clone()],"cards":{"c1":card}}))?;
    assert_eq!(out["ok"], json!(true));
    let writes = out["writes"]
        .as_array()
        .ok_or_else(|| KnError::InvalidInput("缺少 writes".into()))?;
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0]["id"], json!("c1"));
    assert_eq!(writes[0]["restoreSchedule"]["review"]["enabled"], json!(0));
    assert_eq!(writes[0]["clearBurial"], json!(true));
    assert_eq!(writes[0]["setPriority"], json!(false));
    assert_eq!(writes[0]["recordUndo"]["eventId"], json!("ev1"));
    // preserveBurial 与 before.buried 阻止清搁置
    let out =
        restore_plan(&json!({"changes":[ch.clone()],"cards":{"c1":card},"preserveBurial":true}))?;
    assert_eq!(out["writes"][0]["clearBurial"], json!(false));
    let mut buried_ch = ch.clone();
    buried_ch["before"]["buried"] = json!(true);
    let (_, mut buried_card) = undo_ev(after.clone(), "ev1", Some(("g1", 1)));
    buried_card["event"]["before"]["buried"] = json!(true);
    let out = restore_plan(&json!({"changes":[buried_ch],"cards":{"c1":buried_card}}))?;
    assert_eq!(out["writes"][0]["clearBurial"], json!(false));
    // priorPriority 与 todoBefore 校验
    let mut ev_card = card.clone();
    ev_card["event"]["priorPriority"] = json!(8);
    ev_card["priorityNow"] = json!(5);
    let out = restore_plan(&json!({"changes":[ch.clone()],"cards":{"c1":ev_card}}))?;
    assert_eq!(out["ok"], json!(true));
    assert_eq!(out["writes"][0]["priority"], json!(8));
    ev_card["priorityNow"] = json!(6);
    let out = restore_plan(&json!({"changes":[ch],"cards":{"c1":ev_card}}))?;
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["conflictCount"], json!(1));
    Ok(())
}

#[test]
fn restore_plan_conflicts_ambiguous_and_batch_counts() -> KnResult<()> {
    let after = cloze(1, learned_state());
    let (ch, card) = undo_ev(after.clone(), "ev1", None);
    // 节点缺失/排程变化/已撤销 -> conflict
    for mutate in [
        |c: &mut Value| c["nodeExists"] = json!(false),
        |c: &mut Value| c["current"]["reading"]["reps"] = json!(9),
        |c: &mut Value| c["event"]["undone"] = json!(true),
        |c: &mut Value| c["event"]["newer"] = json!(true),
        |c: &mut Value| c["event"]["todoBurialUntilPresent"] = json!(true),
    ] {
        let mut c = card.clone();
        mutate(&mut c);
        let out = restore_plan(&json!({"changes":[ch.clone()],"cards":{"c1":c}}))?;
        assert_eq!(out["ok"], json!(false));
        assert_eq!(out["conflictCount"], json!(1));
    }
    // 清除优先于冲突：计数为 cleared + conflicts，并带 clearedCount
    let mut cleared_card = card.clone();
    cleared_card["clearId"] = json!("clear:x");
    cleared_card["event"]["found"] = json!(false);
    let mut other_after = after.clone();
    other_after["reading"]["reps"] = json!(9);
    let (ch2, mut card2) = undo_ev(after.clone(), "ev2", None);
    card2["id"] = json!("c2");
    card2["current"]["reading"]["reps"] = json!(9);
    let ch2 = {
        let mut c = ch2.clone();
        c["id"] = json!("c2");
        c
    };
    let out =
        restore_plan(&json!({"changes":[ch.clone(), ch2],"cards":{"c1":cleared_card,"c2":card2}}))?;
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["clearedCount"], json!(1));
    assert_eq!(out["conflictCount"], json!(2));
    // 重复 id 但内容不一致 -> ambiguous conflict
    let mut dup = ch.clone();
    dup["eventId"] = json!("ev-other");
    let out = restore_plan(&json!({"changes":[ch.clone(), dup],"cards":{"c1":card}}))?;
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["conflictCount"], json!(1));
    // 多卡无 batch 信息 -> 拦截
    let (ch2, card2) = undo_ev(after.clone(), "ev2", None);
    let mut ch2 = ch2;
    ch2["id"] = json!("c2");
    let mut card2 = card2;
    card2["id"] = json!("c2");
    let out = restore_plan(&json!({"changes":[ch.clone(), ch2.clone()],
        "cards":{"c1":card.clone(),"c2":card2.clone()}}))?;
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["conflictCount"], json!(2));
    // 批次截断：size=3 仅 1 张带批次，另一张无批次 -> mismatch 2
    let (b1, bc1) = undo_ev(after.clone(), "ev1", Some(("g", 3)));
    let (mut b2, mut bc2) = undo_ev(after.clone(), "ev2", None);
    b2["id"] = json!("c2");
    bc2["id"] = json!("c2");
    let out = restore_plan(&json!({"changes":[b1, b2],
        "cards":{"c1":bc1,"c2":bc2}}))?;
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["conflictCount"], json!(2));
    // 完整批次：size=2 count=2 -> 成功且按原始顺序
    let (b1, bc1) = undo_ev(after.clone(), "ev1", Some(("g", 2)));
    let (b2, mut bc2) = undo_ev(after.clone(), "ev2", Some(("g", 2)));
    let mut b2 = b2;
    b2["id"] = json!("c2");
    bc2["id"] = json!("c2");
    let out = restore_plan(&json!({"changes":[b2, b1],
        "cards":{"c1":bc1,"c2":bc2}}))?;
    assert_eq!(out["ok"], json!(true));
    let ids: Vec<Value> = out["writes"]
        .as_array()
        .map(|w| w.iter().map(|x| x["id"].clone()).collect())
        .unwrap_or_default();
    assert_eq!(ids, vec![json!("c2"), json!("c1")]);
    Ok(())
}

#[test]
fn plan_dispatches_known_ops() -> KnResult<()> {
    assert!(plan("unknown", &json!({})).is_err());
    let out = plan("previewEnrollment", &json!({"ids":[],"cards":{}}))?;
    assert_eq!(out["total"], json!(0));
    Ok(())
}
