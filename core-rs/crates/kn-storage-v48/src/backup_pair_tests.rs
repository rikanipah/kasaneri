use super::*;

type TestResult = Result<(), Box<dyn std::error::Error>>;

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture() -> Result<(Temp, LibraryConn), Box<dyn std::error::Error>> {
    let root = std::env::temp_dir().join(format!("kn-pair-{}", Uuid::new_v4()));
    fs::create_dir(&root)?;
    let temp = Temp(root);
    let lib = LibraryConn::open(&temp.0.join("source"), true)?;
    lib.conn.execute_batch(
        "BEGIN IMMEDIATE;
        INSERT INTO settings VALUES('snapshotTest','before');
        INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state)
        VALUES('event','node',1,'before','{}','{}'); COMMIT;",
    )?;
    Ok((temp, lib))
}

fn verify(main: &Path, history: &Path) -> TestResult {
    let db = Connection::open_with_flags(main, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute(
        "ATTACH DATABASE ?1 AS hist",
        [history.to_string_lossy().as_ref()],
    )?;
    assert!(assert_history_pair(&db)?);
    assert_eq!(read_user_version(&db)?, LIBRARY_SCHEMA_VERSION);
    for schema in ["main", "hist"] {
        let mode: String =
            db.query_row(&format!("PRAGMA {schema}.journal_mode"), [], |r| r.get(0))?;
        assert_eq!(mode, "delete");
    }
    let pair:(String,String) = db.query_row("SELECT s.value,l.action FROM settings s CROSS JOIN hist.reading_log l WHERE s.key='snapshotTest' AND l.event_id='event'",[],|r| Ok((r.get(0)?,r.get(1)?)))?;
    assert_eq!(pair, ("before".into(), "before".into()));
    Ok(())
}

#[test]
fn both_databases_are_standalone_and_paired() -> TestResult {
    let (temp, lib) = fixture()?;
    let main = temp.0.join("out/library.sqlite");
    let hist = temp.0.join("out/history.sqlite");
    lib.backup_pair_to(&main, &hist)?;
    assert!(lib.conn.is_autocommit());
    verify(&main, &hist)
}

#[test]
fn commit_between_copies_does_not_change_frozen_history() -> TestResult {
    let (temp, lib) = fixture()?;
    let writer = LibraryConn::open(&lib.data_dir, false)?;
    let main = temp.0.join("main.db");
    let hist = temp.0.join("history.db");
    fs::File::create_new(&main)?;
    fs::File::create_new(&hist)?;
    let tx = lib.pin_backup_pair()?;
    copy_database(&tx, "main", &main)?;
    writer.conn.execute_batch(
        "BEGIN IMMEDIATE;
        UPDATE settings SET value='after' WHERE key='snapshotTest';
        UPDATE hist.reading_log SET action='after' WHERE event_id='event'; COMMIT;",
    )?;
    copy_database(&tx, "hist", &hist)?;
    tx.rollback()?;
    let current: String = lib.conn.query_row(
        "SELECT action FROM hist.reading_log WHERE event_id='event'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(current, "after");
    verify(&main, &hist)
}

#[test]
fn existing_destinations_and_sidecars_are_untouched() -> TestResult {
    let (temp, lib) = fixture()?;
    let fresh = temp.0.join("fresh");
    let existing = temp.0.join("existing");
    fs::write(&existing, b"original")?;
    assert!(lib.backup_pair_to(&fresh, &existing).is_err());
    assert!(lib.backup_pair_to(&existing, &fresh).is_err());
    assert!(lib.backup_pair_to(&fresh, &fresh).is_err());
    assert_eq!(fs::read(&existing)?, b"original");
    let history = temp.0.join("history");
    let wal = temp.0.join("history-wal");
    fs::write(&wal, b"previous")?;
    assert!(lib.backup_pair_to(&fresh, &history).is_err());
    assert_eq!(fs::read(wal)?, b"previous");
    assert!(!fresh.try_exists()? && !history.try_exists()?);
    Ok(())
}

fn source_bytes(
    dir: &Path,
) -> std::io::Result<std::collections::BTreeMap<std::ffi::OsString, Vec<u8>>> {
    fs::read_dir(dir)?
        .map(|entry| {
            let entry = entry?;
            Ok((entry.file_name(), fs::read(entry.path())?))
        })
        .collect()
}

#[test]
fn closed_wal_source_without_fts_is_unchanged() -> TestResult {
    let (temp, lib) = fixture()?;
    drop(lib);
    let dir = temp.0.join("副本 #1 %23");
    fs::create_dir(&dir)?;
    for name in ["library.sqlite", "history.sqlite"] {
        fs::copy(temp.0.join("source").join(name), dir.join(name))?;
    }
    let before = source_bytes(&dir)?;
    let main = temp.0.join("main.db");
    let hist = temp.0.join("history.db");
    let reader = LibraryConn::open_backup_source(&dir)?;
    assert!(reader.conn.is_readonly("main")? && reader.conn.is_readonly("hist")?);
    assert!(reader.conn.execute_batch("DELETE FROM settings").is_err());
    assert!(reader
        .conn
        .execute_batch("DELETE FROM hist.reading_log")
        .is_err());
    assert!(reader
        .conn
        .prepare("SELECT * FROM fts.sqlite_schema")
        .is_err());
    reader.backup_pair_to(&main, &hist)?;
    assert_eq!(before, source_bytes(&dir)?);
    drop(reader);
    assert_eq!(before, source_bytes(&dir)?);
    verify(&main, &hist)
}

#[test]
fn wal_started_after_preflight_is_included() -> TestResult {
    let (temp, lib) = fixture()?;
    let dir = lib.data_dir.clone();
    drop(lib);
    let reader = LibraryConn::open_backup_source(&dir)?;
    let writer = LibraryConn::open(&dir, false)?;
    writer.conn.execute_batch(
        "PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE;
        UPDATE settings SET value='latest' WHERE key='snapshotTest';
        UPDATE hist.reading_log SET action='latest' WHERE event_id='event'; COMMIT;",
    )?;
    assert!(has_contents(&dir.join("library.sqlite-wal")));
    assert!(has_contents(&dir.join("history.sqlite-wal")));
    let out = temp.0.join("out");
    reader.backup_pair_to(&out.join("library.sqlite"), &out.join("history.sqlite"))?;
    let saved = LibraryConn::open_backup_source(&out)?;
    let pair:(String,String)=saved.conn.query_row("SELECT value,action FROM settings CROSS JOIN hist.reading_log WHERE key='snapshotTest' AND event_id='event'",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
    assert_eq!(pair, ("latest".into(), "latest".into()));
    Ok(())
}

#[test]
fn backup_reader_never_repairs_missing_or_mismatched_sources() -> TestResult {
    let (temp, lib) = fixture()?;
    let dir = lib.data_dir.clone();
    let absent = temp.0.join("absent");
    assert!(LibraryConn::open_backup_source(&absent).is_err());
    assert!(!absent.exists());
    lib.conn
        .execute_batch("INSERT INTO settings VALUES('kn.android.snapshotPreview.test','1')")?;
    assert!(LibraryConn::open_backup_source(&dir).is_err());
    lib.conn.execute_batch(
        "DELETE FROM settings WHERE key='kn.android.snapshotPreview.test';
        UPDATE hist.history_generation SET token=randomblob(16) WHERE id=1;",
    )?;
    drop(lib);
    let before = source_bytes(&dir)?;
    assert!(LibraryConn::open_backup_source(&dir).is_err());
    assert_eq!(before, source_bytes(&dir)?);
    fs::remove_file(dir.join("history.sqlite"))?;
    assert!(LibraryConn::open_backup_source(&dir).is_err());
    assert!(!dir.join("history.sqlite").exists());
    Ok(())
}
