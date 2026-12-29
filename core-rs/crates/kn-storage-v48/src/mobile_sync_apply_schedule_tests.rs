use super::tests::{apply, cleanup, count, fixture, Test, READING_NODE, REVIEW_NODE, VER};
use crate::connection::LibraryConn;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::PathBuf;

const STATE0: &str = "{\"state\":0,\"dueAt\":\"2023-01-01T00:00:00.000Z\",\"lastReviewAt\":null}";

pub(super) fn text(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

pub(super) fn schedule_fixture() -> Result<(LibraryConn, PathBuf), Box<dyn std::error::Error>> {
    let (lib, dir) = fixture()?;
    lib.conn.execute(
        "INSERT OR REPLACE INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,folder_id,eligible,reading_position)
         VALUES(?1,1000,0,0,NULL,1,0,NULL,1,0)",
        [REVIEW_NODE],
    )?;
    lib.conn.execute(
        "UPDATE review_cards SET state=?1,due_at=1000,stage=0,day_learning=0,learning_step=0,enabled=1,revision=0,updated_at=0,buried_until=0 WHERE node_id=?2",
        rusqlite::params![STATE0, REVIEW_NODE],
    )?;
    Ok((lib, dir))
}

pub(super) fn base_schedule(node: &str) -> Value {
    let review = if node == REVIEW_NODE {
        json!({
            "enabled":1,"due_at":1000,"stage":0,"state":STATE0,
            "algorithm_version":VER,"day_learning":0
        })
    } else {
        Value::Null
    };
    json!({
        "reading":{"enabled":1,"due_at":1000,"interval_ms":0,"reps":0,"last_read_at":null},
        "review":review,
        "leech":false,"hold":false,"buried":false
    })
}

pub(super) fn schedule_op(
    id: &str,
    node: &str,
    at: i64,
    before: &Value,
    after: &Value,
    details: Value,
) -> Value {
    let action = details.get("action").cloned().unwrap_or(Value::Null);
    json!({
        "id":id,"kind":"schedule","nodeId":node,"reviewedAt":at,"rating":null,
        "action":action,"algorithmVersion":null,
        "beforeState":text(before),"afterState":text(after),
        "details":text(&details),"undoneAt":null
    })
}

fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = (bytes[i] as u32) << 16 | (bytes[i + 1] as u32) << 8 | bytes[i + 2] as u32;
        for shift in [18, 12, 6, 0] {
            out.push(A[((n >> shift) & 63) as usize] as char);
        }
        i += 3;
    }
    if bytes.len() - i == 1 {
        let n = (bytes[i] as u32) << 16;
        for shift in [18, 12] {
            out.push(A[((n >> shift) & 63) as usize] as char);
        }
    } else if bytes.len() - i == 2 {
        let n = (bytes[i] as u32) << 16 | (bytes[i + 1] as u32) << 8;
        for shift in [18, 12, 6] {
            out.push(A[((n >> shift) & 63) as usize] as char);
        }
    }
    out
}

fn sha_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

fn sha_b64(input: &str) -> String {
    use sha2::{Digest, Sha256};
    b64url(&Sha256::digest(input.as_bytes()))
}

pub(super) fn priority_op(node: &str, at: i64, history: &str, undo: bool) -> Value {
    let key = sha_b64(&text(&json!([node, history])));
    let id = format!(
        "schedule:priority:{}:{key}",
        if undo { "undo" } else { "set" }
    );
    let details = text(&json!({
        "action": if undo { "priorityUndo" } else { "priority" },
        "historyId": history
    }));
    json!({
        "id":id,"kind":"schedule","nodeId":node,"reviewedAt":at,"rating":null,
        "action":if undo { "priorityUndo" } else { "priority" },
        "algorithmVersion":null,"beforeState":"{}","afterState":"{}",
        "details":details,"undoneAt":null
    })
}

pub(super) fn settings_snapshot(
    db: &Connection,
) -> Result<Vec<(String, String)>, Box<dyn std::error::Error>> {
    let mut stmt = db.prepare("SELECT key,value FROM settings ORDER BY key")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<(String, String)>, _>>()?;
    Ok(rows)
}

