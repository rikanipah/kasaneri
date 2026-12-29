//! 对照桌面 inspectSnapshotFiles / checkSnapshotFiles，只读核验已计算文件哈希的快照。
use crate::connection::map_sql_err;
use kn_kernel::{KnAssetHashEntry, KnError, KnResult};
use rusqlite::Connection;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const MAX_SAFE: u64 = (1 << 53) - 1;
type Files<'a> = HashMap<String, &'a KnAssetHashEntry>;

fn invalid() -> KnError {
    KnError::IntegrityViolation("备份附件登记、引用或内容校验失败。".into())
}

fn path_key(path: &str) -> KnResult<String> {
    if path.split(['/', '\\']).any(|part| {
        part.is_empty()
            || part.ends_with(['.', ' '])
            || part.chars().any(|c| c < ' ' || "<>:\"|?*".contains(c))
    }) {
        return Err(invalid());
    }
    Ok(path.replace('\\', "/"))
}

fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

// 文件清单的 id 可能是文件名主干，内容身份以数据库登记的 id 为准。
fn checked_hash(files: &Files<'_>, id: &str, size: u64, path: &str) -> KnResult<Option<String>> {
    if size > MAX_SAFE {
        return Err(invalid());
    }
    let Some(file) = files.get(&path_key(path)?) else {
        return Ok(None);
    };
    if file.size != size
        || !is_hash(&file.sha256)
        || (is_hash(id) && !id.eq_ignore_ascii_case(&file.sha256))
    {
        return Err(invalid());
    }
    Ok(Some(file.sha256.to_ascii_lowercase()))
}

// 仅缺少待清理文件时扫描旧正文。单次流式扫描，不为每个附件重复读取节点。
fn check_documents(db: &Connection, missing: &HashSet<String>) -> KnResult<()> {
    if missing.is_empty() {
        return Ok(());
    }
    let mut stmt = db.prepare("SELECT content,answer,content_objects,answer_objects FROM nodes
        WHERE instr(content,'[[asset:') OR instr(answer,'[[asset:') OR content_objects<>'[]' OR answer_objects<>'[]'").map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        for index in 0..2 {
            let text: String = row.get(index).map_err(map_sql_err)?;
            let mut rest = text.as_str();
            while let Some((_, token)) = rest.split_once("[[asset:") {
                let end = token.find(['|', ']']).unwrap_or(token.len());
                if missing.contains(&token[..end]) {
                    return Err(invalid());
                }
                rest = &token[end..];
            }
        }
        for index in 2..4 {
            let encoded: String = row.get(index).map_err(map_sql_err)?;
            // 与 extractNodeAssetIds 一致，历史损坏的对象数组不影响其他字段。
            if let Ok(items) = serde_json::from_str::<Vec<Value>>(&encoded) {
                if items.iter().any(|item| {
                    item["embed"]["assetId"]
                        .as_str()
                        .is_some_and(|id| missing.contains(id))
                }) {
                    return Err(invalid());
                }
            }
        }
    }
    Ok(())
}

fn safe_number(value: &Value) -> KnResult<u64> {
    let n = value.as_f64().ok_or_else(invalid)?;
    if n.fract() != 0.0 || !(0.0..=MAX_SAFE as f64).contains(&n) {
        return Err(invalid());
    }
    Ok(n as u64)
}

fn check_pending(db: &Connection, files: &Files<'_>) -> KnResult<()> {
    let mut stmt = db.prepare("SELECT s.key,s.value,EXISTS(SELECT 1 FROM node_assets WHERE asset_id=substr(s.key,length('assetCleanup:')+1))
        FROM settings s WHERE s.key GLOB 'assetCleanup:*'
        AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.id=substr(s.key,length('assetCleanup:')+1))").map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut missing = HashSet::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let key: String = row.get(0).map_err(map_sql_err)?;
        let raw: String = row.get(1).map_err(map_sql_err)?;
        let required: bool = row.get(2).map_err(map_sql_err)?;
        let job: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
        let id = job["id"].as_str().ok_or_else(invalid)?;
        let path = job["path"].as_str().ok_or_else(invalid)?;
        let size = safe_number(&job["size"])?;
        if job["retired"].as_f64() != Some(1.0)
            || !is_hash(id)
            || id.bytes().any(|b| b.is_ascii_uppercase())
            || key.strip_prefix("assetCleanup:") != Some(id)
            || !job["filename"].is_string()
            || !job["mime"].is_string()
        {
            return Err(invalid());
        }
        if checked_hash(files, id, size, path)?.is_none() {
            if required {
                return Err(invalid());
            }
            missing.insert(id.to_owned());
        }
    }
    check_documents(db, &missing)
}

/// 调用方提供同一快照的主库和已按文件字节计算的清单。返回桌面 assetsSha256。
/// 普通未登记文件保留在包中，但不参与登记摘要。此处不修改清理任务或附件登记。
pub fn verify(db: &Connection, files: &[KnAssetHashEntry]) -> KnResult<String> {
    let mut index = Files::with_capacity(files.len());
    for file in files {
        if index.insert(path_key(&file.relative_path)?, file).is_some() {
            return Err(invalid());
        }
    }
    check_pending(db, &index)?;
    let orphan: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM node_assets a
        WHERE NOT EXISTS (SELECT 1 FROM assets x WHERE x.id=a.asset_id)
        AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key='assetCleanup:'||a.asset_id))",
            [],
            |row| row.get(0),
        )
        .map_err(map_sql_err)?;
    if orphan {
        return Err(invalid());
    }
    let mut stmt = db
        .prepare("SELECT id,size,relative_path FROM assets ORDER BY id")
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut digest = Sha256::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let id: String = row.get(0).map_err(map_sql_err)?;
        let size =
            u64::try_from(row.get::<_, i64>(1).map_err(map_sql_err)?).map_err(|_| invalid())?;
        let path: String = row.get(2).map_err(map_sql_err)?;
        let hash = checked_hash(&index, &id, size, &path)?.ok_or_else(invalid)?;
        // 路径仅在查找时统一分隔符，摘要保留登记原文，无换行或外层数组。
        let bytes = serde_json::to_vec(&(id, size, path, hash))
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        digest.update(bytes);
    }
    Ok(format!("{:x}", digest.finalize()))
}

