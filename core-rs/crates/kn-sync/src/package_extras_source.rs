//! 打包时从源库目录收集桌面灾备附属文件（只读、拒绝符号链接与非常规文件）。
use super::*;
fn regular_file(path: &Path) -> KnResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_file() => Ok(true),
        Ok(_) => Err(invalid("附属路径不是常规文件")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io(e)),
    }
}

fn directory(path: &Path) -> KnResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_dir() => Ok(true),
        Ok(_) => Err(invalid("附属目录不是常规目录")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io(e)),
    }
}

fn file_names(dir: &Path) -> KnResult<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).map_err(io)? {
        let name = entry.map_err(io)?.file_name();
        names.push(
            name.into_string()
                .map_err(|_| invalid("附属文件名不是有效 UTF-8"))?,
        );
    }
    names.sort();
    Ok(names)
}

struct Collector {
    out: Vec<(String, PathBuf)>,
    seen: BTreeSet<String>,
    tally: Tally,
}

impl Collector {
    fn push(&mut self, name: String, path: PathBuf, keep_bytes: bool) -> KnResult<()> {
        if !regular_file(&path)? {
            return Err(invalid(format!("附属文件缺失：{name}")));
        }
        let kind = classify_zip_path(&name, &mut self.seen)?;
        let bytes = if keep_bytes {
            Some(fs::read(&path).map_err(io)?)
        } else {
            None
        };
        let (sha, size) = sha256_file(&path)?;
        self.tally.add(&name, kind, size, sha, bytes);
        self.out.push((name, path));
        Ok(())
    }

    fn walk(&mut self, prefix: &str, dir: &Path) -> KnResult<()> {
        for name in file_names(dir)? {
            let path = dir.join(&name);
            let zip_name = format!("{prefix}/{name}");
            let kind = fs::symlink_metadata(&path).map_err(io)?.file_type();
            if kind.is_dir() {
                self.walk(&zip_name, &path)?;
            } else {
                self.push(zip_name, path, false)?;
            }
        }
        Ok(())
    }
}

/// 打包时按桌面同样的取舍收集源目录附属文件：
/// 存档只取合法清单及其引用对象，保留快照只取合法命名目录，回收站只取清单登记文件，
/// 冲突记录只取合法命名文件；其余无关临时文件不随包带出。
pub(in super::super) fn collect_source_extras(
    source: &Path,
) -> KnResult<(Vec<(String, PathBuf)>, ExtrasSummary)> {
    let mut c = Collector {
        out: Vec::new(),
        seen: BTreeSet::new(),
        tally: Tally::default(),
    };
    let archives = source.join("archives");
    if directory(&archives)? {
        for name in file_names(&archives)? {
            if name.ends_with(".json") {
                c.push(format!("archives/{name}"), archives.join(&name), true)?;
            }
        }
        let (_, referenced) = archive_rows(&c.tally.versions)?;
        for key in referenced {
            c.push(
                format!("archives/objects/{key}"),
                archives.join("objects").join(&key),
                false,
            )?;
        }
    }
    let retained = source.join("pre-restore");
    if directory(&retained)? {
        for name in file_names(&retained)? {
            if is_snapshot_name(&name) {
                let path = retained.join(&name);
                if !directory(&path)? {
                    return Err(invalid("保留快照不是目录"));
                }
                c.walk(&format!("pre-restore/{name}"), &path)?;
            }
        }
    }
    let trash = source.join("trash").join("assets");
    if directory(&trash)? {
        if regular_file(&trash.join("pending.json"))? {
            return Err(invalid("回收站存在未完成清单"));
        }
        let manifest = trash.join("manifest.json");
        if regular_file(&manifest)? {
            let bytes = fs::read(&manifest).map_err(io)?;
            c.push("trash/assets/manifest.json".into(), manifest, true)?;
            for (name, _, _) in parse_trash_manifest(&bytes)? {
                c.push(format!("trash/assets/{name}"), trash.join(&name), false)?;
            }
        }
    }
    let conflicts = source.join("sync").join("conflicts");
    for (sub, dir) in [
        ("", conflicts.clone()),
        ("resolved/", conflicts.join("resolved")),
    ] {
        if !directory(&dir)? {
            continue;
        }
        for name in file_names(&dir)? {
            if (sub.is_empty() && name == "content-history.jsonl") || is_conflict_name(&name) {
                c.push(
                    format!("sync/conflicts/{sub}{name}"),
                    dir.join(&name),
                    false,
                )?;
            }
        }
    }
    let summary = c.tally.finish()?;
    c.out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok((c.out, summary))
}
