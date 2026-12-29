//! 门面层纯领域派发单元测试：卡片编码与 prop:due 学习日差边界 JSON 契约。
use crate::domain::dispatch_domain_json;
use kn_kernel::KnResult;
use serde_json::{json, Value};

#[test]
fn diary_target_preserves_only_live_diary_ids() -> KnResult<()> {
    let target = |id: Value| dispatch_domain_json("diaryTarget", json!({"liveId": id}));
    for diary in [false, true] {
        let ids = dispatch_domain_json("newCardIds", json!({"count": 1, "diary": diary}))?;
        let id = ids[0].clone();
        assert!(id.is_string());
        assert_eq!(target(id.clone())?, if diary { id } else { Value::Null });
    }
    assert_eq!(target(Value::Null)?, Value::Null);
    assert_eq!(target(Value::from("0001-invalid"))?, Value::Null);
    Ok(())
}

#[test]
fn card_ids_are_ordered_and_scoped() -> KnResult<()> {
    let batch = |count: u32, diary: bool| -> KnResult<Vec<String>> {
        let val = dispatch_domain_json("newCardIds", json!({"count": count, "diary": diary}))?;
        serde_json::from_value(val).map_err(|e| kn_kernel::KnError::Serialization(e.to_string()))
    };
    let ids = batch(1024, false)?;
    assert_eq!(ids.len(), 1024);
    assert!(ids
        .iter()
        .all(|id| id.len() == 41 && id.starts_with("0000-")));
    assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
    let diary = batch(1, true)?;
    assert!(diary[0].starts_with("0001-"));
    assert!(ids[1023][5..] < diary[0][5..]);
    assert!(batch(0, false).is_err());
    assert!(batch(1025, true).is_err());
    Ok(())
}

#[test]
fn prop_due_bounds_json_contract() -> KnResult<()> {
    let at = dispatch_domain_json(
        "studyHistoryCutoff",
        json!({"value": "2026-05-11", "hour": 4, "tz": "Asia/Shanghai"}),
    )?
    .as_i64()
    .unwrap_or(0);
    let next = dispatch_domain_json(
        "studyHistoryCutoff",
        json!({"value": "2026-05-12", "hour": 4, "tz": "Asia/Shanghai"}),
    )?
    .as_i64()
    .unwrap_or(0);
    let before = at - 60_000;

    let res = dispatch_domain_json(
        "propDueBounds",
        json!({"nowMs": before, "hour": 4, "op": "=", "value": 1, "tz": "Asia/Shanghai"}),
    )?;
    assert_eq!(res["kind"], "range");
    assert_eq!(res["minInclusive"], at);
    assert_eq!(res["maxExclusive"], next);

    let frac = dispatch_domain_json(
        "propDueBounds",
        json!({"nowMs": before, "hour": 4, "op": "=", "value": 0.5, "tz": "Asia/Shanghai"}),
    )?;
    assert_eq!(frac["kind"], "alwaysFalse");
    Ok(())
}
