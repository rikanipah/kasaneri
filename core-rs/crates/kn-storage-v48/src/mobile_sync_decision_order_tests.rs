use super::order_decisions;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

type Test = Result<(), Box<dyn std::error::Error>>;

const NODE: &str = "card-1";
const PENDING_ID: &str = "schedule:00000000-0000-0000-0000-000000000000";
const SCHEDULE: &str = "{\"reading\":{\"enabled\":1,\"due_at\":1000,\"interval_ms\":0,\"reps\":0,\"last_read_at\":null},\"review\":null,\"leech\":false,\"hold\":false,\"buried\":false}";

fn event(prefix: char) -> String {
    format!(
        "schedule:{}-1111-1111-1111-111111111111",
        prefix.to_string().repeat(8)
    )
}

fn snapshot(prefix: char) -> String {
    format!("schedule:{}", prefix.to_string().repeat(64))
}

fn last_id() -> String {
    event('a')
}

fn pause_id() -> String {
    event('b')
}

fn s1_id() -> String {
    snapshot('e')
}

fn s2_id() -> String {
    snapshot('f')
}

fn envelope(schedule: &str, details: Value) -> String {
    json!({"schedule": schedule, "details": details.to_string()}).to_string()
}

fn fixture() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "ATTACH ':memory:' AS hist;
         CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
         CREATE TABLE hist.study_operations(
             event_id TEXT PRIMARY KEY, session_id TEXT, node_id TEXT, kind TEXT,
             reviewed_at INTEGER, before_state TEXT, after_state TEXT, undone_at INTEGER);",
    )?;
    Ok(db)
}

fn insert_row(
    db: &Connection,
    event_id: &str,
    node: &str,
    at: i64,
    before: &str,
    after: &str,
    undone: Option<i64>,
) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state,undone_at)
         VALUES(?1,'sync-schedule-v1',?2,'schedule',?3,?4,?5,?6)",
        params![event_id, node, at, before, after, undone],
    )?;
    Ok(())
}

fn pending_op(node: &str, at: i64) -> Value {
    json!({
        "id": PENDING_ID,
        "kind": "schedule",
        "nodeId": node,
        "reviewedAt": at,
        "rating": null,
        "action": "queue",
        "algorithmVersion": null,
        "beforeState": "{}",
        "afterState": "{}",
        "details": json!({
            "action": "queue",
            "category": "operation",
            "operation": "enroll-review",
            "todoShift": {"previous": null, "next": null},
            "decisionPairs": [[last_id(), s2_id()], [pause_id(), s1_id()]]
        })
        .to_string(),
        "undoneAt": null
    })
}

fn set_pending(db: &Connection, op: &Value) -> rusqlite::Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
        params![format!("syncPendingOp:{PENDING_ID}"), op.to_string()],
    )?;
    Ok(())
}

fn valid_db() -> rusqlite::Result<Connection> {
    let db = fixture()?;
    insert_row(
        &db,
        &pause_id(),
        NODE,
        100,
        "",
        &envelope(
            SCHEDULE,
            json!({"action":"queue","operation":"pause-todo","enrollmentId": last_id()}),
        ),
        None,
    )?;
    insert_row(
        &db,
        &last_id(),
        NODE,
        200,
        SCHEDULE,
        &envelope(
            "{}",
            json!({
                "action":"queue",
                "operation":"enroll-review",
                "decisionPairs":[[last_id(), s2_id()], [pause_id(), s1_id()]]
            }),
        ),
        None,
    )?;
    insert_row(
        &db,
        &s1_id(),
        NODE,
        100,
        "",
        &envelope("{}", json!({"action":"snapshot"})),
        None,
    )?;
    insert_row(
        &db,
        &s2_id(),
        NODE,
        200,
        "",
        &envelope("{}", json!({"action":"snapshot"})),
        None,
    )?;
    set_pending(&db, &pending_op(NODE, 300))?;
    Ok(db)
}

fn values() -> Vec<Value> {
    vec![
        json!({"pair": [pause_id(), s1_id()], "operationId": s1_id(), "at": 100, "round": 0}),
        json!({"pair": [last_id(), s2_id()], "operationId": s2_id(), "at": 200, "round": 0}),
    ]
}

fn assert_unchanged(db: &Connection) -> Test {
    let input = values();
    assert_eq!(order_decisions(db, &input)?, input);
    Ok(())
}

#[test]
fn satisfied_conditions_swap_to_original_choice_order() -> Test {
    let db = valid_db()?;
    let input = values();
    let ordered = order_decisions(&db, &input)?;
    assert_eq!(ordered, vec![input[1].clone(), input[0].clone()]);
    assert_eq!(input, values());
    Ok(())
}

