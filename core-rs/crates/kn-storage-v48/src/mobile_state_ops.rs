//! mobileCardStateOp 的 11 种卡片状态操作：具体 SQL 与 JSON 更新。
use crate::connection::{format_iso_utc, map_sql_err};
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, Params};
use serde_json::{json, Value};

pub(super) struct Ctx<'a> {
    pub now: i64,
    pub day_start_hour: u32,
    pub new_card_wait_days: i64,
    pub tz: Option<&'a TzSpec>,
}

const RC_OFF: &str = "UPDATE review_cards SET enabled=0, revision=revision+1 WHERE node_id=?1";
const RC_ON: &str = "UPDATE review_cards SET enabled=1, revision=revision+1 WHERE node_id=?1";
const RC_EN: &str = "UPDATE review_cards SET enabled=?2, revision=revision+1 WHERE node_id=?1";
const RC_BURY: &str =
    "UPDATE review_cards SET buried_until=?2, revision=revision+1 WHERE node_id=?1";
const RC_RESET: &str = "UPDATE review_cards SET due_at=?2, buried_until=0, stage=0, day_learning=0, learning_step=0, reps=0, lapses=0, scheduled_days=0, state='{}' WHERE node_id=?1";
const RC_DUE: &str =
    "UPDATE review_cards SET due_at=?2, buried_until=0, revision=revision+1 WHERE node_id=?1";
const RC_STATE: &str = "UPDATE review_cards SET state=?2 WHERE node_id=?1";
const RS_OFF: &str = "UPDATE reading_state SET enabled=0, revision=revision+1 WHERE node_id=?1";
const RS_ON: &str =
    "UPDATE reading_state SET enabled=1, eligible=1, revision=revision+1 WHERE node_id=?1";
const RS_EN: &str = "UPDATE reading_state SET enabled=?2, revision=revision+1 WHERE node_id=?1";
const RS_BURY: &str =
    "UPDATE reading_state SET buried_until=?2, revision=revision+1 WHERE node_id=?1";
const RS_BURY0: &str = "UPDATE reading_state SET buried_until=0 WHERE node_id=?1";
const RS_PAUSE: &str = "UPDATE reading_state SET enabled=1, eligible=1, due_at=?2, buried_until=0, interval_ms=0, reps=0, last_read_at=NULL, revision=revision+1 WHERE node_id=?1";
const RS_DUE: &str =
    "UPDATE reading_state SET due_at=?2, buried_until=0, revision=revision+1 WHERE node_id=?1";
const RS_FIELDS: &str = "UPDATE reading_state SET due_at=coalesce(?2,due_at), interval_ms=coalesce(?3,interval_ms), revision=revision+1 WHERE node_id=?1";
const ENSURE_RS: &str = "INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled,folder_id,eligible) SELECT id,?2,0,folder_id,1 FROM nodes WHERE id=?1";
const SETTING: &str = "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
const TAG_BURY: &str = "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,'buried')";
const TAG_HOLD: &str = "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,'hold')";
const TAG_DEL: &str = "DELETE FROM node_tags WHERE node_id=?1 AND tag=?2";
const DEL_PENDING: &str =
    "DELETE FROM settings WHERE key='readingPendingGrade:'||?1 OR key='todoAdjustment:'||?1";
const DEL_HOLD_SRC: &str = "DELETE FROM settings WHERE key='holdSource:'||?1";
const SET_PRIORITY: &str = "UPDATE nodes SET priority=?2 WHERE id=?1";

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

fn flag(before: &Value, key: &str) -> bool {
    before[key].as_i64().unwrap_or(0) != 0
}

fn obj(raw: &Value) -> Option<Value> {
    raw.as_str().and_then(|s| serde_json::from_str(s).ok())
}

fn ex<P: Params>(db: &Connection, sql: &str, p: P) -> KnResult<()> {
    db.execute(sql, p).map_err(map_sql_err)?;
    Ok(())
}

fn ensure_reading(db: &Connection, id: &str, due: i64) -> KnResult<()> {
    ex(db, ENSURE_RS, params![id, due])
}

fn set_setting(db: &Connection, key: &str, value: &str) -> KnResult<()> {
    ex(db, SETTING, params![key, value])
}

fn delete_tag(db: &Connection, id: &str, tag: &str) -> KnResult<()> {
    ex(db, TAG_DEL, params![id, tag])
}

fn origin_paused(before: &Value) -> bool {
    obj(&before["todo_origin"]).is_some_and(|v| v["paused"] == true)
}

