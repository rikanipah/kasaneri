use super::*;
use std::{fs, path::PathBuf};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const AT: i64 = 1_800_000_000_123;
const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture(test: impl FnOnce(&Path, &Path) -> TestResult) -> TestResult {
    let dir = std::env::temp_dir().join(format!("kn-copy-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir)?;
    let scratch = Scratch(dir);
    let source = scratch.0.join("source.sqlite");
    let copy = scratch.0.join("library.sqlite");
    {
        let db = Connection::open(&source)?;
        db.execute_batch(
            "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
             INSERT INTO settings VALUES('studySettings','{}'),('syncSecret','private-test-marker');",
        )?;
    }
    fs::copy(&source, &copy)?;
    test(&source, &copy)
}

#[test]
fn sanitizes_only_copy_and_writes_windows_pair() -> TestResult {
    fixture(|source, copy| {
        let original = fs::read(source)?;
        {
            let db = Connection::open(copy)?;
            db.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE sync_op_peer_cursor(peer TEXT);
                 CREATE TABLE local_restore_counts(n INTEGER);
                 INSERT INTO sync_op_peer_cursor VALUES('peer');
                 INSERT INTO local_restore_counts VALUES(1);
                 CREATE TABLE assets(id TEXT PRIMARY KEY);
                 CREATE TABLE local_snapshot_assets(asset_id TEXT);
                 INSERT INTO assets VALUES('old');
                 INSERT INTO local_snapshot_assets VALUES('old');",
            )?;
            for key in [
                "syncSettings",
                "syncDeviceName",
                "settingsLocalDeviceId",
                "backupSettings",
                "localRestoreGeneration",
                "syncContentIndexId",
                "syncOpIndexId",
                "syncContentAck:peer",
                "syncContentEditChoice:node",
                "localBackupAt",
                "localBackupHistory",
            ] {
                db.execute("INSERT INTO settings VALUES(?1,'stale')", [key])?;
            }
        }
        prepare_copy(copy, AT, HASH)?;
        assert_eq!(fs::read(source)?, original);
        let marker = b"private-test-marker";
        assert!(!fs::read(copy)?.windows(marker.len()).any(|v| v == marker));
        let packed = copy.with_file_name("packed.sqlite");
        fs::copy(copy, &packed)?;
        validate_copy(&packed, HASH)?;
        let db = Connection::open(&packed)?;
        let mut stmt = db.prepare("SELECT key,value FROM settings ORDER BY key")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            vec![
                ("localBackupAt".to_string(), AT.to_string()),
                ("localBackupHistory".to_string(), format!("\"{HASH}\"")),
                ("studySettings".to_string(), "{}".to_string()),
            ]
        );
        let counts: (i64, i64, i64) = db.query_row(
            "SELECT (SELECT count(*) FROM sync_op_peer_cursor), (SELECT count(*) FROM local_restore_counts),
                    (SELECT count(*) FROM local_snapshot_assets)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(counts, (0, 0, 1));
        Ok(())
    })
}

#[test]
fn rejects_missing_or_mismatched_markers_without_writing() -> TestResult {
    fixture(|_, copy| {
        let missing = copy.with_file_name("missing.sqlite");
        assert!(prepare_copy(&missing, AT, HASH).is_err());
        assert!(validate_copy(&missing, HASH).is_err());
        assert!(!missing.exists());
        assert!(validate_copy(copy, HASH).is_err());
        assert!(prepare_copy(copy, 0, HASH).is_err());
        assert!(prepare_copy(copy, AT, "bad").is_err());
        prepare_copy(copy, AT, HASH)?;
        let bytes = fs::read(copy)?;
        assert!(validate_copy(copy, &"a".repeat(64)).is_err());
        validate_copy(copy, HASH)?;
        assert_eq!(fs::read(copy)?, bytes);
        let db = Connection::open(copy)?;
        for stamp in ["0", "-1", "001", "1.5", "8640000000000001"] {
            db.execute(
                "UPDATE settings SET value=?1 WHERE key='localBackupAt'",
                [stamp],
            )?;
            assert!(validate_copy(copy, HASH).is_err());
        }
        db.execute(
            "UPDATE settings SET value=?1 WHERE key='localBackupAt'",
            [AT.to_string()],
        )?;
        db.execute(
            "UPDATE settings SET value=?1 WHERE key='localBackupHistory'",
            [HASH],
        )?;
        assert!(validate_copy(copy, HASH).is_err());
        Ok(())
    })
}

#[test]
fn orphaned_snapshot_rolls_back_scrub() -> TestResult {
    fixture(|_, copy| {
        let db = Connection::open(copy)?;
        db.execute_batch(
            "CREATE TABLE assets(id TEXT PRIMARY KEY);
             CREATE TABLE local_snapshot_assets(asset_id TEXT);
             INSERT INTO local_snapshot_assets VALUES('missing');",
        )?;
        assert!(matches!(
            prepare_copy(copy, AT, HASH),
            Err(KnError::IntegrityViolation(_))
        ));
        let secret: String = db.query_row(
            "SELECT value FROM settings WHERE key='syncSecret'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(secret, "private-test-marker");
        assert!(validate_copy(copy, HASH).is_err());
        Ok(())
    })
}

#[test]
fn export_requires_exact_time_and_history() -> TestResult {
    fixture(|_, copy| {
        prepare_copy(copy, AT, HASH)?;
        let iso = format_iso_utc(AT);
        validate_export(copy, HASH, &iso)?;
        assert!(validate_export(copy, HASH, &format_iso_utc(AT + 1)).is_err());
        assert!(validate_export(copy, HASH, &iso.replace('Z', "+00:00")).is_err());
        assert!(validate_export(copy, &"b".repeat(64), &iso).is_err());
        Ok(())
    })
}

fn setting(db: &Connection, key: &str) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let raw: String = db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get(0)
    })?;
    Ok(serde_json::from_str(&raw)?)
}

