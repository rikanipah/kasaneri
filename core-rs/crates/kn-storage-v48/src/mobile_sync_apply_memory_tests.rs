//! memory 事件应用隔离测试：共享夹具与测试辅助。

use super::*;
use crate::connection::LibraryConn;
use rusqlite::{params, Connection};
use std::path::PathBuf;

#[path = "mobile_sync_apply_memory_tests_relation.rs"]
mod relation;
#[path = "mobile_sync_apply_memory_tests_relation_legacy.rs"]
mod relation_legacy;
#[path = "mobile_sync_apply_memory_tests_zone.rs"]
mod zone;
#[path = "mobile_sync_apply_memory_tests_zone_more.rs"]
mod zone_more;
type Test = Result<(), Box<dyn std::error::Error>>;

fn fixture() -> Result<(LibraryConn, PathBuf), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("kn-memory-apply-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir)?;
    let lib = LibraryConn::open(&dir.join("library"), true)?;
    Ok((lib, dir))
}

fn cleanup(lib: LibraryConn, dir: &PathBuf) -> Test {
    drop(lib);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

fn insert_folder(db: &Connection, id: &str) -> Test {
    db.execute(
        "INSERT INTO nodes(id,parent_id,source_id,kind,title,position,created_at,updated_at,folder_id,study_ready,push_ready)
         VALUES(?1,NULL,NULL,'folder',?1,0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',NULL,1,1)",
        [id],
    )?;
    Ok(())
}

fn insert_card(db: &Connection, id: &str, kind: &str, folder_id: &str, position: i64) -> Test {
    db.execute(
        "INSERT INTO nodes(id,parent_id,source_id,kind,title,position,created_at,updated_at,folder_id,study_ready,push_ready)
         VALUES(?1,?2,NULL,?3,?1,?4,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',?2,1,1)",
        params![id, folder_id, kind, position],
    )?;
    Ok(())
}

fn insert_review_card(db: &Connection, node_id: &str) -> Test {
    db.execute(
        "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,updated_at) VALUES(?1,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',0)",
        [node_id],
    )?;
    Ok(())
}

fn insert_system_card(
    db: &Connection,
    node_id: &str,
    folder_id: &str,
    position: i64,
    parent_card_id: Option<&str>,
) -> Test {
    db.execute(
        "INSERT INTO system_cards(node_id,folder_id,position,updated_at,parent_card_id) VALUES(?1,?2,?3,0,?4)",
        params![node_id, folder_id, position, parent_card_id],
    )?;
    Ok(())
}

fn memory_op(id: &str, node_id: &str, at: i64, after: Value) -> Value {
    json!({
        "id": id,
        "kind": "memory",
        "nodeId": node_id,
        "reviewedAt": at,
        "beforeState": "{}",
        "afterState": after.to_string(),
        "details": "{}",
        "rating": null,
        "action": "",
        "algorithmVersion": null,
        "undoneAt": null
    })
}

#[allow(clippy::too_many_arguments)]
fn edge_event(
    id: &str,
    node_id: &str,
    at: i64,
    scope: &str,
    a: &str,
    b: &str,
    state: &str,
    payload: Value,
) -> Value {
    memory_op(
        id,
        node_id,
        at,
        json!({"scope": scope, "a": a, "b": b, "state": state, "payload": payload}),
    )
}

fn scalar_i64(db: &Connection, sql: &str, args: impl rusqlite::Params) -> i64 {
    db.query_row(sql, args, |r| r.get(0)).unwrap_or(0)
}

fn opt_text(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Option<String> {
    db.query_row(sql, args, |r| r.get::<_, Option<String>>(0))
        .ok()
        .flatten()
}

#[test]
fn pending_then_relay_via_mobile_api() -> Test {
    use crate::mobile::call;
    let (mut lib, dir) = fixture()?;
    let db = &mut lib.conn;
    insert_folder(db, "folder:root")?;
    insert_card(db, "card:a", "cloze", "folder:root", 0)?;
    let mut op = edge_event(
        "memory:api-relay",
        "card:b",
        1_000_000,
        "relation",
        "card:b",
        "card:a",
        "on",
        json!({"kind":"related"}),
    );
    op["action"] = json!("relation");
    let batch = json!({"ops":[op]});
    assert_eq!(
        call(db, "mobileSyncApplyOps", batch.clone())?["deferred"],
        1
    );
    let pending = "SELECT value FROM settings WHERE key='syncPendingOp:memory:api-relay'";
    assert!(db.prepare(pending)?.exists([])?);
    insert_card(db, "card:b", "cloze", "folder:root", 1)?;
    assert_eq!(
        call(db, "mobileSyncReplayPending", json!({}))?["applied"],
        1
    );
    assert_eq!(
        call(db, "mobileSyncReplayPending", json!({}))?["applied"],
        0
    );
    assert!(!db.prepare(pending)?.exists([])?);
    assert_eq!(call(db, "mobileSyncApplyOps", batch)?["skipped"], 1);
    let page = call(db, "mobileSyncExportOps", json!({"sinceSeq":0,"limit":100}))?;
    // memory-ops.ts parse sorts the endpoints of a related edge without reverseSlot.
    op["nodeId"] = json!("card:a");
    op["afterState"] = json!(json!({"scope":"relation","a":"card:a","b":"card:b","state":"on","payload":{"kind":"related"}}).to_string());
    assert_eq!(page["ops"], json!([op]));
    cleanup(lib, &dir)
}
