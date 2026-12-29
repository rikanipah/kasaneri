//! 安卓旧库快照的隔离预演。标记仅属于目标库，不代表 ScaleStore 已完成切换。
use crate::connection::map_sql_err;
use crate::legacy_import::migrate_legacy_snapshot_json;
use kn_kernel::{KnError, KnResult};
use rusqlite::{Connection, OpenFlags};
use std::path::Path;

const MARKER: &str = "kn.android.snapshotPreview.v2";

pub fn preview(conn: &mut Connection, path: &Path) -> KnResult<&'static str> {
    let target_dir = conn.path().and_then(|p| Path::new(p).parent().map(Path::to_path_buf));
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let done: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key=?1 AND value='1')",
            [MARKER],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if done {
        return Ok("cached");
    }
    // 新库自带默认三容器。保留任何已有业务数据，绝不在未标记的非空目标上合并。
    let occupied: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM nodes WHERE id<>'folder:unfiled' OR kind<>'folder' OR deleted_at IS NOT NULL)
         OR EXISTS(SELECT 1 FROM review_decks WHERE id<>'review-deck:default')
         OR EXISTS(SELECT 1 FROM system_folders WHERE id<>'system-folder:default')
         OR EXISTS(SELECT 1 FROM hist.review_log)
         OR EXISTS(SELECT 1 FROM hist.reading_log)
         OR EXISTS(SELECT 1 FROM assets)
         OR EXISTS(SELECT 1 FROM memory_events)
         OR EXISTS(SELECT 1 FROM settings WHERE key='studySettings')",
        [], |r| r.get(0)).map_err(map_sql_err)?;
    if occupied {
        return Ok("existing");
    }
    let source =
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(map_sql_err)?;
    let mut stmt = source
        .prepare("SELECT value FROM kv_store WHERE key='library_snapshot'")
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let Some(row) = rows.next().map_err(map_sql_err)? else {
        return Ok("missing");
    };
    let json = row
        .get_ref(0)
        .map_err(map_sql_err)?
        .as_str()
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    migrate_legacy_snapshot_json(&tx, json)?;
    apply_legacy_generation(&tx, Some(path), None)?;
    import_legacy_assets(&tx, &source, &json, path)?;
    // 保留旧库的每库同步暂停/启用偏好；其余同步配置由全局身份与新挂载库配置接管。
    let sync_config: Option<String> = source
        .query_row("SELECT value FROM kv_store WHERE key='sync_config'", [], |r| r.get(0))
        .ok();
    if let Some(raw) = sync_config {
        if let Ok(cfg) = serde_json::from_str::<serde_json::Value>(&raw) {
            for key in ["libraryPaused", "librarySyncEnabled"] {
                if let Some(flag) = cfg.get(key).filter(|v| v.is_boolean()) {
                    tx.execute(
                        "INSERT INTO settings(key,value) VALUES('syncSettings',json_set('{}',?1,json(?2)))
                         ON CONFLICT(key) DO UPDATE SET value=json_set(settings.value,?1,json(?2))",
                        rusqlite::params![format!("$.{key}"), flag.to_string()],
                    )
                    .map_err(map_sql_err)?;
                }
            }
        }
    }
    let shared_id: Option<String> = source
        .query_row("SELECT value FROM kv_store WHERE key='shared_identity'", [], |r| r.get(0))
        .ok()
        .map(|v: String| v.trim().to_string())
        .filter(|v| !v.is_empty() && v.len() <= 128 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    tx.execute("INSERT INTO settings(key,value) VALUES(?1,'1')", [MARKER])
        .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    if let (Some(shared_id), Some(dir)) = (shared_id, target_dir) {
        let identity = dir.join(".kasaneri-identity.json");
        if !identity.exists() {
            let body = serde_json::json!({"schemaVersion": 1, "sharedId": shared_id}).to_string();
            std::fs::write(identity, body).map_err(|e| KnError::Io(e.to_string()))?;
        }
    }
    Ok("imported")
}


