//! 移动端回收站操作单元测试。
use crate::connection::{format_iso_utc, LibraryConn};
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
const DAY: i64 = 86_400_000;
const NP: &str = "SELECT parent_id FROM nodes WHERE id=?1";
const NF: &str = "SELECT folder_id FROM nodes WHERE id=?1";
const ND: &str = "SELECT deleted_at FROM nodes WHERE id=?1";

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-trash-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn err(res: KnResult<Value>) -> String {
    match res {
        Err(KnError::InvalidInput(msg)) => msg,
        other => format!("非预期结果：{other:?}"),
    }
}

fn ok_inv(db: &Connection) -> TR<()> {
    let report = assert_all_db_invariants(db)?;
    assert!(report.ok, "不变量违规：{:?}", report.violations);
    Ok(())
}

fn trash(db: &mut Connection, action: &str, value: Option<&str>, now: i64) -> KnResult<Value> {
    let mut args = json!({"action": action, "now": now});
    if let Some(v) = value {
        args["value"] = json!(v);
    }
    call(db, "mobileTrash", args)
}

fn folder(db: &mut Connection, title: &str) -> TR<String> {
    let args = json!({"zone":"todo","parentId":null,"title":title,"now":NOW});
    let res = call(db, "mobileZoneCreate", args)?;
    Ok(res["id"].as_str().ok_or("缺少 id")?.to_owned())
}

fn save(db: &mut Connection, id: &str, kind: &str, parent: &str) -> TR<()> {
    let args = json!({"id":id,"kind":kind,"title":id,"parentId":parent,
        "folderId":parent,"tags":["t"],"updatedAt":NOW});
    call(db, "mobileCardSave", args)?;
    Ok(())
}

fn child(db: &mut Connection, id: &str, parent: &str) -> TR<()> {
    let args =
        json!({"zone":"todo","id":id,"folder":false,"target":parent,"mode":"child","now":NOW});
    call(db, "mobileMoveNode", args)?;
    Ok(())
}

fn cnt(db: &Connection, sql: &str) -> TR<i64> {
    Ok(db.query_row(sql, [], |r| r.get(0))?)
}

fn txt(db: &Connection, sql: &str, id: &str) -> TR<Option<String>> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn move_json(id: &str, single: bool) -> String {
    json!({"id": id, "single": single}).to_string()
}

#[test]
fn move_single_branch_list_and_pending() -> TR<()> {
    run(|db| {
        let f1 = folder(db, "F1")?;
        for id in ["a", "p", "q"] {
            save(db, id, "topic", &f1)?;
        }
        save(db, "b", "material", &f1)?;
        save(db, "c", "cloze", &f1)?;
        child(db, "q", "p")?;
        child(db, "c", "b")?;
        let bad = move_json("folder:unfiled", true);
        assert_eq!(
            err(trash(db, "trashMove", Some(&bad), NOW)),
            "默认文件夹不能删除"
        );
        trash(db, "trashMove", Some(&move_json("a", true)), NOW)?;
        assert_eq!(
            txt(db, ND, "a")?.as_deref(),
            Some(format_iso_utc(NOW).as_str())
        );
        const RS_A: &str = "SELECT count(*) FROM reading_state WHERE node_id='a' AND enabled=0";
        assert_eq!(cnt(db, RS_A)?, 1);
        trash(db, "trashMove", Some(&move_json("p", true)), NOW + 1)?;
        assert_eq!(txt(db, NP, "q")?.as_deref(), Some(f1.as_str()));
        assert_eq!(txt(db, NF, "q")?.as_deref(), Some(f1.as_str()));
        trash(db, "trashMove", Some(&move_json("b", false)), NOW + 2)?;
        const RC_C: &str = "SELECT count(*) FROM review_cards WHERE node_id='c' AND enabled=0";
        assert_eq!(cnt(db, RC_C)?, 1);
        assert!(txt(db, ND, "c")?.is_some());
        assert_eq!(cnt(db, "SELECT count(*) FROM trash WHERE node_id='c'")?, 0);
        let pending = call(db, "mobileTrashPending", json!({}))?;
        assert_eq!(pending, json!({"pending": true, "count": 3}));
        let listed = trash(db, "trashList", None, NOW + 4)?;
        assert_eq!(listed["days"], 7);
        let items = listed["items"].as_array().ok_or("缺少列表")?;
        assert_eq!(items.len(), 3);
        let b_item = items.iter().find(|i| i["id"] == "b").ok_or("缺少 b")?;
        assert_eq!(b_item["nodeId"], "b");
        assert_eq!(b_item["title"], "b");
        assert_eq!(b_item["kind"], "material");
        assert_eq!(b_item["parentId"], f1.as_str());
        assert_eq!(b_item["childCount"], 1);
        assert_eq!(b_item["deletedAt"], NOW + 2);
        let a_item = items.iter().find(|i| i["id"] == "a").ok_or("缺少 a")?;
        assert_eq!(a_item["childCount"], 0);
        assert_eq!(a_item["deletedAt"], NOW);
        ok_inv(db)
    })
}

