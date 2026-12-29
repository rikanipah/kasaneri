//! mobileStats 卡片快照：复习卡片分布、未来到期、间隔/稳定期/难度/可提取性与新增日，仅用真实 FSRS-6 状态。
use super::*;
use kn_domain::study_day::{
    scheduled_interval_days_batch, study_day_buckets_batch, ScheduledIntervalBatchItem,
    ScheduledIntervalState, StudyDayBucketInfo,
};
use kn_fsrs6::forgetting_curve;
use kn_kernel::FSRS6_DEFAULT_WEIGHTS;
use rusqlite::OptionalExtension;
use std::collections::{BTreeMap, HashMap, HashSet};

const MEDIAN_LIMIT: usize = 200_000;
const FSRS6: &str = "ts-fsrs/6.0.0:FSRS-6";
const CARD_SQL: &str = "SELECT unixepoch(n.created_at)*1000,coalesce(r.enabled,0),coalesce(r.stage,0),r.due_at,coalesce(r.buried_until,0),coalesce(r.day_learning,0),coalesce(r.scheduled_days,0),r.stability,r.difficulty,r.last_review_at,r.review_deck_id,r.algorithm_version,\
CASE WHEN r.last_review_at IS NOT NULL AND r.stability>0 AND instr(r.state,'stabilityFast')>0 AND json_valid(r.state) THEN CASE WHEN json_type(r.state,'$.stabilityFast') IN ('integer','real') THEN json_extract(r.state,'$.stabilityFast') END END,\
CASE WHEN r.stage>0 AND r.scheduled_days=0 AND instr(r.state,'finalIntervalDays')>0 AND json_valid(r.state) THEN json_extract(r.state,'$.finalIntervalDays') END,\
CASE WHEN r.stage>0 AND r.due_at IS NULL AND instr(r.state,'dueAt')>0 AND json_valid(r.state) THEN json_extract(r.state,'$.dueAt') END \
FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state t ON t.node_id=n.id \
LEFT JOIN system_cards s ON s.node_id=n.id WHERE n.deleted_at IS NULL AND n.kind='cloze' AND {pred}";

#[derive(Clone, Copy, Default)]
struct CountSet {
    new_cards: i64,
    learn: i64,
    relearn: i64,
    young: i64,
    mature: i64,
    suspended: i64,
    buried: i64,
    total: i64,
}

fn inc_stage(set: &mut CountSet, stage: i64, interval: f64) {
    match stage {
        0 => set.new_cards += 1,
        1 => set.learn += 1,
        3 => set.relearn += 1,
        _ if interval < 21.0 => set.young += 1,
        _ => set.mature += 1,
    }
}

fn count_json(s: &CountSet) -> Value {
    json!({
        "newCards": s.new_cards, "learn": s.learn, "relearn": s.relearn, "young": s.young,
        "mature": s.mature, "suspended": s.suspended, "buried": s.buried, "total": s.total
    })
}

/// 定长水塘抽样中位数：超过上限后不再增长内存，sampled 标明近似值。
struct Median {
    vals: Vec<f64>,
    seen: u64,
    rng: u64,
}

impl Median {
    fn new() -> Self {
        Self {
            vals: Vec::new(),
            seen: 0,
            rng: 0x9E37_79B9_7F4A_7C15,
        }
    }

    fn add(&mut self, v: f64) {
        if !v.is_finite() {
            return;
        }
        self.seen += 1;
        if self.vals.len() < MEDIAN_LIMIT {
            self.vals.push(v);
            return;
        }
        self.rng = self
            .rng
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let at = ((self.rng >> 33) as usize) % (self.seen as usize);
        if at < MEDIAN_LIMIT {
            self.vals[at] = v;
        }
    }

    fn median(&self) -> Option<f64> {
        if self.vals.is_empty() {
            return None;
        }
        let mut v = self.vals.clone();
        v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let mid = v.len() / 2;
        Some(if v.len().is_multiple_of(2) {
            (v[mid - 1] + v[mid]) / 2.0
        } else {
            v[mid]
        })
    }

