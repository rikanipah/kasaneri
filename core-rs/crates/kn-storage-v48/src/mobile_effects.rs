//! 与待办评价同事务的搁置、稍后标签和留存操作。
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

fn conflict() -> KnError {
    KnError::InvalidInput("待办联动状态已改变，无法撤销。".into())
}
fn parse(raw: String) -> KnResult<Value> {
    serde_json::from_str(&raw).map_err(|_| conflict())
}

fn schedule(db: &Connection, id: &str) -> KnResult<Value> {
    let raw:String=db.query_row("SELECT json_object(
 'reading',json_object('enabled',s.enabled,'due_at',s.due_at,'interval_ms',s.interval_ms,'reps',s.reps,'last_read_at',s.last_read_at),
 'review',CASE WHEN r.node_id IS NOT NULL THEN json_object('enabled',r.enabled,'due_at',r.due_at,'stage',r.stage,'state',r.state,'algorithm_version',r.algorithm_version,'day_learning',r.day_learning) END,
 'until',s.buried_until)
 FROM reading_state s LEFT JOIN review_cards r ON r.node_id=s.node_id WHERE s.node_id=?1",[id],|r|r.get(0)).map_err(map_sql_err)?;
    let mut out = parse(raw)?;
    for tag in ["hold", "leech", "later", "buried"] {
        let present: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag=?2)",
                [id, tag],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if tag != "later" || present {
            out[tag] = json!(present);
        }
    }
    if out["buried"] == true && out["until"].as_i64().unwrap_or_default() > 0 {
        out["buriedUntil"] = out["until"].clone();
    }
    out.as_object_mut().ok_or_else(conflict)?.remove("until");
    Ok(out)
}

