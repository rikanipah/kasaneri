//! 三区容器删除与取消分类单元测试。
use crate::connection::LibraryConn;
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};

#[path = "mobile_zone_undo_conflict_tests.rs"]
mod undo_conflict_tests;
#[path = "mobile_zone_undo_tests.rs"]
mod undo_tests;

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-zr-{}", uuid::Uuid::new_v4()));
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

fn inv(db: &Connection) -> TR<()> {
    let report = assert_all_db_invariants(db)?;
    assert!(report.ok, "不变量违规：{:?}", report.violations);
    Ok(())
}

fn create(db: &mut Connection, z: &str, p: Option<&str>, t: &str) -> TR<String> {
    let res = call(
        db,
        "mobileZoneCreate",
        json!({"zone": z, "parentId": p, "title": t, "now": NOW}),
    )?;
    Ok(res["id"].as_str().ok_or("缺少 id")?.to_owned())
}

fn remove(db: &mut Connection, z: &str, i: &str, single: bool) -> KnResult<Value> {
    call(
        db,
        "mobileZoneRemove",
        json!({"zone": z, "id": i, "single": single, "now": NOW}),
    )
}

fn save(db: &mut Connection, id: &str, kind: &str, folder: &str, extra: Value) -> TR<()> {
    let mut args = json!({"id": id, "kind": kind, "title": id, "parentId": folder,
        "folderId": folder, "tags": [], "updatedAt": NOW});
    if let (Some(dst), Some(src)) = (args.as_object_mut(), extra.as_object()) {
        dst.extend(src.clone());
    }
    call(db, "mobileCardSave", args)?;
    Ok(())
}

fn opt(db: &Connection, sql: &str, id: &str) -> TR<Option<String>> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn opt_i64(db: &Connection, sql: &str, id: &str) -> TR<Option<i64>> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn num(db: &Connection, sql: &str, id: &str) -> TR<i64> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn flag(db: &Connection, sql: &str, id: &str) -> TR<bool> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn has_settings(db: &Connection, id: &str) -> TR<bool> {
    flag(
        db,
        "SELECT EXISTS(SELECT 1 FROM deck_settings WHERE folder_id=?1)",
        id,
    )
}

fn in_trash(db: &Connection, id: &str) -> TR<bool> {
    flag(
        db,
        "SELECT EXISTS(SELECT 1 FROM trash WHERE node_id=?1)",
        id,
    )
}

fn add_settings(db: &Connection, id: &str) -> TR<()> {
    db.execute(
        "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,'{}',0)",
        [id],
    )?;
    Ok(())
}

#[test]
fn review_single_and_branch_unclassify_keep_cards() -> TR<()> {
    run(|db| {
        let p = create(db, "review", None, "上级")?;
        let a = create(db, "review", Some(&p), "牌组甲")?;
        let b = create(db, "review", Some(&a), "子牌组乙")?;
        let c = create(db, "review", Some(&b), "孙牌组丙")?;
        for (card, deck) in [("r-a", &a), ("r-b", &b), ("r-c", &c)] {
            save(db, card, "cloze", "folder:unfiled", json!({"deckId": deck}))?;
        }
        for deck in [&a, &b, &c] {
            add_settings(db, deck)?;
        }
        let rev_a = num(
            db,
            "SELECT revision FROM review_cards WHERE node_id=?1",
            "r-a",
        )?;
        let out = remove(db, "review", &a, true)?;
        assert_eq!(out["ok"], true);
        assert_eq!(out["title"], "牌组甲");
        assert!(out["undoToken"].as_str().is_some_and(|t| !t.is_empty()));
        let deck_parent = "SELECT parent_id FROM review_decks WHERE id=?1";
        let deck_deleted = "SELECT deleted_at FROM review_decks WHERE id=?1";
        let card_deck = "SELECT review_deck_id FROM review_cards WHERE node_id=?1";
        assert_eq!(opt(db, deck_parent, &b)?.as_deref(), Some(p.as_str()));
        assert_eq!(
            opt(db, card_deck, "r-a")?.as_deref(),
            Some("review-deck:default")
        );
        assert_eq!(
            num(
                db,
                "SELECT revision FROM review_cards WHERE node_id=?1",
                "r-a"
            )?,
            rev_a + 1
        );
        assert_eq!(opt(db, card_deck, "r-b")?.as_deref(), Some(b.as_str()));
        assert!(!has_settings(db, &a)?);
        assert!(has_settings(db, &b)?);
        assert!(opt_i64(db, deck_deleted, &a)?.is_some());
        assert_eq!(opt_i64(db, deck_deleted, &b)?, None);
        assert_eq!(
            opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", "r-a")?,
            None
        );
        assert!(!in_trash(db, "r-a")?);

        let out2 = remove(db, "review", &b, false)?;
        assert_eq!(out2["title"], "子牌组乙");
        for deck in [&b, &c] {
            assert!(opt_i64(db, deck_deleted, deck)?.is_some());
            assert!(!has_settings(db, deck)?);
        }
        for card in ["r-b", "r-c"] {
            assert_eq!(
                opt(db, card_deck, card)?.as_deref(),
                Some("review-deck:default")
            );
            assert_eq!(
                opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", card)?,
                None
            );
            assert!(!in_trash(db, card)?);
        }
        assert_eq!(
            err(remove(db, "review", "review-deck:default", true)),
            "默认牌组不能取消"
        );
        assert_eq!(
            err(remove(db, "review", "review-deck:default", false)),
            "默认牌组不能取消"
        );
        assert_eq!(err(remove(db, "review", "missing", false)), "对象不存在。");
        assert_eq!(err(remove(db, "review", &a, false)), "对象不存在。");
        inv(db)
    })
}