fn legacy_restore_generation(path: &Path) -> Option<String> {
    let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let raw: String = source
        .query_row("SELECT value FROM kv_store WHERE key='desktop_restore'", [], |r| r.get(0))
        .ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let generation = value.get("generation")?.as_str()?.to_string();
    (generation.len() == 64 && generation.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .then_some(generation)
}

pub fn apply_legacy_generation(
    conn: &Connection,
    legacy_db: Option<&Path>,
    explicit: Option<&str>,
) -> KnResult<()> {
    let chosen = explicit
        .filter(|g| g.len() == 64 && g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .map(str::to_owned)
        .or_else(|| legacy_db.and_then(legacy_restore_generation));
    if let Some(generation) = chosen {
        let encoded = serde_json::to_string(&generation).map_err(|e| KnError::Serialization(e.to_string()))?;
        conn.execute(
            "INSERT INTO settings(key,value) VALUES('localRestoreGeneration',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [encoded],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

/// 迁移验收通过后移除预演标记，使目录可作为正式主库打开。
pub fn promote(conn: &Connection) -> KnResult<()> {
    conn.execute("DELETE FROM settings WHERE key LIKE 'kn.android.snapshotPreview.%'", [])
        .map_err(map_sql_err)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::LibraryConn;
    use uuid::Uuid;

    #[test]
    fn preview_retry_and_reopen() -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("kn-preview-{}", Uuid::new_v4()));
        let result = check_preview(&dir);
        std::fs::remove_dir_all(&dir)?;
        result
    }

    fn check_preview(dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
        let mut lib = LibraryConn::open(dir, true)?;
        let source_dir = dir.join("old");
        std::fs::create_dir_all(&source_dir)?;
        let path = source_dir.join("legacy.sqlite");
        assert!(preview(&mut lib.conn, &path).is_err());
        assert!(!path.exists());
        let old = Connection::open(&path)?;
        old.execute_batch(
            "CREATE TABLE kv_store(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            INSERT INTO kv_store VALUES('kn_v48_migrated_v1','1');",
        )?;
        assert_eq!(preview(&mut lib.conn, &path)?, "missing");
        old.execute("INSERT INTO kv_store VALUES('library_snapshot','{}')", [])?;
        assert!(preview(&mut lib.conn, &path).is_err());
        // 延迟外键在提交时才失败，主库、历史库和标记都必须回滚。
        let invalid = r#"{"decks":[{"id":"d","parentId":"absent"}],"cards":[{"id":"a"}],
            "logs":[{"eventId":"e","nodeId":"a","rating":3,"reviewedAt":11}]}"#;
        old.execute(
            "UPDATE kv_store SET value=? WHERE key='library_snapshot'",
            [invalid],
        )?;
        assert!(preview(&mut lib.conn, &path).is_err());
        assert!(lib.conn.is_autocommit());
        let count: i64 = lib.conn.query_row(
            "SELECT (SELECT count(*) FROM nodes WHERE id='a') +
            (SELECT count(*) FROM hist.review_log) + (SELECT count(*) FROM settings WHERE key=?)",
            [MARKER],
            |r| r.get(0),
        )?;
        assert_eq!(count, 0);
        for bad in [
            r#"{"cards":[{"id":"a"},{"id":"a"}]}"#,
            r#"{"cards":[{"id":"a"}],"relations":[{"parentId":"a","childId":"missing"}]}"#,
            r#"{"cards":[{"id":"a"},{"id":"b","kind":"cloze"}],"prerequisites":[{"prerequisiteId":"a","dependentId":"b"}]}"#,
            r#"{"cards":[{"id":"folder:unfiled"}]}"#,
        ] {
            old.execute(
                "UPDATE kv_store SET value=? WHERE key='library_snapshot'",
                [bad],
            )?;
            assert!(preview(&mut lib.conn, &path).is_err());
            assert!(lib.conn.is_autocommit());
        }
        let bytes = b"\x89PNG\r\n\x1a\nlegacy-asset";
        let digest = {
            use sha2::{Digest, Sha256};
            Sha256::digest(bytes)
        };
        let asset_id = digest.iter().map(|b| format!("{b:02x}")).collect::<String>();
        std::fs::create_dir_all(source_dir.join("attachments"))?;
        std::fs::write(source_dir.join("attachments").join(&asset_id), bytes)?;
        let valid = r#"{"cards":[{"id":"a","title":"原文","content":"见 ![[asset:ASSET_ID]]","updatedAt":1700000000123,"readingLastAt":55,"readingPosition":7},
            {"id":"c","kind":"cloze"},{"id":"b","kind":"cloze","state":{"state":2}}],
            "relations":[{"parentId":"a","childId":"b","kind":"related","relatedRole":"parent"}],
            "prerequisites":[{"prerequisiteId":"c","dependentId":"b","mode":"require"}],
            "logs":[{"eventId":"e","nodeId":"b","rating":3,"reviewedAt":11,"undoneAt":12}]}"#.replace("ASSET_ID", &asset_id);
        old.execute(
            "UPDATE kv_store SET value=? WHERE key='library_snapshot'",
            [&valid],
        )?;
        old.execute(
            "INSERT INTO kv_store VALUES('sync_config',?1),('shared_identity',?2),('desktop_restore',?3)",
            rusqlite::params![
                r#"{"libraryPaused":true,"librarySyncEnabled":false}"#,
                "00000000-0000-4000-8000-000000000001",
                r#"{"generation":"11f28cf032f702efe6ea707728f9f92f17b4a626a31267bb268ed216ece533b0"}"#
            ],
        )?;
        let before = std::fs::read(&path)?;
        assert_eq!(preview(&mut lib.conn, &path)?, "imported");
        assert!(dir.join(".kasaneri-identity.json").is_file());
        let identity = std::fs::read_to_string(dir.join(".kasaneri-identity.json"))?;
        assert!(identity.contains("00000000-0000-4000-8000-000000000001"));
        let restore_generation: String = lib.conn.query_row(
            "SELECT value FROM settings WHERE key='localRestoreGeneration'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(restore_generation, r#""11f28cf032f702efe6ea707728f9f92f17b4a626a31267bb268ed216ece533b0""#);
        let paused: bool = lib.conn.query_row(
            "SELECT json_extract(value,'$.libraryPaused') FROM settings WHERE key='syncSettings'",
            [],
            |r| r.get(0),
        )?;
        assert!(paused);
        let relative: String = lib.conn.query_row(
            "SELECT relative_path FROM assets WHERE id=?1",
            [&asset_id],
            |r| r.get(0),
        )?;
        assert!(dir.join("assets").join(&relative).is_file());
        assert_eq!(before, std::fs::read(&path)?);
        drop(lib);
        let mut lib = LibraryConn::open(dir, false)?;
        assert_eq!(preview(&mut lib.conn, &path)?, "cached");
        let matches: bool = lib.conn.query_row(
            "SELECT EXISTS(
            SELECT 1 FROM nodes n JOIN reading_state r ON r.node_id=n.id
            JOIN card_relations c ON c.parent_id=n.id JOIN card_dependency_overrides p
            ON p.prerequisite_id='c' AND p.dependent_id=c.child_id
            JOIN hist.review_log l ON l.node_id=c.child_id
            WHERE n.id='a' AND n.title='原文' AND n.updated_at='2023-11-14T22:13:20.123Z'
            AND r.last_read_at=55 AND r.reading_position=7 AND c.related_role='parent'
            AND p.mode='require' AND l.undone_at=12)",
            [],
            |r| r.get(0),
        )?;
        assert!(matches);
        lib.conn
            .execute("DELETE FROM settings WHERE key=?", [MARKER])?;
        assert_eq!(preview(&mut lib.conn, &path)?, "existing");
        Ok(())
    }
}

