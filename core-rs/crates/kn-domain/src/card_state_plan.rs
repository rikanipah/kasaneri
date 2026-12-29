//! 卡片留存判断、搁置、暂停与同步事件纯计划（对齐现行 TS 与存储状态操作）。
use std::collections::HashSet;

use chrono::{DateTime, Datelike, Timelike, Utc};
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};

use crate::study_day::{offset_study_day_start, TzSpec};

type R = KnResult<Value>;
type Opt = KnResult<Option<Value>>;
type Trigger = Option<(i64, String)>;
type UuidFn<'a> = &'a mut dyn FnMut() -> String;
const JS_MAX_DATE_MS: i64 = 8_640_000_000_000_000;

fn inv(m: &str) -> KnError {
    KnError::InvalidInput(m.to_owned())
}
fn need(ok: bool, m: &str) -> KnResult<()> {
    if ok {
        Ok(())
    } else {
        Err(inv(m))
    }
}
fn putv(m: &mut Value, k: &str, v: Option<Value>) {
    if let Some(v) = v {
        m[k] = v;
    }
}
fn bool_at(v: &Value, k: &str) -> bool {
    v.get(k)
        .and_then(|x| x.as_bool().or_else(|| x.as_i64().map(|n| n != 0)))
        .unwrap_or(false)
}
fn int_at(v: &Value, k: &str) -> i64 {
    v.get(k)
        .and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f.trunc() as i64)))
        .unwrap_or(0)
}
fn str_at<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn parse_obj(v: Option<&Value>) -> Option<Map<String, Value>> {
    match v {
        Some(Value::Object(m)) => Some(m.clone()),
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).ok()?.as_object().cloned(),
        _ => None,
    }
}
fn truthy(v: Option<&Value>) -> bool {
    v.is_some_and(|x| {
        !x.is_null() && x != &Value::Bool(false) && x != &json!(0) && x.as_str() != Some("")
    })
}
fn tags_of(c: &Value) -> Vec<String> {
    let arr = c.get("tags").and_then(Value::as_array);
    arr.map(|a| {
        a.iter()
            .filter_map(|t| t.as_str().map(str::to_owned))
            .collect()
    })
    .unwrap_or_default()
}
fn tag_of(c: &Value, tag: &str) -> bool {
    tags_of(c).iter().any(|t| t == tag)
}
fn state_len(v: Option<&Value>) -> usize {
    v.map_or(0, |x| {
        x.as_object()
            .map_or_else(|| x.as_array().map_or(0, Vec::len), Map::len)
    })
}
fn tz_of(v: &Value) -> KnResult<Option<TzSpec>> {
    let x = v.get("tz").filter(|x| !x.is_null());
    x.map_or(Ok(None), |x| {
        serde_json::from_value(x.clone())
            .map(Some)
            .map_err(|e| KnError::Serialization(e.to_string()))
    })
}
fn jstr(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".to_owned())
}
fn iso_js(ms: i64) -> KnResult<String> {
    if !(-JS_MAX_DATE_MS..=JS_MAX_DATE_MS).contains(&ms) {
        return Err(inv("Invalid time value"));
    }
    let dt = DateTime::<Utc>::from_timestamp_millis(ms).ok_or_else(|| inv("Invalid time value"))?;
    let y = if (0..=9999).contains(&dt.year()) {
        format!("{:04}", dt.year())
    } else {
        format!("{:+07}", dt.year())
    };
    Ok(format!(
        "{y}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.timestamp_subsec_millis()
    ))
}

pub fn pre_hold_restore(status: &str) -> Option<Value> {
    match status {
        "review" => Some(json!({"reviewEnabled": true, "pushEnabled": false})),
        "todo" | "stop" => Some(json!({"reviewEnabled": false, "pushEnabled": true})),
        "completed" | "disabled" => Some(json!({"reviewEnabled": false, "pushEnabled": false})),
        _ => None,
    }
}

pub fn retention_origin(card: &Value) -> &'static str {
    if str_at(card, "kind") == "cloze" {
        let paused = parse_obj(card.get("readingOrigin"))
            .is_some_and(|m| m.get("paused") == Some(&Value::Bool(true)));
        if bool_at(card, "enabled") {
            "review"
        } else if !bool_at(card, "readingEnabled") {
            "disabled"
        } else if int_at(card, "stage") > 0 || paused {
            "pausedTodo"
        } else {
            "todo"
        }
    } else if card.get("readingEnabled") == Some(&Value::Bool(false)) {
        "completed"
    } else {
        "todo"
    }
}

