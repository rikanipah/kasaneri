use super::*;

type TestResult = Result<(), Box<dyn std::error::Error>>;

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture() -> Result<Temp, Box<dyn std::error::Error>> {
    let root = std::env::temp_dir().join(format!("kn-import-test-{}", Uuid::new_v4()));
    fs::create_dir(&root)?;
    let temp = Temp(root);
    let src = temp.0.join("src");
    drop(LibraryConn::open(&src, true)?);
    fs::create_dir_all(src.join("assets/ab"))?;
    fs::write(src.join("assets/ab/file.bin"), b"example")?;
    pack_kn_backup(&src, &temp.0.join("input.kn"), "测试库")?;
    Ok(temp)
}

#[test]
fn only_new_targets_and_no_replacement_at_publish() -> TestResult {
    let temp = fixture()?;
    let input = temp.0.join("input.kn");
    let target = temp.0.join("dst");
    fs::create_dir(&target)?;
    assert!(import_kn_to_v48_dir(&input, &target).is_err());
    assert!(fs::read_dir(&target)?.next().is_none());
    fs::write(target.join("keep"), b"original")?;
    assert!(import_kn_to_v48_dir(&input, &target).is_err());
    let staged = temp.0.join("stage");
    fs::create_dir(&staged)?;
    assert!(publish(&staged, &target).is_err());
    assert_eq!(fs::read(target.join("keep"))?, b"original");
    assert!(staged.is_dir());
    let fresh = temp.0.join("new");
    let result = import_kn_to_v48_dir(&input, &fresh)?;
    assert_eq!(result.assets_installed, 1);
    assert_eq!(fs::read(fresh.join("assets/ab/file.bin"))?, b"example");
    Ok(())
}

#[test]
fn extraction_never_truncates_existing_file() -> TestResult {
    let temp = fixture()?;
    let mut zip = ZipArchive::new(File::open(temp.0.join("input.kn"))?)?;
    let manifest = read_manifest(&mut zip, &temp.0)?.manifest;
    let dest = temp.0.join("existing");
    fs::write(&dest, b"keep")?;
    assert!(extract_verified(
        &mut zip,
        "library/library.sqlite",
        &dest,
        &manifest.main_sha256,
        None
    )
    .is_err());
    assert_eq!(fs::read(dest)?, b"keep");
    Ok(())
}

#[test]
fn rejected_packages_leave_no_target_or_staging_and_preserve_siblings() -> TestResult {
    let temp = fixture()?;
    let sibling = temp.0.join(".kn-import-previous");
    fs::create_dir(&sibling)?;
    fs::write(sibling.join("keep"), b"previous")?;
    let target = temp.0.join("dst");
    for case in ["hash", "size", "duplicate", "database", "count"] {
        let path = temp.0.join(format!("{case}.kn"));
        let mut input = ZipArchive::new(File::open(temp.0.join("input.kn"))?)?;
        let mut output = ZipWriter::new(File::create_new(&path)?);
        for index in 0..input.len() {
            let mut entry = input.by_index(index)?;
            output.start_file(entry.name(), SimpleFileOptions::default())?;
            if entry.name() == "manifest.json" {
                let mut manifest: KnPackageManifest = serde_json::from_reader(entry)?;
                let mut asset = manifest.asset_hashes.first().ok_or("缺少测试附件")?.clone();
                match case {
                    "hash" => manifest.asset_hashes[0].sha256 = "0".repeat(64),
                    "size" => manifest.asset_hashes[0].size += 1,
                    "duplicate" => {
                        asset.id.push('2');
                        manifest.asset_hashes.push(asset);
                    }
                    "database" => manifest.history_sha256 = "0".repeat(64),
                    _ => manifest.card_count += 1,
                }
                output.write_all(&serde_json::to_vec(&manifest)?)?;
            } else {
                std::io::copy(&mut entry, &mut output)?;
            }
        }
        drop(output.finish()?);
        assert!(import_kn_to_v48_dir(&path, &target).is_err(), "{case}");
        assert!(!target.try_exists()?);
        assert_eq!(fs::read(sibling.join("keep"))?, b"previous");
        for item in fs::read_dir(&temp.0)? {
            let item = item?;
            if item
                .file_name()
                .to_string_lossy()
                .starts_with(".kn-import-")
            {
                assert_eq!(item.path(), sibling);
            }
        }
    }
    Ok(())
}

