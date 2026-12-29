//! 移动端卡片改型：topic / material / cloze 三态互转与排程迁移。
use crate::connection::{format_iso_utc, map_sql_err, now_millis};
use kn_domain::study_day::{offset_study_day_start, TzSpec};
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
fn has_reading_points(db: &Connection, id: &str) -> KnResult<bool> {
    let key = format!("cardReadingPoints:{id}");
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [&key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    let Some(text) = raw else {
        return Ok(false);
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return Ok(false);
    };
    let points = if value.is_object() {
        value.get("points")
    } else {
        Some(&value)
    };
    Ok(points
        .and_then(Value::as_array)
        .is_some_and(|list| !list.is_empty()))
}
fn detach_system(tx: &Connection, id: &str, now: i64) -> KnResult<()> {
    let promote = "UPDATE system_cards SET parent_card_id=(SELECT parent_card_id FROM system_cards WHERE node_id=?1), updated_at=?2 WHERE parent_card_id=?1";
    tx.execute(promote, params![id, now]).map_err(map_sql_err)?;
    tx.execute("DELETE FROM system_cards WHERE node_id=?1", [id])
        .map_err(map_sql_err)?;
    Ok(())
}
fn convert_prerequisites(tx: &Connection, id: &str) -> KnResult<()> {
    let mut stmt = tx
        .prepare(
            "SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require' AND (prerequisite_id=?1 OR dependent_id=?1)",
        )
        .map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(map_sql_err)?;
    let mut pairs = Vec::new();
    for pair in mapped {
        pairs.push(pair.map_err(map_sql_err)?);
    }
    drop(stmt);
    for (prereq, dep) in pairs {
        let del =
            "DELETE FROM card_dependency_overrides WHERE prerequisite_id=?1 AND dependent_id=?2";
        tx.execute(del, params![prereq, dep]).map_err(map_sql_err)?;
        let edges = "DELETE FROM card_relations WHERE kind='related' AND ((parent_id=?1 AND child_id=?2) OR (parent_id=?2 AND child_id=?1))";
        tx.execute(edges, params![dep, prereq])
            .map_err(map_sql_err)?;
        let ins = "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?1,?2,'related','child')";
        tx.execute(ins, params![dep, prereq]).map_err(map_sql_err)?;
    }
    Ok(())
}
/// 对齐桌面 registerStudyCard：改型后若缺待办排程行则补建（保留原排程，不覆盖已有行）。
fn ensure_reading(tx: &Connection, id: &str, now: i64, tz: Option<&TzSpec>) -> KnResult<()> {
    let (hour, wait) = study_settings(tx)?;
    let due = offset_study_day_start(now, hour, wait, tz)?;
    let ensure = "INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled,folder_id,eligible) SELECT id,?2,1,folder_id,1 FROM nodes WHERE id=?1";
    tx.execute(ensure, params![id, due]).map_err(map_sql_err)?;
    Ok(())
}
fn enable_todo_after_review(
    tx: &Connection,
    id: &str,
    now: i64,
    tz: Option<&TzSpec>,
) -> KnResult<()> {
    let (hour, wait) = study_settings(tx)?;
    let due = offset_study_day_start(now, hour, wait, tz)?;
    let ensure = "INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled,folder_id,eligible) SELECT id,?2,0,folder_id,1 FROM nodes WHERE id=?1";
    tx.execute(ensure, params![id, due]).map_err(map_sql_err)?;
    let reset = "UPDATE reading_state SET enabled=1, eligible=1, due_at=?2, interval_ms=0, reps=0, last_read_at=NULL, buried_until=0, revision=revision+1 WHERE node_id=?1";
    tx.execute(reset, params![id, due]).map_err(map_sql_err)?;
    tx.execute(
        "DELETE FROM settings WHERE key='readingPendingGrade:'||?1",
        [id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
pub(super) fn change_card_kind(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let id = a
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("卡片不存在。"))?;
    let target = a
        .get("targetKind")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "topic" | "material" | "cloze"))
        .ok_or_else(|| invalid("卡片类型无效。"))?;
    let now = a
        .get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_millis);
    let tz = a
        .get("tz")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| TzSpec::Iana(s.to_owned()));
    let sql = "SELECT kind,content,answer,answer_objects,folder_id FROM nodes WHERE id=?1 AND deleted_at IS NULL AND kind<>'folder'";
    let current: Option<(String, String, String, String, String)> = db
        .query_row(sql, [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .optional()
        .map_err(map_sql_err)?;
    let Some((cur_kind, mut content, mut answer, mut answer_objects, folder_id)) = current else {
        return Err(invalid("卡片不存在。"));
    };
    let held: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold')",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if held {
        return Err(invalid("请先取消留存判断。"));
    }
    if cur_kind == target {
        return Ok(json!({"card": crate::mobile::detail(db, id)?}));
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if cur_kind == "cloze" && target != "cloze" {
        if !answer.is_empty() {
            if has_reading_points(&tx, id)? {
                return Err(invalid("卡片有阅读点，请先在桌面端转换"));
            }
            content = format!("{content}\n\n---\n\n{answer}");
            answer = String::new();
            answer_objects = "[]".to_owned();
        }
        convert_prerequisites(&tx, id)?;
        let enabled: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM review_cards WHERE node_id=?1 AND enabled=1)",
                [id],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if enabled {
            let off = "UPDATE review_cards SET enabled=0, revision=revision+1 WHERE node_id=?1";
            tx.execute(off, [id]).map_err(map_sql_err)?;
            enable_todo_after_review(&tx, id, now, tz.as_ref())?;
        } else {
            // 待办暂停或未入复习的检测卡转出：保留原待办排程，缺行时补建
            ensure_reading(&tx, id, now, tz.as_ref())?;
        }
    }
    match target {
        "material" => {
            let ins = "INSERT OR IGNORE INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) VALUES(?1,'system-folder:default',NULL,0,?2)";
            tx.execute(ins, params![id, now]).map_err(map_sql_err)?;
        }
        "topic" => detach_system(&tx, id, now)?,
        _ => {
            detach_system(&tx, id, now)?;
            let ins = "INSERT OR IGNORE INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id,folder_id,node_alive_cloze,eligible) VALUES(?1,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',?2,0,0,?2,0,'review-deck:default',?3,1,0)";
            tx.execute(ins, params![id, now, folder_id])
                .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE review_cards SET enabled=0 WHERE node_id=?1 AND enabled<>0",
                [id],
            )
            .map_err(map_sql_err)?;
            // 转入检测卡保持待办状态、不自动加入复习：待办排程行保留（缺失则补建），
            // 复习行恒为 enabled=0，故不会同时进入阅读与复习两个队列。
            ensure_reading(&tx, id, now, tz.as_ref())?;
        }
    }
    let update = "UPDATE nodes SET kind=?2, content=?3, answer=?4, answer_objects=?5, revision=revision+1, updated_at=?6 WHERE id=?1";
    tx.execute(
        update,
        params![
            id,
            target,
            content,
            answer,
            answer_objects,
            format_iso_utc(now)
        ],
    )
    .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"card": crate::mobile::detail(db, id)?}))
}
