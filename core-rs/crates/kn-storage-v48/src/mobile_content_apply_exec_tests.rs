//! 挂载端内容应用执行单测公共夹具与基础用例（由 `mobile_content_apply_exec_tests` 拆分子模块）。
use crate::connection::LibraryConn;
use crate::mobile::call_with_version;
use crate::mobile_content_write::sha256_hex;
use crate::mobile_content_write_capture::make_content_version;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
type NodeRowTuple = (
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    Option<i64>,
    i64,
    Option<String>,
);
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

fn create_folder(db: &mut Connection) -> KnResult<String> {
    let folder = op(
        db,
        "mobileZoneCreate",
        json!({"zone": "todo", "parentId": null, "title": "内容测试", "now": NOW}),
    )?;
    Ok(folder["id"].as_str().unwrap_or("").to_owned())
}

fn create_card(
    db: &mut Connection,
    folder: &str,
    id: &str,
    title: &str,
    content: &str,
) -> KnResult<()> {
    op(
        db,
        "mobileCardSave",
        json!({
            "id": id, "kind": "material", "title": title, "content": content, "answer": "",
            "parentId": folder, "folderId": folder, "tags": [], "updatedAt": NOW,
        }),
    )?;
    Ok(())
}

fn version_for(node: &str, parents: &[String], value: Value) -> KnResult<Value> {
    make_content_version(fake_hash, node, &json!(parents), &value, None)
}

fn card_value(folder: &str, title: &str, content: &str) -> Value {
    json!({
        "kind": "material",
        "parentId": folder,
        "sourceId": null,
        "title": title,
        "content": content,
        "answer": "",
        "anchor": null,
        "position": 1,
        "priority": 5,
    })
}

fn capture_card(db: &mut Connection, card: &str) -> TR<Value> {
    let captured = op(db, "mobileContentCaptureDirty", json!({}))?;
    let versions = captured["versions"].as_array().ok_or("捕获结果不是数组")?;
    versions
        .iter()
        .find(|version| version["nodeId"] == card)
        .cloned()
        .ok_or_else(|| "未捕获到卡片版本".into())
}

#[test]
fn apply_pending_inserts_node_and_clears_pending() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        let value = card_value(&folder, "远端卡", "正文");
        let version = version_for("remote-card", &[], value)?;
        let version_id = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        let received = op(db, "mobileContentReceive", json!({"versions": [version]}))?;
        assert_eq!(received["received"], 1);

        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 1);
        assert_eq!(result["merged"], 0);
        assert_eq!(result["conflicts"], json!([]));
        assert_eq!(result["structureConflicts"], json!([]));
        assert_eq!(result["pending"], json!([]));
        assert_eq!(result["pendingNodeIds"], json!([]));
        assert_eq!(result["missingAssets"], json!([]));
        assert_eq!(result["degraded"], json!([]));

        let (kind, parent_id, title, content, folder_id, priority, study_ready, deleted): NodeRowTuple = db.query_row(
            "SELECT kind,parent_id,title,content,folder_id,priority,study_ready,deleted_at FROM nodes WHERE id='remote-card'",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )?;
        assert_eq!(kind, "material");
        assert_eq!(parent_id.as_deref(), Some(folder.as_str()));
        assert_eq!(title, "远端卡");
        assert_eq!(content, "正文");
        assert_eq!(folder_id.as_deref(), Some(folder.as_str()));
        assert_eq!(priority, Some(5));
        assert_eq!(study_ready, 1);
        assert_eq!(deleted, None);
        let system_card: i64 = db.query_row(
            "SELECT count(*) FROM system_cards WHERE node_id='remote-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(system_card, 1);
        let (local_version, applied): (String, Option<String>) = db.query_row(
            "SELECT version_id,applied_version_id FROM sync_content_local WHERE node_id='remote-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(local_version, version_id);
        assert_eq!(applied.as_deref(), Some(version_id.as_str()));
        let pending: i64 = db.query_row("SELECT count(*) FROM sync_content_pending", [], |r| {
            r.get(0)
        })?;
        assert_eq!(pending, 0);

        let again = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(again["applied"], 0);
        assert_eq!(again["pendingNodeIds"], json!([]));
        Ok(())
    })
}

