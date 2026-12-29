//! `.kn` 与桌面 v48 灾备清单的只读适配。仅接收可完整还原的包。
use super::*;
use serde_json::{json, Value};

pub(super) struct ParsedManifest {
    pub(super) manifest: KnPackageManifest,
    pub(super) extras: Vec<(String, extras::ExtraKind)>,
}

pub(super) fn read_manifest(
    zip: &mut ZipArchive<File>,
    _scratch_parent: &Path,
) -> KnResult<ParsedManifest> {
    let invalid_msg =
        |stage: &str| KnError::InvalidInput(format!("无效的备份清单或附件路径（{stage}）"));
    let manifest_entry = zip
        .by_name("manifest.json")
        .map_err(|_| invalid_msg("manifest_entry"))?;
    let raw: serde_json::Value =
        serde_json::from_reader(manifest_entry).map_err(|_| invalid_msg("parse"))?;
    if raw.get("mainSha256").is_none()
        && raw["app"] == "kasaneri"
        && raw["format"] == "library-backup"
    {
        // 桌面清单以数据库登记与摘要为准，逐文件校验在 import 落盘阶段完成。
        let dir = _scratch_parent.join(format!("kn-inspect-{}", Uuid::new_v4()));
        fs::create_dir(&dir).map_err(|e| KnError::Io(e.to_string()))?;
        let main = dir.join("library.sqlite");
        let checked = (|| -> KnResult<(i64, Vec<KnAssetHashEntry>)> {
            import::extract_verified(
                zip,
                "library/library.sqlite",
                &main,
                raw["librarySha256"]
                    .as_str()
                    .ok_or_else(|| invalid_msg("desktop_hash"))?,
                None,
            )?;
            kn_storage_v48::backup_state::validate_export(
                &main,
                raw["historySha256"]
                    .as_str()
                    .ok_or_else(|| invalid_msg("desktop_hist"))?,
                raw["exportedAt"]
                    .as_str()
                    .ok_or_else(|| invalid_msg("desktop_at"))?,
            )?;
            let mut assets = Vec::new();
            for i in 0..zip.len() {
                let entry = zip.by_index(i).map_err(|_| invalid_msg("desktop_zip"))?;
                let Some(path) = entry
                    .name()
                    .strip_prefix("library/assets/")
                    .map(str::to_owned)
                else {
                    continue;
                };
                let size = entry.size();
                let mut hash = Sha256::new();
                let bytes = std::io::copy(&mut entry.take(size.saturating_add(1)), &mut hash)
                    .map_err(|_| invalid_msg("desktop_asset"))?;
                if bytes != size {
                    return Err(invalid_msg("desktop_asset_size"));
                }
                let sha256 = format!("{:x}", hash.finalize());
                assets.push(KnAssetHashEntry {
                    id: sha256.clone(),
                    relative_path: path.to_owned(),
                    size,
                    sha256,
                });
            }
            let (count, digest) = kn_storage_v48::backup_assets::inspect_copy(&main, &assets)?;
            if raw["assetsSha256"] != digest {
                return Err(invalid_msg("desktop_digest"));
            }
            Ok((count, assets))
        })();
        fs::remove_dir_all(&dir).map_err(|e| KnError::Io(e.to_string()))?;
        let (count, assets) = checked?;
        // 桌面包无逐文件清单，需独立校验附件路径与大小写碰撞（含零计数夹带）。
        let mut asset_names = BTreeSet::new();
        for asset in &assets {
            if !super::extras::safe_asset_path(&asset.relative_path)
                || !asset_names.insert(asset.relative_path.to_lowercase())
            {
                return Err(invalid_msg("desktop_asset_path"));
            }
        }
        let mut completed = raw.clone();
        completed["cardCount"] = json!(count);
        completed["mainSha256"] = raw["librarySha256"].clone();
        completed["assetHashes"] = json!(assets);
        let (extra_entries, _) = extras::verify_extras(zip, &completed)
            .map_err(|e| KnError::InvalidInput(format!("附属核验：{e}")))?;
        let m: KnPackageManifest =
            serde_json::from_value(completed).map_err(|_| invalid_msg("desktop_manifest"))?;
        return Ok(ParsedManifest {
            manifest: m,
            extras: extra_entries,
        });
    }
    // 严格核对附属条目、计数与存档摘要，避免未知路径或零计数夹带。
    let (extra_entries, _) = extras::verify_extras(zip, &raw)
        .map_err(|e| KnError::InvalidInput(format!("附属核验：{e}")))?;
    if raw.get("schemaVersion") != Some(&json!(LIBRARY_SCHEMA_VERSION)) {
        return Err(invalid_msg("schema_version"));
    }
    let extra_names: BTreeSet<&str> = extra_entries.iter().map(|(n, _)| n.as_str()).collect();
    let mut paths = BTreeSet::new();
    for i in 0..zip.len() {
        let item = zip.by_index_raw(i).map_err(|_| invalid_msg("zip_raw"))?;
        if item.is_dir()
            || extra_names.contains(item.name())
            || matches!(
                item.name(),
                "manifest.json" | "library/library.sqlite" | "library/history.sqlite"
            )
        {
            continue;
        }
        let path = item
            .name()
            .strip_prefix("library/assets/")
            .ok_or_else(|| invalid_msg(&format!("asset_prefix:{}", item.name())))?;
        if !paths.insert(path.to_owned()) {
            return Err(invalid_msg("asset_dup"));
        }
    }
    if raw
        .get("librarySha256")
        .is_some_and(|h| h != &raw["mainSha256"])
    {
        return Err(invalid_msg("read"));
    }
    let m: KnPackageManifest = serde_json::from_value(raw).map_err(|_| invalid_msg("read"))?;
    if !matches!(m.format.as_str(), "library-backup" | "library-package")
        || m.schema_version != LIBRARY_SCHEMA_VERSION
    {
        return Err(invalid_msg("read"));
    }
    let mut names = BTreeSet::new();
    for file in &m.asset_hashes {
        let name = &file.relative_path;
        if name.contains(['\\', ':'])
            || name.chars().any(char::is_control)
            || name
                .split('/')
                .any(|s| s.is_empty() || matches!(s, "." | "..") || s.ends_with([' ', '.']))
            || !names.insert(name.to_lowercase())
        {
            return Err(invalid_msg("read"));
        }
    }
    if paths.len() != m.asset_hashes.len()
        || m.asset_hashes
            .iter()
            .any(|a| !paths.contains(&a.relative_path))
    {
        return Err(invalid_msg("read"));
    }
    Ok(ParsedManifest {
        manifest: m,
        extras: extra_entries,
    })
}

