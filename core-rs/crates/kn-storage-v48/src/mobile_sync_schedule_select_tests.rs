use super::super::schedule_tests::{base_schedule, schedule_fixture, schedule_op, text};
use super::super::tests::{apply, cleanup, count, Test, READING_NODE, REVIEW_NODE, VER};
use super::select_change;
use kn_kernel::KnError;
use rusqlite::params;
use serde_json::{json, Value};

fn details() -> Value {
    json!({"action":"queue","category":"operation","operation":"schedule"})
}

fn schedule_with_due(due: i64) -> Value {
    let mut value = base_schedule(REVIEW_NODE);
    value["reading"]["due_at"] = json!(due);
    if let Some(review) = value["review"].as_object_mut() {
        review.insert("due_at".into(), json!(due));
    }
    value
}

fn pair(left_due: i64, right_due: i64) -> (Value, Value, Value) {
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_due(left_due);
    let b = schedule_with_due(right_due);
    let incoming = schedule_op(
        "schedule:incoming-0001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        details(),
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        details(),
    );
    (incoming, local, before)
}

fn due_pair(db: &rusqlite::Connection) -> (i64, i64) {
    let reading: i64 = db
        .query_row(
            "SELECT due_at FROM reading_state WHERE node_id=?1",
            [REVIEW_NODE],
            |r| r.get(0),
        )
        .unwrap_or(-1);
    let review: i64 = db
        .query_row(
            "SELECT due_at FROM review_cards WHERE node_id=?1",
            [REVIEW_NODE],
            |r| r.get(0),
        )
        .unwrap_or(-1);
    (reading, review)
}

fn schedule_with_reading(due: i64, interval: i64) -> Value {
    let mut value = base_schedule(REVIEW_NODE);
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

#[test]
fn selects_incoming_or_local_after_state() -> Test {
    for select_local in [false, true] {
        let (lib, dir) = schedule_fixture()?;
        let (incoming, local, _) = pair(5000, 3000);
        let selected = if select_local { &local } else { &incoming };
        select_change(&lib.conn, &incoming, &local, selected)?;
        let expected = if select_local { 3000 } else { 5000 };
        assert_eq!(due_pair(&lib.conn), (expected, expected));
        assert_eq!(
            count(
                &lib.conn,
                "SELECT count(*) FROM reading_state WHERE node_id='card-review-1' AND revision>=1"
            ),
            1
        );
        cleanup(lib, &dir)?;
    }
    Ok(())
}

#[test]
fn rejects_stale_conflict_without_writing() -> Test {
    let (lib, dir) = schedule_fixture()?;
    lib.conn.execute(
        "UPDATE reading_state SET reps=5 WHERE node_id=?1",
        [REVIEW_NODE],
    )?;
    let (incoming, local, _) = pair(5000, 3000);
    let error = match select_change(&lib.conn, &incoming, &local, &incoming) {
        Ok(()) => return Err("expected rejection".into()),
        Err(error) => error,
    };
    assert!(matches!(error, KnError::InvalidInput(_)));
    assert!(error.to_string().contains("卡片的排程已变化"));
    assert_eq!(due_pair(&lib.conn), (1000, 1000));
    cleanup(lib, &dir)
}

#[test]
fn rejects_invalid_todo_shift_when_ascending_layout() -> Test {
    let (lib, dir) = schedule_fixture()?;
    assert!(super::super::checks::ascending_priority(&lib.conn)?);
    let before = base_schedule(REVIEW_NODE);
    let mut with_shift = details();
    with_shift["todoShift"] = json!({"previous":null,"next":null});
    let a = schedule_with_due(5000);
    let b = schedule_with_due(3000);
    let incoming = schedule_op(
        "schedule:incoming-0001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        with_shift,
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        details(),
    );
    let error = match select_change(&lib.conn, &incoming, &local, &incoming) {
        Ok(()) => return Err("expected rejection".into()),
        Err(error) => error,
    };
    assert!(matches!(error, KnError::InvalidInput(_)));
    assert!(error.to_string().contains("同步中的排程状态无效"));
    assert_eq!(due_pair(&lib.conn), (1000, 1000));
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn ignores_todo_shift_when_layout_is_legacy() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let before = base_schedule(REVIEW_NODE);
    let mut with_shift = details();
    with_shift["todoShift"] = json!({"previous":null,"next":null});
    let a = schedule_with_due(5000);
    let b = schedule_with_due(3000);
    let incoming = schedule_op(
        "schedule:incoming-0001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        with_shift,
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        details(),
    );
    super::select::select_for_layout(&lib.conn, &incoming, &local, &incoming, false)?;
    assert_eq!(due_pair(&lib.conn), (5000, 5000));
    cleanup(lib, &dir)
}

#[test]
fn rejects_reconciled_legacy_rejoin_snapshot() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_due(5000);
    let b = schedule_with_due(3000);
    let mut snapshot_details = details();
    snapshot_details["action"] = json!("snapshot");
    let incoming = schedule_op(
        "schedule:snapshot-001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        snapshot_details,
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        details(),
    );
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('schedule:snapshot-001','sync-schedule-v1',?1,'schedule',1000,'{}',?2)",
        params![REVIEW_NODE, json!({"replayedRejoin":"schedule:local-0001"}).to_string()],
    )?;
    let error = match select_change(&lib.conn, &incoming, &local, &incoming) {
        Ok(()) => return Err("expected rejection".into()),
        Err(error) => error,
    };
    assert!(matches!(error, KnError::InvalidInput(_)));
    assert!(error.to_string().contains("卡片的排程已变化"));
    assert_eq!(due_pair(&lib.conn), (1000, 1000));
    cleanup(lib, &dir)
}

