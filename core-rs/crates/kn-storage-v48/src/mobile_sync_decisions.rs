//! 挂载端排程裁决：复用桌面纯计划，读写限于本对事件与所属卡片。
use super::checks::is_cleared_replay;
use super::checks::{get_setting_json, set_setting_value};
use super::{effects, invalid, map_sql_err, now_millis, schedule};
use crate::mobile_conflict_decision_read::{
    active_dispute_key, decision_key, dispute_key_from, js_strict_eq_opt, js_truthy, round_of,
    sorted_pair,
};
pub(crate) use crate::mobile_conflict_decision_read::{
    active_dispute_key as dispute_active_key, decision_key as pair_decision_key,
    sorted_pair as sorted_ops_pair,
};
pub(crate) use crate::mobile_sync_export::collect_ops;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

fn bad() -> KnError {
    invalid("同步选择格式无效。")
}
fn text<'a>(v: &'a Value, key: &str) -> KnResult<&'a str> {
    v[key].as_str().ok_or_else(bad)
}
fn number(v: &Value) -> KnResult<i64> {
    super::schedule::todo_shift::strict_safe_int(Some(v)).ok_or_else(bad)
}

/// 与桌面 `isConflictFile` 一致：时间戳与 20 位小写十六进制摘要组成 `.json`。
pub(crate) fn is_conflict_file(file: &str) -> bool {
    let Some(stem) = file.strip_suffix(".json") else {
        return false;
    };
    let Some((stamp, digest)) = stem.rsplit_once('_') else {
        return false;
    };
    !stamp.is_empty()
        && stamp
            .chars()
            .all(|ch| ch.is_ascii_digit() || matches!(ch, 'T' | 'Z' | '-'))
        && digest.len() == 20
        && digest
            .chars()
            .all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch))
}

fn pair_is_valid(pair: &[String; 2], left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() || left == right {
        return false;
    }
    sorted_pair(left, right) == *pair
}

fn retired(db: &Connection, node_id: &str, op: &Value) -> KnResult<bool> {
    let id = op["id"].as_str().unwrap_or_default();
    let kind = op["kind"].as_str().unwrap_or_default();
    if id.is_empty() || !matches!(kind, "fsrs" | "reading" | "schedule") {
        return Ok(true);
    }
    is_cleared_replay(db, node_id, id, kind)
}

fn original_ops_current(ops: &[Value], local: &Value, incoming: &Value) -> bool {
    let current = |side: &Value| -> bool {
        ops.iter().any(|op| {
            js_strict_eq_opt(op.get("id"), side.get("id"))
                && js_strict_eq_opt(op.get("nodeId"), side.get("nodeId"))
                && js_strict_eq_opt(op.get("kind"), side.get("kind"))
                && js_strict_eq_opt(op.get("reviewedAt"), side.get("reviewedAt"))
                && js_strict_eq_opt(op.get("afterState"), side.get("afterState"))
                && !op.get("undoneAt").is_some_and(js_truthy)
        })
    };
    current(local) && current(incoming)
}

/// 与 `plan_conflict_apply_decisions` / `plan_conflict_resolve` 同口径：审查既有裁决是否允许继续处理。
pub(crate) fn resolve_allowed(
    decision: &Value,
    resolution: &Value,
    pair: &[String; 2],
    selected_id: Option<&str>,
    disputed: bool,
) -> bool {
    let chosen_matches = |value: &Value| -> bool {
        match (selected_id, value["operationId"].as_str()) {
            (Some(selected), Some(chosen)) => selected == chosen,
            _ => false,
        }
    };
    if js_truthy(decision) {
        if decision.get("pair") != Some(&json!(pair))
            || !decision["operationId"]
                .as_str()
                .is_some_and(|id| pair.iter().any(|item| item == id))
        {
            return false;
        }
        if !disputed {
            return chosen_matches(decision);
        }
    }
    if !js_truthy(decision) && js_truthy(resolution) {
        return chosen_matches(resolution);
    }
    true
}

