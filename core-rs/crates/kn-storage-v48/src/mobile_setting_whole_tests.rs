//! 全局设置整套 43 键快照：严格校验、整套交换与原子裁决单测。
use super::common::{invalid, whole_version_hash};
use super::validate::validate_whole;
use super::GLOBAL_KEY;
use crate::connection::LibraryConn;
use crate::mobile::call;
use crate::mobile_setting_sync::{self as sync, rules as r, state as s};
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
    let dir = std::env::temp_dir().join(format!("kn-setting-whole-{}", uuid::Uuid::new_v4()));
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

fn defaults() -> kn_kernel::KnResult<Value> {
    r::defaults()
}

fn version_entry(key: &str, values: &Value, at: i64, dev: &str, ancestors: Vec<String>) -> Value {
    json!({
        "key": key,
        "updatedAt": at,
        "deviceId": dev,
        "valueHash": r::settings_hash(&values[key]),
        "ancestors": ancestors,
    })
}

fn build_whole(source: &str, values: Value, versions: Vec<Value>) -> Value {
    let versions = Value::Array(versions);
    let version = whole_version_hash(source, &values, &versions);
    json!({
        "schema": 1,
        "sourceDeviceId": source,
        "values": values,
        "versions": versions,
        "version": version,
    })
}

fn save(db: &mut Connection, patch: Value, now: i64) -> kn_kernel::KnResult<Value> {
    let mut settings = defaults()?;
    for (k, v) in patch.as_object().ok_or_else(|| invalid("patch"))? {
        settings[k] = v.clone();
    }
    call(
        db,
        "mobileSettingsSave",
        json!({"settings": settings, "now": now}),
    )
}

fn receive_whole(
    db: &mut Connection,
    whole: Value,
    peer: &str,
    device: &str,
    now: i64,
) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileSettingsSyncReceive",
        json!({"whole": whole, "peer": peer, "deviceId": device, "now": now}),
    )
}

fn plan_whole(args: Value) -> kn_kernel::KnResult<Value> {
    sync::plan_setting_versions(&args)
}

#[test]
fn validate_whole_rejects_fsrs7_hash_and_ancestry_tampering() -> Test {
    fixture(|db| {
        save(db, json!({"desiredRetention":0.88}), 100)?;
        let exported = call(
            db,
            "mobileSettingsSyncExport",
            json!({"deviceId":"here","complete":true}),
        )?;
        let valid = validate_whole(&exported)?;
        assert_eq!(valid["values"].as_object().ok_or("values")?.len(), 43);
        assert_eq!(valid["versions"].as_array().ok_or("versions")?.len(), 1);

        let mut fsrs7 = exported.clone();
        fsrs7["values"]["fsrsVersion"] = json!("FSRS-7");
        assert!(matches!(
            validate_whole(&fsrs7),
            Err(KnError::InvalidInput(_))
        ));

        let mut missing = exported.clone();
        missing["values"]
            .as_object_mut()
            .ok_or("values")?
            .remove("newPerDay");
        assert!(validate_whole(&missing).is_err());

        let mut extra = exported.clone();
        extra["values"]["fontSize"] = json!(22);
        assert!(validate_whole(&extra).is_err());

        let mut tampered_value = exported.clone();
        tampered_value["values"]["desiredRetention"] = json!(0.91);
        assert!(validate_whole(&tampered_value).is_err());

        let mut tampered_version = exported.clone();
        tampered_version["version"] = json!("0".repeat(64));
        assert!(validate_whole(&tampered_version).is_err());

        let mut bad_meta_hash = exported.clone();
        bad_meta_hash["versions"][0]["valueHash"] = json!("0".repeat(64));
        assert!(validate_whole(&bad_meta_hash).is_err());

        let mut too_many = exported.clone();
        too_many["versions"][0]["ancestors"] = json!(vec!["a"; 33]);
        assert!(validate_whole(&too_many).is_err());

        let mut duplicate = exported.clone();
        duplicate["versions"][0]["ancestors"] = json!(["a", "a"]);
        assert!(validate_whole(&duplicate).is_err());

        let mut self_ref = exported.clone();
        let id = sync::setting_version_id(&exported["versions"][0])?;
        self_ref["versions"][0]["ancestors"] = json!([id]);
        self_ref["version"] = json!(whole_version_hash(
            "here",
            &self_ref["values"],
            &self_ref["versions"]
        ));
        assert!(validate_whole(&self_ref).is_err());

        let mut bad_source = exported.clone();
        bad_source["sourceDeviceId"] = json!("");
        assert!(validate_whole(&bad_source).is_err());
        Ok(())
    })
}

