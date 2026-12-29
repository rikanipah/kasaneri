//! 挂载端内容删除/恢复执行：节点移除、优先度调整与头版本裁决（由 `mobile_content_deletion_exec` 拆分子模块）。
use super::*;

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

// ---------- 单节点应用（对齐 desktop applyVersion） ----------

#[derive(PartialEq, Eq)]
pub(crate) enum HeadDecision {
    True,
    Mirror,
    False,
}

pub(crate) enum EditDecision {
    Local,
    Mirror,
    Reject,
}

pub(crate) fn node_state(db: &Connection, node_id: &str) -> KnResult<&'static str> {
    let row: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT kind,deleted_at FROM nodes WHERE id=?1",
            [node_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(match row {
        None => "missing",
        Some((kind, _)) if kind == "folder" => "folder",
        Some((_, None)) => "live",
        Some((_, Some(_))) => "deleted",
    })
}

pub(crate) fn plan_deletion(op: &str, args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    crate::mobile_content_deletion::plan_content_deletion_op(op, args, version_hash)
        .ok_or_else(|| invalid("删除计划缺失。"))?
}

pub(crate) fn plan_promotion(op: &str, args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    crate::mobile_content_adjustment_promotion::plan_content_promotion_op(op, args, version_hash)
        .ok_or_else(|| invalid("提升计划缺失。"))?
}

pub(crate) fn plan_edit_choice(
    op: &str,
    args: &Value,
    version_hash: VersionHash,
) -> KnResult<Value> {
    crate::mobile_content_edit_choice::plan_content_edit_choice_op(op, args, version_hash)
        .ok_or_else(|| invalid("编辑选择计划缺失。"))?
}

pub(crate) fn live_node_parent(db: &Connection, node_id: &str) -> KnResult<Value> {
    let row: Option<Option<String>> = db
        .query_row(
            "SELECT parent_id FROM nodes WHERE id=?1 AND deleted_at IS NULL",
            [node_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    Ok(match row {
        Some(parent_id) => json!({"parentId": parent_id}),
        None => Value::Null,
    })
}

/// 对齐桌面 `confirmedChildren`：核对本机提升记录与子卡移位，确认第二个删除头。
pub(crate) fn confirmed_children(
    db: &Connection,
    deletion: &Value,
    head: &Value,
    version_hash: VersionHash,
) -> KnResult<Option<Value>> {
    let node_id = deletion
        .get("nodeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let local = local_version_ids(db, node_id)?;
    let saved = setting_or_null(db, &format!("trashPromotedChildren:{node_id}"))?;
    let plan = plan_promotion(
        "planContentPromotionConfirmPlan",
        &json!({
            "nodeId": node_id,
            "deletion": deletion,
            "head": head,
            "local": local,
            "saved": saved,
        }),
        version_hash,
    )?;
    if plan.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(None);
    }
    let planned = plan
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut entries = Vec::with_capacity(planned.len());
    for entry in &planned {
        let entry_node = entry
            .get("nodeId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let dirty: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_content_dirty WHERE node_id=?1)",
                [&entry_node],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        let (child_heads, child_missing) = inspect_versions(db, &entry_node, version_hash)?;
        let prior = match entry.get("before").and_then(Value::as_str) {
            Some(before) => read_versions(db, &[before.to_owned()])?
                .into_iter()
                .next()
                .unwrap_or(Value::Null),
            None => Value::Null,
        };
        entries.push(json!({
            "nodeId": entry_node,
            "before": entry.get("before").cloned().unwrap_or(Value::Null),
            "after": entry.get("after").cloned().unwrap_or(Value::Null),
            "dirty": dirty,
            "localChild": local_version_ids(db, &entry_node)?,
            "child": live_node_parent(db, &entry_node)?,
            "inspect": {"heads": child_heads, "missing": child_missing},
            "prior": prior,
        }));
    }
    let check = plan_promotion(
        "planContentPromotionConfirmCheck",
        &json!({
            "nodeId": node_id,
            "saved": saved,
            "entries": entries,
        }),
        version_hash,
    )?;
    Ok(check.get("moved").filter(|value| !value.is_null()).cloned())
}

/// 对齐桌面 `inspectEditChoice`：沿编辑链逐档核对本机选择记录，区分本机裁决与异机镜像。
pub(crate) fn inspect_edit_choice(
    db: &Connection,
    parent: &Value,
    deletion_id: &str,
    edit: &Value,
    head: &Value,
    version_hash: VersionHash,
) -> KnResult<EditDecision> {
    let node_id = parent
        .get("nodeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let local = local_version_ids(db, node_id)?;
    let raw_choice: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key=?1",
            [format!("syncContentEditChoice:{node_id}")],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let has_choice = raw_choice.is_some();
    let choice = raw_choice
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null);
    let seq = if has_choice {
        choice
            .as_object()
            .and_then(|obj| obj.get("seq"))
            .and_then(|value| js_safe_integer(Some(value)))
            .filter(|seq| *seq >= 1)
    } else {
        None
    };
    let since_row = match seq {
        Some(seq) => {
            let row: Option<(String, i64)> = db
                .query_row(
                    "SELECT version_id,seq FROM sync_content_versions WHERE seq>?1 ORDER BY seq LIMIT 1",
                    [seq - 1],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(map_sql_err)?;
            row.map_or(
                Value::Null,
                |(version_id, seq)| json!({"version_id": version_id, "seq": seq}),
            )
        }
        None => Value::Null,
    };
    let mut stmt = db
        .prepare("SELECT version_id,parents FROM sync_content_versions WHERE node_id=?1")
        .map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([node_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(map_sql_err)?;
    let mut graph = Vec::new();
    for row in mapped {
        let (version_id, parents_text) = row.map_err(map_sql_err)?;
        let parents: Value = serde_json::from_str(&parents_text)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        graph.push(json!({"versionId": version_id, "parents": parents}));
    }
    drop(stmt);
    let chain = plan_edit_choice(
        "planContentEditChoiceChain",
        &json!({
            "nodeId": node_id,
            "parent": parent,
            "deletionId": deletion_id,
            "edit": edit,
            "head": head,
            "local": local,
            "hasChoice": has_choice,
            "choice": if has_choice { choice } else { Value::Null },
            "indexId": setting_or_null(db, "syncContentIndexId")?,
            "sinceRow": since_row,
            "graph": graph,
        }),
        version_hash,
    )?;
    if chain.get("status").and_then(Value::as_str) != Some("verify") {
        return Ok(EditDecision::Reject);
    }
    let ids: Vec<String> = chain
        .get("ids")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut versions = Vec::new();
    for batch in ids.chunks(200) {
        let rows = read_versions(db, batch)?;
        if rows.len() != batch.len() {
            return Ok(EditDecision::Reject);
        }
        versions.extend(rows);
    }
    let verify = plan_edit_choice(
        "planContentEditChoiceVerify",
        &json!({
            "parent": parent,
            "ids": ids,
            "versions": versions,
            "hasChoice": has_choice,
        }),
        version_hash,
    )?;
    match verify.get("decision") {
        Some(Value::String(decision)) if decision == "local" => Ok(EditDecision::Local),
        Some(Value::String(decision)) if decision == "mirror" => Ok(EditDecision::Mirror),
        Some(Value::String(decision)) if decision == "error" => {
            let message = verify
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("收到无效的卡片版本。");
            Err(invalid(message))
        }
        _ => Ok(EditDecision::Reject),
    }
}
