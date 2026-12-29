use std::fs::{self, File};
use std::io::Read;
use std::path::PathBuf;

use kn_storage_v48::connection::LibraryConn;
use serde_json::{json, Value};
use uuid::Uuid;
use zip::ZipArchive;

use super::{extras, inspect_kn_package, pack_kn_backup};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

struct Temp(PathBuf);

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn snapshot_layout_packs_database_assets_and_extras() -> TestResult {
    let root = std::env::temp_dir().join(format!("kn-snapshot-pkg-{}", Uuid::new_v4()));
    fs::create_dir(&root)?;
    let temp = Temp(root.clone());
    let snapshot = temp.0.join(".ir-snapshot-demo");
    let library = snapshot.join("library");
    fs::create_dir_all(library.join("assets"))?;
    drop(LibraryConn::open(&library, true)?);
    fs::write(library.join("assets/a.bin"), b"snapshot-asset")?;
    fs::write(
        snapshot.join("manifest.json"),
        r#"{"app":"kasaneri","format":"library-backup"}"#,
    )?;

    let retained = snapshot.join("pre-restore/Kasaneri-快照-2026-01-01T00-00-00-000Z");
    fs::create_dir_all(retained.join("library"))?;
    fs::write(retained.join("manifest.json"), b"{}")?;
    fs::write(retained.join("library/library.sqlite"), b"db")?;

    let trash = snapshot.join("trash/assets");
    fs::create_dir_all(&trash)?;
    fs::write(
        trash.join("manifest.json"),
        r#"[{"trashName":"x.bin","size":1}]"#,
    )?;
    fs::write(trash.join("x.bin"), b"x")?;

    let conflicts = snapshot.join("sync/conflicts");
    fs::create_dir_all(&conflicts)?;
    fs::write(conflicts.join("content-history.jsonl"), b"{}\n")?;

    let output = temp.0.join("out.kn");
    let result = pack_kn_backup(&snapshot, &output, "快照包")?;
    assert_eq!(result.asset_count, 1);
    let info = inspect_kn_package(&output)?;
    assert!(info.valid);
    assert_eq!(info.format, "library-backup");
    assert_eq!(info.library_name, "快照包");
    assert_eq!(info.asset_count, 1);

    let mut zip = ZipArchive::new(File::open(&output)?)?;
    let mut raw = String::new();
    zip.by_name("manifest.json")?.read_to_string(&mut raw)?;
    let manifest: Value = serde_json::from_str(&raw)?;
    assert_eq!(manifest["retainedCount"], json!(1));
    assert_eq!(manifest["extraFiles"], json!(3));
    assert_eq!(manifest["archiveHash"], json!(extras::EMPTY_ARCHIVE_HASH));
    assert!(zip.by_name("library/assets/a.bin").is_ok());
    assert!(zip
        .by_name("pre-restore/Kasaneri-快照-2026-01-01T00-00-00-000Z/manifest.json")
        .is_ok());
    assert!(zip.by_name("trash/assets/x.bin").is_ok());
    assert!(zip.by_name("sync/conflicts/content-history.jsonl").is_ok());
    Ok(())
}
