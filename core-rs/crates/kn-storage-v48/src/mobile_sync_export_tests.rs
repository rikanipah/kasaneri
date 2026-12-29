use super::*;
use crate::connection::LibraryConn;
use crate::mobile;
use kn_kernel::KnError;
use std::path::{Path, PathBuf};

type Test = Result<(), Box<dyn std::error::Error>>;

fn fixture() -> Result<(LibraryConn, PathBuf), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("kn-sync-export-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir)?;
    Ok((LibraryConn::open(&dir.join("library"), true)?, dir))
}

fn cleanup(lib: LibraryConn, dir: &Path) -> Test {
    drop(lib);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

fn call(db: &mut rusqlite::Connection, op: &str, args: Value) -> KnResult<Value> {
    mobile::call(db, op, args)
}

fn seed(db: &rusqlite::Connection) -> Result<(), rusqlite::Error> {
    let queue = json!({"schedule": json!({"b": 2}).to_string(), "details": json!({"action": "queue"}).to_string()}).to_string();
    let priority =
        json!({"schedule": "{}", "details": json!({"action": "priority"}).to_string()}).to_string();
    db.execute_batch(
        "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
           VALUES('r1','n1',100,3,'v6','{}','{\"state\":1}','{\"d\":1}');
         INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state)
           VALUES('g1','n2',150,'read','{}','{}');
         INSERT INTO sync_op_stream(kind,event_id) VALUES('review','r1'),('reading','g1');",
    )?;
    db.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('schedule:s1','sync-schedule-v1','n1','schedule',180,'{\"a\":1}',?1)",
        [&queue],
    )?;
    db.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('study','schedule:s1')",
        [],
    )?;
    db.execute_batch(
        "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
           VALUES('r2','n1',200,2,'v6','','{}','',0);",
    )?;
    db.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('schedule:priority:p1','sync-priority-v1','n1','schedule',190,'{}',?1)",
        [&priority],
    )?;
    db.execute_batch(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('review','r2'),('study','schedule:priority:p1');",
    )
}

