//! 每例独占临时目录，验证导出、预检及误选文件时的导入拦截。
use super::{inspect_kn_package, pack_kn_backup};
use kn_kernel::{CardCreateRequest, KnPackageManifest, LIBRARY_SCHEMA_VERSION};
use kn_storage_v48::{card_ops::card_create, connection::LibraryConn};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
const ASSET: &str = "assets/ab/demo.bin";
const PAYLOAD: &[u8] = b"\x00KN-test-asset\xff";
const ZIP_ASSET: &str = "library/assets/ab/demo.bin";

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Fixture {
    fn new() -> Result<Self> {
        let root = std::env::temp_dir().join(format!("kn-export-{}", Uuid::new_v4()));
        fs::create_dir(&root)?;
        let fixture = Self(root);
        let src = fixture.source();
        let lib = LibraryConn::open(&src, true)?;
        card_create(
            &lib.conn,
            &CardCreateRequest {
                id: None,
                kind: "cloze".into(),
                parent_id: "folder:unfiled".into(),
                folder_id: None,
                source_id: None,
                title: "临时导出卡".into(),
                content: Some("测试正文".into()),
                answer: Some("测试答案".into()),
                position: Some(0),
                priority: Some(6),
                review_deck_id: None,
                system_folder_id: None,
                now_ms: None,
            },
        )?;
        drop(lib);
        fs::create_dir_all(src.join("assets/ab"))?;
        fs::write(src.join(ASSET), PAYLOAD)?;
        Ok(fixture)
    }

    fn source(&self) -> PathBuf {
        self.0.join("test")
    }

    fn output(&self) -> PathBuf {
        self.0.join("test.kn")
    }
}

fn files(dir: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>> {
    let mut bytes = BTreeMap::new();
    for item in fs::read_dir(dir)? {
        let path = item?.path();
        if path.is_dir() {
            bytes.extend(files(&path)?);
        } else {
            bytes.insert(path.clone(), fs::read(path)?);
        }
    }
    Ok(bytes)
}

fn assert_unchanged(src: &Path, before: &BTreeMap<PathBuf, Vec<u8>>) -> Result {
    let after = files(src)?;
    assert!(before.keys().eq(after.keys()), "源文件集合改变");
    for (path, bytes) in before {
        assert!(after.get(path) == Some(bytes), "源文件改变 {path:?}");
    }
    Ok(())
}

#[test]
fn export_preserves_source_and_packages_both_databases_and_asset() -> Result {
    let f = Fixture::new()?;
    let expected_count = {
        let lib = LibraryConn::open(&f.source(), false)?;
        kn_storage_v48::tree_queries::storage_info(&lib.conn)?.count
    };
    let before = files(&f.source())?;
    let result = pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    assert_eq!(result.bytes, fs::metadata(f.output())?.len());
    let info = inspect_kn_package(&f.output())?;
    assert!(info.valid && info.missing_assets.is_empty());
    assert_eq!(info.format, "library-backup");
    assert_eq!(info.library_name, "测试库");
    assert_eq!(info.schema_version, LIBRARY_SCHEMA_VERSION);
    assert_eq!(info.card_count, expected_count);
    assert_eq!(info.asset_count, 1);
    let mut zip = ZipArchive::new(File::open(f.output())?)?;
    for name in ["library/library.sqlite", "library/history.sqlite"] {
        let mut header = [0; 16];
        zip.by_name(name)?.read_exact(&mut header)?;
        assert_eq!(&header, b"SQLite format 3\0");
    }
    let mut asset = Vec::new();
    zip.by_name(ZIP_ASSET)?.read_to_end(&mut asset)?;
    assert_eq!(asset.as_slice(), PAYLOAD);
    assert_unchanged(&f.source(), &before)
}

#[test]
fn export_never_replaces_nonempty_destination() -> Result {
    let f = Fixture::new()?;
    fs::write(f.output(), b"existing backup")?;
    let result = pack_kn_backup(&f.source(), &f.output(), "测试库");
    assert!(fs::read(f.output())? == b"existing backup", "原目标被覆盖");
    assert!(result.is_err());
    Ok(())
}

#[test]
fn export_rejects_destination_inside_source() -> Result {
    let f = Fixture::new()?;
    let before = files(&f.source())?;
    let dest = f.source().join("assets/ab/export.kn");
    assert!(pack_kn_backup(&f.source(), &dest, "测试库").is_err());
    assert_unchanged(&f.source(), &before)
}

#[test]
fn export_rejects_missing_required_database_without_recreating_it() -> Result {
    for name in ["library.sqlite", "history.sqlite"] {
        let f = Fixture::new()?;
        fs::remove_file(f.source().join(name))?;
        let before = files(&f.source())?;
        assert!(pack_kn_backup(&f.source(), &f.output(), "测试库").is_err());
        assert!(!f.output().exists());
        assert_unchanged(&f.source(), &before)?;
    }
    Ok(())
}

// 仅在内存中修改 ZIP 条目，不按清单路径落盘。保留原始数据和哈希以隔离路径校验。
fn altered_package(f: &Fixture, omit: Option<&str>, absolute_asset: bool) -> Result<PathBuf> {
    let path = f.0.join("altered.kn");
    let mut input = ZipArchive::new(File::open(f.output())?)?;
    let mut output = ZipWriter::new(File::create(&path)?);
    for index in 0..input.len() {
        let mut entry = input.by_index(index)?;
        if Some(entry.name()) == omit {
            continue;
        }
        output.start_file(entry.name(), SimpleFileOptions::default())?;
        if absolute_asset && entry.name() == "manifest.json" {
            let mut manifest: KnPackageManifest = serde_json::from_reader(entry)?;
            let asset = manifest.asset_hashes.first_mut().ok_or("缺少测试附件")?;
            asset.relative_path.insert(0, '/');
            output.write_all(&serde_json::to_vec(&manifest)?)?;
        } else {
            std::io::copy(&mut entry, &mut output)?;
        }
    }
    output.finish()?;
    Ok(path)
}

#[test]
fn inspection_rejects_missing_required_entries() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    assert!(inspect_kn_package(&f.output())?.valid);
    for name in [
        "manifest.json",
        "library/library.sqlite",
        "library/history.sqlite",
        ZIP_ASSET,
    ] {
        let path = altered_package(&f, Some(name), false)?;
        assert!(
            !inspect_kn_package(&path).is_ok_and(|info| info.valid),
            "漏检 {name}"
        );
    }
    Ok(())
}

