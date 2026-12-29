use super::super::schedule_state::validate_schedule;
use super::super::schedule_tests::{base_schedule, schedule_fixture, schedule_op};
use super::super::tests::{cleanup, count, Test, REVIEW_NODE};
use super::select_change;
use super::todo_shift;
use kn_kernel::KnError;
use serde_json::{json, Value};

fn details() -> Value {
    json!({"action":"queue","category":"operation","operation":"schedule"})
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
fn applies_selected_todo_shift_and_clears_unavailable_flag() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let unavailable = format!("todoStartUnavailable:{REVIEW_NODE}");
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,'true')",
        [&unavailable],
    )?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_reading(5000, 86_400_000);
    let b = base_schedule(REVIEW_NODE);
    let mut with_shift = details();
    with_shift["todoShift"] = shift_value(origin_value(false), pending_value(5000));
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
    select_change(&lib.conn, &incoming, &local, &incoming)?;
    assert_eq!(due_pair(&lib.conn), (5000, 1000));
    let origin_key = format!("todoOrigin:{REVIEW_NODE}");
    let pending_key = format!("readingPendingGrade:{REVIEW_NODE}");
    assert_eq!(setting(&lib.conn, &origin_key), Some(origin_value(false)));
    assert_eq!(setting(&lib.conn, &pending_key), Some(pending_value(5000)));
    assert_eq!(setting(&lib.conn, &unavailable), None);
    cleanup(lib, &dir)
}

#[test]
fn rejects_mismatched_todo_shift_without_writing() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_reading(5000, 86_400_000);
    let b = base_schedule(REVIEW_NODE);
    let mut with_shift = details();
    with_shift["todoShift"] = shift_value(origin_value(false), pending_value(6000));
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
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key GLOB 'todoOrigin:*'"
        ),
        0
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key GLOB 'readingPendingGrade:*'"
        ),
        0
    );
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn rejects_stale_selection_when_both_sides_have_todo_shift() -> Test {
    let (lib, dir) = schedule_fixture()?;
    lib.conn.execute(
        "UPDATE reading_state SET interval_ms=86400000,reps=0 WHERE node_id=?1",
        [REVIEW_NODE],
    )?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_reading(5000, 86_400_000);
    let b = schedule_with_reading(3000, 86_400_000);
    let mut incoming_details = details();
    incoming_details["todoShift"] = shift_value(origin_value(false), pending_value(5000));
    let mut local_details = details();
    local_details["todoShift"] = shift_value(origin_value(true), pending_value(3000));
    let incoming = schedule_op(
        "schedule:incoming-0001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        incoming_details,
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        local_details,
    );
    let error = match select_change(&lib.conn, &incoming, &local, &incoming) {
        Ok(()) => return Err("expected rejection".into()),
        Err(error) => error,
    };
    assert!(matches!(error, KnError::InvalidInput(_)));
    assert!(error.to_string().contains("卡片的排程已变化"));
    assert_eq!(due_pair(&lib.conn), (1000, 1000));
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key GLOB 'todoOrigin:*'"
        ),
        0
    );
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn allows_selection_when_one_todo_side_matches_current() -> Test {
    let (lib, dir) = schedule_fixture()?;
    lib.conn.execute(
        "UPDATE reading_state SET due_at=5000,interval_ms=86400000,reps=0 WHERE node_id=?1",
        [REVIEW_NODE],
    )?;
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![
            format!("todoOrigin:{REVIEW_NODE}"),
            origin_value(false).to_string()
        ],
    )?;
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![
            format!("readingPendingGrade:{REVIEW_NODE}"),
            pending_value(5000).to_string()
        ],
    )?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_reading(5000, 86_400_000);
    let b = schedule_with_reading(3000, 86_400_000);
    let mut incoming_details = details();
    incoming_details["todoShift"] = shift_value(origin_value(false), pending_value(5000));
    let mut local_details = details();
    local_details["todoShift"] = shift_value(origin_value(true), pending_value(3000));
    let incoming = schedule_op(
        "schedule:incoming-0001",
        REVIEW_NODE,
        2000,
        &before,
        &a,
        incoming_details,
    );
    let local = schedule_op(
        "schedule:local-0001",
        REVIEW_NODE,
        1500,
        &before,
        &b,
        local_details,
    );
    select_change(&lib.conn, &incoming, &local, &local)?;
    assert_eq!(due_pair(&lib.conn), (3000, 1000));
    let origin_key = format!("todoOrigin:{REVIEW_NODE}");
    let pending_key = format!("readingPendingGrade:{REVIEW_NODE}");
    assert_eq!(setting(&lib.conn, &origin_key), Some(origin_value(true)));
    assert_eq!(setting(&lib.conn, &pending_key), Some(pending_value(3000)));
    cleanup(lib, &dir)
}