// 安卓工作文件以单行 JSON 头开头，正文和附件不参与格式识别。
fn android_document(file: &mut File) -> std::io::Result<bool> {
    use std::io::BufRead;
    let mut reader = std::io::BufReader::new(file.take(4097));
    if reader.fill_buf()?.first() != Some(&b'{') {
        return Ok(false);
    }
    let mut line = Vec::new();
    reader.read_until(b'\n', &mut line)?;
    if !line.ends_with(b"\n") {
        return Ok(false);
    }
    let Ok(header) = serde_json::from_slice::<Value>(&line) else {
        return Ok(false);
    };
    let (Some(id), Some(name)) = (header["id"].as_str(), header["name"].as_str()) else {
        return Ok(false);
    };
    if id.trim().is_empty()
        || name.trim().is_empty()
        || name.encode_utf16().count() > 80
        || name.chars().any(char::is_control)
    {
        return Ok(false);
    }
    Ok(match header["format"].as_str() {
        Some("kn-android-1") => true,
        Some("kn-android-3") => {
            Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
                && header["checksum"].as_str().is_some_and(|s| {
                    s.len() == 64
                        && s.bytes()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                })
        }
        _ => false,
    })
}

// zip 按名称索引，会合并完全同名记录；检查原中央目录的记录数，不能悄悄丢项。
pub(super) fn open_zip(mut file: File) -> KnResult<ZipArchive<File>> {
    use std::io::{Seek, SeekFrom};
    let io = |e: std::io::Error| KnError::Io(e.to_string());
    if android_document(&mut file).map_err(io)? {
        return Err(KnError::InvalidInput(
            "这是安卓工作文件，附件另存。请先在安卓端导出含附件的整库备份，再导入。".into(),
        ));
    }
    file.rewind().map_err(io)?;
    let invalid = || KnError::InvalidInput("备份包目录不完整或有重复文件".into());
    let mut reader = file.try_clone().map_err(|_| invalid())?;
    let zip = ZipArchive::new(file).map_err(|_| invalid())?;
    reader
        .seek(SeekFrom::Start(zip.central_directory_start()))
        .map_err(|_| invalid())?;
    let mut cursor = std::io::BufReader::new(reader);
    for _ in 0..zip.len() {
        let mut header = [0u8; 46];
        cursor.read_exact(&mut header).map_err(|_| invalid())?;
        if &header[..4] != b"PK\x01\x02" {
            return Err(invalid());
        }
        let length = header[28..34]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i64::from(u16::from_le_bytes(*b)))
            .sum::<i64>();
        cursor.seek_relative(length).map_err(|_| invalid())?;
    }
    let mut end = [0; 4];
    cursor.read_exact(&mut end).map_err(|_| invalid())?;
    if !matches!(&end, b"PK\x05\x06" | b"PK\x06\x06") {
        return Err(invalid());
    }
    Ok(zip)
}