#[test]
fn index_reads_or_creates_setting_and_reports_max_seq() -> Test {
    let (mut lib, dir) = fixture()?;
    seed(&lib.conn)?;
    let first = call(&mut lib.conn, "mobileSyncIndex", json!({}))?;
    let index_id = first["indexId"]
        .as_str()
        .ok_or("missing indexId")?
        .to_owned();
    assert!(!index_id.is_empty());
    assert_eq!(first["maxSeq"], 5);
    let raw: String = lib.conn.query_row(
        "SELECT value FROM settings WHERE key='syncOpIndexId'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(parse_text(&raw)?, json!(index_id));
    assert_eq!(call(&mut lib.conn, "mobileSyncIndex", json!({}))?, first);
    lib.conn
        .execute("DELETE FROM settings WHERE key='syncOpIndexId'", [])?;
    let repaired = call(&mut lib.conn, "mobileSyncIndex", json!({}))?;
    assert_ne!(repaired["indexId"], json!(index_id));
    assert_eq!(repaired["maxSeq"], 5);
    cleanup(lib, &dir)
}

#[test]
fn export_matches_desktop_field_semantics_and_study_filter() -> Test {
    let (mut lib, dir) = fixture()?;
    seed(&lib.conn)?;
    let index_id = call(&mut lib.conn, "mobileSyncIndex", json!({}))?["indexId"]
        .as_str()
        .ok_or("missing indexId")?
        .to_owned();
    let all = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 100, "studyChanges": 1}),
    )?;
    assert_eq!(all["indexId"], json!(index_id));
    assert_eq!(all["nextSeq"], 5);
    assert_eq!(all["more"], false);
    assert!(all.get("reset").is_none());
    let ops = all["ops"].as_array().ok_or("missing ops")?;
    let ids: Vec<&str> = ops.iter().filter_map(|op| op["id"].as_str()).collect();
    assert_eq!(
        ids,
        vec!["r1", "g1", "schedule:s1", "r2", "schedule:priority:p1"]
    );
    assert_eq!(
        ops[0],
        json!({"id":"r1","kind":"fsrs","nodeId":"n1","reviewedAt":100,"rating":3,"action":null,
            "algorithmVersion":"v6","beforeState":"{}","afterState":"{\"state\":1}",
            "details":"{\"d\":1}","undoneAt":null})
    );
    assert_eq!(
        ops[1],
        json!({"id":"g1","kind":"reading","nodeId":"n2","reviewedAt":150,"rating":null,"action":"read",
            "algorithmVersion":null,"beforeState":"{}","afterState":"{}","details":"{}","undoneAt":null})
    );
    assert_eq!(
        ops[2],
        json!({"id":"schedule:s1","kind":"schedule","nodeId":"n1","reviewedAt":180,"rating":null,
            "action":"queue","algorithmVersion":null,"beforeState":"{\"a\":1}",
            "afterState":"{\"b\":2}","details":"{\"action\":\"queue\"}","undoneAt":null})
    );
    assert_eq!(
        ops[3],
        json!({"id":"r2","kind":"fsrs","nodeId":"n1","reviewedAt":200,"rating":2,"action":null,
            "algorithmVersion":"v6","beforeState":"null","afterState":"{}","details":"{}","undoneAt":null})
    );
    assert_eq!(ops[4]["action"], "priority");
    assert_eq!(ops[4]["afterState"], "{}");
    let no_study = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 100, "studyChanges": false}),
    )?;
    let filtered: Vec<&str> = no_study["ops"]
        .as_array()
        .ok_or("missing ops")?
        .iter()
        .filter_map(|op| op["id"].as_str())
        .collect();
    assert_eq!(filtered, vec!["r1", "g1", "r2"]);
    assert_eq!(no_study["nextSeq"], 4);
    assert_eq!(no_study["more"], false);
    lib.conn.execute(
        "INSERT INTO settings(key,value) VALUES('clearRatingResolved:r1','true')",
        [],
    )?;
    let cleared = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 100, "studyChanges": 0}),
    )?;
    let cleared_ids: Vec<&str> = cleared["ops"]
        .as_array()
        .ok_or("missing ops")?
        .iter()
        .filter_map(|op| op["id"].as_str())
        .collect();
    assert_eq!(cleared_ids, vec!["g1", "r2"]);
    // 未传 studyChanges 时与桌面一致：默认不含 study 事件。
    let defaulted = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 100}),
    )?;
    let default_ids: Vec<&str> = defaulted["ops"]
        .as_array()
        .ok_or("missing ops")?
        .iter()
        .filter_map(|op| op["id"].as_str())
        .collect();
    assert_eq!(default_ids, vec!["g1", "r2"]);
    for bad in [json!("1"), json!([1])] {
        assert!(matches!(
            call(
                &mut lib.conn,
                "mobileSyncExportOps",
                json!({"sinceSeq": 0, "limit": 10, "studyChanges": bad}),
            ),
            Err(KnError::InvalidInput(_))
        ));
    }
    cleanup(lib, &dir)
}

