use super::*;
use rusqlite::TransactionBehavior;

type Test = Result<(), Box<dyn std::error::Error>>;
const DUE: i64 = 86_400_000;

fn fixture() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "ATTACH ':memory:' AS hist;
         CREATE TABLE nodes(id PRIMARY KEY,kind,deleted_at);
         INSERT INTO nodes VALUES('c','cloze',NULL);
         CREATE TABLE node_tags(node_id,tag);
         INSERT INTO node_tags VALUES('c','buried');
         CREATE TABLE reading_state(node_id,enabled,due_at,interval_ms,reps,last_read_at,buried_until);
         INSERT INTO reading_state VALUES('c',0,123,0,1,NULL,456);
         CREATE TABLE review_cards(node_id PRIMARY KEY,review_deck_id,enabled,due_at,stage,state,
             algorithm_version,day_learning,revision,updated_at);
         INSERT INTO review_cards VALUES('c','d',1,100,2,'{}','FSRS-6',0,7,1);
         CREATE TABLE hist.study_operations(event_id PRIMARY KEY,session_id,node_id,kind,
             reviewed_at,before_state,after_state);
         INSERT INTO hist.study_operations VALUES('clear-c','study-clear-v1','c','clear',1,NULL,NULL);
         CREATE TABLE sync_op_stream(kind,event_id UNIQUE);",
    )?;
    Ok(db)
}

fn state() -> Value {
    json!({"dueAt":"1970-01-02T00:00:00.000Z","stability":3.5})
}

#[test]
fn stores_desktop_compensation_and_sync_cursor() -> Test {
    let mut db = fixture()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let before = schedule(&tx, "c")?;
    apply(&tx, "c", "d", DUE, &state(), 42)?;
    tx.commit()?;
    let (event, old, receipt): (String, String, String) = db.query_row(
        "SELECT h.event_id,before_state,after_state FROM hist.study_operations h
         JOIN sync_op_stream s USING(event_id) WHERE s.kind='study' AND h.kind='schedule'
         AND h.session_id='sync-schedule-v1' AND h.node_id='c' AND h.reviewed_at=42",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert!(event.starts_with("schedule:"));
    assert_eq!(serde_json::from_str::<Value>(&old)?, before);
    let envelope: Value = serde_json::from_str(&receipt)?;
    assert_eq!(envelope["localClear"], "clear-c");
    assert_eq!(envelope["compensation"], true);
    let details: Value = serde_json::from_value::<String>(envelope["details"].clone())?.parse()?;
    assert_eq!(
        details,
        json!({"action":"undo","category":"operation","operation":"schedule",
        "target":{"id":"reschedule-c-42","kind":"fsrs","at":42}})
    );
    let after = schedule(&db, "c")?;
    assert_eq!(envelope["schedule"], after.to_string());
    assert_eq!(after["buriedUntil"], 456);
    assert_eq!(after["review"]["state"], state().to_string());
    let row: (i64, i64, i64) = db.query_row(
        "SELECT due_at,revision,updated_at FROM review_cards",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(row, (DUE, 8, 42));
    Ok(())
}

#[test]
fn rejects_stale_cards_and_inconsistent_due() -> Test {
    let mut db = fixture()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    assert!(apply(&tx, "c", "other", DUE, &state(), 42).is_err());
    assert!(apply(&tx, "c", "d", DUE + 1, &state(), 42).is_err());
    for change in [
        "UPDATE review_cards SET stage=1",
        "UPDATE review_cards SET stage=2,enabled=0",
        "UPDATE review_cards SET enabled=1; UPDATE nodes SET deleted_at=1",
        "DELETE FROM review_cards",
    ] {
        tx.execute_batch(change)?;
        assert!(apply(&tx, "c", "d", DUE, &state(), 42).is_err());
    }
    assert_eq!(
        tx.query_row("SELECT count(*) FROM sync_op_stream", [], |r| r
            .get::<_, i64>(0))?,
        0
    );
    Ok(())
}

#[test]
fn ignored_writes_fail_and_caller_can_roll_back() -> Test {
    for action in [
        "UPDATE ON review_cards",
        "INSERT ON hist.study_operations",
        "INSERT ON sync_op_stream",
    ] {
        let mut db = fixture()?;
        db.execute_batch(&format!(
            "CREATE TEMP TRIGGER ignore_write BEFORE {action} BEGIN SELECT RAISE(IGNORE); END;"
        ))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert!(apply(&tx, "c", "d", DUE, &state(), 42).is_err());
        tx.rollback()?;
        let counts: (i64,i64,i64) = db.query_row("SELECT revision,(SELECT count(*) FROM hist.study_operations),(SELECT count(*) FROM sync_op_stream) FROM review_cards",[],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        assert_eq!(counts, (7, 1, 0));
    }
    Ok(())
}