#[test]
fn restore_parent_fallback_and_subtree() -> TR<()> {
    run(|db| {
        let f1 = folder(db, "F1")?;
        save(db, "a", "topic", &f1)?;
        save(db, "b", "topic", &f1)?;
        trash(db, "trashMove", Some(&move_json("a", true)), NOW)?;
        let restore_json = json!({"id":"a"}).to_string();
        let restored = trash(db, "trashRestore", Some(&restore_json), NOW + 1)?;
        assert_eq!(
            restored,
            json!({"ok": true, "parentId": f1.as_str(), "title": "a"})
        );
        assert_eq!(txt(db, NP, "a")?.as_deref(), Some(f1.as_str()));
        assert_eq!(txt(db, NF, "a")?.as_deref(), Some(f1.as_str()));
        trash(db, "trashMove", Some(&move_json("b", true)), NOW + 2)?;
        trash(db, "trashMove", Some(&move_json(&f1, false)), NOW + 3)?;
        assert_eq!(
            err(trash(db, "trashRestore", Some("missing"), NOW + 4)),
            "回收站里没有这个项目"
        );
        let restored_b = trash(db, "trashRestore", Some("b"), NOW + 4)?;
        let recovery = restored_b["parentId"].as_str().ok_or("未创建恢复目录")?;
        assert_eq!(txt(db, NP, recovery)?.as_deref(), Some("folder:unfiled"));
        assert_eq!(
            txt(db, "SELECT title FROM nodes WHERE id=?1", recovery)?.as_deref(),
            Some("恢复")
        );
        assert_eq!(txt(db, NP, "b")?.as_deref(), Some(recovery));
        assert_eq!(txt(db, NF, "b")?.as_deref(), Some(recovery));
        let restored_f1 = trash(db, "trashRestore", Some(&f1), NOW + 5)?;
        assert_eq!(restored_f1["parentId"], Value::Null);
        let f2 = folder(db, "F2")?;
        save(db, "c", "topic", &f2)?;
        save(db, "d", "cloze", &f2)?;
        child(db, "d", "c")?;
        trash(db, "trashMove", Some(&move_json(&f2, false)), NOW + 6)?;
        assert!(txt(db, ND, "d")?.is_some());
        let restored_f2 = trash(db, "trashRestore", Some(&f2), NOW + 7)?;
        assert_eq!(restored_f2["parentId"], Value::Null);
        assert!(txt(db, ND, "c")?.is_none());
        assert!(txt(db, ND, "d")?.is_none());
        assert_eq!(txt(db, NF, "c")?.as_deref(), Some(f2.as_str()));
        assert_eq!(txt(db, NF, "d")?.as_deref(), Some(f2.as_str()));
        ok_inv(db)
    })
}

