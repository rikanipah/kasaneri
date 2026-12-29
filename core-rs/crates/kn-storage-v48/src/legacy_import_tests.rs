//! 旧快照导入时提取卡自动进入默认体系文件夹，与新建、改型和选字提取保持一致。
use crate::connection::LibraryConn;
use crate::legacy_import::migrate_legacy_snapshot_json;
use crate::mobile::call;
use serde_json::json;

#[test]
fn imported_material_without_system_folder_enters_default() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = std::env::temp_dir().join(format!("kn-legacy-system-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let summary = migrate_legacy_snapshot_json(
        &lib.conn,
        &json!({
            "cards": [
                {"id": "m1", "kind": "material", "title": "提取无归属", "folderId": "folder:unfiled"},
                {"id": "m2", "kind": "material", "title": "提取有归属", "folderId": "folder:unfiled", "systemFolderId": "system-folder:default"},
                {"id": "t1", "kind": "topic", "title": "主题不入体系", "folderId": "folder:unfiled"}
            ]
        })
        .to_string(),
    )?;
    assert_eq!(summary.cards_imported, 3);
    let tree = call(
        &mut lib.conn,
        "mobileTree",
        json!({"zone": "system", "containerId": "system-folder:default", "parentId": ""}),
    )?;
    let items = tree["items"].as_array().cloned().unwrap_or_default();
    let ids: Vec<String> = items
        .iter()
        .filter_map(|i| i["id"].as_str().map(String::from))
        .collect();
    assert_eq!(ids, vec!["m1".to_string(), "m2".to_string()]);
    let browse = call(
        &mut lib.conn,
        "mobileBrowse",
        json!({"zone": "all", "query": "@T", "limit": 20}),
    )?;
    assert_eq!(browse["totalCount"], 2);
    assert!(browse["items"]
        .as_array()
        .ok_or("items missing")?
        .iter()
        .all(|i| i["systemFolderId"] == "system-folder:default"));
    Ok(())
}

#[test]
fn imported_deck_settings_and_offline_trash_are_preserved() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("kn-legacy-trash-{}", uuid::Uuid::new_v4()));
    let lib = LibraryConn::open(&dir, true)?;
    let summary = migrate_legacy_snapshot_json(
        &lib.conn,
        &json!({
            "decks": [
                {"id": "review-deck:default", "title": "默认牌组", "position": -999999},
                {"id": "review-deck:custom", "title": "自定义", "position": 1}
            ],
            "deckSettings": {
                "review-deck:custom": {"desiredRetention": 0.9, "newPerDay": 12},
                "123": {"desiredRetention": 0.8},
                "review-deck:default": {}
            },
            "cards": [{"id": "live", "kind": "cloze", "title": "活动卡", "deckId": "review-deck:custom"}],
            "offlineTrash": [{
                "id": "gone", "kind": "cloze", "title": "已删卡", "content": "旧正文", "answer": "旧答案",
                "folderId": "folder:unfiled", "trashAt": 1234, "enabled": false,
                "state": {"cardId": "gone", "state": 2, "reps": 3}
            }],
            "offlineDefaultTrashAt": 4321
        })
        .to_string(),
    )?;
    assert_eq!(summary.cards_imported, 2);
    let overrides: String = lib.conn.query_row(
        "SELECT overrides FROM deck_settings WHERE folder_id='review-deck:custom'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(overrides, r#"{"desiredRetention":0.9,"newPerDay":12}"#);
    let setting_count: i64 = lib.conn.query_row(
        "SELECT count(*) FROM deck_settings WHERE folder_id IN ('review-deck:default','123')",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(setting_count, 0);
    let trash: (i64, String, i64) = lib.conn.query_row(
        "SELECT deleted_at, parent_id, (SELECT enabled FROM review_cards WHERE node_id='gone') FROM trash WHERE node_id='gone'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(trash, (1234, "folder:unfiled".to_string(), 0));
    let deleted: Option<String> = lib.conn.query_row(
        "SELECT deleted_at FROM nodes WHERE id='gone'",
        [],
        |r| r.get(0),
    )?;
    assert!(deleted.is_some());
    let default_trash: i64 = lib.conn.query_row(
        "SELECT deleted_at FROM trash WHERE node_id='folder:unfiled'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(default_trash, 4321);
    let live_trash: i64 = lib.conn.query_row(
        "SELECT count(*) FROM trash WHERE node_id='live'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(live_trash, 0);
    Ok(())
}

#[test]
fn imported_legacy_attachments_become_desktop_document_objects() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("kn-legacy-doc-{}", uuid::Uuid::new_v4()));
    let lib = LibraryConn::open(&dir, true)?;
    let id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let box_id = "12345678-1234-1234-1234-123456789abc";
    let content = format!("前文 ![[asset:{id}|图注|ir-name=%E5%9B%BE.png]] 后文\n```\n![[asset:{id}]]\n```");
    migrate_legacy_snapshot_json(
        &lib.conn,
        &json!({"cards": [{"id": "a", "kind": "topic", "title": "附件", "content": content}]})
            .to_string(),
    )?;
    let (text, objects): (String, String) = lib.conn.query_row(
        "SELECT content, content_objects FROM nodes WHERE id='a'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(text, "前文 \u{FFFC} 后文\n```\n![[asset:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef]]\n```");
    let parsed: serde_json::Value = serde_json::from_str(&objects)?;
    assert_eq!(parsed.as_array().map(Vec::len), Some(1));
    assert_eq!(parsed[0]["at"], 3);
    assert_eq!(parsed[0]["embed"]["assetId"], id);
    assert_eq!(parsed[0]["embed"]["display"], "图注");
    assert_eq!(parsed[0]["embed"]["name"], "图.png");
    assert_eq!(parsed[0]["embed"]["boxes"], json!([]));
    assert_eq!(parsed[0]["embed"]["mask"], serde_json::Value::Null);
    let mask = format!("![[asset:{id}|ir-mask={box_id},0.1,0.2,0.3,0.4]]");
    migrate_legacy_snapshot_json(
        &lib.conn,
        &json!({"cards": [{"id": "b", "kind": "topic", "title": "遮罩", "answer": mask}]}).to_string(),
    )?;
    let answer_objects: String = lib.conn.query_row(
        "SELECT answer_objects FROM nodes WHERE id='b'",
        [],
        |r| r.get(0),
    )?;
    let parsed: serde_json::Value = serde_json::from_str(&answer_objects)?;
    assert_eq!(parsed[0]["embed"]["mask"]["id"], box_id);
    assert_eq!(parsed[0]["embed"]["display"], "");
    Ok(())
}