#[test]
fn desktop_manifest_uses_only_supplied_scratch_and_preserves_siblings() -> TestResult {
    let temp = fixture()?;
    let scratch = temp.0.join("private-cache");
    let sibling = scratch.join("kn-inspect-previous");
    fs::create_dir_all(&sibling)?;
    fs::write(sibling.join("keep"), b"previous")?;
    for damaged in [false, true] {
        let path = temp.0.join(format!("desktop-{damaged}.kn"));
        let mut input = ZipArchive::new(File::open(temp.0.join("input.kn"))?)?;
        let mut output = ZipWriter::new(File::create_new(&path)?);
        for index in 0..input.len() {
            let mut entry = input.by_index(index)?;
            output.start_file(entry.name(), SimpleFileOptions::default())?;
            if entry.name() == "manifest.json" {
                let mut raw: serde_json::Map<String, serde_json::Value> =
                    serde_json::from_reader(entry)?;
                for field in ["mainSha256", "assetHashes", "cardCount"] {
                    raw.remove(field);
                }
                if damaged {
                    raw.insert("assetsSha256".into(), serde_json::json!("0".repeat(64)));
                }
                output.write_all(&serde_json::to_vec(&raw)?)?;
            } else {
                std::io::copy(&mut entry, &mut output)?;
            }
        }
        drop(output.finish()?);
        let mut zip = manifest::open_zip(File::open(&path)?)?;
        // 不可用的指定目录必须报错，不能静默回落到全局临时目录。
        assert!(matches!(
            read_manifest(&mut zip, &sibling.join("keep")),
            Err(KnError::Io(_))
        ));
        let result = read_manifest(&mut zip, &scratch).map(|p| p.manifest);
        assert_eq!(result.is_err(), damaged);
        assert_eq!(fs::read_dir(&scratch)?.count(), 1);
        assert_eq!(fs::read(sibling.join("keep"))?, b"previous");
        let target = temp.0.join(format!("restored-{damaged}"));
        assert_eq!(import_kn_to_v48_dir(&path, &target).is_err(), damaged);
        assert_eq!(target.try_exists()?, !damaged);
        assert!(!fs::read_dir(&temp.0)?
            .any(|e| e.is_ok_and(|f| f.file_name().to_string_lossy().starts_with(".kn-import-"))));
    }
    Ok(())
}