pub(crate) fn collect(db: &Connection) -> KnResult<Value> {
    let mut stmt = db
        .prepare("SELECT value FROM settings WHERE key GLOB 'syncDecision:*' ORDER BY key")
        .map_err(map_sql_err)?;
    let raw = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(map_sql_err)?;
    crate::mobile_conflict_decision_read::plan_sync_decision_collect(&json!({"raw":raw}))
}

// 只读取本对事件、既有裁决、争议与冲突详情；不写库。
pub(crate) fn context(db: &Connection, pair: &[String; 2], event: &Value) -> KnResult<Value> {
    let key = decision_key(pair);
    let decision = get_setting_json(db, &key)?.unwrap_or(Value::Null);
    let mut disputes = json!({});
    let keys = [
        Some(dispute_key_from(
            &[json!(pair[0]), json!(pair[1])],
            &event["operationId"],
            &round_of(event),
        )),
        active_dispute_key(&decision),
    ];
    for k in keys.into_iter().flatten() {
        if let Some(v) = get_setting_json(db, &k)? {
            disputes[k] = v;
        }
    }
    let ops = collect_ops(db, pair)?;
    let mut args = json!({"now":now_millis(),"decisions":{(key):decision},"disputes":disputes,"nodes":{},"review":{},"reading":{},"reviewEnabled":{},"studySettings":get_setting_json(db,"studySettings")?});
    for op in &ops {
        let id = text(op, "nodeId")?;
        if args["nodes"].get(id).is_some() {
            continue;
        }
        let kind: Option<String> = db
            .query_row(
                "SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        if let Some(kind) = kind {
            args["nodes"][id] = json!({"id":id,"kind":kind});
        }
        let review=db.query_row("SELECT state,due_at,stage,enabled FROM review_cards WHERE node_id=?1",[id],|r|Ok(json!({"state":r.get::<_,String>(0)?,"due_at":r.get::<_,i64>(1)?,"stage":r.get::<_,i64>(2)?,"enabled":r.get::<_,i64>(3)?}))).optional().map_err(map_sql_err)?;
        if let Some(row) = review {
            args["reviewEnabled"][id] = row["enabled"].clone();
            args["review"][id] = row;
        }
        args["reading"][id] = effects::read_reading_state_row(db, id)?.unwrap_or(Value::Null);
    }
    args["ops"] = Value::Array(ops);
    Ok(args)
}

fn leech(db: &Connection, w: &Value) -> KnResult<()> {
    let id = text(w, "nodeId")?;
    let effect = &w["effect"];
    super::schedule_write::set_node_tag(
        db,
        id,
        "leech",
        Some(effect["tag"].as_bool().ok_or_else(bad)?),
    )?;
    if effect["toggleChanged"] == true {
        db.execute(
            "UPDATE review_cards SET enabled=?1,revision=revision+1 WHERE node_id=?2",
            params![number(&effect["reviewEnabled"])?, id],
        )
        .map_err(map_sql_err)?;
        db.execute(
            "UPDATE reading_state SET enabled=?1,due_at=?2,revision=revision+1 WHERE node_id=?3",
            params![
                number(&effect["pushEnabled"])?,
                number(&effect["pushDueAt"])?,
                id
            ],
        )
        .map_err(map_sql_err)?;
        let p = &effect["progress"];
        if !p.is_null() {
            db.execute(
                "UPDATE reading_state SET interval_ms=?1,reps=?2,last_read_at=?3 WHERE node_id=?4",
                params![
                    number(&p["pushIntervalMs"])?,
                    number(&p["pushReps"])?,
                    p["pushLastReadAt"].as_i64(),
                    id
                ],
            )
            .map_err(map_sql_err)?;
        }
    }
    Ok(())
}