fn guard(db: &Connection, id: &str) -> KnResult<String> {
    db.query_row("SELECT json_array(n.revision,s.revision,s.buried_until,coalesce(r.buried_until,0),s.folder_id)
 FROM nodes n JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
 WHERE n.id=?1 AND n.deleted_at IS NULL",[id],|r|r.get(0)).map_err(map_sql_err)
}

pub(super) fn apply(
    db: &Connection,
    id: &str,
    event: &str,
    at: i64,
    until: Option<i64>,
    hold: bool,
) -> KnResult<()> {
    let before = schedule(db, id)?;
    if let Some(end) = until {
        if end <= at {
            return Err(conflict());
        }
        db.execute("INSERT OR IGNORE INTO node_tags VALUES(?1,'buried')", [id])
            .map_err(map_sql_err)?;
        db.execute(
            "UPDATE reading_state SET buried_until=?2,revision=revision+1 WHERE node_id=?1",
            params![id, end],
        )
        .map_err(map_sql_err)?;
        db.execute(
            "UPDATE review_cards SET buried_until=?2 WHERE node_id=?1",
            params![id, end],
        )
        .map_err(map_sql_err)?;
    } else {
        if before["later"] == true && !hold {
            return Ok(());
        }
        db.execute("INSERT OR IGNORE INTO node_tags VALUES(?1,'later')", [id])
            .map_err(map_sql_err)?;
        if hold {
            db.execute("INSERT INTO node_tags VALUES(?1,'hold')", [id])
                .map_err(map_sql_err)?;
            db.execute("UPDATE reading_state SET enabled=0 WHERE node_id=?1", [id])
                .map_err(map_sql_err)?;
        }
    }
    let op = format!("schedule:{event}");
    let details = json!({"action":if hold {"queue"}else{"tags"},"category":"operation","operation":"schedule","groupId":event});
    let envelope = json!({"schedule":schedule(db,id)?.to_string(),"details":details.to_string(),"todoEvent":event,"onlyBurial":until.is_some(),"guard":guard(db,id)?});
    db.execute("INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
 VALUES(?1,'sync-schedule-v1',?2,'schedule',?3,?4,?5)",params![op,id,at,before.to_string(),envelope.to_string()]).map_err(map_sql_err)?;
    db.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?1)",
        [op],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

// 若有联动，先恢复联动前状态。主评价冲突时由外层事务一并回滚。
pub(super) fn undo(db: &Connection, event: &str) -> KnResult<bool> {
    let op = format!("schedule:{event}");
    let row:Option<(String,String,String)>=db.query_row("SELECT node_id,before_state,after_state FROM hist.study_operations WHERE event_id=?1 AND undone_at IS NULL",[&op],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(map_sql_err)?;
    let Some((id, b, a)) = row else {
        return Ok(false);
    };
    let before = parse(b)?;
    let after = parse(a)?;
    if after["todoEvent"] != event
        || after["guard"] != guard(db, &id)?
        || parse(after["schedule"].as_str().ok_or_else(conflict)?.into())? != schedule(db, &id)?
    {
        return Err(conflict());
    }
    let burial = after["onlyBurial"] == true;
    if burial {
        let until = before["buriedUntil"].as_i64().unwrap_or_default();
        db.execute(
            "UPDATE reading_state SET buried_until=?2,revision=revision+1 WHERE node_id=?1",
            params![id, until],
        )
        .map_err(map_sql_err)?;
        db.execute(
            "UPDATE review_cards SET buried_until=?2 WHERE node_id=?1",
            params![id, until],
        )
        .map_err(map_sql_err)?;
        if before["buried"] != true {
            db.execute(
                "DELETE FROM node_tags WHERE node_id=?1 AND tag='buried'",
                [&id],
            )
            .map_err(map_sql_err)?;
        }
    } else {
        db.execute(
            "DELETE FROM node_tags WHERE node_id=?1 AND tag='hold'",
            [&id],
        )
        .map_err(map_sql_err)?;
        if before["later"] != true {
            db.execute(
                "DELETE FROM node_tags WHERE node_id=?1 AND tag='later'",
                [&id],
            )
            .map_err(map_sql_err)?;
        }
        db.execute(
            "UPDATE reading_state SET enabled=?2 WHERE node_id=?1",
            params![id, before["reading"]["enabled"].as_i64()],
        )
        .map_err(map_sql_err)?;
    }
    db.execute(
        "UPDATE hist.study_operations SET undone_at=?2 WHERE event_id=?1",
        params![op, now_millis()],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "INSERT OR REPLACE INTO sync_op_stream(kind,event_id) VALUES('study',?1)",
        [op],
    )
    .map_err(map_sql_err)?;
    Ok(burial)
}

// 每个字段独立沿待办文件夹向上继承，累计只算未撤销的稍后。
pub(super) fn later(db: &Connection, id: &str) -> KnResult<Option<bool>> {
    let settings = db
        .query_row(
            "SELECT value FROM settings WHERE key='studySettings'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .map(parse)
        .transpose()?
        .unwrap_or_default();
    let mut threshold = None;
    let mut action = None;
    if let Some(rules) = settings["laterFolders"].as_object() {
        let mut stmt=db.prepare("WITH RECURSIVE path(id) AS (SELECT folder_id FROM nodes WHERE id=?1 UNION SELECT n.parent_id FROM nodes n JOIN path p ON n.id=p.id WHERE n.parent_id IS NOT NULL) SELECT id FROM path WHERE id IS NOT NULL").map_err(map_sql_err)?;
        let rows = stmt
            .query_map([id], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?;
        for folder in rows {
            if let Some(rule) = rules.get(&folder.map_err(map_sql_err)?) {
                threshold = threshold.or_else(|| rule["threshold"].as_i64());
                action = action.or_else(|| rule["action"].as_str());
            }
            if threshold.is_some() && action.is_some() {
                break;
            }
        }
    }
    let n = threshold
        .or_else(|| settings["laterThreshold"].as_i64())
        .unwrap_or(8);
    if n <= 0 {
        return Ok(None);
    }
    let count = crate::mobile_queue::later_count(db, id)?;
    if count < n || (count - n) % ((n + 1) / 2) != 0 {
        return Ok(None);
    }
    Ok(Some(
        action
            .or_else(|| settings["laterAction"].as_str())
            .unwrap_or("hold")
            == "hold",
    ))
}
