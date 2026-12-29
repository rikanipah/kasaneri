//! 内容同步写入与回收计划单测：入队、全量准备、孤儿回收水位与回执确认。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

#[test]
fn enqueue_and_prepare_emit_ordered_writes() -> Test {
    assert_eq!(
        plan_content_enqueue(&json!({}))?,
        json!({"writes": [{"type": "enqueueUntracked"}]})
    );
    assert_eq!(
        plan_content_prepare(&json!({}))?,
        json!({"writes": [{"type": "queueAllActiveDirty"}, {"type": "deleteAllPeerSeq"}]})
    );
    assert!(plan_content_write_op("planContentEnqueue", &json!({})).is_some());
    assert!(plan_content_write_op("planContentPrepare", &json!({})).is_some());
    assert!(plan_content_write_op("planContentGc", &json!({})).is_some());
    assert!(plan_content_write_op("planContentAck", &json!({})).is_some());
    assert!(plan_content_write_op("planContentCaptureDirty", &json!({})).is_none());
    Ok(())
}

#[test]
fn gc_requires_peers_and_receipts_before_orphan_query() -> Test {
    let skipped = plan_content_gc(&json!({
        "requiredPeerIds": [],
        "receipts": [],
        "indexId": "idx",
        "now": 1000,
    }))?;
    assert_eq!(skipped["status"], "skipped");
    assert_eq!(skipped["skipped"], "设备身份未齐全，尚无可用确认水位");
    let empty_id = plan_content_gc(&json!({
        "requiredPeerIds": ["peer-1", ""],
        "receipts": [],
        "indexId": "idx",
        "now": 1000,
    }))?;
    assert_eq!(empty_id["skipped"], "设备身份未齐全，尚无可用确认水位");
    let no_receipt = plan_content_gc(&json!({
        "requiredPeerIds": ["peer-1"],
        "receipts": [],
        "indexId": "idx",
        "now": 1000,
    }))?;
    assert_eq!(no_receipt["skipped"], "仍有设备未确认本机当前代次水位");
    for value in [
        json!({"indexId": "old", "seq": 3}),
        json!({"indexId": "idx", "seq": -1}),
        json!({"indexId": "idx", "seq": 1.5}),
        json!({"indexId": "idx", "seq": "3"}),
        Value::Null,
    ] {
        let plan = plan_content_gc(&json!({
            "requiredPeerIds": ["peer-1"],
            "receipts": [{"peerId": "peer-1", "value": value}],
            "indexId": "idx",
            "now": 1000,
        }))?;
        assert_eq!(plan["skipped"], "仍有设备未确认本机当前代次水位");
    }
    Ok(())
}

#[test]
fn gc_ready_phase_computes_watermark_and_orphans_emit_deletes() -> Test {
    let base = json!({
        "requiredPeerIds": ["peer-1", "peer-2", "peer-1"],
        "receipts": [
            {"peerId": "peer-1", "value": {"indexId": "idx", "seq": 7}},
            {"peerId": "peer-2", "value": {"indexId": "idx", "seq": 4}},
        ],
        "indexId": "idx",
        "now": 10_000_000_i64,
        "olderThanMs": 2_000_i64,
        "limit": 12,
    });
    let ready = plan_content_gc(&base)?;
    assert_eq!(
        ready,
        json!({
            "status": "ready",
            "confirmed": 4,
            "before": 9_998_000_i64,
            "limit": 12,
            "writes": [],
        })
    );

    let mut with_orphans = base.clone();
    with_orphans["orphans"] = json!([{"nodeId": "orphan-1"}]);
    let plan = plan_content_gc(&with_orphans)?;
    assert_eq!(plan["status"], "orphans");
    assert_eq!(plan["nodes"], 1);
    let writes = plan["writes"].as_array().ok_or("缺少写入清单")?;
    assert_eq!(writes.len(), 7);
    assert_eq!(
        writes[0],
        json!({"type": "deleteContentLocal", "nodeId": "orphan-1"})
    );
    assert_eq!(
        writes[1],
        json!({"type": "deleteContentPending", "nodeId": "orphan-1"})
    );
    assert_eq!(
        writes[2],
        json!({"type": "deleteDirtyNode", "nodeId": "orphan-1"})
    );
    assert_eq!(
        writes[3],
        json!({"type": "deleteContentDeletedSchedule", "nodeId": "orphan-1"})
    );
    assert_eq!(
        writes[4],
        json!({"type": "deleteSetting", "key": "syncContentEditChoice:orphan-1"})
    );
    assert_eq!(
        writes[5],
        json!({"type": "deleteSetting", "key": "syncDeletionGuard:orphan-1"})
    );
    assert_eq!(
        writes[6],
        json!({"type": "deleteContentVersions", "nodeId": "orphan-1"})
    );

    let defaults = plan_content_gc(&json!({
        "requiredPeerIds": ["peer-1"],
        "receipts": [{"peerId": "peer-1", "value": {"indexId": "idx", "seq": 3}}],
        "indexId": "idx",
        "now": 10_000_000_000_i64,
    }))?;
    assert_eq!(defaults["limit"], 500);
    assert_eq!(
        defaults["before"],
        json!(10_000_000_000_i64 - 7_776_000_000_i64)
    );

    let null_older = plan_content_gc(&json!({
        "requiredPeerIds": ["peer-1"],
        "receipts": [{"peerId": "peer-1", "value": {"indexId": "idx", "seq": 3}}],
        "indexId": "idx",
        "now": 1000,
        "olderThanMs": null,
    }))?;
    assert_eq!(null_older["before"], 1000);
    Ok(())
}