#[test]
fn selecting_side_without_todo_shift_keeps_existing_todo_settings() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let origin_key = format!("todoOrigin:{REVIEW_NODE}");
    let pending_key = format!("readingPendingGrade:{REVIEW_NODE}");
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![&origin_key, origin_value(false).to_string()],
    )?;
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![&pending_key, pending_value(5000).to_string()],
    )?;
    let before = base_schedule(REVIEW_NODE);
    let a = schedule_with_reading(5000, 86_400_000);
    let b = base_schedule(REVIEW_NODE);
    let mut with_shift = details();
    with_shift["todoShift"] = shift_value(origin_value(false), pending_value(5000));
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
    select_change(&lib.conn, &incoming, &local, &local)?;
    assert_eq!(due_pair(&lib.conn), (1000, 1000));
    assert_eq!(setting(&lib.conn, &origin_key), Some(origin_value(false)));
    assert_eq!(setting(&lib.conn, &pending_key), Some(pending_value(5000)));
    cleanup(lib, &dir)
}

#[test]
fn validates_origin_fields_and_ranges() -> Test {
    assert!(todo_shift::valid_origin(
        &json!({"read":1,"later":1,"sort":1,"paused":false})
    ));
    assert!(todo_shift::valid_origin(
        &json!({"read":3650,"later":36500,"sort":1,"paused":true,"pending":3650})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":0,"later":1,"sort":1,"paused":false})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":3651,"later":1,"sort":1,"paused":false})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":1,"later":1.5,"sort":1,"paused":false})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":1,"later":1,"sort":1,"paused":false,"pending":null})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":1,"later":1,"sort":1,"paused":false,"pending":3651})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":1,"later":1,"sort":1,"paused":false,"extra":1})
    ));
    assert!(!todo_shift::valid_origin(
        &json!({"read":1,"later":1,"sort":1})
    ));
    Ok(())
}

fn pending_shift(due: i64, interval: i64) -> (Value, Value) {
    let mut after = base_schedule(REVIEW_NODE);
    after["reading"]["due_at"] = json!(due);
    after["reading"]["interval_ms"] = json!(interval);
    let before = base_schedule(REVIEW_NODE);
    let shift = json!({
        "previous":{"origin":null,"pending":null},
        "next":{"origin":null,"pending":{
            "childId":"child-1","triggeredAt":500,"dueAt":due,"intervalMs":interval
        }}
    });
    (before, shift)
}

#[test]
fn validates_pending_snapshot_against_after_schedule() -> Test {
    let (before_value, shift) = pending_shift(5000, 86_400_000);
    let before = validate_schedule(&before_value)?;
    let mut after_value = before_value.clone();
    after_value["reading"]["due_at"] = json!(5000);
    after_value["reading"]["interval_ms"] = json!(86_400_000);
    let after = validate_schedule(&after_value)?;
    todo_shift::assert_todo_shift(&shift, &before, &after)?;
    let cases = [
        json!({"childId":"","triggeredAt":500,"dueAt":5000,"intervalMs":86400000}),
        json!({"childId":"child-1","triggeredAt":0,"dueAt":5000,"intervalMs":86400000}),
        json!({"childId":"child-1","triggeredAt":500,"dueAt":5001,"intervalMs":86400000}),
        json!({"childId":"child-1","triggeredAt":500,"dueAt":5000,"intervalMs":86400001}),
        json!({"childId":"child-1","triggeredAt":500,"dueAt":5000,"intervalMs":315446400000_i64}),
        json!({"childId":"child-1","triggeredAt":500,"dueAt":5000,"intervalMs":86400000,"extra":1}),
    ];
    for pending in cases {
        let bad = json!({
            "previous":{"origin":null,"pending":null},
            "next":{"origin":null,"pending":pending}
        });
        assert!(todo_shift::assert_todo_shift(&bad, &before, &after).is_err());
    }
    let bad_previous = json!({"previous":{"origin":null},"next":{"origin":null,"pending":null}});
    assert!(todo_shift::assert_todo_shift(&bad_previous, &before, &after).is_err());
    assert!(todo_shift::assert_todo_shift(&Value::Null, &before, &after).is_err());
    Ok(())
}