fn full_disaster_fixture(temp: &Temp) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let src = temp.0.join("src");
    drop(LibraryConn::open(&src, true)?);
    fs::create_dir_all(src.join("assets/ab"))?;
    fs::write(src.join("assets/ab/file.bin"), b"example")?;

    let object = b"archived-chunk-bytes";
    let object_hash = super::sha256_bytes(object);
    let version_id = Uuid::new_v4().to_string();
    let version_json = serde_json::json!({
        "id": version_id,
        "reason": "manual",
        "at": 1_760_000_000_000i64,
        "revision": "rev-1",
        "extras": false,
        "paused": 0,
        "parent": null,
        "files": [
            {"path": "manifest.json", "chunks": [object_hash]},
            {"path": "library/library.sqlite", "chunks": [object_hash]}
        ],
    })
    .to_string();
    let version_hash = super::sha256_bytes(version_json.as_bytes());
    fs::create_dir_all(src.join("archives/objects"))?;
    fs::write(
        src.join("archives")
            .join(format!("{version_id}-{version_hash}.json")),
        &version_json,
    )?;
    fs::write(src.join("archives/objects").join(&object_hash), object)?;
    // 未被引用的对象与无关临时文件不随包带出（与桌面 transferVersions 一致）。
    fs::write(src.join("archives/objects").join("f".repeat(64)), b"orphan")?;
    fs::write(src.join("archives/upgrade.tmp"), b"tmp")?;

    let snapshot = "Kasaneri-快照-2026-12-27T00-00-00-000Z";
    let snap_root = src.join("pre-restore").join(snapshot);
    fs::create_dir_all(snap_root.join("library/assets"))?;
    fs::create_dir_all(snap_root.join("trash/assets"))?;
    fs::create_dir_all(snap_root.join("sync/conflicts/resolved"))?;
    fs::write(snap_root.join("manifest.json"), b"snapshot-manifest")?;
    fs::write(snap_root.join("library/library.sqlite"), b"snapshot-db")?;
    fs::write(snap_root.join("library/history.sqlite"), b"snapshot-hist")?;
    fs::write(snap_root.join("library/assets/pic.png"), b"snap-asset")?;
    fs::write(snap_root.join("trash/assets/deleted.bin"), b"snap-trash")?;
    fs::write(
        snap_root.join("sync/conflicts/20261227T000000Z_0123456789abcdef0123.json"),
        b"snap-conflict",
    )?;
    fs::write(
        snap_root.join("sync/conflicts/resolved/20261227T000000Z_0123456789abcdef0123.json"),
        b"snap-resolved",
    )?;

    fs::create_dir_all(src.join("trash/assets"))?;
    let trash_data = b"trashed-asset-payload";
    let trash_hash = super::sha256_bytes(trash_data);
    fs::write(src.join("trash/assets").join(&trash_hash), trash_data)?;
    let trash_manifest =
        serde_json::json!([{"trashName": trash_hash, "size": trash_data.len(), "id": trash_hash}])
            .to_string();
    fs::write(src.join("trash/assets/manifest.json"), &trash_manifest)?;

    fs::create_dir_all(src.join("sync/conflicts/resolved"))?;
    fs::write(src.join("sync/conflicts/content-history.jsonl"), b"{}\n")?;
    fs::write(
        src.join("sync/conflicts/20261227T000000Z_abcdef0123456789abcd.json"),
        b"conflict-payload",
    )?;
    fs::write(
        src.join("sync/conflicts/resolved/20261227T000000Z_abcdef0123456789abcd.json"),
        b"resolved-payload",
    )?;

    let kn = temp.0.join("full.kn");
    pack_kn_backup(&src, &kn, "灾备库")?;
    Ok(kn)
}

fn rewrite_package(
    input: &Path,
    output: &Path,
    edit: impl Fn(&mut serde_json::Value),
    omit: Option<&str>,
    extra: Option<(&str, &[u8])>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut zip = ZipArchive::new(File::open(input)?)?;
    let mut writer = ZipWriter::new(File::create_new(output)?);
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i)?;
        if Some(entry.name()) == omit {
            continue;
        }
        writer.start_file(entry.name(), SimpleFileOptions::default())?;
        if entry.name() == "manifest.json" {
            let mut raw: serde_json::Value = serde_json::from_reader(&mut entry)?;
            edit(&mut raw);
            writer.write_all(&serde_json::to_vec(&raw)?)?;
        } else {
            std::io::copy(&mut entry, &mut writer)?;
        }
    }
    if let Some((name, bytes)) = extra {
        writer.start_file(name, SimpleFileOptions::default())?;
        writer.write_all(bytes)?;
    }
    writer.finish()?;
    Ok(())
}

