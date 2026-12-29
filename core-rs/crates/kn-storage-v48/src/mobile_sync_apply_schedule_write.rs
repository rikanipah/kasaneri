//! 排程写入：reading_state/review_cards/标签/搁置与 day_learning 推导。
use super::checks::{get_setting_json, js_number, js_truthy, parse_js_date_ms};
use super::schedule_state::{bool_of, has_node_tag, Num, Schedule};
use crate::connection::{map_sql_err, now_millis};
use kn_domain::study_day::next_day_start_ms;
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

pub(super) fn set_node_tag(
    db: &Connection,
    node_id: &str,
    tag: &str,
    on: Option<bool>,
) -> KnResult<()> {
    match on {
        None => Ok(()),
        Some(true) => db
            .execute(
                "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,?2)",
                params![node_id, tag],
            )
            .map_err(map_sql_err)
            .map(|_| ()),
        Some(false) => db
            .execute(
                "DELETE FROM node_tags WHERE node_id=?1 AND tag=?2",
                params![node_id, tag],
            )
            .map_err(map_sql_err)
            .map(|_| ()),
    }
}

fn write_burial_deadline(db: &Connection, node_id: &str, until: Num) -> KnResult<()> {
    for sql in [
        "UPDATE reading_state SET buried_until=?1,revision=revision+1 WHERE node_id=?2 AND buried_until<>?3",
        "UPDATE review_cards SET buried_until=?1,revision=revision+1 WHERE node_id=?2 AND buried_until<>?3",
    ] {
        db.execute(sql, params![until.to_sql(), node_id, until.to_sql()])
            .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(super) fn write_burial(db: &Connection, node_id: &str, value: &Schedule) -> KnResult<()> {
    if let Some(until) = value.buried_until {
        write_burial_deadline(db, node_id, until)?;
    } else if value.buried == Some(false) && has_node_tag(db, node_id, "buried")? {
        write_burial_deadline(db, node_id, Num::Int(0))?;
    }
    set_node_tag(db, node_id, "buried", value.buried)
}

fn configured_day_start_hour(db: &Connection) -> KnResult<u32> {
    let settings = get_setting_json(db, "studySettings")?.unwrap_or(Value::Null);
    let raw = settings
        .as_object()
        .and_then(|object| object.get("dayStartHour"));
    let hour = match raw {
        None | Some(Value::Null) => 4.0,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    };
    if hour.is_finite() && (0.0..=23.0).contains(&hour) {
        Ok((hour + 0.5).floor() as u32)
    } else {
        Ok(4)
    }
}

fn parsed_day_learning(parsed: &Value) -> Option<i64> {
    let value = parsed.as_object()?.get("dayLearning")?;
    let number = value.as_f64()?;
    if number == 0.0 {
        Some(0)
    } else if number == 1.0 {
        Some(1)
    } else {
        None
    }
}

fn synced_day_learning(
    db: &Connection,
    stage: i64,
    parsed: &Value,
    known: Option<Num>,
    reviewed_at: Option<i64>,
    due_at: f64,
) -> KnResult<i64> {
    if stage != 1 && stage != 3 {
        return Ok(0);
    }
    if let Some(day) = parsed_day_learning(parsed) {
        return Ok(day);
    }
    if let Some(value) = known {
        if value.as_f64() == 0.0 {
            return Ok(0);
        }
        if value.as_f64() == 1.0 {
            return Ok(1);
        }
    }
    let Some(reviewed_at) = reviewed_at else {
        return Ok(0);
    };
    let hour = configured_day_start_hour(db)?;
    let next = next_day_start_ms(reviewed_at, hour, None)?;
    Ok(i64::from(due_at >= next as f64))
}

fn read_day_learning(
    db: &Connection,
    node_id: &str,
    stage: i64,
    state: &str,
) -> KnResult<Option<i64>> {
    db.query_row(
        "SELECT day_learning FROM review_cards WHERE node_id=?1 AND stage=?2 AND state=?3",
        params![node_id, stage, state],
        |row| row.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

fn parsed_schedule_state(state: &str) -> Value {
    serde_json::from_str(state).unwrap_or(Value::Null)
}

fn parsed_property<'a>(parsed: &'a Value, key: &str) -> Option<&'a Value> {
    parsed.as_object()?.get(key)
}

fn learning_step_from(parsed: &Value) -> i64 {
    let raw = parsed_property(parsed, "learningStep");
    let number = match raw {
        None | Some(Value::Null) => 0.0,
        Some(value) => js_number(value).unwrap_or(f64::NAN),
    };
    let floored = number.floor();
    if !floored.is_finite() || floored <= 0.0 {
        0
    } else {
        floored as i64
    }
}

fn saved_due_from(parsed: &Value) -> Option<i64> {
    let pick = |key: &str| match parsed_property(parsed, key) {
        Some(value) if !value.is_null() => parse_js_date_ms(value),
        _ => None,
    };
    pick("dueAt").or_else(|| pick("due"))
}

fn parsed_last_review(parsed: &Value) -> Option<i64> {
    match parsed_property(parsed, "lastReviewAt") {
        Some(value) if js_truthy(value) => parse_js_date_ms(value),
        _ => Some(now_millis()),
    }
}

pub(super) fn write_schedule(db: &Connection, node_id: &str, value: &Schedule) -> KnResult<()> {
    let reading = &value.reading;
    db.execute(
        "UPDATE reading_state SET enabled=?1,due_at=?2,interval_ms=?3,reps=?4,last_read_at=?5,revision=revision+1 WHERE node_id=?6",
        params![
            reading.enabled.to_sql(),
            reading.due_at.to_sql(),
            reading.interval_ms.to_sql(),
            reading.reps.to_sql(),
            reading
                .last_read_at
                .map(Num::to_sql)
                .unwrap_or(rusqlite::types::Value::Null),
            node_id
        ],
    )
    .map_err(map_sql_err)?;
    if let Some(review) = &value.review {
        let parsed = parsed_schedule_state(&review.state);
        let learning_step = learning_step_from(&parsed);
        let stage = review.stage.as_f64() as i64;
        let mut known = review.day_learning;
        if known.is_none() && (stage == 1 || stage == 3) && parsed_day_learning(&parsed).is_none() {
            known = read_day_learning(db, node_id, stage, &review.state)?.map(Num::Int);
        }
        let saved_due = saved_due_from(&parsed);
        let reviewed_at = parsed_last_review(&parsed);
        let due_at = saved_due
            .map(|value| value as f64)
            .unwrap_or_else(|| review.due_at.as_f64());
        let day_learning = synced_day_learning(db, stage, &parsed, known, reviewed_at, due_at)?;
        db.execute(
            "UPDATE review_cards SET enabled=?1,due_at=?2,stage=?3,day_learning=?4,learning_step=?5,state=?6,algorithm_version=?7,updated_at=?8,revision=revision+1 WHERE node_id=?9",
            params![
                review.enabled.to_sql(),
                review.due_at.to_sql(),
                stage,
                day_learning,
                learning_step,
                review.state,
                review.algorithm_version,
                now_millis(),
                node_id
            ],
        )
        .map_err(map_sql_err)?;
    }
    set_node_tag(db, node_id, "leech", Some(value.leech))?;
    set_node_tag(db, node_id, "later", Some(bool_of(value.later)))?;
    set_node_tag(db, node_id, "hold", value.hold)?;
    write_burial(db, node_id, value)
}
