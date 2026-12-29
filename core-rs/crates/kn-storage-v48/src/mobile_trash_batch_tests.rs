//! 跨批隔离与清空事务回归。
use super::*;
#[test]
fn attached_defaults_reused_when_restoring_detached_branch() -> TR<()> {
    run(|db| {
        let recovery = attached(db, "恢复")?;
        for now in [NOW, NOW + 1] {
            crate::mobile_trash::ensure_attached_defaults(db, now)?;
        }
        let count: i64 = db.query_row("SELECT COUNT(*) FROM nodes WHERE parent_id='folder:unfiled' AND kind='folder' AND title IN ('日记','恢复')", [], |r| r.get(0))?;
        assert_eq!(count, 2);
        let parent = folder(db, "原目录")?;
        save(db, "p", "topic", &parent)?;
        save(db, "c", "topic", &parent)?;
        child(db, "c", "p")?;
        trash(db, "trashMove", Some(&move_json("p", false)), NOW + 2)?;
        trash(db, "trashMove", Some(&move_json(&parent, false)), NOW + 3)?;
        trash(db, "trashRestore", Some("p"), NOW + 4)?;
        assert_eq!(txt(db, NP, "p")?, Some(recovery.clone()));
        assert_eq!(txt(db, NP, "c")?.as_deref(), Some("p"));
        assert_eq!(txt(db, NF, "c")?, Some(recovery));
        ok_inv(db)
    })
}

#[test]
fn clear_batch_survives_same_millisecond_and_rolls_back_on_failure() -> TR<()> {
    run(|db| {
        let root = "folder:unfiled";
        let diary = attached(db, "日记")?;
        save(db, "one", "topic", &diary)?;
        save(db, "two", "topic", &diary)?;
        child(db, "two", "one")?;
        let clear = move_json(root, false);
        trash(db, "trashMove", Some(&clear), NOW)?;
        let list = trash(db, "trashList", None, NOW)?;
        assert_eq!(list["items"][0]["batchRootId"], root);
        assert_eq!(list["items"][0]["batchStamp"], NOW);
        save(db, "other", "topic", root)?;
        trash(db, "trashMove", Some(&move_json("other", false)), NOW)?;
        save(db, "next", "topic", root)?;
        trash(db, "trashMove", Some(&clear), NOW)?;
        assert_eq!(in_trash_row(db, "next")?, Some(NOW + 1));
        let batch = json!({"id":root,"batchStamp":NOW}).to_string();
        db.execute_batch("CREATE TEMP TRIGGER fail_restore BEFORE UPDATE OF deleted_at ON nodes WHEN OLD.id='two' BEGIN SELECT RAISE(ABORT,'stop'); END;")?;
        assert!(trash(db, "trashRestore", Some(&batch), NOW + 2).is_err());
        assert!(txt(db, ND, "one")?.is_some());
        db.execute_batch("DROP TRIGGER fail_restore")?;
        let out = trash(db, "trashRestore", Some(&batch), NOW + 3)?;
        assert_eq!(out["restored"], 2);
        assert_eq!(txt(db, NP, "one")?, Some(diary.clone()));
        assert_eq!(txt(db, NP, "two")?.as_deref(), Some("one"));
        assert_eq!(txt(db, NF, "two")?, Some(diary));
        assert_eq!(
            cnt(
                db,
                "SELECT count(*) FROM reading_state WHERE enabled=1 AND node_id IN ('one','two')"
            )?,
            2
        );
        assert!(trash(db, "trashRestore", Some(&batch), NOW + 4).is_err());
        for id in ["next", "other"] {
            assert!(txt(db, ND, id)?.is_some());
        }
        ok_inv(db)
    })
}

#[test]
fn purge_parent_keeps_previously_deleted_child() -> TR<()> {
    run(|db| {
        let f = folder(db, "F")?;
        save(db, "independent", "topic", &f)?;
        trash(db, "trashMove", Some(&move_json("independent", false)), NOW)?;
        trash(db, "trashMove", Some(&move_json(&f, false)), NOW)?;
        trash(db, "trashPurge", Some(&f), NOW + 2)?;
        let out = trash(db, "trashRestore", Some("independent"), NOW + 3)?;
        let recovery = out["parentId"].as_str().ok_or("未找到恢复目录")?;
        assert_eq!(
            txt(db, "SELECT title FROM nodes WHERE id=?1", recovery)?.as_deref(),
            Some("恢复")
        );
        ok_inv(db)
    })
}
