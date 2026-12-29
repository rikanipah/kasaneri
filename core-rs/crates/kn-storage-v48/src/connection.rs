//! Schema 48 多库连接、零字节错配预检、主/历史配对守卫、归档修订触发器与全新 v48 初始化。
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use kn_kernel::{KnError, KnResult, LIBRARY_SCHEMA_VERSION};
use rusqlite::{backup::Backup, params, Connection, OpenFlags};
use uuid::Uuid;

#[path = "backup_pair.rs"]
mod backup_pair;

const SCHEMA_MAIN_SQL: &str = include_str!("sql/schema_v48_main.sql");
const SCHEMA_HIST_SQL: &str = include_str!("sql/schema_v48_hist.sql");
const SCHEMA_FTS_SQL: &str = include_str!("sql/schema_v48_fts.sql");

const MISMATCH_MSG: &str = "资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。";

pub fn map_sql_err(err: rusqlite::Error) -> KnError {
    KnError::Storage(err.to_string())
}

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_iso_utc(ms: i64) -> String {
    let clamped = ms.max(0);
    let secs = clamped / 1000;
    let millis = clamped % 1000;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    // Howard Hinnant's civil_from_days algorithm (days since 1970-01-01)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn has_contents(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false)
}

pub struct LibraryConn {
    pub data_dir: PathBuf,
    pub conn: Connection,
}

