//! mobileReset 隔离回归：三项重置、撤销防冲突、清除不可撤销、失败回滚与库不变量。
use crate::connection::LibraryConn;
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

type Test = Result<(), Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
const TZ: &str = "Asia/Shanghai";

fn run(f: impl FnOnce(&mut Connection) -> Test) -> Test {
    let dir = std::env::temp_dir().join(format!("kn-reset-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    let report = assert_all_db_invariants(&lib.conn)?;
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    assert!(report.ok, "不变量违例：{:?}", report.violations);
    res
}

fn save(db: &mut Connection, id: &str, kind: &str) -> Test {
    call(
        db,
        "mobileCardSave",
        json!({"id":id,"kind":kind,"title":id,"content":"问题","answer":if kind=="cloze"{"答案"}else{""},
            "parentId":"folder:unfiled","folderId":"folder:unfiled","tags":["手动"],"updatedAt":NOW}),
    )?;
    Ok(())
}

fn reset(db: &mut Connection, id: &str, op: &str, extra: Value) -> kn_kernel::KnResult<Value> {
    let mut a = json!({"id":id,"op":op,"now":NOW,"tz":TZ});
    if let (Some(dst), Some(src)) = (a.as_object_mut(), extra.as_object()) {
        dst.extend(src.clone());
    }
    call(db, "mobileReset", a)
}

fn undo(db: &mut Connection, id: &str, token: &str, now: i64) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileReset",
        json!({"id":id,"op":"undoReset","token":token,"now":now,"tz":TZ}),
    )
}

fn setting(db: &Connection, key: &str) -> Option<String> {
    db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .ok()
    .flatten()
}

fn count(db: &Connection, sql: &str, id: &str) -> rusqlite::Result<i64> {
    db.query_row(sql, [id], |r| r.get(0))
}

fn seed_settings(db: &Connection) -> Test {
    let s = json!({"dayStartHour":4,"newCardWaitDays":2,"defaultPriority":7,
        "readingInitialDays":3,"readingLaterDays":2,"newCardSortBaseDays":4,"readingPendingDays":5});
    db.execute(
        "INSERT INTO settings(key,value) VALUES('studySettings',?1) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [s.to_string()],
    )?;
    Ok(())
}

fn due(now: i64) -> kn_kernel::KnResult<i64> {
    let tz = TzSpec::Iana(TZ.into());
    offset_study_day_start(now, 4, 2, Some(&tz))
}