#[test]
fn writes_and_clears_todo_shift_settings() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let origin_key = format!("todoOrigin:{REVIEW_NODE}");
    let pending_key = format!("readingPendingGrade:{REVIEW_NODE}");
    let unavailable = format!("todoStartUnavailable:{REVIEW_NODE}");
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,'true')",
        [&unavailable],
    )?;
    lib.conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,'null')",
        [&pending_key],
    )?;
    let origin = json!({"read":2,"later":3,"sort":4,"paused":true});
    let shift = json!({
        "previous":{"origin":null,"pending":null},
        "next":{"origin":origin,"pending":null}
    });
    todo_shift::write_todo_shift(&lib.conn, REVIEW_NODE, &shift)?;
    assert_eq!(setting(&lib.conn, &origin_key), Some(origin.clone()));
    assert_eq!(setting(&lib.conn, &pending_key), None);
    assert_eq!(setting(&lib.conn, &unavailable), None);
    let clear = json!({
        "previous":{"origin":origin,"pending":null},
        "next":{"origin":null,"pending":null}
    });
    todo_shift::write_todo_shift(&lib.conn, REVIEW_NODE, &clear)?;
    assert_eq!(setting(&lib.conn, &origin_key), None);
    assert_eq!(setting(&lib.conn, &pending_key), None);
    cleanup(lib, &dir)
}

#[test]
fn matches_and_compatible_shift_compare_due_and_snapshot() -> Test {
    let (lib, dir) = schedule_fixture()?;
    let before_value = base_schedule(REVIEW_NODE);
    let mut after_value = before_value.clone();
    after_value["reading"]["due_at"] = json!(5000);
    after_value["reading"]["interval_ms"] = json!(86_400_000);
    let before = validate_schedule(&before_value)?;
    let after = validate_schedule(&after_value)?;
    let shift = json!({
        "previous":{"origin":null,"pending":null},
        "next":{"origin":null,"pending":{
            "childId":"child-1","triggeredAt":500,"dueAt":5000,"intervalMs":86400000
        }}
    });
    assert!(todo_shift::compatible_shift(
        &lib.conn,
        REVIEW_NODE,
        &shift,
        &before,
        &before,
        &after
    )?);
    assert!(!todo_shift::matches_todo_side(
        &lib.conn,
        REVIEW_NODE,
        &before,
        &shift,
        &after
    )?);
    todo_shift::write_todo_shift(&lib.conn, REVIEW_NODE, &shift)?;
    assert!(todo_shift::matches_todo_side(
        &lib.conn,
        REVIEW_NODE,
        &after,
        &shift,
        &after
    )?);
    assert!(todo_shift::compatible_shift(
        &lib.conn,
        REVIEW_NODE,
        &shift,
        &after,
        &before,
        &after
    )?);
    assert!(!todo_shift::compatible_shift(
        &lib.conn,
        REVIEW_NODE,
        &shift,
        &before,
        &before,
        &after
    )?);
    cleanup(lib, &dir)
}

#[test]
fn excerpt_undo_id_matches_desktop_hash() -> Test {
    assert_eq!(
        todo_shift::excerpt_undo_id("card-reading-1", &Value::Null),
        None
    );
    let pending = json!({
        "childId":"child-1","triggeredAt":500,"dueAt":86400000,"intervalMs":86400000
    });
    assert_eq!(
        todo_shift::excerpt_undo_id("card-reading-1", &pending),
        Some(
            "schedule:cf5b7b021aab7f2838f6218dc86d1fb9fd3ea9e1f2f3c88a1f284a104bcd8843".to_owned()
        )
    );
    Ok(())
}
