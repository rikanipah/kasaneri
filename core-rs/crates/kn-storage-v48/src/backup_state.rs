//! Windows 整库灾备的暂存主库处理，配对格式见 src/data/backup-state.ts。
use crate::connection::{format_iso_utc, map_sql_err};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use std::path::Path;
use uuid::Uuid;

fn mismatch() -> KnError {
    KnError::IntegrityViolation("备份中的资料库和学习历史不匹配。".into())
}

fn check_pair(at: i64, hash: &str) -> KnResult<()> {
    // Windows 从 ISO 日期取回正整数毫秒，历史库摘要为小写十六进制。
    if !(1..=8_640_000_000_000_000).contains(&at)
        || hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(mismatch());
    }
    Ok(())
}

fn has_table(db: &Connection, name: &str) -> KnResult<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn clear_machine_state(tx: &Connection) -> KnResult<()> {
    tx.execute_batch(
        "DELETE FROM settings WHERE key IN (
          'syncSettings','syncSecret','syncDeviceName','settingsLocalDeviceId','backupSettings',
          'localRestoreGeneration','syncContentIndexId','syncOpIndexId'
        ) OR key GLOB 'syncContentAck:*' OR key GLOB 'syncContentEditChoice:*';",
    )
    .map_err(map_sql_err)?;
    if has_table(tx, "sync_op_peer_cursor")? {
        tx.execute("DELETE FROM sync_op_peer_cursor", [])
            .map_err(map_sql_err)?;
    }
    if has_table(tx, "local_restore_counts")? {
        tx.execute("DELETE FROM local_restore_counts", [])
            .map_err(map_sql_err)?;
    }
    Ok(())
}

/// 仅传入独占的暂存主库副本。调用成功后再计算 librarySha256，失败时丢弃暂存目录。
pub fn prepare_copy(main: &Path, at: i64, history_sha256: &str) -> KnResult<()> {
    check_pair(at, history_sha256)?;
    let mut db = Connection::open_with_flags(main, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(map_sql_err)?;
    // ZIP 只收入主文件，不能让配对标记或脱敏结果滞留在 WAL 中。
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON;",
    )
    .map_err(map_sql_err)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    clear_machine_state(&tx)?;
    if has_table(&tx, "local_snapshot_assets")? {
        let orphan: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM local_snapshot_assets s
             WHERE NOT EXISTS(SELECT 1 FROM assets a WHERE a.id=s.asset_id))",
                [],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if orphan {
            return Err(KnError::IntegrityViolation("本机快照缺少附件记录。".into()));
        }
    }
    tx.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES
         ('localBackupAt',?1),('localBackupHistory',?2)",
        params![
            at.to_string(),
            serde_json::json!(history_sha256).to_string()
        ],
    )
    .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    db.execute_batch("VACUUM").map_err(map_sql_err)
}

/// 只读核对主库标记与实际历史库摘要。有导出清单时使用 validate_export。
pub fn validate_copy(main: &Path, history_sha256: &str) -> KnResult<()> {
    validated_time(main, history_sha256).map(|_| ())
}

/// 同一次只读查询核对历史库摘要与清单中的 UTC 毫秒时间。
pub fn validate_export(main: &Path, history_sha256: &str, exported_at: &str) -> KnResult<()> {
    if format_iso_utc(validated_time(main, history_sha256)?) != exported_at {
        return Err(mismatch());
    }
    Ok(())
}

fn validated_time(main: &Path, history_sha256: &str) -> KnResult<i64> {
    let db =
        Connection::open_with_flags(main, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(map_sql_err)?;
    db.execute_batch("PRAGMA trusted_schema=OFF")
        .map_err(map_sql_err)?;
    let (at, stored) = markers(&db)?.ok_or_else(mismatch)?;
    if stored != history_sha256 {
        return Err(mismatch());
    }
    Ok(at)
}

fn markers(db: &Connection) -> KnResult<Option<(i64, String)>> {
    let (stamp, stored): (Option<String>, Option<String>) = db
        .query_row(
            "SELECT (SELECT value FROM settings WHERE key='localBackupAt'),
                (SELECT value FROM settings WHERE key='localBackupHistory')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(map_sql_err)?;
    let (stamp, stored) = match (stamp, stored) {
        (None, None) => return Ok(None),
        (Some(at), Some(hash)) => (at, hash),
        _ => return Err(mismatch()),
    };
    let at = stamp.parse::<i64>().map_err(|_| mismatch())?;
    let hash = stored
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .ok_or_else(mismatch)?;
    check_pair(at, hash)?;
    if stamp != at.to_string() {
        return Err(mismatch());
    }
    Ok(Some((at, hash.to_owned())))
}

/// 仅在独立导入的暂存库中调用。灾备包须先通过 validate_export，普通资料库包无配对标记。
pub fn independent(main: &Path, now: i64) -> KnResult<()> {
    let mut db = Connection::open_with_flags(main, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(map_sql_err)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;")
        .map_err(map_sql_err)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let backup = markers(&tx)?;
    clear_machine_state(&tx)?;
    let op = Uuid::new_v4().simple().to_string();
    tx.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES
         ('syncSettings',?1),('backupSettings',?2),('syncOpIndexId',?3),('syncContentIndexId',?4)",
        params![
            serde_json::json!({"startEnabled":false,"enabled":false,"peers":[]}).to_string(),
            serde_json::json!({"enabled":false,"folder":""}).to_string(),
            serde_json::json!(&op[..16]).to_string(),
            serde_json::json!(Uuid::new_v4().to_string()).to_string(),
        ],
    )
    .map_err(map_sql_err)?;
    if let Some((at, _)) = backup {
        if has_table(&tx, "local_file_snapshots")? {
            let installed: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_file_snapshots') WHERE name='paused_ms')",
                [], |row| row.get(0),
            ).map_err(map_sql_err)?;
            if !installed {
                tx.execute_batch("ALTER TABLE local_file_snapshots ADD COLUMN paused_ms INTEGER NOT NULL DEFAULT 0").map_err(map_sql_err)?;
            }
            tx.execute_batch("CREATE INDEX IF NOT EXISTS idx_local_snapshot_expiry ON local_file_snapshots(created_at + paused_ms)").map_err(map_sql_err)?;
            tx.execute(
                "UPDATE local_file_snapshots SET paused_ms=paused_ms+?1",
                [now.saturating_sub(at).max(0)],
            )
            .map_err(map_sql_err)?;
        }
    }
    tx.execute(
        "DELETE FROM settings WHERE key IN ('localBackupAt','localBackupHistory')",
        [],
    )
    .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)
}

#[cfg(test)]
#[path = "backup_state_tests.rs"]
mod tests;