fn tags(card: &Value) -> Vec<String> {
    card["tags"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

const LEARNED: &str = r#"{"cardId":"c","stability":5,"difficulty":6,"state":2,"scheduleStatus":"review","dueAt":"2023-11-20T00:00:00.000Z","lastReviewAt":"2023-11-14T22:13:20.000Z","reps":4,"lapses":2,"scheduledDays":10,"learningStep":0}"#;

#[test]
fn reset_todo_resets_reading_keeps_review_history_and_undo_guards() -> Test {
    run(|db| {
        seed_settings(db)?;
        save(db, "m", "material")?;
        save(db, "c", "cloze")?;
        db.execute_batch(
            "UPDATE nodes SET priority=9 WHERE id='m';
             UPDATE reading_state SET enabled=0,due_at=111,interval_ms=5000,reps=4,last_read_at=222 WHERE node_id='m';
             INSERT INTO hist.reading_log VALUES('r1','m',100,'read','{}','{}',NULL);
             INSERT INTO sync_op_stream(kind,event_id) VALUES('reading','r1');
             INSERT INTO settings VALUES('todoOrigin:m','{\"read\":9,\"later\":9,\"sort\":9,\"paused\":true}');
             INSERT INTO settings VALUES('todoAdjustment:m','{\"x\":1}');
             INSERT INTO settings VALUES('readingPendingGrade:m','{\"a\":2}');",
        )?;
        let res = reset(db, "m", "resetTodo", json!({}))?;
        let token = res["undoToken"]
            .as_str()
            .ok_or("缺少 undoToken")?
            .to_owned();
        let card = &res["card"];
        assert_eq!(card["readingEnabled"], 1);
        assert_eq!(card["readingDueAt"], due(NOW)?);
        assert_eq!(card["readingIntervalMs"], 0);
        assert_eq!(card["readingReps"], 0);
        assert!(card["readingLastAt"].is_null());
        assert_eq!(card["priority"], 9);
        assert_eq!(card["readingOrigin"]["paused"], true);
        assert_eq!(card["readingOrigin"]["sort"], 4);
        assert_eq!(card["readingOrigin"]["read"].as_f64(), Some(3.0));
        assert_eq!(card["readingOrigin"]["pending"], 5);
        assert_eq!(tags(card), vec!["手动".to_owned()]);
        assert_eq!(setting(db, "todoAdjustment:m"), None);
        assert_eq!(setting(db, "readingPendingGrade:m"), None);
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.reading_log WHERE node_id=?",
                "m"
            )?,
            1
        );
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.study_operations WHERE node_id=?",
                "m"
            )?,
            1
        );
        let event: String = db.query_row(
            "SELECT event_id FROM hist.study_operations WHERE node_id='m'",
            [],
            |r| r.get(0),
        )?;
        assert!(event.starts_with("schedule:"));
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM sync_op_stream WHERE event_id=? AND kind='study'",
                &event
            )?,
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT json_extract(json_extract(after_state,'$.details'),'$.operation') \
                          FROM hist.study_operations WHERE node_id='m'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "reset-todo"
        );
        let history = call(db, "mobileCardHistory", json!({"id":"m"}))?;
        assert_eq!(history["rows"][0]["label"], "重置卡片待办数据");
        assert_eq!(history["rows"][0]["undone"], false);

        let restored = undo(db, "m", &token, NOW + 1000)?;
        let card = &restored["card"];
        assert_eq!(card["readingEnabled"], 0);
        assert_eq!(card["readingDueAt"], 111);
        assert_eq!(card["readingIntervalMs"], 5000);
        assert_eq!(card["readingReps"], 4);
        assert_eq!(card["readingLastAt"], 222);
        assert_eq!(card["readingOrigin"]["paused"], true);
        assert_eq!(card["readingOrigin"]["read"].as_f64(), Some(9.0));
        assert_eq!(
            setting(db, "todoAdjustment:m").and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            Some(json!({"x":1}))
        );
        assert_eq!(
            setting(db, "readingPendingGrade:m")
                .and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            Some(json!({"a":2}))
        );
        assert!(restored.get("undoToken").is_none());
        assert_eq!(count(db, "SELECT count(*) FROM hist.study_operations WHERE node_id=? AND undone_at IS NOT NULL", "m")?, 1);
        assert_eq!(count(db, "SELECT count(*) FROM hist.study_operations WHERE node_id=? AND json_extract(after_state,'$.compensation')=1", "m")?, 1);
        assert!(
            undo(db, "m", &token, NOW + 2000).is_err(),
            "撤销凭据只能使用一次"
        );

        // 后续排程变化后撤销整笔拒绝且不改动当前状态
        let again = reset(db, "m", "resetTodo", json!({}))?;
        let token2 = again["undoToken"].as_str().ok_or("缺少 undoToken")?;
        db.execute("UPDATE reading_state SET reps=9 WHERE node_id='m'", [])?;
        assert!(undo(db, "m", token2, NOW + 3000).is_err());
        assert_eq!(
            db.query_row(
                "SELECT reps FROM reading_state WHERE node_id='m'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            9
        );
        assert_eq!(count(db, "SELECT count(*) FROM hist.study_operations WHERE node_id=? AND undone_at IS NOT NULL", "m")?, 1);

        // 正在复习的检测卡仅重置待办：仍留复习，待办关闭并写新到期
        db.execute(
            "UPDATE review_cards SET enabled=1,stage=2,reps=3,state='{\"state\":2,\"reps\":3}',due_at=555 WHERE node_id='c'", [])?;
        let res = reset(db, "c", "resetTodo", json!({}))?;
        let card = &res["card"];
        assert_eq!(card["readingEnabled"], 0);
        assert_eq!(card["readingDueAt"], due(NOW)?);
        assert_eq!(card["readingReps"], 0);
        assert_eq!(card["reviewEnabled"], 1);
        assert_eq!(card["stage"], 2);
        assert_eq!(card["reviewState"]["reps"], 3);
        assert_eq!(card["reviewDueAt"], 555);

        // 留存判断卡片三项操作全部拒绝
        db.execute("INSERT INTO node_tags(node_id,tag) VALUES('m','hold')", [])?;
        for op in ["resetTodo", "resetReview", "clearAlgorithm"] {
            let err = reset(db, "m", op, json!({}))
                .err()
                .ok_or("错误地接受了无效操作")?
                .to_string();
            assert!(err.contains("留存判断"), "{op}: {err}");
        }
        db.execute("DELETE FROM node_tags WHERE node_id='m' AND tag='hold'", [])?;
        // 普通卡不支持重置复习
        let err = reset(db, "m", "resetReview", json!({}))
            .err()
            .ok_or("错误地接受了无效操作")?
            .to_string();
        assert!(err.contains("检测卡"), "{err}");
        Ok(())
    })
}

