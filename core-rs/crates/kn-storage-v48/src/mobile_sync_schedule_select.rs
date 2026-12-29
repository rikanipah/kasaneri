//! 排程冲突裁决委托：对齐桌面 `study-changes.ts` 的 `selectStudyChange`
//! 与 `resolve-conflict.ts` 排程分支的旧重入（legacy rejoin）守卫。
//! 待办联动（todoShift）按桌面规则校验两端快照、写入选定方待办状态与排程，任一步校验失败都不写入。
use super::super::checks::{ascending_priority, js_truthy, op_id, op_node};
use super::super::schedule_history::read_study_change_rows;
use super::super::schedule_state::{
    bool_of, read_schedule, same_reading_progress, same_review_progress, same_tag,
    validate_schedule, Schedule,
};
use super::super::schedule_write::write_schedule;
use super::todo_shift;
use super::{change, parse_schedule_text, set_undo, ChangeDetails, SCHEDULE_SESSION};
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::Value;

fn stale_conflict() -> KnError {
    KnError::InvalidInput("卡片的排程已变化，旧冲突不能覆盖。".to_owned())
}

fn op_action(op: &Value) -> Option<&str> {
    op.get("action").and_then(Value::as_str)
}

/// 对齐桌面 `reconciledRejoin`：快照行记录了另一条原始操作时，旧冲突不可再裁决。
fn reconciled_rejoin(db: &Connection, incoming: &Value, local: &Value) -> KnResult<bool> {
    let (snapshot, other) = if op_action(incoming) == Some("snapshot") {
        (incoming, local)
    } else if op_action(local) == Some("snapshot") {
        (local, incoming)
    } else {
        return Ok(false);
    };
    let Some(snapshot_id) = snapshot.get("id").and_then(Value::as_str) else {
        return Ok(false);
    };
    let rows = read_study_change_rows(db, SCHEDULE_SESSION, &[snapshot_id.to_owned()])?;
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    let Some(left_node) = incoming.get("nodeId").and_then(Value::as_str) else {
        return Ok(false);
    };
    if row.node_id != left_node {
        return Ok(false);
    }
    let Some(other_id) = other.get("id").and_then(Value::as_str) else {
        return Ok(false);
    };
    let parsed: Value = serde_json::from_str(&row.after_state)
        .map_err(|err| KnError::Serialization(err.to_string()))?;
    Ok(parsed.get("replayedRejoin").and_then(Value::as_str) == Some(other_id))
}

fn matches_known(current: &Schedule, a: &Schedule, b: &Schedule) -> bool {
    let sides = [a, b];
    let leech_later = |value: &Schedule| {
        value.leech == current.leech && bool_of(value.later) == bool_of(current.later)
    };
    let tags = |value: &Schedule| {
        same_tag(value.hold, current.hold) && same_tag(value.buried, current.buried)
    };
    let enabled = |value: &Schedule| {
        value.review.as_ref().map(|review| review.enabled)
            == current.review.as_ref().map(|review| review.enabled)
            && value.reading.enabled == current.reading.enabled
    };
    let review =
        |value: &Schedule| same_review_progress(value.review.as_ref(), current.review.as_ref());
    let reading = |value: &Schedule| same_reading_progress(&value.reading, &current.reading);
    sides.iter().any(|value| leech_later(value))
        && sides.iter().any(|value| tags(value))
        && sides.iter().any(|value| enabled(value))
        && sides.iter().any(|value| review(value))
        && sides.iter().any(|value| reading(value))
}

/// 对齐桌面 `selectStudyChange(db, left, right, selected)`；`incoming` 即 `left`，`local` 即 `right`。
pub(super) fn select_change(
    db: &Connection,
    incoming: &Value,
    local: &Value,
    selected: &Value,
) -> KnResult<()> {
    select_for_layout(db, incoming, local, selected, ascending_priority(db)?)
}

fn truthy_shift(details: Option<&ChangeDetails>) -> Option<&Value> {
    details
        .and_then(|details| details.todo_shift.as_ref())
        .filter(|value| js_truthy(value))
}

pub(super) fn select_for_layout(
    db: &Connection,
    incoming: &Value,
    local: &Value,
    selected: &Value,
    ascending: bool,
) -> KnResult<()> {
    if reconciled_rejoin(db, incoming, local)? {
        return Err(stale_conflict());
    }
    let node_id = op_node(selected).unwrap_or("");
    let current = read_schedule(db, node_id)?;
    let a = validate_schedule(&parse_schedule_text(incoming, "afterState")?)?;
    let b = validate_schedule(&parse_schedule_text(local, "afterState")?)?;
    let Some(current) = current else {
        return Err(stale_conflict());
    };
    if !matches_known(&current, &a, &b) {
        return Err(stale_conflict());
    }
    let first = change(incoming)?;
    let second = change(local)?;
    if ascending {
        // 两端都带待办切换时，当前排程与待办快照至少须匹配一端，防止旧选择覆盖新一轮制卡。
        if let (Some(first_shift), Some(second_shift)) =
            (truthy_shift(Some(&first)), truthy_shift(Some(&second)))
        {
            let first_matches =
                todo_shift::matches_todo_side(db, node_id, &current, first_shift, &a)?;
            let second_matches =
                todo_shift::matches_todo_side(db, node_id, &current, second_shift, &b)?;
            if !first_matches && !second_matches {
                return Err(stale_conflict());
            }
        }
    }
    let target = first.target.or(second.target);
    let selected_details = if ascending || target.is_some() {
        Some(change(selected)?)
    } else {
        None
    };
    let shift = if ascending {
        truthy_shift(selected_details.as_ref())
    } else {
        None
    };
    if let Some(shift) = shift {
        let before = validate_schedule(&parse_schedule_text(selected, "beforeState")?)?;
        let after = validate_schedule(&parse_schedule_text(selected, "afterState")?)?;
        todo_shift::assert_todo_shift(shift, &before, &after)?;
        todo_shift::write_todo_shift(db, node_id, shift)?;
    }
    let chosen = if op_id(selected) == op_id(incoming) {
        &a
    } else {
        &b
    };
    write_schedule(db, node_id, chosen)?;
    if let Some(target) = target.as_ref() {
        let undone = selected_details
            .as_ref()
            .is_some_and(|details| details.target.is_some());
        set_undo(db, node_id, target, undone)?;
    }
    Ok(())
}
