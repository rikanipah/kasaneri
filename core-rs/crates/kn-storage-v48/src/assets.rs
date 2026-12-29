//! 工作库附件索引及按需读取。页面只接收类型，文件路径仅交给宿主的本地流接口。
use crate::{asset_files, connection::map_sql_err};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

fn refs(
    text: &str,
    answer: &str,
    objects: &str,
    answer_objects: &str,
) -> KnResult<BTreeSet<String>> {
    let mut ids = BTreeSet::new();
    for encoded in [objects, answer_objects] {
        if encoded == "[]" || encoded.is_empty() {
            continue;
        }
        let list: Vec<Value> = serde_json::from_str(encoded)
            .map_err(|_| KnError::InvalidInput("附件对象无法解析".into()))?;
        for item in list {
            if let Some(id) = item["embed"]["assetId"]
                .as_str()
                .filter(|id| !id.is_empty())
            {
                ids.insert(id.into());
            }
        }
    }
    for body in [text, answer] {
        for token in body.split("[[asset:").skip(1) {
            if let Some(id) = token.split(['|', ']']).next().filter(|s| !s.is_empty()) {
                ids.insert(id.into());
            }
        }
    }
    Ok(ids)
}
pub(super) fn sync(
    db: &Connection,
    node: &str,
    text: &str,
    answer: &str,
    objects: &str,
    answer_objects: &str,
) -> KnResult<()> {
    let ids = refs(text, answer, objects, answer_objects)?;
    let mut stmt = db
        .prepare_cached("SELECT asset_id FROM node_assets WHERE node_id=?1")
        .map_err(map_sql_err)?;
    let old: BTreeSet<String> = stmt
        .query_map([node], |r| r.get(0))
        .map_err(map_sql_err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sql_err)?;
    for id in old.difference(&ids) {
        db.execute(
            "DELETE FROM node_assets WHERE node_id=?1 AND asset_id=?2",
            params![node, id],
        )
        .map_err(map_sql_err)?;
    }
    for id in ids.difference(&old) {
        db.execute(
            "INSERT INTO node_assets(node_id,asset_id) VALUES(?1,?2)",
            params![node, id],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}
fn kind(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" | "image/bmp" | "image/svg+xml" => {
            Some("image")
        }
        "audio/mpeg" | "audio/mp4" | "audio/aac" | "audio/ogg" | "audio/flac" | "audio/webm"
        | "audio/wav" | "audio/x-wav" => Some("audio"),
        "video/mp4" | "video/webm" | "video/ogg" | "video/quicktime" | "video/x-matroska" => {
            Some("video")
        }
        "application/pdf" => Some("file"),
        _ => None,
    }
}
fn lookup(db: &Connection, id: &str) -> KnResult<Option<(PathBuf, String)>> {
    if !asset_files::is_digest(id) {
        return Ok(None);
    }
    let Some(root) = db.path().and_then(|v| Path::new(v).parent()) else {
        return Ok(None);
    };
    let mut stmt = db
        .prepare_cached("SELECT relative_path,mime,size FROM assets WHERE id=?1 AND size>=0")
        .map_err(map_sql_err)?;
    let row: Option<(String, String, i64)> = stmt
        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(map_sql_err)?;
    Ok(row.and_then(|(rel, mime, size)| {
        kind(&mime)?;
        Some((asset_files::resolve(root, id, &rel, size as u64)?, mime))
    }))
}
pub(super) fn stream(db: &Connection, args: &Value) -> KnResult<Value> {
    let id = args["id"].as_str().unwrap_or_default();
    Ok(match lookup(db, id)? {
        Some((file, mime)) => json!({"path":file,"mime":mime}),
        None => Value::Null,
    })
}

