//! 旧版同卡连续加入/暂停/再加入乱序时，仅在原始操作与唯一未决快照完全吻合后恢复最后一步。
use super::super::checks::{get_setting_json, set_setting_value};
use super::super::schedule_history::deep_equal;
use super::super::schedule_state::{read_schedule, same_schedule, validate_schedule, Schedule};
use super::super::schedule_write::write_schedule;
use super::todo_shift;
use crate::connection::{format_iso_utc, map_sql_err};
use kn_kernel::KnResult;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

#[derive(Clone)]
struct Row {
    event_id: String,
    reviewed_at: i64,
    before_state: String,
    after_state: String,
    active: bool,
}

struct Unpacked {
    schedule: String,
    details_text: String,
    details: Value,
}

fn unpack(row: &Row) -> Option<Unpacked> {
    let body: Value = serde_json::from_str(&row.after_state).ok()?;
    let schedule = body.get("schedule")?.as_str()?.to_owned();
    let details_text = body.get("details")?.as_str()?.to_owned();
    let details: Value = serde_json::from_str(&details_text).ok()?;
    Some(Unpacked {
        schedule,
        details_text,
        details,
    })
}

fn recent(db: &Connection, node_id: &str, limit: i64) -> KnResult<Vec<Row>> {
    let mut stmt = db.prepare("SELECT event_id,reviewed_at,before_state,after_state,session_id,kind,undone_at FROM hist.study_operations WHERE node_id=?1 ORDER BY rowid DESC LIMIT ?2").map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![node_id, limit], |r| {
            let session: String = r.get(4)?;
            let kind: String = r.get(5)?;
            let undone: Option<i64> = r.get(6)?;
            Ok(Row {
                event_id: r.get(0)?,
                reviewed_at: r.get(1)?,
                before_state: r.get(2)?,
                after_state: r.get(3)?,
                active: session == "sync-schedule-v1" && kind == "schedule" && undone.is_none(),
            })
        })
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    Ok(rows)
}

fn parse_schedule(text: &str) -> Option<Schedule> {
    let value: Value = serde_json::from_str(text).ok()?;
    validate_schedule(&value).ok()
}

fn initial_snapshot(saved: &str, expected: &str) -> bool {
    let (Some(local), Some(source)) = (parse_schedule(saved), parse_schedule(expected)) else {
        return false;
    };
    let (Some(a), Some(b)) = (local.review.as_ref(), source.review.as_ref()) else {
        return false;
    };
    if a.enabled.as_f64() != 0.0 || a.stage.as_f64() != 0.0 || local.reading.enabled.as_f64() == 0.0
    {
        return false;
    }
    let (Ok(left), Ok(right)) = (
        serde_json::from_str::<Value>(&a.state),
        serde_json::from_str::<Value>(&b.state),
    ) else {
        return false;
    };
    if left["scheduleStatus"] != json!("new") || left["reps"].as_f64() != Some(0.0) {
        return false;
    }
    let due_left = left["dueAt"].as_str().unwrap_or_default();
    if due_left != format_iso_utc(a.due_at.as_f64() as i64)
        || right["dueAt"].as_str() != Some(format_iso_utc(b.due_at.as_f64() as i64).as_str())
    {
        return false;
    }
    let mut adjusted = left.clone();
    adjusted["dueAt"] = right["dueAt"].clone();
    if !deep_equal(&adjusted, &right) {
        return false;
    }
    let mut candidate = local.clone();
    if let Some(review) = candidate.review.as_mut() {
        review.due_at = b.due_at;
        review.state = b.state.clone();
    }
    same_schedule(&candidate, &source)
}

pub(super) fn replay(
    db: &Connection,
    op: &Value,
    enrollment: &str,
    prior: &Schedule,
    pause: &Value,
) {
    let _ = try_replay(db, op, enrollment, prior, pause);
}

