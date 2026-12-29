//! 桌面构建（`npm run build`）后运行：
//! `cargo run --offline --manifest-path core-rs/Cargo.toml -p kn-storage-v48 --example mobile_sync_export_interop`
//! 仅操作本进程在临时目录新建的隔离库，不接受外部资料库路径。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, invariants::assert_all_db_invariants, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let status = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .args(["tests/mobile-sync-export-interop.cjs", step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn call(db: &mut rusqlite::Connection, op: &str, args: Value) -> Result<Value> {
    Ok(mobile::call(db, op, args)?)
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    let mut lib = LibraryConn::open(&root.join("base"), false)?;
    let db = &mut lib.conn;
    let index = call(db, "mobileSyncIndex", json!({}))?;
    let index_id = index["indexId"]
        .as_str()
        .ok_or("missing indexId")?
        .to_owned();
    let max_seq = index["maxSeq"].as_i64().ok_or("missing maxSeq")?;
    let requests = vec![
        (
            "full",
            json!({"sinceSeq": 0, "limit": 5000, "studyChanges": 1}),
        ),
        (
            "studyTrue",
            json!({"sinceSeq": 0, "limit": 5000, "studyChanges": true}),
        ),
        (
            "studyFalse",
            json!({"sinceSeq": 0, "limit": 5000, "studyChanges": false}),
        ),
    ];
    let mut cases = Vec::new();
    for (name, args) in requests {
        let result = call(db, "mobileSyncExportOps", args.clone())?;
        cases.push(json!({"name": name, "args": args, "result": result}));
    }
    let mut since = 0;
    let mut page = 1;
    let mut first_next = 0;
    loop {
        let args = json!({"sinceSeq": since, "limit": 2, "studyChanges": 1});
        let result = call(db, "mobileSyncExportOps", args.clone())?;
        let next = result["nextSeq"].as_i64().ok_or("missing nextSeq")?;
        let more = result["more"].as_bool().ok_or("missing more")?;
        if page == 1 {
            first_next = next;
        }
        cases.push(json!({"name": format!("page{page}"), "args": args, "result": result}));
        since = next;
        page += 1;
        if !more || page > 10 {
            break;
        }
    }
    for (name, args) in [
        (
            "resumeMid",
            json!({"sinceSeq": first_next, "limit": 5000, "studyChanges": 1}),
        ),
        (
            "matchIndex",
            json!({"sinceSeq": 0, "limit": 2, "clientIndexId": index_id, "studyChanges": 1}),
        ),
        (
            "reset",
            json!({"sinceSeq": 0, "limit": 2, "clientIndexId": "stale-index", "studyChanges": 1}),
        ),
        (
            "emptyTail",
            json!({"sinceSeq": max_seq, "limit": 10, "studyChanges": 1}),
        ),
    ] {
        let result = call(db, "mobileSyncExportOps", args.clone())?;
        cases.push(json!({"name": name, "args": args, "result": result}));
    }
    let read_args = json!({"deviceId": "peer-device", "indexId": index_id});
    let initial = call(db, "mobileSyncCursor", read_args.clone())?;
    let written = call(
        db,
        "mobileSyncCursor",
        json!({"deviceId": "peer-device", "indexId": index_id, "seq": 5}),
    )?;
    let lower = call(
        db,
        "mobileSyncCursor",
        json!({"deviceId": "peer-device", "indexId": index_id, "seq": 3}),
    )?;
    let read_back = call(db, "mobileSyncCursor", read_args)?;
    let desktop_written = call(
        db,
        "mobileSyncCursor",
        json!({"deviceId": "desktop-peer", "indexId": index_id}),
    )?;
    let report = assert_all_db_invariants(&lib.conn)?;
    if !report.ok {
        return Err(format!("invariants violated: {:?}", report.violations).into());
    }
    let payload = json!({
        "index": index,
        "maxSeq": max_seq,
        "cases": cases,
        "cursor": {
            "initial": initial, "written": written, "lower": lower,
            "readBack": read_back, "desktopWritten": desktop_written
        }
    });
    fs::write(
        root.join("expected.json"),
        serde_json::to_vec_pretty(&payload)?,
    )?;
    drop(lib);
    desktop(root, "verify")
}

fn main() -> Result<()> {
    let root = std::env::temp_dir().join(format!("kn-sync-export-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    let result = exercise(&root);
    let _ = fs::remove_dir_all(&root);
    result
}