#[test]
fn inspection_rejects_absolute_asset_path_even_with_matching_hash() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    let control = altered_package(&f, None, false)?;
    assert!(inspect_kn_package(&control)?.valid);
    let path = altered_package(&f, None, true)?;
    assert!(!inspect_kn_package(&path).is_ok_and(|info| info.valid));
    Ok(())
}

// 保留所有未知清单字段，避免重序列化 KnPackageManifest 时丢失桌面校验信息。
fn variant(
    f: &Fixture,
    desktop_only: bool,
    edit: impl FnOnce(&mut serde_json::Value),
    extra: Option<&str>,
) -> Result<PathBuf> {
    let mut input = ZipArchive::new(File::open(f.output())?)?;
    let mut raw: serde_json::Value = serde_json::from_reader(input.by_name("manifest.json")?)?;
    assert!(raw["mainSha256"].is_string());
    assert_eq!(raw["mainSha256"], raw["librarySha256"]);
    assert_eq!(raw["extraFiles"], 0);
    assert_eq!(raw["retainedCount"], 0);
    if desktop_only {
        let object = raw.as_object_mut().ok_or("清单必须是对象")?;
        for key in ["mainSha256", "assetHashes", "cardCount"] {
            object.remove(key);
        }
    }
    edit(&mut raw);
    let path = f.0.join("variant.kn");
    let mut output = ZipWriter::new(File::create(&path)?);
    output.start_file("manifest.json", SimpleFileOptions::default())?;
    serde_json::to_writer(&mut output, &raw)?;
    for index in 0..input.len() {
        let mut entry = input.by_index(index)?;
        if entry.name() != "manifest.json" {
            output.start_file(entry.name(), SimpleFileOptions::default())?;
            std::io::copy(&mut entry, &mut output)?;
        }
    }
    if let Some(name) = extra {
        output.start_file(name, SimpleFileOptions::default())?;
        output.write_all(PAYLOAD)?;
    }
    output.finish()?;
    Ok(path)
}

