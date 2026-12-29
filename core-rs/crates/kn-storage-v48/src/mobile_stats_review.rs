//! mobileStats 细颗粒复习历史：按 15 分钟桶流式折叠今日详情、复习趋势、真实保留率、逐小时与回答按钮。
use super::*;
use kn_domain::study_day::study_day_buckets_batch;
use std::collections::BTreeMap;

pub(super) struct Windows {
    pub today: i64,
    pub yesterday: i64,
    pub week: i64,
    pub month: i64,
    pub three_month: i64,
    pub year: i64,
    pub from_ms: i64,
}

#[derive(Default)]
struct TodayDetail {
    answer_count: i64,
    answer_millis: f64,
    missing: i64,
    filtered: i64,
    correct: i64,
    mature: i64,
    mature_correct: i64,
    learn: i64,
    review: i64,
    relearn: i64,
}

#[derive(Clone, Copy, Default)]
struct Btn {
    counts: [i64; 4],
    known: i64,
    dur: f64,
    missing: i64,
}

#[derive(Default)]
pub(super) struct ReviewAgg {
    pub unknown: i64,
    pub daily: BTreeMap<String, [i64; 2]>,
    pub rating_counts: [i64; 4],
    calendar: BTreeMap<String, i64>,
    today: TodayDetail,
    today_split: [i64; 2],
    counts: BTreeMap<i64, [i64; 5]>,
    times: BTreeMap<i64, ([f64; 5], i64)>,
    retention: [[i64; 4]; 6],
    hourly: [[[i64; 2]; 24]; 4],
    buttons: [[Btn; 4]; 4],
    hourly_counts: [i64; 24],
}

struct Fact {
    bucket: i64,
    first: bool,
    rating: i64,
    stage: i64,
    band: i64,
    cnt: i64,
    dur: f64,
    missing: i64,
}

// 与桌面 iterateReviewBuckets 同口径：区分原生评价、筛选复习、Anki 导入与缺失耗时。
const FACTS_SQL: &str = r#"WITH facts AS (
  SELECT CAST(l.reviewed_at/900000 AS INTEGER) AS bucket,(l.reviewed_at%900000<1000) AS first_second,l.rating,
    CASE
      WHEN instr(l.details,'"anki"')=0 THEN l.before_stage
      WHEN instr(l.details,',"type":1}}')>0 AND instr(l.details,'{"sourceKey":"')=1 THEN 2
      WHEN instr(l.details,',"type":0}}')>0 AND instr(l.details,'{"sourceKey":"')=1 THEN 1
      WHEN instr(l.details,',"type":2}}')>0 AND instr(l.details,'{"sourceKey":"')=1 THEN 3
      WHEN json_valid(l.details) THEN CASE CAST(json_extract(l.details,'$.anki.type') AS INTEGER)
        WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 3
        WHEN 3 THEN CASE WHEN COALESCE(CAST(json_extract(l.details,'$.anki.factor') AS REAL),-1)<>0 THEN 4 ELSE -1 END
        ELSE CASE WHEN json_extract(l.details,'$.anki.type') IS NULL THEN l.before_stage ELSE -1 END
      END
      ELSE l.before_stage
    END AS stage,
    CASE WHEN l.last_interval>=21 THEN 2 WHEN l.last_interval>=1 THEN 1 ELSE 0 END AS ivl_band,
    CASE
      WHEN l.details='{}' THEN NULL
      WHEN l.duration_ms>0 AND instr(l.details,'{"sourceKey":"')=1 AND instr(l.details,'"durationMs"')=0 AND instr(l.details,',"time":'||l.duration_ms||',')>0 THEN CAST(l.duration_ms AS REAL)
      WHEN l.details GLOB '{"durationMs":[0-9]*}' AND length(l.details)>15 THEN CAST(substr(l.details,15,length(l.details)-15) AS REAL)
      WHEN (instr(l.details,'"durationMs"')>0 OR instr(l.details,'"anki"')>0) AND json_valid(l.details) THEN CASE
        WHEN json_type(l.details,'$.durationMs') IN ('integer','real') THEN json_extract(l.details,'$.durationMs')
        WHEN COALESCE(json_type(l.details,'$.durationMs'),'null')='null' AND json_type(l.details,'$.anki.time') IN ('integer','real') THEN json_extract(l.details,'$.anki.time')
      END
    END AS elapsed
  FROM hist.review_log l
  JOIN nodes n ON n.id=l.node_id
  LEFT JOIN review_cards r ON r.node_id=n.id
  LEFT JOIN reading_state t ON t.node_id=n.id
  LEFT JOIN system_cards s ON s.node_id=n.id
  WHERE l.undone_at IS NULL AND l.reviewed_at BETWEEN 1 AND ? AND l.rating IN (1,2,3,4)
    AND n.deleted_at IS NULL AND n.kind<>'folder' AND {pred}
)
SELECT bucket,first_second,rating,stage,ivl_band,COUNT(*),
  SUM(CASE WHEN elapsed BETWEEN 0 AND 1.7976931348623157e308 THEN CAST(elapsed AS REAL) ELSE 0 END),
  SUM(CASE WHEN elapsed BETWEEN 0 AND 1.7976931348623157e308 THEN 0 ELSE 1 END)