#[test]
fn independent_disables_services_rotates_ids_and_pauses_only_once() -> TestResult {
    fixture(|_, copy| {
        prepare_copy(copy, AT, HASH)?;
        let db = Connection::open(copy)?;
        db.execute_batch(
            "CREATE TABLE local_file_snapshots(created_at INTEGER, paused_ms INTEGER);
            INSERT INTO local_file_snapshots VALUES(123,70);
            INSERT INTO settings VALUES('syncSecret','sentinel'),('syncDeviceName','old'),
            ('syncContentIndexId','old'),('syncOpIndexId','old'),('syncContentAck:peer','old');
            CREATE TABLE sync_op_peer_cursor(peer TEXT);
            INSERT INTO sync_op_peer_cursor VALUES('peer');",
        )?;
        independent(copy, AT + 900)?;
        assert_eq!(
            setting(&db, "syncSettings")?,
            serde_json::json!({"startEnabled":false,"enabled":false,"peers":[]})
        );
        assert_eq!(
            setting(&db, "backupSettings")?,
            serde_json::json!({"enabled":false,"folder":""})
        );
        let op = setting(&db, "syncOpIndexId")?;
        let content = setting(&db, "syncContentIndexId")?;
        assert_eq!(op.as_str().map(str::len), Some(16));
        assert!(Uuid::parse_str(content.as_str().unwrap_or_default()).is_ok());
        let leftovers: i64 = db.query_row("SELECT (SELECT count(*) FROM sync_op_peer_cursor) +
            (SELECT count(*) FROM settings WHERE key IN ('syncSecret','syncDeviceName','syncContentAck:peer','localBackupAt','localBackupHistory'))", [], |r| r.get(0))?;
        assert_eq!(leftovers, 0);
        independent(copy, AT + 2000)?;
        assert_ne!(op, setting(&db, "syncOpIndexId")?);
        assert_ne!(content, setting(&db, "syncContentIndexId")?);
        let row: (i64, i64) = db.query_row(
            "SELECT created_at,paused_ms FROM local_file_snapshots",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(row, (123, 970));
        Ok(())
    })
}

#[test]
fn independent_upgrades_expiry_and_rolls_back_failed_import() -> TestResult {
    fixture(|_, copy| {
        prepare_copy(copy, AT, HASH)?;
        let db = Connection::open(copy)?;
        db.execute_batch("INSERT INTO settings VALUES('syncSecret','old');
            CREATE TABLE local_file_snapshots(created_at INTEGER);
            INSERT INTO local_file_snapshots VALUES(123);
            CREATE TRIGGER fail_pause BEFORE UPDATE ON local_file_snapshots BEGIN SELECT RAISE(ABORT,'test'); END;")?;
        assert!(independent(copy, AT + 1).is_err());
        validate_copy(copy, HASH)?;
        assert_eq!(
            db.query_row(
                "SELECT value FROM settings WHERE key='syncSecret'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "old"
        );
        db.execute_batch("DROP TRIGGER fail_pause")?;
        independent(copy, AT - 1)?;
        assert_eq!(
            db.query_row("SELECT paused_ms FROM local_file_snapshots", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='idx_local_snapshot_expiry'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        Ok(())
    })
}
