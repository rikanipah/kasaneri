//! 复杂检索（mobileBrowse）隔离回归测试：前缀、布尔组合、子容器、先修阻塞、prop:due 学习日差与分页游标。
use crate::connection::LibraryConn;
use crate::legacy_import::migrate_legacy_snapshot_json;
use crate::mobile::call;
use kn_domain::study_day::{study_history_cutoff_str, TzSpec};
use serde_json::{json, Value};

fn temp_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("kn-mobile-browse-{}", uuid::Uuid::new_v4()))
}

fn ids_of(res: &Value) -> Vec<String> {
    let mut out: Vec<String> = res["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v["id"].as_str().map(String::from))
        .collect();
    out.sort();
    out
}

#[test]
fn prefixes_booleans_subtrees_blocked_and_syntax_errors() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = temp_dir();
    let mut lib = LibraryConn::open(&dir, true)?;
    let now = study_history_cutoff_str(
        "2026-05-11",
        10,
        Some(&TzSpec::Iana("Asia/Shanghai".into())),
    );
    let snap = json!({
        "decks": [
            {"id": "review-deck:default", "parentId": null, "title": "默认牌组", "position": -999999},
            {"id": "review-deck:opt", "parentId": null, "title": "光学", "position": 1},
            {"id": "review-deck:subopt", "parentId": "review-deck:opt", "title": "几何光学", "position": 2}
        ],
        "folders": [
            {"id": "folder:unfiled", "parentId": null, "title": "默认", "position": -999999},
            {"id": "folder:phys", "parentId": null, "title": "物理", "position": 1},
            {"id": "folder:subphys", "parentId": "folder:phys", "title": "力学", "position": 2}
        ],
        "systemFolders": [
            {"id": "system-folder:default", "parentId": null, "title": "默认体系", "position": -999999},
            {"id": "system-folder:sys1", "parentId": null, "title": "体系甲", "position": 1},
            {"id": "system-folder:sys2", "parentId": "system-folder:sys1", "title": "体系子项", "position": 2}
        ],
        "cards": [
            {"id": "c-parent", "kind": "cloze", "title": "折射规律", "content": " Snell ", "answer": "答",
             "folderId": "folder:phys", "deckId": "review-deck:subopt", "enabled": true, "stage": 2,
             "dueAt": now - 1000, "tags": ["物理/光学", "leech"],
             "state": {"state": 2, "reps": 5, "lapses": 3, "finalIntervalDays": 12, "difficulty": 6.2},
             "updatedAt": now - 1000},
            {"id": "c-prereq", "kind": "cloze", "title": "先修未达标", "content": "基础", "answer": "答",
             "folderId": "folder:phys", "deckId": "review-deck:opt", "enabled": true, "stage": 0,
             "dueAt": now - 2000, "tags": [], "updatedAt": now - 2000},
            {"id": "c-hold", "kind": "cloze", "title": "留存卡", "content": "暂停", "answer": "答",
             "folderId": "folder:unfiled", "deckId": "review-deck:opt", "enabled": false, "readingEnabled": false,
             "dueAt": now - 3000, "tags": ["hold"], "updatedAt": now - 3000},
            {"id": "m-sys", "kind": "material", "title": "牛顿定律", "content": "质点动力学",
             "folderId": "folder:subphys", "systemFolderId": "system-folder:sys2",
             "readingEnabled": true, "readingDueAt": now - 1000, "priority": 9,
             "tags": ["物理/力学"], "updatedAt": now - 4000},
            {"id": "t-done", "kind": "topic", "title": "已完成主题", "content": "结题笔记",
             "folderId": "folder:unfiled", "readingEnabled": false, "priority": 2,
             "tags": [], "updatedAt": now - 5000}
        ],
        "prerequisites": [
            {"prerequisiteId": "c-prereq", "dependentId": "c-parent"}
        ]
    });
    migrate_legacy_snapshot_json(&lib.conn, &snap.to_string())?;
    let db = &mut lib.conn;
    let run = |db: &mut rusqlite::Connection, zone: &str, cid: &str, query: &str| {
        call(
            db,
            "mobileBrowse",
            json!({"zone": zone, "containerId": cid, "query": query, "now": now, "tz": "Asia/Shanghai"}),
        )
    };

    let preview = run(db, "review", "", "Snell")?;
    assert_eq!(preview["items"][0]["questionSnippet"], " Snell ");
    assert_eq!(preview["items"][0]["answerSnippet"], "答");
    assert!(run(db, "todo", "", "Snell")?["items"][0]
        .get("answerSnippet")
        .is_none());

    // 快捷前缀 @J / @T / @B / @Z
    assert_eq!(
        ids_of(&run(db, "all", "", "@J")?),
        vec!["c-hold", "c-parent", "c-prereq"]
    );
    assert_eq!(
        ids_of(&run(db, "all", "", "@T@Z")?),
        vec!["m-sys", "t-done"]
    );
    assert_eq!(ids_of(&run(db, "all", "", "@B 留存判断")?), vec!["c-hold"]);
    assert_eq!(ids_of(&run(db, "all", "", "@B leech")?), vec!["c-parent"]);

    // 子容器递归与路径查询（含 ::）
    assert_eq!(
        ids_of(&run(db, "review", "review-deck:opt", "")?),
        vec!["c-hold", "c-parent", "c-prereq"]
    );
    assert_eq!(
        ids_of(&run(db, "todo", "folder:phys", "")?),
        vec!["c-parent", "c-prereq", "m-sys"]
    );
    assert_eq!(
        ids_of(&run(db, "system", "system-folder:sys1", "")?),
        vec!["m-sys"]
    );
    assert_eq!(
        ids_of(&run(db, "all", "", "deck:光学::几何光学")?),
        vec!["c-parent"]
    );
    assert_eq!(
        ids_of(&run(db, "all", "", "folder:体系甲::体系子项")?),
        vec!["m-sys"]
    );

    // 先修阻塞与布尔组合
    let blocked = run(db, "review", "", "is:blocked")?;
    assert_eq!(ids_of(&blocked), vec!["c-parent"]);
    assert_eq!(blocked["items"][0]["blocked"], true);
    assert_eq!(
        ids_of(&run(db, "all", "", "tag:物理 -is:leech")?),
        vec!["m-sys"]
    );
    assert_eq!(
        ids_of(&run(
            db,
            "all",
            "",
            "(is:hold OR is:completed) -is:material"
        )?),
        vec!["c-hold", "t-done"]
    );
    assert_eq!(
        ids_of(&run(db, "all", "", "is:review prop:ivl>=10 prop:reps>=5")?),
        vec!["c-parent"]
    );
    assert_eq!(
        ids_of(&run(db, "all", "", "prop:priority>=8")?),
        vec!["m-sys"]
    );
    assert_eq!(
        ids_of(&run(db, "all", "", "is:due")?),
        vec!["c-prereq", "m-sys"]
    );

    // 非法语法返回 error 字段而非报错中断
    let bad = run(db, "all", "", "prop:ivl>=abc")?;
    assert!(bad["error"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(bad["totalCount"], 0);
    let bad2 = run(db, "all", "", "(tag:物理")?;
    assert!(bad2["error"].as_str().is_some_and(|s| !s.is_empty()));

    // 游标连续分页无重无漏
    let mut seen = Vec::new();
    let mut after_sort: Option<i64> = None;
    let mut after_nid: Option<i64> = None;
    loop {
        let page = call(
            db,
            "mobileBrowse",
            json!({"zone": "all", "query": "", "limit": 2, "afterSort": after_sort, "afterNid": after_nid, "now": now, "tz": "Asia/Shanghai"}),
        )?;
        assert_eq!(page["totalCount"], 5);
        for item in page["items"].as_array().into_iter().flatten() {
            seen.push(item["id"].as_str().unwrap_or_default().to_string());
        }
        if page["hasMore"] != true {
            break;
        }
        after_sort = page["nextCursor"]["sort"].as_i64();
        after_nid = page["nextCursor"]["nid"].as_i64();
    }
    assert_eq!(seen.len(), 5);
    seen.sort();
    assert_eq!(
        seen,
        vec!["c-hold", "c-parent", "c-prereq", "m-sys", "t-done"]
    );

    drop(lib);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

#[test]
fn prop_due_and_date_filters_follow_study_and_actual_days_with_dst(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir();
    let mut lib = LibraryConn::open(&dir, true)?;
    let shanghai = TzSpec::Iana("Asia/Shanghai".into());
    let at0400 = study_history_cutoff_str("2026-05-11", 4, Some(&shanghai));
    let at0359 = at0400 - 60_000;
    let at0405 = at0400 + 5 * 60_000;
    let next0355 = study_history_cutoff_str("2026-05-12", 4, Some(&shanghai)) - 5 * 60_000;
    let snap = json!({
        "settings": {"dayStartHour": 4, "actualDayStartHour": 0},
        "cards": [
            {"id": "c-0359", "kind": "cloze", "title": "切点前", "enabled": true, "dueAt": at0359},
            {"id": "c-0400", "kind": "cloze", "title": "切点整", "enabled": true, "dueAt": at0400},
            {"id": "t-next0355", "kind": "topic", "title": "同日23h50m", "readingEnabled": true, "readingDueAt": next0355},
            {"id": "c-paused", "kind": "cloze", "title": "暂停检测卡", "enabled": false, "readingEnabled": true, "dueAt": at0400, "readingDueAt": at0400},
            {"id": "t-hold", "kind": "topic", "title": "留存主题卡", "readingEnabled": true, "readingDueAt": at0400, "tags": ["hold"]}
        ]
    });
    migrate_legacy_snapshot_json(&lib.conn, &snap.to_string())?;
    let db = &mut lib.conn;
    let q = |db: &mut rusqlite::Connection, query: &str, now: i64, tz: &str| {
        call(
            db,
            "mobileBrowse",
            json!({"zone": "all", "query": query, "now": now, "tz": tz}),
        )
    };

    // 03:59 查询 04:00 得 +1，04:00 再查得 0；04:00 查 03:59 得 -1；排除暂停检测卡与留存卡
    assert_eq!(
        ids_of(&q(db, "prop:due=1", at0359, "Asia/Shanghai")?),
        vec!["c-0400", "t-next0355"]
    );
    assert_eq!(
        ids_of(&q(db, "prop:due=0", at0359, "Asia/Shanghai")?),
        vec!["c-0359"]
    );
    assert_eq!(
        ids_of(&q(db, "prop:due=0", at0400, "Asia/Shanghai")?),
        vec!["c-0400", "t-next0355"]
    );
    assert_eq!(
        ids_of(&q(db, "prop:due=-1", at0400, "Asia/Shanghai")?),
        vec!["c-0359"]
    );
    // 相隔 23h50m 同学习日仍为 prop:due=0
    assert_eq!(
        ids_of(&q(db, "prop:due=0", at0405, "Asia/Shanghai")?),
        vec!["c-0400", "t-next0355"]
    );
    assert_eq!(
        ids_of(&q(db, "prop:due=1", at0405, "Asia/Shanghai")?),
        Vec::<String>::new()
    );

    // 自定义日切：dayStartHour=6, actualDayStartHour=2，验证 rated: 走学习日、added:/edited: 走实际日
    let t0500 = study_history_cutoff_str("2026-05-11", 5, Some(&shanghai));
    let t0300 = study_history_cutoff_str("2026-05-11", 3, Some(&shanghai));
    let t0700 = study_history_cutoff_str("2026-05-11", 7, Some(&shanghai));
    db.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('studySettings',?1)",
        [json!({"dayStartHour": 6, "actualDayStartHour": 2}).to_string()],
    )?;
    db.execute(
        "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
         VALUES('ev-rated','c-0400',?1,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}')",
        [t0500],
    )?;
    db.execute(
        "UPDATE nodes SET created_at=?1, updated_at=?1 WHERE id='c-0400'",
        [crate::connection::format_iso_utc(t0300)],
    )?;
    // 07:00 时学习日起点 06:00，故 05:00 评分属于上一学习日（rated:1 不中，rated:2 中）
    assert_eq!(
        ids_of(&q(db, "rated:1", t0700, "Asia/Shanghai")?),
        Vec::<String>::new()
    );
    assert_eq!(
        ids_of(&q(db, "rated:2:3", t0700, "Asia/Shanghai")?),
        vec!["c-0400"]
    );
    // 07:00 时实际日起点 02:00，故 03:00 新增/编辑属于当前实际日（added:1 / edited:1 均命中）
    assert!(ids_of(&q(db, "added:1", t0700, "Asia/Shanghai")?).contains(&"c-0400".to_string()));
    assert!(ids_of(&q(db, "edited:1", t0700, "Asia/Shanghai")?).contains(&"c-0400".to_string()));

    // 纽约夏令时：春季 23h 得 +1，秋季 24h59m 得 0
    let ny = TzSpec::Iana("America/New_York".into());
    db.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('studySettings',?1)",
        [json!({"dayStartHour": 4, "actualDayStartHour": 0}).to_string()],
    )?;
    let spring_now = study_history_cutoff_str("2026-03-07", 4, Some(&ny));
    let spring_next = study_history_cutoff_str("2026-03-08", 4, Some(&ny));
    let fall_now = study_history_cutoff_str("2026-10-31", 4, Some(&ny));
    let fall_same = study_history_cutoff_str("2026-11-01", 4, Some(&ny)) - 60_000;
    db.execute(
        "UPDATE review_cards SET due_at=?1 WHERE node_id='c-0400'",
        [spring_next],
    )?;
    assert_eq!(
        ids_of(&q(db, "prop:due=1", spring_now, "America/New_York")?),
        vec!["c-0400"]
    );
    db.execute(
        "UPDATE review_cards SET due_at=?1 WHERE node_id='c-0400'",
        [fall_same],
    )?;
    assert_eq!(
        ids_of(&q(db, "prop:due=0", fall_now, "America/New_York")?),
        vec!["c-0400"]
    );

    drop(lib);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}