fn execute(db: &Connection, item: &Value) -> KnResult<()> {
    if let Some(d) = item.get("delegate") {
        schedule::select_change(db, &d["incoming"], &d["local"], &d["selected"])?;
    }
    for w in item["writes"].as_array().into_iter().flatten() {
        match text(w, "type")? {
            "decision" | "dispute" | "resolution" | "archive" => {
                set_setting_value(db, text(w, "key")?, &w["value"])?
            }
            "leech" => leech(db, w)?,
            "reviewSchedule" => {
                let n=db.execute("UPDATE review_cards SET state=?1,due_at=?2,stage=?3,day_learning=?4,learning_step=?5,algorithm_version=COALESCE(?6,algorithm_version),revision=revision+1,updated_at=?7 WHERE node_id=?8",params![text(w,"state")?,number(&w["dueAt"])?,number(&w["stage"])?,number(&w["dayLearning"])?,number(&w["learningStep"])?,w["algorithmVersion"].as_str(),number(&w["updatedAt"])?,text(w,"nodeId")?]).map_err(map_sql_err)?;
                if n != 1 {
                    return Err(bad());
                }
            }
            "readingSchedule" => {
                let v = &w["next"];
                let n=db.execute("UPDATE reading_state SET due_at=?1,interval_ms=?2,reps=?3,last_read_at=?4,enabled=?5,revision=revision+1 WHERE node_id=?6",params![number(&v[0])?,number(&v[1])?,number(&v[2])?,number(&v[3])?,number(&v[4])?,text(w,"nodeId")?]).map_err(map_sql_err)?;
                if n != 1 {
                    return Err(bad());
                }
            }
            _ => return Err(bad()),
        }
    }
    Ok(())
}

fn pair_of(v: &Value) -> KnResult<[String; 2]> {
    let p = v["pair"]
        .as_array()
        .filter(|p| p.len() == 2)
        .ok_or_else(bad)?;
    Ok(sorted_pair(
        p[0].as_str().ok_or_else(bad)?,
        p[1].as_str().ok_or_else(bad)?,
    ))
}

fn receive(db: &Connection, event: &Value) -> KnResult<Value> {
    let pair = pair_of(event)?;
    let mut args = context(db, &pair, event)?;
    args["values"] = json!([event]);
    let plan = crate::mobile_conflict_apply_decisions::plan_conflict_apply_decisions(&args)?;
    let item = &plan["items"][0];
    execute(db, item)?;
    if item["applied"] == true {
        archive_pair(db, &pair, true)?;
    } else if item["error"].is_string() && item["writes"].as_array().is_some_and(|w| !w.is_empty())
    {
        archive_pair(db, &pair, false)?;
    }
    Ok(item.clone())
}

pub(crate) fn apply(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let batch = args["decisions"]
        .as_array()
        .filter(|v| v.len() <= 200)
        .ok_or_else(|| invalid("同步选择批次无效。"))?;
    let mut applied = 0;
    let mut errors = Vec::new();
    let mut tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let batch = super::schedule_waiting::order_decisions(&tx, batch)?;
    for event in &batch {
        let sp = tx.savepoint().map_err(map_sql_err)?;
        match receive(&sp, event) {
            Ok(item) => {
                sp.commit().map_err(map_sql_err)?;
                if item["applied"] == true {
                    applied += 1;
                }
                if let Some(error) = item["error"].as_str() {
                    errors.push(error.to_owned());
                }
            }
            Err(KnError::InvalidInput(message)) => {
                errors.push(message);
            }
            Err(e) => return Err(e),
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"applied":applied,"errors":errors}))
}