#[test]
fn full_desktop_disaster_package_roundtrips_through_pack_and_import() -> TestResult {
    let temp = Temp(std::env::temp_dir().join(format!("kn-extras-roundtrip-{}", Uuid::new_v4())));
    fs::create_dir(&temp.0)?;
    let kn = full_disaster_fixture(&temp)?;
    let info = inspect_kn_package(&kn)?;
    assert!(info.valid && info.missing_assets.is_empty());
    let mut zip = ZipArchive::new(File::open(&kn)?)?;
    let raw: serde_json::Value = serde_json::from_reader(zip.by_name("manifest.json")?)?;
    assert_eq!(raw["retainedCount"], 1);
    assert_eq!(raw["extraFiles"], 5);
    assert_ne!(raw["archiveHash"], extras::EMPTY_ARCHIVE_HASH);
    // 桌面口径：sha256("[" + 清单原文 + "]")。
    let version = (0..zip.len())
        .map(|i| zip.by_index(i).map(|e| e.name().to_owned()))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .find(|n| n.starts_with("archives/") && n.ends_with(".json"))
        .ok_or("missing archive version")?;
    let mut text = String::new();
    zip.by_name(&version)?.read_to_string(&mut text)?;
    assert_eq!(
        raw["archiveHash"],
        super::sha256_bytes(format!("[{text}]").as_bytes())
    );
    assert!(zip
        .by_name(&format!("archives/objects/{}", "f".repeat(64)))
        .is_err());
    assert!(zip.by_name("archives/upgrade.tmp").is_err());

    let dst = temp.0.join("restored");
    import_kn_to_v48_dir(&kn, &dst)?;
    for rel in [
        "archives/objects",
        "pre-restore/Kasaneri-快照-2026-12-27T00-00-00-000Z/library/assets/pic.png",
        "pre-restore/Kasaneri-快照-2026-12-27T00-00-00-000Z/sync/conflicts/resolved/20261227T000000Z_0123456789abcdef0123.json",
        "trash/assets/manifest.json",
        "sync/conflicts/content-history.jsonl",
        "sync/conflicts/resolved/20261227T000000Z_abcdef0123456789abcd.json",
    ] {
        assert!(dst.join(rel).exists(), "导入遗漏 {rel}");
    }
    assert_eq!(
        fs::read(dst.join("trash/assets/manifest.json"))?,
        fs::read(temp.0.join("src/trash/assets/manifest.json"))?
    );

    // 从导入结果再打包，清单计数与存档摘要必须完全一致。
    let repacked = temp.0.join("repacked.kn");
    pack_kn_backup(&dst, &repacked, "灾备库")?;
    let mut a = ZipArchive::new(File::open(&kn)?)?;
    let mut b = ZipArchive::new(File::open(&repacked)?)?;
    let raw_a: serde_json::Value = serde_json::from_reader(a.by_name("manifest.json")?)?;
    let raw_b: serde_json::Value = serde_json::from_reader(b.by_name("manifest.json")?)?;
    for key in ["archiveHash", "retainedCount", "extraFiles"] {
        assert_eq!(raw_a[key], raw_b[key], "再打包字段 {key} 不一致");
    }
    let mut names_a: Vec<String> = (0..a.len())
        .map(|i| a.by_index(i).map(|e| e.name().to_owned()))
        .collect::<Result<_, _>>()?;
    let mut names_b: Vec<String> = (0..b.len())
        .map(|i| b.by_index(i).map(|e| e.name().to_owned()))
        .collect::<Result<_, _>>()?;
    names_a.sort();
    names_b.sort();
    assert_eq!(names_a, names_b);
    Ok(())
}