    fn sampled(&self) -> bool {
        self.seen > self.vals.len() as u64
    }
}

fn pct_bin(pct: f64) -> i64 {
    let clamped = pct.clamp(0.0, 100.0);
    if clamped >= 100.0 {
        100
    } else {
        clamped.floor() as i64
    }
}

fn bins_json(bins: &BTreeMap<i64, i64>) -> Value {
    Value::Object(
        bins.iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect(),
    )
}

struct Row {
    created_ms: Option<i64>,
    enabled: bool,
    stage: i64,
    due_at: Option<i64>,
    buried_until: i64,
    day_learning: i64,
    scheduled_days: f64,
    stability: Option<f64>,
    difficulty: Option<f64>,
    last_review: Option<i64>,
    deck: Option<String>,
    algorithm: Option<String>,
    final_days: Option<f64>,
    state_due: Option<String>,
}

struct State {
    now: i64,
    inc: CountSet,
    exc: CountSet,
    future: BTreeMap<i64, i64>,
    backlog: bool,
    load: f64,
    interval_bins: BTreeMap<i64, i64>,
    intervals: Median,
    stability_bins: BTreeMap<i64, i64>,
    stabilities: Median,
    difficulty_bins: BTreeMap<i64, i64>,
    difficulties: Median,
    retr_bins: BTreeMap<i64, i64>,
    retr_sum: f64,
    retr_count: i64,
    retr_unavailable: i64,
    added: BTreeMap<i64, i64>,
}

fn dist_json(bins: &BTreeMap<i64, i64>, sink: &Median) -> Value {
    json!({
        "bins": bins_json(bins),
        "median": sink.median().map(num).unwrap_or(Value::Null),
        "sampled": sink.sampled(), "total": sink.seen
    })
}

impl State {
    fn to_json(&self) -> Value {
        let average =
            (self.retr_count > 0).then(|| num(self.retr_sum * 100.0 / self.retr_count as f64));
        let known = (self.retr_count > 0).then(|| json!((self.retr_sum + 0.5).floor() as i64));
        json!({
            "cardCounts": {"excludingInactive": count_json(&self.exc), "includingInactive": count_json(&self.inc)},
            "futureDue": {
                "days": bins_json(&self.future), "haveBacklog": self.backlog,
                "dailyLoad": self.load.round() as i64
            },
            "intervals": dist_json(&self.interval_bins, &self.intervals),
            "stability": dist_json(&self.stability_bins, &self.stabilities),
            "difficulty": dist_json(&self.difficulty_bins, &self.difficulties),
            "retrievability": {
                "unavailable": self.retr_unavailable, "bins": bins_json(&self.retr_bins),
                "average": average.unwrap_or(Value::Null), "estimatedKnown": known.unwrap_or(Value::Null),
                "total": self.retr_count
            },
            "addedDays": {"days": bins_json(&self.added), "total": self.exc.total}
        })
    }
}

/// 牌组有效 FSRS-6 权重仅取 w20：全局 → 根到叶逐级覆盖，空/无效权重回落默认。
struct Decks {
    parent: HashMap<String, String>,
    overrides: HashMap<String, Value>,
    global: f32,
    cache: HashMap<String, f32>,
}

impl Decks {
    fn load(db: &Connection) -> KnResult<Self> {
        let mut global = FSRS6_DEFAULT_WEIGHTS[20];
        let raw: Option<String> = db
            .query_row(
                "SELECT value FROM settings WHERE key='studySettings'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        let settings: Value = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| json!({}));
        if let Some(arr) = settings["fsrsWeights"].as_array() {
            let w: Vec<f64> = arr.iter().filter_map(Value::as_f64).collect();
            if w.len() == 21 && w.iter().all(|x| x.is_finite()) {
                global = w[20] as f32;
            }
        }
        let mut parent = HashMap::new();
        let mut stmt = db
            .prepare("SELECT id,parent_id FROM review_decks")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .map_err(map_sql_err)?;
        for row in rows {
            let (id, p) = row.map_err(map_sql_err)?;
            if let Some(p) = p {
                parent.insert(id, p);
            }
        }
        drop(stmt);
        let mut overrides = HashMap::new();
        let mut stmt = db
            .prepare("SELECT folder_id,overrides FROM deck_settings")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(map_sql_err)?;
        for row in rows {
            let (id, text) = row.map_err(map_sql_err)?;
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if v.is_object() {
                    overrides.insert(id, v);
                }
            }
        }
        Ok(Self {
            parent,
            overrides,
            global,
            cache: HashMap::new(),
        })
    }

