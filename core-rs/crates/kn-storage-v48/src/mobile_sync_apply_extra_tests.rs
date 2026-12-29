use super::tests::{
    apply, cleanup, count, fixture, reading_op, review_op, Test, READING_NODE, REVIEW_NODE, VER,
};
use super::*;

#[test]
fn future_events_follow_clock_tolerance() -> Test {
    let (mut lib, dir) = fixture()?;
    let now = crate::connection::now_millis();
    let future = review_op(
        "review-future-01",
        REVIEW_NODE,
        now + 600_000,
        None,
        now + 600_000,
    );
    let result = apply(&mut lib.conn, json!([future]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM hist.review_log"), 1);
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM sync_op_stream"), 1);
    let state: String = lib.conn.query_row(
        "SELECT state FROM review_cards WHERE node_id=?1",
        [REVIEW_NODE],
        |r| r.get(0),
    )?;
    assert!(state.contains("\"state\":0"));
    let tolerated = review_op(
        "review-future-02",
        REVIEW_NODE,
        now + 600_000,
        None,
        now + 600_000,
    );
    let ok = apply(
        &mut lib.conn,
        json!([tolerated]),
        json!({"clockToleranceMs": 1_000_000}),
    )?;
    assert_eq!(ok["applied"], 1);
    assert_eq!(ok["skipped"], 0);
    cleanup(lib, &dir)
}

#[test]
fn missing_card_defers_and_retries_after_card_ready() -> Test {
    let (mut lib, dir) = fixture()?;
    let now = crate::connection::now_millis();
    let ghost = review_op("review-ghost-01", "card-ghost-1", now, None, now);
    let first = apply(&mut lib.conn, json!([ghost.clone()]), json!({}))?;
    assert_eq!(
        first,
        json!({"applied":0,"skipped":0,"deferred":1,"conflicts":[]})
    );
    let pending: String = lib.conn.query_row(
        "SELECT value FROM settings WHERE key='syncPendingOp:review-ghost-01'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&pending)?, ghost);
    let folder: String = lib.conn.query_row(
        "SELECT id FROM nodes WHERE kind='folder' ORDER BY position LIMIT 1",
        [],
        |r| r.get(0),
    )?;
    lib.conn.execute(
        "INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,position,metadata,created_at,updated_at,folder_id,study_ready,push_ready)
         VALUES('card-ghost-1',?1,NULL,'cloze','g','','',0,'{}','2023-01-01T00:00:00.000Z','2023-01-01T00:00:00.000Z',?1,1,1)",
        [&folder],
    )?;
    lib.conn.execute(
        "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage)
         VALUES('card-ghost-1','fsrs',?1,'{\"state\":0,\"lastReviewAt\":null}',1000,1,0,1000,0)",
        [VER],
    )?;
    assert_eq!(
        crate::mobile::call(&mut lib.conn, "mobileSyncReplayPending", json!({}))?["applied"],
        1
    );
    assert_eq!(
        crate::mobile::call(&mut lib.conn, "mobileSyncReplayPending", json!({}))?["applied"],
        0
    );
    let second = apply(&mut lib.conn, json!([ghost]), json!({}))?;
    assert_eq!(
        second,
        json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key='syncPendingOp:review-ghost-01'"
        ),
        0
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.review_log WHERE event_id='review-ghost-01'"
        ),
        1
    );
    cleanup(lib, &dir)
}

#[test]
fn purged_node_discards_event_as_retired() -> Test {
    let (mut lib, dir) = fixture()?;
    let now = crate::connection::now_millis();
    lib.conn.execute(
        "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,purged_at) VALUES('card-dead-1',1,NULL,'cloze','d',1)",
        [],
    )?;
    let dead = review_op("review-dead-001", "card-dead-1", now, None, now);
    let result = apply(&mut lib.conn, json!([dead]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM sync_discarded_events WHERE event_id='review-dead-001'"
        ),
        1
    );
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM sync_op_stream WHERE kind='retired' AND event_id='review-dead-001'"),
        1
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key='syncPendingOp:review-dead-001'"
        ),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn undone_log_semantics_match_desktop() -> Test {
    let (mut lib, dir) = fixture()?;
    let now = crate::connection::now_millis();
    let fresh = review_op("review-undone-01", REVIEW_NODE, now, None, now);
    let mut with_undone = fresh.clone();
    with_undone["undoneAt"] = json!(now + 5);
    let result = apply(&mut lib.conn, json!([with_undone]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":0,"deferred":0,"conflicts":[]})
    );
    let (undone, state): (Option<i64>, String) = lib.conn.query_row(
        "SELECT r.undone_at,c.state FROM hist.review_log r JOIN review_cards c ON c.node_id=r.node_id WHERE r.event_id='review-undone-01'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(undone, Some(now + 5));
    assert!(state.contains("\"state\":0"));
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM sync_op_stream WHERE event_id='review-undone-01'"
        ),
        1
    );

    let applied = review_op(
        "review-undone-02",
        REVIEW_NODE,
        now + 1000,
        None,
        now + 1000,
    );
    assert_eq!(
        apply(&mut lib.conn, json!([applied.clone()]), json!({}))?["applied"],
        1
    );
    let seq_before: i64 = lib.conn.query_row(
        "SELECT seq FROM sync_op_stream WHERE event_id='review-undone-02'",
        [],
        |r| r.get(0),
    )?;
    let mut undone_op = applied.clone();
    undone_op["undoneAt"] = json!(now + 2000);
    let mark = apply(&mut lib.conn, json!([undone_op.clone()]), json!({}))?;
    assert_eq!(mark["applied"], 1);
    assert_eq!(mark["skipped"], 0);
    let (seq_after, undone_at): (i64, Option<i64>) = lib.conn.query_row(
        "SELECT s.seq,r.undone_at FROM sync_op_stream s JOIN hist.review_log r ON r.event_id=s.event_id WHERE r.event_id='review-undone-02'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert!(seq_after > seq_before);
    assert_eq!(undone_at, Some(now + 2000));
    let skipped = apply(&mut lib.conn, json!([undone_op]), json!({}))?;
    assert_eq!(
        skipped,
        json!({"applied":0,"skipped":1,"deferred":0,"conflicts":[]})
    );
    cleanup(lib, &dir)
}

#[test]
fn rejects_fsrs7_and_rolls_back_invalid_batches() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 60_000;
    let good = review_op("review-good-001", REVIEW_NODE, base, None, base);
    let mut fsrs7 = review_op(
        "review-fsrs7-01",
        REVIEW_NODE,
        base + 1000,
        Some(base),
        base + 1000,
    );
    fsrs7["algorithmVersion"] = json!("ts-fsrs/6.0.0:FSRS-7");
    let result = apply(&mut lib.conn, json!([good.clone(), fsrs7]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":1,"skipped":1,"deferred":0,"conflicts":[]})
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.review_log WHERE event_id='review-fsrs7-01'"
        ),
        0
    );
    let mut bad_id = review_op("short", REVIEW_NODE, base + 2000, None, base + 2000);
    bad_id["id"] = json!("bad id!");
    let invalid = apply(&mut lib.conn, json!([bad_id]), json!({}))?;
    assert_eq!(invalid["skipped"], 1);
    assert!(apply(&mut lib.conn, json!("not-array"), json!({})).is_err());
    let too_many: Vec<Value> = (0..5001)
        .map(|i| json!({"id":format!("review-event-{i:05}"),"kind":"fsrs","nodeId":REVIEW_NODE,"reviewedAt":base}))
        .collect();
    assert!(apply(&mut lib.conn, json!(too_many), json!({})).is_err());

    let (mut fresh_lib, fresh_dir) = fixture()?;
    let rollback_op = review_op("review-rb-0001", REVIEW_NODE, base, None, base);
    assert!(apply(&mut fresh_lib.conn, json!([rollback_op, 42]), json!({})).is_err());
    assert_eq!(
        count(&fresh_lib.conn, "SELECT count(*) FROM hist.review_log"),
        0
    );
    assert_eq!(
        count(&fresh_lib.conn, "SELECT count(*) FROM sync_op_stream"),
        0
    );
    let state: String = fresh_lib.conn.query_row(
        "SELECT state FROM review_cards WHERE node_id=?1",
        [REVIEW_NODE],
        |r| r.get(0),
    )?;
    assert!(state.contains("\"state\":0"));
    cleanup(fresh_lib, &fresh_dir)?;
    cleanup(lib, &dir)
}

#[test]
fn leech_effect_and_reading_projection_details() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 60_000;
    lib.conn.execute(
        "INSERT INTO reading_state(node_id,due_at,interval_ms,reps,enabled,revision,folder_id,eligible) VALUES(?1,0,0,0,1,0,NULL,1)",
        [REVIEW_NODE],
    )?;
    let pause_due = base + 123_456;
    let details = json!({"leechEffect":{
        "previous":{"tag":false,"reviewEnabled":1,"pushEnabled":1,"pushDueAt":0},
        "after":{"tag":true,"reviewEnabled":0,"pushEnabled":1,"pushDueAt":pause_due,
            "pushIntervalMs":0,"pushReps":0,"pushLastReadAt":null}
    }});
    let mut op = review_op("review-leech-01", REVIEW_NODE, base, None, base);
    op["details"] = json!(details.to_string());
    assert_eq!(apply(&mut lib.conn, json!([op]), json!({}))?["applied"], 1);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-review-1' AND tag='leech'"
        ),
        1
    );
    let (enabled, reading_due, last): (i64, i64, Option<i64>) = lib.conn.query_row(
        "SELECT c.enabled,s.due_at,s.last_read_at FROM review_cards c JOIN reading_state s ON s.node_id=c.node_id WHERE c.node_id=?1",
        [REVIEW_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!((enabled, reading_due, last), (0, pause_due, None));

    let reading = reading_op("reading-event-21", READING_NODE, base, None);
    assert_eq!(
        apply(&mut lib.conn, json!([reading]), json!({}))?["applied"],
        1
    );
    let position: i64 = lib.conn.query_row(
        "SELECT reading_position FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| r.get(0),
    )?;
    assert_eq!(position, 0);
    let mut broken = reading_op("reading-broken-1", READING_NODE, base + 1000, Some(2));
    broken["afterState"] = json!("{not json");
    let result = apply(&mut lib.conn, json!([broken]), json!({}))?;
    assert_eq!(result["skipped"], 1);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.reading_log WHERE event_id='reading-broken-1'"
        ),
        1
    );
    cleanup(lib, &dir)
}

