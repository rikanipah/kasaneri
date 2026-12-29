//! 清除裁决事务内的 FSRS-6 评价重放（对齐桌面 `src/study/clear-replay.ts`）。
//! 仅按新增评价从新卡重算，绝不采用冲突端的前后快照；评价账本与最终卡态同事务落库。
use crate::connection::{format_iso_utc, map_sql_err};
use kn_domain::study_day::TzSpec;
use kn_domain::study_interval::js_round;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};
use std::collections::HashSet;

#[path = "mobile_clear_replay_grade.rs"]
mod grade;

fn invalid() -> KnError {
    KnError::InvalidInput("同步中的排程状态无效。".into())
}

#[path = "mobile_clear_replay_profile.rs"]
mod profile;
use profile::*;
#[path = "mobile_clear_replay_overrides.rs"]
mod overrides;
use overrides::*;
struct StudySettings {
    profile: Profile,
    day_start_hour: u32,
    review_fuzz: bool,
    load_balance: bool,
    learning_step_fuzz: bool,
}

fn parse_settings(stored: Option<&Value>) -> KnResult<StudySettings> {
    let empty = Map::new();
    let map = match stored {
        Some(Value::Object(m)) => m,
        _ => &empty,
    };
    let profile = normalize_profile_fields(map)?;
    let day_start_hour = match map.get("dayStartHour") {
        Some(v) => range_number(v, 0.0, 23.0, true)? as u32,
        None => 4,
    };
    let bool_of = |key: &str, default: bool| -> KnResult<bool> {
        match map.get(key) {
            Some(Value::Bool(b)) => Ok(*b),
            Some(_) => Err(invalid()),
            None => Ok(default),
        }
    };
    Ok(StudySettings {
        profile,
        day_start_hour,
        review_fuzz: bool_of("reviewFuzz", true)?,
        load_balance: bool_of("loadBalance", true)?,
        learning_step_fuzz: bool_of("learningStepFuzz", true)?,
    })
}

// 只读取当前牌组的继承链，避免每张待决卡加载全部文件夹与覆盖设置。
fn resolve_profile(db: &Connection, deck: &str, global: Profile) -> KnResult<Profile> {
    let mut stmt = db
        .prepare_cached(
            "SELECT d.parent_id,s.overrides FROM review_decks d
        LEFT JOIN deck_settings s ON s.folder_id=d.id WHERE d.id=? AND d.deleted_at IS NULL",
        )
        .map_err(map_sql_err)?;
    let mut seen = HashSet::new();
    let mut chain = Vec::new();
    let mut cursor = Some(deck.to_owned());
    while let Some(id) = cursor {
        if !seen.insert(id.clone()) {
            return Err(invalid());
        }
        let row = stmt
            .query_row([&id], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                ))
            })
            .optional()
            .map_err(map_sql_err)?;
        let Some((parent, raw)) = row else { break };
        if let Some(raw) = raw {
            let value: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
            if let Some(patch) = normalize_overrides(&value, false)? {
                chain.push(patch)
            }
        }
        if id.starts_with("review-deck:import-") {
            break;
        }
        cursor = parent;
    }
    Ok(chain
        .iter()
        .rev()
        .fold(global, |base, patch| apply_patch(&base, patch)))
}

/// JS `Number.prototype.toString` 在 `JSON.stringify` 中的数值格式。
pub(super) fn js_number(v: f64) -> String {
    if !v.is_finite() {
        return "null".to_owned();
    }
    if v == 0.0 {
        return "0".to_owned();
    }
    let raw = json_number_text(v);
    raw.strip_suffix(".0").unwrap_or(&raw).to_owned()
}
fn json_number_text(v: f64) -> String {
    let raw = Value::from(v).to_string();
    if (1e-6..1e21).contains(&v.abs()) && raw.contains('e') {
        return format!("{v}");
    }
    raw
}

pub(super) fn js_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

struct Fact {
    event_id: String,
    at: i64,
    rating: u8,
}