    fn w20(&mut self, deck: &str) -> f32 {
        if let Some(&v) = self.cache.get(deck) {
            return v;
        }
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut cur = Some(deck.to_owned());
        while let Some(id) = cur {
            if !seen.insert(id.clone()) {
                break;
            }
            chain.push(id.clone());
            cur = self.parent.get(&id).cloned();
        }
        let (mut w20, mut version) = (self.global, "FSRS-6".to_owned());
        for id in chain.iter().rev() {
            let Some(ov) = self.overrides.get(id) else {
                continue;
            };
            if let Some(v) = ov["fsrsVersion"].as_str() {
                if v != version {
                    version = v.to_owned();
                    w20 = FSRS6_DEFAULT_WEIGHTS[20];
                }
            }
            if let Some(arr) = ov["fsrsWeights"].as_array() {
                let vals: Vec<f64> = arr.iter().filter_map(Value::as_f64).collect();
                w20 = if vals.len() == 21 && vals.iter().all(|x| x.is_finite()) {
                    vals[20] as f32
                } else {
                    FSRS6_DEFAULT_WEIGHTS[20]
                };
            }
        }
        self.cache.insert(deck.to_owned(), w20);
        w20
    }
}

pub(super) fn aggregate(
    db: &Connection,
    scope: &Scope,
    now: i64,
    hour: u32,
    today_start: i64,
    tz: Option<&TzSpec>,
) -> KnResult<Value> {
    let sql = CARD_SQL.replace("{pred}", &scope.predicate);
    let args = scope.args();
    let mut decks = Decks::load(db)?;
    let mut st = State {
        now,
        inc: CountSet::default(),
        exc: CountSet::default(),
        future: BTreeMap::new(),
        backlog: false,
        load: 0.0,
        interval_bins: BTreeMap::new(),
        intervals: Median::new(),
        stability_bins: BTreeMap::new(),
        stabilities: Median::new(),
        difficulty_bins: BTreeMap::new(),
        difficulties: Median::new(),
        retr_bins: BTreeMap::new(),
        retr_sum: 0.0,
        retr_count: 0,
        retr_unavailable: 0,
        added: BTreeMap::new(),
    };
    stream_chunks(
        db,
        &sql,
        &args,
        128,
        |r| {
            Ok(Row {
                created_ms: r.get(0)?,
                enabled: r.get::<_, i64>(1)? != 0,
                stage: r.get(2)?,
                due_at: r.get(3)?,
                buried_until: r.get(4)?,
                day_learning: r.get(5)?,
                scheduled_days: r.get(6)?,
                stability: r.get(7)?,
                difficulty: r.get(8)?,
                last_review: r.get(9)?,
                deck: r.get(10)?,
                algorithm: r.get(11)?,
                final_days: r.get(12)?,
                state_due: r.get(13)?,
            })
        },
        |chunk| consume(chunk, &mut st, &mut decks, hour, today_start, tz),
    )?;
    Ok(st.to_json())
}

