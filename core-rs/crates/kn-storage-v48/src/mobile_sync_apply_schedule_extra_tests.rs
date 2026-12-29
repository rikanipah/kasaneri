use super::schedule_tests::{base_schedule, priority_op, schedule_fixture, schedule_op, text};
use super::tests::{apply, cleanup, count, Test, READING_NODE, REVIEW_NODE};
use super::*;
use serde_json::json;

#[test]
fn watermark_future_and_undone_filters_match_desktop() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let now = crate::connection::now_millis();
    let clear_at = now - 300_000;
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('clear:00000000-0000-0000-0000-000000000001','study-clear-v1',?1,'schedule',?2,'{}','{}')",
        rusqlite::params![READING_NODE, clear_at],
    )?;
    let before = base_schedule(READING_NODE);
    let mut after = before.clone();
    after["later"] = json!(true);
    let details = json!({"action":"tags","category":"operation","operation":"schedule"});
    let at_watermark = schedule_op(
        "schedule:watermark-01",
        READING_NODE,
        clear_at,
        &before,
        &after,
        details.clone(),
    );
    let result = apply(&mut lib.conn, json!([at_watermark]), json!({}))?;
    assert_eq!(result["skipped"], 1);
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        1
    );
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM sync_op_stream"), 0);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-reading-1'"
        ),
        0
    );
    let future = now + 600_000;
    let future_op = schedule_op(
        "schedule:future-01",
        READING_NODE,
        future,
        &before,
        &after,
        details.clone(),
    );
    let result = apply(&mut lib.conn, json!([future_op.clone()]), json!({}))?;
    assert_eq!(result["skipped"], 1);
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        1
    );
    let tolerated = apply(
        &mut lib.conn,
        json!([future_op]),
        json!({"clockToleranceMs": 1_000_000}),
    )?;
    assert_eq!(tolerated["applied"], 1);
    let mut undone_after = before.clone();
    undone_after["hold"] = json!(true);
    let mut undone_op = schedule_op(
        "schedule:undone-01",
        READING_NODE,
        clear_at + 1000,
        &before,
        &undone_after,
        details.clone(),
    );
    undone_op["undoneAt"] = json!(clear_at + 1500);
    let result = apply(&mut lib.conn, json!([undone_op]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":0,"deferred":0,"conflicts":[]})
    );
    let after_watermark = schedule_op(
        "schedule:watermark-02",
        READING_NODE,
        clear_at + 1,
        &before,
        &after,
        details,
    );
    assert_eq!(
        apply(&mut lib.conn, json!([after_watermark]), json!({}))?["applied"],
        1
    );
    cleanup(lib, &dir)
}

fn schedule_with_reading(due: i64, interval: i64) -> Value {
    let mut value = base_schedule(READING_NODE);
    value["reading"]["due_at"] = json!(due);
    value["reading"]["interval_ms"] = json!(interval);
    value["reading"]["reps"] = json!(0);
    value
}

fn origin_value(paused: bool) -> Value {
    json!({"read":1,"later":1,"sort":1,"paused":paused})
}

fn pending_value(due: i64) -> Value {
    json!({"childId":"child-1","triggeredAt":500,"dueAt":due,"intervalMs":86400000})
}

fn shift_value(next_origin: Value, next_pending: Value) -> Value {
    json!({
        "previous":{"origin":null,"pending":null},
        "next":{"origin":next_origin,"pending":next_pending}
    })
}

fn setting(db: &rusqlite::Connection, key: &str) -> Option<Value> {
    db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .and_then(|text| serde_json::from_str(&text).ok())
}

fn sha_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

