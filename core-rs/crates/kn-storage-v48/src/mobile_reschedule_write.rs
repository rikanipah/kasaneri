//! 调用方已在 IMMEDIATE 事务内复核预览版本，任一写入失败由调用方回滚整批。
use crate::connection::map_sql_err;
use crate::mobile_reset::{history::schedule, invalid};
use kn_domain::study_day::parse_timestamp_ms;
use kn_kernel::KnResult;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

#[cfg(test)]
#[path = "mobile_reschedule_write_tests.rs"]
mod tests;

pub(super) fn apply(
    db: &Connection,
    id: &str,
    deck: &str,
    due: i64,
    state: &Value,
    now: i64,
) -> KnResult<()> {
    let stale = || invalid("预览已失效，请重新预览。");
    if !state["dueAt"].is_string() || parse_timestamp_ms(&state["dueAt"]) != Some(due) {
        return Err(stale());
    }
    let before = schedule(db, id)?;
    let updated = db
        .execute(
            "UPDATE review_cards SET due_at=?1,state=?2,revision=revision+1,updated_at=?3 \
         WHERE node_id=?4 AND review_deck_id=?5 AND stage=2 AND enabled=1 \
         AND EXISTS(SELECT 1 FROM nodes WHERE id=?4 AND deleted_at IS NULL AND kind='cloze')",
            params![due, state.to_string(), now, id, deck],
        )
        .map_err(map_sql_err)?;
    if updated != 1 {
        return Err(stale());
    }
    let after = schedule(db, id)?;
    let mut expected = before.clone();
    expected["review"]["due_at"] = json!(due);
    expected["review"]["state"] = json!(state.to_string());
    if after != expected {
        return Err(stale());
    }
    let clear = crate::mobile_reset::history::local_clear_id(db, id)?;
    let details = json!({
        "action":"undo", "category":"operation", "operation":"schedule",
        "target":{"id":format!("reschedule-{id}-{now}"), "kind":"fsrs", "at":now},
    });
    let envelope = json!({
        "schedule":after.to_string(), "details":details.to_string(),
        "localClear":clear, "compensation":true,
    });
    let event = format!("schedule:{}", uuid::Uuid::now_v7());
    let recorded = db
        .execute(
            "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,\
         before_state,after_state) VALUES(?1,'sync-schedule-v1',?2,'schedule',?3,?4,?5)",
            params![event, id, now, before.to_string(), envelope.to_string()],
        )
        .map_err(map_sql_err)?;
    if recorded != 1
        || db
            .execute(
                "INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?1)",
                [&event],
            )
            .map_err(map_sql_err)?
            != 1
    {
        return Err(invalid("重排同步记录写入失败。"));
    }
    Ok(())
}
