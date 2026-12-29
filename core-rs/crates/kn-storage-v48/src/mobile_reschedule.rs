//! 挂载库重排。预览只使用当前连接的临时表，确认在同一个写事务内保存参数及排程。
#[path = "mobile_reschedule_balance.rs"]
mod balance;
#[path = "mobile_reschedule_history.rs"]
mod history;
#[path = "mobile_reschedule_summary.rs"]
mod summary;
#[cfg(test)]
#[path = "mobile_reschedule_tests.rs"]
mod tests;
#[path = "mobile_reschedule_write.rs"]
mod write;

use crate::connection::{format_iso_utc, map_sql_err};
use balance::Candidate;
use kn_domain::study_day::{
    day_start_ms, next_day_start_ms, offset_study_day_start, parse_timestamp_ms,
    study_day_interval, TzSpec,
};
use kn_kernel::{KnError, KnResult, FSRS6_DEFAULT_WEIGHTS};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use summary::Summary;

fn invalid() -> KnError {
    KnError::InvalidInput("重排参数无效或预览已失效，请重新预览。".into())
}
fn revision(db: &Connection) -> KnResult<String> {
    let rev: String = db
        .query_row(
            "SELECT revision FROM archive_revision WHERE id=1",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    let version = |sql: &str| {
        db.query_row(sql, [], |r| r.get::<_, i64>(0))
            .map_err(map_sql_err)
    };
    Ok(format!(
        "{rev}:{}:{}",
        version("PRAGMA main.data_version")?,
        version("PRAGMA hist.data_version")?
    ))
}
const TEMP:&str="CREATE TEMP TABLE IF NOT EXISTS kn_plan(token TEXT PRIMARY KEY,revision TEXT,day INTEGER,hour INTEGER,tz TEXT,patch TEXT);
CREATE TEMP TABLE IF NOT EXISTS kn_changes(id TEXT PRIMARY KEY,deck TEXT,due INTEGER,state TEXT);";
const CLEAR: &str = "DELETE FROM temp.kn_plan; DELETE FROM temp.kn_changes;";
const PAGE:&str="SELECT k.node_id,r.review_deck_id,r.state,r.due_at,r.eligible,r.algorithm_version,EXISTS(SELECT 1 FROM reading_state WHERE node_id=k.node_id)
 FROM review_cards k CROSS JOIN review_cards r ON r.node_id=k.node_id CROSS JOIN nodes n ON n.id=k.node_id
 WHERE k.node_id>?1 AND n.kind='cloze' AND n.deleted_at IS NULL AND r.enabled=1 AND r.stage=2
 ORDER BY k.node_id LIMIT 128";
struct Plan<'a> {
    a: &'a Value,
    now: i64,
    hour: u32,
    tz: Option<TzSpec>,
    summary: Summary,
    scope: Option<HashSet<String>>,
    presets: HashMap<String, String>,
}
impl<'a> Plan<'a> {
    fn new(a: &'a Value, now: i64, tz: Option<TzSpec>) -> KnResult<Self> {
        let hour = a["hour"].as_u64().filter(|h| *h < 24).ok_or_else(invalid)? as u32;
        let scope: Option<Vec<String>> =
            serde_json::from_value(a["scope"].clone()).map_err(|_| invalid())?;
        let summary = Summary::new(
            day_start_ms(now, hour, tz.as_ref())?,
            next_day_start_ms(now, hour, tz.as_ref())?,
            scope.as_deref().unwrap_or_default(),
        );
        let mut presets = HashMap::new();
        for (id, p) in a["profiles"].as_object().ok_or_else(invalid)? {
            let key = json!([
                p["desiredRetention"],
                p["maximumInterval"],
                p["enableShortTerm"],
                p["fsrsVersion"],
                p["fsrsWeights"],
                p["learningSteps"],
                p["relearningSteps"]
            ]);
            presets.insert(id.clone(), key.to_string());
        }
        Ok(Self {
            a,
            now,
            hour,
            tz,
            summary,
            scope: scope.map(|v| v.into_iter().collect()),
            presets,
        })
    }
    fn candidate(
        &self,
        id: &str,
        state: &Value,
        deck: &str,
        before: i64,
        eligible: bool,
    ) -> Option<Candidate> {
        let p = &self.a["profiles"][deck];
        let weights = p["fsrsWeights"].as_array()?;
        let decay = match weights.len() {
            0 => FSRS6_DEFAULT_WEIGHTS[20],
            21 => weights[20].as_f64()? as f32,
            _ => return None,
        };
        let interval = f64::from(
            kn_fsrs6::next_interval(
                state["stability"].as_f64()? as f32,
                p["desiredRetention"].as_f64()? as f32,
                decay,
            )
            .ok()?,
        );
        if !interval.is_finite() || interval <= 0.0 || interval > 2_000_000.0 {
            return None;
        }
        Some(Candidate {
            id: id.into(),
            deck: deck.into(),
            preset: self.presets.get(deck)?.clone(),
            before,
            eligible,
            base: parse_timestamp_ms(&state["lastReviewAt"])?,
            reps: state["reps"].as_i64()?,
            interval,
            maximum: p["maximumInterval"].as_i64()?.clamp(1, 36500),
            easy_days: serde_json::from_value(p["easyDays"].clone()).ok()?,
        })
    }
    fn stage(
        &mut self,
        db: &Connection,
        c: &Candidate,
        mut state: Value,
        balanced: Option<i64>,
    ) -> KnResult<()> {
        let tz = self.tz.as_ref();
        let algorithm = kn_domain::study_interval::round_algorithm_days(
            c.interval,
            1,
            balanced.map(|_| c.maximum),
            false,
        );
        let days = balanced.unwrap_or_else(|| {
            if self.a["reviewFuzz"] == true && c.interval <= c.maximum as f64 {
                kn_domain::load_balance::default_review_interval_days(
                    &c.id, c.interval, 1, c.maximum, c.reps, true,
                )
            } else {
                algorithm
            }
        });
        let due = offset_study_day_start(c.base, self.hour, days, tz)?;
        self.summary
            .planned(&c.deck, day_start_ms(c.before, self.hour, tz)?, due);
        let algorithm_due = offset_study_day_start(c.base, self.hour, algorithm, tz)?;
        let interval = study_day_interval(c.base, due, self.hour, tz)?;
        let iso = format_iso_utc(algorithm_due);
        if due == c.before
            && parse_timestamp_ms(&state["dueAt"]) == Some(due)
            && state["finalIntervalDays"] == interval
            && state["algorithmIntervalDays"].as_f64() == Some(c.interval)
            && state["algorithmRoundedDays"] == algorithm
            && state["algorithmDueAt"] == iso
        {
            return Ok(());
        }
        state["dueAt"] = json!(format_iso_utc(due));
        state["finalIntervalDays"] = json!(interval);
        state["algorithmIntervalDays"] = json!(c.interval);
        state["algorithmRoundedDays"] = json!(algorithm);
        state["algorithmDueAt"] = json!(iso);
        db.prepare_cached("INSERT INTO temp.kn_changes VALUES(?,?,?,?)")
            .map_err(map_sql_err)?
            .execute(params![c.id, c.deck, due, state.to_string()])
            .map_err(map_sql_err)?;
        Ok(())
    }
    fn calculate(&mut self, db: &Connection) -> KnResult<()> {
        let mut cursor = String::new();
        let mut pending = Vec::new();
        let mut stmt = db.prepare_cached(PAGE).map_err(map_sql_err)?;
        loop {
            let mut query = stmt.query([&cursor]).map_err(map_sql_err)?;
            let mut cards = Vec::new();
            let mut metadata = Vec::new();
            let mut count = 0;
            while let Some(row) = query.next().map_err(map_sql_err)? {
                count += 1;
                cursor = row.get(0).map_err(map_sql_err)?;
                let deck: String = row.get(1).map_err(map_sql_err)?;
                if self.scope.as_ref().is_some_and(|s| !s.contains(&deck)) {
                    continue;
                }
                let state: Value =
                    serde_json::from_str(&row.get::<_, String>(2).map_err(map_sql_err)?)
                        .unwrap_or(Value::Null);
                let before: Option<i64> = row.get(3).map_err(map_sql_err)?;
                let algorithm: String = row.get(5).map_err(map_sql_err)?;
                if algorithm != "ts-fsrs/6.0.0:FSRS-6"
                    || self.a["profiles"][&deck]["fsrsVersion"] != "FSRS-6"
                    || parse_timestamp_ms(&state["lastReviewAt"]).is_none()
                    || parse_timestamp_ms(&state["dueAt"]).is_none()
                    || !state["stability"].as_f64().is_some_and(|s| s > 0.0)
                    || before.is_none()
                    || !row.get::<_, bool>(6).map_err(map_sql_err)?
                {
                    self.summary.skipped(&deck, "invalid-state");
                    continue;
                }
                cards.push((cursor.clone(), state));
                metadata.push((
                    deck,
                    before.unwrap_or_default(),
                    row.get::<_, bool>(4).map_err(map_sql_err)?,
                ));
            }
            drop(query);
            let verified = history::verified(db, &cards)?;
            for ((id, state), (deck, before, eligible)) in cards.into_iter().zip(metadata) {
                if !verified.contains(&id) {
                    self.summary.skipped(&deck, "history-gap");
                    continue;
                }
                let Some(c) = self.candidate(&id, &state, &deck, before, eligible) else {
                    self.summary.skipped(&deck, "invalid-interval");
                    continue;
                };
                if self.a["loadBalance"] == true {
                    pending.push(c)
                } else {
                    self.stage(db, &c, state, None)?
                }
            }
            if count < 128 {
                break;
            }
        }
        if !pending.is_empty() {
            let days = balance::plan(
                db,
                &pending,
                &self.presets,
                self.now,
                self.hour,
                self.tz.as_ref(),
            )?;
            let mut get = db
                .prepare_cached("SELECT state FROM review_cards WHERE node_id=?")
                .map_err(map_sql_err)?;
            for c in pending {
                let raw: String = get.query_row([&c.id], |r| r.get(0)).map_err(map_sql_err)?;
                self.stage(
                    db,
                    &c,
                    serde_json::from_str(&raw).map_err(|_| invalid())?,
                    Some(*days.get(&c.id).ok_or_else(invalid)?),
                )?;
            }
        }
        Ok(())
    }
}

