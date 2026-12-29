use super::schedule_tests::{
    base_schedule, priority_op, schedule_fixture, schedule_op, settings_snapshot, text,
};
use super::tests::{apply, cleanup, count, Test, READING_NODE, REVIEW_NODE, VER};
use crate::connection::format_iso_utc;
use rusqlite::Connection;
use serde_json::{json, Value};

#[test]
fn priority_history_set_undo_and_validation() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let history = uuid::Uuid::new_v4().to_string();
    let settings_before = settings_snapshot(&lib.conn)?;
    let reading_before: (i64, i64, Option<i64>, i64) = lib.conn.query_row(
        "SELECT due_at,reps,last_read_at,revision FROM reading_state WHERE node_id=?1",
        [REVIEW_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let card_before: (String, i64) = lib.conn.query_row(
        "SELECT state,revision FROM review_cards WHERE node_id=?1",
        [REVIEW_NODE],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let set = priority_op(REVIEW_NODE, at, &history, false);
    let result = apply(&mut lib.conn, json!([set.clone()]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":1,"skipped":0,"deferred":0,"conflicts":[]})
    );
    let (session, node, kind, reviewed, before, after_state, undone): (
        String,
        String,
        String,
        i64,
        String,
        String,
        Option<i64>,
    ) = lib.conn.query_row(
        "SELECT session_id,node_id,kind,reviewed_at,before_state,after_state,undone_at
         FROM hist.study_operations WHERE event_id=?1",
        [set["id"].as_str().unwrap_or("")],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        },
    )?;
    let details = text(&json!({"action":"priority","historyId":history}));
    let expected_after = format!(
        "{{\"schedule\":\"{{}}\",\"details\":{},\"historyId\":{},\"operation\":\"priority\"}}",
        text(&Value::String(details)),
        text(&Value::String(history.clone()))
    );
    assert_eq!(
        (
            session.as_str(),
            node.as_str(),
            kind.as_str(),
            reviewed,
            before.as_str(),
            undone
        ),
        ("sync-priority-v1", REVIEW_NODE, "schedule", at, "{}", None)
    );
    assert_eq!(after_state, expected_after);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM sync_op_stream WHERE kind='study' AND event_id='schedule:priority:set:000'"
        ),
        0
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM sync_op_stream WHERE kind='study'"
        ),
        1
    );
    assert_eq!(settings_snapshot(&lib.conn)?, settings_before);
    let reading_after: (i64, i64, Option<i64>, i64) = lib.conn.query_row(
        "SELECT due_at,reps,last_read_at,revision FROM reading_state WHERE node_id=?1",
        [REVIEW_NODE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let card_after: (String, i64) = lib.conn.query_row(
        "SELECT state,revision FROM review_cards WHERE node_id=?1",
        [REVIEW_NODE],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(reading_after, reading_before);
    assert_eq!(card_after, card_before);
    assert_eq!(apply(&mut lib.conn, json!([set]), json!({}))?["skipped"], 1);
    let undo_at = at + 1000;
    let undo = priority_op(REVIEW_NODE, undo_at, &history, true);
    let result = apply(&mut lib.conn, json!([undo.clone()]), json!({}))?;
    assert_eq!(result["applied"], 1);
    let undo_details = text(&json!({"action":"priorityUndo","historyId":history}));
    let expected_undo = format!(
        "{{\"schedule\":\"{{}}\",\"details\":{},\"compensation\":true}}",
        text(&Value::String(undo_details))
    );
    let (undo_after, original_undone): (String, Option<i64>) = lib.conn.query_row(
        "SELECT (SELECT after_state FROM hist.study_operations WHERE event_id=?1),
                (SELECT undone_at FROM hist.study_operations WHERE event_id=?2)",
        rusqlite::params![
            undo["id"].as_str().unwrap_or(""),
            set_id(&lib.conn, REVIEW_NODE)
        ],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(undo_after, expected_undo);
    assert_eq!(original_undone, Some(undo_at));
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        2
    );
    for broken in [
        {
            let mut op = priority_op(REVIEW_NODE, at + 2000, &history, false);
            op["details"] = json!("{\"action\":\"priority\",\"historyId\":\"other\"}");
            op
        },
        {
            let mut op = priority_op(REVIEW_NODE, at + 2000, &history, false);
            op["id"] = json!("schedule:priority:set:bad");
            op
        },
        {
            let mut op = priority_op(REVIEW_NODE, at + 2000, &history, false);
            op["rating"] = json!(3);
            op
        },
        { priority_op(REVIEW_NODE, at + 2000, "", false) },
        priority_op(REVIEW_NODE, at + 2000, &"x".repeat(129), false),
    ] {
        assert_eq!(
            apply(&mut lib.conn, json!([broken]), json!({}))?["skipped"],
            1
        );
    }
    cleanup(lib, &dir)
}

fn set_id(db: &Connection, node: &str) -> String {
    db.query_row(
        "SELECT event_id FROM hist.study_operations WHERE node_id=?1 AND session_id='sync-priority-v1'
         ORDER BY rowid ASC LIMIT 1",
        [node],
        |r| r.get(0),
    )
    .unwrap_or_default()
}

#[test]
fn tags_apply_tags_tags_burial_and_idempotence() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let mut after = before.clone();
    after["later"] = json!(true);
    let details = json!({"action":"tags","category":"operation","operation":"schedule"});
    let op = schedule_op(
        "schedule:tags-event-01",
        READING_NODE,
        at,
        &before,
        &after,
        details.clone(),
    );
    let result = apply(&mut lib.conn, json!([op.clone()]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":1,"skipped":0,"deferred":0,"conflicts":[]})
    );
    let after_state: String = lib.conn.query_row(
        "SELECT after_state FROM hist.study_operations WHERE event_id='schedule:tags-event-01'",
        [],
        |r| r.get(0),
    )?;
    let envelope = format!(
        "{{\"schedule\":{},\"details\":{}}}",
        text(&Value::String(text(&after))),
        text(&Value::String(text(&details)))
    );
    assert_eq!(after_state, envelope);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-reading-1' AND tag='later'"
        ),
        1
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM sync_op_stream WHERE kind='study'"
        ),
        1
    );
    assert_eq!(apply(&mut lib.conn, json!([op]), json!({}))?["skipped"], 1);
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        1
    );
    lib.conn.execute(
        "UPDATE reading_state SET due_at=7777 WHERE node_id=?1",
        [READING_NODE],
    )?;
    let mut hold_after = before.clone();
    hold_after["hold"] = json!(true);
    let hold_op = schedule_op(
        "schedule:tags-event-02",
        READING_NODE,
        at + 1000,
        &before,
        &hold_after,
        details.clone(),
    );
    assert_eq!(
        apply(&mut lib.conn, json!([hold_op]), json!({}))?["applied"],
        1
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-reading-1' AND tag='hold'"
        ),
        1
    );
    let mut buried_after = base_schedule(REVIEW_NODE);
    buried_after["buried"] = json!(true);
    buried_after["buriedUntil"] = json!(at + 86_400_000);
    let buried_op = schedule_op(
        "schedule:tags-event-03",
        REVIEW_NODE,
        at,
        &base_schedule(REVIEW_NODE),
        &buried_after,
        details.clone(),
    );
    let result = apply(&mut lib.conn, json!([buried_op]), json!({}))?;
    assert_eq!(result["applied"], 1);
    let (tag, until, reading_rev, card_until, card_rev): (i64, i64, i64, i64, i64) =
        lib.conn.query_row(
            "SELECT (SELECT count(*) FROM node_tags WHERE node_id=?1 AND tag='buried'),
                    s.buried_until,s.revision,c.buried_until,c.revision
             FROM reading_state s JOIN review_cards c ON c.node_id=s.node_id WHERE s.node_id=?1",
            [REVIEW_NODE],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
    assert_eq!(
        (tag, until, card_until),
        (1, at + 86_400_000, at + 86_400_000)
    );
    assert_eq!((reading_rev, card_rev), (1, 1));
    let mut bad_after = base_schedule(READING_NODE);
    bad_after["buried"] = json!(true);
    bad_after["buriedUntil"] = json!(at);
    let bad_op = schedule_op(
        "schedule:tags-event-04",
        READING_NODE,
        at,
        &base_schedule(READING_NODE),
        &bad_after,
        details,
    );
    let before_bad = (
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        count(&lib.conn, "SELECT count(*) FROM sync_op_stream"),
    );
    assert_eq!(
        apply(&mut lib.conn, json!([bad_op]), json!({}))?["skipped"],
        1
    );
    assert_eq!(
        before_bad,
        (
            count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
            count(&lib.conn, "SELECT count(*) FROM sync_op_stream")
        )
    );
    cleanup(lib, &dir)
}

