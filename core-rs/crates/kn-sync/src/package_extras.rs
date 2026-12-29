//! 桌面灾备包附属条目（库内存档、保留快照、回收站附件、同步冲突记录）的白名单、
//! 计数与摘要核验及安全落盘。口径与 `src/app/{archive-store,retained-snapshots,
//! backup-extras,backup-package}.ts` 一致：
//! - `archiveHash` = SHA-256(`JSON.stringify(rows)`)，rows 为存档清单按 `at` 降序、`id` 升序；
//!   桌面清单文件本身即 `JSON.stringify(v)`，故按原始字节拼接即可复算；
//! - `retainedCount` = `pre-restore/` 下合法快照目录数；
//! - `extraFiles` = 回收站（清单 1 + 登记文件数）+ 冲突记录文件数。
use super::*;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// `sha256("[]")`：无存档时桌面写入的摘要。
pub(super) const EMPTY_ARCHIVE_HASH: &str =
    "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ExtraKind {
    ArchiveVersion,
    ArchiveObject,
    RetainedSnapshot,
    TrashManifest,
    TrashAsset,
    Conflict,
}

/// 附属条目汇总，写入或核对清单的三项字段。
pub(super) struct ExtrasSummary {
    pub(super) archive_hash: String,
    pub(super) retained_count: usize,
    pub(super) extra_files: usize,
}

fn invalid(message: impl AsRef<str>) -> KnError {
    KnError::IntegrityViolation(format!("备份包附属文件无效：{}", message.as_ref()))
}

fn io(e: std::io::Error) -> KnError {
    KnError::Io(e.to_string())
}

fn is_hex(input: &str, len: usize) -> bool {
    input.len() == len && input.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_lower_hex(input: &str, len: usize) -> bool {
    is_hex(input, len) && !input.bytes().any(|b| b.is_ascii_uppercase())
}

fn safe_segment(part: &str) -> bool {
    !part.is_empty()
        && !part.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        && !part.chars().any(char::is_control)
        && !matches!(part, "." | "..")
        && !part.ends_with([' ', '.'])
}

pub(super) fn safe_asset_path(path: &str) -> bool {
    !path.starts_with('/') && path.split('/').all(safe_segment)
}

fn is_archive_version_name(name: &str) -> bool {
    let Some((id, hash)) = name.strip_suffix(".json").and_then(|s| s.rsplit_once('-')) else {
        return false;
    };
    Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id) && is_lower_hex(hash, 64)
}

/// 对齐 `src/core/snapshot-retention.ts` 的 `isSnapshotName`。
pub(super) fn is_snapshot_name(name: &str) -> bool {
    let Some(rest) = [
        "Kasaneri-快照-",
        "Leafloop-快照-",
        "IncrementalReading-快照-",
    ]
    .iter()
    .find_map(|p| name.strip_prefix(p)) else {
        return false;
    };
    // YYYY-MM-DDTHH-MM-SS-mmmZ 共 24 个 ASCII 字符。
    let bytes = rest.as_bytes();
    if bytes.len() < 24 {
        return false;
    }
    let stamp_ok = bytes[..24].iter().enumerate().all(|(i, b)| match i {
        4 | 7 | 13 | 16 | 19 => *b == b'-',
        10 => *b == b'T',
        23 => *b == b'Z',
        _ => b.is_ascii_digit(),
    });
    let suffix = &bytes[24..];
    stamp_ok
        && (suffix.is_empty()
            || (suffix.len() > 1
                && suffix[0] == b'-'
                && suffix[1..].iter().all(u8::is_ascii_alphanumeric)))
}

fn is_conflict_name(name: &str) -> bool {
    let Some((stamp, hash)) = name.strip_suffix(".json").and_then(|s| s.split_once('_')) else {
        return false;
    };
    !stamp.is_empty()
        && stamp
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'T' | b'Z' | b'-'))
        && is_lower_hex(hash, 20)
}

fn snapshot_inner_ok(parts: &[&str]) -> bool {
    matches!(
        parts,
        ["manifest.json"]
            | ["library", "library.sqlite" | "history.sqlite"]
            | ["library", "assets" | "cache", _, ..]
            | ["trash", "assets", _, ..]
            | ["sync", "conflicts", _, ..]
    )
}

/// 校验 ZIP 内附属条目路径（不含 `manifest.json` 与 `library/...`），拒绝重名与大小写碰撞。
pub(super) fn classify_zip_path(path: &str, seen: &mut BTreeSet<String>) -> KnResult<ExtraKind> {
    if path.starts_with('/') || !path.split('/').all(safe_segment) {
        return Err(invalid(format!("存在不安全路径：{path}")));
    }
    if !seen.insert(path.to_lowercase()) {
        return Err(invalid(format!("存在重复或大小写碰撞路径：{path}")));
    }
    let parts: Vec<&str> = path.split('/').collect();
    let kind = match parts.as_slice() {
        ["archives", name] if is_archive_version_name(name) => ExtraKind::ArchiveVersion,
        ["archives", "objects", key] if is_lower_hex(key, 64) => ExtraKind::ArchiveObject,
        ["pre-restore", snapshot, inner @ ..]
            if is_snapshot_name(snapshot) && snapshot_inner_ok(inner) =>
        {
            ExtraKind::RetainedSnapshot
        }
        ["trash", "assets", "manifest.json"] => ExtraKind::TrashManifest,
        ["trash", "assets", name] if !name.eq_ignore_ascii_case("pending.json") => {
            ExtraKind::TrashAsset
        }
        ["sync", "conflicts", "content-history.jsonl"] => ExtraKind::Conflict,
        ["sync", "conflicts", name] | ["sync", "conflicts", "resolved", name]
            if is_conflict_name(name) =>
        {
            ExtraKind::Conflict
        }
        _ => return Err(invalid(format!("存在未知附属路径：{path}"))),
    };
    Ok(kind)
}

