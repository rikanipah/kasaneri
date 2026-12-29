//! 生命周期计划共享类型与小工具：设置解析、学习日、留存批量拦截与排程严格比较。
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use kn_domain::todo_cycle::todo_origin;
use kn_kernel::{KnError, KnResult};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
pub(super) const HELD_RESET: &str = "处于留存判断的卡片不提供此操作。";
pub(super) const HELD_ENROLL: &str = "已加入留存判定：先放进暂存点，之后可在浏览卡片里取消或删除。";
pub(super) const MIXED_HOLD: &str =
    "所选卡片中包含处于留存判断的卡片，无法执行此操作。请分开选择。";
pub(super) const ALL_HOLD: &str = "所选卡片均处于留存判断，请先取消留存判断后再执行此操作。";
pub(super) const CLEARED_MSG: &str = "卡片已清除算法数据，旧请求已失效。";
pub(super) const CONFLICT_MSG: &str = "卡片的排程已变化，无法撤销。";
pub(super) const RECHECK: &str = "卡片状态已变化，请重新确认。";
pub(super) const MODE_BAD: &str = "复习模式无效。";
pub(super) fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}
pub(super) fn encode(v: &impl Serialize) -> KnResult<String> {
    serde_json::to_string(v).map_err(|e| KnError::Serialization(e.to_string()))
}
pub(super) fn sha(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
pub(super) fn obj(pairs: Vec<(&str, Value)>) -> Value {
    Value::Object(pairs.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}
pub(super) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
/// 对齐 JS `Number(x)`：缺省 NaN，null 为 0，布尔 1/0，字符串按数值解析。
pub(super) fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(*b),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            if s.trim().is_empty() {
                0.0
            } else {
                s.trim().parse().unwrap_or(f64::NAN)
            }
        }
        Some(_) => f64::NAN,
    }
}
pub(super) struct Settings {
    pub(super) hour: u32,
    pub(super) wait: f64,
    pub(super) priority: i64,
    pub(super) version: String,
    pub(super) initial: f64,
    pub(super) later: f64,
    pub(super) sort: f64,
    pub(super) pending: Option<f64>,
}
pub(super) fn settings(v: Option<&Value>) -> Settings {
    let null = Value::Null;
    let v = v.unwrap_or(&null);
    let wait = js_number(v.get("newCardWaitDays"));
    let num = |key: &str| {
        v.get(key)
            .and_then(Value::as_f64)
            .filter(|x| x.is_finite())
            .unwrap_or(1.0)
    };
    Settings {
        hour: v["dayStartHour"]
            .as_i64()
            .filter(|x| (0..=23).contains(x))
            .unwrap_or(4) as u32,
        wait: if wait.is_finite() { wait } else { 0.0 },
        priority: v["defaultPriority"]
            .as_i64()
            .filter(|x| (1..=10).contains(x))
            .unwrap_or(5),
        version: v["fsrsVersion"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("FSRS-6")
            .to_owned(),
        initial: num("readingInitialDays"),
        later: num("readingLaterDays"),
        sort: num("newCardSortBaseDays"),
        pending: v
            .get("readingPendingDays")
            .and_then(Value::as_f64)
            .filter(|x| x.is_finite()),
    }
}
pub(super) fn tz_of(args: &Value) -> Option<TzSpec> {
    args["tz"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| TzSpec::Iana(s.to_owned()))
}
pub(super) fn new_reading_due(now: i64, s: &Settings, tz: Option<&TzSpec>) -> KnResult<i64> {
    let r = if s.wait.is_finite() {
        (s.wait + 0.5).floor()
    } else {
        0.0
    };
    offset_study_day_start(now, s.hour, r.max(0.0) as i64, tz)
}
pub(super) fn origin_value(s: &Settings, paused: bool) -> KnResult<Value> {
    serde_json::to_value(todo_origin(s.initial, s.later, s.sort, s.pending, paused))
        .map_err(|e| KnError::Serialization(e.to_string()))
}
pub(super) fn kind_of(card: &Value) -> Option<&str> {
    card.get("kind").and_then(Value::as_str)
}
pub(super) fn card_review(card: &Value) -> Option<&Value> {
    card.get("review").filter(|v| v.is_object()).or_else(|| {
        card.get("schedule")
            .and_then(|s| s.get("review"))
            .filter(|v| v.is_object())
    })
}
pub(super) fn card_reading(card: &Value) -> Option<&Value> {
    card.get("reading").filter(|v| v.is_object()).or_else(|| {
        card.get("schedule")
            .and_then(|s| s.get("reading"))
            .filter(|v| v.is_object())
    })
}
pub(super) fn require_card(card: &Value) -> KnResult<()> {
    if matches!(kind_of(card), Some(k) if k != "folder") {
        Ok(())
    } else {
        Err(invalid("卡片不存在。"))
    }
}
pub(super) fn assert_not_held(s: &Value) -> KnResult<()> {
    if s.get("hold").is_some_and(truthy) {
        Err(invalid(HELD_RESET))
    } else {
        Ok(())
    }
}
pub(super) fn fresh(id: &str, now: i64, enabled: i64, version: &str) -> Value {
    crate::mobile_reset::history::fresh_review(
        id,
        now,
        enabled,
        if version.is_empty() {
            "FSRS-6"
        } else {
            version
        },
    )
}
pub(super) fn set_reading(s: &mut Value, enabled: i64, due: i64) {
    let r =
        json!({"enabled":enabled,"due_at":due,"interval_ms":0,"reps":0,"last_read_at":Value::Null});
    if let Some(o) = s.as_object_mut() {
        o.insert("reading".to_owned(), r);
    }
}
pub(super) fn opt_get<'a>(a: &'a Value, b: &'a Value, key: &str) -> Option<&'a Value> {
    b.get(key).or_else(|| a.get(key))
}
pub(super) fn ids_arg(args: &Value) -> KnResult<Vec<String>> {
    let rows = args["ids"]
        .as_array()
        .ok_or_else(|| invalid("无效请求。"))?;
    rows.iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| invalid("无效请求。"))
        })
        .collect()
}
pub(super) fn dedupe(ids: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.into_iter()
        .filter(|id| seen.insert(id.clone()))
        .collect()
}
pub(super) fn assert_hold_batch(
    card_ids: &[String],
    hold_ids: &HashSet<String>,
    op: &str,
) -> KnResult<()> {
    let mut hold = false;
    let mut normal = false;
    for id in card_ids {
        if hold_ids.contains(id) {
            hold = true;
        } else {
            normal = true;
        }
    }
    if hold && normal && op != "unhold" && op != "delete" {
        return Err(invalid(MIXED_HOLD));
    }
    if hold && !normal && ["enable", "move", "changeKind", "resetTodo"].contains(&op) {
        return Err(invalid(ALL_HOLD));
    }
    Ok(())
}
pub(super) fn same_nested(a: &Value, b: &Value, key: &str) -> bool {
    a.get(key) == b.get(key)
}
/// 对齐 `sameScheduleStrict`：逐字段严格比较，`day_learning` 缺省按 0。
pub(super) fn same_strict(a: &Value, b: &Value) -> bool {
    if !same_nested(a, b, "leech")
        || truthy(&a["later"]) != truthy(&b["later"])
        || truthy(&a["hold"]) != truthy(&b["hold"])
        || truthy(&a["buried"]) != truthy(&b["buried"])
        || a.get("buriedUntil") != b.get("buriedUntil")
    {
        return false;
    }
    let (ar, br) = (&a["reading"], &b["reading"]);
    if ["enabled", "due_at", "interval_ms", "reps", "last_read_at"]
        .iter()
        .any(|k| !same_nested(ar, br, k))
    {
        return false;
    }
    let (av, bv) = (
        a.get("review").filter(|v| !v.is_null()),
        b.get("review").filter(|v| !v.is_null()),
    );
    match (av, bv) {
        (None, None) => true,
        (Some(x), Some(y)) => {
            ["enabled", "due_at", "stage", "state", "algorithm_version"]
                .iter()
                .all(|k| same_nested(x, y, k))
                && x.get("day_learning").and_then(Value::as_i64).unwrap_or(0)
                    == y.get("day_learning").and_then(Value::as_i64).unwrap_or(0)
        }
        _ => false,
    }
}
