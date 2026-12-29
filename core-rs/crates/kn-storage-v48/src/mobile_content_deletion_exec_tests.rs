//! 挂载端内容删除/恢复请求执行单测：删除请求生成墓碑并软删节点、恢复请求还原节点、
//! 内容写入触发锚点重映射与无效请求拒绝。
use crate::connection::LibraryConn;
use crate::mobile::call_with_version;
use crate::mobile_content_write::sha256_hex;
use crate::mobile_content_write_capture::make_content_version;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;

fn fake_hash(args: &Value) -> KnResult<Value> {
    let node = args
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput("缺少节点".into()))?;
    let parents = args.get("parents").cloned().unwrap_or_else(|| json!([]));
    let value = args.get("value").cloned().unwrap_or(Value::Null);
    let payload = format!(
        "v1|{node}|{}|{}",
        serde_json::to_string(&parents).map_err(|e| KnError::Serialization(e.to_string()))?,
        serde_json::to_string(&value).map_err(|e| KnError::Serialization(e.to_string()))?
    );
    let mut out = json!({
        "id": sha256_hex(&payload),
        "nodeId": node,
        "parents": parents,
        "value": value,
    });
    if let Some(created) = args.get("createdAt") {
        out["createdAt"] = created.clone();
    }
    Ok(out)
}

fn op(db: &mut Connection, name: &str, args: Value) -> KnResult<Value> {
    call_with_version(db, name, args, fake_hash)
}

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-content-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn create_card(db: &mut Connection, id: &str, title: &str, content: &str) -> KnResult<String> {
    let folder = op(
        db,
        "mobileZoneCreate",
        json!({"zone": "todo", "parentId": null, "title": "删除测试", "now": NOW}),
    )?;
    let folder_id = folder["id"].as_str().unwrap_or("").to_owned();
    op(
        db,
        "mobileCardSave",
        json!({
            "id": id, "kind": "material", "title": title, "content": content, "answer": "",
            "parentId": folder_id, "folderId": folder_id, "tags": [], "updatedAt": NOW,
        }),
    )?;
    Ok(folder_id)
}

fn capture_card(db: &mut Connection, card: &str) -> TR<Value> {
    let captured = op(db, "mobileContentCaptureDirty", json!({}))?;
    let versions = captured["versions"].as_array().ok_or("捕获结果不是数组")?;
    versions
        .iter()
        .find(|version| version["nodeId"] == card)
        .cloned()
        .ok_or_else(|| format!("未捕获到卡片版本：{card}").into())
}

fn deletion_raw(parent: &Value) -> KnResult<Value> {
    let node_id = parent["nodeId"].as_str().unwrap_or_default().to_owned();
    let parent_id = parent["id"].as_str().unwrap_or_default().to_owned();
    let parents = json!([parent_id]);
    let deletion = make_content_version(fake_hash, &node_id, &parents, &Value::Null, None)?;
    Ok(json!({
        "id": deletion["id"],
        "nodeId": node_id,
        "parents": parents,
        "value": Value::Null,
        "createdAt": NOW,
    }))
}

fn version_for(parent: &Value, value: &Value) -> KnResult<Value> {
    let node_id = parent["nodeId"].as_str().unwrap_or_default().to_owned();
    let parent_id = parent["id"].as_str().unwrap_or_default().to_owned();
    let version = make_content_version(fake_hash, &node_id, &json!([parent_id]), value, None)?;
    Ok(json!({
        "id": version["id"],
        "nodeId": node_id,
        "parents": [parent_id],
        "value": value.clone(),
        "createdAt": NOW,
    }))
}