#[test]
fn purge_cleanup_and_days() -> TR<()> {
    run(|db| {
        assert_eq!(trash(db, "trashDays", None, NOW)?["days"], 7);
        call(
            db,
            "mobileSettingsSave",
            json!({"settings":{"dayStartHour":4},"now":NOW}),
        )?;
        assert_eq!(
            trash(db, "trashDays", Some("30"), NOW)?,
            json!({"ok": true, "days": 30})
        );
        let boot = call(db, "mobileBootstrap", json!({}))?;
        assert_eq!(boot["settings"]["trashRetentionDays"], 30);
        assert_eq!(boot["settings"]["dayStartHour"], 4);
        assert_eq!(trash(db, "trashDays", Some("3"), NOW)?["days"], 30);
        assert_eq!(trash(db, "trashDays", Some("abc"), NOW)?["days"], 30);
        assert_eq!(trash(db, "trashDays", Some("7"), NOW)?["days"], 7);
        assert_eq!(
            err(trash(db, "trashUnknown", None, NOW)),
            "不支持的回收站操作"
        );
        let f = folder(db, "F")?;
        save(db, "c", "topic", &f)?;
        save(db, "d", "cloze", &f)?;
        child(db, "d", "c")?;
        save(db, "live", "topic", "folder:unfiled")?;
        let extra = format!(
            "INSERT INTO external_links(node_id,system,external_id) VALUES('c','x','1');
             INSERT INTO creation_undo(node_id,parent_id,fingerprint) VALUES('c',NULL,'fp');
             INSERT INTO card_relations(parent_id,child_id,kind) VALUES('c','d','related');
             INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode) VALUES('d','c','require');
             INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES('{f}','{{}}',1);
             INSERT INTO node_assets(node_id,asset_id) VALUES('c','asset-x');
             INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
               VALUES('e1','d',1,3,'v','{{}}','{{}}');
             INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state)
               VALUES('r1','c',1,'x','{{}}','{{}}');
             INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
               VALUES('o1','s1','c','x',1,'{{}}','{{}}');"
        );
        db.execute_batch(&extra)?;
        trash(db, "trashMove", Some(&move_json(&f, false)), NOW)?;
        assert_eq!(
            err(trash(db, "trashPurge", Some("live"), NOW + 1)),
            "回收站里没有这个项目"
        );
        let purged = trash(db, "trashPurge", Some(&f), NOW + 1)?;
        assert_eq!(purged, json!({"ok": true, "purged": 1}));
        assert_eq!(
            cnt(
                db,
                "SELECT count(*) FROM nodes WHERE id='live' AND deleted_at IS NULL"
            )?,
            1
        );
        let gone = format!("SELECT count(*) FROM nodes WHERE id IN ('c','d','{f}')");
        assert_eq!(cnt(db, &gone)?, 0);
        let kept = "SELECT count(*) FROM nodes WHERE id='folder:unfiled' AND deleted_at IS NULL";
        assert_eq!(cnt(db, kept)?, 1);
        let purged_at: Option<i64> =
            db.query_row("SELECT purged_at FROM trash WHERE node_id=?1", [&f], |r| {
                r.get(0)
            })?;
        assert_eq!(purged_at, Some(NOW + 1));
        let checks = [
            "SELECT count(*) FROM node_tags WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM node_assets WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM external_links WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM creation_undo WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM card_relations WHERE parent_id IN ('c','d') OR child_id IN ('c','d')",
            "SELECT count(*) FROM card_dependency_overrides WHERE prerequisite_id IN ('c','d') OR dependent_id IN ('c','d')",
            "SELECT count(*) FROM review_cards WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM reading_state WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM system_cards WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM hist.review_log WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM hist.review_log_node_rollup WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM hist.reading_log WHERE node_id IN ('c','d')",
            "SELECT count(*) FROM hist.study_operations WHERE node_id IN ('c','d')",
        ];
        for sql in checks {
            assert_eq!(cnt(db, sql)?, 0, "{sql}");
        }
        let deck = format!("SELECT count(*) FROM deck_settings WHERE folder_id='{f}'");
        assert_eq!(cnt(db, &deck)?, 0);
        ok_inv(db)?;
        let g = folder(db, "G")?;
        save(db, "gc", "topic", &g)?;
        trash(db, "trashMove", Some(&move_json(&g, false)), NOW)?;
        let h = folder(db, "H")?;
        save(db, "hc", "topic", &h)?;
        trash(db, "trashMove", Some(&move_json(&h, false)), NOW + 5 * DAY)?;
        assert_eq!(
            trash(db, "trashCleanup", None, NOW + 2 * DAY)?,
            json!({"ok": true, "purged": 0, "changed": false})
        );
        assert_eq!(
            trash(db, "trashCleanup", None, NOW + 8 * DAY)?,
            json!({"ok": true, "purged": 1, "changed": true})
        );
        assert_eq!(
            cnt(db, &format!("SELECT count(*) FROM nodes WHERE id='{g}'"))?,
            0
        );
        assert_eq!(
            cnt(db, &format!("SELECT count(*) FROM nodes WHERE id='{h}'"))?,
            1
        );
        assert_eq!(
            trash(db, "trashCleanup", None, NOW + 20 * DAY)?,
            json!({"ok": true, "purged": 1, "changed": true})
        );
        assert_eq!(
            cnt(db, &format!("SELECT count(*) FROM nodes WHERE id='{h}'"))?,
            0
        );
        let i = folder(db, "I")?;
        save(db, "ic", "topic", &i)?;
        trash(db, "trashMove", Some(&move_json(&i, false)), NOW + 21 * DAY)?;
        assert_eq!(
            trash(db, "trashPurge", Some(""), NOW + 22 * DAY)?,
            json!({"ok": true, "purged": 1})
        );
        assert_eq!(
            cnt(db, &format!("SELECT count(*) FROM nodes WHERE id='{i}'"))?,
            0
        );
        ok_inv(db)
    })
}

fn attached(db: &mut Connection, title: &str) -> TR<String> {
    let args = json!({"zone":"todo","parentId":"folder:unfiled","title":title,"now":NOW});
    let res = call(db, "mobileZoneCreate", args)?;
    Ok(res["id"].as_str().ok_or("缺少 id")?.to_owned())
}

fn in_trash_row(db: &Connection, id: &str) -> TR<Option<i64>> {
    Ok(db
        .query_row(
            "SELECT deleted_at FROM trash WHERE node_id=?1 AND restored_at IS NULL",
            [id],
            |r| r.get(0),
        )
        .optional()?)
}