#[test]
fn todo_shift_event_applies_settings_and_rejects_invalid_shift() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let after = schedule_with_reading(5000, 86_400_000);
    let unavailable = format!("todoStartUnavailable:{READING_NODE}");
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,'true')",
        [&unavailable],
    )?;
    let op = schedule_op(
        "schedule:todo-shift-01",
        READING_NODE,
        at,
        &before,
        &after,
        json!({
            "action":"queue","category":"operation","operation":"schedule",
            "todoShift":shift_value(origin_value(false), pending_value(5000))
        }),
    );
    let result = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":1,"skipped":0,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        setting(&lib.conn, &format!("todoOrigin:{READING_NODE}")),
        Some(origin_value(false))
    );
    assert_eq!(
        setting(&lib.conn, &format!("readingPendingGrade:{READING_NODE}")),
        Some(pending_value(5000))
    );
    assert_eq!(setting(&lib.conn, &unavailable), None);
    let (due, interval, reps, revision): (i64, i64, i64, i64) = lib.conn.query_row(
        "SELECT due_at,interval_ms,reps,revision FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    assert_eq!((due, interval, reps, revision), (5000, 86_400_000, 0, 1));
    cleanup(lib, &dir)?;

    for bad_shift in [
        Value::Null,
        shift_value(origin_value(false), pending_value(6000)),
    ] {
        let (mut lib, dir) = schedule_fixture()?;
        let before = base_schedule(READING_NODE);
        let mut after = before.clone();
        after["reading"]["due_at"] = json!(9000);
        let op = schedule_op(
            "schedule:todo-shift-02",
            READING_NODE,
            at,
            &before,
            &after,
            json!({
                "action":"queue","category":"operation","operation":"schedule",
                "todoShift":bad_shift
            }),
        );
        let result = apply(&mut lib.conn, json!([op]), json!({}))?;
        assert_eq!(
            result,
            json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
        );
        assert_eq!(
            count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
            0
        );
        assert_eq!(count(&lib.conn, "SELECT count(*) FROM sync_op_stream"), 0);
        assert_eq!(
            count(
                &lib.conn,
                "SELECT count(*) FROM settings WHERE key GLOB 'todoOrigin:*' OR key GLOB 'readingPendingGrade:*'"
            ),
            0
        );
        let (due, revision): (i64, i64) = lib.conn.query_row(
            "SELECT due_at,revision FROM reading_state WHERE node_id=?1",
            [READING_NODE],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!((due, revision), (1000, 0));
        cleanup(lib, &dir)?;
    }
    Ok(())
}

#[test]
fn todo_shift_conflict_snapshot_includes_local_shift() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let after = schedule_with_reading(5000, 86_400_000);
    let op = schedule_op(
        "schedule:todo-shift-03",
        READING_NODE,
        at,
        &before,
        &after,
        json!({
            "action":"queue","category":"operation","operation":"schedule",
            "todoShift":shift_value(origin_value(false), pending_value(5000))
        }),
    );
    let origin_key = format!("todoOrigin:{READING_NODE}");
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![&origin_key, origin_value(false).to_string()],
    )?;
    lib.conn.execute(
        "UPDATE reading_state SET due_at=7777,reps=3,revision=3 WHERE node_id=?1",
        [READING_NODE],
    )?;
    let mut current = before.clone();
    current["reading"]["due_at"] = json!(7777);
    current["reading"]["reps"] = json!(3);
    let local_shift = json!({
        "previous":{"origin":origin_value(false),"pending":null},
        "next":{"origin":origin_value(false),"pending":null}
    });
    let result = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(result["applied"], 0);
    assert_eq!(result["skipped"], 0);
    let conflicts = result["conflicts"].as_array().ok_or("missing conflicts")?;
    assert_eq!(conflicts.len(), 1);
    let local = &conflicts[0]["local"];
    let expected_id = format!(
        "schedule:{}",
        sha_hex(&text(&json!([
            "schedule:todo-shift-03",
            current,
            Value::Null,
            local_shift.clone()
        ])))
    );
    assert_eq!(local["id"], expected_id);
    assert_eq!(
        local["details"],
        text(&json!({
            "action":"snapshot",
            "todoShift":local_shift,
            "category":"operation",
            "operation":"schedule"
        }))
    );
    assert_eq!(setting(&lib.conn, &origin_key), Some(origin_value(false)));
    assert_eq!(
        setting(&lib.conn, &format!("readingPendingGrade:{READING_NODE}")),
        None
    );
    let (due, reps): (i64, i64) = lib.conn.query_row(
        "SELECT due_at,reps FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!((due, reps), (7777, 3));
    cleanup(lib, &dir)
}

