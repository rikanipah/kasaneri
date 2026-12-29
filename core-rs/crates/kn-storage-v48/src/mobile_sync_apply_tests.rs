use super::*;
use crate::connection::{format_iso_utc, LibraryConn};
use crate::legacy_import::migrate_legacy_snapshot_json;
use crate::mobile;
use kn_kernel::KnResult;
use rusqlite::OptionalExtension;
use std::path::PathBuf;

pub(super) type Test = Result<(), Box<dyn std::error::Error>>;

pub(super) const VER: &str = "ts-fsrs/6.0.0:FSRS-6";
pub(super) const REVIEW_NODE: &str = "card-review-1";
pub(super) const READING_NODE: &str = "card-reading-1";

pub(super) fn fixture() -> Result<(LibraryConn, PathBuf), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("kn-sync-apply-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir)?;
    let lib = LibraryConn::open(&dir.join("library"), true)?;
    migrate_legacy_snapshot_json(
        &lib.conn,
        &json!({"cards":[
            {"id":REVIEW_NODE,"kind":"cloze","content":"问题","answer":"答案","readingDueAt":1000},
            {"id":READING_NODE,"kind":"material","content":"正文","readingDueAt":1000,"readingLastAt":0}
        ]})
        .to_string(),
    )?;
    lib.conn.execute(
        "UPDATE review_cards SET state='{\"state\":0,\"dueAt\":\"2023-01-01T00:00:00.000Z\",\"lastReviewAt\":null}',due_at=1000,stage=0,algorithm_version=?1 WHERE node_id=?2",
        rusqlite::params![VER, REVIEW_NODE],
    )?;
    lib.conn.execute(
        "UPDATE reading_state SET last_read_at=NULL,due_at=1000,interval_ms=0,reps=0,reading_position=0 WHERE node_id=?1",
        [READING_NODE],
    )?;
    Ok((lib, dir))
}

pub(super) fn cleanup(lib: LibraryConn, dir: &PathBuf) -> Test {
    drop(lib);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

pub(super) fn review_op(
    id: &str,
    node: &str,
    at: i64,
    prev_last: Option<i64>,
    after_last: i64,
) -> Value {
    let before = json!({"state":0,"lastReviewAt": prev_last.map(format_iso_utc)});
    let after = json!({
        "state":2,"dueAt":format_iso_utc(after_last + 86_400_000),
        "lastReviewAt":format_iso_utc(after_last),"learningStep":0
    });
    json!({
        "id":id,"kind":"fsrs","nodeId":node,"reviewedAt":at,"rating":3,"action":null,
        "algorithmVersion":VER,"beforeState":before.to_string(),"afterState":after.to_string(),
        "details":"{}","undoneAt":null
    })
}

pub(super) fn reading_op(id: &str, node: &str, at: i64, position: Option<i64>) -> Value {
    let after = json!({
        "due_at":at + 86_400_000,"interval_ms":86_400_000,"reps":1,"last_read_at":at,"enabled":1,
        "reading_position":position
    });
    json!({
        "id":id,"kind":"reading","nodeId":node,"reviewedAt":at,"rating":null,"action":"read",
        "algorithmVersion":null,"beforeState":"{\"last_read_at\":0}","afterState":after.to_string(),
        "details":"{}","undoneAt":null
    })
}

pub(super) fn apply(db: &mut rusqlite::Connection, ops: Value, extra: Value) -> KnResult<Value> {
    let mut args = json!({"ops": ops});
    if let (Some(target), Some(source)) = (args.as_object_mut(), extra.as_object()) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    mobile::call(db, "mobileSyncApplyOps", args)
}

pub(super) fn count(db: &rusqlite::Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |r| r.get(0)).unwrap_or(0)
}

