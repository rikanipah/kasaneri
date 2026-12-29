//! 挂载端内容同步日志核心单元测试：入队、捕获、分页、读取、缺失、接收、游标、回执与回收。
use crate::connection::LibraryConn;
use crate::mobile::call_with_version;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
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

fn create_card(db: &mut Connection) -> KnResult<String> {
    let folder = op(
        db,
        "mobileZoneCreate",
        json!({"zone": "todo", "parentId": null, "title": "内容测试", "now": NOW}),
    )?;
    let folder_id = folder["id"].as_str().unwrap_or("").to_owned();
    op(
        db,
        "mobileCardSave",
        json!({
            "id": "card-content-1", "kind": "material", "title": "标题", "content": "正文",
            "answer": "", "parentId": folder_id, "folderId": folder_id, "tags": [], "updatedAt": NOW,
        }),
    )?;
    Ok("card-content-1".to_owned())
}

#[test]
fn capture_list_read_missing_and_receive_roundtrip() -> TR<()> {
    run(|db| {
        let card = create_card(db)?;
        // 节点写入触发器已把卡片标脏，入队不再新增。
        let enqueued = op(db, "mobileContentEnqueue", json!({}))?;
        assert_eq!(enqueued["changes"], 0);
        let captured = op(db, "mobileContentCaptureDirty", json!({"limit": 500}))?;
        let versions = captured["versions"].as_array().ok_or("捕获结果不是数组")?;
        let version = versions
            .iter()
            .find(|v| v["nodeId"] == card)
            .ok_or("未捕获到卡片版本")?
            .clone();
        let vid = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        assert_eq!(vid.len(), 64);
        assert_eq!(version["nodeId"], card);
        assert_eq!(version["parents"], json!([]));

        // 再次捕获为空：脏队列已清空且本地版本已记录。
        let again = op(db, "mobileContentCaptureDirty", json!({}))?;
        assert_eq!(again["captured"], 0);

        let total = versions.len() as i64;
        let page = op(
            db,
            "mobileContentList",
            json!({"after": null, "limit": 200}),
        )?;
        assert_eq!(
            page["ids"].as_array().map(|a| a.len()),
            Some(total as usize)
        );
        assert!(page["ids"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some(vid.as_str()))));
        let since = op(db, "mobileContentList", json!({"since": 0, "limit": 200}))?;
        assert_eq!(
            since["entries"].as_array().map(|a| a.len()),
            Some(total as usize)
        );
        assert_eq!(since["more"], false);
        assert_eq!(since["lastSeq"], total);

        let read = op(db, "mobileContentRead", json!({"ids": [vid]}))?;
        let items = read.as_array().ok_or("读取结果不是数组")?;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], vid);
        assert_eq!(items[0]["nodeId"], card);
        assert_eq!(items[0]["value"]["title"], "标题");

        let other = "f".repeat(64);
        let missing = op(
            db,
            "mobileContentMissing",
            json!({"ids": [vid, other.clone()]}),
        )?;
        assert_eq!(missing, json!([other]));

        // 用同一内容构造远端版本：已存在版本被忽略，新版本入列并推进序号。
        let mut remote = version.clone();
        remote["value"]["title"] = json!("远端标题");
        let computed = fake_hash(&json!({
            "nodeId": card, "parents": [], "value": remote["value"],
        }))?;
        remote["id"] = computed["id"].clone();
        remote.as_object_mut().map(|o| o.remove("createdAt"));
        let received = op(
            db,
            "mobileContentReceive",
            json!({"versions": [remote.clone(), version.clone()]}),
        )?;
        assert_eq!(received["received"], 1);
        let new_id = computed["id"].as_str().ok_or("缺少远端版本号")?.to_owned();
        let missing_after = op(db, "mobileContentMissing", json!({"ids": [new_id.clone()]}))?;
        assert_eq!(missing_after, json!([]));
        let since2 = op(
            db,
            "mobileContentList",
            json!({"since": total, "limit": 200}),
        )?;
        assert_eq!(since2["entries"], json!([{"id": new_id, "seq": total + 1}]));
        // 重复接收不新增版本。
        let repeated = op(db, "mobileContentReceive", json!({"versions": [remote]}))?;
        assert_eq!(repeated["received"], 0);
        Ok(())
    })
}