/// 对齐 offline-retention.ts#withRetention：幂等、来源记录与严格冲突校验。
pub fn with_retention(card: &Value, hold: bool) -> R {
    let tags = tags_of(card);
    if tags.iter().any(|t| t == "hold") == hold {
        return Ok(json!({"changed": false, "card": card}));
    }
    let mut next = card.as_object().cloned().unwrap_or_default();
    next.insert("revision".into(), json!(int_at(card, "revision") + 1));
    if hold {
        next.insert("retentionSource".into(), json!(retention_origin(card)));
        next.insert("enabled".into(), json!(false));
        next.insert("readingEnabled".into(), json!(false));
        let mut t = tags;
        t.push("hold".into());
        next.insert("tags".into(), json!(t));
        return Ok(json!({"changed": true, "card": Value::Object(next)}));
    }
    let src = card
        .get("retentionSource")
        .and_then(Value::as_str)
        .unwrap_or("");
    let msg = "留存前的状态缺失或冲突，已保留原状。";
    let cloze = str_at(card, "kind") == "cloze";
    let ok = src == "todo"
        || (matches!(src, "completed" | "convertedReview") && !cloze)
        || (cloze && matches!(src, "review" | "pausedTodo" | "disabled"));
    need(
        !src.is_empty() && ok && !bool_at(card, "enabled") && !bool_at(card, "readingEnabled"),
        msg,
    )?;
    let kept: Vec<_> = tags.into_iter().filter(|t| t != "hold").collect();
    next.insert("tags".into(), json!(kept));
    next.insert("enabled".into(), json!(src == "review"));
    next.insert(
        "readingEnabled".into(),
        json!(matches!(src, "todo" | "pausedTodo" | "convertedReview")),
    );
    next.remove("retentionSource");
    Ok(json!({"changed": true, "card": Value::Object(next)}))
}