#[test]
fn applies_review_and_reading_without_touching_index_or_cursor() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 60_000;
    let index_before: Option<String> = lib
        .conn
        .query_row(
            "SELECT value FROM settings WHERE key='syncOpIndexId'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let review = review_op("review-event-001", REVIEW_NODE, base, None, base);
    let reading = reading_op("reading-event-01", READING_NODE, base + 1000, Some(42));
    let result = apply(
        &mut lib.conn,
        json!([review.clone(), reading.clone()]),
        json!({}),
    )?;
    assert_eq!(
        result,
        json!({"applied":2,"skipped":0,"deferred":0,"conflicts":[]})
    );
    let (state, stage, due, algo, ver, step): (String, i64, i64, i64, String, i64) = lib
        .conn
        .query_row(
            "SELECT state,stage,due_at,day_learning,algorithm_version,learning_step FROM review_cards WHERE node_id=?1",
            [REVIEW_NODE],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )?;
    assert_eq!(state, review["afterState"].as_str().unwrap_or(""));
    assert_eq!(
        (stage, due, algo, ver.as_str(), step),
        (2, base + 86_400_000, 0, VER, 0)
    );
    let (due, ivl, reps, last, pos, rev): (i64, i64, i64, Option<i64>, i64, i64) = lib.conn.query_row(
        "SELECT due_at,interval_ms,reps,last_read_at,reading_position,revision FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;
    assert_eq!(
        (due, ivl, reps, last, pos),
        (
            base + 1000 + 86_400_000,
            86_400_000,
            1,
            Some(base + 1000),
            42
        )
    );
    assert!(rev >= 1);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.review_log"), 1);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.reading_log"), 1);
    let stream: Vec<(String, String)> = lib
        .conn
        .prepare("SELECT kind,event_id FROM sync_op_stream ORDER BY seq")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    assert_eq!(
        stream,
        vec![
            ("review".to_owned(), "review-event-001".to_owned()),
            ("reading".to_owned(), "reading-event-01".to_owned())
        ]
    );
    let index_after: Option<String> = lib
        .conn
        .query_row(
            "SELECT value FROM settings WHERE key='syncOpIndexId'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    assert_eq!(index_after, index_before);
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM sync_op_peer_cursor"),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn repeated_application_is_idempotent() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 60_000;
    let ops = json!([
        review_op("review-event-001", REVIEW_NODE, base, None, base),
        reading_op("reading-event-01", READING_NODE, base + 1000, Some(7))
    ]);
    assert_eq!(apply(&mut lib.conn, ops.clone(), json!({}))?["applied"], 2);
    let again = apply(&mut lib.conn, ops.clone(), json!({}))?;
    assert_eq!(
        again,
        json!({"applied":0,"skipped":2,"deferred":0,"conflicts":[]})
    );
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.review_log"), 1);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.reading_log"), 1);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM sync_op_stream"), 2);
    let dup = review_op(
        "review-event-002",
        REVIEW_NODE,
        base + 5000,
        Some(base),
        base + 5000,
    );
    let same_batch = apply(&mut lib.conn, json!([dup.clone(), dup]), json!({}))?;
    assert_eq!(same_batch["applied"], 1);
    assert_eq!(same_batch["skipped"], 1);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.review_log"), 2);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM sync_op_stream"), 3);
    cleanup(lib, &dir)
}