#[test]
fn conflicts_list_and_resolve_remote_merges_heads() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(db, &folder, "conflict-card", "本地", "本地正文")?;
        let local = capture_card(db, "conflict-card")?;
        let local_id = local["id"].as_str().ok_or("缺少本地版本号")?.to_owned();
        let mut remote_value = local["value"].clone();
        remote_value["title"] = json!("远端");
        remote_value["content"] = json!("远端正文");
        let remote = version_for("conflict-card", &[], remote_value)?;
        let remote_id = remote["id"].as_str().ok_or("缺少远端版本号")?.to_owned();
        let received = op(db, "mobileContentReceive", json!({"versions": [remote]}))?;
        assert_eq!(received["received"], 1);

        let conflicts = op(db, "mobileContentConflictsList", json!({}))?;
        let list = conflicts.as_array().ok_or("冲突列表不是数组")?;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["kind"], "content");
        assert_eq!(list[0]["nodeId"], "conflict-card");
        assert_eq!(list[0]["localVersionId"], local_id);
        assert_eq!(
            list[0]["versions"].as_array().map(|items| items.len()),
            Some(2)
        );

        let applied = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(applied["applied"], 0);
        let pending_conflicts = applied["conflicts"].as_array().ok_or("冲突结果不是数组")?;
        assert_eq!(pending_conflicts.len(), 1);
        assert_eq!(pending_conflicts[0]["nodeId"], "conflict-card");
        let version_ids = pending_conflicts[0]["versionIds"]
            .as_array()
            .ok_or("冲突版本不是数组")?;
        assert_eq!(version_ids.len(), 2);
        assert!(version_ids.iter().any(|id| id == local_id.as_str()));
        assert!(version_ids.iter().any(|id| id == remote_id.as_str()));
        assert_eq!(applied["pendingNodeIds"], json!(["conflict-card"]));
        let title: String = db.query_row(
            "SELECT title FROM nodes WHERE id='conflict-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(title, "本地");

        let stale = op(
            db,
            "mobileContentResolve",
            json!({
                "nodeId": "conflict-card",
                "expectedHeads": [local_id],
                "choice": "remote",
            }),
        );
        assert!(matches!(stale, Err(KnError::InvalidInput(_))));

        let resolved = op(
            db,
            "mobileContentResolve",
            json!({
                "nodeId": "conflict-card",
                "expectedHeads": [local_id, remote_id],
                "choice": "remote",
            }),
        )?;
        assert_eq!(resolved["ok"], true);
        assert_eq!(resolved["status"], "applied");
        let merged_id = resolved["versionId"]
            .as_str()
            .ok_or("缺少合并版本号")?
            .to_owned();
        let (title, content): (String, String) = db.query_row(
            "SELECT title,content FROM nodes WHERE id='conflict-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(title, "远端");
        assert_eq!(content, "远端正文");
        let (local_version, applied_version): (String, Option<String>) = db.query_row(
            "SELECT version_id,applied_version_id FROM sync_content_local WHERE node_id='conflict-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(local_version, merged_id);
        assert_eq!(applied_version.as_deref(), Some(merged_id.as_str()));
        let pending: i64 = db.query_row("SELECT count(*) FROM sync_content_pending", [], |r| {
            r.get(0)
        })?;
        assert_eq!(pending, 0);
        let after = op(db, "mobileContentConflictsList", json!({}))?;
        assert_eq!(after, json!([]));
        Ok(())
    })
}

#[test]
fn resolve_local_keeps_local_content() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(db, &folder, "local-card", "本地", "本地正文")?;
        let local = capture_card(db, "local-card")?;
        let local_id = local["id"].as_str().ok_or("缺少本地版本号")?.to_owned();
        let mut remote_value = local["value"].clone();
        remote_value["title"] = json!("远端");
        let remote = version_for("local-card", &[], remote_value)?;
        let remote_id = remote["id"].as_str().ok_or("缺少远端版本号")?.to_owned();
        op(db, "mobileContentReceive", json!({"versions": [remote]}))?;
        let resolved = op(
            db,
            "mobileContentResolve",
            json!({
                "nodeId": "local-card",
                "expectedHeads": [local_id, remote_id],
                "choice": "local",
            }),
        )?;
        assert_eq!(resolved["ok"], true);
        assert_eq!(resolved["status"], "applied");
        let title: String =
            db.query_row("SELECT title FROM nodes WHERE id='local-card'", [], |r| {
                r.get(0)
            })?;
        assert_eq!(title, "本地");
        let merged_id = resolved["versionId"].as_str().ok_or("缺少合并版本号")?;
        let local_version: String = db.query_row(
            "SELECT version_id FROM sync_content_local WHERE node_id='local-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(local_version, merged_id);
        Ok(())
    })
}