fn consume(
    rows: &[Row],
    st: &mut State,
    decks: &mut Decks,
    hour: u32,
    today_start: i64,
    tz: Option<&TzSpec>,
) -> KnResult<()> {
    let items: Vec<ScheduledIntervalBatchItem> = rows
        .iter()
        .map(|r| ScheduledIntervalBatchItem {
            state: ScheduledIntervalState {
                final_interval_days: r.final_days,
                scheduled_days: Some(r.scheduled_days),
                state: Some(r.stage as i32),
                day_learning: Some(r.day_learning as i32),
                last_review_at: r.last_review.map(Value::from),
                due_at: r.state_due.clone().map(Value::String),
            },
            queue_due_at: r.due_at.unwrap_or(st.now),
        })
        .collect();
    let intervals = scheduled_interval_days_batch(&items, hour, tz)?;
    let mut buckets: Vec<i64> = Vec::with_capacity(rows.len() * 3);
    for r in rows {
        if r.stage != 0 && r.enabled {
            if let Some(d) = r.due_at {
                buckets.push(d.div_euclid(900_000));
            }
        }
        if let Some(l) = r.last_review {
            buckets.push(l.div_euclid(900_000));
        }
        if let Some(c) = r.created_ms {
            buckets.push(c.div_euclid(900_000));
        }
    }
    buckets.sort_unstable();
    buckets.dedup();
    let infos = study_day_buckets_batch(today_start, hour, &buckets, tz)?;
    let info_of = |bucket: i64| -> Option<&StudyDayBucketInfo> {
        buckets.binary_search(&bucket).ok().map(|i| &infos[i])
    };
    for (r, &raw_ivl) in rows.iter().zip(intervals.iter()) {
        let stage = r.stage;
        let enabled = r.enabled;
        let buried = enabled && r.buried_until > st.now;
        let interval = raw_ivl;
        let safe = if interval.is_finite() {
            interval.max(0.0)
        } else {
            0.0
        };
        let stability = r.stability.filter(|v| v.is_finite() && *v > 0.0);
        let difficulty = r.difficulty.filter(|v| v.is_finite() && *v > 0.0);
        st.exc.total += 1;
        st.inc.total += 1;
        inc_stage(&mut st.inc, stage, safe);
        if !enabled {
            st.exc.suspended += 1;
        } else if buried {
            st.exc.buried += 1;
        } else {
            inc_stage(&mut st.exc, stage, safe);
        }
        if stage != 0 && enabled {
            if let Some(due) = r.due_at {
                let off = info_of(due.div_euclid(900_000))
                    .map(|i| i.day_offset)
                    .unwrap_or(0);
                st.load += 1.0 / safe.round().max(1.0);
                if !(off <= 0 && buried) {
                    if off < 0 {
                        st.backlog = true;
                    }
                    *st.future.entry(off).or_insert(0) += 1;
                }
            }
        }
        if (stage == 2 || stage == 3) && interval.is_finite() {
            *st.interval_bins.entry(safe.round() as i64).or_insert(0) += 1;
            st.intervals.add(safe);
        }
        if let Some(v) = stability {
            *st.stability_bins.entry(v.round() as i64).or_insert(0) += 1;
            st.stabilities.add(v);
        }
        if let Some(v) = difficulty {
            let pct = ((v - 1.0) / 9.0 * 100.0).clamp(0.0, 100.0);
            *st.difficulty_bins.entry(pct_bin(pct)).or_insert(0) += 1;
            st.difficulties.add(pct);
        }
        if let (Some(last), Some(s)) = (r.last_review, stability) {
            let deck = r
                .deck
                .clone()
                .unwrap_or_else(|| "review-deck:default".to_owned());
            if r.algorithm.as_deref() != Some(FSRS6) {
                st.retr_unavailable += 1;
            } else {
                let elapsed = info_of(last.div_euclid(900_000))
                    .map(|i| (-i.day_offset).max(0))
                    .unwrap_or(0);
                let raw = forgetting_curve(s as f32, elapsed as f32, decks.w20(&deck)) as f64;
                let r_val = raw.clamp(0.0, 1.0);
                if r_val.is_finite() {
                    *st.retr_bins.entry(pct_bin(r_val * 100.0)).or_insert(0) += 1;
                    st.retr_sum += r_val;
                    st.retr_count += 1;
                }
            }
        }
        if let Some(c) = r.created_ms {
            let off = info_of(c.div_euclid(900_000))
                .map(|i| i.day_offset.min(0))
                .unwrap_or(0);
            *st.added.entry(off).or_insert(0) += 1;
        }
    }
    Ok(())
}
