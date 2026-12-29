//! 全局设置同步核心单测：导出、接收、冲突裁决与 FSRS-6 红线。
use crate::connection::LibraryConn;
use crate::mobile::call;
use crate::mobile_setting_sync as sync;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::KnError;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::error::Error;

type Test<T = ()> = Result<T, Box<dyn Error>>;

struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture(test: impl FnOnce(&mut Connection) -> Test) -> Test {
    let dir = std::env::temp_dir().join(format!("kn-setting-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir)?;
    let temp = Temp(dir);
    let mut lib = LibraryConn::open(&temp.0, true)?;
    test(&mut lib.conn)
}

fn setting(db: &Connection, key: &str) -> Test<Option<Value>> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
}

fn meta(db: &Connection) -> Test<Value> {
    let mut stmt = db.prepare(
        "SELECT key,updated_at,device_id,value_hash,ancestors FROM settings_meta ORDER BY key",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let ancestors: Value = serde_json::from_str(&r.get::<_, String>(4)?)?;
        out.push(json!({"key":r.get::<_,String>(0)?,"updatedAt":r.get::<_,i64>(1)?,
            "deviceId":r.get::<_,String>(2)?,"valueHash":r.get::<_,String>(3)?,"ancestors":ancestors}));
    }
    Ok(Value::Array(out))
}

fn save(db: &mut Connection, settings: Value, now: i64) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileSettingsSave",
        json!({"settings":settings,"now":now}),
    )
}

fn snap(key: &str, value: Value, at: i64, dev: &str, ancestors: Vec<String>) -> Value {
    json!({"key":key,"value":value,"updatedAt":at,"deviceId":dev,
        "valueHash":sync::settings_hash(&value),"ancestors":ancestors})
}

#[test]
fn export_hash_and_whitelist_match_desktop() -> Test {
    assert_eq!(sync::rules::SYNC_KEYS.len(), 43);
    assert_eq!(
        sync::settings_hash(&json!(0.9)),
        "8139b33952401b3ee0e2ca84651cb9a1d7f66d442bf908f9cf1f53ea746e5801"
    );
    assert_eq!(
        sync::settings_hash(&json!({"folder:unfiled":{"threshold":5,"action":"hold"}})),
        "564e5c92baae770a451e5ab537ffd25f86e4237ddb01e848a58789f2f2777489"
    );
    assert_eq!(
        v::encode(
            &json!({"z":{"action":"hold","threshold":2},"a":{"threshold":1},"n":0.9007199254740993})
        ),
        r#"{"z":{"threshold":2,"action":"hold"},"a":{"threshold":1},"n":0.9007199254740993}"#
    );
    fixture(|db| {
        v::put_setting(db, "settingsLocalDeviceId", &json!("dev-a"))?;
        save(
            db,
            json!({"desiredRetention":0.88,"rescheduleOnChange":true}),
            100,
        )?;
        let out = call(db, "mobileSettingsSyncExport", json!({"deviceId":"dev-a"}))?;
        let arr = out.as_array().ok_or("缺少数组")?;
        assert_eq!(arr.len(), 1, "export got {arr:?}");
        let item = arr
            .iter()
            .find(|x| x["key"] == "desiredRetention")
            .ok_or("缺少键")?;
        assert_eq!(item["value"], json!(0.88));
        assert_eq!(item["valueHash"], sync::settings_hash(&json!(0.88)));
        assert_eq!(item["updatedAt"], json!(100));
        assert_eq!(item["deviceId"], json!("dev-a"), "deviceId mismatch");
        assert_eq!(item["ancestors"], json!([]));
        assert_eq!(
            setting(db, "settingsLocalDeviceId")?,
            Some(json!("dev-a")),
            "device not persisted"
        );
        assert_eq!(
            meta(db)?,
            json!([{"key":"desiredRetention","updatedAt":100,"deviceId":"dev-a",
            "valueHash":sync::settings_hash(&json!(0.88)),"ancestors":[]}])
        );
        Ok(())
    })
}

