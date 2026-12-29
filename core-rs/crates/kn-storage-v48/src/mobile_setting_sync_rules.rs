//! 同步键白名单、规范化与快照校验（对齐 src/settings/index.ts、src/settings/sync.ts）。
use crate::mobile_settings::invalid_msg;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnResult;
use serde_json::{json, Value};

pub(crate) const SYNC_KEYS: [&str; 43] = [
    "desiredRetention",
    "maximumInterval",
    "enableShortTerm",
    "fsrsVersion",
    "fsrsWeights",
    "learningSteps",
    "relearningSteps",
    "easyDays",
    "ignoreRevlogsBefore",
    "leechThreshold",
    "leechAction",
    "prerequisiteReviewDays",
    "newPerDay",
    "reviewPerDay",
    "readingPerDay",
    "dayStartHour",
    "actualDayStartHour",
    "readingInitialDays",
    "readingLaterDays",
    "laterThreshold",
    "laterAction",
    "laterFolders",
    "readingPendingDays",
    "readingEasyDays",
    "shareEasyDays",
    "readingFuzz",
    "newCardWaitDays",
    "newCardSortBaseDays",
    "defaultPriority",
    "learnAheadMinutes",
    "newReviewOrder",
    "newOrder",
    "reviewOrder",
    "newCardsIgnoreReviewLimit",
    "newCardGatherOrder",
    "learningStepFuzz",
    "directoryDispersion",
    "loadBalance",
    "reviewFuzz",
    "interdayLearningMix",
    "defaultTodoEnabled",
    "defaultReviewEnabled",
    "defaultSystemEnabled",
];
const MAX_SETTINGS_ANCESTORS: usize = 32;
const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

pub(crate) fn is_sync_key(key: &str) -> bool {
    SYNC_KEYS.contains(&key)
}

pub(crate) fn is_retired(key: &str) -> bool {
    matches!(
        key,
        "prerequisiteReadingDays"
            | "masteryReps"
            | "priorityRatio"
            | "studyMode"
            | "fsrsPerCycle"
            | "readingPerCycle"
    )
}

pub(crate) fn defaults() -> KnResult<Value> {
    serde_json::from_str(include_str!("synced_defaults.json"))
        .map_err(|_| invalid_msg("同步设置默认值无效"))
}

pub(crate) fn read_study_settings(db: &rusqlite::Connection) -> KnResult<Value> {
    let raw = v::setting(db, "studySettings")?.unwrap_or_else(|| json!({}));
    let mut merged = defaults()?;
    if let (Some(dst), Some(src)) = (merged.as_object_mut(), raw.as_object()) {
        for (k, val) in src {
            dst.insert(k.clone(), val.clone());
        }
    }
    Ok(merged)
}

fn as_f64(v: &Value) -> Option<f64> {
    let x = v.as_f64()?;
    x.is_finite().then_some(x)
}

fn numeric_rule(out: &mut Value, key: &str, min: f64, max: f64, integer: bool) -> KnResult<()> {
    let raw = as_f64(&out[key]).ok_or_else(|| invalid_msg("设置数值超出范围"))?;
    if raw < min || raw > max {
        return Err(invalid_msg("设置数值超出范围"));
    }
    let x = if integer { raw.round() } else { raw };
    out[key] = json!(x);
    Ok(())
}

fn valid_step(s: &str) -> bool {
    let Some(pos) = s.find(|c: char| !c.is_ascii_digit() && c != '.') else {
        return false;
    };
    let (num, unit) = s.split_at(pos);
    !num.is_empty()
        && num.bytes().filter(|b| *b == b'.').count() <= 1
        && matches!(unit, "s" | "m" | "h" | "d")
}

