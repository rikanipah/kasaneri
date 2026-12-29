//! 安卓关系库接口。按页返回轻量行，卡片正文只在打开单卡时读取。
use crate::card_ops::{card_create, card_get, card_save};
use crate::connection::{map_sql_err, now_millis};
use crate::tree_queries::tree_outline;
use kn_kernel::{CardCreateRequest, CardSaveRequest, KnError, KnResult, ZoneKind};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

#[path = "mobile_reschedule.rs"]
mod reschedule;
#[path = "mobile_structure_exchange.rs"]
mod structure_exchange;
#[path = "mobile_structure_write.rs"]
mod structure_write;
#[path = "mobile_sync_status.rs"]
mod sync_status;
#[path = "mobile_training.rs"]
mod training;

fn decode(text: &str) -> KnResult<Value> {
    serde_json::from_str(text).map_err(|e| KnError::Serialization(e.to_string()))
}

fn live_count(db: &Connection) -> KnResult<i64> {
    db.query_row(
        "SELECT coalesce(sum(total),0) FROM node_kind_totals WHERE kind<>'folder'",
        [],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn info(db: &Connection) -> KnResult<Value> {
    let rev: String = db
        .query_row(
            "SELECT revision FROM archive_revision WHERE id=1",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(
        json!({"relational":true,"streaming":true,"engine":"kn-storage-v48","cardCount":live_count(db)?,"rev":format!("v48:{rev}")}),
    )
}

pub(super) fn bootstrap(db: &Connection) -> KnResult<Value> {
    let mut out = info(db)?;
    let now = now_millis();
    let mut deck_counts = std::collections::HashMap::<String, (i64, i64, i64)>::new();
    {
        let mut stmt = db
            .prepare_cached(
                "SELECT r.review_deck_id,sum(r.stage=0),
                 sum(r.stage IN(1,3)),sum(r.stage=2)
                 FROM review_cards r JOIN nodes n ON n.id=r.node_id
                 WHERE n.deleted_at IS NULL AND n.kind='cloze' AND r.enabled=1
                   AND NOT EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='hold')
                 GROUP BY r.review_deck_id",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(map_sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(map_sql_err)?;
        for (id, n, l, rv) in rows {
            deck_counts.insert(id, (n, l, rv));
        }
    }
    for (name, zone) in [
        ("folders", ZoneKind::Todo),
        ("decks", ZoneKind::Review),
        ("systemFolders", ZoneKind::System),
    ] {
        let mut items = Vec::new();
        for c in tree_outline(db, zone, now)? {
            let mut item = json!({"id":c.id,"parentId":c.parent_id,"title":c.title,"position":c.position,
                              "totalCount":c.total_cards,"dueCount":c.due_cards});
            if let Some((n, l, rv)) = deck_counts.get(&c.id) {
                item["newCount"] = json!(n);
                item["learningCount"] = json!(l);
                item["reviewCount"] = json!(rv);
            }
            items.push(item);
        }
        out[name] = Value::Array(items);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='studySettings'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    out["settings"] = decode(raw.as_deref().unwrap_or("{}"))?;
    if !out["settings"].is_object() {
        return Err(KnError::InvalidInput("资料库的学习设置无法读取".into()));
    }
    let decks: String = db
        .query_row(
            "SELECT json_group_object(folder_id,json(overrides)) FROM deck_settings",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    out["deckSettings"] = decode(&decks)?;
    Ok(out)
}

pub(super) fn detail(db: &Connection, id: &str) -> KnResult<Value> {
    let Some(card) = card_get(db, id)?.filter(|c| c.kind != "folder" && c.deleted_at.is_none())
    else {
        return Ok(json!({"missing":true}));
    };
    let mut out = serde_json::to_value(&card).map_err(|e| KnError::Serialization(e.to_string()))?;
    out["deckId"] = json!(card.review_deck_id);
    out["stage"] = json!(card.review_stage);
    out["reviewState"] = decode(card.review_state_json.as_deref().unwrap_or("null"))?;
    out["hold"] = json!(card.tags.iter().any(|t| t == "hold"));
    if card.tags.iter().any(|t| t == "later") {
        out["laterCount"] = json!(crate::mobile_queue::later_count(db, id)?);
    }
    let extra:String=db.query_row("SELECT json_object('updatedAt',cast(round(unixepoch(n.updated_at,'subsec')*1000) as integer),
        'reviewRevision',r.revision,'readingRevision',s.revision,'readingEligible',json(CASE WHEN s.eligible=1 THEN 'true' ELSE 'false' END),
        'readingOrigin',json((SELECT value FROM settings WHERE key='todoOrigin:'||n.id)),
        'readingPosition',s.reading_position,'readingLastAt',s.last_read_at,
        'readingBuriedUntil',s.buried_until,'reviewBuriedUntil',r.buried_until)
        FROM nodes n LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE n.id=?1",[id],|r|r.get(0)).map_err(map_sql_err)?;
    for (k, v) in decode(&extra)?.as_object().into_iter().flatten() {
        out[k] = v.clone();
    }
    crate::mobile_document::decorate(db, &card, &mut out)?;
    Ok(out)
}

pub(super) fn blank_title(db: &Connection) -> KnResult<String> {
    let mut stmt = db
        .prepare(
            "SELECT DISTINCT title FROM nodes WHERE deleted_at IS NULL AND kind<>'folder'
        AND title GLOB '空白卡片([1-9]*)' ORDER BY length(title),title",
        )
        .map_err(map_sql_err)?;
    let mut n = 1;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let title: String = row.get(0).map_err(map_sql_err)?;
        if title == format!("空白卡片({n})") {
            n += 1;
        }
    }
    Ok(format!("空白卡片({n})"))
}

fn save(db: &mut Connection, mut args: Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let id = args["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| KnError::InvalidInput("缺少卡片编号".into()))?
        .to_owned();
    if args.get("kind").is_some() {
        args["reviewDeckId"] = args["deckId"].clone();
        args["nowMs"] = args["updatedAt"].clone();
        let mut req: CardCreateRequest = serde_json::from_value(args.clone())
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        if !matches!(req.kind.as_str(), "topic" | "material" | "cloze") {
            return Err(KnError::InvalidInput("无效卡片类型".into()));
        }
        if req.title.trim().is_empty() {
            req.title = blank_title(&tx)?;
        }
        let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL)",[&req.parent_id],|r|r.get(0)).map_err(map_sql_err)?;
        if !valid || req.folder_id.as_deref() != Some(req.parent_id.as_str()) {
            return Err(KnError::InvalidInput("建卡文件夹无效".into()));
        }
        card_create(&tx, &req)?;
        if req.kind == "cloze" {
            let tz = args["tz"]
                .as_str()
                .map(|name| kn_domain::study_day::TzSpec::Iana(name.to_owned()));
            crate::mobile_reset::history::register(
                &tx,
                &id,
                req.now_ms.unwrap_or_else(now_millis),
                tz.as_ref(),
                &crate::mobile_reset::study(&tx)?,
            )?;
        }
        let tags: Vec<String> =
            serde_json::from_value(args.get("tags").cloned().unwrap_or_else(|| json!([])))
                .map_err(|e| KnError::Serialization(e.to_string()))?;
        crate::card_ops::replace_tags(&tx, &id, &tags)?;
    } else {
        let expected = args.get("expectedRevision").cloned();
        let mut req: CardSaveRequest =
            serde_json::from_value(args).map_err(|e| KnError::Serialization(e.to_string()))?;
        let current = card_get(&tx, &id)?
            .filter(|c| c.kind != "folder" && c.deleted_at.is_none())
            .ok_or_else(|| KnError::InvalidInput("卡片不存在".into()))?;
        if expected.is_some_and(|v| v != current.revision) {
            return Err(KnError::InvalidInput("卡片已更新，请重新打开".into()));
        }
        if req.content_objects.is_some() || req.answer_objects.is_some() || req.metadata.is_some() {
            return Err(KnError::InvalidInput(
                "结构化正文需使用对应的对象编辑接口".into(),
            ));
        }
        crate::mobile_document::save(&tx, &current, &mut req)?;
        card_save(&tx, &req)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok":true,"id":id}))
}

#[path = "mobile_content_dispatch.rs"]
mod content_dispatch;
pub use content_dispatch::call_with_version;

pub fn call(db: &mut Connection, op: &str, args: Value) -> KnResult<Value> {
    match op {
        "mobileAssetInstall" => {
            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            let installed = crate::assets::install(&tx, &args)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(installed)
        }
        "mobileReschedule" => reschedule::run(db, &args),
        "mobileSyncStatus" => sync_status::with_generation(db, &args),
        "mobileSyncConflictsList" => crate::mobile_conflicts::list(db, &args),
        "mobileSyncConflictDetail" => crate::mobile_conflicts_detail::detail(db, &args),
        "mobileSyncIndex" => crate::mobile_sync_export::index(db, &args),
        "mobileSyncExportOps" => crate::mobile_sync_export::export_ops(db, &args),
        "mobileSyncCursor" => crate::mobile_sync_export::cursor(db, &args),
        "mobileSyncReplayPending" => crate::mobile_sync_apply::pending::replay(db),
        "mobileSyncDecisionsCollect" => crate::mobile_sync_apply::decisions::collect(db),
        "mobileSyncDecisionsApply" => crate::mobile_sync_apply::decisions::apply(db, &args),
        "mobileSyncScheduleResolve" => crate::mobile_sync_apply::decisions::resolve(db, &args),
        "mobileSyncApplyPage" => crate::mobile_sync_apply::apply_page(db, &args),
        "mobileSyncApplyOps" => crate::mobile_sync_apply::apply_ops(db, &args),
        "mobileStructureExchange" => structure_exchange::collect(db),
        "mobileStructureApply" => structure_write::apply(db, &args),
        "mobileTreeStateGet" => crate::mobile_tree_state::get(db, &args),
        "mobileTreeStateSet" => crate::mobile_tree_state::set(db, &args),
        "mobileTrainingCursor" => training::cursor(db, args),
        "mobileCardHistory" => crate::card_history::history(db, &args),
        "mobileTodoQueue" => crate::mobile_queue::queue(db, &args),
        "mobileTodoMeta" => crate::mobile_queue::meta(db, &args),
        "mobileTodoGrade" => crate::mobile_grade::grade(db, &args),
        "mobileTodoUndo" => crate::mobile_grade::undo(db, &args),
        "mobileReviewQueue" => crate::review_queue::queue(db, &args),
        "mobileReviewGrade" => crate::review_grade::grade(db, &args),
        "mobileReviewUndo" => crate::review_grade::undo(db, &args),
        "mobileReviewLoads" => crate::review_meta::loads(db, &args),
        "mobileReviewSelected" => crate::review_meta::selected(db, &args),
        "mobileReviewChoices" => crate::review_meta::choices(db, &args),
        "mobileInfo" => info(db),
        "mobileBootstrap" => bootstrap(db),
        "mobileProfilesSave" => crate::mobile_settings::save_profiles(db, &args),
        "mobileSettingsSave" => crate::mobile_settings::save_settings(db, &args),
        "mobileSettingsSyncExport" => crate::mobile_setting_sync::sync_export(db, &args),
        "mobileSettingsSyncReceive" => crate::mobile_setting_sync::sync_receive(db, &args),
        "mobileSettingsSyncConflicts" => crate::mobile_setting_sync::sync_conflicts(db),
        "mobileSettingsSyncResolveConflict" => crate::mobile_setting_sync::sync_resolve(db, &args),
        "mobileDeckSyncExport" => crate::mobile_deck_sync::sync_export(db, &args),
        "mobileDeckSyncReceive" => crate::mobile_deck_sync::sync_receive(db, &args),
        "mobileDeckSyncConflicts" => crate::mobile_deck_sync::sync_list(db),
        "mobileDeckSyncResolveConflict" => crate::mobile_deck_sync::sync_resolve(db, &args),
        "mobileStats" => crate::mobile_stats::stats(db, &args),
        "mobileDeckSettingsSave" => crate::mobile_settings::save_deck_settings(db, &args),
        "mobileCardGet" => detail(db, args["id"].as_str().unwrap_or_default()),
        "mobileBatchCards" => crate::mobile_batch::run(db, &args),
        "mobileCardStateOp" => crate::mobile_state::state_op(db, &args),
        "mobileReference" => crate::mobile_reference::run(db, &args),
        "mobileReset" => crate::mobile_reset::run(db, &args),
        "mobileLifecyclePlan" => {
            crate::mobile_lifecycle_plan::plan(args["op"].as_str().unwrap_or_default(), &args)
        }
        "mobileClearMarkersCollect" => crate::mobile_clear_exchange::collect(db),
        "mobileClearMarkersApply" => crate::mobile_clear_exchange::apply(db, &args),
        "mobileClearRatingsList" => crate::mobile_clear_resolution::list(db),
        "mobileClearRatingsResolve" => crate::mobile_clear_resolution::resolve(db, &args),
        "mobileClearDecisionsCollect" => crate::mobile_clear_decisions::collect(db),
        "mobileClearDecisionsApply" => crate::mobile_clear_decisions::apply(db, &args),
        "mobileOpenDiary" => crate::mobile_diary::open(db, &args),
        "mobileTrash" => crate::mobile_trash::manage_trash(db, &args),
        "mobileTrashPending" => crate::mobile_trash::trash_pending(db),
        "mobileZoneCreate" => crate::mobile_zone::zone_create(db, &args),
        "mobileZoneRename" => crate::mobile_zone::zone_rename(db, &args),
        "mobileZoneUndo" => crate::mobile_zone_remove::undo(db, &args),
        "mobileZoneRemove" => crate::mobile_zone_remove::zone_remove(db, &args),
        "mobileMoveNode" => crate::mobile_zone_move::move_node(db, &args),
        "mobileReadingPoint" => crate::mobile_points::change(db, &args),
        "mobileAssetStream" => crate::assets::stream(db, &args),
        "mobileCardSave" => save(db, args),
        "mobileChangeCardKind" => crate::mobile_kind::change_card_kind(db, &args),
        "mobileSetRelatedEdge" => crate::mobile_relations::set_related_edge(db, &args),
        "mobileRemoveRelatedEdge" => crate::mobile_relations::remove_related_edge(db, &args),
        "mobileSetPrerequisite" => crate::mobile_relations::set_prerequisite(db, &args),
        "mobileMemoryTree" => crate::mobile_relations::memory_tree(db, &args),
        "mobileBrowse" => crate::mobile_browse::browse(db, &args),
        "mobileGraphNeighborhood" => crate::mobile_graph::graph(db, &args),
        "mobileTree" | "mobileOutline" => crate::mobile_rows::page(db, op, &args),
        "mobileTags" => {
            let s: String = db
                .query_row(
                    "SELECT json_group_array(json_object('raw',tag,'count',cnt)) FROM
              (SELECT t.tag,count(*) cnt FROM node_tags t JOIN nodes n ON n.id=t.node_id
               WHERE n.deleted_at IS NULL GROUP BY t.tag ORDER BY cnt DESC,t.tag)",
                    [],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            Ok(json!({"tags":decode(&s)?}))
        }
        _ => Err(KnError::InvalidInput(format!("未知移动存储操作 {op}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn switch_does_not_publish_invalid_target() -> Result<(), Box<dyn std::error::Error>> {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let registry = crate::StorageRegistry::new();
        let a = root.join("a");
        let b = root.join("b");
        drop(crate::connection::LibraryConn::open(&a, true)?);
        let bad = crate::connection::LibraryConn::open(&b, true)?;
        bad.conn.execute(
            "INSERT OR REPLACE INTO settings VALUES('studySettings','[]')",
            [],
        )?;
        drop(bad);
        let old = registry.open_pc_transfer(&a.to_string_lossy())?.handle;
        assert!(registry.open_pc_transfer(&b.to_string_lossy()).is_err());
        registry.with_library(old, |lib| bootstrap(&lib.conn))?;
        let repaired = crate::connection::LibraryConn::open(&b, false)?;
        repaired.conn.execute(
            "UPDATE settings SET value='{}' WHERE key='studySettings'",
            [],
        )?;
        drop(repaired);
        let next = registry.open_pc_transfer(&b.to_string_lossy())?.handle;
        assert_ne!(old, next);
        assert!(registry.close_library(old)?);
        assert!(registry
            .with_library(old, |lib| bootstrap(&lib.conn))
            .is_err());
        registry.with_library(next, |lib| bootstrap(&lib.conn))?;
        assert!(registry.close_library(next)?);
        std::fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn mobile_session_round_trip() -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut lib = crate::connection::LibraryConn::open(&path, true)?;
        let db = &mut lib.conn;
        for (id, kind) in [("a", "topic"), ("b", "material"), ("c", "cloze")] {
            call(
                db,
                "mobileCardSave",
                json!({"id":id,"kind":kind,"title":"同名","parentId":"folder:unfiled","folderId":"folder:unfiled","tags":["test"],"updatedAt":1700000000123_i64}),
            )?;
        }
        let boot = bootstrap(db)?;
        assert_eq!(boot["cardCount"], 3);
        assert_eq!(boot["folders"][0]["totalCount"], 3);
        assert_eq!(boot["decks"][0]["totalCount"], 1);
        assert_eq!(boot["systemFolders"][0]["totalCount"], 1);
        for zone in ["todo", "review", "system"] {
            let outline = call(db, "mobileOutline", json!({"zone":zone}))?;
            assert_eq!(
                outline["items"].as_array().ok_or("缺少列表")?.len(),
                if zone == "todo" { 3 } else { 1 }
            );
        }
        db.execute(
            "UPDATE nodes SET updated_at='2023-11-15T06:13:20.123+08:00' WHERE kind<>'folder'",
            [],
        )?;
        for mode in ["default", "title", "position"] {
            let mut a = json!({"zone":"todo","limit":1,"sortMode":mode});
            let mut ids = std::collections::HashSet::new();
            for _ in 0..3 {
                let p = call(db, "mobileTree", a.clone())?;
                assert!(ids.insert(
                    p["items"][0]["id"]
                        .as_str()
                        .ok_or("缺少卡片 ID")?
                        .to_owned()
                ));
                let next = &p["nextCursor"];
                a["afterNid"] = next["nid"].clone();
                a["afterSort"] = next["sort"].clone();
                a["afterTitle"] = next["title"].clone();
            }
        }
        let patch = json!({"id":"a","title":"已编辑","content":"这是搜索示例","tags":["new"]});
        call(db, "mobileCardSave", patch)?;
        let search = call(db, "mobileBrowse", json!({"zone":"all","query":"搜索示例"}))?;
        assert_eq!(search["totalCount"], 1);
        assert_eq!(search["items"][0]["id"], "a");
        assert!(search["items"][0].get("content").is_none());
        assert_eq!(call(db, "mobileTags", json!({}))?["tags"][0]["count"], 2);
        assert_ne!(info(db)?["rev"], boot["rev"]);
        assert!(call(
            db,
            "mobileCardSave",
            json!({"id":"a","title":"rollback","priority":11})
        )
        .is_err());
        drop(lib);
        let lib = crate::connection::LibraryConn::open(&path, false)?;
        assert_eq!(detail(&lib.conn, "a")?["title"], "已编辑");
        assert_eq!(detail(&lib.conn, "a")?["tags"], json!(["new"]));
        drop(lib);
        std::fs::remove_dir_all(path)?;
        Ok(())
    }

    #[test]
    fn imported_attachment_survives_last_reference_removal(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use sha2::{Digest, Sha256};

        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let source = base.join("draft.png");
        let bytes = b"mobile shared asset";
        let id = Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        std::fs::create_dir_all(&base)?;
        std::fs::write(&source, bytes)?;
        let mut lib = crate::connection::LibraryConn::open(&base.join("library"), true)?;
        let db = &mut lib.conn;
        call(
            db,
            "mobileCardSave",
            json!({"id":"asset-card","kind":"material","title":"附件","parentId":"folder:unfiled",
                "folderId":"folder:unfiled","tags":[],"updatedAt":1}),
        )?;
        call(
            db,
            "mobileAssetInstall",
            json!({"id":id,"mime":"image/png","filename":"原图.png","size":bytes.len(),
                "sourcePath":source.to_string_lossy()}),
        )?;
        call(
            db,
            "mobileCardSave",
            json!({"id":"asset-card","content":format!("前![[asset:{id}|ir-name=%E5%8E%9F%E5%9B%BE.png]]")}),
        )?;
        assert_eq!(detail(db, "asset-card")?["assetKinds"][&id], "image");
        let referenced: i64 = db.query_row(
            "SELECT count(*) FROM node_assets WHERE node_id='asset-card' AND asset_id=?1",
            [&id],
            |row| row.get(0),
        )?;
        assert_eq!(referenced, 1);
        call(
            db,
            "mobileCardSave",
            json!({"id":"asset-card","content":"已移除引用"}),
        )?;
        assert!(detail(db, "asset-card")?["assetKinds"].get(&id).is_none());
        let remaining: i64 = db.query_row(
            "SELECT count(*) FROM node_assets WHERE node_id='asset-card'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(remaining, 0);
        let streamed = call(db, "mobileAssetStream", json!({"id":id}))?;
        assert_eq!(streamed["mime"], "image/png");
        assert_eq!(
            std::fs::read(streamed["path"].as_str().ok_or("缺少附件路径")?)?,
            bytes
        );
        drop(lib);
        let mut lib = crate::connection::LibraryConn::open(&base.join("library"), false)?;
        assert_eq!(
            call(&mut lib.conn, "mobileAssetStream", json!({"id":id}))?["mime"],
            "image/png"
        );
        drop(lib);
        std::fs::remove_dir_all(base)?;
        Ok(())
    }
}