#[test]
fn system_single_and_branch_unclassify_clear_parents() -> TR<()> {
    run(|db| {
        let p = create(db, "system", None, "体系上级")?;
        let a = create(db, "system", Some(&p), "体系甲")?;
        let b = create(db, "system", Some(&a), "体系乙")?;
        let c = create(db, "system", Some(&b), "体系丙")?;
        for (id, folder) in [("m-a", &a), ("m-b", &b), ("m-c", &c), ("m-x", &b)] {
            save(
                db,
                id,
                "material",
                "folder:unfiled",
                json!({"systemFolderId": folder}),
            )?;
        }
        db.execute(
            "UPDATE system_cards SET parent_card_id='m-a' WHERE node_id='m-x'",
            [],
        )?;
        let folder_deleted = "SELECT deleted_at FROM system_folders WHERE id=?1";
        let card_folder = "SELECT folder_id FROM system_cards WHERE node_id=?1";
        let card_parent = "SELECT parent_card_id FROM system_cards WHERE node_id=?1";
        let out = remove(db, "system", &a, true)?;
        assert_eq!(out["ok"], true);
        assert_eq!(out["title"], "体系甲");
        assert!(out["undoToken"].as_str().is_some_and(|t| !t.is_empty()));
        assert_eq!(
            opt(db, "SELECT parent_id FROM system_folders WHERE id=?1", &b)?.as_deref(),
            Some(p.as_str())
        );
        assert_eq!(
            opt(db, card_folder, "m-a")?.as_deref(),
            Some("system-folder:default")
        );
        assert_eq!(opt(db, card_parent, "m-a")?, None);
        assert_eq!(opt(db, card_folder, "m-b")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, card_folder, "m-x")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, card_parent, "m-x")?, None);
        assert!(opt_i64(db, folder_deleted, &a)?.is_some());
        assert_eq!(opt_i64(db, folder_deleted, &b)?, None);
        for card in ["m-a", "m-b", "m-x"] {
            assert_eq!(
                opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", card)?,
                None
            );
            assert!(!in_trash(db, card)?);
        }

        let out2 = remove(db, "system", &b, false)?;
        assert_eq!(out2["title"], "体系乙");
        for folder in [&b, &c] {
            assert!(opt_i64(db, folder_deleted, folder)?.is_some());
        }
        for card in ["m-b", "m-c", "m-x"] {
            assert_eq!(
                opt(db, card_folder, card)?.as_deref(),
                Some("system-folder:default")
            );
            assert_eq!(opt(db, card_parent, card)?, None);
            assert_eq!(
                opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", card)?,
                None
            );
            assert!(!in_trash(db, card)?);
        }
        assert_eq!(
            err(remove(db, "system", "system-folder:default", true)),
            "默认体系不能取消"
        );
        assert_eq!(
            err(remove(db, "system", "system-folder:default", false)),
            "默认体系不能取消"
        );
        assert_eq!(err(remove(db, "system", "missing", false)), "对象不存在。");
        assert_eq!(err(remove(db, "system", &a, false)), "对象不存在。");
        inv(db)
    })
}

#[test]
fn todo_single_and_branch_use_trash_and_reject_unfiled() -> TR<()> {
    run(|db| {
        let f = create(db, "todo", None, "目录甲")?;
        let sub = create(db, "todo", Some(&f), "子目录")?;
        save(db, "t-card", "topic", &f, json!({}))?;
        let out = remove(db, "todo", &f, true)?;
        assert_eq!(out["ok"], true);
        assert_eq!(out["title"], "目录甲");
        assert!(out["undoToken"].as_str().is_some_and(|t| !t.is_empty()));
        assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", &f)?.is_some());
        assert!(in_trash(db, &f)?);
        assert_eq!(
            opt(db, "SELECT parent_id FROM nodes WHERE id=?1", &sub)?,
            None
        );
        assert_eq!(
            opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", &sub)?,
            None
        );
        assert_eq!(
            opt(db, "SELECT parent_id FROM nodes WHERE id=?1", "t-card")?.as_deref(),
            Some("folder:unfiled")
        );
        assert_eq!(
            opt(db, "SELECT folder_id FROM nodes WHERE id=?1", "t-card")?.as_deref(),
            Some("folder:unfiled")
        );
        assert_eq!(
            opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", "t-card")?,
            None
        );

        let f2 = create(db, "todo", None, "目录乙")?;
        let s2 = create(db, "todo", Some(&f2), "子目录乙")?;
        save(db, "t-card2", "topic", &s2, json!({}))?;
        let out2 = remove(db, "todo", &f2, false)?;
        assert_eq!(out2["title"], "目录乙");
        for id in [f2.as_str(), s2.as_str(), "t-card2"] {
            assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", id)?.is_some());
        }
        assert!(in_trash(db, &f2)?);
        assert_eq!(
            err(remove(db, "todo", "folder:unfiled", true)),
            "默认文件夹不能删除"
        );
        assert_eq!(err(remove(db, "todo", "missing", false)), "对象不存在。");
        assert_eq!(err(remove(db, "todo", &f2, false)), "对象不存在。");
        inv(db)
    })
}