/// 稍后阈值规则按待办文件夹逐项向上继承，对齐 settings/later.ts#resolveLaterRule。
pub fn later_rule(s: &Value, id: &str, p: impl Fn(&str) -> Option<String>) -> (i64, String) {
    let (mut th, mut act) = (None, None);
    let rules = s
        .get("laterFolders")
        .and_then(Value::as_object)
        .filter(|r| !r.is_empty());
    if let Some(rules) = rules {
        let mut seen = HashSet::new();
        let mut key = p(id);
        while let Some(k) = key.filter(|k| seen.insert(k.clone())) {
            let r = rules.get(&k);
            th = th.or_else(|| r.and_then(|r| r.get("threshold")).and_then(Value::as_i64));
            act = act.or_else(|| {
                r.and_then(|r| r.get("action"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
            key = (th.is_none() || act.is_none()).then(|| p(&k)).flatten();
        }
    }
    let t = th
        .or_else(|| s.get("laterThreshold").and_then(Value::as_i64))
        .unwrap_or(8);
    let a = act
        .or_else(|| {
            s.get("laterAction")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "hold".into());
    (t, a)
}

/// 正式稍后累计到阈值时返回规则（默认第 8、12、16… 次，半阈值向上取整）。
pub fn later_trigger(
    s: &Value,
    id: &str,
    p: impl Fn(&str) -> Option<String>,
    count: i64,
) -> Trigger {
    let (n, action) = later_rule(s, id, p);
    later_threshold_reached(n, count).then_some((n, action))
}

/// 供已解析继承规则的调用方复用，避免重复遍历父链及 n + 1 溢出。
pub fn later_threshold_reached(n: i64, count: i64) -> bool {
    n > 0 && count >= n && (count - n) % (n / 2 + n % 2) == 0
}

/// 移动端留存计划（mobile_state_ops.rs#hold）：来源写 holdSource，双队列关闭并贴 hold 标签。
pub fn hold_plan(b: &Value) -> Value {
    if bool_at(b, "hold") {
        return json!({"noop": true});
    }
    let cloze = str_at(b, "kind") == "cloze";
    let (rev, read, stage) = (
        bool_at(b, "review_enabled"),
        bool_at(b, "reading_enabled"),
        int_at(b, "review_stage"),
    );
    let paused = parse_obj(b.get("todo_origin").or_else(|| b.get("todoOrigin")))
        .is_some_and(|m| m.get("paused") == Some(&Value::Bool(true)));
    let src = match (cloze, rev, read, stage > 0 || paused) {
        (true, true, _, _) => "review",
        (true, false, true, true) => "pausedTodo",
        (true, false, true, false) => "todo",
        (true, false, false, _) => "disabled",
        (false, _, true, _) => "todo",
        _ => "completed",
    };
    let out = json!({"noop": false, "holdSource": src, "setHoldSource": true, "disableReview": bool_at(b, "has_review"), "disableReading": bool_at(b, "has_reading"), "addHoldTag": true});
    out
}

/// 移动端取消留存计划（mobile_state_ops.rs#unhold）：按 holdSource 精准恢复。
pub fn unhold_plan(b: &Value) -> Value {
    let src = b
        .get("holdSource")
        .or_else(|| b.get("hold_source"))
        .and_then(Value::as_str);
    let del = src.is_some();
    if !bool_at(b, "hold") {
        return json!({"noop": true, "deleteHoldSource": del});
    }
    let cloze = str_at(b, "kind") == "cloze";
    let rev = src == Some("review") && cloze;
    let reading = matches!(src, Some("todo" | "pausedTodo")) || (src == Some("review") && !cloze);
    let out = json!({"noop": false, "deleteHoldSource": del, "removeHoldTag": true, "enableReview": rev, "ensureReading": reading, "enableReading": reading, "readingDueAt": int_at(b, "reading_due_at")});
    out
}

/// 桌面 setCardHold 计划（hold-burial.ts）：按预留存来源恢复，转换复习卡改回待办时重置待办。
pub fn desktop_hold_plan(input: &Value) -> R {
    let (before_hold, hold) = (bool_at(input, "beforeHold"), bool_at(input, "hold"));
    if before_hold == hold {
        return if bool_at(input, "undo") {
            Err(inv("卡片的排程已变化，无法撤销。"))
        } else {
            Ok(json!({"noop": true}))
        };
    }
    let h0 =
        hold && !bool_at(input, "beforeReadingEnabled") && !bool_at(input, "beforeReviewEnabled");
    let op = if h0 { "hold-disabled" } else { "schedule" };
    if hold {
        let out = json!({"noop": false, "addHoldTag": true, "removeHoldTag": false, "reviewEnabled": false, "pushEnabled": false, "resetReading": false, "operation": op});
        return Ok(out);
    }
    let restore = input.get("restore").filter(|v| v.is_object());
    let restore = restore.ok_or_else(|| inv("留存前的状态缺失或冲突，已保留原状。"))?;
    let rev = bool_at(restore, "reviewEnabled");
    let push = !rev && bool_at(restore, "pushEnabled");
    let mut out = json!({"noop": false, "addHoldTag": false, "removeHoldTag": true, "reviewEnabled": rev, "pushEnabled": push, "resetReading": false, "operation": "schedule"});
    if rev && str_at(input, "nodeKind") != "cloze" {
        out["reviewEnabled"] = json!(false);
        out["pushEnabled"] = json!(false);
        out["resetReading"] = json!(true);
        let h = int_at(input, "dayStartHour") as u32;
        let due = offset_study_day_start(
            int_at(input, "now"),
            h,
            int_at(input, "newCardWaitDays"),
            tz_of(input)?.as_ref(),
        )?;
        out["readingDueAt"] = json!(due);
        if bool_at(input, "ascendingTodoPriority") {
            out["todoOrigin"] = input.get("settingsOrigin").cloned().unwrap_or(Value::Null);
            out["clearTodoExtras"] = json!(true);
        }
    }
    Ok(out)
}

/// 搁置至下一学习日；处于留存判断的卡片拒绝搁置（对齐 hold-burial.ts）。
pub fn bury_plan(b: &Value, now: i64, hour: u32, tz: Option<&TzSpec>) -> R {
    need(!bool_at(b, "hold"), "处于留存判断的卡片不提供此操作。")?;
    let out = json!({"until": offset_study_day_start(now, hour, 1, tz)?, "updateReviewBuried": bool_at(b, "has_review"), "updateReadingBuried": bool_at(b, "has_reading"), "addBuriedTag": true});
    Ok(out)
}

pub fn unbury_plan(b: &Value) -> Value {
    let out = json!({"clearReviewBuried": bool_at(b, "has_review"), "clearReadingBuried": bool_at(b, "has_reading"), "removeBuriedTag": true});
    out
}

/// 待办临时搁置/取消计划（todo-burial.ts#setTodoBuried，非撤销路径）。
pub fn todo_buried_plan(b: &Value, on: bool, now: i64, hour: u32, tz: Option<&TzSpec>) -> R {
    let raw = int_at(b, "reading_buried_until");
    let (tag, active) = if on {
        (false, if raw <= now { 0 } else { raw })
    } else {
        (bool_at(b, "buried"), raw)
    };
    let bad = !bool_at(b, "reading_enabled") || bool_at(b, "hold") || bool_at(b, "review_enabled");
    need(
        !bad && tag != on && tag == (active > now),
        "卡片状态已变化，请重新确认。",
    )?;
    let until = if on {
        offset_study_day_start(now, hour, 1, tz)?
    } else {
        active
    };
    let out = json!({"expireFirst": on, "until": until, "setBuried": on, "clearBuried": !on, "addBuriedTag": on, "removeBuriedTag": !on});
    Ok(out)
}

pub fn pause_review_plan(b: &Value, now: i64, hour: u32, wait: i64, tz: Option<&TzSpec>) -> R {
    need(
        str_at(b, "kind") == "cloze" && !bool_at(b, "hold"),
        "仅未搁置的填空卡片可暂停复习",
    )?;
    need(bool_at(b, "has_review"), "卡片缺少复习记录")?;
    let prev = parse_obj(b.get("todo_origin").or_else(|| b.get("todoOrigin")));
    let pick = |k: &str| {
        prev.as_ref()
            .and_then(|m| m.get(k))
            .cloned()
            .unwrap_or(json!(1))
    };
    let origin =
        json!({"read": pick("read"), "later": pick("later"), "sort": pick("sort"), "paused": true});
    let due = offset_study_day_start(now, hour, wait, tz)?;
    let out = json!({"dueAt": due, "disableReview": true, "ensureReading": true, "readingEnabled": true, "readingEligible": true, "readingBuriedUntil": 0, "readingIntervalMs": 0, "readingReps": 0, "clearLastReadAt": true, "deletePendingGrade": true, "deleteTodoAdjustment": true, "todoOrigin": origin});
    Ok(out)
}

pub fn resume_review_plan(b: &Value, mode: Option<&str>, now: i64) -> R {
    need(
        str_at(b, "kind") == "cloze" && !bool_at(b, "hold"),
        "仅未搁置的填空卡片可恢复复习",
    )?;
    need(bool_at(b, "has_review"), "卡片缺少复习记录")?;
    let reset = mode == Some("new");
    let todo_origin =
        parse_obj(b.get("todo_origin").or_else(|| b.get("todoOrigin"))).and_then(|mut m| {
            if m.get("paused") == Some(&Value::Bool(true)) {
                m.insert("paused".into(), json!(false));
                Some(Value::Object(m))
            } else {
                None
            }
        });
    let out = json!({"enableReview": true, "ensureReading": true, "disableReading": true, "resetReview": reset, "resetDueAt": now, "clearBuriedTag": reset, "clearReadingBuried": reset, "todoOrigin": todo_origin});
    Ok(out)
}

pub fn pause_reading_plan(b: &Value, now: i64) -> R {
    need(!bool_at(b, "hold"), "卡片已搁置，无法暂停待办")?;
    Ok(
        json!({"ensureReading": true, "dueAt": now, "enableReading": false, "enableEligible": false}),
    )
}

pub fn resume_reading_plan(b: &Value, now: i64) -> R {
    need(!bool_at(b, "hold"), "卡片已搁置，无法恢复待办")?;
    need(
        !(str_at(b, "kind") == "cloze" && bool_at(b, "review_enabled")),
        "检测卡正在复习中，不能同时启用待办",
    )?;
    Ok(json!({"ensureReading": true, "dueAt": now, "enableReading": true, "enableEligible": true}))
}

fn bool_num(v: Option<&Value>) -> Value {
    match v {
        None => Value::Null,
        Some(Value::Null) => json!(0),
        Some(Value::Bool(b)) => json!(i64::from(*b)),
        Some(other) => other.clone(),
    }
}

#[path = "card_state_event.rs"]
mod event;
pub use event::retention_event;
