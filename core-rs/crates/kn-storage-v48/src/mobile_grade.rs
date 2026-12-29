//! 单次待办评价与撤销。校验页面所读版本，状态、日志和同步游标同事务落库。
use crate::connection::{map_sql_err, now_millis};
use crate::mobile_effects;
use crate::study_ops::{commit_todo_grade, undo_todo_grade};
use kn_kernel::{KnError, KnResult, TodoGradeCommitRequest, UndoTodoGradeRequest};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};

fn invalid() -> KnError {
    KnError::InvalidInput("待办状态已改变，请重新打开卡片。".into())
}
fn text<'a>(a: &'a Value, k: &str) -> KnResult<&'a str> {
    a[k].as_str().filter(|v| !v.is_empty()).ok_or_else(invalid)
}
fn num(a: &Value, k: &str) -> KnResult<i64> {
    a[k].as_i64().ok_or_else(invalid)
}
fn decode(raw: String) -> KnResult<Value> {
    serde_json::from_str(&raw).map_err(|_| invalid())
}

fn state(db: &Connection, id: &str) -> KnResult<Value> {
    let raw:String=db.query_row("SELECT json_object('node_id',s.node_id,'enabled',s.enabled,'eligible',s.eligible,'due_at',s.due_at,'interval_ms',s.interval_ms,'reps',s.reps,'last_read_at',s.last_read_at,'buried_until',s.buried_until,'reading_position',s.reading_position,'revision',s.revision,'postponed_at',s.postponed_at,'folder_id',s.folder_id,'kind',n.kind,'nodeRevision',n.revision,'pending',(SELECT value FROM settings WHERE key='readingPendingGrade:'||s.node_id),'buriedTag',EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='buried'),'reviewBuried',coalesce(r.buried_until,0))
 FROM reading_state s JOIN nodes n ON n.id=s.node_id LEFT JOIN review_cards r ON r.node_id=s.node_id
 WHERE s.node_id=?1 AND n.deleted_at IS NULL AND s.eligible=1 AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold')",[id],|r|r.get(0)).map_err(map_sql_err)?;
    decode(raw)
}

pub(super) fn grade(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let id = text(a, "id")?;
    let event = text(a, "eventId")?;
    let action = text(a, "action")?;
    let source = text(a, "source")?;
    let now = num(a, "reviewedAt")?;
    let before = state(&tx, id)?;
    if before["enabled"] != 1
        || num(&before, "revision")? != num(a, "readingRevision")?
        || num(&before, "nodeRevision")? != num(a, "nodeRevision")?
        || !matches!(source, "tree" | "push")
        || num(&before, "buried_until")? > now
    {
        return Err(invalid());
    }
    if source == "push" {
        let (_, _, end, allowed) = crate::mobile_queue::window(&tx, a, now)?;
        if !allowed || num(&before, "due_at")? >= end {
            return Err(invalid());
        }
    }
    if action == "bury" {
        mobile_effects::apply(&tx, id, event, now, Some(num(a, "buriedUntil")?), false)?;
        tx.commit().map_err(map_sql_err)?;
        return Ok(json!({"ok":true,"eventId":event}));
    }
    let mut after = before.clone();
    match action {
        "read" | "later" => {
            let payload = decode(text(a, "payloadJson")?.into())?;
            if !payload["todo"].is_object()
                || num(a, "readingIntervalMs")? < 0
                || num(a, "readingReps")? < 0
            {
                return Err(invalid());
            }
            after["todo"] = payload["todo"].clone();
            after["due_at"] = json!(num(a, "nextDueAt")?);
            after["interval_ms"] = json!(num(a, "readingIntervalMs")?);
            after["reps"] = json!(num(a, "readingReps")?);
        }
        "dismiss" if before["kind"] != "cloze" => after["enabled"] = json!(0),
        _ => return Err(KnError::InvalidInput("当前卡片不支持此待办操作。".into())),
    }
    after["last_read_at"] = json!(now);
    after["revision"] = json!(num(&before, "revision")? + 1);
    after["source"] = json!(source);
    after["pending"] = Value::Null;
    for k in ["buried_until", "reviewBuried", "buriedTag"] {
        after[k] = json!(0);
    }
    commit_todo_grade(
        &tx,
        &TodoGradeCommitRequest {
            node_id: id.into(),
            event_id: event.into(),
            reviewed_at: now,
            action: action.into(),
            before_state: before.to_string(),
            after_state: after.to_string(),
            next_due_at: num(&after, "due_at")?,
            next_interval_ms: num(&after, "interval_ms")?,
            next_reps: num(&after, "reps")?,
            enabled: num(&after, "enabled")?,
            session_id: None,
        },
    )?;
    tx.execute(
        "DELETE FROM settings WHERE key='readingPendingGrade:'||?1",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "DELETE FROM node_tags WHERE node_id=?1 AND tag='buried'",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE reading_state SET buried_until=0 WHERE node_id=?1 AND buried_until<>0",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE review_cards SET buried_until=0 WHERE node_id=?1 AND buried_until<>0",
        [id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('reading',?1)",
        [event],
    )
    .map_err(map_sql_err)?;
    let mut held = false;
    if action == "later" {
        if let Some(hold) = mobile_effects::later(&tx, id)? {
            mobile_effects::apply(&tx, id, event, now, None, hold)?;
            held = hold;
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok":true,"eventId":event,"held":held}))
}

pub(super) fn undo(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let event = text(a, "eventId")?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if mobile_effects::undo(&tx, event)? {
        tx.commit().map_err(map_sql_err)?;
        return Ok(json!({"ok":true}));
    }
    let (id,b,c):(String,String,String)=tx.query_row("SELECT node_id,before_state,after_state FROM hist.reading_log WHERE event_id=?1 AND undone_at IS NULL",[event],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(map_sql_err)?;
    let before = decode(b)?;
    let after = decode(c)?;
    let current = state(&tx, &id)?;
    for (key, value) in current.as_object().ok_or_else(invalid)? {
        if after.get(key) != Some(value) {
            return Err(invalid());
        }
    }
    if !undo_todo_grade(
        &tx,
        &UndoTodoGradeRequest {
            node_id: id.clone(),
            event_id: event.into(),
            undone_at: now_millis(),
            restore_due_at: num(&before, "due_at")?,
            restore_interval_ms: num(&before, "interval_ms")?,
            restore_reps: num(&before, "reps")?,
            restore_enabled: num(&before, "enabled")?,
        },
    )? {
        return Err(invalid());
    }
    tx.execute(
        "UPDATE reading_state SET last_read_at=?2,buried_until=?3 WHERE node_id=?1",
        params![
            id,
            before["last_read_at"].as_i64(),
            num(&before, "buried_until")?
        ],
    )
    .map_err(map_sql_err)?;
    if before["buriedTag"] == 1 {
        tx.execute(
            "INSERT INTO node_tags(node_id,tag) VALUES(?1,'buried')",
            [&id],
        )
        .map_err(map_sql_err)?;
    }
    if let Some(pending) = before["pending"].as_str() {
        tx.execute(
            "INSERT INTO settings(key,value) VALUES('readingPendingGrade:'||?1,?2)",
            [&id, pending],
        )
        .map_err(map_sql_err)?;
    }
    tx.execute(
        "UPDATE review_cards SET buried_until=?2 WHERE node_id=?1 AND buried_until<>?2",
        params![id, num(&before, "reviewBuried")?],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "INSERT OR REPLACE INTO sync_op_stream(kind,event_id) VALUES('reading',?1)",
        [event],
    )
    .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{legacy_import::migrate_legacy_snapshot_json, mobile::call};

    #[test]
    fn scope_quota_conflicts_and_atomic_undo() -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut lib = crate::connection::LibraryConn::open(&path, true)?;
        let db = &mut lib.conn;
        let now = 1_700_000_000_123i64;
        let fixture = json!({
        "folders":[{"id":"parent","title":"父"},{"id":"child","parentId":"parent","title":"子"}],
        "cards":[{"id":"a","folderId":"child","readingDueAt":100,"readingLastAt":50,"readingReps":2,"priority":8},
        {"id":"b","folderId":"parent","readingDueAt":100,"priority":3},
        {"id":"c","readingDueAt":100,"priority":10}],
        "settings":{"laterThreshold":8,"laterFolders":{"parent":{"action":"tag"},"child":{"threshold":1}}}
        });
        migrate_legacy_snapshot_json(db, &fixture.to_string())?;
        let mut q = json!({"now":now,"dayStartHour":4,"tz":"Asia/Shanghai","readingPerDay":1,"folderId":"parent","deferred":[]});
        assert_eq!(
            call(db, "mobileTodoQueue", q.clone())?["items"][0]["id"],
            "a"
        );
        q["deferred"] = json!(["a"]);
        assert_eq!(
            call(db, "mobileTodoQueue", q.clone())?["items"][0]["id"],
            "b"
        );
        let (_, _, end, _) = crate::mobile_queue::window(db, &q, now)?;
        db.execute(
            "UPDATE reading_state SET due_at=?1 WHERE node_id='b'",
            [end],
        )?;
        assert_eq!(call(db, "mobileTodoQueue", q.clone())?["count"], 1);
        db.execute(
            "UPDATE reading_state SET due_at=?1 WHERE node_id='b'",
            [end - 1],
        )?;
        assert_eq!(call(db, "mobileTodoQueue", q.clone())?["count"], 2);
        db.execute("UPDATE reading_state SET due_at=100 WHERE node_id='b'", [])?;
        let before = state(db, "a")?;
        let mut a = json!({"id":"a","nodeRevision":before["nodeRevision"],"readingRevision":before["revision"],"eventId":"t","action":"later","reviewedAt":now,"source":"tree","payloadJson":"{\"todo\":{\"result\":{\"due\":1700100000000}}}","nextDueAt":now+86400000,"readingIntervalMs":86400000,"readingReps":3});
        db.execute(
            "INSERT INTO sync_op_stream(kind,event_id) VALUES('reading','t')",
            [],
        )?;
        assert!(grade(db, &a).is_err());
        assert_eq!(state(db, "a")?, before);
        assert_eq!(
            call(db, "mobileCardHistory", json!({"id":"a"}))?["counts"]["all"],
            0
        );
        db.execute("DELETE FROM sync_op_stream WHERE event_id='t'", [])?;
        assert_eq!(grade(db, &a)?["held"], false);
        assert!(call(db, "mobileCardGet", json!({"id":"a"}))?["tags"]
            .as_array()
            .is_some_and(|tags| tags.contains(&json!("later"))));
        assert_eq!(call(db, "mobileTodoQueue", q.clone())?["count"], 1);
        let meta = call(
            db,
            "mobileTodoMeta",
            json!({"nodeId":"a","lastReadAt":now,"fromMs":0,"toMs":now}),
        )?;
        assert_eq!(meta["laterCount"], 1);
        assert_eq!(meta["lastEvent"]["eventId"], "t");
        assert_eq!(meta["readingLoads"][0]["count"], 2);
        let un = json!({"eventId":"t"});
        undo(db, &un)?;
        assert!(undo(db, &un).is_err());
        let restored = state(db, "a")?;
        for key in ["due_at", "last_read_at", "interval_ms", "enabled", "reps"] {
            assert_eq!(restored[key], before[key]);
        }
        a["eventId"] = json!("p");
        a["source"] = json!("push");
        a["dayStartHour"] = json!(4);
        a["readingPerDay"] = json!(1);
        a["tz"] = json!("Asia/Shanghai");
        assert!(grade(db, &a).is_err());
        a["readingRevision"] = restored["revision"].clone();
        grade(db, &a)?;
        assert_eq!(call(db, "mobileTodoQueue", q.clone())?["count"], 0);
        q["now"] = json!(now + 86_400_000);
        assert!(call(db, "mobileTodoQueue", q)?["count"]
            .as_i64()
            .is_some_and(|n| n > 0));
        db.execute(
            "UPDATE reading_state SET revision=revision+1,due_at=123 WHERE node_id='a'",
            [],
        )?;
        assert!(undo(db, &json!({"eventId":"p"})).is_err());
        assert_eq!(state(db, "a")?["due_at"], 123);
        assert_eq!(
            call(db, "mobileTodoMeta", json!({"nodeId":"a"}))?["laterCount"],
            1
        );
        drop(lib);
        std::fs::remove_dir_all(path)?;
        Ok(())
    }
}
