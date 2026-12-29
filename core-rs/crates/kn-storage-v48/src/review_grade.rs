//! 单次 FSRS 评分批次。仅在当前库事务内读取和恢复快照。
use crate::{
    connection::{map_sql_err, now_millis},
    review_queue::Context,
    study_ops::{commit_review_grade, undo_review_grade},
};
use kn_kernel::{KnError, KnResult, ReviewGradeCommitRequest, UndoReviewGradeRequest};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;
fn invalid() -> KnError {
    KnError::InvalidInput("复习状态或先修关系已改变，请重新出卡。".into())
}
fn text<'a>(v: &'a Value, k: &str) -> KnResult<&'a str> {
    v[k].as_str().filter(|x| !x.is_empty()).ok_or_else(invalid)
}
fn num(v: &Value, k: &str) -> KnResult<i64> {
    v[k].as_i64().ok_or_else(invalid)
}
fn parse(raw: &str) -> KnResult<Value> {
    serde_json::from_str(raw).map_err(|_| invalid())
}

fn snapshot(db: &Connection, id: &str) -> KnResult<Value> {
    let raw:String=db.query_row("SELECT json_object('id',n.id,'nodeRevision',n.revision,'rev',r.revision,'deck',r.review_deck_id,
 'state',r.state,'version',r.algorithm_version,'due',r.due_at,'stage',r.stage,'day',r.day_learning,'step',r.learning_step,
 'enabled',r.enabled,'buried',r.buried_until,'leech',EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='leech'),
 'buriedTag',EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='buried'),
 'origin',(SELECT value FROM settings WHERE key='todoOrigin:'||n.id),
 'reading',CASE WHEN s.node_id IS NOT NULL THEN json_object('enabled',s.enabled,'due',s.due_at,'last',s.last_read_at,
 'interval',s.interval_ms,'reps',s.reps,'buried',s.buried_until,'pos',s.reading_position,'postponed',s.postponed_at) END)
 FROM nodes n JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id
 WHERE n.id=?1 AND n.deleted_at IS NULL AND n.kind='cloze' AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold')",[id],|r|r.get(0)).map_err(map_sql_err)?;
    parse(&raw)
}

