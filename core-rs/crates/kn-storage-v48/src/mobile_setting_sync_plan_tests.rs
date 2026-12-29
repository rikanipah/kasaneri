//! 全局设置同步纯计划单测：export / conflicts / resolve 计划与挂载库入口一致性。
use super::*;

#[test]
fn plan_export_matches_mobile_entry_and_persists_meta() -> Test {
    fixture(|db| {
        v::put_setting(db, "studySettings", &json!({"desiredRetention":0.88}))?;
        let settings = sync::rules::read_study_settings(db)?;
        let first = plan(
            "export",
            json!({"settings":settings,"meta":meta(db)?,
                "preferredDeviceId":"dev-a","existingDeviceId":""}),
        )?;
        assert_eq!(first["deviceIdToPersist"], json!("dev-a"));
        let mobile = call(db, "mobileSettingsSyncExport", json!({"deviceId":"dev-a"}))?;
        assert_eq!(first["snapshots"], mobile, "导出快照应与挂载库一致");
        assert_eq!(
            first["metaWrites"]
                .as_array()
                .ok_or("缺少 metaWrites")?
                .len(),
            1
        );
        assert_eq!(
            first["metaWrites"][0]["key"],
            json!("desiredRetention"),
            "首次导出的元数据应写入 settings_meta"
        );
        assert_eq!(device_setting(db)?, "dev-a");
        assert_eq!(meta(db)?[0]["deviceId"], json!("dev-a"));
        // 已记录元数据后再次导出不再写入
        let settings = sync::rules::read_study_settings(db)?;
        let second = plan(
            "export",
            json!({"settings":settings,"meta":meta(db)?,
                "preferredDeviceId":"dev-a","existingDeviceId":device_setting(db)?}),
        )?;
        assert_eq!(second["metaWrites"], json!([]));
        assert_eq!(second["deviceIdToPersist"], json!(null));
        assert_eq!(
            second["snapshots"],
            call(db, "mobileSettingsSyncExport", json!({"deviceId":"dev-a"}))?
        );
        Ok(())
    })
}

#[test]
fn plan_export_generates_device_id_for_non_default_value() -> Test {
    fixture(|db| {
        v::put_setting(db, "studySettings", &json!({"desiredRetention":0.88}))?;
        let settings = sync::rules::read_study_settings(db)?;
        let out = plan(
            "export",
            json!({"settings":settings,"meta":meta(db)?,
                "preferredDeviceId":null,"existingDeviceId":""}),
        )?;
        let id = out["deviceIdToPersist"]
            .as_str()
            .ok_or("缺少待持久化设备号")?;
        assert_eq!(id.len(), 32);
        let snaps = out["snapshots"].as_array().ok_or("缺少快照")?;
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0]["deviceId"], json!(id));
        Ok(())
    })
}

#[test]
fn plan_conflicts_skips_corrupt_and_retired_rows_like_desktop() -> Test {
    fixture(|db| {
        fork_conflict(db)?;
        let expected = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        assert_eq!(expected.as_array().ok_or("缺少冲突")?.len(), 1);
        // 损坏 JSON、非同步键、无效远端快照都跳过，保留其余冲突
        db.execute(
            "INSERT INTO settings(key,value) VALUES('settingsSyncConflict:broken','{bad')",
            [],
        )?;
        v::put_setting(
            db,
            "settingsSyncConflict:prerequisiteReadingDays",
            &json!({"key":"prerequisiteReadingDays","remote":{"key":"prerequisiteReadingDays","value":5}}),
        )?;
        v::put_setting(
            db,
            "settingsSyncConflict:fontSize",
            &json!({"key":"fontSize","remote":{"key":"fontSize","value":28,"updatedAt":1,"deviceId":"x","valueHash":"bad","ancestors":[]}}),
        )?;
        let settings = sync::rules::read_study_settings(db)?;
        let plan_out = plan(
            "conflicts",
            json!({"rows":conflict_rows(db)?,"settings":settings,"meta":meta(db)?}),
        )?;
        assert_eq!(plan_out, expected, "冲突计划应与挂载库一致");
        assert_eq!(
            call(db, "mobileSettingsSyncConflicts", json!({}))?,
            expected
        );
        Ok(())
    })
}

