//! mobileClearMarkersCollect / mobileClearMarkersApply 隔离单测。
use crate::connection::LibraryConn;
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use rusqlite::Connection;
use serde_json::{json, Value};

type Test = Result<(), Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
const TZ: &str = "Asia/Shanghai";

fn run(f: impl FnOnce(&mut Connection) -> Test) -> Test {
    let dir = std::env::temp_dir().join(format!("kn-clear-exchange-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    let report = assert_all_db_invariants(&lib.conn)?;
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    assert!(report.ok, "不变量违例：{:?}", report.violations);
    res
}

fn save(db: &mut Connection, id: &str) -> Test {
    call(
        db,
        "mobileCardSave",
        json!({"id":id,"kind":"cloze","title":id,"content":"问题","answer":"答案",
            "parentId":"folder:unfiled","folderId":"folder:unfiled","tags":["手动"],"updatedAt":NOW}),
    )?;
    Ok(())
}

fn clear(db: &mut Connection, id: &str, at: i64) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileReset",
        json!({"id":id,"op":"clearAlgorithm","now":at,"tz":TZ}),
    )
}

fn collect(db: &mut Connection) -> kn_kernel::KnResult<Value> {
    call(db, "mobileClearMarkersCollect", json!({}))
}

fn apply(db: &mut Connection, markers: Value) -> kn_kernel::KnResult<Value> {
    call(db, "mobileClearMarkersApply", json!({"markers": markers}))
}

fn setting(db: &Connection, key: &str) -> Option<String> {
    db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get(0)
    })
    .ok()
}

#[test]
fn collect_matches_stored_marker_and_rejects_bad_input() -> Test {
    run(|db| {
        save(db, "c1")?;
        assert_eq!(collect(db)?, json!([]));
        clear(db, "c1", NOW)?;
        let markers = collect(db)?;
        assert_eq!(markers.as_array().map(Vec::len), Some(1));
        let marker = &markers[0];
        assert_eq!(marker["cardId"], "c1");
        assert_eq!(marker["previous"], Value::Null);
        assert!(marker["digest"].as_str().is_some_and(|s| s.len() == 64));
        assert_eq!(marker["reviewCount"], 0);
        assert!(marker.get("continuity").is_none());
        assert!(marker.get("origin").is_none());
        assert!(marker.get("resetPriority").is_none());
        assert_eq!(
            apply(db, json!([{"cardId":"c1","clearId":"nope"}]))?,
            json!({"applied":0,"deferred":0,"disputed":1})
        );
        assert!(apply(db, json!({"markers": 1})).is_err());
        Ok(())
    })
}

#[test]
fn duplicate_and_invalid_items_are_idempotent() -> Test {
    run(|db| {
        save(db, "c1")?;
        clear(db, "c1", NOW)?;
        let markers = collect(db)?;
        assert_eq!(
            apply(db, markers.clone())?,
            json!({"applied":0,"deferred":0,"disputed":0})
        );
        assert_eq!(
            apply(db, json!([markers[0].clone(), markers[0].clone()]))?,
            json!({"applied":0,"deferred":0,"disputed":0})
        );
        assert_eq!(collect(db)?, markers);
        Ok(())
    })
}

#[test]
fn same_generation_competition_is_disputed_and_keeps_local() -> Test {
    run(|db| {
        save(db, "c1")?;
        clear(db, "c1", NOW)?;
        let local = collect(db)?;
        let mut rival = local[0].clone();
        rival["clearId"] = json!("clear:11111111-2222-3333-4444-555555555555");
        rival["at"] = json!(NOW + 1000);
        assert_eq!(
            apply(db, json!([rival]))?,
            json!({"applied":0,"deferred":0,"disputed":1})
        );
        assert_eq!(collect(db)?, local);
        let entry = setting(
            db,
            &format!(
                "clearMarkerPending:{}",
                rival["clearId"].as_str().unwrap_or_default()
            ),
        )
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        assert_eq!(
            entry.as_ref().and_then(|v| v.get("disputed")),
            Some(&json!(true))
        );
        Ok(())
    })
}

#[test]
fn late_predecessor_is_ignored_and_current_duplicate_ignored() -> Test {
    run(|db| {
        save(db, "c1")?;
        clear(db, "c1", NOW)?;
        let first = collect(db)?;
        clear(db, "c1", NOW + 2000)?;
        let second = collect(db)?;
        assert_eq!(second[0]["previous"], first[0]["clearId"]);
        for mixed in [json!([first[0], second[0]]), json!([second[0], first[0]])] {
            assert_eq!(
                apply(db, mixed)?,
                json!({"applied":0,"deferred":0,"disputed":0})
            );
        }
        assert_eq!(
            apply(db, first.clone())?,
            json!({"applied":0,"deferred":0,"disputed":0})
        );
        assert_eq!(
            apply(db, json!([second[0].clone(), second[0].clone()]))?,
            json!({"applied":0,"deferred":0,"disputed":0})
        );
        assert_eq!(collect(db)?, second);
        Ok(())
    })
}

#[test]
fn invalid_marker_is_disputed_without_side_effects() -> Test {
    run(|db| {
        save(db, "c1")?;
        clear(db, "c1", NOW)?;
        let mut bad = collect(db)?;
        bad[0]["digest"] = json!("bad");
        assert_eq!(
            apply(db, bad)?,
            json!({"applied":0,"deferred":0,"disputed":1})
        );
        Ok(())
    })
}

#[path = "mobile_clear_resolution_tests.rs"]
mod resolution_tests;