/// 重放清除裁决中的新增评价：校验事实 → 逐条按新卡重算并写评价账本 → 末条更新卡片排程。
pub(super) fn replay(db: &Connection, id: &str, facts: &[Value], tz: &str) -> KnResult<()> {
    if facts.is_empty() {
        return Ok(());
    }
    let mut parsed_facts: Vec<Fact> = Vec::with_capacity(facts.len());
    let mut seen: HashSet<String> = HashSet::new();
    let mut previous_at: i64 = 0;
    for fact in facts {
        if !fact.is_object() {
            return Err(invalid());
        }
        let event_id = fact
            .get("eventId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(invalid)?
            .to_owned();
        if !seen.insert(event_id.clone()) {
            return Err(invalid());
        }
        let at = fact.get("at").and_then(safe_int).ok_or_else(invalid)?;
        if at <= 0 || at > 253_402_207_200_000 || at < previous_at {
            return Err(invalid());
        }
        let rating = fact
            .get("rating")
            .and_then(safe_int)
            .filter(|r| (1..=4).contains(r))
            .ok_or_else(invalid)? as u8;
        previous_at = at;
        parsed_facts.push(Fact {
            event_id,
            at,
            rating,
        });
    }

    let kind: Option<String> = db
        .query_row(
            "SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if kind.as_deref() != Some("cloze") {
        return Err(invalid());
    }
    let card_row: Option<(String, String)> = db
        .query_row(
            "SELECT review_deck_id, state FROM review_cards WHERE node_id=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?
                        .unwrap_or_else(|| "review-deck:default".to_owned()),
                    r.get::<_, String>(1)?,
                ))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((deck_id, _card_state)) = card_row else {
        return Err(invalid());
    };

    let stored_raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='studySettings'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let stored: Option<Value> = stored_raw
        .as_deref()
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|_| invalid())?;
    let settings = parse_settings(stored.as_ref())?;

    let profile = resolve_profile(db, &deck_id, settings.profile)?;
    if profile.fsrs_version != "FSRS-6" {
        return Err(invalid());
    }

    let migrated = grade::migrate_weights(&profile.fsrs_weights)?;
    if migrated.len() != 21 {
        return Err(invalid());
    }
    let mut weights = [0.0_f32; 21];
    for (dst, src) in weights.iter_mut().zip(migrated.iter()) {
        *dst = *src as f32;
    }
    let trimmed_tz = tz.trim();
    let tz_spec = if trimmed_tz.is_empty() {
        None
    } else {
        Some(TzSpec::Iana(trimmed_tz.to_owned()))
    };
    let sched = grade::Scheduler {
        weights,
        desired_retention: profile.desired_retention,
        maximum_interval: profile.maximum_interval as f64,
        enable_short_term: profile.enable_short_term,
        learning_steps: if profile.enable_short_term {
            profile.learning_steps.clone()
        } else {
            Vec::new()
        },
        relearning_steps: if profile.enable_short_term {
            profile.relearning_steps.clone()
        } else {
            Vec::new()
        },
        day_start_hour: settings.day_start_hour,
        review_fuzz: settings.review_fuzz,
        load_balance: settings.load_balance,
        learning_step_fuzz: settings.learning_step_fuzz,
        tz: tz_spec,
        algorithm_version: format!("ts-fsrs/6.0.0:{}", profile.fsrs_version),
    };

    let first_due = format_iso_utc(parsed_facts[0].at);
    let mut state_json = format!(
        "{{\"stability\":0,\"difficulty\":0,\"state\":0,\"scheduleStatus\":\"new\",\"dueAt\":{},\"lastReviewAt\":null,\"cardId\":{},\"reps\":0,\"lapses\":0,\"scheduledDays\":0,\"learningStep\":0}}",
        js_string(&first_due),
        js_string(id)
    );
    let details_tail = format!(
        ",\"settings\":{},\"deckId\":{},\"clearReplay\":true}}",
        profile.to_json(),
        js_string(&deck_id)
    );
    let last_index = parsed_facts.len() - 1;
    let mut last_outcome: Option<grade::GradeResult> = None;
    for (index, fact) in parsed_facts.iter().enumerate() {
        let outcome = grade::calculate_single_grade(&sched, id, &state_json, fact.rating, fact.at)?;
        if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&outcome.due_at_ms) {
            return Err(invalid());
        }
        let details = format!("{{\"revlog\":{}{}", outcome.revlog, details_tail);
        let inserted = db
            .execute(
                "INSERT OR IGNORE INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,NULL)",
                params![
                    fact.event_id,
                    id,
                    fact.at,
                    i64::from(fact.rating),
                    sched.algorithm_version,
                    state_json,
                    outcome.serialized_state,
                    details
                ],
            )
            .map_err(map_sql_err)?;
        if inserted != 1 {
            return Err(invalid());
        }
        state_json = outcome.serialized_state.clone();
        if index == last_index {
            last_outcome = Some(outcome);
        }
    }
    let Some(outcome) = last_outcome else {
        return Err(invalid());
    };
    let updated = db
        .execute(
            "UPDATE review_cards SET state=?1,stage=?2,due_at=?3,day_learning=?4,learning_step=?5,algorithm_version=?6,revision=revision+1,updated_at=?7 WHERE node_id=?8",
            params![
                outcome.serialized_state,
                outcome.next_stage,
                outcome.due_at_ms,
                outcome.day_learning,
                outcome.learning_step,
                sched.algorithm_version,
                parsed_facts[last_index].at,
                id
            ],
        )
        .map_err(map_sql_err)?;
    if updated != 1 {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
#[path = "mobile_clear_replay_tests.rs"]
mod tests;
