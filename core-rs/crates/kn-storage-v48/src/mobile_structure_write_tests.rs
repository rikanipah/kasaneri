//! 挂载库整树选择写入序列落盘单元测试。
use crate::connection::LibraryConn;
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-struct-wr-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn inv(db: &Connection) -> TR<()> {
    let report = assert_all_db_invariants(db)?;
    assert!(report.ok, "不变量违规：{:?}", report.violations);
    Ok(())
}

fn create(db: &mut Connection, zone: &str, parent: Option<&str>, title: &str) -> KnResult<String> {
    let res = call(
        db,
        "mobileZoneCreate",
        json!({"zone": zone, "parentId": parent, "title": title, "now": NOW}),
    )?;
    Ok(res["id"].as_str().unwrap_or("").to_owned())
}

fn save(db: &mut Connection, id: &str, kind: &str, parent: &str, folder: &str) -> KnResult<()> {
    call(
        db,
        "mobileCardSave",
        json!({"id": id, "kind": kind, "title": id, "parentId": parent, "folderId": folder,
            "tags": [], "updatedAt": NOW}),
    )?;
    Ok(())
}

fn move_node(
    db: &mut Connection,
    zone: &str,
    id: &str,
    target: &str,
    mode: &str,
) -> KnResult<Value> {
    call(
        db,
        "mobileMoveNode",
        json!({"zone": zone, "id": id, "folder": false, "target": target, "mode": mode, "now": NOW}),
    )
}

fn apply(db: &mut Connection, writes: Value) -> KnResult<Value> {
    call(
        db,
        "mobileStructureApply",
        json!({"writes": writes, "now": NOW}),
    )
}

fn opt(db: &Connection, sql: &str, id: &str) -> TR<Option<String>> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

#[test]
fn apply_container_keeps_existing_position_and_appends_new() -> TR<()> {
    run(|db| {
        // 模拟 KN 本地默认文件夹 position 1/2，整树写入携带归一化 rank 0/1。
        db.execute(
            "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
             VALUES('folder:diary','folder:unfiled','folder','日记',1,'2024-01-01T00:00:00Z','2024-01-01T00:00:00Z',NULL)",
            [],
        )?;
        db.execute(
            "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
             VALUES('folder:recover','folder:unfiled','folder','恢复',2,'2024-01-01T00:00:00Z','2024-01-01T00:00:00Z',NULL)",
            [],
        )?;
        apply(
            db,
            json!([
                {"type": "container", "partition": "todo", "id": "folder:diary", "parent": "folder:unfiled", "order": 0, "title": "日记"},
                {"type": "container", "partition": "todo", "id": "folder:recover", "parent": "folder:unfiled", "order": 1, "title": "恢复"},
                {"type": "container", "partition": "todo", "id": "folder:new", "parent": "folder:unfiled", "order": 0, "title": "新文件夹"}
            ]),
        )?;
        fn pos(db: &Connection, id: &str) -> TR<i64> {
            Ok(db.query_row("SELECT position FROM nodes WHERE id=?1", [id], |r| r.get(0))?)
        }
        assert_eq!(pos(db, "folder:diary")?, 1);
        assert_eq!(pos(db, "folder:recover")?, 2);
        assert_eq!(pos(db, "folder:new")?, 3);
        // 改父节点时追加到新父末尾，而不是写 rank。
        let sub = create(db, "todo", Some("folder:diary"), "子目录")?;
        let sub_pos = pos(db, &sub)?;
        apply(
            db,
            json!([{"type": "container", "partition": "todo", "id": sub, "parent": "folder:unfiled", "order": 0, "title": "子目录"}]),
        )?;
        assert!(pos(db, &sub)? > sub_pos);
        assert_eq!(
            opt(db, "SELECT parent_id FROM nodes WHERE id=?1", &sub)?,
            Some("folder:unfiled".to_owned())
        );
        inv(db)?;
        Ok(())
    })
}

