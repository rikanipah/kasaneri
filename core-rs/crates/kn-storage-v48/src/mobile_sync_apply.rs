//! 挂载库普通同步第二阶段：review(fsrs)、reading、schedule 与 priority 事件应用，对齐桌面 `applySyncOps`。
//! memory 事件在评分投影前独立处理，缺失端点时保留首个待决载荷。
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};

#[path = "mobile_sync_apply_checks.rs"]
pub(crate) mod checks;
#[path = "mobile_sync_apply_clear.rs"]
mod clear;
#[path = "mobile_sync_decisions.rs"]
pub(crate) mod decisions;
#[path = "mobile_sync_apply_effects.rs"]
mod effects;
#[path = "mobile_sync_apply_memory.rs"]
mod memory;
#[path = "mobile_sync_pending.rs"]
pub(crate) mod pending;
#[path = "mobile_sync_apply_projection.rs"]
mod projection;
#[path = "mobile_sync_apply_schedule.rs"]
mod schedule;
#[path = "mobile_sync_apply_schedule_engine.rs"]
mod schedule_engine;
#[path = "mobile_sync_apply_schedule_history.rs"]
mod schedule_history;
#[path = "mobile_sync_apply_schedule_priority.rs"]
mod schedule_priority;
#[path = "mobile_sync_apply_schedule_state.rs"]
mod schedule_state;
#[path = "mobile_sync_apply_schedule_waiting.rs"]
mod schedule_waiting;
#[path = "mobile_sync_apply_schedule_write.rs"]
mod schedule_write;

use checks::{
    ascending_priority, delete_setting, forbidden_fsrs7, get_setting_json, insert_setting_ignore,
    is_cleared_replay, is_node_study_ready, is_purged_for_sync, js_truthy, op_id, op_kind, op_node,
    op_reviewed_at, remember_discarded_event, valid_incoming,
};
use clear::{fill_missing_anki_training, missing_enrollment, stage_unobserved_rating};
use effects::{
    append_sync_op, insert_reading_log, insert_review_log, mark_reading_log_undone,
    mark_review_log_undone, touch_sync_op,
};
use projection::remember_schedule_conflict;

/// 待决事件来源键：仅记录首次形成待决事件时已验证的入站对端，不改写事件本体，也不参与跨端导出。
const PENDING_PEER_PREFIX: &str = "syncPendingOpPeer:";

fn pending_peer_key(id: &str) -> String {
    format!("{PENDING_PEER_PREFIX}{id}")
}

fn remember_pending_source(
    db: &Connection,
    id: &str,
    peer_device_id: Option<&str>,
) -> KnResult<()> {
    let Some(peer) = peer_device_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok(());
    };
    insert_setting_ignore(db, &pending_peer_key(id), &Value::String(peer.to_owned()))
}

fn pending_source(db: &Connection, id: &str) -> KnResult<Option<String>> {
    Ok(
        get_setting_json(db, &pending_peer_key(id))?.and_then(|value| {
            value
                .as_str()
                .map(str::trim)
                .filter(|peer| !peer.is_empty())
                .map(str::to_owned)
        }),
    )
}

/// 删除待决事件时同步清理其来源记录。
pub(super) fn clear_pending(db: &Connection, id: &str) -> KnResult<()> {
    delete_setting(db, &format!("syncPendingOp:{id}"))?;
    delete_setting(db, &pending_peer_key(id))
}

/// 单条语句清理已失去待决事件的来源记录，覆盖外部批量删除路径；不逐项扫描。
pub(super) fn sweep_pending_sources(db: &Connection) -> KnResult<()> {
    db.execute(
        "DELETE FROM settings WHERE key GLOB 'syncPendingOpPeer:*'
           AND NOT EXISTS(SELECT 1 FROM settings p WHERE p.key='syncPendingOp:'||substr(settings.key,19))",
        [],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn invalid(message: &str) -> KnError {
    KnError::InvalidInput(message.to_owned())
}

fn parse_ops(args: &Value) -> KnResult<Vec<Value>> {
    let ops = args
        .get("ops")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("同步数据无效。"))?;
    if ops.len() > 5000 || ops.iter().any(|op| !op.is_object()) {
        return Err(invalid("同步数据无效。"));
    }
    Ok(ops.clone())
}

fn parse_tolerance(args: &Value) -> KnResult<i64> {
    match args.get("clockToleranceMs") {
        None | Some(Value::Null) => Ok(120_000),
        Some(Value::Number(number)) => {
            let value = number
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or_else(|| invalid("同步数据无效。"))?;
            Ok(value.max(0.0).trunc() as i64)
        }
        Some(_) => Err(invalid("同步数据无效。")),
    }
}

fn parse_peer_device_id(args: &Value) -> KnResult<Option<String>> {
    match args.get("peerDeviceId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
        }
        Some(_) => Err(invalid("同步数据无效。")),
    }
}

