//! 挂载端内容应用执行：阅读点移动与编辑（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 阅读点移动与编辑（对齐桌面 planReadingPointMove / planPointEdit） ----------

pub(crate) fn parse_objects(encoded: Option<&str>) -> KnResult<Value> {
    match encoded {
        Some(text) if text != "[]" => {
            serde_json::from_str(text).map_err(|err| KnError::Serialization(err.to_string()))
        }
        _ => Ok(Value::Array(Vec::new())),
    }
}

pub(crate) fn stored_display(raw: &str, encoded: Option<&str>) -> String {
    let text = match encoded {
        Some(text) if text != "[]" => text,
        _ => "[]",
    };
    crate::mobile_document::Field::new(raw, text)
        .map(|field| field.display)
        .unwrap_or_else(|_| raw.to_owned())
}

pub(crate) fn stored_docs_json(row: &NodeRowInfo) -> KnResult<Value> {
    Ok(json!({
        "content": {
            "text": row.content,
            "objects": parse_objects(row.content_objects.as_deref())?,
        },
        "answer": {
            "text": row.answer,
            "objects": parse_objects(row.answer_objects.as_deref())?,
        },
    }))
}

pub(crate) fn target_fields(value: &Value) -> Value {
    json!({
        "kind": value.get("kind").cloned().unwrap_or(Value::Null),
        "content": value.get("content").cloned().unwrap_or(Value::Null),
        "answer": value.get("answer").cloned().unwrap_or(Value::Null),
    })
}

pub(crate) fn target_docs_json(value: &Value) -> KnResult<Value> {
    let content = value
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let answer = value
        .get("answer")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let (content_text, content_objects) = store_document(content);
    let (answer_text, answer_objects) = store_document(answer);
    let objects = |encoded: &str| -> Value {
        serde_json::from_str(encoded).unwrap_or_else(|_| Value::Array(Vec::new()))
    };
    Ok(json!({
        "content": {"text": content_text, "objects": objects(&content_objects)},
        "answer": {"text": answer_text, "objects": objects(&answer_objects)},
    }))
}

pub(crate) fn exchange_node_json(row: &NodeRowInfo) -> Value {
    json!({
        "kind": row.kind,
        "revision": row.revision,
        "content": stored_display(&row.content, row.content_objects.as_deref()),
        "answer": stored_display(&row.answer, row.answer_objects.as_deref()),
        "documents": {
            "contentText": row.content,
            "answerText": row.answer,
        },
    })
}

pub(crate) enum ReadingPointAction {
    Move {
        moved: bool,
        value: Value,
        receipt: Value,
    },
    Edit {
        value: Value,
        history: Value,
    },
}

pub(crate) enum ReadingPointPlan {
    None,
    Blocked,
    Apply(ReadingPointAction),
}

pub(crate) fn plan_point_edit_apply(
    db: &Connection,
    node_id: &str,
    value: &Value,
) -> KnResult<ReadingPointPlan> {
    let live = read_node_row(db, node_id)?.filter(|row| !row.deleted);
    let history = setting_or_null(db, &format!("syncPointHistoryV1:{node_id}"))?;
    let raw = setting_or_null(db, &format!("cardReadingPoints:{node_id}"))?;
    let node_arg = live.as_ref().map(exchange_node_json).unwrap_or(Value::Null);
    let source = match &live {
        Some(row) => stored_docs_json(row)?,
        None => Value::Null,
    };
    let destination = target_docs_json(value)?;
    let plan = crate::mobile_point_exchange_edit::plan_point_edit(&json!({
        "node": node_arg,
        "history": history,
        "raw": raw,
        "target": target_fields(value),
        "source": source,
        "destination": destination,
    }))?;
    if plan.get("planned").and_then(Value::as_bool) != Some(true) {
        return Ok(ReadingPointPlan::Blocked);
    }
    Ok(ReadingPointPlan::Apply(ReadingPointAction::Edit {
        value: plan.get("value").cloned().unwrap_or(Value::Null),
        history: plan.get("history").cloned().unwrap_or(Value::Null),
    }))
}