#[test]
fn export_paginates_resumes_resets_and_validates() -> Test {
    let (mut lib, dir) = fixture()?;
    seed(&lib.conn)?;
    let index_id = call(&mut lib.conn, "mobileSyncIndex", json!({}))?["indexId"]
        .as_str()
        .ok_or("missing indexId")?
        .to_owned();
    let page1 = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 2, "studyChanges": 1}),
    )?;
    assert_eq!(page1["nextSeq"], 2);
    assert_eq!(page1["more"], true);
    let page2 = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 2, "limit": 2, "studyChanges": 1}),
    )?;
    assert_eq!(page2["nextSeq"], 4);
    assert_eq!(page2["more"], true);
    let page3 = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 4, "limit": 2, "studyChanges": 1}),
    )?;
    assert_eq!(page3["nextSeq"], 5);
    assert_eq!(page3["more"], false);
    let resumed = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 2, "limit": 10, "studyChanges": 1}),
    )?;
    assert_eq!(resumed["ops"].as_array().map(Vec::len), Some(3));
    let empty = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 5, "limit": 2, "studyChanges": 1}),
    )?;
    assert_eq!(empty["ops"], json!([]));
    assert_eq!(empty["nextSeq"], 5);
    assert_eq!(empty["more"], false);
    let reset = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 2, "clientIndexId": "other", "studyChanges": 1}),
    )?;
    assert_eq!(
        reset,
        json!({"indexId": index_id, "ops": [], "nextSeq": 0, "reset": true, "more": false})
    );
    let matched = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 2, "clientIndexId": index_id, "studyChanges": 1}),
    )?;
    assert_eq!(matched["nextSeq"], 2);
    assert!(matched.get("reset").is_none());
    for bad in [
        json!({"sinceSeq": -1, "limit": 2}),
        json!({"sinceSeq": 0, "limit": 0}),
        json!({"sinceSeq": 0}),
        json!({"limit": 2}),
        json!({"sinceSeq": 0, "limit": 2, "clientIndexId": 5}),
    ] {
        assert!(matches!(
            call(&mut lib.conn, "mobileSyncExportOps", bad),
            Err(KnError::InvalidInput(_))
        ));
    }
    lib.conn
        .execute("DELETE FROM settings WHERE key='syncOpIndexId'", [])?;
    let fresh = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 2, "clientIndexId": "stale", "studyChanges": 1}),
    )?;
    assert_eq!(fresh["reset"], true);
    assert_eq!(fresh["nextSeq"], 0);
    let generated = fresh["indexId"].as_str().ok_or("missing indexId")?;
    assert_ne!(generated, index_id);
    assert_eq!(existing_index_id(&lib.conn)?, Some(generated.to_owned()));
    cleanup(lib, &dir)
}

#[test]
fn cursor_writes_monotonically_and_validates() -> Test {
    let (mut lib, dir) = fixture()?;
    let read = |db: &mut rusqlite::Connection, device: &str, index: &str| {
        call(
            db,
            "mobileSyncCursor",
            json!({"deviceId": device, "indexId": index}),
        )
    };
    assert_eq!(read(&mut lib.conn, "peer", "idx")?, json!({"seq": 0}));
    let written = call(
        &mut lib.conn,
        "mobileSyncCursor",
        json!({"deviceId": "peer", "indexId": "idx", "seq": 5}),
    )?;
    assert_eq!(written, json!({"seq": 5}));
    let lower = call(
        &mut lib.conn,
        "mobileSyncCursor",
        json!({"deviceId": "peer", "indexId": "idx", "seq": 3}),
    )?;
    assert_eq!(lower, json!({"seq": 5}));
    assert_eq!(read(&mut lib.conn, "peer", "idx")?, json!({"seq": 5}));
    assert_eq!(read(&mut lib.conn, "peer", "other")?, json!({"seq": 0}));
    let row: (i64, i64) = lib.conn.query_row(
        "SELECT seq,updated_at FROM sync_op_peer_cursor WHERE device_id='peer' AND index_id='idx'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(row.0, 5);
    assert!(row.1 > 0);
    let zero = call(
        &mut lib.conn,
        "mobileSyncCursor",
        json!({"deviceId": "zero", "indexId": "idx", "seq": 0}),
    )?;
    assert_eq!(zero, json!({"seq": 0}));
    for bad in [
        json!({"indexId": "idx"}),
        json!({"deviceId": "peer"}),
        json!({"deviceId": "peer", "indexId": "idx", "seq": -1}),
        json!({"deviceId": "peer", "indexId": "idx", "seq": 1.5}),
        json!({"deviceId": "peer", "indexId": "idx", "seq": "5"}),
    ] {
        assert!(matches!(
            call(&mut lib.conn, "mobileSyncCursor", bad),
            Err(KnError::InvalidInput(_))
        ));
    }
    cleanup(lib, &dir)
}

#[test]
fn malformed_schedule_envelope_is_rejected() -> Test {
    let (mut lib, dir) = fixture()?;
    lib.conn.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES('schedule:bad','sync-schedule-v1','n1','schedule',100,'{}','{}')",
        [],
    )?;
    lib.conn.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('study','schedule:bad')",
        [],
    )?;
    let result = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 10, "studyChanges": 1}),
    );
    assert!(matches!(result, Err(KnError::Storage(_))));
    cleanup(lib, &dir)
}
