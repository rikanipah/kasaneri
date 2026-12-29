//! 三区删除/取消分类批次撤销的卡片归属冲突整批拦截测试。
use super::undo_tests::{deck_setting, put_deck_setting, token, undo};
use super::{create, err, inv, opt, opt_i64, remove, run, save, NOW};
use crate::mobile::call;
use serde_json::json;

type TR<T> = Result<T, Box<dyn std::error::Error>>;

#[test]
fn undo_rejects_card_conflicts_without_partial_restore() -> TR<()> {
    run(|db| {
        let p = create(db, "review", None, "上级")?;
        let a = create(db, "review", Some(&p), "牌组甲")?;
        let other = create(db, "review", None, "另一牌组")?;
        for card in ["r1", "r2"] {
            save(db, card, "cloze", "folder:unfiled", json!({"deckId": &a}))?;
        }
        put_deck_setting(db, &a, 222)?;
        let ta = token(&remove(db, "review", &a, true)?)?;
        for card in ["r1", "r2"] {
            call(
                db,
                "mobileMoveNode",
                json!({"zone": "review", "id": card, "folder": false, "target": other, "now": NOW}),
            )?;
        }
        assert_eq!(
            err(undo(db, &ta, NOW + 1)),
            "2 张卡片归属已变化，无法撤销。"
        );
        let deleted = "SELECT deleted_at FROM review_decks WHERE id=?1";
        let deck = "SELECT review_deck_id FROM review_cards WHERE node_id=?1";
        assert!(opt_i64(db, deleted, &a)?.is_some());
        assert_eq!(deck_setting(db, &a)?, None);
        assert_eq!(opt(db, deck, "r1")?.as_deref(), Some(other.as_str()));
        assert_eq!(opt(db, deck, "r2")?.as_deref(), Some(other.as_str()));
        for card in ["r1", "r2"] {
            call(
                db,
                "mobileMoveNode",
                json!({"zone": "review", "id": card, "folder": false,
                    "target": "review-deck:default", "now": NOW}),
            )?;
        }
        assert_eq!(undo(db, &ta, NOW + 2)?["ok"], true);
        assert_eq!(opt(db, deleted, &a)?, None);
        assert_eq!(opt(db, deck, "r1")?.as_deref(), Some(a.as_str()));
        assert_eq!(opt(db, deck, "r2")?.as_deref(), Some(a.as_str()));
        assert_eq!(
            deck_setting(db, &a)?,
            Some((r#"{"desiredRetention":0.8}"#.to_owned(), 222))
        );

        let ta2 = token(&remove(db, "review", &a, true)?)?;
        let trash_move = json!({"id": "r2", "single": true}).to_string();
        call(
            db,
            "mobileTrash",
            json!({"action": "trashMove", "value": trash_move, "now": NOW + 3}),
        )?;
        assert_eq!(
            err(undo(db, &ta2, NOW + 4)),
            "1 张卡片归属已变化，无法撤销。"
        );
        assert!(opt_i64(db, deleted, &a)?.is_some());
        assert_eq!(opt(db, deck, "r1")?.as_deref(), Some("review-deck:default"));
        assert_eq!(deck_setting(db, &a)?, None);
        call(
            db,
            "mobileTrash",
            json!({"action": "trashRestore", "value": "r2", "now": NOW + 5}),
        )?;
        assert_eq!(undo(db, &ta2, NOW + 6)?["ok"], true);
        assert_eq!(opt(db, deleted, &a)?, None);
        assert_eq!(opt(db, deck, "r1")?.as_deref(), Some(a.as_str()));
        assert_eq!(opt(db, deck, "r2")?.as_deref(), Some(a.as_str()));

        let sf = create(db, "system", None, "体系甲")?;
        let sf2 = create(db, "system", None, "体系乙")?;
        for card in ["m1", "m2"] {
            save(
                db,
                card,
                "material",
                "folder:unfiled",
                json!({"systemFolderId": &sf}),
            )?;
        }
        let ts = token(&remove(db, "system", &sf, true)?)?;
        call(
            db,
            "mobileMoveNode",
            json!({"zone": "system", "id": "m1", "folder": false, "target": sf2, "now": NOW}),
        )?;
        assert_eq!(
            err(undo(db, &ts, NOW + 7)),
            "1 张卡片归属已变化，无法撤销。"
        );
        assert!(opt_i64(db, "SELECT deleted_at FROM system_folders WHERE id=?1", &sf)?.is_some());
        assert_eq!(
            opt(
                db,
                "SELECT folder_id FROM system_cards WHERE node_id=?1",
                "m1"
            )?
            .as_deref(),
            Some(sf2.as_str())
        );
        assert_eq!(
            opt(
                db,
                "SELECT folder_id FROM system_cards WHERE node_id=?1",
                "m2"
            )?
            .as_deref(),
            Some("system-folder:default")
        );
        call(
            db,
            "mobileMoveNode",
            json!({"zone": "system", "id": "m1", "folder": false,
                "target": "system-folder:default", "now": NOW}),
        )?;
        assert_eq!(undo(db, &ts, NOW + 8)?["ok"], true);
        for card in ["m1", "m2"] {
            assert_eq!(
                opt(
                    db,
                    "SELECT folder_id FROM system_cards WHERE node_id=?1",
                    card
                )?
                .as_deref(),
                Some(sf.as_str())
            );
        }
        inv(db)
    })
}

#[test]
fn todo_undo_restores_promotions_and_enabled_state_but_rejects_newer_trash() -> TR<()> {
    run(|db| {
        let f = create(db, "todo", Some("folder:unfiled"), "父目录")?;
        save(db, "child", "topic", &f, json!({}))?;
        let first = token(&remove(db, "todo", &f, true)?)?;
        undo(db, &first, NOW + 1)?;
        assert_eq!(
            opt(db, "SELECT folder_id FROM nodes WHERE id=?1", "child")?.as_deref(),
            Some(f.as_str())
        );
        db.execute(
            "UPDATE reading_state SET enabled=1 WHERE node_id='child'",
            [],
        )?;
        let second = token(&remove(db, "todo", &f, false)?)?;
        undo(db, &second, NOW + 2)?;
        assert_eq!(
            opt_i64(
                db,
                "SELECT enabled FROM reading_state WHERE node_id=?1",
                "child"
            )?,
            Some(1)
        );
        let third = token(&remove(db, "todo", &f, false)?)?;
        db.execute(
            "UPDATE trash SET deleted_at=deleted_at+1 WHERE node_id=?1",
            [&f],
        )?;
        assert!(undo(db, &third, NOW + 3).is_err());
        assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", "child")?.is_some());
        inv(db)
    })
}

#[test]
fn move_and_undo_do_not_overwrite_existing_siblings() -> TR<()> {
    run(|db| {
        for (zone, table) in [
            ("todo", "nodes"),
            ("review", "review_decks"),
            ("system", "system_folders"),
        ] {
            let parent = create(db, zone, None, "目标")?;
            let first = create(db, zone, Some(&parent), "同名")?;
            let second = create(db, zone, None, "同名")?;
            call(
                db,
                "mobileMoveNode",
                json!({"zone":zone,"id":second,"folder":true,"target":parent}),
            )?;
            let sql = format!("SELECT title FROM {table} WHERE id=?1");
            assert_eq!(opt(db, &sql, &second)?.as_deref(), Some("同名(2)"));
            let t = token(&remove(db, zone, &second, false)?)?;
            let replacement = create(db, zone, Some(&parent), "同名")?;
            undo(db, &t, NOW + 1)?;
            for (id, name) in [
                (&first, "同名"),
                (&replacement, "同名(2)"),
                (&second, "同名(3)"),
            ] {
                assert_eq!(opt(db, &sql, id)?.as_deref(), Some(name));
            }
        }
        inv(db)
    })
}
