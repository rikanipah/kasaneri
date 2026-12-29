//! mobileMemoryTree / mobileSetRelatedEdge / mobileRemoveRelatedEdge / mobileSetPrerequisite / mobileChangeCardKind 单元测试。
use crate::connection::LibraryConn;
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use kn_kernel::KnResult;
use rusqlite::types::FromSql;
use rusqlite::{Connection, Params};
use serde_json::{json, Value};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
const TZ: &str = "Asia/Shanghai";
const TREE: &str = "mobileMemoryTree";
const SET_REL: &str = "mobileSetRelatedEdge";
const DEL_REL: &str = "mobileRemoveRelatedEdge";
const PREREQ: &str = "mobileSetPrerequisite";
const KIND: &str = "mobileChangeCardKind";
const CNT_DEPS: &str = "SELECT count(*) FROM card_dependency_overrides";
const REL_ROLE: &str = "SELECT related_role FROM card_relations WHERE parent_id='k1' AND child_id='k2' AND kind='related'";
const SC_FOLDER: &str = "SELECT folder_id FROM system_cards WHERE node_id='k1'";
const SC_COUNT: &str = "SELECT count(*) FROM system_cards WHERE node_id=?1";
const SC_PARENT: &str = "SELECT parent_card_id FROM system_cards WHERE node_id=?1";
const RC_EN: &str = "SELECT enabled FROM review_cards WHERE node_id='k1'";
const RC_ALG: &str = "SELECT algorithm FROM review_cards WHERE node_id='m1'";
const RC_VER: &str = "SELECT algorithm_version FROM review_cards WHERE node_id='m1'";
const RC_EN_M1: &str = "SELECT enabled FROM review_cards WHERE node_id='m1'";
const RC_STAGE: &str = "SELECT stage FROM review_cards WHERE node_id='m1'";
const RC_DECK: &str = "SELECT review_deck_id FROM review_cards WHERE node_id='m1'";
const RS_EN: &str = "SELECT enabled FROM reading_state WHERE node_id='k1'";
const RS_EL: &str = "SELECT eligible FROM reading_state WHERE node_id='k1'";
const RS_IVL: &str = "SELECT interval_ms FROM reading_state WHERE node_id='k1'";
const RS_REPS: &str = "SELECT reps FROM reading_state WHERE node_id='k1'";
const RS_BUR: &str = "SELECT buried_until FROM reading_state WHERE node_id='k1'";
const RS_LAST: &str = "SELECT last_read_at FROM reading_state WHERE node_id='k1'";
const RS_DUE: &str = "SELECT due_at FROM reading_state WHERE node_id='k1'";
const PENDING: &str = "SELECT count(*) FROM settings WHERE key='readingPendingGrade:k1'";
const SET_PENDING: &str =
    "INSERT OR REPLACE INTO settings(key,value) VALUES('readingPendingGrade:k1','3')";
const SET_POINTS: &str =
    "INSERT OR REPLACE INTO settings(key,value) VALUES('cardReadingPoints:k1','[{\"id\":\"p1\"}]')";
const DEL_POINTS: &str = "DELETE FROM settings WHERE key='cardReadingPoints:k1'";
const SYS_P1_P2: &str = "UPDATE system_cards SET parent_card_id='p1' WHERE node_id='p2'";
const SYS_P1_P3: &str = "UPDATE system_cards SET parent_card_id='p1' WHERE node_id='p3'";
const SYS_P2_P4: &str = "UPDATE system_cards SET parent_card_id='p2' WHERE node_id='p4'";
const SYS_M1_M2: &str = "UPDATE system_cards SET parent_card_id='m1' WHERE node_id='m2'";
const SYS_M3_M2: &str = "UPDATE system_cards SET parent_card_id='m3' WHERE node_id='m2'";
const NODE_P1_P2: &str = "UPDATE nodes SET parent_id='p1' WHERE id='p2'";
const NODE_P2_P4: &str = "UPDATE nodes SET parent_id='p2' WHERE id='p4'";
const NODE_P1_P3: &str = "UPDATE nodes SET parent_id='p1' WHERE id='p3'";
const HOLD_P1: &str = "INSERT INTO node_tags(node_id,tag) VALUES('p1','hold')";
const HOLD_H1: &str = "INSERT INTO node_tags(node_id,tag) VALUES('h1','hold')";