impl LibraryConn {
    pub fn open(data_dir: &Path, init_if_empty: bool) -> KnResult<Self> {
        fs::create_dir_all(data_dir).map_err(|e| KnError::Storage(e.to_string()))?;
        let library = data_dir.join("library.sqlite");
        let history = data_dir.join("history.sqlite");
        let fts = data_dir.join("fts.sqlite");

        if !has_contents(&library) && has_contents(&history) && !has_contents(&library) {
            return Err(KnError::IntegrityViolation(
                "资料库完整性校验失败。".to_string(),
            ));
        }

        // 带未合并 -wal 的错配样本若直接以读写方式打开再关闭，SQLite 会在 close 时触发 checkpoint 改写原件。
        let lib_wal = PathBuf::from(format!("{}-wal", library.display()));
        let hist_wal = PathBuf::from(format!("{}-wal", history.display()));
        if has_contents(&library)
            && has_contents(&history)
            && (has_contents(&lib_wal) || has_contents(&hist_wal))
            && inconsistent_history(data_dir)?
        {
            std::thread::sleep(Duration::from_millis(20));
            if inconsistent_history(data_dir)? {
                return Err(KnError::IntegrityViolation(MISMATCH_MSG.to_string()));
            }
        }

        let is_fresh = !has_contents(&library);
        let conn = Connection::open_with_flags(
            &library,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(map_sql_err)?;
        conn.busy_timeout(Duration::from_millis(10_000))
            .map_err(map_sql_err)?;

        // 必须先完成版本与主/历史配对校验，再执行会改写非 WAL 文件头的 PRAGMA journal_mode=WAL。
        if !history.exists() {
            let initial_ver = read_user_version(&conn)?;
            if initial_ver > LIBRARY_SCHEMA_VERSION {
                return Err(KnError::UnsupportedSchema(
                    "这个资料库来自更新版本，请先更新程序。".to_string(),
                ));
            }
            if initial_ver >= 45 {
                return Err(KnError::IntegrityViolation(
                    "快照缺少历史日志库文件。".to_string(),
                ));
            }
        }

        conn.execute(
            "ATTACH DATABASE ?1 AS hist",
            params![history.to_string_lossy().as_ref()],
        )
        .map_err(map_sql_err)?;

        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
        let version = match read_user_version(&conn) {
            Ok(v) => v,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e);
            }
        };
        if version > LIBRARY_SCHEMA_VERSION {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(KnError::UnsupportedSchema(
                "这个资料库来自更新版本，请先更新程序。".to_string(),
            ));
        }
        if version >= 45 {
            if let Err(e) = assert_history_pair(&conn) {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e);
            }
        }
        conn.execute_batch("COMMIT").map_err(map_sql_err)?;

        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON;
             PRAGMA cache_size=-131072;
             PRAGMA temp_store=MEMORY;
             PRAGMA hist.journal_mode=WAL;
             PRAGMA hist.synchronous=NORMAL;
             PRAGMA hist.cache_size=-32768;",
        )
        .map_err(map_sql_err)?;

        conn.execute(
            "ATTACH DATABASE ?1 AS fts",
            params![fts.to_string_lossy().as_ref()],
        )
        .map_err(map_sql_err)?;
        conn.execute_batch(
            "PRAGMA fts.journal_mode=WAL;
             PRAGMA fts.synchronous=NORMAL;
             PRAGMA fts.cache_size=-32768;",
        )
        .map_err(map_sql_err)?;

        if init_if_empty && (is_fresh || version == 0) {
            bootstrap_fresh_v48(&conn)?;
        } else if version == LIBRARY_SCHEMA_VERSION {
            ensure_fts_table(&conn)?;
            install_history_pair(&conn)?;
            install_asset_totals(&conn)?;
        }

        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            conn,
        })
    }

    pub fn schema_version(&self) -> KnResult<i32> {
        read_user_version(&self.conn)
    }

    pub fn sqlite_version() -> String {
        rusqlite::version().to_string()
    }

    pub fn has_ascending_priority_layout(&self) -> KnResult<bool> {
        let sql: Option<String> = self
            .conn
            .query_row(
                "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='nodes'",
                [],
                |r| r.get(0),
            )
            .ok();
        Ok(sql.is_some_and(|s| s.contains("CONSTRAINT nodes_priority_v48")))
    }

    pub fn backup_main_to(&self, dest_path: &Path) -> KnResult<()> {
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).map_err(|e| KnError::Storage(e.to_string()))?;
        }
        let mut dst = Connection::open(dest_path).map_err(map_sql_err)?;
        let backup = Backup::new(&self.conn, &mut dst).map_err(map_sql_err)?;
        backup
            .run_to_completion(256, Duration::from_millis(5), None)
            .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn backup_history_to(&self, dest_path: &Path) -> KnResult<()> {
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).map_err(|e| KnError::Storage(e.to_string()))?;
        }
        if dest_path.exists() {
            fs::remove_file(dest_path).map_err(|e| KnError::Storage(e.to_string()))?;
        }
        self.conn
            .execute(
                "VACUUM hist INTO ?1",
                params![dest_path.to_string_lossy().as_ref()],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }
}

pub fn read_user_version(conn: &Connection) -> KnResult<i32> {
    conn.query_row("PRAGMA main.user_version", [], |r| r.get::<_, i32>(0))
        .map_err(map_sql_err)
}

pub fn assert_history_pair(conn: &Connection) -> KnResult<bool> {
    let has_main: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='library_generation')",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    let has_hist: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hist.sqlite_schema WHERE type='table' AND name='history_generation')",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !has_main && !has_hist {
        return Ok(false);
    }
    if has_main && has_hist {
        let matched: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM main.library_generation m JOIN hist.history_generation h \
                 ON m.token=h.token WHERE m.id=1 AND h.id=1 AND length(m.token)=16)",
                [],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if matched {
            return Ok(true);
        }
    }
    Err(KnError::IntegrityViolation(MISMATCH_MSG.to_string()))
}

