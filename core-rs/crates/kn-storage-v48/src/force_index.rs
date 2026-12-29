//! Local evidence for an installed baseline. Never inferred from counts or peer clocks.
use crate::connection::map_sql_err;
use kn_kernel::KnResult;
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::path::Path;

// Exclude transport cursors and device-local settings. Include tombstones, undo state
// and pending branches even when the visible card count did not change.
const MAIN: &[&str] = &[
    "nodes",
    "node_tags",
    "node_assets",
    "assets",
    "review_cards",
    "reading_state",
    "system_cards",
    "system_folders",
    "review_decks",
    "deck_settings",
    "card_relations",
    "card_dependency_overrides",
    "trash",
    "memory_events",
    "retired_memory_events",
    "sync_content_pending",
    "sync_discarded_events",
    "settings",
];
const HISTORY: &[&str] = &["review_log", "reading_log", "study_operations"];

fn fingerprint(db: &Connection, table: &str) -> rusqlite::Result<String> {
    let filter = if table == "settings" {
        " WHERE key NOT IN ('syncSettings','syncDeviceName','syncSecret','settingsLocalDeviceId',
        'localArchiveHead','backupSettings','archiveDayStartMinutes','snapshotHours','archiveDays',
        'protectionCount','syncContentIndexId','syncOpIndexId') AND key NOT GLOB 'syncContentAck:*'"
    } else {
        ""
    };
    // Only fixed, internal table names enter this query. Row order is independent of rowid.
    let mut stmt = db.prepare(&format!("SELECT * FROM {table}{filter}"))?;
    let count = stmt.column_count();
    let mut rows = stmt.query([])?;
    let mut hashes = Vec::new();
    while let Some(row) = rows.next()? {
        let mut hash = Sha256::new();
        for i in 0..count {
            match row.get_ref(i)? {
                ValueRef::Null => hash.update([0]),
                ValueRef::Integer(n) => {
                    hash.update([1]);
                    hash.update(n.to_le_bytes());
                }
                ValueRef::Real(n) => {
                    hash.update([2]);
                    hash.update(n.to_le_bytes());
                }
                v @ (ValueRef::Text(bytes) | ValueRef::Blob(bytes)) => {
                    hash.update([if matches!(v, ValueRef::Text(_)) { 3 } else { 4 }]);
                    hash.update((bytes.len() as u64).to_le_bytes());
                    hash.update(bytes);
                }
            }
        }
        hashes.push(hash.finalize());
    }
    hashes.sort_unstable();
    let mut digest = Sha256::new();
    for hash in hashes {
        digest.update(hash);
    }
    Ok(format!("{table}:{:x}", digest.finalize()))
}

pub fn force_index(root: &Path) -> KnResult<Vec<String>> {
    let mut entries = Vec::new();
    for (file, tables) in [("library.sqlite", MAIN), ("history.sqlite", HISTORY)] {
        let db = Connection::open_with_flags(root.join(file), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(map_sql_err)?;
        db.execute_batch("BEGIN").map_err(map_sql_err)?;
        for table in tables {
            entries.push(fingerprint(&db, table).map_err(map_sql_err)?);
        }
    }
    Ok(entries)
}

/// A null generation alone is not evidence of an empty library. Unknown settings
/// and retained content versions deliberately require explicit confirmation.
pub fn pristine_for_force(root: &Path) -> KnResult<bool> {
    for (file, tables) in [("library.sqlite", MAIN), ("history.sqlite", HISTORY)] {
        let db = Connection::open_with_flags(root.join(file), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(map_sql_err)?;
        db.execute_batch("BEGIN").map_err(map_sql_err)?;
        for table in tables.iter().copied().chain(
            [
                "sync_content_versions",
                "sync_content_dirty",
                "local_file_snapshots",
            ]
            .into_iter()
            .filter(|_| file == "library.sqlite"),
        ) {
            let filter = match table {
                "review_decks" => " WHERE id != 'review-deck:default' OR deleted_at IS NOT NULL",
                "system_folders" => " WHERE id != 'system-folder:default' OR deleted_at IS NOT NULL",
                "settings" => " WHERE key NOT IN ('ankiTrainingContextV1','convertedRelationEventsV48',
                    'holdUpgradeV1','libraryUpgradeV48','temporaryRelationRemovalsV48','todoAlgorithmV1',
                    'syncSettings','syncDeviceName','syncSecret','settingsLocalDeviceId','backupSettings',
                    'archiveDayStartMinutes','snapshotHours','archiveDays','protectionCount',
                    'syncContentIndexId','syncOpIndexId','localArchiveHead')",
                _ => "",
            };
            let sql = format!("SELECT EXISTS(SELECT 1 FROM {table}{filter})");
            if db
                .query_row(&sql, [], |row| row.get::<_, bool>(0))
                .map_err(map_sql_err)?
            {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
