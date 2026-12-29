use super::*;
use rusqlite::Transaction;

#[cfg(test)]
#[path = "backup_pair_tests.rs"]
mod tests;

fn io_error(e: std::io::Error) -> KnError {
    KnError::Io(e.to_string())
}

// 只为本次成功独占创建的文件安装回退守卫。第二个目标冲突时也能退回第一个。
struct Pending<'a> {
    path: &'a Path,
    keep: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_file(self.path);
        }
    }
}

fn reserve(path: &Path) -> KnResult<Pending<'_>> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(io_error)?;
    }
    fs::File::create_new(path).map_err(io_error)?;
    Ok(Pending { path, keep: false })
}

// SQLite 打开目标时可能恢复或移除旧日志。两份文件都占位后再检查，防止相互别名。
fn check_sidecars(path: &Path) -> KnResult<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_owned();
        sidecar.push(suffix);
        match fs::symlink_metadata(&sidecar) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(io_error(e)),
            Ok(_) => return Err(KnError::InvalidInput("备份目标已有 SQLite 日志文件".into())),
        }
    }
    Ok(())
}

fn copy_database(source: &Transaction<'_>, name: &str, path: &Path) -> KnResult<()> {
    let mut dest = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(map_sql_err)?;
    Backup::new_with_names(source, name, &mut dest, "main")
        .map_err(map_sql_err)?
        .run_to_completion(256, Duration::from_millis(5), None)
        .map_err(map_sql_err)?;
    let mode: String = dest
        .query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))
        .map_err(map_sql_err)?;
    if !mode.eq_ignore_ascii_case("delete") {
        return Err(KnError::Storage("备份库未能切换至独立文件模式".into()));
    }
    dest.close().map_err(|(_, e)| map_sql_err(e))
}

// 已关闭的 WAL 模式数据库即使以 mode=ro 打开也可能创建 -wal/-shm。
// 仅对无任何日志且文件头为 WAL 的文件使用离线读视图，复制前后检查是否重新活跃。
#[derive(PartialEq)]
struct OfflineFile {
    path: PathBuf,
    len: u64,
    modified: std::time::SystemTime,
    header: [u8; 100],
}

fn offline_file(path: &Path) -> KnResult<Option<OfflineFile>> {
    use std::io::Read;
    let meta = fs::symlink_metadata(path).map_err(io_error)?;
    if !meta.is_file() || meta.len() < 100 {
        return Err(KnError::IntegrityViolation("备份源文件无效".into()));
    }
    let mut wal = false;
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        match fs::symlink_metadata(name) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(io_error(e)),
            Ok(m) if m.is_file() => match suffix {
                "-wal" => wal = true,
                "-shm" if !wal => {
                    return Err(KnError::Storage("源库日志状态不完整，请重试。".into()))
                }
                "-journal" => return Ok(None),
                _ => (),
            },
            Ok(_) => return Err(KnError::IntegrityViolation("备份源日志无效".into())),
        }
    }
    if wal {
        return Ok(None);
    }
    let mut header = [0; 100];
    fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut header))
        .map_err(io_error)?;
    if header[18..20] != [2, 2] {
        return Ok(None);
    }
    Ok(Some(OfflineFile {
        path: path.to_owned(),
        len: meta.len(),
        modified: meta.modified().map_err(io_error)?,
        header,
    }))
}

fn check_offline(files: &[OfflineFile]) -> KnResult<()> {
    for file in files {
        if offline_file(&file.path)?.as_ref() != Some(file) {
            return Err(KnError::Storage("备份期间源库发生变化，请重试。".into()));
        }
    }
    Ok(())
}