fn confirm(db: &Connection, token: &str, now: i64, tz: Option<&TzSpec>) -> KnResult<Value> {
    let (rev, day, hour, zone, patch): (String, i64, u32, String, String) = db
        .query_row(
            "SELECT revision,day,hour,tz,patch FROM temp.kn_plan WHERE token=?",
            [token],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(map_sql_err)?
        .ok_or_else(invalid)?;
    if serde_json::from_str::<Option<TzSpec>>(&zone)
        .map_err(|_| invalid())?
        .as_ref()
        != tz
        || revision(db)? != rev
        || day_start_ms(now, hour, tz)? != day
    {
        return Err(invalid());
    }
    let mut settings: Value = serde_json::from_str(&patch).map_err(|_| invalid())?;
    settings["now"] = json!(now);
    crate::mobile_settings::apply_profiles(db, &settings)?;
    let mut count = 0;
    {
        let mut stmt = db
            .prepare("SELECT id,deck,due,state FROM temp.kn_changes ORDER BY rowid")
            .map_err(map_sql_err)?;
        let mut rows = stmt.query([]).map_err(map_sql_err)?;
        while let Some(row) = rows.next().map_err(map_sql_err)? {
            let state: String = row.get(3).map_err(map_sql_err)?;
            let id: String = row.get(0).map_err(map_sql_err)?;
            write::apply(
                db,
                &id,
                &row.get::<_, String>(1).map_err(map_sql_err)?,
                row.get(2).map_err(map_sql_err)?,
                &serde_json::from_str(&state).map_err(|_| invalid())?,
                now,
            )?;
            count += 1;
        }
    }
    db.execute_batch(CLEAR).map_err(map_sql_err)?;
    Ok(json!({"rescheduled":count}))
}

pub(super) fn run(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let action = a["action"].as_str().ok_or_else(invalid)?;
    let tx = db
        .transaction_with_behavior(if action == "confirm" {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })
        .map_err(map_sql_err)?;
    tx.execute_batch(TEMP).map_err(map_sql_err)?;
    let now = a["now"].as_i64().filter(|v| *v > 0).ok_or_else(invalid)?;
    let tz: Option<TzSpec> = serde_json::from_value(a["tz"].clone()).map_err(|_| invalid())?;
    let outcome = match action {
        "preview" => {
            if !a["patch"].is_object() {
                return Err(invalid());
            }
            let mut plan = Plan::new(a, now, tz)?;
            let token = uuid::Uuid::new_v4().to_string();
            tx.execute_batch(CLEAR).map_err(map_sql_err)?;
            let day = day_start_ms(now, plan.hour, plan.tz.as_ref())?;
            tx.execute(
                "INSERT INTO temp.kn_plan VALUES(?,?,?,?,?,?)",
                params![
                    token,
                    revision(&tx)?,
                    day,
                    plan.hour,
                    a["tz"].to_string(),
                    a["patch"].to_string()
                ],
            )
            .map_err(map_sql_err)?;
            plan.calculate(&tx)?;
            json!({"token":token,"summary":plan.summary.finish()})
        }
        "confirm" => confirm(
            &tx,
            a["token"].as_str().ok_or_else(invalid)?,
            now,
            tz.as_ref(),
        )?,
        "cancel" => {
            if tx
                .execute(
                    "DELETE FROM temp.kn_plan WHERE token=?",
                    [a["token"].as_str().ok_or_else(invalid)?],
                )
                .map_err(map_sql_err)?
                != 0
            {
                tx.execute_batch(CLEAR).map_err(map_sql_err)?;
            }
            json!({"ok":true})
        }
        _ => return Err(invalid()),
    };
    tx.commit().map_err(map_sql_err)?;
    Ok(outcome)
}
