use super::*;
#[derive(Default)]
pub(super) struct ProfilePatch {
    pub(super) desired_retention: Option<f64>,
    pub(super) maximum_interval: Option<i64>,
    pub(super) enable_short_term: Option<bool>,
    pub(super) fsrs_version: Option<String>,
    pub(super) fsrs_weights: Option<Vec<f64>>,
    pub(super) learning_steps: Option<Vec<String>>,
    pub(super) relearning_steps: Option<Vec<String>>,
    pub(super) easy_days: Option<[f64; 7]>,
    pub(super) ignore_revlogs_before: Option<String>,
    pub(super) leech_threshold: Option<i64>,
    pub(super) leech_action: Option<String>,
    pub(super) prerequisite_review_days: Option<i64>,
    pub(super) new_per_day: Option<Option<i64>>,
    pub(super) review_per_day: Option<Option<i64>>,
    pub(super) reading_per_day: Option<Option<i64>>,
    pub(super) prerequisite_reading_days: Option<i64>,
}

pub(super) fn apply_patch(base: &Profile, patch: &ProfilePatch) -> Profile {
    let mut out = base.clone();
    let changes_model = patch
        .fsrs_version
        .as_deref()
        .is_some_and(|v| v != base.fsrs_version);
    if changes_model {
        out.fsrs_weights = Vec::new();
    }
    if let Some(v) = patch.desired_retention {
        out.desired_retention = v;
    }
    if let Some(v) = patch.maximum_interval {
        out.maximum_interval = v;
    }
    if let Some(v) = patch.enable_short_term {
        out.enable_short_term = v;
    }
    if let Some(v) = &patch.fsrs_version {
        out.fsrs_version = v.clone();
    }
    if let Some(v) = &patch.fsrs_weights {
        out.fsrs_weights = v.clone();
    }
    if let Some(v) = &patch.learning_steps {
        out.learning_steps = v.clone();
    }
    if let Some(v) = &patch.relearning_steps {
        out.relearning_steps = v.clone();
    }
    if let Some(v) = patch.easy_days {
        out.easy_days = v;
    }
    if let Some(v) = &patch.ignore_revlogs_before {
        out.ignore_revlogs_before = v.clone();
    }
    if let Some(v) = patch.leech_threshold {
        out.leech_threshold = v;
    }
    if let Some(v) = &patch.leech_action {
        out.leech_action = v.clone();
    }
    if let Some(v) = patch.prerequisite_review_days {
        out.prerequisite_review_days = v;
    }
    if let Some(v) = patch.new_per_day {
        out.new_per_day = v;
    }
    if let Some(v) = patch.review_per_day {
        out.review_per_day = v;
    }
    if let Some(v) = patch.reading_per_day {
        out.reading_per_day = v;
    }
    if let Some(v) = patch.prerequisite_reading_days {
        out.prerequisite_reading_days = Some(v);
    }
    out
}

