//! 当前库待办候选与排程上下文。七级比较只由 kn-domain 实现。
use crate::connection::map_sql_err;
use kn_domain::study_day::{day_start_ms, next_day_start_ms, TzSpec};
use kn_domain::todo_queue::{rank_todo_candidates, RankTodoRequest, TodoCandidateInput};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

pub(super) fn queue(db: &Connection, a: &Value) -> KnResult<Value> {
    let now = a["now"]
        .as_i64()
        .ok_or_else(|| KnError::InvalidInput("缺少当前时间".into()))?;
    let (hour, tz, end, allowed) = window(db, a, now)?;
    if !allowed {
        return Ok(json!({"items":[],"count":0}));
    }
    let folder = a["folderId"]
        .as_str()
        .filter(|v| !v.is_empty() && *v != "__all__");
    let mut stmt=db.prepare_cached("WITH RECURSIVE scope(id) AS (
 SELECT id FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL
 UNION SELECT n.id FROM nodes n JOIN scope p ON n.parent_id=p.id WHERE n.kind='folder' AND n.deleted_at IS NULL)
 SELECT n.id,n.priority,n.kind,coalesce(r.stage,0)>0 OR coalesce(json_extract(o.value,'$.paused'),0),
 l.action,s.interval_ms,json_extract(o.value,'$.sort'),s.due_at,
 coalesce(CASE WHEN json_extract(a.value,'$.event')=l.event_id THEN json_extract(a.value,'$.cycle.due') END,
 CASE WHEN json_valid(l.after_state) THEN json_extract(l.after_state,'$.todo.result.due') END,s.due_at),n.created_at
 FROM reading_state s JOIN nodes n ON n.id=s.node_id
 LEFT JOIN review_cards r ON r.node_id=n.id
 LEFT JOIN settings o ON o.key='todoOrigin:'||n.id
 LEFT JOIN settings a ON a.key='todoAdjustment:'||n.id
 LEFT JOIN hist.reading_log l ON l.rowid=CASE WHEN s.reps>0 THEN
 (SELECT h.rowid FROM hist.reading_log h WHERE h.node_id=n.id AND h.reviewed_at=s.last_read_at AND h.undone_at IS NULL ORDER BY h.rowid DESC LIMIT 1) END
 WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<?3 AND s.buried_until<=?2
 AND n.deleted_at IS NULL AND n.kind<>'folder' AND (?1 IS NULL OR s.folder_id IN scope)
 AND NOT EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='hold')").map_err(map_sql_err)?;
    let candidates = stmt
        .query_map(rusqlite::params![folder, now, end], |r| {
            Ok(TodoCandidateInput {
                id: r.get(0)?,
                priority: r.get(1)?,
                kind: r.get(2)?,
                paused: r.get(3)?,
                action: r.get(4)?,
                interval_ms: r.get(5)?,
                sort_days: r.get(6)?,
                due_at: r.get(7)?,
                algorithm_due: r.get(8)?,
                created: Some(Value::String(r.get(9)?)),
            })
        })
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    let count = candidates.len();
    let deferred_ids = serde_json::from_value(a["deferred"].clone())
        .map_err(|e| KnError::InvalidInput(e.to_string()))?;
    let ranked = rank_todo_candidates(&RankTodoRequest {
        now_ms: now,
        day_start_hour: hour,
        tz,
        new_card_sort_base_days: a["newCardSortBaseDays"].as_f64().unwrap_or(1.0),
        candidates,
        deferred_ids,
        limit: Some(1),
    })?;
    Ok(
        json!({"items":ranked.ids.into_iter().map(|id|json!({"id":id})).collect::<Vec<_>>(),"count":count}),
    )
}

pub(super) fn meta(db: &Connection, a: &Value) -> KnResult<Value> {
    let id = a["nodeId"].as_str().unwrap_or_default();
    let last = a["lastReadAt"].as_i64().unwrap_or(0);
    let event=db.query_row("SELECT event_id,action,after_state FROM hist.reading_log WHERE node_id=?1 AND reviewed_at=?2 AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1",rusqlite::params![id,last],|r|{
 let state:Value=serde_json::from_str(&r.get::<_,String>(2)?).unwrap_or_default();
 Ok(json!({"eventId":r.get::<_,String>(0)?,"reviewedAt":last,"action":r.get::<_,String>(1)?,"todo":state["todo"]}))
 }).optional().map_err(map_sql_err)?;
    let later = later_count(db, id)?;
    let mut stmt=db.prepare_cached("SELECT due_at,count(*) FROM reading_state s WHERE enabled=1 AND eligible=1 AND node_id<>?1 AND due_at>=?2 AND due_at<?3 AND NOT EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=s.node_id AND t.tag='hold') GROUP BY due_at").map_err(map_sql_err)?;
    let loads = stmt
        .query_map(
            rusqlite::params![id, a["fromMs"].as_i64(), a["toMs"].as_i64()],
            |r| Ok(json!({"due":r.get::<_,i64>(0)?,"count":r.get::<_,i64>(1)?})),
        )
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    Ok(json!({"lastEvent":event,"laterCount":later,"readingLoads":loads}))
}

pub(super) fn later_count(db: &Connection, id: &str) -> KnResult<i64> {
    db.query_row("SELECT count(*) FROM hist.reading_log WHERE node_id=?1 AND action='later' AND undone_at IS NULL",[id],|r|r.get(0)).map_err(map_sql_err)
}

pub(super) fn window(
    db: &Connection,
    a: &Value,
    now: i64,
) -> KnResult<(u32, Option<TzSpec>, i64, bool)> {
    let hour = a["dayStartHour"]
        .as_u64()
        .filter(|v| *v < 24)
        .ok_or_else(|| KnError::InvalidInput("学习日无效".into()))? as u32;
    let tz = a["tz"].as_str().map(|s| TzSpec::Iana(s.into()));
    let start = day_start_ms(now, hour, tz.as_ref())?;
    let end = next_day_start_ms(now, hour, tz.as_ref())?;
    if let Some(limit) = a["readingPerDay"].as_i64() {
        let used:i64=db.query_row("SELECT count(DISTINCT node_id) FROM hist.reading_log WHERE reviewed_at>=?1 AND reviewed_at<?2 AND undone_at IS NULL AND action IN ('read','later','dismiss') AND CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.source') IS NOT 'tree' ELSE 1 END",[start,end],|r|r.get(0)).map_err(map_sql_err)?;
        if used >= limit {
            return Ok((hour, tz, end, false));
        }
    }
    Ok((hour, tz, end, true))
}
