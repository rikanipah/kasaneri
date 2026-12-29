//! 挂载端内容同步附件分块收发：把共享 Rust 附件纯计划接到挂载库 `assets/` 目录，
//! 对齐桌面 `src/sync/content-sync/content-assets.ts` 的读取、续传、接收、校验与落盘。
use crate::asset_files;
use crate::connection::map_sql_err;
use crate::mobile_content_assets::{
    plan_content_asset_read, plan_content_asset_receive, plan_content_asset_resume,
    plan_content_asset_verify,
};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[path = "mobile_content_asset_codec.rs"]
mod codec;
use codec::*;

const CHUNK_SIZE: usize = 256 * 1024;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn storage(error: std::io::Error) -> KnError {
    KnError::Storage(error.to_string())
}

fn invalid_path(detail: &'static str) -> KnError {
    KnError::Storage(detail.to_owned())
}

// 与 asset_files::real_dir 一致：只接受真实目录，绝不跟随符号链接或 Windows 目录 junction。
fn real_dir(path: &Path) -> KnResult<()> {
    if is_reparse(path) {
        return Err(invalid_path("附件目录结构无效"));
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !meta.is_symlink() => Ok(()),
        Ok(_) => Err(invalid_path("附件目录结构无效")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(storage)
        }
        Err(error) => Err(storage(error)),
    }
}

// 目录 junction 在 Windows 上属于重解析点，必须显式拒绝；
// 零 unsafe：以 `fsutil reparsepoint query` 的典型标记判断（无法识别时保守拒绝）。
fn is_reparse(path: &Path) -> bool {
    #[cfg(windows)]
    {
        let Ok(output) = std::process::Command::new("cmd")
            .args(["/C", "fsutil", "reparsepoint", "query"])
            .arg(path)
            .output()
        else {
            return true;
        };
        let bytes = [output.stdout.as_slice(), output.stderr.as_slice()].concat();
        if bytes.windows(4).any(|w| w == b"4390") {
            // ERROR_NOT_A_REPARSE_POINT：正常真实目录。
            return false;
        }
        let text = String::from_utf8_lossy(&bytes);
        text.contains("重分析标记")
            || text.contains("Reparse Tag")
            || text.contains("0xa0000003")
            || text.contains("0xA0000003")
            || text.contains("装入点")
            || text.contains("Mount Point")
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

fn real_dir_without_create(path: &Path) -> KnResult<()> {
    if is_reparse(path) {
        return Err(invalid_path("附件目录结构无效"));
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !meta.is_symlink() => Ok(()),
        Ok(_) => Err(invalid_path("附件目录结构无效")),
        Err(error) => Err(storage(error)),
    }
}

fn root_of(db: &Connection) -> Option<PathBuf> {
    db.path()
        .and_then(|path| Path::new(path).parent())
        .map(Path::to_path_buf)
}

fn partial_path(root: &Path, id: &str) -> PathBuf {
    root.join("assets").join(format!(".sync-{id}.partial"))
}

fn meta_path(root: &Path, id: &str) -> PathBuf {
    root.join("assets").join(format!(".sync-{id}.partial.json"))
}

fn read_meta(root: &Path, id: &str) -> Option<Value> {
    let path = meta_path(root, id);
    // 元信息不得跟随符号链接，且不读取目录等特殊文件。
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.is_symlink() || is_reparse(&path) {
        return None;
    }
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn write_meta(root: &Path, id: &str, value: &Value) -> KnResult<()> {
    let path = meta_path(root, id);
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.is_symlink() || !meta.is_file() || is_reparse(&path) {
            return Err(invalid_path("续传元信息路径无效"));
        }
    }
    fs::write(path, value.to_string()).map_err(storage)
}

fn clear_partial(root: &Path, id: &str) {
    // 仅清理 assets 下的普通临时分片与元信息；先核对父目录不是重解析点，
    // 防止链路被替换成目录 junction 时顺着链接误删外部数据。
    let assets = root.join("assets");
    // 先核对父目录（不自动创建）；即使 files 路径被换成目录 junction 也不会创建或跟随它。
    if real_dir_without_create(&assets).is_err() {
        return;
    }
    for path in [partial_path(root, id), meta_path(root, id)] {
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_symlink() || !meta.is_file() || is_reparse(&path) {
                continue;
            }
            if fs::remove_file(path).is_err() {
                // 若其间被换成 junction，remove_file 会失败；绝不退化为 remove_dir_all。
            }
        }
    }
}

// 只认真实普通文件的 lstat 长度，链接、目录或其他特殊文件一律拒绝。
fn partial_state(root: &Path, id: &str) -> KnResult<Option<u64>> {
    let meta = match fs::symlink_metadata(partial_path(root, id)) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(storage(error)),
    };
    if meta.is_symlink() || !meta.is_file() || is_reparse(&partial_path(root, id)) {
        return Err(invalid_path("临时分片路径无效"));
    }
    Ok(Some(meta.len()))
}