/// 附属条目登记：打包时来自源目录，导入时来自 ZIP，按同一规则汇总核对。
#[derive(Default)]
struct Tally {
    versions: BTreeMap<String, Vec<u8>>,
    objects: BTreeMap<String, String>,
    snapshots: BTreeMap<String, BTreeSet<String>>,
    trash_manifest: Option<Vec<u8>>,
    trash_assets: BTreeMap<String, (u64, String)>,
    conflicts: usize,
}

impl Tally {
    fn add(&mut self, name: &str, kind: ExtraKind, size: u64, sha: String, bytes: Option<Vec<u8>>) {
        let leaf = name.rsplit('/').next().unwrap_or_default().to_owned();
        match kind {
            ExtraKind::ArchiveVersion => {
                self.versions.insert(leaf, bytes.unwrap_or_default());
            }
            ExtraKind::ArchiveObject => {
                self.objects.insert(leaf, sha);
            }
            ExtraKind::RetainedSnapshot => {
                let mut parts = name.splitn(3, '/').skip(1);
                let snapshot = parts.next().unwrap_or_default().to_owned();
                let inner = parts.next().unwrap_or_default().to_owned();
                self.snapshots.entry(snapshot).or_default().insert(inner);
            }
            ExtraKind::TrashManifest => self.trash_manifest = bytes,
            ExtraKind::TrashAsset => {
                self.trash_assets.insert(leaf, (size, sha));
            }
            ExtraKind::Conflict => self.conflicts += 1,
        }
    }

    fn finish(&self) -> KnResult<ExtrasSummary> {
        let (archive_hash, referenced) = archive_rows(&self.versions)?;
        let present: BTreeSet<&String> = self.objects.keys().collect();
        if present != referenced.iter().collect() {
            return Err(invalid("存档对象与存档清单引用不一致"));
        }
        if self.objects.iter().any(|(key, sha)| key != sha) {
            return Err(invalid("存档对象摘要不匹配"));
        }
        for files in self.snapshots.values() {
            if !files.contains("manifest.json") || !files.contains("library/library.sqlite") {
                return Err(invalid("保留快照缺少 manifest.json 或 library.sqlite"));
            }
        }
        let trash = match &self.trash_manifest {
            Some(bytes) => {
                let rows = parse_trash_manifest(bytes)?;
                if rows.len() != self.trash_assets.len() {
                    return Err(invalid("回收站文件与清单登记不一致"));
                }
                for (name, size, id) in &rows {
                    let Some((actual_size, sha)) = self.trash_assets.get(name) else {
                        return Err(invalid("回收站清单登记的文件缺失"));
                    };
                    if actual_size != size || id.as_ref().is_some_and(|id| id != sha) {
                        return Err(invalid("回收站文件大小或 SHA-256 不符"));
                    }
                }
                rows.len() + 1
            }
            None if self.trash_assets.is_empty() => 0,
            None => return Err(invalid("回收站缺少 manifest.json")),
        };
        Ok(ExtrasSummary {
            archive_hash,
            retained_count: self.snapshots.len(),
            extra_files: trash + self.conflicts,
        })
    }
}

/// 解析存档清单，返回桌面口径摘要与全部引用对象。
fn archive_rows(versions: &BTreeMap<String, Vec<u8>>) -> KnResult<(String, BTreeSet<String>)> {
    let mut rows: Vec<(i64, String, &[u8])> = Vec::new();
    let mut referenced = BTreeSet::new();
    for (file, raw) in versions {
        let v: Value = serde_json::from_slice(raw).map_err(|_| invalid("存档清单不是有效 JSON"))?;
        let (Some(id), Some(at), Some(files)) =
            (v["id"].as_str(), v["at"].as_i64(), v["files"].as_array())
        else {
            return Err(invalid("存档清单字段不完整"));
        };
        if *file != format!("{id}-{}.json", sha256_bytes(raw)) || at <= 0 {
            return Err(invalid("存档清单文件名与内容摘要不符"));
        }
        for entry in files {
            let chunks = entry["chunks"]
                .as_array()
                .ok_or_else(|| invalid("存档清单分块字段不合法"))?;
            for key in chunks {
                match key.as_str() {
                    Some(k) if is_lower_hex(k, 64) => referenced.insert(k.to_owned()),
                    _ => return Err(invalid("存档清单分块键不合法")),
                };
            }
        }
        rows.push((at, id.to_owned(), raw));
    }
    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut joined = b"[".to_vec();
    for (i, (_, _, raw)) in rows.iter().enumerate() {
        if i > 0 {
            joined.push(b',');
        }
        joined.extend_from_slice(raw);
    }
    joined.push(b']');
    Ok((sha256_bytes(&joined), referenced))
}

