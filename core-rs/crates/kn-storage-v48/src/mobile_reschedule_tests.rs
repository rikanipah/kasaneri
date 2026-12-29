use crate::{connection::LibraryConn, mobile::call};
use kn_kernel::KnResult;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_086_400_000;
const OLD_DUE: i64 = 1_708_640_000_000;
const VERSION: &str = "ts-fsrs/6.0.0:FSRS-6";

struct TempLibrary(std::path::PathBuf);
impl Drop for TempLibrary {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture(test: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
    let dir = TempLibrary(std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()));
    let mut lib = LibraryConn::open(&dir.0, true)?;
    let db = &mut lib.conn;
    db.execute_batch(
        "INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at) VALUES
        ('a',NULL,'A',1,1,1),('b',NULL,'B',2,1,1)",
    )?;
    for (id, deck) in [("healthy", "a"), ("broken", "a"), ("outside", "b")] {
        seed(db, id, deck)?;
    }
    // 保留两条日志及正确的末次快照，仅破坏两次评价之间的记忆状态衔接。
    db.execute(
        "UPDATE hist.review_log SET after_state=json_set(after_state,'$.difficulty',7)
        WHERE event_id='broken-1'",
        [],
    )?;
    test(db)
}

fn seed(db: &mut Connection, id: &str, deck: &str) -> TestResult {
    call(
        db,
        "mobileCardSave",
        json!({"id":id,"kind":"cloze","title":id,"folderId":"folder:unfiled",
        "parentId":"folder:unfiled","tags":[],"updatedAt":1699800000000_i64}),
    )?;
    let new = json!({"cardId":id,"state":0,"reps":0,"lastReviewAt":null,"scheduleStatus":"new",
        "stability":0,"difficulty":0,"dueAt":"2023-11-13T22:13:20.000Z","lapses":0,"scheduledDays":0,"learningStep":0});
    let first = json!({"cardId":id,"state":2,"reps":1,"lastReviewAt":"2023-11-13T22:13:20.000Z","scheduleStatus":"review",
        "stability":1,"difficulty":5,"dueAt":"2023-11-14T22:13:20.000Z","lapses":0,"scheduledDays":1,"learningStep":0});
    let current = json!({"cardId":id,"state":2,"reps":2,"lastReviewAt":"2023-11-14T22:13:20.000Z","scheduleStatus":"review",
        "stability":5,"difficulty":5,"dueAt":"2024-02-22T22:13:20.000Z","lapses":0,"scheduledDays":100,"learningStep":0});
    for (n, at, before, after) in [
        (1, 1_699_913_600_000_i64, &new, &first),
        (2, 1_700_000_000_000_i64, &first, &current),
    ] {
        db.execute("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
            VALUES(?1,?2,?3,3,?4,?5,?6)",params![format!("{id}-{n}"),id,at,VERSION,before.to_string(),after.to_string()])?;
    }
    assert_eq!(
        db.execute(
            "UPDATE review_cards SET review_deck_id=?1,enabled=1,eligible=1,stage=2,reps=2,
        stability=5,difficulty=5,scheduled_days=100,last_review_at=1700000000000,due_at=?2,
        algorithm_version=?3,state=?4 WHERE node_id=?5",
            params![deck, OLD_DUE, VERSION, current.to_string(), id]
        )?,
        1
    );
    Ok(())
}

fn preview(db: &mut Connection, scoped: bool) -> KnResult<Value> {
    let profile = json!({"fsrsVersion":"FSRS-6","desiredRetention":0.9,"maximumInterval":36500,
        "fsrsWeights":[],"easyDays":[1,1,1,1,1,1,1]});
    let scope = if scoped { json!(["a"]) } else { Value::Null };
    let result = call(
        db,
        "mobileReschedule",
        json!({"action":"preview","now":NOW,"tz":"Asia/Shanghai",
        "hour":4,"loadBalance":false,"reviewFuzz":false,"scope":scope,"profiles":{"a":profile,"b":profile},
        "patch":{"settings":{"fsrsVersion":"FSRS-6","dayStartHour":4,"desiredRetention":0.9,"rescheduleOnChange":true},"decks":[]}}),
    )?;
    let total = &result["summary"]["total"];
    assert_eq!(total["participating"], if scoped { 1 } else { 2 });
    assert_eq!(total["skipped"], 1);
    assert_eq!(total["reasons"]["history-gap"], 1);
    assert!(!result["token"].is_null());
    Ok(result["token"].clone())
}

fn finish(db: &mut Connection, action: &str, token: &Value) -> KnResult<Value> {
    call(
        db,
        "mobileReschedule",
        json!({"action":action,"token":token,"now":NOW,"tz":"Asia/Shanghai"}),
    )
}

// 仅对本测试的小型隔离库做逐列比较，覆盖附加历史库和同步流。
fn snapshot(db: &Connection) -> rusqlite::Result<Vec<Vec<Vec<rusqlite::types::Value>>>> {
    [
        "review_cards",
        "settings",
        "hist.review_log",
        "hist.study_operations",
        "sync_op_stream",
        "archive_revision",
        "reading_state",
    ]
    .iter()
    .map(|table| {
        let fields = if *table == "review_cards" {
            "node_id,*"
        } else {
            "*"
        };
        let mut stmt = db.prepare(&format!("SELECT {fields} FROM {table} ORDER BY 1,2"))?;
        let columns = stmt.column_count();
        let rows = stmt.query_map([], |row| (0..columns).map(|i| row.get(i)).collect())?;
        rows.collect()
    })
    .collect()
}

#[test]
fn preview_all_and_cancel_never_write() -> TestResult {
    fixture(|db| {
        let before = snapshot(db)?;
        let token = preview(db, false)?;
        assert_eq!(snapshot(db)?, before);
        finish(db, "cancel", &token)?;
        assert_eq!(snapshot(db)?, before);
        assert!(finish(db, "confirm", &token).is_err());
        assert_eq!(snapshot(db)?, before);
        Ok(())
    })
}

#[test]
fn scoped_confirm_registers_schedule_once_and_skips_broken_chain() -> TestResult {
    fixture(|db| {
        let before = snapshot(db)?;
        let token = preview(db, true)?;
        assert_eq!(finish(db, "confirm", &token)?["rescheduled"], 1);
        let due: i64 = db.query_row(
            "SELECT due_at FROM review_cards WHERE node_id='healthy'",
            [],
            |r| r.get(0),
        )?;
        assert!(due < OLD_DUE);
        let registered:i64=db.query_row("SELECT count(*) FROM hist.study_operations o JOIN sync_op_stream s ON s.event_id=o.event_id
            WHERE o.node_id='healthy' AND o.kind='schedule' AND o.session_id='sync-schedule-v1' AND s.kind='study'
            AND json_extract(json_extract(o.after_state,'$.schedule'),'$.review.due_at')=?1",[due],|r|r.get(0))?;
        assert_eq!(registered, 1);
        let enabled:bool=db.query_row("SELECT json_extract(value,'$.rescheduleOnChange') FROM settings WHERE key='studySettings'",[],|r|r.get(0))?;
        assert!(enabled);
        let after = snapshot(db)?;
        for id in ["broken", "outside"] {
            let key = rusqlite::types::Value::Text(id.into());
            let index = before[0]
                .iter()
                .position(|row| row[0] == key)
                .ok_or("缺少测试卡")?;
            assert_eq!(before[0][index], after[0][index]);
        }
        assert_eq!(before[2], after[2]);
        assert!(finish(db, "confirm", &token).is_err());
        assert_eq!(snapshot(db)?, after);
        Ok(())
    })
}

#[test]
fn edited_card_invalidates_preview() -> TestResult {
    fixture(|db| {
        let token = preview(db, true)?;
        db.execute(
            "UPDATE review_cards SET revision=revision+1,due_at=due_at+86400000,
            state=json_set(state,'$.dueAt','2024-02-23T22:13:20.000Z') WHERE node_id='healthy'",
            [],
        )?;
        let edited = snapshot(db)?;
        assert!(finish(db, "confirm", &token).is_err());
        assert_eq!(snapshot(db)?, edited);
        Ok(())
    })
}

#[test]
fn second_sync_failure_rolls_back_entire_batch() -> TestResult {
    fixture(|db| {
        db.execute_batch("CREATE TEMP TRIGGER fail_second_sync BEFORE INSERT ON main.sync_op_stream
            WHEN NEW.kind='study' AND (SELECT count(*) FROM hist.study_operations WHERE session_id='sync-schedule-v1' AND reviewed_at=1700086400000)=2
            BEGIN SELECT RAISE(ABORT,'second reschedule sync'); END;")?;
        let token = preview(db, false)?;
        let before = snapshot(db)?;
        let err = finish(db, "confirm", &token)
            .err()
            .ok_or("故障注入后仍成功")?;
        assert!(err.to_string().contains("second reschedule sync"), "{err}");
        assert!(db.is_autocommit());
        assert_eq!(snapshot(db)?, before);
        Ok(())
    })
}

#[test]
fn missing_reading_state_is_never_recreated_by_rescheduling() -> TestResult {
    fixture(|db| {
        db.execute("DELETE FROM reading_state WHERE node_id='healthy'", [])?;
        let p = json!({"fsrsVersion":"FSRS-6","desiredRetention":0.9,"maximumInterval":2,"fsrsWeights":[],"easyDays":[1,1,1,1,1,1,1]});
        let v = call(
            db,
            "mobileReschedule",
            json!({"action":"preview","now":NOW,"tz":"Asia/Shanghai","hour":4,"loadBalance":true,"scope":null,"profiles":{"a":p,"b":p},"patch":{"settings":{"desiredRetention":0.9}}}),
        )?;
        assert_eq!(v["summary"]["total"]["reasons"]["invalid-state"], 1);
        assert_eq!(finish(db, "confirm", &v["token"])?["rescheduled"], 1);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM reading_state WHERE node_id='healthy'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        assert_eq!(db.query_row("SELECT json_extract(state,'$.algorithmRoundedDays') FROM review_cards WHERE node_id='outside'",[],|r|r.get::<_,i64>(0))?,2);
        Ok(())
    })
}
