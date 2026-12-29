//! 挂载端阅读点交换执行层测试：导出分页、接收后点位与历史账本变化及去重。
use crate::connection::LibraryConn;
use crate::mobile::call;
use crate::mobile_content_points_exec::{export, receive};
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-points-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn create_card(db: &mut Connection, id: &str, content: &str) -> KnResult<()> {
    call(
        db,
        "mobileCardSave",
        json!({
            "id": id, "kind": "material", "title": id, "content": content,
            "answer": "", "parentId": "folder:unfiled", "folderId": "folder:unfiled",
            "tags": [], "updatedAt": NOW,
        }),
    )?;
    Ok(())
}

fn add_point(db: &mut Connection, card_id: &str, quote: &str) -> KnResult<String> {
    let detail = call(
        db,
        "mobileReadingPoint",
        json!({"op": "add", "cardId": card_id, "quote": quote, "name": "点"}),
    )?;
    Ok(detail["readingPoints"][0]["id"]
        .as_str()
        .unwrap_or_default()
        .to_owned())
}

fn setting(db: &Connection, key: &str) -> KnResult<Option<Value>> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .ok();
    Ok(raw.map(|text| serde_json::from_str(&text).unwrap_or(Value::Null)))
}

#[test]
fn export_paginates_local_point_events() -> TR<()> {
    run(|db| {
        for (id, content) in [
            ("card-a", "alpha beta"),
            ("card-b", "alpha gamma"),
            ("card-c", "alpha delta"),
        ] {
            create_card(db, id, content)?;
            add_point(db, id, "alpha")?;
        }
        let first = export(db, &json!({"limit": 2}))?;
        let items = first["items"].as_array().ok_or("缺少 items")?;
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "card-a");
        assert_eq!(items[1]["id"], "card-b");
        assert_eq!(first["next"], json!("card-b"));
        for item in items {
            let id = item["id"].as_str().ok_or("缺少 id")?;
            let events = item["events"].as_array().ok_or("缺少 events")?;
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["card"], id);
            assert_eq!(events[0]["value"]["name"], "点");
            assert_eq!(events[0]["parent"], Value::Null);
            assert_eq!(
                events[0]["event"].as_str().map(str::len),
                Some(64),
                "事件摘要应为 sha256"
            );
        }
        // 导出同时把本机点位登记进历史账本。
        let ledger = setting(db, "syncPointHistoryV1:card-a")?.ok_or("缺少历史账本")?;
        assert_eq!(ledger["shown"].as_array().map(Vec::len), Some(1));
        assert_eq!(
            ledger["events"][0]["event"],
            first["items"][0]["events"][0]["event"]
        );

        let second = export(db, &json!({"after": "card-b", "limit": 2}))?;
        let items = second["items"].as_array().ok_or("缺少 items")?;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "card-c");
        assert_eq!(second["next"], Value::Null);

        let empty = export(db, &json!({"after": "card-c"}))?;
        assert_eq!(empty["items"], json!([]));
        assert_eq!(empty["next"], Value::Null);
        Ok(())
    })
}

#[test]
fn receive_writes_points_and_history_ledger() -> TR<()> {
    let source_dir =
        std::env::temp_dir().join(format!("kn-mobile-points-src-{}", uuid::Uuid::new_v4()));
    let target_dir =
        std::env::temp_dir().join(format!("kn-mobile-points-dst-{}", uuid::Uuid::new_v4()));
    let mut source = LibraryConn::open(&source_dir, true)?;
    create_card(&mut source.conn, "card-x", "hello world")?;
    let point_id = add_point(&mut source.conn, "card-x", "hello")?;
    let exported = export(&mut source.conn, &json!({}))?;
    drop(source);

    let mut target = LibraryConn::open(&target_dir, true)?;
    let db = &mut target.conn;
    create_card(db, "card-x", "hello world")?;
    assert_eq!(setting(db, "cardReadingPoints:card-x")?, None);
    assert_eq!(setting(db, "syncPointHistoryV1:card-x")?, None);

    let report = receive(db, &json!({"items": exported["items"].clone()}))?;
    assert_eq!(report["applied"], json!(1));
    assert_eq!(report["deferred"], json!(0));
    assert_eq!(report["conflicts"], json!(0));
    assert_eq!(report["changedIds"], json!(["card-x"]));

    let points = setting(db, "cardReadingPoints:card-x")?.ok_or("缺少点位")?;
    assert_eq!(points.as_array().map(Vec::len), Some(1));
    assert_eq!(points[0]["id"], point_id.as_str());
    assert_eq!(points[0]["name"], "点");
    assert_eq!(points[0]["section"], "question");
    assert_eq!(points[0]["ranges"], json!([{"start": 0, "end": 5}]));
    let ledger = setting(db, "syncPointHistoryV1:card-x")?.ok_or("缺少历史账本")?;
    assert_eq!(ledger["events"].as_array().map(Vec::len), Some(1));
    assert_eq!(ledger["shown"].as_array().map(Vec::len), Some(1));
    assert_eq!(ledger["document"], ledger["events"][0]["document"]);
    assert_eq!(ledger["events"][0]["event"], ledger["shown"][0]);

    // 重放同一事件应去重，不再写入。
    let again = receive(db, &json!({"items": exported["items"].clone()}))?;
    assert_eq!(again["applied"], json!(0));
    assert_eq!(again["deferred"], json!(0));
    assert_eq!(again["changedIds"], json!([]));

    let detail = call(db, "mobileCardGet", json!({"id": "card-x"}))?;
    assert_eq!(detail["readingPoints"][0]["name"], "点");
    assert_eq!(
        detail["readingPoints"][0]["ranges"],
        json!([{"start": 0, "end": 5}])
    );

    drop(target);
    let _ = std::fs::remove_dir_all(source_dir);
    let _ = std::fs::remove_dir_all(target_dir);
    Ok(())
}