fn insert_review_log(db: &rusqlite::Connection) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
         VALUES('review-event-0001',?1,1000,3,?2,'{}','{}','{}',NULL)",
        params![REVIEW_NODE, VER],
    )?;
    Ok(())
}

fn undone_at(db: &rusqlite::Connection) -> Option<i64> {
    db.query_row(
        "SELECT undone_at FROM hist.review_log WHERE event_id='review-event-0001'",
        [],
        |r| r.get(0),
    )
    .unwrap_or(None)
}

#[test]
fn applies_or_clears_undo_target_by_selected_side() -> Test {
    let (lib, dir) = schedule_fixture()?;
    insert_review_log(&lib.conn)?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_due(5000);
    let b = schedule_with_due(3000);
    let mut with_target = details();
    with_target["target"] = json!({"kind":"fsrs","id":"review-event-0001","at":777});
    let incoming = schedule_op(
        "schedule:incoming-0001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        with_target,
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        details(),
    );
    select_change(&lib.conn, &incoming, &local, &incoming)?;
    assert_eq!(undone_at(&lib.conn), Some(777));
    assert_eq!(due_pair(&lib.conn), (5000, 5000));

    let mut plain_incoming = schedule_op(
        "schedule:incoming-0002",
        REVIEW_NODE,
        4000,
        &a,
        &b,
        details(),
    );
    plain_incoming["id"] = json!("schedule:incoming-0002");
    let target_local = schedule_op(
        "schedule:local-0002",
        REVIEW_NODE,
        3500,
        &a,
        &a,
        with_target_clone(),
    );
    select_change(&lib.conn, &plain_incoming, &target_local, &plain_incoming)?;
    assert_eq!(undone_at(&lib.conn), None);
    cleanup(lib, &dir)
}

fn with_target_clone() -> Value {
    let mut value = details();
    value["target"] = json!({"kind":"fsrs","id":"review-event-0001","at":777});
    value
}

#[test]
fn repeated_pause_event_is_skipped_after_store() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(REVIEW_NODE);
    let mut after = before.clone();
    after["review"]["enabled"] = json!(0);
    let enrollment = "schedule:00000000-0000-4000-8000-000000000001";
    let details = json!({
        "action":"queue","category":"operation","operation":"pause-todo",
        "enrollmentId":enrollment,
        "todoShift":shift_value(Value::Null, Value::Null)
    });
    let op = schedule_op(
        "schedule:pause-00001",
        REVIEW_NODE,
        at,
        &before,
        &after,
        details.clone(),
    );
    let envelope =
        |schedule: &str, details: &str| text(&json!({"schedule": schedule, "details": details}));
    let before_text = text(&before);
    let after_text = text(&after);
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('schedule:other-pause-01','sync-schedule-v1',?1,'schedule',?2,?3,?4)",
        rusqlite::params![
            REVIEW_NODE,
            at,
            before_text,
            envelope(&after_text, &text(&details))
        ],
    )?;
    let resume_details = text(&json!({"action":"queue","operation":"enroll-review"}));
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('schedule:resume-0001','sync-schedule-v1',?1,'schedule',?2,?3,?4)",
        rusqlite::params![
            REVIEW_NODE,
            at,
            after_text,
            envelope(&before_text, &resume_details)
        ],
    )?;
    let result = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        3
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key GLOB 'todoOrigin:*'"
        ),
        0
    );
    let (due, revision): (i64, i64) = lib.conn.query_row(
        "SELECT due_at,revision FROM reading_state WHERE node_id=?1",
        [REVIEW_NODE],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!((due, revision), (1000, 0));
    cleanup(lib, &dir)
}

#[test]
fn invalid_local_shift_rolls_back_stored_event() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let after = schedule_with_reading(5000, 86_400_000);
    let op = schedule_op(
        "schedule:todo-shift-04",
        READING_NODE,
        at,
        &before,
        &after,
        json!({
            "action":"queue","category":"operation","operation":"schedule",
            "todoShift":shift_value(origin_value(false), pending_value(5000))
        }),
    );
    let pending_key = format!("readingPendingGrade:{READING_NODE}");
    let local_pending = json!({
        "childId":"child-1","triggeredAt":500,"dueAt":7777,"intervalMs":86400000
    });
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![&pending_key, local_pending.to_string()],
    )?;
    lib.conn.execute(
        "UPDATE reading_state SET due_at=7777,reps=3 WHERE node_id=?1",
        [READING_NODE],
    )?;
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
            "SELECT count(*) FROM settings WHERE key GLOB 'syncConflictRecord:*'"
        ),
        0
    );
    assert_eq!(setting(&lib.conn, &pending_key), Some(local_pending));
    let (due, reps): (i64, i64) = lib.conn.query_row(
        "SELECT due_at,reps FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!((due, reps), (7777, 3));
    cleanup(lib, &dir)
}