fn record(db: &Connection, group: &str, event: &str, at: i64, before: &Value) -> KnResult<()> {
    let id = text(before, "id")?;
    let after = snapshot(db, id)?;
    db.execute("INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
 VALUES(?1,?2,?3,'fsrs',?4,?5,?6)",params![event,group,id,at,before.to_string(),after.to_string()]).map_err(map_sql_err)?;
    Ok(())
}
fn leech(db: &Connection, id: &str, apply: &Value) -> KnResult<()> {
    if apply["addLeechTag"] == true {
        db.execute("INSERT OR IGNORE INTO node_tags VALUES(?1,'leech')", [id])
            .map_err(map_sql_err)?;
    }
    if apply["suspendToTodo"] == true {
        db.execute("UPDATE review_cards SET enabled=0 WHERE node_id=?1", [id])
            .map_err(map_sql_err)?;
        db.execute("INSERT INTO reading_state(node_id,due_at,enabled) VALUES(?1,?2,1)
 ON CONFLICT(node_id) DO UPDATE SET due_at=excluded.due_at,enabled=1,interval_ms=0,reps=0,last_read_at=NULL,buried_until=0,revision=revision+1",
 params![id,num(apply,"pauseDueAt")?]).map_err(map_sql_err)?;
        db.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('todoOrigin:'||?1,?2)",
            params![id, apply["pauseOrigin"].to_string()],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

fn write(
    db: &Connection,
    ctx: &Context<'_>,
    root: &Value,
    item: &Value,
    group: &str,
) -> KnResult<()> {
    let id = text(item, "id")?;
    let event = text(item, "eventId")?;
    let rating = num(item, "rating")?;
    let child = id != text(root, "id")?;
    if child
        && (rating != 1
            || root["rating"] != 1
            || !ctx
                .edges
                .iter()
                .any(|e| e.prerequisite_id == id && e.dependent_id == root["id"]))
    {
        return Err(invalid());
    }
    let before = snapshot(db, id)?;
    if !(1..=4).contains(&rating)
        || before["enabled"] != 1
        || num(&before, "buried")? > ctx.now
        || num(item, "reviewRevision")? != num(&before, "rev")?
        || num(item, "nodeRevision")? != num(&before, "nodeRevision")?
        || ctx.blocked.contains(id)
        || num(item, "reviewedAt")? != ctx.now
    {
        return Err(invalid());
    }
    let state = parse(text(item, "afterState")?)?;
    let stage = num(item, "nextStage")?;
    if !(1..=3).contains(&stage) || state["state"] != stage || num(item, "nextDueAt")? <= 0 {
        return Err(invalid());
    }
    let mut details = parse(text(item, "details")?)?;
    if !details.is_object() {
        return Err(invalid());
    }
    if child {
        details["parentEventId"] = root["eventId"].clone();
    }
    commit_review_grade(
        db,
        &ReviewGradeCommitRequest {
            node_id: id.into(),
            event_id: event.into(),
            rating,
            reviewed_at: ctx.now,
            algorithm_version: text(item, "algorithmVersion")?.into(),
            before_state: text(&before, "state")?.into(),
            after_state: state.to_string(),
            details: details.to_string(),
            next_stage: stage,
            next_due_at: num(item, "nextDueAt")?,
            day_learning: i64::from(state["dayLearning"] == 1 || state["dayLearning"] == true),
            session_id: None,
        },
    )?;
    db.execute(
        "UPDATE review_cards SET learning_step=?2,buried_until=0 WHERE node_id=?1",
        params![id, state["learningStep"].as_i64().unwrap_or(0)],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "DELETE FROM node_tags WHERE node_id=?1 AND tag='buried'",
        [id],
    )
    .map_err(map_sql_err)?;
    if !item["leechApply"].is_null() {
        leech(db, id, &item["leechApply"])?;
    }
    record(db, group, event, ctx.now, &before)?;
    db.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('review',?1)",
        [event],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
pub(super) fn grade(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let ctx = Context::new(&tx, a)?;
    let batch = a["batch"].as_array().ok_or_else(invalid)?;
    let root = batch.first().ok_or_else(invalid)?;
    let event = text(root, "eventId")?;
    let group = format!("kn-review:{event}");
    let mut seen = HashSet::new();
    for item in batch {
        if !seen.insert(text(item, "id")?) {
            return Err(invalid());
        }
        write(&tx, &ctx, root, item, &group)?;
    }
    let mut buried = vec![];
    for edge in &ctx.edges {
        let id = &edge.dependent_id;
        if edge.prerequisite_id != root["id"]
            || root["exceptParentId"] == *id
            || ctx.blocked.contains(id)
            || seen.contains(id.as_str())
        {
            continue;
        }
        let eligible:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM review_cards WHERE node_id=?1 AND enabled=1 AND buried_until<=?2 AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold'))",params![id,ctx.now],|r|r.get(0)).map_err(map_sql_err)?;
        if !eligible {
            continue;
        }
        let before = snapshot(&tx, id)?;
        let key = match num(&before, "stage")? {
            0 => "buryNew",
            2 if num(&before, "due")? >= ctx.end => continue,
            2 => "buryReview",
            _ => "buryLearning",
        };
        if ctx.settings[key] == false {
            continue;
        }
        tx.execute(
            "UPDATE review_cards SET buried_until=?2,revision=revision+1 WHERE node_id=?1",
            params![id, ctx.end],
        )
        .map_err(map_sql_err)?;
        tx.execute("INSERT OR IGNORE INTO node_tags VALUES(?1,'buried')", [id])
            .map_err(map_sql_err)?;
        record(&tx, &group, &format!("bury:{event}:{id}"), ctx.now, &before)?;
        buried.push(json!({"id":id}));
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"eventId":event,"buriedParents":buried}))
}

fn restore_side(db: &Connection, id: &str, b: &Value, c: &Value) -> KnResult<()> {
    for (field, tag) in [("buriedTag", "buried"), ("leech", "leech")] {
        if b[field] != c[field] {
            let sql = if b[field] == 1 {
                "INSERT INTO node_tags VALUES(?1,?2)"
            } else {
                "DELETE FROM node_tags WHERE node_id=?1 AND tag=?2"
            };
            db.execute(sql, [id, tag]).map_err(map_sql_err)?;
        }
    }
    if b["origin"] != c["origin"] {
        if let Some(v) = b["origin"].as_str() {
            db.execute(
                "INSERT OR REPLACE INTO settings(key,value) VALUES('todoOrigin:'||?1,?2)",
                [id, v],
            )
            .map_err(map_sql_err)?;
        } else {
            db.execute("DELETE FROM settings WHERE key='todoOrigin:'||?1", [id])
                .map_err(map_sql_err)?;
        }
    }
    if b["reading"] != c["reading"] {
        let r = &b["reading"];
        if r.is_null() {
            db.execute("DELETE FROM reading_state WHERE node_id=?1", [id])
                .map_err(map_sql_err)?;
        } else {
            db.execute("UPDATE reading_state SET enabled=?2,due_at=?3,last_read_at=?4,interval_ms=?5,reps=?6,buried_until=?7,revision=revision+1 WHERE node_id=?1",params![id,num(r,"enabled")?,num(r,"due")?,r["last"].as_i64(),num(r,"interval")?,num(r,"reps")?,num(r,"buried")?]).map_err(map_sql_err)?;
        }
    }
    Ok(())
}

pub(super) fn undo(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let event = text(a, "eventId")?;
    let group = format!("kn-review:{event}");
    let rows = {
        let mut stmt=tx.prepare("SELECT event_id,node_id,before_state,after_state,undone_at FROM hist.study_operations WHERE session_id=?1 AND kind='fsrs'").map_err(map_sql_err)?;
        let rows = stmt
            .query_map([group], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                ))
            })
            .map_err(map_sql_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)?
    };
    if !rows.iter().any(|r| r.0 == event) {
        return Err(invalid());
    }
    let now = now_millis();
    for (key, id, raw, expected, undone) in rows {
        let b = parse(&raw)?;
        let c = parse(&expected)?;
        let mut current = snapshot(&tx, &id)?;
        // 后续评分已被完整撤销时，修订号仍单调递增。校验实际排程和当前最后一条有效评价。
        current["rev"] = c["rev"].clone();
        if undone.is_some() || current != c {
            return Err(invalid());
        }
        if key.starts_with("bury:") {
            tx.execute(
                "UPDATE hist.study_operations SET undone_at=?2 WHERE event_id=?1",
                params![key, now],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE review_cards SET revision=revision+1 WHERE node_id=?1",
                [&id],
            )
            .map_err(map_sql_err)?;
        } else {
            let latest:String=tx.query_row("SELECT event_id FROM hist.review_log WHERE node_id=?1 AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1",[&id],|r|r.get(0)).map_err(map_sql_err)?;
            if latest != key
                || !undo_review_grade(
                    &tx,
                    &UndoReviewGradeRequest {
                        node_id: id.clone(),
                        event_id: key.clone(),
                        undone_at: now,
                        restore_state: text(&b, "state")?.into(),
                        restore_due_at: b["due"].as_i64().unwrap_or_default(),
                        restore_stage: num(&b, "stage")?,
                        restore_day_learning: num(&b, "day")?,
                    },
                )?
            {
                return Err(invalid());
            }
            tx.execute(
                "INSERT OR REPLACE INTO sync_op_stream(kind,event_id) VALUES('review',?1)",
                [key],
            )
            .map_err(map_sql_err)?;
        }
        tx.execute("UPDATE review_cards SET algorithm_version=?2,enabled=?3,learning_step=?4,buried_until=?5,due_at=?6 WHERE node_id=?1",params![id,text(&b,"version")?,num(&b,"enabled")?,num(&b,"step")?,num(&b,"buried")?,b["due"].as_i64()]).map_err(map_sql_err)?;
        restore_side(&tx, &id, &b, &c)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok":true}))
}