#[test]
fn older_and_diverged_conflicts_are_recorded_and_persisted() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 120_000;
    let t1 = base;
    let mid = base + 10_000;
    let t2 = base + 20_000;
    let mid_iso = format_iso_utc(mid);
    lib.conn.execute(
        "UPDATE review_cards SET state=?1,stage=2 WHERE node_id=?2",
        rusqlite::params![
            json!({"state":2,"dueAt":mid_iso,"lastReviewAt":mid_iso,"learningStep":0}).to_string(),
            REVIEW_NODE
        ],
    )?;
    lib.conn.execute(
        "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
         VALUES('local-review-01',?1,?2,3,?3,'{\"state\":0}','{\"state\":2}','{}')",
        rusqlite::params![REVIEW_NODE, mid, VER],
    )?;
    let op1 = review_op("review-event-011", REVIEW_NODE, t1, None, t1);
    let op2 = review_op("review-event-012", REVIEW_NODE, t2, Some(t1), t2);
    let result = apply(&mut lib.conn, json!([op1.clone(), op2.clone()]), json!({}))?;
    assert_eq!(result["applied"], 1);
    assert_eq!(result["skipped"], 0);
    let conflicts = result["conflicts"].as_array().ok_or("missing conflicts")?;
    assert_eq!(conflicts.len(), 2);
    assert_eq!(conflicts[0]["reason"], "older");
    assert_eq!(conflicts[0]["opId"], "review-event-011");
    assert_eq!(conflicts[0]["opAt"], t1);
    assert_eq!(conflicts[0]["localAt"], mid);
    assert_eq!(conflicts[0]["local"]["id"], "local-review-01");
    assert_eq!(conflicts[0]["localState"]["lastReviewAt"], mid_iso);
    assert_eq!(conflicts[0]["incoming"], op1);
    assert_eq!(conflicts[1]["reason"], "diverged");
    assert_eq!(conflicts[1]["opId"], "review-event-012");
    assert_eq!(conflicts[1]["localAt"], mid);
    let state: String = lib.conn.query_row(
        "SELECT state FROM review_cards WHERE node_id=?1",
        [REVIEW_NODE],
        |r| r.get(0),
    )?;
    assert_eq!(state, op2["afterState"].as_str().unwrap_or(""));
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key GLOB 'syncConflictRecord:*'"
        ),
        2
    );
    let raw: String = lib.conn.query_row(
        "SELECT value FROM settings WHERE key GLOB 'syncConflictRecord:*' LIMIT 1",
        [],
        |r| r.get(0),
    )?;
    let record: Value = serde_json::from_str(&raw)?;
    assert_eq!(record["archived"], json!(false));
    assert_eq!(record["peer"], json!(""));
    assert!(record["detail"]["reason"].as_str().is_some());
    cleanup(lib, &dir)
}

#[test]
fn reading_older_conflict_leaves_state_unchanged() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 60_000;
    let late = base + 30_000;
    lib.conn.execute(
        "UPDATE reading_state SET last_read_at=?1,reps=4,reading_position=9 WHERE node_id=?2",
        rusqlite::params![late, READING_NODE],
    )?;
    lib.conn.execute(
        "INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state)
         VALUES('local-reading-01',?1,?2,'read','{}','{}')",
        rusqlite::params![READING_NODE, late],
    )?;
    let op = reading_op("reading-event-11", READING_NODE, base, Some(1));
    let result = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(result["applied"], 0);
    assert_eq!(result["skipped"], 0);
    let conflicts = result["conflicts"].as_array().ok_or("missing conflicts")?;
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0]["reason"], "older");
    assert_eq!(conflicts[0]["localAt"], late);
    assert_eq!(conflicts[0]["local"]["id"], "local-reading-01");
    assert_eq!(conflicts[0]["localState"]["last_read_at"], late);
    let (last, reps, pos): (Option<i64>, i64, i64) = lib.conn.query_row(
        "SELECT last_read_at,reps,reading_position FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!((last, reps, pos), (Some(late), 4, 9));
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.reading_log"), 2);
    cleanup(lib, &dir)
}

#[test]
fn stream_page_replay_and_atomic_cursor() -> Test {
    let (mut lib, dir) = fixture()?;
    let db = &mut lib.conn;
    let at = crate::connection::now_millis() - 60000;
    let op = review_op("review-event-001", REVIEW_NODE, at, None, at);
    let page =
        |seq: i64, ops: Value| json!({"peerDeviceId":"peer","indexId":"idx","seq":seq,"ops":ops});
    let cursor = |db: &mut Connection| {
        mobile::call(
            db,
            "mobileSyncCursor",
            json!({"deviceId":"peer","indexId":"idx"}),
        )
    };
    db.execute_batch("CREATE TEMP TRIGGER fail_cursor BEFORE INSERT ON sync_op_peer_cursor BEGIN SELECT RAISE(ABORT, 'cursor'); END;")?;
    assert!(apply_page(db, &page(1, json!([op]))).is_err());
    assert_eq!(count(db, "SELECT count(*) FROM hist.review_log"), 0);
    assert_eq!(cursor(db)?["seq"], 0);
    db.execute_batch("DROP TRIGGER fail_cursor")?;
    assert_eq!(apply_page(db, &page(1, json!([op])))?["applied"], 1);
    assert_eq!(apply_page(db, &page(2, json!([op])))?["applied"], 0);
    assert_eq!(cursor(db)?["seq"], 2);
    let mut altered = op.clone();
    altered["rating"] = json!(1);
    assert!(apply_page(db, &page(3, json!([altered]))).is_err());
    assert_eq!(cursor(db)?["seq"], 2);
    assert_eq!(count(db, "SELECT count(*) FROM hist.review_log"), 1);
    let mut undo = op;
    undo["undoneAt"] = json!(at + 1000);
    assert_eq!(apply_page(db, &page(3, json!([undo])))?["applied"], 1);
    assert_eq!(cursor(db)?["seq"], 3);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM hist.review_log WHERE undone_at IS NOT NULL"
        ),
        1
    );
    let missing = reading_op("reading-missing-1", "missing-card", at, None);
    assert!(apply_page(db, &page(4, json!([missing]))).is_err());
    assert_eq!(cursor(db)?["seq"], 3);
    assert!(get_setting_json(db, "syncPendingOp:reading-missing-1")?.is_some());
    cleanup(lib, &dir)
}