fn normalize_later_folders(input: &Value) -> KnResult<Value> {
    let obj = input.as_object().ok_or_else(|| invalid_msg("无效请求"))?;
    let mut out = serde_json::Map::new();
    for (id, entry) in obj {
        if id.is_empty() {
            return Err(invalid_msg("无效请求"));
        }
        let map = entry.as_object().ok_or_else(|| invalid_msg("无效请求"))?;
        let mut rule = serde_json::Map::new();
        if let Some(t) = map.get("threshold") {
            let n = as_f64(t).ok_or_else(|| invalid_msg("无效请求"))?;
            if n.fract() != 0.0 || !(0.0..=1_000_000.0).contains(&n) {
                return Err(invalid_msg("无效请求"));
            }
            rule.insert("threshold".into(), json!(n));
        }
        if let Some(a) = map.get("action") {
            let s = a.as_str().ok_or_else(|| invalid_msg("无效请求"))?;
            if s != "hold" && s != "tag" {
                return Err(invalid_msg("无效请求"));
            }
            rule.insert("action".into(), json!(s));
        }
        if !rule.is_empty() {
            out.insert(id.clone(), Value::Object(rule));
        }
    }
    Ok(Value::Object(out))
}

fn normalize_days(input: &Value, default: &Value) -> Value {
    match input.as_array() {
        Some(days) if days.len() == 7 => Value::Array(
            days.iter()
                .map(|d| json!(as_f64(d).map(|x| x.clamp(0.0001, 1.0)).unwrap_or(1.0)))
                .collect(),
        ),
        _ => default.clone(),
    }
}

fn normalize_steps(input: &Value) -> KnResult<()> {
    let items = input
        .as_array()
        .ok_or_else(|| invalid_msg("学习步骤无效"))?;
    if items.len() > 20 {
        return Err(invalid_msg("学习步骤无效"));
    }
    for step in items {
        let s = step.as_str().ok_or_else(|| invalid_msg("学习步骤无效"))?;
        if !valid_step(s) {
            return Err(invalid_msg("学习步骤无效"));
        }
    }
    Ok(())
}

fn as_bool(out: &Value, key: &str) -> KnResult<bool> {
    match out[key].as_bool() {
        Some(v) => Ok(v),
        None => {
            if out[key].is_null() {
                return Ok(false);
            }
            Err(invalid_msg("设置布尔值无效"))
        }
    }
}

fn expect_str<'a>(out: &'a Value, key: &str, allowed: &[&str]) -> KnResult<&'a str> {
    let s = out[key]
        .as_str()
        .ok_or_else(|| invalid_msg("设置枚举值无效"))?;
    if !allowed.contains(&s) {
        return Err(invalid_msg("设置枚举值无效"));
    }
    Ok(s)
}