#[test]
fn fewer_than_two_values_untouched() -> Test {
    let db = valid_db()?;
    assert!(order_decisions(&db, &[])?.is_empty());
    let one = vec![values()[0].clone()];
    assert_eq!(order_decisions(&db, &one)?, one);
    Ok(())
}

#[test]
fn network_order_already_earlier_first_is_not_swapped_back() -> Test {
    let db = valid_db()?;
    let input = values();
    let ordered = vec![input[1].clone(), input[0].clone()];
    assert_eq!(order_decisions(&db, &ordered)?, ordered);
    Ok(())
}

#[test]
fn missing_pending_enrollment_keeps_network_order() -> Test {
    let db = valid_db()?;
    db.execute("DELETE FROM settings", [])?;
    assert_unchanged(&db)
}

#[test]
fn invalid_pending_enrollment_pairs_are_ignored() -> Test {
    let db = valid_db()?;
    let mut op = pending_op(NODE, 300);
    op["details"] = json!({
        "action": "queue",
        "operation": "enroll-review",
        "reset": true,
        "todoShift": {"previous": null, "next": null},
        "decisionPairs": [[last_id(), s2_id()], [pause_id(), s1_id()]]
    });
    set_pending(&db, &op)?;
    assert_unchanged(&db)
}

#[test]
fn undone_original_row_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET undone_at=250 WHERE event_id=?1",
        params![last_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn wrong_session_or_kind_row_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET session_id='other-session' WHERE event_id=?1",
        params![s1_id()],
    )?;
    assert_unchanged(&db)?;
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET kind='clear' WHERE event_id=?1",
        params![s2_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn missing_original_row_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "DELETE FROM hist.study_operations WHERE event_id=?1",
        params![s1_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn other_node_row_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET node_id='card-2' WHERE event_id=?1",
        params![pause_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn pause_not_before_last_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET reviewed_at=200 WHERE event_id IN (?1,?2)",
        params![pause_id(), s1_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn last_not_before_enrollment_op_invalidates_order() -> Test {
    let db = valid_db()?;
    set_pending(&db, &pending_op(NODE, 200))?;
    assert_unchanged(&db)
}

#[test]
fn mismatched_before_state_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET before_state='{\"changed\":true}' WHERE event_id=?1",
        params![last_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn wrong_original_operations_invalidate_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET after_state=?1 WHERE event_id=?2",
        params![
            envelope(
                "{}",
                json!({"action":"queue","operation":"enroll-review","enrollmentId": last_id()})
            ),
            pause_id()
        ],
    )?;
    assert_unchanged(&db)?;
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET after_state=?1 WHERE event_id=?2",
        params![
            envelope("{}", json!({"action":"queue","operation":"pause-todo"})),
            last_id()
        ],
    )?;
    assert_unchanged(&db)
}

#[test]
fn snapshot_time_or_action_mismatch_invalidates_order() -> Test {
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET reviewed_at=150 WHERE event_id=?1",
        params![s2_id()],
    )?;
    assert_unchanged(&db)?;
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET after_state=?1 WHERE event_id=?2",
        params![
            envelope("{}", json!({"action":"queue","operation":"schedule"})),
            s1_id()
        ],
    )?;
    assert_unchanged(&db)?;
    let db = valid_db()?;
    db.execute(
        "UPDATE hist.study_operations SET after_state='not-json' WHERE event_id=?1",
        params![s1_id()],
    )?;
    assert_unchanged(&db)
}

#[test]
fn later_operation_must_be_snapshot_of_later_pair() -> Test {
    let db = valid_db()?;
    let mut input = values();
    input[1]["operationId"] = json!(last_id());
    assert_eq!(order_decisions(&db, &input)?, input);
    let mut input = values();
    input[1]["operationId"] = json!(s1_id());
    assert_eq!(order_decisions(&db, &input)?, input);
    Ok(())
}

#[test]
fn pending_enrollment_without_matching_values_is_ignored() -> Test {
    let db = valid_db()?;
    let input = vec![
        json!({"pair": ["schedule:cccc-1111", "schedule:dddd-1111"], "operationId": "schedule:dddd-1111"}),
        json!({"pair": ["schedule:eeee-1111", "schedule:ffff-1111"], "operationId": "schedule:ffff-1111"}),
    ];
    assert_eq!(order_decisions(&db, &input)?, input);
    Ok(())
}