#[test]
fn deferred_source_peer_survives_replay_conflict() -> Test {
    let (mut lib, dir) = fixture()?;
    let db = &mut lib.conn;
    let at = crate::connection::now_millis() - 60_000;
    db.execute_batch("CREATE TEMP TABLE saved_reading AS SELECT * FROM reading_state WHERE node_id='card-reading-1';
        DELETE FROM reading_state WHERE node_id='card-reading-1';")?;
    let op = reading_op("reading-peer-01", READING_NODE, at, None);
    let first = apply(db, json!([op.clone()]), json!({"peerDeviceId":"peer-a"}))?;
    assert_eq!(first["deferred"], 1);
    assert_eq!(
        get_setting_json(db, "syncPendingOp:reading-peer-01")?,
        Some(op.clone())
    );
    assert_eq!(
        get_setting_json(db, "syncPendingOpPeer:reading-peer-01")?,
        Some(json!("peer-a"))
    );
    // 待决已存在时保留首次来源，不借用当前入站对端。
    let second = apply(db, json!([op]), json!({"peerDeviceId":"peer-z"}))?;
    assert_eq!(second["deferred"], 1);
    assert_eq!(
        get_setting_json(db, "syncPendingOpPeer:reading-peer-01")?,
        Some(json!("peer-a"))
    );
    db.execute("UPDATE saved_reading SET last_read_at=?1", [at + 5000])?;
    db.execute("INSERT INTO reading_state SELECT * FROM saved_reading", [])?;
    let replay = mobile::call(db, "mobileSyncReplayPending", json!({}))?;
    assert_eq!(replay["applied"], 0);
    assert_eq!(replay["conflicts"], 1);
    let raw: String = db.query_row(
        "SELECT value FROM settings WHERE key GLOB 'syncConflictRecord:*'",
        [],
        |r| r.get(0),
    )?;
    let record: Value = serde_json::from_str(&raw)?;
    assert_eq!(record["peerDeviceId"], json!("peer-a"));
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM settings WHERE key LIKE 'syncPendingOp%'"
        ),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn retired_pending_source_is_cleaned() -> Test {
    let (mut lib, dir) = fixture()?;
    let db = &mut lib.conn;
    let at = crate::connection::now_millis() - 60_000;
    let ghost = review_op("review-ghost-021", "card-ghost-peer", at, None, at);
    let first = apply(db, json!([ghost]), json!({"peerDeviceId":"peer-a"}))?;
    assert_eq!(first["deferred"], 1);
    assert_eq!(
        get_setting_json(db, "syncPendingOpPeer:review-ghost-021")?,
        Some(json!("peer-a"))
    );
    db.execute_batch(
        "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,purged_at) VALUES('card-ghost-peer',1,NULL,'cloze','d',1);",
    )?;
    let replay = mobile::call(db, "mobileSyncReplayPending", json!({}))?;
    assert_eq!(replay["retired"], 1);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM settings WHERE key LIKE 'syncPendingOp%'"
        ),
        0
    );
    cleanup(lib, &dir)
}