#[test]
fn rating_resolved_and_cleared_replay_are_skipped() -> Test {
    let (mut lib, dir) = fixture()?;
    let base = crate::connection::now_millis() - 60_000;
    let op = review_op("review-resolved-1", REVIEW_NODE, base, None, base);
    lib.conn.execute(
        "INSERT INTO settings(key,value) VALUES('clearRatingResolved:review-resolved-1','{\"choice\":\"keep\"}')",
        [],
    )?;
    let result = apply(&mut lib.conn, json!([op.clone()]), json!({}))?;
    assert_eq!(result["skipped"], 1);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.review_log WHERE event_id='review-resolved-1'"
        ),
        0
    );
    assert_eq!(count(&lib.conn, "SELECT count(*) FROM syncOp_stream"), 0);

    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('clear:00000000-0000-0000-0000-000000000001','study-clear-v1',?1,'schedule',1,'{}','{}')",
        [REVIEW_NODE],
    )?;
    let staged = review_op(
        "review-cleared-1",
        REVIEW_NODE,
        base + 1000,
        None,
        base + 1000,
    );
    let result = apply(&mut lib.conn, json!([staged]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":0,"skipped":0,"deferred":1,"conflicts":[]})
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key='clearRatingPending:review-cleared-1'"
        ),
        1
    );
    let replay = review_op(
        "review-cleared-2",
        REVIEW_NODE,
        base + 2000,
        None,
        base + 2000,
    );
    lib.conn.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('review','review-cleared-2')",
        [],
    )?;
    let result = apply(&mut lib.conn, json!([replay]), json!({}))?;
    assert_eq!(result["skipped"], 1);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.review_log WHERE event_id='review-cleared-2'"
        ),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn pending_retirement_waits_for_content_and_rolls_back_on_failure() -> Test {
    let (mut lib, dir) = fixture()?;
    let db = &mut lib.conn;
    let at = crate::connection::now_millis() - 1000;
    let ghost = review_op("review-ghost-011", "missing-card", at, None, at);
    assert_eq!(apply(db, json!([ghost]), json!({}))?["deferred"], 1);
    assert_eq!(pending::replay(db)?["applied"], 0);
    db.execute_batch("INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,purged_at) VALUES('missing-card',1,NULL,'cloze','d',1);
        INSERT INTO sync_content_pending(node_id) VALUES('missing-card');")?;
    assert_eq!(pending::replay(db)?["retired"], 0);
    db.execute_batch("DELETE FROM sync_content_pending WHERE node_id='missing-card';
        CREATE TEMP TRIGGER reject_pending BEFORE DELETE ON settings WHEN OLD.key='syncPendingOp:review-ghost-011' BEGIN SELECT RAISE(ABORT,'fail'); END;")?;
    assert!(pending::replay(db).is_err());
    assert_eq!(count(db, "SELECT count(*) FROM sync_discarded_events"), 0);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM settings WHERE key='syncPendingOp:review-ghost-011'"
        ),
        1
    );
    db.execute_batch("DROP TRIGGER reject_pending")?;
    assert_eq!(pending::replay(db)?["retired"], 1);
    assert_eq!(pending::replay(db)?["retired"], 0);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM sync_discarded_events WHERE event_id='review-ghost-011'"
        ),
        1
    );
    let replay = apply_page(
        db,
        &json!({"peerDeviceId":"peer","indexId":"idx","seq":1,"ops":[ghost]}),
    )?;
    assert_eq!(replay["seq"], 1);
    assert_eq!(replay["applied"], 0);
    cleanup(lib, &dir)
}
