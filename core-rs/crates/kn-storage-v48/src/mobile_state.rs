//! 移动端卡片状态操作入口：校验、事务、当前状态快照与历史/同步记录。
use crate::connection::{format_iso_utc, map_sql_err, now_millis};
use crate::mobile_state_ops::{self, Ctx};
use kn_domain::study_day::TzSpec;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}

fn study_settings(db: &Connection) -> KnResult<(u32, i64)> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='studySettings'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let parsed: Value = raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));
    let hour = parsed["dayStartHour"]
        .as_i64()
        .filter(|v| (0..=23).contains(v))
        .unwrap_or(4) as u32;
    let wait = parsed["newCardWaitDays"]
        .as_i64()
        .filter(|v| (0..=36500).contains(v))
        .unwrap_or(0);
    Ok((hour, wait))
}

fn snapshot(db: &Connection, id: &str) -> KnResult<Value> {
    let raw: Option<String> = db
        .query_row(
            "SELECT json_object(
              'kind',n.kind,'priority',n.priority,'node_revision',n.revision,
              'has_review',r.node_id IS NOT NULL,'review_enabled',coalesce(r.enabled,0),
              'review_stage',coalesce(r.stage,0),'review_due_at',coalesce(r.due_at,0),
              'review_buried_until',coalesce(r.buried_until,0),'review_state',coalesce(r.state,'{}'),
              'has_reading',s.node_id IS NOT NULL,'reading_enabled',coalesce(s.enabled,0),
              'reading_due_at',coalesce(s.due_at,0),'reading_buried_until',coalesce(s.buried_until,0),
              'hold',EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='hold'),
              'todo_origin',(SELECT value FROM settings WHERE key='todoOrigin:'||n.id))
             FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id
             LEFT JOIN reading_state s ON s.node_id=n.id
             WHERE n.id=?1 AND n.deleted_at IS NULL AND n.kind<>'folder'",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let text = raw.ok_or_else(|| invalid("卡片不存在"))?;
    serde_json::from_str(&text).map_err(|e| KnError::Serialization(e.to_string()))
}

pub(super) fn state_op(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let id = a["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("缺少卡片编号"))?
        .to_owned();
    let op = a["op"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("缺少卡片状态操作"))?
        .to_owned();
    let now = a["now"].as_i64().unwrap_or_else(now_millis);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    apply_state(&tx, &id, &op, a, now, "mobile-state-op")?;
    tx.commit().map_err(map_sql_err)?;
    crate::mobile::detail(db, &id)
}

pub(super) fn apply_state(
    tx: &Connection,
    id: &str,
    op: &str,
    a: &Value,
    now: i64,
    session: &str,
) -> KnResult<()> {
    let tz = a["tz"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| TzSpec::Iana(s.to_owned()));
    let before = snapshot(tx, id)?;
    let (day_start_hour, new_card_wait_days) = study_settings(tx)?;
    let ctx = Ctx {
        now,
        day_start_hour,
        new_card_wait_days,
        tz: tz.as_ref(),
    };
    mobile_state_ops::apply(tx, op, id, &before, a, &ctx)?;
    tx.execute(
        "UPDATE nodes SET revision=revision+1, updated_at=?2 WHERE id=?1",
        params![&id, format_iso_utc(now)],
    )
    .map_err(map_sql_err)?;
    let after = snapshot(tx, id)?;
    let event_id = format!("schedule:op:{}", uuid::Uuid::now_v7());
    tx.execute(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
         VALUES(?1,?6,?2,'schedule',?3,?4,?5)",
        params![&event_id, &id, now, before.to_string(), after.to_string(),session],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?1)",
        [&event_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
