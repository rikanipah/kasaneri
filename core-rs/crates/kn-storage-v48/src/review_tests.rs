//! 复习队列和事务的隔离回归。
use crate::{connection::LibraryConn, legacy_import::migrate_legacy_snapshot_json, mobile::call};
use serde_json::{json, Value};
type Result = std::result::Result<(), Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
fn context() -> Value {
    json!({"now":NOW,"tz":"Asia/Shanghai","settings":{"dayStartHour":4,"directoryDispersion":false},
 "profiles":{"review-deck:default":{},"child":{"parentId":"review-deck:default"}}})
}
fn card(id: &str, stage: i64) -> Value {
    json!({"id":id,"kind":"cloze","stage":stage,"dueAt":NOW-1,"deckId":"child",
 "state":{"state":stage,"lastReviewAt":NOW-864000000,"finalIntervalDays":10,"scheduledDays":10,"stability":8,"dueAt":NOW-1}})
}
fn row(id: &str, event: &str) -> Value {
    json!({"id":id,"reviewedAt":NOW,"rating":1,"nodeRevision":1,"reviewRevision":0,"nextStage":3,
 "nextDueAt":NOW+600000,"algorithmVersion":"fsrs6","afterState":"{\"state\":3,\"reps\":2}",
 "details":"{}","eventId":event})
}
fn library(
    cards: Vec<Value>,
) -> std::result::Result<(LibraryConn, std::path::PathBuf), Box<dyn std::error::Error>> {
    let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let lib = LibraryConn::open(&path, true)?;
    migrate_legacy_snapshot_json(&lib.conn,&json!({"decks":[{"id":"child","parentId":"review-deck:default","title":"子"}],"cards":cards}).to_string())?;
    Ok((lib, path))
}
#[test]
fn quota_precedence_and_lock() -> Result {
    let (mut lib, path) = library(vec![
        card("a", 0),
        card("b", 0),
        card("d", 2),
        card("p", 2),
        card("u", 1),
    ])?;
    let db = &mut lib.conn;
    db.execute("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode) VALUES('d','p','require')",[])?;
    let mut q = context();
    q["deckId"] = json!("review-deck:default");
    q["profiles"]["review-deck:default"]["newPerDay"] = json!(1);
    let head = call(db, "mobileReviewQueue", q.clone())?;
    assert_eq!(head["items"][0]["id"], "u");
    assert_eq!(head["counts"], json!({"new":1,"review":2,"learning":1}));
    db.execute(
        "UPDATE review_cards SET due_at=?1 WHERE node_id='u'",
        [NOW + 50000],
    )?;
    q["settings"]["reviewPerDay"] = json!(1);
    q["settings"]["newReviewOrder"] = json!("reviewFirst");
    let limited = call(db, "mobileReviewQueue", q.clone())?;
    assert_eq!(limited["items"][0]["id"], "d");
    assert_eq!(limited["counts"]["new"], 0);
    q["settings"]["newCardsIgnoreReviewLimit"] = json!(true);
    assert_eq!(
        call(db, "mobileReviewQueue", q.clone())?["counts"]["new"],
        1
    );
    db.execute(
        "UPDATE review_cards SET buried_until=?1 WHERE node_id='d'",
        [NOW + 10],
    )?;
    assert_eq!(
        call(db, "mobileReviewQueue", q.clone())?["counts"]["review"],
        0
    );
    q["settings"]["newPerDay"] = json!(0);
    assert_eq!(call(db, "mobileReviewQueue", q)?["items"][0]["id"], "u");
    drop(lib);
    std::fs::remove_dir_all(path)?;
    Ok(())
}
#[test]
fn batch_failure_and_undo_are_atomic() -> Result {
    let (mut lib, path) = library(vec![card("d", 2), card("p", 2)])?;
    let db = &mut lib.conn;
    db.execute("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode) VALUES('d','p','require')",[])?;
    let selected = call(db, "mobileReviewSelected", json!({"id":"p","ids":["d"]}))?;
    assert!(selected["d"].get("content").is_none());
    assert_eq!(selected["d"]["stage"], 2);
    assert!(call(
        db,
        "mobileReviewSelected",
        json!({"id":"p","ids":["d","d"]})
    )
    .is_err());
    let mut a = context();
    a["batch"] = json!([row("p", "parent"), row("d", "child")]);
    a["batch"][1]["reviewRevision"] = json!(5);
    assert!(call(db, "mobileReviewGrade", a.clone()).is_err());
    let count = |db: &rusqlite::Connection| {
        db.query_row(
            "SELECT count(*) FROM hist.review_log WHERE undone_at IS NULL",
            [],
            |r| r.get::<_, i64>(0),
        )
    };
    assert_eq!(count(db)?, 0);
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM sync_op_stream WHERE event_id='parent'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    a["batch"][1]["reviewRevision"] = json!(0);
    call(db, "mobileReviewGrade", a)?;
    assert_eq!(count(db)?, 2);
    assert_eq!(
        call(db, "mobileCardHistory", json!({"id":"d"}))?["rows"][0]["groupId"],
        "parent"
    );
    db.execute("UPDATE review_cards SET due_at=1 WHERE node_id='d'", [])?;
    let u = json!({"eventId":"parent"});
    assert!(call(db, "mobileReviewUndo", u.clone()).is_err());
    assert_eq!(count(db)?, 2);
    db.execute(
        "UPDATE review_cards SET due_at=?1 WHERE node_id='d'",
        [NOW + 600000],
    )?;
    call(db, "mobileReviewUndo", u.clone())?;
    assert_eq!(count(db)?, 0);
    assert!(call(db, "mobileReviewUndo", u).is_err());
    drop(lib);
    std::fs::remove_dir_all(path)?;
    Ok(())
}
#[test]
fn leech_and_direct_parent_restore() -> Result {
    let (mut lib, path) = library(vec![card("d", 2), card("p", 2), card("g", 2)])?;
    let db = &mut lib.conn;
    db.execute("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode) VALUES('d','p','require'),('p','g','require')",[])?;
    let mut a = context();
    a["batch"] = json!([row("d", "again")]);
    a["batch"][0]["leechApply"] = json!({"addLeechTag":true,"suspendToTodo":true,"pauseDueAt":NOW,"pauseOrigin":{"paused":true}});
    call(db, "mobileReviewGrade", a)?;
    let detail =
        |db: &mut rusqlite::Connection, id: &str| call(db, "mobileCardGet", json!({"id":id}));
    assert_eq!(detail(db, "d")?["readingEnabled"], 1);
    assert_eq!(detail(db, "d")?["reviewEnabled"], 0);
    assert!(detail(db, "p")?["reviewBuriedUntil"]
        .as_i64()
        .is_some_and(|v| v > NOW));
    assert_eq!(detail(db, "g")?["reviewBuriedUntil"], 0);
    call(db, "mobileReviewUndo", json!({"eventId":"again"}))?;
    assert_eq!(detail(db, "p")?["reviewBuriedUntil"], 0);
    assert_eq!(detail(db, "d")?["reviewEnabled"], 1);
    assert_eq!(detail(db, "d")?["tags"], json!([]));
    drop(lib);
    std::fs::remove_dir_all(path)?;
    Ok(())
}