pub(crate) fn normalize_setting(key: &str, value: &Value) -> KnResult<Value> {
    let mut out = defaults()?;
    if let Some(obj) = out.as_object_mut() {
        obj.insert(key.to_owned(), value.clone());
    }
    let num = [
        ("desiredRetention", 0.7, 0.99, false),
        ("maximumInterval", 1.0, 36500.0, true),
        ("readingInitialDays", 0.0, 3650.0, false),
        ("readingLaterDays", 0.0, 36500.0, true),
        ("readingPendingDays", 1.0, 3650.0, true),
        ("newCardWaitDays", 0.0, 3650.0, true),
        ("newCardSortBaseDays", 1.0, 36500.0, true),
        ("defaultPriority", 1.0, 10.0, true),
        ("learnAheadMinutes", 0.0, 1440.0, true),
        ("laterThreshold", 0.0, 1_000_000.0, true),
        ("leechThreshold", 0.0, 1_000_000.0, true),
        ("prerequisiteReviewDays", 1.0, 36500.0, true),
        ("dayStartHour", 0.0, 23.0, true),
        ("actualDayStartHour", 0.0, 23.0, true),
    ];
    for (k, min, max, int) in num {
        numeric_rule(&mut out, k, min, max, int)?;
    }
    if out["readingLaterDays"] == json!(0.0) {
        out["readingLaterDays"] = json!(1.0);
    }
    for k in ["newPerDay", "reviewPerDay", "readingPerDay"] {
        if out[k] != Value::Null {
            numeric_rule(&mut out, k, 0.0, 10000.0, true)?;
        }
    }
    out["laterFolders"] = normalize_later_folders(&out["laterFolders"])?;
    expect_str(&out, "laterAction", &["hold", "tag"])?;
    expect_str(&out, "leechAction", &["suspend", "tag"])?;
    for k in [
        "enableShortTerm",
        "confirmDelete",
        "confirmZoneDelete",
        "confirmTodoReset",
        "confirmBatchTodoReset",
        "buryNew",
        "buryReview",
        "buryLearning",
        "rescheduleOnChange",
        "showHardRating",
        "showEasyRating",
        "audioAutoplay",
        "newCardsIgnoreReviewLimit",
        "learningStepFuzz",
        "directoryDispersion",
        "loadBalance",
        "reviewFuzz",
        "readingFuzz",
        "shareEasyDays",
    ] {
        as_bool(&out, k)?;
    }
    expect_str(
        &out,
        "newCardGatherOrder",
        &[
            "position",
            "deck",
            "deckThenRandom",
            "lowest",
            "highest",
            "random",
        ],
    )?;
    expect_str(&out, "interdayLearningMix", &["mixed", "after", "before"])?;
    expect_str(
        &out,
        "newReviewOrder",
        &["mixed", "newFirst", "reviewFirst"],
    )?;
    expect_str(&out, "newOrder", &["position", "random"])?;
    expect_str(
        &out,
        "reviewOrder",
        &[
            "forgetting",
            "due",
            "dueThenDeck",
            "deckThenDue",
            "intervals",
            "intervalsDesc",
            "ease",
            "easeDesc",
            "retrievability",
            "retrievabilityDesc",
            "relative",
            "random",
            "added",
            "addedDesc",
        ],
    )?;
    expect_str(&out, "fsrsVersion", &["FSRS-6", "FSRS-7"])?;
    let weights = out["fsrsWeights"]
        .as_array()
        .ok_or_else(|| invalid_msg("FSRS 参数无效"))?;
    if weights.len() > 64 || weights.iter().any(|w| as_f64(w).is_none()) {
        return Err(invalid_msg("FSRS 参数无效"));
    }
    for k in ["learningSteps", "relearningSteps"] {
        normalize_steps(&out[k])?;
    }
    let easy = defaults()?;
    out["easyDays"] = normalize_days(&out["easyDays"], &easy["easyDays"]);
    out["readingEasyDays"] = normalize_days(&out["readingEasyDays"], &easy["readingEasyDays"]);
    let date = out["ignoreRevlogsBefore"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    out["ignoreRevlogsBefore"] = json!(if kn_domain::study_day::valid_study_date(&date) {
        date
    } else {
        String::new()
    });
    let theme = out["theme"].as_str().unwrap_or("dark");
    out["theme"] = json!(if theme == "light" || theme == "system" {
        theme
    } else {
        "dark"
    });
    let font = out["fontFamily"].as_str().unwrap_or("");
    if font.len() > 160 || font.contains('\r') || font.contains('\n') {
        return Err(invalid_msg("正文字体无效"));
    }
    out["fontFamily"] = json!(font.trim());
    let css = out["customCss"].as_str().unwrap_or("");
    out["customCss"] = json!(css.chars().take(20000).collect::<String>());
    for k in [
        "defaultTodoEnabled",
        "defaultReviewEnabled",
        "defaultSystemEnabled",
    ] {
        out[k] = json!(true);
    }
    Ok(out[key].clone())
}

pub(crate) fn normalize_incoming(key: &str, value: &Value) -> KnResult<Value> {
    if !is_sync_key(key) {
        return Err(invalid_msg("设置不在同步白名单内"));
    }
    normalize_setting(key, value)
}

pub(crate) fn settings_hash(value: &Value) -> String {
    v::hash(value)
}

pub(crate) fn setting_version_id(item: &Value) -> KnResult<String> {
    let at = item["updatedAt"]
        .as_i64()
        .filter(|t| (0..=MAX_SAFE_INT).contains(t))
        .ok_or_else(|| invalid_msg("设置版本无效"))?;
    let dev = item["deviceId"]
        .as_str()
        .ok_or_else(|| invalid_msg("设置版本无效"))?;
    let digest = item["valueHash"]
        .as_str()
        .ok_or_else(|| invalid_msg("设置版本无效"))?;
    v::version(at, dev, digest)
}

pub(crate) fn validate_snapshot(input: &Value) -> KnResult<Value> {
    let obj = input
        .as_object()
        .ok_or_else(|| invalid_msg("设置快照无效"))?;
    let key = obj
        .get("key")
        .and_then(Value::as_str)
        .filter(|k| is_sync_key(k))
        .ok_or_else(|| invalid_msg("设置快照无效"))?;
    let at = obj
        .get("updatedAt")
        .and_then(Value::as_i64)
        .filter(|t| (0..=MAX_SAFE_INT).contains(t))
        .ok_or_else(|| invalid_msg("设置快照无效"))?;
    let dev = obj
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|d| !d.is_empty() && d.encode_utf16().count() <= 128)
        .ok_or_else(|| invalid_msg("设置快照无效"))?;
    let digest = obj
        .get("valueHash")
        .and_then(Value::as_str)
        .filter(|d| !d.is_empty())
        .ok_or_else(|| invalid_msg("设置快照无效"))?;
    let mut ancestors = Vec::new();
    if let Some(list) = obj.get("ancestors") {
        let items = list.as_array().ok_or_else(|| invalid_msg("设置快照无效"))?;
        if items.len() > MAX_SETTINGS_ANCESTORS
            || items.iter().any(|x| {
                !x.as_str()
                    .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 200)
            })
        {
            return Err(invalid_msg("设置快照无效"));
        }
        v::merge_ancestors(&mut ancestors, list);
    }
    let value = obj
        .get("value")
        .ok_or_else(|| invalid_msg("设置快照无效"))?;
    let normalized = normalize_incoming(key, value)?;
    if settings_hash(&normalized) != digest {
        return Err(invalid_msg("设置哈希不匹配"));
    }
    Ok(
        json!({"key":key,"value":normalized,"updatedAt":at,"deviceId":dev,
        "valueHash":digest,"ancestors":ancestors}),
    )
}