#[test]
fn batch_ids_reject_defaults_without_deleting_anything() -> TR<()> {
    run(|db| {
        let f = folder(db, "F")?;
        save(db, "a", "topic", &f)?;
        let diary = attached(db, "日记")?;
        save(db, "d", "topic", &diary)?;
        let bad = json!({"ids": [&f, "folder:unfiled"]}).to_string();
        assert_eq!(
            err(trash(db, "trashMove", Some(&bad), NOW)),
            "默认文件夹不能删除"
        );
        assert_eq!(cnt(db, "SELECT count(*) FROM trash")?, 0);
        assert!(txt(db, ND, &f)?.is_none());
        assert!(txt(db, ND, "a")?.is_none());
        let bad2 = json!({"ids": [&f, &diary]}).to_string();
        assert_eq!(
            err(trash(db, "trashMove", Some(&bad2), NOW)),
            "默认文件夹不能删除"
        );
        assert_eq!(cnt(db, "SELECT count(*) FROM trash")?, 0);
        assert!(txt(db, ND, &diary)?.is_none());
        assert!(txt(db, ND, "d")?.is_none());
        let ok = json!({"ids": [&f]}).to_string();
        trash(db, "trashMove", Some(&ok), NOW)?;
        assert!(txt(db, ND, &f)?.is_some());
        assert!(txt(db, ND, "a")?.is_some());
        assert_eq!(in_trash_row(db, &f)?, Some(NOW));
        ok_inv(db)
    })
}

#[test]
fn clear_default_keeps_diary_and_recovery_folders() -> TR<()> {
    run(|db| {
        let diary = attached(db, "日记")?;
        let recovery = attached(db, "恢复")?;
        let args = json!({"zone":"todo","parentId":"folder:unfiled","title":"普通","now":NOW});
        let normal = call(db, "mobileZoneCreate", args)?["id"]
            .as_str()
            .ok_or("缺少 id")?
            .to_owned();
        let args = json!({"zone":"todo","parentId":&diary,"title":"子目录","now":NOW});
        let sub = call(db, "mobileZoneCreate", args)?["id"]
            .as_str()
            .ok_or("缺少 id")?
            .to_owned();
        save(db, "d1", "topic", &diary)?;
        save(db, "d2", "topic", &sub)?;
        save(db, "r1", "topic", &recovery)?;
        save(db, "n1", "topic", &normal)?;
        save(db, "c0", "topic", "folder:unfiled")?;
        let clear = move_json("folder:unfiled", false);
        trash(db, "trashMove", Some(&clear), NOW)?;
        for id in ["folder:unfiled", diary.as_str(), recovery.as_str()] {
            assert!(txt(db, ND, id)?.is_none(), "{id}");
            assert!(in_trash_row(db, id)?.is_none(), "{id}");
        }
        for id in ["d1", "d2", &sub, "r1", "n1", "c0", normal.as_str()] {
            assert!(txt(db, ND, id)?.is_some(), "{id}");
        }
        for id in ["d1", &sub, "r1", "c0", normal.as_str()] {
            assert_eq!(in_trash_row(db, id)?, Some(NOW), "{id}");
        }
        assert_eq!(in_trash_row(db, "d2")?, Some(NOW));
        assert_eq!(in_trash_row(db, "n1")?, Some(NOW));
        let restored = trash(db, "trashRestore", Some("d1"), NOW + 1)?;
        assert_eq!(restored["parentId"], diary.as_str());
        assert_eq!(txt(db, NP, "d1")?.as_deref(), Some(diary.as_str()));
        assert_eq!(txt(db, NF, "d1")?.as_deref(), Some(diary.as_str()));
        let bad = move_json(&diary, true);
        assert_eq!(
            err(trash(db, "trashMove", Some(&bad), NOW + 2)),
            "默认文件夹不能删除"
        );
        let bad_default = move_json("folder:unfiled", true);
        assert_eq!(
            err(trash(db, "trashMove", Some(&bad_default), NOW + 2)),
            "默认文件夹不能删除"
        );
        let clear_diary = move_json(&diary, false);
        trash(db, "trashMove", Some(&clear_diary), NOW + 3)?;
        assert!(txt(db, ND, &diary)?.is_none());
        assert!(txt(db, ND, "d1")?.is_some());
        assert_eq!(in_trash_row(db, "d1")?, Some(NOW + 3));
        assert_eq!(in_trash_row(db, &sub)?, Some(NOW));
        assert!(txt(db, ND, "d2")?.is_some());
        ok_inv(db)
    })
}

#[path = "mobile_trash_batch_tests.rs"]
mod batch_tests;
