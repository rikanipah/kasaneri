//! mobileCardStateOp 单元测试：覆盖 11 种状态操作、边界、不变量与历史记录。
use crate::connection::{format_iso_utc, LibraryConn};
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
const RC_STATE: &str = "SELECT state FROM review_cards WHERE node_id=?1";
const PRIO: &str = "SELECT priority FROM nodes WHERE id=?1";
const HIST: &str = "SELECT count(*) FROM hist.study_operations WHERE node_id=?1";
const SYNC: &str = "SELECT count(*) FROM sync_op_stream WHERE event_id LIKE ?1";
const SYNC_EV: &str = "SELECT count(*) FROM sync_op_stream WHERE event_id=?1";
const HIST_ROWS: &str = "SELECT json_array(event_id,session_id,kind,before_state,after_state) FROM hist.study_operations WHERE node_id='c' ORDER BY rowid";
const SEED_RS: &str = "INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled,folder_id,eligible) VALUES(?1,1,1,'folder:unfiled',1)";
const TAG_INS: &str = "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,?2)";
const DIS_RC: &str = "UPDATE review_cards SET enabled=0 WHERE node_id=?1";
const DIS_RS: &str = "UPDATE reading_state SET enabled=0 WHERE node_id=?1";
const SEED_SETTINGS: &str = "INSERT OR REPLACE INTO settings(key,value) VALUES('todoOrigin:c','{\"read\":3,\"later\":2,\"sort\":4}'); INSERT OR REPLACE INTO settings(key,value) VALUES('readingPendingGrade:c','1'); INSERT OR REPLACE INTO settings(key,value) VALUES('todoAdjustment:c','{}');";
const RC_STAGE2: &str = "UPDATE review_cards SET stage=2, reps=5, due_at=555 WHERE node_id='c'";
const SEED_MEM: &str = "UPDATE review_cards SET stage=2, reps=5, lapses=2, learning_step=1, day_learning=1, scheduled_days=3, state='{\"state\":2}', buried_until=999 WHERE node_id='c'; UPDATE reading_state SET buried_until=999 WHERE node_id='c'; INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES('c','buried');";
const SEED_STATE: &str = "UPDATE review_cards SET state='{\"state\":2,\"dueAt\":\"old\"}', buried_until=999 WHERE node_id='c'";
const RS_BUR_M: &str = "UPDATE reading_state SET buried_until=999 WHERE node_id='m'";