#[test]
fn apply_pending_reports_structure_and_missing_assets() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        let missing_parent = card_value("no-such-folder", "缺父卡", "正文");
        let orphan_version = version_for("missing-parent-card", &[], missing_parent)?;
        let asset_id = "a".repeat(64);
        let mut asset_value = card_value(&folder, "缺附件", &format!("图 ![[asset:{asset_id}]]"));
        asset_value["position"] = json!(2);
        let asset_version = version_for("asset-card", &[], asset_value)?;
        op(
            db,
            "mobileContentReceive",
            json!({"versions": [orphan_version, asset_version]}),
        )?;
        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 0);
        assert_eq!(result["conflicts"], json!([]));
        let structures = result["structureConflicts"]
            .as_array()
            .ok_or("结构冲突不是数组")?;
        assert_eq!(structures.len(), 1);
        assert_eq!(structures[0]["nodeId"], "missing-parent-card");
        assert_eq!(structures[0]["reason"], "parent");
        assert_eq!(structures[0]["ids"], json!(["no-such-folder"]));
        assert_eq!(result["missingAssets"], json!([asset_id]));
        assert_eq!(
            result["pendingNodeIds"],
            json!(["asset-card", "missing-parent-card"])
        );
        let nodes: i64 = db.query_row(
            "SELECT count(*) FROM nodes WHERE id IN ('missing-parent-card','asset-card')",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(nodes, 0);
        Ok(())
    })
}

#[test]
fn apply_pending_soft_deletes_tombstone() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(db, &folder, "delete-card", "待删", "正文")?;
        let local = capture_card(db, "delete-card")?;
        let local_id = local["id"].as_str().ok_or("缺少本地版本号")?.to_owned();
        let tombstone = version_for("delete-card", &[local_id], Value::Null)?;
        let tombstone_id = tombstone["id"].as_str().ok_or("缺少墓碑版本号")?.to_owned();
        op(db, "mobileContentReceive", json!({"versions": [tombstone]}))?;
        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 1);
        assert_eq!(result["pendingNodeIds"], json!([]));
        let deleted_at: Option<String> = db.query_row(
            "SELECT deleted_at FROM nodes WHERE id='delete-card'",
            [],
            |r| r.get(0),
        )?;
        assert!(deleted_at.is_some());
        let trash: i64 = db.query_row(
            "SELECT count(*) FROM trash WHERE node_id='delete-card' AND purged_at IS NULL",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(trash, 1);
        let (local_version, applied): (String, Option<String>) = db.query_row(
            "SELECT version_id,applied_version_id FROM sync_content_local WHERE node_id='delete-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(local_version, tombstone_id);
        assert_eq!(applied.as_deref(), Some(tombstone_id.as_str()));
        Ok(())
    })
}

#[test]
fn resolve_rejects_unknown_choice() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(db, &folder, "bad-card", "本地", "正文")?;
        let local = capture_card(db, "bad-card")?;
        let local_id = local["id"].as_str().ok_or("缺少本地版本号")?.to_owned();
        let mut remote_value = local["value"].clone();
        remote_value["title"] = json!("远端");
        let remote = version_for("bad-card", &[], remote_value)?;
        let remote_id = remote["id"].as_str().ok_or("缺少远端版本号")?.to_owned();
        op(db, "mobileContentReceive", json!({"versions": [remote]}))?;
        let err = op(
            db,
            "mobileContentResolve",
            json!({
                "nodeId": "bad-card",
                "expectedHeads": [local_id, remote_id],
                "choice": "not-a-head",
            }),
        );
        assert!(matches!(err, Err(KnError::InvalidInput(_))));
        Ok(())
    })
}

fn insert_version_row(
    db: &Connection,
    version_id: &str,
    node_id: &str,
    parents: &[String],
    value: &Value,
) -> TR<()> {
    db.execute(
        "INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at,seq) \
         VALUES(?1,?2,?3,?4,?5,(SELECT COALESCE(MAX(seq),0)+1 FROM sync_content_versions))",
        rusqlite::params![
            version_id,
            node_id,
            serde_json::to_string(&json!(parents))?,
            serde_json::to_string(value)?,
            NOW,
        ],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO sync_content_pending VALUES(?1)",
        [node_id],
    )?;
    Ok(())
}

#[cfg(test)]
#[path = "mobile_content_apply_exec_tests_anchors.rs"]
mod tests_anchors;
#[cfg(test)]
#[path = "mobile_content_apply_exec_tests_transition.rs"]
mod tests_transition;
