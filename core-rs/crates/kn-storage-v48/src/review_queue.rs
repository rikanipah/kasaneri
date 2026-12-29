//! 复习候选。按当前学习日计算祖先额度和先修锁，最后只返回队头。
use crate::connection::map_sql_err;
use kn_domain::{
    prerequisites::*,
    quota::*,
    study_day::{day_start_ms, next_day_start_ms, parse_timestamp_ms, study_day_interval, TzSpec},
};
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) struct Context<'a> {
    pub now: i64,
    pub end: i64,
    start: i64,
    hour: u32,
    tz: Option<TzSpec>,
    pub settings: &'a Value,
    profiles: &'a Value,
    pub edges: Vec<PrereqEdge>,
    pub blocked: HashSet<String>,
}
impl<'a> Context<'a> {
    pub fn new(db: &Connection, a: &'a Value) -> KnResult<Self> {
        let now = a["now"]
            .as_i64()
            .ok_or_else(|| KnError::InvalidInput("缺少评分时间".into()))?;
        let settings = &a["settings"];
        let hour = settings["dayStartHour"].as_u64().unwrap_or(4).min(23) as u32;
        let tz = a["tz"].as_str().map(|v| TzSpec::Iana(v.into()));
        let start = day_start_ms(now, hour, tz.as_ref())?;
        let end = next_day_start_ms(now, hour, tz.as_ref())?;
        let profiles = &a["profiles"];
        // 先只读先修边小表，再按需校验节点，避免 SQLite 从大节点表反向扫描空边表。
        let raw_edges: Vec<(String, String)> = db
            .prepare_cached(
                "SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'",
            )
            .map_err(map_sql_err)?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(map_sql_err)?
            .collect::<Result<_, _>>()
            .map_err(map_sql_err)?;
        let mut edges = Vec::with_capacity(raw_edges.len());
        if !raw_edges.is_empty() {
            let mut kinds = db
                .prepare_cached("SELECT kind FROM nodes WHERE id=?1 AND deleted_at IS NULL")
                .map_err(map_sql_err)?;
            for (a, b) in raw_edges {
                let ka: Option<String> = kinds
                    .query_row([&a], |r| r.get(0))
                    .optional()
                    .map_err(map_sql_err)?;
                let kb: Option<String> = kinds
                    .query_row([&b], |r| r.get(0))
                    .optional()
                    .map_err(map_sql_err)?;
                if ka.as_deref() == Some("cloze") && kb.as_deref() == Some("cloze") {
                    edges.push(PrereqEdge {
                        prerequisite_id: a,
                        dependent_id: b,
                    });
                }
            }
        }
        let mut cards = Vec::new();
        if !edges.is_empty() {
            let mut stmt=db.prepare_cached("SELECT node_id,enabled,stage,coalesce(due_at,0),buried_until,state,review_deck_id,
 EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=r.node_id AND tag='hold')
 FROM review_cards r WHERE node_id IN (SELECT prerequisite_id FROM card_dependency_overrides WHERE mode='require')").map_err(map_sql_err)?;
            let iter = stmt
                .query_map([], |r| {
                    let v: Value =
                        serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default();
                    let deck: String = r.get(6)?;
                    Ok(MasteryCardInput {
                        id: r.get(0)?,
                        kind: "cloze".into(),
                        review_enabled: r.get(1)?,
                        stage: r.get(2)?,
                        due_at: r.get(3)?,
                        buried_until: r.get(4)?,
                        hold: r.get(7)?,
                        has_state: v.is_object(),
                        last_review_at: v.get("lastReviewAt").cloned(),
                        final_interval_days: v["finalIntervalDays"].as_f64(),
                        scheduled_days: v["scheduledDays"].as_f64(),
                        state_due_at: v.get("dueAt").cloned(),
                        review_days_threshold: profiles[deck]["prerequisiteReviewDays"]
                            .as_f64()
                            .unwrap_or(4.),
                    })
                })
                .map_err(map_sql_err)?;
            cards = iter.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)?;
        }
        let graph = ComputePrereqGraphInput {
            now_ms: now,
            day_start_hour: hour,
            tz: tz.clone(),
            edges,
            cards,
            present_ids: vec![],
        };
        let blocked = compute_prereq_graph(&graph)?
            .blocked_ids
            .into_iter()
            .collect();
        Ok(Self {
            now,
            start,
            end,
            hour,
            tz,
            settings,
            profiles,
            edges: graph.edges,
            blocked,
        })
    }
    fn path(&self, id: &str) -> Vec<String> {
        let mut path = vec![];
        let mut next = Some(id);
        while let Some(key) = next {
            if path.iter().any(|v| v == key) {
                break;
            }
            path.push(key.to_owned());
            next = self.profiles[key]["parentId"].as_str();
        }
        path.reverse();
        path
    }
    fn slots(&self, db: &Connection) -> KnResult<HashMap<String, DailySlotEntry>> {
        let s = self.settings;
        let mut decks = vec![];
        for (id, p) in self.profiles.as_object().into_iter().flatten() {
            decks.push(QuotaDeckNode {
                id: id.clone(),
                parent_id: p["parentId"].as_str().map(String::from),
                new_per_day: p["newPerDay"].as_i64(),
                review_per_day: p["reviewPerDay"].as_i64(),
                reading_per_day: None,
                has_reading_override: false,
            });
        }
        let mut stmt=db.prepare_cached("SELECT r.review_deck_id,sum(l.before_stage=0),
 sum(CASE WHEN l.before_stage=2 OR (l.before_stage IN(1,3) AND json_extract(l.before_state,'$.dayLearning')=1) THEN 1 ELSE 0 END)
 FROM hist.review_log l JOIN review_cards r ON r.node_id=l.node_id
 WHERE l.reviewed_at>=?1 AND l.reviewed_at<?2 AND l.undone_at IS NULL
 AND CASE WHEN json_valid(l.details) THEN coalesce(json_extract(l.details,'$.shortTermRepeat'),0)=0 ELSE 1 END GROUP BY r.review_deck_id").map_err(map_sql_err)?;
        let card_usage = stmt
            .query_map([self.start, self.end], |r| {
                Ok(QuotaCardUsage {
                    deck_id: r.get(0)?,
                    new_count: r.get(1)?,
                    review_count: r.get(2)?,
                })
            })
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?;
        let input = ComputeDailySlotsInput {
            decks,
            card_usage,
            reading_pushes: vec![],
            mode: "cards".into(),
            now_ms: self.now,
            day_start_hour: self.hour,
            tz: self.tz.clone(),
            today_extra_day: s["todayExtraDay"].as_i64().unwrap_or(0),
            today_extra_new: s["todayExtraNew"].as_i64().unwrap_or(0),
            today_extra_review: s["todayExtraReview"].as_i64().unwrap_or(0),
            ignore_review_limit: s["newCardsIgnoreReviewLimit"] == true,
            global_new_per_day: s["newPerDay"].as_i64(),
            global_review_per_day: s["reviewPerDay"].as_i64(),
            global_reading_per_day: None,
        };
        Ok(compute_daily_slots(&input)?
            .into_iter()
            .map(|s| (s.id.clone().unwrap_or_default(), s))
            .collect())
    }
}
struct Card {
    id: String,
    path: Vec<String>,
    due: i64,
    stage: i64,
    day: bool,
    pos: i64,
    created: String,
    ivl: f64,
    difficulty: f64,
    recall: f32,
    late: f64,
    random: f64,
    step: i64,
    reps: i64,
}
fn mix(a: Vec<String>, b: Vec<String>, mode: &Value) -> Vec<String> {
    if mode == "before" || mode == "newFirst" {
        return b.into_iter().chain(a).collect();
    }
    if mode == "after" || mode == "reviewFirst" {
        return a.into_iter().chain(b).collect();
    }
    let (n, m) = (a.len() + 1, b.len() + 1);
    let mut out = Vec::with_capacity(n + m - 2);
    let mut bs = b.into_iter();
    let mut j = 1;
    for (i, v) in a.into_iter().enumerate() {
        while j < m && j * n < (i + 1) * m {
            out.extend(bs.next());
            j += 1;
        }
        out.push(v);
    }
    out.extend(bs);
    out
}
fn sorted(cards: &[Card], spread: bool) -> Vec<String> {
    if !spread {
        return cards.iter().map(|c| c.id.clone()).collect();
    }
    let paths = cards.iter().map(|c| c.path.clone()).collect::<Vec<_>>();
    kn_domain::dispersion::disperse_by_ancestor_path(&paths)
        .into_iter()
        .map(|i| cards[i].id.clone())
        .collect()
}

