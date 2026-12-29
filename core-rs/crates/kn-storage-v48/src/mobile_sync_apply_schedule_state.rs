//! 排程快照的解析、校验、读取与写入（对齐桌面 `schedule-state.ts` 与 store 排程写入）。
use super::checks::{js_truthy, MAX_SAFE_INTEGER};
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

#[derive(Clone, Copy, Debug)]
pub(super) enum Num {
    Int(i64),
    Float(f64),
}

impl Num {
    fn parse(value: &Value) -> Option<Num> {
        let number = value.as_number()?;
        if let Some(int) = number.as_i64() {
            return Some(Num::Int(int));
        }
        number.as_f64().filter(|v| v.is_finite()).map(Num::Float)
    }
    pub(super) fn as_f64(self) -> f64 {
        match self {
            Num::Int(int) => int as f64,
            Num::Float(float) => float,
        }
    }
    pub(super) fn to_value(self) -> Value {
        match self {
            Num::Int(int) => json!(int),
            Num::Float(float) => serde_json::Number::from_f64(float)
                .map(Value::Number)
                .unwrap_or(Value::Null),
        }
    }
    pub(super) fn to_sql(self) -> SqlValue {
        match self {
            Num::Int(int) => SqlValue::Integer(int),
            Num::Float(float) => {
                if float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER as f64 {
                    SqlValue::Integer(float as i64)
                } else {
                    SqlValue::Real(float)
                }
            }
        }
    }
}

impl PartialEq for Num {
    fn eq(&self, other: &Self) -> bool {
        self.as_f64() == other.as_f64()
    }
}

fn num_in(value: &Value, allowed: &[i64]) -> bool {
    Num::parse(value).is_some_and(|num| {
        allowed
            .iter()
            .any(|candidate| num.as_f64() == *candidate as f64)
    })
}

#[derive(Clone, Debug)]
pub(super) struct Reading {
    pub(super) enabled: Num,
    pub(super) due_at: Num,
    pub(super) interval_ms: Num,
    pub(super) reps: Num,
    pub(super) last_read_at: Option<Num>,
}

#[derive(Clone, Debug)]
pub(super) struct Review {
    pub(super) enabled: Num,
    pub(super) due_at: Num,
    pub(super) stage: Num,
    pub(super) state: String,
    pub(super) algorithm_version: String,
    pub(super) day_learning: Option<Num>,
}

#[derive(Clone, Debug)]
pub(super) struct Schedule {
    pub(super) reading: Reading,
    pub(super) review: Option<Review>,
    pub(super) leech: bool,
    pub(super) later: Option<bool>,
    pub(super) hold: Option<bool>,
    pub(super) buried: Option<bool>,
    pub(super) buried_until: Option<Num>,
}

fn schedule_err() -> KnError {
    KnError::InvalidInput("同步中的排程状态无效。".to_owned())
}

pub(super) fn validate_error() -> KnError {
    schedule_err()
}

fn optional_bool(value: &Value, key: &str) -> KnResult<Option<bool>> {
    match value.get(key) {
        None => Ok(None),
        Some(Value::Bool(flag)) => Ok(Some(*flag)),
        Some(_) => Err(schedule_err()),
    }
}

fn finite_num(value: Option<&Value>) -> KnResult<Num> {
    value.and_then(Num::parse).ok_or_else(schedule_err)
}