pub(crate) fn apply_ops(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let ops = parse_ops(args)?;
    let tolerance = parse_tolerance(args)?;
    let peer_device_id = parse_peer_device_id(args)?;
    let clock_limit = now_millis().saturating_add(tolerance);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let result = run_batch(&tx, &ops, clock_limit, peer_device_id.as_deref())?;
    tx.commit().map_err(map_sql_err)?;
    Ok(result)
}

/// 挂载同步用专用入口。重试已落盘的完整相同事件时无需再次投影；不能仅凭编号跳过撤销或补充数据。
pub(crate) fn apply_page(db: &mut Connection, args: &Value) -> KnResult<Value> {
    use crate::mobile_sync_export::{advance_cursor, collect_ops};
    use std::collections::HashMap;
    let ops = parse_ops(args)?;
    let device = parse_peer_device_id(args)?.ok_or_else(|| invalid("同步数据无效。"))?;
    let index = args["indexId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("同步数据无效。"))?;
    let seq = args["seq"]
        .as_i64()
        .filter(|v| (1..=checks::MAX_SAFE_INTEGER).contains(v))
        .ok_or_else(|| invalid("同步游标异常。"))?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let ids: Vec<_> = ops.iter().filter_map(op_id).map(str::to_owned).collect();
    let stored = collect_ops(&tx, &ids)?;
    let known: HashMap<_, _> = stored
        .iter()
        .filter_map(|op| Some((op_id(op)?, op)))
        .collect();
    let mut fresh = Vec::new();
    for op in ops {
        if !valid_incoming(&op) || forbidden_fsrs7(&op) {
            return Err(invalid("同步数据无效。"));
        }
        let id = op_id(&op).ok_or_else(|| invalid("同步数据无效。"))?;
        // 已登记清除凭据的旧事件不会再次导出，不能因此把同页永久卡住。
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM sync_discarded_events WHERE event_id=?1 AND node_id=?2)",
            rusqlite::params![id,op_node(&op)], |row| row.get::<_,bool>(0)).map_err(map_sql_err)? {
            continue;
        }
        if known.get(id).copied() != Some(&op)
            || get_setting_json(&tx, &format!("syncPendingOp:{id}"))?.is_some()
        {
            fresh.push(op);
        }
    }
    let mut result = run_batch(
        &tx,
        &fresh,
        now_millis().saturating_add(120_000),
        Some(&device),
    )?;
    let applied = result["applied"]
        .as_u64()
        .ok_or_else(|| invalid("同步数据无效。"))?;
    let conflicts = result["conflicts"]
        .as_array()
        .ok_or_else(|| invalid("同步数据无效。"))?;
    if result["skipped"] != 0
        || result["deferred"] != 0
        || applied + conflicts.len() as u64 != fresh.len() as u64
    {
        // 暂存事件和冲突证据供后续裁决使用；本轮不能确认整页，不提交游标。
        tx.commit().map_err(map_sql_err)?;
        return Err(invalid("对端事件尚未支持或未安全写入，已保留同步游标。"));
    }
    let current = advance_cursor(&tx, &device, index, seq)?;
    if current < seq {
        return Err(invalid("同步游标异常。"));
    }
    result["seq"] = json!(current);
    tx.commit().map_err(map_sql_err)?;
    Ok(result)
}

