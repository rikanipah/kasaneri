use super::plan::*;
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

fn rows_json(
    db: &rusqlite::Connection,
    sql: &str,
    params: &[&dyn rusqlite::ToSql],
) -> Result<Vec<Value>, Box<dyn std::error::Error>> {
    let mut stmt = db.prepare(sql)?;
    let names: Vec<String> = stmt.column_names().map(|name| name.to_owned()).collect();
    let mut rows = stmt.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut map = serde_json::Map::new();
        for (index, name) in names.iter().enumerate() {
            let value = match row.get_ref(index)? {
                rusqlite::types::ValueRef::Null => Value::Null,
                rusqlite::types::ValueRef::Integer(n) => json!(n),
                rusqlite::types::ValueRef::Real(f) => json!(f),
                rusqlite::types::ValueRef::Text(text) => {
                    json!(String::from_utf8_lossy(text).into_owned())
                }
                rusqlite::types::ValueRef::Blob(_) => Value::Null,
            };
            map.insert(name.clone(), value);
        }
        out.push(Value::Object(map));
    }
    Ok(out)
}

// 模拟桌面 SyncRepository 读出的原始行，再调用纯计划入口。
fn plan_stream_args(
    db: &rusqlite::Connection,
    existing: Option<&str>,
    since_seq: i64,
    limit: i64,
    index_id: &str,
    study_changes: bool,
) -> Result<Value, Box<dyn std::error::Error>> {
    let bound = if limit >= 1 {
        limit.min(MAX_LIMIT) + 1
    } else {
        0
    };
    let stream_rows = if bound > 0 && since_seq >= 0 {
        let sql = if study_changes {
            "SELECT seq,event_id,kind FROM sync_op_stream WHERE seq>? ORDER BY seq LIMIT ?"
        } else {
            "SELECT seq,event_id,kind FROM sync_op_stream WHERE seq>? AND kind<>'study' ORDER BY seq LIMIT ?"
        };
        rows_json(db, sql, &[&since_seq, &bound])?
    } else {
        Vec::new()
    };
    let mut ids: Vec<String> = Vec::new();
    for row in &stream_rows {
        let id = row["event_id"].as_str().unwrap_or("").to_owned();
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids.truncate(MAX_LIMIT as usize);
    let payload = serde_json::to_string(&ids)?;
    let schedule_ids: Vec<String> = ids
        .iter()
        .filter(|id| id.starts_with(SCHEDULE_PREFIX))
        .cloned()
        .collect();
    let priority_ids: Vec<String> = schedule_ids
        .iter()
        .filter(|id| id.starts_with(PRIORITY_PREFIX))
        .cloned()
        .collect();
    let memory_ids: Vec<String> = ids
        .iter()
        .filter(|id| id.starts_with("memory:"))
        .cloned()
        .collect();
    let study_rows =
        |session: &str, list: &[String]| -> Result<Vec<Value>, Box<dyn std::error::Error>> {
            if list.is_empty() {
                return Ok(Vec::new());
            }
            rows_json(
            db,
            "SELECT event_id,node_id,reviewed_at,before_state,after_state FROM hist.study_operations
             WHERE session_id=? AND event_id IN(SELECT value FROM json_each(?))",
            &[&session, &serde_json::to_string(list)?],
        )
        };
    let review_rows = rows_json(
        db,
        "SELECT event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at
         FROM hist.review_log WHERE event_id IN(SELECT value FROM json_each(?))
           AND event_id NOT IN (SELECT substr(key,length('clearRatingResolved:')+1)
             FROM settings WHERE key GLOB 'clearRatingResolved:*')",
        &[&payload],
    )?;
    let reading_rows = rows_json(
        db,
        "SELECT event_id,node_id,reviewed_at,action,before_state,after_state,undone_at
         FROM hist.reading_log WHERE event_id IN(SELECT value FROM json_each(?))",
        &[&payload],
    )?;
    let memory_rows = if memory_ids.is_empty() {
        Vec::new()
    } else {
        rows_json(
            db,
            "SELECT event_id,scope,a_id,b_id,state,payload,updated_at FROM memory_events
             WHERE event_id IN(SELECT value FROM json_each(?))",
            &[&serde_json::to_string(&memory_ids)?],
        )?
    };
    Ok(json!({
        "existingIndexId": existing,
        "sinceSeq": since_seq,
        "limit": limit,
        "indexId": index_id,
        "studyChanges": study_changes,
        "streamRows": stream_rows,
        "reviewRows": review_rows,
        "readingRows": reading_rows,
        "scheduleRows": study_rows(SCHEDULE_SESSION, &schedule_ids)?,
        "priorityRows": study_rows(PRIORITY_SESSION, &priority_ids)?,
        "memoryRows": memory_rows,
    }))
}

fn plan_result(mut plan: Value) -> Value {
    plan.as_object_mut().map(|obj| obj.remove("persistIndex"));
    plan
}

#[test]
fn plan_index_and_max_seq_match_desktop_semantics() -> Test {
    let (mut lib, dir) = fixture()?;
    seed(&lib.conn)?;
    assert_eq!(
        plan_sync_index(&json!({"existingIndexId": null, "readOnly": true}))?,
        json!({"indexId": null, "persist": false})
    );
    let created = plan_sync_index(&json!({"existingIndexId": "", "readOnly": false}))?;
    assert_eq!(created["persist"], true);
    let generated = created["indexId"].as_str().ok_or("missing indexId")?;
    assert!(!generated.is_empty());
    let stored = call(&mut lib.conn, "mobileSyncIndex", json!({}))?;
    let index_id = stored["indexId"].as_str().ok_or("missing indexId")?;
    assert_eq!(
        plan_sync_index(&json!({"existingIndexId": index_id, "readOnly": true}))?,
        json!({"indexId": index_id, "persist": false})
    );
    assert_eq!(
        plan_sync_index(&json!({"existingIndexId": index_id}))?,
        json!({"indexId": index_id, "persist": false})
    );
    assert_eq!(
        plan_sync_ops_stream_max(&json!({"maxSeq": null}))?,
        json!(0)
    );
    assert_eq!(plan_sync_ops_stream_max(&json!({}))?, json!(0));
    assert_eq!(plan_sync_ops_stream_max(&json!({"maxSeq": 7}))?, json!(7));
    for bad in [
        json!({"maxSeq": -1}),
        json!({"maxSeq": 1.5}),
        json!({"maxSeq": "5"}),
    ] {
        assert!(matches!(
            plan_sync_ops_stream_max(&bad),
            Err(KnError::InvalidInput(_))
        ));
    }
    cleanup(lib, &dir)
}

#[test]
fn plan_stream_matches_mobile_export_across_pages_filters_and_reset() -> Test {
    let (mut lib, dir) = fixture()?;
    seed(&lib.conn)?;
    let index_id = call(&mut lib.conn, "mobileSyncIndex", json!({}))?["indexId"]
        .as_str()
        .ok_or("missing indexId")?
        .to_owned();
    lib.conn.execute(
        "INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
         VALUES('memory:p1','relation','n1','n2','on','{\"kind\":\"sibling\"}',210,210)",
        [],
    )?;
    let cases: Vec<(i64, i64, bool, &str)> = vec![
        (0, 100, true, ""),
        (0, 100, false, ""),
        (0, 2, true, ""),
        (2, 2, true, ""),
        (4, 2, true, ""),
        (6, 2, true, ""),
        (0, 2, false, ""),
        (2, 10, true, ""),
        (6, 10, true, ""),
        (0, 3, true, &index_id),
        (0, 3, true, "stale-index"),
    ];
    for (since_seq, limit, study_changes, client_index) in cases {
        let expected = call(
            &mut lib.conn,
            "mobileSyncExportOps",
            json!({"sinceSeq": since_seq, "limit": limit, "studyChanges": study_changes,
                "clientIndexId": client_index}),
        )?;
        let args = plan_stream_args(
            &lib.conn,
            Some(&index_id),
            since_seq,
            limit,
            client_index,
            study_changes,
        )?;
        let actual = plan_result(plan_sync_ops_stream(&args)?);
        assert_eq!(
            actual, expected,
            "since={since_seq} limit={limit} study={study_changes} client={client_index}"
        );
    }
    // 缺少索引时自行生成并标记持久化，空 indexId 不触发重置。
    let fresh = plan_stream_args(&lib.conn, None, 0, 2, "", true)?;
    let created = plan_sync_ops_stream(&fresh)?;
    assert_eq!(created["persistIndex"], true);
    assert_ne!(created["indexId"], json!(index_id));
    assert_eq!(created["ops"].as_array().map(Vec::len), Some(2));
    assert_eq!(created["nextSeq"], 2);
    assert_eq!(created["more"], true);
    for bad in [
        json!({"existingIndexId": index_id, "sinceSeq": -1, "limit": 2}),
        json!({"existingIndexId": index_id, "sinceSeq": 0, "limit": 0}),
        json!({"existingIndexId": index_id, "sinceSeq": 0}),
        json!({"existingIndexId": index_id, "limit": 2}),
        json!({"existingIndexId": index_id, "sinceSeq": 0, "limit": 2, "studyChanges": "1"}),
        json!({"existingIndexId": index_id, "sinceSeq": 9_007_199_254_740_992_i64, "limit": 2}),
        json!({"existingIndexId": index_id, "sinceSeq": 0, "limit": 2, "indexId": 5}),
    ] {
        assert!(matches!(
            plan_sync_ops_stream(&bad),
            Err(KnError::InvalidInput(_))
        ));
    }
    cleanup(lib, &dir)
}

#[test]
fn plan_stream_caps_limit_at_5000() -> Test {
    let (mut lib, dir) = fixture()?;
    lib.conn.execute_batch(
        "WITH RECURSIVE seqs(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seqs WHERE n<5003)
         INSERT INTO sync_op_stream(kind,event_id) SELECT 'review','dummy:'||n FROM seqs;",
    )?;
    let index_id = call(&mut lib.conn, "mobileSyncIndex", json!({}))?["indexId"]
        .as_str()
        .ok_or("missing indexId")?
        .to_owned();
    let expected = call(
        &mut lib.conn,
        "mobileSyncExportOps",
        json!({"sinceSeq": 0, "limit": 10000, "studyChanges": 1}),
    )?;
    assert_eq!(expected["nextSeq"], 5000);
    assert_eq!(expected["more"], true);
    let args = plan_stream_args(&lib.conn, Some(&index_id), 0, 10000, "", true)?;
    let actual = plan_result(plan_sync_ops_stream(&args)?);
    assert_eq!(actual, expected);
    cleanup(lib, &dir)
}

#[test]
fn plan_cursor_matches_desktop_monotonic_and_validation() -> Test {
    let (mut lib, dir) = fixture()?;
    let current = |db: &rusqlite::Connection, device: &str, index: &str| -> i64 {
        db.query_row(
            "SELECT seq FROM sync_op_peer_cursor WHERE device_id=?1 AND index_id=?2",
            rusqlite::params![device, index],
            |r| r.get(0),
        )
        .unwrap_or(0)
    };
    let plan = |db: &mut rusqlite::Connection,
                device: &str,
                index: &str,
                seq: Option<Value>,
                now: i64|
     -> KnResult<Value> {
        let has_seq = seq.is_some();
        let seq_value = seq.unwrap_or(Value::Null);
        let args = json!({
            "deviceId": device, "indexId": index, "hasSeq": has_seq, "seq": seq_value,
            "currentSeq": current(db, device, index), "now": now,
        });
        let result = plan_sync_cursor(&args)?;
        if result["write"] == true {
            db.execute(
                "INSERT INTO sync_op_peer_cursor(device_id,index_id,seq,updated_at) VALUES(?1,?2,?3,?4)
                 ON CONFLICT(device_id,index_id) DO UPDATE SET seq=MAX(seq,excluded.seq),updated_at=excluded.updated_at",
                rusqlite::params![device, index, result["storedSeq"].as_i64(), result["now"].as_i64()],
            )
            .map_err(|e| KnError::Storage(e.to_string()))?;
        }
        Ok(result)
    };
    let initial = plan(&mut lib.conn, "peer", "idx", None, 100)?;
    assert_eq!(initial["seq"], 0);
    assert_eq!(initial["write"], false);
    assert_eq!(
        call(
            &mut lib.conn,
            "mobileSyncCursor",
            json!({"deviceId": "peer", "indexId": "idx"})
        )?,
        json!({"seq": 0})
    );
    let written = plan(&mut lib.conn, "peer", "idx", Some(json!(5)), 100)?;
    assert_eq!(
        written,
        json!({"seq": 5, "write": true, "storedSeq": 5, "now": 100})
    );
    let lower = plan(&mut lib.conn, "peer", "idx", Some(json!(3)), 200)?;
    assert_eq!(
        lower,
        json!({"seq": 3, "write": true, "storedSeq": 5, "now": 200})
    );
    let read = plan(&mut lib.conn, "peer", "idx", None, 300)?;
    assert_eq!(read["seq"], 5);
    assert_eq!(read["write"], false);
    assert_eq!(
        call(
            &mut lib.conn,
            "mobileSyncCursor",
            json!({"deviceId": "peer", "indexId": "idx"})
        )?,
        json!({"seq": 5})
    );
    let stored: (i64, i64) = lib.conn.query_row(
        "SELECT seq,updated_at FROM sync_op_peer_cursor WHERE device_id='peer' AND index_id='idx'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(stored, (5, 200));
    for bad_seq in [json!(-1), json!(1.5)] {
        let skipped = plan(&mut lib.conn, "peer", "idx", Some(bad_seq.clone()), 400)?;
        assert_eq!(skipped["seq"], bad_seq);
        assert_eq!(skipped["write"], false);
    }
    let zero = plan(&mut lib.conn, "zero", "idx", Some(json!(0)), 500)?;
    assert_eq!(zero["seq"], 0);
    assert_eq!(zero["write"], true);
    for bad in [
        json!({"indexId": "idx", "hasSeq": false}),
        json!({"deviceId": "peer", "hasSeq": false}),
        json!({"deviceId": "", "indexId": "idx", "hasSeq": false}),
    ] {
        assert!(matches!(
            plan_sync_cursor(&bad),
            Err(KnError::InvalidInput(_))
        ));
    }
    cleanup(lib, &dir)
}
