//! 桌面 SettingsRepository 与 Rust mobileSettingsSync* 跨端互操作回归：
//! `cargo run --offline --manifest-path core-rs/Cargo.toml -p kn-storage-v48 --example mobile_settings_sync_interop`
//! 仅操作本进程在临时目录新建的隔离库，不接受外部资料库路径。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let status = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .args(["tests/mobile-settings-sync-interop.cjs", step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn dump_state(db: &rusqlite::Connection) -> Result<Value> {
    let meta = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('key',key,'updated_at',updated_at,
           'device_id',device_id,'value_hash',value_hash,'ancestors',ancestors)),'[]')
         FROM (SELECT key,updated_at,device_id,value_hash,ancestors FROM settings_meta ORDER BY key)",
    )?;
    let conflicts = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('key',key,'value',json(value))),'[]')
         FROM (SELECT key,value FROM settings WHERE key GLOB 'settingsSyncConflict:*' ORDER BY key)",
    )?;
    let study: String = db.query_row(
        "SELECT value FROM settings WHERE key='studySettings'",
        [],
        |r| r.get(0),
    )?;
    let device: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key='settingsLocalDeviceId'",
            [],
            |r| r.get(0),
        )
        .ok();
    Ok(json!({"meta":meta,"conflicts":conflicts,
        "study":serde_json::from_str::<Value>(&study)?,"localDevice":device}))
}

fn json_rows(db: &rusqlite::Connection, sql: &str) -> Result<Value> {
    let raw: String = db.query_row(sql, [], |row| row.get(0))?;
    Ok(serde_json::from_str(&raw)?)
}

fn read_json(root: &Path, name: &str) -> Result<Value> {
    Ok(serde_json::from_str(&fs::read_to_string(
        root.join(format!("{name}.json")),
    )?)?)
}

fn write_json(root: &Path, name: &str, value: &Value) -> Result<()> {
    fs::write(
        root.join(format!("{name}.json")),
        serde_json::to_vec(value)?,
    )?;
    Ok(())
}

fn snapshot(
    key: &str,
    value: &Value,
    updated_at: i64,
    device_id: &str,
    value_hash: &Value,
    ancestors: Vec<String>,
) -> Value {
    json!({"key":key,"value":value,"updatedAt":updated_at,"deviceId":device_id,
        "valueHash":value_hash,"ancestors":ancestors})
}

fn copy_dir(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for file in fs::read_dir(src)? {
        let file = file?;
        if file.file_type()?.is_file() {
            fs::copy(file.path(), dst.join(file.file_name()))?;
        }
    }
    Ok(())
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    let hashes = read_json(root, "hashes")?;
    let seed = read_json(root, "base")?;
    assert_eq!(seed["meta"].as_array().ok_or("missing meta")?.len(), 2);

    // Rust 侧从 peer-b 的共同基线副本起跑
    copy_dir(&root.join("peer-b"), &root.join("rust-recv"))?;
    copy_dir(&root.join("base"), &root.join("rust-cases"))?;
    let mut lib = LibraryConn::open(&root.join("rust-recv"), false)?;
    let export_a = read_json(root, "export-a")?;
    let receive = mobile::call(
        &mut lib.conn,
        "mobileSettingsSyncReceive",
        json!({"snapshots":export_a,"peer":"peer-a","deviceId":"dev-b","now":1700000002000_i64}),
    )?;
    let conflicts = mobile::call(&mut lib.conn, "mobileSettingsSyncConflicts", json!({}))?;
    let choice_key = conflicts[0]["choiceKey"]
        .as_str()
        .ok_or("missing choiceKey")?
        .to_owned();
    let receive_state = dump_state(&lib.conn)?;
    let export = mobile::call(
        &mut lib.conn,
        "mobileSettingsSyncExport",
        json!({"deviceId":"dev-b"}),
    )?;
    let export_state = dump_state(&lib.conn)?;

    // 独立库依次验证非法快照、重复接收、快进

    // 与桌面一致：在接收后的同一库按 choiceKey 裁决
    let resolve = mobile::call(
        &mut lib.conn,
        "mobileSettingsSyncResolveConflict",
        json!({"key":choice_key,"choice":"local","deviceId":"dev-b","now":1700000009000_i64}),
    )?;
    let resolve_state = dump_state(&lib.conn)?;
    drop(lib);

    let mut cases = LibraryConn::open(&root.join("rust-cases"), false)?;
    let bad = [
        snapshot(
            "fontSize",
            &json!(28),
            300,
            "dev-a",
            &hashes["fontSize"],
            vec![],
        ),
        snapshot(
            "desiredRetention",
            &json!(9.9),
            300,
            "dev-a",
            &hashes["retention99"],
            vec![],
        ),
        json!({"key":"desiredRetention","value":0.9,"updatedAt":300,"deviceId":"dev-a",
            "valueHash":"tampered","ancestors":[]}),
        json!({"key":"desiredRetention","value":0.9,"updatedAt":300,"deviceId":"dev-a",
            "valueHash":hashes["retention90"].clone(),
            "ancestors":vec!["x";33]}),
        snapshot(
            "prerequisiteReadingDays",
            &json!(5),
            300,
            "dev-a",
            &hashes["retired"],
            vec![],
        ),
    ];
    let invalid = mobile::call(
        &mut cases.conn,
        "mobileSettingsSyncReceive",
        json!({"snapshots":bad,"peer":"bad","deviceId":"dev-b","now":1700000003000_i64}),
    )?;
    let baseline = read_json(root, "baseline")?;
    let duplicate = mobile::call(
        &mut cases.conn,
        "mobileSettingsSyncReceive",
        json!({"snapshots":baseline,"peer":"peer-a","deviceId":"dev-b","now":1700000003000_i64}),
    )?;
    let fast_forward = mobile::call(
        &mut cases.conn,
        "mobileSettingsSyncReceive",
        json!({"snapshots":[snapshot("dayStartHour", &json!(5), 400, "common-device", &hashes["dayStartHour"], vec!["1700000000000:common-device:e2819fbe22224ae0".into()])],
            "peer":"peer-a","deviceId":"dev-b","now":1700000003000_i64}),
    )?;
    // Equal values from independent versions must preserve the losing version as ancestry.
    mobile::call(
        &mut cases.conn,
        "mobileSettingsSyncReceive",
        json!({"snapshots":[snapshot("dayStartHour", &json!(5), 500, "other-device", &hashes["dayStartHour"], vec![])],
            "peer":"other-device","deviceId":"dev-b","now":1700000004000_i64}),
    )?;
    let cases_state = dump_state(&cases.conn)?;
    drop(cases);

    write_json(
        root,
        "rust",
        &json!({
            "receive": {"result":receive,"state":receive_state},
            "export": {"result":export,"state":export_state},
            "conflicts": conflicts,
            "resolve": {"result":resolve,"state":resolve_state},
            "cases": {"invalid":invalid,"duplicate":duplicate,"fastForward":fast_forward,
                "state":cases_state},
        }),
    )?;

    desktop(root, "verify")
}

fn main() -> Result<()> {
    let root = std::env::temp_dir().join(format!("kn-settings-sync-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    let result = exercise(&root);
    let _ = fs::remove_dir_all(&root);
    result
}
