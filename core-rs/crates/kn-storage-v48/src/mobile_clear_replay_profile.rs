use super::*;
pub(super) const REVIEW_KEYS: [&str; 15] = [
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
];

/// JS `Number(v)` 的数值化规则（设置项可能以字符串或布尔存储）。
pub(super) fn number_value(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok().filter(|x| x.is_finite())
            }
        }
        _ => None,
    }
}

/// 与 JS `Number.isSafeInteger` 一致的整数读取（拒绝小数与非有限值）。
pub(super) fn safe_int(v: &Value) -> Option<i64> {
    v.as_f64()
        .filter(|x| x.is_finite() && x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_991.0)
        .map(|x| x as i64)
}

pub(super) fn range_number(v: &Value, min: f64, max: f64, integer: bool) -> KnResult<f64> {
    let raw = number_value(v).ok_or_else(invalid)?;
    if !(min <= raw && raw <= max) {
        return Err(invalid());
    }
    Ok(if integer { js_round(raw) } else { raw })
}

pub(super) fn valid_step(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 2 {
        return false;
    }
    let unit = bytes[bytes.len() - 1];
    if !matches!(unit, b's' | b'm' | b'h' | b'd') {
        return false;
    }
    let num = &bytes[..bytes.len() - 1];
    let mut i = 0;
    while i < num.len() && num[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return false;
    }
    if i == num.len() {
        return true;
    }
    if num[i] != b'.' {
        return false;
    }
    i += 1;
    if i == num.len() {
        return false;
    }
    num[i..].iter().all(|b| b.is_ascii_digit())
}

pub(super) fn parse_weights(v: &Value) -> KnResult<Vec<f64>> {
    let Some(items) = v.as_array() else {
        return Err(invalid());
    };
    if items.len() > 64 {
        return Err(invalid());
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let n = item
            .as_f64()
            .filter(|x| x.is_finite())
            .ok_or_else(invalid)?;
        out.push(n);
    }
    Ok(out)
}

pub(super) fn parse_steps(v: &Value) -> KnResult<Vec<String>> {
    let Some(items) = v.as_array() else {
        return Err(invalid());
    };
    if items.len() > 20 {
        return Err(invalid());
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let s = item
            .as_str()
            .filter(|s| valid_step(s))
            .ok_or_else(invalid)?;
        out.push(s.to_owned());
    }
    Ok(out)
}

/// 桌面 `ReviewSettings` 有效值（字段顺序即 JSON 序列化顺序）。
#[derive(Clone, Debug)]
pub(super) struct Profile {
    pub desired_retention: f64,
    pub maximum_interval: i64,
    pub enable_short_term: bool,
    pub fsrs_version: String,
    pub fsrs_weights: Vec<f64>,
    pub learning_steps: Vec<String>,
    pub relearning_steps: Vec<String>,
    pub easy_days: [f64; 7],
    pub ignore_revlogs_before: String,
    pub leech_threshold: i64,
    pub leech_action: String,
    pub prerequisite_review_days: i64,
    pub new_per_day: Option<i64>,
    pub review_per_day: Option<i64>,
    pub reading_per_day: Option<i64>,
    pub prerequisite_reading_days: Option<i64>,
}

pub(super) fn opt_i64_json(v: Option<i64>) -> String {
    match v {
        Some(n) => n.to_string(),
        None => "null".to_owned(),
    }
}

pub(super) fn push_string_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&js_string(item));
    }
    out.push(']');
}

impl Profile {
    pub(super) fn to_json(&self) -> String {
        let mut out = String::from("{\"desiredRetention\":");
        out.push_str(&js_number(self.desired_retention));
        out.push_str(",\"maximumInterval\":");
        out.push_str(&self.maximum_interval.to_string());
        out.push_str(",\"enableShortTerm\":");
        out.push_str(if self.enable_short_term {
            "true"
        } else {
            "false"
        });
        out.push_str(",\"fsrsVersion\":");
        out.push_str(&js_string(&self.fsrs_version));
        out.push_str(",\"fsrsWeights\":[");
        for (i, w) in self.fsrs_weights.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&js_number(*w));
        }
        out.push_str("],\"learningSteps\":");
        push_string_array(&mut out, &self.learning_steps);
        out.push_str(",\"relearningSteps\":");
        push_string_array(&mut out, &self.relearning_steps);
        out.push_str(",\"easyDays\":[");
        for (i, d) in self.easy_days.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&js_number(*d));
        }
        out.push_str("],\"ignoreRevlogsBefore\":");
        out.push_str(&js_string(&self.ignore_revlogs_before));
        out.push_str(",\"leechThreshold\":");
        out.push_str(&self.leech_threshold.to_string());
        out.push_str(",\"leechAction\":");
        out.push_str(&js_string(&self.leech_action));
        out.push_str(",\"prerequisiteReviewDays\":");
        out.push_str(&self.prerequisite_review_days.to_string());
        out.push_str(",\"newPerDay\":");
        out.push_str(&opt_i64_json(self.new_per_day));
        out.push_str(",\"reviewPerDay\":");
        out.push_str(&opt_i64_json(self.review_per_day));
        out.push_str(",\"readingPerDay\":");
        out.push_str(&opt_i64_json(self.reading_per_day));
        if let Some(days) = self.prerequisite_reading_days {
            out.push_str(",\"prerequisiteReadingDays\":");
            out.push_str(&days.to_string());
        }
        out.push('}');
        out
    }
}