#[test]
fn receive_fast_forward_skip_same_value_and_invalid_rejected() -> Test {
    fixture(|db| {
        let s = snap("desiredRetention", json!(0.88), 100, "dev-a", vec![]);
        let res = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[s.clone()],"peer":"peer-a","deviceId":"dev-b"}),
        )?;
        assert_eq!(res["applied"], json!(["desiredRetention"]));
        assert_eq!(res["conflicts"], json!([]));
        assert_eq!(res["rejected"], json!(0));
        assert_eq!(
            setting(db, "studySettings")?.ok_or("缺少 studySettings")?["desiredRetention"],
            json!(0.88)
        );
        assert_eq!(meta(db)?[0]["updatedAt"], json!(100));

        // 重复接收同版本 -> skip
        let again = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[s.clone()],"peer":"peer-a","deviceId":"dev-b"}),
        )?;
        assert_eq!(again["applied"], json!([]));
        assert_eq!(again["conflicts"], json!([]));
        assert_eq!(again["rejected"], json!(0));

        // 同值不同版本 -> 仅合并祖先，不写 studySettings
        let same = snap("desiredRetention", json!(0.88), 120, "dev-c", vec![]);
        let merged = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[same],"peer":"peer-c","deviceId":"dev-b"}),
        )?;
        assert_eq!(merged["applied"], json!([]));
        assert_eq!(merged["conflicts"], json!([]));
        let row = &meta(db)?[0];
        assert_eq!(row["updatedAt"], json!(120));
        assert_eq!(row["deviceId"], json!("dev-c"));
        assert_eq!(row["ancestors"], json!([sync::setting_version_id(&s)?]));

        // 非法快照：白名单外、越界值、篡改哈希、非法祖先
        let bad = [
            snap("fontSize", json!(28), 200, "x", vec![]),
            snap("desiredRetention", json!(9.9), 200, "x", vec![]),
            json!({"key":"desiredRetention","value":0.85,"updatedAt":200,"deviceId":"x","valueHash":"tampered","ancestors":[]}),
            json!({"key":"desiredRetention","value":0.85,"updatedAt":200,"deviceId":"x","valueHash":sync::settings_hash(&json!(0.85)),"ancestors":vec!["x";33]}),
        ];
        let res = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":bad,"peer":"bad","deviceId":"dev-b"}),
        )?;
        assert_eq!(res["rejected"], json!(4));
        assert_eq!(res["applied"], json!([]));
        assert_eq!(&meta(db)?[0], row);
        Ok(())
    })
}

#[test]
fn receive_rejects_missing_value_without_changing_settings() -> Test {
    fixture(|db| {
        save(db, json!({"desiredRetention":0.88}), 100)?;
        let before = setting(db, "studySettings")?;
        let versions = meta(db)?;
        let mut missing = snap("desiredRetention", json!(0.85), 200, "dev-a", vec![]);
        missing
            .as_object_mut()
            .ok_or("缺少快照对象")?
            .remove("value");
        let res = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[missing],"peer":"peer-a","deviceId":"dev-b"}),
        )?;
        assert_eq!(res["rejected"], json!(1));
        assert_eq!(res["applied"], json!([]));
        assert_eq!(res["conflicts"], json!([]));
        assert_eq!(setting(db, "studySettings")?, before);
        assert_eq!(meta(db)?, versions);
        Ok(())
    })
}

