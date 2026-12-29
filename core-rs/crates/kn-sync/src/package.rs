//! 统一 `.kn` 整库备份包打包、完整性核验、原子导入至 Schema 48 目录与快照保留期清理。
#[cfg(test)]
#[path = "package_compat_tests.rs"]
mod compat_tests;

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use kn_kernel::{
    KnAssetHashEntry, KnBackupResult, KnError, KnImportResult, KnPackageInspection,
    KnPackageManifest, KnResult, SnapshotRetentionPlan, LIBRARY_SCHEMA_VERSION,
};
use kn_storage_v48::connection::{format_iso_utc, now_millis, LibraryConn};
use kn_storage_v48::invariants::assert_all_db_invariants;
use kn_storage_v48::tree_queries::storage_info;
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

fn sha256_bytes(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn sha256_file(path: &Path) -> KnResult<(String, u64)> {
    let mut file = File::open(path).map_err(|e| KnError::Io(e.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| KnError::Io(e.to_string()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok((hex, total))
}

fn write_zip_file(
    zip: &mut ZipWriter<File>,
    entry_name: &str,
    src_path: &Path,
    options: SimpleFileOptions,
) -> KnResult<()> {
    zip.start_file(entry_name, options)
        .map_err(|e| KnError::Io(e.to_string()))?;
    let mut f = File::open(src_path).map_err(|e| KnError::Io(e.to_string()))?;
    let mut buf = [0u8; 65_536];
    loop {
        let n = f.read(&mut buf).map_err(|e| KnError::Io(e.to_string()))?;
        if n == 0 {
            break;
        }
        zip.write_all(&buf[..n])
            .map_err(|e| KnError::Io(e.to_string()))?;
    }
    Ok(())
}

fn collect_assets_recursive(
    root: &Path,
    cur: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> KnResult<()> {
    if cur.is_symlink() {
        return Err(KnError::InvalidInput("附件目录不能为符号链接".into()));
    }
    if !cur.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(cur).map_err(|e| KnError::Io(e.to_string()))? {
        let entry = entry.map_err(|e| KnError::Io(e.to_string()))?;
        let path = entry.path();
        if path.is_symlink() {
            return Err(KnError::InvalidInput("附件不得使用符号链接".into()));
        }
        if path.is_dir() {
            collect_assets_recursive(root, &path, out)?;
        } else if path.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| KnError::Io(e.to_string()))?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, path));
        }
    }
    Ok(())
}

/// 兼容扁平资料库目录与桌面快照根目录（`<root>/library/library.sqlite`）。
fn backup_library_dir(source: &Path) -> PathBuf {
    let nested = source.join("library");
    if !source.join("library.sqlite").is_file()
        && nested.join("library.sqlite").is_file()
        && !nested.is_symlink()
    {
        nested
    } else {
        source.to_path_buf()
    }
}

/// 在线备份并打包标准 `.kn` 整库备份包，写出后立即解包复验 SHA-256 与 Schema 48 完整性再原子落盘。
pub fn pack_kn_backup(
    source_dir: &Path,
    dest_kn_path: &Path,
    library_name: &str,
) -> KnResult<KnBackupResult> {
    let io = |e: std::io::Error| KnError::Io(e.to_string());
    let source = source_dir.canonicalize().map_err(io)?;
    let library_dir = backup_library_dir(&source);
    for name in ["library.sqlite", "history.sqlite"] {
        let file = library_dir.join(name);
        if file.is_symlink() || !file.is_file() || file.metadata().map_err(io)?.len() == 0 {
            return Err(KnError::InvalidInput("缺少有效的主库或历史库".into()));
        }
    }
    if dest_kn_path.try_exists().map_err(io)? || dest_kn_path.is_symlink() {
        return Err(KnError::InvalidInput("不能覆盖已有目标".into()));
    }
    let parent = dest_kn_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if parent
        .components()
        .any(|p| p == std::path::Component::ParentDir)
    {
        return Err(KnError::InvalidInput("请使用规范的备份目标路径".into()));
    }
    let existing = parent
        .ancestors()
        .find(|p| p.exists())
        .unwrap_or_else(|| Path::new("."));
    if existing.canonicalize().map_err(io)?.starts_with(&source) {
        return Err(KnError::InvalidInput("不能将备份写入源库".into()));
    }
    fs::create_dir_all(parent).map_err(io)?;
    if parent.canonicalize().map_err(io)?.starts_with(&source) {
        return Err(KnError::InvalidInput("备份目标位于源库内".into()));
    }
    let lib = LibraryConn::open_backup_source(&library_dir)?;

    let inv = assert_all_db_invariants(&lib.conn)?;
    if !inv.ok {
        return Err(KnError::IntegrityViolation(format!(
            "导出前资料库不变量校验失败：{:?}",
            inv.violations
        )));
    }

    let stage_dir = parent.join(format!(".kn-stage-{}", Uuid::new_v4()));
    fs::create_dir(&stage_dir).map_err(|e| KnError::Io(e.to_string()))?;

    let run = (|| -> KnResult<KnBackupResult> {
        let main_copy = stage_dir.join("library.sqlite");
        let hist_copy = stage_dir.join("history.sqlite");
        lib.backup_pair_to(&main_copy, &hist_copy)?;

        let (history_sha256, _) = sha256_file(&hist_copy)?;
        let at = now_millis();
        kn_storage_v48::backup_state::prepare_copy(&main_copy, at, &history_sha256)?;
        let (main_sha256, _) = sha256_file(&main_copy)?;

        let assets_root = library_dir.join("assets");
        let mut asset_files = Vec::new();
        collect_assets_recursive(&assets_root, &assets_root, &mut asset_files)?;
        asset_files.sort_by(|a, b| a.0.cmp(&b.0));

        let mut asset_hashes = Vec::with_capacity(asset_files.len());
        for (rel, full) in &asset_files {
            let (hash, size) = sha256_file(full)?;
            let id = full
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(rel.as_str())
                .to_string();
            asset_hashes.push(KnAssetHashEntry {
                id,
                relative_path: rel.clone(),
                sha256: hash,
                size,
            });
        }

        let (card_count, asset_digest) =
            kn_storage_v48::backup_assets::inspect_copy(&main_copy, &asset_hashes)?;
        let manifest = KnPackageManifest {
            format: "library-backup".to_string(),
            library_name: library_name.trim().to_string(),
            schema_version: LIBRARY_SCHEMA_VERSION,
            exported_at: format_iso_utc(at),
            main_sha256,
            history_sha256,
            card_count,
            asset_hashes,
        };
        // 附属条目按桌面口径收集并汇总清单三字段；无附属时与旧包完全一致。
        let (extra_entries, summary) = extras::collect_source_extras(&source)?;
        let mut wire =
            serde_json::to_value(&manifest).map_err(|e| KnError::Serialization(e.to_string()))?;
        wire["app"] = serde_json::json!("kasaneri");
        wire["librarySha256"] = serde_json::json!(manifest.main_sha256);
        wire["retainedCount"] = serde_json::json!(summary.retained_count);
        wire["extraFiles"] = serde_json::json!(summary.extra_files);
        wire["snapshotVersion"] = serde_json::json!(1);
        wire["archiveHash"] = serde_json::json!(summary.archive_hash);
        wire["assetsSha256"] = serde_json::json!(asset_digest);
        let manifest_json = wire.to_string();
        let manifest_sha256 = sha256_bytes(manifest_json.as_bytes());

        let tmp_kn = stage_dir.join("archive.kn");
        {
            let file = File::create(&tmp_kn).map_err(|e| KnError::Io(e.to_string()))?;
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("manifest.json", opts)
                .map_err(|e| KnError::Io(e.to_string()))?;
            zip.write_all(manifest_json.as_bytes())
                .map_err(|e| KnError::Io(e.to_string()))?;
            write_zip_file(&mut zip, "library/library.sqlite", &main_copy, opts)?;
            write_zip_file(&mut zip, "library/history.sqlite", &hist_copy, opts)?;
            for (rel, full) in &asset_files {
                write_zip_file(&mut zip, &format!("library/assets/{rel}"), full, opts)?;
            }
            for (name, path) in &extra_entries {
                write_zip_file(&mut zip, name, path, opts)?;
            }
            zip.finish()
                .and_then(|file| Ok(file.sync_all()?))
                .map_err(|e| KnError::Io(e.to_string()))?;
        }

        let inspection = inspect_kn_package(&tmp_kn)?;
        if !inspection.valid {
            return Err(KnError::IntegrityViolation(
                "打包后自检未通过，已中止落盘".to_string(),
            ));
        }

        let bytes = fs::metadata(&tmp_kn)
            .map_err(|e| KnError::Io(e.to_string()))?
            .len();
        // 同一父目录下用不覆盖的硬链接发布完整文件，既有目标（含竞态创建）保持原样。
        #[cfg(not(target_os = "android"))]
        fs::hard_link(&tmp_kn, dest_kn_path).map_err(io)?;
        // Android 沙盒可能禁止硬链接。仅在宿主私有暂存区独占写出，完成回读后宿主才会写 SAF。
        #[cfg(target_os = "android")]
        {
            let mut input = File::open(&tmp_kn).map_err(io)?;
            let mut output = File::create_new(dest_kn_path).map_err(io)?;
            if std::io::copy(&mut input, &mut output).map_err(io)? != bytes {
                return Err(KnError::Io("备份写入不完整".into()));
            }
            output.sync_all().map_err(io)?;
            drop(output);
            if sha256_file(&tmp_kn)? != sha256_file(dest_kn_path)? {
                return Err(KnError::IntegrityViolation("备份回读校验失败".into()));
            }
        }

        Ok(KnBackupResult {
            output_path: dest_kn_path.to_string_lossy().into_owned(),
            format: manifest.format,
            card_count: manifest.card_count,
            asset_count: manifest.asset_hashes.len(),
            bytes,
            manifest_sha256,
        })
    })();

    let _ = fs::remove_dir_all(&stage_dir);
    run
}

fn read_zip_entry_sha256(zip: &mut ZipArchive<File>, name: &str) -> KnResult<Option<String>> {
    let Ok(mut entry) = zip.by_name(name) else {
        return Ok(None);
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = entry
            .read(&mut buf)
            .map_err(|e| KnError::Io(e.to_string()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(Some(hex))
}

#[path = "package_extras.rs"]
mod extras;
#[path = "package_manifest.rs"]
mod manifest;
use manifest::read_manifest;

#[path = "package_archive.rs"]
pub mod archive;
#[cfg(test)]
#[path = "package_snapshot_tests.rs"]
mod snapshot_tests;

/// 预检 `.kn` 整库包：校验 `manifest.json`、主/历史库哈希及全部声明附件的存在性与 SHA-256。
pub fn inspect_kn_package(kn_path: &Path) -> KnResult<KnPackageInspection> {
    let file = File::open(kn_path).map_err(|e| KnError::Io(e.to_string()))?;
    let mut zip = manifest::open_zip(file)?;
    // Android 输入包已由宿主暂存到应用缓存目录，旧系统没有通用可写临时目录。
    #[cfg(target_os = "android")]
    let scratch_parent = kn_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| KnError::InvalidInput("备份包缺少暂存目录".into()))?;
    #[cfg(not(target_os = "android"))]
    let scratch_parent = &std::env::temp_dir();
    let parsed = read_manifest(&mut zip, scratch_parent)?;
    let manifest = parsed.manifest;
    let main_actual = read_zip_entry_sha256(&mut zip, "library/library.sqlite")?;
    let hist_actual = read_zip_entry_sha256(&mut zip, "library/history.sqlite")?;
    let main_ok = main_actual.as_deref() == Some(manifest.main_sha256.as_str());
    let hist_ok = hist_actual.as_deref() == Some(manifest.history_sha256.as_str());

    let mut missing_assets = Vec::new();
    for asset in &manifest.asset_hashes {
        let entry_path = format!("library/assets/{}", asset.relative_path);
        match read_zip_entry_sha256(&mut zip, &entry_path)? {
            Some(actual) if actual == asset.sha256 => {}
            _ => missing_assets.push(asset.relative_path.clone()),
        }
    }

    Ok(KnPackageInspection {
        valid: main_ok && hist_ok && missing_assets.is_empty(),
        format: manifest.format,
        library_name: manifest.library_name,
        schema_version: manifest.schema_version,
        card_count: manifest.card_count,
        asset_count: manifest.asset_hashes.len(),
        missing_assets,
        main_sha256: manifest.main_sha256,
        history_sha256: manifest.history_sha256,
    })
}

#[path = "package_import.rs"]
mod import;
pub use import::import_kn_to_v48_dir;

fn parse_snapshot_stamp_ms(name: &str) -> Option<i64> {
    let rest = name
        .strip_prefix("Kasaneri-快照-")
        .or_else(|| name.strip_prefix("Leafloop-快照-"))
        .or_else(|| name.strip_prefix("IncrementalReading-快照-"))?;
    // 格式：YYYY-MM-DDTHH-MM-SS-mmmZ(-suffix)?
    if rest.len() < 24 || &rest[10..11] != "T" || &rest[23..24] != "Z" {
        return None;
    }
    let year: i64 = rest[0..4].parse().ok()?;
    let month: i64 = rest[5..7].parse().ok()?;
    let day: i64 = rest[8..10].parse().ok()?;
    let hour: i64 = rest[11..13].parse().ok()?;
    let min: i64 = rest[14..16].parse().ok()?;
    let sec: i64 = rest[17..19].parse().ok()?;
    let ms: i64 = rest[20..23].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=59).contains(&sec)
    {
        return None;
    }
    // Howard Hinnant days_from_civil
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + hour * 3600 + min * 60 + sec) * 1000) + ms)
}

