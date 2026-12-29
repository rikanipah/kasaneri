//! 挂载端内容应用执行：待应用队列、冲突列表与裁决（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 待应用节点队列 ----------

pub(crate) fn record_result(
    results: &mut Vec<(String, Value)>,
    positions: &mut HashMap<String, usize>,
    node_id: &str,
    result: Value,
) {
    if let Some(position) = positions.get(node_id) {
        results[*position].1 = result;
    } else {
        positions.insert(node_id.to_owned(), results.len());
        results.push((node_id.to_owned(), result));
    }
}

pub(crate) fn results_to_json(results: &[(String, Value)]) -> Value {
    Value::Array(
        results
            .iter()
            .map(|(node_id, result)| json!({"nodeId": node_id, "result": result}))
            .collect(),
    )
}

pub(crate) fn push_waiting(
    waiting: &mut HashMap<String, Vec<String>>,
    ids: &[String],
    node_id: &str,
) {
    for id in ids {
        let dependents = waiting.entry(id.clone()).or_default();
        if !dependents.iter().any(|known| known == node_id) {
            dependents.push(node_id.to_owned());
        }
    }
}

pub(crate) fn result_ids(result: &Value) -> Vec<String> {
    result
        .get("ids")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn run_deferred_pass(
    db: &Connection,
    deferrable: &[String],
    main_results: &[(String, Value)],
    version_hash: VersionHash,
    merged_count: &mut usize,
    degraded: &mut Vec<String>,
) -> KnResult<(Vec<(String, Value)>, bool)> {
    let mut sub_results: Vec<(String, Value)> = Vec::new();
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut queued: HashSet<String> = deferrable.iter().cloned().collect();
    let mut waiting: HashMap<String, Vec<String>> = HashMap::new();
    let mut work: Vec<String> = deferrable.to_vec();
    let mut deferred_sources: Vec<String> = Vec::new();
    let mut index = 0usize;
    while index < work.len() {
        let node_id = work[index].clone();
        index += 1;
        queued.remove(&node_id);
        let mut deferred_out = Vec::new();
        let outcome = apply_node(
            db,
            &node_id,
            version_hash,
            false,
            deferrable,
            &mut deferred_out,
            degraded,
        )?;
        if outcome.merged {
            *merged_count += 1;
        }
        for source_id in deferred_out {
            if !deferred_sources.iter().any(|known| known == &source_id) {
                deferred_sources.push(source_id);
            }
        }
        record_result(
            &mut sub_results,
            &mut positions,
            &node_id,
            outcome.result.clone(),
        );
        if is_deferrable_result(&outcome.result) {
            push_waiting(&mut waiting, &result_ids(&outcome.result), &node_id);
        } else if outcome.result.get("status").and_then(Value::as_str) == Some("applied") {
            if let Some(dependents) = waiting.remove(&node_id) {
                for dependent in dependents {
                    if queued.insert(dependent.clone()) {
                        work.push(dependent);
                    }
                }
            }
        }
    }
    let mut existing = Vec::new();
    for source_id in &deferred_sources {
        if node_exists(db, source_id)? {
            existing.push(source_id.clone());
        }
    }
    let merged_plan = crate::mobile_content_apply::plan_content_apply_pending_merge(&json!({
        "results": results_to_json(main_results),
        "updates": results_to_json(&sub_results),
        "deferredSources": deferred_sources,
        "existing": existing,
    }))?;
    let rollback = merged_plan
        .get("rollback")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let entries: Vec<(String, Value)> = merged_plan
        .get("entries")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|entry| {
                    (
                        entry
                            .get("nodeId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        entry.get("result").cloned().unwrap_or(Value::Null),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    Ok((entries, rollback))
}

/// 挂载端待应用节点批量执行：对齐桌面 `applyPendingContentNodes` 顺序与延后重试。
pub fn apply_pending(db: &mut Connection, version_hash: VersionHash) -> KnResult<Value> {
    let mut tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    crate::mobile_content_journal::ensure_sequence(&tx)?;
    let queue: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT node_id FROM sync_content_pending ORDER BY node_id")
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row.map_err(map_sql_err)?);
        }
        out
    };
    let mut results: Vec<(String, Value)> = Vec::new();
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut merged_count: usize = 0;
    let mut degraded: Vec<String> = Vec::new();
    let mut queued: HashSet<String> = queue.iter().cloned().collect();
    let mut waiting: HashMap<String, Vec<String>> = HashMap::new();
    let mut work: Vec<String> = queue;
    let mut index = 0usize;
    while index < work.len() {
        let node_id = work[index].clone();
        index += 1;
        queued.remove(&node_id);
        let mut deferred_out = Vec::new();
        let outcome = apply_node(
            &tx,
            &node_id,
            version_hash,
            false,
            &[],
            &mut deferred_out,
            &mut degraded,
        )?;
        if outcome.merged {
            merged_count += 1;
        }
        record_result(
            &mut results,
            &mut positions,
            &node_id,
            outcome.result.clone(),
        );
        if is_deferrable_result(&outcome.result) {
            push_waiting(&mut waiting, &result_ids(&outcome.result), &node_id);
        } else if outcome.result.get("status").and_then(Value::as_str) == Some("applied") {
            if let Some(dependents) = waiting.remove(&node_id) {
                for dependent in dependents {
                    if queued.insert(dependent.clone()) {
                        work.push(dependent);
                    }
                }
            }
        }
    }
    let pending_plan = crate::mobile_content_apply::plan_content_apply_pending(&json!({
        "results": results_to_json(&results),
    }))?;
    let deferrable: Vec<String> = pending_plan
        .get("deferrable")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let has_cycle = pending_plan
        .get("hasDeferredCycle")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if has_cycle {
        let sp = tx.savepoint().map_err(map_sql_err)?;
        let outcome = run_deferred_pass(
            &sp,
            &deferrable,
            &results,
            version_hash,
            &mut merged_count,
            &mut degraded,
        )?;
        let (entries, rollback) = outcome;
        if rollback {
            drop(sp);
        } else {
            sp.commit().map_err(map_sql_err)?;
            results = entries;
        }
    }
    let remaining: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT node_id FROM sync_content_pending ORDER BY node_id")
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row.map_err(map_sql_err)?);
        }
        out
    };
    tx.commit().map_err(map_sql_err)?;

    let mut applied = 0usize;
    let mut current_count = 0usize;
    let mut empty_count = 0usize;
    let mut conflicts = Vec::new();
    let mut structure_conflicts = Vec::new();
    let mut pending = Vec::new();
    let mut missing_assets: Vec<String> = Vec::new();
    for (node_id, result) in &results {
        match result
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
        {
            "applied" => applied += 1,
            "current" => current_count += 1,
            "empty" => empty_count += 1,
            "conflict" => conflicts.push(json!({
                "nodeId": node_id,
                "versionIds": result.get("versionIds").cloned().unwrap_or_else(|| json!([])),
            })),
            "pending" => {
                let reason = result
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let ids = result.get("ids").cloned().unwrap_or_else(|| json!([]));
                pending.push(json!({"nodeId": node_id, "reason": reason, "ids": ids}));
                if matches!(
                    reason,
                    "structure" | "deletion" | "restore" | "parent" | "cycle" | "children"
                ) {
                    structure_conflicts
                        .push(json!({"nodeId": node_id, "reason": reason, "ids": ids}));
                }
                if reason == "attachment" {
                    for id in result_ids(result) {
                        if !missing_assets.iter().any(|known| known == &id) {
                            missing_assets.push(id);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    missing_assets.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    let mut unique_degraded: Vec<String> = Vec::new();
    for item in degraded {
        if !unique_degraded.iter().any(|known| known == &item) {
            unique_degraded.push(item);
        }
    }
    Ok(json!({
        "applied": applied,
        "merged": merged_count,
        "conflicts": conflicts,
        "structureConflicts": structure_conflicts,
        "pending": pending,
        "pendingNodeIds": remaining,
        "missingAssets": missing_assets,
        "current": current_count,
        "empty": empty_count,
        "degraded": unique_degraded,
    }))
}

// ---------- 冲突列表与裁决 ----------

/// 挂载端内容冲突列表：对齐桌面 `listConflicts(false)`，仅列出多于一个头的待应用节点。
pub fn conflicts_list(db: &Connection, version_hash: VersionHash) -> KnResult<Value> {
    let mut stmt = db
        .prepare("SELECT node_id FROM sync_content_pending ORDER BY node_id")
        .map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    let mut node_ids = Vec::new();
    for row in mapped {
        node_ids.push(row.map_err(map_sql_err)?);
    }
    drop(stmt);
    let mut out = Vec::new();
    for node_id in node_ids {
        let (heads, missing) = inspect_versions(db, &node_id, version_hash)?;
        if !missing.is_empty() || heads.is_empty() {
            continue;
        }
        if heads.len() == 1 {
            continue;
        }
        out.push(json!({
            "kind": "content",
            "nodeId": node_id,
            "localVersionId": local_version_id(db, &node_id)?,
            "versions": heads,
        }));
    }
    Ok(Value::Array(out))
}

/// 挂载端内容冲突裁决：对齐桌面 `choose`，插入合并版本、入待应用队列并立即应用该节点。
pub fn resolve(db: &mut Connection, args: &Value, version_hash: VersionHash) -> KnResult<Value> {
    let node_id = args
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid("内容应用节点无效。"))?
        .to_owned();
    let expected_heads: Vec<String> = args
        .get("expectedHeads")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let raw_choice = args
        .get("choice")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    crate::mobile_content_journal::ensure_sequence(&tx)?;
    capture_if_dirty(&tx, &node_id, version_hash)?;
    let (heads, missing) = inspect_versions(&tx, &node_id, version_hash)?;
    let local_id = local_version_id(&tx, &node_id)?;
    let choice = match raw_choice.as_str() {
        "local" => local_id.clone().unwrap_or_default(),
        "remote" => {
            let others: Vec<&Value> = heads
                .iter()
                .filter(|head| head.get("id").and_then(Value::as_str) != local_id.as_deref())
                .collect();
            if others.len() == 1 {
                others[0]
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            } else {
                return Err(invalid("所选卡片版本无效。"));
            }
        }
        other => other.to_owned(),
    };
    let plan = crate::mobile_content_apply_choice::plan_content_choose(
        &json!({
            "nodeId": node_id,
            "expectedHeads": expected_heads,
            "choice": choice,
            "heads": heads,
            "missing": missing,
            "deviceName": setting_or_null(&tx, "syncDeviceName")?,
            "indexId": setting_or_null(&tx, "syncContentIndexId")?,
            "seq": setting_or_null(&tx, "syncContentSequence")?,
        }),
        version_hash,
    )?;
    if plan.get("decision").and_then(Value::as_str) == Some("error") {
        let message = plan
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("无效的冲突选择。");
        return Err(invalid(message));
    }
    let version = plan
        .get("version")
        .cloned()
        .ok_or_else(|| invalid("内容冲突裁决缺少新版本。"))?;
    let inserted = insert_version(&tx, &version)?;
    if inserted {
        if let Some(edit_choice) = plan.get("editChoice").filter(|value| value.is_object()) {
            let seq = setting_or_null(&tx, "syncContentSequence")?;
            let mut stored_choice = edit_choice.clone();
            if let Some(obj) = stored_choice.as_object_mut() {
                obj.insert("seq".to_owned(), seq);
            }
            set_setting_value(
                &tx,
                &format!("syncContentEditChoice:{node_id}"),
                &stored_choice,
            )?;
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO sync_content_pending VALUES(?1)",
        [&node_id],
    )
    .map_err(map_sql_err)?;
    let version_id = version
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let mut deferred_out = Vec::new();
    let mut degraded = Vec::new();
    let outcome = apply_node(
        &tx,
        &node_id,
        version_hash,
        false,
        &[],
        &mut deferred_out,
        &mut degraded,
    )?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({
        "ok": true,
        "versionId": version_id,
        "status": outcome.result.get("status").cloned().unwrap_or(Value::Null),
        "result": outcome.result,
        "degraded": degraded,
    }))
}