/// 只处理与这对原始操作完全匹配的冲突记录；不扫描重开其他原因归档的记录。
fn archive_pair(db: &Connection, pair: &[String; 2], archived: bool) -> KnResult<()> {
    let target = {
        let mut stmt = db
            .prepare(
                "SELECT key FROM settings WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value)
                 AND ((json_extract(value,'$.detail.local.id')=?1 AND json_extract(value,'$.detail.incoming.id')=?2)
                   OR (json_extract(value,'$.detail.local.id')=?2 AND json_extract(value,'$.detail.incoming.id')=?1))",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![pair[0], pair[1]], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<String>>>()
            .map_err(map_sql_err)?;
        rows
    };
    for key in target {
        let Some(mut value) = get_setting_json(db, &key)? else {
            continue;
        };
        let state = value["archived"].as_bool().unwrap_or(false)
            || value["archived"].as_i64().is_some_and(|v| v != 0);
        let reason = value["reason"].as_str().unwrap_or_default();
        if archived && !state {
            if let Some(m) = value.as_object_mut() {
                m.insert("archived".into(), json!(true));
                m.insert("reason".into(), json!("已选择"));
                set_setting_value(db, &key, &Value::Object(m.clone()))?;
            }
        } else if !archived && state && reason == "已选择" {
            if let Some(m) = value.as_object_mut() {
                m.insert("archived".into(), json!(false));
                m.insert("reason".into(), json!("选择争议"));
                set_setting_value(db, &key, &Value::Object(m.clone()))?;
            }
        }
    }
    Ok(())
}

pub(crate) fn resolve(db: &mut Connection, input: &Value) -> KnResult<Value> {
    let key = text(input, "id")?;
    let file = key.strip_prefix("syncConflictRecord:").ok_or_else(bad)?;
    if !is_conflict_file(file) {
        return Err(invalid("冲突记录已变化，请重新查看。"));
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let record = get_setting_json(&tx, key)?.ok_or_else(bad)?;
    let detail = &record["detail"];
    let left = text(&detail["local"], "id")?;
    let right = text(&detail["incoming"], "id")?;
    let archived = match &record["archived"] {
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|v| v != 0.0),
        _ => false,
    };
    if archived || input["localOpId"] != left || input["remoteOpId"] != right {
        return Err(invalid("冲突记录已变化，请重新查看。"));
    }
    let pair = sorted_pair(left, right);
    let local = &detail["local"];
    let incoming = &detail["incoming"];
    let node = text(detail, "nodeId")?;
    let kind = local["kind"].as_str().unwrap_or_default();
    if !pair_is_valid(&pair, left, right)
        || kind.is_empty()
        || incoming["kind"].as_str() != Some(kind)
        || !matches!(kind, "fsrs" | "reading" | "schedule")
        || local["nodeId"].as_str() != Some(node)
        || incoming["nodeId"].as_str() != Some(node)
        || local.get("undoneAt").is_some_and(js_truthy)
        || incoming.get("undoneAt").is_some_and(js_truthy)
        || retired(&tx, node, local)?
        || retired(&tx, node, incoming)?
    {
        return Err(invalid("卡片已清除算法数据，旧请求已失效。"));
    }
    let file_conflict = format!("syncResolution:{file}");
    let resolution = get_setting_json(&tx, &file_conflict)?.unwrap_or(Value::Null);
    let decision = get_setting_json(&tx, &decision_key(&pair))?.unwrap_or(Value::Null);
    let selected_id = match input["choice"].as_str() {
        Some("local") => Some(left),
        Some("incoming") => Some(right),
        _ => return Err(invalid("冲突选择无效。")),
    };
    let mut args = context(&tx, &pair, incoming)?;
    // 冲突里的原始事件可能尚未投影为日志，核对与执行都使用已持久化的原件。
    if let Some(ops) = args["ops"].as_array_mut() {
        for side in [local, incoming] {
            let id = side["id"].as_str().unwrap_or_default();
            if !ops.iter().any(|op| op["id"].as_str() == Some(id)) {
                ops.push(side.clone());
            }
        }
    }
    let disputed = active_dispute_key(&decision).is_some_and(|k| {
        args["disputes"]
            .get(k)
            .is_some_and(crate::mobile_conflict_decision_read::js_truthy)
    });
    if !original_ops_current(
        args["ops"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default(),
        local,
        incoming,
    ) || !resolve_allowed(&decision, &resolution, &pair, selected_id, disputed)
    {
        return Err(invalid("冲突记录已变化，请重新查看。"));
    }
    args["file"] = json!(file);
    args["choice"] = input["choice"].clone();
    args["conflict"] = detail.clone();
    args["conflictRecord"] = record;
    args["resolution"] = resolution;
    let plan = crate::mobile_conflict_resolve::plan_conflict_resolve(&args)?;
    execute(&tx, &plan)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(plan["result"].clone())
}

#[cfg(test)]
#[path = "mobile_sync_decisions_tests.rs"]
mod tests;