#[test]
fn apply_place_card_swaps_existing_position_slots() -> TR<()> {
    run(|db| {
        // 同父 todo 兄弟卡使用稀疏 position 槽位 10/30，placeCard 交换 order 只换槽位。
        db.execute(
            "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
             VALUES('A','folder:unfiled','topic','A',10,'2024-01-01T00:00:00Z','2024-01-01T00:00:00Z','folder:unfiled')",
            [],
        )?;
        db.execute(
            "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
             VALUES('B','folder:unfiled','topic','B',30,'2024-01-01T00:00:00Z','2024-01-01T00:00:00Z','folder:unfiled')",
            [],
        )?;
        fn pos(db: &Connection, id: &str) -> TR<i64> {
            Ok(db.query_row("SELECT position FROM nodes WHERE id=?1", [id], |r| r.get(0))?)
        }
        assert_eq!(pos(db, "A")?, 10);
        assert_eq!(pos(db, "B")?, 30);
        let out = apply(
            db,
            json!([
                {"type": "placeCard", "partition": "todo", "id": "A", "parent": "folder:unfiled", "order": 1, "container": "folder:unfiled"},
                {"type": "placeCard", "partition": "todo", "id": "B", "parent": "folder:unfiled", "order": 0, "container": "folder:unfiled"}
            ]),
        )?;
        assert_eq!(out["ok"], true);
        assert_eq!(out["applied"], 2);
        assert_eq!(pos(db, "A")?, 30);
        assert_eq!(pos(db, "B")?, 10);
        inv(db)?;
        Ok(())
    })
}

#[test]
fn apply_todo_writes_restores_moves_and_deletes() -> TR<()> {
    run(|db| {
        let f1 = create(db, "todo", Some("folder:unfiled"), "F1")?;
        let f2 = create(db, "todo", Some("folder:unfiled"), "F2")?;
        save(db, "A", "topic", &f1, &f1)?;
        save(db, "B", "topic", &f1, &f1)?;
        let out = apply(
            db,
            json!([
                {"type": "container", "partition": "todo", "id": "folder:new", "parent": f1, "order": 0, "title": "新文件夹"},
                {"type": "restoreCard", "partition": "todo", "id": "R", "parent": "folder:new", "order": 0,
                 "container": f1, "kind": "topic", "title": "R"},
                {"type": "placeCard", "partition": "todo", "id": "A", "parent": "folder:new", "order": 0, "container": f1},
                {"type": "deleteCard", "partition": "todo", "id": "B"},
                {"type": "containerDelete", "partition": "todo", "id": f2}
            ]),
        )?;
        assert_eq!(out["ok"], true);
        assert_eq!(out["applied"], 5);
        assert_eq!(
            opt(db, "SELECT parent_id FROM nodes WHERE id=?1", "R")?,
            Some("folder:new".to_owned())
        );
        assert_eq!(
            opt(db, "SELECT folder_id FROM nodes WHERE id=?1", "R")?,
            Some("folder:new".to_owned())
        );
        assert_eq!(
            opt(db, "SELECT parent_id FROM nodes WHERE id=?1", "A")?,
            Some("folder:new".to_owned())
        );
        assert_eq!(
            opt(db, "SELECT folder_id FROM nodes WHERE id=?1", "A")?,
            Some("folder:new".to_owned())
        );
        assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", "B")?.is_some());
        let trashed: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM trash WHERE node_id='B' AND restored_at IS NULL)",
            [],
            |r| r.get(0),
        )?;
        assert!(trashed);
        assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", &f2)?.is_some());
        inv(db)?;
        Ok(())
    })
}

