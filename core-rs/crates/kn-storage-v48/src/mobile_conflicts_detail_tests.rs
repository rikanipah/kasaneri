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
        Temp(std::env::temp_dir().join(format!("kn-conflict-detail-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir(&folder.0)?;
    let mut lib = LibraryConn::open(&folder.0, true)?;
    f(&mut lib.conn)
}
fn card(db: &mut Connection, id: &str, kind: &str, title: &str) -> Test {
    call(
        db,
        "mobileCardSave",
        json!({"id":id,"kind":kind,"title":title,"parentId":"folder:unfiled","folderId":"folder:unfiled","tags":[],"updatedAt":1}),
    )?;
    Ok(())
}
fn version(db: &Connection, id: &str, parents: Value, body: Value) -> Test {
    db.execute(
        "INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at) VALUES(?1,'card',?2,?3,10)",
        params![id, parents.to_string(), body.to_string()],
    )?;
    Ok(())
}
fn detail(db: &mut Connection, args: Value) -> kn_kernel::KnResult<Value> {
    call(db, "mobileSyncConflictDetail", args)
}

#[test]
fn content_detail_adds_attachments_highlights_points_and_pages_branches() -> Test {
    fixture(|db| {
        card(db, "card", "topic", "题")?;
        call(
            db,
            "mobileCardSave",
            json!({"id":"card","content":"前短语后"}),
        )?;
        card(db, "child", "material", "子")?;
        let mark = json!({"quote":"短语","start":1,"ranges":[{"start":1,"end":3}]}).to_string();
        db.execute(
            "UPDATE nodes SET source_id='card',anchor=?1 WHERE id='child'",
            [&mark],
        )?;
        let local_asset = "a".repeat(64);
        let remote_asset = "b".repeat(64);
        db.execute(
            "INSERT INTO assets(id,filename,mime,size,relative_path) VALUES(?1,'本地.png','image/png',3,'x'),(?2,'图.png','image/png',4,'y')",
            params![local_asset, remote_asset],
        )?;
        db.execute(
            "INSERT INTO node_assets(node_id,asset_id) VALUES('card',?1)",
            [&local_asset],
        )?;
        let points =
            json!([{"id":"p1","name":"点一","section":"question","ranges":[{"start":1,"end":3}]}]);
        db.execute(
            "INSERT INTO settings VALUES('cardReadingPoints:card',?1)",
            [points.to_string()],
        )?;
        let local_body = json!({"title":"题","content":"前短语后","answer":""});
        version(db, "base", json!([]), local_body.clone())?;
        version(db, "l", json!(["base"]), local_body)?;
        version(
            db,
            "r1",
            json!(["base"]),
            json!({"title":"题","content":format!("前短语后改![[asset:{remote_asset}|ir-name=图.png]]"),"answer":""}),
        )?;
        version(
            db,
            "r2",
            json!(["base"]),
            json!({"title":"题","content":"另一版","answer":""}),
        )?;
        db.execute_batch(
            "INSERT INTO sync_content_pending VALUES('card');
             INSERT INTO sync_content_local VALUES('card','l','l');
             PRAGMA query_only=ON;",
        )?;
        let first = detail(db, json!({"id":"content:card"}))?;
        assert_eq!(first["id"], "content:card");
        assert_eq!(first["nodeId"], "card");
        assert_eq!(first["kind"], "content");
        assert_eq!(first["readOnly"], true);
        assert_eq!(first["localDeleted"], false);
        assert_eq!(first["localTitle"], "题");
        assert_eq!(first["localAttachments"][0]["id"], local_asset);
        assert_eq!(first["localAttachments"][0]["filename"], "本地.png");
        assert_eq!(first["localAttachments"][0]["mime"], "image/png");
        assert_eq!(first["localHighlights"][0]["quote"], "短语");
        assert_eq!(first["localHighlights"][0]["start"], 1);
        assert_eq!(first["localHighlights"][0]["targetId"], "child");
        assert_eq!(first["localReadingPoints"][0]["id"], "p1");
        assert_eq!(first["branchesTotal"], 2);
        assert_eq!(first["branches"].as_array().map(Vec::len), Some(2));
        assert_eq!(first["more"], false);
        assert_eq!(first["nextOffset"], 2);
        let branches = first["branches"].as_array().ok_or("缺少分支")?;
        assert_eq!(branches[0]["versionId"], "r1");
        assert_eq!(branches[0]["attachments"][0]["id"], remote_asset);
        assert_eq!(branches[0]["attachments"][0]["filename"], "图.png");
        assert_eq!(branches[0]["highlights"][0]["quote"], "短语");
        assert_eq!(branches[1]["versionId"], "r2");
        assert_eq!(branches[1]["attachments"], json!([]));
        assert_eq!(branches[1]["highlights"], json!([]));
        let page = detail(db, json!({"id":"content:card","offset":0,"limit":1}))?;
        assert_eq!(page["branches"].as_array().map(Vec::len), Some(1));
        assert_eq!(page["branches"][0]["versionId"], "r1");
        assert_eq!(page["more"], true);
        assert_eq!(page["nextOffset"], 1);
        let second = detail(db, json!({"id":"content:card","offset":1,"limit":1}))?;
        assert_eq!(second["branches"][0]["versionId"], "r2");
        assert_eq!(second["more"], false);
        let tail = detail(db, json!({"id":"card","offset":2}))?;
        assert_eq!(tail["id"], "content:card");
        assert_eq!(tail["branches"], json!([]));
        assert_eq!(tail["more"], false);
        for bad in [
            json!({"id":"content:card","offset":3}),
            json!({"id":"content:missing"}),
            json!({"id":"content:card","limit":0}),
            json!({"id":"content:card","limit":65}),
            json!({"id":"content:card","offset":-1}),
            json!({"id":"content:card","file":"other"}),
            json!({"id":"content:card","storageSession":1}),
            json!({"id":""}),
            json!({}),
            json!("content:card"),
        ] {
            assert!(detail(db, bad.clone()).is_err(), "应拒绝 {bad}");
        }
        Ok(())
    })
}

#[test]
fn schedule_detail_completes_pair_and_both_sides_with_paging() -> Test {
    fixture(|db| {
        card(db, "card", "topic", "卡片")?;
        db.execute(
            "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
             VALUES('r1','card',900,4,'FSRS-6','{}','{\"stability\":3.5,\"dueAt\":1900}','{}')",
            [],
        )?;
        let key = "syncConflictRecord:2026-01-01T00-00-00-000Z_aaaaaaaaaaaaaaaaaaaa.json";
        let record = json!({
            "file":"2026-01-01T00-00-00-000Z_aaaaaaaaaaaaaaaaaaaa.json",
            "at":2000,
            "peer":"",
            "archived":false,
            "detail":{
                "nodeId":"card","opId":"remote-op-1","opAt":2000,"localAt":1000,"reason":"diverged",
                "local":{
                    "id":"local-op-1","kind":"schedule","nodeId":"card","reviewedAt":1000,
                    "rating":null,"action":"snapshot","algorithmVersion":null,
                    "beforeState":"{\"stability\":2.5,\"dueAt\":1500}",
                    "afterState":"{\"stability\":2.5,\"dueAt\":1500}",
                    "details":"{\"action\":\"snapshot\"}","undoneAt":null
                },
                "incoming":{
                    "id":"remote-op-1","kind":"reading","nodeId":"card","reviewedAt":2000,
                    "rating":null,"action":"read","algorithmVersion":null,
                    "beforeState":"{\"reps\":1}",
                    "afterState":"{\"stability\":6.0,\"due\":2500}",
                    "details":"{\"category\":\"todo\"}","undoneAt":null
                },
                "localState":{"stability":2.5,"dueAt":1500}
            }
        });
        db.execute(
            "INSERT INTO settings VALUES(?1,?2)",
            params![key, record.to_string()],
        )?;
        db.execute_batch("PRAGMA query_only=ON")?;
        let full = detail(db, json!({"id":key}))?;
        assert_eq!(full["id"], key);
        assert_eq!(full["kind"], "schedule");
        assert_eq!(full["readOnly"], true);
        assert_eq!(full["nodeId"], "card");
        assert_eq!(full["title"], "卡片");
        assert_eq!(full["category"], "todo");
        assert_eq!(full["peerDeviceId"], Value::Null);
        assert_eq!(full["pair"], json!(["local-op-1", "remote-op-1"]));
        assert_eq!(full["localOpId"], "local-op-1");
        assert_eq!(full["remoteOpId"], "remote-op-1");
        assert!(full["localSummary"]
            .as_str()
            .unwrap_or_default()
            .contains("2.5"));
        assert!(full["remoteSummary"]
            .as_str()
            .unwrap_or_default()
            .contains("6.0"));
        assert_eq!(full["localHistoryTotal"], 2);
        assert_eq!(full["remoteHistoryTotal"], 1);
        let local = full["localHistory"].as_array().ok_or("缺少本机历史")?;
        assert_eq!(local[0]["id"], "local-op-1");
        assert_eq!(local[0]["category"], "operation");
        assert_eq!(local[0]["afterState"]["stability"], 2.5);
        assert_eq!(local[1]["id"], "r1");
        assert_eq!(local[1]["category"], "review");
        assert_eq!(local[1]["stability"], 3.5);
        let remote = full["remoteHistory"].as_array().ok_or("缺少对端历史")?;
        assert_eq!(remote.len(), 1);
        assert_eq!(remote[0]["id"], "remote-op-1");
        assert_eq!(remote[0]["category"], "todo");
        assert_eq!(remote[0]["action"], "read");
        assert_eq!(remote[0]["afterState"]["stability"], 6.0);
        assert_eq!(remote[0]["dueAt"], 2500);
        assert_eq!(remote[0]["details"]["category"], "todo");
        let first = detail(db, json!({"id":"card","offset":0,"limit":1}))?;
        assert_eq!(first["id"], key);
        assert_eq!(first["localHistory"].as_array().map(Vec::len), Some(1));
        assert_eq!(first["remoteHistory"].as_array().map(Vec::len), Some(1));
        assert_eq!(first["more"], true);
        assert_eq!(first["nextOffset"], 1);
        let second = detail(db, json!({"id":key,"offset":1,"limit":1}))?;
        assert_eq!(second["localHistory"][0]["id"], "r1");
        assert_eq!(second["remoteHistory"], json!([]));
        assert_eq!(second["more"], false);
        let tail = detail(db, json!({"id":key,"offset":2}))?;
        assert_eq!(tail["localHistory"], json!([]));
        assert_eq!(tail["more"], false);
        for bad in [
            json!({"id":key,"offset":3}),
            json!({"id":key,"limit":0}),
            json!({"id":key,"limit":65}),
            json!({"id":"syncConflictRecord:missing"}),
        ] {
            assert!(detail(db, bad.clone()).is_err(), "应拒绝 {bad}");
        }
        db.execute_batch("PRAGMA query_only=OFF")?;
        db.execute(
            "UPDATE settings SET value=json_set(value,'$.archived',json('true')) WHERE key=?1",
            [key],
        )?;
        assert!(detail(db, json!({"id":key})).is_err());
        assert!(detail(db, json!({"id":"card"})).is_err());
        Ok(())
    })
}

#[test]
fn schedule_detail_reports_peer_and_review_category() -> Test {
    fixture(|db| {
        card(db, "card", "topic", "卡片")?;
        let key = "syncConflictRecord:2026-01-02T00-00-00-000Z_bbbbbbbbbbbbbbbbbbbb.json";
        let record = json!({
            "file":"2026-01-02T00-00-00-000Z_bbbbbbbbbbbbbbbbbbbb.json",
            "at":3000,"peer":"","peerDeviceId":" Peer-Z ","archived":false,
            "detail":{"nodeId":"card","opId":"remote-op-2","opAt":3000,"localAt":2000,"reason":"older",
              "local":{"id":"local-op-2","kind":"fsrs","nodeId":"card","reviewedAt":2000},
              "incoming":{"id":"remote-op-2","kind":"fsrs","nodeId":"card","reviewedAt":3000}}
        });
        db.execute(
            "INSERT INTO settings VALUES(?1,?2)",
            params![key, record.to_string()],
        )?;
        db.execute_batch("PRAGMA query_only=ON")?;
        let out = detail(db, json!({"id":key}))?;
        assert_eq!(out["peerDeviceId"], "peer-z");
        assert_eq!(out["category"], "review");
        assert_eq!(out["nodeId"], "card");
        Ok(())
    })
}

#[test]
fn structure_and_setting_details_stay_read_only_and_explicit() -> Test {
    fixture(|db| {
        card(db, "card", "topic", "父卡")?;
        db.execute(
            "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id)
             VALUES('kid','card','material','子卡',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','folder:unfiled')",
            [],
        )?;
        db.execute_batch(
            "INSERT INTO review_decks(id,title,position,created_at,updated_at) VALUES('review-deck:test','牌组',1,1,1);
             INSERT INTO deck_settings VALUES('review-deck:test','{\"desiredRetention\":0.86}',10);",
        )?;
        let key = "deckOverrides:review-deck:test";
        let group = json!({"local":{"key":key,"value":{"desiredRetention":0.82}},"remote":{"key":key,"value":{"desiredRetention":0.8},"updatedAt":20}});
        db.execute(
            "INSERT INTO settings VALUES('deckSyncConflict:0.8',?)",
            [group.to_string()],
        )?;
        db.execute_batch("PRAGMA query_only=ON")?;
        let tree = detail(db, json!({"id":"structure:card"}))?;
        assert_eq!(tree["id"], "structure:card");
        assert_eq!(tree["kind"], "structure");
        assert_eq!(tree["readOnly"], true);
        assert_eq!(tree["node"]["id"], "card");
        assert_eq!(tree["node"]["parentId"], "folder:unfiled");
        assert_eq!(tree["node"]["deleted"], false);
        assert_eq!(tree["ancestors"][0]["id"], "folder:unfiled");
        assert_eq!(tree["children"][0]["id"], "kid");
        assert_eq!(tree["childrenTruncated"], false);
        for key in ["partition", "zone", "tree", "area"] {
            assert!(tree.get(key).is_none(), "不应伪造分区字段 {key}");
        }
        assert!(detail(db, json!({"id":"structure:missing"})).is_err());
        let deck = detail(db, json!({"id":"deckSyncConflict:0.8"}))?;
        assert_eq!(deck["kind"], "settings");
        assert_eq!(deck["readOnly"], true);
        assert_eq!(deck["deckId"], "review-deck:test");
        assert_eq!(deck["localValue"]["desiredRetention"], 0.86);
        assert!(
            deck.get("choiceKey").is_none(),
            "牌组暂无 Rust 整套裁决入口"
        );
        let by_id = detail(db, json!({"id":"deckSyncConflict:0.8"}))?;
        assert_eq!(by_id["id"], "deckSyncConflict:0.8");
        assert!(detail(db, json!({"id":"deckChoice:missing"})).is_err());
        assert!(detail(
            db,
            json!({"id":format!("settingChoice:{}", "0".repeat(64))})
        )
        .is_err());
        assert!(detail(db, json!({"id":"unknown-id"})).is_err());
        Ok(())
    })
}