#[test]
fn ack_rejects_invalid_device_index_and_sequence() -> Test {
    let base = json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 5,
        "sequence": 10,
        "receipts": [],
    });
    assert_eq!(plan_content_ack(&base)?["ok"], true);
    for (key, value) in [
        ("deviceId", json!("")),
        ("deviceId", json!("d".repeat(201))),
        ("deviceId", Value::Null),
        ("indexId", json!("old")),
        ("seq", json!(-1)),
        ("seq", json!(11)),
        ("seq", json!(1.5)),
        ("seq", json!("5")),
        ("seq", Value::Null),
    ] {
        let mut args = base.clone();
        args[key] = value;
        assert_eq!(
            plan_content_ack(&args)?,
            json!({"ok": false, "writes": [], "publish": null})
        );
    }
    Ok(())
}

#[test]
fn ack_writes_receipt_and_publishes_minimum_confirmed_sequence() -> Test {
    let plan = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 5,
        "sequence": 10,
        "receipts": [
            {"key": "syncContentAck:peer-2", "value": "{\"indexId\":\"idx\",\"seq\":3}"},
        ],
    }))?;
    assert_eq!(plan["ok"], true);
    assert_eq!(
        plan["writes"],
        json!([{
            "type": "setSetting",
            "key": "syncContentAck:peer-1",
            "value": {"indexId": "idx", "seq": 5},
        }])
    );
    assert_eq!(plan["publish"], 3);

    let covered = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 5,
        "sequence": 10,
        "receipts": [{"key": "syncContentAck:peer-1", "value": "{\"indexId\":\"idx\",\"seq\":6}"}],
    }))?;
    assert_eq!(covered, json!({"ok": true, "writes": [], "publish": 6}));

    let invalid_receipt = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 5,
        "sequence": 10,
        "receipts": [{"key": "syncContentAck:peer-2", "value": "{\"indexId\":\"old\",\"seq\":3}"}],
    }))?;
    assert_eq!(invalid_receipt["writes"].as_array().map(Vec::len), Some(1));
    assert_eq!(invalid_receipt["publish"], Value::Null);

    let zero = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 0,
        "sequence": 10,
        "receipts": [{"key": "syncContentAck:peer-1", "value": "{\"indexId\":\"idx\",\"seq\":0}"}],
    }))?;
    assert_eq!(zero["publish"], Value::Null);

    let corrupt = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 5,
        "sequence": 10,
        "receipts": [{"key": "syncContentAck:peer-2", "value": "not-json"}],
    }))?;
    assert_eq!(corrupt["publish"], Value::Null);

    let over_sequence = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 3,
        "sequence": null,
        "receipts": [],
    }))?;
    assert_eq!(over_sequence["ok"], false);

    let fresh = plan_content_ack(&json!({
        "deviceId": "peer-1",
        "indexId": "idx",
        "currentIndexId": "idx",
        "seq": 3,
        "sequence": 3,
        "receipts": [{"key": "syncContentAck:peer-1", "value": "{\"indexId\":\"idx\",\"seq\":3}"}],
    }))?;
    assert_eq!(fresh, json!({"ok": true, "writes": [], "publish": 3}));
    Ok(())
}