/// 对齐 `normalizeSettings({...DEFAULT_SETTINGS, ...obj})` 对复习相关字段的校验与默认值。
pub(super) fn normalize_profile_fields(obj: &Map<String, Value>) -> KnResult<Profile> {
    let desired_retention = match obj.get("desiredRetention") {
        Some(v) => range_number(v, 0.7, 0.99, false)?,
        None => 0.9,
    };
    let maximum_interval = match obj.get("maximumInterval") {
        Some(v) => range_number(v, 1.0, 36500.0, true)? as i64,
        None => 36500,
    };
    let enable_short_term = match obj.get("enableShortTerm") {
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(invalid()),
        None => true,
    };
    let fsrs_version = match obj.get("fsrsVersion") {
        Some(Value::String(s)) if s == "FSRS-6" || s == "FSRS-7" => s.clone(),
        Some(_) => return Err(invalid()),
        None => "FSRS-6".to_owned(),
    };
    let fsrs_weights = match obj.get("fsrsWeights") {
        Some(v) => parse_weights(v)?,
        None => Vec::new(),
    };
    let learning_steps = match obj.get("learningSteps") {
        Some(v) => parse_steps(v)?,
        None => vec!["1m".to_owned(), "10m".to_owned()],
    };
    let relearning_steps = match obj.get("relearningSteps") {
        Some(v) => parse_steps(v)?,
        None => vec!["10m".to_owned()],
    };
    let easy_days = match obj.get("easyDays") {
        Some(Value::Array(items)) if items.len() == 7 => {
            let mut days = [1.0_f64; 7];
            for (i, item) in items.iter().enumerate() {
                days[i] = match number_value(item) {
                    Some(n) if n.is_finite() => n.clamp(0.0001, 1.0),
                    _ => 1.0,
                };
            }
            days
        }
        _ => [1.0_f64; 7],
    };
    let ignore_revlogs_before = match obj.get("ignoreRevlogsBefore") {
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if kn_domain::study_day::valid_study_date(trimmed) {
                trimmed.to_owned()
            } else {
                String::new()
            }
        }
        _ => String::new(),
    };
    let leech_threshold = match obj.get("leechThreshold") {
        Some(v) => range_number(v, 0.0, 1_000_000.0, true)? as i64,
        None => 8,
    };
    let leech_action = match obj.get("leechAction") {
        Some(Value::String(s)) if s == "suspend" || s == "tag" => s.clone(),
        Some(_) => return Err(invalid()),
        None => "suspend".to_owned(),
    };
    let prerequisite_review_days = match obj.get("prerequisiteReviewDays") {
        Some(v) => range_number(v, 1.0, 36500.0, true)? as i64,
        None => 4,
    };
    let daily = |key: &str| -> KnResult<Option<i64>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => Ok(Some(range_number(v, 0.0, 10000.0, true)? as i64)),
        }
    };
    Ok(Profile {
        desired_retention,
        maximum_interval,
        enable_short_term,
        fsrs_version,
        fsrs_weights,
        learning_steps,
        relearning_steps,
        easy_days,
        ignore_revlogs_before,
        leech_threshold,
        leech_action,
        prerequisite_review_days,
        new_per_day: daily("newPerDay")?,
        review_per_day: daily("reviewPerDay")?,
        reading_per_day: daily("readingPerDay")?,
        prerequisite_reading_days: None,
    })
}

/// 对齐 `normalizeReviewOverrides(input, legacy)`：仅保留出现的键，非法输入报错。
pub(super) fn normalize_overrides(input: &Value, legacy: bool) -> KnResult<Option<ProfilePatch>> {
    if input.is_null() {
        return Ok(None);
    }
    let Some(obj) = input.as_object() else {
        return Err(invalid());
    };
    let mut chosen = Map::new();
    for key in REVIEW_KEYS {
        if key == "readingPerDay" && !legacy {
            continue;
        }
        if let Some(v) = obj.get(key) {
            chosen.insert(key.to_owned(), v.clone());
        }
    }
    let valid = normalize_profile_fields(&chosen)?;
    let mut patch = ProfilePatch::default();
    if legacy {
        if let Some(n) = obj.get("prerequisiteReadingDays").and_then(safe_int) {
            if (1..=36500).contains(&n) {
                patch.prerequisite_reading_days = Some(n);
            }
        }
    }
    if chosen.contains_key("desiredRetention") {
        patch.desired_retention = Some(valid.desired_retention);
    }
    if chosen.contains_key("maximumInterval") {
        patch.maximum_interval = Some(valid.maximum_interval);
    }
    if chosen.contains_key("enableShortTerm") {
        patch.enable_short_term = Some(valid.enable_short_term);
    }
    if chosen.contains_key("fsrsVersion") {
        patch.fsrs_version = Some(valid.fsrs_version);
    }
    if chosen.contains_key("fsrsWeights") {
        patch.fsrs_weights = Some(valid.fsrs_weights);
    }
    if chosen.contains_key("learningSteps") {
        patch.learning_steps = Some(valid.learning_steps);
    }
    if chosen.contains_key("relearningSteps") {
        patch.relearning_steps = Some(valid.relearning_steps);
    }
    if chosen.contains_key("easyDays") {
        patch.easy_days = Some(valid.easy_days);
    }
    if chosen.contains_key("ignoreRevlogsBefore") {
        patch.ignore_revlogs_before = Some(valid.ignore_revlogs_before);
    }
    if chosen.contains_key("leechThreshold") {
        patch.leech_threshold = Some(valid.leech_threshold);
    }
    if chosen.contains_key("leechAction") {
        patch.leech_action = Some(valid.leech_action);
    }
    if chosen.contains_key("prerequisiteReviewDays") {
        patch.prerequisite_review_days = Some(valid.prerequisite_review_days);
    }
    if chosen.contains_key("newPerDay") {
        patch.new_per_day = Some(valid.new_per_day);
    }
    if chosen.contains_key("reviewPerDay") {
        patch.review_per_day = Some(valid.review_per_day);
    }
    if chosen.contains_key("readingPerDay") {
        patch.reading_per_day = Some(valid.reading_per_day);
    }
    Ok(Some(patch))
}
