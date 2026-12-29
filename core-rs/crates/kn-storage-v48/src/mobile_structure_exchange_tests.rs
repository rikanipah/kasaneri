//! 挂载库三分区完整树收集单元测试。
use super::collect;
use crate::connection::LibraryConn;
use crate::mobile::call;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-struct-ex-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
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

fn find<'a>(list: &'a Value, id: &str) -> &'a Value {
    list.as_array()
        .and_then(|items| items.iter().find(|n| n["id"] == id))
        .unwrap_or(&Value::Null)
}

#[test]
fn collect_empty_library_returns_three_empty_trees() -> TR<()> {
    run(|db| {
        let out = collect(db)?;
        let todo = out["todo"].as_array().cloned().unwrap_or_default();
        assert_eq!(todo.len(), 1);
        assert_eq!(todo[0]["id"], "folder:unfiled");
        let system = out["system"].as_array().cloned().unwrap_or_default();
        assert_eq!(system.len(), 1);
        assert_eq!(system[0]["id"], "system-folder:default");
        let memory = out["memory"].as_array().cloned().unwrap_or_default();
        assert_eq!(memory.len(), 1);
        assert_eq!(memory[0]["id"], "review-deck:default");
        Ok(())
    })
}

#[test]
fn collect_todo_system_and_memory_trees_with_normalized_order() -> TR<()> {
    run(|db| {
        let folder = create(db, "todo", Some("folder:unfiled"), "F")?;
        save(db, "A", "topic", &folder, &folder)?;
        save(db, "B", "topic", &folder, &folder)?;
        move_node(db, "todo", "B", "A", "child")?;
        let sys_folder = create(db, "system", Some("system-folder:default"), "S")?;
        save(db, "M", "material", "folder:unfiled", "folder:unfiled")?;
        move_node(db, "system", "M", &sys_folder, "child")?;
        let deck = create(db, "review", Some("review-deck:default"), "D")?;
        save(db, "C", "cloze", "folder:unfiled", "folder:unfiled")?;
        move_node(db, "review", "C", &deck, "child")?;
        let out = collect(db)?;
        let todo = &out["todo"];
        assert_eq!(find(todo, &folder)["isContainer"], true);
        assert_eq!(find(todo, &folder)["container"], Value::Null);
        assert_eq!(find(todo, "A")["parent"], json!(folder));
        assert_eq!(find(todo, "A")["container"], json!(folder));
        assert_eq!(find(todo, "A")["kind"], json!("topic"));
        assert_eq!(find(todo, "B")["parent"], json!("A"));
        assert_eq!(find(todo, "B")["container"], json!(folder));
        // 默认文件夹下容器排在卡片前，order 归一化唯一。
        let sys = &out["system"];
        assert_eq!(find(sys, &sys_folder)["isContainer"], true);
        assert_eq!(find(sys, "M")["container"], json!(sys_folder));
        assert_eq!(find(sys, "M")["parent"], json!(sys_folder));
        let memory = &out["memory"];
        assert_eq!(find(memory, &deck)["isContainer"], true);
        assert_eq!(find(memory, "C")["parent"], json!(deck));
        assert_eq!(find(memory, "C")["container"], json!(deck));
        assert_eq!(find(memory, "C")["kind"], json!("cloze"));
        Ok(())
    })
}

#[test]
fn collect_assigns_unique_order_per_parent_across_containers_and_cards() -> TR<()> {
    run(|db| {
        let folder = create(db, "todo", Some("folder:unfiled"), "F")?;
        save(db, "A", "topic", &folder, &folder)?;
        save(db, "B", "topic", &folder, &folder)?;
        let out = collect(db)?;
        let todo = out["todo"].as_array().cloned().unwrap_or_default();
        let mut orders: Vec<(String, i64)> = todo
            .iter()
            .filter(|n| n["parent"] == json!(folder))
            .map(|n| {
                (
                    n["id"].as_str().unwrap_or("").to_owned(),
                    n["order"].as_i64().unwrap_or(-1),
                )
            })
            .collect();
        orders.sort();
        let values: Vec<i64> = orders.iter().map(|(_, order)| *order).collect();
        assert_eq!(values, vec![0, 1]);
        assert_eq!(orders[0].0, "A");
        assert_eq!(orders[1].0, "B");
        Ok(())
    })
}

#[test]
fn collect_keeps_deleted_card_tombstones_for_explicit_deletion() -> TR<()> {
    run(|db| {
        let folder = create(db, "todo", Some("folder:unfiled"), "F")?;
        save(db, "A", "topic", &folder, &folder)?;
        let sf = create(db, "system", Some("system-folder:default"), "S")?;
        save(db, "M", "material", &folder, &folder)?;
        move_node(db, "system", "M", &sf, "child")?;
        let deck = create(db, "review", Some("review-deck:default"), "D")?;
        save(db, "C", "cloze", &folder, &folder)?;
        move_node(db, "review", "C", &deck, "child")?;
        call(
            db,
            "mobileStructureApply",
            json!({"writes": [
                {"type": "deleteCard", "partition": "todo", "id": "A"},
                {"type": "deleteCard", "partition": "system", "id": "M"},
                {"type": "deleteCard", "partition": "memory", "id": "C"}
            ], "now": NOW}),
        )?;
        let out = collect(db)?;
        let a = find(&out["todo"], "A");
        assert_eq!(a["deleted"], true);
        assert_eq!(a["parent"], Value::Null);
        assert_eq!(a["container"], Value::Null);
        let m = find(&out["system"], "M");
        assert_eq!(m["deleted"], true);
        assert_eq!(m["parent"], Value::Null);
        let c = find(&out["memory"], "C");
        assert_eq!(c["deleted"], true);
        assert_eq!(c["parent"], Value::Null);
        Ok(())
    })
}