fn seed_anchored_parent(
    db: &mut Connection,
    parent_id: &str,
    old_content: &str,
    old_anchor: &Value,
) -> TR<()> {
    let folder = create_card(db, parent_id, "锚点父卡", old_content)?;
    let anchor = serde_json::to_string(old_anchor)?;
    db.execute(
        "INSERT INTO nodes(id,parent_id,folder_id,kind,title,content,answer,anchor,position,created_at,updated_at) \
         VALUES('related-peer',?1,?1,'material','关联卡','关联正文','',NULL,2,?2,?2)",
        params![folder, "2023-11-14T22:13:20Z"],
    )?;
    db.execute(
        "INSERT INTO nodes(id,parent_id,folder_id,source_id,kind,title,content,answer,anchor,position,created_at,updated_at) \
         VALUES('anchor-child',?1,?1,?2,'material','提取卡','提取正文','',?3,1,?4,?4)",
        params![folder, parent_id, anchor, "2023-11-14T22:13:20Z"],
    )?;
    db.execute(
        "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor) VALUES(?1,'related-peer','related',?1,?2)",
        params![parent_id, anchor],
    )?;
    db.execute(
        "INSERT INTO card_dependency_overrides(dependent_id,prerequisite_id,mode,prerequisite_anchor) VALUES('anchor-child',?1,'require',?2)",
        params![parent_id, anchor],
    )?;
    db.execute(
        "DELETE FROM sync_content_dirty WHERE node_id IN (?1,'anchor-child','related-peer')",
        [parent_id],
    )?;
    Ok(())
}

