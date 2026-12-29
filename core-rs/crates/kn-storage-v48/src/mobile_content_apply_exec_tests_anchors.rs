//! 挂载端内容应用执行单测：锚点重映射与丢失用例（由 `mobile_content_apply_exec_tests` 拆分子模块）。
use super::*;

#[test]
fn parent_content_change_remaps_child_and_directed_anchors() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        let old_content = "第一段锚点\n第二段";
        let new_content = "新增前缀\n第一段锚点\n第二段";
        create_card(db, &folder, "anchor-parent", "父卡", old_content)?;
        create_card(db, &folder, "anchor-child", "子卡", "提取卡")?;
        create_card(db, &folder, "related-peer", "关联卡", "关联")?;
        let old_anchor = json!({
            "quote": "第一段锚点",
            "prefix": "",
            "suffix": "\n第二段",
            "start": 0,
            "ranges": [{"start": 0, "end": 5}],
            "stamp": crate::mobile_anchors::stamp(&old_content.encode_utf16().collect::<Vec<u16>>()),
        });
        db.execute(
            "UPDATE nodes SET source_id='anchor-parent',anchor=?1 WHERE id='anchor-child'",
            [serde_json::to_string(&old_anchor)?],
        )?;
        db.execute(
            "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor) VALUES('anchor-parent','related-peer','related','anchor-parent',?1)",
            [serde_json::to_string(&old_anchor)?],
        )?;
        db.execute(
            "INSERT INTO card_dependency_overrides(dependent_id,prerequisite_id,mode,prerequisite_anchor) VALUES('anchor-child','anchor-parent','require',?1)",
            [serde_json::to_string(&old_anchor)?],
        )?;
        db.execute(
            "DELETE FROM sync_content_dirty WHERE node_id='anchor-parent'",
            [],
        )?;

        let value = json!({
            "kind": "material",
            "parentId": folder,
            "sourceId": null,
            "title": "父卡",
            "content": new_content,
            "answer": "",
            "anchor": null,
            "position": 1,
            "priority": 5,
        });
        let version = version_for("anchor-parent", &[], value.clone())?;
        let version_id = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        insert_version_row(db, &version_id, "anchor-parent", &[], &value)?;

        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 1);
        assert_eq!(result["degraded"], json!([]));
        let expected_stamp =
            crate::mobile_anchors::stamp(&new_content.encode_utf16().collect::<Vec<u16>>());
        let expected = json!({
            "quote": "第一段锚点",
            "prefix": "新增前缀\n",
            "suffix": "\n第二段",
            "start": 5,
            "ranges": [{"start": 5, "end": 10}],
            "stamp": expected_stamp,
        });
        let child_anchor: String = db.query_row(
            "SELECT anchor FROM nodes WHERE id='anchor-child'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&child_anchor)?, expected);
        let related_anchor: String = db.query_row(
            "SELECT anchor FROM card_relations WHERE parent_id='anchor-parent' AND child_id='related-peer' AND kind='related'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&related_anchor)?, expected);
        let prereq_anchor: String = db.query_row(
            "SELECT prerequisite_anchor FROM card_dependency_overrides WHERE dependent_id='anchor-child' AND prerequisite_id='anchor-parent'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&prereq_anchor)?, expected);
        Ok(())
    })
}

#[test]
fn parent_content_deletion_clears_lost_anchor_without_degraded() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(
            db,
            &folder,
            "anchor-parent",
            "父卡",
            "保留开头 删除锚点 保留结尾",
        )?;
        create_card(db, &folder, "anchor-child", "子卡", "提取卡")?;
        let anchor = json!({
            "quote": "删除锚点",
            "prefix": "保留开头 ",
            "suffix": " 保留结尾",
            "start": 5,
            "ranges": [{"start": 5, "end": 9}],
        });
        db.execute(
            "UPDATE nodes SET source_id='anchor-parent',anchor=?1 WHERE id='anchor-child'",
            [serde_json::to_string(&anchor)?],
        )?;
        db.execute(
            "DELETE FROM sync_content_dirty WHERE node_id='anchor-parent'",
            [],
        )?;

        let value = json!({
            "kind": "material",
            "parentId": folder,
            "sourceId": null,
            "title": "父卡",
            "content": "保留开头  保留结尾",
            "answer": "",
            "anchor": null,
            "position": 1,
            "priority": 5,
        });
        let version = version_for("anchor-parent", &[], value.clone())?;
        let version_id = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        insert_version_row(db, &version_id, "anchor-parent", &[], &value)?;

        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 1);
        assert_eq!(result["degraded"], json!([]));
        let child_anchor: Option<String> = db.query_row(
            "SELECT anchor FROM nodes WHERE id='anchor-child'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(child_anchor, None);
        Ok(())
    })
}
