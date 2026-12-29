//! 从挂载库正式保存入口核对桌面 src/settings/sync.ts 的字段版本与冲突格式。
use crate::{connection::LibraryConn, mobile::call};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::error::Error;

type Test<T = ()> = Result<T, Box<dyn Error>>;
const CONFLICT: &str = "settingsSyncConflict:desiredRetention";
// 固定桌面 JSON.stringify(value) 的 SHA-256，避免使用被测实现计算期望值。
const H90: &str = "8139b33952401b3ee0e2ca84651cb9a1d7f66d442bf908f9cf1f53ea746e5801";
const H88: &str = "e2819fbe22224ae04f453ed6e908e2f66e42d761b045db7c5f8b213411e68f9f";
const H86: &str = "b2aa969b03b3bcd1a7aa48f0b8d311492dd9330242c76e7b4b0a8ad05898462f";

struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture(test: impl FnOnce(&mut Connection) -> Test) -> Test {
    let dir = std::env::temp_dir().join(format!("kn-setting-versions-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir)?;
    let temp = Temp(dir);
    let mut lib = LibraryConn::open(&temp.0, true)?;
    test(&mut lib.conn)
}

fn save(db: &mut Connection, retention: f64, local: bool, now: i64) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileSettingsSave",
        json!({"settings":{
        "desiredRetention":retention,"rescheduleOnChange":local
    },"now":now}),
    )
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
    let mut result = Vec::new();
    while let Some(r) = rows.next()? {
        let ancestors: Value = serde_json::from_str(&r.get::<_, String>(4)?)?;
        result.push(json!({"key":r.get::<_,String>(0)?,"updatedAt":r.get::<_,i64>(1)?,
            "deviceId":r.get::<_,String>(2)?,"valueHash":r.get::<_,String>(3)?,"ancestors":ancestors}));
    }
    Ok(Value::Array(result))
}

#[test]
fn defaults_and_local_toggle_do_not_create_or_advance_versions() -> Test {
    fixture(|db| {
        save(db, 0.9, false, 100)?;
        assert_eq!(meta(db)?, json!([]));
        save(db, 0.9, true, 200)?;
        assert_eq!(meta(db)?, json!([]));
        assert_eq!(
            setting(db, "studySettings")?.ok_or("missing studySettings")?["rescheduleOnChange"],
            true
        );
        save(db, 0.88, true, 300)?;
        let device = setting(db, "settingsLocalDeviceId")?.ok_or("missing device")?;
        let id = device
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("invalid device")?;
        let first = json!([{"key":"desiredRetention","updatedAt":300,"deviceId":id,"valueHash":H88,"ancestors":[]}]);
        assert_eq!(meta(db)?, first);
        save(db, 0.88, false, 400)?;
        assert_eq!(meta(db)?, first);
        save(db, 0.9, false, 150)?;
        assert_eq!(setting(db, "settingsLocalDeviceId")?, Some(device.clone()));
        assert_eq!(
            meta(db)?,
            json!([{"key":"desiredRetention","updatedAt":301,"deviceId":id,
            "valueHash":H90,"ancestors":[format!("300:{id}:e2819fbe22224ae0")]}])
        );
        Ok(())
    })
}

fn seed_conflict(db: &mut Connection, alternative: bool) -> Test<Value> {
    db.execute(
        "INSERT OR REPLACE INTO settings VALUES('settingsLocalDeviceId',?1)",
        [json!("local").to_string()],
    )?;
    save(db, 0.88, false, 100)?;
    let other = json!({"peer":"B","detectedAt":112,"remote":{"key":"desiredRetention","value":0.86,
        "updatedAt":82,"deviceId":"remote-b","valueHash":H86,"ancestors":[]}});
    let mut conflict = json!({"key":"desiredRetention","peer":"A","detectedAt":111,
        "local":{"key":"desiredRetention","value":0.88,"updatedAt":100,"deviceId":"local","valueHash":H88,"ancestors":[]},
        "remote":{"key":"desiredRetention","value":0.9,"updatedAt":81,"deviceId":"remote-a","valueHash":H90,
            "ancestors":["60:prior:b2aa969b03b3bcd1"]}});
    if alternative {
        conflict["alternatives"] = json!([other]);
    }
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2)",
        rusqlite::params![CONFLICT, conflict.to_string()],
    )?;
    Ok(other)
}

#[test]
fn equal_remote_is_merged_and_other_branch_keeps_provenance() -> Test {
    for alternative in [false, true] {
        fixture(|db| {
            let other = seed_conflict(db, alternative)?;
            save(db, 0.9, false, 120)?;
            let ancestors = json!([
                "81:remote-a:8139b33952401b3e",
                "100:local:e2819fbe22224ae0",
                "60:prior:b2aa969b03b3bcd1"
            ]);
            assert_eq!(
                meta(db)?,
                json!([{"key":"desiredRetention","deviceId":"local","updatedAt":120,
                "valueHash":H90,"ancestors":ancestors}])
            );
            let remaining=alternative.then(|| json!({"key":"desiredRetention","peer":"B","detectedAt":112,
                "remote":other["remote"],"local":{"key":"desiredRetention","value":0.9,"deviceId":"local",
                    "updatedAt":120,"valueHash":H90,"ancestors":ancestors}}));
            assert_eq!(setting(db, CONFLICT)?, remaining);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn metadata_sql_failure_rolls_back_settings_and_conflict() -> Test {
    fixture(|db| {
        seed_conflict(db, true)?;
        let before = setting(db, "studySettings")?;
        let pending = setting(db, CONFLICT)?;
        let versions = meta(db)?;
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON main.settings_meta
            BEGIN SELECT RAISE(ABORT,'test metadata insert'); END;
            CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON main.settings_meta
            BEGIN SELECT RAISE(ABORT,'test metadata update'); END;",
        )?;
        assert!(save(db, 0.9, true, 120).is_err());
        assert!(db.is_autocommit());
        assert_eq!(setting(db, "studySettings")?, before);
        assert_eq!(setting(db, CONFLICT)?, pending);
        assert_eq!(meta(db)?, versions);
        Ok(())
    })
}

#[test]
fn normalize_legacy_defaults_and_reject_invalid_remote_ancestry() -> Test {
    fixture(|db| {
        db.execute(
            "INSERT OR REPLACE INTO settings VALUES('studySettings',?1)",
            [json!({"readingLaterDays":0,"easyDays":[1]}).to_string()],
        )?;
        save(db, 0.9, false, 88)?;
        let n: i64 = db.query_row("SELECT count(*) FROM settings_meta", [], |r| r.get(0))?;
        assert_eq!(n, 0);
        seed_conflict(db, false)?;
        let mut group = setting(db, CONFLICT)?.ok_or("缺少冲突")?;
        group["remote"]["ancestors"] = json!(vec!["a"; 33]);
        db.execute(
            "UPDATE settings SET value=?1 WHERE key=?2",
            rusqlite::params![group.to_string(), CONFLICT],
        )?;
        assert!(save(db, 0.9, false, 90).is_err());
        assert_eq!(setting(db, CONFLICT)?, Some(group));
        Ok(())
    })
}

#[test]
fn desktop_json_number_and_folder_order() -> Test {
    let value: Value = serde_json::from_str(
        r#"{"z":{"action":"hold","threshold":2},"a":{"threshold":1},"n":0.9007199254740993}"#,
    )?;
    assert_eq!(
        super::encode(&value),
        r#"{"z":{"threshold":2,"action":"hold"},"a":{"threshold":1},"n":0.9007199254740993}"#
    );
    Ok(())
}