#[test]
fn whole_receive_apply_idempotent_conflict_and_atomic_resolve() -> Test {
    fixture(|db| {
        let mut values = defaults()?;
        values["desiredRetention"] = json!(0.88);
        values["newPerDay"] = json!(25);
        let first = build_whole("peer-a", values.clone(), vec![]);
        let res = receive_whole(db, first.clone(), "peer-a", "here", 100)?;
        assert_eq!(res["applied"], json!(["desiredRetention", "newPerDay"]));
        assert_eq!(res["conflicts"], json!([]));
        assert_eq!(res["rejected"], json!(0));
        let stored = setting(db, "studySettings")?.ok_or("studySettings")?;
        assert_eq!(stored["desiredRetention"], json!(0.88));
        assert_eq!(stored["newPerDay"].as_f64(), Some(25.0));
        let rows = meta(db)?;
        assert_eq!(rows.as_array().ok_or("meta")?.len(), 2);
        assert_eq!(rows[0]["deviceId"], json!("peer-a"));

        // 重复整套快照不重复写
        let before = meta(db)?;
        let again = receive_whole(db, first, "peer-a", "here", 110)?;
        assert_eq!(again["applied"], json!([]));
        assert_eq!(again["skipped"], json!(1));
        assert_eq!(meta(db)?, before);

        // 本地基于共同基线修改；对端并发改为另一值 -> 整套冲突，不覆盖本机
        save(db, json!({"desiredRetention":0.84}), 200)?;
        let base_id = format!("1:peer-a:{}", &r::settings_hash(&json!(0.88))[..16]);
        let mut remote_values = values.clone();
        remote_values["desiredRetention"] = json!(0.93);
        let remote_versions = vec![version_entry(
            "desiredRetention",
            &remote_values,
            210,
            "peer-a",
            vec![base_id],
        )];
        let remote = build_whole("peer-a", remote_values.clone(), remote_versions);
        let conflict = receive_whole(db, remote.clone(), "peer-a", "here", 220)?;
        assert_eq!(conflict["applied"], json!([]));
        assert_eq!(
            conflict["conflicts"].as_array().ok_or("conflicts")?.len(),
            1
        );
        let item = &conflict["conflicts"][0];
        assert_eq!(item["key"], json!(GLOBAL_KEY));
        assert!(item["choiceKey"]
            .as_str()
            .ok_or("choiceKey")?
            .starts_with("wholeChoice:"));
        assert_eq!(item["remote"]["value"]["desiredRetention"], json!(0.93));
        assert_eq!(
            setting(db, "studySettings")?.ok_or("studySettings")?["desiredRetention"],
            json!(0.84)
        );
        let meta_row = meta(db)?
            .as_array()
            .ok_or("meta")?
            .iter()
            .find(|row| row["key"] == "desiredRetention")
            .cloned()
            .ok_or("meta row")?;
        assert_eq!(
            meta_row["valueHash"],
            json!(r::settings_hash(&json!(0.84))),
            "冲突不得写入对端领先键的元数据"
        );
        let list = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        assert_eq!(
            list,
            Value::Array(conflict["conflicts"].as_array().ok_or("c")?.clone())
        );

        // 整套原子裁决：采用对端后 43 键元数据一次写入，冲突清除
        let choice = item["choiceKey"].as_str().ok_or("choice")?.to_owned();
        let resolved = call(
            db,
            "mobileSettingsSyncResolveConflict",
            json!({"key": choice, "choice": "remote", "deviceId": "here", "now": 300}),
        )?;
        assert_eq!(resolved["key"], json!(GLOBAL_KEY));
        assert_eq!(resolved["value"]["desiredRetention"], json!(0.93));
        assert_eq!(resolved["value"]["newPerDay"].as_f64(), Some(25.0));
        let stored = setting(db, "studySettings")?.ok_or("studySettings")?;
        assert_eq!(stored["desiredRetention"], json!(0.93));
        assert_eq!(stored["newPerDay"].as_f64(), Some(25.0));
        assert_eq!(meta(db)?.as_array().ok_or("meta")?.len(), 43);
        for row in meta(db)?.as_array().ok_or("meta")? {
            let key = row["key"].as_str().ok_or("key")?;
            assert_eq!(row["updatedAt"], json!(300));
            assert_eq!(row["deviceId"], json!("here"));
            assert_eq!(row["valueHash"], json!(r::settings_hash(&stored[key])));
        }
        assert_eq!(setting(db, "settingsSyncConflict:globalSettings")?, None);
        assert_eq!(
            call(db, "mobileSettingsSyncConflicts", json!({}))?,
            json!([])
        );

        // 裁决后对端旧快照再次到达不再冲突
        let replay = receive_whole(db, remote, "peer-a", "here", 320)?;
        assert_eq!(replay["applied"], json!([]));
        assert_eq!(replay["conflicts"], json!([]));
        assert_eq!(replay["skipped"], json!(1));
        Ok(())
    })
}