#[test]
fn receive_duplicate_keys_in_either_order_preserves_omitted_settings() -> Test {
    let older = snap("desiredRetention", json!(0.85), 100, "dev-z", vec![]);
    let newer = snap("desiredRetention", json!(0.88), 200, "dev-a", vec![]);
    for snapshots in [json!([older, newer]), json!([newer, older])] {
        fixture(|db| {
            save(db, json!({"maximumInterval":1234}), 50)?;
            let interval = meta(db)?[0].clone();
            assert_eq!(interval["key"], "maximumInterval");
            let res = call(
                db,
                "mobileSettingsSyncReceive",
                json!({"snapshots":snapshots,"peer":"peer-a","deviceId":"dev-b"}),
            )?;
            assert_eq!(res["rejected"], json!(0));
            assert_eq!(res["applied"], json!(["desiredRetention"]));
            assert_eq!(res["conflicts"], json!([]));
            let settings = setting(db, "studySettings")?.ok_or("缺少 studySettings")?;
            assert_eq!(settings["desiredRetention"], json!(0.88));
            assert_eq!(settings["maximumInterval"], json!(1234));
            let versions = meta(db)?;
            assert_eq!(versions[0]["key"], "desiredRetention");
            assert_eq!(versions[0]["updatedAt"], json!(200));
            assert_eq!(versions[0]["deviceId"], "dev-a");
            assert_eq!(versions[1], interval);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn pending_equal_value_keeps_local_identity_and_unrelated_branch() -> Test {
    fixture(|db| {
        let key = "newPerDay";
        let local = snap(key, json!(12), 100, "A", vec![]);
        let old = snap(key, json!(25), 200, "B", vec![]);
        let other = snap(key, json!(32), 300, "C", vec![]);
        let same = snap(
            key,
            json!(12),
            400,
            "B",
            vec![sync::setting_version_id(&old)?],
        );
        let receive = |db: &mut Connection, item: &Value| {
            call(
                db,
                "mobileSettingsSyncReceive",
                json!({"snapshots":[item],"peer":item["deviceId"],"deviceId":"A"}),
            )
        };
        for item in [&local, &old, &other, &same] {
            receive(db, item)?;
        }
        let before = meta(db)?;
        assert_eq!(before[0]["deviceId"], "A");
        assert_eq!(before[0]["updatedAt"], 100);
        assert_eq!(
            before[0]["ancestors"],
            json!([
                sync::setting_version_id(&same)?,
                sync::setting_version_id(&old)?
            ])
        );
        let pending = sync::sync_conflicts(db)?;
        assert_eq!(pending.as_array().ok_or("缺少冲突列表")?.len(), 1);
        assert_eq!(
            pending[0]["remote"],
            sync::rules::validate_snapshot(&other)?
        );
        for replay in [&old, &same, &local, &other] {
            assert_eq!(receive(db, replay)?["skipped"], 1);
        }
        assert_eq!(meta(db)?, before);
        assert_eq!(sync::sync_conflicts(db)?, pending);
        Ok(())
    })
}

#[test]
fn conflict_and_resolution_round_trip() -> Test {
    fixture(|db| {
        let base = snap("desiredRetention", json!(0.88), 100, "dev-a", vec![]);
        call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[base],"peer":"peer-a","deviceId":"dev-b"}),
        )?;
        let local = snap(
            "desiredRetention",
            json!(0.84),
            200,
            "dev-b",
            vec!["100:dev-a:e2819fbe22224ae0".into()],
        );
        let remote = snap(
            "desiredRetention",
            json!(0.93),
            210,
            "dev-c",
            vec!["100:dev-a:e2819fbe22224ae0".into()],
        );
        call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[local],"peer":"peer-b","deviceId":"dev-b"}),
        )?;
        let res = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[remote],"peer":"peer-c","deviceId":"dev-b"}),
        )?;
        assert_eq!(res["applied"], json!([]));
        assert_eq!(res["conflicts"].as_array().ok_or("缺少冲突")?.len(), 1);
        let list = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        let conflict = &list[0];
        let choice = conflict["choiceKey"]
            .as_str()
            .ok_or("缺少 choiceKey")?
            .to_owned();
        assert!(choice.starts_with("settingChoice:"));
        assert_eq!(choice.len(), "settingChoice:".len() + 64);
        assert_eq!(conflict["peer"], json!("peer-c"));
        assert_eq!(conflict["remote"]["value"], json!(0.93));
        assert_eq!(conflict["local"]["value"], json!(0.84));
        assert!(setting(db, "settingsSyncConflict:desiredRetention")?.is_some());

        // 非法 key 拒绝
        assert!(matches!(
            call(
                db,
                "mobileSettingsSyncResolveConflict",
                json!({"key":"settingChoice:ZZZZ","choice":"remote"})
            ),
            Err(KnError::InvalidInput(_))
        ));
        let resolved = call(
            db,
            "mobileSettingsSyncResolveConflict",
            json!({"key":choice,"choice":"remote","deviceId":"dev-b","now":211}),
        )?;
        assert_eq!(resolved["value"], json!(0.93));
        assert_eq!(resolved["updatedAt"], json!(211));
        assert!(resolved["ancestors"].as_array().ok_or("缺少祖先")?.len() >= 2);
        assert_eq!(setting(db, "settingsSyncConflict:desiredRetention")?, None);
        assert_eq!(
            call(db, "mobileSettingsSyncConflicts", json!({}))?,
            json!([])
        );
        Ok(())
    })
}

