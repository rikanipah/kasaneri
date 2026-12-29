//! mobileStats 细颗粒图表回归：复习事实分桶、真实保留率、可提取性与卡片快照分布。
use super::*;

fn rv_full(db: &Connection, id: &str, t: i64, row: (i64, &str, &str)) -> TestResult {
    let sql = "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?1,'c1',?2,?3,'ts-fsrs/6.0.0:FSRS-6',?4,'{}',?5,NULL)";
    db.execute(sql, params![id, t, row.0, row.1, row.2])?;
    Ok(())
}

fn dur(ms: i64) -> &'static str {
    match ms {
        100 => r#"{"durationMs":100}"#,
        800 => r#"{"durationMs":800}"#,
        900 => r#"{"durationMs":900}"#,
        1000 => r#"{"durationMs":1000}"#,
        1200 => r#"{"durationMs":1200}"#,
        2000 => r#"{"durationMs":2000}"#,
        _ => r#"{"durationMs":3000}"#,
    }
}

fn retr(b: &Value) -> Value {
    json!({"youngPassed": b["youngPassed"], "youngFailed": b["youngFailed"], "maturePassed": b["maturePassed"], "matureFailed": b["matureFailed"]})
}

#[test]
fn review_fine_grained_facts_retention_hourly_and_buttons() -> TestResult {
    with_lib("facts", |db| {
        let now = at("2026-05-11", 10);
        let snap = json!({"settings": {"dayStartHour": 4},
            "folders": [{"id": "folder:unfiled", "parentId": null, "title": "默认", "position": -999999}],
            "cards": [{"id": "c1", "kind": "cloze", "title": "卡", "folderId": "folder:unfiled", "deckId": "review-deck:default", "enabled": true, "stage": 2, "dueAt": now, "tags": []}]});
        migrate_legacy_snapshot_json(db, &snap.to_string())?;
        let mature = r#"{"state":2,"finalIntervalDays":30}"#;
        let young = r#"{"state":2,"scheduledDays":5}"#;
        // 今日：04:00:00.500 属日切首秒（趋势图归前一天），其余按学习日归今天
        rv_full(db, "e1", at("2026-05-11", 4) + 500, (1, young, dur(1000)))?;
        rv_full(db, "e2", at("2026-05-11", 6), (4, mature, dur(3000)))?;
        rv_full(db, "e3", at("2026-05-11", 7), (3, mature, "{}"))?;
        rv_full(
            db,
            "e4",
            at("2026-05-11", 8),
            (3, r#"{"state":0}"#, dur(800)),
        )?;
        rv_full(
            db,
            "e5",
            at("2026-05-11", 8) + 1_800_000,
            (2, r#"{"state":3}"#, "{}"),
        )?;
        rv_full(
            db,
            "e6",
            at("2026-05-11", 9),
            (1, "{}", r#"{"anki":{"type":3,"factor":20,"time":500}}"#),
        )?;
        // 昨日
        rv_full(db, "e7", at("2026-05-10", 12), (1, mature, dur(1200)))?;
        rv_full(db, "e8", at("2026-05-10", 13), (3, young, dur(900)))?;
        // 一年以外：只计入全部时间
        let old_at = at("2024-06-01", 12);
        rv_full(db, "e9", old_at, (3, mature, dur(2000)))?;
        // 未知 Anki 类型：计入 unknown 并从全部分组排除；撤销与未来记录不计
        rv_full(
            db,
            "e10",
            at("2026-05-11", 9) + 1_800_000,
            (3, "{}", r#"{"anki":{"type":3,"factor":0}}"#),
        )?;
        rv_full(db, "e11", at("2026-05-11", 5), (4, mature, dur(100)))?;
        db.execute(
            "UPDATE hist.review_log SET undone_at=1 WHERE event_id='e11'",
            [],
        )?;
        rv_full(db, "e12", at("2026-05-11", 11), (4, mature, dur(100)))?;

        let res = stats(db, now, None)?;
        let r = &res["charts"]["review"];
        assert_eq!(res["charts"]["unknown"], 1);
        assert_eq!(res["charts"]["today"], "2026-05-11");
        assert_eq!(r["today"], json!({"review": 4, "learning": 2}));
        assert_eq!(r["studiedDays"], 2);
        assert_eq!(res["daily"][29], json!({"day": "2026-05-11", "answers": 6}));
        assert_eq!(res["daily"][28], json!({"day": "2026-05-10", "answers": 2}));
        assert_eq!(res["ratings"], json!([3, 1, 3, 1]));
        assert_eq!(
            r["todayDetail"],
            json!({
                "answerCount": 6, "answerMillis": 5300, "filteredCount": 1, "correctCount": 4,
                "matureCount": 2, "matureCorrect": 2, "learnCount": 1, "reviewCount": 3,
                "relearnCount": 1, "missingTime": true, "missingCount": 2
            })
        );
        assert_eq!(
            r["calendar"],
            json!({"2026-05-11": 6, "2026-05-10": 2, "2024-06-01": 1})
        );
        assert_eq!(
            r["reviews"]["count"]["0"],
            json!({"learn": 1, "relearn": 1, "young": 0, "mature": 2, "filtered": 1})
        );
        assert_eq!(
            r["reviews"]["count"]["-1"],
            json!({"learn": 0, "relearn": 0, "young": 2, "mature": 1, "filtered": 0})
        );
        assert_eq!(
            r["reviews"]["time"]["0"],
            json!({"learn": 800, "relearn": 0, "young": 0, "mature": 3000, "filtered": 500, "missingTime": true, "missingCount": 2})
        );
        assert_eq!(
            r["reviews"]["time"]["-1"],
            json!({"learn": 0, "relearn": 0, "young": 1900, "mature": 1200, "filtered": 0})
        );
        let old_key = format!(
            "{}",
            -kn_domain::study_day::study_day_interval(
                old_at,
                now,
                4,
                Some(&TzSpec::Iana("Asia/Shanghai".into()))
            )?
        );
        assert_eq!(
            r["reviews"]["count"][&old_key],
            json!({"learn": 0, "relearn": 0, "young": 0, "mature": 1, "filtered": 0})
        );
        assert_eq!(
            r["reviews"]["time"][&old_key],
            json!({"learn": 0, "relearn": 0, "young": 0, "mature": 2000, "filtered": 0})
        );

        let tr = &r["trueRetention"];
        assert_eq!(
            retr(&tr["today"]),
            json!({"youngPassed": 0, "youngFailed": 2, "maturePassed": 2, "matureFailed": 0})
        );
        assert_eq!(
            retr(&tr["yesterday"]),
            json!({"youngPassed": 1, "youngFailed": 0, "maturePassed": 0, "matureFailed": 1})
        );
        assert_eq!(
            retr(&tr["week"]),
            json!({"youngPassed": 1, "youngFailed": 2, "maturePassed": 2, "matureFailed": 1})
        );
        assert_eq!(retr(&tr["month"]), retr(&tr["week"]));
        assert_eq!(retr(&tr["year"]), retr(&tr["week"]));
        assert_eq!(
            retr(&tr["allTime"]),
            json!({"youngPassed": 1, "youngFailed": 2, "maturePassed": 3, "matureFailed": 1})
        );

        let hb = &r["hourlyBreakdown"];
        let hours =
            |arr: &Value, h: usize| json!({"total": arr[h]["total"], "correct": arr[h]["correct"]});
        assert_eq!(hours(&hb["oneMonth"], 4), json!({"total": 1, "correct": 0}));
        assert_eq!(hours(&hb["oneMonth"], 6), json!({"total": 1, "correct": 1}));
        assert_eq!(hours(&hb["oneMonth"], 8), json!({"total": 2, "correct": 2}));
        assert_eq!(hours(&hb["oneMonth"], 9), json!({"total": 1, "correct": 0}));
        assert_eq!(
            hours(&hb["oneMonth"], 12),
            json!({"total": 1, "correct": 0})
        );
        assert_eq!(
            hours(&hb["oneMonth"], 13),
            json!({"total": 1, "correct": 1})
        );
        assert_eq!(hours(&hb["oneYear"], 12), json!({"total": 1, "correct": 0}));
        assert_eq!(hours(&hb["allTime"], 12), json!({"total": 2, "correct": 1}));
        assert_eq!(hb["oneMonth"].as_array().map(Vec::len), Some(24));

        let ab = &r["answerButtons"];
        let m = &ab["oneMonth"];
        assert_eq!(m["learning"], json!([0, 1, 1, 0]));
        assert_eq!(m["young"], json!([1, 0, 1, 0]));
        assert_eq!(m["mature"], json!([1, 0, 1, 1]));
        assert_eq!(m["filtered"], json!([1, 0, 0, 0]));
        assert_eq!(
            m["durationMs"],
            json!({"learning": 800, "young": 1900, "mature": 4200, "filtered": 500})
        );
        assert_eq!(m["missingTime"], true);
        assert_eq!(ab["allTime"]["mature"], json!([1, 0, 2, 1]));
        assert_eq!(ab["allTime"]["durationMs"]["mature"], 6200);
        assert_eq!(ab["threeMonths"]["filtered"], json!([1, 0, 0, 0]));
        assert_eq!(ab["oneYear"]["mature"], json!([1, 0, 1, 1]));

        // 全部耗时缺失的分组不可用，不伪造 0 秒
        db.execute(
            "DELETE FROM hist.review_log WHERE event_id IN ('e1','e2','e4','e6','e7','e8','e9')",
            [],
        )?;
        let miss = stats(db, now, None)?;
        let mm = &miss["charts"]["review"]["answerButtons"]["allTime"];
        assert_eq!(mm["mature"]["durationMs"], Value::Null);
        assert_eq!(mm["learning"]["durationMs"], Value::Null);
        assert_eq!(miss["charts"]["review"]["todayDetail"]["missingCount"], 2);
        assert_eq!(miss["charts"]["review"]["todayDetail"]["answerMillis"], 0);

        assert_eq!(
            r["daily"],
            json!([{"day": "2026-05-10", "answers": 2, "forgot": 1}, {"day": "2026-05-11", "answers": 6, "forgot": 2}])
        );
        assert_eq!(
            r["ratings"],
            json!([{"rating": 1, "count": 3}, {"rating": 2, "count": 1}, {"rating": 3, "count": 3}, {"rating": 4, "count": 1}])
        );
        assert_eq!(
            r["buttons"],
            json!({"again": 3, "hard": 1, "good": 3, "easy": 1})
        );
        assert_eq!(r["today"], json!({"review": 4, "learning": 2}));
        assert_eq!(r["studiedDays"], 2);
        assert_eq!(r["hourly"][8], json!({"label": "08:00", "count": 2}));
        Ok(())
    })
}

#[test]
fn card_snapshot_counts_distributions_and_fsrs6_retrievability() -> TestResult {
    use crate::connection::format_iso_utc;
    with_lib("cards", |db| {
        let now = at("2026-05-11", 10);
        let offsets: Vec<i64> = (-2..=7).collect();
        let tz = TzSpec::Iana("Asia/Shanghai".into());
        let future = study_day_offsets_batch(now, 4, &offsets, Some(&tz))?;
        let day = |i: i64| {
            future
                .iter()
                .find(|d| d.offset == i)
                .map(|d| d.start_ms + HOUR)
                .unwrap_or(now)
        };
        let iso = |day: &str, h: i32| format_iso_utc(at(day, h));
        let card = |id: &str,
                    deck: &str,
                    enabled: bool,
                    stage: i64,
                    due: i64,
                    created: &str,
                    state: Value| {
            json!({"id": id, "kind": "cloze", "title": id, "folderId": "folder:unfiled", "deckId": deck,
                "enabled": enabled, "stage": stage, "dueAt": due, "createdAt": created, "state": state, "tags": []})
        };
        let snap = json!({"settings": {"dayStartHour": 4},
        "folders": [{"id": "folder:unfiled", "parentId": null, "title": "默认", "position": -999999}],
        "decks": [{"id": "review-deck:default", "parentId": null, "title": "默认牌组", "position": 0},
            {"id": "review-deck:child", "parentId": "review-deck:default", "title": "子牌组", "position": 1}],
        "cards": [
            card("s-mature", "review-deck:default", true, 2, day(2), "2026-05-09T02:00:00.000Z", json!({"stability": 30.0, "difficulty": 6.0, "scheduledDays": 30, "lastReviewAt": iso("2026-04-11", 10)})),
            card("s-young", "review-deck:child", true, 2, day(2), "2026-05-08T02:00:00.000Z", json!({"stability": 4.0, "difficulty": 3.0, "scheduledDays": 4, "lastReviewAt": iso("2026-05-09", 10)})),
            card("s-learn", "review-deck:default", true, 1, day(0), "2026-05-11T01:00:00.000Z", json!({"stability": 0.5, "difficulty": 2.0, "scheduledDays": 0, "lastReviewAt": iso("2026-05-11", 6)})),
            card("s-relearn", "review-deck:default", true, 3, day(1), "2026-05-11T01:00:00.000Z", json!({"stability": 2.0, "difficulty": 8.0, "scheduledDays": 1, "lastReviewAt": iso("2026-05-11", 7)})),
            card("s-new", "review-deck:default", true, 0, day(0), "2026-05-11T01:00:00.000Z", json!({})),
            card("s-susp", "review-deck:default", false, 2, day(0), "2026-05-11T01:00:00.000Z", json!({"stability": 12.0, "difficulty": 5.0, "scheduledDays": 12, "lastReviewAt": iso("2026-05-05", 10)})),
            card("s-buried", "review-deck:default", true, 2, day(0), "2026-05-11T01:00:00.000Z", json!({"stability": 21.0, "difficulty": 9.0, "scheduledDays": 21, "lastReviewAt": iso("2026-04-20", 10)})),
            card("s-overdue", "review-deck:default", true, 2, day(-2), "2026-05-11T01:00:00.000Z", json!({"stability": 7.5, "difficulty": 4.0, "scheduledDays": 5, "lastReviewAt": iso("2026-05-03", 10)})),
            card("s-legacy", "review-deck:default", true, 2, day(0), "2026-05-11T01:00:00.000Z", json!({"stability": 10.0, "difficulty": 5.0, "scheduledDays": 10, "lastReviewAt": iso("2026-05-08", 10)}))
        ]});
        migrate_legacy_snapshot_json(db, &snap.to_string())?;
        db.execute(
            "UPDATE nodes SET created_at='2026-05-11T01:00:00.000Z' WHERE id='s-buried'",
            [],
        )?;
        db.execute(
            "UPDATE review_cards SET buried_until=?1 WHERE node_id='s-buried'",
            [now + DAY],
        )?;
        db.execute(
            "UPDATE review_cards SET algorithm_version='fsrs-legacy' WHERE node_id='s-legacy'",
            [],
        )?;
        let weights: Vec<f64> = [0.1542; 20].into_iter().chain([0.2]).collect();
        db.execute("INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES('review-deck:child',?1,0)",
            [json!({"fsrsWeights": weights}).to_string()])?;

        let res = stats(db, now, None)?;
        let s = &res["charts"]["snapshot"];
        assert_eq!(
            s["cardCounts"]["includingInactive"],
            cs([1, 1, 1, 4, 2, 0, 0, 9])
        );
        assert_eq!(
            s["cardCounts"]["excludingInactive"],
            cs([1, 1, 1, 3, 1, 1, 1, 9])
        );
        assert_eq!(
            s["futureDue"],
            json!({"days": {"-2": 1, "0": 2, "1": 1, "2": 2}, "haveBacklog": true, "dailyLoad": 3})
        );
        assert_eq!(
            s["intervals"],
            json!({"bins": {"1": 1, "3": 1, "4": 1, "6": 2, "21": 1, "32": 1}, "median": 6, "sampled": false, "total": 7})
        );
        assert_eq!(
            s["stability"],
            json!({"bins": {"1": 1, "2": 1, "4": 1, "8": 1, "10": 1, "12": 1, "21": 1, "30": 1}, "median": 8.75, "sampled": false, "total": 8})
        );
        assert_eq!(
            s["difficulty"]["bins"],
            json!({"11": 1, "22": 1, "33": 1, "44": 2, "55": 1, "77": 1, "88": 1})
        );
        assert_eq!(s["difficulty"]["total"], 8);
        assert_eq!(s["difficulty"]["sampled"], false);
        let want_median = (400.0 / 9.0 + 400.0 / 9.0) / 2.0;
        assert!((s["difficulty"]["median"].as_f64().unwrap_or(0.0) - want_median).abs() < 1e-9);
        assert_eq!(
            s["addedDays"],
            json!({"days": {"-3": 1, "-2": 1, "0": 7}, "total": 9})
        );

        // 可提取性：按牌组有效 w20 现算，缺有效 FSRS-6 记忆的卡不计入也不补零
        let default_w20 = kn_kernel::FSRS6_DEFAULT_WEIGHTS[20];
        let cases = [
            (30.0_f64, 30.0_f32, default_w20),
            (4.0, 2.0, 0.2),
            (0.5, 0.0, default_w20),
            (2.0, 0.0, default_w20),
            (12.0, 6.0, default_w20),
            (21.0, 21.0, default_w20),
            (7.5, 8.0, default_w20),
        ];
        let mut sum = 0.0_f64;
        let mut bins = std::collections::BTreeMap::<i64, i64>::new();
        for (stability, elapsed, w20) in cases {
            let r =
                (kn_fsrs6::forgetting_curve(stability as f32, elapsed, w20) as f64).clamp(0.0, 1.0);
            let pct = (r * 100.0).clamp(0.0, 100.0);
            let bin = if pct >= 100.0 {
                100
            } else {
                pct.floor() as i64
            };
            *bins.entry(bin).or_insert(0) += 1;
            sum += r;
        }
        let rv = &s["retrievability"];
        assert_eq!(rv["unavailable"], 1);
        assert_eq!(rv["total"], 7);
        assert_eq!(rv["bins"], json!(bins));
        assert!((rv["average"].as_f64().unwrap_or(0.0) - sum * 100.0 / 7.0).abs() < 1e-6);
        assert_eq!(rv["estimatedKnown"], json!((sum + 0.5).floor() as i64));
        assert!(rv["bins"]["100"].as_i64().unwrap_or(0) >= 2);

        // 子牌组作用域只统计该牌组检测卡，不串入父牌组
        let child = stats(db, now, Some("review-deck:child"))?;
        let csnap = &child["charts"]["snapshot"];
        assert_eq!(
            csnap["cardCounts"]["includingInactive"],
            cs([0, 0, 0, 1, 0, 0, 0, 1])
        );
        assert_eq!(
            csnap["intervals"],
            json!({"bins": {"4": 1}, "median": 4, "sampled": false, "total": 1})
        );
        assert_eq!(csnap["retrievability"]["total"], 1);
        assert_eq!(csnap["retrievability"]["unavailable"], 0);
        assert_eq!(
            csnap["futureDue"],
            json!({"days": {"2": 1}, "haveBacklog": false, "dailyLoad": 0})
        );
        Ok(())
    })
}