fn try_replay(
    db: &Connection,
    op: &Value,
    enrollment: &str,
    prior: &Schedule,
    pause: &Value,
) -> Option<()> {
    let node_id = op["nodeId"].as_str()?;
    let op_id = op["id"].as_str()?;
    let op_at = op["reviewedAt"].as_i64()?;
    let rows = recent(db, node_id, 4).ok()?;
    if rows.len() != 4 || !rows.iter().all(|r| r.active) {
        return None;
    }
    let early = rows[1].event_id == enrollment;
    let (middle, snapshot, last, first) = if early {
        (&rows[0], &rows[2], &rows[3], &rows[1])
    } else {
        (&rows[0], &rows[1], &rows[2], &rows[3])
    };
    if middle.event_id != op_id
        || first.event_id != enrollment
        || snapshot.reviewed_at != last.reviewed_at
        || first.reviewed_at >= op_at
        || op_at >= last.reviewed_at
    {
        return None;
    }
    let start = unpack(first)?;
    let resumed = unpack(last)?;
    let local = unpack(snapshot)?;
    let details = &resumed.details;
    let start_prev = start.details["todoShift"]["previous"].clone();
    let start_next = start.details["todoShift"]["next"].clone();
    let local_next = local.details["todoShift"]["next"].clone();
    let det_prev = details["todoShift"]["previous"].clone();
    let det_next = details["todoShift"]["next"].clone();
    let pause_prev = pause["previous"].clone();
    let pause_next = pause["next"].clone();
    let start_reset_or_target =
        start.details["reset"].as_bool() == Some(true) || !start.details["target"].is_null();
    let early_bad = early
        && (start_reset_or_target
            || !deep_equal(&start_prev, &pause_prev)
            || !initial_snapshot(&local.schedule, &first.before_state));
    let late_bad = !early && local.schedule != start.schedule;
    if start.details["operation"] != "enroll-review"
        || start.details["action"] != "queue"
        || details["operation"] != "enroll-review"
        || details["action"] != "queue"
        || details["pauseId"] != json!(op_id)
        || !details["target"].is_null()
        || details["reset"].as_bool() == Some(true)
        || local.details["action"] != "snapshot"
        || !local.details["target"].is_null()
        || start.schedule != op["beforeState"].as_str()?
        || last.before_state != op["afterState"].as_str()?
        || early_bad
        || late_bad
        || snapshot.before_state != local.schedule
        || !todo_shift::same_schedule_strict(prior, &parse_schedule(&start.schedule)?)
        || !deep_equal(&start_next, &pause_prev)
        || !deep_equal(&local_next, &pause_prev)
        || !deep_equal(&det_prev, &pause_next)
        || !deep_equal(&det_next, &pause_next)
    {
        return None;
    }
    let now = read_schedule(db, node_id).ok()??;
    let before = parse_schedule(&last.before_state)?;
    let after = parse_schedule(&resumed.schedule)?;
    if !todo_shift::same_schedule_strict(&now, &before)
        || before.review.as_ref().map(|r| r.enabled.as_f64()) != Some(0.0)
        || after.review.as_ref().map(|r| r.enabled.as_f64()) != Some(1.0)
        || before.reading.enabled.as_f64() != 1.0
        || after.reading.enabled.as_f64() != 0.0
        || !todo_shift::compatible_shift(db, node_id, &details["todoShift"], &now, &before, &after)
            .ok()?
    {
        return None;
    }
    todo_shift::assert_todo_shift(&details["todoShift"], &before, &after).ok()?;
    let mut stmt = db.prepare("SELECT key,value FROM settings WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value) AND json_extract(value,'$.detail.nodeId')=?1 AND json_extract(value,'$.archived')=0 AND NOT EXISTS(SELECT 1 FROM hist.review_log WHERE node_id=?1 AND reviewed_at>=?2) AND NOT EXISTS(SELECT 1 FROM hist.reading_log WHERE node_id=?1 AND reviewed_at>=?2) LIMIT 3").ok()?;
    let conflicts = stmt
        .query_map(params![node_id, first.reviewed_at], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .ok()?
        .collect::<rusqlite::Result<Vec<_>>>()
        .ok()?;
    if conflicts.len() != 1 {
        return None;
    }
    let (key, raw) = &conflicts[0];
    let mut record: Value = serde_json::from_str(raw).ok()?;
    let detail = &record["detail"];
    let left = &detail["local"];
    let right = &detail["incoming"];
    if left["id"] != json!(snapshot.event_id)
        || right["id"] != json!(last.event_id)
        || right["details"] != json!(resumed.details_text)
        || left["details"] != json!(local.details_text)
        || right["beforeState"] != op["afterState"]
        || right["afterState"] != json!(resumed.schedule)
        || left["afterState"] != json!(local.schedule)
    {
        return None;
    }
    let file = record["file"]
        .as_str()
        .unwrap_or_else(|| key.strip_prefix("syncConflictRecord:").unwrap_or(""));
    if get_setting_json(db, &format!("syncResolution:{file}"))
        .ok()?
        .is_some()
    {
        return None;
    }
    let mut ids = [left["id"].as_str()?, right["id"].as_str()?];
    ids.sort_unstable();
    let decision_key =
        crate::mobile_conflict_decision_read::decision_key(&[ids[0].to_owned(), ids[1].to_owned()]);
    if get_setting_json(db, &decision_key).ok()?.is_some() {
        return None;
    }
    todo_shift::write_todo_shift(db, node_id, &details["todoShift"]).ok()?;
    write_schedule(db, node_id, &after).ok()?;
    db.execute("UPDATE hist.study_operations SET after_state=json_set(after_state,'$.replayedRejoin',?) WHERE node_id=? AND event_id=? AND session_id='sync-schedule-v1'", params![last.event_id, node_id, snapshot.event_id]).ok()?;
    if let Some(obj) = record.as_object_mut() {
        obj.insert("archived".into(), json!(true));
        obj.insert("reason".into(), json!("replayed-rejoin"));
    }
    set_setting_value(db, key, &record).ok()?;
    Some(())
}
