use super::*;

#[cfg(test)]
#[path = "package_import_tests.rs"]
mod tests;

fn io_error(e: std::io::Error) -> KnError {
    KnError::Io(e.to_string())
}

fn require_new(target: &Path) -> KnResult<()> {
    match fs::symlink_metadata(target) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error(e)),
        Ok(_) => Err(KnError::InvalidInput("导入目标已存在".into())),
    }
}

pub(super) fn extract_verified(
    zip: &mut ZipArchive<File>,
    name: &str,
    dest: &Path,
    hash: &str,
    size: Option<u64>,
) -> KnResult<()> {
    let mut entry = zip
        .by_name(name)
        .map_err(|e| KnError::IntegrityViolation(format!("无法读取 {name}：{e}")))?;
    let expected = entry.size();
    if size.is_some_and(|s| s != expected) {
        return Err(KnError::IntegrityViolation(format!("清单长度不符：{name}")));
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(io_error)?;
    }
    let mut out = File::create_new(dest).map_err(io_error)?;
    let written = std::io::copy(
        &mut entry.by_ref().take(expected.saturating_add(1)),
        &mut out,
    )
    .map_err(io_error)?;
    out.sync_all().map_err(io_error)?;
    drop(out);
    let (actual, len) = sha256_file(dest)?;
    if written != expected || len != expected || actual != hash {
        return Err(KnError::IntegrityViolation(format!(
            "解包文件校验失败：{name}"
        )));
    }
    Ok(())
}

// Windows 目录重命名不会替换已有目录。Unix 先独占创建空目录，避免覆盖并发创建的目标。
fn publish(stage: &Path, target: &Path) -> KnResult<()> {
    require_new(target)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fs::create_dir(target).map_err(io_error)?;
        let reserved = fs::symlink_metadata(target).map_err(io_error)?;
        if let Err(e) = fs::rename(stage, target) {
            if fs::symlink_metadata(target)
                .is_ok_and(|m| m.dev() == reserved.dev() && m.ino() == reserved.ino())
            {
                // 只退回本轮占位，已有内容时 remove_dir 会拒绝删除。
                let _ = fs::remove_dir(target);
            }
            return Err(io_error(e));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    fs::rename(stage, target).map_err(io_error)
}

/// 仅导入到新目录。单次打开包，先回读校验所有文件，再由存储层打开双库。
pub fn import_kn_to_v48_dir(kn_path: &Path, target_dir: &Path) -> KnResult<KnImportResult> {
    require_new(target_dir)?;
    let parent = target_dir
        .parent()
        .ok_or_else(|| KnError::InvalidInput("目标目录缺少父路径".into()))?;
    let mut zip = manifest::open_zip(File::open(kn_path).map_err(io_error)?)?;
    fs::create_dir_all(parent).map_err(io_error)?;
    let stage = parent.join(format!(".kn-import-{}", Uuid::new_v4()));
    #[cfg(not(unix))]
    fs::create_dir(&stage).map_err(io_error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&stage)
            .map_err(io_error)?;
    }
    let run = (|| {
        let parsed = read_manifest(&mut zip, &stage)?;
        let manifest = parsed.manifest;
        for (file, hash) in [
            ("library.sqlite", &manifest.main_sha256),
            ("history.sqlite", &manifest.history_sha256),
        ] {
            extract_verified(
                &mut zip,
                &format!("library/{file}"),
                &stage.join(file),
                hash,
                None,
            )?;
        }
        // 清单已排除重复路径。create_new 再按实际文件系统规则拒绝同名目标。
        for asset in &manifest.asset_hashes {
            let rel = &asset.relative_path;
            extract_verified(
                &mut zip,
                &format!("library/assets/{rel}"),
                &stage.join("assets").join(rel),
                &asset.sha256,
                Some(asset.size),
            )?;
        }
        extras::install_extras(&mut zip, &parsed.extras, &stage)?;
        let main = stage.join("library.sqlite");
        if manifest.format == "library-backup" {
            kn_storage_v48::backup_state::validate_export(
                &main,
                &manifest.history_sha256,
                &manifest.exported_at,
            )?;
        }
        kn_storage_v48::backup_state::independent(&main, now_millis())?;
        let lib = LibraryConn::open(&stage, false)?;
        kn_storage_v48::backup_assets::verify(&lib.conn, &manifest.asset_hashes)?;
        let schema_version = lib.schema_version()?;
        let card_count = storage_info(&lib.conn)?.count;
        let inv = assert_all_db_invariants(&lib.conn)?;
        if !inv.ok || schema_version != manifest.schema_version || card_count != manifest.card_count
        {
            return Err(KnError::IntegrityViolation(format!(
                "导入库版本、卡数或不变量校验失败：{schema_version} / {card_count} / {:?}",
                inv.violations
            )));
        }
        drop(lib);
        publish(&stage, target_dir)?;
        Ok(KnImportResult {
            target_dir: target_dir.to_string_lossy().into_owned(),
            schema_version,
            card_count,
            assets_installed: manifest.asset_hashes.len(),
            invariants_ok: true,
        })
    })();
    if run.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    run
}