fn expect_anchors(db: &Connection, expected: &Value) -> TR<()> {
    let child_anchor: Option<String> = db.query_row(
        "SELECT anchor FROM nodes WHERE id='anchor-child'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(
        child_anchor
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok()),
        Some(expected.clone())
    );
    let related_anchor: String = db.query_row(
        "SELECT anchor FROM card_relations WHERE parent_id='card-del-anchor' AND child_id='related-peer' AND kind='related'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&related_anchor)?, *expected);
    let prereq_anchor: String = db.query_row(
        "SELECT prerequisite_anchor FROM card_dependency_overrides WHERE dependent_id='anchor-child' AND prerequisite_id='card-del-anchor'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&prereq_anchor)?, *expected);
    Ok(())
}

#[test]
fn delete_write_remaps_child_and_directed_anchors_without_degraded() -> TR<()> {
    run(|db| {
        let old_content = "第一段锚点\n第二段";
        let new_content = "新增前缀\n第一段锚点\n第二段";
        let old_stamp =
            crate::mobile_anchors::stamp(&old_content.encode_utf16().collect::<Vec<u16>>());
        let old_anchor = json!({
            "quote": "第一段锚点",
            "prefix": "",
            "suffix": "\n第二段",
            "start": 0,
            "ranges": [{"start": 0, "end": 5}],
            "stamp": old_stamp,
        });
        seed_anchored_parent(db, "card-del-anchor", old_content, &old_anchor)?;
        let (folder_id, priority): (String, Option<i64>) = db.query_row(
            "SELECT folder_id,priority FROM nodes WHERE id='card-del-anchor'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let stored = crate::mobile_content_deletion_exec::read_node_row(db, "card-del-anchor")?;
        let mut degraded = Vec::new();
        crate::mobile_content_deletion_exec::write_synced_node(
            db,
            "card-del-anchor",
            &parent_value(&folder_id, new_content),
            &json!({"priority": priority, "folderId": folder_id}),
            &Value::Null,
            false,
            stored.as_ref(),
            &mut degraded,
            NOW,
        )?;
        assert!(degraded.is_empty(), "degraded={degraded:?}");
        let expected_anchor = json!({
            "quote": "第一段锚点",
            "prefix": "新增前缀\n",
            "suffix": "\n第二段",
            "start": 5,
            "ranges": [{"start": 5, "end": 10}],
            "stamp": crate::mobile_anchors::stamp(&new_content.encode_utf16().collect::<Vec<u16>>()),
        });
        expect_anchors(db, &expected_anchor)?;
        Ok(())
    })
}

fn parent_value(folder_id: &str, content: &str) -> Value {
    json!({
        "kind": "material",
        "parentId": folder_id,
        "sourceId": null,
        "title": "锚点父卡",
        "content": content,
        "answer": "",
        "anchor": null,
        "position": 1,
        "priority": 5,
    })
}

#[test]
fn delete_request_creates_tombstone_and_soft_deletes_node() -> TR<()> {
    run(|db| {
        create_card(db, "card-del-1", "待删除", "正文")?;
        let parent = capture_card(db, "card-del-1")?;
        let raw = deletion_raw(&parent)?;
        let deletion_id = raw["id"].as_str().ok_or("缺少删除版本号")?.to_owned();

        let report = op(db, "mobileContentDeleteReceive", json!({"deletion": raw}))?;
        assert_eq!(report["receipt"]["nodeId"], "card-del-1");
        assert_eq!(report["receipt"]["deletionId"], deletion_id);
        assert_eq!(report["receipt"]["status"], "applied");
        assert_eq!(report["receipt"]["headId"], deletion_id);
        assert_eq!(report["changed"], true);
        assert!(report["receipt"].get("moved").is_none());

        let deleted_at: Option<String> = db.query_row(
            "SELECT deleted_at FROM nodes WHERE id='card-del-1'",
            [],
            |r| r.get(0),
        )?;
        assert!(deleted_at.is_some());
        let (trash_deleted, trash_restored): (Option<i64>, Option<i64>) = db.query_row(
            "SELECT deleted_at,restored_at FROM trash WHERE node_id='card-del-1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert!(trash_deleted.is_some());
        assert_eq!(trash_restored, None);
        let local: String = db.query_row(
            "SELECT version_id FROM sync_content_local WHERE node_id='card-del-1'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(local, deletion_id);
        let version_count: i64 = db.query_row(
            "SELECT count(*) FROM sync_content_versions WHERE version_id=?1 AND node_id='card-del-1' AND value='null'",
            [&deletion_id],
            |r| r.get(0),
        )?;
        assert_eq!(version_count, 1);
        let pending: i64 = db.query_row(
            "SELECT count(*) FROM sync_content_pending WHERE node_id='card-del-1'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(pending, 0);
        let dirty: i64 = db.query_row(
            "SELECT count(*) FROM sync_content_dirty WHERE node_id='card-del-1'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(dirty, 0);
        Ok(())
    })
}

#[test]
fn restore_request_restores_node() -> TR<()> {
    run(|db| {
        create_card(db, "card-del-2", "待恢复", "原正文")?;
        let parent = capture_card(db, "card-del-2")?;
        let raw = deletion_raw(&parent)?;
        let deletion_id = raw["id"].as_str().ok_or("缺少删除版本号")?.to_owned();
        let deleted = op(
            db,
            "mobileContentDeleteReceive",
            json!({"deletion": raw.clone()}),
        )?;
        assert_eq!(deleted["receipt"]["status"], "applied");

        let restored = op(
            db,
            "mobileContentDeleteReceive",
            json!({"deletion": raw, "restore": true}),
        )?;
        let head_id = restored["receipt"]["headId"]
            .as_str()
            .ok_or("缺少恢复头版本号")?
            .to_owned();
        assert_eq!(restored["receipt"]["status"], "applied");
        assert_eq!(restored["receipt"]["deletionId"], deletion_id);
        assert_ne!(head_id, deletion_id);
        assert_eq!(restored["changed"], true);

        let (title, content, deleted_at): (String, String, Option<String>) = db.query_row(
            "SELECT title,content,deleted_at FROM nodes WHERE id='card-del-2'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(title, "待恢复");
        assert_eq!(content, "原正文");
        assert_eq!(deleted_at, None);
        let restored_at: Option<i64> = db.query_row(
            "SELECT restored_at FROM trash WHERE node_id='card-del-2'",
            [],
            |r| r.get(0),
        )?;
        assert!(restored_at.is_some());
        let local: String = db.query_row(
            "SELECT version_id FROM sync_content_local WHERE node_id='card-del-2'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(local, head_id);
        let parents: String = db.query_row(
            "SELECT parents FROM sync_content_versions WHERE version_id=?1",
            [&head_id],
            |r| r.get(0),
        )?;
        assert_eq!(parents, json!([deletion_id]).to_string());
        Ok(())
    })
}

#[test]
fn invalid_delete_request_is_rejected() -> TR<()> {
    run(|db| {
        for args in [
            json!({}),
            json!({"deletion": {"id": "x"}}),
            json!({"deletion": null}),
            json!({"deletion": {"id": "a".repeat(64), "nodeId": "n", "parents": ["b".repeat(64)], "value": null, "createdAt": 1}}),
            json!({"deletion": {"id": "a".repeat(64), "nodeId": "n", "parents": ["b".repeat(64)], "value": null, "createdAt": 1}, "restore": "true"}),
        ] {
            let err = op(db, "mobileContentDeleteReceive", args).err();
            assert!(
                matches!(err, Some(KnError::InvalidInput(ref message)) if message == "收到无效的卡片版本。"),
                "{err:?}"
            );
        }
        Ok(())
    })
}

fn set_setting(db: &Connection, key: &str, value: &Value) -> TR<()> {
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, serde_json::to_string(value)?],
    )?;
    Ok(())
}

fn get_setting(db: &Connection, key: &str) -> TR<Option<Value>> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()?;
    raw.map(|text| serde_json::from_str(&text).map_err(Into::into))
        .transpose()
}

#[test]
fn deletion_exec_applies_reading_point_move_without_degraded() -> TR<()> {
    run(|db| {
        let node_id = "card-del-points";
        let _folder = create_card(db, node_id, "点卡", "front")?;
        db.execute(
            "UPDATE nodes SET kind='cloze',content='front',answer='answer',content_objects='[]',answer_objects='[]' WHERE id=?1",
            [node_id],
        )?;
        let raw_points = json!([{
            "id": "p1",
            "name": "要点",
            "section": "answer",
            "ranges": [{"start": 0, "end": 2}],
        }]);
        set_setting(db, &format!("cardReadingPoints:{node_id}"), &raw_points)?;
        let parent = capture_card(db, node_id)?;
        let mut value = parent["value"].as_object().ok_or("父版本缺少内容")?.clone();
        value.insert("kind".to_owned(), json!("material"));
        value.insert(
            "content".to_owned(),
            json!(
                "front

---

answer"
            ),
        );
        value.insert("answer".to_owned(), json!(""));
        value.insert("priorityScale".to_owned(), json!("ascending-v1"));
        let version = version_for(&parent, &Value::Object(value))?;
        let version_id = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        crate::mobile_content_deletion_exec::receive_versions(
            db,
            std::slice::from_ref(&version),
            fake_hash,
        )?;
        let mut degraded = Vec::new();
        let outcome = crate::mobile_content_deletion_exec::apply_node(
            db,
            node_id,
            fake_hash,
            false,
            &mut degraded,
        )?;
        assert!(degraded.is_empty(), "degraded={degraded:?}");
        assert_eq!(
            outcome.result["status"], "applied",
            "outcome={:?}",
            outcome.result
        );
        let expected_points = json!([{
            "id": "p1",
            "name": "要点",
            "section": "question",
            "ranges": [{"start": 12, "end": 14}],
        }]);
        assert_eq!(
            get_setting(db, &format!("cardReadingPoints:{node_id}"))?,
            Some(expected_points)
        );
        let receipt =
            get_setting(db, &format!("kindPointMove:{node_id}"))?.ok_or("缺少阅读点移动凭据")?;
        assert_eq!(receipt["version"], version_id);
        let (kind, content, answer): (String, String, String) = db.query_row(
            "SELECT kind,content,answer FROM nodes WHERE id=?1",
            [node_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(kind, "material");
        assert_eq!(
            content,
            "front

---

answer"
        );
        assert_eq!(answer, "");
        Ok(())
    })
}