pub(super) fn install(db: &Connection, args: &Value) -> KnResult<Value> {
    let id = args["id"]
        .as_str()
        .filter(|id| asset_files::is_digest(id))
        .ok_or_else(|| KnError::InvalidInput("附件标记无效".into()))?;
    let mime = args["mime"]
        .as_str()
        .filter(|mime| kind(mime).is_some())
        .ok_or_else(|| KnError::InvalidInput("暂不支持这个附件类型".into()))?;
    let source = Path::new(
        args["sourcePath"]
            .as_str()
            .filter(|path| !path.is_empty())
            .ok_or_else(|| KnError::InvalidInput("缺少附件来源".into()))?,
    );
    let filename = asset_files::raw_filename(args["filename"].as_str().unwrap_or_default());
    let expected_size = args["size"]
        .as_u64()
        .filter(|size| *size <= asset_files::MAX_ASSET_BYTES);
    let (actual, size) = asset_files::verify_source(source, expected_size)?;
    if actual != id {
        return Err(KnError::InvalidInput("附件内容与文件标记不一致".into()));
    }
    let root = db
        .path()
        .and_then(|path| Path::new(path).parent())
        .ok_or_else(|| KnError::Storage("资料库路径无效".into()))?;
    let existing: Option<(String, i64)> = db
        .prepare_cached("SELECT relative_path,size FROM assets WHERE id=?1")
        .map_err(map_sql_err)?
        .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .map_err(map_sql_err)?;
    if let Some((relative, stored_size)) = &existing {
        if *stored_size >= 0
            && asset_files::resolve(root, id, relative, *stored_size as u64).is_some()
        {
            return Ok(json!({"id":id,"created":false,"relativePath":relative}));
        }
    }
    let (relative, created) = asset_files::store(root, id, filename, source, size)?;
    if existing.is_some() {
        db.execute(
            "UPDATE assets SET filename=?1,mime=?2,size=?3,relative_path=?4 WHERE id=?5",
            params![filename, mime, size as i64, &relative, id],
        )
        .map_err(map_sql_err)?;
    } else {
        db.execute(
            "INSERT INTO assets(id,filename,mime,size,relative_path) VALUES(?1,?2,?3,?4,?5)",
            params![id, filename, mime, size as i64, &relative],
        )
        .map_err(map_sql_err)?;
    }
    Ok(json!({"id":id,"created":created,"relativePath":relative}))
}