#[test]
fn reset_review_reinitializes_fsrs_keeps_identity_and_undo_restores() -> Test {
    run(|db| {
        seed_settings(db)?;
        save(db, "c", "cloze")?;
        db.execute(
            "UPDATE review_cards SET state=?1 WHERE node_id='c'",
            [LEARNED],
        )?;
        db.execute_batch(
            "UPDATE nodes SET priority=8 WHERE id='c';
             UPDATE review_cards SET enabled=1,stage=2,reps=4,lapses=2,scheduled_days=10,stability=5,difficulty=6,
               last_review_at=1700000000000,learning_step=1,day_learning=1,due_at=999 WHERE node_id='c';
             INSERT OR REPLACE INTO reading_state(node_id,enabled,due_at,interval_ms,reps,last_read_at,folder_id,eligible) VALUES('c',0,777,100,2,88,'folder:unfiled',1);
             INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES('c','leech');
             INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
               VALUES('rv1','c',100,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}');
             INSERT INTO hist.reading_log VALUES('r1','c',100,'read','{}','{}',NULL);",
        )?;
        let res = reset(db, "c", "resetReview", json!({}))?;
        let token = res["undoToken"]
            .as_str()
            .ok_or("缺少 undoToken")?
            .to_owned();
        let card = &res["card"];
        assert_eq!(card["stage"], 0);
        assert_eq!(card["reviewState"]["reps"], 0);
        assert_eq!(card["reviewState"]["lapses"], 0);
        assert_eq!(card["reviewState"]["state"], 0);
        assert_eq!(card["reviewState"]["cardId"], "c");
        assert_eq!(card["reviewState"]["scheduleStatus"], "new");
        assert_eq!(card["reviewDueAt"], NOW);
        assert_eq!(card["reviewEnabled"], 1);
        assert_eq!(card["reviewDeckId"], "review-deck:default");
        assert_eq!(card["priority"], 8);
        assert_eq!(card["readingEnabled"], 0);
        assert_eq!(card["readingDueAt"], 777);
        assert_eq!(card["readingReps"], 2);
        assert!(tags(card).contains(&"leech".to_owned()));
        assert!(tags(card).contains(&"手动".to_owned()));
        let cols: (i64, i64, f64, Option<i64>, i64, i64) = db.query_row(
            "SELECT reps,lapses,scheduled_days,last_review_at,learning_step,day_learning \
             FROM review_cards WHERE node_id='c'",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )?;
        assert_eq!(cols, (0, 0, 0.0, None, 0, 0));
        let version: String = db.query_row(
            "SELECT algorithm_version FROM review_cards WHERE node_id='c'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(version, "ts-fsrs/6.0.0:FSRS-6");
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.review_log WHERE node_id=?",
                "c"
            )?,
            1
        );
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.reading_log WHERE node_id=?",
                "c"
            )?,
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT json_extract(json_extract(after_state,'$.details'),'$.operation') \
                          FROM hist.study_operations WHERE node_id='c'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "reset-review-data"
        );

        let restored = undo(db, "c", &token, NOW + 500)?;
        let card = &restored["card"];
        assert_eq!(card["stage"], 2);
        assert_eq!(card["reviewDueAt"], 999);
        assert_eq!(card["reviewEnabled"], 1);
        assert_eq!(card["reviewState"]["reps"], 4);
        assert_eq!(card["reviewState"]["stability"].as_f64(), Some(5.0));
        let after: (String, i64, i64, f64, Option<i64>) = db.query_row(
            "SELECT state,reps,lapses,scheduled_days,last_review_at FROM review_cards WHERE node_id='c'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
        assert_eq!(after.0, LEARNED);
        assert_eq!(after.1, 4);
        assert_eq!(after.2, 2);
        assert_eq!(after.3, 10.0);
        assert_eq!(after.4, Some(NOW));
        Ok(())
    })
}

#[path = "mobile_reset_clear_tests.rs"]
mod clear_tests;