#[test]
fn whole_conflict_branches_require_choice_and_reconcile_local_edit() -> Test {
    fixture(|db| {
        save(db, json!({"desiredRetention":0.88}), 100)?;
        save(db, json!({"desiredRetention":0.84}), 200)?;
        let mut base = defaults()?;
        base["desiredRetention"] = json!(0.84);
        let rows = meta(db)?;
        let local_id = rows.as_array().ok_or("m")?[0]["ancestors"][0]
            .as_str()
            .ok_or("baseline")?
            .to_owned();
        for (source, value, at, peer) in [
            ("peer-b", 0.93, 210, "peer-b"),
            ("peer-c", 0.95, 220, "peer-c"),
        ] {
            let mut values = base.clone();
            values["desiredRetention"] = json!(value);
            let versions = vec![version_entry(
                "desiredRetention",
                &values,
                at,
                source,
                vec![local_id.clone()],
            )];
            let whole = build_whole(source, values, versions);
            receive_whole(db, whole, peer, "here", at + 1)?;
        }
        let list = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        assert_eq!(list.as_array().ok_or("list")?.len(), 2);
        assert!(matches!(
            call(
                db,
                "mobileSettingsSyncResolveConflict",
                json!({"key": GLOBAL_KEY, "choice": "remote", "deviceId": "here"})
            ),
            Err(KnError::InvalidInput(_))
        ));
        // 本地继续编辑：冲突组中的本机预览更新为最新值
        save(db, json!({"desiredRetention":0.86}), 240)?;
        let updated = call(db, "mobileSettingsSyncConflicts", json!({}))?;
        let entries = updated.as_array().ok_or("entries")?;
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0]["local"]["value"]["desiredRetention"],
            json!(0.86)
        );
        // 选择其中一个候选后整套写入并清除其余候选
        let choice = entries[0]["choiceKey"].as_str().ok_or("choice")?.to_owned();
        let resolved = call(
            db,
            "mobileSettingsSyncResolveConflict",
            json!({"key": choice, "choice": "remote", "deviceId": "here", "now": 260}),
        )?;
        assert_eq!(
            resolved["value"]["desiredRetention"],
            entries[0]["remote"]["value"]["desiredRetention"]
        );
        assert_eq!(
            call(db, "mobileSettingsSyncConflicts", json!({}))?,
            json!([])
        );
        Ok(())
    })
}

#[test]
fn whole_receive_failure_rolls_back_all_writes() -> Test {
    fixture(|db| {
        let before = setting(db, "studySettings")?;
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_meta BEFORE INSERT ON main.settings_meta
             BEGIN SELECT RAISE(ABORT,'test meta failure'); END;",
        )?;
        let mut values = defaults()?;
        values["desiredRetention"] = json!(0.88);
        let whole = build_whole("peer-a", values, vec![]);
        assert!(receive_whole(db, whole, "peer-a", "here", 100).is_err());
        assert!(db.is_autocommit());
        assert_eq!(setting(db, "studySettings")?, before);
        assert_eq!(meta(db)?, json!([]));
        assert_eq!(setting(db, "settingsSyncConflict:globalSettings")?, None);
        Ok(())
    })
}

