//! 启停批量撤销计划：清除/冲突/歧义与批次计数（对齐 enrollment.ts 的 restoreEnabledBatch）。
use super::common::{invalid, same_strict, truthy, CLEARED_MSG, CONFLICT_MSG};
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
enum UndoStatus {
    Cleared,
    Conflict,
    Valid {
        prior_priority: Option<i64>,
        batch: Option<(String, i64)>,
    },
}
fn undo_status(ch: &Value, card: Option<&Value>) -> UndoStatus {
    let clear = card
        .and_then(|c| c.get("clearId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let fallback = || {
        if clear.is_some() {
            UndoStatus::Cleared
        } else {
            UndoStatus::Conflict
        }
    };
    if ch
        .get("eventId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        return fallback();
    }
    let Some(card) = card else { return fallback() };
    let Some(ev) = card.get("event").filter(|v| v.is_object()) else {
        return fallback();
    };
    if !ev.get("found").is_some_and(truthy) {
        return fallback();
    }
    if truthy(ev.get("todoBurialUntilPresent").unwrap_or(&Value::Null)) {
        return UndoStatus::Conflict;
    }
    let local = ev
        .get("localClear")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if !ev.get("localClearPresent").is_some_and(truthy) || local != clear {
        return fallback();
    }
    if ev.get("undone").is_some_and(truthy)
        || ev.get("newer").is_some_and(truthy)
        || ev.get("compensation").is_some_and(truthy)
        || !same_strict(&ch["before"], ev.get("before").unwrap_or(&Value::Null))
        || !same_strict(&ch["after"], ev.get("after").unwrap_or(&Value::Null))
    {
        return UndoStatus::Conflict;
    }
    if ev.get("priorPriority").is_some()
        && card.get("priorityNow").and_then(Value::as_i64) != Some(5)
    {
        return UndoStatus::Conflict;
    }
    if truthy(ev.get("todoBefore").unwrap_or(&Value::Null))
        && !ev.get("todoAfterMatches").is_some_and(truthy)
    {
        return UndoStatus::Conflict;
    }
    let batch = ev.get("batch").filter(|v| v.is_object()).and_then(|b| {
        b.get("id")
            .and_then(Value::as_str)
            .map(|id| (id.to_owned(), b["size"].as_i64().unwrap_or(0)))
    });
    UndoStatus::Valid {
        prior_priority: ev.get("priorPriority").and_then(Value::as_i64),
        batch,
    }
}
/// 启停批量撤销计划：按卡判定清除/冲突/有效，统计并拦截整批冲突，输出恢复写入清单。
/// 冲突结果以 `ok:false` 携带准确计数返回，避免以首卡错误掩盖数量。
pub fn restore_plan(args: &Value) -> KnResult<Value> {
    let changes = args["changes"]
        .as_array()
        .ok_or_else(|| invalid("无效请求。"))?;
    let preserve = args["preserveBurial"].as_bool().unwrap_or(false);
    let cards = args["cards"].as_object().cloned().unwrap_or_default();
    let (mut unique, mut index, mut ambiguous) = (
        Vec::<usize>::new(),
        HashMap::<String, usize>::new(),
        HashSet::<String>::new(),
    );
    for (i, ch) in changes.iter().enumerate() {
        let id = ch["id"]
            .as_str()
            .ok_or_else(|| invalid("无效请求。"))?
            .to_owned();
        if let Some(&j) = index.get(&id) {
            let prior = &changes[j];
            if prior.get("eventId") != ch.get("eventId")
                || !same_strict(&prior["before"], &ch["before"])
                || !same_strict(&prior["after"], &ch["after"])
            {
                ambiguous.insert(id);
            }
        } else {
            index.insert(id, i);
            unique.push(i);
        }
    }
    let (mut cleared, mut conflicts) = (0i64, 0i64);
    let mut priorities: HashMap<String, i64> = HashMap::new();
    let mut batches: HashMap<String, (i64, i64)> = HashMap::new();
    let mut valid: Vec<(String, usize)> = Vec::new();
    for &i in &unique {
        let ch = &changes[i];
        let id = ch["id"].as_str().unwrap_or_default().to_owned();
        match undo_status(ch, cards.get(&id)) {
            UndoStatus::Cleared => cleared += 1,
            UndoStatus::Conflict => conflicts += 1,
            UndoStatus::Valid {
                prior_priority,
                batch,
            } => {
                if ambiguous.contains(&id) {
                    conflicts += 1;
                    continue;
                }
                if let Some(p) = prior_priority {
                    priorities.insert(id.clone(), p);
                }
                if let Some((bid, size)) = batch {
                    let g = batches.entry(bid).or_insert((size, 0));
                    g.1 += 1;
                }
                let card = cards.get(&id);
                let node_ok = card.and_then(|c| c.get("nodeExists")).is_some_and(truthy);
                let current = card
                    .and_then(|c| c.get("current"))
                    .filter(|v| v.is_object());
                if node_ok && current.is_some_and(|cur| same_strict(cur, &ch["after"])) {
                    valid.push((id, i));
                } else {
                    conflicts += 1;
                }
            }
        }
    }
    if cleared > 0 {
        return Ok(json!({"ok": false, "error": CLEARED_MSG,
            "conflictCount": cleared + conflicts, "clearedCount": cleared}));
    }
    if conflicts > 0 {
        return Ok(json!({"ok": false, "error": CONFLICT_MSG, "conflictCount": conflicts}));
    }
    let unique_len = unique.len() as i64;
    if batches.is_empty() && unique_len > 1 {
        return Ok(json!({"ok": false, "error": CONFLICT_MSG, "conflictCount": unique_len}));
    }
    if !batches.is_empty() {
        let mut mismatch = unique_len;
        for (size, count) in batches.values() {
            mismatch = mismatch.min((*size).max(unique_len) - count);
        }
        if mismatch > 0 {
            return Ok(json!({"ok": false, "error": CONFLICT_MSG, "conflictCount": mismatch}));
        }
    }
    let mut writes = Vec::new();
    for (id, i) in &valid {
        let ch = &changes[*i];
        let before = &ch["before"];
        let current = cards
            .get(id)
            .and_then(|c| c.get("current"))
            .cloned()
            .unwrap_or(Value::Null);
        writes.push(json!({
            "id": id, "restoreSchedule": before,
            "priority": priorities.get(id).copied().map_or(Value::Null, |p| json!(p)),
            "setPriority": priorities.contains_key(id),
            "clearBurial": !preserve && !truthy(&before["buried"]),
            "recordUndo": {"id": id, "before": current, "after": before,
                "eventId": ch.get("eventId").cloned().unwrap_or(Value::Null)},
        }));
    }
    Ok(json!({"ok": true, "writes": writes}))
}
