//! 重置操作的历史/排程读写、卡片登记、清除归档与撤销凭据（对齐桌面 resets.ts 与 schedule-state）。
use super::{invalid, Study};
use crate::connection::{format_iso_utc, map_sql_err};
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use kn_domain::todo_cycle::todo_origin;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;

const FSRS_PREFIX: &str = "ts-fsrs/6.0.0:";

pub(crate) fn setting(db: &Connection, key: &str) -> KnResult<Option<String>> {
    db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(map_sql_err)
}

pub(crate) fn put(db: &Connection, key: &str, value: &str) -> KnResult<()> {
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn del(db: &Connection, key: &str) -> KnResult<()> {
    db.execute("DELETE FROM settings WHERE key=?1", [key])
        .map_err(map_sql_err)?;
    Ok(())
}

fn tag(db: &Connection, id: &str, name: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag=?2)",
        params![id, name],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn set_tag(db: &Connection, id: &str, name: &str, on: bool) -> KnResult<()> {
    if on {
        db.execute(
            "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,?2)",
            params![id, name],
        )
        .map_err(map_sql_err)?;
    } else {
        db.execute(
            "DELETE FROM node_tags WHERE node_id=?1 AND tag=?2",
            params![id, name],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(crate) fn origin(s: &Study, paused: bool) -> KnResult<Value> {
    let o = todo_origin(s.initial, s.later, s.sort, s.pending, paused);
    serde_json::to_value(o).map_err(|e| KnError::Serialization(e.to_string()))
}

pub(crate) fn local_clear_id(db: &Connection, id: &str) -> KnResult<Option<String>> {
    db.query_row(
        "SELECT event_id FROM hist.study_operations WHERE node_id=?1 \
         AND session_id='study-clear-v1' ORDER BY rowid DESC LIMIT 1",
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

fn new_state(id: &str, now: i64) -> String {
    let card = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
    let due = format_iso_utc(now);
    format!(
        r#"{{"stability":0,"difficulty":0,"state":0,"scheduleStatus":"new","dueAt":"{due}","lastReviewAt":null,"cardId":{card},"reps":0,"lapses":0,"scheduledDays":0,"learningStep":0}}"#
    )
}

pub(crate) fn fresh_review(id: &str, now: i64, enabled: i64, version: &str) -> Value {
    json!({
        "enabled": enabled,
        "due_at": now,
        "stage": 0,
        "state": new_state(id, now),
        "algorithm_version": format!("{FSRS_PREFIX}{version}"),
        "day_learning": 0,
    })
}

pub(crate) fn deck_of(db: &Connection, id: &str) -> KnResult<String> {
    Ok(db
        .query_row(
            "SELECT review_deck_id FROM review_cards WHERE node_id=?1",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .unwrap_or_else(|| "review-deck:default".to_owned()))
}

/// 按牌组继承链解析 FSRS 版本（仅 FSRS-6），对齐桌面 profiles.resolve。
pub(crate) fn deck_version(db: &Connection, deck: &str, base: &str) -> KnResult<String> {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut cur = Some(deck.to_owned());
    while let Some(id) = cur {
        if !seen.insert(id.clone()) {
            break;
        }
        cur = db
            .query_row(
                "SELECT parent_id FROM review_decks WHERE id=?1",
                [&id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(map_sql_err)?
            .flatten();
        chain.push(id);
    }
    let mut version = base.to_owned();
    for id in chain.iter().rev() {
        let raw: Option<String> = db
            .query_row(
                "SELECT overrides FROM deck_settings WHERE folder_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        if let Some(v) = raw
            .as_deref()
            .and_then(|t| serde_json::from_str::<Value>(t).ok())
        {
            if let Some(ver) = v["fsrsVersion"].as_str().filter(|s| !s.is_empty()) {
                version = ver.to_owned();
            }
        }
    }
    Ok(version)
}

fn membership_deck(db: &Connection, id: &str) -> KnResult<String> {
    let deck: Option<String> = db
        .query_row(
            "SELECT json_extract(payload,'$.containerId') FROM memory_events \
             WHERE scope='review_deck_card' AND a_id=?1 AND b_id='__membership__' AND state='on' \
             AND json_valid(payload) ORDER BY updated_at DESC,created_at DESC,event_id DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if let Some(d) = deck {
        let live: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)",
                [&d],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if live {
            return Ok(d);
        }
    }
    Ok("review-deck:default".to_owned())
}

/// 对齐桌面 registerStudyCard：检测卡缺复习行时补新卡行，缺待办行时按等待天数补建并记起点。
pub(crate) fn register(
    db: &Connection,
    id: &str,
    now: i64,
    tz: Option<&TzSpec>,
    s: &Study,
) -> KnResult<()> {
    let kind: Option<String> = db
        .query_row(
            "SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL AND kind<>'folder'",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some(kind) = kind else {
        return Err(invalid("卡片不存在。"));
    };
    let due = offset_study_day_start(now, s.hour, s.wait.max(0), tz)?;
    let mut review_enabled = false;
    if kind == "cloze" {
        let has: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM review_cards WHERE node_id=?1)",
                [id],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if !has {
            let deck = membership_deck(db, id)?;
            let version = format!("{FSRS_PREFIX}{}", deck_version(db, &deck, &s.version)?);
            let state = new_state(id, now);
            db.execute(
                "INSERT OR IGNORE INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,\
                 enabled,revision,updated_at,stage,review_deck_id,day_learning) \
                 VALUES(?1,'fsrs',?2,?3,?4,0,0,?4,0,?5,0)",
                params![id, version, state, now, deck],
            )
            .map_err(map_sql_err)?;
        }
        review_enabled = db
            .query_row(
                "SELECT enabled FROM review_cards WHERE node_id=?1",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(map_sql_err)?
            .unwrap_or(0)
            == 1;
    }
    let active = kind == "cloze" && review_enabled;
    let reading_due = if s.wait > 0 { due } else { now };
    let inserted = db
        .execute(
            "INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?1,?2,?3)",
            params![id, reading_due, if active { 0 } else { 1 }],
        )
        .map_err(map_sql_err)?;
    if inserted > 0 && setting(db, &format!("todoStartUnavailable:{id}"))?.is_none() {
        let o = origin(s, false)?;
        put(db, &format!("todoOrigin:{id}"), &o.to_string())?;
        if setting(db, &format!("todoStart:{id}"))?.is_none() && local_clear_id(db, id)?.is_none() {
            put(
                db,
                &format!("todoStart:{id}"),
                &json!({"due": reading_due, "origin": o}).to_string(),
            )?;
        }
    }
    Ok(())
}

/// 排程快照，字段与桌面 Schedule 一致，用于操作前后对照和撤销冲突判定。
pub(crate) fn schedule(db: &Connection, id: &str) -> KnResult<Value> {
    let reading: Option<(i64, i64, i64, i64, Option<i64>)> = db
        .query_row(
            "SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let (enabled, due, interval, reps, last) =
        reading.ok_or_else(|| invalid("卡片缺少待办排程。"))?;
    let review: Option<(i64, i64, i64, String, String, i64)> = db
        .query_row(
            "SELECT enabled,coalesce(due_at,0),stage,state,algorithm_version,day_learning \
             FROM review_cards WHERE node_id=?1",
            [id],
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
        )
        .optional()
        .map_err(map_sql_err)?;
    let buried = tag(db, id, "buried")?;
    let until: i64 = if buried {
        db.query_row(
            "SELECT buried_until FROM reading_state WHERE node_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .unwrap_or(0)
    } else {
        0
    };
    let mut out = json!({
        "reading": {
            "enabled": enabled, "due_at": due, "interval_ms": interval,
            "reps": reps, "last_read_at": last,
        },
        "review": match review {
            Some((en, rd, stage, state, ver, dl)) => json!({
                "enabled": en, "due_at": rd, "stage": stage,
                "state": state, "algorithm_version": ver, "day_learning": dl,
            }),
            None => Value::Null,
        },
        "leech": tag(db, id, "leech")?,
        "hold": tag(db, id, "hold")?,
        "buried": buried,
    });
    if tag(db, id, "later")? {
        out["later"] = json!(true);
    }
    if buried && until > 0 {
        out["buriedUntil"] = json!(until);
    }
    Ok(out)
}

/// 对齐桌面 writeSchedule：写回待办/复习排程、标签与搁置截止。
pub(crate) fn write_schedule(db: &Connection, id: &str, v: &Value, now: i64) -> KnResult<()> {
    let r = &v["reading"];
    db.execute(
        "UPDATE reading_state SET enabled=?2,due_at=?3,interval_ms=?4,reps=?5,last_read_at=?6,\
         revision=revision+1 WHERE node_id=?1",
        params![
            id,
            r["enabled"].as_i64().unwrap_or(1),
            r["due_at"].as_i64().unwrap_or(now),
            r["interval_ms"].as_i64().unwrap_or(0),
            r["reps"].as_i64().unwrap_or(0),
            r["last_read_at"].as_i64(),
        ],
    )
    .map_err(map_sql_err)?;
    if let Some(c) = v["review"].as_object() {
        let state = c["state"].as_str().unwrap_or("{}");
        let parsed: Value = serde_json::from_str(state).unwrap_or(Value::Null);
        let step = parsed["learningStep"]
            .as_f64()
            .filter(|x| x.is_finite() && *x >= 0.0)
            .map(|x| x.floor() as i64)
            .unwrap_or(0);
        let stage = c["stage"].as_i64().unwrap_or(0);
        let day = c["day_learning"]
            .as_i64()
            .or_else(|| parsed["dayLearning"].as_i64())
            .unwrap_or(0);
        let version = c["algorithm_version"]
            .as_str()
            .unwrap_or("ts-fsrs/6.0.0:FSRS-6");
        db.execute(
            "UPDATE review_cards SET enabled=?2,due_at=?3,stage=?4,day_learning=?5,learning_step=?6,\
             state=?7,algorithm_version=?8,updated_at=?9,revision=revision+1 WHERE node_id=?1",
            params![
                id,
                c["enabled"].as_i64().unwrap_or(0),
                c["due_at"].as_i64().unwrap_or(now),
                stage,
                day,
                step,
                state,
                version,
                now,
            ],
        )
        .map_err(map_sql_err)?;
    }
    set_tag(db, id, "leech", v["leech"] == true)?;
    set_tag(db, id, "later", v["later"] == true)?;
    set_tag(db, id, "hold", v["hold"] == true)?;
    let buried = v["buried"] == true;
    if buried {
        if let Some(until) = v["buriedUntil"].as_i64() {
            for table in ["reading_state", "review_cards"] {
                db.execute(
                    &format!(
                        "UPDATE {table} SET buried_until=?2,revision=revision+1 \
                         WHERE node_id=?1 AND buried_until<>?2"
                    ),
                    params![id, until],
                )
                .map_err(map_sql_err)?;
            }
        }
    } else {
        for table in ["reading_state", "review_cards"] {
            db.execute(
                &format!(
                    "UPDATE {table} SET buried_until=0,revision=revision+1 \
                     WHERE node_id=?1 AND buried_until<>0"
                ),
                [id],
            )
            .map_err(map_sql_err)?;
        }
    }
    set_tag(db, id, "buried", buried)
}

#[path = "mobile_reset_undo.rs"]
mod events;
pub(crate) use events::{
    clear_history, clear_todo_extras, drop_card_undo, record_clear, record_op, record_undo,
    set_origin, todo_snapshot, undo,
};