pub(super) fn validate_schedule(input: &Value) -> KnResult<Schedule> {
    let Some(object) = input.as_object() else {
        return Err(schedule_err());
    };
    let reading = object
        .get("reading")
        .and_then(Value::as_object)
        .ok_or_else(schedule_err)?;
    if !reading
        .get("enabled")
        .is_some_and(|value| num_in(value, &[0, 1]))
    {
        return Err(schedule_err());
    }
    let due_at = finite_num(reading.get("due_at"))?;
    let interval_ms = finite_num(reading.get("interval_ms"))?;
    let reps = finite_num(reading.get("reps"))?;
    let last_read_at = match reading.get("last_read_at") {
        Some(Value::Null) => None,
        Some(value) => Some(Num::parse(value).ok_or_else(schedule_err)?),
        None => return Err(schedule_err()),
    };
    if !matches!(object.get("leech"), Some(Value::Bool(_))) {
        return Err(schedule_err());
    }
    let later = optional_bool(input, "later")?;
    let hold = optional_bool(input, "hold")?;
    let buried = optional_bool(input, "buried")?;
    let buried_until = match object.get("buriedUntil") {
        None => None,
        Some(value) => {
            let until = Num::parse(value).ok_or_else(schedule_err)?;
            let valid = buried == Some(true)
                && until.as_f64().fract() == 0.0
                && until.as_f64() > 0.0
                && until.as_f64() <= 8_640_000_000_000_000.0
                && until.as_f64() <= MAX_SAFE_INTEGER as f64;
            if !valid {
                return Err(schedule_err());
            }
            Some(until)
        }
    };
    let review = match object.get("review") {
        None => return Err(schedule_err()),
        Some(Value::Null) => None,
        Some(value) => {
            let review = value.as_object().ok_or_else(schedule_err)?;
            if !review
                .get("enabled")
                .is_some_and(|value| num_in(value, &[0, 1]))
            {
                return Err(schedule_err());
            }
            if !review
                .get("stage")
                .is_some_and(|value| num_in(value, &[0, 1, 2, 3]))
            {
                return Err(schedule_err());
            }
            let due_at = finite_num(review.get("due_at"))?;
            let state = match review.get("state") {
                Some(Value::String(text)) => text.clone(),
                _ => return Err(schedule_err()),
            };
            let parsed: Value = serde_json::from_str(&state).map_err(|_| schedule_err())?;
            if !js_truthy(&parsed) {
                return Err(schedule_err());
            }
            let algorithm_version = match review.get("algorithm_version") {
                Some(Value::String(text)) => text.clone(),
                _ => return Err(schedule_err()),
            };
            let day_learning = match review.get("day_learning") {
                None => None,
                Some(value) => {
                    if !num_in(value, &[0, 1]) {
                        return Err(schedule_err());
                    }
                    Num::parse(value)
                }
            };
            Some(Review {
                enabled: Num::parse(review.get("enabled").unwrap_or(&Value::Null))
                    .ok_or_else(schedule_err)?,
                due_at,
                stage: Num::parse(review.get("stage").unwrap_or(&Value::Null))
                    .ok_or_else(schedule_err)?,
                state,
                algorithm_version,
                day_learning,
            })
        }
    };
    Ok(Schedule {
        reading: Reading {
            enabled: Num::parse(reading.get("enabled").unwrap_or(&Value::Null))
                .ok_or_else(schedule_err)?,
            due_at,
            interval_ms,
            reps,
            last_read_at,
        },
        review,
        leech: matches!(object.get("leech"), Some(Value::Bool(true))),
        later,
        hold,
        buried,
        buried_until,
    })
}

pub(super) fn bool_of(value: Option<bool>) -> bool {
    value.unwrap_or(false)
}

pub(super) fn same_tag(a: Option<bool>, b: Option<bool>) -> bool {
    match (a, b) {
        (None, _) | (_, None) => true,
        (Some(left), Some(right)) => left == right,
    }
}

pub(super) fn same_review_progress(a: Option<&Review>, b: Option<&Review>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.stage == b.stage
                && (a.stage.as_f64() == 0.0
                    || (a.state == b.state
                        && a.due_at == b.due_at
                        && a.algorithm_version == b.algorithm_version))
        }
        _ => false,
    }
}

pub(super) fn same_reading_progress(a: &Reading, b: &Reading) -> bool {
    a.reps == b.reps
        && a.interval_ms == b.interval_ms
        && a.last_read_at == b.last_read_at
        && (a.last_read_at.is_none() || a.due_at == b.due_at)
}

pub(super) fn same_schedule(a: &Schedule, b: &Schedule) -> bool {
    a.leech == b.leech
        && bool_of(a.later) == bool_of(b.later)
        && same_tag(a.hold, b.hold)
        && same_tag(a.buried, b.buried)
        && a.review.as_ref().map(|r| r.enabled) == b.review.as_ref().map(|r| r.enabled)
        && a.reading.enabled == b.reading.enabled
        && same_review_progress(a.review.as_ref(), b.review.as_ref())
        && same_reading_progress(&a.reading, &b.reading)
}

