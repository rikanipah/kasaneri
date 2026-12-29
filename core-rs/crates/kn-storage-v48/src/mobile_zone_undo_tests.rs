//! 三区删除/取消分类批次撤销与默认容器保护单元测试。
use super::{create, err, has_settings, inv, num, opt, opt_i64, remove, run, save, NOW};
use crate::mobile::call;
use kn_kernel::KnResult;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;

pub(super) fn undo(db: &mut Connection, token: &str, now: i64) -> KnResult<Value> {
    crate::mobile_zone_remove::undo(db, &json!({"token": token, "now": now}))
}

pub(super) fn token(out: &Value) -> TR<String> {
    out["undoToken"]
        .as_str()
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "缺少 undoToken".into())
}

fn trashed(db: &Connection, id: &str) -> TR<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM trash WHERE node_id=?1 AND restored_at IS NULL)",
        [id],
        |r| r.get(0),
    )?)
}

pub(super) fn deck_setting(db: &Connection, id: &str) -> TR<Option<(String, i64)>> {
    Ok(db
        .query_row(
            "SELECT overrides, updated_at FROM deck_settings WHERE folder_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

pub(super) fn put_deck_setting(db: &Connection, id: &str, updated: i64) -> TR<()> {
    db.execute(
        "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,?2,?3)",
        rusqlite::params![id, r#"{"desiredRetention":0.8}"#, updated],
    )?;
    Ok(())
}

#[test]
fn review_undo_restores_containers_cards_and_deck_settings() -> TR<()> {
    run(|db| {
        let p = create(db, "review", None, "上级")?;
        let a = create(db, "review", Some(&p), "牌组甲")?;
        let b = create(db, "review", Some(&a), "子牌组乙")?;
        let c = create(db, "review", Some(&b), "孙牌组丙")?;
        for (card, deck) in [("r-a", &a), ("r-b", &b), ("r-c", &c)] {
            save(db, card, "cloze", "folder:unfiled", json!({"deckId": deck}))?;
        }
        for deck in [&a, &b, &c] {
            put_deck_setting(db, deck, 111)?;
        }
        let rev_a = num(
            db,
            "SELECT revision FROM review_cards WHERE node_id=?1",
            "r-a",
        )?;
        let out = remove(db, "review", &a, true)?;
        let ta = token(&out)?;
        let restored = undo(db, &ta, NOW + 1000)?;
        assert_eq!(restored, json!({"ok": true, "title": "牌组甲"}));
        let parent = "SELECT parent_id FROM review_decks WHERE id=?1";
        let deleted = "SELECT deleted_at FROM review_decks WHERE id=?1";
        assert_eq!(opt(db, deleted, &a)?, None);
        assert_eq!(opt(db, parent, &a)?.as_deref(), Some(p.as_str()));
        assert_eq!(opt(db, parent, &b)?.as_deref(), Some(a.as_str()));
        assert_eq!(opt(db, parent, &c)?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, deleted, &b)?, None);
        let card_deck = "SELECT review_deck_id FROM review_cards WHERE node_id=?1";
        for (card, deck) in [("r-a", &a), ("r-b", &b), ("r-c", &c)] {
            assert_eq!(opt(db, card_deck, card)?.as_deref(), Some(deck.as_str()));
        }
        assert_eq!(
            num(
                db,
                "SELECT revision FROM review_cards WHERE node_id=?1",
                "r-a"
            )?,
            rev_a + 2
        );
        assert_eq!(
            deck_setting(db, &a)?,
            Some((r#"{"desiredRetention":0.8}"#.to_owned(), 111))
        );
        assert_eq!(
            deck_setting(db, &b)?,
            Some((r#"{"desiredRetention":0.8}"#.to_owned(), 111))
        );
        assert_eq!(err(undo(db, &ta, NOW + 1001)), "这次删除已经无法撤销了。");

        let out_b = remove(db, "review", &b, false)?;
        let tb = token(&out_b)?;
        assert!(opt_i64(db, deleted, &b)?.is_some());
        assert_eq!(
            opt(db, card_deck, "r-b")?.as_deref(),
            Some("review-deck:default")
        );
        assert!(!has_settings(db, &b)?);
        let restored_b = undo(db, &tb, NOW + 2000)?;
        assert_eq!(restored_b, json!({"ok": true, "title": "子牌组乙"}));
        assert_eq!(opt(db, deleted, &b)?, None);
        assert_eq!(opt(db, deleted, &c)?, None);
        assert_eq!(opt(db, parent, &b)?.as_deref(), Some(a.as_str()));
        assert_eq!(opt(db, parent, &c)?.as_deref(), Some(b.as_str()));
        for (card, deck) in [("r-b", &b), ("r-c", &c)] {
            assert_eq!(opt(db, card_deck, card)?.as_deref(), Some(deck.as_str()));
        }
        assert_eq!(
            deck_setting(db, &b)?,
            Some((r#"{"desiredRetention":0.8}"#.to_owned(), 111))
        );
        assert_eq!(
            deck_setting(db, &c)?,
            Some((r#"{"desiredRetention":0.8}"#.to_owned(), 111))
        );
        inv(db)
    })
}

#[test]
fn undo_rejects_expired_and_keeps_latest_eight_tokens() -> TR<()> {
    run(|db| {
        let p = create(db, "review", None, "上级")?;
        let a = create(db, "review", Some(&p), "牌组甲")?;
        let b = create(db, "review", Some(&a), "子牌组乙")?;
        let other = create(db, "review", Some(&p), "旁支牌组")?;
        let ta = token(&remove(db, "review", &a, true)?)?;
        call(
            db,
            "mobileMoveNode",
            json!({"zone": "review", "id": b, "folder": true, "target": other, "now": NOW}),
        )?;
        assert_eq!(err(undo(db, &ta, NOW + 1)), "下级分类已变化，无法撤销。");
        assert!(opt_i64(db, "SELECT deleted_at FROM review_decks WHERE id=?1", &a)?.is_some());
        assert_eq!(
            opt(db, "SELECT parent_id FROM review_decks WHERE id=?1", &b)?.as_deref(),
            Some(other.as_str())
        );
        call(
            db,
            "mobileMoveNode",
            json!({"zone": "review", "id": b, "folder": true, "target": p, "now": NOW}),
        )?;
        assert_eq!(undo(db, &ta, NOW + 2)?["title"], "牌组甲");
        assert_eq!(
            opt(db, "SELECT deleted_at FROM review_decks WHERE id=?1", &a)?,
            None
        );

        let d = create(db, "review", Some(&p), "限时牌组")?;
        let td = token(&remove(db, "review", &d, true)?)?;
        assert_eq!(
            err(undo(db, &td, NOW + 300_001)),
            "这次删除已经无法撤销了。"
        );
        assert!(opt_i64(db, "SELECT deleted_at FROM review_decks WHERE id=?1", &d)?.is_some());
        assert_eq!(undo(db, &td, NOW + 300_000)?["title"], "限时牌组");

        let mut tokens = Vec::new();
        for index in 0..9 {
            let id = create(db, "review", Some(&p), &format!("批量牌组{index}"))?;
            tokens.push(token(&remove(db, "review", &id, true)?)?);
        }
        assert_eq!(
            err(undo(db, &tokens[0], NOW + 10)),
            "这次删除已经无法撤销了。"
        );
        assert_eq!(undo(db, &tokens[1], NOW + 10)?["ok"], true);
        inv(db)
    })
}

#[test]
fn system_undo_restores_folders_cards_and_cross_parent() -> TR<()> {
    run(|db| {
        let p = create(db, "system", None, "体系上级")?;
        let a = create(db, "system", Some(&p), "体系甲")?;
        let b = create(db, "system", Some(&a), "体系乙")?;
        let c = create(db, "system", Some(&b), "体系丙")?;
        let p2 = create(db, "system", None, "旁支体系")?;
        for (id, folder) in [
            ("m-a", &a),
            ("m-b", &b),
            ("m-c", &c),
            ("m-x", &b),
            ("m-y", &p2),
        ] {
            save(
                db,
                id,
                "material",
                "folder:unfiled",
                json!({"systemFolderId": folder}),
            )?;
        }
        db.execute(
            "UPDATE system_cards SET parent_card_id='m-a' WHERE node_id IN ('m-b','m-y')",
            [],
        )?;
        db.execute(
            "UPDATE system_cards SET parent_card_id='m-b' WHERE node_id='m-x'",
            [],
        )?;
        let out = remove(db, "system", &a, true)?;
        let ta = token(&out)?;
        let folder = "SELECT folder_id FROM system_cards WHERE node_id=?1";
        let parent = "SELECT parent_card_id FROM system_cards WHERE node_id=?1";
        assert_eq!(
            opt(db, folder, "m-a")?.as_deref(),
            Some("system-folder:default")
        );
        assert_eq!(opt(db, parent, "m-a")?, None);
        assert_eq!(opt(db, folder, "m-b")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, parent, "m-b")?, None);
        assert_eq!(opt(db, folder, "m-x")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, parent, "m-x")?.as_deref(), Some("m-b"));
        assert_eq!(opt(db, folder, "m-y")?.as_deref(), Some(p2.as_str()));
        assert_eq!(opt(db, parent, "m-y")?, None);

        assert_eq!(
            undo(db, &ta, NOW + 1000)?,
            json!({"ok": true, "title": "体系甲"})
        );
        assert_eq!(opt(db, folder, "m-a")?.as_deref(), Some(a.as_str()));
        assert_eq!(opt(db, parent, "m-a")?, None);
        assert_eq!(opt(db, folder, "m-b")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, parent, "m-b")?.as_deref(), Some("m-a"));
        assert_eq!(opt(db, parent, "m-x")?.as_deref(), Some("m-b"));
        assert_eq!(opt(db, folder, "m-y")?.as_deref(), Some(p2.as_str()));
        assert_eq!(opt(db, parent, "m-y")?.as_deref(), Some("m-a"));
        assert_eq!(
            opt(db, "SELECT parent_id FROM system_folders WHERE id=?1", &b)?.as_deref(),
            Some(a.as_str())
        );

        let tb = token(&remove(db, "system", &b, false)?)?;
        for card in ["m-b", "m-c", "m-x"] {
            assert_eq!(
                opt(db, folder, card)?.as_deref(),
                Some("system-folder:default")
            );
            assert_eq!(opt(db, parent, card)?, None);
        }
        assert_eq!(
            undo(db, &tb, NOW + 2000)?,
            json!({"ok": true, "title": "体系乙"})
        );
        assert_eq!(opt(db, folder, "m-b")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, parent, "m-b")?.as_deref(), Some("m-a"));
        assert_eq!(opt(db, folder, "m-c")?.as_deref(), Some(c.as_str()));
        assert_eq!(opt(db, parent, "m-c")?, None);
        assert_eq!(opt(db, folder, "m-x")?.as_deref(), Some(b.as_str()));
        assert_eq!(opt(db, parent, "m-x")?.as_deref(), Some("m-b"));
        assert_eq!(opt(db, parent, "m-y")?.as_deref(), Some("m-a"));
        inv(db)
    })
}

#[test]
fn todo_clear_undo_restores_batch_and_keeps_diary_recovery_folders() -> TR<()> {
    run(|db| {
        let diary = create(db, "todo", Some("folder:unfiled"), "日记")?;
        let recovery = create(db, "todo", Some("folder:unfiled"), "恢复")?;
        let normal = create(db, "todo", Some("folder:unfiled"), "普通目录")?;
        let sub = create(db, "todo", Some(&diary), "日记子目录")?;
        for (card, parent) in [
            ("d1", diary.as_str()),
            ("d2", diary.as_str()),
            ("d3", sub.as_str()),
            ("r1", recovery.as_str()),
            ("n1", normal.as_str()),
            ("c0", "folder:unfiled"),
        ] {
            save(db, card, "topic", parent, json!({}))?;
        }
        let out = remove(db, "todo", "folder:unfiled", false)?;
        let token_clear = token(&out)?;
        let deleted = "SELECT deleted_at FROM nodes WHERE id=?1";
        let parent = "SELECT parent_id FROM nodes WHERE id=?1";
        let folder = "SELECT folder_id FROM nodes WHERE id=?1";
        for id in ["folder:unfiled", &diary, &recovery] {
            assert_eq!(opt(db, deleted, id)?, None, "{id}");
            assert!(!trashed(db, id)?, "{id}");
        }
        for id in ["d1", "d2", "d3", &sub, "r1", "n1", "c0", &normal] {
            assert!(opt(db, deleted, id)?.is_some(), "{id}");
        }
        for id in ["d1", "d2", "d3", &sub, "r1", "n1", "c0", &normal] {
            assert!(trashed(db, id)?, "{id}");
            assert_eq!(
                opt_i64(db, "SELECT deleted_at FROM trash WHERE node_id=?1", id)?,
                Some(NOW),
                "{id}"
            );
        }

        assert_eq!(opt(db, parent, "d1")?.as_deref(), Some(diary.as_str()));
        assert_eq!(opt(db, parent, "r1")?.as_deref(), Some(recovery.as_str()));

        assert_eq!(undo(db, &token_clear, NOW + 1000)?["ok"], true);
        for id in ["d1", "d2", "d3", &sub, "r1", "n1", "c0", &normal] {
            assert_eq!(opt(db, deleted, id)?, None, "{id}");
            assert!(!trashed(db, id)?, "{id}");
        }
        assert_eq!(opt(db, parent, "d1")?.as_deref(), Some(diary.as_str()));
        assert_eq!(opt(db, folder, "d1")?.as_deref(), Some(diary.as_str()));
        assert_eq!(opt(db, parent, "d3")?.as_deref(), Some(sub.as_str()));
        assert_eq!(opt(db, folder, "d3")?.as_deref(), Some(sub.as_str()));
        assert_eq!(opt(db, parent, "r1")?.as_deref(), Some(recovery.as_str()));
        assert_eq!(opt(db, folder, "r1")?.as_deref(), Some(recovery.as_str()));
        assert_eq!(opt(db, parent, "n1")?.as_deref(), Some(normal.as_str()));
        assert_eq!(opt(db, folder, "c0")?.as_deref(), Some("folder:unfiled"));

        assert_eq!(err(remove(db, "todo", &diary, true)), "默认文件夹不能删除");
        assert_eq!(
            err(remove(db, "todo", &recovery, true)),
            "默认文件夹不能删除"
        );
        let cleared = remove(db, "todo", &diary, false)?;
        let token_diary = token(&cleared)?;
        assert_eq!(opt(db, deleted, &diary)?, None);
        assert!(opt(db, deleted, "d1")?.is_some());
        assert!(opt(db, deleted, "d3")?.is_some());
        assert_eq!(opt(db, deleted, "r1")?, None);
        assert_eq!(undo(db, &token_diary, NOW + 2000)?["title"], "日记");
        assert_eq!(opt(db, deleted, "d1")?, None);
        assert_eq!(opt(db, deleted, "d3")?, None);
        assert_eq!(opt(db, parent, "d3")?.as_deref(), Some(sub.as_str()));
        inv(db)
    })
}

#[test]
fn default_container_missing_blocks_fallback_and_protects_self() -> TR<()> {
    run(|db| {
        let root = create(db, "todo", None, "顶层目录")?;
        save(db, "t-card", "topic", &root, json!({}))?;
        let rd = create(db, "review", None, "自建牌组")?;
        save(
            db,
            "r-card",
            "cloze",
            "folder:unfiled",
            json!({"deckId": &rd}),
        )?;
        let sf = create(db, "system", None, "自建体系")?;
        save(
            db,
            "m-card",
            "material",
            "folder:unfiled",
            json!({"systemFolderId": &sf}),
        )?;
        assert_eq!(
            err(remove(db, "review", "review-deck:default", true)),
            "默认牌组不能取消"
        );
        assert_eq!(
            err(remove(db, "system", "system-folder:default", false)),
            "默认体系不能取消"
        );
        assert_eq!(
            err(remove(db, "todo", "folder:unfiled", true)),
            "默认文件夹不能删除"
        );

        let empty_deck = create(db, "review", None, "空牌组")?;
        let empty_sys = create(db, "system", None, "空体系")?;
        db.execute(
            "UPDATE review_decks SET deleted_at=1 WHERE id='review-deck:default'",
            [],
        )?;
        assert_eq!(err(remove(db, "review", &rd, true)), "默认牌组不存在");
        assert_eq!(err(remove(db, "review", &rd, false)), "默认牌组不存在");
        assert!(token(&remove(db, "review", &empty_deck, false)?).is_ok());
        db.execute(
            "UPDATE review_decks SET deleted_at=NULL WHERE id='review-deck:default'",
            [],
        )?;
        db.execute(
            "UPDATE system_folders SET deleted_at=1 WHERE id='system-folder:default'",
            [],
        )?;
        assert_eq!(err(remove(db, "system", &sf, true)), "默认文件夹不存在");
        assert_eq!(err(remove(db, "system", &sf, false)), "默认文件夹不存在");
        assert!(token(&remove(db, "system", &empty_sys, false)?).is_ok());
        db.execute(
            "UPDATE system_folders SET deleted_at=NULL WHERE id='system-folder:default'",
            [],
        )?;
        db.execute(
            "UPDATE nodes SET deleted_at='gone' WHERE id='folder:unfiled'",
            [],
        )?;
        assert_eq!(err(remove(db, "todo", &root, true)), "默认文件夹不存在");
        db.execute(
            "UPDATE nodes SET deleted_at=NULL WHERE id='folder:unfiled'",
            [],
        )?;
        let out = remove(db, "review", &rd, true)?;
        assert!(token(&out).is_ok());
        let out = remove(db, "system", &sf, false)?;
        assert!(token(&out).is_ok());
        let out = remove(db, "todo", &root, true)?;
        assert!(token(&out).is_ok());
        inv(db)
    })
}