/// 快照保留策略规划（与 PC `snapshot-retention.ts` 逐条一致，时钟回拨时自动保护不删）。
pub fn plan_snapshot_retention(
    names: &[String],
    current_name: &str,
    retention_days: i64,
    keep_last: usize,
) -> SnapshotRetentionPlan {
    let mut parsed: Vec<(&str, i64)> = names
        .iter()
        .filter_map(|n| parse_snapshot_stamp_ms(n).map(|t| (n.as_str(), t)))
        .collect();

    let expired = if retention_days >= 1 {
        if let Some(now) = parse_snapshot_stamp_ms(current_name) {
            if parsed.iter().any(|(_, t)| *t > now) {
                Vec::new()
            } else {
                let threshold = retention_days.saturating_mul(86_400_000);
                parsed
                    .iter()
                    .filter(|(_, t)| now - *t >= threshold)
                    .map(|(n, _)| (*n).to_string())
                    .collect()
            }
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    parsed.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(b.0)));
    let excess = if keep_last > 0 && parsed.len() > keep_last {
        parsed[..parsed.len() - keep_last]
            .iter()
            .map(|(n, _)| (*n).to_string())
            .collect()
    } else {
        Vec::new()
    };

    let mut combined: BTreeSet<String> = BTreeSet::new();
    combined.extend(expired.iter().cloned());
    combined.extend(excess.iter().cloned());

    SnapshotRetentionPlan {
        expired,
        excess,
        prune_all: combined.into_iter().collect(),
    }
}