fn run(f: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
    let dir = std::env::temp_dir().join(format!("kn-mobile-rel-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}
fn save(db: &mut Connection, id: &str, kind: &str, answer: &str) -> TestResult {
    let args = json!({"id":id,"kind":kind,"title":id,"parentId":"folder:unfiled","folderId":"folder:unfiled","content":format!("正文{id}"),"answer":answer,"tags":[],"updatedAt":NOW});
    call(db, "mobileCardSave", args)?;
    Ok(())
}
fn related(db: &mut Connection, card: &str, target: &str, role: Value) -> KnResult<Value> {
    let args = json!({"cardId":card,"targetId":target,"role":role});
    call(db, SET_REL, args)
}
fn unrelate(db: &mut Connection, card: &str, target: &str) -> KnResult<Value> {
    let args = json!({"cardId":card,"targetId":target});
    call(db, DEL_REL, args)
}
fn tree(db: &mut Connection, id: &str, branch: &str) -> KnResult<Value> {
    call(db, TREE, json!({"id":id,"branch":branch}))
}
fn prereq(db: &mut Connection, dep: &str, pre: &str, on: bool) -> KnResult<Value> {
    let args = json!({"dependentId":dep,"prerequisiteId":pre,"enabled":on});
    call(db, PREREQ, args)
}
fn kind(db: &mut Connection, id: &str, target: &str) -> KnResult<Value> {
    call(db, KIND, json!({"id":id,"targetKind":target,"now":NOW}))
}
fn kind_tz(db: &mut Connection, id: &str, target: &str) -> KnResult<Value> {
    let args = json!({"id":id,"targetKind":target,"now":NOW,"tz":TZ});
    call(db, KIND, args)
}
fn one<T: FromSql>(db: &Connection, sql: &str, p: impl Params) -> rusqlite::Result<T> {
    db.query_row(sql, p, |r| r.get(0))
}
fn len(t: &Value) -> usize {
    t["tree"]["rows"].as_array().map_or(0, Vec::len)
}
fn check(t: &Value, want: &[(&str, &str, i64)]) {
    let rows = t["tree"]["rows"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let got: Vec<(String, String, i64)> = rows
        .iter()
        .map(|r| {
            let id = r["id"].as_str().unwrap_or_default().to_owned();
            let role = r["role"].as_str().unwrap_or_default().to_owned();
            (id, role, r["depth"].as_i64().unwrap_or(-1))
        })
        .collect();
    let want: Vec<(String, String, i64)> = want
        .iter()
        .map(|(i, r, d)| ((*i).to_owned(), (*r).to_owned(), *d))
        .collect();
    assert_eq!(got, want);
}
fn inv(db: &Connection) -> TestResult {
    let report = assert_all_db_invariants(db)?;
    assert!(report.ok, "不变量违例：{:?}", report.violations);
    Ok(())
}

#[test]
fn related_edge_roles_reverse_and_hold_filter() -> TestResult {
    run(|db| {
        for id in ["a", "b", "c"] {
            save(db, id, "material", "")?;
        }
        let res = related(db, "a", "b", json!("parent"))?;
        assert_eq!(res["ok"], true);
        check(&res, &[("a", "current", 0), ("b", "parent", 1)]);
        assert_eq!(res["tree"]["rows"][1]["arrow"], true);
        let t = tree(db, "b", "related")?;
        check(&t, &[("b", "current", 0), ("a", "child", 1)]);
        let res = related(db, "a", "b", json!("child"))?;
        check(&res, &[("a", "current", 0), ("b", "child", 1)]);
        let t = tree(db, "b", "related")?;
        check(&t, &[("b", "current", 0), ("a", "parent", 1)]);
        let res = related(db, "b", "a", json!("sibling"))?;
        check(&res, &[("b", "current", 0), ("a", "sibling", 1)]);
        let res = related(db, "a", "b", json!(null))?;
        check(&res, &[("a", "current", 0), ("b", "related", 1)]);
        let t = tree(db, "b", "related")?;
        check(&t, &[("b", "current", 0), ("a", "related", 1)]);
        db.execute("INSERT INTO node_tags(node_id,tag) VALUES('b','hold')", [])?;
        let t = tree(db, "a", "related")?;
        assert_eq!(len(&t), 1);
        related(db, "a", "c", json!("sibling"))?;
        let t = tree(db, "a", "related")?;
        assert_eq!(len(&t), 2);
        db.execute("DELETE FROM node_tags WHERE node_id='b' AND tag='hold'", [])?;
        let t = tree(db, "a", "related")?;
        assert_eq!(len(&t), 3);
        let res = unrelate(db, "a", "b")?;
        assert_eq!(res["ok"], true);
        assert_eq!(len(&res), 2);
        assert!(related(db, "a", "a", json!(null)).is_err());
        assert!(related(db, "a", "missing", json!(null)).is_err());
        assert!(related(db, "a", "b", json!("boss")).is_err());
        assert!(unrelate(db, "a", "").is_err());
        inv(db)
    })
}

#[test]
fn prerequisite_enable_cycle_disable_and_tree() -> TestResult {
    run(|db| {
        save(db, "c1", "cloze", "答案")?;
        save(db, "c2", "cloze", "")?;
        save(db, "m1", "material", "")?;
        let res = prereq(db, "c1", "c2", true)?;
        assert_eq!(res["ok"], true);
        let t = tree(db, "c1", "prerequisite")?;
        check(&t, &[("c1", "current", 0), ("c2", "child", 1)]);
        assert_eq!(t["tree"]["rows"][1]["prerequisiteDirection"], "requires");
        let t = tree(db, "c2", "prerequisite")?;
        check(&t, &[("c1", "parent", 0), ("c2", "current", 1)]);
        assert_eq!(t["tree"]["rows"][0]["prerequisiteDirection"], "requiredBy");
        prereq(db, "c1", "c2", true)?;
        assert_eq!(one::<i64>(db, CNT_DEPS, [])?, 1);
        assert!(prereq(db, "c2", "c1", true).is_err());
        assert_eq!(one::<i64>(db, CNT_DEPS, [])?, 1);
        assert!(prereq(db, "m1", "c2", true).is_err());
        assert!(prereq(db, "c1", "c1", true).is_err());
        let off = prereq(db, "c1", "c2", false)?;
        assert_eq!(off["ok"], true);
        check(&off, &[("c1", "current", 0)]);
        assert_eq!(one::<i64>(db, CNT_DEPS, [])?, 0);
        inv(db)
    })
}

#[test]
fn kind_change_cloze_to_material_merges_and_converts() -> TestResult {
    run(|db| {
        save(db, "k1", "cloze", "答案是42")?;
        save(db, "k2", "cloze", "")?;
        prereq(db, "k1", "k2", true)?;
        db.execute(SET_PENDING, [])?;
        db.execute(SET_POINTS, [])?;
        assert!(kind_tz(db, "k1", "material").is_err());
        db.execute(DEL_POINTS, [])?;
        let res = kind_tz(db, "k1", "material")?;
        assert_eq!(res["card"]["kind"], "material");
        assert_eq!(res["card"]["content"], "正文k1\n\n---\n\n答案是42");
        assert_eq!(res["card"]["answer"], "");
        assert_eq!(one::<i64>(db, CNT_DEPS, [])?, 0);
        let role: Option<String> = one(db, REL_ROLE, [])?;
        assert_eq!(role.as_deref(), Some("child"));
        let sys: Option<String> = one(db, SC_FOLDER, [])?;
        assert_eq!(sys.as_deref(), Some("system-folder:default"));
        assert_eq!(one::<i64>(db, RC_EN, [])?, 0);
        assert_eq!(one::<i64>(db, RS_EN, [])?, 1);
        assert_eq!(one::<i64>(db, RS_EL, [])?, 1);
        assert_eq!(one::<i64>(db, RS_IVL, [])?, 0);
        assert_eq!(one::<i64>(db, RS_REPS, [])?, 0);
        assert_eq!(one::<i64>(db, RS_BUR, [])?, 0);
        assert_eq!(one::<Option<i64>>(db, RS_LAST, [])?, None);
        let tz = TzSpec::Iana(TZ.to_owned());
        let due = offset_study_day_start(NOW, 4, 0, Some(&tz))?;
        assert_eq!(one::<i64>(db, RS_DUE, [])?, due);
        assert_eq!(one::<i64>(db, PENDING, [])?, 0);
        let same = kind(db, "k1", "material")?;
        assert_eq!(same["card"]["kind"], "material");
        inv(db)
    })
}

#[test]
fn kind_change_material_topic_cloze_and_hold_rejected() -> TestResult {
    run(|db| {
        save(db, "m1", "material", "")?;
        save(db, "m2", "material", "")?;
        db.execute(SYS_M1_M2, [])?;
        let res = kind(db, "m1", "topic")?;
        assert_eq!(res["card"]["kind"], "topic");
        assert_eq!(one::<i64>(db, SC_COUNT, ["m1"])?, 0);
        let p: Option<String> = one(db, SC_PARENT, ["m2"])?;
        assert_eq!(p, None);
        let res = kind(db, "m1", "cloze")?;
        assert_eq!(res["card"]["kind"], "cloze");
        assert_eq!(one::<String>(db, RC_ALG, [])?, "fsrs");
        assert_eq!(one::<String>(db, RC_VER, [])?, "ts-fsrs/6.0.0:FSRS-6");
        assert_eq!(one::<i64>(db, RC_EN_M1, [])?, 0);
        assert_eq!(one::<i64>(db, RC_STAGE, [])?, 0);
        assert_eq!(one::<String>(db, RC_DECK, [])?, "review-deck:default");
        save(db, "m3", "material", "")?;
        db.execute(SYS_M3_M2, [])?;
        let res = kind(db, "m3", "cloze")?;
        assert_eq!(res["card"]["kind"], "cloze");
        let p: Option<String> = one(db, SC_PARENT, ["m2"])?;
        assert_eq!(p, None);
        save(db, "h1", "material", "")?;
        db.execute(HOLD_H1, [])?;
        assert!(kind(db, "h1", "topic").is_err());
        assert!(kind(db, "h1", "material").is_err());
        assert!(kind(db, "m1", "boss").is_err());
        inv(db)
    })
}

#[test]
fn memory_tree_system_and_todo_branches() -> TestResult {
    run(|db| {
        for id in ["p1", "p2", "p3", "p4"] {
            save(db, id, "material", "")?;
        }
        db.execute(SYS_P1_P2, [])?;
        db.execute(SYS_P1_P3, [])?;
        db.execute(SYS_P2_P4, [])?;
        let t = tree(db, "p4", "system")?;
        check(
            &t,
            &[
                ("p1", "parent", 0),
                ("p2", "parent", 1),
                ("p4", "current", 2),
            ],
        );
        let t = tree(db, "p2", "system")?;
        check(
            &t,
            &[
                ("p1", "parent", 0),
                ("p2", "current", 1),
                ("p4", "child", 2),
                ("p3", "sibling", 1),
            ],
        );
        db.execute(NODE_P1_P2, [])?;
        db.execute(NODE_P2_P4, [])?;
        db.execute(NODE_P1_P3, [])?;
        let t = tree(db, "p4", "todo")?;
        check(
            &t,
            &[
                ("p1", "parent", 0),
                ("p2", "parent", 1),
                ("p4", "current", 2),
            ],
        );
        db.execute(HOLD_P1, [])?;
        let t = tree(db, "p4", "todo")?;
        check(&t, &[("p2", "parent", 0), ("p4", "current", 1)]);
        let t = tree(db, "missing", "todo")?;
        assert_eq!(t["tree"]["rows"], json!([]));
        inv(db)
    })
}

const RS_ROW: &str = "SELECT enabled,eligible,due_at,interval_ms,reps,last_read_at,revision,folder_id FROM reading_state WHERE node_id=?1";
const RC_ROW: &str = "SELECT enabled,eligible,stage FROM review_cards WHERE node_id=?1";
const INS_STALE_RC: &str = "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id,folder_id,node_alive_cloze,eligible) VALUES(?1,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',?2,1,0,?2,2,'review-deck:default','folder:unfiled',1,1)";

type ReadingRow = (i64, i64, i64, i64, i64, Option<i64>, i64, Option<String>);

fn reading(db: &Connection, id: &str) -> Result<Option<ReadingRow>, Box<dyn std::error::Error>> {
    use rusqlite::OptionalExtension;
    Ok(db
        .query_row(RS_ROW, [id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })
        .optional()?)
}

fn review_row(db: &Connection, id: &str) -> Result<(i64, i64, i64), Box<dyn std::error::Error>> {
    Ok(db.query_row(RC_ROW, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?)
}

fn todo_ids(db: &mut Connection, now: i64) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let args = json!({"now": now, "dayStartHour": 4, "tz": TZ, "newCardSortBaseDays": 1});
    let res = call(db, "mobileTodoQueue", args)?;
    Ok(res["items"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|i| i["id"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default())
}

#[test]
fn kind_change_topic_to_cloze_keeps_todo_schedule_without_double_queue() -> TestResult {
    run(|db| {
        save(db, "t1", "topic", "")?;
        db.execute("UPDATE reading_state SET due_at=?2,interval_ms=43200000,reps=2,last_read_at=?3,buried_until=0,revision=7 WHERE node_id='t1'", rusqlite::params![0, NOW - 1000, NOW - 5000])?;
        let before = reading(db, "t1")?.ok_or("缺少待办排程行")?;
        assert_eq!(
            before,
            (
                1,
                1,
                NOW - 1000,
                43_200_000,
                2,
                Some(NOW - 5000),
                7,
                Some("folder:unfiled".into())
            )
        );
        assert!(todo_ids(db, NOW)?.contains(&"t1".to_string()));

        let res = kind_tz(db, "t1", "cloze")?;
        assert_eq!(res["card"]["kind"], "cloze");
        // 转入检测卡：登记 FSRS-6 但不自动加入复习，复习行 enabled=0、eligible=1（存活检测卡）
        assert_eq!(review_row(db, "t1")?, (0, 1, 0));
        // 待办内互转保留原待办排程，不被清理或重置
        assert_eq!(reading(db, "t1")?, Some(before));
        assert_eq!(
            one::<i64>(
                db,
                "SELECT count(*) FROM reading_state WHERE node_id='t1'",
                []
            )?,
            1
        );
        assert!(todo_ids(db, NOW)?.contains(&"t1".to_string()));

        // 待办统计：普通检测卡归常规待办，复习统计计为暂停（未入复习），不存在双队列
        let st = call(db, "mobileStats", json!({"now": NOW, "tz": TZ}))?;
        assert_eq!(
            st["charts"]["todoCounts"]["excludingInactive"]["regular"],
            1
        );
        assert_eq!(st["charts"]["todoCounts"]["excludingInactive"]["total"], 1);
        assert_eq!(st["summary"]["pushing"], 1);
        assert_eq!(st["summary"]["suspended"], 1);
        assert_eq!(st["summary"]["learned"], 0);

        // 已完成的主题卡转检测卡仍为已完成，不自动回到待办推送
        save(db, "t2", "topic", "")?;
        db.execute("UPDATE reading_state SET enabled=0 WHERE node_id='t2'", [])?;
        db.execute("INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES('d2','t2',?1,'dismiss','{}','{}',NULL)", [NOW - 1000])?;
        kind_tz(db, "t2", "cloze")?;
        assert_eq!(reading(db, "t2")?.map(|r| r.0), Some(0));
        let st2 = call(db, "mobileStats", json!({"now": NOW, "tz": TZ}))?;
        assert_eq!(
            st2["charts"]["todoCounts"]["excludingInactive"]["completed"],
            1
        );
        assert_eq!(
            st2["charts"]["todoCounts"]["excludingInactive"]["regular"],
            1
        );
        assert!(!todo_ids(db, NOW)?.contains(&"t2".to_string()));

        // 主题卡残留 review enabled=1（异常旧数据）时转检测卡必须停用复习并恢复待办资格
        save(db, "t3", "topic", "")?;
        db.execute(INS_STALE_RC, rusqlite::params!["t3", NOW])?;
        assert_eq!(review_row(db, "t3")?.0, 1);
        kind_tz(db, "t3", "cloze")?;
        assert_eq!(review_row(db, "t3")?, (0, 1, 2));
        let r3 = reading(db, "t3")?.ok_or("缺少待办排程行")?;
        assert_eq!((r3.0, r3.1), (1, 1));
        inv(db)
    })
}

#[test]
fn kind_change_cloze_without_reading_state_restores_todo_row() -> TestResult {
    use crate::legacy_import::migrate_legacy_snapshot_json;
    run(|db| {
        let snap = json!({"settings": {"dayStartHour": 4},
        "folders": [{"id": "folder:unfiled", "parentId": null, "title": "默认", "position": -999999}],
        "decks": [{"id": "review-deck:default", "parentId": null, "title": "默认牌组", "position": 0}],
        "cards": [
            {"id": "p1", "kind": "cloze", "title": "待办暂停", "folderId": "folder:unfiled", "deckId": "review-deck:default", "enabled": false, "stage": 2, "dueAt": NOW, "tags": []},
            {"id": "p2", "kind": "cloze", "title": "未入复习", "folderId": "folder:unfiled", "deckId": "review-deck:default", "enabled": false, "stage": 0, "dueAt": NOW, "tags": []}
        ]});
        migrate_legacy_snapshot_json(db, &snap.to_string())?;
        assert_eq!(reading(db, "p1")?, None);
        assert_eq!(reading(db, "p2")?, None);
        let tz = TzSpec::Iana(TZ.to_owned());
        let due = offset_study_day_start(NOW, 4, 0, Some(&tz))?;

        // 缺待办排程行的检测卡转主题卡：补建启用的待办行，立即参与待办队列
        let res = kind_tz(db, "p1", "topic")?;
        assert_eq!(res["card"]["kind"], "topic");
        assert_eq!(
            reading(db, "p1")?,
            Some((1, 1, due, 0, 0, None, 0, Some("folder:unfiled".into())))
        );
        assert_eq!(review_row(db, "p1")?.0, 0);
        assert!(todo_ids(db, NOW)?.contains(&"p1".to_string()));

        // 再转回检测卡：待办行保留，不自动加入复习
        kind_tz(db, "p1", "cloze")?;
        assert_eq!(review_row(db, "p1")?, (0, 1, 2));
        assert_eq!(
            reading(db, "p1")?.map(|r| (r.0, r.1, r.2)),
            Some((1, 1, due))
        );

        // 主题卡缺待办行时转检测卡：同样补建启用行，保持待办状态
        save(db, "t4", "topic", "")?;
        db.execute("DELETE FROM reading_state WHERE node_id='t4'", [])?;
        kind_tz(db, "t4", "cloze")?;
        assert_eq!(review_row(db, "t4")?, (0, 1, 0));
        assert_eq!(
            reading(db, "t4")?,
            Some((1, 1, due, 0, 0, None, 0, Some("folder:unfiled".into())))
        );
        let q = call(
            db,
            "mobileTodoQueue",
            json!({"now": NOW, "dayStartHour": 4, "tz": TZ, "newCardSortBaseDays": 1}),
        )?;
        assert_eq!(q["count"], 2);
        inv(db)
    })
}

#[cfg(test)]
#[path = "mobile_relations_graph_tests.rs"]
mod graph_tests;