pub(crate) fn should_take_remote(local: &Value, remote: &Value) -> bool {
    let lt = local["updatedAt"].as_i64().unwrap_or(0);
    let rt = remote["updatedAt"].as_i64().unwrap_or(0);
    if rt != lt {
        return rt > lt;
    }
    let ld = local["deviceId"].as_str().unwrap_or("");
    let rd = remote["deviceId"].as_str().unwrap_or("");
    locale_compare(rd, ld) > 0
}

/// 近似 JS String.prototype.localeCompare（默认 en-US ICU 排序）。
fn locale_compare(a: &str, b: &str) -> i32 {
    let mut ac = a.chars().peekable();
    let mut bc = b.chars().peekable();
    loop {
        match (ac.peek().copied(), bc.peek().copied()) {
            (None, None) => return 0,
            (None, Some(_)) => return -1,
            (Some(_), None) => return 1,
            (Some(x), Some(y)) => {
                let ax = locale_weight(x);
                let by = locale_weight(y);
                if ax != by {
                    return if ax < by { -1 } else { 1 };
                }
                if x.is_ascii_uppercase() && y.is_ascii_lowercase() {
                    return -1;
                }
                if x.is_ascii_lowercase() && y.is_ascii_uppercase() {
                    return 1;
                }
                ac.next();
                bc.next();
            }
        }
    }
}

fn locale_weight(c: char) -> u32 {
    if c == '_' || c == '-' {
        return 1;
    }
    if c.is_ascii_digit() {
        return 10 + c as u32;
    }
    if c.is_ascii_alphabetic() {
        return 100 + c.to_ascii_lowercase() as u32;
    }
    1000 + c as u32
}

pub(crate) fn is_compatible_fsrs_pair(version: &str, weights: &[Value]) -> bool {
    if weights.is_empty() {
        return true;
    }
    if version == "FSRS-6" {
        matches!(weights.len(), 17 | 19 | 21)
    } else {
        false
    }
}
