use super::*;
use rusqlite::params;
use serde_json::json;

type TestResult = Result<(), Box<dyn std::error::Error>>;
fn fixture() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("ATTACH DATABASE ':memory:' AS hist")?;
    db.execute_batch(include_str!("sql/schema_v48_hist.sql"))?;
    Ok(db)
}
fn memory(reps: i64, at: i64) -> Value {
    json!({"reps":reps,"state":2,"lastReviewAt":at,"stability":3.5,"difficulty":5})
}
fn native(
    db: &Connection,
    event: &str,
    id: &str,
    prior: &Value,
    next: &Value,
) -> rusqlite::Result<usize> {
    db.execute("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
    VALUES(?1,?2,2000,3,?3,?4,?5)", params![event,id,FSRS6,prior.to_string(),next.to_string()])
}

#[test]
fn same_millisecond_uses_rowid_skips_undo_and_stops_at_reset() -> TestResult {
    let db = fixture()?;
    let start = json!({"state":0,"reps":0});
    let first = memory(1, 2000);
    let last = memory(2, 2000);
    native(&db, "old", "ok", &start, &last)?;
    native(&db, "z", "ok", &start, &first)?;
    native(&db, "a", "ok", &first, &last)?;
    native(&db, "undone", "ok", &start, &first)?;
    db.execute(
        "UPDATE hist.review_log SET undone_at=3000 WHERE event_id='undone'",
        [],
    )?;
    native(&db, "gap", "gap", &first, &last)?;
    native(&db, "bad", "bad", &start, &last)?;
    let mut current = last.clone();
    current["lastReviewAt"] = json!("1970-01-01T00:00:02Z");
    current["dueAt"] = json!(9000);
    let cards = [
        ("ok".to_owned(), current),
        ("gap".to_owned(), last.clone()),
        ("bad".to_owned(), last),
    ];
    assert_eq!(verified(&db, &cards)?, HashSet::from(["ok".to_owned()]));
    Ok(())
}

#[test]
fn rejects_mismatched_memory_invalid_time_and_unknown_algorithm() -> TestResult {
    let db = fixture()?;
    let last = memory(1, 2000);
    native(&db, "x", "x", &json!({"state":0,"reps":0}), &last)?;
    for (key, value) in [
        ("lastReviewAt", json!(2000.5)),
        ("lastReviewAt", json!("2000")),
        ("stability", json!(3)),
        ("difficulty", json!(6)),
        ("state", json!(1)),
        ("reps", json!(1.5)),
    ] {
        let mut card = last.clone();
        card[key] = value;
        assert!(verified(&db, &[("x".into(), card)])?.is_empty(), "{key}");
    }
    db.execute("UPDATE hist.review_log SET algorithm_version='unknown'", [])?;
    assert!(verified(&db, &[("x".into(), last)])?.is_empty());
    Ok(())
}

#[test]
fn native_to_anki_requires_continuous_original_receipts() -> TestResult {
    let db = fixture()?;
    let imported_state = memory(2, 1000);
    let current = memory(3, 2000);
    native(&db, "local", "c", &imported_state, &current)?;
    let cards = [("c".into(), current), ("other".into(), memory(1, 1000))];
    for at in [1234, 900] {
        let raw = json!({"cid":7,"id":at,"ease":3,"type":3,"factor":2500,"ivl":5,"lastIvl":2});
        let details = json!({"sourceKey":"src","anki":raw});
        db.execute("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
        VALUES(?1,'c',?2,3,'anki:historical','null','null',?3)",params![at.to_string(),at,details.to_string()])?;
        assert!(verified(&db, &cards)?.is_empty());
        db.execute(
            "INSERT INTO hist.anki_review_log(source_key,review_id,card_id,node_id,reviewed_at,raw)
        VALUES('src',?1,'7','c',?2,?3)",
            params![at.to_string(), at, raw.to_string()],
        )?;
    }
    assert_eq!(verified(&db, &cards)?, HashSet::from(["c".to_owned()]));
    for change in [
        "UPDATE hist.anki_review_log SET raw=json_set(raw,'$.ivl',6)",
        "UPDATE hist.review_log SET details=json_set(details,'$.shortTermRepeat',1) WHERE reviewed_at=900",
        "UPDATE hist.review_log SET details='{' WHERE reviewed_at=900",
        "UPDATE hist.review_log SET details=json_set(details,'$.sourceKey','other') WHERE reviewed_at=900; UPDATE hist.anki_review_log SET source_key='other' WHERE reviewed_at=900",
        "UPDATE hist.anki_review_log SET raw=json_set(raw,'$.factor',0) WHERE reviewed_at=900; UPDATE hist.review_log SET details=json_set(details,'$.anki.factor',0) WHERE reviewed_at=900",
    ]{
        db.execute_batch("SAVEPOINT mutation")?;
        db.execute_batch(change)?;
        assert!(verified(&db,&cards)?.is_empty(),"{change}");
        db.execute_batch("ROLLBACK TO mutation; RELEASE mutation")?;
    }
    Ok(())
}