#[test]
fn inspection_rejects_unsupported_metadata_with_either_manifest_shape() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    for desktop in [false, true] {
        let control = variant(&f, desktop, |_| {}, None)?;
        assert!(inspect_kn_package(&control)?.valid);
        for (key, value) in [
            ("extraFiles", serde_json::json!(1)),
            ("retainedCount", serde_json::json!(1)),
            ("archiveHash", serde_json::json!("a".repeat(64))),
        ] {
            let path = variant(&f, desktop, |raw| raw[key] = value, None)?;
            assert!(
                !inspect_kn_package(&path).is_ok_and(|info| info.valid),
                "未拒绝 {key}，desktop_only={desktop}"
            );
        }
    }
    Ok(())
}

#[test]
fn inspection_rejects_hidden_payloads_despite_empty_counts() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    for desktop in [false, true] {
        for name in [
            "trash/assets/manifest.json",
            "sync/conflicts/content-history.jsonl",
            "archives/objects/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "pre-restore/Kasaneri-快照-2026-12-27T00-00-00-000Z/manifest.json",
        ] {
            let path = variant(&f, desktop, |_| {}, Some(name))?;
            assert!(
                !inspect_kn_package(&path).is_ok_and(|info| info.valid),
                "零计数夹带 {name}，desktop_only={desktop}"
            );
        }
    }
    Ok(())
}

#[test]
fn inspection_rejects_conflicting_main_hashes() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    let path = variant(
        &f,
        false,
        |raw| raw["librarySha256"] = serde_json::json!("0".repeat(64)),
        None,
    )?;
    assert!(!inspect_kn_package(&path).is_ok_and(|info| info.valid));
    Ok(())
}

#[test]
fn inspection_rejects_duplicate_manifest_and_case_colliding_zip_paths() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    let path = variant(
        &f,
        false,
        |raw| {
            let first = raw["assetHashes"][0].clone();
            assert!(first.is_object());
            raw["assetHashes"] = serde_json::json!([first, first]);
        },
        None,
    )?;
    assert!(!inspect_kn_package(&path).is_ok_and(|info| info.valid));
    for desktop in [false, true] {
        let path = variant(&f, desktop, |_| {}, Some("library/assets/ab/DEMO.bin"))?;
        assert!(!inspect_kn_package(&path).is_ok_and(|info| info.valid));
    }
    Ok(())
}

#[test]
fn inspection_rejects_identical_zip_names_even_when_content_matches() -> Result {
    let f = Fixture::new()?;
    pack_kn_backup(&f.source(), &f.output(), "测试库")?;
    // ZipWriter 拒绝重名。用等长占位名写包后只替换本地头与中央目录的文件名。
    let alias = "library/assets/ab/twin.bin";
    assert_eq!(alias.len(), ZIP_ASSET.len());
    let path = variant(&f, false, |_| {}, Some(alias))?;
    let mut bytes = fs::read(&path)?;
    let offsets: Vec<_> = bytes
        .windows(alias.len())
        .enumerate()
        .filter_map(|(i, name)| (name == alias.as_bytes()).then_some(i))
        .collect();
    assert_eq!(offsets.len(), 2);
    for i in offsets {
        bytes[i..i + alias.len()].copy_from_slice(ZIP_ASSET.as_bytes());
    }
    fs::write(&path, bytes)?;
    assert!(!inspect_kn_package(&path).is_ok_and(|info| info.valid));
    Ok(())
}

#[test]
fn export_without_fts_preserves_existing_database_pair_and_file_set() -> Result {
    let f = Fixture::new()?;
    let src = f.source();
    fs::remove_file(src.join("fts.sqlite"))?;
    let before = files(&src)?;
    for name in ["library.sqlite", "history.sqlite"] {
        assert!(before.get(&src.join(name)).is_some_and(|b| !b.is_empty()));
    }
    let result = pack_kn_backup(&src, &f.output(), "无索引测试库");
    assert!(
        !src.join("fts.sqlite").try_exists()?,
        "导出在源库生成了索引"
    );
    assert_unchanged(&src, &before)?;
    result?;
    let info = inspect_kn_package(&f.output())?;
    assert!(info.valid && info.asset_count == 1);
    Ok(())
}