impl Schedule {
    fn reading_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("enabled".into(), self.reading.enabled.to_value());
        map.insert("due_at".into(), self.reading.due_at.to_value());
        map.insert("interval_ms".into(), self.reading.interval_ms.to_value());
        map.insert("reps".into(), self.reading.reps.to_value());
        map.insert(
            "last_read_at".into(),
            self.reading
                .last_read_at
                .map(Num::to_value)
                .unwrap_or(Value::Null),
        );
        Value::Object(map)
    }
    fn review_value(review: &Review) -> Value {
        let mut map = Map::new();
        map.insert("enabled".into(), review.enabled.to_value());
        map.insert("due_at".into(), review.due_at.to_value());
        map.insert("stage".into(), review.stage.to_value());
        map.insert("state".into(), json!(review.state));
        map.insert("algorithm_version".into(), json!(review.algorithm_version));
        if let Some(day_learning) = review.day_learning {
            map.insert("day_learning".into(), day_learning.to_value());
        }
        Value::Object(map)
    }
    pub(super) fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("reading".into(), self.reading_value());
        map.insert(
            "review".into(),
            self.review
                .as_ref()
                .map(Schedule::review_value)
                .unwrap_or(Value::Null),
        );
        map.insert("leech".into(), json!(self.leech));
        if self.later == Some(true) {
            map.insert("later".into(), json!(true));
        }
        map.insert("hold".into(), json!(bool_of(self.hold)));
        map.insert("buried".into(), json!(bool_of(self.buried)));
        if self.buried == Some(true) {
            if let Some(until) = self.buried_until {
                if until.as_f64() != 0.0 {
                    map.insert("buriedUntil".into(), until.to_value());
                }
            }
        }
        Value::Object(map)
    }
    pub(super) fn to_json_string(&self) -> KnResult<String> {
        serde_json::to_string(&self.to_value())
            .map_err(|err| KnError::Serialization(err.to_string()))
    }
    pub(super) fn review_day_learning(&self) -> Option<Num> {
        self.review.as_ref().and_then(|review| review.day_learning)
    }
    pub(super) fn buried_until_num(&self) -> Option<Num> {
        self.buried_until
    }
}

pub(super) fn has_node_tag(db: &Connection, node_id: &str, tag: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag=?2)",
        params![node_id, tag],
        |row| row.get(0),
    )
    .map_err(map_sql_err)
}

pub(super) fn read_schedule(db: &Connection, node_id: &str) -> KnResult<Option<Schedule>> {
    let reading = db
        .query_row(
            "SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?1",
            [node_id],
            |row| {
                Ok(Reading {
                    enabled: Num::Int(row.get(0)?),
                    due_at: Num::Int(row.get(1)?),
                    interval_ms: Num::Int(row.get(2)?),
                    reps: Num::Int(row.get(3)?),
                    last_read_at: row.get::<_, Option<i64>>(4)?.map(Num::Int),
                })
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some(reading) = reading else {
        return Ok(None);
    };
    let review = db
        .query_row(
            "SELECT enabled,due_at,stage,state,algorithm_version,day_learning FROM review_cards WHERE node_id=?1",
            [node_id],
            |row| {
                Ok(Review {
                    enabled: Num::Int(row.get(0)?),
                    due_at: Num::Int(row.get(1)?),
                    stage: Num::Int(row.get(2)?),
                    state: row.get(3)?,
                    algorithm_version: row.get(4)?,
                    day_learning: Some(Num::Int(row.get(5)?)),
                })
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let buried = has_node_tag(db, node_id, "buried")?;
    let until = if buried {
        db.query_row(
            "SELECT buried_until FROM reading_state WHERE node_id=?1",
            [node_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .unwrap_or(0)
    } else {
        0
    };
    Ok(Some(Schedule {
        reading,
        review,
        leech: has_node_tag(db, node_id, "leech")?,
        later: has_node_tag(db, node_id, "later")?.then_some(true),
        hold: Some(has_node_tag(db, node_id, "hold")?),
        buried: Some(buried),
        buried_until: (buried && until != 0).then_some(Num::Int(until)),
    }))
}
