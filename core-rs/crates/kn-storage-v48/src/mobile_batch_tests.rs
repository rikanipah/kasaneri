use crate::{connection::LibraryConn, invariants::assert_all_db_invariants, mobile::call};
use rusqlite::Connection;
use serde_json::{json, Value};

type Test = Result<(), Box<dyn std::error::Error>>;
fn run(f: impl FnOnce(&mut Connection) -> Test) -> Test {
    let dir = std::env::temp_dir().join(format!("kn-batch-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let db = &mut lib.conn;
    for (id, kind) in [("a", "material"), ("b", "material"), ("c", "cloze")] {
        call(
            db,
            "mobileCardSave",
            json!({"id":id,"title":id,"kind":kind,"folderId":"folder:unfiled","parentId":"folder:unfiled","tags":[],"updatedAt":1700000000000_i64}),
        )?;
    }
    let result = f(db);
    let report = assert_all_db_invariants(db)?;
    drop(lib);
    std::fs::remove_dir_all(dir)?;
    assert!(report.ok, "{:?}", report.violations);
    result
}
fn batch(
    db: &mut Connection,
    action: &str,
    ids: &[&str],
    value: &str,
) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileBatchCards",
        json!({"action":action,"cardIds":ids,"value":value}),
    )
}
fn scalar(db: &Connection, sql: &str) -> rusqlite::Result<String> {
    db.query_row(sql, [], |r| r.get(0))
}

#[test]
fn batch_tags_validate_selection_and_protect_state() -> Test {
    run(|db| {
        for ids in [vec![], vec!["a", "bad"], vec!["a", "folder:unfiled"]] {
            assert!(batch(db, "tagAdd", &ids, "tag").is_err());
        }
        for tag in ["  ", "留存判定", "a buried", "hold", "已搁置"] {
            assert!(batch(db, "tagAdd", &["a"], tag).is_err());
        }
        assert_eq!(
            batch(db, "tagAdd", &["a", "b", "a"], "测试  x 测试")?["count"],
            2
        );
        batch(db, "tagRemove", &["b", "a"], "x")?;
        assert_eq!(
            scalar(db, "SELECT group_concat(tag) FROM node_tags")?,
            "测试,测试"
        );
        Ok(())
    })
}

#[test]
fn batch_hold_rollback_and_idempotence() -> Test {
    run(|db| {
        db.execute_batch("CREATE TEMP TRIGGER fail_second BEFORE INSERT ON node_tags WHEN new.node_id='b' BEGIN SELECT RAISE(ABORT,'fail'); END;")?;
        assert!(batch(db, "hold", &["a", "b"], "").is_err());
        db.execute_batch("DROP TRIGGER fail_second")?;
        assert_eq!(
            scalar(
                db,
                "SELECT CAST(count(*) AS TEXT) FROM hist.study_operations"
            )?,
            "0"
        );
        assert_eq!(batch(db, "hold", &["a", "b"], "")?["count"], 2);
        assert_eq!(batch(db, "hold", &["b"], "")?["count"], 0);
        assert!(batch(db, "tagAdd", &["c", "a"], "x").is_err());
        assert_eq!(
            scalar(
                db,
                "SELECT CAST(count(DISTINCT session_id) AS TEXT) FROM hist.study_operations"
            )?,
            "1"
        );
        assert_eq!(batch(db, "unhold", &["a", "b", "c"], "")?["count"], 2);
        Ok(())
    })
}

#[test]
fn batch_tree_moves_preserve_nested_selection() -> Test {
    run(|db| {
        for (zone, action, sql) in [
            (
                "todo",
                "moveTodo",
                "SELECT parent_id FROM nodes WHERE id='b'",
            ),
            (
                "system",
                "moveSystem",
                "SELECT parent_card_id FROM system_cards WHERE node_id='b'",
            ),
        ] {
            let dst = call(db, "mobileZoneCreate", json!({"zone":zone,"title":"目标"}))?;
            if zone == "system" {
                batch(db, action, &["a", "b"], "system-folder:default")?;
            }
            call(
                db,
                "mobileMoveNode",
                json!({"id":"b","zone":zone,"target":"a"}),
            )?;
            assert!(batch(db, action, &["b"], "a").is_err());
            let target = dst["id"].as_str().ok_or("missing id")?;
            batch(db, action, &["b", "a"], target)?;
            assert_eq!(scalar(db, sql)?, "a");
            assert_eq!(
                scalar(
                    db,
                    if zone == "todo" {
                        "SELECT folder_id FROM nodes WHERE id='b'"
                    } else {
                        "SELECT folder_id FROM system_cards WHERE node_id='b'"
                    }
                )?,
                target
            );
        }
        Ok(())
    })
}

#[test]
fn batch_deck_failure_and_trash_are_atomic() -> Test {
    run(|db| {
        let deck = call(
            db,
            "mobileZoneCreate",
            json!({"zone":"review","title":"目标"}),
        )?;
        let target = deck["id"].as_str().ok_or("missing id")?;
        let sql = "SELECT review_deck_id FROM review_cards WHERE node_id='c'";
        assert!(batch(db, "moveDeck", &["c", "b"], target).is_err());
        assert_eq!(scalar(db, sql)?, "review-deck:default");
        batch(db, "moveDeck", &["c"], target)?;
        assert_eq!(scalar(db, sql)?, target);
        assert!(batch(db, "delete", &["a", "folder:unfiled"], "").is_err());
        call(
            db,
            "mobileMoveNode",
            json!({"id":"b","zone":"todo","target":"a"}),
        )?;
        assert_eq!(batch(db, "delete", &["a", "c"], "")?["count"], 2);
        assert_eq!(
            scalar(
                db,
                "SELECT parent_id FROM nodes WHERE id='b' AND deleted_at IS NULL"
            )?,
            "folder:unfiled"
        );
        assert!(batch(db, "tagAdd", &["a"], "tag").is_err());
        Ok(())
    })
}