#[test]
fn export_rejects_missing_generation_pair_without_repairing_source() -> Result {
    use kn_storage_v48::connection::{assert_history_pair, read_user_version};

    let f = Fixture::new()?;
    let src = f.source();
    {
        let lib = LibraryConn::open(&src, false)?;
        assert_eq!(read_user_version(&lib.conn)?, LIBRARY_SCHEMA_VERSION);
        assert!(assert_history_pair(&lib.conn)?);
        // 双侧标记均缺失时返回 false，区别于仅缺一侧的配对错误。
        lib.conn.execute_batch(
            "DROP TABLE main.library_generation; DROP TABLE hist.history_generation;",
        )?;
        assert!(!assert_history_pair(&lib.conn)?);
    }
    // 此后不再用常规开库路径检查源库，避免夹具自身补建配对标记。
    let before = files(&src)?;
    let result = pack_kn_backup(&src, &f.output(), "缺配对测试库");
    assert_unchanged(&src, &before)?;
    assert!(result.is_err(), "缺少配对标记仍导出成功");
    assert!(!f.output().try_exists()?);
    Ok(())
}

fn assert_document_rejected(bytes: &[u8], working: bool) -> Result {
    let root = std::env::temp_dir().join(format!("kn-document-{}", Uuid::new_v4()));
    fs::create_dir(&root)?;
    let f = Fixture(root);
    let path = f.output();
    fs::write(&path, bytes)?;
    let parent = f.0.join("new");
    let target = parent.join("library");
    let inspect = inspect_kn_package(&path)
        .err()
        .ok_or("预检未拒绝误选文件")?;
    let import = super::import_kn_to_v48_dir(&path, &target)
        .err()
        .ok_or("导入未拒绝误选文件")?;
    for error in [inspect, import] {
        let kn_kernel::KnError::InvalidInput(message) = error else {
            return Err("误选文件应返回输入错误".into());
        };
        for phrase in ["工作文件", "附件另存", "含附件的整库备份"] {
            assert_eq!(message.contains(phrase), working, "{message}");
        }
    }
    assert!(!target.try_exists()? && !parent.try_exists()?);
    assert_eq!(fs::read(&path)?, bytes);
    assert_eq!(fs::read_dir(&f.0)?.count(), 1);
    Ok(())
}

#[test]
fn inspect_and_import_identify_android_working_documents_before_staging() -> Result {
    let snapshot = r#"{"cards":[],"priorityScale":"ascending-v1"}"#;
    let old = serde_json::json!({"format":"kn-android-1","name":"旧库","id":"old"});
    assert_document_rejected(format!("{old}\n{snapshot}").as_bytes(), true)?;
    let id = Uuid::new_v4().to_string();
    let body = format!("[]\n{snapshot}");
    let checksum = super::sha256_bytes(format!("{id}\n测试库\n{body}").as_bytes());
    let header = serde_json::json!({
        "format":"kn-android-3", "id":id, "name":"测试库", "checksum":checksum
    });
    assert_document_rejected(format!("{header}\n{body}").as_bytes(), true)
}

#[test]
fn inspect_and_import_do_not_label_unknown_json_as_android_documents() -> Result {
    for line in [
        r#"{"format":"unknown","id":"old","name":"kn-android-1"}"#,
        r#"{"format":"kn-android-2","id":"old","name":"test"}"#,
        r#"{"nested":{"format":"kn-android-3"},"id":"old","name":"test"}"#,
        r#"{"format":"kn-android-1"}"#,
        r#"{"format":"kn-android-3","id":"old","name":"test"}"#,
        r#"{"format":"kn-android-1","id":"old","name":" "}"#,
    ] {
        assert_document_rejected(format!("{line}\n{{}}").as_bytes(), false)?;
    }
    let long = serde_json::json!({"format":"kn-android-1","id":"old","name":"x".repeat(65536)});
    assert_document_rejected(format!("{long}\n{{}}").as_bytes(), false)
}