fn open_partial(root: &Path, id: &str, action: &str) -> KnResult<File> {
    real_dir(&root.join("assets"))?;
    let path = partial_path(root, id);
    let existing = match fs::symlink_metadata(&path) {
        Ok(meta) => Some(meta),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(storage(error)),
    };
    if let Some(meta) = &existing {
        if meta.is_symlink() || !meta.is_file() || is_reparse(&path) {
            return Err(invalid_path("临时分片路径无效"));
        }
    }
    let mut options = OpenOptions::new();
    options.create(existing.is_none()).write(true);
    if existing.is_none() || action == "start" {
        options.truncate(true);
    } else {
        options.append(true);
    }
    options.open(&path).map_err(storage)
}

fn hash_file(path: &Path) -> KnResult<String> {
    let meta = fs::symlink_metadata(path).map_err(storage)?;
    if meta.is_symlink() || !meta.is_file() || is_reparse(path) {
        return Err(invalid_path("临时分片路径无效"));
    }
    let mut file = File::open(path).map_err(storage)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_SIZE];
    loop {
        let read = file.read(&mut buffer).map_err(storage)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn finalize(db: &Connection, root: &Path, id: &str, meta: &Value, partial: &Path) -> KnResult<()> {
    let filename = meta.get("filename").and_then(Value::as_str).unwrap_or("");
    let mime = meta.get("mime").and_then(Value::as_str).unwrap_or("");
    let size = meta.get("size").and_then(Value::as_u64).unwrap_or(0);
    let existing: Option<(String, i64)> = db
        .prepare_cached("SELECT relative_path,size FROM assets WHERE id=?1")
        .map_err(map_sql_err)?
        .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .map_err(map_sql_err)?;
    let had_existing = existing.is_some();
    let relative = match &existing {
        Some((rel, stored_size)) if *stored_size >= 0 => {
            match asset_files::resolve(root, id, rel, *stored_size as u64) {
                Some(target) => {
                    if let Some(parent) = target.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    fs::rename(partial, &target).map_err(storage)?;
                    let _ = fs::remove_file(meta_path(root, id));
                    rel.clone()
                }
                None => {
                    let (rel, _) = asset_files::store(root, id, filename, partial, size)?;
                    let _ = fs::remove_file(partial);
                    let _ = fs::remove_file(meta_path(root, id));
                    rel.clone()
                }
            }
        }
        _ => {
            let (rel, _) = asset_files::store(root, id, filename, partial, size)?;
            let _ = fs::remove_file(partial);
            let _ = fs::remove_file(meta_path(root, id));
            rel
        }
    };
    if had_existing {
        db.execute(
            "UPDATE assets SET filename=?1,mime=?2,size=?3,relative_path=?4 WHERE id=?5",
            params![filename, mime, size as i64, relative, id],
        )
        .map_err(map_sql_err)?;
    } else {
        db.execute(
            "INSERT INTO assets(id,filename,mime,size,relative_path) VALUES(?1,?2,?3,?4,?5)",
            params![id, filename, mime, size as i64, relative],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

/// 读取附件分块：校验位置后返回 base64 数据；本地没有合法附件时返回 null。
pub fn read(db: &Connection, args: &Value) -> KnResult<Value> {
    let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
    let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(-1);
    if !asset_files::is_digest(id) {
        return Ok(Value::Null);
    }
    let Some(root) = root_of(db) else {
        return Ok(Value::Null);
    };
    let row: Option<(String, String, i64, String)> = db
        .prepare_cached(
            "SELECT relative_path,mime,size,filename FROM assets WHERE id=?1 AND size>=0",
        )
        .map_err(map_sql_err)?
        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()
        .map_err(map_sql_err)?;
    let Some((relative, mime, size, filename)) = row else {
        return Ok(Value::Null);
    };
    let Some(path) = asset_files::resolve(&root, id, &relative, size as u64) else {
        return Ok(Value::Null);
    };
    let plan = plan_content_asset_read(&json!({"id": id, "offset": offset, "size": size}))?;
    if plan.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(KnError::InvalidInput("附件读取位置无效。".to_owned()));
    }
    let offset = offset as u64;
    let length = CHUNK_SIZE.min((size as u64 - offset) as usize);
    let mut buffer = vec![0u8; length];
    let mut file = File::open(&path).map_err(storage)?;
    file.seek(SeekFrom::Start(offset)).map_err(storage)?;
    let mut filled = 0;
    while filled < length {
        let read = file.read(&mut buffer[filled..]).map_err(storage)?;
        if read == 0 {
            return Ok(Value::Null);
        }
        filled += read;
    }
    Ok(json!({
        "filename": filename,
        "mime": mime,
        "size": size,
        "offset": offset,
        "data": base64_encode(&buffer),
    }))
}

/// 断点续传：清理失效分片、校验并落盘已完成分片，或返回可续传位置。
pub fn resume(db: &Connection, args: &Value) -> KnResult<Value> {
    let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
    if !asset_files::is_digest(id) {
        return Ok(Value::Null);
    }
    let Some(root) = root_of(db) else {
        return Ok(Value::Null);
    };
    let meta = read_meta(&root, id);
    let partial = partial_path(&root, id);
    let file_size = match partial_state(&root, id) {
        Ok(size) => size,
        Err(_) => {
            clear_partial(&root, id);
            return Ok(Value::Null);
        }
    };
    let file = file_size.map(|size| json!({"isFile": true, "size": size}));
    let plan = plan_content_asset_resume(&json!({
        "id": id, "now": now_ms(), "meta": meta, "file": file,
    }))?;
    match plan.get("action").and_then(Value::as_str) {
        Some("clear") => {
            clear_partial(&root, id);
            Ok(Value::Null)
        }
        Some("hash") => {
            let finished = (|| -> KnResult<bool> {
                let digest = hash_file(&partial)?;
                let verified = plan_content_asset_verify(&json!({"id": id, "digest": digest}))?
                    .get("ok")
                    .and_then(Value::as_bool)
                    == Some(true);
                if verified {
                    if let Some(meta) = &meta {
                        finalize(db, &root, id, meta, &partial)?;
                        return Ok(true);
                    }
                }
                Ok(false)
            })()
            .unwrap_or(false);
            if !finished {
                clear_partial(&root, id);
            }
            Ok(Value::Null)
        }
        Some("resume") => Ok(json!({
            "offset": plan.get("offset").cloned().unwrap_or(json!(0)),
            "size": plan.get("size").cloned().unwrap_or(json!(0)),
        })),
        _ => Ok(Value::Null),
    }
}

/// 接收一个附件分片：按共享计划校验、追加、写续传信息，完成时校验 SHA-256 并落盘。
pub fn receive(db: &Connection, args: &Value) -> KnResult<Value> {
    let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
    let chunk = args
        .get("chunk")
        .cloned()
        .ok_or_else(|| KnError::InvalidInput("收到无效的附件分片。".to_owned()))?;
    let Some(root) = root_of(db) else {
        return Err(KnError::Storage("资料库路径无效".to_owned()));
    };
    let valid_id = asset_files::is_digest(id);
    let meta = if valid_id { read_meta(&root, id) } else { None };
    let partial_bytes = if valid_id {
        partial_state(&root, id)?
    } else {
        // 非法 id 不碰任何路径；交给共享计划按 invalidChunk 拒绝。
        None
    };
    let plan = plan_content_asset_receive(&json!({
        "id": id, "chunk": chunk, "transfer": Value::Null, "meta": meta, "partialExists": partial_bytes.is_some(),
    }))?;
    if plan.get("ok").and_then(Value::as_bool) != Some(true) {
        let reason = plan.get("reason").and_then(Value::as_str).unwrap_or("");
        if reason == "changed" {
            if plan.get("clear").and_then(Value::as_bool) == Some(true) {
                clear_partial(&root, id);
            }
            return Err(KnError::InvalidInput(
                "附件分片位置或信息发生变化。".to_owned(),
            ));
        }
        return Err(KnError::InvalidInput(
            if reason == "badLength" {
                "附件分片长度或编码不符。"
            } else {
                "收到无效的附件分片。"
            }
            .to_owned(),
        ));
    }
    let data = chunk
        .get("data")
        .and_then(Value::as_str)
        .and_then(base64_decode)
        .ok_or_else(|| KnError::InvalidInput("收到无效的附件分片。".to_owned()))?;
    let action = plan
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("start");
    let offset = chunk
        .get("offset")
        .and_then(Value::as_i64)
        .filter(|n| *n >= 0)
        .map(|n| n as u64);
    // 续传前必须以磁盘实际长度为准；元信息可能滞后或与实际文件不一致。
    let resume_ok = action != "start"
        && partial_bytes == offset
        && meta.as_ref().is_some_and(|m| {
            m.get("offset").and_then(Value::as_i64) == chunk.get("offset").and_then(Value::as_i64)
        });
    if action != "start" && !resume_ok {
        clear_partial(&root, id);
        return Err(KnError::InvalidInput(
            "附件分片位置或信息发生变化。".to_owned(),
        ));
    }
    let partial = partial_path(&root, id);
    let mut file = open_partial(&root, id, action)?;
    file.write_all(&data).map_err(storage)?;
    drop(file);
    let next_offset = plan.get("nextOffset").cloned().unwrap_or(json!(0));
    let done = plan.get("done").and_then(Value::as_bool) == Some(true);
    let mut next_meta = json!({
        "filename": chunk.get("filename").cloned().unwrap_or(json!("")),
        "mime": chunk.get("mime").cloned().unwrap_or(json!("")),
        "size": chunk.get("size").cloned().unwrap_or(json!(0)),
        "offset": next_offset,
        "updatedAt": now_ms(),
    });
    write_meta(&root, id, &next_meta)?;
    if !done {
        return Ok(json!({"nextOffset": next_offset, "done": false}));
    }
    let digest = hash_file(&partial)?;
    let verified = plan_content_asset_verify(&json!({"id": id, "digest": digest}))?
        .get("ok")
        .and_then(Value::as_bool)
        == Some(true);
    if !verified {
        clear_partial(&root, id);
        return Err(KnError::InvalidInput("附件 SHA-256 校验失败。".to_owned()));
    }
    if let Some(obj) = next_meta.as_object_mut() {
        obj.remove("offset");
        obj.remove("updatedAt");
    }
    finalize(db, &root, id, &next_meta, &partial)?;
    Ok(json!({"nextOffset": next_offset, "done": true}))
}

/// 中止传输：续传信息已随分片落盘，这里保持可续传状态并返回确认。
pub fn abort(_args: &Value) -> KnResult<Value> {
    Ok(json!({"ok": true}))
}

#[cfg(test)]
#[path = "mobile_content_asset_store_tests.rs"]
mod tests;
