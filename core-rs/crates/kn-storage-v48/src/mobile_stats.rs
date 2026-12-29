//! 安卓统计页聚合：SQL 聚合 + 流式游标折叠，严禁把全表卡片读入内存。
use crate::connection::{map_sql_err, now_millis};
use kn_domain::study_day::{study_day_offsets_batch, StudyDayOffsetInfo, TzSpec};
use kn_kernel::KnResult;
use rusqlite::{params_from_iter, types::Value as SqlVal, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

#[path = "mobile_stats_cards.rs"]
mod cards;
#[path = "mobile_stats_review.rs"]
mod review;

const GLOBAL_TITLE: &str = "全部资料库";
const NODE_FROM: &str = "FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state t ON t.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id";
const HOLD_NOT: &str =
    "NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold')";

struct Scope {
    title: String,
    predicate: String,
    bind: Option<String>,
}

impl Scope {
    fn is_global(&self) -> bool {
        self.bind.is_none()
    }

    fn args(&self) -> Vec<SqlVal> {
        self.bind
            .iter()
            .map(|id| SqlVal::Text(id.clone()))
            .collect()
    }
}

pub(super) fn num(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.0e15 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn day_start_hour(db: &Connection) -> KnResult<u32> {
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
    Ok(parsed["dayStartHour"].as_i64().unwrap_or(4).clamp(0, 23) as u32)
}

fn resolve_scope(db: &Connection, folder_id: Option<&str>) -> KnResult<Scope> {
    let Some(id) = folder_id else {
        return Ok(Scope {
            title: GLOBAL_TITLE.to_string(),
            predicate: "1=1".to_string(),
            bind: None,
        });
    };
    let (title_sql, predicate) = if id.starts_with("review-deck:") {
        (
            "SELECT title FROM review_decks WHERE id=?1 AND deleted_at IS NULL",
            "n.kind='cloze' AND r.review_deck_id IN (WITH RECURSIVE sc(id) AS (SELECT id FROM review_decks WHERE id=? AND deleted_at IS NULL UNION ALL SELECT c.id FROM review_decks c JOIN sc p ON c.parent_id=p.id WHERE c.deleted_at IS NULL) SELECT id FROM sc)".to_string(),
        )
    } else if id.starts_with("system-folder:") {
        (
            "SELECT title FROM system_folders WHERE id=?1 AND deleted_at IS NULL",
            "s.folder_id IN (WITH RECURSIVE sc(id) AS (SELECT id FROM system_folders WHERE id=? AND deleted_at IS NULL UNION ALL SELECT c.id FROM system_folders c JOIN sc p ON c.parent_id=p.id WHERE c.deleted_at IS NULL) SELECT id FROM sc)".to_string(),
        )
    } else {
        (
            "SELECT title FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL",
            "n.folder_id IN (WITH RECURSIVE sc(id) AS (SELECT id FROM nodes WHERE id=? AND kind='folder' AND deleted_at IS NULL UNION ALL SELECT c.id FROM nodes c JOIN sc p ON c.parent_id=p.id WHERE c.kind='folder' AND c.deleted_at IS NULL) SELECT id FROM sc)".to_string(),
        )
    };
    let title: Option<String> = db
        .query_row(title_sql, [id], |r| r.get(0))
        .optional()
        .map_err(map_sql_err)?;
    Ok(Scope {
        title: title.unwrap_or_else(|| id.to_string()),
        predicate,
        bind: Some(id.to_string()),
    })
}

fn history_from(scope: &Scope, table: &str) -> String {
    if scope.is_global() {
        format!("FROM {table} l")
    } else {
        format!("FROM {table} l LEFT JOIN nodes n ON n.id=l.node_id LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state t ON t.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id")
    }
}

fn args_with(scope: &Scope, head: &[i64]) -> Vec<SqlVal> {
    let mut args: Vec<SqlVal> = head.iter().map(|&v| SqlVal::Integer(v)).collect();
    args.extend(scope.args());
    args
}

/// 流式读取并按固定上限分批折叠，单批之外的卡片与日志不驻留内存。
fn stream_chunks<T, P, F>(
    db: &Connection,
    sql: &str,
    args: &[SqlVal],
    cap: usize,
    mut parse: P,
    mut flush: F,
) -> KnResult<()>
where
    P: FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
    F: FnMut(&[T]) -> KnResult<()>,
{
    let mut stmt = db.prepare(sql).map_err(map_sql_err)?;
    let mut rows = stmt
        .query(params_from_iter(args.iter()))
        .map_err(map_sql_err)?;
    let mut buf = Vec::with_capacity(cap);
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        buf.push(parse(row).map_err(map_sql_err)?);
        if buf.len() >= cap {
            flush(&buf)?;
            buf.clear();
        }
    }
    if !buf.is_empty() {
        flush(&buf)?;
    }
    Ok(())
}

fn row_i64(r: &rusqlite::Row<'_>, i: usize) -> rusqlite::Result<i64> {
    Ok(r.get::<_, Option<i64>>(i)?.unwrap_or(0))
}

fn bucket_of(starts: &[i64], ms: i64) -> usize {
    let idx = starts.partition_point(|&start| start <= ms);
    idx.saturating_sub(1).min(starts.len().saturating_sub(1))
}

fn summary(db: &Connection, scope: &Scope) -> KnResult<Value> {
    let sql = format!(
        "SELECT count(*), coalesce(sum(CASE WHEN n.kind='cloze' THEN 1 ELSE 0 END),0), coalesce(sum(CASE WHEN n.kind='cloze' AND coalesce(r.enabled,0)=1 AND coalesce(r.stage,0)=0 AND {HOLD_NOT} THEN 1 ELSE 0 END),0), coalesce(sum(CASE WHEN n.kind='cloze' AND coalesce(r.enabled,0)=1 AND coalesce(r.stage,0)>0 AND {HOLD_NOT} THEN 1 ELSE 0 END),0), coalesce(sum(CASE WHEN coalesce(t.enabled,0)=1 AND NOT (n.kind='cloze' AND coalesce(r.enabled,0)=1) AND {HOLD_NOT} THEN 1 ELSE 0 END),0), coalesce(sum(CASE WHEN n.kind='cloze' AND coalesce(r.enabled,0)=0 AND {HOLD_NOT} THEN 1 ELSE 0 END),0) {NODE_FROM} WHERE n.deleted_at IS NULL AND n.kind<>'folder' AND {}",
        scope.predicate
    );
    let args = scope.args();
    db.query_row(&sql, params_from_iter(args.iter()), |r| {
        Ok(json!({
            "total": row_i64(r, 0)?, "tests": row_i64(r, 1)?, "newCards": row_i64(r, 2)?,
            "learned": row_i64(r, 3)?, "pushing": row_i64(r, 4)?, "suspended": row_i64(r, 5)?
        }))
    })
    .map_err(map_sql_err)
}

fn forecast(db: &Connection, scope: &Scope, future: &[StudyDayOffsetInfo]) -> KnResult<[i64; 7]> {
    let starts: Vec<i64> = future.iter().take(7).map(|d| d.start_ms).collect();
    let start = starts.first().copied().unwrap_or(0);
    let end = future.get(7).map(|d| d.start_ms).unwrap_or(start);
    let mut counts = [0_i64; 7];
    let sql = format!(
        "SELECT r.due_at FROM review_cards r JOIN nodes n ON n.id=r.node_id LEFT JOIN reading_state t ON t.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id WHERE n.deleted_at IS NULL AND n.kind<>'folder' AND r.enabled=1 AND r.due_at>=? AND r.due_at<? AND {HOLD_NOT} AND {}",
        scope.predicate
    );
    let args = args_with(scope, &[start, end]);
    stream_chunks(
        db,
        &sql,
        &args,
        512,
        |row| row.get::<_, i64>(0),
        |chunk| {
            for &due_at in chunk {
                let idx = bucket_of(&starts, due_at);
                if let Some(slot) = counts.get_mut(idx) {
                    *slot += 1;
                }
            }
            Ok(())
        },
    )?;
    Ok(counts)
}

fn todo_counts(db: &Connection, scope: &Scope, now: i64) -> KnResult<Value> {
    let sql = format!(
        "SELECT COUNT(*), SUM(CASE WHEN bucket='fresh' THEN 1 ELSE 0 END), SUM(CASE WHEN bucket='regular' THEN 1 ELSE 0 END), SUM(CASE WHEN bucket='pausedCloze' THEN 1 ELSE 0 END), SUM(CASE WHEN bucket='completed' THEN 1 ELSE 0 END), SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='fresh' THEN 1 ELSE 0 END), SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='regular' THEN 1 ELSE 0 END), SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='pausedCloze' THEN 1 ELSE 0 END), SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='completed' THEN 1 ELSE 0 END), SUM(CASE WHEN is_hold=1 THEN 1 ELSE 0 END), SUM(CASE WHEN eff_buried=1 THEN 1 ELSE 0 END) FROM ( \
SELECT is_hold, CASE WHEN is_hold=0 AND is_buried=1 THEN 1 ELSE 0 END AS eff_buried, CASE WHEN is_dismissed=1 OR (is_hold=0 AND read_enabled=0) THEN 'completed' WHEN is_paused_cloze=1 THEN 'pausedCloze' WHEN reps>0 THEN 'regular' ELSE 'fresh' END AS bucket FROM ( \
SELECT n.kind, EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS is_hold, CASE WHEN (CASE WHEN n.kind='cloze' THEN COALESCE(t.enabled,0) ELSE COALESCE(t.enabled,1) END)=1 AND COALESCE(t.buried_until,0)>? THEN 1 ELSE 0 END AS is_buried, CASE WHEN n.kind='cloze' THEN COALESCE(t.enabled,0) ELSE COALESCE(t.enabled,1) END AS read_enabled, COALESCE(t.reps,0) AS reps, CASE WHEN n.kind='cloze' AND (COALESCE(r.stage,0)>0 OR COALESCE(json_extract(o.value,'$.paused'),0)=1) THEN 1 ELSE 0 END AS is_paused_cloze, CASE WHEN COALESCE(t.enabled,0)=0 AND (SELECT l.action FROM hist.reading_log l WHERE l.node_id=n.id AND l.undone_at IS NULL ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT 1)='dismiss' THEN 1 ELSE 0 END AS is_dismissed FROM nodes n LEFT JOIN reading_state t ON t.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id LEFT JOIN settings o ON o.key='todoOrigin:'||n.id WHERE n.deleted_at IS NULL AND n.kind<>'folder' AND {} AND NOT (n.kind='cloze' AND COALESCE(r.enabled,0)=1) \
) base WHERE kind!='cloze' OR read_enabled=1 OR is_hold=1 OR is_dismissed=1) classified",
        scope.predicate
    );
    let args = args_with(scope, &[now]);
    db.query_row(&sql, params_from_iter(args.iter()), |r| {
        let v: Vec<i64> = (0..11).map(|i| row_i64(r, i)).collect::<rusqlite::Result<_>>()?;
        let g = |i: usize| v.get(i).copied().unwrap_or(0);
        Ok(json!({
            "includingInactive": {"fresh": g(1), "regular": g(2), "pausedCloze": g(3), "completed": g(4), "hold": 0, "buried": 0, "total": g(0)},
            "excludingInactive": {"fresh": g(5), "regular": g(6), "pausedCloze": g(7), "completed": g(8), "hold": g(9), "buried": g(10), "total": g(0)}
        }))
    })
    .map_err(map_sql_err)
}

fn reading_today(db: &Connection, scope: &Scope, start: i64, end: i64) -> KnResult<Value> {
    let sql = format!(
        "SELECT l.action,count(*) {} WHERE l.undone_at IS NULL AND l.reviewed_at>=? AND l.reviewed_at<? AND {} GROUP BY l.action",
        history_from(scope, "hist.reading_log"),
        scope.predicate
    );
    let args = args_with(scope, &[start, end]);
    let (mut action, mut read, mut later, mut soon, mut done) = (0_i64, 0_i64, 0_i64, 0_i64, 0_i64);
    stream_chunks(
        db,
        &sql,
        &args,
        512,
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        |chunk| {
            for (act, cnt) in chunk {
                let cnt = *cnt;
                action += cnt;
                match act.as_str() {
                    "read" => read += cnt,
                    "later" => later += cnt,
                    "soon" => soon += cnt,
                    "dismiss" => done += cnt,
                    _ => {}
                }
            }
            Ok(())
        },
    )?;
    Ok(
        json!({"actionCount": action, "readCount": read, "laterCount": later, "soonCount": soon, "doneCount": done}),
    )
}

fn reading_summary30(
    db: &Connection,
    scope: &Scope,
    recent: &[StudyDayOffsetInfo],
    end: i64,
) -> KnResult<Value> {
    let starts: Vec<i64> = recent.iter().map(|d| d.start_ms).collect();
    let window_start = starts.first().copied().unwrap_or(end);
    let mut seen = vec![false; starts.len()];
    let (mut actions, mut read, mut later, mut done) = (0_i64, 0_i64, 0_i64, 0_i64);
    let sql = format!(
        "SELECT l.reviewed_at,l.action {} WHERE l.undone_at IS NULL AND l.reviewed_at>=? AND l.reviewed_at<? AND {}",
        history_from(scope, "hist.reading_log"),
        scope.predicate
    );
    let args = args_with(scope, &[window_start, end]);
    stream_chunks(
        db,
        &sql,
        &args,
        512,
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        |chunk| {
            for (at, act) in chunk {
                actions += 1;
                match act.as_str() {
                    "read" => read += 1,
                    "later" => later += 1,
                    "dismiss" => done += 1,
                    _ => {}
                }
                let idx = bucket_of(&starts, *at);
                if let Some(flag) = seen.get_mut(idx) {
                    *flag = true;
                }
            }
            Ok(())
        },
    )?;
    let studied_days = seen.iter().filter(|&&v| v).count() as i64;
    Ok(
        json!({"actions": actions, "read": read, "later": later, "done": done, "studiedDays": studied_days}),
    )
}

fn due_map(db: &Connection, scope: &Scope, future: &[StudyDayOffsetInfo]) -> KnResult<Value> {
    let starts: Vec<i64> = future.iter().take(7).map(|d| d.start_ms).collect();
    let start = starts.first().copied().unwrap_or(0);
    let end = future.get(7).map(|d| d.start_ms).unwrap_or(start);
    let mut counts = [0_i64; 7];
    let sql = format!(
        "SELECT t.due_at FROM reading_state t JOIN nodes n ON n.id=t.node_id LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id WHERE n.deleted_at IS NULL AND n.kind<>'folder' AND t.enabled=1 AND NOT (n.kind='cloze' AND COALESCE(r.enabled,0)=1) AND {HOLD_NOT} AND t.due_at>=? AND t.due_at<? AND {}",
        scope.predicate
    );
    let args = args_with(scope, &[start, end]);
    stream_chunks(
        db,
        &sql,
        &args,
        512,
        |row| row.get::<_, i64>(0),
        |chunk| {
            for &due_at in chunk {
                let idx = bucket_of(&starts, due_at);
                if let Some(slot) = counts.get_mut(idx) {
                    *slot += 1;
                }
            }
            Ok(())
        },
    )?;
    let mut map = Map::new();
    for (i, day) in future.iter().take(7).enumerate() {
        map.insert(
            day.date_key.clone(),
            json!(counts.get(i).copied().unwrap_or(0)),
        );
    }
    Ok(Value::Object(map))
}

pub(super) fn stats(db: &Connection, a: &Value) -> KnResult<Value> {
    let now = a["now"].as_i64().unwrap_or_else(now_millis);
    let days = a["days"].as_i64().unwrap_or(30).clamp(1, 365);
    let tz = a["tz"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| TzSpec::Iana(s.to_string()));
    let folder_id = a["folderId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "__all__");
    let hour = day_start_hour(db)?;
    let scope = resolve_scope(db, folder_id)?;

    let past_offsets: Vec<i64> = (-(days - 1)..=0).collect();
    let past = study_day_offsets_batch(now, hour, &past_offsets, tz.as_ref())?;
    let future_offsets: Vec<i64> = (0..=7).collect();
    let future = study_day_offsets_batch(now, hour, &future_offsets, tz.as_ref())?;
    let recent_offsets: Vec<i64> = (-29..=0).collect();
    let recent = study_day_offsets_batch(now, hour, &recent_offsets, tz.as_ref())?;
    let anchors =
        study_day_offsets_batch(now, hour, &[0, -1, -6, -29, -89, -364, -366], tz.as_ref())?;

    let today_key = past.last().map(|d| d.date_key.clone()).unwrap_or_default();
    let today_start = past.last().map(|d| d.start_ms).unwrap_or(now);
    let tomorrow_start = future.get(1).map(|d| d.start_ms).unwrap_or(today_start);
    let windows = review::Windows {
        today: anchors[0].start_ms,
        yesterday: anchors[1].start_ms,
        week: anchors[2].start_ms,
        month: anchors[3].start_ms,
        three_month: anchors[4].start_ms,
        year: anchors[5].start_ms,
        from_ms: past.first().map(|d| d.start_ms).unwrap_or(now),
    };

    let summary_value = summary(db, &scope)?;
    let review = review::aggregate(db, &scope, &windows, hour, tz.as_ref(), now)?;
    let calendar = review::reading_calendar(db, &scope, today_start, hour, tz.as_ref(), now)?;
    let snapshot = cards::aggregate(db, &scope, now, hour, today_start, tz.as_ref())?;
    let forecast_counts = forecast(db, &scope, &future)?;
    let daily: Vec<Value> = past
        .iter()
        .map(|d| {
            let answers = review.daily.get(&d.date_key).map(|v| v[0]).unwrap_or(0);
            json!({"day": d.date_key, "answers": answers})
        })
        .collect();
    let forecast: Vec<Value> = future.iter().take(7).enumerate().map(|(i, d)| json!({"day": d.date_key, "count": forecast_counts.get(i).copied().unwrap_or(0)})).collect();
    let todo = todo_counts(db, &scope, now)?;
    let reading_today = reading_today(db, &scope, today_start, tomorrow_start)?;
    let reading_summary = reading_summary30(db, &scope, &recent, tomorrow_start)?;
    let due = due_map(db, &scope, &future)?;

    Ok(json!({
        "title": scope.title, "folderId": folder_id, "days": days,
        "summary": summary_value, "daily": daily, "ratings": review.rating_counts, "forecast": forecast,
        "charts": {
            "today": today_key, "unknown": review.unknown, "calendar": calendar, "due": due,
            "todoCounts": todo, "readingToday": reading_today, "readingSummary30": reading_summary,
            "review": review.to_json(), "snapshot": snapshot
        }
    }))
}