#[test]
fn undo_pairs_original_and_reverse_before_original_skips_without_write() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let mut after = before.clone();
    after["hold"] = json!(true);
    let e1 = "schedule:00000000-0000-4000-8000-000000000001";
    let forward = schedule_op(
        e1,
        READING_NODE,
        at,
        &before,
        &after,
        json!({"action":"queue","category":"operation","operation":"schedule"}),
    );
    assert_eq!(
        apply(&mut lib.conn, json!([forward]), json!({}))?["applied"],
        1
    );
    let reverse_id = format!(
        "schedule:{}",
        sha_hex(&text(&json!(["schedule-undo-v1", READING_NODE, e1])))
    );
    let undo_details = json!({
        "action":"queue","undoScheduleId":e1,
        "category":"operation","operation":"schedule"
    });
    let undo = schedule_op(
        &reverse_id,
        READING_NODE,
        at + 1000,
        &after,
        &before,
        undo_details.clone(),
    );
    let (fresh_lib, fresh_dir) = schedule_fixture()?;
    let mut fresh = fresh_lib;
    let early = apply(&mut fresh.conn, json!([undo.clone()]), json!({}))?;
    assert_eq!(early["skipped"], 1);
    assert_eq!(
        count(&fresh.conn, "SELECT count(*) FROM hist.study_operations"),
        0
    );
    assert_eq!(count(&fresh.conn, "SELECT count(*) FROM sync_op_stream"), 0);
    assert_eq!(
        count(
            &fresh.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-reading-1'"
        ),
        0
    );
    cleanup(fresh, &fresh_dir)?;

    let result = apply(&mut lib.conn, json!([undo.clone()]), json!({}))?;
    assert_eq!(result["applied"], 1);
    let (orig_undone, undo_undone, undo_after): (Option<i64>, Option<i64>, String) =
        lib.conn.query_row(
            "SELECT (SELECT undone_at FROM hist.study_operations WHERE event_id=?1),
                    (SELECT undone_at FROM hist.study_operations WHERE event_id=?2),
                    (SELECT after_state FROM hist.study_operations WHERE event_id=?2)",
            rusqlite::params![e1, reverse_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
    assert_eq!((orig_undone, undo_undone), (Some(at + 1000), None));
    let expected = format!(
        "{{\"schedule\":{},\"details\":{},\"compensation\":true}}",
        text(&Value::String(text(&before))),
        text(&Value::String(text(&undo_details)))
    );
    assert_eq!(undo_after, expected);
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM node_tags WHERE node_id='card-reading-1' AND tag='hold'"
        ),
        0
    );
    let revisions: i64 = lib.conn.query_row(
        "SELECT revision FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| r.get(0),
    )?;
    assert_eq!(revisions, 2);
    let duplicate = apply(&mut lib.conn, json!([undo]), json!({}))?;
    assert_eq!(duplicate["skipped"], 1);
    cleanup(lib, &dir)
}

