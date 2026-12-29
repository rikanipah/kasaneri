//! 挂载端内容应用执行：单节点应用（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 单节点应用 ----------

pub(crate) struct Outcome {
    pub(crate) result: Value,
    pub(crate) merged: bool,
}

pub(crate) fn is_deferrable_result(result: &Value) -> bool {
    result.get("status").and_then(Value::as_str) == Some("pending")
        && matches!(
            result.get("reason").and_then(Value::as_str),
            Some("parent" | "source" | "children" | "cycle")
        )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_node(
    db: &Connection,
    node_id: &str,
    version_hash: VersionHash,
    editing: bool,
    deferrable_sources: &[String],
    deferred_out: &mut Vec<String>,
    degraded: &mut Vec<String>,
) -> KnResult<Outcome> {
    capture_if_dirty(db, node_id, version_hash)?;
    let (heads, missing) = inspect_versions(db, node_id, version_hash)?;
    let previous = local_version(db, node_id)?;
    let guard = setting_or_null(db, &format!("syncDeletionGuard:{node_id}"))?;
    let previous_id = previous
        .as_ref()
        .and_then(|version| version.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    let head_plan = crate::mobile_content_apply::plan_content_apply_head(
        &json!({
            "nodeId": node_id,
            "editing": editing,
            "heads": heads,
            "missing": missing,
            "deletionGuard": guard,
            "previousId": previous_id,
        }),
        version_hash,
    )?;
    let decision = head_plan
        .get("decision")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut merged = false;
    match decision {
        "history" => {
            return Ok(Outcome {
                result: json!({
                    "status": "pending",
                    "reason": "history",
                    "ids": head_plan.get("ids").cloned().unwrap_or_else(|| json!([])),
                }),
                merged,
            });
        }
        "empty" => {
            delete_pending(db, node_id)?;
            return Ok(Outcome {
                result: json!({"status": "empty"}),
                merged,
            });
        }
        "conflict" => {
            return Ok(Outcome {
                result: json!({
                    "status": "conflict",
                    "versionIds": head_plan.get("versionIds").cloned().unwrap_or_else(|| json!([])),
                }),
                merged,
            });
        }
        "editing" => {
            return Ok(Outcome {
                result: json!({"status": "pending", "reason": "editing"}),
                merged,
            });
        }
        "current" | "continue" => {}
        _ => return Err(invalid("内容应用计划结果无效。")),
    }
    let head = head_plan
        .get("head")
        .cloned()
        .ok_or_else(|| invalid("内容应用计划缺少头版本。"))?;
    let insert_head = head_plan
        .get("insertHead")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if insert_head && insert_version(db, &head)? {
        merged = true;
    }
    let head_id = head
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if decision == "current" {
        set_local_version(db, node_id, &head_id)?;
        delete_pending(db, node_id)?;
        return Ok(Outcome {
            result: json!({"status": "current", "versionId": head_id}),
            merged,
        });
    }
    let value = head.get("value").cloned().unwrap_or(Value::Null);
    let ascending = ascending_priority(db)?;
    let row = read_node_row(db, node_id)?;
    let current = row.as_ref().filter(|item| !item.deleted);
    let stored = row.as_ref();
    let purged = stored.is_none() && is_purged_node(db, node_id)?;
    let current_has_children = if current.is_some() {
        has_children(db, node_id)?
    } else {
        false
    };
    let guard_head = guard.get("head").and_then(Value::as_str);
    let history_ok = if value.is_null() && current.is_some() && guard_head == Some(head_id.as_str())
    {
        deletion_history_ok(db, node_id, guard.get("digest"), version_hash)?
    } else {
        true
    };
    let live_child_ids = if value.is_null() && current_has_children {
        Some(read_live_child_ids(db, node_id)?)
    } else {
        None
    };
    let restoring = current.is_none() && stored.is_some();
    let stored_kind = stored.map(|item| item.kind.as_str());
    let value_kind = value.get("kind").and_then(Value::as_str);
    let deleted_schedule =
        if restoring && value.is_object() && stored_kind.is_some() && stored_kind == value_kind {
            read_deleted_schedule(db, node_id)?
        } else {
            Value::Null
        };
    let transition_plan = if value.is_object() {
        plan_kind_transition(db, node_id, stored_kind, &value, ascending)?
    } else {
        KindTransitionPlan::None
    };
    let transition_blocked = matches!(transition_plan, KindTransitionPlan::Blocked);
    let path = match value
        .get("parentId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        Some(parent_id) => Value::Array(read_path(db, parent_id)?),
        None => Value::Null,
    };
    let source = match value
        .get("sourceId")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        Some(source_id) => {
            if node_exists(db, source_id)? {
                json!({"exists": true, "dead": false})
            } else {
                let (source_heads, source_missing) = inspect_versions(db, source_id, version_hash)?;
                json!({
                    "exists": false,
                    "missing": source_missing,
                    "heads": source_heads,
                    "purged": is_purged_node(db, source_id)?,
                })
            }
        }
        None => Value::Null,
    };
    let attachments = match (
        value.get("title").and_then(Value::as_str),
        value.get("content").and_then(Value::as_str),
        value.get("answer").and_then(Value::as_str),
    ) {
        (Some(_), Some(content), Some(answer)) => missing_attachments(db, content, answer)?,
        _ => Vec::new(),
    };
    let todo_start = if value.is_object() && stored.is_none() && !purged {
        json!({
            "ascending": ascending,
            "localClear": local_clear_id(db, node_id)?.is_some(),
            "unavailable": js_truthy(&setting_or_null(db, &format!("todoStartUnavailable:{node_id}"))?),
            "existingSeed": js_truthy(&setting_or_null(db, &format!("todoStart:{node_id}"))?),
            "readingStateExists": reading_state_exists(db, node_id)?,
        })
    } else {
        Value::Null
    };
    let current_arg = current
        .map(|item| {
            json!({
                "kind": item.kind,
                "title": item.title,
                "hasChildren": current_has_children,
                "content": stored_display(&item.content, item.content_objects.as_deref()),
                "answer": stored_display(&item.answer, item.answer_objects.as_deref()),
            })
        })
        .unwrap_or(Value::Null);
    let stored_arg = stored
        .map(|item| json!({"kind": item.kind}))
        .unwrap_or(Value::Null);
    let previous_arg = previous
        .as_ref()
        .map(|version| json!({"value": version.get("value").cloned().unwrap_or(Value::Null)}))
        .unwrap_or(Value::Null);
    let step_args = json!({
        "nodeId": node_id,
        "head": head,
        "allowPurged": false,
        "current": current_arg,
        "stored": stored_arg,
        "purged": purged,
        "guard": guard,
        "historyOk": history_ok,
        "liveChildIds": live_child_ids,
        "previous": previous_arg,
        "deferrableSources": deferrable_sources,
        "placement": {
            "ascending": ascending,
            "transitionBlocked": transition_blocked,
            "path": path,
        },
        "hasTransition": matches!(transition_plan, KindTransitionPlan::Action(_)),
        "source": source,
        "attachments": attachments,
        "deletedSchedule": deleted_schedule,
        "todoStart": todo_start,
    });
    let plan = crate::mobile_content_apply_step::plan_content_apply_step(&step_args, version_hash)?;
    if let Some(deferred) = plan.get("deferredSource").and_then(Value::as_str) {
        if !deferred.is_empty() && !deferred_out.iter().any(|id| id == deferred) {
            deferred_out.push(deferred.to_owned());
        }
    }
    let plan_decision = plan
        .get("decision")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut reading_point_action = None;
    if plan.get("placement").is_some_and(Value::is_object) && value.is_object() {
        match plan_reading_points(db, node_id, &value, stored_kind, stored)? {
            ReadingPointPlan::Blocked => {
                return Ok(Outcome {
                    result: json!({"status": "pending", "reason": "structure"}),
                    merged,
                });
            }
            ReadingPointPlan::None => {}
            ReadingPointPlan::Apply(action) => reading_point_action = Some(action),
        }
    }
    if plan_decision == "result" {
        let result = plan.get("result").cloned().unwrap_or(Value::Null);
        let writes = plan
            .get("writes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let now = now_ms();
        for write in &writes {
            match write
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
            {
                "deleteSetting" => {
                    let key = write.get("key").and_then(Value::as_str).unwrap_or("");
                    db.execute("DELETE FROM settings WHERE key=?1", [key])
                        .map_err(map_sql_err)?;
                }
                "removeSyncedNode" => {
                    if current.is_some() {
                        remove_synced_node(db, node_id, now)?;
                    }
                }
                "writeLocalVersion" => write_local_version(db, write)?,
                "deleteDirtyNode" => delete_dirty(db, node_id)?,
                _ => {}
            }
        }
        settle_pending(db, node_id, &result)?;
        return Ok(Outcome { result, merged });
    }
    if plan_decision != "write" {
        return Err(invalid("内容应用计划结果无效。"));
    }
    if !value.is_object() {
        return Ok(Outcome {
            result: json!({"status": "pending", "reason": "structure"}),
            merged,
        });
    }
    let placement = plan.get("placement").cloned().unwrap_or(Value::Null);
    if !placement.is_object() {
        return Ok(Outcome {
            result: json!({"status": "pending", "reason": "structure"}),
            merged,
        });
    }
    let effective_source = plan
        .get("effectiveSourceId")
        .cloned()
        .unwrap_or(Value::Null);
    let now = now_ms();
    let writes = plan
        .get("write")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut transition_action = match transition_plan {
        KindTransitionPlan::Action(action) => Some(*action),
        _ => None,
    };
    let mut reading_point_action = reading_point_action;
    let reading_point_save = plan
        .get("readingPointSave")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut run_writes = || -> KnResult<()> {
        for write in &writes {
            match write
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
            {
                "writeSyncedNode" => {
                    let restore = write
                        .get("restore")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    write_synced_node(
                        db,
                        node_id,
                        &value,
                        &placement,
                        &effective_source,
                        restore,
                        stored,
                        degraded,
                        now,
                    )?;
                }
                "kindTransition" => {
                    if let Some(action) = transition_action.take() {
                        execute_kind_transition(db, node_id, action)?;
                    }
                }
                "insertTodoStart" => {
                    let due = write.get("due").and_then(Value::as_i64).unwrap_or(0);
                    db.execute(
                        "INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?1,?2,1)",
                        params![node_id, due],
                    )
                    .map_err(map_sql_err)?;
                }
                "setSetting" => apply_setting_write(db, write)?,
                "movePoints" => {
                    if let Some(action) = reading_point_action.take() {
                        execute_reading_point_action(db, node_id, &head_id, action)?;
                    }
                }
                other => degraded.push(format!("write:{other}:{node_id}")),
            }
        }
        Ok(())
    };
    if reading_point_save {
        with_reading_point_save(db, node_id, &mut run_writes)?;
    } else {
        run_writes()?;
    }
    let tail = plan
        .get("tail")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for write in &tail {
        match write
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
        {
            "applyAdjustment" => apply_adjustment(db, node_id, &value, ascending)?,
            "setReviewEnabled" => {
                let enabled = write.get("enabled").and_then(Value::as_i64).unwrap_or(0);
                db.execute(
                    "UPDATE review_cards SET enabled=?1,revision=revision+1 WHERE node_id=?2",
                    params![enabled, node_id],
                )
                .map_err(map_sql_err)?;
            }
            "setReadingEnabled" => {
                let enabled = write.get("enabled").and_then(Value::as_i64).unwrap_or(0);
                db.execute(
                    "UPDATE reading_state SET enabled=?1,revision=revision+1 WHERE node_id=?2",
                    params![enabled, node_id],
                )
                .map_err(map_sql_err)?;
            }
            "writeLocalVersion" => write_local_version(db, write)?,
            "deleteDirtyNode" => delete_dirty(db, node_id)?,
            "setSetting" => apply_setting_write(db, write)?,
            other => degraded.push(format!("tail:{other}:{node_id}")),
        }
    }
    let result = plan.get("result").cloned().unwrap_or(Value::Null);
    settle_pending(db, node_id, &result)?;
    Ok(Outcome { result, merged })
}
