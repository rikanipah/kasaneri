//! 单卡重置的历史记录、归零及有时限的撤销。
use super::{del, invalid, origin, put, schedule, setting, write_schedule, Study};
use crate::connection::map_sql_err;
use crate::mobile_reset::receipts::{local_clear_id, retire};
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
const UNDO_KEY: &str = "mobileResetUndo";
const TTL_MS: i64 = 5 * 60 * 1000;
const MAX_ENTRIES: usize = 8;
const EXPIRED: &str = "这次操作已经无法撤销了。";
const CHANGED: &str = "卡片的排程已变化，无法撤销。";
const CLEARED: &str = "卡片已清除算法数据，旧请求已失效。";
pub(crate) fn todo_snapshot(db: &Connection, id: &str) -> KnResult<Value> {
    let mut out = Vec::with_capacity(3);
    for field in ["todoOrigin", "todoAdjustment", "readingPendingGrade"] {
        let raw = setting(db, &format!("{field}:{id}"))?;
        out.push(
            raw.and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .unwrap_or(Value::Null),
        );
    }
    Ok(Value::Array(out))
}

pub(crate) fn clear_todo_extras(db: &Connection, id: &str) -> KnResult<()> {
    for field in ["todoAdjustment", "readingPendingGrade"] {
        del(db, &format!("{field}:{id}"))?;
    }
    Ok(())
}

pub(crate) fn set_origin(db: &Connection, id: &str, s: &Study, paused: bool) -> KnResult<()> {
    put(
        db,
        &format!("todoOrigin:{id}"),
        &origin(s, paused)?.to_string(),
    )
}

pub(crate) fn record_op(
    db: &Connection,
    id: &str,
    now: i64,
    before: &Value,
    after: &Value,
    details: &Value,
    todo: Option<(&Value, &Value)>,
) -> KnResult<String> {
    let event = format!("schedule:{}", uuid::Uuid::now_v7());
    let mut envelope = json!({
        "schedule": after.to_string(),
        "details": details.to_string(),
        "localClear": local_clear_id(db, id)?,
    });
    if let Some((b, a)) = todo {
        envelope["todoBefore"] = b.clone();
        envelope["todoAfter"] = a.clone();
    }
    db.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,\
         before_state,after_state) VALUES(?1,'sync-schedule-v1',?2,'schedule',?3,?4,?5)",
        params![event, id, now, before.to_string(), envelope.to_string()],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?1)",
        [&event],
    )
    .map_err(map_sql_err)?;
    Ok(event)
}

