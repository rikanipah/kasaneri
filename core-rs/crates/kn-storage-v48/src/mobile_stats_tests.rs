//! mobileStats 单元测试：全库/文件夹/牌组/体系子树过滤、流式复习与阅读统计、日切点与空库。
use crate::connection::LibraryConn;
use crate::legacy_import::migrate_legacy_snapshot_json;
use crate::mobile::call;
use kn_domain::study_day::{study_day_offsets_batch, study_history_cutoff_str, TzSpec};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

type TestResult = Result<(), Box<dyn std::error::Error>>;
type VResult = Result<Value, Box<dyn std::error::Error>>;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 86_400_000;

fn at(day: &str, hour: i32) -> i64 {
    study_history_cutoff_str(day, hour, Some(&TzSpec::Iana("Asia/Shanghai".into())))
}

fn with_lib(tag: &str, f: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
    let dir = std::env::temp_dir().join(format!("kn-mobile-stats-{tag}-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn stats(db: &mut Connection, now: i64, folder: Option<&str>) -> VResult {
    let mut args = json!({"now": now, "tz": "Asia/Shanghai"});
    if let Some(id) = folder {
        args["folderId"] = json!(id);
    }
    Ok(call(db, "mobileStats", args)?)
}

fn fc(res: &Value) -> Vec<i64> {
    let arr = res["forecast"].as_array();
    arr.map(|a| a.iter().filter_map(|d| d["count"].as_i64()).collect())
        .unwrap_or_default()
}

fn sm(t: i64, te: i64, n: i64, l: i64, p: i64, s: i64) -> Value {
    json!({"total":t,"tests":te,"newCards":n,"learned":l,"pushing":p,"suspended":s})
}

fn ts(f: i64, r: i64, p: i64, c: i64, h: i64, b: i64, t: i64) -> Value {
    json!({"fresh":f,"regular":r,"pausedCloze":p,"completed":c,"hold":h,"buried":b,"total":t})
}

fn rt(a: i64, r: i64, l: i64, s: i64, d: i64) -> Value {
    json!({"actionCount":a,"readCount":r,"laterCount":l,"soonCount":s,"doneCount":d})
}

fn rs(a: i64, r: i64, l: i64, d: i64, s: i64) -> Value {
    json!({"actions":a,"read":r,"later":l,"done":d,"studiedDays":s})
}

fn due_days(res: &Value, expect: &[i64]) -> bool {
    let map = &res["charts"]["due"];
    (11..=17)
        .all(|d| map[format!("2026-05-{d}")].as_i64() == expect.get((d - 11) as usize).copied())
}

fn rv(db: &Connection, id: &str, n: &str, t: i64, r: i64, u: Option<i64>) -> TestResult {
    let sql = "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?1,?2,?3,?4,'test','{}','{}','{}',?5)";
    db.execute(sql, params![id, n, t, r, u])?;
    Ok(())
}

fn rd(db: &Connection, id: &str, n: &str, t: i64, a: &str, u: Option<i64>) -> TestResult {
    let sql = "INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?1,?2,?3,?4,'{}','{}',?5)";
    db.execute(sql, params![id, n, t, a, u])?;
    Ok(())
}

fn seed(db: &mut Connection) -> TestResult {
    let now = at("2026-05-11", 10);
    let offsets: Vec<i64> = (0..=7).collect();
    let tz = TzSpec::Iana("Asia/Shanghai".into());
    let future = study_day_offsets_batch(now, 4, &offsets, Some(&tz))?;
    let day = |i: usize| future.get(i).map(|d| d.start_ms + HOUR).unwrap_or(now);
    let snap = json!({
        "settings": {"dayStartHour": 4},
        "folders": [{"id": "folder:unfiled", "parentId": null, "title": "默认", "position": -999999}, {"id": "folder:phys", "parentId": null, "title": "物理", "position": 1}, {"id": "folder:subphys", "parentId": "folder:phys", "title": "力学", "position": 2}],
        "decks": [{"id": "review-deck:default", "parentId": null, "title": "默认牌组", "position": 0}, {"id": "review-deck:opt", "parentId": null, "title": "光学", "position": 1}, {"id": "review-deck:subopt", "parentId": "review-deck:opt", "title": "几何光学", "position": 2}],
        "systemFolders": [{"id": "system-folder:default", "parentId": null, "title": "默认体系", "position": -999999}, {"id": "system-folder:sys1", "parentId": null, "title": "体系甲", "position": 1}, {"id": "system-folder:sys2", "parentId": "system-folder:sys1", "title": "体系子项", "position": 2}],
        "cards": [
            {"id": "c-new", "kind": "cloze", "title": "新卡", "folderId": "folder:phys", "deckId": "review-deck:subopt", "enabled": true, "stage": 0, "dueAt": day(0), "tags": []},
            {"id": "c-learned", "kind": "cloze", "title": "已学", "folderId": "folder:subphys", "deckId": "review-deck:subopt", "enabled": true, "stage": 2, "dueAt": day(2), "tags": []}, {"id": "c-hold", "kind": "cloze", "title": "留存", "folderId": "folder:phys", "deckId": "review-deck:opt", "enabled": true, "stage": 2, "dueAt": day(1), "tags": ["hold"]},
            {"id": "c-susp", "kind": "cloze", "title": "暂停", "folderId": "folder:unfiled", "deckId": "review-deck:opt", "enabled": false, "stage": 2, "dueAt": day(3), "tags": []}, {"id": "c-paused", "kind": "cloze", "title": "待办暂停", "folderId": "folder:phys", "deckId": "review-deck:subopt", "enabled": false, "stage": 2, "dueAt": day(0), "tags": []},
            {"id": "c-other", "kind": "cloze", "title": "其他", "folderId": "folder:unfiled", "deckId": "review-deck:default", "enabled": true, "stage": 1, "dueAt": day(0), "tags": []}, {"id": "m-push", "kind": "material", "title": "摘录", "folderId": "folder:phys", "systemFolderId": "system-folder:sys2", "readingEnabled": true, "readingDueAt": day(4), "readingReps": 0, "tags": []},
            {"id": "t-regular", "kind": "topic", "title": "常规", "folderId": "folder:phys", "readingEnabled": true, "readingDueAt": day(0), "readingReps": 2, "tags": []}, {"id": "t-other", "kind": "topic", "title": "别处", "folderId": "folder:unfiled", "systemFolderId": "system-folder:sys1", "readingEnabled": true, "readingDueAt": day(6), "readingReps": 0, "tags": []},
            {"id": "t-buried", "kind": "topic", "title": "搁置", "folderId": "folder:phys", "readingEnabled": true, "readingDueAt": day(1), "readingReps": 1, "readingBuriedUntil": now + DAY, "tags": []}, {"id": "t-hold", "kind": "topic", "title": "留存主题", "folderId": "folder:phys", "readingEnabled": false, "readingDueAt": 0, "readingReps": 0, "tags": ["hold"]}
        ]
    });
    migrate_legacy_snapshot_json(db, &snap.to_string())?;
    let paused = "INSERT OR REPLACE INTO reading_state(node_id,due_at,interval_ms,reps,enabled,revision,folder_id,buried_until,eligible) VALUES('c-paused',?1,0,0,1,0,'folder:phys',0,1)";
    db.execute(paused, [day(0)])?;
    // 复习日志：今日 e1/e2/e8，昨日 e3/e7，前日 e4；e5 撤销、e6 超窗
    rv(db, "e1", "c-new", at("2026-05-11", 6), 3, None)?;
    rv(db, "e2", "c-learned", at("2026-05-11", 7), 4, None)?;
    rv(db, "e3", "c-new", at("2026-05-10", 12), 2, None)?;
    rv(db, "e4", "c-other", at("2026-05-09", 12), 1, None)?;
    rv(db, "e5", "c-new", at("2026-05-11", 6), 1, Some(123))?;
    rv(db, "e6", "c-new", at("2026-04-01", 12), 4, None)?;
    rv(db, "e7", "c-other", at("2026-05-10", 13), 3, None)?;
    rv(db, "e8", "m-push", at("2026-05-11", 6), 2, None)?;
    // 阅读日志：r8 恰在今日学习日切点 04:00；r6 撤销、r7 昨日、r9 前日、r10 超窗
    rd(db, "r1", "m-push", at("2026-05-11", 6), "read", None)?;
    rd(db, "r2", "t-regular", at("2026-05-11", 7), "later", None)?;
    rd(db, "r3", "t-other", at("2026-05-11", 8), "dismiss", None)?;
    rd(db, "r4", "t-regular", at("2026-05-11", 9), "soon", None)?;
    rd(db, "r5", "t-regular", at("2026-05-11", 9), "read", None)?;
    let tr = "t-regular";
    rd(db, "r6", tr, at("2026-05-11", 5), "read", Some(123))?;
    rd(db, "r7", tr, at("2026-05-10", 12), "read", None)?;
    rd(db, "r8", "t-buried", at("2026-05-11", 4), "dismiss", None)?;
    rd(db, "r9", tr, at("2026-05-09", 12), "read", None)?;
    rd(db, "r10", tr, at("2026-04-01", 12), "read", None)?;
    Ok(())
}

#[test]
fn global_and_scoped_summary_daily_ratings_forecast() -> TestResult {
    with_lib("scope", |db| {
        seed(db)?;
        let now = at("2026-05-11", 10);
        let g = stats(db, now, None)?;
        let c = &g["charts"];
        assert_eq!(g["title"], "全部资料库");
        assert!(g["folderId"].is_null());
        assert_eq!(g["summary"], sm(11, 6, 1, 2, 5, 2));
        assert_eq!(g["daily"].as_array().map(Vec::len), Some(30));
        assert_eq!(g["daily"][29], json!({"day":"2026-05-11","answers":3}));
        assert_eq!(g["daily"][28], json!({"day":"2026-05-10","answers":2}));
        assert_eq!(g["daily"][27], json!({"day":"2026-05-09","answers":1}));
        assert_eq!(g["daily"][0], json!({"day":"2026-04-12","answers":0}));
        assert_eq!(g["ratings"], json!([1, 2, 2, 1]));
        assert_eq!(fc(&g), vec![2, 0, 1, 0, 0, 0, 0]);
        let cal = json!({"2026-04-01":1,"2026-05-11":3,"2026-05-10":2,"2026-05-09":1});
        assert_eq!(c["review"]["calendar"], cal);
        assert_eq!(
            c["calendar"],
            json!({"2026-04-01":1,"2026-05-09":1,"2026-05-10":1,"2026-05-11":6})
        );

        let p = stats(db, now, Some("folder:phys"))?;
        let pc = &p["charts"];
        assert_eq!(p["title"], "物理");
        assert_eq!(p["folderId"], "folder:phys");
        assert_eq!(p["summary"], sm(8, 4, 1, 1, 4, 1));
        assert_eq!(p["daily"][29], json!({"day":"2026-05-11","answers":3}));
        assert_eq!(p["daily"][28], json!({"day":"2026-05-10","answers":1}));
        assert_eq!(p["ratings"], json!([0, 2, 1, 1]));
        assert_eq!(fc(&p), vec![1, 0, 1, 0, 0, 0, 0]);
        assert_eq!(
            pc["review"]["calendar"],
            json!({"2026-04-01":1,"2026-05-11":3,"2026-05-10":1})
        );
        assert_eq!(
            pc["calendar"],
            json!({"2026-04-01":1,"2026-05-09":1,"2026-05-10":1,"2026-05-11":5})
        );

        let d = stats(db, now, Some("review-deck:opt"))?;
        let dc = &d["charts"];
        assert_eq!(d["title"], "光学");
        assert_eq!(d["summary"], sm(5, 5, 1, 1, 1, 2));
        assert_eq!(d["daily"][29]["answers"], 2);
        assert_eq!(d["daily"][28]["answers"], 1);
        assert_eq!(d["ratings"], json!([0, 1, 1, 1]));
        assert_eq!(fc(&d), vec![1, 0, 1, 0, 0, 0, 0]);
        assert_eq!(
            dc["review"]["calendar"],
            json!({"2026-04-01":1,"2026-05-11":2,"2026-05-10":1})
        );
        assert_eq!(dc["calendar"], json!({}));

        let s = stats(db, now, Some("system-folder:sys1"))?;
        let sc = &s["charts"];
        assert_eq!(s["title"], "体系甲");
        assert_eq!(s["summary"], sm(2, 0, 0, 0, 2, 0));
        assert_eq!(s["daily"][29]["answers"], 1);
        assert_eq!(s["ratings"], json!([0, 1, 0, 0]));
        assert_eq!(fc(&s), vec![0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(sc["review"]["calendar"], json!({"2026-05-11":1}));
        assert_eq!(sc["calendar"], json!({"2026-05-11":2}));
        Ok(())
    })
}

#[test]
fn todo_counts_reading_today_summary30_and_due() -> TestResult {
    with_lib("todo", |db| {
        seed(db)?;
        let now = at("2026-05-11", 10);
        let g = stats(db, now, None)?;
        let c = &g["charts"];
        let tc = &c["todoCounts"];
        assert_eq!(tc["includingInactive"], ts(3, 2, 1, 0, 0, 0, 6));
        assert_eq!(tc["excludingInactive"], ts(2, 1, 1, 0, 1, 1, 6));
        assert_eq!(c["readingToday"], rt(6, 2, 1, 1, 2));
        assert_eq!(c["readingSummary30"], rs(8, 4, 1, 2, 3));
        assert!(due_days(&g, &[2, 1, 0, 0, 1, 0, 1]));

        let p = stats(db, now, Some("folder:phys"))?;
        let pc = &p["charts"];
        let ptc = &pc["todoCounts"];
        assert_eq!(ptc["includingInactive"], ts(2, 2, 1, 0, 0, 0, 5));
        assert_eq!(ptc["excludingInactive"], ts(1, 1, 1, 0, 1, 1, 5));
        assert_eq!(pc["readingToday"], rt(5, 2, 1, 1, 1));
        assert_eq!(pc["readingSummary30"], rs(7, 4, 1, 1, 3));
        assert!(due_days(&p, &[2, 1, 0, 0, 1, 0, 0]));

        let d = stats(db, now, Some("review-deck:opt"))?;
        let dc = &d["charts"];
        let dtc = &dc["todoCounts"];
        assert_eq!(dtc["excludingInactive"], ts(0, 0, 1, 0, 0, 0, 1));
        assert_eq!(dc["readingToday"], rt(0, 0, 0, 0, 0));
        assert_eq!(dc["readingSummary30"], rs(0, 0, 0, 0, 0));
        assert!(due_days(&d, &[1, 0, 0, 0, 0, 0, 0]));

        let s = stats(db, now, Some("system-folder:sys1"))?;
        let sc = &s["charts"];
        let stc = &sc["todoCounts"];
        assert_eq!(stc["excludingInactive"], ts(2, 0, 0, 0, 0, 0, 2));
        assert_eq!(sc["readingToday"], rt(2, 1, 0, 0, 1));
        assert_eq!(sc["readingSummary30"], rs(2, 1, 0, 1, 1));
        assert!(due_days(&s, &[0, 0, 0, 0, 1, 0, 1]));
        Ok(())
    })
}

#[test]
fn custom_day_start_hour_cutoff() -> TestResult {
    with_lib("hour", |db| {
        let now = at("2026-05-11", 10);
        let snap = json!({"settings": {"dayStartHour": 8},
            "folders": [{"id": "folder:unfiled", "parentId": null, "title": "默认", "position": -999999}],
            "cards": [{"id": "t", "kind": "topic", "title": "主题", "folderId": "folder:unfiled", "readingEnabled": true, "readingDueAt": at("2026-05-11", 9), "readingReps": 0, "tags": []}]});
        migrate_legacy_snapshot_json(db, &snap.to_string())?;
        rv(db, "e1", "t", at("2026-05-11", 5), 3, None)?;
        rv(db, "e2", "t", at("2026-05-11", 7), 4, None)?;
        rv(db, "e3", "t", at("2026-05-11", 8), 2, None)?;
        rv(db, "e4", "t", at("2026-05-10", 9), 1, None)?;
        rd(db, "r1", "t", at("2026-05-11", 7), "read", None)?;
        rd(db, "r2", "t", at("2026-05-11", 9), "later", None)?;
        let res = stats(db, now, None)?;
        let c = &res["charts"];
        assert_eq!(c["today"], "2026-05-11");
        assert_eq!(res["daily"][29], json!({"day":"2026-05-11","answers":1}));
        assert_eq!(res["daily"][28], json!({"day":"2026-05-10","answers":3}));
        assert_eq!(res["ratings"], json!([1, 1, 1, 1]));
        assert_eq!(c["readingToday"], rt(1, 0, 1, 0, 0));
        assert_eq!(c["readingSummary30"], rs(2, 1, 1, 0, 2));
        assert!(due_days(&res, &[1, 0, 0, 0, 0, 0, 0]));
        Ok(())
    })
}

#[test]
fn empty_library_returns_zero_structure() -> TestResult {
    with_lib("empty", |db| {
        let now = at("2026-05-11", 10);
        let args = json!({"now": now, "tz": "Asia/Shanghai", "days": 7});
        let res = call(db, "mobileStats", args)?;
        let c = &res["charts"];
        assert_eq!(res["title"], "全部资料库");
        assert!(res["folderId"].is_null());
        assert_eq!(res["days"], 7);
        assert_eq!(res["summary"], sm(0, 0, 0, 0, 0, 0));
        assert_eq!(res["daily"].as_array().map(Vec::len), Some(7));
        assert_eq!(res["daily"][0], json!({"day":"2026-05-05","answers":0}));
        assert_eq!(res["ratings"], json!([0, 0, 0, 0]));
        assert_eq!(res["forecast"].as_array().map(Vec::len), Some(7));
        assert_eq!(res["forecast"][0], json!({"day":"2026-05-11","count":0}));
        assert_eq!(c["today"], "2026-05-11");
        assert_eq!(c["unknown"], 0);
        assert_eq!(c["calendar"], json!({}));
        assert!(due_days(&res, &[0; 7]));
        let zero = ts(0, 0, 0, 0, 0, 0, 0);
        assert_eq!(c["todoCounts"]["includingInactive"], zero);
        assert_eq!(c["todoCounts"]["excludingInactive"], zero);
        assert_eq!(c["readingToday"], rt(0, 0, 0, 0, 0));
        assert_eq!(c["readingSummary30"], rs(0, 0, 0, 0, 0));
        // 细颗粒结构在空库下仍完整输出，现有统计 UI 不因缺字段崩溃
        let r = &c["review"];
        assert_eq!(
            r["todayDetail"],
            json!({"answerCount": 0, "answerMillis": 0, "filteredCount": 0, "correctCount": 0, "matureCount": 0, "matureCorrect": 0, "learnCount": 0, "reviewCount": 0, "relearnCount": 0})
        );
        assert_eq!(r["calendar"], json!({}));
        assert_eq!(r["reviews"], json!({"count": {}, "time": {}}));
        let zr = json!({"youngPassed": 0, "youngFailed": 0, "maturePassed": 0, "matureFailed": 0});
        assert_eq!(
            r["trueRetention"],
            json!({"today": zr, "yesterday": zr, "week": zr, "month": zr, "year": zr, "allTime": zr})
        );
        let zh: Vec<Value> = (0..24).map(|_| json!({"total": 0, "correct": 0})).collect();
        assert_eq!(
            r["hourlyBreakdown"],
            json!({"oneMonth": zh, "threeMonths": zh, "oneYear": zh, "allTime": zh})
        );
        let zb = json!({"learning": [0, 0, 0, 0], "young": [0, 0, 0, 0], "mature": [0, 0, 0, 0], "filtered": [0, 0, 0, 0], "durationMs": {"learning": 0, "young": 0, "mature": 0, "filtered": 0}});
        assert_eq!(
            r["answerButtons"],
            json!({"oneMonth": zb, "threeMonths": zb, "oneYear": zb, "allTime": zb})
        );
        assert_eq!(r["daily"], json!([]));
        assert_eq!(r["ratings"], json!([]));
        assert_eq!(r["today"], json!({"review": 0, "learning": 0}));
        assert_eq!(r["studiedDays"], 0);
        let s = &c["snapshot"];
        let zero_cards = cs([0; 8]);
        assert_eq!(
            s["cardCounts"],
            json!({"excludingInactive": zero_cards, "includingInactive": zero_cards})
        );
        assert_eq!(
            s["futureDue"],
            json!({"days": {}, "haveBacklog": false, "dailyLoad": 0})
        );
        let zd = json!({"bins": {}, "median": null, "sampled": false, "total": 0});
        assert_eq!(s["intervals"], zd);
        assert_eq!(s["stability"], zd);
        assert_eq!(s["difficulty"], zd);
        assert_eq!(
            s["retrievability"],
            json!({"unavailable": 0, "bins": {}, "average": null, "estimatedKnown": null, "total": 0})
        );
        assert_eq!(s["addedDays"], json!({"days": {}, "total": 0}));
        let all_args = json!({"now": now, "tz": "Asia/Shanghai", "folderId": "__all__", "days": 0});
        let all = call(db, "mobileStats", all_args)?;
        assert_eq!(all["title"], "全部资料库");
        assert_eq!(all["days"], 1);
        let max_args = json!({"now": now, "tz": "Asia/Shanghai", "days": 999});
        let max = call(db, "mobileStats", max_args)?;
        assert_eq!(max["days"], 365);
        Ok(())
    })
}

fn cs(v: [i64; 8]) -> Value {
    json!({"newCards": v[0], "learn": v[1], "relearn": v[2], "young": v[3], "mature": v[4], "suspended": v[5], "buried": v[6], "total": v[7]})
}

#[path = "mobile_stats_charts_tests.rs"]
mod charts_tests;
