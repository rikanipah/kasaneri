//! 排程冲突裁决只读纯计划单测：键格式、裁决读取、批量收集与文件名逐字节对齐桌面。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

#[test]
fn decision_pair_and_keys_match_desktop_bytes() -> Test {
    let plan = plan_sync_decision_pair(&json!({"left": "b", "right": "a"}))?;
    assert_eq!(plan["pair"], json!(["a", "b"]));
    assert_eq!(plan["decisionKey"], json!("syncDecision:[\"a\",\"b\"]"));
    let same = plan_sync_decision_pair(&json!({"left": "a", "right": "a"}))?;
    assert_eq!(same["pair"], json!(["a", "a"]));
    // JS 按 UTF-16 码元排序：😀（0xD83D 开头）小于 U+E000。
    let wide = plan_sync_decision_pair(&json!({"left": "\u{E000}", "right": "\u{1F600}"}))?;
    assert_eq!(wide["pair"], json!(["\u{1F600}", "\u{E000}"]));
    assert_eq!(
        wide["decisionKey"],
        json!("syncDecision:[\"\u{1F600}\",\"\u{E000}\"]")
    );
    assert!(plan_sync_decision_pair(&json!({"left": "a"})).is_err());
    Ok(())
}

#[test]
fn dispute_key_round_truthiness_matches_desktop() -> Test {
    let key = |round: Value| -> Result<String, Box<dyn std::error::Error>> {
        let out = plan_sync_decision_dispute_key(&json!({
            "pair": ["a", "b"], "selected": "b", "round": round
        }))?;
        out.as_str()
            .map(str::to_owned)
            .ok_or_else(|| "争议键应为字符串".into())
    };
    assert_eq!(key(json!(0))?, "syncDecisionDispute:[\"a\",\"b\",\"b\"]");
    assert_eq!(key(Value::Null)?, "syncDecisionDispute:[\"a\",\"b\",\"b\"]");
    assert_eq!(key(json!(2))?, "syncDecisionDispute:[\"a\",\"b\",\"b\",2]");
    assert!(plan_sync_decision_dispute_key(&json!({"selected": "b"})).is_err());
    Ok(())
}

#[test]
fn decision_read_resolves_choice_and_active_dispute() -> Test {
    let empty = plan_sync_decision_read(&json!({
        "localId": "a", "incomingId": "b", "decision": null
    }))?;
    assert_eq!(empty["pair"], json!(["a", "b"]));
    assert_eq!(empty["decisionKey"], json!("syncDecision:[\"a\",\"b\"]"));
    assert_eq!(empty["resolution"], Value::Null);
    assert_eq!(empty["disputeKey"], Value::Null);

    let decision = json!({"pair": ["a", "b"], "operationId": "a", "at": 5});
    let local = plan_sync_decision_read(&json!({
        "localId": "a", "incomingId": "b", "decision": decision
    }))?;
    assert_eq!(
        local["resolution"],
        json!({"choice": "local", "at": 5, "operationId": "a"})
    );
    assert_eq!(
        local["disputeKey"],
        json!("syncDecisionDispute:[\"a\",\"b\",\"b\"]")
    );
    let incoming = plan_sync_decision_read(&json!({
        "localId": "b", "incomingId": "a", "decision": decision
    }))?;
    assert_eq!(incoming["resolution"]["choice"], json!("incoming"));

    let rounded = json!({"pair": ["a", "b"], "operationId": "a", "at": 5, "round": 1});
    let next = plan_sync_decision_read(&json!({
        "localId": "a", "incomingId": "b", "decision": rounded
    }))?;
    assert_eq!(
        next["disputeKey"],
        json!("syncDecisionDispute:[\"a\",\"b\",\"b\",1]")
    );

    // 争议键沿用已存裁决里的 pair 顺序；仅凭裁决本身也可求有效争议键。
    let stored = json!({"pair": ["b", "a"], "operationId": "b", "at": 1});
    let only_decision = plan_sync_decision_read(&json!({"decision": stored}))?;
    assert_eq!(only_decision["pair"], Value::Null);
    assert_eq!(only_decision["resolution"], Value::Null);
    assert_eq!(
        only_decision["disputeKey"],
        json!("syncDecisionDispute:[\"b\",\"a\",\"a\"]")
    );
    let single = plan_sync_decision_read(&json!({
        "decision": {"pair": ["a", "a"], "operationId": "a"}
    }))?;
    assert_eq!(single["disputeKey"], Value::Null);
    Ok(())
}

#[test]
fn collect_parses_decisions_in_original_order() -> Test {
    let first = json!({"pair": ["a", "b"], "operationId": "a", "at": 1});
    let second = json!({"pair": ["c", "d"], "operationId": "d", "at": 2, "round": 1});
    let out = plan_sync_decision_collect(&json!({
        "raw": [first.to_string(), second.to_string()]
    }))?;
    assert_eq!(out, json!([first, second]));
    assert!(plan_sync_decision_collect(&json!({"raw": ["{bad"]})).is_err());
    Ok(())
}

#[test]
fn conflict_file_matches_desktop_timestamp_and_sha256() -> Test {
    let file = |args: Value| -> Result<String, Box<dyn std::error::Error>> {
        plan_sync_conflict_file(&args)?
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| "文件名应为字符串".into())
    };
    let base = json!({
        "opId": "schedule:11111111-2222-3333-4444-555555555555",
        "localId": "schedule:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "localAt": 1_700_000_001_234_i64,
        "opAt": 1_700_000_001_234_i64
    });
    assert_eq!(
        file(base)?,
        "2023-11-14T22-13-21-234Z_05df9ce5685571271072.json"
    );
    assert_eq!(
        file(json!({"opId": "op"}))?,
        "1970-01-01T00-00-00-000Z_a72288a2f237f86d075f.json"
    );
    assert_eq!(
        file(
            json!({"opId": "op", "localId": "x", "localAt": 0, "opAt": "2026-12-02T11:00:00.000Z"})
        )?,
        "1970-01-01T00-00-00-000Z_4d49dd37557ddf7855b4.json"
    );
    assert_eq!(
        file(json!({"opId": "op", "localId": "x", "localAt": -1, "opAt": -1}))?,
        "1969-12-31T23-59-59-999Z_0fd35aa00e983153e12a.json"
    );
    assert_eq!(
        file(
            json!({"opId": "op", "localId": "x", "localAt": 1, "opAt": 8_640_000_000_000_000_i64})
        )?,
        "+275760-09-13T00-00-00-000Z_0daeadd2c5344c894406.json"
    );
    assert_eq!(
        file(
            json!({"opId": "op", "localId": "x", "localAt": 1, "opAt": 8_640_000_000_000_001_i64})
        )?,
        "1970-01-01T00-00-00-000Z_0daeadd2c5344c894406.json"
    );
    assert_eq!(
        file(json!({"opId": "a\"b\\c\n", "localAt": 1.5, "opAt": 1}))?,
        "1970-01-01T00-00-00-001Z_d25043fa1d1d2b163603.json"
    );
    assert_eq!(
        file(json!({"opId": "op", "localId": "x", "localAt": 0, "opAt": "1700000001234"}))?,
        "2023-11-14T22-13-21-234Z_4d49dd37557ddf7855b4.json"
    );
    Ok(())
}