#[test]
fn receive_defers_event_when_document_differs() -> TR<()> {
    let source_dir =
        std::env::temp_dir().join(format!("kn-mobile-points-src-{}", uuid::Uuid::new_v4()));
    let target_dir =
        std::env::temp_dir().join(format!("kn-mobile-points-dst-{}", uuid::Uuid::new_v4()));
    let mut source = LibraryConn::open(&source_dir, true)?;
    create_card(&mut source.conn, "card-z", "hello world")?;
    add_point(&mut source.conn, "card-z", "hello")?;
    let exported = export(&mut source.conn, &json!({}))?;
    drop(source);

    let mut target = LibraryConn::open(&target_dir, true)?;
    let db = &mut target.conn;
    create_card(db, "card-z", "other body")?;
    let report = receive(db, &json!({"items": exported["items"].clone()}))?;
    assert_eq!(report["applied"], json!(0));
    assert_eq!(report["deferred"], json!(1));
    assert_eq!(report["conflicts"], json!(0));
    assert_eq!(report["changedIds"], json!([]));
    assert_eq!(setting(db, "cardReadingPoints:card-z")?, None);
    let ledger = setting(db, "syncPointHistoryV1:card-z")?.ok_or("缺少历史账本")?;
    assert_eq!(ledger["events"].as_array().map(Vec::len), Some(1));
    assert_eq!(ledger["shown"], json!([]));
    drop(target);
    let _ = std::fs::remove_dir_all(source_dir);
    let _ = std::fs::remove_dir_all(target_dir);
    Ok(())
}

#[test]
fn receive_rejects_invalid_page_and_ignores_protected_ids() -> TR<()> {
    let source_dir =
        std::env::temp_dir().join(format!("kn-mobile-points-src-{}", uuid::Uuid::new_v4()));
    let target_dir =
        std::env::temp_dir().join(format!("kn-mobile-points-dst-{}", uuid::Uuid::new_v4()));
    let mut source = LibraryConn::open(&source_dir, true)?;
    create_card(&mut source.conn, "card-x", "hello world")?;
    add_point(&mut source.conn, "card-x", "hello")?;
    let exported = export(&mut source.conn, &json!({}))?;
    drop(source);
    let events = exported["items"][0]["events"].clone();

    let mut target = LibraryConn::open(&target_dir, true)?;
    let db = &mut target.conn;
    create_card(db, "card-x", "hello world")?;
    let huge: Vec<Value> = vec![json!({"event": "x"}); 2049];
    let cases = [
        json!({"items": []}),
        json!({"items": [{"id": "card-x", "events": []}]}),
        json!({"items": [{"id": "card-x", "events": huge}]}),
        json!({"items": [
            {"id": "card-b", "events": events},
            {"id": "card-a", "events": events},
        ]}),
        json!({"items": [
            {"id": "card-a", "events": events},
            {"id": "card-a", "events": events},
        ]}),
        json!({"items": [{"id": "bad id!", "events": events}]}),
        json!({"items": [{"id": "card-x", "events": "nope"}]}),
        json!({"cardId": "card-x", "events": []}),
        json!({"cardId": "card-x", "events": huge}),
        json!({"cardId": "bad id!", "events": events}),
    ];
    for case in cases {
        assert!(receive(db, &case).is_err(), "应拒绝: {case}");
    }
    assert_eq!(setting(db, "cardReadingPoints:card-x")?, None);

    // 对端提供的 protectedIds 被忽略，事件仍正常应用。
    let report = receive(
        db,
        &json!({"items": exported["items"].clone(), "protectedIds": ["card-x"]}),
    )?;
    assert_eq!(report["applied"], json!(1));
    assert_eq!(report["deferred"], json!(0));
    assert_eq!(report["changedIds"], json!(["card-x"]));

    drop(target);
    let _ = std::fs::remove_dir_all(source_dir);
    let _ = std::fs::remove_dir_all(target_dir);
    Ok(())
}

#[test]
fn export_rejects_bad_cursor_and_skips_empty_events() -> TR<()> {
    run(|db| {
        create_card(db, "card-a", "alpha beta")?;
        add_point(db, "card-a", "alpha")?;
        create_card(db, "card-b", "alpha gamma")?;
        // 只有空点位记录的卡片（无事件）应被导出跳过。
        db.execute(
            "INSERT INTO settings(key,value) VALUES(?1,?2)",
            ["cardReadingPoints:card-b", "[]"],
        )?;
        create_card(db, "card-c", "alpha delta")?;
        add_point(db, "card-c", "alpha")?;

        for after in [
            json!(""),
            json!("bad id!"),
            json!("x".repeat(129)),
            json!(1),
        ] {
            assert!(
                export(db, &json!({"after": after})).is_err(),
                "应拒绝 after={after}"
            );
        }
        assert!(export(db, &json!({"after": null})).is_ok());

        let page = export(db, &json!({}))?;
        let items = page["items"].as_array().ok_or("缺少 items")?;
        let ids: Vec<&str> = items
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(ids, vec!["card-a", "card-c"]);
        assert_eq!(page["next"], Value::Null);
        Ok(())
    })
}