pub(super) fn kinds(db: &Connection, card: &kn_kernel::CardDetail) -> KnResult<Value> {
    let mut out = json!({});
    for id in refs(
        &card.content,
        &card.answer,
        &card.content_objects,
        &card.answer_objects,
    )? {
        if asset_files::is_digest(&id) {
            let info = lookup(db, &id)?;
            out[&id] = json!(info
                .as_ref()
                .and_then(|(_, mime)| kind(mime))
                .unwrap_or("missing"));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::fs;

    fn sha(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[test]
    fn references_and_files() -> Result<(), Box<dyn std::error::Error>> {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let id = "a".repeat(64);
        let other = "b".repeat(64);
        let dir = root.join("assets/aa").join(&id);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join("图 1.png"), b"img")?;
        fs::write(
            root.join("assets/aa").join(&id).with_extension("png"),
            b"img",
        )?;
        let rel = format!("aa/{id}/图 1.png");
        assert!(asset_files::resolve(&root, &id, &rel, 3).is_some());
        assert!(asset_files::resolve(&root, &id, &format!("aa\\{id}.png"), 3).is_some());
        assert!(asset_files::resolve(&root, &id, &rel, 4).is_none());
        assert!(asset_files::resolve(&root, &id, &format!("aa/{id}/../x"), 3).is_none());
        assert!(asset_files::resolve(&root, &other, &rel, 3).is_none());
        assert!(kind("text/html").is_none());
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE node_assets(node_id TEXT,asset_id TEXT,PRIMARY KEY(node_id,asset_id))",
        )?;
        let token = format!("![[asset:{id}]]");
        let encoded = json!([{"embed":{"assetId":id}},{"embed":{"assetId":other}}]).to_string();
        sync(&db, "x", &token, &token, &encoded, "[]")?;
        let count = || {
            db.query_row("SELECT count(*) FROM node_assets", [], |r| {
                r.get::<_, i64>(0)
            })
        };
        assert_eq!(count()?, 2);
        sync(&db, "x", "", &token, "[]", "[]")?;
        assert_eq!(count()?, 1);
        sync(&db, "x", "", "", "[]", "[]")?;
        assert_eq!(count()?, 0);
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn imports_content_addressed_file_idempotently() -> Result<(), Box<dyn std::error::Error>> {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let library = root.join("library");
        let source = root.join("source.png");
        let bytes = b"shared asset bytes";
        let id = sha(bytes);
        fs::create_dir_all(&root)?;
        fs::write(&source, bytes)?;
        let lib = crate::connection::LibraryConn::open(&library, true)?;
        let request = json!({
            "id":id,"mime":"image/png","filename":"选中的 图片.png",
            "size":bytes.len(),"sourcePath":source
        });
        let first = install(&lib.conn, &request)?;
        assert_eq!(first["created"], true);
        let relative = first["relativePath"].as_str().ok_or("缺少附件相对路径")?;
        assert_eq!(relative, format!("{}/{id}/选中的 图片.png", &id[..2]));
        assert_eq!(fs::read(library.join("assets").join(relative))?, bytes);
        let row: (String, String, i64, String) = lib.conn.query_row(
            "SELECT filename,mime,size,relative_path FROM assets WHERE id=?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        assert_eq!(
            row,
            (
                "选中的 图片.png".into(),
                "image/png".into(),
                bytes.len() as i64,
                relative.into()
            )
        );
        let again = install(&lib.conn, &request)?;
        assert_eq!(again["created"], false);
        lib.conn.execute("DELETE FROM asset_totals", [])?;
        drop(lib);
        let lib = crate::connection::LibraryConn::open(&library, false)?;
        let totals: (i64, i64) = lib.conn.query_row(
            "SELECT total_count,total_bytes FROM asset_totals WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(totals, (1, bytes.len() as i64));
        fs::write(&source, b"same id but changed content")?;
        assert!(install(&lib.conn, &request).is_err());
        let mut unsupported = request.clone();
        unsupported["mime"] = json!("text/html");
        assert!(install(&lib.conn, &unsupported).is_err());
        drop(lib);
        fs::remove_dir_all(root)?;
        Ok(())
    }
}

/// 旧安卓资料库迁移：把已校验的附件文件落入新库并登记 assets，重复迁移保持幂等。
pub(crate) fn import_legacy_file(
    db: &Connection,
    id: &str,
    source: &Path,
    filename: &str,
    mime: &str,
) -> KnResult<()> {
    if !asset_files::is_digest(id) || kind(mime).is_none() {
        return Err(KnError::InvalidInput("旧附件标记或类型无效".into()));
    }
    let root = db
        .path()
        .and_then(|path| Path::new(path).parent())
        .ok_or_else(|| KnError::Storage("资料库路径无效".into()))?;
    let existing: Option<(String, i64)> = db
        .prepare_cached("SELECT relative_path,size FROM assets WHERE id=?1")
        .map_err(map_sql_err)?
        .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .map_err(map_sql_err)?;
    if let Some((relative, stored_size)) = &existing {
        if *stored_size >= 0
            && asset_files::resolve(root, id, relative, *stored_size as u64).is_some()
        {
            return Ok(());
        }
    }
    let (actual, size) = asset_files::verify_source(source, None)?;
    if actual != id {
        return Err(KnError::InvalidInput("旧附件内容与文件标记不一致".into()));
    }
    let name = asset_files::raw_filename(filename);
    let (relative, _) = asset_files::store(root, id, &name, source, size)?;
    db.execute(
        "INSERT INTO assets(id,filename,mime,size,relative_path) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(id) DO UPDATE SET filename=excluded.filename,mime=excluded.mime,size=excluded.size,relative_path=excluded.relative_path",
        params![id, name, mime, size as i64, relative],
    )
    .map_err(map_sql_err)?;
    Ok(())
}