#[test]
fn whole_plans_match_mobile_entries() -> Test {
    fixture(|db| {
        let mut values = defaults()?;
        values["desiredRetention"] = json!(0.88);
        let remote = build_whole("peer-a", values, vec![]);
        let settings = sync::rules::read_study_settings(db)?;
        let meta_json: Vec<Value> = s::read_settings_meta(db)?
            .iter()
            .map(|(k, (at, dev, hash, ancestors))| {
                json!({"key":k,"updatedAt":at,"deviceId":dev,"valueHash":hash,"ancestors":ancestors})
            })
            .collect();
        let plan = plan_whole(json!({
            "whole": remote,
            "peer": "peer-a",
            "now": 100,
            "preferredDeviceId": "here",
            "existingDeviceId": "",
            "settings": settings,
            "meta": meta_json,
            "wholeConflict": null,
        }))?;
        assert_eq!(plan["action"], json!("apply"));
        assert_eq!(plan["applied"], json!(["desiredRetention"]));
        let mobile = receive_whole(db, remote, "peer-a", "here", 100)?;
        assert_eq!(plan["applied"], mobile["applied"]);
        assert_eq!(plan["conflicts"], mobile["conflicts"]);
        assert_eq!(plan["skipped"], mobile["skipped"]);
        assert_eq!(plan["rejected"], mobile["rejected"]);
        Ok(())
    })
}

#[test]
fn resolved_snapshot_covers_only_the_selected_unversioned_origin() -> Test {
    use super::conflict::whole_covers;
    let original = defaults()?;
    let branch = build_whole("tablet", original.clone(), vec![]);
    let other = build_whole("other", original.clone(), vec![]);
    let key = "readingLaterDays";
    let mut changed = original.clone();
    changed[key] = json!(5);
    let ancestor = r::setting_version_id(&version_entry(key, &original, 1, "tablet", vec![]))?;
    let entry = version_entry(key, &changed, 200, "tablet", vec![ancestor]);
    let resolved = build_whole("tablet", changed.clone(), vec![entry]);
    assert!(whole_covers(&resolved, &branch));
    assert!(!whole_covers(&resolved, &other));
    assert!(!whole_covers(
        &build_whole("tablet", changed, vec![]),
        &branch
    ));
    Ok(())
}

#[test]
fn whole_resolution_clears_both_pending_lists_after_independent_changes() -> Test {
    fn export(db: &mut Connection, id: &str) -> kn_kernel::KnResult<Value> {
        call(
            db,
            "mobileSettingsSyncExport",
            json!({"deviceId":id,"complete":true}),
        )
    }
    fixture(|pc| {
        fixture(|tablet| {
            save(pc, json!({"desiredRetention":0.87}), 100)?;
            receive_whole(tablet, export(pc, "pc")?, "pc", "tablet", 105)?;
            save(
                pc,
                json!({"desiredRetention":0.87,"readingLaterDays":5}),
                200,
            )?;
            save(tablet, json!({"desiredRetention":0.86}), 210)?;
            let left = receive_whole(pc, export(tablet, "tablet")?, "tablet", "pc", 220)?;
            let right = receive_whole(tablet, export(pc, "pc")?, "pc", "tablet", 221)?;
            for received in [left, right] {
                assert_eq!(received["conflicts"].as_array().map(Vec::len), Some(1));
            }
            call(
                tablet,
                "mobileSettingsSyncResolveConflict",
                json!({
                    "key": GLOBAL_KEY, "choice":"remote", "deviceId":"tablet", "now":300
                }),
            )?;
            let resolution = export(tablet, "tablet")?;
            for now in [310, 320] {
                receive_whole(pc, resolution.clone(), "tablet", "pc", now)?;
                receive_whole(tablet, export(pc, "pc")?, "pc", "tablet", now + 1)?;
                for db in [&mut *pc, &mut *tablet] {
                    assert_eq!(
                        call(db, "mobileSettingsSyncConflicts", json!({}))?,
                        json!([])
                    );
                    assert_eq!(setting(db, "settingsSyncConflict:globalSettings")?, None);
                    assert_eq!(export(db, "check")?["values"], resolution["values"]);
                }
            }
            Ok(())
        })
    })
}
