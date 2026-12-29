use super::*;
use crate::{connection::LibraryConn, mobile::call};
type TestResult = Result<(), Box<dyn std::error::Error>>;

fn fixture(test: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let mut lib = LibraryConn::open(&dir, true)?;
    let db = &mut lib.conn;
    db.execute_batch("INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at) VALUES
 ('root',NULL,'root',1,1,1),('mid','root','mid',2,1,1),('leaf','mid','leaf',3,1,1),('other',NULL,'other',4,1,1)")?;
    for id in ["root", "leaf", "other"] {
        call(
            db,
            "mobileCardSave",
            json!({"id":id,"kind":"cloze","title":"card","folderId":"folder:unfiled","parentId":"folder:unfiled","tags":[],"updatedAt":1700000000123_i64}),
        )?;
        db.execute(
            "UPDATE review_cards SET review_deck_id=?1 WHERE node_id=?1",
            [id],
        )?;
    }
    let result = test(db);
    drop(lib);
    std::fs::remove_dir_all(dir)?;
    result
}
fn page(db: &mut Connection, deck: Option<&str>, after: i64, limit: i64) -> KnResult<Value> {
    call(
        db,
        "mobileTrainingCursor",
        json!({"deckId":deck,"sinceMs":100,"afterRowid":after,"limit":limit}),
    )
}
#[test]
fn subtree_keyset_and_plan() -> TestResult {
    fixture(|db| {
        db.execute_batch("INSERT INTO hist.review_log(rowid,event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES
 (1,'a','leaf',101,1,'ts-fsrs/6.0.0:FSRS-6','{}','{}'),
 (3,'b','other',100,2,'FSRS-6','{}','{}'),
 (4,'c','leaf',99,2,'FSRS-6','{}','{}'),
 (8,'d','root',100,4,'FSRS-6','{}','{}'),
 (9,'e','leaf',100,3,'FSRS-6','{}','{}')")?;
        let first = page(db, Some("root"), 0, 0)?;
        assert_eq!(
            first,
            json!({"rows":[{"event_id":"a","node_id":"leaf","reviewed_at":101,"rating":1,"algorithm_version":"ts-fsrs/6.0.0:FSRS-6","before_state":"{}","details":"{}"}],"hasMore":true,"nextRowid":1})
        );
        let last = page(db, Some("root"), 1, 2)?;
        assert_eq!(last["rows"][0]["event_id"], "d");
        assert_eq!(last["rows"][1]["event_id"], "e");
        assert_eq!(last["nextRowid"], 9);
        assert_eq!(last["hasMore"], false);
        let empty = json!({"rows":[],"hasMore":false,"nextRowid":null});
        assert_eq!(page(db, None, 9, 1)?, empty);
        assert_eq!(page(db, Some("missing"), 0, 10)?, empty);
        assert_eq!(
            page(db, None, 0, 10)?["rows"]
                .as_array()
                .ok_or("缺少样本数组")?
                .len(),
            4
        );
        assert!(page(db, None, -1, 10).is_err());
        db.execute("UPDATE review_decks SET deleted_at=1 WHERE id='mid'", [])?;
        assert_eq!(
            page(db, Some("root"), 0, 10)?["rows"]
                .as_array()
                .ok_or("缺少样本数组")?
                .len(),
            1
        );
        db.execute("UPDATE nodes SET deleted_at=1 WHERE id='root'", [])?;
        db.execute(
            "UPDATE review_decks SET deleted_at=1 WHERE id IN ('leaf','other')",
            [],
        )?;
        assert_eq!(page(db, None, 0, 10)?, empty);
        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {SQL}"))?
            .query_map(params![0, 100, "root", 3], |r| r.get::<_, String>(3))?
            .collect::<Result<Vec<_>, _>>()?
            .join("\n");
        assert!(
            plan.contains("SEARCH l USING INTEGER PRIMARY KEY (rowid>?)")
                && !plan.contains("USE TEMP B-TREE"),
            "{plan}"
        );
        Ok(())
    })
}
#[test]
fn training_history_and_anki() -> TestResult {
    fixture(|db| {
        for (id, before, details) in [
            ("bad", "{", "{}"),
            ("broken", "{}", "!"),
            ("array", "[]", "{}"),
            ("type", "{}", "[]"),
            ("unknown", r#"{"state":4}"#, "{}"),
            ("repeat", "{}", r#"{"shortTermRepeat":true}"#),
            ("manual", "null", r#"{"anki":{"type":4}}"#),
            ("reschedule", "null", r#"{"anki":{"type":"5"}}"#),
            ("filtered", "null", r#"{"anki":{"type":"3","factor":0}}"#),
            ("valid", "null", r#"{"anki":{"type":3,"factor":2500}}"#),
            ("state", r#"{"state":"Review"}"#, "{}"),
            ("undo", "{}", "{}"),
            ("late", "{}", "{}"),
            ("legacy", "{}", "{}"),
            ("", "{}", "{}"),
        ] {
            db.execute("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
 VALUES(?1,'leaf',CASE WHEN ?1='late' THEN 253402207200001 ELSE 253402207200000 END,3,CASE WHEN ?1='legacy' THEN 'unknown' ELSE 'anki:historical' END,?2,'null',?3,CASE WHEN ?1='undo' THEN 1 END)",params![id,before,details])?;
        }
        let p = page(db, None, 0, 2)?;
        assert_eq!(p["rows"][0]["event_id"], "valid");
        assert_eq!(p["rows"][0]["before_state"], "null");
        assert_eq!(p["rows"][1]["event_id"], "state");
        assert_eq!(p["hasMore"], false);
        Ok(())
    })
}

#[test]
fn latest_training_keyset_and_plan() -> TestResult {
    fixture(|db| {
        db.execute_batch("INSERT INTO hist.review_log(rowid,event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES
 (1,'new','leaf',102,1,'FSRS-6','{}','{}'),
 (2,'root-old','root',101,2,'FSRS-6','{}','{}'),
 (3,'cutoff','leaf',100,3,'FSRS-6','{}','{}'),
 (4,'root-new','root',101,4,'FSRS-6','{}','{}'),
 (5,'leaf','leaf',101,2,'FSRS-6','{}','{}'),
 (6,'early','root',99,3,'FSRS-6','{}','{}'),
 (7,'outside','other',103,4,'FSRS-6','{}','{}'),
 (8,'invalid','leaf',104,1,'FSRS-6','[]','{}')")?;
        let latest = |db: &mut Connection, cursor: Value, limit: i64| {
            call(
                db,
                "mobileTrainingCursor",
                json!({
                    "latest":true,"deckId":"root","sinceMs":100,"cursor":cursor,"limit":limit
                }),
            )
        };
        let first = latest(db, Value::Null, 2)?;
        assert_eq!(first["rows"][0]["event_id"], "new");
        assert_eq!(first["rows"][1]["event_id"], "root-new");
        assert_eq!(first["hasMore"], true);
        assert_eq!(
            first["nextCursor"],
            json!({"time":101,"nodeId":"root","rowid":4})
        );
        let second = latest(db, first["nextCursor"].clone(), 1)?;
        assert_eq!(second["rows"][0]["event_id"], "root-old");
        assert_eq!(second["hasMore"], true);
        assert_eq!(
            second["nextCursor"],
            json!({"time":101,"nodeId":"root","rowid":2})
        );
        let last = latest(db, second["nextCursor"].clone(), 2)?;
        assert_eq!(last["rows"][0]["event_id"], "leaf");
        assert_eq!(last["rows"][1]["event_id"], "cutoff");
        assert_eq!(last["hasMore"], false);
        assert_eq!(last.get("nextCursor"), Some(&Value::Null));
        let empty = latest(db, json!({"time":100,"nodeId":"leaf","rowid":3}), 2)?;
        assert_eq!(empty, json!({"rows":[],"hasMore":false,"nextCursor":null}));
        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {LATEST_SQL}"))?
            .query_map(params![101, 100, "root", 3, "root", 4], |r| {
                r.get::<_, String>(3)
            })?
            .collect::<Result<Vec<_>, _>>()?
            .join("\n");
        assert!(
            plan.contains("SEARCH l USING INDEX review_log_time")
                && !plan.contains("USE TEMP B-TREE"),
            "{plan}"
        );
        Ok(())
    })
}