fn both(db: &Connection, id: &str, before: &Value, r: &str, s: &str, v: i64) -> KnResult<()> {
    if flag(before, "has_review") {
        ex(db, r, params![id, v])?;
    }
    if flag(before, "has_reading") {
        ex(db, s, params![id, v])?;
    }
    Ok(())
}

fn opt_i64(a: &Value, key: &str) -> KnResult<Option<i64>> {
    a.get(key)
        .map(|v| {
            v.as_i64()
                .ok_or_else(|| invalid(&format!("{key} 必须是整数")))
        })
        .transpose()
}

fn clear_origin_paused(db: &Connection, id: &str) -> KnResult<()> {
    let key = format!("todoOrigin:{id}");
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [&key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    let Some(text) = raw else {
        return Ok(());
    };
    let Ok(mut origin) = serde_json::from_str::<Value>(&text) else {
        return Ok(());
    };
    if origin.is_object() && origin["paused"] == true {
        origin["paused"] = json!(false);
        set_setting(db, &key, &origin.to_string())?;
    }
    Ok(())
}

fn pause_review(db: &Connection, id: &str, before: &Value, c: &Ctx<'_>) -> KnResult<()> {
    if before["kind"] != "cloze" || flag(before, "hold") {
        return Err(invalid("仅未搁置的填空卡片可暂停复习"));
    }
    if !flag(before, "has_review") {
        return Err(invalid("卡片缺少复习记录"));
    }
    let due = offset_study_day_start(c.now, c.day_start_hour, c.new_card_wait_days, c.tz)?;
    ex(db, RC_OFF, [id])?;
    ensure_reading(db, id, due)?;
    ex(db, RS_PAUSE, params![id, due])?;
    ex(db, DEL_PENDING, [id])?;
    let mut origin = json!({"read": 1, "later": 1, "sort": 1, "paused": true});
    if let Some(prev) = obj(&before["todo_origin"]).filter(Value::is_object) {
        for key in ["read", "later", "sort"] {
            if let Some(v) = prev.get(key) {
                origin[key] = v.clone();
            }
        }
    }
    set_setting(db, &format!("todoOrigin:{id}"), &origin.to_string())
}

fn resume_review(
    db: &Connection,
    id: &str,
    before: &Value,
    a: &Value,
    c: &Ctx<'_>,
) -> KnResult<()> {
    if before["kind"] != "cloze" || flag(before, "hold") {
        return Err(invalid("仅未搁置的填空卡片可恢复复习"));
    }
    if !flag(before, "has_review") {
        return Err(invalid("卡片缺少复习记录"));
    }
    ex(db, RC_ON, [id])?;
    ensure_reading(db, id, c.now)?;
    ex(db, RS_OFF, [id])?;
    if a["memoryMode"].as_str() == Some("new") {
        ex(db, RC_RESET, params![id, c.now])?;
        ex(db, RS_BURY0, [id])?;
        delete_tag(db, id, "buried")?;
    }
    clear_origin_paused(db, id)?;
    Ok(())
}

fn pause_reading(db: &Connection, id: &str, before: &Value, c: &Ctx<'_>) -> KnResult<()> {
    if flag(before, "hold") {
        return Err(invalid("卡片已搁置，无法暂停待办"));
    }
    ensure_reading(db, id, c.now)?;
    ex(db, RS_OFF, [id])
}

fn resume_reading(db: &Connection, id: &str, before: &Value, c: &Ctx<'_>) -> KnResult<()> {
    if flag(before, "hold") {
        return Err(invalid("卡片已搁置，无法恢复待办"));
    }
    if before["kind"] == "cloze" && flag(before, "review_enabled") {
        return Err(invalid("检测卡正在复习中，不能同时启用待办"));
    }
    ensure_reading(db, id, c.now)?;
    ex(db, RS_ON, [id])
}

fn bury(db: &Connection, id: &str, before: &Value, c: &Ctx<'_>) -> KnResult<()> {
    let until = offset_study_day_start(c.now, c.day_start_hour, 1, c.tz)?;
    both(db, id, before, RC_BURY, RS_BURY, until)?;
    ex(db, TAG_BURY, [id])
}

fn unbury(db: &Connection, id: &str, before: &Value) -> KnResult<()> {
    both(db, id, before, RC_BURY, RS_BURY, 0)?;
    delete_tag(db, id, "buried")
}

fn hold(db: &Connection, id: &str, before: &Value) -> KnResult<()> {
    if flag(before, "hold") {
        return Ok(());
    }
    let cloze = before["kind"] == "cloze";
    let review = flag(before, "review_enabled");
    let reading = flag(before, "reading_enabled");
    let stage = before["review_stage"].as_i64().unwrap_or(0);
    let source = if cloze && review {
        "review"
    } else if cloze && reading && (stage > 0 || origin_paused(before)) {
        "pausedTodo"
    } else if cloze && reading {
        "todo"
    } else if cloze {
        "disabled"
    } else if reading {
        "todo"
    } else {
        "completed"
    };
    set_setting(db, &format!("holdSource:{id}"), source)?;
    both(db, id, before, RC_EN, RS_EN, 0)?;
    ex(db, TAG_HOLD, [id])
}

fn unhold(db: &Connection, id: &str, before: &Value) -> KnResult<()> {
    let source: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='holdSource:'||?1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    ex(db, DEL_HOLD_SRC, [id])?;
    if !flag(before, "hold") {
        return Ok(());
    }
    delete_tag(db, id, "hold")?;
    let cloze = before["kind"] == "cloze";
    let source = source.as_deref().unwrap_or_default();
    if source == "review" && cloze {
        ex(db, RC_ON, [id])?;
    }
    if matches!(source, "todo" | "pausedTodo") || (source == "review" && !cloze) {
        let due = before["reading_due_at"].as_i64().unwrap_or(0);
        ensure_reading(db, id, due)?;
        ex(db, RS_ON, [id])?;
    }
    Ok(())
}

fn priority(db: &Connection, id: &str, a: &Value, c: &Ctx<'_>) -> KnResult<()> {
    let value = a["priority"].as_i64().filter(|v| (0..=10).contains(v));
    let value = value.ok_or_else(|| invalid("优先级必须是 0 到 10 的整数"))?;
    ex(db, SET_PRIORITY, params![id, value])?;
    let due = opt_i64(a, "readingDueAt")?;
    let ivl = opt_i64(a, "readingIntervalMs")?;
    if due.is_some() || ivl.is_some() {
        ensure_reading(db, id, due.unwrap_or(c.now))?;
        ex(db, RS_FIELDS, params![id, due, ivl])?;
    }
    if let Some(adj) = a.get("todoAdjustment") {
        let key = format!("todoAdjustment:{id}");
        if adj.is_null() {
            ex(db, "DELETE FROM settings WHERE key=?1", [&key])?;
        } else {
            set_setting(db, &key, &adj.to_string())?;
        }
    }
    Ok(())
}

fn set_review_due(db: &Connection, id: &str, before: &Value, a: &Value) -> KnResult<()> {
    if before["kind"] != "cloze" || !flag(before, "has_review") {
        return Err(invalid("仅已加入复习的填空卡片可设置复习到期时间"));
    }
    let due = a["dueAt"].as_i64().filter(|v| *v > 0);
    let due = due.ok_or_else(|| invalid("到期时间无效"))?;
    ex(db, RC_DUE, params![id, due])?;
    if let Some(mut state) = obj(&before["review_state"]).filter(Value::is_object) {
        state["dueAt"] = json!(format_iso_utc(due));
        ex(db, RC_STATE, params![id, state.to_string()])?;
    }
    delete_tag(db, id, "buried")
}

fn set_reading_due(db: &Connection, id: &str, a: &Value) -> KnResult<()> {
    let due = a["dueAt"].as_i64().filter(|v| *v > 0);
    let due = due.ok_or_else(|| invalid("到期时间无效"))?;
    ensure_reading(db, id, due)?;
    ex(db, RS_DUE, params![id, due])?;
    delete_tag(db, id, "buried")
}

pub(super) fn apply(
    db: &Connection,
    op: &str,
    id: &str,
    before: &Value,
    a: &Value,
    c: &Ctx<'_>,
) -> KnResult<()> {
    match op {
        "pauseReview" => pause_review(db, id, before, c),
        "resumeReview" => resume_review(db, id, before, a, c),
        "pauseReading" => pause_reading(db, id, before, c),
        "resumeReading" => resume_reading(db, id, before, c),
        "bury" => bury(db, id, before, c),
        "unbury" => unbury(db, id, before),
        "hold" => hold(db, id, before),
        "unhold" => unhold(db, id, before),
        "priority" => priority(db, id, a, c),
        "setReviewDue" => set_review_due(db, id, before, a),
        "setReadingDue" => set_reading_due(db, id, a),
        _ => Err(invalid(&format!("未知卡片状态操作 {op}"))),
    }
}
