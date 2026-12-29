//! 挂载端内容应用执行：节点写入与删除（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

#[allow(clippy::too_many_arguments)]
pub(crate) fn write_synced_node(
    db: &Connection,
    node_id: &str,
    value: &Value,
    placement: &Value,
    effective_source: &Value,
    restore: bool,
    stored: Option<&NodeRowInfo>,
    _degraded: &mut Vec<String>,
    now: i64,
) -> KnResult<()> {
    let obj = value.as_object().ok_or_else(|| invalid("卡片内容无效。"))?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|kind| matches!(*kind, "folder" | "topic" | "material" | "cloze"))
        .ok_or_else(|| invalid("卡片类型无效。"))?;
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("卡片标题无效。"))?;
    let content = obj
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("卡片正文无效。"))?;
    let answer = obj
        .get("answer")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("卡片答案无效。"))?;
    let parent_id = obj
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty());
    let source_id = effective_source.as_str().filter(|text| !text.is_empty());
    let anchor_text = match obj.get("anchor") {
        Some(value) if js_truthy(value) => {
            Some(serde_json::to_string(value).map_err(|e| KnError::Serialization(e.to_string()))?)
        }
        _ => None,
    };
    let position = js_safe_integer(obj.get("position")).ok_or_else(|| invalid("卡片位置无效。"))?;
    let priority = placement
        .get("priority")
        .and_then(|value| js_safe_integer(Some(value)));
    let folder_id = placement
        .get("folderId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty());
    let (raw_content, content_objects) = store_document(content);
    let (raw_answer, answer_objects) = store_document(answer);
    let iso = format_iso_utc(now);
    let study_ready: i64 = if kind == "folder" { 0 } else { 1 };

    match stored {
        None => {
            db.execute(
                "INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,content_objects,answer_objects,anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready) \
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'{}',?12,?12,?13,?14,?15,?15)",
                params![
                    node_id,
                    parent_id,
                    source_id,
                    kind,
                    title,
                    raw_content,
                    raw_answer,
                    content_objects,
                    answer_objects,
                    anchor_text,
                    position,
                    iso,
                    folder_id,
                    priority,
                    study_ready,
                ],
            )
            .map_err(map_sql_err)?;
            if kind == "material" {
                ensure_system_card(db, node_id, now)?;
            }
            if kind != "folder" {
                set_setting_value(db, "studySeededV3", &json!(false))?;
            }
        }
        Some(row) => {
            if row.deleted != restore {
                return Err(invalid("卡片已变更，请重新检查同步版本。"));
            }
            let deleted_clause = if restore { "IS NOT NULL" } else { "IS NULL" };
            let sql = format!(
                "UPDATE nodes SET kind=?1,parent_id=?2,source_id=?3,title=?4,content=?5,answer=?6,\
                 content_objects=?7,answer_objects=?8,anchor=?9,position=?10,priority=?11,\
                 revision=revision+1,updated_at=?12,deleted_at=NULL,study_ready=?13,push_ready=?13 \
                 WHERE id=?14 AND kind=?15 AND revision=?16 AND deleted_at {deleted_clause}"
            );
            let changed = db
                .execute(
                    &sql,
                    params![
                        kind,
                        parent_id,
                        source_id,
                        title,
                        raw_content,
                        raw_answer,
                        content_objects,
                        answer_objects,
                        anchor_text,
                        position,
                        priority,
                        iso,
                        study_ready,
                        node_id,
                        row.kind,
                        row.revision,
                    ],
                )
                .map_err(map_sql_err)?;
            if changed != 1 {
                return Err(invalid("卡片已变更，请重新检查同步版本。"));
            }
            if row.kind != "folder" && row.folder_id.as_deref() != folder_id {
                db.execute(
                    "WITH RECURSIVE branch(id) AS (SELECT ?1 UNION ALL \
                       SELECT n.id FROM nodes n JOIN branch b ON n.parent_id=b.id) \
                     UPDATE nodes SET folder_id=?2 WHERE id IN (SELECT id FROM branch)",
                    params![node_id, folder_id],
                )
                .map_err(map_sql_err)?;
            }
            let anchors_changed = row.content != raw_content || row.answer != raw_answer;
            if anchors_changed && row.kind != "folder" {
                remap_child_anchors(
                    db,
                    node_id,
                    &row.content,
                    &raw_content,
                    &row.answer,
                    &raw_answer,
                )?;
            }
            if row.kind != kind {
                reset_study_for_kind_change(db, node_id, now)?;
                set_setting_value(db, "studySeededV3", &json!(false))?;
            } else if kind == "material" {
                ensure_system_card(db, node_id, now)?;
            }
            if restore {
                db.execute(
                    "UPDATE trash SET restored_at=?1 WHERE node_id=?2 AND purged_at IS NULL",
                    params![now, node_id],
                )
                .map_err(map_sql_err)?;
            }
        }
    }
    crate::fts::fts_index_sync(db, node_id, false)?;
    crate::assets::sync(
        db,
        node_id,
        &raw_content,
        &raw_answer,
        &content_objects,
        &answer_objects,
    )?;
    Ok(())
}

pub(crate) fn remove_synced_node(db: &Connection, node_id: &str, now: i64) -> KnResult<()> {
    if node_id == "folder:unfiled" || has_children(db, node_id)? {
        return Err(invalid("此卡片暂时不能应用对端删除。"));
    }
    let row: Option<(Option<String>, String, String)> = db
        .query_row(
            "SELECT parent_id,kind,title FROM nodes WHERE id=?1 AND deleted_at IS NULL",
            [node_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((parent_id, kind, title)) = row else {
        return Ok(());
    };
    let iso = format_iso_utc(now);
    db.execute(
        "UPDATE nodes SET deleted_at=?2 WHERE id=?1",
        params![node_id, iso],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "UPDATE review_cards SET enabled=0 WHERE node_id=?1",
        [node_id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "UPDATE reading_state SET enabled=0 WHERE node_id=?1",
        [node_id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "DELETE FROM settings WHERE key='trashClearBatch:'||?1",
        [node_id],
    )
    .map_err(map_sql_err)?;
    db.execute(
        "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,restored_at,purged_at) \
         VALUES(?1,?2,?3,?4,?5,NULL,NULL) \
         ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,parent_id=excluded.parent_id,\
         kind=excluded.kind,title=excluded.title,restored_at=NULL,purged_at=NULL",
        params![node_id, now, parent_id, kind, title],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