fn source_name(path: &Path, guards: &mut Vec<OfflineFile>) -> KnResult<String> {
    let name = path
        .to_str()
        .ok_or_else(|| KnError::InvalidInput("备份路径无效".into()))?;
    let Some(file) = offline_file(path)? else {
        return Ok(name.to_owned());
    };
    guards.push(file);
    #[cfg(windows)]
    let name = {
        let native = name.strip_prefix(r"\\?\").unwrap_or(name);
        if native.as_bytes().get(1) != Some(&b':') {
            return Err(KnError::InvalidInput("离线备份需要本机盘符路径".into()));
        }
        native.replace('\\', "/")
    };
    let escaped = name
        .replace('%', "%25")
        .replace('?', "%3F")
        .replace('#', "%23");
    Ok(format!("file:{escaped}?mode=ro&immutable=1"))
}

const READ_FLAGS: OpenFlags = OpenFlags::SQLITE_OPEN_READ_ONLY.union(OpenFlags::SQLITE_OPEN_URI);

impl LibraryConn {
    /// 仅读取主库和历史库，不初始化、修复、切换日志模式或挂载搜索索引。
    pub fn open_backup_source(dir: &Path) -> KnResult<Self> {
        let (lib, guards) = Self::backup_reader(dir)?;
        check_offline(&guards)?;
        Ok(lib)
    }

    fn backup_reader(dir: &Path) -> KnResult<(Self, Vec<OfflineFile>)> {
        let data_dir = dir.canonicalize().map_err(io_error)?;
        let mut guards = Vec::new();
        let main = source_name(&data_dir.join("library.sqlite"), &mut guards)?;
        let hist = source_name(&data_dir.join("history.sqlite"), &mut guards)?;
        let conn = Connection::open_with_flags(main, READ_FLAGS).map_err(map_sql_err)?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(map_sql_err)?;
        conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")
            .map_err(map_sql_err)?;
        conn.execute("ATTACH DATABASE ?1 AS hist", [hist])
            .map_err(map_sql_err)?;
        let lib = Self { data_dir, conn };
        {
            let tx = lib.conn.unchecked_transaction().map_err(map_sql_err)?;
            if read_user_version(&tx)? != LIBRARY_SCHEMA_VERSION {
                return Err(KnError::UnsupportedSchema("备份源必须为 v48 资料库".into()));
            }
            if !assert_history_pair(&tx)? {
                return Err(KnError::IntegrityViolation(MISMATCH_MSG.into()));
            }
            let preview:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM settings WHERE key LIKE 'kn.android.snapshotPreview.%')",[],|r|r.get(0)).map_err(map_sql_err)?;
            if preview {
                return Err(KnError::IntegrityViolation("不能备份旧快照预演目录".into()));
            }
            tx.rollback().map_err(map_sql_err)?;
        }
        Ok((lib, guards))
    }

    // 对齐桌面 pinSnapshot。独立观察连接能看到源事务固定读视图期间的提交。
    fn pin_backup_pair(&self) -> KnResult<Transaction<'_>> {
        let mut guards = Vec::new();
        let path = self.data_dir.join("library.sqlite");
        let observer = Connection::open_with_flags(source_name(&path, &mut guards)?, READ_FLAGS)
            .map_err(map_sql_err)?;
        let revision = || {
            observer
                .query_row("PRAGMA main.data_version", [], |r| r.get::<_, i64>(0))
                .map_err(map_sql_err)
        };
        let version = self.schema_version()?;
        for _ in 0..5 {
            let before = revision()?;
            let tx = self.conn.unchecked_transaction().map_err(map_sql_err)?;
            let pinned = read_user_version(&tx)?;
            tx.query_row(
                "SELECT name FROM hist.sqlite_schema LIMIT 1",
                [],
                |_| Ok(()),
            )
            .map_err(map_sql_err)?;
            if before == revision()? && pinned == version {
                if !assert_history_pair(&tx)? {
                    return Err(KnError::IntegrityViolation(MISMATCH_MSG.into()));
                }
                check_offline(&guards)?;
                return Ok(tx);
            }
            tx.rollback().map_err(map_sql_err)?;
        }
        Err(KnError::Storage("无法固定主库与历史库的共同读视图".into()))
    }

    /// 从同一读事务复制主库和历史库。两份目标都必须是新文件。
    pub fn backup_pair_to(&self, main: &Path, history: &Path) -> KnResult<()> {
        let mut main_file = reserve(main)?;
        let mut hist_file = reserve(history)?;
        check_sidecars(main)?;
        check_sidecars(history)?;
        // 预检之后可能已有新 WAL。只读入口重新选择读视图，普通挂载连接沿用原事务。
        let reader = if self.conn.is_readonly("main").map_err(map_sql_err)? {
            Some(Self::backup_reader(&self.data_dir)?)
        } else {
            None
        };
        let source = reader.as_ref().map_or(self, |(lib, _)| lib);
        let tx = source.pin_backup_pair()?;
        copy_database(&tx, "main", main)?;
        copy_database(&tx, "hist", history)?;
        tx.rollback().map_err(map_sql_err)?;
        if let Some((_, guards)) = &reader {
            check_offline(guards)?;
        }
        main_file.keep = true;
        hist_file.keep = true;
        Ok(())
    }
}