#[test]
fn apply_system_and_memory_writes_and_container_upsert() -> TR<()> {
    run(|db| {
        let sf = create(db, "system", Some("system-folder:default"), "S")?;
        save(db, "M", "material", "folder:unfiled", "folder:unfiled")?;
        move_node(db, "system", "M", &sf, "child")?;
        let deck = create(db, "review", Some("review-deck:default"), "D")?;
        save(db, "C", "cloze", "folder:unfiled", "folder:unfiled")?;
        move_node(db, "review", "C", &deck, "child")?;
        let out = apply(
            db,
            json!([
                {"type": "container", "partition": "system", "id": "system-folder:new", "parent": sf, "order": 0, "title": "S2"},
                {"type": "container", "partition": "memory", "id": "review-deck:new", "parent": deck, "order": 0, "title": "D2"},
                {"type": "placeCard", "partition": "system", "id": "M", "parent": "system-folder:new", "order": 0,
                 "container": "system-folder:new"},
                {"type": "placeCard", "partition": "memory", "id": "C", "parent": "review-deck:new", "order": 0,
                 "container": "review-deck:new"}
            ]),
        )?;
        assert_eq!(out["applied"], 4);
        assert_eq!(
            opt(
                db,
                "SELECT folder_id FROM system_cards WHERE node_id=?1",
                "M"
            )?,
            Some("system-folder:new".to_owned())
        );
        assert_eq!(
            opt(
                db,
                "SELECT review_deck_id FROM review_cards WHERE node_id=?1",
                "C"
            )?,
            Some("review-deck:new".to_owned())
        );
        inv(db)?;
        // 移出分类不删除卡片。
        apply(
            db,
            json!([
                {"type": "removeCard", "partition": "system", "id": "M"},
                {"type": "removeCard", "partition": "memory", "id": "C"}
            ]),
        )?;
        assert_eq!(
            opt(
                db,
                "SELECT folder_id FROM system_cards WHERE node_id=?1",
                "M"
            )?,
            Some("system-folder:default".to_owned())
        );
        assert_eq!(
            opt(
                db,
                "SELECT review_deck_id FROM review_cards WHERE node_id=?1",
                "C"
            )?,
            Some("review-deck:default".to_owned())
        );
        assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", "M")?.is_none());
        inv(db)?;
        Ok(())
    })
}

#[test]
fn apply_restores_deleted_cards_and_rolls_back_on_failure() -> TR<()> {
    run(|db| {
        let sf = create(db, "system", Some("system-folder:default"), "S")?;
        save(db, "M", "material", "folder:unfiled", "folder:unfiled")?;
        move_node(db, "system", "M", &sf, "child")?;
        let deck = create(db, "review", Some("review-deck:default"), "D")?;
        save(db, "C", "cloze", "folder:unfiled", "folder:unfiled")?;
        move_node(db, "review", "C", &deck, "child")?;
        apply(
            db,
            json!([
                {"type": "deleteCard", "partition": "system", "id": "M"},
                {"type": "deleteCard", "partition": "memory", "id": "C"}
            ]),
        )?;
        apply(
            db,
            json!([
                {"type": "restoreCard", "partition": "system", "id": "M", "parent": sf, "order": 0, "container": sf},
                {"type": "restoreCard", "partition": "memory", "id": "C", "parent": deck, "order": 0, "container": deck}
            ]),
        )?;
        assert!(opt(db, "SELECT deleted_at FROM nodes WHERE id=?1", "M")?.is_none());
        assert_eq!(
            opt(
                db,
                "SELECT folder_id FROM system_cards WHERE node_id=?1",
                "M"
            )?,
            Some(sf)
        );
        assert_eq!(
            opt(
                db,
                "SELECT review_deck_id FROM review_cards WHERE node_id=?1",
                "C"
            )?,
            Some(deck)
        );
        inv(db)?;
        let failed = apply(
            db,
            json!([
                {"type": "container", "partition": "todo", "id": "folder:tx", "parent": "folder:unfiled", "order": 0, "title": "TX"},
                {"type": "placeCard", "partition": "todo", "id": "missing", "parent": "folder:unfiled", "order": 0, "container": "folder:unfiled"}
            ]),
        );
        assert!(matches!(failed, Err(KnError::InvalidInput(_))));
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM nodes WHERE id='folder:tx')",
            [],
            |r| r.get(0),
        )?;
        assert!(!exists);
        inv(db)?;
        Ok(())
    })
}