pub(crate) fn plan_reading_points(
    db: &Connection,
    node_id: &str,
    value: &Value,
    stored_kind: Option<&str>,
    stored: Option<&NodeRowInfo>,
) -> KnResult<ReadingPointPlan> {
    let raw = setting_or_null(db, &format!("cardReadingPoints:{node_id}"))?;
    let saved = setting_or_null(db, &format!("kindPointMove:{node_id}"))?;
    let previous = local_version_id(db, node_id)?;
    let node_arg = match stored {
        Some(row) => json!({
            "kind": row.kind,
            "content": stored_display(&row.content, row.content_objects.as_deref()),
            "answer": stored_display(&row.answer, row.answer_objects.as_deref()),
            "documents": null,
        }),
        None => Value::Null,
    };
    let from = match stored {
        Some(row) => stored_docs_json(row)?,
        None => Value::Null,
    };
    let to = target_docs_json(value)?;
    let plan = crate::mobile_point_exchange_move::plan_reading_point_move(&json!({
        "target": target_fields(value),
        "previous": previous.map_or(Value::Null, Value::String),
        "raw": raw,
        "saved": saved,
        "node": node_arg,
        "from": from,
        "to": to,
    }))?;
    match plan.get("decision").and_then(Value::as_str) {
        Some("none") => Ok(ReadingPointPlan::None),
        Some("false") => {
            if stored_kind == value.get("kind").and_then(Value::as_str) {
                return plan_point_edit_apply(db, node_id, value);
            }
            Ok(ReadingPointPlan::Blocked)
        }
        Some("apply") => Ok(ReadingPointPlan::Apply(ReadingPointAction::Move {
            moved: plan.get("moved").and_then(Value::as_bool) == Some(true),
            value: plan.get("value").cloned().unwrap_or(Value::Null),
            receipt: plan.get("receipt").cloned().unwrap_or(Value::Null),
        })),
        _ => Err(invalid("阅读点移动计划结果无效。")),
    }
}

pub(crate) fn execute_reading_point_action(
    db: &Connection,
    node_id: &str,
    version_id: &str,
    action: ReadingPointAction,
) -> KnResult<()> {
    match action {
        ReadingPointAction::Move {
            moved,
            value,
            receipt,
        } => {
            if moved {
                set_setting_value(db, &format!("cardReadingPoints:{node_id}"), &value)?;
            }
            match receipt.get("kind").and_then(Value::as_str) {
                Some("set") => {
                    let saved = json!({
                        "version": version_id,
                        "original": receipt.get("original").cloned().unwrap_or(Value::Null),
                        "points": receipt.get("points").cloned().unwrap_or(Value::Null),
                    });
                    set_setting_value(db, &format!("kindPointMove:{node_id}"), &saved)?;
                }
                Some("delete") => delete_setting(db, &format!("kindPointMove:{node_id}"))?,
                _ => {}
            }
        }
        ReadingPointAction::Edit { value, history } => {
            set_setting_value(db, &format!("cardReadingPoints:{node_id}"), &value)?;
            set_setting_value(db, &format!("syncPointHistoryV1:{node_id}"), &history)?;
        }
    }
    Ok(())
}

pub(crate) fn exchange_reading_points(
    db: &Connection,
    node_id: &str,
    incoming: Value,
    confirmation: Option<Value>,
    apply: bool,
) -> KnResult<Value> {
    let prior = setting_or_null(db, &format!("syncPointHistoryV1:{node_id}"))?;
    let raw = setting_or_null(db, &format!("cardReadingPoints:{node_id}"))?;
    let node = read_node_row(db, node_id)?
        .filter(|row| !row.deleted)
        .map(|row| exchange_node_json(&row))
        .unwrap_or(Value::Null);
    let plan = crate::mobile_point_exchange_plan::plan_exchange(&json!({
        "cardId": node_id,
        "incoming": incoming,
        "prior": prior,
        "node": node,
        "raw": raw,
        "confirmation": confirmation.unwrap_or(Value::Null),
        "apply": apply,
        "protectedCard": false,
        "awaitingContent": false,
    }))?;
    if apply {
        if let Some(points) = plan.get("points").filter(|item| js_truthy(item)) {
            if let Some(value) = points.get("value") {
                set_setting_value(db, &format!("cardReadingPoints:{node_id}"), value)?;
            }
        }
    }
    if let Some(ledger) = plan.get("ledger").filter(|item| js_truthy(item)) {
        set_setting_value(db, &format!("syncPointHistoryV1:{node_id}"), ledger)?;
    }
    Ok(plan)
}

pub(crate) fn with_reading_point_save(
    db: &Connection,
    node_id: &str,
    run: impl FnOnce() -> KnResult<()>,
) -> KnResult<()> {
    let key = format!("cardReadingPoints:{node_id}");
    let before = setting_or_null(db, &key)?;
    let prior = setting_or_null(db, &format!("syncPointHistoryV1:{node_id}"))?;
    if before.is_null() && !js_truthy(&prior) {
        return run();
    }
    let valid_node =
        read_node_row(db, node_id)?.is_some_and(|row| !row.deleted && row.kind != "folder");
    if !valid_node {
        return Err(invalid("阅读点数据或版本无效，已保留原值。"));
    }
    let captured = exchange_reading_points(db, node_id, json!([]), None, false)?;
    if captured.get("needsDocumentCheck").is_some_and(js_truthy) {
        return Err(invalid("阅读点数据或版本无效，已保留原值。"));
    }
    run()?;
    let Some(current) = read_node_row(db, node_id)?.filter(|row| !row.deleted) else {
        return Err(invalid("阅读点数据或版本无效，已保留原值。"));
    };
    let raw = setting_or_null(db, &key)?;
    exchange_reading_points(
        db,
        node_id,
        json!([]),
        Some(json!({"revision": current.revision, "raw": raw})),
        false,
    )?;
    Ok(())
}
