//! 跨端清除凭据交换互操作回归：桌面 StudyService.clearMemoryHistory 与 Rust mobileReset 分别产生标记并互应用。
//! 仅操作本进程新建的临时库，不接受外部资料库路径。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let status = Command::new("node")
        .current_dir(&workspace)
        .arg("tests/mobile-clear-exchange-interop.cjs")
        .args([step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn read(root: &Path, name: &str) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(root.join(name))?)?)
}

fn write(root: &Path, name: &str, value: &Value) -> Result<()> {
    fs::write(root.join(name), serde_json::to_vec(value)?)?;
    Ok(())
}

fn call(db: &mut LibraryConn, op: &str, args: Value) -> Result<Value> {
    Ok(mobile::call(&mut db.conn, op, args)?)
}

fn snapshot(db: &LibraryConn, id: &str) -> Result<Value> {
    let rows = |sql: &str| -> Result<Vec<Vec<String>>> {
        let has_param = sql.contains('?');
        let mut stmt = db.conn.prepare(sql)?;
        let columns = stmt.column_count();
        let bound = if has_param {
            vec![id.to_owned()]
        } else {
            Vec::new()
        };
        let out = stmt
            .query_map(rusqlite::params_from_iter(bound.iter()), |r| {
                let mut row = Vec::with_capacity(columns);
                for i in 0..columns {
                    let value = r.get_ref(i)?;
                    row.push(match value {
                        rusqlite::types::ValueRef::Text(t) => {
                            String::from_utf8_lossy(t).into_owned()
                        }
                        rusqlite::types::ValueRef::Null => "null".to_owned(),
                        rusqlite::types::ValueRef::Integer(n) => n.to_string(),
                        rusqlite::types::ValueRef::Real(f) => f.to_string(),
                        rusqlite::types::ValueRef::Blob(b) => format!("blob:{:x?}", b),
                    });
                }
                Ok(row)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(out)
    };
    Ok(json!({
        "settings": normalize(rows("SELECT key,value FROM settings WHERE key LIKE 'clear%' ORDER BY key")?),
        "reviews": rows("SELECT event_id,rating,reviewed_at FROM review_log WHERE node_id=? ORDER BY rowid")?,
        "reading": rows("SELECT event_id,action,reviewed_at FROM reading_log WHERE node_id=? ORDER BY rowid")?,
        "stream": rows("SELECT kind,event_id FROM sync_op_stream ORDER BY kind,event_id")?,
    }))
}

fn normalize(rows: Vec<Vec<String>>) -> Vec<Vec<String>> {
    rows.into_iter()
        .map(|row| {
            let mut out = Vec::with_capacity(row.len());
            for (col, value) in row.into_iter().enumerate() {
                if col == 0 {
                    let mut key = value;
                    for prefix in ["clearMarkerPending:", "clearMarker:"] {
                        if key.starts_with(prefix) {
                            let tail = &key[prefix.len()..];
                            if tail.len() == 42 && tail.starts_with("clear:") {
                                key = format!("{prefix}clear:UUID");
                            }
                        }
                    }
                    out.push(key);
                    continue;
                }
                let Ok(mut obj) = serde_json::from_str::<Value>(&value) else {
                    out.push(value);
                    continue;
                };
                let scrub = |v: &mut Value| {
                    if let Some(map) = v.as_object_mut() {
                        for field in ["clearId", "previous"] {
                            if map
                                .get(field)
                                .and_then(Value::as_str)
                                .is_some_and(|s| s.starts_with("clear:"))
                            {
                                map.insert(field.to_owned(), json!("clear:UUID"));
                            }
                        }
                        for field in ["digest", "receipt", "proof"] {
                            if map
                                .get(field)
                                .and_then(Value::as_str)
                                .is_some_and(|s| s.len() == 64)
                            {
                                map.insert(field.to_owned(), json!("DIGEST"));
                            }
                        }
                    }
                };
                scrub(&mut obj);
                if let Some(marker) = obj.get_mut("marker") {
                    scrub(marker);
                    if let Some(link) = marker.get_mut("continuity") {
                        scrub(link);
                    }
                }
                out.push(serde_json::to_string(&obj).unwrap_or(value));
            }
            out
        })
        .collect()
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    desktop(root, "markers")?;
    let seed = read(root, "seed.json")?;
    let id = seed["id"].as_str().ok_or("missing id")?;
    let now = seed["now"].as_i64().ok_or("missing clock")?;
    let mut mobile_lib = LibraryConn::open(&root.join("mobile-clear"), false)?;
    call(
        &mut mobile_lib,
        "mobileReset",
        json!({"id":id,"op":"clearAlgorithm","now":now+5000,"tz":"Asia/Shanghai"}),
    )?;
    let mobile_markers = call(&mut mobile_lib, "mobileClearMarkersCollect", json!({}))?;
    write(root, "mobile-marker.json", &mobile_markers[0])?;
    drop(mobile_lib);
    let desktop_marker = read(root, "desktop-marker.json")?;
    let mobile_marker = read(root, "mobile-marker.json")?;
    assert_eq!(
        mobile_markers,
        json!([mobile_marker]),
        "rust collect must match desktop marker byte-for-byte"
    );
    assert_eq!(desktop_marker["previous"], mobile_marker["previous"]);
    assert_eq!(desktop_marker["reviewCount"], mobile_marker["reviewCount"]);
    assert_eq!(desktop_marker["continuity"], mobile_marker["continuity"]);

    // 同代竞争 disputed：两端各自产生不同 clearId，单批传入按竞争 disputed。
    let mut dispute = LibraryConn::open(&root.join("rust-apply"), false)?;
    let both = call(
        &mut dispute,
        "mobileClearMarkersApply",
        json!({"markers":[desktop_marker.clone(), mobile_marker.clone()]}),
    )?;
    assert_eq!(both, json!({"applied":0,"deferred":0,"disputed":2}));
    drop(dispute);

    // 恢复干净基线后应用对端标记 + 重复幂等，与桌面逐表比对。
    for file in ["library.sqlite", "history.sqlite", "fts.sqlite"] {
        fs::copy(
            root.join("base").join(file),
            root.join("rust-apply").join(file),
        )?;
    }
    let mut applied = LibraryConn::open(&root.join("rust-apply"), false)?;
    let res = call(
        &mut applied,
        "mobileClearMarkersApply",
        json!({"markers":[mobile_marker.clone()]}),
    )?;
    assert_eq!(res, json!({"applied":1,"deferred":0,"disputed":0}));
    let dup = call(
        &mut applied,
        "mobileClearMarkersApply",
        json!({"markers":[mobile_marker.clone(), mobile_marker.clone()]}),
    )?;
    assert_eq!(dup, json!({"applied":0,"deferred":0,"disputed":0}));
    write(root, "rust-apply.json", &snapshot(&applied, id)?)?;
    drop(applied);

    // 迟到前代忽略 + 重复次代幂等：在移动端首代基础上由 Rust 产生次代。
    let mut late = LibraryConn::open(&root.join("rust-late"), false)?;
    let first = call(
        &mut late,
        "mobileClearMarkersApply",
        json!({"markers":[mobile_marker.clone()]}),
    )?;
    assert_eq!(first, json!({"applied":1,"deferred":0,"disputed":0}));
    call(
        &mut late,
        "mobileReset",
        json!({"id":id,"op":"clearAlgorithm","now":now+9000,"tz":"Asia/Shanghai"}),
    )?;
    let chain = call(&mut late, "mobileClearMarkersCollect", json!({}))?;
    assert_eq!(chain.as_array().map(Vec::len), Some(1));
    assert_eq!(chain[0]["previous"], mobile_marker["clearId"]);
    let late_res = call(
        &mut late,
        "mobileClearMarkersApply",
        json!({"markers":[mobile_marker, chain[0].clone(), chain[0].clone()]}),
    )?;
    assert_eq!(late_res, json!({"applied":0,"deferred":0,"disputed":0}));
    let dup_res = call(
        &mut late,
        "mobileClearMarkersApply",
        json!({"markers":[chain[0].clone(), chain[0].clone()]}),
    )?;
    assert_eq!(dup_res, json!({"applied":0,"deferred":0,"disputed":0}));
    write(root, "rust-late.json", &snapshot(&late, id)?)?;
    drop(late);

    desktop(root, "verify")
}

fn main() -> Result<()> {
    let root = std::env::temp_dir().join(format!("kn-clear-exchange-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    let result = exercise(&root);
    fs::remove_dir_all(root)?;
    result
}