pub fn inconsistent_history(data_dir: &Path) -> KnResult<bool> {
    let file = data_dir.join("library.sqlite");
    let history = data_dir.join("history.sqlite");
    if !file.exists() {
        return Ok(false);
    }
    let conn = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(map_sql_err)?;
    conn.busy_timeout(Duration::from_millis(5_000))
        .map_err(map_sql_err)?;
    let ver = read_user_version(&conn)?;
    if ver < 45 {
        return Ok(false);
    }
    if !history.exists() {
        return Ok(true);
    }
    conn.execute(
        "ATTACH DATABASE ?1 AS hist",
        params![history.to_string_lossy().as_ref()],
    )
    .map_err(map_sql_err)?;
    conn.execute_batch("PRAGMA query_only=ON; BEGIN")
        .map_err(map_sql_err)?;
    let res = match assert_history_pair(&conn) {
        Ok(_) => Ok(false),
        Err(KnError::IntegrityViolation(msg)) if msg == MISMATCH_MSG => Ok(true),
        Err(other) => Err(other),
    };
    let _ = conn.execute_batch("ROLLBACK");
    res
}

pub fn install_history_pair(conn: &Connection) -> KnResult<()> {
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let result = (|| -> KnResult<()> {
        if !assert_history_pair(conn)? {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS main.library_generation(id INTEGER PRIMARY KEY CHECK(id=1),token BLOB NOT NULL);
                 CREATE TABLE IF NOT EXISTS hist.history_generation(id INTEGER PRIMARY KEY CHECK(id=1),token BLOB NOT NULL);
                 INSERT OR REPLACE INTO main.library_generation VALUES(1,randomblob(16));
                 INSERT OR REPLACE INTO hist.history_generation SELECT * FROM main.library_generation;",
            )
            .map_err(map_sql_err)?;
        }
        for table in [
            "review_log",
            "reading_log",
            "study_operations",
            "anki_review_log",
        ] {
            for op in ["INSERT", "UPDATE", "DELETE"] {
                let sql = format!(
                    "CREATE TEMP TRIGGER IF NOT EXISTS pair_{table}_{op} AFTER {op} ON hist.{table}
                     BEGIN
                       UPDATE history_generation SET token=randomblob(16) WHERE id=1;
                       UPDATE library_generation SET token=(SELECT token FROM history_generation WHERE id=1) WHERE id=1;
                     END"
                );
                conn.execute_batch(&sql).map_err(map_sql_err)?;
            }
        }
        install_archive_revision(conn)?;
        Ok(())
    })();
    if own_tx {
        match &result {
            Ok(()) => conn.execute_batch("COMMIT").map_err(map_sql_err)?,
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    result
}

pub fn install_archive_revision(conn: &Connection) -> KnResult<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS main.archive_revision(
           id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, changed INTEGER NOT NULL);
         INSERT OR IGNORE INTO main.archive_revision VALUES(1,'',0);",
    )
    .map_err(map_sql_err)?;
    let tables = [
        "nodes",
        "node_assets",
        "node_tags",
        "system_cards",
        "system_folders",
        "review_decks",
        "deck_settings",
        "card_relations",
        "review_cards",
        "reading_state",
        "card_dependency_overrides",
        "trash",
        "settings",
        "library_generation",
    ];
    for table in tables {
        for op in ["INSERT", "UPDATE", "DELETE"] {
            let filter = if table == "settings" {
                if op == "DELETE" {
                    "WHEN OLD.key='studySettings'"
                } else {
                    "WHEN NEW.key='studySettings'"
                }
            } else {
                ""
            };
            let sql = format!(
                "CREATE TEMP TRIGGER IF NOT EXISTS archive_{table}_{op} AFTER {op} ON main.{table} {filter}
                 BEGIN UPDATE archive_revision SET revision=hex(randomblob(16)),changed=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=1; END"
            );
            conn.execute_batch(&sql).map_err(map_sql_err)?;
        }
    }
    Ok(())
}