fn legacy_mime(path: &Path) -> Option<&'static str> {
    let mut head = [0u8; 16];
    let n = std::fs::File::open(path).ok().and_then(|mut f| {
        use std::io::Read;
        f.read(&mut head).ok()
    }).unwrap_or(0);
    let b = &head[..n];
    let xml = std::fs::File::open(path).ok().and_then(|mut f| {
        use std::io::Read;
        let mut buf = [0u8; 512];
        let len = f.read(&mut buf).ok()?;
        Some(String::from_utf8_lossy(&buf[..len]).to_ascii_lowercase())
    }).unwrap_or_default();
    if xml.contains("<svg") { return Some("image/svg+xml"); }
    if b.starts_with(b"\x89PNG\r\n\x1a\n") { return Some("image/png"); }
    if b.starts_with(b"\xff\xd8\xff") { return Some("image/jpeg"); }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") { return Some("image/gif"); }
    if b.starts_with(b"%PDF-") { return Some("application/pdf"); }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" { return Some("image/webp"); }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE" { return Some("audio/wav"); }
    if b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 0xff && (b[1] & 0xe0) == 0xe0) { return Some("audio/mpeg"); }
    if b.starts_with(b"OggS") { return Some("audio/ogg"); }
    if b.starts_with(b"fLaC") { return Some("audio/flac"); }
    if b.len() >= 12 && &b[4..8] == b"ftyp" { return Some("video/mp4"); }
    if b.starts_with(b"\x1a\x45\xdf\xa3") { return Some("video/webm"); }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif",
        "webp" => "image/webp", "svg" => "image/svg+xml", "pdf" => "application/pdf",
        "mp3" => "audio/mpeg", "m4a" => "audio/mp4", "wav" => "audio/wav",
        "ogg" => "audio/ogg", "flac" => "audio/flac", "mp4" => "video/mp4",
        "webm" => "video/webm", "avif" => "image/avif", _ => return None,
    })
}