fn run_batch(
    db: &Connection,
    ops: &[Value],
    clock_limit: i64,
    peer_device_id: Option<&str>,
) -> KnResult<Value> {
    let ascending = ascending_priority(db)?;
    let waiting = schedule_waiting::waiting_for_decisions(db, ops, clock_limit)?;
    let mut applied = 0i64;
    let mut skipped = 0i64;
    let mut deferred = 0i64;
    let mut conflicts: Vec<Value> = Vec::new();
    let mut fresh: Vec<Value> = Vec::new();
    let mut sources: std::collections::HashMap<String, Option<String>> =
        std::collections::HashMap::new();

    for (index, incoming) in ops.iter().enumerate() {
        if waiting.rejected.contains(&index) || !valid_incoming(incoming) {
            skipped += 1;
            continue;
        }
        let incoming_kind = op_kind(incoming).unwrap_or("");
        if incoming_kind == "fsrs" && forbidden_fsrs7(incoming) {
            skipped += 1;
            continue;
        }
        let Some(incoming_id) = op_id(incoming) else {
            skipped += 1;
            continue;
        };
        let key = format!("syncPendingOp:{incoming_id}");
        let pending = get_setting_json(db, &key)?.filter(Value::is_object);
        if incoming_kind == "memory" {
            let op = pending.as_ref().unwrap_or(incoming);
            if op_kind(op) != Some("memory") || op_id(op) != Some(incoming_id) {
                return Err(invalid("待决关系事件与接收编号不匹配。"));
            }
            match memory::apply(db, op)? {
                "deferred" => {
                    if pending.is_none() {
                        insert_setting_ignore(db, &key, incoming)?;
                        remember_pending_source(db, incoming_id, peer_device_id)?;
                    }
                    deferred += 1;
                }
                result @ ("applied" | "skipped") => {
                    if pending.is_some() {
                        clear_pending(db, incoming_id)?;
                    }
                    if result == "applied" {
                        applied += 1;
                    } else {
                        skipped += 1;
                    }
                }
                _ => return Err(invalid("未知关系事件处理结果。")),
            }
            continue;
        }
        let had_pending = pending.is_some();
        let effective = pending.unwrap_or_else(|| incoming.clone());
        let op = &effective;
        let (Some(kind), Some(id), Some(node_id)) = (op_kind(op), op_id(op), op_node(op)) else {
            skipped += 1;
            continue;
        };
        if !matches!(kind, "fsrs" | "reading" | "schedule") {
            skipped += 1;
            continue;
        }
        // 已在待决中的事件沿用原来源，不借用当前批次的无关对端；新入站事件取本批已验证来源。
        let source_peer = if had_pending {
            pending_source(db, id)?
        } else {
            peer_device_id.map(str::to_owned)
        };
        sources.insert(id.to_owned(), source_peer);
        let rating_resolved = get_setting_json(db, &format!("clearRatingResolved:{id}"))?
            .is_some_and(|value| js_truthy(&value));
        if (kind == "fsrs" && rating_resolved) || is_cleared_replay(db, node_id, id, kind)? {
            skipped += 1;
            clear_pending(db, id)?;
            continue;
        }
        if stage_unobserved_rating(db, op, ascending)? {
            clear_pending(db, id)?;
            deferred += 1;
            continue;
        }
        let table = if kind == "fsrs" {
            "review_cards"
        } else {
            "reading_state"
        };
        if !is_node_study_ready(db, table, node_id)? {
            if is_purged_for_sync(db, node_id)? {
                remember_discarded_event(db, id, node_id)?;
                clear_pending(db, id)?;
                skipped += 1;
            } else {
                insert_setting_ignore(db, &key, op)?;
                if !had_pending {
                    remember_pending_source(db, id, peer_device_id)?;
                }
                deferred += 1;
            }
            continue;
        }
        let reviewed_at = op_reviewed_at(op).unwrap_or(0);
        let waiting_at = waiting.waiting.get(node_id).copied();
        let waiting_here = waiting_at.is_some_and(|at| reviewed_at >= at);
        if waiting_here || missing_enrollment(db, op, &waiting.incoming)? {
            insert_setting_ignore(db, &key, op)?;
            if !had_pending {
                remember_pending_source(db, id, peer_device_id)?;
            }
            deferred += 1;
            continue;
        }
        if id.starts_with("schedule:priority:") {
            if schedule_priority::apply_priority_history(db, op, clock_limit, ascending)? {
                applied += 1;
            } else {
                skipped += 1;
            }
            clear_pending(db, id)?;
            continue;
        }
        if kind == "schedule" {
            fresh.push(op.clone());
        } else if kind == "fsrs" {
            if insert_review_log(db, op)? {
                append_sync_op(db, "review", id)?;
                fresh.push(op.clone());
            } else if let Some(undone_at) = checks::op_undone_at(op) {
                if mark_review_log_undone(db, id, undone_at)? {
                    touch_sync_op(db, "review", id)?;
                    applied += 1;
                } else {
                    skipped += 1;
                }
            } else if fill_missing_anki_training(db, op)? {
                touch_sync_op(db, "review", id)?;
                applied += 1;
            } else {
                skipped += 1;
            }
        } else if insert_reading_log(db, op)? {
            append_sync_op(db, "reading", id)?;
            fresh.push(op.clone());
        } else if let Some(undone_at) = checks::op_undone_at(op) {
            if mark_reading_log_undone(db, id, undone_at)? {
                touch_sync_op(db, "reading", id)?;
                applied += 1;
            } else {
                skipped += 1;
            }
        } else {
            skipped += 1;
        }
        clear_pending(db, id)?;
    }

    schedule_engine::run_fresh(
        db,
        &mut fresh,
        clock_limit,
        ascending,
        &mut applied,
        &mut skipped,
        &mut conflicts,
    )?;
    for conflict in &conflicts {
        // 冲突按事件自身来源归属；找不到来源时不借用本批对端。
        let peer = conflict["opId"]
            .as_str()
            .and_then(|id| sources.get(id))
            .and_then(Option::as_deref);
        remember_schedule_conflict(db, conflict, peer)?;
    }
    sweep_pending_sources(db)?;
    Ok(json!({
        "applied": applied,
        "skipped": skipped,
        "deferred": deferred,
        "conflicts": conflicts,
    }))
}

#[cfg(test)]
#[path = "mobile_sync_apply_extra_tests.rs"]
mod extra_tests;
#[cfg(test)]
#[path = "mobile_sync_apply_schedule_extra_tests.rs"]
mod schedule_extra_tests;
#[cfg(test)]
#[path = "mobile_sync_apply_schedule_more_tests.rs"]
mod schedule_more_tests;
#[cfg(test)]
#[path = "mobile_sync_apply_schedule_tests.rs"]
mod schedule_tests;
#[cfg(test)]
#[path = "mobile_sync_apply_tests.rs"]
mod tests;
