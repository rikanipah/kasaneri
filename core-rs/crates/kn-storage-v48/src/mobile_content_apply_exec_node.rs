//! 挂载端内容应用执行：节点行读写、系统卡与优先度调整（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 节点写入 ----------

pub(crate) struct NodeRowInfo {
    pub(crate) kind: String,
    pub(crate) title: String,
    pub(crate) content: String,
    pub(crate) answer: String,
    pub(crate) content_objects: Option<String>,
    pub(crate) answer_objects: Option<String>,
    pub(crate) folder_id: Option<String>,
    pub(crate) revision: i64,
    pub(crate) deleted: bool,
}

pub(crate) fn read_node_row(db: &Connection, node_id: &str) -> KnResult<Option<NodeRowInfo>> {
    db.query_row(
        "SELECT kind,title,content,answer,folder_id,revision,deleted_at,content_objects,answer_objects FROM nodes WHERE id=?1",
        [node_id],
        |r| {
            let deleted_at: Option<String> = r.get(6)?;
            Ok(NodeRowInfo {
                kind: r.get(0)?,
                title: r.get(1)?,
                content: r.get(2)?,
                answer: r.get(3)?,
                folder_id: r.get(4)?,
                revision: r.get(5)?,
                deleted: deleted_at.is_some(),
                content_objects: r.get(7)?,
                answer_objects: r.get(8)?,
            })
        },
    )
    .optional()
    .map_err(map_sql_err)
}

pub(crate) fn ensure_system_card(db: &Connection, node_id: &str, now: i64) -> KnResult<()> {
    db.execute(
        "INSERT OR IGNORE INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) \
         SELECT id,'system-folder:default',NULL,position,?2 FROM nodes \
         WHERE id=?1 AND kind='material' AND deleted_at IS NULL",
        params![node_id, now],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn reset_study_for_kind_change(
    db: &Connection,
    node_id: &str,
    now: i64,
) -> KnResult<()> {
    ensure_system_card(db, node_id, now)?;
    db.execute(
        "UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?1 \
         AND EXISTS(SELECT 1 FROM review_cards WHERE node_id=?1 AND enabled=1) \
         AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold')",
        [node_id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?1",
        [node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn apply_adjustment(
    db: &Connection,
    node_id: &str,
    value: &Value,
    ascending: bool,
) -> KnResult<()> {
    if !ascending {
        return Ok(());
    }
    let node: Value = db
        .query_row(
            "SELECT priority FROM nodes WHERE id=?1 AND deleted_at IS NULL",
            [node_id],
            |r| Ok(json!({"priority": sql_value_to_json(r.get::<_, rusqlite::types::Value>(0)?)})),
        )
        .optional()
        .map_err(map_sql_err)?
        .unwrap_or(Value::Null);
    let state: Value = db
        .query_row(
            "SELECT enabled,reps,last_read_at,due_at,interval_ms FROM reading_state WHERE node_id=?1",
            [node_id],
            |r| {
                Ok(json!({
                    "enabled": sql_value_to_json(r.get::<_, rusqlite::types::Value>(0)?),
                    "reps": sql_value_to_json(r.get::<_, rusqlite::types::Value>(1)?),
                    "last_read_at": sql_value_to_json(r.get::<_, rusqlite::types::Value>(2)?),
                    "due_at": sql_value_to_json(r.get::<_, rusqlite::types::Value>(3)?),
                    "interval_ms": sql_value_to_json(r.get::<_, rusqlite::types::Value>(4)?),
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?
        .unwrap_or(Value::Null);
    let at = value
        .get("todoAdjustment")
        .and_then(|item| item.get("at"))
        .and_then(Value::as_i64);
    let log: Value = match at {
        Some(at) => db
            .query_row(
                "SELECT event_id,after_state FROM reading_log WHERE node_id=?1 AND reviewed_at=?2 AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1",
                params![node_id, at],
                |r| {
                    Ok(json!({
                        "event_id": r.get::<_, String>(0)?,
                        "after_state": r.get::<_, String>(1)?,
                    }))
                },
            )
            .optional()
            .map_err(map_sql_err)?
            .unwrap_or(Value::Null),
        None => Value::Null,
    };
    let saved = setting_or_null(db, &format!("todoAdjustment:{node_id}"))?;
    let plan = crate::mobile_content_adjustment::plan_content_adjustment_op(
        "planContentAdjustmentApply",
        &json!({
            "ascending": ascending,
            "value": value,
            "node": node,
            "state": state,
            "log": log,
            "saved": saved,
        }),
    )
    .ok_or_else(|| invalid("优先度调整计划缺失。"))??;
    if plan.get("write").and_then(Value::as_bool) != Some(true) {
        return Ok(());
    }
    let setting = plan.get("setting").cloned().unwrap_or(Value::Null);
    set_setting_value(db, &format!("todoAdjustment:{node_id}"), &setting)?;
    let due = plan.get("due").and_then(Value::as_i64).unwrap_or(0);
    let interval = plan.get("interval").and_then(Value::as_i64).unwrap_or(0);
    db.execute(
        "UPDATE reading_state SET due_at=?1,interval_ms=?2,revision=revision+1 WHERE node_id=?3",
        params![due, interval, node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
