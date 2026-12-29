//! 挂载端内容删除/恢复执行：附件完整性、删除历史与节点写入（由 `mobile_content_deletion_exec` 拆分子模块）。
use super::*;

// ---------- 附件与历史辅助 ----------

pub(crate) fn is_version_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(is_lower_hex_byte)
}

/// 删除前原图完整性所需单附件元信息与内容摘要。
pub(crate) fn asset_integrity(db: &Connection, id: &str) -> KnResult<Value> {
    let missing = json!({"id": id, "present": false, "size": 0, "mime": "", "digest": Value::Null});
    if !is_version_digest(id) {
        return Ok(missing);
    }
    let Some(root) = db
        .path()
        .and_then(|path| std::path::Path::new(path).parent())
        .map(|p| p.to_path_buf())
    else {
        return Ok(missing);
    };
    let row: Option<(String, i64, String)> = db
        .query_row(
            "SELECT relative_path,size,mime FROM assets WHERE id=?1 AND size>=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((relative, size, mime)) = row else {
        return Ok(missing);
    };
    let Some(path) = crate::asset_files::resolve(&root, id, &relative, size as u64) else {
        return Ok(missing);
    };
    let digest = std::fs::read(&path).ok().map(|bytes| {
        Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    });
    Ok(json!({
        "id": id,
        "present": true,
        "size": size,
        "mime": mime,
        "digest": digest.map_or(Value::Null, Value::String),
    }))
}

/// 对齐桌面 `intactImages`：删除前核对正文/答案中全部图片标记与本地原图摘要。
pub(crate) fn intact_images(
    db: &Connection,
    value: &Value,
    version_hash: VersionHash,
) -> KnResult<bool> {
    let content = value.get("content").cloned().unwrap_or(Value::Null);
    let answer = value.get("answer").cloned().unwrap_or(Value::Null);
    let markers_plan = crate::mobile_content_edit_choice::plan_content_edit_choice_op(
        "planContentComplexImageMarkers",
        &json!({
            "content": content,
            "answer": answer,
            "sourceId": value.get("sourceId").cloned().unwrap_or(Value::Null),
            "anchor": value.get("anchor").cloned().unwrap_or(Value::Null),
        }),
        version_hash,
    )
    .ok_or_else(|| invalid("图片标记计划缺失。"))??;
    let markers = markers_plan.get("markers").cloned().unwrap_or(Value::Null);
    let markers_valid = !markers.is_null();
    let mut ids: Vec<String> = Vec::new();
    if let Some(sections) = markers.as_array() {
        for section in sections {
            for marker in section.as_array().into_iter().flatten() {
                if let Some(asset) = marker.get("asset").and_then(Value::as_str) {
                    if !ids.iter().any(|known| known == asset) {
                        ids.push(asset.to_owned());
                    }
                }
            }
        }
    }
    let mut assets = Vec::with_capacity(ids.len());
    for id in &ids {
        assets.push(asset_integrity(db, id)?);
    }
    let plan = crate::mobile_content_deletion::plan_content_deletion_op(
        "planContentDeletionImages",
        &json!({
            "content": content,
            "answer": answer,
            "markersValid": markers_valid,
            "ids": ids,
            "assets": assets,
        }),
        version_hash,
    )
    .ok_or_else(|| invalid("图片完整性计划缺失。"))??;
    Ok(plan.get("ok").and_then(Value::as_bool).unwrap_or(false))
}

pub(crate) fn missing_attachments(
    db: &Connection,
    content: &str,
    answer: &str,
) -> KnResult<Vec<String>> {
    let plan = crate::mobile_content_apply::plan_content_asset_ids(&json!({
        "content": content,
        "answer": answer,
    }))?;
    let mut out = Vec::new();
    for id in plan
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str))
        .into_iter()
        .flatten()
    {
        if !local_content_asset(db, id)? {
            out.push(id.to_owned());
        }
    }
    Ok(out)
}

pub(crate) fn has_deletion_schedule_conflict(db: &Connection, node_id: &str) -> KnResult<bool> {
    let sql = "SELECT 1 FROM settings \
        WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value) \
          AND json_extract(value,'$.detail.nodeId')=?1 AND json_extract(value,'$.archived')=0 \
        UNION ALL SELECT 1 FROM ( \
          SELECT 1 FROM review_log WHERE node_id=?1 AND undone_at IS NULL AND algorithm_version<>'anki:historical' \
          GROUP BY reviewed_at HAVING count(*)>1 \
        ) UNION ALL SELECT 1 FROM ( \
          SELECT 1 FROM reading_log WHERE node_id=?1 AND undone_at IS NULL \
          GROUP BY reviewed_at HAVING count(*)>1 \
        ) LIMIT 1";
    let found: Option<i64> = db
        .query_row(sql, [node_id], |r| r.get(0))
        .optional()
        .map_err(map_sql_err)?;
    Ok(found.is_some())
}

pub(crate) fn read_deletion_events(db: &Connection, node_id: &str) -> KnResult<Vec<Value>> {
    let mut stmt = db
        .prepare(
            "SELECT event_id,undone_at FROM review_log WHERE node_id=?1 \
             UNION ALL SELECT event_id,undone_at FROM reading_log WHERE node_id=?1",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok(json!({
                "event_id": r.get::<_, String>(0)?,
                "undone_at": r.get::<_, Option<i64>>(1)?,
            }))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

pub(crate) fn deletion_history_status(
    db: &Connection,
    node_id: &str,
    expected: Option<&str>,
    version_hash: VersionHash,
) -> KnResult<String> {
    let conflict = has_deletion_schedule_conflict(db, node_id)?;
    let rows = if conflict {
        Vec::new()
    } else {
        read_deletion_events(db, node_id)?
    };
    let plan = crate::mobile_content_deletion::plan_content_deletion_op(
        "planContentDeletionHistory",
        &json!({
            "conflict": conflict,
            "rows": rows,
            "hasExpected": expected.is_some(),
            "expected": expected.map_or(Value::Null, |text| json!(text)),
        }),
        version_hash,
    )
    .ok_or_else(|| invalid("删除历史计划缺失。"))??;
    Ok(plan
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned())
}

pub(crate) fn deletion_history_ok(
    db: &Connection,
    node_id: &str,
    expected: Option<&Value>,
    version_hash: VersionHash,
) -> KnResult<bool> {
    let conflict = has_deletion_schedule_conflict(db, node_id)?;
    let rows = if conflict {
        Vec::new()
    } else {
        read_deletion_events(db, node_id)?
    };
    let plan = crate::mobile_content_deletion::plan_content_deletion_op(
        "planContentDeletionHistory",
        &json!({
            "conflict": conflict,
            "rows": rows,
            "hasExpected": expected.is_some(),
            "expected": expected.cloned().unwrap_or(Value::Null),
        }),
        version_hash,
    )
    .ok_or_else(|| invalid("删除历史计划缺失。"))??;
    Ok(plan.get("status").and_then(Value::as_str) == Some("ok"))
}

// ---------- 节点写入 ----------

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