fn install_asset_totals(conn: &Connection) -> KnResult<()> {
    conn.execute_batch(
        "INSERT OR IGNORE INTO main.asset_totals(id,total_count,total_bytes,ref_count,ref_bytes)
         SELECT 1,count(*),coalesce(sum(size),0),
           (SELECT count(*) FROM assets a WHERE EXISTS(
              SELECT 1 FROM asset_ref_counts r WHERE r.asset_id=a.id AND r.ref_count>0)),
           (SELECT coalesce(sum(a.size),0) FROM assets a WHERE EXISTS(
              SELECT 1 FROM asset_ref_counts r WHERE r.asset_id=a.id AND r.ref_count>0))
         FROM assets;",
    )
    .map_err(map_sql_err)
}

fn ensure_fts_table(conn: &Connection) -> KnResult<()> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM fts.sqlite_master WHERE type='table' AND name='nodes_substrings')",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !exists {
        conn.execute_batch(SCHEMA_FTS_SQL).map_err(map_sql_err)?;
        conn.execute_batch(
            "DELETE FROM fts_unindexed;
             INSERT OR IGNORE INTO fts_unindexed(node_id) SELECT id FROM nodes;",
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

fn bootstrap_fresh_v48(conn: &Connection) -> KnResult<()> {
    let now = now_millis();
    let sync_op_index_id = Uuid::new_v4().to_string();
    conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    let result = (|| -> KnResult<()> {
        conn.execute_batch(SCHEMA_MAIN_SQL).map_err(map_sql_err)?;
        conn.execute_batch(SCHEMA_HIST_SQL).map_err(map_sql_err)?;
        conn.execute_batch(SCHEMA_FTS_SQL).map_err(map_sql_err)?;
        conn.execute_batch(
            "INSERT OR IGNORE INTO main.library_generation VALUES(1,randomblob(16));
             INSERT OR REPLACE INTO hist.history_generation SELECT * FROM main.library_generation;
             INSERT OR IGNORE INTO main.archive_revision VALUES(1,'',0);
             INSERT OR IGNORE INTO review_due_day_totals(review_deck_id,folder_id,stage,day_learning,due_day,total)
               VALUES('__buried__','',0,0,-2,0);
             INSERT OR IGNORE INTO reading_due_day_totals(folder_id,due_day,total)
               VALUES('__buried__',-2,0);
             INSERT OR IGNORE INTO review_decks(id,parent_id,title,position,created_at,updated_at)
               VALUES('review-deck:default',NULL,'默认牌组',0,CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER));
             INSERT OR IGNORE INTO system_folders(id,parent_id,title,position,created_at,updated_at)
               VALUES('system-folder:default',NULL,'默认体系',0,CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER));
             INSERT OR IGNORE INTO nodes(id,parent_id,source_id,kind,title,position,created_at,updated_at)
               VALUES('folder:unfiled',NULL,NULL,'folder','默认',-999999,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));",
        )
        .map_err(map_sql_err)?;
        install_asset_totals(conn)?;

        let receipts = [
            ("ankiTrainingContextV1", "true".to_string()),
            ("convertedRelationEventsV48", "true".to_string()),
            (
                "holdUpgradeV1",
                format!(
                    r#"{{"at":{now},"counts":{{"stop":0,"review":0,"todo":0,"completed":0,"conflict":0,"missing":0,"invalid":0,"disabled":0}}}}"#
                ),
            ),
            (
                "libraryUpgradeV48",
                format!(r#"{{"at":{now},"previousRescheduleOnChange":null}}"#),
            ),
            ("syncOpIndexId", format!(r#""{sync_op_index_id}""#)),
            ("temporaryRelationRemovalsV48", "true".to_string()),
            ("todoAlgorithmV1", format!(r#"{{"at":{now},"due":{now}}}"#)),
        ];
        for (key, val) in receipts {
            conn.execute(
                "INSERT OR IGNORE INTO settings(key,value) VALUES(?1,?2)",
                params![key, val],
            )
            .map_err(map_sql_err)?;
        }
        conn.execute_batch("PRAGMA main.user_version=48;")
            .map_err(map_sql_err)?;
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT").map_err(map_sql_err)?;
            install_history_pair(conn)?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}