pub(super) fn queue(db: &Connection, a: &Value) -> KnResult<Value> {
    let ctx = Context::new(db, a)?;
    let s = ctx.settings;
    let mut slots = ctx.slots(db)?;
    let scope = a["deckId"].as_str().filter(|id| !id.is_empty());
    let ahead = (ctx.now + s["learnAheadMinutes"].as_i64().unwrap_or(20).clamp(0, 1440) * 60000)
        .min(ctx.end - 1);
    let mut stmt=db.prepare_cached("SELECT r.node_id,r.review_deck_id,coalesce(r.due_at,0),r.stage,r.day_learning,n.position,n.created_at,r.state,r.learning_step,r.reps
 FROM review_cards r JOIN nodes n ON n.id=r.node_id
 WHERE r.enabled=1 AND r.eligible=1 AND r.buried_until<=?1 AND n.deleted_at IS NULL AND n.kind='cloze'
 AND (r.stage=0 OR r.due_at<?2) AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold')").map_err(map_sql_err)?;
    let mut cursor = stmt.query([ctx.now, ctx.end]).map_err(map_sql_err)?;
    let (mut fresh, mut rev, mut urgent, mut inter, mut early) =
        (vec![], vec![], vec![], vec![], vec![]);
    while let Some(row) = cursor.next().map_err(map_sql_err)? {
        let id: String = row.get(0).map_err(map_sql_err)?;
        if ctx.blocked.contains(&id) {
            continue;
        }
        let deck: String = row.get(1).map_err(map_sql_err)?;
        let path = ctx.path(&deck);
        if scope.is_some_and(|p| !path.iter().any(|v| v == p)) {
            continue;
        }
        let due: i64 = row.get(2).map_err(map_sql_err)?;
        let stage: i64 = row.get(3).map_err(map_sql_err)?;
        let day: bool = row.get(4).map_err(map_sql_err)?;
        if matches!(stage, 1 | 3) && !day && due > ahead {
            continue;
        }
        let state: Value = serde_json::from_str(&row.get::<_, String>(7).map_err(map_sql_err)?)
            .unwrap_or_default();
        let ivl = state["algorithmIntervalDays"]
            .as_f64()
            .or_else(|| state["scheduledDays"].as_f64())
            .unwrap_or(1.)
            .max(1.);
        let order = s["reviewOrder"].as_str().unwrap_or("");
        let need_recall = !matches!(
            order,
            "relative"
                | "intervals"
                | "intervalsDesc"
                | "ease"
                | "easeDesc"
                | "added"
                | "addedDesc"
                | "due"
                | "dueThenDeck"
                | "deckThenDue"
                | "random"
        );
        let recall = if need_recall && stage != 0 {
            let last = parse_timestamp_ms(&state["lastReviewAt"]).unwrap_or(due);
            let elapsed = study_day_interval(last, ctx.now, ctx.hour, ctx.tz.as_ref())?.max(0);
            let w = ctx.profiles[deck]["w20"]
                .as_f64()
                .map(|v| v as f32)
                .unwrap_or(kn_kernel::FSRS6_DEFAULT_WEIGHTS[20]);
            kn_fsrs6::forgetting_curve(
                state["stability"].as_f64().unwrap_or(1.) as f32,
                elapsed as f32,
                w,
            )
        } else if stage == 0 {
            1.
        } else {
            0.
        };
        let late = if order == "relative" {
            study_day_interval(
                state["algorithmDueAt"].as_i64().unwrap_or(due),
                ctx.now,
                ctx.hour,
                ctx.tz.as_ref(),
            )? as f64
                / ivl
        } else {
            0.
        };
        let random = kn_fsrs6::stable_random(&format!("{}:{id}", ctx.start));
        let c = Card {
            id,
            path,
            due,
            stage,
            day,
            random,
            recall,
            ivl,
            late,
            difficulty: state["difficulty"].as_f64().unwrap_or(0.),
            pos: row.get(5).map_err(map_sql_err)?,
            created: row.get(6).map_err(map_sql_err)?,
            step: row.get(8).map_err(map_sql_err)?,
            reps: row.get(9).map_err(map_sql_err)?,
        };
        match stage {
            0 => fresh.push(c),
            2 => rev.push(c),
            _ if day => inter.push(c),
            _ if due <= ctx.now => urgent.push(c),
            _ => early.push(c),
        }
    }
    let learn = |x: &Card, y: &Card| {
        (x.reps == 0, x.due, x.step, &x.id).cmp(&(y.reps == 0, y.due, y.step, &y.id))
    };
    urgent.sort_by(learn);
    early.sort_by(learn);
    inter.sort_by(learn);
    let random = |x: &Card, y: &Card| x.random.total_cmp(&y.random);
    fresh.sort_by(|x, y| {
        match s["newCardGatherOrder"].as_str() {
            Some("deck") => x.path.cmp(&y.path).then(x.pos.cmp(&y.pos)),
            Some("deckThenRandom") => x.path.cmp(&y.path).then(random(x, y)),
            Some("lowest") => x.created.cmp(&y.created),
            Some("highest") => y.created.cmp(&x.created),
            Some("random") => random(x, y),
            _ if s["newOrder"] == "random" => random(x, y),
            _ => x.pos.cmp(&y.pos),
        }
        .then(x.id.cmp(&y.id))
    });
    rev.sort_by(|x, y| {
        match s["reviewOrder"].as_str() {
            Some("due") => x.due.cmp(&y.due),
            Some("dueThenDeck") => x.due.cmp(&y.due).then(x.path.cmp(&y.path)),
            Some("deckThenDue") => x.path.cmp(&y.path).then(x.due.cmp(&y.due)),
            Some("intervals") => x.ivl.total_cmp(&y.ivl),
            Some("intervalsDesc") => y.ivl.total_cmp(&x.ivl),
            Some("ease") => y.difficulty.total_cmp(&x.difficulty),
            Some("easeDesc") => x.difficulty.total_cmp(&y.difficulty),
            Some("added") => x.created.cmp(&y.created),
            Some("addedDesc") => y.created.cmp(&x.created),
            Some("relative") => y.late.total_cmp(&x.late),
            Some("random") => random(x, y),
            Some("retrievabilityDesc") => y.recall.total_cmp(&x.recall),
            _ => x.recall.total_cmp(&y.recall),
        }
        .then(random(x, y))
        .then(x.id.cmp(&y.id))
    });
    let spread = s["directoryDispersion"] != false;
    let group = mix(
        sorted(&rev, spread),
        sorted(&inter, false),
        &s["interdayLearningMix"],
    );
    let mut ids = sorted(&urgent, false);
    ids.extend(mix(group, sorted(&fresh, spread), &s["newReviewOrder"]));
    let by_id: HashMap<_, _> = fresh
        .iter()
        .chain(&rev)
        .chain(&urgent)
        .chain(&inter)
        .map(|c| (c.id.as_str(), c))
        .collect();
    let mut counts = [0; 3];
    let mut selected = Vec::new();
    for id in prioritize_prerequisites(&ids, &ctx.edges) {
        let card = by_id[id.as_str()];
        let new = card.stage == 0;
        if new || card.stage == 2 || card.day {
            let review = !new || s["newCardsIgnoreReviewLimit"] != true;
            let chain = || {
                card.path
                    .iter()
                    .map(String::as_str)
                    .chain(std::iter::once(""))
            };
            if chain().filter_map(|k| slots.get(k)).any(|slot| {
                new && slot.new_remaining == Some(0) || review && slot.review_remaining == Some(0)
            }) {
                continue;
            }
            for slot_id in chain() {
                if let Some(slot) = slots.get_mut(slot_id) {
                    if new {
                        if let Some(n) = &mut slot.new_remaining {
                            *n -= 1;
                        }
                    }
                    if review {
                        if let Some(n) = &mut slot.review_remaining {
                            *n -= 1;
                        }
                    }
                }
            }
        }
        counts[match card.stage {
            0 => 0,
            2 => 2,
            _ => 1,
        }] += 1;
        selected.push(id);
    }
    let due = selected.len();
    if due == 0 {
        selected = sorted(&early, false);
        counts[1] += selected.len();
    }
    let items = selected
        .into_iter()
        .take(2)
        .map(|id| json!({"id":id}))
        .collect::<Vec<_>>();
    Ok(
        json!({"items":items,"dueNowCount":due,"counts":{"new":counts[0],"learning":counts[1],"review":counts[2]}}),
    )
}