fn import_legacy_assets(
    conn: &rusqlite::Connection,
    source: &rusqlite::Connection,
    snapshot: &str,
    old_db: &Path,
) -> KnResult<()> {
    let root = serde_json::from_str::<serde_json::Value>(snapshot)
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    let mut ids = std::collections::BTreeSet::new();
    for card in root.get("cards").and_then(serde_json::Value::as_array).into_iter().flatten() {
        for key in ["content", "answer"] {
            let text = card.get(key).and_then(serde_json::Value::as_str).unwrap_or("");
            for token in text.split("[[asset:").skip(1) {
                if let Some(id) = token.split(['|', ']']).next().filter(|v| v.len() == 64) {
                    ids.insert(id.to_string());
                }
            }
        }
    }
    if ids.is_empty() {
        return Ok(());
    }
    let parent = old_db.parent().unwrap_or(Path::new("."));
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    let mut cur = Some(parent);
    for _ in 0..5 {
        if let Some(p) = cur {
            dirs.push(p.join("attachments"));
            dirs.push(p.join("originals"));
            dirs.push(p.join("no_backup/attachments"));
            dirs.push(p.join("no_backup/originals"));
            dirs.push(p.join("files/attachments"));
            dirs.push(p.join("files/originals"));
            cur = p.parent();
        }
    }
    let _ = source;
    for id in ids {
        let file = dirs.iter().find_map(|dir| {
            let flat = dir.join(&id);
            if flat.is_file() { return Some(flat); }
            let sharded = dir.join(&id[..2]).join(&id);
            if sharded.is_file() { return Some(sharded); }
            None
        });
        let Some(file) = file else {
            return Err(KnError::InvalidInput(format!("旧资料库缺少附件文件：{id}")));
        };
        let mime = legacy_mime(&file).ok_or_else(|| KnError::InvalidInput(format!("旧附件类型无法识别：{id}")))?;
        let name = file.file_name().and_then(|v| v.to_str()).unwrap_or(&id);
        crate::assets::import_legacy_file(conn, &id, &file, name, mime)?;
    }
    Ok(())
}