fn run(f: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
    let dir = std::env::temp_dir().join(format!("kn-mobile-state-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn save_card(db: &mut Connection, id: &str, kind: &str) -> TestResult {
    let args = json!({"id": id, "kind": kind, "title": id, "parentId": "folder:unfiled",
        "folderId": "folder:unfiled", "tags": [], "updatedAt": NOW});
    call(db, "mobileCardSave", args)?;
    Ok(())
}

fn op(db: &mut Connection, id: &str, name: &str, extra: Value) -> kn_kernel::KnResult<Value> {
    let mut args = json!({"id": id, "op": name, "now": NOW, "tz": "Asia/Shanghai"});
    if let (Some(dst), Some(src)) = (args.as_object_mut(), extra.as_object()) {
        dst.extend(src.clone());
    }
    call(db, "mobileCardStateOp", args)
}

fn n(db: &Connection, sql: &str, id: &str) -> Result<i64, rusqlite::Error> {
    db.query_row(sql, [id], |r| r.get(0))
}

fn cv(db: &Connection, table: &str, col: &str, id: &str) -> Result<i64, rusqlite::Error> {
    let sql = format!("SELECT {col} FROM {table} WHERE node_id=?1");
    db.query_row(&sql, [id], |r| r.get(0))
}

fn s(db: &Connection, key: &str) -> Option<String> {
    let sql = "SELECT value FROM settings WHERE key=?1";
    db.query_row(sql, [key], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
}

fn tag(db: &Connection, id: &str, name: &str) -> bool {
    let sql = "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag=?2)";
    db.query_row(sql, [id, name], |r| r.get(0)).unwrap_or(false)
}

fn assert_invariants(db: &Connection) -> TestResult {
    let report = assert_all_db_invariants(db)?;
    assert!(report.ok, "不变量违例：{:?}", report.violations);
    Ok(())
}

#[test]
fn priority_range_reading_fields_and_todo_adjustment() -> TestResult {
    run(|db| {
        save_card(db, "m", "material")?;
        let rev0 = cv(db, "reading_state", "revision", "m")?;
        let args = json!({"priority": 7, "readingDueAt": 12345, "readingIntervalMs": 60000,
            "todoAdjustment": {"event": "e1"}});
        let res = op(db, "m", "priority", args)?;
        assert_eq!(res["priority"], 7);
        assert_eq!(n(db, PRIO, "m")?, 7);
        assert_eq!(cv(db, "reading_state", "due_at", "m")?, 12345);
        assert_eq!(cv(db, "reading_state", "interval_ms", "m")?, 60000);
        assert_eq!(cv(db, "reading_state", "revision", "m")?, rev0 + 1);
        let adj = json!({"event": "e1"}).to_string();
        assert_eq!(s(db, "todoAdjustment:m"), Some(adj));
        let clear = json!({"priority": 0, "todoAdjustment": null});
        op(db, "m", "priority", clear)?;
        assert_eq!(n(db, PRIO, "m")?, 0);
        assert_eq!(s(db, "todoAdjustment:m"), None);
        op(db, "m", "priority", json!({"priority": 10}))?;
        assert!(op(db, "m", "priority", json!({"priority": 11})).is_err());
        assert!(op(db, "m", "priority", json!({"priority": -1})).is_err());
        assert!(op(db, "m", "priority", json!({"priority": 2.5})).is_err());
        let kept = (n(db, PRIO, "m")?, cv(db, "reading_state", "due_at", "m")?);
        assert_eq!(kept, (10, 12345));
        assert!(op(db, "m", "unknownOp", json!({})).is_err());
        assert!(op(db, "missing", "priority", json!({"priority": 5})).is_err());
        assert_invariants(db)?;
        assert_eq!(n(db, HIST, "m")?, 3);
        assert_eq!(n(db, SYNC, "schedule:op:%")?, 3);
        Ok(())
    })
}

#[test]
fn bury_and_unbury_sync_both_tables_and_tag() -> TestResult {
    run(|db| {
        save_card(db, "c", "cloze")?;
        db.execute(SEED_RS, ["c"])?;
        let tz = TzSpec::Iana("Asia/Shanghai".into());
        let until = offset_study_day_start(NOW, 4, 1, Some(&tz))?;
        assert!(until > NOW);
        let res = op(db, "c", "bury", json!({}))?;
        assert_eq!(res["reviewBuriedUntil"], until);
        assert_eq!(res["readingBuriedUntil"], until);
        assert_eq!(cv(db, "review_cards", "buried_until", "c")?, until);
        assert_eq!(cv(db, "reading_state", "buried_until", "c")?, until);
        assert!(tag(db, "c", "buried"));
        let rr = cv(db, "review_cards", "revision", "c")?;
        let sr = cv(db, "reading_state", "revision", "c")?;
        op(db, "c", "unbury", json!({}))?;
        assert_eq!(cv(db, "review_cards", "buried_until", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "buried_until", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "revision", "c")?, rr + 1);
        assert_eq!(cv(db, "reading_state", "revision", "c")?, sr + 1);
        assert!(!tag(db, "c", "buried"));
        save_card(db, "m", "material")?;
        op(db, "m", "bury", json!({}))?;
        assert_eq!(cv(db, "reading_state", "buried_until", "m")?, until);
        assert!(tag(db, "m", "buried"));
        op(db, "m", "unbury", json!({}))?;
        assert_eq!(cv(db, "reading_state", "buried_until", "m")?, 0);
        assert!(!tag(db, "m", "buried"));
        assert_invariants(db)?;
        Ok(())
    })
}

#[test]
fn hold_and_unhold_restore_each_source() -> TestResult {
    run(|db| {
        save_card(db, "r", "cloze")?;
        let res = op(db, "r", "hold", json!({}))?;
        assert_eq!(res["hold"], true);
        assert_eq!(s(db, "holdSource:r").as_deref(), Some("review"));
        assert_eq!(cv(db, "review_cards", "enabled", "r")?, 0);
        assert!(tag(db, "r", "hold"));
        op(db, "r", "hold", json!({}))?;
        assert!(op(db, "r", "pauseReview", json!({})).is_err());
        assert!(op(db, "r", "resumeReview", json!({})).is_err());
        op(db, "r", "unhold", json!({}))?;
        assert_eq!(s(db, "holdSource:r"), None);
        assert_eq!(cv(db, "review_cards", "enabled", "r")?, 1);
        assert!(!tag(db, "r", "hold"));
        save_card(db, "p", "cloze")?;
        op(db, "p", "pauseReview", json!({}))?;
        op(db, "p", "hold", json!({}))?;
        assert_eq!(s(db, "holdSource:p").as_deref(), Some("pausedTodo"));
        assert_eq!(cv(db, "reading_state", "enabled", "p")?, 0);
        op(db, "p", "unhold", json!({}))?;
        assert_eq!(cv(db, "reading_state", "enabled", "p")?, 1);
        assert_eq!(cv(db, "reading_state", "eligible", "p")?, 1);
        assert_eq!(cv(db, "review_cards", "enabled", "p")?, 0);
        save_card(db, "t", "cloze")?;
        db.execute(DIS_RC, ["t"])?;
        db.execute(SEED_RS, ["t"])?;
        op(db, "t", "hold", json!({}))?;
        assert_eq!(s(db, "holdSource:t").as_deref(), Some("todo"));
        op(db, "t", "unhold", json!({}))?;
        assert_eq!(cv(db, "reading_state", "enabled", "t")?, 1);
        save_card(db, "d", "topic")?;
        db.execute(DIS_RS, ["d"])?;
        op(db, "d", "hold", json!({}))?;
        assert_eq!(s(db, "holdSource:d").as_deref(), Some("completed"));
        op(db, "d", "unhold", json!({}))?;
        assert_eq!(cv(db, "reading_state", "enabled", "d")?, 0);
        op(db, "d", "unhold", json!({}))?;
        assert_eq!(cv(db, "reading_state", "enabled", "d")?, 0);
        assert_invariants(db)?;
        Ok(())
    })
}

#[test]
fn pause_and_resume_review_preserve_or_reset_memory() -> TestResult {
    run(|db| {
        let st = json!({"settings": {"dayStartHour": 4, "newCardWaitDays": 2}});
        call(db, "mobileSettingsSave", st)?;
        save_card(db, "c", "cloze")?;
        db.execute_batch(SEED_SETTINGS)?;
        let tz = TzSpec::Iana("Asia/Shanghai".into());
        let due = offset_study_day_start(NOW, 4, 2, Some(&tz))?;
        let res = op(db, "c", "pauseReview", json!({}))?;
        assert_eq!(res["reviewEnabled"], 0);
        assert_eq!(res["readingEnabled"], 1);
        assert_eq!(res["readingEligible"], true);
        assert_eq!(cv(db, "review_cards", "enabled", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "due_at", "c")?, due);
        assert_eq!(cv(db, "reading_state", "enabled", "c")?, 1);
        assert_eq!(cv(db, "reading_state", "eligible", "c")?, 1);
        assert_eq!(cv(db, "reading_state", "buried_until", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "interval_ms", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "reps", "c")?, 0);
        assert_eq!(s(db, "readingPendingGrade:c"), None);
        assert_eq!(s(db, "todoAdjustment:c"), None);
        let raw = s(db, "todoOrigin:c").ok_or("缺少 todoOrigin")?;
        let origin: Value = serde_json::from_str(&raw)?;
        let expect = json!({"read": 3, "later": 2, "sort": 4, "paused": true});
        assert_eq!(origin, expect);
        db.execute(RC_STAGE2, [])?;
        let res = op(db, "c", "resumeReview", json!({"memoryMode": "preserve"}))?;
        assert_eq!(res["reviewEnabled"], 1);
        assert_eq!(res["readingEnabled"], 0);
        assert_eq!(cv(db, "review_cards", "stage", "c")?, 2);
        assert_eq!(cv(db, "review_cards", "reps", "c")?, 5);
        assert_eq!(cv(db, "review_cards", "due_at", "c")?, 555);
        assert_eq!(cv(db, "reading_state", "enabled", "c")?, 0);
        db.execute_batch(SEED_MEM)?;
        op(db, "c", "resumeReview", json!({"memoryMode": "new"}))?;
        assert_eq!(cv(db, "review_cards", "due_at", "c")?, NOW);
        assert_eq!(cv(db, "review_cards", "stage", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "reps", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "lapses", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "learning_step", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "day_learning", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "scheduled_days=0", "c")?, 1);
        assert_eq!(cv(db, "review_cards", "state='{}'", "c")?, 1);
        assert_eq!(cv(db, "review_cards", "buried_until", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "buried_until", "c")?, 0);
        assert!(!tag(db, "c", "buried"));
        save_card(db, "m", "material")?;
        assert!(op(db, "m", "pauseReview", json!({})).is_err());
        assert!(op(db, "m", "resumeReview", json!({})).is_err());
        assert_invariants(db)?;
        Ok(())
    })
}

#[test]
fn set_review_and_reading_due_updates_state_and_tags() -> TestResult {
    run(|db| {
        save_card(db, "c", "cloze")?;
        db.execute_batch(SEED_STATE)?;
        db.execute(TAG_INS, ["c", "buried"])?;
        let due = 1_800_000_000_000_i64;
        op(db, "c", "setReviewDue", json!({"dueAt": due}))?;
        assert_eq!(cv(db, "review_cards", "due_at", "c")?, due);
        assert_eq!(cv(db, "review_cards", "buried_until", "c")?, 0);
        let raw = db.query_row(RC_STATE, ["c"], |r| r.get::<_, String>(0))?;
        let state: Value = serde_json::from_str(&raw)?;
        assert_eq!(state["dueAt"], format_iso_utc(due));
        assert_eq!(state["state"], 2);
        assert!(!tag(db, "c", "buried"));
        assert!(op(db, "c", "setReviewDue", json!({"dueAt": 0})).is_err());
        save_card(db, "m", "material")?;
        assert!(op(db, "m", "setReviewDue", json!({"dueAt": due})).is_err());
        let rdue = 1_900_000_000_000_i64;
        db.execute(TAG_INS, ["c", "buried"])?;
        op(db, "c", "setReadingDue", json!({"dueAt": rdue}))?;
        assert_eq!(cv(db, "reading_state", "due_at", "c")?, rdue);
        assert_eq!(cv(db, "reading_state", "buried_until", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "enabled", "c")?, 0);
        assert_eq!(cv(db, "reading_state", "eligible", "c")?, 0);
        assert!(!tag(db, "c", "buried"));
        db.execute(RS_BUR_M, [])?;
        db.execute(TAG_INS, ["m", "buried"])?;
        op(db, "m", "setReadingDue", json!({"dueAt": rdue + 1}))?;
        assert_eq!(cv(db, "reading_state", "due_at", "m")?, rdue + 1);
        assert_eq!(cv(db, "reading_state", "buried_until", "m")?, 0);
        assert!(!tag(db, "m", "buried"));
        assert!(op(db, "m", "setReadingDue", json!({"dueAt": -5})).is_err());
        assert_invariants(db)?;
        Ok(())
    })
}

#[test]
fn boundaries_guard_dual_queue_missing_review_and_origin_pause() -> TestResult {
    run(|db| {
        save_card(db, "c", "cloze")?;
        assert_eq!(cv(db, "reading_state", "enabled", "c")?, 0);
        assert_eq!(cv(db, "review_cards", "enabled", "c")?, 1);
        // 模拟旧挂载库缺少待办行，拒绝错误操作时不得顺带补建。
        db.execute("DELETE FROM reading_state WHERE node_id='c'", [])?;
        let err = op(db, "c", "resumeReading", json!({}))
            .err()
            .ok_or("复习中的检测卡不应能启用待办")?
            .to_string();
        assert!(err.contains("检测卡正在复习中"));
        let rs: Option<i64> = db
            .query_row(
                "SELECT enabled FROM reading_state WHERE node_id='c'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        assert_eq!(rs, None);
        db.execute_batch(SEED_SETTINGS)?;
        op(db, "c", "pauseReview", json!({}))?;
        let raw = s(db, "todoOrigin:c").ok_or("缺少 todoOrigin:c")?;
        let origin: Value = serde_json::from_str(&raw)?;
        assert_eq!(origin["paused"], true);
        op(db, "c", "resumeReading", json!({}))?;
        assert_eq!(cv(db, "reading_state", "enabled", "c")?, 1);
        op(db, "c", "resumeReview", json!({"memoryMode": "preserve"}))?;
        let raw = s(db, "todoOrigin:c").ok_or("缺少 todoOrigin:c")?;
        let origin: Value = serde_json::from_str(&raw)?;
        assert_eq!(origin["paused"], false);
        assert_eq!(origin["read"], 3);
        assert_eq!(origin["later"], 2);
        assert_eq!(origin["sort"], 4);
        assert_eq!(cv(db, "reading_state", "enabled", "c")?, 0);
        save_card(db, "n", "cloze")?;
        db.execute("DELETE FROM settings WHERE key='todoOrigin:n'", [])?;
        op(db, "n", "resumeReview", json!({"memoryMode": "preserve"}))?;
        assert_eq!(s(db, "todoOrigin:n"), None);
        save_card(db, "x", "cloze")?;
        db.execute("DELETE FROM review_cards WHERE node_id='x'", [])?;
        let err = op(db, "x", "pauseReview", json!({}))
            .err()
            .ok_or("缺少复习记录时 pauseReview 应失败")?
            .to_string();
        assert!(err.contains("卡片缺少复习记录"));
        let err = op(db, "x", "resumeReview", json!({}))
            .err()
            .ok_or("缺少复习记录时 resumeReview 应失败")?
            .to_string();
        assert!(err.contains("卡片缺少复习记录"));
        assert_invariants(db)?;
        Ok(())
    })
}

#[test]
fn operations_record_history_and_match_card_detail() -> TestResult {
    run(|db| {
        save_card(db, "c", "cloze")?;
        let res = op(db, "c", "pauseReview", json!({}))?;
        assert_eq!(res, call(db, "mobileCardGet", json!({"id": "c"}))?);
        op(db, "c", "priority", json!({"priority": 6}))?;
        op(db, "c", "resumeReview", json!({"memoryMode": "preserve"}))?;
        op(db, "c", "bury", json!({}))?;
        op(db, "c", "unbury", json!({}))?;
        op(db, "c", "hold", json!({}))?;
        op(db, "c", "unhold", json!({}))?;
        assert_invariants(db)?;
        let rows: Vec<String> = {
            let mut stmt = db.prepare(HIST_ROWS)?;
            let mapped = stmt.query_map([], |r| r.get(0))?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        assert_eq!(rows.len(), 7);
        for raw in &rows {
            let row: Value = serde_json::from_str(raw)?;
            let event = row[0].as_str().unwrap_or_default();
            assert!(event.starts_with("schedule:op:"));
            assert_eq!(row[1], "mobile-state-op");
            assert_eq!(row[2], "schedule");
            assert!(serde_json::from_str::<Value>(row[3].as_str().unwrap_or("")).is_ok());
            assert!(serde_json::from_str::<Value>(row[4].as_str().unwrap_or("")).is_ok());
            assert_eq!(n(db, SYNC_EV, event)?, 1);
        }
        assert_eq!(n(db, HIST, "c")?, 7);
        Ok(())
    })
}