#[test]
fn queue_writes_schedule_and_is_idempotent() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(REVIEW_NODE);
    let state2 = text(&json!({
        "state":2,"dueAt":format_iso_utc(6000),
        "lastReviewAt":format_iso_utc(at),"learningStep":2
    }));
    let after = json!({
        "reading":{"enabled":1,"due_at":5000,"interval_ms":60000,"reps":1,"last_read_at":at},
        "review":{"enabled":1,"due_at":6000,"stage":2,"state":state2,
            "algorithm_version":VER,"day_learning":0},
        "leech":true,"later":true,"hold":true,"buried":false
    });
    let details = json!({"action":"queue","category":"operation","operation":"schedule"});
    let op = schedule_op(
        "schedule:queue-event-01",
        REVIEW_NODE,
        at,
        &before,
        &after,
        details,
    );
    let result = apply(&mut lib.conn, json!([op.clone()]), json!({}))?;
    assert_eq!(
        result,
        json!({"applied":1,"skipped":0,"deferred":0,"conflicts":[]})
    );
    type ScheduleRow = (
        i64,
        i64,
        i64,
        Option<i64>,
        i64,
        i64,
        i64,
        i64,
        String,
        String,
        i64,
        i64,
        i64,
        i64,
        i64,
    );
    let schedule_row: ScheduleRow = lib.conn.query_row(
        "SELECT s.due_at,s.interval_ms,s.reps,s.last_read_at,s.enabled,s.revision,
                    c.due_at,c.stage,c.state,c.algorithm_version,c.enabled,c.learning_step,
                    c.day_learning,c.revision,c.updated_at
             FROM reading_state s JOIN review_cards c ON c.node_id=s.node_id WHERE s.node_id=?1",
        [REVIEW_NODE],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
                r.get(13)?,
                r.get(14)?,
            ))
        },
    )?;
    let (
        r_due,
        r_ivl,
        r_reps,
        r_last,
        r_enabled,
        r_rev,
        c_due,
        c_stage,
        c_state,
        c_algo,
        c_enabled,
        c_step,
        c_day,
        c_rev,
        c_updated,
    ) = schedule_row;
    assert_eq!(
        (r_due, r_ivl, r_reps, r_last, r_enabled, r_rev),
        (5000, 60000, 1, Some(at), 1, 1)
    );
    assert_eq!(
        (
            c_due,
            c_stage,
            c_state.as_str(),
            c_algo.as_str(),
            c_enabled,
            c_step,
            c_day,
            c_rev
        ),
        (6000, 2, state2.as_str(), VER, 1, 2, 0, 1)
    );
    assert!(c_updated > 0);
    for tag in ["leech", "later", "hold"] {
        assert_eq!(
            count(
                &lib.conn,
                &format!(
                    "SELECT count(*) FROM node_tags WHERE node_id='card-review-1' AND tag='{tag}'"
                )
            ),
            1
        );
    }
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-review-1' AND tag='buried'"
        ),
        0
    );
    let again = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(again["skipped"], 1);
    assert_eq!(again["applied"], 0);
    let rev: i64 = lib.conn.query_row(
        "SELECT revision FROM review_cards WHERE node_id=?1",
        [REVIEW_NODE],
        |r| r.get(0),
    )?;
    assert_eq!(rev, 1);
    cleanup(lib, &dir)
}