/// 使用只读暂存主库核对桌面附件总摘要；不打开源库，也不新建 WAL。
pub fn inspect_copy(main: &std::path::Path, files: &[KnAssetHashEntry]) -> KnResult<(i64, String)> {
    let db = Connection::open_with_flags(main, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(map_sql_err)?;
    db.execute_batch("PRAGMA trusted_schema=OFF")
        .map_err(map_sql_err)?;
    if crate::connection::read_user_version(&db)? != kn_kernel::LIBRARY_SCHEMA_VERSION {
        return Err(invalid());
    }
    let count = db
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE deleted_at IS NULL",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok((count, verify(&db, files)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use serde_json::json;

    type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    fn db() -> TestResult<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE assets(id TEXT PRIMARY KEY,size INTEGER,relative_path TEXT);
            CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
            CREATE TABLE node_assets(node_id TEXT,asset_id TEXT);
            CREATE TABLE nodes(content TEXT,answer TEXT,content_objects TEXT,answer_objects TEXT);",
        )?;
        Ok(db)
    }

    fn file(path: &str, bytes: &[u8]) -> KnAssetHashEntry {
        KnAssetHashEntry {
            id: "filename".into(),
            relative_path: path.into(),
            size: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
        }
    }

    fn pending(db: &Connection) -> TestResult<KnAssetHashEntry> {
        let f = file("ab/x", b"x");
        let job = json!({"id":f.sha256,"path":f.relative_path,"retired":1,"filename":"x","mime":"image/png","size":1});
        db.execute(
            "INSERT INTO settings VALUES('assetCleanup:'||?1,?2)",
            params![f.sha256, job.to_string()],
        )?;
        Ok(f)
    }

    #[test]
    fn digest_uses_db_order_original_path_and_only_registered_files() -> TestResult {
        let db = db()?;
        let a = file("图/a", b"a");
        let z = file("z", b"zz");
        db.execute("INSERT INTO assets VALUES('z',2,'z'),('a',1,'图\\a')", [])?;
        let expected = format!(
            r#"["a",1,"图\\a","{}"]["z",2,"z","{}"]"#,
            a.sha256, z.sha256
        );
        let files = [z, file("demo.bin", b"extra"), a];
        assert_eq!(
            verify(&db, &files)?,
            format!("{:x}", Sha256::digest(expected.as_bytes()))
        );
        assert!(verify(&db, &files[..2]).is_err());
        Ok(())
    }

    #[test]
    fn registered_content_id_size_and_path_are_checked() -> TestResult {
        let db = db()?;
        let f = file("x", b"x");
        db.execute(
            "INSERT INTO assets VALUES(?1,1,'x')",
            [f.sha256.to_ascii_uppercase()],
        )?;
        verify(&db, std::slice::from_ref(&f))?;
        assert!(verify(&db, &[file("x", b"y")]).is_err());
        db.execute("UPDATE assets SET size=2", [])?;
        assert!(verify(&db, std::slice::from_ref(&f)).is_err());
        db.execute("UPDATE assets SET size=1,relative_path='../x'", [])?;
        assert!(verify(&db, &[file("../x", b"x")]).is_err());
        Ok(())
    }

    #[test]
    fn pending_is_optional_until_referenced_and_never_hashed() -> TestResult {
        let db = db()?;
        let f = pending(&db)?;
        let empty = format!("{:x}", Sha256::digest(b""));
        assert_eq!(verify(&db, &[])?, empty);
        assert!(verify(&db, &[file("ab/x", b"y")]).is_err());
        db.execute("INSERT INTO node_assets VALUES('n',?1)", [&f.sha256])?;
        assert!(verify(&db, &[]).is_err());
        assert_eq!(verify(&db, std::slice::from_ref(&f))?, empty);
        db.execute("DELETE FROM settings", [])?;
        assert!(verify(&db, &[f]).is_err());
        Ok(())
    }

    #[test]
    fn legacy_text_and_objects_require_pending_files_without_index() -> TestResult {
        let db = db()?;
        let f = pending(&db)?;
        let text = format!("![[asset:{}|name]]", f.sha256);
        let objects = json!([{"embed":{"assetId":f.sha256}}]).to_string();
        for fields in [
            [text.as_str(), "", "[]", "[]"],
            ["", &text, "bad", "[]"],
            ["", "", &objects, "[]"],
            ["", "", "bad", &objects],
        ] {
            db.execute("INSERT INTO nodes VALUES(?1,?2,?3,?4)", fields)?;
            assert!(verify(&db, &[]).is_err());
            verify(&db, std::slice::from_ref(&f))?;
            db.execute("DELETE FROM nodes", [])?;
        }
        Ok(())
    }

    #[test]
    fn live_registration_takes_priority_over_stale_cleanup() -> TestResult {
        let db = db()?;
        let f = pending(&db)?;
        db.execute("UPDATE settings SET value='{}'", [])?;
        assert!(verify(&db, &[]).is_err());
        db.execute("INSERT INTO assets VALUES(?1,1,'ab/x')", [&f.sha256])?;
        verify(&db, &[f])?;
        Ok(())
    }
}