#[test]
fn peer_seq_ack_and_gc_flow() -> TR<()> {
    run(|db| {
        let card = create_card(db)?;
        let captured = op(db, "mobileContentCaptureDirty", json!({}))?;
        assert!(captured["captured"].as_i64().unwrap_or(0) >= 1);
        let index = op(db, "mobileContentIndexId", json!({}))?;
        let index_id = index["indexId"].as_str().ok_or("缺少代次")?.to_owned();
        assert_eq!(index_id.len(), 36);

        let initial = op(
            db,
            "mobileContentPeerSeq",
            json!({"deviceId": "dev-1", "indexId": "idx-a"}),
        )?;
        assert_eq!(initial, 0);
        op(
            db,
            "mobileContentPeerSeqSave",
            json!({"deviceId": "dev-1", "indexId": "idx-a", "seq": 3}),
        )?;
        let saved = op(
            db,
            "mobileContentPeerSeq",
            json!({"deviceId": "dev-1", "indexId": "idx-a"}),
        )?;
        assert_eq!(saved, 3);
        let other_index = op(
            db,
            "mobileContentPeerSeq",
            json!({"deviceId": "dev-1", "indexId": "idx-b"}),
        )?;
        assert_eq!(other_index, 0);

        let rejected = op(
            db,
            "mobileContentAck",
            json!({"deviceId": "dev-1", "indexId": index_id, "seq": 99}),
        )?;
        assert_eq!(rejected["ok"], false);
        let seq_total = captured["versions"]
            .as_array()
            .map(|a| a.len())
            .unwrap_or(0) as i64;
        let accepted = op(
            db,
            "mobileContentAck",
            json!({"deviceId": "dev-1", "indexId": index_id, "seq": seq_total}),
        )?;
        assert_eq!(accepted["ok"], true);
        let duplicate = op(
            db,
            "mobileContentAck",
            json!({"deviceId": "dev-1", "indexId": index_id, "seq": seq_total}),
        )?;
        assert_eq!(duplicate["ok"], true);

        let gc = op(db, "mobileContentGc", json!({"requiredPeerIds": ["dev-1"]}))?;
        assert_eq!(gc["nodes"], 0);
        assert_eq!(gc["versions"], 0);
        assert_eq!(gc["skipped"], "");

        // 已确认版本推进 applied_version_id；卡片仍在，不回收任何版本。
        let applied: Option<String> = db
            .query_row(
                "SELECT applied_version_id FROM sync_content_local WHERE node_id=?1",
                [&card],
                |r| r.get(0),
            )
            .map_err(Box::new)?;
        assert!(applied.is_some());
        Ok(())
    })
}

#[test]
fn prepare_full_queues_and_captures_all_active() -> TR<()> {
    run(|db| {
        let _card = create_card(db)?;
        let prepared = op(db, "mobileContentPrepareFull", json!({}))?;
        assert!(prepared["captured"].as_i64().unwrap_or(0) >= 1);
        assert!(prepared["queued"].as_i64().unwrap_or(0) >= 0);
        let remaining: i64 =
            db.query_row("SELECT count(*) FROM sync_content_dirty", [], |r| r.get(0))?;
        assert_eq!(remaining, 0);
        Ok(())
    })
}

#[test]
fn restored_sequence_survives_missing_setting_and_failed_receive() -> TR<()> {
    run(|db| {
        let card = create_card(db)?;
        let index = op(db, "mobileContentIndexId", json!({}))?;
        op(db, "mobileContentCaptureDirty", json!({}))?;
        let before = op(db, "mobileContentList", json!({"since":0,"limit":200}))?["lastSeq"]
            .as_i64()
            .ok_or("缺少水位")?;
        assert!(before > 0);
        db.execute("DELETE FROM settings WHERE key='syncContentSequence'", [])?;
        assert!(op(db, "mobileContentReceive", json!({"versions":[{}]})).is_err());
        assert_eq!(
            super::setting_or_null(db, "syncContentSequence")?,
            Value::Null
        );
        db.execute("UPDATE nodes SET title='修改' WHERE id=?1", [&card])?;
        op(db, "mobileContentCaptureDirty", json!({}))?;
        assert_eq!(
            super::setting_or_null(db, "syncContentSequence")?,
            before + 1
        );
        assert_eq!(op(db, "mobileContentIndexId", json!({}))?, index);
        Ok(())
    })
}

#[test]
fn full_capture_continues_after_an_unchanged_page() -> TR<()> {
    run(|db| {
        db.execute_batch(
            "WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<501)
            INSERT INTO sync_content_dirty(node_id) SELECT printf('z-%04d',n) FROM ids;",
        )?;
        for _ in 0..2 {
            op(db, "mobileContentCaptureDirty", json!({}))?;
        }
        db.execute(
            "INSERT INTO sync_content_dirty SELECT node_id FROM sync_content_local",
            [],
        )?;
        let result = op(db, "mobileContentPrepareFull", json!({}))?;
        assert_eq!(result["captured"], 0);
        let remaining: i64 =
            db.query_row("SELECT count(*) FROM sync_content_dirty", [], |r| r.get(0))?;
        assert_eq!(remaining, 0);
        Ok(())
    })
}

#[test]
fn summary_only_capture_bounds_bridge_and_reports_remaining_rows() -> TR<()> {
    run(|db| {
        create_card(db)?;
        let args = json!({"summaryOnly":true,"limit":1});
        let index = op(db, "mobileContentIndexId", json!({}))?;
        let probe = op(
            db,
            "mobileContentList",
            json!({"since":9007199254740991_i64}),
        )?;
        assert_eq!(probe["indexId"], index["indexId"]);
        for more in [true, true, false] {
            let report = op(db, "mobileContentCaptureDirty", args.clone())?;
            assert_eq!(report, json!({"captured":1,"hasMore":more}));
        }
        assert_eq!(
            op(db, "mobileContentCaptureDirty", args)?,
            json!({"captured":0,"hasMore":false})
        );
        Ok(())
    })
}

#[test]
fn since_pagination_reports_index_id_and_after_does_not() -> TR<()> {
    run(|db| {
        create_card(db)?;
        op(db, "mobileContentCaptureDirty", json!({}))?;
        let index = op(db, "mobileContentIndexId", json!({}))?;
        assert!(index["indexId"].as_str().is_some_and(|s| !s.is_empty()));

        // since 分页携带当前代次，与 mobileContentIndexId 一致。
        let since = op(db, "mobileContentList", json!({"since": 0, "limit": 200}))?;
        assert!(since.get("indexId").is_some());
        assert_eq!(since["indexId"], index["indexId"]);

        // after 游标分页不带 indexId。
        let after = op(
            db,
            "mobileContentList",
            json!({"after": null, "limit": 200}),
        )?;
        assert!(after.get("indexId").is_none());
        Ok(())
    })
}