/// 对齐桌面 retireCardHistory + clearCardStudyHistory：保留同步身份，再清空本卡历史。
pub(crate) fn clear_history(db: &Connection, id: &str) -> KnResult<()> {
    db.execute(
        "INSERT OR IGNORE INTO settings(key,value) SELECT 'clearedReviewOwner:'||event_id,\
         json_quote(node_id) FROM hist.review_log WHERE node_id=?1",
        [id],
    )
    .map_err(map_sql_err)?;
    for sql in [
        "SELECT 'review',event_id FROM hist.review_log h WHERE node_id=?1",
        "SELECT 'reading',event_id FROM hist.reading_log h WHERE node_id=?1",
        "SELECT 'study',event_id FROM hist.study_operations h WHERE node_id=?1 \
         AND session_id IN ('sync-schedule-v1','sync-priority-v1')",
    ] {
        db.execute(
            &format!(
                "INSERT OR IGNORE INTO sync_op_stream(kind,event_id) {sql} \
                AND NOT EXISTS (SELECT 1 FROM sync_op_stream s WHERE s.event_id=h.event_id)"
            ),
            [id],
        )
        .map_err(map_sql_err)?;
    }
    retire(db, id)?;
    for key in [
        "todoStart",
        "todoStartUnavailable",
        "todoBeforeUpgrade",
        "todoAdjustment",
        "readingPendingGrade",
        "kindPrior",
        "kindTransition",
        "kindPointMove",
    ] {
        del(db, &format!("{key}:{id}"))?;
    }
    db.execute(
        "UPDATE settings SET value='{\"cleared\":true}' WHERE key GLOB 'creationUndoReading:*' \
         AND CASE WHEN json_valid(value) THEN json_extract(value,'$.sourceId') END=?1",
        [id],
    )
    .map_err(map_sql_err)?;
    db.execute("DELETE FROM hist.review_log WHERE node_id=?1", [id])
        .map_err(map_sql_err)?;
    db.execute(
        "DELETE FROM hist.review_log_node_rollup WHERE node_id=?1",
        [id],
    )
    .map_err(map_sql_err)?;
    db.execute("DELETE FROM hist.reading_log WHERE node_id=?1", [id])
        .map_err(map_sql_err)?;
    db.execute("DELETE FROM hist.study_operations WHERE node_id=?1", [id])
        .map_err(map_sql_err)?;
    db.execute("DELETE FROM hist.anki_review_log WHERE node_id=?1", [id])
        .map_err(map_sql_err)?;
    db.execute(
        "UPDATE review_cards SET buried_until=0 WHERE node_id=?1",
        [id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "UPDATE reading_state SET buried_until=0 WHERE node_id=?1",
        [id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "DELETE FROM node_tags WHERE node_id=?1 AND tag IN ('leech','later')",
        [id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

/// 只留一条无快照清除记录，不进入同步事件流。
pub(crate) fn record_clear(db: &Connection, id: &str, now: i64, event: &str) -> KnResult<()> {
    let after = json!({
        "details": {"action": "clear", "category": "clear", "operation": "clear-algorithm"}
    })
    .to_string();
    let inserted = db.execute(
        "INSERT OR IGNORE INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,\
         before_state,after_state) VALUES(?1,'study-clear-v1',?2,'schedule',?3,'{}',?4)",
        params![event, id, now, after],
    )
    .map_err(map_sql_err)?;
    if inserted != 1 {
        return Err(invalid("归零水位写入失败"));
    }
    Ok(())
}

fn load_undo(db: &Connection) -> KnResult<Vec<Value>> {
    Ok(setting(db, UNDO_KEY)?
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default())
}

fn save_undo(db: &Connection, list: &[Value]) -> KnResult<()> {
    if list.is_empty() {
        del(db, UNDO_KEY)
    } else {
        put(db, UNDO_KEY, &Value::Array(list.to_vec()).to_string())
    }
}

pub(crate) fn record_undo(db: &Connection, mut entry: Value, now: i64) -> KnResult<String> {
    let token = format!("reset-{}", uuid::Uuid::now_v7().simple());
    entry["token"] = json!(token);
    entry["at"] = json!(now);
    let mut list = load_undo(db)?;
    list.retain(|item| {
        item["at"]
            .as_i64()
            .is_none_or(|at| now.saturating_sub(at) <= TTL_MS)
    });
    list.push(entry);
    if list.len() > MAX_ENTRIES {
        let drop_count = list.len() - MAX_ENTRIES;
        list.drain(0..drop_count);
    }
    save_undo(db, &list)?;
    Ok(token)
}

pub(crate) fn drop_card_undo(db: &Connection, id: &str) -> KnResult<()> {
    let mut list = load_undo(db)?;
    let before = list.len();
    list.retain(|item| item["id"].as_str() != Some(id));
    if list.len() != before {
        save_undo(db, &list)?;
    }
    Ok(())
}

fn restore_todo(db: &Connection, id: &str, saved: &Value) -> KnResult<()> {
    let fields = ["todoOrigin", "todoAdjustment", "readingPendingGrade"];
    let items = saved.as_array().map(Vec::as_slice).unwrap_or(&[]);
    for (index, field) in fields.iter().enumerate() {
        let key = format!("{field}:{id}");
        match items.get(index) {
            Some(Value::Null) | None => del(db, &key)?,
            Some(v) => put(db, &key, &v.to_string())?,
        }
    }
    Ok(())
}

/// 撤销重置：核对清除周期、后续操作与当前排程严格一致后整体恢复，并记录隐藏的补偿事件。
pub(crate) fn undo(
    db: &mut Connection,
    id: &str,
    token: Option<&str>,
    now: i64,
) -> KnResult<Value> {
    let token = token
        .filter(|t| !t.is_empty())
        .ok_or_else(|| invalid(EXPIRED))?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let mut list = load_undo(&tx)?;
    let Some(index) = list
        .iter()
        .position(|item| item["token"].as_str() == Some(token))
    else {
        return Err(invalid(EXPIRED));
    };
    let entry = list[index].clone();
    if entry["id"].as_str() != Some(id) {
        return Err(invalid(EXPIRED));
    }
    let at = entry["at"].as_i64().unwrap_or(0);
    if now < at || now.saturating_sub(at) > TTL_MS {
        return Err(invalid(EXPIRED));
    }
    let event = entry["eventId"].as_str().ok_or_else(|| invalid(EXPIRED))?;
    let row: Option<(Option<i64>,)> = tx
        .query_row(
            "SELECT undone_at FROM hist.study_operations WHERE event_id=?1 AND node_id=?2 \
             AND kind='schedule' AND session_id='sync-schedule-v1'",
            params![event, id],
            |r| Ok((r.get(0)?,)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((undone,)) = row else {
        return Err(invalid(CLEARED));
    };
    if undone.is_some() {
        return Err(invalid(EXPIRED));
    }
    if local_clear_id(&tx, id)? != entry["clearId"].as_str().map(str::to_owned) {
        return Err(invalid(CLEARED));
    }
    let live: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND deleted_at IS NULL AND kind<>'folder')",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !live {
        return Err(invalid(CHANGED));
    }
    let newer: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hist.study_operations s, hist.study_operations n \
             WHERE s.event_id=?1 AND s.node_id=?2 AND n.node_id=s.node_id AND n.rowid>s.rowid \
             AND n.undone_at IS NULL AND coalesce(CASE WHEN json_valid(n.after_state) \
             THEN json_extract(n.after_state,'$.compensation') END,0) IS NOT 1)",
            params![event, id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if newer {
        return Err(invalid(CHANGED));
    }
    let current = schedule(&tx, id)?;
    if current != entry["after"] {
        return Err(invalid(CHANGED));
    }
    let previous_todo = if entry.get("todoBefore").is_some_and(Value::is_array) {
        let current_todo = todo_snapshot(&tx, id)?;
        if current_todo != entry["todoAfter"] {
            return Err(invalid(CHANGED));
        }
        Some(current_todo)
    } else {
        None
    };
    let before = entry["before"].clone();
    write_schedule(&tx, id, &before, now)?;
    if let Some(saved) = entry.get("todoBefore") {
        restore_todo(&tx, id, saved)?;
    }
    tx.execute(
        "UPDATE hist.study_operations SET undone_at=?2 WHERE event_id=?1 AND undone_at IS NULL",
        params![event, now],
    )
    .map_err(map_sql_err)?;
    let mut details = json!({
        "action": "queue",
        "category": "operation",
        "operation": "schedule",
        "compensation": true,
    });
    if let Some(prev) = previous_todo {
        let next = todo_snapshot(&tx, id)?;
        details["todoShift"] = json!({
            "previous": {"origin": prev[0], "pending": prev[2]},
            "next": {"origin": next[0], "pending": next[2]},
        });
    }
    let comp = format!("schedule:{}", uuid::Uuid::now_v7());
    let envelope = json!({
        "schedule": before.to_string(),
        "details": details.to_string(),
        "localClear": local_clear_id(&tx, id)?,
        "compensation": true,
    });
    tx.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,\
         before_state,after_state) VALUES(?1,'sync-schedule-v1',?2,'schedule',?3,?4,?5)",
        params![comp, id, now, current.to_string(), envelope.to_string()],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?1)",
        [&comp],
    )
    .map_err(map_sql_err)?;
    list.remove(index);
    save_undo(&tx, &list)?;
    let card = crate::mobile::detail(&tx, id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"card": card}))
}