#[test]
fn fsrs7_is_rejected_or_turned_into_conflict() -> Test {
    fixture(|db| {
        save(
            db,
            json!({"fsrsVersion":"FSRS-6","fsrsWeights":vec![0.5;21]}),
            100,
        )?;
        let fsrs7 = snap("fsrsVersion", json!("FSRS-7"), 300, "peer-7", vec![]);
        let res = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[fsrs7.clone()],"peer":"peer-7","deviceId":"dev-b"}),
        )?;
        assert_eq!(res["applied"], json!([]));
        assert_eq!(res["conflicts"].as_array().ok_or("缺少冲突")?.len(), 1);
        assert_eq!(res["conflicts"][0]["key"], json!("fsrsVersion"));
        // 解析选远端时 FSRS-6 权重被清空，保持仅 FSRS-6 红线
        let list = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        let choice = list[0]["choiceKey"].as_str().ok_or("缺少 choiceKey")?;
        let resolved = call(
            db,
            "mobileSettingsSyncResolveConflict",
            json!({"key":choice,"choice":"local","deviceId":"dev-b"}),
        )?;
        assert_eq!(resolved["value"], json!("FSRS-6"));
        assert_eq!(
            setting(db, "studySettings")?.ok_or("缺少 studySettings")?["fsrsWeights"],
            json!(vec![0.5; 21])
        );

        // 直接携带 FSRS-7 的快照在 validate 中仅校验范围，但接收联合约束不入 fast-forward
        let res2 = call(
            db,
            "mobileSettingsSyncReceive",
            json!({"snapshots":[snap("fsrsVersion",json!("FSRS-7"),400,"peer-7",vec![])],"peer":"peer-7","deviceId":"dev-b"}),
        )?;
        assert_eq!(res2["applied"], json!([]));
        assert_eq!(
            setting(db, "studySettings")?.ok_or("缺少 studySettings")?["fsrsVersion"],
            json!("FSRS-6")
        );
        Ok(())
    })
}

fn conflict_rows(db: &Connection) -> Test<Value> {
    let mut stmt = db.prepare(
        "SELECT key,value FROM settings WHERE key GLOB 'settingsSyncConflict:*' ORDER BY key",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        out.push(json!({"key":r.get::<_,String>(0)?,"value":r.get::<_,String>(1)?}));
    }
    Ok(Value::Array(out))
}

fn device_setting(db: &Connection) -> Test<String> {
    Ok(v::setting(db, "settingsLocalDeviceId")?
        .and_then(|x| x.as_str().map(str::to_owned))
        .unwrap_or_default())
}

fn plan(op: &str, mut args: Value) -> kn_kernel::KnResult<Value> {
    args["op"] = json!(op);
    sync::plan_setting_versions(&args)
}

fn fork_conflict(db: &mut Connection) -> Test<String> {
    let base = snap("desiredRetention", json!(0.88), 100, "dev-a", vec![]);
    call(
        db,
        "mobileSettingsSyncReceive",
        json!({"snapshots":[base],"peer":"peer-a","deviceId":"dev-b"}),
    )?;
    let local = snap(
        "desiredRetention",
        json!(0.84),
        200,
        "dev-b",
        vec!["100:dev-a:e2819fbe22224ae0".into()],
    );
    call(
        db,
        "mobileSettingsSyncReceive",
        json!({"snapshots":[local],"peer":"peer-b","deviceId":"dev-b"}),
    )?;
    let remote = snap(
        "desiredRetention",
        json!(0.93),
        210,
        "dev-c",
        vec!["100:dev-a:e2819fbe22224ae0".into()],
    );
    let res = call(
        db,
        "mobileSettingsSyncReceive",
        json!({"snapshots":[remote],"peer":"peer-c","deviceId":"dev-b"}),
    )?;
    Ok(res["conflicts"][0]["choiceKey"]
        .as_str()
        .ok_or("缺少 choiceKey")?
        .to_owned())
}

#[path = "mobile_setting_sync_plan_tests.rs"]
mod plan_tests;
