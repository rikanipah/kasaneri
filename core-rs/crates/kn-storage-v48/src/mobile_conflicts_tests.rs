use crate::{connection::LibraryConn, mobile::call};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

type Test = Result<(), Box<dyn std::error::Error>>;
struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn fixture(f: impl FnOnce(&mut Connection) -> Test) -> Test {
    let folder =
        Temp(std::env::temp_dir().join(format!("kn-conflict-list-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir(&folder.0)?;
    let mut lib = LibraryConn::open(&folder.0, true)?;
    f(&mut lib.conn)
}
fn version(db: &Connection, id: &str, parents: Value, body: Value) -> Test {
    db.execute("INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at) VALUES(?1,'card',?2,?3,10)",params![id,parents.to_string(),body.to_string()])?;
    Ok(())
}
fn list(db: &mut Connection, offset: usize) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileSyncConflictsList",
        json!({"offset":offset,"limit":1}),
    )
}
#[test]
fn mixed_pages_keep_all_versions_and_count_objects_once() -> Test {
    fixture(|db| {
        let card = json!({"title":"题","content":"正文","answer":"答案"});
        db.execute_batch("INSERT INTO sync_content_pending VALUES('card');INSERT INTO settings VALUES('syncSecret','\"never expose\"');")?;
        version(db, "base", json!([]), card.clone())?;
        version(db, "a", json!(["base"]), Value::Null)?;
        version(db, "b", json!(["base"]), card.clone())?;
        version(
            db,
            "c",
            json!(["base"]),
            json!({"title":"题","content":"另一版","answer":"答"}),
        )?;
        db.execute_batch("INSERT INTO sync_content_local VALUES('card','a','a'); INSERT INTO settings VALUES('syncContentOrigin:b','\"平板\"');")?;
        for id in 0..3 {
            let row = json!({"archived":id==2,"detail":{"nodeId":"card","local":{"reviewedAt":1,"rating":2},"incoming":{"reviewedAt":id+2,"rating":3}}});
            db.execute(
                "INSERT INTO settings VALUES(?,?)",
                [format!("syncConflictRecord:{id}"), row.to_string()],
            )?;
        }
        db.execute_batch("PRAGMA query_only=ON")?;
        let status = call(db, "mobileSyncStatus", json!({"action":"status"}))?;
        assert_eq!(status["sync"]["conflicts"], 2);
        let page = list(db, 0)?;
        assert_eq!(page["content"][0]["localDeleted"], true);
        assert_eq!(page["content"][0]["branches"][0]["deviceName"], "平板");
        assert_eq!(page["content"][0]["branches"][1]["content"], "另一版");
        assert_eq!(page["nextOffset"], 1);
        assert_eq!(page["more"], true);
        assert!(!page.to_string().contains("never expose"));
        assert_eq!(list(db, 1)?["schedule"][0]["readOnly"], true);
        assert_eq!(list(db, 2)?["more"], false);
        assert!(list(db, 4).is_err());
        Ok(())
    })
}
#[test]
fn missing_parent_is_not_a_conflict_and_bad_requests_are_rejected() -> Test {
    fixture(|db| {
        db.execute_batch("INSERT INTO sync_content_pending VALUES('card')")?;
        version(db, "local", json!([]), Value::Null)?;
        version(db, "remote", json!(["missing"]), Value::Null)?;
        assert_eq!(list(db, 0)?["content"], json!([]));
        for invalid in [
            json!({"limit":0}),
            json!({"limit":65}),
            json!({"offset":-1}),
            json!({"file":"other"}),
        ] {
            assert!(call(db, "mobileSyncConflictsList", invalid).is_err())
        }
        Ok(())
    })
}

#[test]
fn deck_versions_are_read_only_grouped_and_use_live_values() -> Test {
    fixture(|db| {
        db.execute_batch("INSERT INTO review_decks(id,title,position,created_at,updated_at) VALUES('review-deck:test','牌组',1,1,1);
 INSERT INTO deck_settings VALUES('review-deck:test','{\"desiredRetention\":0.86}',10);")?;
        for rating in [0.8, 0.9] {
            let key = "deckOverrides:review-deck:test";
            let group = json!({"local":{"key":key,"value":{"desiredRetention":0.82}},"remote":{"key":key,"value":{"desiredRetention":rating},"updatedAt":20}});
            db.execute(
                "INSERT INTO settings VALUES(?,?)",
                [format!("deckSyncConflict:{rating}"), group.to_string()],
            )?;
        }
        assert_eq!(
            call(db, "mobileSyncStatus", json!({"action":"status"}))?["sync"]["conflicts"],
            1
        );
        let page = list(db, 0)?;
        assert_eq!(page["settings"][0]["localValue"]["desiredRetention"], 0.86);
        assert_eq!(page["settings"][0]["remoteValue"]["desiredRetention"], 0.8);
        assert_eq!(page["settings"][0]["readOnly"], true);
        assert_eq!(
            list(db, 1)?["settings"][0]["remoteValue"]["desiredRetention"],
            0.9
        );
        assert!(
            page["settings"][0].get("choiceKey").is_none(),
            "牌组暂无 Rust 整套裁决入口，不伪造桌面令牌"
        );
        assert!(list(db, 1)?["settings"][0].get("choiceKey").is_none());
        Ok(())
    })
}

#[test]
fn schedule_list_exposes_peer_category_and_node_without_fabricating() -> Test {
    fixture(|db| {
        db.execute_batch("INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) VALUES('card','folder:unfiled','topic','卡',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','folder:unfiled');")?;
        let rows = [
            (
                "syncConflictRecord:1",
                json!({"archived":false,"peerDeviceId":" Peer-A ","detail":{"nodeId":"card","incoming":{"kind":"reading"},"local":{"kind":"fsrs"}}}),
            ),
            (
                "syncConflictRecord:2",
                json!({"archived":false,"detail":{"nodeId":"card","incoming":{"kind":"fsrs"},"local":{"kind":"reading"}}}),
            ),
            (
                "syncConflictRecord:3",
                json!({"archived":false,"detail":{"nodeId":"card","local":{"kind":"reading"}}}),
            ),
            (
                "syncConflictRecord:4",
                json!({"archived":false,"detail":{"nodeId":"card"}}),
            ),
            (
                "syncConflictRecord:5",
                json!({"archived":false,"peerDeviceId":7,"detail":{"nodeId":"card","incoming":{"kind":"schedule"}}}),
            ),
        ];
        for (key, row) in rows {
            let text = row.to_string();
            db.execute("INSERT INTO settings VALUES(?,?)", [key, text.as_str()])?;
        }
        db.execute_batch("PRAGMA query_only=ON")?;
        let page = call(
            db,
            "mobileSyncConflictsList",
            json!({"offset":0,"limit":10}),
        )?;
        let items = page["schedule"].as_array().ok_or("缺少排程冲突")?;
        assert_eq!(items.len(), 5);
        assert_eq!(items[0]["peerDeviceId"], "peer-a");
        assert_eq!(items[0]["category"], "todo");
        assert_eq!(items[0]["nodeId"], "card");
        assert_eq!(items[1]["peerDeviceId"], Value::Null);
        assert_eq!(items[1]["category"], "review");
        assert_eq!(items[2]["category"], "todo");
        assert_eq!(items[2]["nodeId"], "card");
        assert_eq!(items[3]["category"], "review");
        assert_eq!(items[3]["peerDeviceId"], Value::Null);
        assert_eq!(items[4]["peerDeviceId"], Value::Null);
        assert_eq!(items[4]["category"], "review");
        Ok(())
    })
}

fn apply_reading_conflict(
    db: &mut Connection,
    extra: Value,
) -> Result<Value, Box<dyn std::error::Error>> {
    let early = 1_000_000;
    let late = 1_002_000;
    db.execute(
        "DELETE FROM hist.reading_log WHERE event_id='reading-event-01'",
        [],
    )?;
    db.execute(
        "DELETE FROM sync_op_stream WHERE event_id='reading-event-01'",
        [],
    )?;
    db.execute(
        "UPDATE reading_state SET last_read_at=?1,reps=4 WHERE node_id='card'",
        [late],
    )?;
    let after = json!({"due_at":early+86_400_000,"interval_ms":86_400_000,"reps":1,"last_read_at":early,"enabled":1,"reading_position":0});
    let op = json!({"id":"reading-event-01","kind":"reading","nodeId":"card","reviewedAt":early,
        "rating":null,"action":"read","algorithmVersion":null,"beforeState":"{\"last_read_at\":0}",
        "afterState":after.to_string(),"details":"{}","undoneAt":null});
    let mut args = json!({"ops":[op]});
    if let (Some(target), Some(source)) = (args.as_object_mut(), extra.as_object()) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    Ok(call(db, "mobileSyncApplyOps", args)?)
}

fn conflict_record(db: &Connection) -> Result<Value, Box<dyn std::error::Error>> {
    let raw: String = db.query_row(
        "SELECT value FROM settings WHERE key GLOB 'syncConflictRecord:*' LIMIT 1",
        [],
        |r| r.get(0),
    )?;
    Ok(serde_json::from_str(&raw)?)
}

#[test]
fn apply_ops_writes_peer_device_and_keeps_old_records_without_faking() -> Test {
    fixture(|db| {
        call(
            db,
            "mobileCardSave",
            json!({"id":"card","kind":"material","title":"卡","parentId":"folder:unfiled","folderId":"folder:unfiled","tags":[],"updatedAt":1}),
        )?;
        let first = apply_reading_conflict(db, json!({}))?;
        assert_eq!(
            first["conflicts"].as_array().map(Vec::len),
            Some(1),
            "{first}"
        );
        let record = conflict_record(db)?;
        assert!(record.get("peerDeviceId").is_none());
        let listed = call(db, "mobileSyncConflictsList", json!({"limit":10}))?;
        assert_eq!(listed["schedule"][0]["peerDeviceId"], Value::Null);
        assert_eq!(listed["schedule"][0]["category"], "todo");
        assert_eq!(listed["schedule"][0]["nodeId"], "card");

        let filled = apply_reading_conflict(db, json!({"peerDeviceId":"  Peer-B  "}))?;
        assert_eq!(
            filled["conflicts"].as_array().map(Vec::len),
            Some(1),
            "{filled}"
        );
        assert_eq!(conflict_record(db)?["peerDeviceId"], "Peer-B");
        let listed = call(db, "mobileSyncConflictsList", json!({"limit":10}))?;
        assert_eq!(listed["schedule"][0]["peerDeviceId"], "peer-b");

        apply_reading_conflict(db, json!({"peerDeviceId":"peer-c"}))?;
        assert_eq!(conflict_record(db)?["peerDeviceId"], "Peer-B");
        apply_reading_conflict(db, json!({"peerDeviceId":"   "}))?;
        assert_eq!(conflict_record(db)?["peerDeviceId"], "Peer-B");
        apply_reading_conflict(db, json!({"peerDeviceId":null}))?;
        assert_eq!(conflict_record(db)?["peerDeviceId"], "Peer-B");

        for bad in [
            json!(123),
            json!(true),
            json!(["peer-d"]),
            json!({"id":"peer-d"}),
        ] {
            let error = apply_reading_conflict(db, json!({"peerDeviceId":bad.clone()}));
            assert!(error.is_err(), "应拒绝非字符串 peerDeviceId {bad}");
        }
        assert_eq!(conflict_record(db)?["peerDeviceId"], "Peer-B");
        Ok(())
    })
}