FROM facts GROUP BY bucket,first_second,rating,stage,ivl_band"#;

pub(super) fn aggregate(
    db: &Connection,
    scope: &Scope,
    w: &Windows,
    hour: u32,
    tz: Option<&TzSpec>,
    now: i64,
) -> KnResult<ReviewAgg> {
    let sql = FACTS_SQL.replace("{pred}", &scope.predicate);
    let args = args_with(scope, &[now]);
    let mut agg = ReviewAgg::default();
    stream_chunks(
        db,
        &sql,
        &args,
        256,
        |row| {
            Ok(Fact {
                bucket: row.get(0)?,
                first: row.get::<_, i64>(1)? != 0,
                rating: row.get(2)?,
                stage: row.get(3)?,
                band: row.get(4)?,
                cnt: row.get(5)?,
                dur: row.get::<_, Option<f64>>(6)?.unwrap_or(0.0),
                missing: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
            })
        },
        |chunk| consume(&mut agg, chunk, w, hour, tz),
    )?;
    Ok(agg)
}

fn consume(
    agg: &mut ReviewAgg,
    rows: &[Fact],
    w: &Windows,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<()> {
    let buckets: Vec<i64> = rows.iter().map(|r| r.bucket).collect();
    let infos = study_day_buckets_batch(w.today, hour, &buckets, tz)?;
    for (r, info) in rows.iter().zip(infos.iter()) {
        let at = r.bucket * 900_000;
        let cnt = r.cnt;
        if r.stage < 0 {
            agg.unknown += cnt;
            continue;
        }
        *agg.calendar.entry(info.date_key.clone()).or_insert(0) += cnt;
        if at >= w.from_ms {
            let entry = agg.daily.entry(info.date_key.clone()).or_insert([0, 0]);
            entry[0] += cnt;
            if r.rating == 1 {
                entry[1] += cnt;
            }
            if (1..=4).contains(&r.rating) {
                agg.rating_counts[(r.rating - 1) as usize] += cnt;
            }
            agg.hourly_counts[info.local_hour as usize] += cnt;
        }
        if at >= w.today {
            if r.stage == 2 || r.stage == 4 {
                agg.today_split[0] += cnt;
            } else {
                agg.today_split[1] += cnt;
            }
        }
        let correct = r.rating > 1;
        let (is_review, filtered, is_relearn, is_mature) =
            (r.stage == 2, r.stage == 4, r.stage == 3, r.band == 2);
        let hour_idx = info.local_hour as usize;
        if at >= w.today {
            let td = &mut agg.today;
            td.answer_count += cnt;
            td.answer_millis += r.dur;
            if correct {
                td.correct += cnt;
            }
            if is_mature {
                td.mature += cnt;
                if correct {
                    td.mature_correct += cnt;
                }
            }
            td.missing += r.missing;
            if filtered {
                td.filtered += cnt;
            } else if is_review {
                td.review += cnt;
            } else if is_relearn {
                td.relearn += cnt;
            } else {
                td.learn += cnt;
            }
        }
        let day_offset = if r.first {
            info.prev_second_day_offset
        } else {
            info.day_offset
        };
        let band = if filtered {
            4
        } else if is_review {
            if is_mature {
                3
            } else {
                2
            }
        } else if is_relearn {
            1
        } else {
            0
        };
        agg.counts.entry(day_offset).or_insert([0; 5])[band] += cnt;
        let t = agg.times.entry(day_offset).or_insert(([0.0; 5], 0));
        t.0[band] += r.dur;
        t.1 += r.missing;
        if is_review || filtered || r.band >= 1 {
            let rec = |b: &mut [i64; 4]| {
                if is_mature {
                    if correct {
                        b[2] += cnt;
                    } else {
                        b[3] += cnt;
                    }
                } else if correct {
                    b[0] += cnt;
                } else {
                    b[1] += cnt;
                }
            };
            rec(&mut agg.retention[5]);
            if at >= w.today {
                rec(&mut agg.retention[0]);
            } else if at >= w.yesterday {
                rec(&mut agg.retention[1]);
            }
            if at >= w.week {
                rec(&mut agg.retention[2]);
            }
            if at >= w.month {
                rec(&mut agg.retention[3]);
            }
            if at >= w.year {
                rec(&mut agg.retention[4]);
            }
        }
        let add_hour = |arr: &mut [[i64; 2]; 24]| {
            arr[hour_idx][0] += cnt;
            if correct {
                arr[hour_idx][1] += cnt;
            }
        };
        add_hour(&mut agg.hourly[3]);
        if at >= w.year {
            add_hour(&mut agg.hourly[2]);
        }
        if at >= w.three_month {
            add_hour(&mut agg.hourly[1]);
        }
        if at >= w.month {
            add_hour(&mut agg.hourly[0]);
        }
        let bband = if filtered {
            3
        } else if is_review {
            if is_mature {
                2
            } else {
                1
            }
        } else {
            0
        };
        let btn_idx = (r.rating - 1) as usize;
        let add_btn = |grp: &mut [Btn; 4]| {
            let b = &mut grp[bband];
            b.counts[btn_idx] += cnt;
            if r.missing < cnt {
                b.known += cnt - r.missing;
                b.dur += r.dur;
            }
            b.missing += r.missing;
        };
        add_btn(&mut agg.buttons[3]);
        if at >= w.year {
            add_btn(&mut agg.buttons[2]);
        }
        if at >= w.three_month {
            add_btn(&mut agg.buttons[1]);
        }
        if at >= w.month {
            add_btn(&mut agg.buttons[0]);
        }
    }
    Ok(())
}

fn day_counts(v: &[i64; 5]) -> Value {
    json!({"learn": v[0], "relearn": v[1], "young": v[2], "mature": v[3], "filtered": v[4]})
}

fn day_times(v: &[f64; 5], missing: i64) -> Value {
    let mut out = json!({"learn": num(v[0]), "relearn": num(v[1]), "young": num(v[2]), "mature": num(v[3]), "filtered": num(v[4])});
    if missing > 0 {
        out["missingTime"] = json!(true);
        out["missingCount"] = json!(missing);
    }
    out
}

fn btn_ms(b: &Btn) -> Value {
    let total: i64 = b.counts.iter().sum();
    if total == 0 {
        json!(0)
    } else if b.known == 0 {
        Value::Null
    } else {
        num(b.dur)
    }
}

impl ReviewAgg {
    pub(super) fn to_json(&self) -> Value {
        let calendar: Map<String, Value> = self
            .calendar
            .iter()
            .map(|(k, v)| (k.clone(), json!(v)))
            .collect();
        let td = &self.today;
        let mut today = json!({
            "answerCount": td.answer_count, "answerMillis": num(td.answer_millis),
            "filteredCount": td.filtered, "correctCount": td.correct, "matureCount": td.mature,
            "matureCorrect": td.mature_correct, "learnCount": td.learn, "reviewCount": td.review,
            "relearnCount": td.relearn
        });
        if td.missing > 0 {
            today["missingTime"] = json!(true);
            today["missingCount"] = json!(td.missing);
        }
        let count: Map<String, Value> = self
            .counts
            .iter()
            .map(|(k, v)| (k.to_string(), day_counts(v)))
            .collect();
        let time: Map<String, Value> = self
            .times
            .iter()
            .map(|(k, (d, missing))| (k.to_string(), day_times(d, *missing)))
            .collect();
        let retention = |b: &[i64; 4]| json!({"youngPassed": b[0], "youngFailed": b[1], "maturePassed": b[2], "matureFailed": b[3]});
        let true_retention = json!({
            "today": retention(&self.retention[0]), "yesterday": retention(&self.retention[1]),
            "week": retention(&self.retention[2]), "month": retention(&self.retention[3]),
            "year": retention(&self.retention[4]), "allTime": retention(&self.retention[5])
        });
        let hours = |arr: &[[i64; 2]; 24]| {
            Value::Array(
                arr.iter()
                    .map(|h| json!({"total": h[0], "correct": h[1]}))
                    .collect(),
            )
        };
        let hourly = json!({
            "oneMonth": hours(&self.hourly[0]), "threeMonths": hours(&self.hourly[1]),
            "oneYear": hours(&self.hourly[2]), "allTime": hours(&self.hourly[3])
        });
        let grp = |g: &[Btn; 4]| {
            let mut out = json!({
                "learning": g[0].counts, "young": g[1].counts, "mature": g[2].counts, "filtered": g[3].counts,
                "durationMs": {
                    "learning": btn_ms(&g[0]), "young": btn_ms(&g[1]),
                    "mature": btn_ms(&g[2]), "filtered": btn_ms(&g[3])
                }
            });
            if g.iter().any(|b| b.missing > 0) {
                out["missingTime"] = json!(true);
            }
            out
        };
        let buttons = json!({
            "oneMonth": grp(&self.buttons[0]), "threeMonths": grp(&self.buttons[1]),
            "oneYear": grp(&self.buttons[2]), "allTime": grp(&self.buttons[3])
        });
        let daily: Vec<Value> = self
            .daily
            .iter()
            .map(|(day, v)| json!({"day": day, "answers": v[0], "forgot": v[1]}))
            .collect();
        let ratings: Vec<Value> = (1..=4)
            .filter(|r| self.rating_counts[*r - 1] > 0)
            .map(|r| json!({"rating": r, "count": self.rating_counts[r - 1]}))
            .collect();
        let hourly_counts: Vec<Value> = self
            .hourly_counts
            .iter()
            .enumerate()
            .map(|(h, c)| json!({"label": format!("{h:02}:00"), "count": c}))
            .collect();
        json!({
            "calendar": Value::Object(calendar), "todayDetail": today,
            "reviews": {"count": Value::Object(count), "time": Value::Object(time)},
            "trueRetention": true_retention, "hourlyBreakdown": hourly, "answerButtons": buttons,
            "daily": daily, "ratings": ratings,
            "buttons": {
                "again": self.rating_counts[0], "hard": self.rating_counts[1],
                "good": self.rating_counts[2], "easy": self.rating_counts[3]
            },
            "hourly": hourly_counts,
            "today": {"review": self.today_split[0], "learning": self.today_split[1]},
            "studiedDays": self.daily.len()
        })
    }
}

/// 待办日历：按本地学习日汇总全部有效待办动作次数（与桌面 readingStatistics 的 calendar 同口径）。
pub(super) fn reading_calendar(
    db: &Connection,
    scope: &Scope,
    today_start: i64,
    hour: u32,
    tz: Option<&TzSpec>,
    now: i64,
) -> KnResult<Value> {
    let sql = format!(
        "SELECT CAST(l.reviewed_at/900000 AS INTEGER),COUNT(*) FROM hist.reading_log l \
         JOIN nodes n ON n.id=l.node_id LEFT JOIN review_cards r ON r.node_id=n.id \
         LEFT JOIN reading_state t ON t.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id \
         WHERE l.undone_at IS NULL AND l.reviewed_at BETWEEN 1 AND ? AND n.deleted_at IS NULL \
         AND n.kind<>'folder' AND {} GROUP BY 1",
        scope.predicate
    );
    let args = args_with(scope, &[now]);
    let mut map: BTreeMap<String, i64> = BTreeMap::new();
    stream_chunks(
        db,
        &sql,
        &args,
        512,
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        |chunk| {
            let buckets: Vec<i64> = chunk.iter().map(|(b, _)| *b).collect();
            let infos = study_day_buckets_batch(today_start, hour, &buckets, tz)?;
            for ((_, cnt), info) in chunk.iter().zip(infos.iter()) {
                *map.entry(info.date_key.clone()).or_insert(0) += cnt;
            }
            Ok(())
        },
    )?;
    Ok(Value::Object(
        map.into_iter().map(|(k, v)| (k, json!(v))).collect(),
    ))
}