#[test]
fn tampered_metadata_or_missing_extras_are_hard_rejected() -> TestResult {
    let temp = Temp(std::env::temp_dir().join(format!("kn-extras-tamper-{}", Uuid::new_v4())));
    fs::create_dir(&temp.0)?;
    let kn = full_disaster_fixture(&temp)?;
    for (key, value) in [
        ("archiveHash", serde_json::json!("0".repeat(64))),
        ("retainedCount", serde_json::json!(0)),
        ("retainedCount", serde_json::json!(2)),
        ("extraFiles", serde_json::json!(0)),
        ("extraFiles", serde_json::json!(99)),
    ] {
        let path = temp.0.join("tampered.kn");
        rewrite_package(&kn, &path, |raw| raw[key] = value.clone(), None, None)?;
        assert!(
            inspect_kn_package(&path).is_err()
                && import_kn_to_v48_dir(&path, &temp.0.join("dst")).is_err(),
            "未拒绝篡改 {key}={value}"
        );
        fs::remove_file(&path)?;
    }
    let object_name = format!(
        "archives/objects/{}",
        super::sha256_bytes(b"archived-chunk-bytes")
    );
    for omitted in [
        "trash/assets/manifest.json",
        "sync/conflicts/content-history.jsonl",
        object_name.as_str(),
        "pre-restore/Kasaneri-快照-2026-12-27T00-00-00-000Z/manifest.json",
    ] {
        let path = temp.0.join("missing.kn");
        let name = omitted.to_owned();
        rewrite_package(&kn, &path, |_| {}, Some(omitted), None)?;
        assert!(
            inspect_kn_package(&path).is_err()
                && import_kn_to_v48_dir(&path, &temp.0.join("dst")).is_err(),
            "未拒绝缺失 {name}"
        );
        fs::remove_file(&path)?;
    }
    Ok(())
}

#[test]
fn unknown_and_traversal_extra_paths_are_hard_rejected() -> TestResult {
    let temp = Temp(std::env::temp_dir().join(format!("kn-extras-paths-{}", Uuid::new_v4())));
    fs::create_dir(&temp.0)?;
    let kn = full_disaster_fixture(&temp)?;
    for name in [
        "../escape.json",
        "archives/../../escape.json",
        "pre-restore/Kasaneri-快照-2026-12-27T00-00-00-000Z/library/../manifest.json",
        "trash/assets/pending.json",
        "sync/conflicts/unknown.txt",
        "unknown/secret.txt",
        "pre-restore/bad-name/manifest.json",
        "archives/objects/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    ] {
        let path = temp.0.join("injected.kn");
        rewrite_package(&kn, &path, |_| {}, None, Some((name, b"bad")))?;
        assert!(
            inspect_kn_package(&path).is_err()
                && import_kn_to_v48_dir(&path, &temp.0.join("dst")).is_err(),
            "未拒绝未知路径 {name}"
        );
        fs::remove_file(&path)?;
    }
    // 零计数夹带：基础包（无附属）声明非零计数并附加合法命名附属文件。
    let plain = fixture()?;
    let basic = plain.0.join("input.kn");
    let path = temp.0.join("smuggled.kn");
    rewrite_package(
        &basic,
        &path,
        |raw| {
            raw["retainedCount"] = serde_json::json!(1);
            raw["extraFiles"] = serde_json::json!(1);
        },
        None,
        Some(("sync/conflicts/content-history.jsonl", b"{}\n")),
    )?;
    assert!(inspect_kn_package(&path).is_err());
    Ok(())
}

#[test]
fn legacy_base_package_stays_fully_compatible() -> TestResult {
    let temp = fixture()?;
    let kn = temp.0.join("input.kn");
    let info = inspect_kn_package(&kn)?;
    assert!(info.valid && info.missing_assets.is_empty());
    let mut zip = ZipArchive::new(File::open(&kn)?)?;
    let raw: serde_json::Value = serde_json::from_reader(zip.by_name("manifest.json")?)?;
    assert_eq!(raw["archiveHash"], extras::EMPTY_ARCHIVE_HASH);
    assert_eq!(raw["retainedCount"], 0);
    assert_eq!(raw["extraFiles"], 0);
    let dst = temp.0.join("dst");
    import_kn_to_v48_dir(&kn, &dst)?;
    assert_eq!(fs::read(dst.join("assets/ab/file.bin"))?, b"example");
    assert!(!dst.join("archives").exists());
    assert!(!dst.join("pre-restore").exists());
    assert!(!dst.join("trash").exists());
    assert!(!dst.join("sync").exists());
    Ok(())
}