#[test]
fn plan_resolve_matches_mobile_entry_and_rejects_stale_token() -> Test {
    fixture(|db| {
        let choice = fork_conflict(db)?;
        let settings = sync::rules::read_study_settings(db)?;
        let rows = conflict_rows(db)?;
        let stale = plan(
            "resolve",
            json!({"key":format!("settingChoice:{}", "0".repeat(64)),"choice":"local",
                "now":211,"preferredDeviceId":"dev-b","existingDeviceId":"dev-b",
                "settings":settings,"meta":meta(db)?,"rows":rows}),
        );
        assert!(
            matches!(stale, Err(KnError::InvalidInput(_))),
            "过期令牌应拒绝"
        );
        let plan_out = plan(
            "resolve",
            json!({"key":choice,"choice":"local","now":211,
                "preferredDeviceId":"dev-b","existingDeviceId":"dev-b",
                "settings":settings,"meta":meta(db)?,"rows":rows}),
        )?;
        let mobile = call(
            db,
            "mobileSettingsSyncResolveConflict",
            json!({"key":choice,"choice":"local","deviceId":"dev-b","now":211}),
        )?;
        assert_eq!(plan_out["resolved"], mobile, "裁决快照应与挂载库一致");
        assert_eq!(
            plan_out["settings"],
            sync::rules::read_study_settings(db)?,
            "计划设置应已写入 studySettings"
        );
        assert_eq!(plan_out["assertCompatibleWeights"], json!(false));
        assert_eq!(plan_out["weightsMeta"], json!(null));
        assert_eq!(
            call(db, "mobileSettingsSyncConflicts", json!({}))?,
            json!([])
        );
        Ok(())
    })
}

#[test]
fn plan_resolve_fsrs_version_clears_weights_and_rejects_mismatch() -> Test {
    fixture(|db| {
        save(
            db,
            json!({"fsrsVersion":"FSRS-6","fsrsWeights":vec![0.5;21]}),
            100,
        )?;
        let remote = snap("fsrsVersion", json!("FSRS-7"), 300, "peer-7", vec![]);
        let received = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[remote],"peer":"peer-7","deviceId":"dev-b"}),
        )?;
        let choice = received["conflicts"][0]["choiceKey"]
            .as_str()
            .ok_or("缺少 choiceKey")?
            .to_owned();
        let settings = sync::rules::read_study_settings(db)?;
        let out = plan(
            "resolve",
            json!({"key":choice,"choice":"remote","now":400,
                "preferredDeviceId":"dev-b","existingDeviceId":device_setting(db)?,
                "settings":settings,"meta":meta(db)?,"rows":conflict_rows(db)?}),
        )?;
        assert_eq!(out["resolved"]["value"], json!("FSRS-7"));
        assert_eq!(out["settings"]["fsrsWeights"], json!([]));
        assert_eq!(out["assertCompatibleWeights"], json!(true));
        assert_eq!(
            out["weightsMeta"]["valueHash"],
            json!(sync::settings_hash(&json!([])))
        );
        call(
            db,
            "mobileSettingsSyncResolveConflict",
            json!({"key":choice,"choice":"remote","deviceId":"dev-b","now":400}),
        )?;
        // 本地已是 FSRS-7 且权重清空；远端 21 权重作为冲突候选，选远端会与 FSRS-7 不兼容
        let weights_remote = snap("fsrsWeights", json!(vec![0.5; 21]), 500, "peer-7", vec![]);
        call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[weights_remote],"peer":"peer-7","deviceId":"dev-b"}),
        )?;
        let list = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        let w_choice = list[0]["choiceKey"].as_str().ok_or("缺少权重 choiceKey")?;
        let settings = sync::rules::read_study_settings(db)?;
        let rejected = plan(
            "resolve",
            json!({"key":w_choice,"choice":"remote","now":600,
                "preferredDeviceId":"dev-b","existingDeviceId":device_setting(db)?,
                "settings":settings,"meta":meta(db)?,"rows":conflict_rows(db)?}),
        );
        assert!(matches!(rejected, Err(KnError::InvalidInput(_))));
        Ok(())
    })
}

#[test]
fn complete_export_is_read_only_and_preserves_key_author() -> Test {
    fixture(|db| {
        let incoming = snap("newPerDay", json!(13), 45, "origin", vec![]);
        call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[incoming],"deviceId":"here"}),
        )?;
        let before = db.total_changes();
        let actual = call(
            db,
            "mobileSettingsSyncExport",
            json!({"deviceId":"here","complete":true}),
        )?;
        assert_eq!(db.total_changes(), before);
        let expected = plan(
            "export",
            json!({"preferredDeviceId":"here","complete":true,"settings":sync::rules::read_study_settings(db)?,"meta":meta(db)?}),
        )?;
        assert_eq!(actual, expected);
        assert_eq!(actual["sourceDeviceId"], "here");
        assert_eq!(actual["versions"][0]["deviceId"], "origin");
        assert_eq!(actual["values"].as_object().ok_or("values")?.len(), 43);
        Ok(())
    })
}