/// 解析回收站清单：返回 (文件名, 大小, 可选 SHA-256)。
fn parse_trash_manifest(bytes: &[u8]) -> KnResult<Vec<(String, u64, Option<String>)>> {
    let list: Value =
        serde_json::from_slice(bytes).map_err(|_| invalid("回收站清单不是有效 JSON"))?;
    let array = list
        .as_array()
        .ok_or_else(|| invalid("回收站清单不是数组"))?;
    let mut seen = BTreeSet::new();
    let mut rows = Vec::new();
    for row in array {
        let (Some(name), Some(size)) = (row["trashName"].as_str(), row["size"].as_u64()) else {
            return Err(invalid("回收站清单缺少文件名或大小"));
        };
        if !safe_segment(name)
            || name.eq_ignore_ascii_case("manifest.json")
            || name.eq_ignore_ascii_case("pending.json")
            || !seen.insert(name.to_lowercase())
        {
            return Err(invalid("回收站清单文件名不合法"));
        }
        let id = row["id"]
            .as_str()
            .filter(|id| is_hex(id, 64))
            .map(str::to_ascii_lowercase);
        rows.push((name.to_owned(), size, id));
    }
    Ok(rows)
}

#[path = "package_extras_source.rs"]
mod source;
pub(super) use source::collect_source_extras;

fn is_base_entry(name: &str) -> bool {
    matches!(
        name,
        "manifest.json" | "library/library.sqlite" | "library/history.sqlite"
    ) || name.starts_with("library/assets/")
}

/// 核对清单三字段与 ZIP 内实际附属条目；未知路径、计数或摘要不符一律拒绝。
pub(super) fn verify_extras(
    zip: &mut ZipArchive<File>,
    raw: &Value,
) -> KnResult<(Vec<(String, ExtraKind)>, usize)> {
    if raw.get("archiveHash").is_some_and(|v| !v.is_string())
        || raw.get("retainedCount").is_some_and(|v| !v.is_u64())
        || raw.get("extraFiles").is_some_and(|v| !v.is_u64())
    {
        return Err(invalid("清单附属字段类型不合法"));
    }
    let mut seen = BTreeSet::new();
    let mut entries = Vec::new();
    let mut tally = Tally::default();
    for i in 0..zip.len() {
        let item = zip.by_index(i).map_err(|_| invalid("无法读取 ZIP 条目"))?;
        let name = item.name().to_owned();
        if item.is_dir() || is_base_entry(&name) {
            continue;
        }
        let kind = classify_zip_path(&name, &mut seen)?;
        let expected = item.size();
        let keep = matches!(kind, ExtraKind::ArchiveVersion | ExtraKind::TrashManifest);
        let mut bytes = Vec::new();
        let mut hash = Sha256::new();
        let mut reader = item.take(expected.saturating_add(1));
        let size = if keep {
            let n = reader.read_to_end(&mut bytes).map_err(io)? as u64;
            hash.update(&bytes);
            n
        } else {
            std::io::copy(&mut reader, &mut hash).map_err(io)?
        };
        if size != expected {
            return Err(invalid("附属文件长度不符"));
        }
        let sha = format!("{:x}", hash.finalize());
        tally.add(&name, kind, size, sha, keep.then_some(bytes));
        entries.push((name, kind));
    }
    let summary = tally.finish()?;
    let declared_hash = raw
        .get("archiveHash")
        .and_then(Value::as_str)
        .unwrap_or(EMPTY_ARCHIVE_HASH);
    let declared_retained = raw
        .get("retainedCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let declared_extra = raw.get("extraFiles").and_then(Value::as_u64).unwrap_or(0);
    if declared_hash != summary.archive_hash {
        return Err(invalid("存档摘要与清单不符"));
    }
    if declared_retained != summary.retained_count as u64 {
        return Err(invalid("保留快照数量与清单不符"));
    }
    if declared_extra != summary.extra_files as u64 {
        return Err(invalid("附属文件数与清单不符"));
    }
    let total = entries.len();
    Ok((entries, total))
}

/// 将已核验的附属条目以 `create_new` 落入新暂存目录，绝不覆盖已有文件。
pub(super) fn install_extras(
    zip: &mut ZipArchive<File>,
    entries: &[(String, ExtraKind)],
    stage: &Path,
) -> KnResult<()> {
    for (name, _) in entries {
        let mut entry = zip.by_name(name).map_err(|_| invalid("无法读取附属文件"))?;
        let dest = stage.join(name);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(io)?;
        }
        let mut out = File::create_new(&dest).map_err(io)?;
        std::io::copy(&mut entry, &mut out).map_err(io)?;
        out.sync_all().map_err(io)?;
    }
    Ok(())
}