#[test]
fn missing_reading_state_defers_schedule_until_ready() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let saved: (i64, i64, i64, Option<i64>, i64, i64, i64) = lib.conn.query_row(
        "SELECT due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
    )?;
    lib.conn
        .execute("DELETE FROM reading_state WHERE node_id=?1", [READING_NODE])?;
    let before = base_schedule(READING_NODE);
    let mut after = before.clone();
    after["later"] = json!(true);
    let op = schedule_op(
        "schedule:missing-01",
        READING_NODE,
        at,
        &before,
        &after,
        json!({"action":"tags","category":"operation","operation":"schedule"}),
    );
    let first = apply(&mut lib.conn, json!([op.clone()]), json!({}))?;
    assert_eq!(
        first,
        json!({"applied":0,"skipped":0,"deferred":1,"conflicts":[]})
    );
    let pending: String = lib.conn.query_row(
        "SELECT value FROM settings WHERE key='syncPendingOp:schedule:missing-01'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&pending)?, op);
    lib.conn.execute(
        "INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,folder_id,eligible,reading_position)
         VALUES(?1,?2,?3,?4,?5,?6,?7,NULL,1,?8)",
        rusqlite::params![READING_NODE, saved.0, saved.1, saved.2, saved.3, saved.4, saved.5, saved.6],
    )?;
    let second = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(second["applied"], 1);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key='syncPendingOp:schedule:missing-01'"
        ),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn invalid_batch_rolls_back_whole_transaction_and_bad_schedule_skips_only_itself() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let mut after = before.clone();
    after["later"] = json!(true);
    let details = json!({"action":"tags","category":"operation","operation":"schedule"});
    let good = schedule_op(
        "schedule:good-0001",
        READING_NODE,
        at,
        &before,
        &after,
        details.clone(),
    );
    assert!(apply(&mut lib.conn, json!([good.clone(), 42]), json!({})).is_err());
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        0
    );
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM sync_op_stream"), 0);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM node_tags"), 0);
    let mut invalid_after = after.clone();
    invalid_after["leech"] = json!("yes");
    let bad = schedule_op(
        "schedule:bad-00001",
        READING_NODE,
        at + 1000,
        &before,
        &invalid_after,
        details,
    );
    let result = apply(&mut lib.conn, json!([bad, good]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":1,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        1
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.study_operations WHERE event_id='schedule:bad-00001'"
        ),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn priority_undo_rejects_local_origin_and_bad_status_fields() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let history = uuid::Uuid::new_v4().to_string();
    let original_id = priority_op(REVIEW_NODE, at, &history, false)["id"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let envelope = json!({
        "schedule":"{}",
        "details":text(&json!({"action":"priority","historyId":history})),
        "priorityOrigin":history,
        "compensation":true
    });
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES(?1,'sync-priority-v1',?2,'schedule',?3,'{}',?4)",
        rusqlite::params![original_id, REVIEW_NODE, at, text(&envelope)],
    )?;
    let undo = priority_op(REVIEW_NODE, at + 1000, &history, true);
    let result = apply(&mut lib.conn, json!([undo]), json!({}))?;
    assert_eq!(result["skipped"], 1);
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        1
    );
    let mut extra = priority_op(REVIEW_NODE, at + 1000, &history, true);
    extra["details"] = Value::String(
        json!({"action":"priorityUndo","historyId":history,"extra":true}).to_string(),
    );
    assert_eq!(
        apply(&mut lib.conn, json!([extra]), json!({}))?["skipped"],
        1
    );
    cleanup(lib, &dir)
}

#[test]
fn review_shape_mismatch_and_snapshot_action_are_skipped() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(REVIEW_NODE);
    let after_no_review = json!({
        "reading":{"enabled":1,"due_at":1000,"interval_ms":0,"reps":0,"last_read_at":null},
        "review":null,"leech":false,"hold":false,"buried":false
    });
    let mismatch = schedule_op(
        "schedule:review-0001",
        REVIEW_NODE,
        at,
        &before,
        &after_no_review,
        json!({"action":"queue","category":"operation","operation":"schedule"}),
    );
    assert_eq!(
        apply(&mut lib.conn, json!([mismatch]), json!({}))?["skipped"],
        1
    );
    let snapshot = schedule_op(
        "schedule:snapshot-001",
        READING_NODE,
        at,
        &base_schedule(READING_NODE),
        &base_schedule(READING_NODE),
        json!({"action":"snapshot","category":"operation","operation":"schedule"}),
    );
    let result = apply(&mut lib.conn, json!([snapshot]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.study_operations WHERE event_id='schedule:snapshot-001'"
        ),
        1
    );
    cleanup(lib, &dir)
}