#[test]
fn diverged_schedule_writes_snapshot_conflict_and_records_it() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let before = base_schedule(READING_NODE);
    let mut after = before.clone();
    after["reading"]["due_at"] = json!(5000);
    let op = schedule_op(
        "schedule:diverged-001",
        READING_NODE,
        at,
        &before,
        &after,
        json!({"action":"queue","category":"operation","operation":"schedule"}),
    );
    lib.conn.execute(
        "UPDATE reading_state SET due_at=7777,reps=3,revision=3 WHERE node_id=?1",
        [READING_NODE],
    )?;
    let mut current = before.clone();
    current["reading"]["due_at"] = json!(7777);
    current["reading"]["reps"] = json!(3);
    let result = apply(&mut lib.conn, json!([op.clone()]), json!({}))?;
    assert_eq!(result["applied"], 0);
    assert_eq!(result["skipped"], 0);
    assert_eq!(result["deferred"], 0);
    let conflicts = result["conflicts"].as_array().ok_or("missing conflicts")?;
    assert_eq!(conflicts.len(), 1);
    let conflict = &conflicts[0];
    assert_eq!(conflict["reason"], "diverged");
    assert_eq!(conflict["opId"], "schedule:diverged-001");
    assert_eq!(conflict["opAt"], at);
    assert_eq!(conflict["localAt"], at);
    assert_eq!(conflict["localState"], current);
    let local = &conflict["local"];
    let expected_id = format!(
        "schedule:{}",
        sha_hex(&text(&json!([
            "schedule:diverged-001",
            current,
            Value::Null
        ])))
    );
    assert_eq!(local["id"], expected_id);
    assert_eq!(local["action"], "snapshot");
    assert_eq!(local["kind"], "schedule");
    assert_eq!(local["nodeId"], READING_NODE);
    assert_eq!(local["reviewedAt"], at);
    assert_eq!(local["beforeState"], text(&current));
    assert_eq!(local["afterState"], text(&current));
    assert_eq!(
        local["details"],
        text(&json!({"action":"snapshot","category":"operation","operation":"schedule"}))
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM hist.study_operations WHERE event_id='schedule:diverged-001'"
        ),
        1
    );
    assert_eq!(
        count(&lib.conn, "SELECT count(*) FROM hist.study_operations"),
        2
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM sync_op_stream WHERE kind='study'"
        ),
        2
    );
    assert_eq!(
        count(
            &lib.conn,
            "SELECT count(*) FROM settings WHERE key GLOB 'syncConflictRecord:*'"
        ),
        1
    );
    let (due, revision): (i64, i64) = lib.conn.query_row(
        "SELECT due_at,revision FROM reading_state WHERE node_id=?1",
        [READING_NODE],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!((due, revision), (7777, 3));
    let repeat = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(repeat["skipped"], 1);
    assert_eq!(repeat["conflicts"], json!([]));
    cleanup(lib, &dir)
}

#[test]
fn target_undo_marks_logs_stream_and_study_operation() -> Test {
    let (mut lib, dir) = schedule_fixture()?;
    let at = crate::connection::now_millis() - 60_000;
    let target_id = "review-target-001";
    let target_at = at + 500;
    lib.conn.execute(
        "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
         VALUES(?1,?2,?3,3,?4,'{}','{}','{}')",
        rusqlite::params![target_id, REVIEW_NODE, at - 1000, VER],
    )?;
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES(?1,'sync-schedule-v1',?2,'schedule',?3,'{}','{}')",
        rusqlite::params![target_id, REVIEW_NODE, at - 1000],
    )?;
    lib.conn.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('review',?1)",
        [target_id],
    )?;
    let before_pos: (i64, i64) = lib.conn.query_row(
        "SELECT (SELECT seq FROM sync_op_stream WHERE event_id=?1),
                (SELECT count(*) FROM sync_op_stream)",
        [target_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let before = base_schedule(REVIEW_NODE);
    let mut after = before.clone();
    after["reading"]["due_at"] = json!(4000);
    let op = schedule_op(
        "schedule:target-undo-01",
        REVIEW_NODE,
        at,
        &before,
        &after,
        json!({
            "action":"queue","category":"operation","operation":"schedule",
            "target":{"id":target_id,"kind":"fsrs","at":target_at}
        }),
    );
    let result = apply(&mut lib.conn, json!([op]), json!({}))?;
    assert_eq!(result["applied"], 1);
    let (log_undone, study_undone): (Option<i64>, Option<i64>) = lib.conn.query_row(
        "SELECT (SELECT undone_at FROM hist.review_log WHERE event_id=?1),
                (SELECT undone_at FROM hist.study_operations WHERE event_id=?1)",
        [target_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(
        (log_undone, study_undone),
        (Some(target_at), Some(target_at))
    );
    let after_pos: (i64, i64) = lib.conn.query_row(
        "SELECT (SELECT seq FROM sync_op_stream WHERE event_id=?1),
                (SELECT count(*) FROM sync_op_stream)",
        [target_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert!(after_pos.0 > before_pos.0);
    assert_eq!(after_pos.1, before_pos.1 + 1);
    cleanup(lib, &dir)
}
